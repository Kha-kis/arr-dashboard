import { createHash } from "node:crypto";
import type { ProviderObservationReasonCode } from "@arr/shared";
import type { FastifyBaseLogger } from "fastify";
import { getErrorMessage } from "../utils/error-message.js";
import type { PlexClient, PlexEpisodeItem } from "./plex-client.js";
import {
	digestPlexEpisodeUnit,
	PLEX_EPISODE_PARENT_COPIES_PER_UNIT,
	type PlannedPlexEpisodeUnit,
	planPlexEpisodeRefresh,
} from "./plex-episode-refresh-plan.js";
import {
	conflictingEpisodeBindings,
	indexPlexAccounts,
	validPlayTime,
} from "./plex-history-identity.js";

const MAX_SHOWS_PER_REFRESH = 50;
const REFRESHES_PER_FRESHNESS_WINDOW = 4;
const MAX_COMPLETE_SHOWS = MAX_SHOWS_PER_REFRESH * REFRESHES_PER_FRESHNESS_WINDOW;
const MAX_HISTORY_RESULTS = 100_000;

export type PlexEpisodeRow = {
	instanceId: string;
	showTmdbId: number;
	seasonNumber: number;
	episodeNumber: number;
	ratingKey: string;
	title: string;
	watched: boolean;
	watchedByUsers: string;
	lastWatchedAt: Date | null;
	watchCount: number;
	refreshedAt: Date;
	sourceFingerprint: string;
};

export interface CollectedPlexEpisodeRefresh {
	upserted: number;
	errors: number;
	errorMessages: string[];
	eligibleShows: number;
	refreshedShows: number;
	coverageIncomplete: boolean;
	capacityDegraded: boolean;
	complete: boolean;
	completedAt?: Date;
	rows?: PlexEpisodeRow[];
}

export type PlexPositiveEpisodeParentTarget = {
	instanceId: string;
	generationId: string;
	showTmdbId: number;
	sectionId: string;
	sectionUuid: string;
	mediaType: "series";
	tvdbId: number | null;
	ratingKey: string;
};

export interface PlexEpisodeCollectionContext {
	instanceId: string;
	generationId: string;
	connectionGeneration: number;
	identityGeneration: number;
	sourceFingerprint: string;
}

export interface StagedPlexEpisodeRow extends PlexEpisodeRow {
	parentRatingKey: string;
}

export type CollectedPlexEpisodeUnit =
	| { complete: true; refreshedTargets: number; rows: readonly StagedPlexEpisodeRow[] }
	| {
			complete: false;
			refreshedTargets: number;
			rows: readonly [];
			reasonCode: ProviderObservationReasonCode;
	  };

export type CollectedPositivePlexEpisodeRefresh = Omit<CollectedPlexEpisodeRefresh, "kind"> & {
	kind: "positive-observation";
	partialReasons: ReadonlyArray<{ code: "ambiguous_episode_parent_targets"; count: number }>;
	soleParentTargets: PlexPositiveEpisodeParentTarget[];
	episodeDigest: string;
	rows: PlexEpisodeRow[];
	completedAt: Date;
};

export type PositivePlexEpisodeCollectionResult =
	| CollectedPositivePlexEpisodeRefresh
	| (CollectedPlexEpisodeRefresh & { kind?: undefined });

function failedEpisodeUnit(
	reasonCode: ProviderObservationReasonCode,
	refreshedTargets = 0,
): CollectedPlexEpisodeUnit {
	return { complete: false, refreshedTargets, rows: [], reasonCode };
}

function validUnitContext(context: PlexEpisodeCollectionContext): boolean {
	if (!context || typeof context !== "object") return false;
	return (
		typeof context.instanceId === "string" &&
		context.instanceId.trim() !== "" &&
		typeof context.generationId === "string" &&
		context.generationId.trim() !== "" &&
		typeof context.sourceFingerprint === "string" &&
		context.sourceFingerprint.trim() !== "" &&
		Number.isSafeInteger(context.connectionGeneration) &&
		context.connectionGeneration >= 0 &&
		Number.isSafeInteger(context.identityGeneration) &&
		context.identityGeneration >= 0
	);
}

