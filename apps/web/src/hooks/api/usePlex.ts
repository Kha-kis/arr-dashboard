/**
 * Plex React Query Hooks
 *
 * Custom hooks for Plex integration: watch enrichment, sections, scan, now playing,
 * episodes, and tag management.
 */

import type {
	BandwidthAnalytics,
	BandwidthForecast,
	CacheHealthResponse,
	CodecAnalytics,
	CollectionStats,
	DeviceAnalytics,
	LibraryItem,
	MostConcurrentResponse,
	PlaysByDateResponse,
	PlexAccountsResponse,
	PlexEvidenceSummary,
	PlexIdentityResponse,
	PlexNowPlayingResponse,
	PlexOnDeckResponse,
	PlexRecentlyAddedResponse,
	PlexScanResponse,
	PlexSectionsResponse,
	PlexTagUpdateRequest,
	ProviderObservationAcceptedResponse,
	QualityScoreAnalytics,
	SeriesProgressResponse,
	TopMediaResponse,
	TopMediaType,
	TranscodeAnalytics,
	UserAnalytics,
	UserEpisodeCompletion,
	WatchEnrichmentResponse,
	WatchHistoryResponse,
} from "@arr/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { ApiError } from "../../lib/api-client/base";
import {
	fetchBandwidthAnalytics,
	fetchBandwidthForecast,
	fetchCacheHealth,
	fetchCodecAnalytics,
	fetchCollectionStats,
	fetchDeviceAnalytics,
	fetchEpisodeWatchStatus,
	fetchLastWatched,
	fetchMostConcurrent,
	fetchNowPlaying,
	fetchOnDeck,
	fetchPlaysByDate,
	fetchPlexAccounts,
	fetchPlexCollections,
	fetchPlexIdentity,
	fetchPlexLabels,
	fetchPlexSections,
	fetchPopularMedia,
	fetchQualityScore,
	fetchRecentlyAdded,
	fetchSeriesProgress,
	fetchTopMedia,
	fetchTranscodeAnalytics,
	fetchUserAnalytics,
	fetchUserEpisodeCompletion,
	fetchWatchEnrichment,
	fetchWatchHistory,
	triggerCacheRefresh,
	triggerPlexScan,
	updatePlexTag,
} from "../../lib/api-client/plex";
import { getPlexEvidenceFromError } from "../../lib/plex-evidence";
import { POLLING_REALTIME, POLLING_STANDARD } from "../../lib/polling-intervals";
import { plexKeys } from "../../lib/query-keys";
import { useEnrichableItems } from "../useEnrichableItems";
import { readCacheHealth } from "./library-publications";

// ============================================================================
// Watch Enrichment (F1)
// ============================================================================

/**
 * Hook to fetch Plex/Tautulli watch enrichment for current library page items.
 * Follows the same pattern as useLibraryEnrichment in useSeerr.ts.
 */
export const useWatchEnrichment = (items: LibraryItem[]) => {
	// Plex API expects "series" for series
	const enrichable = useEnrichableItems(items, { movie: "movie", series: "series" });

	return useQuery<WatchEnrichmentResponse>({
		queryKey: plexKeys.watchEnrichment(enrichable.key),
		queryFn: () => fetchWatchEnrichment(enrichable.tmdbIds, enrichable.types),
		staleTime: 5 * 60_000,
		enabled: enrichable.hasItems,
	});
};

// ============================================================================
// Sections (F2)
// ============================================================================

export const usePlexSections = (enabled = true) => {
	return useQuery<PlexSectionsResponse>({
		queryKey: plexKeys.sections(),
		queryFn: fetchPlexSections,
		staleTime: 10 * 60_000,
		enabled,
	});
};

// ============================================================================
// Scan (F3)
// ============================================================================

export const usePlexScanMutation = () => {
	const queryClient = useQueryClient();
	return useMutation<
		PlexScanResponse,
		Error,
		{ instanceId: string; sectionId: string; sectionUuid: string }
	>({
		mutationFn: ({ instanceId, sectionId, sectionUuid }) =>
			triggerPlexScan(instanceId, sectionId, sectionUuid),
		retry: false,
		onError: (error) => {
			if (error instanceof ApiError && error.status === 409) {
				void queryClient.invalidateQueries({ queryKey: plexKeys.sections(), exact: true });
			}
		},
	});
};

// ============================================================================
// Now Playing (F4)
// ============================================================================

export const useNowPlaying = (enabled = true, refetchInterval = POLLING_REALTIME) => {
	return useQuery<PlexNowPlayingResponse>({
		queryKey: plexKeys.nowPlaying(),
		queryFn: fetchNowPlaying,
		refetchInterval,
		enabled,
	});
};

// ============================================================================
// Episode Watch Status (F6)
// ============================================================================

