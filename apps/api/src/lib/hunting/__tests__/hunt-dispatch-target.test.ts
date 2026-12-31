import { describe, expect, it } from "vitest";
import {
	huntSonarrBlockingClaims,
	huntSonarrOverlap,
	normalizeHuntSonarrTarget,
} from "../hunt-dispatch-target.js";

describe("normalized Sonarr effect scope", () => {
	it("keeps Specials distinct from non-applicable scope fields", () => {
		expect(normalizeHuntSonarrTarget({ kind: "series", seriesId: 1 })).toEqual({
			target: "SERIES",
			seriesId: 1,
			seasonNumber: -1,
			episodeId: -1,
		});
		expect(normalizeHuntSonarrTarget({ kind: "season", seriesId: 1, seasonNumber: 0 })).toEqual({
			target: "SEASON",
			seriesId: 1,
			seasonNumber: 0,
			episodeId: -1,
		});
		expect(
			normalizeHuntSonarrTarget({ kind: "episode", seriesId: 1, seasonNumber: 0, episodeId: 47 }),
		).toEqual({
			target: "EPISODE",
			seriesId: 1,
			seasonNumber: 0,
			episodeId: 47,
		});
	});

	it("rejects absent identifiers and numbers outside the provider integer contract", () => {
		expect(() => normalizeHuntSonarrTarget({ kind: "series", seriesId: 0 })).toThrow();
		expect(() =>
			normalizeHuntSonarrTarget({ kind: "season", seriesId: 3, seasonNumber: -1 }),
		).toThrow();
		expect(() =>
			normalizeHuntSonarrTarget({
				kind: "episode",
				seriesId: 3,
				seasonNumber: 0,
				episodeId: 2147483648,
			}),
		).toThrow();
	});

	it("checks both directions of overlap and remains scoped to the Sonarr family", () => {
		expect(huntSonarrOverlap(normalizeHuntSonarrTarget({ kind: "series", seriesId: 1 }))).toEqual({
			provider: "SONARR",
			seriesId: 1,
		});
		expect(
			huntSonarrOverlap(
				normalizeHuntSonarrTarget({ kind: "season", seriesId: 1, seasonNumber: 0 }),
			),
		).toEqual({
			provider: "SONARR",
			seriesId: 1,
			OR: [{ target: "SERIES" }, { target: { in: ["SEASON", "EPISODE"] }, seasonNumber: 0 }],
		});
		expect(
			huntSonarrOverlap(
				normalizeHuntSonarrTarget({ kind: "episode", seriesId: 1, seasonNumber: 0, episodeId: 47 }),
			),
		).toEqual({
			provider: "SONARR",
			OR: [
				{ target: "SERIES", seriesId: 1 },
				{ target: "SEASON", seriesId: 1 },
				{ target: "EPISODE", episodeId: 47 },
			],
		});
	});
});

describe("Hunting claim cooldown", () => {
	const target = normalizeHuntSonarrTarget({
		kind: "episode",
		seriesId: 3,
		seasonNumber: 1,
		episodeId: 47,
	});
	const now = 1_800_000_000_000n;
	const binding = {
		ownerId: "owner",
		instanceId: "tv",
		connectionWitness: "connection",
		incarnation: "installation",
	};

	it("treats zero as never re-search and leaves all uncertain phases held", () => {
		const where = huntSonarrBlockingClaims(target, now, 0, binding);
		expect(where).toEqual({
			OR: [
				{
					provider: "SONARR",
					seriesId: target.seriesId,
					phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
				},
				{ provider: "SONARR", NOT: binding, phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
				{
					AND: [
						huntSonarrOverlap(target),
						{
							OR: [{ phase: { in: ["PREPARED", "DISPATCH_MARKED"] } }, { phase: "ACKNOWLEDGED" }],
						},
					],
				},
			],
		});
	});

	it("expires only a previously acknowledged and dated claim after the full configured period", () => {
		const where = huntSonarrBlockingClaims(target, now, 3, binding);
		expect(where).toEqual({
			OR: [
				{
					provider: "SONARR",
					seriesId: target.seriesId,
					phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
				},
				{ provider: "SONARR", NOT: binding, phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
				{
					AND: [
						huntSonarrOverlap(target),
						{
							OR: [
								{ phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
								{
									phase: "ACKNOWLEDGED",
									OR: [
										{ NOT: binding },
										{ providerCommandId: null },
										{ providerCommandId: { lte: 0 } },
										{ acknowledgedAtMs: null },
										{ acknowledgedAtMs: { lte: 0n } },
										{ acknowledgedAtMs: { gte: now - 259_200_000n } },
									],
								},
							],
						},
					],
				},
			],
		});
	});

	it("declines an invalid configured cooldown or time input", () => {
		expect(() => huntSonarrBlockingClaims(target, now, -1, binding)).toThrow(
			"Invalid Hunting claim cooldown",
		);
		expect(() => huntSonarrBlockingClaims(target, now, 1.5, binding)).toThrow(
			"Invalid Hunting claim cooldown",
		);
		expect(() => huntSonarrBlockingClaims(target, -1n, 1, binding)).toThrow(
			"Invalid Hunting claim cooldown",
		);
	});

	it("keeps a new season out of the same series while a previous season send is unsettled", () => {
		const season = normalizeHuntSonarrTarget({ kind: "season", seriesId: 3, seasonNumber: 2 });
		expect(huntSonarrBlockingClaims(season, now, 3, binding, [47, 48])).toMatchObject({
			OR: [
				{
					provider: "SONARR",
					seriesId: 3,
					phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
				},
				{ provider: "SONARR", NOT: binding, phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
				{
					AND: [
						{
							OR: [
								huntSonarrOverlap(season),
								{ provider: "SONARR", target: "EPISODE", episodeId: { in: [47, 48] } },
							],
						},
						{ OR: [expect.any(Object), expect.objectContaining({ phase: "ACKNOWLEDGED" })] },
					],
				},
			],
		});
	});
});
