import { createHash } from "node:crypto";
import { z } from "zod";

import {
	isSupportedSonarrMissingVersion,
	type SupportedSonarrMissingVersion,
	sonarrMissingApi,
} from "./sonarr-missing-version.js";

const MAX_OPERATION_MS = 8_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_EPISODES = 8_192;
const MAX_SEASONS = 200;

const sonarrId = z.number().int().positive().max(2_147_483_647);
const seriesIdSchema = sonarrId;
const versionSchema = z.object({ appName: z.literal("Sonarr"), version: z.string() });
const seasonStatistics = z.object({
	episodeCount: z.number().int().nonnegative().max(MAX_EPISODES),
	totalEpisodeCount: z.number().int().nonnegative().max(MAX_EPISODES),
	monitoredEpisodeCount: z.number().int().nonnegative().max(MAX_EPISODES).optional(),
	episodeFileCount: z.number().int().nonnegative().max(MAX_EPISODES).optional(),
});
const seasonSchema = z.object({
	seasonNumber: z.number().int().nonnegative().max(2_147_483_647),
	monitored: z.boolean(),
	statistics: seasonStatistics,
});
const seriesSchema = z.object({
	id: sonarrId,
	monitored: z.boolean(),
	tags: z.array(sonarrId).max(1024).nullable(),
	qualityProfileId: sonarrId,
	status: z.enum(["continuing", "ended", "upcoming"]),
	year: z.number().int().nonnegative().max(2_147_483_647),
	seriesType: z.enum(["standard", "daily", "anime"]),
	seasons: z.array(seasonSchema).max(MAX_SEASONS),
});
const episodeFileSchema = z.object({
	id: sonarrId,
	seriesId: sonarrId,
	seasonNumber: z.number().int().nonnegative(),
	qualityCutoffNotMet: z.boolean(),
});
const episodeSchema = z
	.object({
		id: sonarrId,
		seriesId: sonarrId,
		seasonNumber: z.number().int().nonnegative().max(2_147_483_647),
		episodeNumber: z.number().int().nonnegative().max(2_147_483_647),
		airDateUtc: z.iso.datetime({ offset: true }).nullable().optional(),
		monitored: z.boolean(),
		hasFile: z.boolean(),
		episodeFileId: z.number().int().nonnegative().max(2_147_483_647).optional(),
		episodeFile: z.unknown().optional(),
		qualityCutoffNotMet: z.unknown().optional(),
		finaleType: z.string().max(32).nullable().optional(),
	})
	.refine((episode) => episode.hasFile || episode.episodeFile == null);

export type SonarrSeasonSeries = Readonly<{
	id: number;
	monitored: boolean;
	tags: readonly number[];
	qualityProfileId: number;
	status: "continuing" | "ended" | "upcoming";
	year: number;
	seriesType: "standard" | "daily" | "anime";
}>;

export type SonarrSeasonEpisode = Readonly<{
	id: number;
	seriesId: number;
	seasonNumber: number;
	episodeNumber: number;
	airDateUtc: string | null;
	monitored: boolean;
	hasFile: boolean;
	episodeFileId?: number;
	belowCutoff?: boolean;
	finaleType: string | null;
}>;

export type SonarrSeasonCandidate = Readonly<{
	series: SonarrSeasonSeries;
	seasonNumber: number;
	monitored: boolean;
	statistics: Readonly<{
		episodeCount: number;
		totalEpisodeCount: number;
		monitoredEpisodeCount?: number;
		episodeFileCount?: number;
	}>;
	episodeIds: readonly number[];
	episodes: readonly SonarrSeasonEpisode[];
	completion: "series-ended" | "later-season-aired" | "season-finale" | "unproven";
	witness: string;
}>;

type ReadResponse = (path: string, remainingMs: number) => Promise<Response>;

function canonicalSeries(raw: z.infer<typeof seriesSchema>): SonarrSeasonSeries {
	return {
		id: raw.id,
		monitored: raw.monitored,
		tags: [...new Set(raw.tags ?? [])].sort((first, second) => first - second),
		qualityProfileId: raw.qualityProfileId,
		status: raw.status,
		year: raw.year,
		seriesType: raw.seriesType,
	};
}

function canonicalEpisode(
	raw: z.infer<typeof episodeSchema>,
	includeFile: boolean,
): SonarrSeasonEpisode {
	let belowCutoff: boolean | undefined;
	if (includeFile && raw.hasFile) {
		const file = episodeFileSchema.parse(raw.episodeFile);
		if (
			file.id !== raw.episodeFileId ||
			file.seriesId !== raw.seriesId ||
			file.seasonNumber !== raw.seasonNumber ||
			(raw.qualityCutoffNotMet !== undefined &&
				raw.qualityCutoffNotMet !== file.qualityCutoffNotMet)
		)
			throw new Error("Inconsistent Sonarr file scope");
		belowCutoff = file.qualityCutoffNotMet;
	}
	return {
		id: raw.id,
		seriesId: raw.seriesId,
		seasonNumber: raw.seasonNumber,
		episodeNumber: raw.episodeNumber,
		airDateUtc: raw.airDateUtc ?? null,
		monitored: raw.monitored,
		hasFile: raw.hasFile,
		episodeFileId: raw.episodeFileId,
		...(includeFile ? { belowCutoff } : {}),
		finaleType: raw.finaleType ?? null,
	};
}