export const useEpisodeWatchStatus = (
	instanceId: string | null | undefined,
	showTmdbId: number | null | undefined,
) => {
	return useQuery({
		queryKey: plexKeys.episodes(instanceId ?? "", showTmdbId ?? 0),
		queryFn: () => fetchEpisodeWatchStatus(instanceId!, showTmdbId!),
		staleTime: 5 * 60_000,
		enabled: !!instanceId && !!showTmdbId,
	});
};

// ============================================================================
// Tags / Collections (F8)
// ============================================================================

export const usePlexTags = (instanceId: string | null | undefined) => {
	return useQuery({
		queryKey: plexKeys.tags(instanceId ?? ""),
		queryFn: async () => {
			const [collections, labels] = await Promise.all([
				fetchPlexCollections(instanceId!),
				fetchPlexLabels(instanceId!),
			]);
			return {
				collections: collections.collections,
				labels: labels.labels,
				evidence: collections.evidence ?? labels.evidence,
			};
		},
		staleTime: 5 * 60_000,
		enabled: !!instanceId,
	});
};

export const usePlexTagMutation = () => {
	const queryClient = useQueryClient();
	return useMutation<
		void,
		Error,
		{ instanceId: string; ratingKey: string; update: PlexTagUpdateRequest }
	>({
		mutationFn: ({ instanceId, ratingKey, update }) => updatePlexTag(instanceId, ratingKey, update),
		onSuccess: (_data, variables) => {
			queryClient.invalidateQueries({ queryKey: plexKeys.tags(variables.instanceId) });
		},
	});
};

// ============================================================================
// Recently Added (Phase 1 - F1)
// ============================================================================

// Before the first publication these widgets return 503 with the running
// attempt. A later error supersedes any retained in-progress response.
function dashboardCollectionInterval({
	state,
}: {
	state: { data: { evidence?: PlexEvidenceSummary } | undefined; error: unknown };
}) {
	if (state.error != null) {
		if (!(state.error instanceof ApiError) || state.error.status !== 503) return false;
		return getPlexEvidenceFromError(state.error)?.attemptState === "in_progress"
			? POLLING_STANDARD
			: false;
	}
	return state.data?.evidence?.attemptState === "in_progress" ? POLLING_STANDARD : false;
}

export const useRecentlyAdded = (limit = 20, enabled = true) => {
	return useQuery<PlexRecentlyAddedResponse>({
		queryKey: plexKeys.recentlyAdded(limit),
		queryFn: () => fetchRecentlyAdded(limit),
		staleTime: 5 * 60_000,
		refetchInterval: dashboardCollectionInterval,
		enabled,
	});
};

// ============================================================================
// Server Identity (Phase 1 - F7)
// ============================================================================

export const usePlexIdentity = (enabled = true) => {
	return useQuery<PlexIdentityResponse>({
		queryKey: plexKeys.identity(),
		queryFn: fetchPlexIdentity,
		staleTime: 10 * 60_000,
		enabled,
	});
};

// ============================================================================
// On Deck (Phase 1 - F8)
// ============================================================================

export const useOnDeck = (enabled = true) => {
	return useQuery<PlexOnDeckResponse>({
		queryKey: plexKeys.onDeck(),
		queryFn: fetchOnDeck,
		staleTime: 5 * 60_000,
		refetchInterval: dashboardCollectionInterval,
		enabled,
	});
};

// ============================================================================
// Plex Accounts (Phase 2 - F2)
// ============================================================================

export const usePlexAccounts = (enabled = true) => {
	return useQuery<PlexAccountsResponse>({
		queryKey: plexKeys.accounts(),
		queryFn: fetchPlexAccounts,
		staleTime: 10 * 60_000,
		enabled,
	});
};

// ============================================================================
// Cache Health (Phase 2 - F3)
// ============================================================================

export const useCacheHealth = (enabled = true) => {
	return useQuery<CacheHealthResponse>({
		queryKey: plexKeys.cacheHealth(),
		queryFn: (context) => readCacheHealth(context, fetchCacheHealth),
		staleTime: 5 * 60_000,
		enabled,
	});
};

export const useCacheRefreshMutation = () => {
	const queryClient = useQueryClient();
	return useMutation<ProviderObservationAcceptedResponse, Error, { instanceId: string }>({
		mutationFn: ({ instanceId }) => triggerCacheRefresh(instanceId),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: plexKeys.cacheHealth() });
		},
	});
};

// ============================================================================
// Series Progress (Phase 2 - F5)
// ============================================================================

export const useSeriesProgress = (tmdbIds: number[], enabled = true) => {
	const key = useMemo(() => [...tmdbIds].sort().join(","), [tmdbIds]);

	return useQuery<SeriesProgressResponse>({
		queryKey: plexKeys.seriesProgress(key),
		queryFn: () => fetchSeriesProgress(tmdbIds),
		staleTime: 5 * 60_000,
		enabled: enabled && tmdbIds.length > 0,
	});
};

// ============================================================================
// Transcode Analytics (Phase 3 - F4)
// ============================================================================

