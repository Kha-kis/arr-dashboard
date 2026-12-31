import { type ParsedFilters, passesFilters } from "./hunt-filters.js";
import { isContentReleased } from "./hunt-utils.js";
import type { SonarrSeasonCandidate } from "./sonarr-season-inventory.js";

type MissingEpisode = Readonly<{
	seasonNumber: number;
	episodeNumber: number;
	airDateUtc: string;
	episodeFileId?: number;
}>;

/** The scoped Wanted read can nominate work. Complete season membership confers eligibility. */
export function isWhollyWantedSonarrSeason(
	candidate: SonarrSeasonCandidate,
	wanted: ReadonlyMap<number, MissingEpisode>,
	filters: ParsedFilters,
): boolean {
	const { series, seasonNumber, episodes } = candidate;
	if (
		!filters.monitoredOnly ||
		series.seriesType !== "standard" ||
		!series.monitored ||
		!candidate.monitored ||
		seasonNumber <= 0 ||
		candidate.completion === "unproven" ||
		(candidate.statistics.episodeFileCount !== undefined &&
			candidate.statistics.episodeFileCount > 0) ||
		episodes.length === 0 ||
		episodes.length > 3000 ||
		episodes.length !== candidate.statistics.totalEpisodeCount
	) {
		return false;
	}
	let wantedInSeason = 0;
	for (const row of wanted.values()) {
		if (row.seasonNumber === seasonNumber) wantedInSeason++;
	}
	if (wantedInSeason !== episodes.length) return false;

	return episodes.every((member) =>
		eligibleMember(candidate, member, wanted.get(member.id), filters),
	);
}

function eligibleMember(
	candidate: SonarrSeasonCandidate,
	member: SonarrSeasonCandidate["episodes"][number],
	row: MissingEpisode | undefined,
	filters: ParsedFilters,
) {
	const { series } = candidate;
	return (
		member.seriesId === series.id &&
		member.seasonNumber === candidate.seasonNumber &&
		member.monitored &&
		!member.hasFile &&
		member.airDateUtc !== null &&
		member.episodeNumber > 0 &&
		isContentReleased(member.airDateUtc) &&
		row?.seasonNumber === member.seasonNumber &&
		row.episodeNumber === member.episodeNumber &&
		row.airDateUtc === member.airDateUtc &&
		passesFilters({ ...series, tags: [...series.tags], releaseDate: member.airDateUtc }, filters)
	);
}

export type SonarrMissingTarget = Readonly<{
	candidate: SonarrSeasonCandidate;
	position: number;
	episodeId?: number;
}>;

/** Never split a whole-season offer after a refusal. Only a positively
 * identified anime episode or a genuinely partly filed standard season
 * can nominate individual work. The complete inventory remains the witness. */
export function selectSonarrMissingTargets(
	candidate: SonarrSeasonCandidate,
	wanted: ReadonlyMap<number, MissingEpisode>,
	filters: ParsedFilters,
): SonarrMissingTarget[] {
	if (isWhollyWantedSonarrSeason(candidate, wanted, filters)) {
		return [{ candidate, position: candidate.episodeIds[0]! }];
	}
	const { series, statistics, episodes } = candidate;
	if (
		!filters.monitoredOnly ||
		!series.monitored ||
		!candidate.monitored ||
		candidate.seasonNumber <= 0 ||
		series.seriesType === "daily" ||
		episodes.length !== statistics.totalEpisodeCount ||
		episodes.length > 3000 ||
		episodes.some(
			(member) => member.episodeFileId === undefined || member.hasFile !== member.episodeFileId > 0,
		)
	)
		return [];
	const filed = episodes.filter((member) => member.hasFile).length;
	if (statistics.episodeFileCount !== filed || (series.seriesType === "standard" && filed === 0))
		return [];
	// A row identifying a different or already filed episode in this season
	// contradicts the snapshot, even if another row looks eligible.
	const members = new Map(episodes.map((member) => [member.id, member]));
	for (const [id, row] of wanted) {
		const member = members.get(id);
		if (!member && row.seasonNumber !== candidate.seasonNumber) continue;
		if (
			!member ||
			member.hasFile ||
			!member.monitored ||
			member.seasonNumber !== row.seasonNumber ||
			member.episodeNumber !== row.episodeNumber ||
			member.airDateUtc !== row.airDateUtc
		)
			return [];
	}
	return episodes.flatMap((member) => {
		const row = wanted.get(member.id);
		if (
			member.episodeFileId !== 0 ||
			row?.episodeFileId !== 0 ||
			!eligibleMember(candidate, member, row, filters)
		)
			return [];
		return [{ candidate, position: member.id, episodeId: member.id }];
	});
}
