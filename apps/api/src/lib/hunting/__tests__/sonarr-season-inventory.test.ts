import { describe, expect, it, vi } from "vitest";
import { readSonarrSeasonInventory } from "../sonarr-season-inventory.js";

const series = {
	id: 42,
	monitored: true,
	tags: [9, 2],
	qualityProfileId: 7,
	status: "continuing",
	year: 2020,
	seriesType: "standard",
	seasons: [
		{ seasonNumber: 2, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2 } },
		{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2 } },
	],
};

const episode = (
	id: number,
	seasonNumber: number,
	episodeNumber: number,
	options: Partial<{
		airDateUtc: string | null;
		monitored: boolean;
		hasFile: boolean;
		finaleType: "season" | "series" | "midSeason" | null;
	}> = {},
) => ({
	id,
	seriesId: 42,
	seasonNumber,
	episodeNumber,
	airDateUtc: "2025-01-01T00:00:00Z",
	monitored: true,
	hasFile: false,
	finaleType: null,
	...options,
});

const json = (value: unknown) => Response.json(value);

function reader(
	seriesRows = series,
	episodeRows = [episode(101, 1, 1), episode(102, 1, 2), episode(201, 2, 1), episode(202, 2, 2)],
	version = "5.0.0.3041",
) {
	const paths: string[] = [];
	const reads = [
		json({ appName: "Sonarr", version }),
		json(seriesRows),
		json(episodeRows),
		json(seriesRows),
		json(episodeRows),
	];
	const request = vi.fn(async (path: string, _remainingMs: number) => {
		paths.push(path);
		const result = reads.shift();
		if (!result) throw new Error("Unexpected extra Sonarr read");
		return result;
	});
	return { request, paths };
}

