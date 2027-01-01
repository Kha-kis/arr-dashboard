/**
 * Library Cleanup Rule Evaluators
 *
 * Pure functions that evaluate a single LibraryCache item against a cleanup rule.
 * Each rule type has its own evaluator that returns a reason string if matched, or null.
 *
 * The main entry point, evaluateRule(), supports both legacy single-condition rules
 * and AND/OR composite rules (flat, one-level).
 */

import type {
	AgeRuleParams,
	AudioChannelsRuleParams,
	AudioCodecRuleParams,
	CleanupRuleExpression,
	Condition,
	CustomFormatScoreRuleParams,
	FilePathRuleParams,
	GenreRuleParams,
	HdrTypeRuleParams,
	ImdbRatingRuleParams,
	JellyfinAddedAtParams,
	JellyfinEpisodeCompletionParams,
	JellyfinLastWatchedParams,
	JellyfinOnDeckParams,
	JellyfinUserRatingParams,
	JellyfinWatchCountParams,
	JellyfinWatchedByParams,
	LanguageRuleParams,
	PlexAddedAtParams,
	PlexCollectionRuleParams,
	PlexEpisodeCompletionParams,
	PlexLabelRuleParams,
	PlexLastWatchedParams,
	PlexOnDeckParams,
	PlexUserRatingParams,
	PlexWatchCountParams,
	PlexWatchedByParams,
	QualityProfileRuleParams,
	RatingRuleParams,
	RecentlyActiveParams,
	ReleaseGroupRuleParams,
	ResolutionRuleParams,
	RuntimeRuleParams,
	SeerrIs4kParams,
	SeerrIsRequestedParams,
	SeerrModifiedByParams,
	SeerrRequestAgeParams,
	SeerrRequestCountParams,
	SeerrRequestedByParams,
	SeerrRequestModifiedAgeParams,
	SeerrRequestStatusParams,
	SizeRuleParams,
	StalenessScoreParams,
	StatusRuleParams,
	TagMatchRuleParams,
	TautulliLastWatchedParams,
	TautulliWatchCountParams,
	TautulliWatchedByParams,
	UserRetentionParams,
	VersionedCleanupRuleExpression,
	VideoCodecRuleParams,
	YearRangeRuleParams,
} from "@arr/shared";
import {
	cleanupRuleUsesNativePresence,
	type DataSourceDependency,
	isRegexSafe,
	isVersionedCleanupRuleExpression,
	normalizeCleanupRuleExpression,
	ruleDataSourceMap,
} from "@arr/shared";
import type { LibraryCleanupRule } from "../prisma.js";
import {
	authorizeProviderEvidenceUse,
	authorizeTargetScopedWatchCountMutation,
} from "../provider-observation/evidence-capabilities.js";
import { resolveNativePresence } from "../provider-observation/native-presence-evidence.js";
import { safeJsonParse } from "../utils/json.js";
import {
	type EpisodePlexWatchEvidence,
	evaluateEpisodeWatchCountEvidence,
	isSupportedEpisodeCleanupRule,
} from "./episode-scope.js";
import type {
	CacheItemForEval,
	EvalContext,
	JellyfinWatchInfo,
	JellyfinWatchMap,
	PlexWatchInfo,
	PlexWatchMap,
	ProviderFactGrant,
	ProviderWatchCountFact,
	RuleAction,
	RuleMatch,
	SeerrRequestInfo,
	SeerrRequestMap,
	TautulliWatchMap,
	WatchSourceFamily,
} from "./types.js";
import { listMembershipKey } from "./types.js";

export interface EpisodeExplainEvidence {
	arrEpisodeId: number;
	watchEvidence: EpisodePlexWatchEvidence[];
}

export type ProviderWatchCountFactDecision =
	| { kind: "known"; matched: boolean; grant?: ProviderFactGrant }
	| { kind: "unknown" };

function validatedPlexLibraryFilter(plexLibraryFilter: unknown): string[] | null | undefined {
	if (plexLibraryFilter === null || plexLibraryFilter === undefined) return null;
	if (
		!Array.isArray(plexLibraryFilter) ||
		plexLibraryFilter.some((section) => typeof section !== "string" || section.trim() === "")
	)
		return undefined;
	return plexLibraryFilter.length === 0 ? null : plexLibraryFilter;
}

/**
 * Decides one persisted provider watch-count fact at the same boundary used by
 * evaluation, evidence availability, and durable-grant construction. A V6
 * target proof can establish a known false `greater_than` predicate without
 * becoming a mutation grant; every other unsupported shape remains UNKNOWN.
 */
export function decideProviderWatchCountFact(
	item: CacheItemForEval,
	params: { operator: "greater_than" | "less_than" | "equals"; count: number },
	ctx: EvalContext,
	provider: ProviderWatchCountFact["provider"],
	plexLibraryFilter?: unknown,
): ProviderWatchCountFactDecision {
	const targetKey = itemProviderKey(item);
	if (!targetKey || !Number.isFinite(params.count) || params.count < 0) return { kind: "unknown" };
	const facts = ctx.providerWatchCountFacts?.get(targetKey);
	if (!facts) return { kind: "unknown" };
	const filter = provider === "PLEX" ? validatedPlexLibraryFilter(plexLibraryFilter) : null;
	if (filter === undefined) return { kind: "unknown" };
	const eligibleFacts = facts.filter(
		(fact) =>
			fact.provider === provider &&
			fact.targetKey === targetKey &&
			fact.observedValue >= 0 &&
			(filter === null || (fact.sectionTitle !== undefined && filter.includes(fact.sectionTitle))),
	);
	const scopedFacts = eligibleFacts.filter((fact) => fact.targetScoped === true);
	// These adapters bind native identity and positive watch evidence for one
	// target. Execution must re-read the same proof and its live threshold;
	// an aggregate observation cannot opt into this path.
	if (provider !== "PLEX" && scopedFacts.length > 0) {
		if (scopedFacts.length !== 1 || params.operator !== "greater_than") return { kind: "unknown" };
		const fact = scopedFacts[0]!;
		if (!Number.isSafeInteger(fact.observedValue) || fact.observedValue <= 0)
			return { kind: "unknown" };
		const sameTargetAuthority = (candidate: ProviderWatchCountFact) =>
			candidate.userId === fact.userId &&
			candidate.provider === fact.provider &&
			candidate.cacheType === fact.cacheType &&
			candidate.instanceId === fact.instanceId &&
			candidate.generationId === fact.generationId &&
			candidate.targetKey === fact.targetKey &&
			candidate.observedValue === fact.observedValue;
		if (!eligibleFacts.every((candidate) => sameTargetAuthority(candidate)))
			return { kind: "unknown" };
		const decision = authorizeProviderEvidenceUse(fact.status, {
			domain: "watch-count",
			use: provider === "JELLYFIN" ? "positive-predicate" : "mutation",
			field: "watch-count",
			operator: "greater_than",
			threshold: params.count,
			observedValue: fact.observedValue,
			targetObserved: true,
		});
		if (!decision.authorized) return { kind: "unknown" };
		return {
			kind: "known",
			matched: true,
			grant: {
				userId: fact.userId,
				provider,
				cacheType: fact.cacheType,
				instanceId: fact.instanceId,
				generationId: fact.generationId,
				targetKey,
				coordinate: fact.coordinate,
				domain: "watch-count",
				field: "watch-count",
				operator: "greater_than",
				threshold: params.count,
				observedValue: fact.observedValue,
				basis: decision.basis,
			},
		};
	}
	if (provider === "TAUTULLI") return { kind: "unknown" };
	const plexScopedFacts = provider === "PLEX" ? scopedFacts : [];
	if (plexScopedFacts.length > 0) {
		// A V6 target proof is deliberately merged with the generic fact for the
		// same published authority. It can be preferred only when every companion
		// fact is that exact same authority; independent instances/generations or
		// conflicting observations remain ambiguous and closed.
		if (plexScopedFacts.length !== 1) return { kind: "unknown" };
		const fact = plexScopedFacts[0]!;
		const sameAuthority = (candidate: ProviderWatchCountFact) =>
			candidate.instanceId === fact.instanceId &&
			candidate.generationId === fact.generationId &&
			candidate.targetKey === fact.targetKey &&
			candidate.coordinate === fact.coordinate &&
			candidate.observedValue === fact.observedValue &&
			candidate.cacheType === fact.cacheType &&
			JSON.stringify(candidate.status) === JSON.stringify(fact.status);
		if (!eligibleFacts.every(sameAuthority)) return { kind: "unknown" };
		// This only certifies the fact itself. It deliberately does not
		// authorize mutation for a false predicate, including an observed zero.
		const factDecision = authorizeProviderEvidenceUse(fact.status, {
			domain: "watch-count",
			use: "arithmetic",
			field: "watch-count",
			observedValue: fact.observedValue,
			targetObserved: true,
		});
		if (!factDecision.authorized || params.operator !== "greater_than") return { kind: "unknown" };
		if (fact.observedValue <= params.count) return { kind: "known", matched: false };
		const mutationDecision = authorizeTargetScopedWatchCountMutation(fact.status, {
			domain: "watch-count",
			use: "mutation",
			field: "watch-count",
			operator: params.operator,
			threshold: params.count,
			observedValue: fact.observedValue,
			targetObserved: true,
		});
		if (!mutationDecision.authorized) return { kind: "unknown" };
		return {
			kind: "known",
			matched: true,
			grant: {
				userId: fact.userId,
				provider,
				cacheType: fact.cacheType,
				instanceId: fact.instanceId,
				generationId: fact.generationId,
				targetKey: fact.targetKey,
				coordinate: fact.coordinate,
				domain: "watch-count",
				field: "watch-count",
				operator: params.operator,
				threshold: params.count,
				observedValue: fact.observedValue,
				basis: mutationDecision.basis,
			},
		};
	}
	// A fact is bound to one provider instance and one published generation.
	// There is no aggregate authorization across independent generic facts, so
	// selecting the first of two otherwise eligible observations would silently
	// choose an authority. Keep that ambiguous state closed instead.
	if (eligibleFacts.length !== 1) return { kind: "unknown" };
	const fact = eligibleFacts[0]!;
	const arithmetic = authorizeProviderEvidenceUse(fact.status, {
		domain: "watch-count",
		use: "arithmetic",
		field: "watch-count",
		observedValue: fact.observedValue,
		targetObserved: true,
	});
	const matches =
		(params.operator === "greater_than" && fact.observedValue > params.count) ||
		(params.operator === "less_than" && fact.observedValue < params.count) ||
		(params.operator === "equals" && fact.observedValue === params.count);
	// Exact, current arithmetic proves a negative predicate as well as a
	// positive one. A lower-bound observation cannot prove its false side.
	if (arithmetic.authorized && !matches) return { kind: "known", matched: false };
	const request = {
		domain: "watch-count",
		use: params.operator === "greater_than" ? "mutation" : "negative-predicate",
		field: "watch-count",
		operator: params.operator,
		threshold: params.count,
		observedValue: fact.observedValue,
		targetObserved: true,
	} as const;
	const decision = authorizeProviderEvidenceUse(fact.status, request);
	if (!decision.authorized) return { kind: "unknown" };
	// Generic Jellyfin observations cannot borrow the target reader's live proof.
	if (provider === "JELLYFIN" && decision.basis === "observed-lower-bound") {
		return { kind: "unknown" };
	}
	return {
		kind: "known",
		matched: true,
		grant: {
			userId: fact.userId,
			provider,
			cacheType: fact.cacheType,
			instanceId: fact.instanceId,
			generationId: fact.generationId,
			targetKey: fact.targetKey,
			coordinate: fact.coordinate,
			domain: "watch-count",
			field: "watch-count",
			operator: params.operator,
			threshold: params.count,
			observedValue: fact.observedValue,
			basis: decision.basis,
		},
	};
}

function hasTargetScopedWatchCountEvidence(
	item: CacheItemForEval,
	parameters: Record<string, unknown>,
	ctx: EvalContext,
	provider: ProviderWatchCountFact["provider"],
	plexLibraryFilter?: unknown,
): boolean {
	const operator = parameters.operator;
	const count = parameters.count;
	if (
		(operator !== "greater_than" && operator !== "less_than" && operator !== "equals") ||
		typeof count !== "number"
	)
		return false;
	const targetKey = itemProviderKey(item);
	if (
		!targetKey ||
		ctx.providerWatchCountFacts
			?.get(targetKey)
			?.some((fact) => fact.provider === provider && fact.targetScoped === true) !== true
	)
		return false;
	const decision = decideProviderWatchCountFact(
		item,
		{ operator, count },
		ctx,
		provider,
		plexLibraryFilter,
	);
	return decision.kind === "known";
}

// ============================================================================
// Per-Type Evaluators
// ============================================================================

/**
 * Age rule: flag items added more than N days ago.
 */
function evaluateAgeRule(item: CacheItemForEval, params: AgeRuleParams, now: Date): string | null {
	const dateField = item.arrAddedAt;
	if (!dateField) return null;

	const ageDays = (now.getTime() - dateField.getTime()) / (1000 * 60 * 60 * 24);

	if (params.operator === "older_than" && ageDays >= params.days) {
		return `Added ${Math.floor(ageDays)} days ago (threshold: > ${params.days} days)`;
	}
	if (params.operator === "newer_than" && ageDays < params.days) {
		return `Added ${Math.floor(ageDays)} days ago (threshold: < ${params.days} days)`;
	}

	return null;
}

/**
 * Size rule: flag items based on disk size.
 */
function evaluateSizeRule(item: CacheItemForEval, params: SizeRuleParams): string | null {
	const sizeGb = Number(item.sizeOnDisk) / (1024 * 1024 * 1024);

	if (params.operator === "greater_than" && sizeGb > params.sizeGb) {
		return `Size: ${sizeGb.toFixed(1)} GB (threshold: > ${params.sizeGb} GB)`;
	}
	if (params.operator === "less_than" && sizeGb < params.sizeGb) {
		return `Size: ${sizeGb.toFixed(1)} GB (threshold: < ${params.sizeGb} GB)`;
	}

	return null;
}

interface ExtractedRating {
	value: number;
	label: "TMDB rating" | "Sonarr rating";
}

/**
 * Rating rule: flag items based on the available *arr rating in the data blob.
 */
function evaluateRatingRule(item: CacheItemForEval, params: RatingRuleParams): string | null {
	const rating = extractRatingDetails(item);

	if (params.operator === "unrated") {
		return rating === null ? "No rating" : null;
	}

	if (rating === null || params.score === undefined) return null;

	if (params.operator === "less_than" && rating.value < params.score) {
		return `${rating.label}: ${rating.value.toFixed(1)} (threshold: < ${params.score})`;
	}
	if (params.operator === "greater_than" && rating.value > params.score) {
		return `${rating.label}: ${rating.value.toFixed(1)} (threshold: > ${params.score})`;
	}

	return null;
}

/**
 * Status rule: flag items with specific statuses (e.g., "ended", "deleted").
 */
function evaluateStatusRule(item: CacheItemForEval, params: StatusRuleParams): string | null {
	if (!item.status) return null;

	const normalizedStatus = item.status.toLowerCase();
	const matched = params.statuses.find((s) => s.toLowerCase() === normalizedStatus);

	if (matched) {
		return `Status is "${item.status}" (matches: ${params.statuses.join(", ")})`;
	}

	return null;
}

function evaluateMonitoringStateRule(item: CacheItemForEval, expected: boolean): string | null {
	if (item.monitored !== expected) return null;
	return expected ? "Item is monitored" : "Item is unmonitored";
}

/**
 * Genre rule: flag items with/without specific genres.
 * Genres are extracted from the JSON data blob (Sonarr/Radarr store genres as string[]).
 */
