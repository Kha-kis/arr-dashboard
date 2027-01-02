/**
 * Plex Media Server API Client
 *
 * Standalone client for the Plex API using X-Plex-Token header authentication.
 * Plex returns JSON when Accept: application/json is set.
 */

import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";
import type { ClientInstanceData } from "../arr/client-factory.js";
import type { Encryptor } from "../auth/encryption.js";
import {
	hasNativeInventoryExternalIds,
	type NativeInventoryExternalIds,
	normalizeNativeExternalId,
	normalizeNativeInventoryExternalIds,
} from "../provider-observation/native-inventory.js";
import { getStoredHttpAuthHeaders } from "../services/http-auth.js";
import { parseUpstreamOrThrow, UpstreamValidationError } from "../validation/parse-upstream.js";
import { historyBindingsDigest } from "./plex-history-identity.js";
import {
	plexAccountsResponseSchema,
	plexActivitiesResponseSchema,
	plexAllLeavesResponseSchema,
	plexEpisodeMediaItemsResponseSchema,
	plexEpisodesResponseSchema,
	plexHistoryResponseSchema,
	plexIdentityResponseSchema,
	plexLabelIdentitySchema,
	plexLibraryDetailSchema,
	plexLibraryGuidItemsResponseSchema,
	plexLibraryItemsResponseSchema,
	plexLibraryMediaItemsResponseSchema,
	plexMetadataTagsResponseSchema,
	plexNativeEpisodeItemsResponseSchema,
	plexNativeLibraryItemsResponseSchema,
	plexOnDeckResponseSchema,
	plexSectionsResponseSchema,
	plexServerInfoResponseSchema,
	plexSessionsResponseSchema,
	plexSettlementSectionsResponseSchema,
	plexTargetMetadataResponseSchema,
} from "./plex-schemas.js";
import { projectSessionMeasurements } from "./plex-session-measurements.js";

// ============================================================================
// Response Types
// ============================================================================

export interface PlexIdentity {
	machineIdentifier: string;
	version: string;
	friendlyName: string;
	platform: string;
}

export interface PlexLibrary {
	key: string; // section ID
	title: string;
	type: string; // "movie" | "show" | "artist"
	agent?: string; // e.g. "tv.plex.agents.movie", "com.plexapp.agents.none"
}

export interface PlexSettlementLibrary extends PlexLibrary {
	uuid: string;
	refreshing: boolean;
	scannedAt: number | null;
	updatedAt: number;
}

export interface PlexActivity {
	type: string;
	Context?: { librarySectionID?: string };
}

export interface PlexGuid {
	id: string; // e.g. "tmdb://12345", "imdb://tt1234567"
}

export interface PlexLibraryItem {
	/** Every credible TMDB candidate on a contradictory inventory binding. */
	rejectedMappings?: number[];
	/** Conflicting playback can disprove a zero even without enrichment. */
	playbackConflict?: true;
	ratingKey: string;
	title: string;
	type: string; // "movie" | "show"
	year?: number;
	userRating?: number; // 0-10 scale
	addedAt?: number; // Unix timestamp
	viewCount?: number;
	lastViewedAt?: number; // Unix timestamp
	thumb?: string; // Plex thumbnail path
	Guid?: PlexGuid[];
	Collection?: Array<{ tag: string }>;
	Label?: Array<{ tag: string }>;
}

export interface PlexCompletePageResult<T> {
	items: T[];
	expectedRawCount: number | null;
	pagesAttempted: number;
	pagesCompleted: number;
	rawObserved: number;
	reason: "page-failure" | null;
}

interface PlexCompletePageResultInternal<T> extends PlexCompletePageResult<T> {
	failureMessage?: string;
}

export interface PlexMovieMediaPart {
	file: string;
	size: number;
}

export interface PlexMovieMediaItem {
	ratingKey: string;
	parts: PlexMovieMediaPart[];
}

export interface PlexEpisodeMediaItem extends PlexMovieMediaItem {
	seasonNumber?: number;
	episodeNumber?: number;
}

export interface PlexSeriesMediaItem {
	ratingKey: string;
	episodes: PlexEpisodeMediaItem[];
}

export class PlexMovieNotFoundError extends Error {
	constructor(tmdbId: number) {
		super(`Plex returned no movie item for TMDb ${tmdbId}`);
		this.name = "PlexMovieNotFoundError";
	}
}

export class PlexSeriesNotFoundError extends Error {
	constructor(tvdbId: number) {
		super(`Plex returned no series item for TVDB ${tvdbId}`);
		this.name = "PlexSeriesNotFoundError";
	}
}

export interface PlexHistoryItem {
	historyKey?: string;
	ratingKey: string;
	/** A same-level movie path is positive evidence only. */
	ratingKeyFallback?: true;
	ratingKeyConflict?: true;
	parentRatingKey?: string;
	grandparentRatingKey?: string;
	/** True only for a blank direct show ID recovered from a canonical same-level key. */
	grandparentKeyFallback?: true;
	/** Ordinary Plex history may omit the direct field and supply a show path. */
	grandparentKeyDerived?: true;
	/** Explicitly blank show plus a /children path. Check conflicts only. */
	grandparentKeyHint?: string;
	/** Never credit a row whose direct and path identities disagree. */
	grandparentKeyConflict?: true;
	title: string;
	grandparentTitle?: string;
	type: string; // "movie" | "episode" | "track"
	viewedAt: number; // Unix timestamp
	accountID: number;
	librarySectionID?: string;
}

export interface PlexAccount {
	id: number;
	name: string;
}

export interface PlexOnDeckItem {
	ratingKey: string;
	parentRatingKey?: string;
	grandparentRatingKey?: string;
	type: string; // "movie" | "episode"
}

export interface PlexSessionItem {
	sessionKey: string;
	ratingKey: string;
	title: string;
	grandparentTitle?: string;
	type: string;
	user: { id: string | null; title: string; thumb?: string };
	player: { title: string; platform: string; product: string; state: string };
	state: "playing" | "paused" | "buffering";
	viewOffset: number;
	duration: number;
	videoDecision: string;
	audioDecision: string;
	videoCodec?: string;
	audioCodec?: string;
	videoResolution?: string;
	bandwidth?: number;
	thumb?: string;
}

export interface PlexEpisodeItem {
	ratingKey: string;
	title: string;
	seasonNumber: number;
	episodeNumber: number;
	viewCount: number;
	lastViewedAt?: number;
}

export interface PlexNativeEpisodeItem {
	ratingKey: string;
	type: "episode";
	title: string;
	grandparentRatingKey: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
}

export interface PlexNativeLibraryItem {
	ratingKey: string;
	type: "movie" | "show" | "collection";
	title: string;
	externalIds?: NativeInventoryExternalIds;
}

export type PlexNativeInventoryPageResult =
	| {
			status: "page";
			domain: "library";
			startIndex: number;
			totalRecordCount: number;
			items: PlexNativeLibraryItem[];
	  }
	| {
			status: "page";
			domain: "episode";
			startIndex: number;
			totalRecordCount: number;
			items: PlexNativeEpisodeItem[];
	  }
	| {
			status: "unavailable";
			reason: "deadline-exceeded" | "provider-unavailable" | "coverage-incomplete";
	  };

/** Current metadata identity needed to bind a historical provider row. */
export interface PlexTargetMetadata {
	ratingKey: string;
	type: "movie" | "show" | "episode";
	guid: string;
	Guid: PlexGuid[];
	librarySectionID: string;
	parentRatingKey?: string;
	grandparentRatingKey?: string;
}

// ============================================================================
// Client Implementation
// ============================================================================

const DEFAULT_TIMEOUT = 15_000;
const SAFETY_PAGE_SIZE = 200;
const CANONICAL_HISTORY_PAGE_SIZE = 500;
// Only overlap long, server-limited walks within the canonical collection budget.
const CAPPED_HISTORY_MIN_PAGES = 100;
const CAPPED_HISTORY_WINDOW = 4;
type HistoryResponse = z.infer<typeof plexHistoryResponseSchema>;
type PendingHistoryRead = {
	start: number;
	take: number;
	reply: Promise<PromiseSettledResult<HistoryResponse>>;
};
// Metadata identifiers are encoded into the URL path rather than paged through
// query parameters. Keep this transport budget independent from result paging
// so large libraries remain verifiable behind bounded URI/proxy limits.
const METADATA_TAG_BATCH_SIZE = 50;
const TARGET_METADATA_BATCH_SIZE = 100;
const SAFETY_MAX_ITEMS = 100_000;
const HISTORY_SORT = "viewedAt:desc";

