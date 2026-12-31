import { createHash } from "node:crypto";
import { JSONParser, TokenType } from "@streamparser/json";
import { z } from "zod";
import type { RawArrRequestFailureObservation } from "../arr/client-factory.js";

import {
	isSupportedSonarrMissingVersion,
	STOCK_SONARR_V5_VERSION,
	type SupportedSonarrMissingVersion,
	sonarrMissingApi,
} from "./sonarr-missing-version.js";

const PAGE_SIZE = 500;
const MAX_PAGES = 6;
const MAX_CATALOG_SIZE = 8192;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
const MAX_READS = 3 + 2 * MAX_PAGES;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const DEADLINE_MS = 8000;

const providerId = z.number().int().positive().max(2147483647);
const versionSchema = z.object({ appName: z.literal("Sonarr"), version: z.string() });
const catalogSeries = z.object({ id: providerId });
const wantedIdentitySchema = z.object({ id: providerId, seriesId: providerId });
const wantedSchema = z.object({
	page: z.number().int().positive(),
	pageSize: z.number().int().positive().max(PAGE_SIZE),
	totalRecords: z
		.number()
		.int()
		.nonnegative()
		.max(PAGE_SIZE * MAX_PAGES),
	records: z.array(z.unknown()).max(PAGE_SIZE),
});

export type WantedCoverageBookmark = Readonly<{ witness: string; after: number }>;

export type WantedCatalogCursor = Readonly<{ after: number; through: number }>;

/** Choose from a previously witnessed, sorted series catalog. */
export function selectWantedSeriesScope(series: readonly number[], cursor?: WantedCatalogCursor) {
	if (cursor) {
		const next = series.find((id) => id > cursor.after && id <= cursor.through);
		if (next !== undefined) {
			return { seriesId: next, cursor: { after: next, through: cursor.through }, wrapped: false };
		}
	}

	const first = series[0];
	const last = series.at(-1);
	if (first === undefined || last === undefined) return null;
	return {
		seriesId: first,
		cursor: { after: first, through: last },
		wrapped: cursor !== undefined,
	};
}

type Scope = {
	catalogSeries: number;
	seriesId: number;
	bookmark: WantedCoverageBookmark;
	bookmarkReset: boolean;
	wrapped: boolean;
};
type UnavailableReason =
	| "provider-unavailable"
	| "unsupported-version"
	| "catalog-unavailable"
	| "catalog-empty"
	| "scope-unavailable"
	| "connection-changed";
export type WantedCoverage =
	| ({ status: "scoped"; globalCoverage: "incomplete"; observedEpisodes: number } & Scope)
	| {
			status: "unavailable";
			globalCoverage: "incomplete";
			reason: UnavailableReason;
			bookmark: null;
	  }
	| ({ status: "unavailable"; globalCoverage: "incomplete"; reason: "scope-unavailable" } & Scope);

export function wantedCoverageUnavailable(reason: UnavailableReason): WantedCoverage {
	return { status: "unavailable", globalCoverage: "incomplete", reason, bookmark: null };
}

export type ScopedWantedReadObservation = {
	pass: "initial" | "confirmation";
	page: number;
	reason:
		| "local-read-limit"
		| "read-admission"
		| "runtime"
		| "local-deadline"
		| "local-entry-gate"
		| "request-rejected"
		| "http-status"
		| "response-unusable"
		| "body-read"
		| "byte-limit"
		| "decode"
		| "page-envelope"
		| "row-evidence"
		| "page-limit"
		| NonNullable<RawArrRequestFailureObservation["reason"]>;
	rawRequestInvoked: boolean;
	httpStatus?: number;
	pageSize?: number;
	totalRecords?: number;
};

export type SonarrMissingSelectionObservation = {
	providerVersion?: SupportedSonarrMissingVersion;
	scopedWanted?: ScopedWantedReadObservation;
};

type ReadResponse = (
	path: string,
	remainingMs: number,
	observation?: ScopedWantedReadObservation,
) => Promise<Response>;

class ResponseByteLimitExceeded extends Error {}

