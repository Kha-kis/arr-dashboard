import type { CleanupRunResult, DetailAction, FlaggedItem } from "./types.js";

export function buildDetail(
	item: FlaggedItem,
	action: DetailAction,
	reasonOverride?: string,
	identity?: {
		actionId?: string;
		approvalId?: string;
		auditCorrelationId?: string;
		auditPrepared?: boolean;
		mutationAttempted?: boolean;
		durableStateRecordingFailed?: boolean;
	},
): CleanupRunResult["details"][number] {
	return {
		...identity,
		instanceId: item.cacheItem.instanceId,
		arrItemId: item.cacheItem.arrItemId,
		// Keep the legacy title field series-scoped for API compatibility.
		// Episode identity is carried in the structured fields below.
		title: item.cacheItem.title,
		seriesTitle: item.episodeTarget?.seriesTitle,
		episodeTitle: item.episodeTarget?.episodeTitle,
		ruleId: item.match.ruleId,
		rule: item.match.ruleName,
		reason: reasonOverride ?? item.match.reason,
		action,
		intendedAction: item.match.action,
		itemType: item.cacheItem.itemType,
		targetScope: item.episodeTarget ? "episode" : "series",
		arrEpisodeId: item.episodeTarget?.arrEpisodeId,
		seasonNumber: item.episodeTarget?.seasonNumber,
		episodeNumber: item.episodeTarget?.episodeNumber,
		episodeFileId: item.episodeTarget?.episodeFileId,
		sizeOnDisk: item.cacheItem.sizeOnDisk.toString(),
		year: item.cacheItem.year,
		rating: item.rating,
	};
}

export function buildSelectedPreviewDetail(
	item: FlaggedItem,
	safetyReason: string | undefined,
): CleanupRunResult["details"][number] {
	return {
		...buildDetail(item, safetyReason ? "skipped" : item.match.action, safetyReason),
		previewDisposition: safetyReason ? "blocked" : "selected",
		plannedAction: item.match.action,
	};
}
