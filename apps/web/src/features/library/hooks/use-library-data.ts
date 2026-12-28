"use client";

import {
	LIBRARY_SERVICES,
	type LibraryFilters,
	type LibraryItem,
	type LibraryService,
	type Pagination,
	type QuiObservationStatus,
	type ServiceInstanceSummary,
	type TorrentStateCounts,
} from "@arr/shared";
import { useMemo } from "react";
import { useLibraryQuery, useLibrarySyncStatus } from "../../../hooks/api/useLibrary";
import { useServicesQuery } from "../../../hooks/api/useServicesQuery";
import type {
	FileFilterValue,
	QualityFilterValue,
	SortByValue,
	SortOrderValue,
	StatusFilterValue,
	TorrentStateFilterValue,
} from "./use-library-filters";

/**
 * Groups library items by their type
 */
const groupItemsByType = (items: LibraryItem[]) => ({
	movies: items.filter((item) => item.type === "movie"),
	series: items.filter((item) => item.type === "series"),
	artists: items.filter((item) => item.type === "artist"),
	authors: items.filter((item) => item.type === "author"),
});

export interface LibraryDataParams {
	// Service and instance filters
	serviceFilter: "all" | LibraryService;
	instanceFilter: string;
	// Search
	searchTerm: string;
	// Status and file filters
	statusFilter: StatusFilterValue;
	fileFilter: FileFilterValue;
	qualityFilter: QualityFilterValue;
	torrentStateFilter: TorrentStateFilterValue;
	// Sorting
	sortBy: SortByValue;
	sortOrder: SortOrderValue;
	// Pagination
	page: number;
	pageSize: number;
}

export interface InstanceOption {
	id: string;
	label: string;
	service: LibraryService;
}

export interface SyncStatus {
	isCached: boolean;
	lastSync: string | null;
	syncInProgress: boolean;
	totalCachedItems: number;
	sources?: Array<{
		instanceId: string;
		lastSync: string | null;
		syncInProgress: boolean;
		state: "current" | "historical" | "unavailable";
	}>;
}

export interface LibraryData {
	/** Validated qUI publication evidence; absent on legacy responses, never implied available. */
	quiObservationStatus?: QuiObservationStatus;
	/** Actual server filters, including explicit unavailable-qUI fallback. */
	appliedFilters?: LibraryFilters;
	/** Per-state counts for the Torrent state dropdown (only present when qui is configured) */
	torrentStateCounts?: TorrentStateCounts;
	/** All items from the current page */
	items: LibraryItem[];
	/** Items grouped by type */
	grouped: {
		movies: LibraryItem[];
		series: LibraryItem[];
		artists: LibraryItem[];
		authors: LibraryItem[];
	};
	/** Pagination info from server */
	pagination: Pagination;
	/** Sync status for the library cache */
	syncStatus: SyncStatus | null;
	/** Instance options for filter dropdown */
	instanceOptions: InstanceOption[];
	/** Service lookup map for external links */
	serviceLookup: Record<string, ServiceInstanceSummary>;
	/** Loading state */
	isLoading: boolean;
	/** Error state */
	isError: boolean;
	/** Error object */
	error: Error | undefined;
	/** Whether the cache is being populated (initial sync) */
	isSyncing: boolean;
	/** Whether sync status is unavailable or an instance reported a sync error */
	hasSyncError: boolean;
}

/**
 * Custom hook for fetching and processing library data with server-side pagination
 *
 * Handles:
 * - Fetching paginated library items from the API
 * - Passing filters, search, and pagination to the server
 * - Fetching service instance data for external links
 * - Grouping items by type (movies/series)
 * - Building instance options for the filter dropdown
 * - Creating a service lookup map for external links
 *
 * @param params - Filter, sort, and pagination parameters
 * @returns Processed library data including paginated and grouped items
 */