function validEpisode(episode: unknown): episode is PlexEpisodeItem {
	if (!episode || typeof episode !== "object") return false;
	const candidate = episode as Partial<PlexEpisodeItem>;
	return (
		typeof candidate.ratingKey === "string" &&
		candidate.ratingKey.trim() !== "" &&
		typeof candidate.title === "string" &&
		Number.isSafeInteger(candidate.seasonNumber) &&
		candidate.seasonNumber! >= 0 &&
		Number.isSafeInteger(candidate.episodeNumber) &&
		candidate.episodeNumber! >= 0 &&
		Number.isSafeInteger(candidate.viewCount) &&
		candidate.viewCount! >= 0 &&
		(candidate.lastViewedAt === undefined ||
			(Number.isSafeInteger(candidate.lastViewedAt) && candidate.lastViewedAt! >= 0))
	);
}

/**
 * Collect one planned Plex episode unit. This intentionally reads only the
 * bounded episode inventory: history and account attribution are a separate
 * domain and are never consulted here.
 */
export async function collectPlexEpisodeUnit(
	client: PlexClient,
	unit: PlannedPlexEpisodeUnit,
	context: PlexEpisodeCollectionContext,
): Promise<CollectedPlexEpisodeUnit> {
	if (!validUnitContext(context)) return failedEpisodeUnit("identity-changed");
	if (
		!unit ||
		typeof unit !== "object" ||
		!Array.isArray(unit.targets) ||
		unit.targets.length === 0
	) {
		return failedEpisodeUnit("coverage-incomplete");
	}
	if (unit.targets.length > PLEX_EPISODE_PARENT_COPIES_PER_UNIT) {
		return failedEpisodeUnit("coverage-incomplete");
	}
	for (const target of unit.targets) {
		if (!target || typeof target !== "object") return failedEpisodeUnit("rows-inconsistent");
		if (target.instanceId !== context.instanceId || target.generationId !== context.generationId) {
			return failedEpisodeUnit("identity-changed");
		}
	}

	try {
		planPlexEpisodeRefresh(unit.targets);
	} catch {
		return failedEpisodeUnit("rows-inconsistent");
	}
	if (
		!Number.isSafeInteger(unit.ordinal) ||
		unit.ordinal < 0 ||
		unit.scopeKey !== `plex-episode-unit:${unit.ordinal}` ||
		unit.scopeDigest !== digestPlexEpisodeUnit(unit.ordinal, unit.targets)
	) {
		return failedEpisodeUnit("coverage-incomplete");
	}

	const rows: StagedPlexEpisodeRow[] = [];
	const refreshedAt = new Date();
	for (let index = 0; index < unit.targets.length; index++) {
		const target = unit.targets[index]!;
		let episodes: PlexEpisodeItem[];
		try {
			episodes = await client.getEpisodes(target.ratingKey);
		} catch {
			return failedEpisodeUnit("provider-unavailable", index);
		}
		if (!Array.isArray(episodes)) return failedEpisodeUnit("rows-inconsistent", index);
		const coordinates = new Set<string>();
		for (const episode of episodes) {
			if (!validEpisode(episode)) return failedEpisodeUnit("rows-inconsistent", index);
			const coordinate = `${episode.seasonNumber}:${episode.episodeNumber}`;
			if (coordinates.has(coordinate)) return failedEpisodeUnit("rows-inconsistent", index);
			coordinates.add(coordinate);
			if (episode.viewCount <= 0) continue;
			rows.push({
				instanceId: target.instanceId,
				showTmdbId: target.showTmdbId,
				seasonNumber: episode.seasonNumber,
				episodeNumber: episode.episodeNumber,
				ratingKey: episode.ratingKey,
				title: episode.title,
				watched: true,
				watchedByUsers: "[]",
				lastWatchedAt: null,
				watchCount: episode.viewCount,
				refreshedAt,
				sourceFingerprint: context.sourceFingerprint,
				parentRatingKey: target.ratingKey,
			});
		}
	}
	return { complete: true, refreshedTargets: unit.targets.length, rows };
}

function failedResult(
	errorMessages: string[],
	eligibleShows: number,
	refreshedShows: number,
	capacityDegraded = false,
): CollectedPlexEpisodeRefresh {
	return {
		upserted: 0,
		errors: Math.max(1, errorMessages.length),
		errorMessages,
		eligibleShows,
		refreshedShows,
		coverageIncomplete: true,
		capacityDegraded,
		complete: false,
	};
}

