import { isValidCalendarDate } from "@arr/shared";
import type { QueueCleanerConfig } from "../prisma.js";
import type { WhitelistPattern } from "./constants.js";
import { queueDownloadKey } from "./import-receipt.js";
import {
	checkWhitelist,
	isFutureEpisode,
	parseDate,
	type RawQueueItem,
} from "./queue-item-utils.js";
import { shouldSkipByProfileFilter, shouldSkipByTagFilter } from "./rule-evaluators.js";

const isTagId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isProfileId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function isValidSonarrUtcTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !isValidCalendarDate(value)) return false;
	return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(
		value,
	);
}

export type ArrParentService = "SONARR" | "RADARR" | "LIDARR" | "READARR";

export type SonarrQueueOptions = {
	includeUnknownSeriesItems: boolean;
	includeEpisode?: boolean;
	includeSeries?: boolean;
};

export type ArrQueueOptions =
	| SonarrQueueOptions
	| {
			includeUnknownMovieItems: boolean;
			includeMovie?: boolean;
	  }
	| {
			includeUnknownArtistItems: boolean;
			includeArtist?: boolean;
	  }
	| {
			includeUnknownAuthorItems: boolean;
			includeAuthor?: boolean;
	  };

type ParentDescriptor = {
	label: string;
	idField: "seriesId" | "movieId" | "artistId" | "authorId";
	objectField: "series" | "movie" | "artist" | "author";
	entityName: "series" | "movie" | "artist" | "author";
};

const PARENT_DESCRIPTORS: Record<ArrParentService, ParentDescriptor> = {
	SONARR: { label: "Sonarr", idField: "seriesId", objectField: "series", entityName: "series" },
	RADARR: { label: "Radarr", idField: "movieId", objectField: "movie", entityName: "movie" },
	LIDARR: { label: "Lidarr", idField: "artistId", objectField: "artist", entityName: "artist" },
	READARR: { label: "Readarr", idField: "authorId", objectField: "author", entityName: "author" },
};

export function isArrParentService(service: string): service is ArrParentService {
	return (
		service === "SONARR" || service === "RADARR" || service === "LIDARR" || service === "READARR"
	);
}

export function arrServiceLabel(service: string): string {
	return isArrParentService(service) ? PARENT_DESCRIPTORS[service].label : service;
}

export type SonarrSourcePolicyResult =
	| { status: "eligible" }
	| { status: "unavailable"; reason: string }
	| {
			status: "protected";
			rule: "future_episode" | "whitelisted" | "source_retained";
			reason: string;
	  };

export type SonarrQueuePolicyObservation = {
	policyByItemId: Map<number, SonarrSourcePolicyResult>;
	evidenceBySourceKey: Map<string, string>;
};

export function groupSonarrQueueBySource(
	queueRecords: RawQueueItem[],
): Map<string, RawQueueItem[]> {
	const groups = new Map<string, RawQueueItem[]>();
	for (const item of queueRecords) {
		const key = queueDownloadKey(item);
		if (!key) continue;
		const siblings = groups.get(key) ?? [];
		siblings.push(item);
		groups.set(key, siblings);
	}
	for (const siblings of groups.values()) siblings.sort((a, b) => Number(a.id) - Number(b.id));
	return groups;
}

export function evaluateArrQueuePolicies(
	queueRecords: Array<RawQueueItem & { id: number }>,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
	service: ArrParentService = "SONARR",
): SonarrQueuePolicyObservation {
	const descriptor = PARENT_DESCRIPTORS[service];
	const sourceGroups = groupSonarrQueueBySource(queueRecords);
	const policyByItemId = new Map<number, SonarrSourcePolicyResult>();
	const evidenceBySourceKey = new Map<string, string>();
	for (const item of queueRecords) {
		const sourceKey = queueDownloadKey(item);
		if (!sourceKey) {
			policyByItemId.set(item.id, {
				status: "unavailable",
				reason: `${descriptor.label} download identity is unavailable; source retained.`,
			});
			continue;
		}
		if (policyByItemId.has(item.id)) continue;
		const siblings = sourceGroups.get(sourceKey) ?? [];
		const policy = evaluateArrSourcePolicy(
			siblings,
			sourceKey,
			config,
			patterns,
			now,
			tagLabels,
			service,
		);
		for (const sibling of siblings) policyByItemId.set(Number(sibling.id), policy);
		const evidence = arrSourceEvidenceFingerprint(
			siblings,
			sourceKey,
			tagLabels,
			patterns,
			service,
		);
		if (evidence !== null) evidenceBySourceKey.set(sourceKey, evidence);
	}
	return { policyByItemId, evidenceBySourceKey };
}

