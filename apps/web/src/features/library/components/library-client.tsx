"use client";

import type {
	LibraryItem,
	ProviderObservationDomain,
	SeriesProgressItem,
	SeriesProgressResponse,
	WatchEnrichmentItem,
} from "@arr/shared";
import { useSearchParams } from "next/navigation";
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PlexQueryEvidenceNotice } from "../../../components/presentational/plex-evidence-notice";
import { ProviderObservationNotice } from "../../../components/presentational/provider-observation-notice";
import { toast } from "../../../components/ui";
import {
	useJellyfinIdentity,
	useJellyfinSeriesProgress,
	useJellyfinWatchEnrichment,
} from "../../../hooks/api/useJellyfin";
import { useLibraryMonitorMutation } from "../../../hooks/api/useLibrary";
import { usePlexIdentity, useSeriesProgress, useWatchEnrichment } from "../../../hooks/api/usePlex";
import { useLibraryEnrichment } from "../../../hooks/api/useSeerr";
import { UnauthorizedError } from "../../../lib/api-client/base";
import { fetchLibraryItemByTmdbId } from "../../../lib/api-client/library";
import { useSeerrInstances } from "../../seerr/hooks/use-seerr-instances";
import { useLibraryActions, useLibraryData, useLibraryFilters } from "../hooks";
import { buildJellyfinUrl, buildLibraryExternalLink, buildPlexUrl } from "../lib/library-utils";
import { showMonitoringUnconfirmedToast } from "../lib/monitoring-feedback";
import { AlbumBreakdownModal } from "./album-breakdown-modal";
import { BookBreakdownModal } from "./book-breakdown-modal";
import { ItemDetailsModal } from "./item-details-modal";
import { LibraryCard } from "./library-card";
import { LibraryContent, type SeriesProgressByProvider } from "./library-content";
import { LibraryHeader } from "./library-header";
import { LibraryInsightsSection } from "./library-insights-section";
import {
	ProviderNativeInventoryPanel,
	useProviderNativeInventoryPanelState,
} from "./provider-native-inventory-panel";
import { SeerrEnrichmentNotice } from "./seerr-enrichment-notice";

function monitoringTargetKey(item: LibraryItem): string {
	return JSON.stringify([item.instanceId, item.service, String(item.id)]);
}

const EnrichedDetailModal = React.lazy(() =>
	import("./enriched-detail-modal").then((m) => ({ default: m.EnrichedDetailModal })),
);

const JELLYFIN_LIBRARY_REQUIRED_DOMAINS = [
	"library-inventory",
	"mapping",
	"watch-count",
	"watch-attribution",
	"on-deck",
] as const satisfies readonly ProviderObservationDomain[];
const TAUTULLI_REQUIRED_DOMAINS = [
	"watch-count",
] as const satisfies readonly ProviderObservationDomain[];
const JELLYFIN_EPISODE_REQUIRED_DOMAINS = [
	"episode-inventory",
] as const satisfies readonly ProviderObservationDomain[];

const libraryObservationCopy = {
	"informational-gap": {
		heading: "Some watch details are missing",
		detail:
			"The verified values shown here are current. A connection check can’t verify every title. If a title has no watch details, check that it matches the one on your media server.",
	},
	unavailable: {
		heading: "Current watch and progress data is unavailable",
		detail:
			"Some values may be missing or out of date even when the server connection is healthy. Check whether your media server shows watch history or episode progress for the affected title.",
	},
};

type LibraryWatchItem = WatchEnrichmentItem & { episodeProvider: "plex" | "jellyfin" };

function groupSeriesProgress(
	plex: SeriesProgressResponse | undefined,
	jellyfin: SeriesProgressResponse | undefined,
): Record<number, SeriesProgressByProvider> | null {
	const grouped: Record<number, SeriesProgressByProvider> = {};
	for (const [provider, response] of [
		["plex", plex],
		["jellyfin", jellyfin],
	] as const) {
		if (!response || response.configured === false) continue;
		for (const [tmdbId, progress] of Object.entries(response.progress ?? {})) {
			const id = Number(tmdbId);
			if (!Number.isFinite(id) || !progress || typeof progress.status !== "string") continue;
			grouped[id] = { ...grouped[id], [provider]: progress as SeriesProgressItem };
		}
	}
	return Object.keys(grouped).length > 0 ? grouped : null;
}

