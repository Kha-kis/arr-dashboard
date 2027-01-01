import { describe, expect, it } from "vitest";
import type { ParsedFilters } from "../hunt-filters.js";
import { checkRadarrHuntQueue, readRadarrHuntNomination } from "../radarr-hunt-selection.js";

const released = "2023-01-01T00:00:00Z";
const nowMs = Date.parse("2026-12-31T00:00:00Z");
const filters: ParsedFilters = {
	filterLogic: "AND",
	monitoredOnly: true,
	includeTags: [5],
	excludeTags: [9],
	includeQualityProfiles: [3],
	excludeQualityProfiles: [],
	includeStatuses: ["released"],
	expandedStatuses: new Set(["released"]),
	yearMin: 2020,
	yearMax: 2025,
	ageThresholdDays: 90,
};
const missing = {
	id: 21,
	tmdbId: 1021,
	hasFile: false,
	movieFileId: 0,
	monitored: true,
	isAvailable: true,
	minimumAvailability: "released",
	status: "released",
	year: 2023,
	qualityProfileId: 3,
	tags: [5, 7],
	inCinemas: released,
	physicalRelease: released,
	digitalRelease: released,
	releaseDate: released,
};
const cutoff = { ...missing, hasFile: true, movieFileId: 621 };
const movieFile = { id: 621, qualityCutoffNotMet: true };
const ok = (body: unknown, bytes = 1200) => ({ status: 200, bytes, body });
const page = (records: unknown[], pageSize = 500, at = 1, totalRecords = records.length) =>
	ok({ page: at, pageSize, totalRecords, records });
const proof = (mode: "missing" | "upgrade" = "missing", version = "7.1.2.11103") => {
	const system = ok({ appName: "Radarr", version });
	const wanted = {
		...page([mode === "missing" ? missing : cutoff]),
		kind: mode === "missing" ? ("missing" as const) : ("cutoff" as const),
	};
	const movie = ok(mode === "missing" ? missing : { ...cutoff, movieFile });
	return {
		mode,
		nowMs,
		filters,
		movieId: 21,
		page: 1,
		versionReads: [system, system] as const,
		wantedReads: [wanted, wanted] as const,
		movieReads: [movie, movie] as const,
	};
};