function evaluateGenreRule(item: CacheItemForEval, params: GenreRuleParams): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const genres = Array.isArray(data.genres)
		? (data.genres as string[]).map((g) => g.toLowerCase())
		: [];

	const targetGenres = params.genres.map((g) => g.toLowerCase());

	if (params.operator === "includes_any") {
		const matched = targetGenres.filter((g) => genres.includes(g));
		if (matched.length > 0) {
			return `Genres include: ${matched.join(", ")} (match: includes_any [${params.genres.join(", ")}])`;
		}
	} else if (params.operator === "excludes_all") {
		const hasNone = targetGenres.every((g) => !genres.includes(g));
		if (hasNone) {
			return `Genres exclude all of: ${params.genres.join(", ")} (item genres: ${genres.join(", ")})`;
		}
	}

	return null;
}

/**
 * Year range rule: flag items based on their release year.
 */
function evaluateYearRangeRule(item: CacheItemForEval, params: YearRangeRuleParams): string | null {
	if (item.year === null) return null;

	if (params.operator === "before" && params.year !== undefined && item.year < params.year) {
		return `Year ${item.year} is before ${params.year}`;
	}
	if (params.operator === "after" && params.year !== undefined && item.year > params.year) {
		return `Year ${item.year} is after ${params.year}`;
	}
	if (
		params.operator === "between" &&
		params.yearFrom !== undefined &&
		params.yearTo !== undefined &&
		item.year >= params.yearFrom &&
		item.year <= params.yearTo
	) {
		return `Year ${item.year} is between ${params.yearFrom}-${params.yearTo}`;
	}

	return null;
}

/**
 * No file rule: flag items that have no file on disk.
 */
function evaluateNoFileRule(item: CacheItemForEval): string | null {
	if (!item.hasFile) {
		return "Item has no file on disk";
	}
	return null;
}

/**
 * Quality profile rule: flag items assigned to specific quality profiles.
 * Uses the indexed qualityProfileName field from the cache.
 */
function evaluateQualityProfileRule(
	item: CacheItemForEval,
	params: QualityProfileRuleParams,
): string | null {
	if (!item.qualityProfileName) return null;

	const matched = params.profileNames.find(
		(p) => p.toLowerCase() === item.qualityProfileName!.toLowerCase(),
	);
	if (matched) {
		return `Quality profile "${item.qualityProfileName}" matches [${params.profileNames.join(", ")}]`;
	}

	return null;
}

/**
 * Language rule: flag items with/without specific languages.
 * Checks both Sonarr's originalLanguage field and Radarr's language from the data blob.
 */
function evaluateLanguageRule(item: CacheItemForEval, params: LanguageRuleParams): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	// Collect language strings from various ARR formats
	const languages: string[] = [];

	// Radarr: originalLanguage.name
	if (typeof data.originalLanguage === "object" && data.originalLanguage !== null) {
		const lang = (data.originalLanguage as Record<string, unknown>).name;
		if (typeof lang === "string") languages.push(lang.toLowerCase());
	}

	// Sonarr: originalLanguage sometimes a direct object or string
	if (typeof data.originalLanguage === "string") {
		languages.push(data.originalLanguage.toLowerCase());
	}

	// Both: languages array (e.g. [{id: 1, name: "English"}])
	if (Array.isArray(data.languages)) {
		for (const entry of data.languages) {
			if (typeof entry === "object" && entry !== null) {
				const name = (entry as Record<string, unknown>).name;
				if (typeof name === "string") languages.push(name.toLowerCase());
			} else if (typeof entry === "string") {
				languages.push(entry.toLowerCase());
			}
		}
	}

	const targetLangs = params.languages.map((l) => l.toLowerCase());

	if (params.operator === "includes_any") {
		const matched = targetLangs.filter((l) => languages.includes(l));
		if (matched.length > 0) {
			return `Language includes: ${matched.join(", ")} (match: includes_any [${params.languages.join(", ")}])`;
		}
	} else if (params.operator === "excludes_all") {
		const hasNone = targetLangs.every((l) => !languages.includes(l));
		if (hasNone) {
			return `Languages exclude all of: ${params.languages.join(", ")} (item languages: ${languages.join(", ")})`;
		}
	}

	return null;
}

// ============================================================================
// File Metadata Helpers & Evaluators
// ============================================================================

/** Normalized file metadata extracted from the cached ARR data blob */
interface FileMetadata {
	videoCodec: string | null;
	audioCodec: string | null;
	resolution: string | null;
	videoDynamicRange: string | null;
	customFormatScore: number | null;
	releaseGroup: string | null;
}

/**
 * Extract file metadata from the cached data blob.
 * Movies: data.movieFile.*, Series: data.episodeFile.* (single file) or data.statistics
 */
function extractFileMetadata(item: CacheItemForEval): FileMetadata | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	// Try movieFile first (Radarr)
	const movieFile = data.movieFile as Record<string, unknown> | undefined;
	if (movieFile && typeof movieFile === "object") {
		return {
			videoCodec: typeof movieFile.videoCodec === "string" ? movieFile.videoCodec : null,
			audioCodec: typeof movieFile.audioCodec === "string" ? movieFile.audioCodec : null,
			resolution: typeof movieFile.resolution === "string" ? movieFile.resolution : null,
			videoDynamicRange:
				typeof movieFile.videoDynamicRange === "string" ? movieFile.videoDynamicRange : null,
			customFormatScore:
				typeof movieFile.customFormatScore === "number" ? movieFile.customFormatScore : null,
			releaseGroup: typeof movieFile.releaseGroup === "string" ? movieFile.releaseGroup : null,
		};
	}

	// Try episodeFile (Sonarr — single episode file attached to series)
	const episodeFile = data.episodeFile as Record<string, unknown> | undefined;
	if (episodeFile && typeof episodeFile === "object") {
		return {
			videoCodec: typeof episodeFile.videoCodec === "string" ? episodeFile.videoCodec : null,
			audioCodec: typeof episodeFile.audioCodec === "string" ? episodeFile.audioCodec : null,
			resolution: typeof episodeFile.resolution === "string" ? episodeFile.resolution : null,
			videoDynamicRange:
				typeof episodeFile.videoDynamicRange === "string" ? episodeFile.videoDynamicRange : null,
			customFormatScore:
				typeof episodeFile.customFormatScore === "number" ? episodeFile.customFormatScore : null,
			releaseGroup: typeof episodeFile.releaseGroup === "string" ? episodeFile.releaseGroup : null,
		};
	}

	return null;
}

/**
 * Video codec rule: flag items by video codec (e.g., x264, x265, AV1).
 */
function evaluateVideoCodecRule(
	item: CacheItemForEval,
	params: VideoCodecRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (!meta?.videoCodec) return null;

	const codec = meta.videoCodec.toLowerCase();
	const targets = params.codecs.map((c) => c.toLowerCase());

	if (params.operator === "is" && targets.includes(codec)) {
		return `Video codec is "${meta.videoCodec}" (matches: [${params.codecs.join(", ")}])`;
	}
	if (params.operator === "is_not" && !targets.includes(codec)) {
		return `Video codec is "${meta.videoCodec}" (not in: [${params.codecs.join(", ")}])`;
	}
	return null;
}

/**
 * Audio codec rule: flag items by audio codec (e.g., AAC, DTS, TrueHD).
 */
function evaluateAudioCodecRule(
	item: CacheItemForEval,
	params: AudioCodecRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (!meta?.audioCodec) return null;

	const codec = meta.audioCodec.toLowerCase();
	const targets = params.codecs.map((c) => c.toLowerCase());

	if (params.operator === "is" && targets.includes(codec)) {
		return `Audio codec is "${meta.audioCodec}" (matches: [${params.codecs.join(", ")}])`;
	}
	if (params.operator === "is_not" && !targets.includes(codec)) {
		return `Audio codec is "${meta.audioCodec}" (not in: [${params.codecs.join(", ")}])`;
	}
	return null;
}

/**
 * Resolution rule: flag items by resolution (e.g., R2160p, R1080p, R720p).
 */
function evaluateResolutionRule(
	item: CacheItemForEval,
	params: ResolutionRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (!meta?.resolution) return null;

	const res = meta.resolution.toLowerCase();
	const targets = params.resolutions.map((r) => r.toLowerCase());

	if (params.operator === "is" && targets.includes(res)) {
		return `Resolution is "${meta.resolution}" (matches: [${params.resolutions.join(", ")}])`;
	}
	if (params.operator === "is_not" && !targets.includes(res)) {
		return `Resolution is "${meta.resolution}" (not in: [${params.resolutions.join(", ")}])`;
	}
	return null;
}

/**
 * HDR type rule: flag items by dynamic range (e.g., HDR, HDR10, Dolby Vision).
 * "none" requires explicitly reported empty or null dynamic range.
 */
function evaluateHdrTypeRule(item: CacheItemForEval, params: HdrTypeRuleParams): string | null {
	const meta = extractFileMetadata(item);

	if (params.operator === "none") {
		if (!meta?.videoDynamicRange || meta.videoDynamicRange.trim() === "") {
			return "No HDR/dynamic range detected";
		}
		return null;
	}

	if (!meta?.videoDynamicRange) return null;
	const hdr = meta.videoDynamicRange.toLowerCase();
	const targets = (params.types ?? []).map((t) => t.toLowerCase());

	if (params.operator === "is" && targets.includes(hdr)) {
		return `HDR type is "${meta.videoDynamicRange}" (matches: [${(params.types ?? []).join(", ")}])`;
	}
	if (params.operator === "is_not" && !targets.includes(hdr)) {
		return `HDR type is "${meta.videoDynamicRange}" (not in: [${(params.types ?? []).join(", ")}])`;
	}
	return null;
}

/**
 * Custom format score rule: flag items by their custom format score.
 */
function evaluateCustomFormatScoreRule(
	item: CacheItemForEval,
	params: CustomFormatScoreRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (meta?.customFormatScore === null || meta?.customFormatScore === undefined) return null;

	if (params.operator === "greater_than" && meta.customFormatScore > params.score) {
		return `Custom format score: ${meta.customFormatScore} (threshold: > ${params.score})`;
	}
	if (params.operator === "less_than" && meta.customFormatScore < params.score) {
		return `Custom format score: ${meta.customFormatScore} (threshold: < ${params.score})`;
	}
	return null;
}

/**
 * Runtime rule: flag items by runtime in minutes.
 * Uses the top-level `runtime` field from the data blob.
 */
function evaluateRuntimeRule(item: CacheItemForEval, params: RuntimeRuleParams): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	let runtime: number | null = null;
	if (typeof data.runtime === "number") {
		runtime = data.runtime;
	} else if (typeof data.statistics === "object" && data.statistics !== null) {
		const stats = data.statistics as Record<string, unknown>;
		if (typeof stats.runtime === "number") runtime = stats.runtime;
	}

	if (runtime === null) return null;

	if (params.operator === "greater_than" && runtime > params.minutes) {
		return `Runtime: ${runtime} min (threshold: > ${params.minutes} min)`;
	}
	if (params.operator === "less_than" && runtime < params.minutes) {
		return `Runtime: ${runtime} min (threshold: < ${params.minutes} min)`;
	}
	return null;
}

/**
 * Release group rule: flag items by release group name.
 */
function evaluateReleaseGroupRule(
	item: CacheItemForEval,
	params: ReleaseGroupRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (!meta?.releaseGroup) return null;

	const group = meta.releaseGroup.toLowerCase();
	const targets = params.groups.map((g) => g.toLowerCase());

	if (params.operator === "is" && targets.includes(group)) {
		return `Release group is "${meta.releaseGroup}" (matches: [${params.groups.join(", ")}])`;
	}
	if (params.operator === "is_not" && !targets.includes(group)) {
		return `Release group is "${meta.releaseGroup}" (not in: [${params.groups.join(", ")}])`;
	}
	return null;
}

// ============================================================================
// Seerr Rule Evaluators
// ============================================================================

/** Seerr request status code → label mapping */
const SEERR_STATUS_LABELS: Record<number, string> = {
	1: "pending",
	2: "approved",
	3: "declined",
	4: "failed",
	5: "completed",
};

/**
 * Look up Seerr requests for a cache item via its tmdbId from the data blob.
 */
function lookupSeerrRequests(
	item: CacheItemForEval,
	seerrMap: SeerrRequestMap | undefined,
): SeerrRequestInfo[] | null {
	if (!seerrMap) return null;

	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	// Extract tmdbId from the data blob (LibraryItem.remoteIds.tmdbId)
	const remoteIds = data.remoteIds as Record<string, unknown> | undefined;
	const tmdbId = remoteIds?.tmdbId;
	if (!tmdbId) return null;

	// Build the lookup key: "movie:12345" or "tv:12345"
	const mediaType = item.itemType === "movie" ? "movie" : "tv";
	const key = `${mediaType}:${tmdbId}`;

	// A defined map represents a successfully completed Seerr inventory.
	// Absence from that complete inventory is therefore known zero requests,
	// including when the entire map is empty. Keep null reserved for missing
	// source or identity evidence so UNKNOWN survives explicit NOT.
	return seerrMap.get(key) ?? [];
}

/**
 * Seerr Requested By: flag items requested by specific Seerr users.
 */
function evaluateSeerrRequestedBy(
	item: CacheItemForEval,
	params: SeerrRequestedByParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	const targetNames = params.userNames.map((n) => n.toLowerCase());

	for (const req of requests) {
		if (targetNames.includes(req.requestedBy.toLowerCase())) {
			return `Requested by "${req.requestedBy}" (match: [${params.userNames.join(", ")}])`;
		}
	}

	return null;
}

/**
 * Seerr Request Age: flag items whose Seerr request is older/newer than N days.
 */
function evaluateSeerrRequestAge(
	item: CacheItemForEval,
	params: SeerrRequestAgeParams,
	seerrMap: SeerrRequestMap | undefined,
	now: Date,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	// Use the oldest request's createdAt
	let oldest = requests[0]!;
	for (const req of requests) {
		if (req.createdAt < oldest.createdAt) oldest = req;
	}

	const requestDate = new Date(oldest.createdAt);
	const ageDays = (now.getTime() - requestDate.getTime()) / (1000 * 60 * 60 * 24);

	if (params.operator === "older_than" && ageDays >= params.days) {
		return `Seerr request ${Math.floor(ageDays)} days old (threshold: > ${params.days} days, requested by ${oldest.requestedBy})`;
	}
	if (params.operator === "newer_than" && ageDays < params.days) {
		return `Seerr request ${Math.floor(ageDays)} days old (threshold: < ${params.days} days, requested by ${oldest.requestedBy})`;
	}

	return null;
}

/**
 * Seerr Request Status: flag items whose Seerr request has a specific status.
 */
function evaluateSeerrRequestStatus(
	item: CacheItemForEval,
	params: SeerrRequestStatusParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	for (const req of requests) {
		const statusLabel = SEERR_STATUS_LABELS[req.status];
		if (statusLabel && params.statuses.includes(statusLabel as (typeof params.statuses)[number])) {
			return `Seerr request status is "${statusLabel}" (requested by ${req.requestedBy})`;
		}
	}

	return null;
}

/**
 * Seerr Is 4K: flag items based on whether the Seerr request is for 4K.
 */
function evaluateSeerrIs4k(
	item: CacheItemForEval,
	params: SeerrIs4kParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	for (const req of requests) {
		if (req.is4k === params.is4k) {
			return params.is4k
				? `Seerr request is 4K (requested by ${req.requestedBy})`
				: `Seerr request is not 4K (requested by ${req.requestedBy})`;
		}
	}
	return null;
}

/**
 * Seerr Request Modified Age: flag items by how recently the Seerr request was modified.
 */