export function evaluateSonarrQueuePolicies(
	queueRecords: Array<RawQueueItem & { id: number }>,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
): SonarrQueuePolicyObservation {
	return evaluateArrQueuePolicies(queueRecords, config, patterns, now, tagLabels, "SONARR");
}

export function hasActiveSonarrTagLabelWhitelist(patterns: WhitelistPattern[]): boolean {
	return patterns.some((pattern) => pattern.type === "tag" && !!pattern.pattern?.trim());
}

export function hasActiveArrParentProtection(
	service: string,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
): boolean {
	if (!isArrParentService(service)) return false;
	if (service === "SONARR") return true;
	const requirements = filterRequirements(config);
	return (
		requirements.tags ||
		requirements.profile ||
		requirements.invalid ||
		hasActiveSonarrTagLabelWhitelist(patterns)
	);
}

export function sonarrQueueOptions(
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
): SonarrQueueOptions {
	const includeEpisode = config.skipFutureEpisodes;
	const requirements = filterRequirements(config);
	const includeSeries =
		requirements.tags || requirements.profile || hasActiveSonarrTagLabelWhitelist(patterns);
	const anyProtection = includeEpisode || includeSeries;
	return {
		includeUnknownSeriesItems: anyProtection,
		...(includeEpisode ? { includeEpisode: true } : {}),
		...(includeSeries ? { includeSeries: true } : {}),
	};
}

export function arrQueueOptions(
	service: string,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
): ArrQueueOptions | undefined {
	if (!isArrParentService(service)) return undefined;
	if (service === "SONARR") return sonarrQueueOptions(config, patterns);
	if (!hasActiveArrParentProtection(service, config, patterns)) return undefined;
	const requirements = filterRequirements(config);
	const includeParent =
		requirements.tags || requirements.profile || hasActiveSonarrTagLabelWhitelist(patterns);
	if (service === "RADARR") {
		return {
			includeUnknownMovieItems: true,
			...(includeParent ? { includeMovie: true } : {}),
		};
	}
	if (service === "LIDARR") {
		return {
			includeUnknownArtistItems: true,
			...(includeParent ? { includeArtist: true } : {}),
		};
	}
	return {
		includeUnknownAuthorItems: true,
		...(includeParent ? { includeAuthor: true } : {}),
	};
}

function configuredIds(value: string | null): number[] | "empty" | "invalid" {
	if (value === null) return "empty";
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed) || !parsed.every(isTagId)) return "invalid";
		return parsed.length > 0 ? parsed : "empty";
	} catch {
		return "invalid";
	}
}

type FilterRequirements = {
	tags: boolean;
	profile: boolean;
	invalid: boolean;
};
const filterRequirementsByConfig = new WeakMap<object, FilterRequirements>();

function filterRequirements(config: QueueCleanerConfig): FilterRequirements {
	const cached = filterRequirementsByConfig.get(config);
	if (cached) return cached;
	const includeTags = configuredIds(config.includeTags);
	const excludeTags = configuredIds(config.excludeTags);
	const includeProfiles = configuredIds(config.includeProfiles);
	const excludeProfiles = configuredIds(config.excludeProfiles);
	const result = {
		tags: config.tagFilterEnabled && (includeTags !== "empty" || excludeTags !== "empty"),
		profile:
			config.profileFilterEnabled && (includeProfiles !== "empty" || excludeProfiles !== "empty"),
		invalid:
			(config.tagFilterEnabled && (includeTags === "invalid" || excludeTags === "invalid")) ||
			(config.profileFilterEnabled &&
				(includeProfiles === "invalid" || excludeProfiles === "invalid")),
	};
	filterRequirementsByConfig.set(config, result);
	return result;
}