export function plexExternalIds(
	guids: readonly PlexGuid[] | undefined,
): NativeInventoryExternalIds {
	const tmdb: unknown[] = [];
	const tvdb: unknown[] = [];
	for (const guid of guids ?? []) {
		const match = guid.id.trim().match(/^(tmdb|tvdb):\/\/(.+)$/i);
		if (!match) continue;
		const id = normalizeNativeExternalId(match[2]);
		if (id === undefined) continue;
		(match[1]?.toLowerCase() === "tmdb" ? tmdb : tvdb).push(id);
	}
	return normalizeNativeInventoryExternalIds({ tmdb, tvdb });
}

type LibraryDetail = NonNullable<
	z.infer<typeof plexMetadataTagsResponseSchema>["MediaContainer"]["Metadata"]
>[number];
type SectionItem = NonNullable<
	z.infer<typeof plexLibraryItemsResponseSchema>["MediaContainer"]["Metadata"]
>[number];

// Retain candidates even when a malformed detail would fail the strict
// enrichment schema. Otherwise another row could look like the only copy.
function candidateGuids(item: SectionItem | LibraryDetail | undefined) {
	const ids: string[] = [];
	if (typeof item?.guid === "string") ids.push(item.guid);
	if (Array.isArray(item?.Guid))
		for (const entry of item.Guid) {
			if (typeof entry?.id === "string") ids.push(entry.id);
		}
	return ids.map((id) => id.trim().toLowerCase());
}

/** The initial inventory and its verification already read details for
 * labels. Join by the requested key, never by position, title or year. */
function libraryFields(sectionId: string, item: SectionItem, raw?: LibraryDetail) {
	const fields: Pick<
		PlexLibraryItem,
		"Guid" | "viewCount" | "lastViewedAt" | "rejectedMappings" | "playbackConflict"
	> = {
		Guid: item.Guid?.map(({ id }) => ({ id })),
		viewCount: item.viewCount,
		lastViewedAt: item.lastViewedAt,
	};
	const ids = [...candidateGuids(item), ...candidateGuids(raw)];
	const tmdb = ids.filter((id) => id.startsWith("tmdb:"));
	const candidates = new Set<number>();
	for (const id of tmdb) {
		const match = /^tmdb:\/\/([1-9]\d*)$/.exec(id);
		const number = normalizeNativeExternalId(match?.[1]);
		if (number) candidates.add(number);
	}
	const conflicts = ["imdb:", "tvdb:", "tmdb:"].some(
		(scheme) => new Set(ids.filter((id) => id.startsWith(scheme))).size > 1,
	);
	if (
		conflicts ||
		(tmdb.length && candidates.size !== 1) ||
		(raw?.type !== undefined && raw.type !== item.type) ||
		(raw?.librarySectionID !== undefined && String(raw.librarySectionID) !== sectionId) ||
		(item.librarySectionID !== undefined && String(item.librarySectionID) !== sectionId) ||
		(item.guid !== undefined && typeof item.guid !== "string") ||
		(raw?.guid !== undefined && typeof raw.guid !== "string") ||
		(item.guid && raw?.guid && item.guid !== raw.guid) ||
		(raw?.Guid !== undefined &&
			(!Array.isArray(raw.Guid) || raw.Guid.some((g) => typeof g?.id !== "string" || !g.id.trim())))
	) {
		return { rejectedMappings: [...candidates].sort((a, b) => a - b) };
	}
	const parsed = raw && plexLibraryDetailSchema.safeParse(raw);
	if (parsed?.success) {
		const detail = parsed.data;
		const detailed = detail.Guid.filter((g) => /^tmdb:/i.test(g.id.trim()));
		if (detailed.length === 1 && candidates.size === 1) {
			if (!fields.Guid?.some(({ id }) => /^tmdb:/i.test(id.trim()))) {
				fields.Guid = [...(fields.Guid ?? []), { id: detailed[0]!.id.trim().toLowerCase() }];
			}
			fields.viewCount ??= detail.viewCount;
			fields.lastViewedAt ??= detail.lastViewedAt;
		}
	}
	// Failure to confirm an ID does not rule it out as a second copy.
	if (
		(item.type === "movie" || item.type === "show") &&
		candidates.size &&
		!plexExternalIds(fields.Guid).tmdb?.length
	) {
		return { rejectedMappings: [...candidates] };
	}
	// A detail can contradict the list even if it cannot supply new facts.
	if (
		(raw?.viewCount !== undefined && raw.viewCount !== (fields.viewCount ?? 0)) ||
		(raw?.lastViewedAt !== undefined && raw.lastViewedAt !== fields.lastViewedAt)
	) {
		return {
			...fields,
			playbackConflict: true as const,
			viewCount: undefined,
			lastViewedAt: undefined,
		};
	}
	if (fields.viewCount === 0 && fields.lastViewedAt !== undefined) fields.viewCount = undefined;
	return fields;
}
function validNativeInventoryContainer<T extends { ratingKey: string }>(
	container: { offset: number; size: number; totalSize: number; Metadata?: T[] },
	startIndex: number,
	limit: number,
): boolean {
	const items = container.Metadata ?? [];
	if (
		container.offset !== startIndex ||
		container.size !== items.length ||
		container.totalSize > SAFETY_MAX_ITEMS ||
		startIndex > container.totalSize ||
		items.length > limit ||
		startIndex + items.length > container.totalSize ||
		(items.length === 0 && startIndex < container.totalSize)
	)
		return false;
	return new Set(items.map((item) => item.ratingKey)).size === items.length;
}

function logPlexNativePageTiming(
	log: FastifyBaseLogger,
	domain: "library" | "episode",
	rows: number,
	elapsedMs: number,
	status: "complete" | "failed",
): void {
	try {
		log.info?.(
			{ category: "native-inventory-page-timing", domain, rows, elapsedMs, status },
			"Plex native inventory page read timing",
		);
	} catch {
		// Diagnostic telemetry cannot change the provider-read result.
	}
}

type PlexNativeReadPhase = "request" | "fetch" | "body" | "validation" | "normalization";

/** Only exact same-level paths, including Plex's ordinary children endpoint. */
function extractRatingKey(path: string | undefined | null): string | undefined {
	return path?.match(/^\/library\/metadata\/([1-9]\d*)(?:\/children)?$/)?.[1];
}

/** A history path may stand in for a blank direct ID only in this exact form. */
function canonicalHistoryMediaId(path: string | undefined | null): string | undefined {
	return path?.match(/^\/library\/metadata\/([1-9]\d*)$/)?.[1];
}

export type PlexReadPhase =
	| "identity"
	| "activities"
	| "sections"
	| "accounts"
	| "library"
	| "history"
	| "on-deck"
	| "metadata"
	| "other";

export type PlexHistoryReadStats = {
	pages: number;
	rows: number;
	keyGaps: number;
	duplicates: number;
	cappedPages: number;
};

export type PlexReadContext = {
	collectionId?: ReturnType<typeof import("node:crypto").randomUUID>;
	beginTerminalCollection?: () => void;
	historyStats?: (verification: boolean) => PlexHistoryReadStats;
	signal: AbortSignal;
	onRequest: (phase: PlexReadPhase) => void;
};

function readPhase(path: string): PlexReadPhase {
	const pathname = path.split("?")[0];
	if (pathname === "/identity") return "identity";
	if (pathname === "/activities") return "activities";
	if (pathname === "/library/sections") return "sections";
	if (pathname === "/accounts") return "accounts";
	if (pathname?.startsWith("/library/sections/")) return "library";
	if (pathname?.startsWith("/status/sessions/history/")) return "history";
	if (pathname === "/library/onDeck") return "on-deck";
	if (pathname?.startsWith("/library/metadata/")) return "metadata";
	return "other";
}

class PlexReadInterruptedError extends Error {}

class PlexResponseError extends Error {
	constructor(
		readonly status: number,
		statusText: string,
	) {
		super(`Plex API error: HTTP ${status} ${statusText}`);
	}
}

