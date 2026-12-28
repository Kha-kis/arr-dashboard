/**
 * Library Sync Executor
 *
 * Handles full and incremental sync of library items from ARR instances
 * to the local cache database.
 */

import { createHash } from "node:crypto";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { LibraryItem, LibraryService } from "@arr/shared";
import { LidarrClient, RadarrClient, ReadarrClient, SonarrClient } from "arr-sdk";
import type { FastifyBaseLogger } from "fastify";
import type { PrismaClient, ServiceInstance } from "../../lib/prisma.js";
import type { ArrClientFactory } from "../arr/client-factory.js";
import { streamLibraryItems as defaultStreamLibraryItems } from "../arr/library-stream.js";
import { createArrServiceFingerprint } from "../arr/service-fingerprint.js";
import type { Encryptor } from "../auth/encryption.js";
import { withIsolatedRuntimePrismaTransaction } from "../backup/restore-runtime-client.js";
import { buildLibraryItem } from "../library/library-item-builder.js";
import { toNumber } from "../library/type-converters.js";
import { arrPolicyEvidenceFromRaw } from "../library-cleanup/arr-policy-evidence.js";
import type { LibraryNotificationPublication } from "../notifications/notification-service.js";
import { withSqliteTransactionWriteIntent } from "../sqlite-transaction-intent.js";
import { getErrorMessage } from "../utils/error-message.js";
import {
	extractMovieFingerprint,
	movieCorrelationFingerprintChanged,
} from "./infohash-backfill-by-path.js";
import { LibraryStage } from "./library-stage.js";
import {
	dispatchTags,
	planTags,
	readPrior,
	sourceMatches,
	tagPolicy,
} from "./library-tag-transition.js";
import { publishLibrary } from "./publish-library.js";

// ============================================================================
// Types
// ============================================================================

export interface NewDownloadItem {
	title: string;
	itemType: string;
}

export interface SyncResult {
	instanceId: string;
	instanceName: string;
	success: boolean;
	itemsProcessed: number;
	itemsAdded: number;
	itemsUpdated: number;
	itemsRemoved: number;
	/** Items that transitioned from hasFile=false to hasFile=true (newly downloaded) */
	newDownloads: NewDownloadItem[];
	durationMs: number;
	error?: string;
}

/**
 * Signature for the bulk library streamer. Production uses
 * `streamLibraryItems` from lib/arr/library-stream.ts (streams the raw HTTP
 * body through @streamparser/json so peak memory is bounded by batch size,
 * not library size — see issue #427).
 *
 * Exposed as a SyncExecutorDeps override so tests can yield from an array
 * without standing up a fetch mock.
 */
export type LibraryStreamFn = (
	factory: ArrClientFactory,
	instance: ServiceInstance,
	log: FastifyBaseLogger,
) => AsyncGenerator<Record<string, unknown>, void, undefined>;

export interface SyncExecutorDeps {
	prisma: PrismaClient;
	dbProvider?: "sqlite" | "postgresql";
	admitDownloads?: (
		result: Pick<SyncResult, "newDownloads">,
		publication: LibraryNotificationPublication,
	) => Promise<void>;
	arrClientFactory: ArrClientFactory;
	encryptor: Encryptor;
	log: FastifyBaseLogger;
	/**
	 * Optional override for the bulk library streamer. Defaults to the
	 * @streamparser/json-backed implementation in lib/arr/library-stream.ts.
	 * Tests inject an array-yielding async generator to avoid mocking fetch.
	 */
	streamLibraryItems?: LibraryStreamFn;
}