function mergeWatchItems(left: LibraryWatchItem, right: LibraryWatchItem): LibraryWatchItem {
	const countContributors = [left, right].filter(
		(candidate) => candidate.watchCount !== null && candidate.watchCountSemantics !== "unknown",
	);
	const preferredMedia =
		[left, right].find((candidate) => Boolean(candidate.ratingKey && candidate.instanceId)) ??
		[left, right].find((candidate) => Boolean(candidate.jellyfinId && candidate.instanceId)) ??
		left;
	const count = countContributors.reduce(
		(maximum, candidate) => Math.max(maximum, candidate.watchCount ?? 0),
		0,
	);
	const watchCountSemantics =
		countContributors.length === 0
			? "unknown"
			: countContributors.length === 1 && countContributors[0]?.watchCountSemantics === "exact"
				? "exact"
				: "lower-bound";
	const zeroLowerBound = watchCountSemantics === "lower-bound" && count === 0;
	return {
		episodeProvider: preferredMedia.episodeProvider,
		lastWatchedAt: preferredMedia.lastWatchedAt,
		watchCount: countContributors.length === 0 || zeroLowerBound ? null : count,
		watchCountSemantics: zeroLowerBound ? "unknown" : watchCountSemantics,
		watchedByUsers: preferredMedia.watchedByUsers,
		onDeck: preferredMedia.onDeck,
		userRating: preferredMedia.userRating,
		source: left.source === right.source ? left.source : "both",
		ratingKey: preferredMedia.ratingKey,
		jellyfinId: preferredMedia.jellyfinId ?? null,
		instanceId: preferredMedia.instanceId,
		collections: preferredMedia.collections,
		labels: preferredMedia.labels,
	};
}

function mergeWatchEnrichmentMaps(
	plexItems: Record<string, WatchEnrichmentItem> | undefined,
	jellyfinItems: Record<string, WatchEnrichmentItem> | undefined,
): Record<string, LibraryWatchItem> | null {
	if (!plexItems && !jellyfinItems) return null;
	const merged = new Map<string, LibraryWatchItem>();
	for (const [items, episodeProvider] of [
		[jellyfinItems, "jellyfin"],
		[plexItems, "plex"],
	] as const) {
		if (!items) continue;
		for (const [key, item] of Object.entries(items)) {
			const current = merged.get(key);
			const selected = { ...item, episodeProvider };
			merged.set(key, current ? mergeWatchItems(current, selected) : selected);
		}
	}
	return Object.fromEntries(merged);
}

/**
 * Main library client component
 *
 * This component orchestrates the library view by:
 * - Managing filter state via useLibraryFilters
 * - Fetching paginated data via useLibraryData (server-side pagination)
 * - Handling actions via useLibraryActions
 * - Managing modal state for item details and season breakdowns
 * - Coordinating between LibraryHeader and LibraryContent
 *
 * The component delegates most logic to custom hooks and child components.
 */