/** Consult only at a failed provider read, never on a mutation or a comparison. */
export function isPlexReadInterruption(error: unknown): boolean {
	return (
		error instanceof PlexReadInterruptedError ||
		(error instanceof DOMException && error.name === "TimeoutError") ||
		(error instanceof PlexResponseError &&
			(error.status === 408 || error.status === 429 || error.status >= 500))
	);
}

export class PlexClient {
	private largeHistoryPagesRejected = false;
	private readonly baseUrl: string;
	private readonly token: string;
	private readonly log: FastifyBaseLogger;
	private readonly timeout: number;
	private readonly httpAuthHeaders: Record<string, string>;
	private readonly ordinaryReadFlights = new Map<string, Promise<unknown>>();
	constructor(
		baseUrl: string,
		token: string,
		log: FastifyBaseLogger,
		timeout = DEFAULT_TIMEOUT,
		httpAuthHeaders: Record<string, string> = {},
		private readonly readContext?: PlexReadContext,
	) {
		this.baseUrl = baseUrl.replace(/\/$/, "");
		this.token = token;
		this.log = log;
		this.timeout = timeout;
		this.httpAuthHeaders = httpAuthHeaders;
	}

	/**
	 * Get Plex server identity (used for connection testing).
	 * Uses the unauthenticated /identity endpoint (no friendlyName/platform).
	 */
	async getIdentity(): Promise<PlexIdentity> {
		const data = await this.request("/identity", {
			schema: plexIdentityResponseSchema,
		});
		return {
			machineIdentifier: data.MediaContainer.machineIdentifier,
			version: data.MediaContainer.version,
			friendlyName: "",
			platform: "",
		};
	}

	/**
	 * Get full server info including friendlyName and platform.
	 * Uses the authenticated root "/" endpoint which returns richer metadata.
	 */
	async getServerInfo(): Promise<PlexIdentity> {
		const data = await this.request("/", {
			schema: plexServerInfoResponseSchema,
		});
		return {
			machineIdentifier: data.MediaContainer.machineIdentifier,
			version: data.MediaContainer.version,
			friendlyName: data.MediaContainer.friendlyName ?? "",
			platform: data.MediaContainer.platform ?? "",
		};
	}

	/**
	 * Get all library sections.
	 */
	async getLibrarySections(): Promise<PlexLibrary[]> {
		const data = await this.request("/library/sections", {
			schema: plexSectionsResponseSchema,
		});
		const directories = data.MediaContainer.Directory ?? [];
		this.assertCompleteSinglePageContainer(
			data.MediaContainer,
			directories.length,
			"Plex library section inventory",
		);
		return directories.map((d) => ({
			key: d.key,
			title: d.title,
			type: d.type,
			agent: d.agent,
		}));
	}

	/** Strict complete section-state probe used by live settlement authority. */
	async getLibrarySettlementSections(
		options: { uncached?: boolean; timeoutMs?: number } = {},
	): Promise<PlexSettlementLibrary[]> {
		return this.runOrdinaryRead(
			"library-settlement-sections",
			async () => {
				const data = await this.request("/library/sections", {
					schema: plexSettlementSectionsResponseSchema,
					...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
				});
				const directories = data.MediaContainer.Directory ?? [];
				this.assertCompleteSinglePageContainer(
					data.MediaContainer,
					directories.length,
					"Plex library settlement section inventory",
				);
				return directories.map((directory) => ({
					key: directory.key,
					uuid: directory.uuid,
					title: directory.title,
					type: directory.type,
					agent: directory.agent,
					refreshing: directory.refreshing,
					scannedAt: directory.scannedAt,
					updatedAt: directory.updatedAt,
				}));
			},
			options.uncached === true,
		);
	}

	/** Strict complete activity probe used by live settlement authority. */
	async getActivities(
		options: { uncached?: boolean; timeoutMs?: number } = {},
	): Promise<PlexActivity[]> {
		return this.runOrdinaryRead(
			"activities",
			async () => {
				const data = await this.request("/activities", {
					schema: plexActivitiesResponseSchema,
					...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
				});
				const activities = data.MediaContainer.Activity ?? [];
				this.assertCompleteSinglePageContainer(
					data.MediaContainer,
					activities.length,
					"Plex activity inventory",
				);
				return activities.map((activity) => ({
					type: activity.type,
					...(activity.Context ? { Context: activity.Context } : {}),
				}));
			},
			options.uncached === true,
		);
	}

	/**
	 * Get all items from a library section.
	 */
	async getLibraryItems(sectionId: string): Promise<PlexLibraryItem[]> {
		const result = await this.getLibraryItemsWithCoverage(sectionId);
		if (result.reason !== null) {
			throw new Error("Plex safety pagination stopped before the declared total");
		}
		return result.items;
	}

	/**
	 * Get a complete library section with bounded coverage accounting. A page
	 * failure never exposes the rows observed before the failure.
	 */
	async getLibraryItemsWithCoverage(
		sectionId: string,
		onReadFailure?: () => void,
	): Promise<PlexCompletePageResult<PlexLibraryItem>> {
		const pageResult = await this.getCompleteSafetyMetadataWithCoverage(
			`/library/sections/${sectionId}/all?includeGuids=1&includeCollections=1&includeLabels=1`,
			plexLibraryItemsResponseSchema,
			(item) => item.ratingKey,
			onReadFailure,
		);
		if (pageResult.reason !== null) {
			return {
				items: [],
				expectedRawCount: pageResult.expectedRawCount,
				pagesAttempted: pageResult.pagesAttempted,
				pagesCompleted: pageResult.pagesCompleted,
				rawObserved: pageResult.rawObserved,
				reason: pageResult.reason,
			};
		}
		const items = pageResult.items;
		let tags: Awaited<ReturnType<PlexClient["getAuthoritativeMetadataTags"]>>;
		try {
			tags = await this.getAuthoritativeMetadataTags(
				items.map((item) => item.ratingKey),
				undefined,
				onReadFailure,
			);
		} catch {
			return {
				items: [],
				expectedRawCount: pageResult.expectedRawCount,
				pagesAttempted: pageResult.pagesAttempted,
				pagesCompleted: pageResult.pagesCompleted,
				rawObserved: pageResult.rawObserved,
				reason: "page-failure",
			};
		}

		return {
			items: items.map((m) => ({
				ratingKey: m.ratingKey,
				title: m.title,
				type: m.type,
				year: m.year,
				userRating: m.userRating,
				addedAt: m.addedAt,
				...libraryFields(sectionId, m, tags.get(m.ratingKey)?.detail),
				thumb: m.thumb,
				Collection: tags.get(m.ratingKey)?.Collection?.map((c) => ({ tag: c.tag })),
				Label: tags.get(m.ratingKey)?.Label?.map((l) => ({ tag: l.tag })),
			})),
			expectedRawCount: pageResult.expectedRawCount,
			pagesAttempted: pageResult.pagesAttempted,
			pagesCompleted: pageResult.pagesCompleted,
			rawObserved: pageResult.rawObserved,
			reason: null,
		};
	}

	/**
	 * Get the complete native episode inventory for one owned library section.
	 * Mapping and watch metadata are deliberately outside this boundary: native
	 * presence remains observable even when those optional fields are absent.
	 */
	async getNativeEpisodeItemsWithCoverage(
		sectionId: string,
	): Promise<PlexCompletePageResult<PlexNativeEpisodeItem>> {
		const pageResult = await this.getCompleteSafetyMetadataWithCoverage(
			`/library/sections/${encodeURIComponent(sectionId)}/all?type=4`,
			plexNativeEpisodeItemsResponseSchema,
			(item) => item.ratingKey,
		);
		if (pageResult.reason !== null) {
			return {
				items: [],
				expectedRawCount: pageResult.expectedRawCount,
				pagesAttempted: pageResult.pagesAttempted,
				pagesCompleted: pageResult.pagesCompleted,
				rawObserved: pageResult.rawObserved,
				reason: pageResult.reason,
			};
		}

		return {
			items: pageResult.items.map((item) => ({
				ratingKey: item.ratingKey,
				type: item.type,
				title: item.title,
				grandparentRatingKey: item.grandparentRatingKey,
				seasonNumber: item.parentIndex,
				episodeNumber: item.index,
			})),
			expectedRawCount: pageResult.expectedRawCount,
			pagesAttempted: pageResult.pagesAttempted,
			pagesCompleted: pageResult.pagesCompleted,
			rawObserved: pageResult.rawObserved,
			reason: null,
		};
	}