function rowWitness(episode: SonarrSeasonEpisode) {
	return [
		episode.id,
		episode.seriesId,
		episode.seasonNumber,
		episode.episodeNumber,
		episode.airDateUtc,
		episode.monitored,
		episode.hasFile,
		episode.episodeFileId,
		episode.finaleType,
		...(episode.belowCutoff === undefined ? [] : [episode.belowCutoff]),
	];
}

function completionEvidence(
	series: SonarrSeasonSeries,
	seasonNumber: number,
	episodes: readonly SonarrSeasonEpisode[],
	allEpisodes: readonly SonarrSeasonEpisode[],
	now: number,
): SonarrSeasonCandidate["completion"] {
	if (series.status === "ended") return "series-ended";
	if (
		episodes.some((episode) => episode.finaleType === "season" || episode.finaleType === "series")
	) {
		return "season-finale";
	}
	const laterSeasonAired = allEpisodes.some(
		(episode) =>
			episode.seasonNumber > seasonNumber &&
			episode.airDateUtc !== null &&
			Date.parse(episode.airDateUtc) <= now,
	);
	return laterSeasonAired ? "later-season-aired" : "unproven";
}

/**
 * Read a complete, repeatable Sonarr series/episode snapshot. The result
 * proves only the observed membership and policy fields. A continuing latest
 * season remains unproven unless Sonarr supplies a finale marker or a later
 * standard episode has aired. It never implies command authorization.
 */