export function sonarrPolicyEvidenceFingerprint(item: RawQueueItem): string {
	const series = record(item.series);
	const episode = record(item.episode);
	const tags = Array.isArray(series?.tags)
		? series.tags.map((tag) => tag).sort((a, b) => String(a).localeCompare(String(b)))
		: series?.tags;
	return JSON.stringify([
		item.seriesId ?? null,
		item.episodeId ?? null,
		series?.id ?? null,
		tags ?? null,
		series?.qualityProfileId ?? null,
		episode?.id ?? null,
		episode?.seriesId ?? null,
		episode?.airDateUtc ?? null,
	]);
}

export function arrPolicyEvidenceFingerprint(
	item: RawQueueItem,
	service: ArrParentService,
): string {
	if (service === "SONARR") return sonarrPolicyEvidenceFingerprint(item);
	const descriptor = PARENT_DESCRIPTORS[service];
	const parent = record(item[descriptor.objectField]);
	const tags = Array.isArray(parent?.tags)
		? parent.tags.map((tag) => tag).sort((a, b) => String(a).localeCompare(String(b)))
		: parent?.tags;
	return JSON.stringify([
		item[descriptor.idField] ?? null,
		parent?.id ?? null,
		tags ?? null,
		parent?.qualityProfileId ?? null,
	]);
}

export function arrSourceEvidenceFingerprint(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	tagLabels: ReadonlyMap<number, string> | null,
	patterns: WhitelistPattern[],
	service: ArrParentService = "SONARR",
): string | null {
	if (!targetDownloadKey) return null;
	if (siblings.length === 0) return null;
	if (siblings.some((item) => queueDownloadKey(item) !== targetDownloadKey)) return null;
	const descriptor = PARENT_DESCRIPTORS[service];
	const includeLabels = hasActiveSonarrTagLabelWhitelist(patterns);
	return JSON.stringify(
		siblings.map((item) => {
			const parent = record(item[descriptor.objectField]);
			const labels =
				includeLabels && Array.isArray(parent?.tags) && tagLabels
					? parent.tags.map((id) => (isTagId(id) ? (tagLabels.get(id) ?? null) : null)).sort()
					: null;
			return [
				String(item.id ?? ""),
				item.downloadId ?? null,
				item.protocol ?? null,
				item.downloadClientId ?? null,
				arrPolicyEvidenceFingerprint(item, service),
				labels,
			];
		}),
	);
}

export function sonarrSourceEvidenceFingerprint(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	tagLabels: ReadonlyMap<number, string> | null,
	patterns: WhitelistPattern[],
): string | null {
	return arrSourceEvidenceFingerprint(siblings, targetDownloadKey, tagLabels, patterns, "SONARR");
}

export function arrItemWithParentFields(
	item: RawQueueItem,
	config: QueueCleanerConfig,
	service: string,
): RawQueueItem {
	if (!isArrParentService(service)) return item;
	const descriptor = PARENT_DESCRIPTORS[service];
	const parent = record(item[descriptor.objectField]);
	const requirements = filterRequirements(config);
	return {
		...item,
		...(requirements.tags ? { tags: parent?.tags } : {}),
		...(requirements.profile ? { qualityProfileId: parent?.qualityProfileId } : {}),
	};
}

export function sonarrItemWithParentFields(
	item: RawQueueItem,
	config: QueueCleanerConfig,
): RawQueueItem {
	return arrItemWithParentFields(item, config, "SONARR");
}

/**
 * Evaluate every current queue row tied to one ARR download source. Missing policy
 * evidence protects the source; one protected sibling protects the whole
 * source because queue deletion may remove the shared download.
 */
