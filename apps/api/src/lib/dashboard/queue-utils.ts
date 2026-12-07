import { type QueueActionCapabilities, type QueueItem, queueItemSchema } from "@arr/shared";
import type { LidarrClient, RadarrClient, ReadarrClient, SonarrClient } from "arr-sdk";
import { toNumber, toStringValue } from "../data/values.js";

/** Service types that support queue functionality */
export type QueueService = "sonarr" | "radarr" | "lidarr" | "readarr";

/**
 * Type alias for dynamic API responses. Uses `any` to allow flexible property access
 * while safety is enforced through helper functions (toStringValue, toNumber, etc.)
 */
// biome-ignore lint/suspicious/noExplicitAny: Runtime safety enforced via helper functions
type UnknownRecord = Record<string, any>;

/**
 * Keywords that indicate manual import is required
 */
const manualImportKeywords = [
	"manual import",
	"manual intervention",
	"requires manual",
	"manually import",
	"cannot be imported",
	"could not be imported",
	"no files were found",
	"no matching series",
	"not a valid",
	"stuck pending",
	"import pending",
];

/**
 * Keywords that indicate a retry action should be available
 */
const retryKeywords = [
	"retry",
	"failed",
	"failure",
	"timed out",
	"timeout",
	"temporarily unavailable",
	"unavailable",
	"disconnected",
	"unauthorized",
	"unauthorised",
	"forbidden",
	"stalled",
	"connection",
	"ioexception",
	"i/o",
];

/**
 * Converts a value to lowercase string
 */
const toLowerCase = (value: unknown): string => {
	if (typeof value === "string") {
		return value.trim().toLowerCase();
	}
	return "";
};

/**
 * Collects all status texts from a queue item including statusMessages, errorMessage, and error fields
 */
const collectStatusTexts = (item: unknown): string[] => {
	const anyItem = item as UnknownRecord;
	const results: string[] = [];
	if (Array.isArray(anyItem?.statusMessages)) {
		for (const entry of anyItem.statusMessages) {
			if (entry && typeof entry === "object") {
				if (typeof entry.title === "string" && entry.title.trim()) {
					results.push(entry.title.trim());
				}
				if (Array.isArray(entry.messages)) {
					for (const message of entry.messages) {
						if (typeof message === "string" && message.trim()) {
							results.push(message.trim());
						}
					}
				}
			}
		}
	}

	if (typeof anyItem?.errorMessage === "string" && anyItem.errorMessage.trim()) {
		results.push(anyItem.errorMessage.trim());
	}

	if (typeof anyItem?.error === "string" && anyItem.error.trim()) {
		results.push(anyItem.error.trim());
	}

	return results;
};

/**
 * Finds the first message that contains any of the specified keywords
 */
const pickMatchingMessage = (messages: string[], keywords: string[]): string | undefined => {
	for (const message of messages) {
		const lower = message.toLowerCase();
		if (keywords.some((keyword) => lower.includes(keyword))) {
			return message;
		}
	}
	return undefined;
};

/**
 * Derives the available actions for a queue item based on its status and error messages
 */
export const deriveQueueActions = (item: unknown): QueueActionCapabilities => {
	const anyItem = item as UnknownRecord;
	const status = toLowerCase(anyItem?.status);
	const trackedState = toLowerCase(anyItem?.trackedDownloadState);
	const trackedStatus = toLowerCase(anyItem?.trackedDownloadStatus);
	const messages = collectStatusTexts(item);
	const downloadId = toStringValue(
		anyItem?.downloadId ?? anyItem?.guid ?? anyItem?.sourceId ?? anyItem?.data?.downloadId,
	);
	const hasDownloadId = Boolean(downloadId);

	const manualImportReason = pickMatchingMessage(messages, manualImportKeywords);
	const retryReason = pickMatchingMessage(messages, retryKeywords);

	const isPendingState = trackedState.includes("pending");
	const appearsCompleted =
		status.includes("completed") || status.includes("downloadclientunavailable");

	// Check if the download is in import-related states
	const isImportState =
		trackedState.includes("importpending") ||
		trackedState.includes("importfailed") ||
		trackedState.includes("importblocked");

	// Check if there's a warning that typically indicates manual import is needed
	const hasImportWarning =
		trackedStatus.includes("warning") && (isPendingState || appearsCompleted || isImportState);

	const canManualImport = Boolean(
		hasDownloadId &&
			(manualImportReason ||
				isImportState ||
				hasImportWarning ||
				(isPendingState && appearsCompleted) ||
				(trackedStatus.includes("pending") && appearsCompleted)),
	);

	const canRetry = Boolean(
		retryReason ||
			trackedStatus.includes("error") ||
			trackedStatus.includes("warning") ||
			status.includes("failed") ||
			status.includes("stalled") ||
			status.includes("retry") ||
			status.includes("warning"),
	);

	const recommendedAction = canManualImport ? "manualImport" : canRetry ? "retry" : undefined;

	return {
		canRetry,
		canManualImport,
		canRemove: true,
		canChangeCategory: Boolean(toStringValue(anyItem?.downloadClient)),
		recommendedAction,
		manualImportReason,
		retryReason,
	};
};

