import { createHash } from "node:crypto";
import type { QueueCapableClient } from "../arr/client-factory.js";
import { queueDownloadKey } from "./import-receipt.js";
import { type RawQueueItem, rawQueueItemSchema } from "./queue-item-utils.js";
import { measureQueuePage } from "./queue-page-metrics.js";
import { normalizeDownloadId } from "./qui-gate.js";
import {
	type ArrParentService,
	type ArrQueueOptions,
	arrPolicyEvidenceFingerprint,
	arrServiceLabel,
	isArrParentService,
	type SonarrQueueOptions,
} from "./sonarr-source-policy.js";

const PAGE_SIZE = 1000;
const MAX_PAGES = 100;

export type ObservedQueueItem = RawQueueItem & { id: number };

export type QueueObservationFailureCategory =
	| "queue-changed"
	| "pagination-invalid"
	| "queue-limit-exceeded"
	| "item-identity-invalid"
	| "source-identity-unavailable";

export class QueueObservationError extends Error {
	readonly category: QueueObservationFailureCategory;

	constructor(category: QueueObservationFailureCategory, message: string) {
		super(message);
		this.name = "QueueObservationError";
		this.category = category;
	}
}

export type SonarrSourceQueueObservation = {
	target: ObservedQueueItem;
	siblings: ObservedQueueItem[];
};

export type QueueObservationSnapshot = {
	byId: ReadonlyMap<number, ObservedQueueItem>;
	byDownloadKey: ReadonlyMap<string, readonly ObservedQueueItem[]>;
};

export function usesListQueueObservation(service: string, queueOptions?: ArrQueueOptions): boolean {
	return Boolean(
		(queueOptions && isArrParentService(service)) ||
			service === "LIDARR" ||
			service === "SONARR" ||
			service === "RADARR",
	);
}

/** Index a witnessed queue pass by item ID and normalized download key for read-only batch lookups. */
export function buildQueueSnapshot(
	records: readonly ObservedQueueItem[],
): QueueObservationSnapshot {
	const byId = new Map<number, ObservedQueueItem>();
	const byDownloadKey = new Map<string, ObservedQueueItem[]>();
	for (const item of records) {
		if (!Number.isSafeInteger(item.id) || item.id <= 0) {
			throw new QueueObservationError(
				"item-identity-invalid",
				"Queue observation has an invalid item identity; cleanup deferred.",
			);
		}
		if (byId.has(item.id)) {
			throw new QueueObservationError(
				"pagination-invalid",
				"Queue pages overlap; cleanup deferred.",
			);
		}
		byId.set(item.id, item);
		const key = queueDownloadKey(item);
		if (key) {
			const group = byDownloadKey.get(key);
			if (group) group.push(item);
			else byDownloadKey.set(key, [item]);
		}
	}
	for (const group of byDownloadKey.values()) {
		group.sort((left, right) => left.id - right.id);
	}
	return { byId, byDownloadKey };
}

/** Resolve one candidate's target row and sorted shared-download siblings from a witnessed snapshot. */
export function resolveArrSourceFromSnapshot(
	snapshot: QueueObservationSnapshot,
	service: ArrParentService,
	targetId: number,
	targetDownloadKey: string | null,
): SonarrSourceQueueObservation | undefined {
	if (!Number.isSafeInteger(targetId) || targetId <= 0 || !targetDownloadKey) {
		throw new QueueObservationError(
			"source-identity-unavailable",
			`${arrServiceLabel(service)} source identity is unavailable; cleanup deferred.`,
		);
	}
	const target = snapshot.byId.get(targetId);
	if (!target || queueDownloadKey(target) !== targetDownloadKey) return undefined;
	const siblings = snapshot.byDownloadKey.get(targetDownloadKey);
	if (!siblings || !siblings.some((item) => item.id === targetId)) return undefined;
	return { target, siblings: [...siblings] };
}

function parseItem(value: unknown): ObservedQueueItem {
	const parsed = rawQueueItemSchema.safeParse(value);
	if (!parsed.success || !Number.isSafeInteger(parsed.data.id) || Number(parsed.data.id) <= 0) {
		throw new QueueObservationError(
			"item-identity-invalid",
			"Queue observation has an invalid item identity; cleanup deferred.",
		);
	}
	return parsed.data as ObservedQueueItem;
}