describe("Radarr Wanted evidence", () => {
	it.each(["6.4.4.10685", "7.1.2.11103", "7.2.0.11156"])(
		"reads the observed v3 Missing and cutoff field shapes for %s",
		(version) => {
			expect(readRadarrHuntNomination(proof("missing", version))).toEqual({
				kind: "observed",
				mode: "missing",
				movieId: 21,
				tmdbId: 1021,
				movieFileId: 0,
			});
			expect(readRadarrHuntNomination(proof("upgrade", version))).toEqual({
				kind: "observed",
				mode: "upgrade",
				movieId: 21,
				tmdbId: 1021,
				movieFileId: 621,
			});
		},
	);

	describe.each(["missing", "upgrade"] as const)("%s Wanted page neighbors", (mode) => {
		const input = proof(mode);
		const nominee = mode === "missing" ? missing : cutoff;
		const neighbor = {
			...nominee,
			id: 22,
			tmdbId: 1022,
			movieFileId: mode === "missing" ? 0 : 622,
		};
		const { releaseDate: _releaseDate, ...undated } = neighbor;
		const read = (rows: unknown[]) => ({ ...page(rows), kind: input.wantedReads[0].kind });

		it.each([
			["null date", { ...neighbor, releaseDate: null }],
			["omitted date", undated],
			["deleted status", { ...neighbor, status: "deleted" }],
		] as const)("keeps an eligible nominee beside a row with %s", (_, row) => {
			const wanted = read([row, nominee]);
			expect(readRadarrHuntNomination({ ...input, wantedReads: [wanted, wanted] })).toEqual({
				kind: "observed",
				mode,
				movieId: nominee.id,
				tmdbId: nominee.tmdbId,
				movieFileId: nominee.movieFileId,
			});
		});

		it.each([
			["null date", { ...neighbor, releaseDate: null }],
			["omitted date", undated],
			["deleted status", { ...neighbor, status: "deleted" }],
		] as const)("withholds a nominee with %s even when exact reads agree", (_, row) => {
			const wanted = read([row, nominee]);
			const exact = ok(
				mode === "missing"
					? row
					: { ...row, movieFile: { ...movieFile, id: neighbor.movieFileId, movieId: neighbor.id } },
			);
			expect(
				readRadarrHuntNomination({
					...input,
					movieId: neighbor.id,
					wantedReads: [wanted, wanted],
					movieReads: [exact, exact],
				}),
			).toEqual({ kind: "withheld" });
		});

		it.each([
			["malformed date", { ...neighbor, releaseDate: "not-a-date" }],
			["unknown status", { ...neighbor, status: "unknown" }],
			["duplicate ID", { ...undated, id: nominee.id }],
			["duplicate TMDB ID", { ...undated, tmdbId: nominee.tmdbId }],
			["invalid identity", { ...neighbor, status: "deleted", id: 0 }],
			[
				"wrong file membership",
				{ ...undated, hasFile: !nominee.hasFile, movieFileId: nominee.hasFile ? 0 : 9 },
			],
		] as const)("withholds the page for %s beside an eligible nominee", (_, row) => {
			const wanted = read([row, nominee]);
			expect(readRadarrHuntNomination({ ...input, wantedReads: [wanted, wanted] })).toEqual({
				kind: "withheld",
			});
		});

		it("withholds when a noneligible neighbor changes between reads", () => {
			expect(
				readRadarrHuntNomination({
					...input,
					wantedReads: [
						read([{ ...neighbor, releaseDate: null }, nominee]),
						read([{ ...neighbor, releaseDate: null, qualityProfileId: 4 }, nominee]),
					],
				}),
			).toEqual({ kind: "withheld" });
		});
	});

	it("can inspect one complete late page without inferring global membership", () => {
		const late = { ...page([missing], 500, 685, 342001), kind: "missing" as const };
		expect(
			readRadarrHuntNomination({ ...proof(), page: 685, wantedReads: [late, late] }).kind,
		).toBe("observed");
	});

	it.each([
		["unavailable", { isAvailable: false }],
		["unmonitored", { monitored: false }],
		["profile drift", { qualityProfileId: 8 }],
		["tag drift", { tags: [7, 9] }],
		["metadata drift", { tmdbId: 2021 }],
		["retarget", { id: 22 }],
		["file drift", { hasFile: true, movieFileId: 23 }],
		["status drift", { status: "announced" }],
		["release drift", { releaseDate: "2025-01-01T00:00:00Z" }],
	] as const)("refuses %s between Wanted and either exact movie read", (_, patch) => {
		const input = proof();
		expect(
			readRadarrHuntNomination({
				...input,
				movieReads: [input.movieReads[0], ok({ ...missing, ...patch })],
			}).kind,
		).toBe("withheld");
	});

	it.each([
		["missing file object", undefined],
		["wrong file ID", { id: 622, qualityCutoffNotMet: true }],
		["wrong file owner", { ...movieFile, movieId: 22 }],
		["at cutoff", { id: 621, qualityCutoffNotMet: false }],
		["unproved cutoff", { id: 621 }],
	])("withholds Upgrade for %s despite Wanted cutoff membership", (_, wrong) => {
		const movie = ok({ ...cutoff, movieFile: wrong });
		expect(readRadarrHuntNomination({ ...proof("upgrade"), movieReads: [movie, movie] }).kind).toBe(
			"withheld",
		);
	});

	it("does not admit Upgrade merely because a movie has a file", () => {
		const input = proof("upgrade");
		expect(readRadarrHuntNomination({ ...input, wantedReads: proof().wantedReads }).kind).toBe(
			"withheld",
		);
		expect(
			readRadarrHuntNomination({ ...input, mode: "upgrade-all" } as unknown as typeof input).kind,
		).toBe("withheld");
	});

	it.each([
		page([missing, { ...missing }]),
		page([missing, { ...missing, id: 22 }]),
		page([missing], 250),
		page([missing], 500, 2),
		page([], 500, 1, 1),
		page([missing], 500, 1, 2),
		page([{ ...missing, tmdbId: 0 }]),
		page([{ ...missing, tags: [5, 5] }]),
		{ ...page([missing]), bytes: 16 * 1024 * 1024 },
		{ ...page([missing]), bytes: 0 },
		{ ...page([missing]), status: 503 },
	])("withholds incomplete, duplicate, malformed, or out-of-bounds Wanted data", (first) => {
		expect(
			readRadarrHuntNomination({
				...proof(),
				wantedReads: [
					{ ...first, kind: "missing" },
					{ ...first, kind: "missing" },
				],
			}).kind,
		).toBe("withheld");
	});

	it("requires repeated matching scope evidence, version and exact IDs", () => {
		const input = proof();
		expect(
			readRadarrHuntNomination({
				...input,
				wantedReads: [
					input.wantedReads[0],
					{ ...page([{ ...missing, status: "inCinemas" }]), kind: "missing" },
				],
			}).kind,
		).toBe("withheld");
		expect(
			readRadarrHuntNomination({
				...input,
				versionReads: [input.versionReads[0], proof("missing", "7.2.0.11156").versionReads[0]],
			}).kind,
		).toBe("withheld");
		expect(readRadarrHuntNomination(proof("missing", "8.0.0.1")).kind).toBe("withheld");
		expect(readRadarrHuntNomination({ ...input, movieId: 22 }).kind).toBe("withheld");
	});

	it("does not infer availability from a true flag below the declared minimum status", () => {
		const row = { ...missing, status: "inCinemas" };
		const wanted = { ...page([row]), kind: "missing" as const };
		const movie = ok(row);
		expect(
			readRadarrHuntNomination({
				...proof(),
				wantedReads: [wanted, wanted],
				movieReads: [movie, movie],
			}).kind,
		).toBe("withheld");
	});

	it("applies a configured age threshold to the supplied instant and honors exclusions under OR", () => {
		const ageOnly: ParsedFilters = {
			...filters,
			filterLogic: "OR",
			monitoredOnly: false,
			includeTags: [],
			includeQualityProfiles: [],
			includeStatuses: [],
			yearMin: null,
			yearMax: null,
		};
		const boundary = Date.parse(released) + 90 * 86_400_000;
		expect(
			readRadarrHuntNomination({ ...proof(), filters: ageOnly, nowMs: boundary - 1 }).kind,
		).toBe("withheld");
		expect(readRadarrHuntNomination({ ...proof(), filters: ageOnly, nowMs: boundary }).kind).toBe(
			"observed",
		);
		expect(
			readRadarrHuntNomination({
				...proof(),
				filters: { ...ageOnly, excludeTags: [5] },
				nowMs: boundary,
			}).kind,
		).toBe("withheld");
	});

	it("requires monitored, available, file-consistent and policy-eligible data even when all reads agree", () => {
		for (const fields of [
			{ monitored: false },
			{ isAvailable: false },
			{ movieFileId: 12 },
			{ movieFile },
			{ tags: [9] },
			{ qualityProfileId: 9 },
			{ year: 2010 },
			{ releaseDate: "2026-12-01T00:00:00Z" },
		]) {
			const row = { ...missing, ...fields };
			const input = proof();
			expect(
				readRadarrHuntNomination({
					...input,
					wantedReads: [
						{ ...page([row]), kind: "missing" },
						{ ...page([row]), kind: "missing" },
					],
					movieReads: [ok(row), ok(row)],
				}).kind,
			).toBe("withheld");
		}
	});
});