	/**
	 * Get the complete native movie, show, and container inventory for one
	 * owned library section. Container rows are retained for the caller to
	 * account for explicitly when selecting supported media domains.
	 */
	async getNativeLibraryItemsWithCoverage(
		sectionId: string,
	): Promise<PlexCompletePageResult<PlexNativeLibraryItem>> {
		const pageResult = await this.getCompleteSafetyMetadataWithCoverage(
			`/library/sections/${encodeURIComponent(sectionId)}/all?includeGuids=1`,
			plexNativeLibraryItemsResponseSchema,
			(item) => item.ratingKey,
		);
		if (pageResult.reason !== null) {
			return {
				items: [],
				expectedRawCount: pageResult.expectedRawCount,
				pagesAttempted: pageResult.pagesAttempted,
				pagesCompleted: pageResult.pagesCompleted,
				rawObserved: pageResult.rawObserved,
				reason: pageResult.reason,
			};
		}

		return {
			items: pageResult.items.map((item) => {
				const externalIds = plexExternalIds(item.Guid);
				return {
					ratingKey: item.ratingKey,
					type: item.type,
					title: item.title,
					...(hasNativeInventoryExternalIds(externalIds) ? { externalIds } : {}),
				};
			}),
			expectedRawCount: pageResult.expectedRawCount,
			pagesAttempted: pageResult.pagesAttempted,
			pagesCompleted: pageResult.pagesCompleted,
			rawObserved: pageResult.rawObserved,
			reason: null,
		};
	}

	/** Read exactly one validated native page for a checkpointed paired inventory run. */
	async readNativeInventoryPage(input: {
		domain: "library" | "episode";
		sectionId: string;
		startIndex: number;
		limit: number;
		deadlineAt: number;
	}): Promise<PlexNativeInventoryPageResult> {
		if (
			!input.sectionId ||
			input.sectionId.length > 1024 ||
			input.sectionId.includes("\0") ||
			!Number.isSafeInteger(input.startIndex) ||
			input.startIndex < 0 ||
			!Number.isSafeInteger(input.limit) ||
			input.limit < 1 ||
			input.limit > 500 ||
			!Number.isFinite(input.deadlineAt)
		)
			throw new Error("Plex native inventory page input is invalid");
		if (Date.now() >= input.deadlineAt) {
			return { status: "unavailable", reason: "deadline-exceeded" };
		}
		const url = new URL(
			`/library/sections/${encodeURIComponent(input.sectionId)}/all`,
			"http://plex.invalid",
		);
		if (input.domain === "library") url.searchParams.set("includeGuids", "1");
		else url.searchParams.set("type", "4");
		url.searchParams.set("X-Plex-Container-Start", String(input.startIndex));
		url.searchParams.set("X-Plex-Container-Size", String(input.limit));
		const path = `${url.pathname}${url.search}`;
		const startedAt = Date.now();
		let phase: PlexNativeReadPhase = "request";
		const reportReadPhase = (next: PlexNativeReadPhase): void => {
			phase = next;
		};
		// Observe a missed transport cap; never cancel or release accepted work.
		const observationDelay =
			Math.min(this.timeout, Math.max(1, input.deadlineAt - Date.now())) + 1_000;
		const domain = input.domain === "library" ? "library" : "episode";
		let observationTimer: ReturnType<typeof setTimeout> | undefined;
		if (
			Number.isFinite(observationDelay) &&
			observationDelay > 1_000 &&
			observationDelay <= 2_147_483_647
		) {
			observationTimer = setTimeout(() => {
				try {
					this.log.warn?.(
						{
							category: "plex-native-read-overdue",
							domain,
							phase,
							elapsedMs: Math.max(0, Date.now() - startedAt),
						},
						"Plex native inventory read exceeded its request window",
					);
				} catch {
					// Diagnostic telemetry cannot change the provider-read result.
				}
			}, observationDelay);
			observationTimer.unref();
		}
		try {
			const timeoutMs = Math.max(1, input.deadlineAt - Date.now());
			if (input.domain === "library") {
				const page = await this.request(path, {
					schema: plexNativeLibraryItemsResponseSchema,
					timeoutMs,
					onReadPhase: reportReadPhase,
				});
				reportReadPhase("normalization");
				const container = page.MediaContainer;
				if (!validNativeInventoryContainer(container, input.startIndex, input.limit)) {
					return { status: "unavailable", reason: "coverage-incomplete" };
				}
				const items = (container.Metadata ?? []).map((item) => {
					const externalIds = plexExternalIds(item.Guid);
					return {
						ratingKey: item.ratingKey,
						type: item.type,
						title: item.title,
						...(hasNativeInventoryExternalIds(externalIds) ? { externalIds } : {}),
					};
				});
				logPlexNativePageTiming(
					this.log,
					input.domain,
					items.length,
					Date.now() - startedAt,
					"complete",
				);
				return {
					status: "page",
					domain: "library",
					startIndex: container.offset,
					totalRecordCount: container.totalSize,
					items,
				};
			}
			const page = await this.request(path, {
				schema: plexNativeEpisodeItemsResponseSchema,
				timeoutMs,
				onReadPhase: reportReadPhase,
			});
			reportReadPhase("normalization");
			const container = page.MediaContainer;
			if (!validNativeInventoryContainer(container, input.startIndex, input.limit)) {
				return { status: "unavailable", reason: "coverage-incomplete" };
			}
			const items = (container.Metadata ?? []).map((item) => ({
				ratingKey: item.ratingKey,
				type: item.type,
				title: item.title,
				grandparentRatingKey: item.grandparentRatingKey,
				seasonNumber: item.parentIndex,
				episodeNumber: item.index,
			}));
			logPlexNativePageTiming(
				this.log,
				input.domain,
				items.length,
				Date.now() - startedAt,
				"complete",
			);
			return {
				status: "page",
				domain: "episode",
				startIndex: container.offset,
				totalRecordCount: container.totalSize,
				items,
			};
		} catch (error) {
			logPlexNativePageTiming(this.log, input.domain, 0, Date.now() - startedAt, "failed");
			return {
				status: "unavailable",
				reason:
					Date.now() >= input.deadlineAt
						? "deadline-exceeded"
						: error instanceof UpstreamValidationError
							? "coverage-incomplete"
							: "provider-unavailable",
			};
		} finally {
			if (observationTimer) clearTimeout(observationTimer);
		}
	}

	async hasMetadataLabel(
		ratingKey: string,
		label: string,
		target: { mediaType: "movie" | "series"; tmdbId: number },
	) {
		const tags = await this.getAuthoritativeMetadataTags([ratingKey], target);
		return tags.get(ratingKey)?.Label?.some((entry) => entry.tag === label) === true;
	}