/** Reject partial/ambiguous observations before they can authorize strikes or cleanup. */
export async function readCompleteQueue(
	client: QueueCapableClient,
	service: string,
	queueOptions?: ArrQueueOptions,
): Promise<ObservedQueueItem[]> {
	const records: ObservedQueueItem[] = [];
	await readWitnessedQueue(client, service, (item) => records.push(item), queueOptions);
	records.sort((left, right) => left.id - right.id);
	return records;
}

/** Witness the full ARR queue while retaining only one candidate's source rows. */
export async function readArrSourceQueue(
	client: QueueCapableClient,
	service: ArrParentService,
	targetId: number,
	targetDownloadKey: string | null,
	queueOptions: ArrQueueOptions,
): Promise<SonarrSourceQueueObservation | undefined> {
	if (!Number.isSafeInteger(targetId) || targetId <= 0 || !targetDownloadKey) {
		throw new QueueObservationError(
			"source-identity-unavailable",
			`${arrServiceLabel(service)} source identity is unavailable; cleanup deferred.`,
		);
	}
	let target: ObservedQueueItem | undefined;
	const siblings: ObservedQueueItem[] = [];
	await readWitnessedQueue(
		client,
		service,
		(item) => {
			if (queueDownloadKey(item) !== targetDownloadKey) return;
			siblings.push(item);
			if (item.id === targetId) target = item;
		},
		queueOptions,
	);
	if (!target) return undefined;
	siblings.sort((left, right) => left.id - right.id);
	return { target, siblings };
}

/** Witness the full Sonarr queue while retaining only one candidate's source rows. */
export async function readSonarrSourceQueue(
	client: QueueCapableClient,
	targetId: number,
	targetDownloadKey: string | null,
	sonarrOptions: SonarrQueueOptions,
): Promise<SonarrSourceQueueObservation | undefined> {
	return readArrSourceQueue(client, "SONARR", targetId, targetDownloadKey, sonarrOptions);
}

async function readWitnessedQueue(
	client: QueueCapableClient,
	service: string,
	collect: (item: ObservedQueueItem) => void,
	queueOptions?: ArrQueueOptions,
): Promise<void> {
	const firstIdentities = new Map<number, string | null>();
	await visitQueuePass(
		client,
		service,
		(item) => {
			firstIdentities.set(item.id, observationFingerprint(item, service, queueOptions));
		},
		queueOptions,
	);
	let secondCount = 0;
	let changed = false;
	// Finish the second pass even after a mismatch so every page still gets validated.
	// Compare order-insensitively by ID; visitQueuePass already enforces per-pass uniqueness.
	await visitQueuePass(
		client,
		service,
		(item) => {
			secondCount++;
			const fingerprint = observationFingerprint(item, service, queueOptions);
			if (!firstIdentities.has(item.id) || firstIdentities.get(item.id) !== fingerprint) {
				changed = true;
			}
			collect(item);
		},
		queueOptions,
	);
	if (changed || secondCount !== firstIdentities.size)
		throw new QueueObservationError(
			"queue-changed",
			"Queue changed between observations; cleanup deferred.",
		);
}

