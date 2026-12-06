import { type ParsedFilters, passesFilters } from "./hunt-filters.js";
import { isContentReleased } from "./hunt-utils.js";
import type { SonarrSeasonCandidate } from "./sonarr-season-inventory.js";

type MissingEpisode = Readonly<{ seasonNumber: number; episodeNumber: number; airDateUtc: string }>;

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

	return episodes.every((member) => {
		const row = wanted.get(member.id);
		return (
			member.monitored &&
			!member.hasFile &&
			member.airDateUtc !== null &&
			member.episodeNumber > 0 &&
			isContentReleased(member.airDateUtc) &&
			row?.seasonNumber === seasonNumber &&
			row.episodeNumber === member.episodeNumber &&
			row.airDateUtc === member.airDateUtc &&
			passesFilters({ ...series, tags: [...series.tags], releaseDate: member.airDateUtc }, filters)
		);
	});
}
