import {
	LIBRARY_SERVICES_UPPER,
	type LibraryAlbum,
	type LibraryBook,
	type LibraryEpisode,
	type LibraryItem,
	type LibraryService,
	type LibraryTrack,
	libraryAlbumsRequestSchema,
	libraryAlbumsResponseSchema,
	libraryBooksRequestSchema,
	libraryBooksResponseSchema,
	libraryEpisodesRequestSchema,
	libraryEpisodesResponseSchema,
	libraryMovieFileRequestSchema,
	libraryMovieFileResponseSchema,
	libraryTracksRequestSchema,
	libraryTracksResponseSchema,
	type PaginatedLibraryResponse,
	paginatedLibraryResponseSchema,
} from "@arr/shared";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import {
	getClientForInstance,
	isLidarrClient,
	isRadarrClient,
	isReadarrClient,
	isSonarrClient,
} from "../../lib/arr/client-helpers.js";
import { withIsolatedRuntimePrismaReadClient } from "../../lib/backup/restore-runtime-client.js";
import { normalizeAlbum } from "../../lib/library/album-normalizer.js";
import { normalizeBook } from "../../lib/library/book-normalizer.js";
import { normalizeEpisode } from "../../lib/library/episode-normalizer.js";
import { buildMovieFile } from "../../lib/library/movie-normalizer.js";
import { libraryPosterUrl } from "../../lib/library/poster-delivery.js";
import {
	effectiveLibraryQuery,
	type LibraryQuiView,
	libraryQuiCounts,
	libraryQuiStatus,
	readLibraryQuiPage,
	readLibraryQuiView,
	sameLibraryQuiView,
	unavailableLibraryQuiView,
	verifiedLibraryProjection,
} from "../../lib/library/qui-observation-view.js";
import { normalizeTrack } from "../../lib/library/track-normalizer.js";
import { libraryQuerySchema } from "../../lib/library/validation-schemas.js";
import { getLibrarySyncScheduler } from "../../lib/library-sync/index.js";
import { Prisma, type LibraryItemType as PrismaLibraryItemType } from "../../lib/prisma.js";
import { validateRequest } from "../../lib/utils/validate.js";

/** Older by-TMDB rows can be sparse. Keep their public shape and remove private sync state. */
function publicLibraryItem(value: string): LibraryItem {
	const item = JSON.parse(value) as LibraryItem & {
		_arrDashboardLabels?: unknown;
		_arrDashboardEvidence?: unknown;
		_arrDashboardSource?: unknown;
	};
	delete item._arrDashboardLabels;
	delete item._arrDashboardEvidence;
	delete item._arrDashboardSource;
	return item;
}

/**
 * Register data fetching routes for library
 * - GET /library - Fetch library items from cache with pagination
 * - GET /library/episodes - Fetch episodes for a series
 */