function countValue(value: unknown) {
	const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// The display normalizers deliberately tolerate missing provider fields. A
// bulk replacement cannot treat those defaults as evidence of a transition.
function validateInventoryFacts(raw: Record<string, unknown>, service: LibraryService) {
	const title =
		service === "lidarr"
			? (raw.artistName ?? raw.title)
			: service === "readarr"
				? (raw.authorName ?? raw.title)
				: raw.title;
	if (typeof title !== "string" || !title.trim() || typeof raw.monitored !== "boolean")
		throw new Error("Incomplete provider library item");
	if (service === "sonarr" || service === "radarr") {
		if (!Array.isArray(raw.tags) || raw.tags.some((tag) => !countValue(tag)))
			throw new Error("Incomplete provider tag list");
	}
	if (service === "radarr") {
		const file = countValue(raw.movieFileId);
		if (
			(typeof raw.hasFile !== "boolean" && file === null) ||
			(raw.hasFile !== undefined && typeof raw.hasFile !== "boolean") ||
			(raw.movieFileId != null && file === null) ||
			(typeof raw.hasFile === "boolean" && file !== null && raw.hasFile !== file > 0)
		)
			throw new Error("Inconsistent provider movie file evidence");
		// Avoid truthiness of a numeric string such as "0".
		if (file !== null) raw.movieFileId = file;
		return;
	}
	const key =
		service === "sonarr"
			? "episodeFileCount"
			: service === "readarr"
				? "bookFileCount"
				: "trackFileCount";
	const nested = (raw.statistics as Record<string, unknown> | undefined)?.[key];
	if (
		countValue(nested ?? raw[key]) === null ||
		(nested != null && raw[key] != null && countValue(nested) !== countValue(raw[key]))
	)
		throw new Error("Incomplete provider file count");
}

/** Returns true for service types that need tag-delta detection + a stored data blob. */
function isTagDeltaService(service: string): boolean {
	return service === "SONARR" || service === "RADARR";
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Extracts indexed fields from a LibraryItem for database storage
 */
function extractCacheFields(
	item: LibraryItem,
	cutoffUnmetIds?: Set<number>,
): {
	title: string;
	titleSlug: string | null;
	sortTitle: string | null;
	year: number | null;
	monitored: boolean;
	hasFile: boolean;
	status: string | null;
	qualityProfileId: number | null;
	qualityProfileName: string | null;
	sizeOnDisk: bigint;
	cutoffUnmet: boolean;
	arrAddedAt: Date | null;
	arrUpdatedAt: Date | null;
} {
	const arrItemId = typeof item.id === "string" ? Number.parseInt(item.id, 10) : item.id;
	return {
		title: item.title,
		titleSlug: item.titleSlug ?? null,
		sortTitle: item.sortTitle ?? null,
		year: item.year ?? null,
		monitored: item.monitored ?? true,
		hasFile: item.hasFile ?? false,
		status: item.status ?? null,
		qualityProfileId: item.qualityProfileId ?? null,
		qualityProfileName: item.qualityProfileName ?? null,
		sizeOnDisk: BigInt(item.sizeOnDisk ?? 0),
		cutoffUnmet: cutoffUnmetIds?.has(arrItemId) ?? false,
		arrAddedAt: item.added ? new Date(item.added) : null,
		arrUpdatedAt: item.updated ? new Date(item.updated) : null,
	};
}

/**
 * Logs process memory usage at debug level for monitoring heap during sync phases.
 */
function logMemoryPhase(log: FastifyBaseLogger, instanceId: string, phase: string): void {
	if (!log.level || log.level === "silent") return;
	const mem = process.memoryUsage();
	log.debug(
		{
			instanceId,
			phase,
			heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
			heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
			rssMB: Math.round(mem.rss / 1024 / 1024),
		},
		"Library sync memory usage",
	);
}

function isTransientStatusWriteError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	if (
		code === "P1008" ||
		code === "SQLITE_BUSY" ||
		code === "SQLITE_BUSY_TIMEOUT" ||
		code === "SQLITE_LOCKED"
	) {
		return true;
	}
	if (!cause || typeof cause !== "object") return false;
	const { originalCode } = cause as { originalCode?: unknown };
	return originalCode === "SQLITE_BUSY" || originalCode === "SQLITE_LOCKED";
}

// ============================================================================
// Sync Executor
// ============================================================================

/**
 * Performs a full sync of library items from an ARR instance to the cache.
 * This fetches all items and reconciles with the existing cache.
 */
export async function syncInstance(
	deps: SyncExecutorDeps,
	instance: ServiceInstance,
): Promise<SyncResult> {
	const { prisma, arrClientFactory, log, streamLibraryItems: streamLibraryItemsOverride } = deps;
	const streamLibraryItems = streamLibraryItemsOverride ?? defaultStreamLibraryItems;
	const startTime = Date.now();
	// This timestamp represents the service configuration/source snapshot used
	// for the whole sync. Never replace it with a later batch-write timestamp:
	// a service can be repointed while a long stream is still in flight.
	const sourceCapturedAt = new Date(startTime);
	instance = { ...instance };
	let stage: LibraryStage | undefined;
	let attempt: Date | undefined;
	let admitted = false;
	const sourceServiceFingerprint = createArrServiceFingerprint(instance);
	const tagDeltaService = isTagDeltaService(instance.service);

	const result: SyncResult = {
		instanceId: instance.id,
		instanceName: instance.label,
		success: false,
		itemsProcessed: 0,
		itemsAdded: 0,
		itemsUpdated: 0,
		itemsRemoved: 0,
		newDownloads: [],
		durationMs: 0,
	};

	try {
		// Include persisted ownership as well as the scheduler's in-memory
		// reservation. A second worker cannot replace a current owner, even
		// if two starts fall within the same timestamp precision.
		const syncStatus = await prisma.librarySyncStatus.upsert({
			where: { instanceId: instance.id, syncInProgress: false },
			create: {
				instanceId: instance.id,
				syncInProgress: true,
			},
			update: {
				syncInProgress: true,
				lastError: null,
			},
		});
		attempt = syncStatus.updatedAt;
		admitted = true;
		const previousFullSync = syncStatus.lastFullSync;
		// The provider can take its snapshot before a long response finishes.
		// Only a previously absent item needs this overlap window. The prior
		// row and the atomic outbox receipt prevent repeat announcements.
		const since =
			previousFullSync &&
			new Date(previousFullSync.getTime() - Math.max(0, syncStatus.lastSyncDurationMs ?? 0));
		// Older builds could advance some rows and fail before committing the
		// status. Rebuild that mixed starting point without inventing events.
		let trustedBaseline = !!previousFullSync;
		stage = new LibraryStage();

		const client = arrClientFactory.create(instance);
		const service = instance.service.toLowerCase() as LibraryService;

		// Sample heap BEFORE the bulk-library stream so heap-monitor data can
		// distinguish the streamer's working set (issue #427: streaming
		// JSON parse via @streamparser/json) from the batch retention window.
		logMemoryPhase(log, instance.id, "before-fetch");

		if (
			!(client instanceof SonarrClient) &&
			!(client instanceof RadarrClient) &&
			!(client instanceof LidarrClient) &&
			!(client instanceof ReadarrClient)
		) {
			throw new Error(`Unsupported service type: ${instance.service}`);
		}

		const policy = tagDeltaService ? await tagPolicy(prisma, instance) : null;
		// Capture versions before any remote call. An intervening local edit or
		// deletion must invalidate this scan rather than be overwritten by it.
		let cursor: string | undefined;
		for (;;) {
			const page = await prisma.libraryCache.findMany({
				where: { instanceId: instance.id },
				select: {
					id: true,
					updatedAt: true,
					cachedAt: true,
					monitored: true,
					infoHash: true,
					infoHashSource: true,
					arrItemId: true,
					itemType: true,
					hasFile: true,
					...(tagDeltaService ? { data: true } : {}),
				},
				take: 500,
				...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
				orderBy: { id: "asc" },
			});
			for (const row of page) {
				if (previousFullSync && row.cachedAt > previousFullSync) trustedBaseline = false;
				stage.remember(row);
			}
			if (page.length < 500) break;
			cursor = page[page.length - 1]!.id;
			await yieldLoop();
		}

		const cutoffUnmetIds = new Set<number>();
		if (client instanceof SonarrClient || client instanceof RadarrClient) {
			try {
				let cutoffPage = 1;
				const cutoffPageSize = 1000;
				let hasMore = true;
				while (hasMore) {
					const cutoffResult = await client.wanted.cutoff({
						page: cutoffPage,
						pageSize: cutoffPageSize,
					});
					const records = cutoffResult.records ?? [];
					for (const record of records) {
						const recordAny = record as Record<string, unknown>;
						const itemId = (recordAny.seriesId ?? recordAny.id) as number | undefined;
						if (itemId) cutoffUnmetIds.add(itemId);
					}
					hasMore = records.length === cutoffPageSize;
					cutoffPage++;
				}
				log.debug(
					{ instanceId: instance.id, cutoffUnmetCount: cutoffUnmetIds.size },
					"Fetched cutoff-unmet item IDs",
				);
			} catch (error) {
				log.warn(
					{ err: error, instanceId: instance.id },
					"Failed to fetch cutoff-unmet data — cutoffUnmet will default to false",
				);
			}
		}

		const tagIdToName = new Map<number, string>();
		if (client instanceof SonarrClient || client instanceof RadarrClient) {
			try {
				const tags = (await client.tag.getAll()) as Array<{ id?: number; label?: string }>;
				for (const t of tags) {
					if (typeof t.id === "number" && typeof t.label === "string" && t.label.length > 0) {
						if (tagIdToName.has(t.id)) throw new Error("Ambiguous provider tag dictionary");
						tagIdToName.set(t.id, t.label);
					}
				}
			} catch (err) {
				tagIdToName.clear();
				log.warn(
					{ err, instanceId: instance.id },
					"Tag list unavailable. Retaining label transitions for reconciliation",
				);
			}
		}

		const downloads: NewDownloadItem[] = [];
		// The committed parent distinguishes a later repeat. An interrupted
		// collect of the same set still names the same logical change, even if
		// the provider returns the items in a different order.
		const transitions: string[] = [];

		for await (const raw of streamLibraryItems(arrClientFactory, instance, log)) {
			const arrItemId = toNumber(raw.id);
			if (
				arrItemId === undefined ||
				!Number.isInteger(arrItemId) ||
				arrItemId <= 0 ||
				arrItemId > 2147483647
			)
				throw new Error("Provider library record has no usable numeric identity");
			validateInventoryFacts(raw, service);
			const item = buildLibraryItem(instance, service, raw);
			// Display normalization omits empty arrays. The durable comparison
			// needs to distinguish an observed empty set from absent tag data.
			if (tagDeltaService && Array.isArray(raw.tags) && raw.tags.length === 0) item.tags = [];
			const fields = extractCacheFields(item, cutoffUnmetIds);
			const previous = stage.former(arrItemId, item.type);
			const prior = tagDeltaService ? readPrior(previous?.data) : null;
			const compatible = !prior?.source || prior.source === sourceServiceFingerprint;
			const { labels, ready } = tagDeltaService
				? planTags(item, compatible && trustedBaseline ? prior : null, tagIdToName, policy)
				: { labels: undefined, ready: false };
			const data = JSON.stringify({
				...item,
				_arrDashboardSource: { serviceFingerprint: sourceServiceFingerprint },
				_arrDashboardEvidence: arrPolicyEvidenceFromRaw(raw, service),
				_arrDashboardLabels: labels,
			});
			stage.add({
				arrItemId,
				itemType: item.type,
				...fields,
				data,
				triggerLabels: ready,
				clearCorrelation:
					service === "radarr" &&
					item.type === "movie" &&
					!!previous &&
					(!compatible ||
						movieCorrelationFingerprintChanged(
							previous.data ? extractMovieFingerprint(previous.data) : null,
							data,
						)),
			});
			// A complete add + import can occur between polls. New rows require
			// a completed baseline and a newer ARR addition timestamp.
			if (
				trustedBaseline &&
				fields.hasFile &&
				compatible &&
				(previous ? !previous.hasFile : since && fields.arrAddedAt && fields.arrAddedAt > since)
			) {
				transitions.push(
					JSON.stringify([
						item.type,
						arrItemId,
						previous?.id ?? null,
						previous?.hasFile ?? null,
						true,
					]),
				);
				downloads.push({ title: item.title, itemType: item.type });
			}
			if (stage.size % 250 === 0) await yieldLoop();
		}
		log.debug(
			{ instanceId: instance.id, itemCount: stage.size },
			"Streamed items from ARR instance",
		);
		const candidate = stage;
		const transitionKey = createHash("sha256")
			.update(
				JSON.stringify([
					"library-download-v1",
					instance.userId,
					instance.id,
					sourceServiceFingerprint,
					syncStatus.id,
					previousFullSync,
					transitions.sort(),
				]),
			)
			.digest("hex");
		// UUIDv8 with RFC variant bits. The opaque id binds the owner, parent
		// publication and exact changed keys without persisting provider data.
		const publicationId = `${transitionKey.slice(0, 8)}-${transitionKey.slice(8, 12)}-8${transitionKey.slice(13, 16)}-a${transitionKey.slice(17, 20)}-${transitionKey.slice(20, 32)}`;
		let disposition: LibraryNotificationPublication["disposition"];
		const publicationStart = Date.now();
		let entered = publicationStart;
		let wake: (() => Promise<void>) | undefined;
		const published = await withSqliteTransactionWriteIntent(() =>
			withIsolatedRuntimePrismaTransaction(
				prisma,
				async (tx) => {
					entered = Date.now();
					const counts = await publishLibrary(
						tx,
						candidate,
						instance.id,
						sourceCapturedAt,
						deps.dbProvider,
					);
					if (downloads.length && deps.admitDownloads) {
						const handoff: LibraryNotificationPublication = {
							tx,
							publicationId,
							afterCommit: (action) => {
								wake = action;
							},
						};
						await deps.admitDownloads({ newDownloads: downloads }, handoff);
						disposition = handoff.disposition;
					}
					const completed = Math.max(Date.now(), (previousFullSync?.getTime() ?? 0) + 1);
					const durationMs = completed - startTime;
					await tx.librarySyncStatus.update({
						where: {
							instanceId: instance.id,
							syncInProgress: true,
							updatedAt: attempt,
							lastFullSync: previousFullSync,
							instance: { is: sourceMatches(instance) },
						},
						data: {
							lastFullSync: new Date(completed),
							syncInProgress: false,
							lastSyncDurationMs: durationMs,
							lastError: null,
							itemCount: candidate.size,
						},
					});
					return { ...counts, durationMs };
				},
				{ isolationLevel: "Serializable", timeout: 60_000 },
			),
		);
		admitted = false;
		const publishedAt = Date.now();
		Object.assign(result, published, {
			itemsProcessed: candidate.size,
			success: true,
			newDownloads: downloads,
		});
		const durationMs = published.durationMs;
		logMemoryPhase(log, instance.id, "after-batch-writes");
		// Only a known commit can wake the durable outbox or claim a pending
		// label. On an uncertain return, normal recovery reads committed state.
		if (wake) await wake().catch((err) => log.warn({ err }, "Notification work remains pending"));
		let triggeredCount = 0;
		for (const row of candidate.labels()) {
			try {
				triggeredCount += await dispatchTags(deps, instance, row, tagIdToName, sourceCapturedAt);
			} catch (err) {
				log.warn(
					{ err, arrItemId: row.arrItemId, instanceId: instance.id },
					"Label change requires reconciliation",
				);
			}
		}
		if (triggeredCount)
			log.info(
				{ instanceId: instance.id, triggeredCount },
				"Library sync delta fired Label Sync rule triggers",
			);

		log.info(
			{
				instanceId: instance.id,
				instanceName: instance.label,
				itemsProcessed: result.itemsProcessed,
				stageBytes: candidate.bytes,
				publicationMs: publishedAt - entered,
				writerWaitMs: entered - publicationStart,
				collectionMs: publicationStart - startTime,
				rebuiltBaseline: !trustedBaseline,
				notificationDisposition: disposition,
				itemsAdded: result.itemsAdded,
				itemsUpdated: result.itemsUpdated,
				itemsRemoved: result.itemsRemoved,
				durationMs,
			},
			"Library sync completed successfully",
		);
	} catch (error) {
		const durationMs = Date.now() - startTime;
		const errorMessage = getErrorMessage(error, "Unknown error");

		result.durationMs = durationMs;
		result.error = errorMessage;

		for (let retry = 0; admitted && retry < 5; retry++) {
			try {
				await withSqliteTransactionWriteIntent(() =>
					withIsolatedRuntimePrismaTransaction(prisma, (tx) =>
						tx.librarySyncStatus.update({
							where: { instanceId: instance.id, updatedAt: attempt, syncInProgress: true },
							data: {
								syncInProgress: false,
								lastError: errorMessage,
							},
						}),
					),
				);
				break;
			} catch (updateError) {
				if (!isTransientStatusWriteError(updateError) || retry === 4) {
					log.error({ err: updateError }, "Failed to update sync status with error");
					break;
				}
				await new Promise<void>((resolve) => setTimeout(resolve, 50 * 2 ** retry));
			}
		}

		log.error(
			{ err: error, instanceId: instance.id, instanceName: instance.label },
			"Library sync failed",
		);
	} finally {
		stage?.close();
	}

	return result;
}