	private async getAuthoritativeMetadataTags(
		ratingKeys: readonly string[],
		target?: { mediaType: "movie" | "series"; tmdbId: number },
		onReadFailure?: () => void,
	) {
		const tags = new Map<
			string,
			{
				Collection?: Array<{ tag: string }>;
				Label?: Array<{ tag: string }>;
				detail?: LibraryDetail;
			}
		>();
		let nextOffset = 0;
		let failed = false;
		let onlyInterruptedReads = true;
		const hydrate = async () => {
			while (!failed && nextOffset < ratingKeys.length) {
				// Claim synchronously before yielding so workers cannot share a batch.
				const offset = nextOffset;
				nextOffset += METADATA_TAG_BATCH_SIZE;
				try {
					const chunk = ratingKeys.slice(offset, offset + METADATA_TAG_BATCH_SIZE);
					const path = `/library/metadata/${chunk.map(encodeURIComponent).join(",")}?includeCollections=1&includeLabels=1&includeGuids=1`;
					const data = await this.request(path, { schema: plexMetadataTagsResponseSchema });
					const metadata = data.MediaContainer.Metadata ?? [];
					if (data.MediaContainer.size !== metadata.length || metadata.length !== chunk.length) {
						throw new Error("Plex metadata tag inventory was incomplete");
					}
					const expected = new Set(chunk);
					for (const item of metadata) {
						if (!expected.has(item.ratingKey) || tags.has(item.ratingKey)) {
							throw new Error(
								"Plex metadata tag inventory returned an unexpected or duplicate item",
							);
						}
						if (target) {
							const identity = plexLabelIdentitySchema.parse(item);
							const expectedType = target.mediaType === "movie" ? "movie" : "show";
							const tmdb = identity.Guid.map((g) => g.id.trim().toLowerCase()).filter((g) =>
								g.startsWith("tmdb:"),
							);
							const primary = identity.guid?.trim().toLowerCase();
							const desired = `tmdb://${target.tmdbId}`;
							if (
								identity.type !== expectedType ||
								tmdb.length !== 1 ||
								tmdb[0] !== desired ||
								(primary?.startsWith("tmdb:") && primary !== desired)
							) {
								throw new Error("Plex label target changed");
							}
						}
						tags.set(item.ratingKey, {
							...(!target ? { detail: item } : {}),
							...(item.Collection
								? { Collection: item.Collection.map(({ tag }) => ({ tag })) }
								: {}),
							...(item.Label ? { Label: item.Label.map(({ tag }) => ({ tag })) } : {}),
						});
					}
				} catch (error) {
					failed = true;
					onlyInterruptedReads &&= isPlexReadInterruption(error);
				}
			}
		};
		// Two bounded GET workers; drain both even when one rejects its batch.
		await Promise.all([hydrate(), hydrate()]);
		if (failed) {
			if (onlyInterruptedReads) onReadFailure?.();
			throw new Error("Plex metadata tag inventory could not be verified");
		}
		if (tags.size !== ratingKeys.length) {
			throw new Error("Plex metadata tag inventory did not cover every library item");
		}
		return tags;
	}

	private async getCompleteSafetyMetadata<T>(
		path: string,
		schema: z.ZodType<{
			MediaContainer: {
				offset: number;
				size: number;
				totalSize: number;
				Metadata?: T[];
			};
		}>,
		keyOf: (item: T) => string,
	): Promise<T[]> {
		const result = await this.getCompleteSafetyMetadataWithCoverage(path, schema, keyOf);
		if (result.reason !== null) {
			throw new Error(result.failureMessage ?? "Plex safety pagination failed");
		}
		return result.items;
	}

	private async getCompleteSafetyMetadataWithCoverage<T>(
		path: string,
		schema: z.ZodType<{
			MediaContainer: {
				offset: number;
				size: number;
				totalSize: number;
				Metadata?: T[];
			};
		}>,
		keyOf: (item: T) => string,
		onReadFailure?: () => void,
	): Promise<PlexCompletePageResultInternal<T>> {
		const allItems: T[] = [];
		const seenKeys = new Set<string>();
		let expectedTotal: number | null = null;
		let offset = 0;
		let pagesAttempted = 0;
		let pagesCompleted = 0;
		let failureMessage: string | undefined;

		while (expectedTotal === null || offset < expectedTotal) {
			pagesAttempted++;
			const pageUrl = new URL(path, "http://plex.invalid");
			pageUrl.searchParams.set("X-Plex-Container-Start", String(offset));
			pageUrl.searchParams.set("X-Plex-Container-Size", String(SAFETY_PAGE_SIZE));
			let page: {
				MediaContainer: {
					offset: number;
					size: number;
					totalSize: number;
					Metadata?: T[];
				};
			};
			try {
				page = (await this.request(`${pageUrl.pathname}${pageUrl.search}`, {
					schema,
				})) as typeof page;
			} catch (error) {
				if (isPlexReadInterruption(error)) onReadFailure?.();
				failureMessage = "Plex safety pagination page request failed";
				break;
			}
			const container = page.MediaContainer;
			const items = container.Metadata ?? [];

			if (container.offset !== offset || container.size !== items.length) {
				failureMessage = "Plex safety pagination metadata did not match the returned page";
				break;
			}
			if (expectedTotal === null) {
				expectedTotal = container.totalSize;
				if (expectedTotal > SAFETY_MAX_ITEMS) {
					failureMessage = "Plex safety result set is too large to verify completely";
					break;
				}
			} else if (container.totalSize !== expectedTotal) {
				failureMessage = "Plex safety result set changed while it was being paged";
				break;
			}
			if (expectedTotal === null) break;
			if (offset + items.length > expectedTotal) {
				failureMessage = "Plex safety pagination exceeded its declared total";
				break;
			}
			if (items.length === 0 && offset < expectedTotal) {
				failureMessage = "Plex safety pagination stopped before the declared total";
				break;
			}

			let duplicate = false;
			for (const item of items) {
				const key = keyOf(item);
				if (seenKeys.has(key)) {
					duplicate = true;
					break;
				}
				seenKeys.add(key);
				allItems.push(item);
			}
			if (duplicate) {
				failureMessage = "Plex safety pagination returned a duplicate item";
				break;
			}
			pagesCompleted++;
			offset += items.length;
		}

		if (failureMessage || expectedTotal === null || allItems.length !== expectedTotal) {
			return {
				items: [],
				expectedRawCount: expectedTotal,
				pagesAttempted,
				pagesCompleted,
				rawObserved: allItems.length,
				reason: "page-failure",
				...(failureMessage ? { failureMessage } : {}),
			};
		}
		return {
			items: allItems,
			expectedRawCount: expectedTotal,
			pagesAttempted,
			pagesCompleted,
			rawObserved: allItems.length,
			reason: null,
		};
	}

	/**
	 * Return physical media parts grouped by Plex movie item for an exact TMDb
	 * match. The caller uses file identity to distinguish the target from other
	 * items or versions that happen to share the same external ID.
	 */
	async getMovieMediaPartsByTmdbId(tmdbId: number): Promise<PlexMovieMediaItem[]> {
		const params = new URLSearchParams({
			type: "1",
			includeGuids: "1",
			includeMedia: "1",
		});
		// Modern Plex agents use a plex:// primary GUID. Plex's `guid=` query
		// filters only that primary value on current servers, so asking for an
		// alternate tmdb:// GUID returns an empty result even when `Guid` contains
		// the exact identifier. Page the complete movie inventory and perform the
		// authoritative alternate-GUID match below instead.
		const completeItems = await this.getCompleteSafetyMetadata(
			`/library/all?${params.toString()}`,
			plexLibraryMediaItemsResponseSchema,
			(item) => item.ratingKey,
		);
		const items = completeItems.filter((item) =>
			item.Guid?.some((guid) => guid.id === `tmdb://${tmdbId}`),
		);
		if (items.length === 0) {
			throw new PlexMovieNotFoundError(tmdbId);
		}

		return items.map((item) => {
			const parts = (item.Media ?? []).flatMap((media) =>
				(media.Part ?? []).map((part) => ({ file: part.file, size: part.size })),
			);
			if (parts.length === 0) {
				throw new Error(`Plex item ${item.ratingKey} returned no media parts`);
			}
			return { ratingKey: item.ratingKey, parts };
		});
	}

	/**
	 * Return physical media parts grouped by Plex episode for a TV series with
	 * the exact TVDB identifier. Plex stores alternate qualities as multiple
	 * media parts on the episode item, so callers must retain the grouping.
	 */
	async getSeriesEpisodeMediaPartsByTvdbId(tvdbId: number): Promise<PlexSeriesMediaItem[]> {
		// As with movies, TVDB is an alternate GUID under modern Plex agents and
		// cannot safely be used as the server-side primary `guid=` filter.
		const params = new URLSearchParams({
			type: "2",
			includeGuids: "1",
		});
		const shows = await this.getCompleteSafetyMetadata(
			`/library/all?${params.toString()}`,
			plexLibraryGuidItemsResponseSchema,
			(item) => item.ratingKey,
		);
		const exactShows = shows.filter(
			(item) => item.type === "show" && item.Guid?.some((guid) => guid.id === `tvdb://${tvdbId}`),
		);
		if (exactShows.length === 0) {
			throw new PlexSeriesNotFoundError(tvdbId);
		}

		const seriesItems = await Promise.all(
			exactShows.map(async (show) => {
				const completeEpisodes = await this.getCompleteSafetyMetadata(
					`/library/metadata/${encodeURIComponent(show.ratingKey)}/allLeaves?includeMedia=1`,
					plexEpisodeMediaItemsResponseSchema,
					(item) => item.ratingKey,
				);
				const episodes = completeEpisodes.map((item) => ({
					ratingKey: item.ratingKey,
					seasonNumber: item.parentIndex,
					episodeNumber: item.index,
					parts: item.Media.flatMap((media) =>
						media.Part.map((part) => ({ file: part.file, size: part.size })),
					),
				}));
				if (episodes.length === 0) {
					throw new Error(`Plex series item ${show.ratingKey} returned no episode media`);
				}
				return { ratingKey: show.ratingKey, episodes };
			}),
		);
		return seriesItems;
	}