export async function collectPlexEpisodeLiveEvidence(
	client: PlexClient,
	showMap: Map<number, Set<string>>,
	instanceId: string,
	log: FastifyBaseLogger,
	sourceFingerprint: string,
): Promise<CollectedPlexEpisodeRefresh> {
	const eligibleShows = showMap.size;
	if (eligibleShows > MAX_COMPLETE_SHOWS) {
		const message = `Plex episode inventory exceeded ${MAX_COMPLETE_SHOWS} eligible shows`;
		log.warn({ instanceId, eligibleShows, limit: MAX_COMPLETE_SHOWS }, message);
		return failedResult([message], eligibleShows, 0, true);
	}

	const errorMessages: string[] = [];
	let history: Awaited<ReturnType<PlexClient["getHistory"]>>;
	try {
		history = await client.getHistory({
			maxResults: MAX_HISTORY_RESULTS,
			requireComplete: true,
		});
	} catch (error) {
		const message = `Failed to prove complete Plex history: ${getErrorMessage(error)}`;
		log.warn({ err: error, instanceId }, message);
		return failedResult([message], eligibleShows, 0);
	}

	let accounts: Awaited<ReturnType<PlexClient["getAccounts"]>> = [];
	if (history.some((entry) => entry.type === "episode")) {
		try {
			accounts = await client.getAccounts();
		} catch (error) {
			const message = `Failed to prove complete Plex accounts: ${getErrorMessage(error)}`;
			log.warn({ err: error, instanceId }, message);
			return failedResult([message], eligibleShows, 0);
		}
	}
	const accountMap = indexPlexAccounts(accounts);
	const historyMap = new Map<
		string,
		{ users: Set<string>; lastWatched: number; eventCount: number; showKey?: string }
	>();
	const hasConflict = conflictingEpisodeBindings(
		history,
		new Set([...showMap.values()].flatMap((keys) => [...keys])),
	);
	for (const item of history) {
		if (item.type !== "episode") continue;
		if (
			!item.ratingKey.trim() ||
			!validPlayTime(item.viewedAt) ||
			hasConflict(item) ||
			item.grandparentKeyConflict ||
			item.ratingKeyConflict
		) {
			return failedResult(
				["Plex episode history identity is incomplete or contradictory"],
				eligibleShows,
				0,
			);
		}
		const userName = accountMap.get(item.accountID);
		if (!userName?.trim()) {
			const message = `Plex history account ${item.accountID} was absent from the complete account inventory`;
			return failedResult([message], eligibleShows, 0);
		}
		const current = historyMap.get(item.ratingKey);
		const showKey = item.grandparentRatingKey?.trim()
			? item.grandparentRatingKey
			: item.grandparentKeyHint;
		if (current) {
			if (showKey && current.showKey && showKey !== current.showKey) {
				return failedResult(["Plex episode history references competing shows"], eligibleShows, 0);
			}
			current.showKey ??= showKey;
			current.users.add(userName);
			current.lastWatched = Math.max(current.lastWatched, item.viewedAt);
			current.eventCount++;
		} else {
			historyMap.set(item.ratingKey, {
				showKey,
				users: new Set([userName]),
				lastWatched: item.viewedAt,
				eventCount: 1,
			});
		}
	}

	const rows: PlexEpisodeRow[] = [];
	const completedAt = new Date();
	let refreshedShows = 0;
	const seenEpisodeKeys = new Set<string>();

	for (const [tmdbId, ratingKeys] of [...showMap.entries()].sort(([a], [b]) => a - b)) {
		const copies: PlexEpisodeItem[] = [];
		for (const ratingKey of [...ratingKeys].sort()) {
			try {
				for (const episode of await client.getEpisodes(ratingKey)) {
					const matched = historyMap.get(episode.ratingKey);
					const showKey = matched?.showKey;
					if (seenEpisodeKeys.has(episode.ratingKey) || (showKey && showKey !== ratingKey)) {
						return failedResult(
							["Plex episode does not identify a unique current show"],
							eligibleShows,
							refreshedShows,
						);
					}
					// Positive episode counts can be published independently. Complete
					// viewer and age evidence also needs the corresponding history.
					const unwatchedZero = episode.lastViewedAt === 0 && episode.viewCount === 0 && !matched;
					if (
						episode.viewCount > (matched?.eventCount ?? 0) ||
						(episode.lastViewedAt !== undefined &&
							!unwatchedZero &&
							(!validPlayTime(episode.lastViewedAt) ||
								episode.lastViewedAt > (matched?.lastWatched ?? 0)))
					) {
						return failedResult(
							["Plex episode playback exceeds the available history"],
							eligibleShows,
							refreshedShows,
						);
					}
					seenEpisodeKeys.add(episode.ratingKey);
					copies.push(episode);
				}
			} catch (error) {
				const message = `Failed to fetch episodes for show tmdb:${tmdbId} copy:${ratingKey}: ${getErrorMessage(error)}`;
				errorMessages.push(message);
				log.warn({ err: error, instanceId, tmdbId, ratingKey }, message);
			}
		}
		if (errorMessages.length > 0) continue;
		refreshedShows++;

		const byCoordinate = new Map<string, PlexEpisodeItem[]>();
		for (const episode of copies) {
			const coordinate = `${episode.seasonNumber}:${episode.episodeNumber}`;
			const episodeCopies = byCoordinate.get(coordinate) ?? [];
			episodeCopies.push(episode);
			byCoordinate.set(coordinate, episodeCopies);
		}
		for (const episodeCopies of [...byCoordinate.values()].sort(
			([left], [right]) =>
				left!.seasonNumber - right!.seasonNumber || left!.episodeNumber - right!.episodeNumber,
		)) {
			const episode = [...episodeCopies].sort((left, right) => {
				const leftCount = Number.isSafeInteger(left.viewCount) ? (left.viewCount ?? 0) : 0;
				const rightCount = Number.isSafeInteger(right.viewCount) ? (right.viewCount ?? 0) : 0;
				return rightCount - leftCount || left.ratingKey.localeCompare(right.ratingKey);
			})[0]!;
			const watchCount = Math.max(0, episode.viewCount ?? 0);
			const evidence = episodeCopies
				.map((copy) => historyMap.get(copy.ratingKey))
				.filter((entry) => entry !== undefined);
			const lastWatched = Math.max(
				...evidence.map((entry) => entry.lastWatched),
				...episodeCopies.map((copy) => copy.lastViewedAt ?? 0),
				0,
			);
			rows.push({
				instanceId,
				showTmdbId: tmdbId,
				seasonNumber: episode.seasonNumber,
				episodeNumber: episode.episodeNumber,
				ratingKey: episode.ratingKey,
				title: episode.title,
				watched: watchCount > 0 || evidence.some((entry) => entry.eventCount > 0),
				watchedByUsers: JSON.stringify(
					[...new Set(evidence.flatMap((entry) => [...entry.users]))].sort(),
				),
				lastWatchedAt: lastWatched > 0 ? new Date(lastWatched * 1000) : null,
				watchCount,
				refreshedAt: completedAt,
				sourceFingerprint,
			});
		}
	}

	if (errorMessages.length > 0 || refreshedShows !== eligibleShows) {
		return failedResult(errorMessages, eligibleShows, refreshedShows);
	}

	try {
		await client.verifyHistorySnapshot(history);
	} catch (error) {
		const message = `Failed to revalidate Plex history before publication: ${getErrorMessage(error)}`;
		log.warn({ err: error, instanceId }, message);
		return failedResult([message], eligibleShows, refreshedShows);
	}

	return {
		upserted: 0,
		errors: 0,
		errorMessages: [],
		eligibleShows,
		refreshedShows,
		coverageIncomplete: false,
		capacityDegraded: false,
		complete: true,
		completedAt,
		rows,
	};
}