const queueRow = (id: number, movieId: number, status = "delay", downloadId?: string) => ({
	id,
	movieId,
	movie: { id: movieId },
	status,
	downloadId,
});
const filtered = (count: number) => page(count ? [{ status: "delay" }] : [], 1, 1, count);
const complete = (records: unknown[]) => page(records, 512);
const queueProof = (records: unknown[], threshold = 2, count = 0) => ({
	target: { movieId: 21, tmdbId: 1021 },
	threshold,
	activeRead: filtered(count),
	completeRead: complete(records),
});

describe("Radarr queue evidence", () => {
	it("accepts unrelated pending identities and checks independent active counts without summing them", () => {
		expect(
			checkRadarrHuntQueue(
				queueProof([queueRow(1, 43), queueRow(2, 44, "downloadClientUnavailable")], 2, 1),
			),
		).toEqual({ kind: "observed", activeCounts: [1, 1], unrelatedPending: 2 });
	});

	it.each(["delay", "downloadClientUnavailable", "downloading", "completed"])(
		"reports overlapping %s as conflict",
		(status) => {
			const downloadId =
				status === "downloading" || status === "completed" ? "download" : undefined;
			expect(checkRadarrHuntQueue(queueProof([queueRow(1, 21, status, downloadId)], 0))).toEqual({
				kind: "conflict",
			});
		},
	);

	it("checks both threshold observations and still checks overlap when the numeric cap is zero", () => {
		expect(checkRadarrHuntQueue(queueProof([], 1, 1))).toEqual({
			kind: "at-limit",
			source: "filtered",
			count: 1,
		});
		expect(checkRadarrHuntQueue(queueProof([queueRow(1, 43)], 1, 0))).toEqual({
			kind: "at-limit",
			source: "complete",
			count: 1,
		});
		expect(checkRadarrHuntQueue(queueProof([queueRow(1, 21)], 0, 1))).toEqual({ kind: "conflict" });
	});

	it.each([
		[queueRow(1, 44, "unknown")],
		[queueRow(1, 44, "delay", "contradiction")],
		[{ ...queueRow(1, 44), movie: { id: 45 } }],
		[queueRow(1, 44), queueRow(1, 45)],
		[queueRow(1, 44, "downloading", "same"), queueRow(2, 45, "completed", "same")],
		[{ ...queueRow(1, 44), movie: { id: 44, tmdbId: 0 } }],
		[{ ...queueRow(1, 44), movie: { id: 44, tmdbId: 1021 } }],
	])("withholds queue evidence with unresolved or contradictory identities", (...rows) => {
		expect(checkRadarrHuntQueue(queueProof(rows)).kind).toBe("withheld");
	});

	it("refuses incomplete or oversized pages, malformed active rows and invalid thresholds", () => {
		const input = queueProof([]);
		for (const changed of [
			{ ...input, completeRead: page([], 512, 1, 513) },
			{ ...input, completeRead: page([], 512, 1, 1) },
			{ ...input, completeRead: { ...complete([]), bytes: 900000 } },
			{ ...input, activeRead: page([{ status: "completed" }], 1, 1, 1) },
			{ ...input, threshold: -1 },
		]) {
			expect(checkRadarrHuntQueue(changed).kind).toBe("withheld");
		}
	});
});