function makeBoundedReader(read: ReadResponse, operationDeadline = Infinity, maxReads = MAX_READS) {
	const deadline = Math.min(operationDeadline, performance.now() + DEADLINE_MS);
	let reads = 0;
	let bytes = 0;
	const remaining = () => Math.floor(deadline - performance.now());
	return async (
		path: string,
		maxBytes: number,
		consume: (chunk: Uint8Array) => void,
		observation?: ScopedWantedReadObservation,
	) => {
		if (reads === maxReads) throw new Error("Diagnostic read limit");
		if (observation) observation.reason = "local-deadline";
		if (remaining() <= 0) throw new Error("Diagnostic read limit");
		reads++;
		if (observation) observation.reason = "request-rejected";
		const timeout = Math.max(1, remaining());
		const response = observation
			? await read(path, timeout, observation)
			: await read(path, timeout);
		const ok = response.ok;
		if (observation) {
			const status = response.status;
			if (Number.isInteger(status) && status >= 100 && status <= 599) {
				observation.httpStatus = status;
			}
			observation.reason = ok ? "response-unusable" : "http-status";
		}
		if (!ok || !response.body) {
			void response.body?.cancel().catch(() => {});
			throw new Error("Diagnostic response unavailable");
		}
		if (observation) observation.reason = "body-read";
		const reader = response.body.getReader();
		let responseBytes = 0;
		let finished = false;
		try {
			if (observation) observation.reason = "local-deadline";
			while (remaining() > 0) {
				if (observation) observation.reason = "body-read";
				const result = await reader.read();
				if (observation) observation.reason = "local-deadline";
				if (remaining() <= 0) throw new Error("Diagnostic time limit");
				if (result.done) {
					finished = true;
					break;
				}
				responseBytes += result.value.byteLength;
				bytes += result.value.byteLength;
				if (observation) observation.reason = "byte-limit";
				if (bytes > MAX_TOTAL_BYTES) throw new Error("Diagnostic byte limit");
				if (responseBytes > maxBytes) {
					throw new ResponseByteLimitExceeded("Diagnostic byte limit");
				}
				if (observation) observation.reason = "decode";
				consume(result.value);
				if (observation) observation.reason = "local-deadline";
			}
			if (!finished || remaining() <= 0) throw new Error("Diagnostic time limit");
		} finally {
			if (!finished) void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	};
}

type ReadBody = ReturnType<typeof makeBoundedReader>;

async function readJson(
	read: ReadBody,
	path: string,
	observation?: ScopedWantedReadObservation,
): Promise<unknown> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const chunks: string[] = [];
	await read(
		path,
		MAX_RESPONSE_BYTES,
		(chunk) => {
			chunks.push(decoder.decode(chunk, { stream: true }));
		},
		observation,
	);
	if (observation) observation.reason = "decode";
	chunks.push(decoder.decode());
	return JSON.parse(chunks.join(""));
}

async function readCatalog(read: ReadBody): Promise<number[]> {
	const ids = new Set<number>();
	const parser = new JSONParser({ paths: ["$.*"], keepStack: false });
	let rootSeen = false;
	parser.onToken = ({ token }) => {
		if (rootSeen) return;
		rootSeen = true;
		if (token !== TokenType.LEFT_BRACKET) throw new Error("Expected series catalog array");
	};
	parser.onValue = ({ value }) => {
		const { id } = catalogSeries.parse(value);
		if (ids.size === MAX_CATALOG_SIZE || ids.has(id)) {
			throw new Error("Unproven series catalog identity");
		}
		ids.add(id);
	};
	await read("/api/v5/series", MAX_CATALOG_BYTES, (chunk) => parser.write(chunk));
	if (!parser.isEnded) parser.end();
	if (!rootSeen || !parser.isEnded) throw new Error("Incomplete series catalog");
	return [...ids].sort((a, b) => a - b);
}

