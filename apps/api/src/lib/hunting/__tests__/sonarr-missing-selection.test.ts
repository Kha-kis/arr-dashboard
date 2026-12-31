import { describe, expect, it } from "vitest";
import type { ParsedFilters } from "../hunt-filters.js";
import {
	isWhollyWantedSonarrSeason,
	selectSonarrMissingTargets,
} from "../sonarr-missing-selection.js";
import type { SonarrSeasonCandidate } from "../sonarr-season-inventory.js";

const filters = {
	filterLogic: "AND",
	monitoredOnly: true,
	includeTags: [],
	excludeTags: [],
	includeQualityProfiles: [],
	excludeQualityProfiles: [],
	includeStatuses: [],
	expandedStatuses: new Set<string>(),
	yearMin: null,
	yearMax: null,
	ageThresholdDays: null,
} satisfies ParsedFilters;

describe("eligible Sonarr Missing season", () => {
	const air = "2025-01-01T00:00:00Z";
	const candidate: SonarrSeasonCandidate = {
		series: {
			id: 5,
			monitored: true,
			tags: [5],
			qualityProfileId: 3,
			status: "continuing",
			year: 2020,
			seriesType: "standard",
		},
		seasonNumber: 2,
		monitored: true,
		statistics: { episodeCount: 3, totalEpisodeCount: 3 },
		episodeIds: [521, 522, 523],
		episodes: [521, 522, 523].map((id, i) => ({
			id,
			seriesId: 5,
			seasonNumber: 2,
			episodeNumber: i + 1,
			airDateUtc: air,
			monitored: true,
			hasFile: false,
			finaleType: i === 2 ? "season" : null,
		})),
		completion: "season-finale",
		witness: "authoritative",
	};
	const wanted = new Map(
		candidate.episodes.map(({ id, seasonNumber, episodeNumber }) => [
			id,
			{ seasonNumber, episodeNumber, airDateUtc: air },
		]),
	);

	it("prefers a verified season and never turns a truncated standard scope into an episode", () => {
		const complete = {
			...candidate,
			statistics: { ...candidate.statistics, episodeFileCount: 0 },
			episodes: candidate.episodes.map((member) => ({ ...member, episodeFileId: 0 })),
		};
		const verified = new Map([...wanted].map(([id, row]) => [id, { ...row, episodeFileId: 0 }]));
		expect(selectSonarrMissingTargets(complete, verified, filters)).toEqual([
			{ candidate: complete, position: 521 },
		]);
		verified.delete(523);
		expect(selectSonarrMissingTargets(complete, verified, filters)).toEqual([]);
	});

	it("requires matching aired, monitored, fileless members and exact policy for anime", () => {
		const anime = {
			...candidate,
			series: { ...candidate.series, seriesType: "anime" as const },
			statistics: { ...candidate.statistics, episodeFileCount: 0 },
			episodes: candidate.episodes.map((member) => ({ ...member, episodeFileId: 0 })),
		};
		const row = { ...wanted.get(521)!, episodeFileId: 0 };
		const scope = new Map([[521, row]]);
		const select = (input: SonarrSeasonCandidate, policy: ParsedFilters = filters) =>
			selectSonarrMissingTargets(input, scope, policy);
		expect(select(anime)).toMatchObject([{ episodeId: 521, position: 521 }]);
		expect(select(anime, { ...filters, excludeTags: [5] })).toEqual([]);
		expect(select(anime, { ...filters, includeQualityProfiles: [9] })).toEqual([]);
		expect(select({ ...anime, monitored: false })).toEqual([]);
		expect(select({ ...anime, series: { ...anime.series, monitored: false } })).toEqual([]);
		for (const change of [
			{ monitored: false },
			{ hasFile: true },
			{ episodeFileId: undefined },
			{ episodeFileId: 41 },
			{ airDateUtc: null },
			{ seriesId: 9 },
			{ episodeNumber: 9 },
		]) {
			expect(
				select({
					...anime,
					episodes: [{ ...anime.episodes[0]!, ...change }, ...anime.episodes.slice(1)],
				}),
			).toEqual([]);
		}
		expect(selectSonarrMissingTargets(anime, wanted, filters)).toEqual([]);
		expect(
			selectSonarrMissingTargets(
				anime,
				new Map([
					[521, row],
					[999, row],
				]),
				filters,
			),
		).toEqual([]);
		const future = "2100-01-01T00:00:00Z";
		scope.set(521, { ...row, airDateUtc: future });
		expect(
			select({
				...anime,
				episodes: [{ ...anime.episodes[0]!, airDateUtc: future }, ...anime.episodes.slice(1)],
			}),
		).toEqual([]);
	});

	it("requires an exact agreement between complete membership and scoped Wanted", () => {
		expect(isWhollyWantedSonarrSeason(candidate, wanted, filters)).toBe(true);
		expect(isWhollyWantedSonarrSeason(candidate, new Map([...wanted].slice(0, 2)), filters)).toBe(
			false,
		);
		const churn = new Map(wanted);
		churn.delete(522);
		churn.set(599, { seasonNumber: 2, episodeNumber: 2, airDateUtc: air });
		expect(isWhollyWantedSonarrSeason(candidate, churn, filters)).toBe(false);
	});
	it("holds a target season when its provider statistics report any episode file", () => {
		expect(
			isWhollyWantedSonarrSeason(
				{ ...candidate, statistics: { ...candidate.statistics, episodeFileCount: 1 } },
				wanted,
				filters,
			),
		).toBe(false);
		expect(
			isWhollyWantedSonarrSeason(
				{ ...candidate, statistics: { ...candidate.statistics, episodeFileCount: 0 } },
				wanted,
				filters,
			),
		).toBe(true);
		expect(
			isWhollyWantedSonarrSeason(
				{ ...candidate, statistics: { ...candidate.statistics, episodeFileCount: undefined } },
				wanted,
				filters,
			),
		).toBe(true);
	});
	it("holds mixed, filed, unmonitored and unconfirmed seasons", () => {
		expect(
			isWhollyWantedSonarrSeason({ ...candidate, completion: "unproven" }, wanted, filters),
		).toBe(false);
		for (const change of [{ monitored: false }, { hasFile: true }, { airDateUtc: null }]) {
			const [first, ...rest] = candidate.episodes;
			expect(
				isWhollyWantedSonarrSeason(
					{
						...candidate,
						episodes: [{ ...first!, ...change }, ...rest],
					},
					wanted,
					filters,
				),
			).toBe(false);
		}
	});
	it("honors current policy and withholds even a fully wanted unsupported season", () => {
		expect(isWhollyWantedSonarrSeason(candidate, wanted, { ...filters, excludeTags: [5] })).toBe(
			false,
		);
		expect(
			isWhollyWantedSonarrSeason(
				{
					...candidate,
					series: { ...candidate.series, seriesType: "anime" },
				},
				wanted,
				filters,
			),
		).toBe(false);
	});
});