export const useTranscodeAnalytics = (days = 30, enabled = true) => {
	return useQuery<TranscodeAnalytics>({
		queryKey: plexKeys.transcodeAnalytics(days),
		queryFn: () => fetchTranscodeAnalytics(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Bandwidth Analytics (Phase 3 - F6)
// ============================================================================

export const useBandwidthAnalytics = (days = 30, enabled = true) => {
	return useQuery<BandwidthAnalytics>({
		queryKey: plexKeys.bandwidthAnalytics(days),
		queryFn: () => fetchBandwidthAnalytics(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// User Analytics (Tier 1)
// ============================================================================

export const useUserAnalytics = (days = 30, enabled = true) => {
	return useQuery<UserAnalytics>({
		queryKey: plexKeys.userAnalytics(days),
		queryFn: () => fetchUserAnalytics(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Watch History (Tier 1)
// ============================================================================

export const useWatchHistory = (days = 7, limit = 50, enabled = true) => {
	return useQuery<WatchHistoryResponse>({
		queryKey: plexKeys.watchHistory(days, limit),
		queryFn: () => fetchWatchHistory(days, limit),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Codec/Resolution Analytics (Tier 1/2)
// ============================================================================

export const useCodecAnalytics = (days = 30, enabled = true) => {
	return useQuery<CodecAnalytics>({
		queryKey: plexKeys.codecAnalytics(days),
		queryFn: () => fetchCodecAnalytics(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Device/Platform Analytics (Tier 2)
// ============================================================================

export const useDeviceAnalytics = (days = 30, enabled = true) => {
	return useQuery<DeviceAnalytics>({
		queryKey: plexKeys.deviceAnalytics(days),
		queryFn: () => fetchDeviceAnalytics(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Collection/Label Statistics (Tier 2)
// ============================================================================

export const useCollectionStats = (enabled = true) => {
	return useQuery<CollectionStats>({
		queryKey: plexKeys.collectionStats(),
		queryFn: fetchCollectionStats,
		staleTime: 10 * 60_000,
		enabled,
	});
};

// ============================================================================
// Per-User Episode Completion (Tier 2)
// ============================================================================

export const useUserEpisodeCompletion = (tmdbIds: number[], enabled = true) => {
	const key = useMemo(() => [...tmdbIds].sort().join(","), [tmdbIds]);

	return useQuery<UserEpisodeCompletion>({
		queryKey: plexKeys.userEpisodeCompletion(key),
		queryFn: () => fetchUserEpisodeCompletion(tmdbIds),
		staleTime: 5 * 60_000,
		enabled: enabled && tmdbIds.length > 0,
	});
};

// ============================================================================
// Quality Score (Tier 3)
// ============================================================================

export const useQualityScore = (days = 30, enabled = true) => {
	return useQuery<QualityScoreAnalytics>({
		queryKey: plexKeys.qualityScore(days),
		queryFn: () => fetchQualityScore(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Bandwidth Forecast (Tier 3)
// ============================================================================

export const useBandwidthForecast = (days = 30, enabled = true) => {
	return useQuery<BandwidthForecast>({
		queryKey: plexKeys.bandwidthForecast(days),
		queryFn: () => fetchBandwidthForecast(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};

// ============================================================================
// Top Media Leaderboard (Tier 1)
// ============================================================================

export const useTopMedia = (mediaType: TopMediaType, days = 30, limit = 10, enabled = true) => {
	return useQuery<TopMediaResponse>({
		queryKey: plexKeys.topMedia(mediaType, days, limit),
		queryFn: () => fetchTopMedia(mediaType, days, limit),
		staleTime: 5 * 60_000,
		enabled,
	});
};

export const usePopularMedia = (mediaType: TopMediaType, days = 30, limit = 10, enabled = true) => {
	return useQuery<TopMediaResponse>({
		queryKey: plexKeys.popularMedia(mediaType, days, limit),
		queryFn: () => fetchPopularMedia(mediaType, days, limit),
		staleTime: 5 * 60_000,
		enabled,
	});
};

export const useLastWatched = (mediaType: TopMediaType, days = 30, limit = 10, enabled = true) => {
	return useQuery<TopMediaResponse>({
		queryKey: plexKeys.lastWatched(mediaType, days, limit),
		queryFn: () => fetchLastWatched(mediaType, days, limit),
		staleTime: 5 * 60_000,
		enabled,
	});
};

export const useMostConcurrent = (days = 30, limit = 5, enabled = true) => {
	return useQuery<MostConcurrentResponse>({
		queryKey: plexKeys.mostConcurrent(days, limit),
		queryFn: () => fetchMostConcurrent(days, limit),
		staleTime: 5 * 60_000,
		enabled,
	});
};

export const usePlaysByDate = (days = 30, enabled = true) => {
	return useQuery<PlaysByDateResponse>({
		queryKey: plexKeys.playsByDate(days),
		queryFn: () => fetchPlaysByDate(days),
		staleTime: 5 * 60_000,
		enabled,
	});
};