async function readScope<T>(
	read: ReadBody,
	mode: "missing" | "cutoff",
	seriesId: number,
	project: (record: unknown) => T,
	observation?: SonarrMissingSelectionObservation,
	pass: ScopedWantedReadObservation["pass"] = "initial",
): Promise<Map<number, T>> {
	let total: number | undefined;
	let pageSize: number | undefined;
	const seen = new Map<number, T>();
	for (let page = 1; page <= MAX_PAGES; page++) {
		const evidence: ScopedWantedReadObservation | undefined = observation
			? { pass, page, reason: "local-read-limit", rawRequestInvoked: false }
			: undefined;
		if (observation) observation.scopedWanted = evidence;
		const query = new URLSearchParams({
			seriesIds: String(seriesId),
			page: String(page),
			pageSize: String(PAGE_SIZE),
			sortKey: "airDateUtc",
			sortDirection: "descending",
			monitored: "true",
		});
		const body = await readJson(read, `/api/v5/wanted/${mode}?${query}`, evidence);
		if (evidence) evidence.reason = "page-envelope";
		const result = wantedSchema.parse(body);
		if (evidence) {
			evidence.pageSize = result.pageSize;
			evidence.totalRecords = result.totalRecords;
		}
		total ??= result.totalRecords;
		pageSize ??= result.pageSize;
		const expectedPageCount = Math.min(pageSize, total - seen.size);
		if (
			result.page !== page ||
			result.totalRecords !== total ||
			result.pageSize !== pageSize ||
			result.records.length !== expectedPageCount
		)
			throw new Error("Incomplete scoped inventory");
		if (evidence) evidence.reason = "row-evidence";
		for (const raw of result.records) {
			const record = wantedIdentitySchema.parse(raw);
			if (record.seriesId !== seriesId || seen.has(record.id)) {
				throw new Error("Unproven scoped identity");
			}
			seen.set(record.id, project(raw));
		}
		if (seen.size === total) {
			if (observation) delete observation.scopedWanted;
			return seen;
		}
		if (evidence) evidence.reason = "page-limit";
	}
	throw new Error("Scoped page limit");
}

/**
 * Compare two observations of one series. The reader owns the shared request,
 * byte and deadline limits. Project only bounded fields and compare all fields
 * needed by the caller. Matching observations do not authorize a command.
 */
export async function readConfirmedWantedScope<T>(
	read: ReadBody,
	mode: "missing" | "cutoff",
	seriesId: number,
	project: (record: unknown) => T,
	agree: (first: T, second: T) => boolean,
	observation?: SonarrMissingSelectionObservation,
): Promise<ReadonlyMap<number, T>> {
	const first = await readScope(read, mode, seriesId, project, observation);
	const confirmed = await readScope(read, mode, seriesId, project, observation, "confirmation");
	if (first.size !== confirmed.size) throw new Error("Scoped membership or evidence changed");
	for (const [id, value] of confirmed) {
		if (!first.has(id) || !agree(first.get(id) as T, value)) {
			throw new Error("Scoped membership or evidence changed");
		}
	}
	return first;
}

const monitoredMissingEpisode = z.object({
	seasonNumber: z.number().int().nonnegative().max(2147483647),
	episodeNumber: z.number().int().nonnegative().max(2147483647),
	airDateUtc: z.iso.datetime({ offset: true }),
	monitored: z.literal(true),
	hasFile: z.literal(false),
	episodeFileId: z.literal(0).optional(),
	episodeFile: z.null().optional(),
});

function missingEpisodeFields(raw: unknown) {
	const { seasonNumber, episodeNumber, airDateUtc, episodeFileId } =
		monitoredMissingEpisode.parse(raw);
	return { seasonNumber, episodeNumber, airDateUtc, episodeFileId };
}

/** Recheck one already-nominated series without purchasing another discovery page. */
export async function readFreshMonitoredMissingScope(
	fetch: ReadResponse,
	seriesId: number,
	operationDeadline: number,
	broadPage?: DiscoveryPage,
) {
	const read = makeBoundedReader(fetch, operationDeadline, MAX_PAGES);
	if (broadPage) {
		const fresh = await readWantedDiscoveryPage(read, broadPage.page, "v3");
		confirmDiscovery(broadPage, fresh);
		return broadSeriesEpisodes(fresh, seriesId);
	}
	return readScope(read, "missing", seriesId, missingEpisodeFields);
}