function evaluateSeerrRequestModifiedAge(
	item: CacheItemForEval,
	params: SeerrRequestModifiedAgeParams,
	seerrMap: SeerrRequestMap | undefined,
	now: Date,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	// Use the most recently modified request
	let latest = requests[0]!;
	for (const req of requests) {
		if (req.updatedAt && req.updatedAt > (latest.updatedAt ?? "")) latest = req;
	}

	if (!latest.updatedAt) return null;
	const modifiedDate = new Date(latest.updatedAt);
	const ageDays = (now.getTime() - modifiedDate.getTime()) / (1000 * 60 * 60 * 24);

	if (params.operator === "older_than" && ageDays >= params.days) {
		return `Seerr request last modified ${Math.floor(ageDays)} days ago (threshold: > ${params.days} days)`;
	}
	if (params.operator === "newer_than" && ageDays < params.days) {
		return `Seerr request last modified ${Math.floor(ageDays)} days ago (threshold: < ${params.days} days)`;
	}
	return null;
}

/**
 * Seerr Modified By: flag items whose Seerr request was last modified by specific users.
 */
function evaluateSeerrModifiedBy(
	item: CacheItemForEval,
	params: SeerrModifiedByParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;

	const targetNames = params.userNames.map((n) => n.toLowerCase());

	for (const req of requests) {
		if (req.modifiedBy && targetNames.includes(req.modifiedBy.toLowerCase())) {
			return `Seerr request modified by "${req.modifiedBy}" (match: [${params.userNames.join(", ")}])`;
		}
	}
	return null;
}

/**
 * Seerr Is Requested: flag items based on whether they have any Seerr request.
 */
function evaluateSeerrIsRequested(
	item: CacheItemForEval,
	params: SeerrIsRequestedParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	// If Seerr data is unavailable, skip evaluation to avoid false "not requested" matches
	if (!seerrMap) return null;
	const requests = lookupSeerrRequests(item, seerrMap);
	const hasRequest = requests !== null && requests.length > 0;

	if (params.isRequested && hasRequest) {
		return `Has Seerr request (${requests!.length} request(s))`;
	}
	if (!params.isRequested && !hasRequest) {
		return "No Seerr request found";
	}
	return null;
}

/**
 * Seerr Request Count: flag items based on number of Seerr requests.
 */
function evaluateSeerrRequestCount(
	item: CacheItemForEval,
	params: SeerrRequestCountParams,
	seerrMap: SeerrRequestMap | undefined,
): string | null {
	if (!seerrMap) return null;
	const requests = lookupSeerrRequests(item, seerrMap);
	// If lookup returns null (no tmdbId), skip to avoid false "0 requests" matches
	if (requests === null) return null;
	const count = requests.length;

	if (params.operator === "less_than" && count < params.count) {
		return `Seerr request count: ${count} (threshold: < ${params.count})`;
	}
	if (params.operator === "greater_than" && count > params.count) {
		return `Seerr request count: ${count} (threshold: > ${params.count})`;
	}
	if (params.operator === "equals" && count === params.count) {
		return `Seerr request count: ${count} (threshold: = ${params.count})`;
	}
	return null;
}

// ============================================================================
// Requester-Aware Cross-Service Evaluators
// ============================================================================

function configuredRequesterWatchSourceFamilies(ctx: EvalContext): WatchSourceFamily[] {
	if (ctx.requesterWatchSourceFamilies) {
		const families: WatchSourceFamily[] = ["plex", "jellyfin"];
		return families.filter(
			(family): family is WatchSourceFamily =>
				ctx.requesterWatchSourceFamilies?.has(family) === true,
		);
	}
	const families: WatchSourceFamily[] = [];
	if (ctx.plexMap !== undefined) families.push("plex");
	if (ctx.jellyfinMap !== undefined) families.push("jellyfin");
	return families;
}

function requesterFamilyIsComplete(
	family: WatchSourceFamily,
	ctx: EvalContext,
	failedSources?: Set<DataSourceDependency>,
): boolean {
	if (failedSources?.has(family === "plex" ? "plex" : "jellyfin")) return false;
	return family === "plex" ? ctx.plexMap !== undefined : ctx.jellyfinMap !== undefined;
}

function requesterFamilyHasCurrentItemEvidence(
	item: CacheItemForEval,
	family: WatchSourceFamily,
	ctx: EvalContext,
	requests: SeerrRequestInfo[],
	plexLibraryFilter?: string[] | null,
): boolean {
	if (family !== "plex") return lookupJellyfinWatch(item, ctx.jellyfinMap) !== null;
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	return (
		watch !== null &&
		(!hasUnattributedPlexPlay(watch) ||
			requesterFamilyMatches(item, requests, family, ctx, plexLibraryFilter))
	);
}

function requesterFamilyMatches(
	item: CacheItemForEval,
	requests: SeerrRequestInfo[],
	family: WatchSourceFamily,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): boolean {
	const watch =
		family === "plex"
			? lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles)
			: lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (!watch) return false;
	const watchedBy = new Set(watch.watchedByUsers.map((user) => user.toLowerCase()));
	return requests.some((request) => watchedBy.has(request.requestedBy.toLowerCase()));
}

function requesterEvidenceFamilies(
	item: CacheItemForEval,
	ctx: EvalContext,
	plexLibraryFilter: string[] | null,
	failedSources?: Set<DataSourceDependency>,
): WatchSourceFamily[] {
	const requests = lookupSeerrRequests(item, ctx.seerrMap);
	if (!requests || requests.length === 0) return [];
	const complete = configuredRequesterWatchSourceFamilies(ctx).filter(
		(family) =>
			requesterFamilyIsComplete(family, ctx, failedSources) &&
			requesterFamilyHasCurrentItemEvidence(item, family, ctx, requests, plexLibraryFilter),
	);
	const matching = complete.filter((family) =>
		requesterFamilyMatches(item, requests, family, ctx, plexLibraryFilter),
	);
	if (matching.length > 0) return matching;
	return complete;
}

/**
 * Seerr Requester Watched: flag items where ANY Seerr requester has also watched
 * the item in a configured Plex, Jellyfin, or Emby family.
 */
function evaluateSeerrRequesterWatched(
	item: CacheItemForEval,
	seerrMap: SeerrRequestMap | undefined,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;
	const families = configuredRequesterWatchSourceFamilies(ctx).filter((family) =>
		requesterFamilyMatches(item, requests, family, ctx, plexLibraryFilter),
	);
	if (families.length > 0) {
		return `A requester watched the item in ${families.join(" and ")}`;
	}
	return null;
}

/**
 * Seerr Requester Not Watched: flag items where NO Seerr requester has watched
 * the item in any configured watch-source family.
 */
function evaluateSeerrRequesterNotWatched(
	item: CacheItemForEval,
	seerrMap: SeerrRequestMap | undefined,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const requests = lookupSeerrRequests(item, seerrMap);
	if (!requests || requests.length === 0) return null;
	const matched = configuredRequesterWatchSourceFamilies(ctx).some((family) =>
		requesterFamilyMatches(item, requests, family, ctx, plexLibraryFilter),
	);
	if (matched) return null;
	const families = configuredRequesterWatchSourceFamilies(ctx);
	if (families.length === 0) return null;
	if (families.includes("plex")) {
		const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
		if (!watch || hasUnattributedPlexPlay(watch)) return null;
	}
	return `No requester watched the item in ${families.join(" or ")}`;
}

// ============================================================================
// Tautulli Rule Evaluators
// ============================================================================

/**
 * Look up Tautulli watch data for a cache item via its tmdbId from the data blob.
 */
function lookupTautulliWatch(
	item: CacheItemForEval,
	tautulliMap: TautulliWatchMap | undefined,
): { lastWatchedAt: Date | null; watchCount: number; watchedByUsers: string[] } | null {
	if (!tautulliMap) return null;

	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	const remoteIds = data.remoteIds as Record<string, unknown> | undefined;
	const tmdbId = remoteIds?.tmdbId;
	if (!tmdbId) return null;

	const mediaType = item.itemType === "movie" ? "movie" : "series";
	const key = `${mediaType}:${tmdbId}`;

	// A complete Tautulli history scan proves only the rows it observed. An
	// absent TMDB id may belong to another Plex library, so absence is UNKNOWN.
	return tautulliMap.get(key) ?? null;
}

/**
 * Tautulli Last Watched: flag items based on when they were last watched.
 * "never" operator flags items that have never been watched.
 */
function evaluateTautulliLastWatched(
	item: CacheItemForEval,
	params: TautulliLastWatchedParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupTautulliWatch(item, ctx.tautulliMap);

	if (params.operator === "never") {
		if (!watch || watch.lastWatchedAt === null) {
			return "Never watched (per Tautulli)";
		}
		return null;
	}

	if (!watch?.lastWatchedAt) {
		// Never watched — fall back to best available added date
		if (params.operator === "older_than" && params.days) {
			// Prefer Plex addedAt (when added to media server), then arrAddedAt (when grabbed by ARR)
			const plexWatch = lookupPlexWatch(item, ctx.plexMap);
			const refDate = plexWatch?.addedAt ?? item.arrAddedAt;
			if (refDate) {
				const addedDays = (ctx.now.getTime() - refDate.getTime()) / (1000 * 60 * 60 * 24);
				if (addedDays >= params.days) {
					const source = plexWatch?.addedAt ? "Plex" : "library";
					return `Never watched per Tautulli, added to ${source} ${Math.floor(addedDays)} days ago (threshold: > ${params.days} days)`;
				}
			}
		}
		return null;
	}
	const ageDays = (ctx.now.getTime() - watch.lastWatchedAt.getTime()) / (1000 * 60 * 60 * 24);

	if (params.operator === "older_than" && params.days && ageDays >= params.days) {
		return `Last watched ${Math.floor(ageDays)} days ago per Tautulli (threshold: > ${params.days} days)`;
	}
	return null;
}

/**
 * Tautulli Watch Count: flag items based on play count.
 */
function evaluateTautulliWatchCount(
	item: CacheItemForEval,
	params: TautulliWatchCountParams,
	ctx: EvalContext,
): string | null {
	const targetKey = itemProviderKey(item);
	if (
		targetKey &&
		ctx.providerWatchCountFacts?.get(targetKey)?.some((fact) => fact.provider === "TAUTULLI")
	) {
		const decision = decideProviderWatchCountFact(item, params, ctx, "TAUTULLI");
		return decision.kind === "known" && decision.matched && decision.grant
			? `Tautulli play count: at least ${decision.grant.observedValue} (threshold: > ${params.count})`
			: null;
	}
	const watch = lookupTautulliWatch(item, ctx.tautulliMap);
	if (!watch) return null;
	const count = watch.watchCount;

	// Age context for low play counts
	const ageCtx =
		count === 0 && item.arrAddedAt
			? `, in library for ${Math.floor((ctx.now.getTime() - item.arrAddedAt.getTime()) / (1000 * 60 * 60 * 24))} days`
			: "";

	if (params.operator === "less_than" && count < params.count) {
		return `Tautulli play count: ${count}${ageCtx} (threshold: < ${params.count})`;
	}
	if (params.operator === "greater_than" && count > params.count) {
		return `Tautulli play count: ${count} (threshold: > ${params.count})`;
	}
	return null;
}

/**
 * Tautulli Watched By: flag items based on which users have watched them.
 */
function evaluateTautulliWatchedBy(
	item: CacheItemForEval,
	params: TautulliWatchedByParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupTautulliWatch(item, ctx.tautulliMap);
	if (!watch) return null;

	const users = watch.watchedByUsers.map((u) => u.toLowerCase());
	const targetNames = params.userNames.map((n) => n.toLowerCase());

	if (params.operator === "includes_any") {
		const matched = targetNames.filter((n) => users.includes(n));
		if (matched.length > 0) {
			return `Watched by: ${matched.join(", ")} (match: includes_any [${params.userNames.join(", ")}])`;
		}
	} else if (params.operator === "excludes_all") {
		const hasNone = targetNames.every((n) => !users.includes(n));
		if (hasNone) {
			return `Not watched by any of: ${params.userNames.join(", ")} (watched by: ${watch.watchedByUsers.join(", ")})`;
		}
	}
	return null;
}

// ============================================================================
// Plex Rule Evaluators
// ============================================================================

/**
 * Look up Plex watch data for a cache item via its tmdbId from the data blob.
 * When plexLibraryFilter is set, only data from matching Plex library sections is used.
 */
function lookupPlexWatch(
	item: CacheItemForEval,
	plexMap: PlexWatchMap | undefined,
	plexLibraryFilter?: string[] | null,
	plexSectionTitles?: Set<string>,
): PlexWatchInfo | null {
	if (!plexMap) return null;

	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	const remoteIds = data.remoteIds as Record<string, unknown> | undefined;
	const tmdbId = remoteIds?.tmdbId;
	if (!tmdbId) return null;

	const mediaType = item.itemType === "movie" ? "movie" : "series";
	const key = `${mediaType}:${tmdbId}`;

	const emptyEntry: PlexWatchInfo = {
		lastWatchedAt: null,
		watchCount: 0,
		watchedByUsers: [],
		onDeck: false,
		userRating: null,
		collections: [],
		labels: [],
		addedAt: null,
		sections: [],
	};
	const entry = plexMap.get(key);
	// Plex refreshes inventory every item in each visible section, including
	// unwatched items. Only an observed row can therefore certify a negative.
	if (!entry) return null;

	// If no filter, return the pre-computed aggregates (existing behavior)
	if (!plexLibraryFilter || plexLibraryFilter.length === 0) return entry;
	// A filtered negative is authoritative only when every configured selector
	// exists in a complete current section inventory. Missing selector evidence
	// is UNKNOWN, never a synthetic zero-watch record.
	if (
		!plexSectionTitles ||
		plexLibraryFilter.some((sectionTitle) => !plexSectionTitles.has(sectionTitle))
	) {
		return null;
	}

	// Filter to matching sections only
	const matchingSections = entry.sections.filter((s) => plexLibraryFilter.includes(s.sectionTitle));
	if (matchingSections.length === 0) return emptyEntry;

	// Re-aggregate from filtered sections
	return {
		lastWatchedAt: matchingSections.reduce<Date | null>((latest, s) => {
			if (!s.lastWatchedAt) return latest;
			return !latest || s.lastWatchedAt > latest ? s.lastWatchedAt : latest;
		}, null),
		watchCount: matchingSections.reduce((sum, s) => sum + s.watchCount, 0),
		watchedByUsers: [...new Set(matchingSections.flatMap((s) => s.watchedByUsers))],
		onDeck: matchingSections.some((s) => s.onDeck),
		userRating: matchingSections.reduce<number | null>((best, s) => {
			if (s.userRating == null) return best;
			return best != null ? Math.max(best, s.userRating) : s.userRating;
		}, null),
		collections: [...new Set(matchingSections.flatMap((s) => s.collections))],
		labels: [...new Set(matchingSections.flatMap((s) => s.labels))],
		addedAt: matchingSections.reduce<Date | null>((earliest, s) => {
			if (!s.addedAt) return earliest;
			return !earliest || s.addedAt < earliest ? s.addedAt : earliest;
		}, null),
		sections: matchingSections,
	};
}

type PlexPlayEvidence = Pick<PlexWatchInfo, "watchCount" | "lastWatchedAt" | "watchedByUsers">;

// The provider can supply an explicit play count or date without a viewer.
// A match in another section still proves presence, but cannot prove absence.
function hasUnattributedPlexPlay(watch: PlexWatchInfo): boolean {
	const unattributed = (entry: PlexPlayEvidence) =>
		(entry.watchCount > 0 || entry.lastWatchedAt !== null) && entry.watchedByUsers.length === 0;
	return unattributed(watch) || watch.sections.some(unattributed);
}

// An undated play may be newer than every dated play in the other selected
// libraries. Neither an aggregate date nor an added date resolves that gap.
function hasUndatedPlexPlay(watch: PlexWatchInfo): boolean {
	const undated = (entry: PlexPlayEvidence) =>
		entry.lastWatchedAt === null && (entry.watchCount > 0 || entry.watchedByUsers.length > 0);
	return undated(watch) || watch.sections.some(undated);
}