describe("bounded authoritative Sonarr season inventory", () => {
	it("uses repeated v3 inventory with verified files on stable Sonarr 4", async () => {
		const records = [
			episode(101, 1, 1),
			episode(102, 1, 2),
			episode(201, 2, 1),
			episode(202, 2, 2),
		].map((row) => ({ ...row, episodeFileId: 0 }));
		const fixture = reader(series, records, "4.0.20.3014");
		expect(
			await readSonarrSeasonInventory(fixture.request, 42, performance.now() + 5000, "4.0.20.3014"),
		).toHaveLength(2);
		expect(fixture.paths).toEqual([
			"/api/v3/system/status",
			"/api/v3/series/42",
			"/api/v3/episode?seriesId=42",
			"/api/v3/series/42",
			"/api/v3/episode?seriesId=42",
		]);
		const missing = reader(series, undefined, "4.0.20.3014");
		await expect(
			readSonarrSeasonInventory(missing.request, 42, performance.now() + 5000),
		).rejects.toThrow("Unproven");
		const wrong = reader(series, records, "4.0.20.3014");
		await expect(
			readSonarrSeasonInventory(wrong.request, 42, performance.now() + 5000, "5.0.0.3190"),
		).rejects.toThrow("Unsupported");
		expect(wrong.paths).toHaveLength(1);
	});

	it("reads complete repeated inventory on Sonarr 5.0.0.3119", async () => {
		const fixture = reader(undefined, undefined, "5.0.0.3119");
		const seasons = await readSonarrSeasonInventory(fixture.request, 42, performance.now() + 5000);
		expect(seasons.map((season) => season.episodeIds)).toEqual([
			[101, 102],
			[201, 202],
		]);
		expect(fixture.paths).toEqual([
			"/api/v3/system/status",
			"/api/v5/series/42",
			"/api/v5/episode?seriesId=42",
			"/api/v5/series/42",
			"/api/v5/episode?seriesId=42",
		]);
	});

	it("reads complete repeated inventory on Sonarr 5.0.0.3190", async () => {
		const fixture = reader(undefined, undefined, "5.0.0.3190");
		const seasons = await readSonarrSeasonInventory(fixture.request, 42, performance.now() + 5000);
		expect(seasons.map((season) => season.episodeIds)).toEqual([
			[101, 102],
			[201, 202],
		]);
		expect(fixture.paths).toHaveLength(5);
	});

	it("reads exact pinned series and complete episode resources twice, retaining filed and unmonitored members", async () => {
		const rows = [
			episode(102, 1, 2, { monitored: false, hasFile: true }),
			episode(101, 1, 1),
			episode(202, 2, 2),
			episode(201, 2, 1),
		];
		const fixture = reader(series, rows);
		const result = await readSonarrSeasonInventory(fixture.request, 42, performance.now() + 5000);

		expect(fixture.paths).toEqual([
			"/api/v3/system/status",
			"/api/v5/series/42",
			"/api/v5/episode?seriesId=42",
			"/api/v5/series/42",
			"/api/v5/episode?seriesId=42",
		]);
		expect(result).toHaveLength(2);
		expect(result[0]).toMatchObject({
			series: {
				id: 42,
				monitored: true,
				tags: [2, 9],
				qualityProfileId: 7,
				status: "continuing",
				year: 2020,
			},
			seasonNumber: 1,
			completion: "later-season-aired",
			episodeIds: [101, 102],
			episodes: [
				{ id: 101, monitored: true, hasFile: false, airDateUtc: "2025-01-01T00:00:00Z" },
				{ id: 102, monitored: false, hasFile: true, airDateUtc: "2025-01-01T00:00:00Z" },
			],
		});
		expect(result[1]).toMatchObject({ seasonNumber: 2, completion: "unproven" });
		expect(result[0]?.witness).toMatch(/^[a-f0-9]{64}$/);
		expect(result[0]?.witness).not.toBe(result[1]?.witness);

		const reordered = reader(
			{ ...series, tags: [2, 9], seasons: [...series.seasons].reverse() },
			[...rows].reverse(),
		);
		const [sameSeason] = await readSonarrSeasonInventory(
			reordered.request,
			42,
			performance.now() + 5000,
		);
		expect(sameSeason?.witness).toBe(result[0]?.witness);
	});

	it("does not call a continuing latest season complete just because every known row aired", async () => {
		const latest = [
			{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 2, totalEpisodeCount: 2 } },
		];
		const rows = [episode(101, 1, 1), episode(102, 1, 2)];
		const fixture = reader({ ...series, seasons: latest }, rows);
		const [candidate] = await readSonarrSeasonInventory(
			fixture.request,
			42,
			performance.now() + 5000,
		);

		expect(candidate).toMatchObject({ completion: "unproven", episodeIds: [101, 102] });

		const daily = reader({ ...series, seriesType: "daily", seasons: latest }, rows);
		expect(await readSonarrSeasonInventory(daily.request, 42, performance.now() + 5000)).toEqual(
			[],
		);
	});

	it("keeps episode-file statistics scoped to each season", async () => {
		const rows = [
			episode(101, 1, 1, { hasFile: true }),
			episode(102, 1, 2),
			episode(201, 2, 1),
			episode(202, 2, 2),
		];
		const seriesWithFiles = {
			...series,
			seasons: [
				{
					seasonNumber: 1,
					monitored: true,
					statistics: { episodeCount: 2, totalEpisodeCount: 2, episodeFileCount: 1 },
				},
				{
					seasonNumber: 2,
					monitored: true,
					statistics: { episodeCount: 2, totalEpisodeCount: 2, episodeFileCount: 0 },
				},
			],
		};
		const fixture = reader(seriesWithFiles, rows);
		const result = await readSonarrSeasonInventory(fixture.request, 42, performance.now() + 5000);

		expect(
			result.map(({ seasonNumber, statistics }) => [seasonNumber, statistics.episodeFileCount]),
		).toEqual([
			[1, 1],
			[2, 0],
		]);
	});

	it("uses provider-backed ended, later aired season, or explicit finale evidence for completion", async () => {
		const rows = [episode(101, 1, 1), episode(102, 1, 2, { finaleType: "season" })];
		const seasonOne = series.seasons.find((season) => season.seasonNumber === 1)!;
		const explicitFinale = reader({ ...series, seasons: [seasonOne] }, rows);
		await expect(
			readSonarrSeasonInventory(explicitFinale.request, 42, performance.now() + 5000),
		).resolves.toMatchObject([{ completion: "season-finale" }]);

		const ended = reader({ ...series, status: "ended", seasons: [seasonOne] }, [
			episode(101, 1, 1),
			episode(102, 1, 2),
		]);
		await expect(
			readSonarrSeasonInventory(ended.request, 42, performance.now() + 5000),
		).resolves.toMatchObject([{ completion: "series-ended" }]);
	});

	it("rejects duplicate episode identifiers in an otherwise complete inventory", async () => {
		const duplicate = reader(series, [
			episode(101, 1, 1),
			episode(101, 1, 2),
			episode(201, 2, 1),
			episode(202, 2, 2),
		]);
		await expect(
			readSonarrSeasonInventory(duplicate.request, 42, performance.now() + 5000),
		).rejects.toThrow("Unproven Sonarr episode identity");
	});

	it("rejects a foreign-series row when inventory counts otherwise match", async () => {
		const foreign = reader(series, [
			episode(101, 1, 1),
			episode(102, 1, 2),
			{ ...episode(201, 2, 1), seriesId: 99 },
			episode(202, 2, 2),
		]);
		await expect(
			readSonarrSeasonInventory(foreign.request, 42, performance.now() + 5000),
		).rejects.toThrow("Unproven Sonarr episode identity");

		const incomplete = reader(
			{
				...series,
				seasons: [
					{
						seasonNumber: 1,
						monitored: true,
						statistics: { episodeCount: 3, totalEpisodeCount: 3 },
					},
				],
			},
			[episode(101, 1, 1), episode(102, 1, 2)],
		);
		await expect(
			readSonarrSeasonInventory(incomplete.request, 42, performance.now() + 5000),
		).rejects.toThrow();

		const changing = reader();
		const original = changing.request;
		let read = 0;
		changing.request = vi.fn(async (path, remainingMs) => {
			read++;
			if (read === 5) return json([episode(101, 1, 1), episode(103, 1, 3)]);
			return original(path, remainingMs);
		});
		await expect(
			readSonarrSeasonInventory(changing.request, 42, performance.now() + 5000),
		).rejects.toThrow();
	});

	it("rejects an unsupported Sonarr version using only the status response", async () => {
		const wrongVersion = reader();
		wrongVersion.request = vi.fn(async (path, _remainingMs) =>
			path === "/api/v3/system/status"
				? json({ appName: "Sonarr", version: "5.0.0.3040" })
				: json([]),
		);
		await expect(
			readSonarrSeasonInventory(wrongVersion.request, 42, performance.now() + 5000),
		).rejects.toThrow("Unsupported Sonarr inventory version");
		expect(wrongVersion.request).toHaveBeenCalledTimes(1);
		expect(wrongVersion.request).toHaveBeenCalledWith("/api/v3/system/status", expect.any(Number));
	});
});