/** Witness episode fields used by Missing selection. Series policy and dispatch require separate checks. */
export function readConfirmedMonitoredMissingScope(
	read: ReadBody,
	seriesId: number,
	observation?: SonarrMissingSelectionObservation,
) {
	return readConfirmedWantedScope(
		read,
		"missing",
		seriesId,
		missingEpisodeFields,
		(first, second) =>
			first.seasonNumber === second.seasonNumber &&
			first.episodeNumber === second.episodeNumber &&
			first.airDateUtc === second.airDateUtc &&
			first.episodeFileId === second.episodeFileId,
		observation,
	);
}

const monitoredMissingSeries = z.object({
	id: providerId,
	monitored: z.literal(true),
	tags: z.array(providerId).nullable(),
	qualityProfileId: providerId,
	status: z.enum(["continuing", "ended", "upcoming"]),
	year: z.number().int().nonnegative().max(2147483647),
});

async function readMonitoredMissingSeries(read: ReadBody, seriesId: number) {
	const path = `/api/v5/series/${seriesId}`;
	const series = monitoredMissingSeries.parse(await readJson(read, path));
	if (series.id !== seriesId) throw new Error("Unproven scoped series identity");
	return {
		tags: (series.tags ?? []).sort((first, second) => first - second),
		qualityProfileId: series.qualityProfileId,
		status: series.status,
		year: series.year,
	};
}

/** Verify the bounded set of provider fields needed by one series' Missing selection. */
export async function readConfirmedSonarrMissingSelectionScope(
	read: ReadBody,
	seriesId: number,
	observation?: SonarrMissingSelectionObservation,
) {
	const series = await readMonitoredMissingSeries(read, seriesId);
	const episodes = await readConfirmedMonitoredMissingScope(read, seriesId, observation);
	const confirmed = await readMonitoredMissingSeries(read, seriesId);
	if (
		series.qualityProfileId !== confirmed.qualityProfileId ||
		series.status !== confirmed.status ||
		series.year !== confirmed.year ||
		series.tags.length !== confirmed.tags.length ||
		series.tags.some((tag, index) => tag !== confirmed.tags[index])
	) {
		throw new Error("Scoped series policy changed");
	}
	return { series, episodes };
}

async function readWitnessedSonarrCatalog(read: ReadBody, mode: "missing" | "cutoff") {
	try {
		const version = versionSchema.parse(await readJson(read, "/api/v3/system/status"));
		const supported =
			mode === "missing"
				? isSupportedSonarrMissingVersion(version.version) &&
					sonarrMissingApi(version.version) === "v5"
				: version.version === STOCK_SONARR_V5_VERSION;
		if (!supported) return { status: "unavailable", reason: "unsupported-version" } as const;
	} catch {
		return { status: "unavailable", reason: "provider-unavailable" } as const;
	}

	try {
		const series = await readCatalog(read);
		const confirmed = await readCatalog(read);
		if (series.length !== confirmed.length || series.some((id, i) => id !== confirmed[i])) {
			return { status: "unavailable", reason: "catalog-unavailable" } as const;
		}
		const through = series.at(-1);
		if (through === undefined) return { status: "unavailable", reason: "catalog-empty" } as const;
		return { status: "witnessed", series, through } as const;
	} catch {
		return { status: "unavailable", reason: "catalog-unavailable" } as const;
	}
}

const wantedDiscoveryPageSchema = wantedSchema.extend({
	totalRecords: z.number().int().nonnegative().max(2147483647),
});
const MAX_DISCOVERY_PAGE = Math.ceil(2147483647 / PAGE_SIZE);

// The catalog slot was previously a positive series-ID range. Use a distinctly
// encoded hint in the same row: page number and negated last nominated series ID.
export function isWantedDiscoveryCursor(position: WantedCatalogCursor) {
	return (
		Number.isInteger(position.after) &&
		position.after >= 1 &&
		position.after <= MAX_DISCOVERY_PAGE &&
		Number.isInteger(position.through) &&
		position.through <= 0 &&
		position.through >= -2147483647
	);
}

