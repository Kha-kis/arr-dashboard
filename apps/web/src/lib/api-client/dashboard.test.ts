import { historyResponseV2Schema } from "@arr/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, UnauthorizedError } from "./base";
import { fetchMultiInstanceHistory } from "./dashboard";

const response = {
	version: 2 as const,
	items: [],
	sources: [],
	pageInfo: { nextCursor: null, hasNextPage: false, matchingObservedCount: 0 },
};

describe("fetchMultiInstanceHistory", () => {
	beforeEach(() => vi.restoreAllMocks());

	it("uses the public route and serializes every request field, including false", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await fetchMultiInstanceHistory({
			limit: 7,
			cursor: "opaque cursor/token",
			startDate: "2026-09-01T00:00:00.000Z",
			endDate: "2026-09-01T23:59:59.999Z",
			search: "private title",
			service: "sonarr",
			instanceId: "instance-1",
			eventType: "grabbed",
			hideProwlarrRss: false,
		});
		const url = vi.mocked(fetch).mock.calls[0]?.[0];
		expect(String(url)).toBe(
			"/api/dashboard/history?limit=7&cursor=opaque+cursor%2Ftoken&startDate=2026-09-01T00%3A00%3A00.000Z&endDate=2026-09-01T23%3A59%3A59.999Z&search=private+title&service=sonarr&instanceId=instance-1&eventType=grabbed&hideProwlarrRss=false&includeProviderTotals=true",
		);
	});

	it("omits null optionals while sending limit, false, and later cursor explicitly", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await fetchMultiInstanceHistory({ limit: 1, cursor: null, hideProwlarrRss: false });
		expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toBe(
			"/api/dashboard/history?limit=1&hideProwlarrRss=false&includeProviderTotals=true",
		);
	});

	it.each([null, "opaque cursor/token"])(
		"keeps retained History readable on a pre-totals API with cursor %s",
		async (cursor) => {
			const get = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValueOnce(
					Response.json({ error: "History query is invalid." }, { status: 400 }),
				)
				.mockResolvedValueOnce(Response.json(response));

			await expect(
				fetchMultiInstanceHistory({ cursor, limit: 25, search: "a & b", hideProwlarrRss: false }),
			).resolves.toEqual(response);

			const path =
				"/api/dashboard/history?limit=25" +
				(cursor ? "&cursor=opaque+cursor%2Ftoken" : "") +
				"&search=a+%26+b&hideProwlarrRss=false";
			expect(get.mock.calls.map(([url]) => url)).toEqual([
				`${path}&includeProviderTotals=true`,
				path,
			]);
		},
	);

	it.each([
		[400, "History pagination cursor is invalid."],
		[400, "Bad Request"],
		[401, "History query is invalid."],
		[409, "History pagination cursor is stale."],
		[503, "History query is invalid."],
	] as const)("does not fall back for %i %s", async (status, error) => {
		const get = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ error }, { status }));
		await expect(fetchMultiInstanceHistory()).rejects.toMatchObject({ status });
		expect(get).toHaveBeenCalledTimes(1);
	});

	it("stops after one fallback and still validates the response", async () => {
		const rejectQuery = () =>
			Response.json({ error: "History query is invalid." }, { status: 400 });
		const get = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(rejectQuery())
			.mockResolvedValueOnce(rejectQuery())
			.mockResolvedValueOnce(rejectQuery())
			.mockResolvedValueOnce(Response.json({ version: 2 }));
		await expect(fetchMultiInstanceHistory()).rejects.toMatchObject({ status: 400 });
		expect(get).toHaveBeenCalledTimes(2);
		await expect(fetchMultiInstanceHistory()).rejects.toThrow("History response was invalid");
		expect(get).toHaveBeenCalledTimes(4);
	});

	it("validates success with the strict v2 schema and sanitizes malformed content", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ version: 2, secret: "private" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(fetchMultiInstanceHistory({ limit: 25, hideProwlarrRss: true })).rejects.toThrow(
			"History response was invalid",
		);
		expect(historyResponseV2Schema.safeParse(response).success).toBe(true);
	});

	it("keeps 401 as an authentication error rather than an empty result", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 401 }));
		await expect(
			fetchMultiInstanceHistory({ limit: 25, hideProwlarrRss: true }),
		).rejects.toBeInstanceOf(UnauthorizedError);
	});

	it("surfaces non-auth failures without exposing response details", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ error: "cursor-secret" }), {
				status: 503,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(fetchMultiInstanceHistory({ limit: 25, hideProwlarrRss: true })).rejects.toSatisfy(
			(error: unknown) => error instanceof ApiError && !String(error).includes("cursor-secret"),
		);
	});
});
