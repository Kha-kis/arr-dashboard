import { z } from "zod";
import { normalizedTorrentStateSchema } from "./qui.js";

export const libraryServiceSchema = z.enum(["sonarr", "radarr", "lidarr", "readarr"]);
export type LibraryService = z.infer<typeof libraryServiceSchema>;

export const libraryItemTypeSchema = z.enum(["movie", "series", "artist", "author"]);
export type LibraryItemType = z.infer<typeof libraryItemTypeSchema>;

export const libraryItemStatisticsSchema = z.object({
	// Sonarr-specific
	seasonCount: z.number().optional(),
	episodeCount: z.number().optional(),
	episodeFileCount: z.number().optional(),
	totalEpisodeCount: z.number().optional(),
	monitoredSeasons: z.number().optional(),
	// Radarr-specific
	movieFileQuality: z.string().optional(),
	runtime: z.number().optional(),
	// Lidarr-specific (artist/album stats)
	albumCount: z.number().optional(),
	trackCount: z.number().optional(),
	trackFileCount: z.number().optional(),
	totalTrackCount: z.number().optional(),
	missingTrackCount: z.number().optional(),
	// Readarr-specific (author/book stats)
	bookCount: z.number().optional(),
	bookFileCount: z.number().optional(),
	totalBookCount: z.number().optional(),
	missingBookCount: z.number().optional(),
});

export type LibraryItemStatistics = z.infer<typeof libraryItemStatisticsSchema>;

export const libraryMovieFileSchema = z.object({
	id: z.number().optional(),
	relativePath: z.string().optional(),
	quality: z.string().optional(),
	releaseGroup: z.string().optional(),
	size: z.number().optional(),
	dateAdded: z.string().optional(),
	languages: z.array(z.string()).optional(),
	videoCodec: z.string().optional(),
	audioCodec: z.string().optional(),
	resolution: z.string().optional(),
	videoDynamicRange: z.string().optional(),
	customFormats: z.array(z.string()).optional(),
	customFormatScore: z.number().optional(),
});

export type LibraryMovieFile = z.infer<typeof libraryMovieFileSchema>;

export const libraryMovieFileRequestSchema = z.object({
	instanceId: z.string(),
	movieId: z.union([z.number(), z.string()]),
});

export type LibraryMovieFileRequest = z.infer<typeof libraryMovieFileRequestSchema>;

export const libraryMovieFileResponseSchema = z.object({
	movieFile: libraryMovieFileSchema.nullable(),
	qualityProfileName: z.string().optional(),
});

export type LibraryMovieFileResponse = z.infer<typeof libraryMovieFileResponseSchema>;

export const librarySeasonSchema = z.object({
	seasonNumber: z.number(),
	title: z.string().optional(),
	monitored: z.boolean().optional(),
	episodeCount: z.number().optional(),
	episodeFileCount: z.number().optional(),
	missingEpisodeCount: z.number().optional(),
});

export type LibrarySeason = z.infer<typeof librarySeasonSchema>;

export const libraryRatingChildSchema = z.object({
	votes: z.number().optional(),
	value: z.number(),
	type: z.string().optional(),
});

export type LibraryRatingChild = z.infer<typeof libraryRatingChildSchema>;

/**
 * Normalized *arr ratings while preserving the upstream rating source.
 *
 * Radarr supplies source-keyed children (`imdb`, `tmdb`, etc.). Sonarr
 * supplies a source-less SkyHook rating directly as `{ value, votes }`.
 * Keeping those shapes distinct prevents consumers from treating Sonarr's
 * general series score as an IMDb score.
 */
export const libraryRatingsSchema = z.object({
	imdb: libraryRatingChildSchema.optional(),
	tmdb: libraryRatingChildSchema.optional(),
	metacritic: libraryRatingChildSchema.optional(),
	rottenTomatoes: libraryRatingChildSchema.optional(),
	trakt: libraryRatingChildSchema.optional(),
	value: z.number().optional(),
	votes: z.number().optional(),
});

export type LibraryRatings = z.infer<typeof libraryRatingsSchema>;