async function readWantedDiscoveryPage(read: ReadBody, page: number, api: "v3" | "v5") {
	const query = new URLSearchParams({
		page: String(page),
		pageSize: String(PAGE_SIZE),
		sortKey: "series.sortTitle",
		sortDirection: "ascending",
		monitored: "true",
	});
	const result = wantedDiscoveryPageSchema.parse(
		await readJson(read, `/api/${api}/wanted/missing?${query}`),
	);
	const remaining = Math.max(0, result.totalRecords - (page - 1) * PAGE_SIZE);
	if (
		result.page !== page ||
		result.pageSize !== PAGE_SIZE ||
		result.records.length !== Math.min(PAGE_SIZE, remaining)
	) {
		throw new Error("Incomplete Wanted discovery page");
	}
	const membership = new Map<number, number>();
	const episodes = new Map<number, ReturnType<typeof missingEpisodeFields>>();
	for (const raw of result.records) {
		const { id, seriesId } = wantedIdentitySchema.parse(raw);
		if (membership.has(id)) throw new Error("Ambiguous Wanted discovery episode");
		membership.set(id, seriesId);
		if (api === "v3") {
			const row = missingEpisodeFields(raw);
			if (row.episodeFileId !== 0) throw new Error("Unproven Wanted file state");
			episodes.set(id, row);
		}
	}
	return { page, total: result.totalRecords, membership, episodes };
}

type DiscoveryPage = Awaited<ReturnType<typeof readWantedDiscoveryPage>>;

function confirmDiscovery(first: DiscoveryPage, confirmed: DiscoveryPage) {
	if (first.total !== confirmed.total || first.membership.size !== confirmed.membership.size) {
		throw new Error("Wanted discovery membership changed");
	}
	for (const [id, seriesId] of first.membership) {
		if (
			confirmed.membership.get(id) !== seriesId ||
			JSON.stringify(first.episodes.get(id)) !== JSON.stringify(confirmed.episodes.get(id))
		) {
			throw new Error("Wanted discovery membership changed");
		}
	}
}

// Sonarr 4 has no verified series filter. Only rows on the very same
// bounded broad page can nominate work, even in a much larger library.
function broadSeriesEpisodes(page: DiscoveryPage, seriesId: number) {
	return new Map([...page.episodes].filter(([id]) => page.membership.get(id) === seriesId));
}

async function readConfirmedDiscoveryPage(read: ReadBody, page: number, api: "v3" | "v5") {
	let first: DiscoveryPage;
	try {
		first = await readWantedDiscoveryPage(read, page, api);
	} catch (error) {
		if (error instanceof ResponseByteLimitExceeded) return { status: "too-large" } as const;
		throw error;
	}
	// If the second observation alone is oversized, the page may have changed.
	// In that case the ordinary unavailable path leaves the position intact.
	const confirmed = await readWantedDiscoveryPage(read, page, api);
	confirmDiscovery(first, confirmed);
	return { ...first, status: "witnessed" } as const;
}