async function visitQueuePass(
	client: QueueCapableClient,
	service: string,
	visit: (item: ObservedQueueItem) => void,
	queueOptions?: ArrQueueOptions,
): Promise<void> {
	const ids = new Set<number>();
	let expectedTotal: number | undefined;
	let expectedPageSize: number | undefined;
	for (let page = 1; page <= MAX_PAGES; page++) {
		const options = {
			page,
			pageSize: PAGE_SIZE,
			sortKey: "id",
			sortDirection: "ascending",
			...(service === "RADARR" ? { includeUnknownMovieItems: true } : {}),
			...queueOptions,
		} as const;
		const raw = await measureQueuePage<unknown>(() => client.queue.get(options));
		if (!raw || typeof raw !== "object")
			throw new QueueObservationError("pagination-invalid", "Queue pagination is unavailable.");
		const envelope = raw as Record<string, unknown>;
		const { totalRecords, pageSize } = envelope;
		if (
			!Array.isArray(envelope.records) ||
			!Number.isSafeInteger(totalRecords) ||
			Number(totalRecords) < 0 ||
			!Number.isSafeInteger(pageSize) ||
			Number(pageSize) <= 0 ||
			Number(pageSize) > PAGE_SIZE ||
			envelope.page !== page
		)
			throw new QueueObservationError(
				"pagination-invalid",
				"Queue pagination is invalid or incomplete; cleanup deferred.",
			);
		const total = Number(totalRecords);
		const size = Number(pageSize);
		if (total > size * MAX_PAGES)
			throw new QueueObservationError(
				"queue-limit-exceeded",
				"Queue exceeds the bounded observation limit; cleanup deferred.",
			);
		if (
			(expectedTotal !== undefined && expectedTotal !== total) ||
			(expectedPageSize !== undefined && expectedPageSize !== size)
		) {
			throw new QueueObservationError(
				"queue-changed",
				"Queue changed during pagination; cleanup deferred.",
			);
		}
		expectedTotal = total;
		expectedPageSize = size;
		if (envelope.records.length !== Math.min(size, total - ids.size)) {
			throw new QueueObservationError(
				"pagination-invalid",
				"Queue page is truncated or inconsistent; cleanup deferred.",
			);
		}
		for (const value of envelope.records) {
			const item = parseItem(value);
			if (ids.has(item.id))
				throw new QueueObservationError(
					"pagination-invalid",
					"Queue pages overlap; cleanup deferred.",
				);
			ids.add(item.id);
			visit(item);
		}
		if (ids.size === total) return;
	}
	throw new QueueObservationError(
		"pagination-invalid",
		"Queue observation did not complete; cleanup deferred.",
	);
}

function observationFingerprint(
	item: RawQueueItem,
	service: string,
	queueOptions?: ArrQueueOptions,
): string | null {
	const identity = queueItemFingerprint(item);
	if (identity === null) return null;
	return queueOptions && isArrParentService(service)
		? `${identity}:${arrPolicyEvidenceFingerprint(item, service)}`
		: identity;
}

/** ARR queue IDs can be reused. This is identity evidence, never a display-title match. */
export function queueItemFingerprint(item: RawQueueItem): string | null {
	if (
		!Number.isSafeInteger(item.id) ||
		Number(item.id) <= 0 ||
		typeof item.downloadId !== "string" ||
		!item.downloadId.trim()
	)
		return null;
	const identity: Record<string, unknown> = {
		id: item.id,
		downloadId: normalizeDownloadId(item.downloadId) ?? item.downloadId,
		protocol: typeof item.protocol === "string" ? item.protocol.toLowerCase() : "unknown",
	};
	if (
		item.seasonNumber !== undefined &&
		item.seasonNumber !== null &&
		(!Number.isSafeInteger(item.seasonNumber) || Number(item.seasonNumber) < 0)
	)
		return null;
	identity.seasonNumber = item.seasonNumber ?? null;
	for (const field of [
		"movieId",
		"seriesId",
		"episodeId",
		"artistId",
		"albumId",
		"authorId",
		"bookId",
		"downloadClientId",
	] as const) {
		const value = item[field];
		if (
			value !== undefined &&
			value !== null &&
			(!Number.isSafeInteger(value) || Number(value) <= 0)
		)
			return null;
		identity[field] = value ?? null;
	}
	return `v1:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}

export async function readCurrentQueueItem(
	client: QueueCapableClient,
	service: string,
	id: number,
): Promise<RawQueueItem | undefined> {
	// These providers expose a complete queue list and no supported single-item GET.
	if (service === "LIDARR" || service === "SONARR" || service === "RADARR") {
		let target: ObservedQueueItem | undefined;
		await readWitnessedQueue(client, service, (item) => {
			if (item.id === id) target = item;
		});
		return target;
	}
	const queue = client.queue as { getById(id: number): Promise<unknown> };
	const item = parseItem(await queue.getById(id));
	if (item.id !== id)
		throw new QueueObservationError(
			"queue-changed",
			"Queue target identity changed; cleanup deferred.",
		);
	return item;
}