export const libraryItemSchema = z.object({
	id: z.union([z.number(), z.string()]),
	instanceId: z.string(),
	instanceName: z.string(),
	service: libraryServiceSchema,
	type: libraryItemTypeSchema,
	title: z.string(),
	titleSlug: z.string().optional(),
	sortTitle: z.string().optional(),
	year: z.number().optional(),
	monitored: z.boolean().optional(),
	hasFile: z.boolean().optional(),
	status: z.string().optional(),
	qualityProfileId: z.number().optional(),
	qualityProfileName: z.string().optional(),
	languageProfileId: z.number().optional(),
	languageProfileName: z.string().optional(),
	rootFolderPath: z.string().optional(),
	sizeOnDisk: z.number().optional(),
	cutoffUnmet: z.boolean().optional(),
	/**
	 * qui torrent state for this item, sourced from `LibraryCache.torrentState`
	 * (Phase 2.1). Server stamps these on the item before returning so the
	 * client can render the per-card badge without a separate per-item poll.
	 * Null/absent when the row hasn't been correlated with a qui torrent yet.
	 */
	torrentState: normalizedTorrentStateSchema.nullable().optional(),
	torrentRatio: z.number().nullable().optional(),
	path: z.string().optional(),
	overview: z.string().optional(),
	runtime: z.number().optional(),
	added: z.string().optional(),
	updated: z.string().optional(),
	genres: z.array(z.string()).optional(),
	tags: z.array(z.string()).optional(),
	poster: z.string().optional(),
	fanart: z.string().optional(),
	movieFile: libraryMovieFileSchema.optional(),
	seasons: z.array(librarySeasonSchema).optional(),
	remoteIds: z
		.object({
			tmdbId: z.number().optional(),
			imdbId: z.string().optional(),
			tvdbId: z.number().optional(),
			// Lidarr identifiers
			musicBrainzId: z.string().optional(),
			// Readarr identifiers
			goodreadsId: z.string().optional(),
			asin: z.string().optional(),
		})
		.optional(),
	ratings: libraryRatingsSchema.optional(),
	statistics: libraryItemStatisticsSchema.optional(),
});

export type LibraryItem = z.infer<typeof libraryItemSchema>;

export const multiInstanceLibraryResponseSchema = z.object({
	instances: z.array(
		z.object({
			instanceId: z.string(),
			instanceName: z.string(),
			service: libraryServiceSchema,
			data: z.array(libraryItemSchema),
		}),
	),
	aggregated: z.array(libraryItemSchema),
	totalCount: z.number().nonnegative(),
});

export type MultiInstanceLibraryResponse = z.infer<typeof multiInstanceLibraryResponseSchema>;

// ============================================================================
// Paginated Library Response (for cached library with server-side pagination)
// ============================================================================

export const paginationSchema = z.object({
	page: z.number().int().min(1),
	// Note: limit=0 means "fetch all" for internal filtering use cases
	// When fetching all, the response limit reflects the actual count returned
	limit: z.number().int().min(0).max(10000),
	totalItems: z.number().int().min(0),
	totalPages: z.number().int().min(0),
});

export type Pagination = z.infer<typeof paginationSchema>;

export const libraryFiltersSchema = z
	.object({
		search: z.string().optional(),
		service: libraryServiceSchema.optional(),
		instanceId: z.string().optional(),
		monitored: z.enum(["true", "false", "all"]).optional(),
		hasFile: z.enum(["true", "false", "all"]).optional(),
		cutoffUnmet: z.enum(["true", "false", "all"]).optional(),
		// qui torrent-state filter (Phase 2.1). Vocabulary matches
		// `normalizedTorrentStateSchema` in qui types, plus two convenience
		// values: `all` (no filter) and `none` (only items missing qui state).
		torrentState: z
			.enum([
				"all",
				"none",
				"seeding",
				"downloading",
				"stalled_dl",
				"paused",
				"queued",
				"checking",
				"moving",
				"error",
				"unknown",
			])
			.optional(),
		status: z.string().optional(),
		qualityProfileId: z.number().optional(),
		yearMin: z.number().optional(),
		yearMax: z.number().optional(),
		sortBy: z
			.enum(["title", "sortTitle", "year", "sizeOnDisk", "added", "torrentRatio"])
			.optional(),
		sortOrder: z.enum(["asc", "desc"]).optional(),
	})
	.refine(
		(data) => {
			if (data.yearMin !== undefined && data.yearMax !== undefined) {
				return data.yearMin <= data.yearMax;
			}
			return true;
		},
		{ message: "yearMin must be less than or equal to yearMax", path: ["yearMax"] },
	);

