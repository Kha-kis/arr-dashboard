import { z } from "zod";
import { providerObservationStatusSchema } from "./provider-observation";

const queueStatusMessageSchema = z.object({
	title: z.string().optional(),
	messages: z.array(z.string()).optional(),
});

const queueActionCapabilitiesSchema = z.object({
	canRetry: z.boolean().optional(),
	canManualImport: z.boolean().optional(),
	canRemove: z.boolean().optional(),
	canChangeCategory: z.boolean().optional(),
	recommendedAction: z.enum(["retry", "manualImport", "delete"]).optional(),
	manualImportReason: z.string().optional(),
	retryReason: z.string().optional(),
});

const queueSeriesSummarySchema = z.object({
	id: z.number().optional(),
	title: z.string().optional(),
});

const queueMovieSummarySchema = z.object({
	id: z.number().optional(),
	title: z.string().optional(),
});

const queueArtistSummarySchema = z.object({
	id: z.number().optional(),
	name: z.string().optional(),
});

const queueAlbumSummarySchema = z.object({
	id: z.number().optional(),
	title: z.string().optional(),
});

const queueAuthorSummarySchema = z.object({
	id: z.number().optional(),
	name: z.string().optional(),
});

const queueBookSummarySchema = z.object({
	id: z.number().optional(),
	title: z.string().optional(),
});

export type QueueStatusMessage = z.infer<typeof queueStatusMessageSchema>;
export type QueueSeriesSummary = z.infer<typeof queueSeriesSummarySchema>;
export type QueueMovieSummary = z.infer<typeof queueMovieSummarySchema>;
export type QueueArtistSummary = z.infer<typeof queueArtistSummarySchema>;
export type QueueAlbumSummary = z.infer<typeof queueAlbumSummarySchema>;
export type QueueAuthorSummary = z.infer<typeof queueAuthorSummarySchema>;
export type QueueBookSummary = z.infer<typeof queueBookSummarySchema>;
export type QueueActionCapabilities = z.infer<typeof queueActionCapabilitiesSchema>;

export const queueItemSchema = z.object({
	id: z.union([z.string(), z.number()]),
	queueItemId: z.union([z.string(), z.number()]).optional(),
	downloadId: z.string().optional(),
	title: z.string().optional(),
	// Sonarr fields
	seriesId: z.number().optional(),
	seriesSlug: z.string().optional(),
	episodeId: z.number().optional(),
	series: queueSeriesSummarySchema.optional(),
	// Radarr fields
	movieId: z.number().optional(),
	movieSlug: z.string().optional(),
	movie: queueMovieSummarySchema.optional(),
	// Lidarr fields
	artistId: z.number().optional(),
	albumId: z.number().optional(),
	artist: queueArtistSummarySchema.optional(),
	album: queueAlbumSummarySchema.optional(),
	// Readarr fields
	authorId: z.number().optional(),
	bookId: z.number().optional(),
	author: queueAuthorSummarySchema.optional(),
	book: queueBookSummarySchema.optional(),
	// Common fields
	customFormatScore: z.int32().optional(),
	size: z.number().optional(),
	sizeleft: z.number().optional(),
	status: z.string().optional(),
	protocol: z.string().optional(),
	downloadProtocol: z.string().optional(),
	indexer: z.string().optional(),
	downloadClient: z.string().optional(),
	trackedDownloadState: z.string().optional(),
	trackedDownloadStatus: z.string().optional(),
	statusMessages: z.array(queueStatusMessageSchema).optional(),
	errorMessage: z.string().optional(),
	instanceId: z.string(),
	instanceName: z.string(),
	service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
	actions: queueActionCapabilitiesSchema.optional(),
});

export type QueueItem = z.infer<typeof queueItemSchema>;

export const multiInstanceQueueResponseSchema = z.object({
	instances: z.array(
		z.object({
			instanceId: z.string(),
			instanceName: z.string(),
			service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
			// This GET observation only; absence on a legacy response is unknown.
			success: z.boolean().optional(),
			data: z.array(queueItemSchema),
		}),
	),
	aggregated: z.array(queueItemSchema),
	totalCount: z.number(),
});

export type MultiInstanceQueueResponse = z.infer<typeof multiInstanceQueueResponseSchema>;

export const queueActionRequestSchema = z.object({
	instanceId: z.string(),
	service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
	itemId: z.union([z.string(), z.number()]),
	action: z.enum(["retry", "delete", "manualImport"]),
	removeFromClient: z.boolean().default(true),
	blocklist: z.boolean().default(false),
	changeCategory: z.boolean().default(false),
	downloadId: z.string().optional(),
	search: z.boolean().default(false),
	searchPayload: z
		.object({
			seriesId: z.number().optional(),
			episodeIds: z.array(z.number()).optional(),
			movieId: z.number().optional(),
			artistId: z.number().optional(),
			albumId: z.number().optional(),
			authorId: z.number().optional(),
			bookId: z.number().optional(),
		})
		.optional(),
});