export async function readSonarrSeasonInventory(
	request: ReadResponse,
	requestedSeriesId: number,
	operationDeadline: number,
	expectedVersion?: SupportedSonarrMissingVersion,
	singletonFileId?: number,
): Promise<readonly SonarrSeasonCandidate[]> {
	if (!seriesIdSchema.safeParse(requestedSeriesId).success || !Number.isFinite(operationDeadline)) {
		throw new Error("Invalid Sonarr inventory scope");
	}

	const deadline = Math.min(operationDeadline, performance.now() + MAX_OPERATION_MS);
	let totalBytes = 0;
	let reads = 0;
	const remaining = () => Math.floor(deadline - performance.now());
	const readJson = async (path: string): Promise<unknown> => {
		if (reads >= 5 || remaining() <= 0) throw new Error("Sonarr inventory read limit");
		reads++;
		const response = await request(path, Math.max(1, remaining()));
		if (response.status !== 200 || !response.body) {
			void response.body?.cancel().catch(() => {});
			throw new Error("Sonarr inventory unavailable");
		}
		const stream = response.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let bytes = 0;
		let text = "";
		let finished = false;
		try {
			while (remaining() > 0) {
				const { done, value } = await stream.read();
				if (remaining() <= 0) throw new Error("Sonarr inventory deadline");
				if (done) {
					finished = true;
					break;
				}
				bytes += value.byteLength;
				totalBytes += value.byteLength;
				if (bytes > MAX_RESPONSE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
					throw new Error("Sonarr inventory byte limit");
				}
				text += decoder.decode(value, { stream: true });
			}
			if (!finished || remaining() <= 0) throw new Error("Sonarr inventory deadline");
			text += decoder.decode();
			return JSON.parse(text) as unknown;
		} finally {
			if (!finished) void stream.cancel().catch(() => {});
			stream.releaseLock();
		}
	};

	const version = versionSchema.parse(await readJson("/api/v3/system/status"));
	if (
		!isSupportedSonarrMissingVersion(version.version) ||
		(expectedVersion !== undefined && expectedVersion !== version.version)
	)
		throw new Error("Unsupported Sonarr inventory version");

	const api = sonarrMissingApi(version.version);
	const seriesPath = `/api/${api}/series/${requestedSeriesId}`;
	const includeFile = singletonFileId !== undefined;
	const fileQuery = includeFile
		? api === "v3"
			? "&includeEpisodeFile=true"
			: "&includeSubresources=episodeFile"
		: "";
	const episodesPath = `/api/${api}/episode?seriesId=${requestedSeriesId}${fileQuery}`;
	const rawSeries = seriesSchema.parse(await readJson(seriesPath));
	const rawEpisodes = z
		.array(episodeSchema)
		.max(MAX_EPISODES)
		.parse(await readJson(episodesPath));
	const confirmedRawSeries = seriesSchema.parse(await readJson(seriesPath));
	const confirmedRawEpisodes = z
		.array(episodeSchema)
		.max(MAX_EPISODES)
		.parse(await readJson(episodesPath));

	if (rawSeries.id !== requestedSeriesId || confirmedRawSeries.id !== requestedSeriesId) {
		throw new Error("Sonarr series identity changed");
	}
	// Check full membership before dropping specials from searchable seasons.
	if (
		includeFile &&
		(!rawSeries.tags ||
			!confirmedRawSeries.tags ||
			rawEpisodes.filter((row) => row.episodeFileId === singletonFileId).length !== 1)
	) {
		throw new Error("Incomplete Sonarr upgrade scope");
	}
	const series = canonicalSeries(rawSeries);
	const confirmedSeries = canonicalSeries(confirmedRawSeries);
	const episodes = rawEpisodes
		.map((row) => canonicalEpisode(row, includeFile))
		.sort((a, b) => a.id - b.id);
	const confirmedEpisodes = confirmedRawEpisodes
		.map((row) => canonicalEpisode(row, includeFile))
		.sort((a, b) => a.id - b.id);
	if (
		episodes.length !== confirmedEpisodes.length ||
		episodes.some(
			(episode, index) =>
				JSON.stringify(rowWitness(episode)) !==
				JSON.stringify(rowWitness(confirmedEpisodes[index]!)),
		) ||
		JSON.stringify(series) !== JSON.stringify(confirmedSeries)
	) {
		throw new Error("Sonarr inventory changed during observation");
	}

	const seenSeasonNumbers = new Set<number>();
	const seasons = rawSeries.seasons
		.map((season) => ({
			seasonNumber: season.seasonNumber,
			monitored: season.monitored,
			statistics: season.statistics,
		}))
		.sort((a, b) => a.seasonNumber - b.seasonNumber);
	const confirmedSeasons = confirmedRawSeries.seasons
		.map((season) => ({
			seasonNumber: season.seasonNumber,
			monitored: season.monitored,
			statistics: season.statistics,
		}))
		.sort((a, b) => a.seasonNumber - b.seasonNumber);
	if (JSON.stringify(seasons) !== JSON.stringify(confirmedSeasons)) {
		throw new Error("Sonarr season metadata changed during observation");
	}
	for (const season of seasons) {
		if (seenSeasonNumbers.has(season.seasonNumber)) throw new Error("Duplicate Sonarr season");
		seenSeasonNumbers.add(season.seasonNumber);
	}
	const seenEpisodeIds = new Set<number>();
	const seenEpisodeNumbers = new Set<string>();
	for (const episode of episodes) {
		const episodeNumberKey = `${episode.seasonNumber}:${episode.episodeNumber}`;
		if (
			episode.seriesId !== requestedSeriesId ||
			(api === "v3" && episode.episodeFileId === undefined) ||
			(episode.episodeFileId !== undefined && episode.hasFile !== episode.episodeFileId > 0) ||
			seenEpisodeIds.has(episode.id) ||
			seenEpisodeNumbers.has(episodeNumberKey)
		) {
			throw new Error("Unproven Sonarr episode identity");
		}
		seenEpisodeIds.add(episode.id);
		seenEpisodeNumbers.add(episodeNumberKey);
	}

	const bySeason = new Map<number, SonarrSeasonEpisode[]>();
	for (const episode of episodes) {
		const members = bySeason.get(episode.seasonNumber) ?? [];
		members.push(episode);
		bySeason.set(episode.seasonNumber, members);
	}
	const allSeasonNumbers = new Set([
		...seasons.map((season) => season.seasonNumber),
		...bySeason.keys(),
	]);
	for (const seasonNumber of allSeasonNumbers) {
		const season = seasons.find((entry) => entry.seasonNumber === seasonNumber);
		const observed = bySeason.get(seasonNumber)?.length ?? 0;
		if (!season || season.statistics.totalEpisodeCount !== observed) {
			throw new Error("Incomplete Sonarr season membership");
		}
	}

	const now = Date.now();
	const searchable =
		series.seriesType === "daily" ? [] : seasons.filter((season) => season.seasonNumber > 0);
	return searchable.map((season) => {
		const members = bySeason.get(season.seasonNumber) ?? [];
		const completion = completionEvidence(series, season.seasonNumber, members, episodes, now);
		const witness = createHash("sha256")
			.update(
				JSON.stringify([
					series,
					season.seasonNumber,
					season.monitored,
					season.statistics,
					members.map(rowWitness),
					completion,
				]),
			)
			.digest("hex");
		return {
			series,
			seasonNumber: season.seasonNumber,
			monitored: season.monitored,
			statistics: season.statistics,
			episodeIds: members.map((episode) => episode.id),
			episodes: members,
			completion,
			witness,
		} as const;
	});
}