/**
 * Plex Last Watched: flag items based on when they were last watched.
 * "never" operator flags items that have never been watched.
 * "older_than" uses addedAt as a fallback for never-watched items — if an item
 * was added N+ days ago and never watched, it qualifies as "unwatched for N+ days".
 */
function evaluatePlexLastWatched(
	item: CacheItemForEval,
	params: PlexLastWatchedParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch || hasUndatedPlexPlay(watch)) return null;

	if (params.operator === "never") {
		return watch.lastWatchedAt === null ? "Never watched (per Plex)" : null;
	}

	if (watch.lastWatchedAt) {
		const ageDays = (ctx.now.getTime() - watch.lastWatchedAt.getTime()) / (1000 * 60 * 60 * 24);
		if (params.operator === "older_than" && params.days && ageDays >= params.days) {
			return `Last watched ${Math.floor(ageDays)} days ago in Plex (threshold: > ${params.days} days)`;
		}
		return null;
	}

	// Never watched — fall back to addedAt (Plex), then arrAddedAt (Sonarr/Radarr)
	if (params.operator === "older_than" && params.days) {
		const refDate = watch.addedAt ?? item.arrAddedAt;
		if (refDate) {
			const addedDays = (ctx.now.getTime() - refDate.getTime()) / (1000 * 60 * 60 * 24);
			if (addedDays >= params.days) {
				const source = watch.addedAt ? "Plex" : "library";
				return `Never watched, added to ${source} ${Math.floor(addedDays)} days ago (threshold: > ${params.days} days)`;
			}
		}
	}

	return null;
}

/**
 * Plex Watch Count: flag items based on play count.
 */
function evaluatePlexWatchCount(
	item: CacheItemForEval,
	params: PlexWatchCountParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const targetKey = itemProviderKey(item);
	const hasProviderFact =
		targetKey !== null &&
		ctx.providerWatchCountFacts?.get(targetKey)?.some((fact) => fact.provider === "PLEX") === true;
	const factDecision = hasProviderFact
		? decideProviderWatchCountFact(item, params, ctx, "PLEX", plexLibraryFilter)
		: undefined;
	if (hasProviderFact && (factDecision?.kind !== "known" || !factDecision.matched)) return null;
	const grant =
		factDecision?.kind === "known" && factDecision.matched ? factDecision.grant : undefined;
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch) {
		// V6 target-scoped mutation evidence deliberately has no reusable
		// aggregate Plex map. Its exact, positive fact is sufficient only for
		// the supported predicate on this exact target.
		if (grant) {
			if (params.operator === "greater_than" && grant.observedValue > params.count) {
				return `Plex play count: ${grant.observedValue} (threshold: > ${params.count})`;
			}
			if (params.operator === "less_than" && grant.observedValue < params.count) {
				return `Plex play count: ${grant.observedValue} (threshold: < ${params.count})`;
			}
			return null;
		}
		// Not in Plex — infer 0 plays when Plex is configured and item has a file
		if (
			ctx.plexMap &&
			ctx.plexMap.size > 0 &&
			params.operator === "less_than" &&
			params.count > 0 &&
			item.hasFile &&
			item.arrAddedAt
		) {
			const ageDays = Math.floor(
				(ctx.now.getTime() - item.arrAddedAt.getTime()) / (1000 * 60 * 60 * 24),
			);
			return `Not tracked by Plex, in library for ${ageDays} days (threshold: < ${params.count} plays)`;
		}
		return null;
	}
	const count = grant?.observedValue ?? watch.watchCount;

	// Age context for low play counts
	const ageCtx =
		count === 0 && watch.addedAt
			? `, added ${Math.floor((ctx.now.getTime() - watch.addedAt.getTime()) / (1000 * 60 * 60 * 24))} days ago`
			: "";

	if (params.operator === "less_than" && count < params.count) {
		return `Plex play count: ${count}${ageCtx} (threshold: < ${params.count})`;
	}
	if (params.operator === "greater_than" && count > params.count) {
		return `Plex play count: ${count} (threshold: > ${params.count})`;
	}
	return null;
}

/**
 * Plex On Deck: flag items based on whether they are on Plex's Continue Watching.
 */
function evaluatePlexOnDeck(
	item: CacheItemForEval,
	params: PlexOnDeckParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch) return null;
	const isOnDeck = watch.onDeck;

	if (params.isDeck && isOnDeck) {
		return "Item is on Plex Continue Watching";
	}
	if (!params.isDeck && !isOnDeck) {
		return "Item is not on Plex Continue Watching";
	}
	return null;
}

/**
 * Plex User Rating: flag items based on the admin's star rating in Plex.
 * "unrated" operator flags items with no rating.
 */
function evaluatePlexUserRating(
	item: CacheItemForEval,
	params: PlexUserRatingParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);

	if (params.operator === "unrated") {
		if (!watch || watch.userRating === null) {
			return "Unrated in Plex";
		}
		return null;
	}

	if (!watch || watch.userRating === null) return null;

	if (
		params.operator === "less_than" &&
		params.rating !== undefined &&
		watch.userRating < params.rating
	) {
		return `Plex user rating: ${watch.userRating.toFixed(1)} (threshold: < ${params.rating})`;
	}
	if (
		params.operator === "greater_than" &&
		params.rating !== undefined &&
		watch.userRating > params.rating
	) {
		return `Plex user rating: ${watch.userRating.toFixed(1)} (threshold: > ${params.rating})`;
	}
	return null;
}

/**
 * Plex Watched By: flag items based on which Plex users have watched them.
 */
function evaluatePlexWatchedBy(
	item: CacheItemForEval,
	params: PlexWatchedByParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch) return null;
	const watchedBy = watch.watchedByUsers.map((u) => u.toLowerCase());
	const targetNames = params.userNames.map((n) => n.toLowerCase());

	if (params.operator === "includes_any") {
		const matched = targetNames.filter((n) => watchedBy.includes(n));
		if (matched.length > 0) {
			return `Watched by Plex user(s): ${matched.join(", ")}`;
		}
	} else if (params.operator === "excludes_all") {
		const noneWatched = targetNames.every((n) => !watchedBy.includes(n));
		if (noneWatched && !hasUnattributedPlexPlay(watch)) {
			return `Not watched by Plex user(s): ${params.userNames.join(", ")}`;
		}
	}

	return null;
}

/**
 * Plex Collection: flag items based on Plex collection membership.
 */
function evaluatePlexCollection(
	item: CacheItemForEval,
	params: PlexCollectionRuleParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch) return null;
	const collections = watch.collections;

	const targetLower = params.collections.map((c) => c.toLowerCase());
	const itemLower = collections.map((c) => c.toLowerCase());

	if (params.operator === "in") {
		const matched = targetLower.filter((c) => itemLower.includes(c));
		if (matched.length > 0) {
			return `In Plex collection(s): ${matched.join(", ")}`;
		}
	} else if (params.operator === "not_in") {
		const hasNone = targetLower.every((c) => !itemLower.includes(c));
		if (hasNone) {
			return `Not in Plex collection(s): ${params.collections.join(", ")}`;
		}
	}
	return null;
}

/**
 * Plex Label: flag items based on Plex label tags.
 */
function evaluatePlexLabel(
	item: CacheItemForEval,
	params: PlexLabelRuleParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch) return null;
	const labels = watch.labels;

	const targetLower = params.labels.map((l) => l.toLowerCase());
	const itemLower = labels.map((l) => l.toLowerCase());

	if (params.operator === "has_any") {
		const matched = targetLower.filter((l) => itemLower.includes(l));
		if (matched.length > 0) {
			return `Has Plex label(s): ${matched.join(", ")}`;
		}
	} else if (params.operator === "has_none") {
		const hasNone = targetLower.every((l) => !itemLower.includes(l));
		if (hasNone) {
			return `Does not have Plex label(s): ${params.labels.join(", ")}`;
		}
	}
	return null;
}

/**
 * Plex Added At: flag items based on when they were added to Plex.
 * "older_than" flags items added more than N days ago.
 * "newer_than" flags items added less than N days ago.
 */
function evaluatePlexAddedAt(
	item: CacheItemForEval,
	params: PlexAddedAtParams,
	ctx: EvalContext,
	plexLibraryFilter?: string[] | null,
): string | null {
	const watch = lookupPlexWatch(item, ctx.plexMap, plexLibraryFilter, ctx.plexSectionTitles);
	if (!watch?.addedAt) return null;

	const ageDays = (ctx.now.getTime() - watch.addedAt.getTime()) / (1000 * 60 * 60 * 24);

	if (params.operator === "older_than" && ageDays >= params.days) {
		return `Added to Plex ${Math.floor(ageDays)} days ago (threshold: > ${params.days} days)`;
	}
	if (params.operator === "newer_than" && ageDays < params.days) {
		return `Added to Plex ${Math.floor(ageDays)} days ago (threshold: < ${params.days} days)`;
	}
	return null;
}

// ============================================================================
// Jellyfin Rule Evaluators
// ============================================================================

function lookupJellyfinWatch(
	item: CacheItemForEval,
	jellyfinMap: JellyfinWatchMap | undefined,
): JellyfinWatchInfo | null {
	if (!jellyfinMap) return null;
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const remoteIds = data.remoteIds as Record<string, unknown> | undefined;
	const tmdbId = remoteIds?.tmdbId;
	if (!tmdbId) return null;
	const mediaType = item.itemType === "movie" ? "movie" : "series";
	// Jellyfin refreshes every item visible to every enumerated user. Missing
	// rows are not evidence that an unrelated ARR library was never watched.
	return jellyfinMap.get(`${mediaType}:${tmdbId}`) ?? null;
}

function evaluateJellyfinLastWatched(
	item: CacheItemForEval,
	params: JellyfinLastWatchedParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (params.operator === "never") {
		return !watch || watch.lastWatchedAt === null ? "Never watched (per Jellyfin)" : null;
	}
	if (!watch) return null;
	if (watch.lastWatchedAt) {
		const ageDays = (ctx.now.getTime() - watch.lastWatchedAt.getTime()) / (1000 * 60 * 60 * 24);
		if (params.operator === "older_than" && params.days && ageDays >= params.days) {
			return `Last watched ${Math.floor(ageDays)} days ago in Jellyfin (threshold: > ${params.days} days)`;
		}
		return null;
	}
	if (params.operator === "older_than" && params.days) {
		const refDate = watch.addedAt ?? item.arrAddedAt;
		if (refDate) {
			const addedDays = (ctx.now.getTime() - refDate.getTime()) / (1000 * 60 * 60 * 24);
			if (addedDays >= params.days) {
				const source = watch.addedAt ? "Jellyfin" : "library";
				return `Never watched, added to ${source} ${Math.floor(addedDays)} days ago (threshold: > ${params.days} days)`;
			}
		}
	}
	return null;
}

function evaluateJellyfinWatchCount(
	item: CacheItemForEval,
	params: JellyfinWatchCountParams,
	ctx: EvalContext,
): string | null {
	const targetKey = itemProviderKey(item);
	const hasProviderFact =
		targetKey !== null &&
		ctx.providerWatchCountFacts?.get(targetKey)?.some((fact) => fact.provider === "JELLYFIN") ===
			true;
	const factDecision = hasProviderFact
		? decideProviderWatchCountFact(item, params, ctx, "JELLYFIN")
		: undefined;
	if (hasProviderFact && (factDecision?.kind !== "known" || !factDecision.matched)) return null;
	const grant =
		factDecision?.kind === "known" && factDecision.matched ? factDecision.grant : undefined;
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (!watch) {
		if (grant) {
			if (params.operator === "greater_than" && grant.observedValue > params.count) {
				return `Jellyfin play count: ${grant.observedValue} (threshold: > ${params.count})`;
			}
			if (params.operator === "less_than" && grant.observedValue < params.count) {
				return `Jellyfin play count: ${grant.observedValue} (threshold: < ${params.count})`;
			}
			return null;
		}
		if (
			ctx.jellyfinMap &&
			ctx.jellyfinMap.size > 0 &&
			params.operator === "less_than" &&
			params.count > 0 &&
			item.hasFile &&
			item.arrAddedAt
		) {
			const ageDays = Math.floor(
				(ctx.now.getTime() - item.arrAddedAt.getTime()) / (1000 * 60 * 60 * 24),
			);
			return `Not tracked by Jellyfin, in library for ${ageDays} days (threshold: < ${params.count} plays)`;
		}
		return null;
	}
	const count = grant?.observedValue ?? watch.watchCount;
	const ageCtx =
		count === 0 && watch.addedAt
			? `, added ${Math.floor((ctx.now.getTime() - watch.addedAt.getTime()) / (1000 * 60 * 60 * 24))} days ago`
			: "";
	if (params.operator === "less_than" && count < params.count)
		return `Jellyfin play count: ${count}${ageCtx} (threshold: < ${params.count})`;
	if (params.operator === "greater_than" && count > params.count)
		return `Jellyfin play count: ${count} (threshold: > ${params.count})`;
	return null;
}

function evaluateJellyfinOnDeck(
	item: CacheItemForEval,
	params: JellyfinOnDeckParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (!watch) return null;
	if (params.isDeck && watch.onDeck) return "Item is on Jellyfin Continue Watching";
	if (!params.isDeck && !watch.onDeck) return "Item is not on Jellyfin Continue Watching";
	return null;
}

function evaluateJellyfinUserRating(
	item: CacheItemForEval,
	params: JellyfinUserRatingParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (params.operator === "unrated")
		return !watch || watch.userRating === null ? "Unrated in Jellyfin" : null;
	if (!watch || watch.userRating === null) return null;
	if (
		params.operator === "less_than" &&
		params.rating !== undefined &&
		watch.userRating < params.rating
	)
		return `Jellyfin rating: ${watch.userRating.toFixed(1)} (threshold: < ${params.rating})`;
	if (
		params.operator === "greater_than" &&
		params.rating !== undefined &&
		watch.userRating > params.rating
	)
		return `Jellyfin rating: ${watch.userRating.toFixed(1)} (threshold: > ${params.rating})`;
	return null;
}

function evaluateJellyfinWatchedBy(
	item: CacheItemForEval,
	params: JellyfinWatchedByParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (!watch) return null;
	const watchedBy = watch.watchedByUsers.map((u) => u.toLowerCase());
	const targetNames = params.userNames.map((n) => n.toLowerCase());
	if (params.operator === "includes_any") {
		const matched = targetNames.filter((n) => watchedBy.includes(n));
		if (matched.length > 0) return `Watched by Jellyfin user(s): ${matched.join(", ")}`;
	} else if (params.operator === "excludes_all") {
		if (targetNames.every((n) => !watchedBy.includes(n)))
			return `Not watched by Jellyfin user(s): ${params.userNames.join(", ")}`;
	}
	return null;
}

function evaluateJellyfinAddedAt(
	item: CacheItemForEval,
	params: JellyfinAddedAtParams,
	ctx: EvalContext,
): string | null {
	const watch = lookupJellyfinWatch(item, ctx.jellyfinMap);
	if (!watch?.addedAt) return null;
	const ageDays = (ctx.now.getTime() - watch.addedAt.getTime()) / (1000 * 60 * 60 * 24);
	if (params.operator === "older_than" && ageDays >= params.days)
		return `Added to Jellyfin ${Math.floor(ageDays)} days ago (threshold: > ${params.days} days)`;
	if (params.operator === "newer_than" && ageDays < params.days)
		return `Added to Jellyfin ${Math.floor(ageDays)} days ago (threshold: < ${params.days} days)`;
	return null;
}

