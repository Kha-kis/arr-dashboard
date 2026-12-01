import { describe, expect, it, vi } from "vitest";
import { observeWantedCoverage } from "../wanted-coverage.js";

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
