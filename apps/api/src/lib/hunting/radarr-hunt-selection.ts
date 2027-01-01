import { readRadarrQueueTarget } from "arr-sdk/protocol";
import { z } from "zod";
import { checkFilterCondition, type ParsedFilters, passesFilters } from "./hunt-filters.js";

const WANTED_PAGE_SIZE = 500;
const QUEUE_PAGE_SIZE = 512;
const MAX_SYSTEM_BYTES = 64 * 1024;
const MAX_MOVIE_BYTES = 256 * 1024;
const MAX_WANTED_BYTES = 4 * 1024 * 1024;
const MAX_QUEUE_BYTES = 768 * 1024;
const ACTIVE_STATUSES = ["queued", "downloading", "paused", "delay"] as const;
const dayMs = 86_400_000;

// Version recognition buys only discovery. Every real offer still needs
// repeated Wanted, detail and complete queue evidence.
const statusSchema = z.object({
	appName: z.literal("Radarr"),
	version: z.string().refine((version) => {
		const parts = /^(6\.4|7\.[12])\.(0|[1-9]\d{0,9})\.([1-9]\d{0,9})$/.exec(version);
		return !!parts && Number(parts[2]) <= 2147483647 && Number(parts[3]) <= 2147483647;
	}),
});
export function readRadarrVersion(body: unknown) {
	return statusSchema.safeParse(body).data?.version;
}
const positiveId = z.number().int().min(1).max(2_147_483_647);
const nonnegativeInt = z.number().int().min(0).max(2_147_483_647);
const date = z.iso.datetime({ offset: true });
const movieStatuses = ["tba", "announced", "inCinemas", "released"] as const;
const status = z.enum(movieStatuses);
const movieSchema = z.object({
	id: positiveId,
	tmdbId: positiveId,
	monitored: z.boolean(),
	isAvailable: z.boolean(),
	minimumAvailability: status,
	status,
	qualityProfileId: positiveId,
	tags: z.array(positiveId).max(1024),
	year: z.number().int().min(0).max(9999),
	releaseDate: date,
	inCinemas: date.nullish(),
	physicalRelease: date.nullish(),
	digitalRelease: date.nullish(),
	hasFile: z.boolean(),
	movieFileId: nonnegativeInt,
	qualityCutoffNotMet: z.boolean().optional(),
	movieFile: z
		.object({
			id: positiveId,
			movieId: positiveId.optional(),
			qualityCutoffNotMet: z.boolean().optional(),
		})
		.nullish(),
});
// A complete Wanted page can include rows that cannot themselves be nominated.
const wantedMovieSchema = movieSchema.extend({
	status: z.enum([...movieStatuses, "deleted"]),
	releaseDate: date.nullish(),
});
const pageSchema = z.object({
	page: positiveId,
	pageSize: positiveId,
	totalRecords: nonnegativeInt,
	records: z.array(z.unknown()).max(QUEUE_PAGE_SIZE),
});
const activeRow = z.object({ status: z.enum(ACTIVE_STATUSES) });
const fullQueueRow = z.object({
	status: z.string(),
	movie: z.object({ tmdbId: positiveId.optional() }),
});

type Mode = "missing" | "upgrade";
type Observation = Readonly<{ status: number; bytes: number; body: unknown }>;
type Pair<T> = readonly [T, T];
type WantedObservation = Observation & Readonly<{ kind: "missing" | "cutoff" }>;

type NominationInput = Readonly<{
	mode: Mode;
	movieId: number;
	page: number;
	nowMs: number;
	filters: ParsedFilters;
	versionReads: Pair<Observation>;
	wantedReads: Pair<WantedObservation>;
	movieReads: Pair<Observation>;
}>;

type Target = Readonly<{ movieId: number; tmdbId: number }>;
type Movie = z.infer<typeof movieSchema>;
type WantedMovie = z.infer<typeof wantedMovieSchema>;

const withheld = { kind: "withheld" } as const;

/** The caller supplies the response status and measured bytes of a bounded read. */
function bodyOf(read: Observation | undefined, budget: number): unknown {
	if (
		read?.status !== 200 ||
		!Number.isSafeInteger(read.bytes) ||
		read.bytes <= 0 ||
		read.bytes > budget
	)
		return undefined;
	return read.body;
}

function readPage(read: Observation, page: number, size: number, budget: number) {
	const result = pageSchema.safeParse(bodyOf(read, budget));
	if (!result.success) return;
	const value = result.data;
	if (value.page !== page || value.pageSize !== size) return;
	const remaining = value.totalRecords - (page - 1) * size;
	if (remaining <= 0 && page !== 1) return;
	if (value.records.length !== Math.min(size, remaining)) return;
	return value;
}