export function useLibraryData(params: LibraryDataParams): LibraryData {
	const {
		serviceFilter,
		instanceFilter,
		searchTerm,
		statusFilter,
		fileFilter,
		qualityFilter,
		torrentStateFilter,
		sortBy,
		sortOrder,
		page,
		pageSize,
	} = params;

	// Convert filter values to API format
	const monitoredFilter =
		statusFilter === "all" ? "all" : statusFilter === "monitored" ? "true" : "false";
	const hasFileFilter = fileFilter === "all" ? "all" : fileFilter === "has-file" ? "true" : "false";
	const cutoffUnmetFilter =
		qualityFilter === "all" ? "all" : qualityFilter === "cutoff-unmet" ? "true" : "false";
	// torrentStateFilter is already in the API's vocabulary — pass through.
	const torrentStateApiFilter = torrentStateFilter;

	// Fetch library data with server-side pagination
	const libraryQuery = useLibraryQuery({
		// Pagination
		page,
		limit: pageSize,
		// Filters
		service: serviceFilter === "all" ? undefined : serviceFilter,
		instanceId: instanceFilter === "all" ? undefined : instanceFilter,
		search: searchTerm.trim() || undefined,
		monitored: monitoredFilter,
		hasFile: hasFileFilter,
		cutoffUnmet: cutoffUnmetFilter,
		torrentState: torrentStateApiFilter,
		// Sorting
		sortBy,
		sortOrder,
	});

	// Fetch services data for external links
	const servicesQuery = useServicesQuery();

	// Fetch sync status to show cache state
	const syncStatusQuery = useLibrarySyncStatus();

	// Extract items from paginated response
	const items = useMemo(() => libraryQuery.data?.items ?? [], [libraryQuery.data?.items]);

	// Extract pagination from response
	const pagination = useMemo<Pagination>(
		() =>
			libraryQuery.data?.pagination ?? {
				page: 1,
				limit: pageSize,
				totalItems: 0,
				totalPages: 0,
			},
		[libraryQuery.data?.pagination, pageSize],
	);

	// Extract sync status
	const syncStatus = useMemo<SyncStatus | null>(() => {
		const status = libraryQuery.data?.syncStatus;
		if (!status) return null;
		return {
			isCached: status.isCached,
			lastSync: status.lastSync,
			syncInProgress: status.syncInProgress,
			totalCachedItems: status.totalCachedItems,
			sources: status.sources,
		};
	}, [libraryQuery.data?.syncStatus]);

	const selectedStatuses = useMemo(
		() =>
			syncStatusQuery.data?.instances.filter(
				(inst) =>
					(instanceFilter === "all" || inst.instanceId === instanceFilter) &&
					(serviceFilter === "all" || inst.service === serviceFilter),
			),
		[syncStatusQuery.data, instanceFilter, serviceFilter],
	);
	// Use the newest successful status projection; either polling query can lag the other.
	const isSyncing = useMemo(() => {
		const libraryActive = syncStatus?.syncInProgress ?? false;
		const statusActive = selectedStatuses?.some((inst) => inst.syncStatus.syncInProgress) ?? false;
		if (!syncStatusQuery.data) return libraryActive;
		if (!syncStatus) return statusActive;
		if (syncStatusQuery.dataUpdatedAt > libraryQuery.dataUpdatedAt) return statusActive;
		if (libraryQuery.dataUpdatedAt > syncStatusQuery.dataUpdatedAt) return libraryActive;
		return libraryActive || statusActive;
	}, [
		syncStatus,
		selectedStatuses,
		syncStatusQuery.data,
		syncStatusQuery.dataUpdatedAt,
		libraryQuery.dataUpdatedAt,
	]);
	const hasSyncError =
		syncStatusQuery.isError ||
		(selectedStatuses?.some((inst) => Boolean(inst.syncStatus.lastError)) ?? false);

	// Create service lookup map for external links
	const serviceLookup = useMemo<Record<string, ServiceInstanceSummary>>(() => {
		const lookup: Record<string, ServiceInstanceSummary> = {};
		for (const service of servicesQuery.data ?? []) {
			lookup[service.id] = service;
		}
		return lookup;
	}, [servicesQuery.data]);

	// Group items by type
	const grouped = useMemo(() => groupItemsByType(items), [items]);

	// Build instance options from services query (since we don't have instances from response anymore)
	const instanceOptions = useMemo<InstanceOption[]>(() => {
		const services = servicesQuery.data ?? [];
		// ServiceInstanceSummary uses uppercase service names
		const arrServices = services.filter((s) =>
			(LIBRARY_SERVICES as readonly string[]).includes(s.service.toLowerCase()),
		);

		const serviceLabels: Record<string, string> = {
			RADARR: "Movies",
			SONARR: "Series",
			LIDARR: "Artists",
			READARR: "Authors",
		};

		return arrServices.map((service) => ({
			id: service.id,
			label: `${service.label} - ${serviceLabels[service.service.toUpperCase()] ?? service.service}`,
			service: service.service.toLowerCase() as LibraryService,
		}));
	}, [servicesQuery.data]);

	return {
		quiObservationStatus: libraryQuery.data?.quiObservationStatus,
		appliedFilters: libraryQuery.data?.appliedFilters,
		items,
		grouped,
		pagination,
		syncStatus,
		instanceOptions,
		serviceLookup,
		torrentStateCounts: libraryQuery.data?.torrentStateCounts,
		isLoading: libraryQuery.isLoading,
		isError: libraryQuery.isError,
		error: libraryQuery.error as Error | undefined,
		isSyncing,
		hasSyncError,
	};
}