export type LibraryFilters = z.infer<typeof libraryFiltersSchema>;

/**
 * Per-state counts surfaced alongside library page data so the Torrent state
 * filter dropdown can show "Seeding (150)" etc. Optional because it's only
 * computed only with validated complete qUI publication evidence. The `none`
 * bucket means no available cached qUI projection, not proven provider absence.
 *
 * Counts honor every other applied filter EXCEPT `torrentState` itself —
 * otherwise filtering by one bucket would zero out the others, defeating the
 * purpose of letting users pivot.
 */
export const torrentStateCountsSchema = z.object({
	all: z.number().int().nonnegative(),
	none: z.number().int().nonnegative(),
	seeding: z.number().int().nonnegative(),
	downloading: z.number().int().nonnegative(),
	stalled_dl: z.number().int().nonnegative(),
	paused: z.number().int().nonnegative(),
	queued: z.number().int().nonnegative(),
	checking: z.number().int().nonnegative(),
	moving: z.number().int().nonnegative(),
	error: z.number().int().nonnegative(),
	unknown: z.number().int().nonnegative(),
});

export type TorrentStateCounts = z.infer<typeof torrentStateCountsSchema>;

/** Sanitized complete-publication evidence, distinct from Library cache sync. */
export const quiObservationStatusSchema = z.object({
	status: z.enum(["available", "unavailable", "not_configured"]),
	observedAt: z.string().nullable(),
});
export type QuiObservationStatus = z.infer<typeof quiObservationStatusSchema>;

export const paginatedLibraryResponseSchema = z.object({
	items: z.array(libraryItemSchema),
	pagination: paginationSchema,
	appliedFilters: libraryFiltersSchema,
	syncStatus: z
		.object({
			isCached: z.boolean(),
			// Oldest selected complete publication, or null if any source has none.
			lastSync: z.string().nullable(),
			sources: z
				.array(
					z.object({
						instanceId: z.string(),
						lastSync: z.string().nullable(),
						syncInProgress: z.boolean(),
						state: z.enum(["current", "historical", "unavailable"]),
					}),
				)
				.optional(),
			syncInProgress: z.boolean(),
			totalCachedItems: z.number(),
		})
		.optional(),
	torrentStateCounts: torrentStateCountsSchema.optional(),
	quiObservationStatus: quiObservationStatusSchema.optional(),
});

export type PaginatedLibraryResponse = z.infer<typeof paginatedLibraryResponseSchema>;

export const libraryToggleMonitorRequestSchema = z.object({
	instanceId: z.string(),
	service: libraryServiceSchema,
	itemId: z.union([z.number(), z.string()]),
	monitored: z.boolean(),
	seasonNumbers: z.array(z.number()).optional(),
});

export type LibraryToggleMonitorRequest = z.infer<typeof libraryToggleMonitorRequestSchema>;

export const librarySeasonSearchRequestSchema = z.object({
	instanceId: z.string(),
	service: libraryServiceSchema,
	seriesId: z.union([z.number(), z.string()]),
	seasonNumber: z.number().int().nonnegative(),
});

export type LibrarySeasonSearchRequest = z.infer<typeof librarySeasonSearchRequestSchema>;

export const libraryMovieSearchRequestSchema = z.object({
	instanceId: z.string(),
	service: z.literal("radarr"),
	movieId: z.union([z.number(), z.string()]),
});

export type LibraryMovieSearchRequest = z.infer<typeof libraryMovieSearchRequestSchema>;

export const librarySeriesSearchRequestSchema = z.object({
	instanceId: z.string(),
	service: z.literal("sonarr"),
	seriesId: z.union([z.number(), z.string()]),
});

export type LibrarySeriesSearchRequest = z.infer<typeof librarySeriesSearchRequestSchema>;