function readMovie<T extends WantedMovie>(raw: unknown, schema: z.ZodType<T>) {
	const result = schema.safeParse(raw);
	if (!result.success) return;
	const row = result.data;
	if (
		new Set(row.tags).size !== row.tags.length ||
		row.hasFile !== row.movieFileId > 0 ||
		(!row.hasFile && (row.movieFile != null || row.qualityCutoffNotMet === true)) ||
		(row.movieFile &&
			(row.movieFile.id !== row.movieFileId ||
				(row.movieFile.movieId !== undefined && row.movieFile.movieId !== row.id) ||
				(row.movieFile.qualityCutoffNotMet !== undefined &&
					row.qualityCutoffNotMet !== undefined &&
					row.movieFile.qualityCutoffNotMet !== row.qualityCutoffNotMet)))
	)
		return;
	return { ...row, tags: [...row.tags].sort((a, b) => a - b) };
}

function projection(row: WantedMovie) {
	const { movieFile: _file, qualityCutoffNotMet: _cutoff, ...metadata } = row;
	return metadata;
}

export function readRadarrWanted(
	read: WantedObservation | undefined,
	kind: WantedObservation["kind"],
	page: number,
) {
	if (read?.kind !== kind) return;
	const result = readPage(read, page, WANTED_PAGE_SIZE, MAX_WANTED_BYTES);
	if (!result) return;
	const ids = new Set<number>();
	const tmdbIds = new Set<number>();
	const fileIds = new Set<number>();
	const rows: WantedMovie[] = [];
	for (const record of result.records) {
		const row = readMovie(record, wantedMovieSchema);
		if (
			!row ||
			ids.has(row.id) ||
			tmdbIds.has(row.tmdbId) ||
			fileIds.has(row.movieFileId) ||
			row.hasFile !== (kind === "cutoff")
		)
			return;
		ids.add(row.id);
		tmdbIds.add(row.tmdbId);
		if (row.hasFile) fileIds.add(row.movieFileId);
		rows.push(row);
	}
	return { total: result.totalRecords, rows };
}

function matchesPolicy(row: Movie, filters: ParsedFilters, nowMs: number) {
	const days = filters.ageThresholdDays;
	if (days === null) return passesFilters(row, filters);

	// Use the same inclusion/exclusion rules as Hunting. Fix the age check to
	// the supplied instant so the same evidence cannot change between reads.
	if (!Number.isSafeInteger(days) || days < 0) return false;
	const eligibleByAge = Date.parse(row.releaseDate) <= nowMs - days * dayMs;
	const remaining = { ...filters, ageThresholdDays: null };
	if (filters.filterLogic === "AND") return eligibleByAge && passesFilters(row, remaining);
	if (eligibleByAge)
		return (
			checkFilterCondition(row, remaining, "excludeTags") &&
			checkFilterCondition(row, remaining, "excludeQualityProfiles")
		);
	const hasOtherInclusion =
		filters.monitoredOnly ||
		filters.includeTags.length > 0 ||
		filters.includeQualityProfiles.length > 0 ||
		filters.includeStatuses.length > 0 ||
		filters.yearMin !== null ||
		filters.yearMax !== null;
	return hasOtherInclusion && passesFilters(row, remaining);
}