function evaluateJellyfinEpisodeCompletion(
	item: CacheItemForEval,
	params: JellyfinEpisodeCompletionParams,
	ctx: EvalContext,
): string | null {
	if (item.itemType !== "series") return null;
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const tmdbId = (data.remoteIds as Record<string, unknown> | undefined)?.tmdbId;
	if (typeof tmdbId !== "number") return null;

	const stats = ctx.jellyfinEpisodeMap?.get(tmdbId);
	if (!stats || stats.total === 0) return null;

	let total: number;
	let watched: number;
	if (params.minSeason != null && stats.seasons.size > 0) {
		total = 0;
		watched = 0;
		for (const [seasonNum, seasonStats] of stats.seasons) {
			if (seasonNum >= params.minSeason) {
				total += seasonStats.total;
				watched += seasonStats.watched;
			}
		}
		if (total === 0) return null;
	} else {
		total = stats.total;
		watched = stats.watched;
	}

	const pct = (watched / total) * 100;
	const seasonSuffix = params.minSeason != null ? ` (seasons >= ${params.minSeason})` : "";
	if (params.operator === "less_than" && pct < params.percentage)
		return `Jellyfin episode completion ${pct.toFixed(0)}% (${watched}/${total}) < ${params.percentage}%${seasonSuffix}`;
	if (params.operator === "greater_than" && pct > params.percentage)
		return `Jellyfin episode completion ${pct.toFixed(0)}% (${watched}/${total}) > ${params.percentage}%${seasonSuffix}`;
	return null;
}

// ============================================================================
// Phase C: New Rule Evaluators
// ============================================================================

/**
 * IMDb Rating rule: flag items based on IMDb rating from the data blob.
 */
function evaluateImdbRatingRule(
	item: CacheItemForEval,
	params: ImdbRatingRuleParams,
): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	if (data.service !== "radarr") return null;

	// Extract IMDb rating: ratings.imdb.value
	if (typeof data.ratings !== "object" || data.ratings === null) {
		return params.operator === "unrated" ? "No IMDb rating" : null;
	}
	const ratings = data.ratings as Record<string, unknown>;
	const imdb = ratings.imdb as Record<string, unknown> | undefined;
	if (!imdb || typeof imdb.value !== "number" || imdb.value === 0) {
		return params.operator === "unrated" ? "No IMDb rating" : null;
	}
	if (!Number.isFinite(imdb.value) || imdb.value < 0 || imdb.value > 10) return null;

	if (params.operator === "unrated") return null; // Has a rating, doesn't match unrated

	const rating = imdb.value;
	if (params.score === undefined) return null;

	if (params.operator === "less_than" && rating < params.score) {
		return `IMDb rating: ${rating.toFixed(1)} (threshold: < ${params.score})`;
	}
	if (params.operator === "greater_than" && rating > params.score) {
		return `IMDb rating: ${rating.toFixed(1)} (threshold: > ${params.score})`;
	}
	return null;
}

/** Cache compiled regexes to avoid re-compiling per item. Rejects unsafe patterns. */
const regexCache = new Map<string, RegExp>();
const MAX_REGEX_CACHE = 200;
function getCachedRegex(pattern: string): RegExp | null {
	let cached = regexCache.get(pattern);
	if (cached) return cached;
	if (!isRegexSafe(pattern)) return null;
	try {
		// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
		cached = new RegExp(pattern, "i");
		// FIFO eviction when cache is full
		if (regexCache.size >= MAX_REGEX_CACHE) {
			const firstKey = regexCache.keys().next().value;
			if (firstKey !== undefined) regexCache.delete(firstKey);
		}
		regexCache.set(pattern, cached);
		return cached;
	} catch {
		return null;
	}
}

/**
 * File Path rule: flag items based on file path regex matching.
 */
function evaluateFilePathRule(item: CacheItemForEval, params: FilePathRuleParams): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;

	const field = params.field ?? "path";
	let pathValue: string | null = null;

	if (field === "path") {
		pathValue = typeof data.path === "string" ? data.path : null;
		// Fallback to movieFile.path or folderName
		if (!pathValue) {
			const movieFile = data.movieFile as Record<string, unknown> | undefined;
			if (movieFile && typeof movieFile.path === "string") pathValue = movieFile.path;
		}
		if (!pathValue && typeof data.folderName === "string") pathValue = data.folderName;
	} else {
		pathValue = typeof data.rootFolderPath === "string" ? data.rootFolderPath : null;
	}

	if (!pathValue) return null;

	const regex = getCachedRegex(params.pattern);
	if (!regex) return null;

	const matches = regex.test(pathValue);
	if (params.operator === "matches" && matches) {
		return `Path "${pathValue}" matches pattern /${params.pattern}/`;
	}
	if (params.operator === "not_matches" && !matches) {
		return `Path "${pathValue}" does not match pattern /${params.pattern}/`;
	}
	return null;
}

/**
 * Audio Channels rule: flag items by audio channel count.
 * Parses channel count from audioCodec string.
 */
function evaluateAudioChannelsRule(
	item: CacheItemForEval,
	params: AudioChannelsRuleParams,
): string | null {
	const meta = extractFileMetadata(item);
	if (!meta?.audioCodec) return null;

	const channels = parseAudioChannels(meta.audioCodec);
	if (channels === null) return null;

	if (params.operator === "is" && channels === params.channels) {
		return `Audio channels: ${channels} (matches: ${params.channels})`;
	}
	if (params.operator === "is_not" && channels !== params.channels) {
		return `Audio channels: ${channels} (not: ${params.channels})`;
	}
	if (params.operator === "greater_than" && channels > params.channels) {
		return `Audio channels: ${channels} (threshold: > ${params.channels})`;
	}
	if (params.operator === "less_than" && channels < params.channels) {
		return `Audio channels: ${channels} (threshold: < ${params.channels})`;
	}
	return null;
}

/**
 * Parse audio channel count from codec string.
 * Common patterns: "5.1" → 6, "7.1" → 8, "Stereo" → 2, "Mono" → 1, "Atmos" → 8
 */
function parseAudioChannels(codec: string): number | null {
	const lower = codec.toLowerCase();

	// Explicit channel patterns: "5.1", "7.1", "2.0"
	const channelMatch = lower.match(/(\d+)\.(\d+)/);
	if (channelMatch?.[1] && channelMatch[2]) {
		return Number.parseInt(channelMatch[1], 10) + Number.parseInt(channelMatch[2], 10);
	}

	// Named patterns
	if (lower.includes("mono")) return 1;
	if (lower.includes("stereo")) return 2;
	if (lower.includes("atmos")) return 8;

	return null;
}

/**
 * Tag Match rule: flag items based on ARR tag IDs (inclusion filter).
 * The inverse of the exclusion filter — matches when tags ARE present.
 */
function evaluateTagMatchRule(item: CacheItemForEval, params: TagMatchRuleParams): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const itemTags = Array.isArray(data.tags) ? data.tags : [];

	if (params.operator === "includes_any") {
		const matched: number[] = [];
		for (const tagId of params.tagIds) {
			if (itemTags.includes(tagId) || itemTags.includes(String(tagId))) {
				matched.push(tagId);
			}
		}
		if (matched.length > 0) {
			return `Has tag(s): ${matched.join(", ")} (match: includes_any [${params.tagIds.join(", ")}])`;
		}
	} else if (params.operator === "excludes_all") {
		const hasNone = params.tagIds.every(
			(tagId) => !itemTags.includes(tagId) && !itemTags.includes(String(tagId)),
		);
		if (hasNone) {
			return `Does not have any tag(s): [${params.tagIds.join(", ")}]`;
		}
	}
	return null;
}

// ============================================================================
// Phase 2: Behavior-Aware Evaluators
// ============================================================================

/**
 * Episode completion: flag series where watched episodes are below/above a percentage.
 * Only applies to series items (itemType === "series").
 */
function evaluatePlexEpisodeCompletion(
	item: CacheItemForEval,
	params: PlexEpisodeCompletionParams,
	ctx: EvalContext,
): string | null {
	if (item.itemType !== "series") return null;

	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const tmdbId = (data.remoteIds as Record<string, unknown> | undefined)?.tmdbId;
	if (typeof tmdbId !== "number") return null;

	const stats = ctx.plexEpisodeMap?.get(tmdbId);
	if (!stats || stats.total === 0) return null;

	// When minSeason is set, only count episodes from seasons >= minSeason
	let total: number;
	let watched: number;
	if (params.minSeason != null && stats.seasons.size > 0) {
		total = 0;
		watched = 0;
		for (const [seasonNum, seasonStats] of stats.seasons) {
			if (seasonNum >= params.minSeason) {
				total += seasonStats.total;
				watched += seasonStats.watched;
			}
		}
		if (total === 0) return null; // No episodes in filtered seasons
	} else {
		total = stats.total;
		watched = stats.watched;
	}

	const pct = (watched / total) * 100;
	const seasonSuffix = params.minSeason != null ? ` (seasons >= ${params.minSeason})` : "";

	if (params.operator === "less_than" && pct < params.percentage) {
		return `Episode completion ${pct.toFixed(0)}% (${watched}/${total}) < ${params.percentage}%${seasonSuffix}`;
	}
	if (params.operator === "greater_than" && pct > params.percentage) {
		return `Episode completion ${pct.toFixed(0)}% (${watched}/${total}) > ${params.percentage}%${seasonSuffix}`;
	}

	return null;
}

/**
 * User retention: flag based on which users have watched/not watched.
 * Combines Plex and/or Tautulli user data depending on source setting.
 */
function evaluateUserRetention(
	item: CacheItemForEval,
	params: UserRetentionParams,
	ctx: EvalContext,
): string | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const tmdbId = (data.remoteIds as Record<string, unknown> | undefined)?.tmdbId;
	if (typeof tmdbId !== "number") return null;

	const key = `${item.itemType}:${tmdbId}`;

	// Gather users who watched from specified source(s)
	const watchedUsers = new Set<string>();
	const source = params.source ?? "plex";

	if (source === "plex" || source === "either") {
		const plex = ctx.plexMap?.get(key);
		if (plex && hasUnattributedPlexPlay(plex) && params.operator === "watched_by_none") return null;
		if (plex?.watchedByUsers) {
			for (const u of plex.watchedByUsers) watchedUsers.add(u.toLowerCase());
		}
	}
	if (source === "tautulli" || source === "either") {
		const tautulli = ctx.tautulliMap?.get(key);
		if (tautulli?.watchedByUsers) {
			for (const u of tautulli.watchedByUsers) watchedUsers.add(u.toLowerCase());
		}
	}

	if (params.operator === "watched_by_none") {
		if (watchedUsers.size === 0) {
			return `Not watched by any user (source: ${source})`;
		}
	} else if (params.operator === "watched_by_all") {
		const targetUsers = params.userNames;
		if (targetUsers && targetUsers.length > 0) {
			const allWatched = targetUsers.every((u) => watchedUsers.has(u.toLowerCase()));
			if (allWatched) {
				return `Watched by all specified users: ${targetUsers.join(", ")} (source: ${source})`;
			}
		}
	} else if (params.operator === "watched_by_count") {
		const minUsers = params.minUsers ?? 1;
		if (watchedUsers.size >= minUsers) {
			return `Watched by ${watchedUsers.size} user(s) >= ${minUsers} (source: ${source})`;
		}
	}

	return null;
}

/**
 * Staleness score: weighted 0-100 score combining multiple signals.
 * Higher = more stale. Uses Plex and item data.
 */
const DEFAULT_STALENESS_WEIGHTS = {
	daysSinceLastWatch: 0.3,
	inverseWatchCount: 0.2,
	notOnDeck: 0.1,
	lowUserRating: 0.15,
	lowTmdbRating: 0.15,
	sizeOnDisk: 0.1,
};

function stalenessRequiresArrRating(parameters: Record<string, unknown>): boolean {
	const weights = parameters.weights;
	if (typeof weights !== "object" || weights === null || Array.isArray(weights)) return true;
	const lowTmdbRating = (weights as Record<string, unknown>).lowTmdbRating;
	return typeof lowTmdbRating === "number" ? lowTmdbRating > 0 : true;
}

function evaluateStalenessScore(
	item: CacheItemForEval,
	params: StalenessScoreParams,
	ctx: EvalContext,
): string | null {
	const w = params.weights ?? DEFAULT_STALENESS_WEIGHTS;

	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;
	const data = parsed as Record<string, unknown>;
	const tmdbId = (data.remoteIds as Record<string, unknown> | undefined)?.tmdbId;
	const key = typeof tmdbId === "number" ? `${item.itemType}:${tmdbId}` : null;

	const plex = key ? ctx.plexMap?.get(key) : undefined;
	if (plex && w.daysSinceLastWatch !== 0 && hasUndatedPlexPlay(plex)) return null;

	// 1. Days since last watch (365+ days = 100, 0 days = 0)
	let daysSinceScore = 100;
	if (plex?.lastWatchedAt) {
		const days =
			(ctx.now.getTime() - new Date(plex.lastWatchedAt).getTime()) / (1000 * 60 * 60 * 24);
		daysSinceScore = Math.min(100, (days / 365) * 100);
	}

	// 2. Inverse watch count (0 plays = 100, 10+ plays = 0)
	let watchCountScore = 100;
	if (plex) {
		watchCountScore = Math.max(0, 100 - plex.watchCount * 10);
	}

	// 3. Not on deck (not on deck = 100, on deck = 0)
	const onDeckScore = plex?.onDeck ? 0 : 100;

	// 4. Low user rating (no rating or < 5 = 100, 10 = 0)
	let userRatingScore = 100;
	if (plex?.userRating !== null && plex?.userRating !== undefined) {
		userRatingScore = Math.max(0, 100 - plex.userRating * 10);
	}

	// 5. Low available *arr rating
	let arrRatingScore = 100;
	const arrRating = extractRating(item);
	if (arrRating !== null) {
		arrRatingScore = Math.max(0, 100 - arrRating * 10);
	}

	// 6. Size on disk (normalized: 50GB+ = 100)
	let sizeScore = 0;
	if (item.sizeOnDisk) {
		const sizeGb = Number(item.sizeOnDisk) / (1024 * 1024 * 1024);
		sizeScore = Math.min(100, (sizeGb / 50) * 100);
	}

	const total =
		daysSinceScore * w.daysSinceLastWatch +
		watchCountScore * w.inverseWatchCount +
		onDeckScore * w.notOnDeck +
		userRatingScore * w.lowUserRating +
		arrRatingScore * w.lowTmdbRating +
		sizeScore * w.sizeOnDisk;

	// Normalize by sum of weights to handle incomplete weights
	const weightSum =
		w.daysSinceLastWatch +
		w.inverseWatchCount +
		w.notOnDeck +
		w.lowUserRating +
		w.lowTmdbRating +
		w.sizeOnDisk;
	const score = weightSum > 0 ? total / weightSum : 0;

	if (params.operator === "greater_than" && score > params.threshold) {
		return `Staleness score ${score.toFixed(1)} > ${params.threshold} (watch: ${daysSinceScore.toFixed(0)}, plays: ${watchCountScore.toFixed(0)}, rating: ${arrRatingScore.toFixed(0)})`;
	}

	return null;
}

/**
 * Recently active protection: returns a match if the item was recently added
 * AND (optionally) has activity. Designed for retention mode — returns match
 * for items that SHOULD be protected, not items to delete.
 */