function comparePositiveParents(
	left: PlexPositiveEpisodeParentTarget,
	right: PlexPositiveEpisodeParentTarget,
) {
	return (
		left.instanceId.localeCompare(right.instanceId) ||
		left.generationId.localeCompare(right.generationId) ||
		left.showTmdbId - right.showTmdbId ||
		left.sectionId.localeCompare(right.sectionId) ||
		left.sectionUuid.localeCompare(right.sectionUuid) ||
		(left.tvdbId ?? -1) - (right.tvdbId ?? -1) ||
		left.ratingKey.localeCompare(right.ratingKey)
	);
}

export function createPositivePlexEpisodeDigest(
	parents: readonly PlexPositiveEpisodeParentTarget[],
	rows: readonly PlexEpisodeRow[],
): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				version: 1,
				parents: [...parents].sort(comparePositiveParents).map((parent) => ({
					instanceId: parent.instanceId,
					generationId: parent.generationId,
					showTmdbId: parent.showTmdbId,
					sectionId: parent.sectionId,
					sectionUuid: parent.sectionUuid,
					mediaType: parent.mediaType,
					tvdbId: parent.tvdbId,
					ratingKey: parent.ratingKey,
				})),
				rows: [...rows]
					.sort(
						(left, right) =>
							left.instanceId.localeCompare(right.instanceId) ||
							left.showTmdbId - right.showTmdbId ||
							left.seasonNumber - right.seasonNumber ||
							left.episodeNumber - right.episodeNumber ||
							left.ratingKey.localeCompare(right.ratingKey),
					)
					.map((row) => ({
						instanceId: row.instanceId,
						showTmdbId: row.showTmdbId,
						seasonNumber: row.seasonNumber,
						episodeNumber: row.episodeNumber,
						ratingKey: row.ratingKey,
						watchCount: row.watchCount,
						sourceFingerprint: row.sourceFingerprint,
					})),
			}),
			"utf8",
		)
		.digest("hex");
}