/** A Wanted page nominates one series only. Every selected scope has its own witness. */
export async function readBoundedSonarrMissingSelection(
	fetch: ReadResponse,
	operationDeadline: number,
	cursor?: WantedCatalogCursor,
	observation?: SonarrMissingSelectionObservation,
) {
	const coverage = { globalCoverage: "incomplete" } as const;
	const providerUnavailable = {
		...coverage,
		status: "unavailable",
		reason: "provider-unavailable",
	} as const;
	if (!Number.isFinite(operationDeadline)) return providerUnavailable;
	// v3 uses only status and two broad pages. v5 additionally reads two series
	// details and two complete (at most six pages each) observations of the selected scope.
	const read = makeBoundedReader(fetch, operationDeadline, MAX_READS + 2);
	let providerVersion: SupportedSonarrMissingVersion;
	try {
		const version = versionSchema.parse(await readJson(read, "/api/v3/system/status"));
		if (!isSupportedSonarrMissingVersion(version.version))
			return { ...providerUnavailable, reason: "unsupported-version" } as const;
		providerVersion = version.version;
		if (observation) observation.providerVersion = version.version;
	} catch {
		return providerUnavailable;
	}

	const position = cursor && isWantedDiscoveryCursor(cursor) ? cursor : { after: 1, through: 0 };
	const page = position.after;
	let discovery: Awaited<ReturnType<typeof readConfirmedDiscoveryPage>>;
	try {
		discovery = await readConfirmedDiscoveryPage(read, page, sonarrMissingApi(providerVersion));
	} catch {
		return { ...coverage, status: "unavailable", reason: "discovery-unavailable" } as const;
	}
	if (discovery.status === "too-large") {
		// No membership was observed. Move only the scheduling position so an
		// oversized page cannot prevent a later run from trying other pages.
		return {
			...coverage,
			status: "unavailable",
			reason: "discovery-page-too-large",
			cursor: { after: page < MAX_DISCOVERY_PAGE ? page + 1 : 1, through: 0 },
		} as const;
	}
	const candidates = [...new Set(discovery.membership.values())]
		.filter((id) => id > -position.through)
		.sort((a, b) => a - b);
	const [seriesId, nextSeries] = candidates;
	const nextPage = { after: page * PAGE_SIZE < discovery.total ? page + 1 : 1, through: 0 };
	if (seriesId === undefined) {
		return {
			...coverage,
			status: "unavailable",
			reason: "discovery-empty",
			cursor: nextPage,
		} as const;
	}

	const selected = {
		...coverage,
		seriesId,
		cursor: nextSeries === undefined ? nextPage : { after: page, through: -seriesId },
	};
	if (sonarrMissingApi(providerVersion) === "v3") {
		return {
			...selected,
			status: "scoped",
			providerVersion,
			scope: { episodes: broadSeriesEpisodes(discovery, seriesId) },
			broadPage: discovery,
		} as const;
	}
	const unavailable = { ...selected, status: "unavailable", reason: "scope-unavailable" } as const;
	try {
		const scope = await readConfirmedSonarrMissingSelectionScope(read, seriesId, observation);
		for (const [id, memberSeries] of discovery.membership) {
			if (memberSeries === seriesId && !scope.episodes.has(id)) return unavailable;
		}
		return { ...selected, status: "scoped", scope, providerVersion } as const;
	} catch {
		return unavailable;
	}
}

/** Observe one scope only. This never provides a complete hunt inventory or command permission. */
export async function observeWantedCoverage(
	fetch: ReadResponse,
	connectionWitness: string,
	mode: "missing" | "cutoff",
	bookmark?: WantedCoverageBookmark,
): Promise<WantedCoverage> {
	const read = makeBoundedReader(fetch);
	const catalog = await readWitnessedSonarrCatalog(read, mode);
	if (catalog.status === "unavailable") return wantedCoverageUnavailable(catalog.reason);
	const { series, through } = catalog;

	const witness = createHash("sha256")
		.update(JSON.stringify([connectionWitness, mode, series]))
		.digest("hex");
	const previous =
		bookmark?.witness === witness && series.includes(bookmark.after) ? bookmark.after : undefined;
	const selected = selectWantedSeriesScope(
		series,
		previous === undefined ? undefined : { after: previous, through },
	);
	if (!selected) return wantedCoverageUnavailable("catalog-empty");

	const { seriesId, wrapped } = selected;
	const scope = {
		catalogSeries: series.length,
		seriesId,
		bookmark: { witness, after: seriesId },
		bookmarkReset: bookmark !== undefined && previous === undefined,
		wrapped,
	};
	try {
		const observation = await readConfirmedWantedScope(read, mode, seriesId, () => null, Object.is);
		return {
			...scope,
			status: "scoped",
			globalCoverage: "incomplete",
			observedEpisodes: observation.size,
		};
	} catch {
		return {
			...scope,
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "scope-unavailable",
		};
	}
}