/**
 * Parses a queue ID from string or number format
 */
export const parseQueueId = (value: string | number): number | null => {
	if (typeof value === "number") {
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!/^[0-9]+$/.test(trimmed)) {
			return null;
		}
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
};

/**
 * Extracts the display title from a queue item based on the service type
 */
const extractQueueItemTitle = (anyItem: UnknownRecord, service: QueueService): string => {
	// Try generic title first
	const genericTitle = toStringValue(anyItem.title);
	if (genericTitle) return genericTitle;

	// Service-specific fallbacks
	switch (service) {
		case "sonarr":
			return toStringValue(anyItem.series?.title) ?? "Untitled";
		case "radarr":
			return toStringValue(anyItem.movie?.title) ?? "Untitled";
		case "lidarr":
			return (
				toStringValue(anyItem.artist?.artistName) ??
				toStringValue(anyItem.album?.title) ??
				"Untitled"
			);
		case "readarr":
			return (
				toStringValue(anyItem.author?.authorName) ??
				toStringValue(anyItem.book?.title) ??
				"Untitled"
			);
		default:
			return "Untitled";
	}
};

/**
 * Normalizes a raw queue item from the ARR API into a consistent format
 * Supports Sonarr (series/episodes), Radarr (movies), Lidarr (artists/albums), and Readarr (authors/books)
 */
export const normalizeQueueItem = (
	item: unknown,
	service: QueueService,
): Omit<QueueItem, "instanceId" | "instanceName"> => {
	const anyItem = item as UnknownRecord;
	const rawId =
		anyItem.id ??
		anyItem.queueId ??
		anyItem.queueItemId ??
		anyItem.downloadId ??
		Math.random().toString(36);
	const id =
		typeof rawId === "number" || typeof rawId === "string" ? rawId : Math.random().toString(36);

	const downloadId = toStringValue(anyItem.downloadId ?? anyItem.guid ?? anyItem.sourceId);
	const title = extractQueueItemTitle(anyItem, service);

	const normalized: Omit<QueueItem, "instanceId" | "instanceName"> = {
		id,
		queueItemId: toStringValue(anyItem.queueItemId ?? anyItem.queueId ?? anyItem.id),
		downloadId,
		title,
		// Sonarr fields
		seriesId: toNumber(anyItem.seriesId ?? anyItem.series?.id),
		episodeId: toNumber(anyItem.episodeId ?? anyItem.episode?.id),
		series:
			anyItem.series && typeof anyItem.series === "object"
				? {
						id: toNumber(anyItem.series.id),
						title: toStringValue(anyItem.series.title) ?? undefined,
					}
				: undefined,
		// Radarr fields
		movieId: toNumber(anyItem.movieId ?? anyItem.movie?.id),
		movie:
			anyItem.movie && typeof anyItem.movie === "object"
				? {
						id: toNumber(anyItem.movie.id),
						title: toStringValue(anyItem.movie.title) ?? undefined,
					}
				: undefined,
		// Lidarr fields
		artistId: toNumber(anyItem.artistId ?? anyItem.artist?.id),
		albumId: toNumber(anyItem.albumId ?? anyItem.album?.id),
		artist:
			anyItem.artist && typeof anyItem.artist === "object"
				? {
						id: toNumber(anyItem.artist.id),
						name: toStringValue(anyItem.artist.artistName) ?? undefined,
					}
				: undefined,
		album:
			anyItem.album && typeof anyItem.album === "object"
				? {
						id: toNumber(anyItem.album.id),
						title: toStringValue(anyItem.album.title) ?? undefined,
					}
				: undefined,
		// Readarr fields
		authorId: toNumber(anyItem.authorId ?? anyItem.author?.id),
		bookId: toNumber(anyItem.bookId ?? anyItem.book?.id),
		author:
			anyItem.author && typeof anyItem.author === "object"
				? {
						id: toNumber(anyItem.author.id),
						name: toStringValue(anyItem.author.authorName) ?? undefined,
					}
				: undefined,
		book:
			anyItem.book && typeof anyItem.book === "object"
				? {
						id: toNumber(anyItem.book.id),
						title: toStringValue(anyItem.book.title) ?? undefined,
					}
				: undefined,
		// Common fields
		size: toNumber(anyItem.size ?? anyItem.sizebytes),
		sizeleft: toNumber(anyItem.sizeleft ?? anyItem.sizeLeft ?? anyItem.sizeRemaining),
		status: toStringValue(anyItem.status),
		protocol: toStringValue(anyItem.protocol ?? anyItem.downloadProtocol),
		downloadProtocol: toStringValue(anyItem.downloadProtocol ?? anyItem.protocol),
		indexer: toStringValue(anyItem.indexer ?? anyItem.data?.indexer ?? anyItem.data?.indexerName),
		downloadClient: toStringValue(
			anyItem.downloadClient ?? anyItem.downloadClientName ?? anyItem.data?.downloadClient,
		),
		trackedDownloadState: toStringValue(anyItem.trackedDownloadState),
		trackedDownloadStatus: toStringValue(anyItem.trackedDownloadStatus),
		statusMessages: Array.isArray(anyItem.statusMessages)
			? anyItem.statusMessages
					.map((entry: unknown) => {
						const anyEntry = entry as UnknownRecord;
						const title = toStringValue(anyEntry?.title ?? anyEntry?.type ?? anyEntry?.source);
						const messages: string[] = [];
						if (Array.isArray(anyEntry?.messages)) {
							for (const raw of anyEntry.messages) {
								const text = toStringValue(raw);
								if (text) {
									messages.push(text);
								}
							}
						}
						return {
							title,
							messages: messages.length > 0 ? messages : undefined,
						};
					})
					.filter((entry: unknown) => {
						const anyEntry = entry as UnknownRecord;
						return anyEntry.title || (anyEntry.messages && anyEntry.messages.length > 0);
					})
			: undefined,
		errorMessage: toStringValue(anyItem.errorMessage ?? anyItem.error),
		service,
	};

	if (service === "sonarr" || service === "radarr") {
		const score = queueItemSchema.shape.customFormatScore.safeParse(anyItem.customFormatScore);
		if (score.success && score.data !== undefined) {
			normalized.customFormatScore = score.data;
		}
	}

	normalized.actions = deriveQueueActions(item);

	return normalized;
};