	/**
	 * Get watch history across all users.
	 * Uses /status/sessions/history/all for multi-user history.
	 */
	async getHistory(options?: {
		maxResults?: number;
		requireComplete?: boolean;
	}): Promise<PlexHistoryItem[]> {
		return this.getHistoryPass(options);
	}

	private async getHistoryPass(
		options?: {
			maxResults?: number;
			requireComplete?: boolean;
		},
		verification = false,
	): Promise<PlexHistoryItem[]> {
		const pending: PendingHistoryRead[] = [];
		const window = new AbortController();
		try {
			return await this.readHistoryPages(
				options?.maxResults ?? 5000,
				options?.requireComplete ?? false,
				this.readContext?.historyStats?.(verification),
				pending,
				window.signal,
			);
		} finally {
			// A change in the first range may invalidate watch evidence while
			// leaving the catalog usable. Release only this walk's unused GETs.
			if (pending.length) {
				window.abort();
				await Promise.all(pending.map(({ reply }) => reply));
			}
		}
	}

	private async readHistoryPages(
		maxResults: number,
		requireComplete: boolean,
		stats: PlexHistoryReadStats | undefined,
		pending: PendingHistoryRead[],
		windowSignal: AbortSignal,
	): Promise<PlexHistoryItem[]> {
		const allItems: PlexHistoryItem[] = [];
		// Keep the initial probe and ordinary history reads small. For a large
		// complete walk, batch the remainder without skipping any rechecks.
		// Advance by the response length even when Plex caps the requested size.
		let pageSize = SAFETY_PAGE_SIZE;
		const seenHistoryRows = new Set<string>();
		let expectedTotal: number | undefined;
		let offset = 0;

		const readPage = (start: number, take: number, signal?: AbortSignal) => {
			if (stats) stats.pages++;
			return this.request(
				`/status/sessions/history/all?sort=${HISTORY_SORT}&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${take}`,
				{ schema: plexHistoryResponseSchema, signal },
			);
		};
		let previousLimit: number | undefined;
		let windowWidth: number | undefined;

		while (
			allItems.length < maxResults &&
			(expectedTotal === undefined || allItems.length < expectedTotal)
		) {
			const remaining =
				expectedTotal === undefined
					? maxResults - allItems.length
					: Math.min(maxResults, expectedTotal) - allItems.length;

			// Use disjoint ranges and join the whole window, including on failure.
			// Consume strictly by offset. If a response shortens again, fill only
			// the hole before the next buffered range, never replay a sibling GET.
			if (windowWidth && pending.length === 0) {
				const width = windowWidth;
				const count = Math.min(CAPPED_HISTORY_WINDOW, Math.ceil(remaining / width));
				for (let i = 0; i < count; i++) {
					const delta = i * width;
					// Only the last range has room to test whether the server's
					// limit has lifted without overlapping a sibling request.
					const start = offset + delta;
					const take = Math.min(i === count - 1 ? pageSize : width, remaining - delta);
					// Observe failures immediately but interpret them in offset order.
					const reply = readPage(start, take, windowSignal).then(
						(value) => ({ status: "fulfilled" as const, value }),
						(reason: unknown) => ({ status: "rejected" as const, reason }),
					);
					pending.push({ start, take, reply });
				}
			}
			const next = pending[0];
			const buffered = next?.start === offset ? pending.shift() : undefined;
			const take =
				buffered?.take ?? Math.min(pageSize, remaining, next ? next.start - offset : remaining);
			let data: HistoryResponse;
			try {
				const reply = await buffered?.reply;
				if (reply?.status === "rejected") throw reply.reason;
				data = reply ? reply.value : await readPage(offset, take);
			} catch (error) {
				// Some proxies reject an enlarged range instead of returning a short
				// page. Negotiate back to the original size at this exact offset once.
				// Cancellation, invalid data and transport failures never take this path.
				if (
					take <= SAFETY_PAGE_SIZE ||
					!(error instanceof PlexResponseError) ||
					![400, 413, 416, 422].includes(error.status)
				)
					throw error;
				this.largeHistoryPagesRejected = true;
				pageSize = SAFETY_PAGE_SIZE;
				continue;
			}
			const container = data.MediaContainer;
			const items = container.Metadata ?? [];
			if (
				container.offset !== offset ||
				container.size !== items.length ||
				(windowWidth !== undefined && items.length > take)
			) {
				throw new Error("Plex history pagination metadata did not match the returned page");
			}
			if (expectedTotal === undefined) {
				expectedTotal = container.totalSize;
				if (
					!this.largeHistoryPagesRejected &&
					this.readContext &&
					requireComplete &&
					expectedTotal > 2 * CANONICAL_HISTORY_PAGE_SIZE &&
					items.length === take
				) {
					pageSize = CANONICAL_HISTORY_PAGE_SIZE;
				}
				if (requireComplete && expectedTotal > maxResults) {
					throw new Error(
						`Plex history contains ${expectedTotal} rows, exceeding the safe ${maxResults}-row limit`,
					);
				}
			} else if (container.totalSize !== expectedTotal) {
				throw new Error("Plex history changed while it was being paged");
			}
			if (offset + items.length > expectedTotal) {
				throw new Error("Plex history pagination exceeded its declared total");
			}
			if (items.length === 0 && offset < Math.min(expectedTotal, maxResults)) {
				throw new Error("Plex history pagination stopped before the declared total");
			}
			const capped = items.length < take && offset + items.length < expectedTotal;
			if (stats && capped) stats.cappedPages++;
			// A transient short read must not shrink the entire walk. Require
			// two matching short pages (or a rejected large range and a full
			// small one). Each window must carry at least one probe's worth.
			if (windowWidth && pending.length === 0 && items.length !== windowWidth) {
				windowWidth = undefined;
				previousLimit = undefined;
			}
			if (!windowWidth && requireComplete && this.readContext?.collectionId) {
				const rows = items.length;
				const limited =
					(capped && rows === previousLimit) ||
					(this.largeHistoryPagesRejected && rows === SAFETY_PAGE_SIZE);
				if (
					limited &&
					rows <= SAFETY_PAGE_SIZE &&
					rows * CAPPED_HISTORY_WINDOW >= SAFETY_PAGE_SIZE &&
					expectedTotal >= CAPPED_HISTORY_MIN_PAGES * rows
				) {
					windowWidth = rows;
				}
				previousLimit = capped ? rows : undefined;
			}
			for (const item of items) {
				if (stats) stats.rows++;
				if (requireComplete && !item.historyKey) {
					throw new Error("Plex history did not provide a stable row identity");
				}
				if (item.historyKey && seenHistoryRows.has(item.historyKey)) {
					if (stats) stats.duplicates++;
					throw new Error("Plex history returned a duplicate row while paging");
				}
				if (item.historyKey) seenHistoryRows.add(item.historyKey);
				const metadataKey = canonicalHistoryMediaId(item.key);
				const directKey = item.ratingKey ?? "";
				const movieFallback = item.type === "movie" && !directKey.trim() ? metadataKey : undefined;
				const pathSeasonId = item.type === "episode" ? extractRatingKey(item.parentKey) : undefined;
				const keyConflict =
					(!!directKey.trim() && !!metadataKey && directKey !== metadataKey) ||
					(!!item.parentRatingKey?.trim() &&
						!!pathSeasonId &&
						item.parentRatingKey !== pathSeasonId);
				const canonicalShowId =
					item.type === "episode" ? canonicalHistoryMediaId(item.grandparentKey) : undefined;
				const directShowId = item.grandparentRatingKey;
				const blankDirectShowId = directShowId !== undefined && directShowId.trim() === "";
				const useCanonicalShowId = blankDirectShowId && canonicalShowId !== undefined;
				const pathShowId =
					item.type === "episode" ? extractRatingKey(item.grandparentKey) : undefined;
				const conflict =
					!!directShowId?.trim() && pathShowId !== undefined && pathShowId !== directShowId;
				const showId = useCanonicalShowId ? canonicalShowId : (directShowId ?? pathShowId);
				if (
					stats &&
					((item.type === "movie" && (!directKey.trim() || keyConflict)) ||
						(item.type === "episode" &&
							(!showId?.trim() || useCanonicalShowId || conflict || keyConflict)))
				)
					stats.keyGaps++;
				allItems.push({
					historyKey: item.historyKey,
					ratingKey: movieFallback ?? directKey,
					...(movieFallback ? { ratingKeyFallback: true as const } : {}),
					...(keyConflict ? { ratingKeyConflict: true as const } : {}),
					parentRatingKey: item.parentRatingKey?.trim() ? item.parentRatingKey : pathSeasonId,
					grandparentRatingKey: showId,
					...(useCanonicalShowId ? { grandparentKeyFallback: true as const } : {}),
					...(blankDirectShowId && !useCanonicalShowId && pathShowId
						? { grandparentKeyHint: pathShowId }
						: {}),
					...(directShowId === undefined && pathShowId
						? { grandparentKeyDerived: true as const }
						: {}),
					...(conflict ? { grandparentKeyConflict: true as const } : {}),
					title: item.title,
					grandparentTitle: item.grandparentTitle,
					type: item.type,
					viewedAt: item.viewedAt,
					accountID: item.accountID,
					librarySectionID: item.librarySectionID,
				});
			}
			offset += items.length;
		}

		if (requireComplete && (expectedTotal === undefined || allItems.length !== expectedTotal)) {
			throw new Error("Plex history inventory could not be verified as complete");
		}
		return allItems;
	}