/**
 * Collects only monotonic live episode observations from the dedicated parent
 * reader. This path intentionally does not call history/accounts and never
 * collapses duplicate parent copies: without durable per-parent episode
 * provenance, ambiguous copies remain unknown.
 */
export async function collectPositivePlexEpisodeLiveEvidence(
	client: PlexClient,
	parents: readonly PlexPositiveEpisodeParentTarget[],
	log: FastifyBaseLogger,
	sourceFingerprint: string,
): Promise<PositivePlexEpisodeCollectionResult> {
	const grouped = new Map<string, PlexPositiveEpisodeParentTarget[]>();
	for (const parent of parents) {
		if (
			!parent.instanceId ||
			!parent.generationId ||
			!Number.isSafeInteger(parent.showTmdbId) ||
			parent.showTmdbId <= 0 ||
			!parent.sectionId ||
			!parent.sectionUuid ||
			parent.mediaType !== "series" ||
			(parent.tvdbId !== null && (!Number.isSafeInteger(parent.tvdbId) || parent.tvdbId <= 0)) ||
			!parent.ratingKey
		) {
			return failedResult(["Positive Plex episode parent target was invalid"], 0, 0);
		}
		const groupKey = `${parent.instanceId}\u0000${parent.showTmdbId}`;
		const group = grouped.get(groupKey) ?? [];
		group.push(parent);
		grouped.set(groupKey, group);
	}

	const ambiguousTargets = [...grouped.values()]
		.filter((group) => group.length > 1)
		.reduce((count, group) => count + group.length, 0);
	const soleParentTargets = [...grouped.values()]
		.filter((group) => group.length === 1)
		.map((group) => group[0]!)
		.sort(comparePositiveParents);
	const eligibleShows = soleParentTargets.length;
	if (eligibleShows > MAX_COMPLETE_SHOWS) {
		const message = `Plex positive episode inventory exceeded ${MAX_COMPLETE_SHOWS} eligible shows`;
		log.warn({ eligibleShows, limit: MAX_COMPLETE_SHOWS }, message);
		return failedResult([message], eligibleShows, 0, true);
	}

	const completedAt = new Date();
	const rows: PlexEpisodeRow[] = [];
	let refreshedShows = 0;
	for (const parent of soleParentTargets) {
		let episodes: PlexEpisodeItem[];
		try {
			episodes = await client.getEpisodes(parent.ratingKey);
		} catch (error) {
			const message = `Failed to fetch positive Plex episode evidence for show tmdb:${parent.showTmdbId}: ${getErrorMessage(error)}`;
			log.warn({ err: error, instanceId: parent.instanceId, tmdbId: parent.showTmdbId }, message);
			return failedResult([message], eligibleShows, refreshedShows);
		}
		refreshedShows++;
		for (const episode of episodes) {
			if (
				!Number.isSafeInteger(episode.viewCount) ||
				(episode.viewCount ?? 0) <= 0 ||
				!Number.isSafeInteger(episode.seasonNumber) ||
				!Number.isSafeInteger(episode.episodeNumber) ||
				episode.seasonNumber < 0 ||
				episode.episodeNumber < 0 ||
				!episode.ratingKey.trim()
			) {
				continue;
			}
			rows.push({
				instanceId: parent.instanceId,
				showTmdbId: parent.showTmdbId,
				seasonNumber: episode.seasonNumber,
				episodeNumber: episode.episodeNumber,
				ratingKey: episode.ratingKey,
				title: episode.title,
				watched: true,
				watchedByUsers: "[]",
				lastWatchedAt: null,
				watchCount: episode.viewCount,
				refreshedAt: completedAt,
				sourceFingerprint,
			});
		}
	}
	const partialReasons =
		ambiguousTargets === 0
			? []
			: [{ code: "ambiguous_episode_parent_targets" as const, count: ambiguousTargets }];
	return {
		kind: "positive-observation",
		upserted: 0,
		errors: 0,
		errorMessages: [],
		eligibleShows,
		refreshedShows,
		coverageIncomplete: true,
		capacityDegraded: false,
		complete: false,
		completedAt,
		rows,
		partialReasons,
		soleParentTargets,
		episodeDigest: createPositivePlexEpisodeDigest(soleParentTargets, rows),
	};
}
