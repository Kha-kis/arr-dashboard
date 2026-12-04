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

export type SonarrQueueOptions = {
	includeUnknownSeriesItems: boolean;
	includeEpisode?: boolean;
	includeSeries?: boolean;
};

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

export function evaluateSonarrQueuePolicies(
	queueRecords: Array<RawQueueItem & { id: number }>,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
): SonarrQueuePolicyObservation {
	const sourceGroups = groupSonarrQueueBySource(queueRecords);
	const policyByItemId = new Map<number, SonarrSourcePolicyResult>();
	const evidenceBySourceKey = new Map<string, string>();
	for (const item of queueRecords) {
		const sourceKey = queueDownloadKey(item);
		if (!sourceKey) {
			policyByItemId.set(item.id, {
				status: "unavailable",
				reason: "Sonarr download identity is unavailable; source retained.",
			});
			continue;
		}
		if (policyByItemId.has(item.id)) continue;
		const siblings = sourceGroups.get(sourceKey) ?? [];
		const policy = evaluateSonarrSourcePolicy(
			siblings,
			sourceKey,
			config,
			patterns,
			now,
			tagLabels,
		);
		for (const sibling of siblings) policyByItemId.set(Number(sibling.id), policy);
		const evidence = sonarrSourceEvidenceFingerprint(siblings, sourceKey, tagLabels, patterns);
		if (evidence !== null) evidenceBySourceKey.set(sourceKey, evidence);
	}
	return { policyByItemId, evidenceBySourceKey };
}

export function hasActiveSonarrTagLabelWhitelist(patterns: WhitelistPattern[]): boolean {
	return patterns.some((pattern) => pattern.type === "tag" && !!pattern.pattern?.trim());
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

export function sonarrSourceEvidenceFingerprint(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	tagLabels: ReadonlyMap<number, string> | null,
	patterns: WhitelistPattern[],
): string | null {
	if (!targetDownloadKey) return null;
	if (siblings.length === 0) return null;
	if (siblings.some((item) => queueDownloadKey(item) !== targetDownloadKey)) return null;
	const includeLabels = hasActiveSonarrTagLabelWhitelist(patterns);
	return JSON.stringify(
		siblings.map((item) => {
			const series = record(item.series);
			const labels =
				includeLabels && Array.isArray(series?.tags) && tagLabels
					? series.tags.map((id) => (isTagId(id) ? (tagLabels.get(id) ?? null) : null)).sort()
					: null;
			return [
				String(item.id ?? ""),
				item.downloadId ?? null,
				item.protocol ?? null,
				item.downloadClientId ?? null,
				sonarrPolicyEvidenceFingerprint(item),
				labels,
			];
		}),
	);
}

export function sonarrItemWithParentFields(
	item: RawQueueItem,
	config: QueueCleanerConfig,
): RawQueueItem {
	const series = record(item.series);
	const requirements = filterRequirements(config);
	return {
		...item,
		...(requirements.tags ? { tags: series?.tags } : {}),
		...(requirements.profile ? { qualityProfileId: series?.qualityProfileId } : {}),
	};
}

/**
 * Evaluate every current queue row tied to one Sonarr source. Missing policy
 * evidence protects the source; one protected sibling protects the whole
 * source because queue deletion may remove the shared download.
 */
export function evaluateSonarrSourcePolicy(
	siblings: RawQueueItem[],
	targetDownloadKey: string | null,
	config: QueueCleanerConfig,
	patterns: WhitelistPattern[],
	now: Date,
	tagLabels: ReadonlyMap<number, string> | null,
): SonarrSourcePolicyResult {
	if (!targetDownloadKey) {
		return {
			status: "unavailable",
			reason: "Sonarr download identity is unavailable; source retained.",
		};
	}
	if (siblings.length === 0) {
		return {
			status: "unavailable",
			reason: "Sonarr source membership is unavailable; source retained.",
		};
	}
	if (siblings.some((item) => queueDownloadKey(item) !== targetDownloadKey)) {
		return {
			status: "unavailable",
			reason: "Sonarr source membership changed; source retained.",
		};
	}
	const requirements = filterRequirements(config);
	const needsTags = requirements.tags;
	const needsProfile = requirements.profile;
	const tagWhitelist = hasActiveSonarrTagLabelWhitelist(patterns);
	if (requirements.invalid) {
		return {
			status: "unavailable",
			reason: "Sonarr protective filter configuration is malformed; source retained.",
		};
	}

	for (const item of siblings) {
		const seriesId = positiveId(item.seriesId);
		const episodeId = positiveId(item.episodeId);
		const series = record(item.series);
		const episode = record(item.episode);
		if (
			(needsTags || needsProfile || tagWhitelist) &&
			(!series || !seriesId || series.id !== seriesId)
		) {
			return {
				status: "unavailable",
				reason: "Sonarr parent series evidence is missing or mismatched; source retained.",
			};
		}
		if (needsTags || tagWhitelist) {
			if (!Array.isArray(series?.tags) || !series.tags.every(isTagId)) {
				return {
					status: "unavailable",
					reason: "Sonarr parent tag evidence is missing or malformed; source retained.",
				};
			}
		}
		if (needsProfile && !isProfileId(series?.qualityProfileId)) {
			return {
				status: "unavailable",
				reason: "Sonarr parent quality profile evidence is missing or malformed; source retained.",
			};
		}
		if (config.skipFutureEpisodes) {
			if (
				!episode ||
				!seriesId ||
				!episodeId ||
				episode.id !== episodeId ||
				episode.seriesId !== seriesId ||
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
				...(needsTags ? { tags: series!.tags } : {}),
				...(needsProfile ? { qualityProfileId: series!.qualityProfileId } : {}),
			};
			if (
				shouldSkipByTagFilter(policyItem, config) ||
				shouldSkipByProfileFilter(policyItem, config)
			) {
				return {
					status: "protected",
					rule: "source_retained",
					reason:
						"A Sonarr sibling is protected by the active tag or profile filter; shared source retained.",
				};
			}
		}

		if (tagWhitelist) {
			if (!tagLabels) {
				return {
					status: "unavailable",
					reason: "Sonarr tag-name evidence is unavailable; shared source retained.",
				};
			}
			const labels: Array<{ label: string }> = [];
			for (const id of series!.tags as number[]) {
				const label = tagLabels.get(id);
				if (!label) {
					return {
						status: "unavailable",
						reason: "Sonarr tag-name evidence is incomplete or ambiguous; shared source retained.",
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
					reason: `A Sonarr sibling is whitelisted (${result.reason}); shared source retained.`,
				};
			}
		}
	}

	return { status: "eligible" };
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