export const libraryEpisodeFileSchema = z.object({
	relativePath: z.string().optional(),
	quality: z.string().optional(),
	releaseGroup: z.string().optional(),
	size: z.number().optional(),
	dateAdded: z.string().optional(),
	languages: z.array(z.string()).optional(),
	videoCodec: z.string().optional(),
	audioCodec: z.string().optional(),
	resolution: z.string().optional(),
	videoDynamicRange: z.string().optional(),
	customFormats: z.array(z.string()).optional(),
	customFormatScore: z.number().optional(),
});

export type LibraryEpisodeFile = z.infer<typeof libraryEpisodeFileSchema>;

export const libraryEpisodeSchema = z.object({
	id: z.number(),
	seriesId: z.number(),
	episodeNumber: z.number(),
	seasonNumber: z.number(),
	title: z.string().optional(),
	airDate: z.string().optional(),
	hasFile: z.boolean().optional(),
	monitored: z.boolean().optional(),
	overview: z.string().optional(),
	episodeFileId: z.number().optional(),
	runtime: z.number().optional(),
	finaleType: z.string().optional(),
	episodeFile: libraryEpisodeFileSchema.optional(),
});

export type LibraryEpisode = z.infer<typeof libraryEpisodeSchema>;

export const libraryEpisodesRequestSchema = z.object({
	instanceId: z.string(),
	seriesId: z.union([z.number(), z.string()]),
	seasonNumber: z
		.union([z.number(), z.string()])
		.transform((val) => {
			const num = typeof val === "string" ? Number(val) : val;
			return Number.isFinite(num) ? num : undefined;
		})
		.optional(),
});

export type LibraryEpisodesRequest = z.infer<typeof libraryEpisodesRequestSchema>;

export const libraryEpisodesResponseSchema = z.object({
	episodes: z.array(libraryEpisodeSchema),
});

export type LibraryEpisodesResponse = z.infer<typeof libraryEpisodesResponseSchema>;

export const libraryEpisodeSearchRequestSchema = z.object({
	instanceId: z.string(),
	episodeIds: z.array(z.number()),
});

export type LibraryEpisodeSearchRequest = z.infer<typeof libraryEpisodeSearchRequestSchema>;

export const libraryEpisodeMonitorRequestSchema = z.object({
	instanceId: z.string(),
	seriesId: z.union([z.number(), z.string()]),
	episodeIds: z.array(z.number()),
	monitored: z.boolean(),
});

export type LibraryEpisodeMonitorRequest = z.infer<typeof libraryEpisodeMonitorRequestSchema>;

// ============================================================================
// Lidarr Album Types (children of artists)
// ============================================================================

export const libraryAlbumSchema = z.object({
	id: z.number(),
	artistId: z.number(),
	title: z.string(),
	releaseDate: z.string().optional(),
	albumType: z.string().optional(),
	genres: z.array(z.string()).optional(),
	hasFile: z.boolean().optional(),
	monitored: z.boolean().optional(),
	statistics: z
		.object({
			trackCount: z.number().optional(),
			trackFileCount: z.number().optional(),
			totalTrackCount: z.number().optional(),
			sizeOnDisk: z.number().optional(),
			percentOfTracks: z.number().min(0).max(100).optional(),
		})
		.optional(),
	overview: z.string().optional(),
	images: z
		.array(
			z.object({
				coverType: z.string().optional(),
				url: z.string().optional(),
			}),
		)
		.optional(),
	foreignAlbumId: z.string().optional(),
});

export type LibraryAlbum = z.infer<typeof libraryAlbumSchema>;

export const libraryAlbumsRequestSchema = z.object({
	instanceId: z.string(),
	artistId: z.union([z.number(), z.string()]),
});

export type LibraryAlbumsRequest = z.infer<typeof libraryAlbumsRequestSchema>;

export const libraryAlbumsResponseSchema = z.object({
	albums: z.array(libraryAlbumSchema),
});

export type LibraryAlbumsResponse = z.infer<typeof libraryAlbumsResponseSchema>;

export const libraryAlbumSearchRequestSchema = z.object({
	instanceId: z.string(),
	albumIds: z.array(z.number()),
});

export type LibraryAlbumSearchRequest = z.infer<typeof libraryAlbumSearchRequestSchema>;