	/** Re-read and compare every watch-relevant field before publication. */
	async verifyHistorySnapshot(history: readonly PlexHistoryItem[]): Promise<void> {
		const verification = await this.getHistoryPass(
			{
				maxResults: SAFETY_MAX_ITEMS,
				requireComplete: true,
			},
			true,
		);
		if (
			verification.length !== history.length ||
			historyBindingsDigest(verification) !== historyBindingsDigest(history)
		) {
			throw new Error("Plex history changed before its complete snapshot could be verified");
		}
	}

	/**
	 * Get on-deck (continue watching) items.
	 */
	async getOnDeck(): Promise<PlexOnDeckItem[]> {
		const items = await this.getCompleteSafetyMetadata(
			"/library/onDeck",
			plexOnDeckResponseSchema,
			(item) =>
				`${item.type}:${item.grandparentRatingKey ?? item.parentRatingKey ?? item.ratingKey}:${item.ratingKey}`,
		);

		return items.map((m) => ({
			ratingKey: m.ratingKey,
			parentRatingKey: m.parentRatingKey,
			grandparentRatingKey: m.grandparentRatingKey,
			type: m.type,
		}));
	}

	/**
	 * Get active sessions (currently playing).
	 */
	async getSessions(): Promise<PlexSessionItem[]> {
		const data = await this.request("/status/sessions", {
			schema: plexSessionsResponseSchema,
		});

		return (data.MediaContainer.Metadata ?? []).map((m) => ({
			sessionKey: m.sessionKey,
			ratingKey: m.ratingKey,
			title: m.title,
			grandparentTitle: m.grandparentTitle,
			type: m.type,
			viewOffset: m.viewOffset ?? 0,
			duration: m.duration ?? 0,
			thumb: m.thumb,
			user: m.User
				? { id: m.User.id, title: m.User.title, thumb: m.User.thumb }
				: { id: null, title: "Unknown", thumb: undefined },
			player: m.Player
				? {
						title: m.Player.title,
						platform: m.Player.platform,
						product: m.Player.product,
						state: m.Player.state,
					}
				: { title: "Unknown", platform: "unknown", product: "unknown", state: "unknown" },
			state: (m.Player?.state ?? "unknown") as "playing" | "paused" | "buffering",
			...projectSessionMeasurements(m),
			bandwidth: m.Session?.bandwidth,
		}));
	}

	/**
	 * Refresh a library section (trigger scan).
	 */
	async refreshSection(sectionId: string): Promise<void> {
		await this.request(`/library/sections/${sectionId}/refresh`, { method: "POST" });
	}

	/**
	 * Get all episodes for a show (all leaves).
	 */
	async getEpisodes(showRatingKey: string): Promise<PlexEpisodeItem[]> {
		const items = await this.getCompleteSafetyMetadata(
			`/library/metadata/${encodeURIComponent(showRatingKey)}/allLeaves`,
			plexAllLeavesResponseSchema,
			(item) => item.ratingKey,
		);
		const seenCoordinates = new Set<string>();
		return items.map((item) => {
			if (
				!item.ratingKey.trim() ||
				item.ratingKey === showRatingKey ||
				(item.type !== undefined && item.type !== "episode") ||
				(item.grandparentRatingKey !== undefined && item.grandparentRatingKey !== showRatingKey)
			) {
				throw new Error("Plex allLeaves returned a conflicting episode identity");
			}
			if (item.parentIndex === undefined || item.index === undefined) {
				throw new Error(`Plex episode ${item.ratingKey} did not provide a complete coordinate`);
			}
			const coordinate = `${item.parentIndex}:${item.index}`;
			if (seenCoordinates.has(coordinate)) {
				throw new Error(`Plex allLeaves returned duplicate episode coordinate ${coordinate}`);
			}
			seenCoordinates.add(coordinate);
			return {
				ratingKey: item.ratingKey,
				// The display label is optional. Identity still requires a unique key and coordinate.
				title: item.title?.trim()
					? item.title
					: `S${String(item.parentIndex).padStart(2, "0")}E${String(item.index).padStart(2, "0")}`,
				seasonNumber: item.parentIndex,
				episodeNumber: item.index,
				viewCount: item.viewCount ?? 0,
				lastViewedAt: item.lastViewedAt,
			};
		});
	}

	/**
	 * Read the current Plex play count for one exact episode.
	 *
	 * Destructive cleanup uses this at the mutation boundary instead of
	 * authorizing from the periodically refreshed episode cache alone.
	 */
	async getEpisodeWatchCount(ratingKey: string): Promise<number> {
		const data = await this.request(`/library/metadata/${encodeURIComponent(ratingKey)}`, {
			schema: plexEpisodesResponseSchema,
		});
		const matches = (data.MediaContainer.Metadata ?? []).filter(
			(item) => item.ratingKey === ratingKey,
		);
		if (matches.length !== 1) {
			throw new Error(`Plex returned ${matches.length} items for episode ${ratingKey}`);
		}
		const watchCount = matches[0]!.viewCount ?? 0;
		if (!Number.isSafeInteger(watchCount) || watchCount < 0) {
			throw new Error(`Plex episode ${ratingKey} returned an invalid watch count`);
		}
		return watchCount;
	}

	/**
	 * Read one current Plex metadata record with the identity fields required
	 * for historical watch reproof. A missing or duplicate record is unsafe to
	 * interpret as the requested item.
	 */
	async getTargetMetadata(ratingKey: string): Promise<PlexTargetMetadata> {
		const metadata = await this.getTargetMetadataBatch([ratingKey]);
		if (metadata.length !== 1) {
			throw new Error("Plex target metadata was not uniquely identified");
		}
		return metadata[0]!;
	}

	/**
	 * Read current Plex metadata for a bounded set of historical targets.
	 * Plex accepts comma-separated metadata identifiers in one request. Missing
	 * records are returned as unavailable; an unexpected or duplicate record is
	 * unsafe to bind and fails the whole batch.
	 */
	async getTargetMetadataBatch(
		ratingKeys: readonly string[],
		signal?: AbortSignal,
	): Promise<PlexTargetMetadata[]> {
		const requested = [...ratingKeys];
		if (requested.length === 0) return [];
		if (
			requested.length > TARGET_METADATA_BATCH_SIZE ||
			requested.some((ratingKey) => typeof ratingKey !== "string" || ratingKey.trim() === "") ||
			new Set(requested).size !== requested.length
		) {
			throw new Error("Plex target metadata batch request is invalid or exceeds its limit");
		}

		const data = await this.request(
			`/library/metadata/${requested.map(encodeURIComponent).join(",")}?includeGuids=1`,
			{ schema: plexTargetMetadataResponseSchema, signal },
		);
		const expected = new Set(requested);
		const seen = new Set<string>();
		for (const item of data.MediaContainer.Metadata) {
			if (!expected.has(item.ratingKey) || seen.has(item.ratingKey)) {
				throw new Error("Plex target metadata batch returned an unexpected or duplicate item");
			}
			seen.add(item.ratingKey);
		}
		return data.MediaContainer.Metadata.map((item) => ({
			ratingKey: item.ratingKey,
			type: item.type,
			guid: item.guid,
			Guid: item.Guid.map((guid) => ({ id: guid.id })),
			librarySectionID: item.librarySectionID,
			...(item.parentRatingKey ? { parentRatingKey: item.parentRatingKey } : {}),
			...(item.grandparentRatingKey ? { grandparentRatingKey: item.grandparentRatingKey } : {}),
		}));
	}

