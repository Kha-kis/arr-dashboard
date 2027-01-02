import { evidenceFingerprint } from "../evidence-fingerprint.js";
import type { JellyfinSeriesProgressCoordinate } from "./jellyfin-mapped-series-progress.js";

export const MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES = 100_000;
// Two safe integers, the watched bit, separators, and the receipt envelope.
export const MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH =
	40 * MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES + 100;

export type JellyfinMappedProgressContext = {
	instanceId: string;
	generationId: string;
	showTmdbId: number;
	connectionGeneration: number;
	identityGeneration: number;
	observedAt: Date;
	contentFingerprint: string;
};

type CoordinateTuple = [season: number, episode: number, watched: 0 | 1];

function validCoordinate(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function fingerprint(
	context: JellyfinMappedProgressContext,
	coordinates: readonly CoordinateTuple[],
	version: 1 | 2,
) {
	return evidenceFingerprint([
		`jellyfin-mapped-progress-v${version}`,
		context.instanceId,
		context.generationId,
		context.showTmdbId,
		context.connectionGeneration,
		context.identityGeneration,
		context.observedAt,
		context.contentFingerprint,
		coordinates,
	]);
}

function validTuples(tuples: readonly unknown[]): tuples is readonly CoordinateTuple[] {
	if (tuples.length > MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES) return false;
	let previousSeason = -1;
	let previousEpisode = -1;
	for (const tuple of tuples) {
		if (!Array.isArray(tuple) || tuple.length !== 3) return false;
		const [season, episode, watched] = tuple;
		if (!validCoordinate(season) || !validCoordinate(episode) || (watched !== 0 && watched !== 1))
			return false;
		if (season < previousSeason || (season === previousSeason && episode <= previousEpisode))
			return false;
		previousSeason = season;
		previousEpisode = episode;
	}
	return true;
}

export function encodeJellyfinMappedProgressReceipt(
	context: JellyfinMappedProgressContext,
	coordinates: readonly JellyfinSeriesProgressCoordinate[],
): string | null {
	if (coordinates.length > MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES) return null;
	const tuples: CoordinateTuple[] = coordinates.map(({ seasonNumber, episodeNumber, watched }) => [
		seasonNumber,
		episodeNumber,
		watched ? 1 : 0,
	]);
	// V2 has checked both passes for contradicting plays across library scopes.
	return validTuples(tuples) ? JSON.stringify([2, fingerprint(context, tuples, 2), tuples]) : null;
}

export function decodeJellyfinMappedProgressReceipt(
	context: JellyfinMappedProgressContext,
	json: string,
): { version: 1 | 2; coordinates: JellyfinSeriesProgressCoordinate[] } | null {
	if (json.length > MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH) return null;
	try {
		const payload: unknown = JSON.parse(json);
		if (!Array.isArray(payload) || payload.length !== 3) return null;
		const [version, digest, tuples] = payload;
		if (
			(version !== 1 && version !== 2) ||
			!Array.isArray(tuples) ||
			!validTuples(tuples) ||
			digest !== fingerprint(context, tuples, version)
		)
			return null;
		return {
			version,
			coordinates: tuples.map(([seasonNumber, episodeNumber, watched]) => ({
				seasonNumber,
				episodeNumber,
				watched: watched === 1,
			})),
		};
	} catch {
		return null;
	}
}

export function jellyfinMappedProgressMatchesPositiveRows(
	coordinates: readonly JellyfinSeriesProgressCoordinate[],
	rows: readonly JellyfinSeriesProgressCoordinate[],
): boolean {
	const watched = new Set<string>();
	for (const coordinate of coordinates) {
		if (coordinate.watched) watched.add(`${coordinate.seasonNumber}:${coordinate.episodeNumber}`);
	}
	return (
		watched.size === rows.length &&
		rows.every((row) => row.watched && watched.delete(`${row.seasonNumber}:${row.episodeNumber}`))
	);
}
