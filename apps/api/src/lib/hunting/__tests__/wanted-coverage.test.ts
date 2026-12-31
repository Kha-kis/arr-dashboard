import { describe, expect, it, vi } from "vitest";
import {
	observeWantedCoverage,
	readBoundedSonarrMissingSelection,
	readConfirmedMonitoredMissingScope,
	readConfirmedSonarrMissingSelectionScope,
	readConfirmedWantedScope,
	selectWantedSeriesScope,
} from "../wanted-coverage.js";

const version = { appName: "Sonarr", version: "5.0.0.3041" };
const catalog = (ids: number[]) => ids.map((id) => ({ id }));
const wanted = (seriesId: number, ids: number[] = [123]) => ({
	page: 1,
	pageSize: 500,
	totalRecords: ids.length,
	records: ids.map((id) => ({ id, seriesId })),
});
const json = (x: unknown) => Response.json(x);
const witness = (ids = [2, 1]) => [
	json(version),
	json(catalog(ids)),
	json(catalog([...ids].reverse())),
];
const responses = (results: Response[]) => {
	const fetch = vi.fn(async (_path: string, _timeout: number): Promise<Response> => {
		const next = results.shift();
		if (!next) throw new Error("Synthetic extra request");
		return next;
	});
	return fetch;
};
describe("read-only Sonarr Wanted coverage", () => {
	it("uses a complete witnessed catalog to produce bounded scoped progress and wrap", async () => {
		const first = responses([...witness(), json(wanted(1)), json(wanted(1))]);
		const observation = await observeWantedCoverage(first, "connection", "missing");
		expect(observation).toMatchObject({
			status: "scoped",
			globalCoverage: "incomplete",
			catalogSeries: 2,
			seriesId: 1,
			observedEpisodes: 1,
			bookmark: { after: 1 },
			wrapped: false,
		});
		expect(first.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
			"/api/v3/system/status",
			"/api/v5/series",
			"/api/v5/series",
			"/api/v5/wanted/missing",
			"/api/v5/wanted/missing",
		]);
		expect(first.mock.calls[3]?.[0]).toContain("seriesIds=1");
		if (!observation.bookmark) throw new Error("No synthetic bookmark");
		const second = await observeWantedCoverage(
			responses([...witness(), json(wanted(2, [])), json(wanted(2, []))]),
			"connection",
			"missing",
			observation.bookmark,
		);
		expect(second).toMatchObject({
			status: "scoped",
			seriesId: 2,
			observedEpisodes: 0,
			wrapped: false,
		});
		if (!second.bookmark) throw new Error("No synthetic bookmark");
		const wrapped = await observeWantedCoverage(
			responses([...witness(), json(wanted(1)), json(wanted(1))]),
			"connection",
			"missing",
			second.bookmark,
		);
		expect(wrapped).toMatchObject({ status: "scoped", seriesId: 1, wrapped: true });
	});

	it("never advances a changed or malformed catalog witness", async () => {
		const changed = responses([json(version), json(catalog([1, 2])), json(catalog([1, 3]))]);
		expect(await observeWantedCoverage(changed, "c", "missing")).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "catalog-unavailable",
			bookmark: null,
		});
		expect(changed).toHaveBeenCalledTimes(3);
		const malformed = responses([json(version), json(catalog([1, 1]))]);
		expect(await observeWantedCoverage(malformed, "c", "missing")).toMatchObject({
			status: "unavailable",
			bookmark: null,
		});
		expect(malformed).toHaveBeenCalledTimes(2);
	});

	it("rejects a v4 diagnostic without changing the existing v3 hunting path", async () => {
		const fetch = responses([json({ ...version, version: "4.0.20.3014" })]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			reason: "unsupported-version",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each(["5.0.0.3041", "5.0.0.3119", "5.0.0.3190", "5.0.0.3250", "5.0.0.9876"])(
		"continues bounded Missing discovery after the reported version %s",
		async (reported) => {
			const status = () => json({ ...version, version: reported });
			const selector = responses([status(), new Response(null, { status: 503 })]);
			await expect(
				readBoundedSonarrMissingSelection(selector, performance.now() + 5000),
			).resolves.toMatchObject({
				status: "unavailable",
			});
			expect(selector.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
				"/api/v3/system/status",
				"/api/v5/wanted/missing",
			]);
		},
	);

	it.each(["5.0.0.3041", "5.0.0.3119", "5.0.0.3190", "5.0.0.3250", "5.0.0.9876"])(
		"observes Wanted membership after the reported version %s",
		async (reported) => {
			const diagnostics = responses([
				json({ ...version, version: reported }),
				json(catalog([1])),
				json(catalog([1])),
				json(wanted(1)),
				json(wanted(1)),
			]);
			await expect(
				observeWantedCoverage(diagnostics, "synthetic", "missing"),
			).resolves.toMatchObject({
				status: "scoped",
				seriesId: 1,
				observedEpisodes: 1,
			});
		},
	);

	it.each(["5.0.0.3119", "5.0.0.3190", "5.0.0.3250", "5.0.0.9876"])(
		"keeps %s outside the cutoff diagnostic",
		async (reported) => {
			const newer = responses([json({ ...version, version: reported })]);
			await expect(observeWantedCoverage(newer, "synthetic", "cutoff")).resolves.toMatchObject({
				status: "unavailable",
				reason: "unsupported-version",
			});
			expect(newer).toHaveBeenCalledExactlyOnceWith("/api/v3/system/status", expect.any(Number));
			const stock = responses([...witness([1]), json(wanted(1)), json(wanted(1))]);
			await expect(observeWantedCoverage(stock, "synthetic", "cutoff")).resolves.toMatchObject({
				status: "scoped",
			});
			expect(stock.mock.calls[3]?.[0]).toContain("/api/v5/wanted/cutoff");
		},
	);

	it("stops after the first status read when the bounded Missing selector sees an unsupported version", async () => {
		const fetch = responses([json({ ...version, version: "5.0.0.3040" })]);
		expect(await readBoundedSonarrMissingSelection(fetch, performance.now() + 5000)).toMatchObject({
			status: "unavailable",
			reason: "unsupported-version",
		});
		expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/v3/system/status", expect.any(Number));
	});

	it("rejects a provider ignoring seriesIds and still advances past the unavailable scope", async () => {
		const fetch = responses([...witness(), json(wanted(2))]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "scope-unavailable",
			seriesId: 1,
			bookmark: { after: 1 },
		});
		expect(fetch).toHaveBeenCalledTimes(4);
	});

	it("rejects same-total Wanted membership churn and does not report observed counts", async () => {
		const fetch = responses([...witness(), json(wanted(1, [123])), json(wanted(1, [234]))]);
		const result = await observeWantedCoverage(fetch, "c", "cutoff");
		expect(result).toMatchObject({ status: "unavailable", reason: "scope-unavailable" });
		expect(result).not.toHaveProperty("observedEpisodes");
		expect(fetch.mock.calls[3]?.[0]).toContain("/api/v5/wanted/cutoff?");
	});

	it("bounds response bytes even without a Content-Length header", async () => {
		const oversized = new Response(new Uint8Array(8 * 1024 * 1024 + 1));
		const fetch = responses([json(version), oversized]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			reason: "catalog-unavailable",
			bookmark: null,
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("projects a provider-sized catalog of 7,200 series within fixed bytes", async () => {
		const rows = Array.from({ length: 7200 }, (_, offset) => ({
			id: offset + 1,
			metadata: "x".repeat(715),
		}));
		const fetch = responses([
			json(version),
			json(rows),
			json(rows),
			json(wanted(1)),
			json(wanted(1)),
		]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			status: "scoped",
			catalogSeries: 7200,
			seriesId: 1,
			observedEpisodes: 1,
		});
	});

	it("refuses an incomplete JSON catalog before attempting a scoped observation", async () => {
		const fetch = responses([json(version), new Response('[{"id":1}')]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			status: "unavailable",
			reason: "catalog-unavailable",
			bookmark: null,
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("restarts a changed catalog before using the supplied bookmark", async () => {
		const old = await observeWantedCoverage(
			responses([...witness([1, 2]), json(wanted(1)), json(wanted(1))]),
			"c",
			"missing",
		);
		if (!old.bookmark) throw new Error("No synthetic bookmark");
		const changed = await observeWantedCoverage(
			responses([...witness([1, 3]), json(wanted(1)), json(wanted(1))]),
			"c",
			"missing",
			old.bookmark,
		);
		expect(changed).toMatchObject({ status: "scoped", seriesId: 1, bookmarkReset: true });
	});

	it("witnesses clamped pages and refuses a scope larger than the request budget", async () => {
		const page = (n: number, id: number) =>
			json({
				...wanted(1, [id]),
				page: n,
				pageSize: 1,
				totalRecords: 2,
			});
		const fetch = responses([...witness(), page(1, 10), page(2, 11), page(1, 11), page(2, 10)]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			status: "scoped",
			observedEpisodes: 2,
		});
		const tooLarge = responses([...witness(), json({ ...wanted(1), totalRecords: 3001 })]);
		expect(await observeWantedCoverage(tooLarge, "c", "missing")).toMatchObject({
			reason: "scope-unavailable",
		});
		expect(tooLarge).toHaveBeenCalledTimes(4);
	});

	it("refuses offset envelopes that cannot prove the selected scope", async () => {
		const fetch = responses([
			...witness(),
			json({ ...wanted(1), pageSize: 1, totalRecords: 2 }),
			json({ ...wanted(1), page: 2, pageSize: 1, totalRecords: 2 }),
		]);
		expect(await observeWantedCoverage(fetch, "c", "missing")).toMatchObject({
			status: "unavailable",
			reason: "scope-unavailable",
		});
		expect(fetch).toHaveBeenCalledTimes(5);
	});
});

describe("bounded wanted catalog cursor", () => {
	it("retains the current cycle bound when higher series arrive", () => {
		const first = selectWantedSeriesScope([10, 20, 30]);
		expect(first).toEqual({ seriesId: 10, cursor: { after: 10, through: 30 }, wrapped: false });
		const second = selectWantedSeriesScope([20, 30, 40], first?.cursor);
		expect(second).toEqual({ seriesId: 20, cursor: { after: 20, through: 30 }, wrapped: false });
		const last = selectWantedSeriesScope([20, 30, 40, 50], second?.cursor);
		expect(last).toEqual({ seriesId: 30, cursor: { after: 30, through: 30 }, wrapped: false });
		expect(selectWantedSeriesScope([20, 40, 50], last?.cursor)).toEqual({
			seriesId: 20,
			cursor: { after: 20, through: 50 },
			wrapped: true,
		});
	});

	it("returns no scope for an empty catalog", () => {
		expect(selectWantedSeriesScope([], { after: 20, through: 30 })).toBeNull();
	});
});

describe("confirmed Wanted scope projections", () => {
	const scopeReader = (frames: unknown[]) => {
		return async (_path: string, _maxBytes: number, consume: (chunk: Uint8Array) => void) => {
			const frame = frames.shift();
			if (!frame) throw new Error("Unexpected extra scope read");
			consume(new TextEncoder().encode(JSON.stringify(frame)));
		};
	};
	const episodePage = (rowIds: number[], monitored: boolean) => ({
		...wanted(1, rowIds),
		records: rowIds.map((id) => ({ id, seriesId: 1, monitored })),
	});
	const project = (raw: unknown) => {
		const monitored = (raw as { monitored?: unknown }).monitored;
		if (typeof monitored !== "boolean") throw new Error("Missing monitored witness");
		return monitored;
	};
	const agree = (first: boolean, second: boolean) => first === second;

	it("rejects changed policy fields even when the scoped IDs and size agree", async () => {
		const read = scopeReader([episodePage([123], true), episodePage([123], false)]);
		await expect(readConfirmedWantedScope(read, "missing", 1, project, agree)).rejects.toThrow(
			"Scoped membership or evidence changed",
		);
	});

	it("returns matched projected records by ID across differing response order", async () => {
		const read = scopeReader([episodePage([123, 124], true), episodePage([124, 123], true)]);
		expect(await readConfirmedWantedScope(read, "missing", 1, project, agree)).toEqual(
			new Map([
				[123, true],
				[124, true],
			]),
		);
	});
});

describe("monitored Sonarr Missing evidence", () => {
	const episode = {
		id: 123,
		seriesId: 1,
		seasonNumber: 0,
		episodeNumber: 2,
		airDateUtc: "2026-01-01T03:04:05Z",
		monitored: true,
		hasFile: false,
	};

	function scopeReader(...episodes: object[]) {
		return async (_path: string, _maxBytes: number, consume: (chunk: Uint8Array) => void) => {
			const record = episodes.shift();
			if (!record) throw new Error("Unexpected extra scope read");
			const page = { ...wanted(1), records: [record] };
			consume(new TextEncoder().encode(JSON.stringify(page)));
		};
	}

	it("witnesses the episode hierarchy and release date, including specials", async () => {
		const read = scopeReader({ ...episode, title: "Before" }, { ...episode, title: "After" });
		expect(await readConfirmedMonitoredMissingScope(read, 1)).toEqual(
			new Map([[123, { seasonNumber: 0, episodeNumber: 2, airDateUtc: episode.airDateUtc }]]),
		);
	});

	it.each([{ seasonNumber: 2 }, { episodeNumber: 4 }, { airDateUtc: "2027-01-01T03:04:05Z" }])(
		"rejects a changed selection witness even with an unchanged episode ID: %o",
		(change) => {
			const read = scopeReader(episode, { ...episode, ...change });
			return expect(readConfirmedMonitoredMissingScope(read, 1)).rejects.toThrow(
				"Scoped membership or evidence changed",
			);
		},
	);

	it.each([
		{ monitored: false },
		{ hasFile: true },
		{ hasFile: undefined },
		{ airDateUtc: null },
		{ airDateUtc: "2026-01-01T03:04:05" },
		{ seasonNumber: -1 },
		{ episodeNumber: 0.5 },
	])("refuses missing or contradictory eligibility evidence: %o", (change) => {
		const invalidEpisode = { ...episode, ...change };
		return expect(
			readConfirmedMonitoredMissingScope(scopeReader(invalidEpisode, invalidEpisode), 1),
		).rejects.toThrow();
	});
});

describe("Sonarr Missing selection scope", () => {
	const series = {
		id: 1,
		monitored: true,
		tags: [42, 10],
		qualityProfileId: 8,
		status: "continuing",
		year: 2024,
	};
	const page = {
		...wanted(1),
		records: [
			{
				id: 123,
				seriesId: 1,
				seasonNumber: 2,
				episodeNumber: 3,
				airDateUtc: "2026-01-01T03:04:05Z",
				monitored: true,
				hasFile: false,
			},
		],
	};

	function readScope(first: object, last: object) {
		const frames = [first, page, page, last];
		return vi.fn(async (_path: string, _maxBytes: number, consume: (chunk: Uint8Array) => void) => {
			const frame = frames.shift();
			if (!frame) throw new Error("Unexpected extra scope read");
			consume(new TextEncoder().encode(JSON.stringify(frame)));
		});
	}

	it("checks the current series policy on both sides of the Wanted comparison", async () => {
		const read = readScope(series, { ...series, tags: [10, 42] });
		expect(await readConfirmedSonarrMissingSelectionScope(read, 1)).toEqual({
			series: { qualityProfileId: 8, status: "continuing", tags: [10, 42], year: 2024 },
			episodes: new Map([
				[123, { seasonNumber: 2, episodeNumber: 3, airDateUtc: "2026-01-01T03:04:05Z" }],
			]),
		});
		expect(read.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
			"/api/v5/series/1",
			"/api/v5/wanted/missing",
			"/api/v5/wanted/missing",
			"/api/v5/series/1",
		]);
	});

	it("refuses a same-count membership change on a later page of a series", async () => {
		const firstRecord = page.records[0]!;
		const secondRecord = { ...firstRecord, id: 124, episodeNumber: 4 };
		const page1 = { ...page, pageSize: 1, totalRecords: 2 };
		const page2 = (record: typeof firstRecord) => ({ ...page1, page: 2, records: [record] });
		const frames = [series, page1, page2(secondRecord), page1, page2({ ...secondRecord, id: 125 })];
		const read = vi.fn(
			async (_path: string, _maxBytes: number, consume: (chunk: Uint8Array) => void) => {
				const frame = frames.shift();
				if (!frame) throw new Error("Unexpected extra scope read");
				consume(new TextEncoder().encode(JSON.stringify(frame)));
			},
		);
		await expect(readConfirmedSonarrMissingSelectionScope(read, 1)).rejects.toThrow(
			"Scoped membership or evidence changed",
		);
		expect(read).toHaveBeenCalledTimes(5);
	});

	it("accepts an explicitly empty tag set in the pinned provider's nullable representation", async () => {
		const read = readScope({ ...series, tags: null }, { ...series, tags: [] });
		expect((await readConfirmedSonarrMissingSelectionScope(read, 1)).series.tags).toEqual([]);
	});

	it.each([{ tags: [10, 11] }, { qualityProfileId: 9 }, { status: "ended" }, { year: 2025 }])(
		"rejects a change to selection policy while Wanted IDs stay fixed: %o",
		(change) => {
			const read = readScope(series, { ...series, ...change });
			return expect(readConfirmedSonarrMissingSelectionScope(read, 1)).rejects.toThrow(
				"Scoped series policy changed",
			);
		},
	);

	it.each([
		{ id: 2 },
		{ monitored: false },
		{ qualityProfileId: undefined },
		{ tags: undefined },
		{ status: "deleted" },
	])("refuses an unsupported or incomplete series before any Wanted read: %o", async (change) => {
		const read = readScope({ ...series, ...change }, series);
		await expect(readConfirmedSonarrMissingSelectionScope(read, 1)).rejects.toThrow();
		expect(read).toHaveBeenCalledTimes(1);
	});
});

describe("bounded Sonarr Missing traversal", () => {
	const policy = (id: number) => ({
		id,
		monitored: true,
		tags: [],
		qualityProfileId: 1,
		status: "continuing",
		year: 2020,
	});
	const episode = (seriesId: number, id: number) => ({
		id,
		seriesId,
		seasonNumber: 1,
		episodeNumber: id,
		airDateUtc: "2020-01-01T00:00:00Z",
		monitored: true,
		hasFile: false,
	});
	const budget = () => performance.now() + 8_000;
	const page = (
		records: { id: number; seriesId: number }[],
		totalRecords = records.length,
		page = 1,
	) => ({ page, pageSize: 500, totalRecords, records });
	const scope = (id: number, first = [episode(id, id)], second = first) => [
		json(policy(id)),
		json(page(first)),
		json(page(second)),
		json(policy(id)),
	];
	const nominate = (
		records: { id: number; seriesId: number }[],
		totalRecords = records.length,
		number = 1,
	) => [
		json(version),
		json(page(records, totalRecords, number)),
		json(page(records, totalRecords, number)),
	];
	const samePage = [episode(2, 2), episode(3, 3)];
	const fullPage = Array.from({ length: 500 }, (_, i) => episode(2, 1 + i));
	const base = "/api/v5/wanted/missing";

	it("accepts a compact double observation even when the global inventory exceeds the scoped cap", async () => {
		const fetch = responses([...nominate(fullPage, 342235), ...scope(2, fullPage)]);
		const outcome = await readBoundedSonarrMissingSelection(fetch, budget());
		expect(outcome).toMatchObject({
			status: "scoped",
			globalCoverage: "incomplete",
			seriesId: 2,
			cursor: { after: 2, through: 0 },
		});
		expect(fetch.mock.calls).toHaveLength(7);
		expect(fetch.mock.calls[1]?.[0]).toBe(
			`${base}?page=1&pageSize=500&sortKey=series.sortTitle&sortDirection=ascending&monitored=true`,
		);
		expect(fetch.mock.calls[2]?.[0]).toBe(fetch.mock.calls[1]?.[0]);
		expect(fetch.mock.calls[4]?.[0]).toContain("seriesIds=2");
		expect(fetch.mock.calls[5]?.[0]).toContain("seriesIds=2");
	});

	it("advances from an unavailable scope to a distinct one and wraps a confirmed end", async () => {
		const first = responses([...nominate(samePage), Response.json({}, { status: 404 })]);
		const held = await readBoundedSonarrMissingSelection(first, budget());
		expect(held).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "scope-unavailable",
			seriesId: 2,
			cursor: { after: 1, through: -2 },
		});
		if (!("cursor" in held)) throw new Error("Expected next nomination hint");
		const next = responses([...nominate(samePage), ...scope(3)]);
		expect(await readBoundedSonarrMissingSelection(next, budget(), held.cursor)).toMatchObject({
			status: "scoped",
			globalCoverage: "incomplete",
			seriesId: 3,
			cursor: { after: 1, through: 0 },
		});
	});

	it("uses a distinct page after one with no additional series", async () => {
		const next = responses([
			...nominate([episode(5, 501)], 501, 2),
			...scope(5, [episode(5, 501)]),
		]);
		expect(
			await readBoundedSonarrMissingSelection(next, budget(), { after: 2, through: 0 }),
		).toMatchObject({
			status: "scoped",
			seriesId: 5,
			cursor: { after: 1, through: 0 },
		});
		expect(next.mock.calls[1]?.[0]).toContain("page=2");
	});

	it("starts with page one for an older series-ID cursor", async () => {
		const fetch = responses([...nominate(samePage), ...scope(2)]);
		expect(
			await readBoundedSonarrMissingSelection(fetch, budget(), { after: 143, through: 6000 }),
		).toMatchObject({ status: "scoped", seriesId: 2 });
		expect(fetch.mock.calls[1]?.[0]).toContain("page=1");
	});

	it("discards same-total churn and advances no cursor from partial discovery", async () => {
		const fetch = responses([
			json(version),
			json(page(samePage)),
			json(page([episode(2, 2), episode(4, 3)])),
		]);
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "discovery-unavailable",
		});
		expect(fetch.mock.calls).toHaveLength(3);
		const partial = responses([json(version), json(page([episode(2, 2)], 5))]);
		expect(await readBoundedSonarrMissingSelection(partial, budget())).toMatchObject({
			status: "unavailable",
			reason: "discovery-unavailable",
		});
		expect(partial.mock.calls).toHaveLength(2);
	});

	it("refuses a scoped result when coherent nomination evidence is stale", async () => {
		const fetch = responses([...nominate(samePage), ...scope(2, [episode(2, 23)])]);
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "scope-unavailable",
			seriesId: 2,
			cursor: { after: 1, through: -2 },
		});
		expect(fetch.mock.calls).toHaveLength(7);
	});

	it("ignores tie ordering but refuses repeated episode identities", async () => {
		const fetch = responses([
			json(version),
			json(page(samePage)),
			json(page([...samePage].reverse())),
			...scope(2),
		]);
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toMatchObject({
			status: "scoped",
			seriesId: 2,
		});
		const duplicate = responses([json(version), json(page([episode(2, 2), episode(3, 2)]))]);
		expect(await readBoundedSonarrMissingSelection(duplicate, budget())).toMatchObject({
			status: "unavailable",
			reason: "discovery-unavailable",
		});
	});

	it("wraps an out-of-range coherent page only as a hint", async () => {
		const fetch = responses(nominate([], 1, 3));
		expect(
			await readBoundedSonarrMissingSelection(fetch, budget(), { after: 3, through: 0 }),
		).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "discovery-empty",
			cursor: { after: 1, through: 0 },
		});
		expect(fetch.mock.calls).toHaveLength(3);
	});

	it("does not issue a read after the operation's earlier deadline", async () => {
		const fetch = responses([json(version)]);
		expect(await readBoundedSonarrMissingSelection(fetch, performance.now() - 1)).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "provider-unavailable",
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("uses at most 17 reads and stops rather than adding pages for an overlarge scope", async () => {
		const projected = (start: number, length: number) =>
			Array.from({ length }, (_, i) => episode(2, start + i));
		const complete = Array.from({ length: 6 }, (_, i) =>
			json(page(projected(i * 500 + 1, 500), 3000, i + 1)),
		);
		const confirmed = Array.from({ length: 6 }, (_, i) =>
			json(page(projected(i * 500 + 1, 500), 3000, i + 1)),
		);
		const fetch = responses([
			...nominate(fullPage, 342235),
			json(policy(2)),
			...complete,
			...confirmed,
			json(policy(2)),
		]);
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toMatchObject({
			status: "scoped",
		});
		expect(fetch.mock.calls).toHaveLength(17);
		const oversized = responses([
			...nominate(fullPage, 342235),
			json(policy(2)),
			json(page(fullPage, 3001)),
		]);
		expect(await readBoundedSonarrMissingSelection(oversized, budget())).toMatchObject({
			status: "unavailable",
			reason: "scope-unavailable",
		});
		expect(oversized.mock.calls).toHaveLength(5);
	});

	it("advances only the hint past a stable oversized discovery page", async () => {
		const rows = fullPage.map((row) => ({ ...row, overview: "x".repeat(9000) }));
		const oversized = page(rows, 501);
		expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeGreaterThan(
			4 * 1024 * 1024,
		);
		const fetch = responses([json(version), json(oversized)]);
		const cursor = await readBoundedSonarrMissingSelection(fetch, budget());
		expect(cursor).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "discovery-page-too-large",
			cursor: { after: 2, through: 0 },
		});
		expect(fetch.mock.calls).toHaveLength(2);
		if (!("cursor" in cursor)) throw new Error("Expected next-page hint");
		const tail = episode(5, 501);
		const next = responses([...nominate([tail], 501, 2), ...scope(5, [tail])]);
		const found = await readBoundedSonarrMissingSelection(next, budget(), cursor.cursor);
		expect(found).toMatchObject({
			status: "scoped",
			seriesId: 5,
			globalCoverage: "incomplete",
			cursor: { after: 1, through: 0 },
		});
		expect(found.status === "scoped" ? [...found.scope.episodes.keys()] : []).toEqual([501]);
		expect(next.mock.calls).toHaveLength(7);
	});

	it("holds the position if the confirmation alone exceeds the response limit", async () => {
		const rows = fullPage.map((row) => ({ ...row, overview: "x".repeat(9000) }));
		const fetch = responses([json(version), json(page(fullPage, 501)), json(page(rows, 501))]);
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "discovery-unavailable",
		});
		expect(fetch.mock.calls).toHaveLength(3);
	});

	it("does not carry discovery progress across lost read allowance", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(json(version))
			.mockResolvedValueOnce(json(page(samePage)))
			.mockRejectedValueOnce(new Error("no reserved read allowance"));
		expect(await readBoundedSonarrMissingSelection(fetch, budget())).toEqual({
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "discovery-unavailable",
		});
		expect(fetch.mock.calls).toHaveLength(3);
	});
});