export function evaluateArrSourcePolicy(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
	service: ArrParentService = "SONARR",
): SonarrSourcePolicyResult {
	const descriptor = PARENT_DESCRIPTORS[service];
	const isSonarr = service === "SONARR";
	if (!targetDownloadKey) {
		return {
			status: "unavailable",
			reason: `${descriptor.label} download identity is unavailable; source retained.`,
		};
	}
	if (siblings.length === 0) {
		return {
			status: "unavailable",
			reason: `${descriptor.label} source membership is unavailable; source retained.`,
		};
	}
	if (siblings.some((item) => queueDownloadKey(item) !== targetDownloadKey)) {
		return {
			status: "unavailable",
			reason: `${descriptor.label} source membership changed; source retained.`,
		};
	}
	const requirements = filterRequirements(config);
	const needsTags = requirements.tags;
	const needsProfile = requirements.profile;
	const tagWhitelist = hasActiveSonarrTagLabelWhitelist(patterns);
	if (requirements.invalid) {
		return {
			status: "unavailable",
			reason: `${descriptor.label} protective filter configuration is malformed; source retained.`,
		};
	}

	for (const item of siblings) {
		const parentId = positiveId(item[descriptor.idField]);
		const parent = record(item[descriptor.objectField]);
		if (
			(needsTags || needsProfile || tagWhitelist) &&
			(!parent || !parentId || parent.id !== parentId)
		) {
			return {
				status: "unavailable",
				reason: `${descriptor.label} parent ${descriptor.entityName} evidence is missing or mismatched; source retained.`,
			};
		}
		if (needsTags || tagWhitelist) {
			if (!Array.isArray(parent?.tags) || !parent.tags.every(isTagId)) {
				return {
					status: "unavailable",
					reason: `${descriptor.label} parent tag evidence is missing or malformed; source retained.`,
				};
			}
		}
		if (needsProfile && !isProfileId(parent?.qualityProfileId)) {
			return {
				status: "unavailable",
				reason: `${descriptor.label} parent quality profile evidence is missing or malformed; source retained.`,
			};
		}
		if (isSonarr && config.skipFutureEpisodes) {
			const episodeId = positiveId(item.episodeId);
			const episode = record(item.episode);
			if (
				!episode ||
				!parentId ||
				!episodeId ||
				episode.id !== episodeId ||
				episode.seriesId !== parentId ||
				!isValidSonarrUtcTimestamp(episode.airDateUtc) ||
				!parseDate(episode.airDateUtc)
			) {
				return {
					status: "unavailable",
					reason: "Sonarr episode air-date evidence is missing or malformed; source retained.",
				};
			}
			if (isFutureEpisode(item, now)) {
				return {
					status: "protected",
					rule: "future_episode",
					reason: "A Sonarr sibling episode has not aired; shared source retained.",
				};
			}
		}
		if (needsTags || needsProfile) {
			const policyItem: RawQueueItem = {
				...item,
				...(needsTags ? { tags: parent!.tags } : {}),
				...(needsProfile ? { qualityProfileId: parent!.qualityProfileId } : {}),
			};
			if (
				shouldSkipByTagFilter(policyItem, config) ||
				shouldSkipByProfileFilter(policyItem, config)
			) {
				return {
					status: "protected",
					rule: "source_retained",
					reason: `A ${descriptor.label} sibling is protected by the active tag or profile filter; shared source retained.`,
				};
			}
		}

		if (tagWhitelist) {
			if (!tagLabels) {
				return {
					status: "unavailable",
					reason: `${descriptor.label} tag-name evidence is unavailable; shared source retained.`,
				};
			}
			const labels: Array<{ label: string }> = [];
			for (const id of parent!.tags as number[]) {
				const label = tagLabels.get(id);
				if (!label) {
					return {
						status: "unavailable",
						reason: `${descriptor.label} tag-name evidence is incomplete or ambiguous; shared source retained.`,
					};
				}
				labels.push({ label });
			}
			const result = checkWhitelist(
				{ ...item, tags: labels },
				patterns.filter((pattern) => pattern.type === "tag"),
			);
			if (result.matched) {
				return {
					status: "protected",
					rule: "whitelisted",
					reason: `A ${descriptor.label} sibling is whitelisted (${result.reason}); shared source retained.`,
				};
			}
		}
	}

	return { status: "eligible" };
}

export function evaluateSonarrSourcePolicy(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
): SonarrSourcePolicyResult {
	return evaluateArrSourcePolicy(
		siblings,
		targetDownloadKey,
		config,
		patterns,
		now,
		tagLabels,
		"SONARR",
	);
}

export function readSonarrTagLabels(value: unknown): ReadonlyMap<number, string> | null {
	if (!Array.isArray(value)) return null;
	const labels = new Map<number, string>();
	for (const entry of value) {
		const tag = record(entry);
		if (
			!tag ||
			!isTagId(tag.id) ||
			typeof tag.label !== "string" ||
			!tag.label.trim() ||
			labels.has(tag.id)
		)
			return null;
		labels.set(tag.id, tag.label);
	}
	return labels;
}

function positiveId(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}