export const registerFetchRoutes: FastifyPluginCallback = (app, _opts, done) => {
	/**
	 * GET /library
	 * Fetches library items from cache with server-side pagination, search, and filtering
	 */
	app.get("/library", async (request, reply) =>
		withIsolatedRuntimePrismaReadClient(app.prisma, async (prisma) => {
			const query = validateRequest(libraryQuerySchema, request.query ?? {});
			const userId = request.currentUser!.id;
			const initialView = await readLibraryQuiView(prisma, userId);
			const readScope = async () => {
				const enabled = await prisma.serviceInstance.findMany({
					where: { userId, enabled: true, service: { in: [...LIBRARY_SERVICES_UPPER] } },
					select: {
						id: true,
						service: true,
						connectionGeneration: true,
						identityGeneration: true,
						librarySyncStatus: {
							select: { lastFullSync: true, itemCount: true, updatedAt: true, lastError: true },
						},
					},
					orderBy: { id: "asc" },
				});
				if (query.instanceId && !enabled.some((row) => row.id === query.instanceId)) return null;
				return enabled.filter(
					(row) =>
						(!query.instanceId || row.id === query.instanceId) &&
						(!query.service || row.service.toLowerCase() === query.service),
				);
			};
			const queryPage = async (
				view: LibraryQuiView,
				userInstances: NonNullable<Awaited<ReturnType<typeof readScope>>>,
			) => {
				const parsed = effectiveLibraryQuery(query, view);
				const userInstanceIds = userInstances.map((i) => i.id);
				const scheduler = getLibrarySyncScheduler();
				const sources = userInstances.map(({ id, librarySyncStatus: status }) => ({
					instanceId: id,
					lastSync: status?.lastFullSync?.toISOString() ?? null,
					syncInProgress: scheduler.isInstanceSyncing(id),
					state: !status?.lastFullSync
						? ("unavailable" as const)
						: status.lastError
							? ("historical" as const)
							: ("current" as const),
				}));
				const lastSync =
					sources.length && sources.every((source) => source.lastSync)
						? (sources.map((source) => source.lastSync!).sort()[0] ?? null)
						: null;
				const syncInProgress = sources.some((source) => source.syncInProgress);

				if (userInstanceIds.length === 0) {
					// No instances configured
					return paginatedLibraryResponseSchema.parse({
						quiObservationStatus: libraryQuiStatus(view),
						items: [],
						pagination: {
							page: parsed.page,
							limit: parsed.limit,
							totalItems: 0,
							totalPages: 0,
						},
						appliedFilters: {
							search: parsed.search,
							service: parsed.service,
							instanceId: parsed.instanceId,
							monitored: parsed.monitored,
							hasFile: parsed.hasFile,
							cutoffUnmet: parsed.cutoffUnmet,
							torrentState: parsed.torrentState,
							status: parsed.status,
							qualityProfileId: parsed.qualityProfileId,
							yearMin: parsed.yearMin,
							yearMax: parsed.yearMax,
							sortBy: parsed.sortBy,
							sortOrder: parsed.sortOrder,
						},
					});
				}

				// Check if we have any cached items
				const cachedCount = await prisma.libraryCache.count({
					where: { instanceId: { in: userInstanceIds } },
				});

				if (cachedCount === 0) {
					const completedEmpty = userInstances.every(
						({ librarySyncStatus: s }) => !!s?.lastFullSync && s.itemCount === 0,
					);
					// Return empty response - frontend will show loading state
					return paginatedLibraryResponseSchema.parse({
						quiObservationStatus: libraryQuiStatus(view),
						items: [],
						pagination: {
							page: parsed.page,
							limit: parsed.limit,
							totalItems: 0,
							totalPages: 0,
						},
						appliedFilters: {
							search: parsed.search,
							service: parsed.service,
							instanceId: parsed.instanceId,
							monitored: parsed.monitored,
							hasFile: parsed.hasFile,
							cutoffUnmet: parsed.cutoffUnmet,
							torrentState: parsed.torrentState,
							status: parsed.status,
							qualityProfileId: parsed.qualityProfileId,
							yearMin: parsed.yearMin,
							yearMax: parsed.yearMax,
							sortBy: parsed.sortBy,
							sortOrder: parsed.sortOrder,
						},
						syncStatus: {
							isCached: completedEmpty,
							lastSync: completedEmpty ? lastSync : null,
							sources,
							syncInProgress,
							totalCachedItems: 0,
						},
					});
				}

				// Build Prisma where clause
				const where: Prisma.LibraryCacheWhereInput = {
					instanceId: { in: userInstanceIds },
				};

				// Service filter (sonarr = series, radarr = movie, lidarr = artist, readarr = author)
				if (parsed.service) {
					const serviceToItemType: Record<LibraryService, PrismaLibraryItemType> = {
						sonarr: "series",
						radarr: "movie",
						lidarr: "artist",
						readarr: "author",
					};
					where.itemType = serviceToItemType[parsed.service];
				}

				// Search filter (case-insensitive title search)
				// SQLite LIKE is already case-insensitive; PostgreSQL needs explicit mode: "insensitive" for ILIKE.
				if (parsed.search) {
					where.title =
						app.dbProvider === "postgresql"
							? ({
									contains: parsed.search,
									mode: "insensitive",
								} as unknown as Prisma.StringFilter<"LibraryCache">)
							: { contains: parsed.search };
				}

				// Monitored filter
				if (parsed.monitored !== "all") {
					where.monitored = parsed.monitored === "true";
				}

				// Has file filter
				if (parsed.hasFile !== "all") {
					where.hasFile = parsed.hasFile === "true";
				}

				// Cutoff unmet filter
				if (parsed.cutoffUnmet !== "all") {
					where.cutoffUnmet = parsed.cutoffUnmet === "true";
				}

				// Status filter
				if (parsed.status) {
					where.status = parsed.status;
				}

				// Quality profile filter
				if (parsed.qualityProfileId) {
					where.qualityProfileId = parsed.qualityProfileId;
				}

				// Year range filter
				if (parsed.yearMin !== undefined || parsed.yearMax !== undefined) {
					where.year = {};
					if (parsed.yearMin !== undefined) {
						where.year.gte = parsed.yearMin;
					}
					if (parsed.yearMax !== undefined) {
						where.year.lte = parsed.yearMax;
					}
				}

				// Snapshot after EVERY non-qUI filter; counts pivot only on torrent state.
				const whereWithoutTorrentState: Prisma.LibraryCacheWhereInput = { ...where };
				const { totalItems, cachedItems } = await readLibraryQuiPage(prisma, where, view, parsed);

				// Parse JSON data back to LibraryItem, injecting cache-only fields
				const items: LibraryItem[] = cachedItems.map((item) => {
					try {
						const parsed = publicLibraryItem(item.data);
						parsed.poster = libraryPosterUrl(item, parsed.poster);
						parsed.cutoffUnmet = item.cutoffUnmet;
						// qui torrent state (Phase 2.1) — surface the cached column on each
						// item so the per-card badge can render from this single page query
						// instead of N parallel /qui/library-item/torrent-state polls.
						// Cast safely: torrentState is a String? in Prisma, schema enforces enum.
						const projection = verifiedLibraryProjection(item, view);
						parsed.torrentState = projection.torrentState as LibraryItem["torrentState"];
						parsed.torrentRatio = projection.torrentRatio;
						return parsed;
					} catch (parseError) {
						// Log parsing failure for debugging
						request.log.warn(
							{ err: parseError, itemId: item.id, arrItemId: item.arrItemId },
							"Failed to parse cached library item - returning minimal fallback",
						);
						// Fallback if JSON parsing fails
						const itemTypeToService: Record<string, LibraryService> = {
							series: "sonarr",
							movie: "radarr",
							artist: "lidarr",
							author: "readarr",
						};
						return {
							id: item.arrItemId,
							instanceId: item.instanceId,
							instanceName: "",
							service: itemTypeToService[item.itemType] ?? "sonarr",
							type: item.itemType as "movie" | "series" | "artist" | "author",
							title: item.title,
							titleSlug: item.titleSlug ?? undefined,
							sortTitle: item.sortTitle ?? undefined,
							year: item.year ?? undefined,
							monitored: item.monitored,
							hasFile: item.hasFile,
							status: item.status ?? undefined,
							qualityProfileId: item.qualityProfileId ?? undefined,
							qualityProfileName: item.qualityProfileName ?? undefined,
							sizeOnDisk: Number(item.sizeOnDisk),
							torrentState: verifiedLibraryProjection(item, view).torrentState,
							torrentRatio: verifiedLibraryProjection(item, view).torrentRatio,
						} as LibraryItem;
					}
				});

				const torrentStateCounts = await libraryQuiCounts(prisma, whereWithoutTorrentState, view);

				const response: PaginatedLibraryResponse = {
					quiObservationStatus: libraryQuiStatus(view),
					items,
					pagination: {
						page: parsed.page,
						limit: parsed.limit,
						totalItems,
						totalPages: Math.ceil(totalItems / parsed.limit),
					},
					appliedFilters: {
						search: parsed.search,
						service: parsed.service,
						instanceId: parsed.instanceId,
						monitored: parsed.monitored,
						hasFile: parsed.hasFile,
						torrentState: parsed.torrentState,
						status: parsed.status,
						qualityProfileId: parsed.qualityProfileId,
						yearMin: parsed.yearMin,
						yearMax: parsed.yearMax,
						sortBy: parsed.sortBy,
						sortOrder: parsed.sortOrder,
					},
					syncStatus: {
						isCached: true,
						lastSync,
						sources,
						syncInProgress,
						totalCachedItems: totalItems,
					},
					torrentStateCounts,
				};

				return paginatedLibraryResponseSchema.parse(response);
			};
			// Optimistic snapshot. Every publish changes the same status version
			// in its write transaction. Discard a crossed page, including counts.
			let view = initialView;
			let scope = await readScope();
			for (let attempt = 0; attempt < 2; attempt++) {
				if (!scope) return reply.status(403).send({ error: "Instance not found" });
				const response = await queryPage(view, scope);
				const verified = await readScope();
				const changed = JSON.stringify(verified) !== JSON.stringify(scope);
				const lostQui =
					view.status === "available" &&
					!sameLibraryQuiView(view, await readLibraryQuiView(prisma, userId));
				if (lostQui) view = unavailableLibraryQuiView();
				if (changed || lostQui) {
					scope = verified;
					continue;
				}
				// Only request initial work for sources without a complete snapshot.
				// Never start a producer from a discarded page or a foreign filter.
				if (response.syncStatus?.isCached === false) {
					const scheduler = getLibrarySyncScheduler();
					for (const instance of scope) {
						if (
							instance.librarySyncStatus?.lastFullSync &&
							instance.librarySyncStatus.itemCount === 0
						)
							continue;
						if (scheduler.isInstanceSyncing(instance.id)) continue;
						scheduler.triggerSync(instance.id).catch((err) => {
							request.log.error({ err, instanceId: instance.id }, "Failed to trigger sync");
						});
					}
				}
				return response;
			}
			return reply.status(503).send({ error: "Library changed during this request" });
		}),
	);

	/**
	 * GET /library/by-tmdb/:tmdbId
	 * Looks up a single library item by TMDB ID from the cache.
	 * Used for deep linking from dashboard widgets.
	 */
	app.get("/library/by-tmdb/:tmdbId", async (request, reply) => {
		const { tmdbId } = validateRequest(
			z.object({ tmdbId: z.coerce.number().int().positive() }),
			request.params,
		);

		const userId = request.currentUser!.id;
		const userInstances = await app.prisma.serviceInstance.findMany({
			where: { userId, enabled: true, service: { in: [...LIBRARY_SERVICES_UPPER] } },
			select: { id: true },
		});
		const instanceIds = userInstances.map((i) => i.id);
		if (instanceIds.length === 0) {
			return reply.status(404).send({ error: "Item not found" });
		}

		// Use json_extract for SQLite, JSON path for PostgreSQL
		const jsonExtract =
			app.dbProvider === "postgresql"
				? Prisma.sql`CAST("data"::json->'remoteIds'->>'tmdbId' AS INTEGER) = ${tmdbId}`
				: Prisma.sql`CAST(json_extract(data, '$.remoteIds.tmdbId') AS INTEGER) = ${tmdbId}`;

		const rows = await app.prisma.$queryRaw<
			Array<{
				data: string;
				instanceId: string;
				arrItemId: number;
				itemType: PrismaLibraryItemType;
			}>
		>(
			Prisma.sql`SELECT data, "instanceId", "arrItemId", "itemType" FROM library_cache WHERE "instanceId" IN (${Prisma.join(instanceIds)}) AND ${jsonExtract} LIMIT 1`,
		);

		if (!rows[0]) {
			return reply.status(404).send({ error: "Item not found" });
		}

		// Apply the same public projection as the paginated route. Never expose the private action cursor.
		const item = publicLibraryItem(rows[0].data);
		item.poster = libraryPosterUrl(rows[0], item.poster);
		return reply.send({ item });
	});

	/**
	 * GET /library/episodes
	 * Fetches episodes for a specific series from a Sonarr instance
	 * Note: Episodes are NOT cached - fetched directly from ARR
	 */
	app.get("/library/episodes", async (request, reply) => {
		const parsed = validateRequest(libraryEpisodesRequestSchema, request.query ?? {});

		const clientResult = await getClientForInstance(app, request, parsed.instanceId);
		if (!clientResult.success) {
			return reply.status(clientResult.statusCode).send({
				error: clientResult.error,
			});
		}

		const { client, instance } = clientResult;
		const service = instance.service.toLowerCase() as LibraryService;

		if (service !== "sonarr" || !isSonarrClient(client)) {
			return reply.status(400).send({
				error: "Episodes are only available for Sonarr instances",
			});
		}

		const seriesId = Number(parsed.seriesId);
		if (!Number.isFinite(seriesId)) {
			return reply.status(400).send({
				error: "Invalid series identifier",
			});
		}

		const rawEpisodes = await client.episode.getAll({
			seriesId,
			seasonNumber: parsed.seasonNumber,
			includeEpisodeFile: true,
		});

		const episodes: LibraryEpisode[] = rawEpisodes.map((raw) =>
			normalizeEpisode(raw as Record<string, unknown>, seriesId),
		);

		return libraryEpisodesResponseSchema.parse({ episodes });
	});

	/**
	 * GET /library/movie-file
	 * Fetches the movie file details for a specific movie from a Radarr instance.
	 * NOT cached — fetched directly from Radarr for fresh data (codecs, custom formats, etc.)
	 *
	 * Fetches both the full movie (for quality profile + embedded movieFile) and
	 * the standalone movieFile endpoint in parallel. The standalone endpoint may
	 * include custom format scores that the embedded version omits, depending on
	 * the Radarr version — we merge the richest data from both responses.
	 */
	app.get("/library/movie-file", async (request, reply) => {
		const parsed = validateRequest(libraryMovieFileRequestSchema, request.query ?? {});

		const clientResult = await getClientForInstance(app, request, parsed.instanceId);
		if (!clientResult.success) {
			return reply.status(clientResult.statusCode).send({
				error: clientResult.error,
			});
		}

		const { client, instance } = clientResult;
		const service = instance.service.toLowerCase() as LibraryService;

		if (service !== "radarr" || !isRadarrClient(client)) {
			return reply.status(400).send({
				error: "Movie file details are only available for Radarr instances",
			});
		}

		const movieId = Number(parsed.movieId);
		if (!Number.isFinite(movieId)) {
			return reply.status(400).send({
				error: "Invalid movie identifier",
			});
		}

		// Fetch both in parallel: the full movie (for quality profile + embedded movieFile)
		// and the standalone movieFile endpoint (may include custom format scores).
		// Use allSettled so a failure in one doesn't block the other.
		const [movieResult, filesResult] = await Promise.allSettled([
			client.movie.getById(movieId),
			client.movieFile.getByMovie(movieId),
		]);

		// If both requests failed, the Radarr instance is likely unreachable
		if (movieResult.status === "rejected" && filesResult.status === "rejected") {
			request.log.warn(
				{ movieErr: movieResult.reason, filesErr: filesResult.reason },
				`Failed to fetch movie file details from Radarr for movie ${movieId}`,
			);
			return reply.status(502).send({
				error: "Unable to fetch movie file details from Radarr instance",
			});
		}

		const movieRaw = (movieResult.status === "fulfilled" ? movieResult.value : null) as Record<
			string,
			unknown
		> | null;
		const embeddedFile = movieRaw?.movieFile as Record<string, unknown> | undefined;
		const standaloneFile = (
			filesResult.status === "fulfilled" ? filesResult.value[0] : null
		) as Record<string, unknown> | null;

		// Prefer the source that has custom formats; fall back to whichever is available
		const bestRawFile = standaloneFile?.customFormats
			? standaloneFile
			: embeddedFile?.customFormats
				? embeddedFile
				: (standaloneFile ?? embeddedFile);

		const movieFile = bestRawFile ? buildMovieFile(bestRawFile) : null;

		// Extract quality profile name from the movie response
		const qualityProfile = movieRaw?.qualityProfile as Record<string, unknown> | undefined;
		const qualityProfileName = qualityProfile?.name as string | undefined;

		return libraryMovieFileResponseSchema.parse({
			movieFile: movieFile ?? null,
			qualityProfileName,
		});
	});

	/**
	 * GET /library/albums
	 * Fetches albums for a specific artist from a Lidarr instance
	 * Note: Albums are NOT cached - fetched directly from ARR
	 */
	app.get("/library/albums", async (request, reply) => {
		const parsed = validateRequest(libraryAlbumsRequestSchema, request.query ?? {});

		const clientResult = await getClientForInstance(app, request, parsed.instanceId);
		if (!clientResult.success) {
			return reply.status(clientResult.statusCode).send({
				error: clientResult.error,
			});
		}

		const { client, instance } = clientResult;
		const service = instance.service.toLowerCase() as LibraryService;

		if (service !== "lidarr" || !isLidarrClient(client)) {
			return reply.status(400).send({
				error: "Albums are only available for Lidarr instances",
			});
		}

		const artistId = Number(parsed.artistId);
		if (!Number.isFinite(artistId)) {
			return reply.status(400).send({
				error: "Invalid artist identifier",
			});
		}

		// Lidarr album endpoint: /api/v1/album?artistId=X
		const rawAlbums = await client.album.getAll({ artistId });

		const albums: LibraryAlbum[] = rawAlbums.map((raw) =>
			normalizeAlbum(raw as Record<string, unknown>, artistId, instance.baseUrl),
		);

		return libraryAlbumsResponseSchema.parse({ albums });
	});

	/**
	 * GET /library/books
	 * Fetches books for a specific author from a Readarr instance
	 * Note: Books are NOT cached - fetched directly from ARR
	 */
	app.get("/library/books", async (request, reply) => {
		const parsed = validateRequest(libraryBooksRequestSchema, request.query ?? {});

		const clientResult = await getClientForInstance(app, request, parsed.instanceId);
		if (!clientResult.success) {
			return reply.status(clientResult.statusCode).send({
				error: clientResult.error,
			});
		}

		const { client, instance } = clientResult;
		const service = instance.service.toLowerCase() as LibraryService;

		if (service !== "readarr" || !isReadarrClient(client)) {
			return reply.status(400).send({
				error: "Books are only available for Readarr instances",
			});
		}

		const authorId = Number(parsed.authorId);
		if (!Number.isFinite(authorId)) {
			return reply.status(400).send({
				error: "Invalid author identifier",
			});
		}

		// Readarr book endpoint: /api/v1/book?authorId=X
		const rawBooks = await client.book.getAll({ authorId });

		const books: LibraryBook[] = rawBooks.map((raw) =>
			normalizeBook(raw as Record<string, unknown>, authorId, instance.baseUrl),
		);

		return libraryBooksResponseSchema.parse({ books });
	});

	/**
	 * GET /library/tracks
	 * Fetches tracks for a specific album from a Lidarr instance
	 * Note: Tracks are NOT cached - fetched directly from ARR
	 */
	app.get("/library/tracks", async (request, reply) => {
		const parsed = validateRequest(libraryTracksRequestSchema, request.query ?? {});

		const clientResult = await getClientForInstance(app, request, parsed.instanceId);
		if (!clientResult.success) {
			return reply.status(clientResult.statusCode).send({
				error: clientResult.error,
			});
		}

		const { client, instance } = clientResult;
		const service = instance.service.toLowerCase() as LibraryService;

		if (service !== "lidarr" || !isLidarrClient(client)) {
			return reply.status(400).send({
				error: "Tracks are only available for Lidarr instances",
			});
		}

		const albumId = Number(parsed.albumId);
		if (!Number.isFinite(albumId)) {
			return reply.status(400).send({
				error: "Invalid album identifier",
			});
		}

		// Lidarr track endpoint: /api/v1/track?albumId=X
		const rawTracks = await client.track.getAll({ albumId });

		const tracks: LibraryTrack[] = rawTracks.map((raw) =>
			normalizeTrack(raw as Record<string, unknown>, albumId),
		);

		return libraryTracksResponseSchema.parse({ tracks });
	});

	done();
};