export type QueueActionRequest = z.infer<typeof queueActionRequestSchema>;

/** Search submission is independent of the already acknowledged removal. */
export const queueSearchOutcomeSchema = z.object({
	removal: z.literal("completed"),
	search: z.enum(["submitted", "unconfirmed"]),
});
export type QueueSearchOutcome = z.infer<typeof queueSearchOutcomeSchema>;

export const queueBulkActionRequestSchema = z.object({
	instanceId: z.string(),
	service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
	ids: z.array(z.union([z.string(), z.number()])).min(1),
	action: z.enum(["retry", "delete", "manualImport"]),
	removeFromClient: z.boolean().default(true),
	blocklist: z.boolean().default(false),
	changeCategory: z.boolean().default(false),
	search: z.boolean().default(false),
});

export type QueueBulkActionRequest = z.infer<typeof queueBulkActionRequestSchema>;

export const historyItemSchema = z.object({
	id: z.union([z.string(), z.number()]),
	downloadId: z.string().optional(),
	title: z.string().optional(),
	size: z.number().optional(),
	quality: z.unknown().optional(),
	status: z.string().optional(),
	downloadClient: z.string().optional(),
	indexer: z.string().optional(),
	protocol: z.string().optional(),
	date: z.string().optional(),
	reason: z.string().optional(),
	eventType: z.string().optional(),
	sourceTitle: z.string().optional(),
	// Sonarr fields
	seriesId: z.number().optional(),
	seriesSlug: z.string().optional(),
	episodeId: z.number().optional(),
	// Radarr fields
	movieId: z.number().optional(),
	movieSlug: z.string().optional(),
	// Lidarr fields
	artistId: z.number().optional(),
	albumId: z.number().optional(),
	trackId: z.number().optional(),
	// Readarr fields
	authorId: z.number().optional(),
	bookId: z.number().optional(),
	data: z.unknown().optional(),
	customFormats: z.array(z.object({ id: z.number(), name: z.string() })).optional(),
	customFormatScore: z.number().optional(),
	instanceId: z.string(),
	instanceName: z.string(),
	service: z.enum(["sonarr", "radarr", "prowlarr", "lidarr", "readarr"]),
});

export type HistoryItem = z.infer<typeof historyItemSchema>;

export const multiInstanceHistoryResponseSchema = z.object({
	instances: z.array(
		z.object({
			instanceId: z.string(),
			instanceName: z.string(),
			service: z.enum(["sonarr", "radarr", "prowlarr", "lidarr", "readarr"]),
			data: z.array(historyItemSchema),
			totalRecords: z.number().optional(),
		}),
	),
	aggregated: z.array(historyItemSchema),
	totalCount: z.number(),
});

export type MultiInstanceHistoryResponse = z.infer<typeof multiInstanceHistoryResponseSchema>;

/** Bounds shared by the durable History v2 payload and its API normalizer. */
export const HISTORY_NORMALIZED_JSON_MAX_BYTES = 8 * 1024;
export const HISTORY_SEARCH_TEXT_MAX_LENGTH = 2_048;
export const HISTORY_PAGE_MAX_ITEMS = 100;
export const HISTORY_EVENT_TYPE_MAX_LENGTH = 128;
export const HISTORY_DISPLAY_TEXT_MAX_LENGTH = 512;
export const HISTORY_IDENTIFIER_TEXT_MAX_LENGTH = 256;
export const HISTORY_CUSTOM_FORMAT_MAX_COUNT = 32;
export const HISTORY_SOURCE_MAX_COUNT = 1_000;
export const HISTORY_CURSOR_MAX_LENGTH = 4_096;

const historyServices = ["sonarr", "radarr", "prowlarr", "lidarr", "readarr"] as const;

export const historyServiceSchema = z.enum(historyServices);
export type HistoryService = z.infer<typeof historyServiceSchema>;