export const libraryAlbumMonitorRequestSchema = z.object({
	instanceId: z.string(),
	artistId: z.union([z.number(), z.string()]),
	albumIds: z.array(z.number()),
	monitored: z.boolean(),
});

export type LibraryAlbumMonitorRequest = z.infer<typeof libraryAlbumMonitorRequestSchema>;

// ============================================================================
// Readarr Book Types (children of authors)
// ============================================================================

export const libraryBookSchema = z.object({
	id: z.number(),
	authorId: z.number(),
	title: z.string(),
	releaseDate: z.string().optional(),
	genres: z.array(z.string()).optional(),
	hasFile: z.boolean().optional(),
	monitored: z.boolean().optional(),
	statistics: z
		.object({
			bookFileCount: z.number().optional(),
			sizeOnDisk: z.number().optional(),
		})
		.optional(),
	overview: z.string().optional(),
	images: z
		.array(
			z.object({
				coverType: z.string().optional(),
				url: z.string().optional(),
			}),
		)
		.optional(),
	foreignBookId: z.string().optional(),
	asin: z.string().optional(),
	pageCount: z.number().nonnegative().optional(),
});

export type LibraryBook = z.infer<typeof libraryBookSchema>;

export const libraryBooksRequestSchema = z.object({
	instanceId: z.string(),
	authorId: z.union([z.number(), z.string()]),
});

export type LibraryBooksRequest = z.infer<typeof libraryBooksRequestSchema>;

export const libraryBooksResponseSchema = z.object({
	books: z.array(libraryBookSchema),
});

export type LibraryBooksResponse = z.infer<typeof libraryBooksResponseSchema>;

export const libraryBookSearchRequestSchema = z.object({
	instanceId: z.string(),
	bookIds: z.array(z.number()),
});

export type LibraryBookSearchRequest = z.infer<typeof libraryBookSearchRequestSchema>;

export const libraryBookMonitorRequestSchema = z.object({
	instanceId: z.string(),
	authorId: z.union([z.number(), z.string()]),
	bookIds: z.array(z.number()),
	monitored: z.boolean(),
});

export type LibraryBookMonitorRequest = z.infer<typeof libraryBookMonitorRequestSchema>;

// ============================================================================
// Lidarr Track Types (children of albums)
// ============================================================================

export const libraryTrackSchema = z.object({
	id: z.number(),
	albumId: z.number(),
	trackNumber: z.string().optional(),
	absoluteTrackNumber: z.number().optional(),
	title: z.string().optional(),
	duration: z.number().optional(),
	hasFile: z.boolean().optional(),
	mediumNumber: z.number().optional(),
	explicit: z.boolean().optional(),
	trackFile: z
		.object({
			quality: z.string().optional(),
			size: z.number().optional(),
			dateAdded: z.string().optional(),
			audioCodec: z.string().optional(),
			audioBitRate: z.string().optional(),
			audioChannels: z.number().optional(),
			audioSampleRate: z.string().optional(),
		})
		.optional(),
});

export type LibraryTrack = z.infer<typeof libraryTrackSchema>;

export const libraryTracksRequestSchema = z.object({
	instanceId: z.string(),
	albumId: z.union([z.number(), z.string()]),
});

export type LibraryTracksRequest = z.infer<typeof libraryTracksRequestSchema>;

export const libraryTracksResponseSchema = z.object({
	tracks: z.array(libraryTrackSchema),
});

export type LibraryTracksResponse = z.infer<typeof libraryTracksResponseSchema>;

// Lidarr artist search request
export const libraryArtistSearchRequestSchema = z.object({
	instanceId: z.string(),
	service: z.literal("lidarr"),
	artistId: z.union([z.number(), z.string()]),
});

export type LibraryArtistSearchRequest = z.infer<typeof libraryArtistSearchRequestSchema>;

// Readarr author search request
export const libraryAuthorSearchRequestSchema = z.object({
	instanceId: z.string(),
	service: z.literal("readarr"),
	authorId: z.union([z.number(), z.string()]),
});

export type LibraryAuthorSearchRequest = z.infer<typeof libraryAuthorSearchRequestSchema>;