/** Validate one nomination within one bounded page. The result carries no dispatch authority. */
export function readRadarrHuntNomination(input: NominationInput) {
	const { mode, nowMs, movieId, page } = input;
	if (
		(mode !== "missing" && mode !== "upgrade") ||
		!Number.isSafeInteger(nowMs) ||
		nowMs < 0 ||
		!positiveId.safeParse(movieId).success ||
		!positiveId.safeParse(page).success
	)
		return withheld;

	const firstVersion = statusSchema.safeParse(bodyOf(input.versionReads[0], MAX_SYSTEM_BYTES));
	const secondVersion = statusSchema.safeParse(bodyOf(input.versionReads[1], MAX_SYSTEM_BYTES));
	if (
		!firstVersion.success ||
		!secondVersion.success ||
		firstVersion.data.version !== secondVersion.data.version
	)
		return withheld;

	const kind = mode === "missing" ? "missing" : "cutoff";
	const first = readRadarrWanted(input.wantedReads[0], kind, page);
	const second = readRadarrWanted(input.wantedReads[1], kind, page);
	if (!first || !second || JSON.stringify(first) !== JSON.stringify(second)) return withheld;
	const nominated = first.rows.find((row) => row.id === movieId);
	if (nominated?.releaseDate == null || nominated.status === "deleted") return withheld;

	const before = readMovie(bodyOf(input.movieReads[0], MAX_MOVIE_BYTES), movieSchema);
	const after = readMovie(bodyOf(input.movieReads[1], MAX_MOVIE_BYTES), movieSchema);
	if (
		!before ||
		!after ||
		JSON.stringify(before) !== JSON.stringify(after) ||
		JSON.stringify(projection(nominated)) !== JSON.stringify(projection(before)) ||
		!before.monitored ||
		!before.isAvailable ||
		movieStatuses.indexOf(before.status) < movieStatuses.indexOf(before.minimumAvailability) ||
		Date.parse(before.releaseDate) > nowMs ||
		!matchesPolicy(before, input.filters, nowMs)
	)
		return withheld;

	if (
		mode === "upgrade" &&
		(before.movieFile?.qualityCutoffNotMet !== true ||
			nominated.qualityCutoffNotMet === false ||
			nominated.movieFile?.qualityCutoffNotMet === false)
	)
		return withheld;

	return {
		kind: "observed",
		mode,
		movieId,
		tmdbId: before.tmdbId,
		movieFileId: before.movieFileId,
	} as const;
}

type QueueInput = Readonly<{
	target: Target;
	threshold: number;
	activeRead: Observation;
	completeRead: Observation;
}>;

function readFilteredCount(read: Observation) {
	const result = pageSchema.safeParse(bodyOf(read, MAX_QUEUE_BYTES));
	if (!result.success) return;
	const { page, pageSize, records, totalRecords } = result.data;
	if (
		page !== 1 ||
		pageSize !== 1 ||
		records.length !== Math.min(1, totalRecords) ||
		records.some((record) => !activeRow.safeParse(record).success)
	)
		return;
	return totalRecords;
}

/** Assess two independent observations. An unrelated pending row never excuses overlap. */
export function checkRadarrHuntQueue({ target, threshold, activeRead, completeRead }: QueueInput) {
	if (
		!positiveId.safeParse(target.movieId).success ||
		!positiveId.safeParse(target.tmdbId).success ||
		!nonnegativeInt.safeParse(threshold).success
	)
		return withheld;

	const filtered = readFilteredCount(activeRead);
	if (filtered === undefined) return withheld;
	if (threshold > 0 && filtered >= threshold)
		return { kind: "at-limit", source: "filtered", count: filtered } as const;

	const page = readPage(completeRead, 1, QUEUE_PAGE_SIZE, MAX_QUEUE_BYTES);
	if (!page || page.totalRecords > QUEUE_PAGE_SIZE) return withheld;
	const queueIds = new Set<number>();
	const downloadMovies = new Map<string, number>();
	const tmdbMovies = new Map<number, number>();
	const movieTmdbIds = new Map<number, number>();
	let active = 0;
	let unrelatedPending = 0;
	let conflict = false;
	for (const raw of page.records) {
		const row = readRadarrQueueTarget(raw);
		const fields = fullQueueRow.safeParse(raw);
		if (row.kind === "unknown" || !fields.success || queueIds.has(row.queueId)) return withheld;
		queueIds.add(row.queueId);

		const tmdbId = fields.data.movie.tmdbId;
		if (tmdbId !== undefined) {
			if (
				(tmdbMovies.get(tmdbId) ?? row.movieId) !== row.movieId ||
				(movieTmdbIds.get(row.movieId) ?? tmdbId) !== tmdbId ||
				(row.movieId === target.movieId) !== (tmdbId === target.tmdbId)
			)
				return withheld;
			tmdbMovies.set(tmdbId, row.movieId);
			movieTmdbIds.set(row.movieId, tmdbId);
		}

		if (row.kind === "matched") {
			if ((downloadMovies.get(row.downloadId) ?? row.movieId) !== row.movieId) return withheld;
			downloadMovies.set(row.downloadId, row.movieId);
		} else if (row.movieId !== target.movieId) {
			unrelatedPending++;
		}
		if (row.movieId === target.movieId) conflict = true;
		if (activeRow.safeParse(fields.data).success) active++;
	}

	if (conflict) return { kind: "conflict" } as const;
	if (threshold > 0 && active >= threshold)
		return { kind: "at-limit", source: "complete", count: active } as const;
	return { kind: "observed", activeCounts: [filtered, active], unrelatedPending } as const;
}