const safeNonnegativeIntegerSchema = z.number().int().nonnegative().refine(Number.isSafeInteger);
const safeFiniteNonnegativeNumberSchema = z.number().finite().nonnegative();
const safeText = (max: number) =>
	z
		.string()
		.min(1)
		.max(max)
		.refine((value) => value === value.trim())
		.refine(
			(value) =>
				![...value].some(
					(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
				),
		)
		.refine(
			(value) => !/(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|\b(?:data|mailto|magnet):)/i.test(value),
		);
const safeIdentifierText = safeText(HISTORY_IDENTIFIER_TEXT_MAX_LENGTH);
const safeDisplayText = safeText(HISTORY_DISPLAY_TEXT_MAX_LENGTH);
const historyInstanceLabelSchema = z
	.string()
	.min(1)
	.max(HISTORY_DISPLAY_TEXT_MAX_LENGTH)
	.refine((value) => value === value.trim())
	.refine(
		(value) =>
			![...value].some(
				(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
			),
	);
const canonicalHistoryEventAtSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
	.refine((value) => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value);
const canonicalHistoryEventTypeSchema = z
	.string()
	.min(1)
	.max(HISTORY_EVENT_TYPE_MAX_LENGTH)
	.refine((value) => value === value.trim() && value === value.toLowerCase())
	.refine(
		(value) =>
			![...value].some(
				(character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
			),
	)
	.refine((value) => !/(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|\b(?:data|mailto|magnet):)/i.test(value));

const historyCustomFormatSchema = z
	.object({
		id: safeNonnegativeIntegerSchema,
		name: safeDisplayText,
	})
	.strict();

const historyPayloadCommonShape = {
	version: z.literal(1),
	providerEventId: safeNonnegativeIntegerSchema,
	eventAt: canonicalHistoryEventAtSchema,
	eventType: canonicalHistoryEventTypeSchema,
	downloadId: safeIdentifierText.optional(),
	title: safeDisplayText.optional(),
	sourceTitle: safeDisplayText.optional(),
	size: safeFiniteNonnegativeNumberSchema.optional(),
	qualityName: safeDisplayText.optional(),
	customFormats: z.array(historyCustomFormatSchema).max(HISTORY_CUSTOM_FORMAT_MAX_COUNT).optional(),
	customFormatScore: z.number().finite().int().refine(Number.isSafeInteger).optional(),
	downloadClient: safeDisplayText.optional(),
	indexer: safeDisplayText.optional(),
	protocol: safeDisplayText.optional(),
};

const historyPayloadBranch = <const T extends HistoryService, const S extends z.ZodRawShape>(
	service: T,
	serviceFields: S,
) =>
	z
		.object({ ...historyPayloadCommonShape, service: z.literal(service), ...serviceFields })
		.strict();

export const historyNormalizedPayloadV1Schema = z.discriminatedUnion("service", [
	historyPayloadBranch("sonarr", {
		seriesId: safeNonnegativeIntegerSchema.optional(),
		seriesSlug: safeIdentifierText.optional(),
		episodeId: safeNonnegativeIntegerSchema.optional(),
	}),
	historyPayloadBranch("radarr", {
		movieId: safeNonnegativeIntegerSchema.optional(),
		movieSlug: safeIdentifierText.optional(),
	}),
	historyPayloadBranch("prowlarr", {
		indexerId: safeNonnegativeIntegerSchema.optional(),
	}),
	historyPayloadBranch("lidarr", {
		artistId: safeNonnegativeIntegerSchema.optional(),
		albumId: safeNonnegativeIntegerSchema.optional(),
		trackId: safeNonnegativeIntegerSchema.optional(),
	}),
	historyPayloadBranch("readarr", {
		authorId: safeNonnegativeIntegerSchema.optional(),
		bookId: safeNonnegativeIntegerSchema.optional(),
	}),
]);
export type HistoryNormalizedPayloadV1 = z.infer<typeof historyNormalizedPayloadV1Schema>;

const historyItemCommonShape = {
	id: safeIdentifierText,
	instanceId: safeIdentifierText,
	instanceName: historyInstanceLabelSchema,
	providerEventId: safeNonnegativeIntegerSchema,
	eventAt: canonicalHistoryEventAtSchema,
	eventType: canonicalHistoryEventTypeSchema,
	downloadId: safeIdentifierText.optional(),
	title: safeDisplayText.optional(),
	sourceTitle: safeDisplayText.optional(),
	size: safeFiniteNonnegativeNumberSchema.optional(),
	qualityName: safeDisplayText.optional(),
	customFormats: z.array(historyCustomFormatSchema).max(HISTORY_CUSTOM_FORMAT_MAX_COUNT).optional(),
	customFormatScore: z.number().finite().int().refine(Number.isSafeInteger).optional(),
	downloadClient: safeDisplayText.optional(),
	indexer: safeDisplayText.optional(),
	protocol: safeDisplayText.optional(),
};

export const historyItemV2Schema = z.discriminatedUnion("service", [
	z
		.object({
			...historyItemCommonShape,
			service: z.literal("sonarr"),
			seriesId: safeNonnegativeIntegerSchema.optional(),
			seriesSlug: safeIdentifierText.optional(),
			episodeId: safeNonnegativeIntegerSchema.optional(),
		})
		.strict(),
	z
		.object({
			...historyItemCommonShape,
			service: z.literal("radarr"),
			movieId: safeNonnegativeIntegerSchema.optional(),
			movieSlug: safeIdentifierText.optional(),
		})
		.strict(),
	z
		.object({
			...historyItemCommonShape,
			service: z.literal("prowlarr"),
			indexerId: safeNonnegativeIntegerSchema.optional(),
		})
		.strict(),
	z
		.object({
			...historyItemCommonShape,
			service: z.literal("lidarr"),
			artistId: safeNonnegativeIntegerSchema.optional(),
			albumId: safeNonnegativeIntegerSchema.optional(),
			trackId: safeNonnegativeIntegerSchema.optional(),
		})
		.strict(),
	z
		.object({
			...historyItemCommonShape,
			service: z.literal("readarr"),
			authorId: safeNonnegativeIntegerSchema.optional(),
			bookId: safeNonnegativeIntegerSchema.optional(),
		})
		.strict(),
]);
export type HistoryItemV2 = z.infer<typeof historyItemV2Schema>;

const positiveObservationStatusSchema = providerObservationStatusSchema
	.strict()
	.refine(({ availability, evidence }) =>
		availability === "unavailable"
			? evidence === "unknown"
			: availability !== "current" && evidence === "positive-only",
	);

export const historySourceV2Schema = z
	.object({
		instanceId: safeIdentifierText,
		instanceName: historyInstanceLabelSchema,
		service: historyServiceSchema,
		providerStatus: positiveObservationStatusSchema,
		retainedObservationCount: safeNonnegativeIntegerSchema,
		providerTotal: safeNonnegativeIntegerSchema.nullable().optional(),
	})
	.strict()
	.refine(
		({ providerTotal, providerStatus }) =>
			providerTotal == null ||
			(providerStatus.availability !== "unavailable" && providerStatus.observedAt !== null),
	);
export type HistorySourceV2 = z.infer<typeof historySourceV2Schema>;

export const historyPageInfoV2Schema = z
	.object({
		nextCursor: z.string().min(1).max(HISTORY_CURSOR_MAX_LENGTH).nullable(),
		hasNextPage: z.boolean(),
		matchingObservedCount: safeNonnegativeIntegerSchema,
	})
	.strict()
	.refine(({ nextCursor, hasNextPage }) => hasNextPage === Boolean(nextCursor));
export type HistoryPageInfoV2 = z.infer<typeof historyPageInfoV2Schema>;

export const historyResponseV2Schema = z
	.object({
		version: z.literal(2),
		items: z.array(historyItemV2Schema).max(HISTORY_PAGE_MAX_ITEMS),
		sources: z.array(historySourceV2Schema).max(HISTORY_SOURCE_MAX_COUNT),
		pageInfo: historyPageInfoV2Schema,
	})
	.strict();
export type HistoryResponseV2 = z.infer<typeof historyResponseV2Schema>;

export const releaseOccurrenceSchema = z
	.object({
		kind: z.enum(["cinema", "digital", "physical", "generic"]),
		day: z
			.string()
			.regex(/^\d{4}-\d{2}-\d{2}$/)
			.refine(isValidCalendarDate),
	})
	.strict();
export type ReleaseOccurrence = z.infer<typeof releaseOccurrenceSchema>;

export const calendarItemSchema = z.object({
	id: z.union([z.string(), z.number()]),
	title: z.string().optional(),
	service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
	type: z.enum(["episode", "movie", "album", "book"]),
	// Sonarr fields
	seriesTitle: z.string().optional(),
	episodeTitle: z.string().optional(),
	seriesId: z.number().optional(),
	seriesSlug: z.string().optional(),
	episodeId: z.number().optional(),
	seasonNumber: z.number().optional(),
	episodeNumber: z.number().optional(),
	seriesStatus: z.string().optional(),
	// Radarr fields
	movieTitle: z.string().optional(),
	movieId: z.number().optional(),
	movieSlug: z.string().optional(),
	// Radarr movies keep one legacy item and optionally expose typed dates on it.
	releaseOccurrences: z
		.array(releaseOccurrenceSchema)
		.max(3)
		.refine(
			(occurrences) => new Set(occurrences.map(({ kind }) => kind)).size === occurrences.length,
		)
		.optional(),
	// Lidarr fields
	artistName: z.string().optional(),
	albumTitle: z.string().optional(),
	artistId: z.number().optional(),
	albumId: z.number().optional(),
	releaseDate: z.string().optional(),
	albumType: z.string().optional(),
	// Readarr fields
	authorName: z.string().optional(),
	bookTitle: z.string().optional(),
	authorId: z.number().optional(),
	bookId: z.number().optional(),
	// Common external IDs
	tmdbId: z.number().optional(),
	imdbId: z.string().optional(),
	musicBrainzId: z.string().optional(),
	goodreadsId: z.string().optional(),
	// Common fields
	status: z.string().optional(),
	airDate: z.string().optional(),
	airDateUtc: z.string().optional(),
	runtime: z.number().optional(),
	network: z.string().optional(),
	studio: z.string().optional(),
	label: z.string().optional(), // Record label for Lidarr
	publisher: z.string().optional(), // Publisher for Readarr
	overview: z.string().optional(),
	genres: z.array(z.string()).optional(),
	monitored: z.boolean().optional(),
	hasFile: z.boolean().optional(),
	posterUrl: z.string().optional(),
	instanceId: z.string(),
	instanceName: z.string(),
});

export type CalendarItem = z.infer<typeof calendarItemSchema>;

/** Validate the literal Gregorian date before parsing timestamps (which can roll dates over). */
export function isValidCalendarDate(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value);
	if (!match) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return (
		year > 0 &&
		month >= 1 &&
		month <= 12 &&
		day >= 1 &&
		day <= days[month - 1]! &&
		Number.isFinite(Date.parse(value))
	);
}

export const scheduledCalendarItemSchema = calendarItemSchema
	.extend({
		id: z.union([
			z.string().trim().min(1),
			z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
		]),
		airDate: z.string().refine(isValidCalendarDate).optional(),
		airDateUtc: z.string().refine(isValidCalendarDate).optional(),
		releaseDate: z.string().refine(isValidCalendarDate).optional(),
	})
	.refine((item) => Boolean(item.airDateUtc ?? item.airDate ?? item.releaseDate), {
		message: "Calendar schedule is required",
	});

export const calendarSourceAvailabilitySchema = z.enum(["available", "partial", "unavailable"]);
export const calendarAvailabilitySchema = z.enum([
	"not-configured",
	"available",
	"partial",
	"unavailable",
]);
export type CalendarAvailability = z.infer<typeof calendarAvailabilitySchema>;
export type CalendarSourceAvailability = z.infer<typeof calendarSourceAvailabilitySchema>;

export const getCalendarAvailability = (
	sources: ReadonlyArray<{ availability: CalendarSourceAvailability }>,
): CalendarAvailability => {
	if (sources.length === 0) return "not-configured";
	if (sources.every((source) => source.availability === "available")) return "available";
	if (sources.every((source) => source.availability === "unavailable")) return "unavailable";
	return "partial";
};

const calendarInstanceSchema = z
	.object({
		instanceId: z.string(),
		instanceName: z.string(),
		service: z.enum(["sonarr", "radarr", "lidarr", "readarr"]),
		data: z.array(scheduledCalendarItemSchema),
		availability: calendarSourceAvailabilitySchema,
		reason: z.enum(["provider-unavailable", "invalid-response", "invalid-items"]).nullable(),
		rejectedItemCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	})
	.refine(
		(source) => {
			if (
				source.data.some(
					(item) =>
						item.instanceId !== source.instanceId ||
						item.instanceName !== source.instanceName ||
						item.service !== source.service,
				)
			)
				return false;
			if (source.availability === "available")
				return source.reason === null && source.rejectedItemCount === 0;
			if (source.availability === "partial")
				return (
					source.data.length > 0 &&
					source.reason === "invalid-items" &&
					source.rejectedItemCount > 0
				);
			return (
				source.data.length === 0 &&
				(source.reason === "invalid-items"
					? source.rejectedItemCount > 0
					: source.reason !== null && source.rejectedItemCount === 0)
			);
		},
		{ message: "Calendar source evidence is inconsistent" },
	);

export const multiInstanceCalendarResponseSchema = z
	.object({
		instances: z.array(calendarInstanceSchema),
		aggregated: z.array(scheduledCalendarItemSchema),
		totalCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
		availability: calendarAvailabilitySchema,
	})
	.refine(
		(response) => {
			if (
				response.availability !== getCalendarAvailability(response.instances) ||
				response.totalCount !== response.aggregated.length
			)
				return false;
			if (
				new Set(response.instances.map((source) => source.instanceId)).size !==
				response.instances.length
			)
				return false;
			const published = response.instances.flatMap((source) => source.data);
			if (published.length !== response.totalCount) return false;
			// Compare parsed rows as a multiset: order may differ, identities and evidence may not.
			const remaining = new Map<string, number>();
			for (const item of published) {
				const key = JSON.stringify(item);
				remaining.set(key, (remaining.get(key) ?? 0) + 1);
			}
			for (const item of response.aggregated) {
				const key = JSON.stringify(item);
				const count = remaining.get(key) ?? 0;
				if (count === 0) return false;
				remaining.set(key, count - 1);
			}
			return true;
		},
		{ message: "Calendar aggregate evidence is inconsistent" },
	);

export type MultiInstanceCalendarResponse = z.infer<typeof multiInstanceCalendarResponseSchema>;

export const qualityBreakdownSchema = z.record(z.string(), z.number());

export type QualityBreakdown = z.infer<typeof qualityBreakdownSchema>;

export const healthIssueSchema = z.object({
	type: z.enum(["error", "warning"]),
	message: z.string(),
	source: z.string().optional(),
	wikiUrl: z.string().optional(),
	instanceId: z.string(),
	instanceName: z.string(),
	instanceBaseUrl: z.string(),
	instanceExternalUrl: z.string().optional(),
	service: z.enum(["sonarr", "radarr", "prowlarr", "lidarr", "readarr"]),
});

export type HealthIssue = z.infer<typeof healthIssueSchema>;

export const tagBreakdownSchema = z.record(z.string(), z.number());

export type TagBreakdown = z.infer<typeof tagBreakdownSchema>;

/**
 * A single mount/disk as reported by an *arr instance's diskspace endpoint.
 * Carried per-instance so the combined disk total can de-duplicate disks that
 * multiple instances report (e.g. several services bind-mounted to one array).
 *
 * `path` is carried so the #495 root-folder filter can decide which disks
 * hold media. It IS sensitive (raw filesystem layout) — the frontend must
 * pass it through `useIncognitoMode()` anonymization before rendering, the
 * same way it does for instance names and titles. The server ships unredacted
 * data; the UI gates display.
 */
export const diskMountSchema = z.object({
	path: z.string().optional(),
	totalSpace: z.number().optional(),
	freeSpace: z.number().optional(),
});

export type DiskMount = z.infer<typeof diskMountSchema>;

/**
 * Why a disk did or didn't make it into the combined rollup (issue #495).
 *
 *   - `"media"`                    — included; holds at least one *arr root folder
 *   - `"no-matching-root-folder"`  — excluded; no root folder lives on this disk
 *   - `"deduplicated"`             — excluded; another contributor already counted
 *                                    this disk (storage-group or fingerprint match)
 */
export const diskFilterReasonSchema = z.enum(["media", "no-matching-root-folder", "deduplicated"]);

export type DiskFilterReason = z.infer<typeof diskFilterReasonSchema>;

/**
 * Per-disk row used by the "Show all disks" breakdown UI. Mirrors the backend
 * `DiskBreakdownEntry` produced by `combineDiskStats`. `path` carries the same
 * sensitivity caveat as `diskMountSchema` — anonymize on the frontend.
 */
export const diskBreakdownEntrySchema = z.object({
	path: z.string().optional(),
	totalSpace: z.number(),
	freeSpace: z.number(),
	includedInRollup: z.boolean(),
	reason: diskFilterReasonSchema,
	instanceName: z.string().optional(),
});

export type DiskBreakdownEntry = z.infer<typeof diskBreakdownEntrySchema>;

export const sonarrStatisticsSchema = z.object({
	totalSeries: z.number(),
	monitoredSeries: z.number(),
	continuingSeries: z.number().optional(),
	endedSeries: z.number().optional(),
	totalEpisodes: z.number(),
	episodeFileCount: z.number(),
	downloadedEpisodes: z.number(),
	missingEpisodes: z.number(),
	downloadedPercentage: z.number(),
	cutoffUnmetCount: z.number().optional(),
	qualityBreakdown: qualityBreakdownSchema.optional(),
	tagBreakdown: tagBreakdownSchema.optional(),
	recentlyAdded7Days: z.number().optional(),
	recentlyAdded30Days: z.number().optional(),
	averageEpisodeSize: z.number().optional(),
	diskTotal: z.number().optional(),
	diskFree: z.number().optional(),
	diskUsed: z.number().optional(),
	diskUsagePercent: z.number().optional(),
	diskEntries: z.array(diskMountSchema).optional(),
	/**
	 * Configured *arr root folder paths (#495). Used by the dashboard's
	 * combined-disk rollup to filter out non-media disks (container `/`,
	 * config volumes, etc.). Sensitive — frontend renders under incognito
	 * anonymization.
	 */
	rootFolderPaths: z.array(z.string()).optional(),
	healthIssues: z.number().optional(),
	healthIssuesList: z.array(healthIssueSchema).optional(),
});

export type SonarrStatistics = z.infer<typeof sonarrStatisticsSchema>;

export const radarrStatisticsSchema = z.object({
	totalMovies: z.number(),
	monitoredMovies: z.number(),
	downloadedMovies: z.number(),
	missingMovies: z.number(),
	downloadedPercentage: z.number(),
	cutoffUnmetCount: z.number().optional(),
	qualityBreakdown: qualityBreakdownSchema.optional(),
	tagBreakdown: tagBreakdownSchema.optional(),
	recentlyAdded7Days: z.number().optional(),
	recentlyAdded30Days: z.number().optional(),
	totalRuntime: z.number().optional(),
	averageMovieSize: z.number().optional(),
	diskTotal: z.number().optional(),
	diskFree: z.number().optional(),
	diskUsed: z.number().optional(),
	diskUsagePercent: z.number().optional(),
	diskEntries: z.array(diskMountSchema).optional(),
	/**
	 * Configured *arr root folder paths (#495). Used by the dashboard's
	 * combined-disk rollup to filter out non-media disks (container `/`,
	 * config volumes, etc.). Sensitive — frontend renders under incognito
	 * anonymization.
	 */
	rootFolderPaths: z.array(z.string()).optional(),
	healthIssues: z.number().optional(),
	healthIssuesList: z.array(healthIssueSchema).optional(),
});

export type RadarrStatistics = z.infer<typeof radarrStatisticsSchema>;

export const prowlarrIndexerStatSchema = z.object({
	name: z.string(),
	queries: z.number(),
	grabs: z.number(),
	successRate: z.number(),
});

export type ProwlarrIndexerStat = z.infer<typeof prowlarrIndexerStatSchema>;

export const prowlarrStatisticsSchema = z.object({
	totalIndexers: z.number(),
	activeIndexers: z.number(),
	pausedIndexers: z.number(),
	totalQueries: z.number(),
	totalGrabs: z.number(),
	successfulQueries: z.number().optional(),
	failedQueries: z.number().optional(),
	successfulGrabs: z.number().optional(),
	failedGrabs: z.number().optional(),
	grabRate: z.number().optional(),
	averageResponseTime: z.number().optional(),
	healthIssues: z.number().optional(),
	healthIssuesList: z.array(healthIssueSchema).optional(),
	indexers: z.array(prowlarrIndexerStatSchema),
});

export type ProwlarrStatistics = z.infer<typeof prowlarrStatisticsSchema>;

// Lidarr Statistics (Music)
export const lidarrStatisticsSchema = z.object({
	totalArtists: z.number(),
	monitoredArtists: z.number(),
	totalAlbums: z.number(),
	monitoredAlbums: z.number(),
	totalTracks: z.number(),
	downloadedTracks: z.number(),
	missingTracks: z.number(),
	downloadedPercentage: z.number(),
	cutoffUnmetCount: z.number().optional(),
	qualityBreakdown: qualityBreakdownSchema.optional(),
	tagBreakdown: tagBreakdownSchema.optional(),
	recentlyAdded7Days: z.number().optional(),
	recentlyAdded30Days: z.number().optional(),
	averageTrackSize: z.number().optional(),
	diskTotal: z.number().optional(),
	diskFree: z.number().optional(),
	diskUsed: z.number().optional(),
	diskUsagePercent: z.number().optional(),
	diskEntries: z.array(diskMountSchema).optional(),
	/**
	 * Configured *arr root folder paths (#495). Used by the dashboard's
	 * combined-disk rollup to filter out non-media disks (container `/`,
	 * config volumes, etc.). Sensitive — frontend renders under incognito
	 * anonymization.
	 */
	rootFolderPaths: z.array(z.string()).optional(),
	healthIssues: z.number().optional(),
	healthIssuesList: z.array(healthIssueSchema).optional(),
});

export type LidarrStatistics = z.infer<typeof lidarrStatisticsSchema>;

// Readarr Statistics (Books/Audiobooks)
export const readarrStatisticsSchema = z.object({
	totalAuthors: z.number(),
	monitoredAuthors: z.number(),
	totalBooks: z.number(),
	monitoredBooks: z.number(),
	downloadedBooks: z.number(),
	missingBooks: z.number(),
	downloadedPercentage: z.number(),
	cutoffUnmetCount: z.number().optional(),
	qualityBreakdown: qualityBreakdownSchema.optional(),
	tagBreakdown: tagBreakdownSchema.optional(),
	recentlyAdded7Days: z.number().optional(),
	recentlyAdded30Days: z.number().optional(),
	averageBookSize: z.number().optional(),
	diskTotal: z.number().optional(),
	diskFree: z.number().optional(),
	diskUsed: z.number().optional(),
	diskUsagePercent: z.number().optional(),
	diskEntries: z.array(diskMountSchema).optional(),
	/**
	 * Configured *arr root folder paths (#495). Used by the dashboard's
	 * combined-disk rollup to filter out non-media disks (container `/`,
	 * config volumes, etc.). Sensitive — frontend renders under incognito
	 * anonymization.
	 */
	rootFolderPaths: z.array(z.string()).optional(),
	healthIssues: z.number().optional(),
	healthIssuesList: z.array(healthIssueSchema).optional(),
});

export type ReadarrStatistics = z.infer<typeof readarrStatisticsSchema>;

/**
 * Combined disk statistics with proper cross-service deduplication.
 * When multiple services (Sonarr + Radarr) share the same storage group,
 * this field contains the correctly deduplicated totals.
 */
export const combinedDiskStatsSchema = z.object({
	diskTotal: z.number(),
	diskFree: z.number(),
	diskUsed: z.number(),
	diskUsagePercent: z.number(),
	/** Number of unique physical disks counted after de-duplication. */
	diskCount: z.number().optional(),
	/** Number of instances that contributed at least one unique disk. */
	instanceCount: z.number().optional(),
	/**
	 * Per-disk breakdown for the "Show all disks" UI (issue #495). Every
	 * disk observed across contributors appears here with its final
	 * include/exclude decision and reason. Defaults to `[]` for empty cases.
	 */
	disks: z.array(diskBreakdownEntrySchema).default([]),
});

export type CombinedDiskStats = z.infer<typeof combinedDiskStatsSchema>;

export const dashboardStatisticsResponseSchema = z.object({
	sonarr: z.object({
		instances: z.array(
			z.object({
				instanceId: z.string(),
				instanceName: z.string(),
				data: sonarrStatisticsSchema,
				/** When true, the fetch failed and data contains empty/fallback values */
				error: z.boolean().optional(),
			}),
		),
		aggregate: sonarrStatisticsSchema.optional(),
	}),
	radarr: z.object({
		instances: z.array(
			z.object({
				instanceId: z.string(),
				instanceName: z.string(),
				data: radarrStatisticsSchema,
				/** When true, the fetch failed and data contains empty/fallback values */
				error: z.boolean().optional(),
			}),
		),
		aggregate: radarrStatisticsSchema.optional(),
	}),
	prowlarr: z.object({
		instances: z.array(
			z.object({
				instanceId: z.string(),
				instanceName: z.string(),
				data: prowlarrStatisticsSchema,
				/** When true, the fetch failed and data contains empty/fallback values */
				error: z.boolean().optional(),
			}),
		),
		aggregate: prowlarrStatisticsSchema.optional(),
	}),
	lidarr: z.object({
		instances: z.array(
			z.object({
				instanceId: z.string(),
				instanceName: z.string(),
				data: lidarrStatisticsSchema,
				/** When true, the fetch failed and data contains empty/fallback values */
				error: z.boolean().optional(),
			}),
		),
		aggregate: lidarrStatisticsSchema.optional(),
	}),
	readarr: z.object({
		instances: z.array(
			z.object({
				instanceId: z.string(),
				instanceName: z.string(),
				data: readarrStatisticsSchema,
				/** When true, the fetch failed and data contains empty/fallback values */
				error: z.boolean().optional(),
			}),
		),
		aggregate: readarrStatisticsSchema.optional(),
	}),
	/**
	 * Combined disk statistics with proper cross-service storage group deduplication.
	 * Use this for displaying total disk usage across all services.
	 */
	combinedDisk: combinedDiskStatsSchema.optional(),
});

export type DashboardStatisticsResponse = z.infer<typeof dashboardStatisticsResponseSchema>;

export const dashboardStatisticsEnvelopeSchema = z.discriminatedUnion("availability", [
	z.object({
		availability: z.enum(["current", "partial", "last-known"]),
		observedAt: z.iso.datetime(),
		data: dashboardStatisticsResponseSchema,
	}),
	z.object({
		availability: z.enum(["collecting", "unavailable"]),
		observedAt: z.null(),
		data: z.null(),
	}),
]);

export type DashboardStatisticsEnvelope = z.infer<typeof dashboardStatisticsEnvelopeSchema>;