	/**
	 * Update metadata tags (collections, labels) on a Plex item.
	 * Plex uses query-parameter encoding for tag updates.
	 */
	async updateMetadataTags(
		ratingKey: string,
		mediaType: "movie" | "series",
		type: "collection" | "label",
		action: "add" | "remove",
		name: string,
	): Promise<void> {
		const tagType = type === "collection" ? "collection" : "label";
		const suffix = action === "remove" ? "-" : "";
		const params = new URLSearchParams({
			type: mediaType === "movie" ? "1" : "2",
			[`${tagType}.locked`]: "1",
			[`${tagType}[0].tag.tag${suffix}`]: name,
		});
		const path = `/library/metadata/${ratingKey}?${params.toString()}`;
		await this.request(path, { method: "PUT" });
	}

	/**
	 * Get all user accounts on the server.
	 */
	async getAccounts(): Promise<PlexAccount[]> {
		const data = await this.request("/accounts", {
			schema: plexAccountsResponseSchema,
		});

		const accounts = data.MediaContainer.Account ?? [];
		this.assertCompleteSinglePageContainer(
			data.MediaContainer,
			accounts.length,
			"Plex account inventory",
		);
		return accounts.map((a) => ({
			id: a.id,
			name: a.name,
		}));
	}

	private assertCompleteSinglePageContainer(
		container: { offset?: number; size?: number; totalSize?: number },
		returnedCount: number,
		label: string,
	): void {
		if (
			container.size !== returnedCount ||
			(container.offset !== undefined && container.offset !== 0) ||
			(container.totalSize !== undefined && container.totalSize !== returnedCount)
		) {
			throw new Error(`${label} did not provide a complete single-page result`);
		}
	}

	private runOrdinaryRead<T>(key: string, load: () => Promise<T>, uncached: boolean): Promise<T> {
		if (uncached) return load();
		const existing = this.ordinaryReadFlights.get(key) as Promise<T> | undefined;
		if (existing) return existing;
		let promise!: Promise<T>;
		promise = (async () => {
			try {
				return await load();
			} finally {
				if (this.ordinaryReadFlights.get(key) === promise) {
					this.ordinaryReadFlights.delete(key);
				}
			}
		})();
		this.ordinaryReadFlights.set(key, promise);
		return promise;
	}

	/**
	 * Fetch a raw image from Plex (e.g., poster thumbnails).
	 * Returns the raw Response for streaming to the client.
	 */
	async fetchImage(path: string): Promise<Response> {
		const url = new URL(`${this.baseUrl}${path}`);
		const response = await fetch(url.toString(), {
			headers: { "X-Plex-Token": this.token, ...this.httpAuthHeaders },
			signal: AbortSignal.timeout(this.timeout),
		});
		if (!response.ok) {
			throw new Error(`Plex image fetch failed: HTTP ${response.status}`);
		}
		return response;
	}

	/**
	 * Execute a Plex API request with X-Plex-Token header auth.
	 * Supports GET (default), POST, PUT via the options parameter.
	 */
	async request<T>(
		path: string,
		options?: {
			method?: string;
			body?: Record<string, unknown>;
			schema?: z.ZodType<T>;
			signal?: AbortSignal;
			timeoutMs?: number;
			onReadPhase?: (phase: PlexNativeReadPhase) => void;
		},
	): Promise<T> {
		if (
			options?.timeoutMs !== undefined &&
			(!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
		) {
			throw new Error("Plex request timeout is invalid");
		}
		this.readContext?.signal.throwIfAborted();
		const phase = readPhase(path);
		this.readContext?.onRequest(phase);
		// Metadata paths can contain a whole batch of watched episode IDs.
		// Keep both operational errors and shared validation categories independent of the batch.
		const pathname = path.split("?")[0] ?? path;
		const category =
			phase !== "metadata"
				? pathname
				: pathname.endsWith("/allLeaves")
					? "/library/metadata/:id/allLeaves"
					: "/library/metadata/:ids";
		const url = new URL(`${this.baseUrl}${path}`);

		const headers: Record<string, string> = {
			Accept: "application/json",
			"X-Plex-Token": this.token,
			...this.httpAuthHeaders,
		};

		const timeoutMs =
			options?.timeoutMs === undefined ? this.timeout : Math.min(this.timeout, options.timeoutMs);
		const fetchOptions: RequestInit = {
			method: options?.method ?? "GET",
			headers,
			signal:
				this.readContext || options?.signal
					? AbortSignal.any([
							...(this.readContext ? [this.readContext.signal] : []),
							...(options?.signal ? [options.signal] : []),
							AbortSignal.timeout(timeoutMs),
						])
					: AbortSignal.timeout(timeoutMs),
		};

		if (options?.body) {
			headers["Content-Type"] = "application/json";
			fetchOptions.body = JSON.stringify(options.body);
		}

		const reportReadPhase = (phase: PlexNativeReadPhase): void => {
			try {
				options?.onReadPhase?.(phase);
			} catch {
				// Observation callbacks must not change transport or validation.
			}
		};
		reportReadPhase("fetch");
		let response: Response;
		try {
			response = await fetch(url.toString(), fetchOptions);
		} catch (error) {
			if (
				fetchOptions.method === "GET" &&
				error instanceof TypeError &&
				!this.readContext?.signal.aborted
			) {
				throw new PlexReadInterruptedError("Plex read interrupted");
			}
			throw error;
		}

		// Concurrent history reads must release ignored response bodies too.
		if (
			this.readContext?.collectionId &&
			path.startsWith("/status/sessions/history/all?") &&
			(!response.ok || !(response.headers.get("content-type") ?? "").includes("application/json"))
		) {
			await response.body?.cancel().catch(() => undefined);
		}

		if (!response.ok) {
			this.log.warn({ status: response.status, phase }, "Plex API non-OK response");
			throw new PlexResponseError(
				response.status,
				phase === "metadata" ? phase : response.statusText,
			);
		}

		const contentType = response.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			let raw: unknown;
			try {
				reportReadPhase("body");
				raw = await response.json();
			} catch (error) {
				if (
					fetchOptions.method === "GET" &&
					!this.readContext?.signal.aborted &&
					(error instanceof TypeError || isPlexReadInterruption(error))
				) {
					throw new PlexReadInterruptedError("Plex response body interrupted");
				}
				throw new Error(
					`Plex API: invalid JSON response (path: ${category}, status: ${response.status})`,
				);
			}
			if (!options?.schema) {
				throw new Error(`Plex API: schema required for JSON responses (path: ${category})`);
			}
			reportReadPhase("validation");
			return parseUpstreamOrThrow(raw, options.schema, { integration: "plex", category });
		}

		// Non-JSON responses (e.g., from POST /library/sections/{id}/refresh)
		if (options?.schema) {
			throw new Error(
				`Plex API: expected JSON response (path: ${category}, status: ${response.status})`,
			);
		}
		return undefined as T;
	}
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Create a PlexClient with decrypted API key from an encrypted instance.
 */
export function createPlexClient(
	encryptor: Encryptor,
	instance: ClientInstanceData,
	log: FastifyBaseLogger,
	readSignal?: AbortSignal,
): PlexClient {
	const token = encryptor.decrypt({
		value: instance.encryptedApiKey,
		iv: instance.encryptionIv,
	});

	return new PlexClient(
		instance.baseUrl,
		token,
		log,
		DEFAULT_TIMEOUT,
		getStoredHttpAuthHeaders(encryptor, instance),
		readSignal ? { signal: readSignal, onRequest: () => {} } : undefined,
	);
}