function evaluateRecentlyActive(
	item: CacheItemForEval,
	params: RecentlyActiveParams,
	ctx: EvalContext,
): string | null {
	if (!item.arrAddedAt) return null;

	const ageDays = (ctx.now.getTime() - item.arrAddedAt.getTime()) / (1000 * 60 * 60 * 24);
	if (ageDays > params.protectionDays) return null; // Outside protection window

	if (params.requireActivity) {
		// Check for activity signals from Plex
		const parsed = safeJsonParse(item.data);
		if (!parsed) return null;
		const data = parsed as Record<string, unknown>;
		const tmdbId = (data.remoteIds as Record<string, unknown> | undefined)?.tmdbId;
		const key = typeof tmdbId === "number" ? `${item.itemType}:${tmdbId}` : null;
		const plex = key ? ctx.plexMap?.get(key) : undefined;

		const hasActivity = plex?.onDeck || (plex?.watchCount ?? 0) > 0;
		if (!hasActivity) return null;

		return `Recently added (${Math.floor(ageDays)} days) with activity (protection window: ${params.protectionDays} days)`;
	}

	return `Recently added (${Math.floor(ageDays)} days, protection window: ${params.protectionDays} days)`;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extract the one service-specific comparable rating without crossing source
 * provenance. Radarr uses TMDb; Sonarr uses its flat SkyHook score.
 */
function extractRatingDetails(item: CacheItemForEval): ExtractedRating | null {
	const parsed = safeJsonParse(item.data);
	if (!parsed) return null;

	const data = parsed as Record<string, unknown>;

	if (typeof data.ratings !== "object" || data.ratings === null) return null;
	const ratings = data.ratings as Record<string, unknown>;

	if (data.service === "radarr") {
		const tmdb = ratings.tmdb as Record<string, unknown> | undefined;
		if (tmdb && isComparableRating(tmdb.value)) {
			return { value: tmdb.value, label: "TMDB rating" };
		}
		return null;
	}

	if (data.service === "sonarr") {
		if (isComparableRating(ratings.value)) {
			return { value: ratings.value, label: "Sonarr rating" };
		}
		return null;
	}

	return null;
}

function isComparableRating(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 10;
}

export function extractRating(item: CacheItemForEval): number | null {
	return extractRatingDetails(item)?.value ?? null;
}

/**
 * Parse rule parameters JSON string into a typed object.
 */
function parseParams(rule: LibraryCleanupRule): Record<string, unknown> | null {
	return safeJsonParse(rule.parameters) as Record<string, unknown> | null;
}

/**
 * Check if item's service type passes the rule's service filter.
 */
function passesServiceFilter(instanceService: string, serviceFilter: string | null): boolean {
	if (!serviceFilter) return true;
	const filter = safeJsonParse(serviceFilter) as string[] | null;
	if (!filter || filter.length === 0) return true;
	return filter.some((s) => s.toUpperCase() === instanceService.toUpperCase());
}

/**
 * Check if item's instance passes the rule's instance filter.
 */
function passesInstanceFilter(instanceId: string, instanceFilter: string | null): boolean {
	if (!instanceFilter) return true;
	const filter = safeJsonParse(instanceFilter) as string[] | null;
	if (!filter || filter.length === 0) return true;
	return filter.includes(instanceId);
}

/**
 * Check if item should be excluded by tag filter.
 */
function passesTagExclusion(item: CacheItemForEval, excludeTags: string | null): boolean {
	if (!excludeTags) return true;
	const tagIds = safeJsonParse(excludeTags) as number[] | null;
	if (!tagIds || tagIds.length === 0) return true;

	// Parse tags from data blob (LibraryItem stores tags as string[])
	const parsed = safeJsonParse(item.data);
	if (!parsed) return true;

	const data = parsed as Record<string, unknown>;
	const itemTags = Array.isArray(data.tags) ? data.tags : [];

	// Tags might be tag IDs (numbers) or tag labels (strings) depending on ARR version
	// Check for any overlap
	for (const excludeId of tagIds) {
		if (itemTags.includes(excludeId) || itemTags.includes(String(excludeId))) {
			return false; // excluded
		}
	}
	return true;
}

/**
 * Check if item should be excluded by title regex patterns.
 */
function passesTitleExclusion(title: string, excludeTitles: string | null): boolean {
	if (!excludeTitles) return true;
	const patterns = safeJsonParse(excludeTitles) as string[] | null;
	if (!patterns || patterns.length === 0) return true;

	for (const pattern of patterns) {
		const regex = getCachedRegex(pattern);
		if (regex?.test(title)) return false; // excluded
	}
	return true;
}

/**
 * Apply the ordinary cleanup-rule filters without evaluating its condition.
 * Episode-scoped rules reuse the series cache row for tags and instance/service
 * filtering, then evaluate the episode condition against live episode identity.
 */
export function passesCleanupRuleFilters(
	item: CacheItemForEval,
	rule: LibraryCleanupRule,
	instanceService: string,
): boolean {
	return (
		rule.enabled &&
		passesServiceFilter(instanceService, rule.serviceFilter) &&
		passesInstanceFilter(item.instanceId, rule.instanceFilter) &&
		passesTagExclusion(item, rule.excludeTags) &&
		passesTitleExclusion(item.title, rule.excludeTitles)
	);
}

// ============================================================================
// Single Condition Evaluator (extracted for composite rule support)
// ============================================================================

/**
 * Evaluate a single condition (ruleType + params) against an item.
 * This is the inner dispatch extracted from the old evaluateRule() switch.
 * Returns a reason string if matched, null otherwise.
 */
export function evaluateSingleCondition(
	item: CacheItemForEval,
	ruleType: string,
	params: Record<string, unknown>,
	ctx: EvalContext,
	plexLibFilter?: string[] | null,
): string | null {
	switch (ruleType) {
		// ── Basic rules ─────────────────────────────────────────────
		case "age":
			return evaluateAgeRule(item, params as AgeRuleParams, ctx.now);
		case "size":
			return evaluateSizeRule(item, params as SizeRuleParams);
		case "rating":
			return evaluateRatingRule(item, params as RatingRuleParams);
		case "status":
			return evaluateStatusRule(item, params as StatusRuleParams);
		case "monitored":
			return evaluateMonitoringStateRule(item, true);
		case "unmonitored":
			return evaluateMonitoringStateRule(item, false);
		case "genre":
			return evaluateGenreRule(item, params as GenreRuleParams);
		case "year_range":
			return evaluateYearRangeRule(item, params as YearRangeRuleParams);
		case "no_file":
			return evaluateNoFileRule(item);
		case "quality_profile":
			return evaluateQualityProfileRule(item, params as QualityProfileRuleParams);
		case "language":
			return evaluateLanguageRule(item, params as LanguageRuleParams);

		// ── File metadata rules ─────────────────────────────────────
		case "video_codec":
			return evaluateVideoCodecRule(item, params as VideoCodecRuleParams);
		case "audio_codec":
			return evaluateAudioCodecRule(item, params as AudioCodecRuleParams);
		case "resolution":
			return evaluateResolutionRule(item, params as ResolutionRuleParams);
		case "hdr_type":
			return evaluateHdrTypeRule(item, params as HdrTypeRuleParams);
		case "custom_format_score":
			return evaluateCustomFormatScoreRule(item, params as CustomFormatScoreRuleParams);
		case "runtime":
			return evaluateRuntimeRule(item, params as RuntimeRuleParams);
		case "release_group":
			return evaluateReleaseGroupRule(item, params as ReleaseGroupRuleParams);

		// ── Seerr rules ─────────────────────────────────────────────
		case "seerr_requested_by":
			return evaluateSeerrRequestedBy(item, params as SeerrRequestedByParams, ctx.seerrMap);
		case "seerr_request_age":
			return evaluateSeerrRequestAge(item, params as SeerrRequestAgeParams, ctx.seerrMap, ctx.now);
		case "seerr_request_status":
			return evaluateSeerrRequestStatus(item, params as SeerrRequestStatusParams, ctx.seerrMap);
		case "seerr_is_4k":
			return evaluateSeerrIs4k(item, params as SeerrIs4kParams, ctx.seerrMap);
		case "seerr_request_modified_age":
			return evaluateSeerrRequestModifiedAge(
				item,
				params as SeerrRequestModifiedAgeParams,
				ctx.seerrMap,
				ctx.now,
			);
		case "seerr_modified_by":
			return evaluateSeerrModifiedBy(item, params as SeerrModifiedByParams, ctx.seerrMap);
		case "seerr_is_requested":
			return evaluateSeerrIsRequested(item, params as SeerrIsRequestedParams, ctx.seerrMap);
		case "seerr_request_count":
			return evaluateSeerrRequestCount(item, params as SeerrRequestCountParams, ctx.seerrMap);

		// ── Tautulli rules ──────────────────────────────────────────
		case "tautulli_last_watched":
			return evaluateTautulliLastWatched(item, params as TautulliLastWatchedParams, ctx);
		case "tautulli_watch_count":
			return evaluateTautulliWatchCount(item, params as TautulliWatchCountParams, ctx);
		case "tautulli_watched_by":
			return evaluateTautulliWatchedBy(item, params as TautulliWatchedByParams, ctx);

		// ── Plex rules ─────────────────────────────────────────────
		case "media_server_presence":
			return nativePresenceMatches(item, params, ctx)
				? "Present at the last complete media-server scan"
				: null;
		case "plex_last_watched":
			return evaluatePlexLastWatched(item, params as PlexLastWatchedParams, ctx, plexLibFilter);
		case "plex_watch_count":
			return evaluatePlexWatchCount(item, params as PlexWatchCountParams, ctx, plexLibFilter);
		case "plex_on_deck":
			return evaluatePlexOnDeck(item, params as PlexOnDeckParams, ctx, plexLibFilter);
		case "plex_user_rating":
			return evaluatePlexUserRating(item, params as PlexUserRatingParams, ctx, plexLibFilter);
		case "plex_watched_by":
			return evaluatePlexWatchedBy(item, params as PlexWatchedByParams, ctx, plexLibFilter);
		case "plex_collection":
			return evaluatePlexCollection(item, params as PlexCollectionRuleParams, ctx, plexLibFilter);
		case "plex_label":
			return evaluatePlexLabel(item, params as PlexLabelRuleParams, ctx, plexLibFilter);
		case "plex_added_at":
			return evaluatePlexAddedAt(item, params as PlexAddedAtParams, ctx, plexLibFilter);

		// ── Jellyfin integration rules ─────────────────────────────
		case "jellyfin_last_watched":
			return evaluateJellyfinLastWatched(item, params as JellyfinLastWatchedParams, ctx);
		case "jellyfin_watch_count":
			return evaluateJellyfinWatchCount(item, params as JellyfinWatchCountParams, ctx);
		case "jellyfin_on_deck":
			return evaluateJellyfinOnDeck(item, params as JellyfinOnDeckParams, ctx);
		case "jellyfin_user_rating":
			return evaluateJellyfinUserRating(item, params as JellyfinUserRatingParams, ctx);
		case "jellyfin_watched_by":
			return evaluateJellyfinWatchedBy(item, params as JellyfinWatchedByParams, ctx);
		case "jellyfin_added_at":
			return evaluateJellyfinAddedAt(item, params as JellyfinAddedAtParams, ctx);
		case "jellyfin_episode_completion":
			return evaluateJellyfinEpisodeCompletion(
				item,
				params as JellyfinEpisodeCompletionParams,
				ctx,
			);

		// ── Phase C: New rule types ─────────────────────────────────
		case "imdb_rating":
			return evaluateImdbRatingRule(item, params as ImdbRatingRuleParams);
		case "file_path":
			return evaluateFilePathRule(item, params as FilePathRuleParams);
		case "audio_channels":
			return evaluateAudioChannelsRule(item, params as AudioChannelsRuleParams);
		case "tag_match":
			return evaluateTagMatchRule(item, params as TagMatchRuleParams);

		// ── Phase 2: Behavior-aware rules ────────────────────────────
		case "plex_episode_completion":
			return evaluatePlexEpisodeCompletion(item, params as PlexEpisodeCompletionParams, ctx);
		case "user_retention":
			return evaluateUserRetention(item, params as UserRetentionParams, ctx);
		case "staleness_score":
			return evaluateStalenessScore(item, params as StalenessScoreParams, ctx);
		case "recently_active":
			return evaluateRecentlyActive(item, params as RecentlyActiveParams, ctx);

		// ── Phase 4: Requester-aware cross-service rules ─────────────
		case "seerr_requester_watched":
			return evaluateSeerrRequesterWatched(item, ctx.seerrMap, ctx, plexLibFilter);
		case "seerr_requester_not_watched":
			return evaluateSeerrRequesterNotWatched(item, ctx.seerrMap, ctx, plexLibFilter);

		case "tmdb_list_member":
			return evaluateListMembership(item, params, ctx.tmdbListMemberships, "listId", "TMDb list");

		case "trakt_list_member":
			return evaluateListMembership(
				item,
				params,
				ctx.traktListMemberships,
				"listSlug",
				"Trakt list",
			);

		default:
			return null;
	}
}

/**
 * Shared evaluator for tmdb_list_member + trakt_list_member.
 *
 * Operator semantics:
 *   - `is_in`: tmdbId must be present in the cached membership set
 *   - `not_in`: tmdbId must be absent
 *
 * If the cache map is undefined (e.g., the auto-tagger didn't pre-populate
 * `tmdbListMemberships` because no rule needs it, or the prefetch failed),
 * we conservatively return null — better to not match than to match
 * incorrectly with stale/missing data.
 */
function evaluateListMembership(
	item: CacheItemForEval,
	params: Record<string, unknown>,
	memberships: EvalContext["tmdbListMemberships"],
	identifierKey: "listId" | "listSlug",
	displayLabel: string,
): string | null {
	if (!memberships) return null;
	const id = params[identifierKey];
	if (typeof id !== "string" || id.length === 0) return null;
	const op = params.operator;
	if (op !== "is_in" && op !== "not_in") return null;

	const tmdbId = extractTmdbId(item.data);
	if (tmdbId === null) return null; // item has no tmdbId — can't match against a tmdb-keyed list

	const mediaType =
		item.itemType === "movie" ? "movie" : item.itemType === "series" ? "series" : null;
	if (!mediaType) return null;
	const inList = memberships.get(id)?.has(listMembershipKey(mediaType, tmdbId)) ?? false;
	if (op === "is_in" && inList) return `In ${displayLabel} ${id}`;
	if (op === "not_in" && !inList) return `Not in ${displayLabel} ${id}`;
	return null;
}

function extractTmdbId(data: string): number | null {
	try {
		const parsed = JSON.parse(data) as { remoteIds?: { tmdbId?: number }; tmdbId?: number };
		return parsed.remoteIds?.tmdbId ?? parsed.tmdbId ?? null;
	} catch {
		return null;
	}
}

// ============================================================================
// Main Evaluator (supports both legacy single-condition and composite rules)
// ============================================================================

/**
 * Evaluate a single cache item against a single cleanup rule.
 * Returns a RuleMatch if the rule triggers, null otherwise.
 *
 * This function handles:
 * 1. Rule enable check
 * 2. Service/instance/tag/title filters
 * 3. Composite AND/OR logic (when operator is set)
 * 4. Legacy single-condition dispatch (when operator is null)
 */
function evaluateRuleLegacy(
	item: CacheItemForEval,
	rule: LibraryCleanupRule,
	instanceService: string,
	ctx: EvalContext,
): RuleMatch | null {
	if (!rule.enabled) return null;

	// Pre-filters
	if (!passesServiceFilter(instanceService, rule.serviceFilter)) return null;
	if (!passesInstanceFilter(item.instanceId, rule.instanceFilter)) return null;
	if (!passesTagExclusion(item, rule.excludeTags)) return null;
	if (!passesTitleExclusion(item.title, rule.excludeTitles)) return null;

	// Parse Plex library filter once for all Plex evaluators
	const plexLibFilter = safeJsonParse(rule.plexLibraryFilter) as string[] | null;
	const action = (rule.action ?? "delete") as RuleAction;
	const scanMediaServerAfterDelete = rule.scanMediaServerAfterDelete === true;

	// ── Composite rule path ────────────────────────────────────────
	if (rule.operator && rule.conditions) {
		const conditions = safeJsonParse(rule.conditions) as Condition[] | null;
		if (!conditions?.length) return null;

		if (rule.operator === "AND") {
			const reasons: string[] = [];
			for (const c of conditions) {
				const reason = evaluateSingleCondition(
					item,
					c.ruleType,
					c.parameters as Record<string, unknown>,
					ctx,
					plexLibFilter,
				);
				if (!reason) return null; // ALL must match
				reasons.push(reason);
			}
			return {
				ruleId: rule.id,
				ruleName: rule.name,
				reason: reasons.join(" AND "),
				action,
				...(scanMediaServerAfterDelete ? { scanMediaServerAfterDelete: true } : {}),
			};
		}

		if (rule.operator === "OR") {
			for (const c of conditions) {
				const reason = evaluateSingleCondition(
					item,
					c.ruleType,
					c.parameters as Record<string, unknown>,
					ctx,
					plexLibFilter,
				);
				if (reason) {
					return {
						ruleId: rule.id,
						ruleName: rule.name,
						reason,
						action,
						...(scanMediaServerAfterDelete ? { scanMediaServerAfterDelete: true } : {}),
					};
				}
			}
			return null; // AT LEAST ONE must match
		}
	}

	// ── Legacy single-condition path ───────────────────────────────
	const params = parseParams(rule);
	if (!params) return null;

	const reason = evaluateSingleCondition(item, rule.ruleType, params, ctx, plexLibFilter);
	return reason
		? {
				ruleId: rule.id,
				ruleName: rule.name,
				reason,
				action,
				...(scanMediaServerAfterDelete ? { scanMediaServerAfterDelete: true } : {}),
			}
		: null;
}

export type RuleEvaluationState = "true" | "false" | "unknown";

export interface RuleEvidenceCondition {
	ruleType: string;
	parameters: Record<string, unknown>;
	/** Dynamic requester leaves bind only the watch-source families used. */
	providerFamilies?: WatchSourceFamily[];
}

export interface RuleEvaluation {
	state: RuleEvaluationState;
	match: RuleMatch | null;
	evidenceConditions: RuleEvidenceCondition[];
}

export type ConditionEvidenceAvailability = (
	ruleType: string,
	parameters: Record<string, unknown>,
) => boolean;

/**
 * Parse legacy single/flat rules and versioned recursive rules at one boundary.
 * A stored expression combined with a legacy operator is ambiguous and fails closed.
 */
export function normalizeStoredCleanupRuleExpression(
	rule: Pick<LibraryCleanupRule, "ruleType" | "parameters" | "operator" | "conditions">,
): VersionedCleanupRuleExpression | null {
	const parameters = (safeJsonParse(rule.parameters) as Record<string, unknown> | null) ?? {};
	const stored = safeJsonParse(rule.conditions) as unknown;
	if (isVersionedCleanupRuleExpression(stored)) {
		if (rule.operator !== null || rule.ruleType !== "composite") return null;
		return normalizeCleanupRuleExpression({
			ruleType: rule.ruleType,
			parameters,
			expression: stored,
		});
	}
	if (stored !== null && !Array.isArray(stored)) return null;
	if (Array.isArray(stored) && stored.length > 0 && rule.operator === null) return null;
	return normalizeCleanupRuleExpression({
		ruleType: rule.ruleType,
		parameters,
		operator: rule.operator,
		conditions: Array.isArray(stored) ? stored : null,
	});
}

function parsedItemData(item: CacheItemForEval): Record<string, unknown> | null {
	const parsed = safeJsonParse(item.data);
	return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

function itemProviderKey(item: CacheItemForEval): string | null {
	const tmdbId = extractTmdbId(item.data);
	if (tmdbId === null) return null;
	return `${item.itemType}:${tmdbId}`;
}

function seerrProviderKey(item: CacheItemForEval): string | null {
	const tmdbId = extractTmdbId(item.data);
	if (tmdbId === null) return null;
	return `${item.itemType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

function hasPathEvidence(item: CacheItemForEval, parameters: Record<string, unknown>): boolean {
	const data = parsedItemData(item);
	if (!data) return false;
	if ((parameters.field ?? "path") === "rootFolderPath") {
		return typeof data.rootFolderPath === "string" && data.rootFolderPath.length > 0;
	}
	const movieFile = data.movieFile as Record<string, unknown> | undefined;
	return (
		(typeof data.path === "string" && data.path.length > 0) ||
		(typeof movieFile?.path === "string" && movieFile.path.length > 0) ||
		(typeof data.folderName === "string" && data.folderName.length > 0)
	);
}

/**
 * Establish whether a condition has enough evidence to produce a real boolean.
 * Evaluator `null` remains a definitive false only after this boundary succeeds.
 */
function nativePresenceMatches(
	item: CacheItemForEval,
	parameters: Record<string, unknown>,
	ctx: EvalContext,
): boolean {
	if (
		(item.itemType !== "movie" && item.itemType !== "series") ||
		typeof parameters.instanceId !== "string"
	)
		return false;
	return (
		resolveNativePresence(
			{ ...item, itemType: item.itemType },
			ctx.nativePresence?.get(parameters.instanceId),
		) === "present"
	);
}

function conditionEvidenceAvailable(
	scope: "cleanup" | "auto-tag",
	ruleType: string,
	parameters: Record<string, unknown>,
	item: CacheItemForEval,
	ctx: EvalContext,
	plexLibFilter: string[] | null,
	failedSources?: Set<DataSourceDependency>,
	evidenceAvailability?: ConditionEvidenceAvailability,
): boolean {
	if (evidenceAvailability && !evidenceAvailability(ruleType, parameters)) return false;
	if (ruleType === "media_server_presence") return nativePresenceMatches(item, parameters, ctx);
	const requesterRule =
		ruleType === "seerr_requester_watched" || ruleType === "seerr_requester_not_watched";
	const watchProvider =
		ruleType === "plex_watch_count"
			? "PLEX"
			: ruleType === "jellyfin_watch_count"
				? "JELLYFIN"
				: ruleType === "tautulli_watch_count"
					? "TAUTULLI"
					: null;
	const targetScopedWatchCount =
		watchProvider !== null &&
		hasTargetScopedWatchCountEvidence(item, parameters, ctx, watchProvider, plexLibFilter);
	if (
		failedSources &&
		(!requesterRule || failedSources.has("seerr")) &&
		!targetScopedWatchCount &&
		shouldSkipRuleType(ruleType, JSON.stringify(parameters), failedSources)
	) {
		return false;
	}

	const data = parsedItemData(item);
	const arrEvidence =
		typeof data?._arrDashboardEvidence === "object" &&
		data._arrDashboardEvidence !== null &&
		!Array.isArray(data._arrDashboardEvidence)
			? (data._arrDashboardEvidence as Record<string, unknown>)
			: null;
	const metadata = extractFileMetadata(item);
	const providerKey = itemProviderKey(item);
	const seerrKey = seerrProviderKey(item);
	const tmdbId = extractTmdbId(item.data);
	const plexWatch = lookupPlexWatch(item, ctx.plexMap, plexLibFilter, ctx.plexSectionTitles);
	const tautulliWatch = lookupTautulliWatch(item, ctx.tautulliMap);
	const jellyfinWatch = lookupJellyfinWatch(item, ctx.jellyfinMap);

	switch (ruleType) {
		case "size":
			return arrEvidence?.sizeOnDisk === true;
		case "monitored":
		case "unmonitored":
			return arrEvidence?.monitored === true;
		case "no_file":
			return arrEvidence?.hasFile === true;
		case "age":
		case "recently_active":
			if (!item.arrAddedAt) return false;
			return (
				ruleType !== "recently_active" || parameters.requireActivity !== true || plexWatch !== null
			);
		case "rating":
			return arrEvidence?.rating === true;
		case "status":
			return item.status !== null;
		case "genre":
			return Array.isArray(data?.genres);
		case "year_range":
			return item.year !== null;
		case "quality_profile":
			return item.qualityProfileName !== null;
		case "language":
			return (
				data !== null && (Object.hasOwn(data, "originalLanguage") || Array.isArray(data.languages))
			);
		case "video_codec":
			return metadata?.videoCodec !== null && metadata?.videoCodec !== undefined;
		case "audio_codec":
			return metadata?.audioCodec !== null && metadata?.audioCodec !== undefined;
		case "resolution":
			return metadata?.resolution !== null && metadata?.resolution !== undefined;
		case "hdr_type":
			if (!metadata) return false;
			// Auto-Tag uses cache matches only to select candidates for a mandatory live
			// file check. Its independent field guard rejects missing or conflicting reads.
			if (scope === "auto-tag")
				return parameters.operator === "none" || metadata.videoDynamicRange !== null;
			// Old cache rows cannot distinguish a raw string from a coerced value.
			// Defer both positive and negative cleanup rules until the next library sync.
			if (metadata.videoDynamicRange?.trim()) return arrEvidence?.videoDynamicRange === "present";
			return parameters.operator === "none" && arrEvidence?.videoDynamicRange === "empty";
		case "custom_format_score":
			return metadata?.customFormatScore !== null && metadata?.customFormatScore !== undefined;
		case "runtime": {
			const statistics = data?.statistics as Record<string, unknown> | undefined;
			return (
				typeof data?.runtime === "number" ||
				(typeof statistics === "object" && typeof statistics.runtime === "number")
			);
		}
		case "release_group":
			return metadata?.releaseGroup !== null && metadata?.releaseGroup !== undefined;
		case "imdb_rating": {
			return data?.service === "radarr" && arrEvidence?.imdbRating === true;
		}
		case "file_path":
			return hasPathEvidence(item, parameters);
		case "audio_channels":
			return metadata?.audioCodec ? parseAudioChannels(metadata.audioCodec) !== null : false;
		case "tag_match":
			return Array.isArray(data?.tags);

		case "seerr_requested_by":
		case "seerr_request_age":
		case "seerr_request_status":
		case "seerr_is_4k":
		case "seerr_request_modified_age":
		case "seerr_modified_by":
		case "seerr_is_requested":
		case "seerr_request_count":
			return ctx.seerrMap !== undefined && seerrKey !== null;

		case "tautulli_watch_count":
			if (
				providerKey !== null &&
				ctx.providerWatchCountFacts?.get(providerKey)?.some((fact) => fact.provider === "TAUTULLI")
			) {
				return (
					decideProviderWatchCountFact(
						item,
						parameters as TautulliWatchCountParams,
						ctx,
						"TAUTULLI",
					).kind === "known"
				);
			}
			return providerKey !== null && tautulliWatch !== null;
		case "tautulli_watched_by":
			return providerKey !== null && tautulliWatch !== null;
		case "tautulli_last_watched":
			return (
				providerKey !== null &&
				tautulliWatch !== null &&
				(parameters.operator === "never" ||
					tautulliWatch.lastWatchedAt !== null ||
					lookupPlexWatch(item, ctx.plexMap)?.addedAt != null ||
					item.arrAddedAt !== null)
			);

		case "plex_watch_count":
			if (
				providerKey !== null &&
				ctx.providerWatchCountFacts?.get(providerKey)?.some((fact) => fact.provider === "PLEX")
			) {
				return (
					decideProviderWatchCountFact(
						item,
						parameters as PlexWatchCountParams,
						ctx,
						"PLEX",
						plexLibFilter,
					).kind === "known"
				);
			}
			return providerKey !== null && plexWatch !== null;
		case "plex_watched_by": {
			if (providerKey === null || !plexWatch) return false;
			if (!hasUnattributedPlexPlay(plexWatch)) return true;
			const names = (parameters as PlexWatchedByParams).userNames;
			return plexWatch.watchedByUsers.some((user) =>
				names.some((name) => name.toLowerCase() === user.toLowerCase()),
			);
		}
		case "plex_on_deck":
		case "plex_collection":
		case "plex_label":
			return providerKey !== null && plexWatch !== null;
		case "plex_last_watched":
			return (
				providerKey !== null &&
				plexWatch !== null &&
				!hasUndatedPlexPlay(plexWatch) &&
				(parameters.operator === "never" ||
					plexWatch.lastWatchedAt !== null ||
					plexWatch.addedAt !== null ||
					item.arrAddedAt !== null)
			);
		case "plex_user_rating":
			return (
				providerKey !== null &&
				plexWatch !== null &&
				(parameters.operator === "unrated" || plexWatch.userRating !== null)
			);
		case "plex_added_at":
			return providerKey !== null && plexWatch?.addedAt != null;

		case "jellyfin_watch_count":
			if (
				providerKey !== null &&
				ctx.providerWatchCountFacts?.get(providerKey)?.some((fact) => fact.provider === "JELLYFIN")
			) {
				return (
					decideProviderWatchCountFact(
						item,
						parameters as JellyfinWatchCountParams,
						ctx,
						"JELLYFIN",
					).kind === "known"
				);
			}
			return providerKey !== null && jellyfinWatch !== null;
		case "jellyfin_on_deck":
		case "jellyfin_watched_by":
			return providerKey !== null && jellyfinWatch !== null;
		case "jellyfin_last_watched":
			return (
				providerKey !== null &&
				jellyfinWatch !== null &&
				(parameters.operator === "never" ||
					jellyfinWatch.lastWatchedAt !== null ||
					jellyfinWatch.addedAt !== null ||
					item.arrAddedAt !== null)
			);
		case "jellyfin_user_rating":
			return (
				providerKey !== null &&
				jellyfinWatch !== null &&
				(parameters.operator === "unrated" || jellyfinWatch.userRating !== null)
			);
		case "jellyfin_added_at":
			return providerKey !== null && jellyfinWatch?.addedAt != null;

		case "plex_episode_completion": {
			if (item.itemType !== "series" || tmdbId === null) return false;
			const stats = ctx.plexEpisodeMap?.get(tmdbId);
			if (!stats || stats.total === 0) return false;
			if (parameters.minSeason == null) return true;
			if (stats.seasons.size === 0) return false;
			return [...stats.seasons].some(
				([season, seasonStats]) =>
					season >= (parameters.minSeason as number) && seasonStats.total > 0,
			);
		}
		case "jellyfin_episode_completion": {
			if (item.itemType !== "series" || tmdbId === null) return false;
			const stats = ctx.jellyfinEpisodeMap?.get(tmdbId);
			if (!stats || stats.total === 0) return false;
			if (parameters.minSeason == null) return true;
			if (stats.seasons.size === 0) return false;
			return [...stats.seasons].some(
				([season, seasonStats]) =>
					season >= (parameters.minSeason as number) && seasonStats.total > 0,
			);
		}
		case "user_retention": {
			if (providerKey === null) return false;
			const source = (parameters.source as string | undefined) ?? "plex";
			if (source === "tautulli") return tautulliWatch !== null;
			const watch = lookupPlexWatch(item, ctx.plexMap);
			if (!plexWatch || !watch || (source !== "plex" && !tautulliWatch)) return false;
			return (
				!hasUnattributedPlexPlay(watch) ||
				evaluateUserRetention(item, parameters as UserRetentionParams, ctx) !== null
			);
		}
		case "staleness_score": {
			const watch = lookupPlexWatch(item, ctx.plexMap);
			return (
				data !== null &&
				providerKey !== null &&
				plexWatch !== null &&
				watch !== null &&
				((parameters as StalenessScoreParams).weights?.daysSinceLastWatch === 0 ||
					!hasUndatedPlexPlay(watch)) &&
				(!stalenessRequiresArrRating(parameters) || arrEvidence?.rating === true)
			);
		}
		case "seerr_requester_watched":
		case "seerr_requester_not_watched": {
			if (!ctx.seerrMap || seerrKey === null) return false;
			const requests = ctx.seerrMap.get(seerrKey) ?? [];
			if (requests.length === 0) return true;
			const families = configuredRequesterWatchSourceFamilies(ctx);
			const completeFamilies = families.filter(
				(family) =>
					requesterFamilyIsComplete(family, ctx, failedSources) &&
					requesterFamilyHasCurrentItemEvidence(item, family, ctx, requests, plexLibFilter),
			);
			const matchingFamilies = completeFamilies.filter((family) =>
				requesterFamilyMatches(item, requests, family, ctx, plexLibFilter),
			);
			return (
				families.length > 0 &&
				(matchingFamilies.length > 0 || completeFamilies.length === families.length)
			);
		}
		case "tmdb_list_member": {
			const listId = parameters.listId;
			return (
				tmdbId !== null &&
				typeof listId === "string" &&
				ctx.tmdbListMemberships?.has(listId) === true
			);
		}
		case "trakt_list_member": {
			const listSlug = parameters.listSlug;
			return (
				tmdbId !== null &&
				typeof listSlug === "string" &&
				ctx.traktListMemberships?.has(listSlug) === true
			);
		}
		default:
			return false;
	}
}

/** Shared leaf-level three-valued boundary for cleanup and auto-tag rules. */
export function evaluateSingleConditionState(
	item: CacheItemForEval,
	ruleType: string,
	parameters: Record<string, unknown>,
	ctx: EvalContext,
	plexLibFilter?: string[] | null,
	failedSources?: Set<DataSourceDependency>,
	scope: "cleanup" | "auto-tag" = "cleanup",
): { state: RuleEvaluationState; reason: string | null } {
	const filter = plexLibFilter ?? null;
	if (!conditionEvidenceAvailable(scope, ruleType, parameters, item, ctx, filter, failedSources)) {
		return { state: "unknown", reason: null };
	}
	const reason = evaluateSingleCondition(item, ruleType, parameters, ctx, filter);
	return reason ? { state: "true", reason } : { state: "false", reason: null };
}

function evaluateExpressionNode(
	node: CleanupRuleExpression,
	item: CacheItemForEval,
	ctx: EvalContext,
	plexLibFilter: string[] | null,
	failedSources?: Set<DataSourceDependency>,
	evidenceAvailability?: ConditionEvidenceAvailability,
): {
	state: RuleEvaluationState;
	reasons: string[];
	evidenceConditions: RuleEvidenceCondition[];
} {
	if (node.type === "condition") {
		if (
			!conditionEvidenceAvailable(
				"cleanup",
				node.ruleType,
				node.parameters,
				item,
				ctx,
				plexLibFilter,
				failedSources,
				evidenceAvailability,
			)
		) {
			return { state: "unknown", reasons: [], evidenceConditions: [] };
		}
		const reason = evaluateSingleCondition(
			item,
			node.ruleType,
			node.parameters,
			ctx,
			plexLibFilter,
		);
		const evidenceCondition: RuleEvidenceCondition = {
			ruleType: node.ruleType,
			parameters: node.parameters,
		};
		if (
			node.ruleType === "seerr_requester_watched" ||
			node.ruleType === "seerr_requester_not_watched"
		) {
			evidenceCondition.providerFamilies = requesterEvidenceFamilies(
				item,
				ctx,
				plexLibFilter,
				failedSources,
			);
		}
		const evidenceConditions = [evidenceCondition];
		return reason
			? { state: "true", reasons: [reason], evidenceConditions }
			: { state: "false", reasons: [], evidenceConditions };
	}
	if (node.type === "not") {
		const child = evaluateExpressionNode(
			node.child,
			item,
			ctx,
			plexLibFilter,
			failedSources,
			evidenceAvailability,
		);
		if (child.state === "unknown") return child;
		if (child.state === "true") {
			return { state: "false", reasons: [], evidenceConditions: child.evidenceConditions };
		}
		return {
			state: "true",
			reasons: ["NOT condition matched"],
			evidenceConditions: child.evidenceConditions,
		};
	}
	const children = node.children.map((child) =>
		evaluateExpressionNode(child, item, ctx, plexLibFilter, failedSources, evidenceAvailability),
	);
	if (node.operator === "AND") {
		const failed = children.find((child) => child.state === "false");
		if (failed) {
			return { state: "false", reasons: [], evidenceConditions: failed.evidenceConditions };
		}
		if (children.some((child) => child.state === "unknown")) {
			return { state: "unknown", reasons: [], evidenceConditions: [] };
		}
		return {
			state: "true",
			reasons: children.flatMap((child) => child.reasons),
			evidenceConditions: children.flatMap((child) => child.evidenceConditions),
		};
	}
	const matched = children.find((child) => child.state === "true");
	if (matched) return matched;
	if (children.some((child) => child.state === "unknown")) {
		return { state: "unknown", reasons: [], evidenceConditions: [] };
	}
	return {
		state: "false",
		reasons: [],
		evidenceConditions: children.flatMap((child) => child.evidenceConditions),
	};
}

/** Canonical three-valued evaluator used by execution, preview, and explain. */
export function evaluateRuleState(
	item: CacheItemForEval,
	rule: LibraryCleanupRule,
	instanceService: string,
	ctx: EvalContext,
	failedSources?: Set<DataSourceDependency>,
	evidenceAvailability?: ConditionEvidenceAvailability,
): RuleEvaluation {
	if (!rule.enabled) return { state: "false", match: null, evidenceConditions: [] };
	if (!passesServiceFilter(instanceService, rule.serviceFilter))
		return { state: "false", match: null, evidenceConditions: [] };
	if (!passesInstanceFilter(item.instanceId, rule.instanceFilter))
		return { state: "false", match: null, evidenceConditions: [] };
	if (!passesTagExclusion(item, rule.excludeTags))
		return { state: "false", match: null, evidenceConditions: [] };
	if (!passesTitleExclusion(item.title, rule.excludeTitles))
		return { state: "false", match: null, evidenceConditions: [] };

	const expression = normalizeStoredCleanupRuleExpression(rule);
	if (!expression) return { state: "unknown", match: null, evidenceConditions: [] };
	if (cleanupRuleUsesNativePresence({ expression }))
		return { state: "unknown", match: null, evidenceConditions: [] };
	const plexLibFilter = safeJsonParse(rule.plexLibraryFilter) as string[] | null;
	const result = evaluateExpressionNode(
		expression.root,
		item,
		ctx,
		plexLibFilter,
		failedSources,
		evidenceAvailability,
	);
	if (result.state !== "true") {
		return {
			state: result.state,
			match: null,
			evidenceConditions: result.evidenceConditions,
		};
	}
	// Preserve the established reason wording for legacy rows while the
	// recursive evaluator remains the sole authority for truth/unknown state.
	const legacyMatch = evaluateRuleLegacy(item, rule, instanceService, ctx);
	return {
		state: "true",
		evidenceConditions: result.evidenceConditions,
		match: {
			ruleId: rule.id,
			ruleName: rule.name,
			reason: legacyMatch?.reason ?? (result.reasons.join(" AND ") || "Rule expression matched"),
			action: (rule.action ?? "delete") as RuleAction,
			...(rule.scanMediaServerAfterDelete === true ? { scanMediaServerAfterDelete: true } : {}),
		},
	};
}

/** Compatibility wrapper for callers that only need match/no-match. */
export function evaluateRule(
	item: CacheItemForEval,
	rule: LibraryCleanupRule,
	instanceService: string,
	ctx: EvalContext,
	failedSources?: Set<DataSourceDependency>,
	evidenceAvailability?: ConditionEvidenceAvailability,
): RuleMatch | null {
	return evaluateRuleState(item, rule, instanceService, ctx, failedSources, evidenceAvailability)
		.match;
}

/**
 * Evaluate a cache item against all rules (sorted by priority).
 *
 * Two-phase evaluation:
 * 1. Retention rules checked first — if ANY match, item is protected (returns null).
 * 2. Cleanup rules checked in priority order — first match wins.
 *
 * When `failedSources` is provided, unavailable cleanup rules are skipped.
 * An applicable retention rule with unavailable evidence protects the item:
 * cleanup cannot safely disprove that retention rule.
 */
export function evaluateItemAgainstRules(
	item: CacheItemForEval,
	rules: LibraryCleanupRule[],
	instanceService: string,
	ctx: EvalContext,
	failedSources?: Set<DataSourceDependency>,
): RuleMatch | null {
	const policy = evaluateItemPolicyState(item, rules, instanceService, ctx, failedSources);
	return policy.kind === "cleanup" ? policy.match : null;
}

export type ItemPolicyState =
	| { kind: "cleanup"; match: RuleMatch; evidenceConditions: RuleEvidenceCondition[] }
	| { kind: "retained"; ruleId: string; evidence: "true" | "unknown" }
	| { kind: "no_match" };

/**
 * Canonical policy decision shared by preview, direct execution, and queued
 * execution. Retention is fail-closed, while cleanup requires a proven TRUE.
 * Cleanup precedence is deterministic even when persisted priorities tie.
 */
export function evaluateItemPolicyState(
	item: CacheItemForEval,
	rules: LibraryCleanupRule[],
	instanceService: string,
	ctx: EvalContext,
	failedSources?: Set<DataSourceDependency>,
): ItemPolicyState {
	const orderedRules = [...rules].sort(
		(left, right) => left.priority - right.priority || left.id.localeCompare(right.id),
	);

	// Phase 1: Check retention rules first — any match = protected
	for (const rule of orderedRules) {
		if (!rule.retentionMode) continue;
		if (!passesCleanupRuleFilters(item, rule, instanceService)) continue;
		const evaluation = evaluateRuleState(item, rule, instanceService, ctx, failedSources);
		if (evaluation.state !== "false") {
			return { kind: "retained", ruleId: rule.id, evidence: evaluation.state };
		}
	}

	// Phase 2: Check cleanup rules — first match wins
	for (const rule of orderedRules) {
		if (rule.retentionMode) continue;
		const evaluation = evaluateRuleState(item, rule, instanceService, ctx, failedSources);
		if (evaluation.match) {
			return {
				kind: "cleanup",
				match: evaluation.match,
				evidenceConditions: evaluation.evidenceConditions,
			};
		}
	}
	return { kind: "no_match" };
}

/**
 * Explain how each rule would evaluate against a specific item.
 * Returns per-rule breakdown for the explain endpoint.
 */
export function explainItemAgainstRules(
	item: CacheItemForEval,
	rules: LibraryCleanupRule[],
	instanceService: string,
	ctx: EvalContext,
	episodeEvidence?: EpisodeExplainEvidence,
	failedSources?: Set<DataSourceDependency>,
): Array<{
	ruleId: string;
	ruleName: string;
	matched: boolean;
	reason: string | null;
	filteredBy:
		| "service_filter"
		| "instance_filter"
		| "tag_exclusion"
		| "title_exclusion"
		| "scope_filter"
		| "evidence_unavailable"
		| "unsupported_rule"
		| "disabled"
		| null;
	retentionMode: boolean;
}> {
	const results: Array<{
		ruleId: string;
		ruleName: string;
		matched: boolean;
		reason: string | null;
		filteredBy:
			| "service_filter"
			| "instance_filter"
			| "tag_exclusion"
			| "title_exclusion"
			| "scope_filter"
			| "evidence_unavailable"
			| "unsupported_rule"
			| "disabled"
			| null;
		retentionMode: boolean;
	}> = [];

	for (const rule of rules) {
		if (!rule.enabled) {
			results.push({
				ruleId: rule.id,
				ruleName: rule.name,
				matched: false,
				reason: null,
				filteredBy: "disabled",
				retentionMode: rule.retentionMode,
			});
			continue;
		}

		const targetsEpisode = rule.targetScope === "episode";
		if (targetsEpisode && !isSupportedEpisodeCleanupRule(rule)) {
			results.push({
				ruleId: rule.id,
				ruleName: rule.name,
				matched: false,
				reason: null,
				filteredBy: "unsupported_rule",
				retentionMode: rule.retentionMode,
			});
			continue;
		}
		if (
			(targetsEpisode && !episodeEvidence) ||
			(!targetsEpisode && episodeEvidence && !rule.retentionMode)
		) {
			results.push({
				ruleId: rule.id,
				ruleName: rule.name,
				matched: false,
				reason: null,
				filteredBy: "scope_filter",
				retentionMode: rule.retentionMode,
			});
			continue;
		}

		// Check pre-filters and report which one blocked
		const filteredBy = getFilterReason(item, rule, instanceService);
		if (filteredBy) {
			results.push({
				ruleId: rule.id,
				ruleName: rule.name,
				matched: false,
				reason: null,
				filteredBy,
				retentionMode: rule.retentionMode,
			});
			continue;
		}

		// Evaluate the rule
		let evaluation: RuleEvaluation;
		if (targetsEpisode) {
			const episodeEvaluation = evaluateEpisodeWatchCountEvidence(
				episodeEvidence?.watchEvidence ?? [],
				rule,
			);
			evaluation = { ...episodeEvaluation, evidenceConditions: [] };
		} else {
			evaluation = evaluateRuleState(item, rule, instanceService, ctx, failedSources);
		}
		results.push({
			ruleId: rule.id,
			ruleName: rule.name,
			matched: evaluation.match !== null,
			reason: evaluation.match?.reason ?? null,
			filteredBy: evaluation.state === "unknown" ? "evidence_unavailable" : null,
			retentionMode: rule.retentionMode,
		});
	}

	return results;
}

/**
 * Check if a rule should be skipped because its data source failed.
 * Examines both the top-level ruleType and composite sub-conditions.
 */
export function ruleUsesUnavailableData(
	rule: LibraryCleanupRule,
	failedSources?: Set<DataSourceDependency>,
	requesterWatchSourceFamilies?: ReadonlySet<WatchSourceFamily>,
): boolean {
	if (!failedSources || failedSources.size === 0) return false;
	const expression = normalizeStoredCleanupRuleExpression(rule);
	if (!expression) return true;
	const stack: CleanupRuleExpression[] = [expression.root];
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node.type === "condition") {
			if (
				shouldSkipRuleType(
					node.ruleType,
					JSON.stringify(node.parameters),
					failedSources,
					requesterWatchSourceFamilies,
				)
			) {
				return true;
			}
		} else if (node.type === "group") {
			stack.push(...node.children);
		} else {
			stack.push(node.child);
		}
	}
	return false;
}

/**
 * Check if a single rule type should be skipped based on failed data sources.
 * Handles dynamic dependencies like `user_retention` whose source depends on params.
 */
function shouldSkipRuleType(
	ruleType: string,
	parametersJson: string | null,
	failedSources: Set<DataSourceDependency>,
	requesterWatchSourceFamilies?: ReadonlySet<WatchSourceFamily>,
): boolean {
	// Special case: user_retention depends on params.source
	if (ruleType === "user_retention") {
		const params = parametersJson
			? (safeJsonParse(parametersJson) as Record<string, unknown> | null)
			: null;
		const source = (params?.source as string) ?? "plex";
		if (source === "plex") return failedSources.has("plex");
		if (source === "tautulli") return failedSources.has("tautulli");
		if (source === "either") return failedSources.has("plex") || failedSources.has("tautulli");
		return false;
	}
	if (ruleType === "seerr_requester_watched" || ruleType === "seerr_requester_not_watched") {
		if (requesterWatchSourceFamilies !== undefined) {
			return (
				failedSources.has("seerr") ||
				(requesterWatchSourceFamilies.has("plex") && failedSources.has("plex")) ||
				(requesterWatchSourceFamilies.has("jellyfin") && failedSources.has("jellyfin"))
			);
		}
		return failedSources.has("seerr") || failedSources.has("plex");
	}
	if (ruleType === "recently_active") {
		const params = parametersJson
			? (safeJsonParse(parametersJson) as Record<string, unknown> | null)
			: null;
		return params?.requireActivity === true && failedSources.has("plex");
	}

	const dep = ruleDataSourceMap[ruleType];
	return dep != null && failedSources.has(dep);
}

/**
 * Determine which pre-filter (if any) would block this rule from evaluating the item.
 */
function getFilterReason(
	item: CacheItemForEval,
	rule: LibraryCleanupRule,
	instanceService: string,
): "service_filter" | "instance_filter" | "tag_exclusion" | "title_exclusion" | null {
	if (!passesServiceFilter(instanceService, rule.serviceFilter)) return "service_filter";
	if (!passesInstanceFilter(item.instanceId, rule.instanceFilter)) return "instance_filter";
	if (!passesTagExclusion(item, rule.excludeTags)) return "tag_exclusion";
	if (!passesTitleExclusion(item.title, rule.excludeTitles)) return "title_exclusion";
	return null;
}