export const LibraryClient: React.FC = () => {
	// Modal state
	const [selectedItemDetail, setItemDetail] = useState<LibraryItem | null>(null);
	const [albumDetail, setAlbumDetail] = useState<LibraryItem | null>(null);
	const [bookDetail, setBookDetail] = useState<LibraryItem | null>(null);
	const inventory = useProviderNativeInventoryPanelState();
	const nativeReadSettled = inventory.readSettled;
	const [insightsEnabled, setInsightsEnabled] = useState(false);

	// Deep link: auto-open detail modal when ?tmdbId= is in the URL
	const searchParams = useSearchParams();
	const deepLinkTmdbId = searchParams.get("tmdbId");
	const deepLinkHandled = useRef<string | null>(null);

	useEffect(() => {
		if (!deepLinkTmdbId || deepLinkHandled.current === deepLinkTmdbId) return;
		deepLinkHandled.current = deepLinkTmdbId;

		const tmdbId = Number(deepLinkTmdbId);
		if (!Number.isFinite(tmdbId) || tmdbId <= 0) return;

		void fetchLibraryItemByTmdbId(tmdbId)
			.then((item) => {
				if (item) setItemDetail(item);
			})
			.catch((error: unknown) => {
				// AuthGate owns session recovery after a protected 401.
				if (!(error instanceof UnauthorizedError)) {
					toast.warning("Could not open the linked library item");
				}
			});
	}, [deepLinkTmdbId]);

	// Seerr integration — detect if any Seerr instance is configured
	const { defaultInstance: seerrInstance } = useSeerrInstances();
	const seerrInstanceId = seerrInstance?.id ?? null;

	// Custom hooks - filters now include pagination and sorting
	const filters = useLibraryFilters();
	const data = useLibraryData({
		serviceFilter: filters.serviceFilter,
		instanceFilter: filters.instanceFilter,
		searchTerm: filters.searchTerm,
		statusFilter: filters.statusFilter,
		fileFilter: filters.fileFilter,
		qualityFilter: filters.qualityFilter,
		torrentStateFilter: filters.torrentStateFilter,
		sortBy: filters.sortBy,
		sortOrder: filters.sortOrder,
		page: filters.page,
		pageSize: filters.pageSize,
	});
	const actions = useLibraryActions();
	const quiStatus = data.quiObservationStatus?.status;
	const appliedTorrentState = data.appliedFilters?.torrentState;
	const appliedSortBy = data.appliedFilters?.sortBy;
	const torrentStateParam = searchParams.get("torrentState");
	const { torrentStateFilter, sortBy, setTorrentStateFilter, setSortBy } = filters;
	useEffect(() => {
		if (!quiStatus || quiStatus === "available") return;
		if (appliedTorrentState === "all") {
			if (torrentStateFilter !== "all") setTorrentStateFilter("all");
			// Existing filter setters are intentionally state-only. Remove only a
			// now-unusable deep-link selection so reload/share agrees with fallback.
			if (torrentStateParam && torrentStateParam !== "all") {
				const url = new URL(window.location.href);
				if (
					url.searchParams.has("torrentState") &&
					url.searchParams.get("torrentState") !== "all"
				) {
					url.searchParams.delete("torrentState");
					window.history.replaceState(
						window.history.state,
						"",
						url.pathname + url.search + url.hash,
					);
				}
			}
		}
		if (appliedSortBy === "sortTitle" && sortBy === "torrentRatio") setSortBy("sortTitle");
	}, [
		quiStatus,
		appliedTorrentState,
		appliedSortBy,
		torrentStateParam,
		torrentStateFilter,
		sortBy,
		setTorrentStateFilter,
		setSortBy,
	]);
	// Prefer the exact current list item while retaining off-page/deep-link state.
	const itemDetail = selectedItemDetail
		? (data.items.find(
				(candidate) =>
					candidate.instanceId === selectedItemDetail.instanceId &&
					candidate.service === selectedItemDetail.service &&
					String(candidate.id) === String(selectedItemDetail.id),
			) ?? selectedItemDetail)
		: null;

	// Seerr enrichment — fetch TMDB ratings + issue counts for current page items
	const enrichmentQuery = useLibraryEnrichment(seerrInstanceId, data.items);
	const enrichmentMap = enrichmentQuery.isError ? null : (enrichmentQuery.data?.items ?? null);

	const seriesTmdbIds = useMemo(
		() =>
			data.items
				.filter((item) => item.type === "series" && item.remoteIds?.tmdbId)
				.map((item) => item.remoteIds!.tmdbId!),
		[data.items],
	);

	// Watch enrichment — fetch watch counts, on-deck status, last watched from Plex + Jellyfin/Emby
	const plexWatchQuery = useWatchEnrichment(data.items);
	// Give a cold inventory selection priority over new heavy reads.
	const jellyfinWatchQuery = useJellyfinWatchEnrichment(
		data.items,
		seriesTmdbIds,
		nativeReadSettled,
	);
	const watchEnrichmentMap = useMemo(() => {
		const plexItems = plexWatchQuery.data?.items;
		const jfItems = jellyfinWatchQuery.data?.items;
		return mergeWatchEnrichmentMaps(plexItems, jfItems);
	}, [plexWatchQuery.data, jellyfinWatchQuery.data]);

	// Plex identity — needed to build "Watch in Plex" deep links
	const plexIdentityQuery = usePlexIdentity();
	const plexMachineIdMap = useMemo(() => {
		const map = new Map<string, string>();
		if (plexIdentityQuery.data?.servers) {
			for (const server of plexIdentityQuery.data.servers) {
				map.set(server.instanceId, server.machineId);
			}
		}
		return map;
	}, [plexIdentityQuery.data]);

	// Jellyfin/Emby identity — needed to build "Watch in Jellyfin/Emby" deep links
	const jellyfinIdentityQuery = useJellyfinIdentity();
	const jellyfinServerMap = useMemo(() => {
		const map = new Map<
			string,
			{ baseUrl: string; service: "jellyfin" | "emby"; serverId: string }
		>();
		if (jellyfinIdentityQuery.data) {
			for (const server of jellyfinIdentityQuery.data) {
				map.set(server.instanceId, {
					baseUrl: server.baseUrl,
					service: server.service,
					serverId: server.serverId,
				});
			}
		}
		return map;
	}, [jellyfinIdentityQuery.data]);

	// Series progress — fetch watched/total episode counts from Plex + Jellyfin/Emby
	const plexProgressQuery = useSeriesProgress(seriesTmdbIds, nativeReadSettled);
	const bundledJellyfinProgress = jellyfinWatchQuery.data?.seriesProgress;
	const jellyfinProgressQuery = useJellyfinSeriesProgress(
		seriesTmdbIds,
		nativeReadSettled &&
			!bundledJellyfinProgress &&
			(!jellyfinWatchQuery.isEnabled || jellyfinWatchQuery.isError || jellyfinWatchQuery.isSuccess),
	);
	const jellyfinProgress = bundledJellyfinProgress ?? jellyfinProgressQuery.data;
	const seriesProgressMap = useMemo(() => {
		return groupSeriesProgress(plexProgressQuery.data, jellyfinProgress);
	}, [plexProgressQuery.data, jellyfinProgress]);

	const requiredWatchOrProgressPending = [
		plexWatchQuery,
		jellyfinWatchQuery,
		plexProgressQuery,
		jellyfinProgressQuery,
	].some((query) => query.isEnabled && query.isPending);
	// Wait for cold required reads once. Cached evidence and terminal errors let
	// Insights start, and later filters or reloads leave it enabled.
	useEffect(() => {
		if (nativeReadSettled && !data.isLoading && !requiredWatchOrProgressPending) {
			setInsightsEnabled(true);
		}
	}, [nativeReadSettled, data.isLoading, requiredWatchOrProgressPending]);

	// hasQui gates UI surfaces that only make sense with a qui instance configured
	// (Torrent state filter dropdown, per-card badge). Each card now reads its
	// torrentState/torrentRatio directly from `LibraryItem` (stamped by the server
	// from the cached LibraryCache column) — no per-card polling.
	const hasQui = useMemo(
		() =>
			Object.values(data.serviceLookup).some((s) => s.service.toLowerCase() === "qui" && s.enabled),
		[data.serviceLookup],
	);
	const hasPlexInstances = Object.values(data.serviceLookup).some(
		(service) => service.service.toLowerCase() === "plex" && service.enabled,
	);

	// Notify user if Seerr enrichment fails (one-time per error transition)
	useEffect(() => {
		if (enrichmentQuery.isError && seerrInstanceId) {
			toast.warning("Could not load TMDB enrichment data from Seerr");
		}
	}, [enrichmentQuery.isError, seerrInstanceId]);

	// Monitor mutation for toggling item monitoring
	const monitorMutation = useLibraryMonitorMutation();

	const pendingMonitorTargetsRef = useRef(new Set<string>());
	const [pendingMonitorTargets, setPendingMonitorTargets] = useState<ReadonlySet<string>>(
		() => new Set<string>(),
	);
	const isMonitorPending = useCallback(
		(item: LibraryItem) => pendingMonitorTargets.has(monitoringTargetKey(item)),
		[pendingMonitorTargets],
	);

	// Update albumDetail when data changes to reflect fresh artist data
	useEffect(() => {
		if (!albumDetail) {
			return;
		}

		const updated = data.items.find(
			(candidate) =>
				candidate.instanceId === albumDetail.instanceId &&
				candidate.service === albumDetail.service &&
				String(candidate.id) === String(albumDetail.id),
		);

		if (!updated || updated.type !== "artist") {
			setAlbumDetail(null);
			return;
		}

		if (updated !== albumDetail) {
			setAlbumDetail(updated);
		}
	}, [data.items, albumDetail]);

	// Update bookDetail when data changes to reflect fresh author data
	useEffect(() => {
		if (!bookDetail) {
			return;
		}

		const updated = data.items.find(
			(candidate) =>
				candidate.instanceId === bookDetail.instanceId &&
				candidate.service === bookDetail.service &&
				String(candidate.id) === String(bookDetail.id),
		);

		if (!updated || updated.type !== "author") {
			setBookDetail(null);
			return;
		}

		if (updated !== bookDetail) {
			setBookDetail(updated);
		}
	}, [data.items, bookDetail]);

	// Modal handlers (memoized for React.memo children)
	const handleExpandDetails = useCallback((item: LibraryItem) => setItemDetail(item), []);
	const handleCloseItemDetail = useCallback(() => setItemDetail(null), []);
	const handleViewAlbums = useCallback((item: LibraryItem) => {
		if (item.type !== "artist") {
			return;
		}
		setAlbumDetail(item);
	}, []);
	const handleCloseAlbumDetail = useCallback(() => setAlbumDetail(null), []);
	const handleViewBooks = useCallback((item: LibraryItem) => {
		if (item.type !== "author") {
			return;
		}
		setBookDetail(item);
	}, []);
	const handleCloseBookDetail = useCallback(() => setBookDetail(null), []);

	// Item monitoring handler (memoized)
	const handleToggleMonitor = useCallback(
		(item: LibraryItem) => {
			const target = monitoringTargetKey(item);
			if (pendingMonitorTargetsRef.current.has(target)) return;
			pendingMonitorTargetsRef.current.add(target);
			setPendingMonitorTargets(new Set(pendingMonitorTargetsRef.current));
			void monitorMutation
				.mutateAsync({
					instanceId: item.instanceId,
					service: item.service,
					itemId: item.id,
					monitored: !(item.monitored ?? false),
				})
				.catch(showMonitoringUnconfirmedToast)
				.finally(() => {
					pendingMonitorTargetsRef.current.delete(target);
					setPendingMonitorTargets(new Set(pendingMonitorTargetsRef.current));
				});
		},
		[monitorMutation],
	);

	// Compute media server deep link URL for the detail modal item (Plex or Jellyfin/Emby)
	const modalMediaServerUrl = useMemo(() => {
		if (!itemDetail || !watchEnrichmentMap || !itemDetail.remoteIds?.tmdbId) return undefined;
		const key = `${itemDetail.type === "movie" ? "movie" : "series"}:${itemDetail.remoteIds.tmdbId}`;
		const wd = watchEnrichmentMap[key];
		if (!wd?.instanceId) return undefined;
		// Try Plex first
		if (wd.ratingKey) {
			const machineId = plexMachineIdMap.get(wd.instanceId);
			if (machineId) return buildPlexUrl(machineId, wd.ratingKey);
		}
		// Try Jellyfin/Emby
		if (wd.jellyfinId) {
			const jfServer = jellyfinServerMap.get(wd.instanceId);
			if (jfServer)
				return buildJellyfinUrl(
					jfServer.baseUrl,
					wd.jellyfinId,
					jfServer.service,
					jfServer.serverId,
				);
		}
		return undefined;
	}, [itemDetail, watchEnrichmentMap, plexMachineIdMap, jellyfinServerMap]);

	return (
		<>
			<LibraryHeader
				hasPlexInstances={hasPlexInstances}
				quiObservationStatus={data.quiObservationStatus}
				serviceFilter={filters.serviceFilter}
				onServiceFilterChange={filters.setServiceFilter}
				instanceFilter={filters.instanceFilter}
				onInstanceFilterChange={filters.setInstanceFilter}
				statusFilter={filters.statusFilter}
				onStatusFilterChange={filters.setStatusFilter}
				fileFilter={filters.fileFilter}
				onFileFilterChange={filters.setFileFilter}
				qualityFilter={filters.qualityFilter}
				onQualityFilterChange={filters.setQualityFilter}
				torrentStateFilter={filters.torrentStateFilter}
				onTorrentStateFilterChange={filters.setTorrentStateFilter}
				hasQui={hasQui}
				torrentStateCounts={data.torrentStateCounts}
				searchTerm={filters.searchTerm}
				onSearchTermChange={filters.setSearchTerm}
				sortBy={filters.sortBy}
				onSortByChange={filters.setSortBy}
				sortOrder={filters.sortOrder}
				onSortOrderChange={filters.setSortOrder}
				instanceOptions={data.instanceOptions}
				syncStatus={data.syncStatus}
				isSyncing={data.isSyncing}
				hasSyncError={data.hasSyncError}
			/>

			<PlexQueryEvidenceNotice
				error={plexWatchQuery.error ?? plexProgressQuery.error}
				evidence={plexWatchQuery.data?.evidence ?? plexProgressQuery.data?.evidence}
				label="Library watch and progress values"
			/>
			<ProviderObservationNotice
				providerStatus={[
					jellyfinWatchQuery.data?.providerStatus,
					jellyfinProgress?.providerStatus,
					plexWatchQuery.data?.tautulliStatus,
					jellyfinWatchQuery.data?.tautulliStatus,
				]}
				requiredDomains={[
					JELLYFIN_LIBRARY_REQUIRED_DOMAINS,
					JELLYFIN_LIBRARY_REQUIRED_DOMAINS,
					TAUTULLI_REQUIRED_DOMAINS,
					TAUTULLI_REQUIRED_DOMAINS,
				]}
				requiredDomainsByCacheType={{ jellyfin_episode: JELLYFIN_EPISODE_REQUIRED_DOMAINS }}
				isError={
					jellyfinWatchQuery.isError || (!bundledJellyfinProgress && jellyfinProgressQuery.isError)
				}
				label="Library watch and progress values"
				copyOverrides={libraryObservationCopy}
			/>
			<SeerrEnrichmentNotice
				configured={Boolean(seerrInstanceId)}
				isError={enrichmentQuery.isError}
				issueCountsAvailable={enrichmentQuery.data?.issueCountsAvailable}
				enrichmentFailures={enrichmentQuery.data?.enrichmentFailures}
			/>

			<ProviderNativeInventoryPanel inventory={inventory} />

			<LibraryInsightsSection enabled={insightsEnabled} />

			<div
				className="animate-in fade-in slide-in-from-bottom-4 duration-500"
				style={{ animationDelay: "200ms", animationFillMode: "backwards" }}
			>
				<LibraryContent
					quiObservationStatus={data.quiObservationStatus}
					isLoading={data.isLoading}
					isError={data.isError}
					error={data.error}
					grouped={data.grouped}
					totalItems={data.pagination.totalItems}
					page={filters.page}
					pageSize={filters.pageSize}
					onPageChange={filters.setPage}
					onPageSizeChange={filters.setPageSize}
					onToggleMonitor={handleToggleMonitor}
					isMonitorPending={isMonitorPending}
					serviceLookup={data.serviceLookup}
					onSearchMovie={actions.handleMovieSearch}
					pendingMovieSearch={actions.pendingMovieSearch}
					onSearchSeries={actions.handleSeriesSearch}
					pendingSeriesSearch={actions.pendingSeriesSearch}
					onViewAlbums={handleViewAlbums}
					onSearchArtist={actions.handleArtistSearch}
					pendingArtistSearch={actions.pendingArtistSearch}
					onViewBooks={handleViewBooks}
					onSearchAuthor={actions.handleAuthorSearch}
					pendingAuthorSearch={actions.pendingAuthorSearch}
					onExpandDetails={handleExpandDetails}
					buildLibraryExternalLink={buildLibraryExternalLink}
					LibraryCard={LibraryCard}
					isSyncing={data.isSyncing}
					isCached={data.syncStatus?.isCached ?? false}
					enrichmentMap={enrichmentMap}
					watchEnrichmentMap={watchEnrichmentMap}
					seriesProgressMap={seriesProgressMap}
					plexMachineIdMap={plexMachineIdMap}
					jellyfinServerMap={jellyfinServerMap}
				/>
			</div>

			{itemDetail &&
				(seerrInstanceId &&
				(itemDetail.service === "sonarr" || itemDetail.service === "radarr") &&
				itemDetail.remoteIds?.tmdbId ? (
					<Suspense>
						<EnrichedDetailModal
							item={itemDetail}
							seerrInstanceId={seerrInstanceId}
							onClose={handleCloseItemDetail}
							onToggleSeason={(seasonNumber, nextMonitored) =>
								actions.handleSeasonMonitor(itemDetail, seasonNumber, nextMonitored)
							}
							onSearchSeason={(seasonNumber) =>
								actions.handleSeasonSearch(itemDetail, seasonNumber)
							}
							pendingSeasonAction={actions.pendingSeasonAction}
							enrichedPosterPath={
								enrichmentMap && itemDetail.remoteIds?.tmdbId
									? enrichmentMap[
											`${itemDetail.type === "movie" ? "movie" : "tv"}:${itemDetail.remoteIds.tmdbId}`
										]?.posterPath
									: undefined
							}
							plexData={
								watchEnrichmentMap && itemDetail.remoteIds?.tmdbId
									? watchEnrichmentMap[
											`${itemDetail.type === "movie" ? "movie" : "series"}:${itemDetail.remoteIds.tmdbId}`
										]
									: undefined
							}
							userRating={
								watchEnrichmentMap && itemDetail.remoteIds?.tmdbId
									? watchEnrichmentMap[
											`${itemDetail.type === "movie" ? "movie" : "series"}:${itemDetail.remoteIds.tmdbId}`
										]?.userRating
									: undefined
							}
							episodeProvider={(() => {
								const tmdbId = itemDetail.remoteIds?.tmdbId;
								const selected = tmdbId
									? watchEnrichmentMap?.[
											`${itemDetail.type === "movie" ? "movie" : "series"}:${tmdbId}`
										]
									: undefined;
								return selected?.episodeProvider ?? "plex";
							})()}
							plexUrl={modalMediaServerUrl}
							mediaServerLabel={(() => {
								if (!itemDetail?.remoteIds?.tmdbId || !watchEnrichmentMap) return undefined;
								const key = `${itemDetail.type === "movie" ? "movie" : "series"}:${itemDetail.remoteIds.tmdbId}`;
								const wd = watchEnrichmentMap[key];
								if (!wd?.instanceId) return undefined;
								if (jellyfinServerMap.has(wd.instanceId)) {
									const jf = jellyfinServerMap.get(wd.instanceId)!;
									return jf.service === "emby" ? "Emby" : "Jellyfin";
								}
								return "Plex";
							})()}
						/>
					</Suspense>
				) : (
					<ItemDetailsModal item={itemDetail} onClose={handleCloseItemDetail} />
				))}

			{albumDetail && (
				<AlbumBreakdownModal
					item={albumDetail}
					onClose={handleCloseAlbumDetail}
					onToggleAlbum={(albumId, nextMonitored) =>
						actions.handleAlbumMonitor(albumDetail, albumId, nextMonitored)
					}
					onSearchAlbum={(albumIds) => actions.handleAlbumSearch(albumDetail, albumIds)}
					pendingActionKey={actions.pendingAlbumAction}
				/>
			)}

			{bookDetail && (
				<BookBreakdownModal
					item={bookDetail}
					onClose={handleCloseBookDetail}
					onToggleBook={(bookId, nextMonitored) =>
						actions.handleBookMonitor(bookDetail, bookId, nextMonitored)
					}
					onSearchBook={(bookIds) => actions.handleBookSearch(bookDetail, bookIds)}
					pendingActionKey={actions.pendingBookAction}
				/>
			)}
		</>
	);
};