/** Payload type for queue search operations across all services */
export type QueueSearchPayload = {
	// Sonarr
	seriesId?: number;
	episodeIds?: number[];
	// Radarr
	movieId?: number;
	// Lidarr
	artistId?: number;
	albumId?: number;
	// Readarr
	authorId?: number;
	bookId?: number;
};

/** Union type for all ARR clients that support queue operations */
export type QueueClient = SonarrClient | RadarrClient | LidarrClient | ReadarrClient;

/**
 * Triggers a search command using the arr-sdk client
 * Supports Sonarr, Radarr, Lidarr, and Readarr
 */
export type QueueSearchCommand =
	| { name: "EpisodeSearch"; episodeIds: number[] }
	| { name: "SeriesSearch"; seriesId: number }
	| { name: "MoviesSearch"; movieIds: number[] }
	| { name: "AlbumSearch"; albumIds: number[] }
	| { name: "ArtistSearch"; artistId: number }
	| { name: "BookSearch"; bookIds: number[] }
	| { name: "AuthorSearch"; authorId: number };

const usableSearchId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Pure preflight selects the exact command that execution will submit. */
export const selectQueueSearchCommand = (
	service: QueueService,
	payload?: QueueSearchPayload,
): QueueSearchCommand | null => {
	if (!payload) return null;
	if (service === "sonarr") {
		if (payload.episodeIds !== undefined) {
			if (!payload.episodeIds.length || !payload.episodeIds.every(usableSearchId)) return null;
			return { name: "EpisodeSearch", episodeIds: [...new Set(payload.episodeIds)] };
		}
		return usableSearchId(payload.seriesId)
			? { name: "SeriesSearch", seriesId: payload.seriesId }
			: null;
	}
	if (service === "radarr")
		return usableSearchId(payload.movieId)
			? { name: "MoviesSearch", movieIds: [payload.movieId] }
			: null;
	if (service === "lidarr") {
		if (payload.albumId !== undefined)
			return usableSearchId(payload.albumId)
				? { name: "AlbumSearch", albumIds: [payload.albumId] }
				: null;
		return usableSearchId(payload.artistId)
			? { name: "ArtistSearch", artistId: payload.artistId }
			: null;
	}
	if (payload.bookId !== undefined)
		return usableSearchId(payload.bookId)
			? { name: "BookSearch", bookIds: [payload.bookId] }
			: null;
	return usableSearchId(payload.authorId)
		? { name: "AuthorSearch", authorId: payload.authorId }
		: null;
};

export const triggerQueueSearchWithSdk = async (
	client: QueueClient,
	command: QueueSearchCommand,
) => {
	switch (command.name) {
		case "EpisodeSearch":
		case "SeriesSearch":
			return (client as SonarrClient).command.execute(command);
		case "MoviesSearch":
			return (client as RadarrClient).command.execute(command);
		case "AlbumSearch":
		case "ArtistSearch":
			return (client as LidarrClient).command.execute(command);
		case "BookSearch":
		case "AuthorSearch":
			return (client as ReadarrClient).command.execute(command);
	}
};
