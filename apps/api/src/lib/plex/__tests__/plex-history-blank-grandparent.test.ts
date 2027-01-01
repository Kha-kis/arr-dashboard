import { afterEach, expect, it, vi } from "vitest";
import { PlexClient } from "../plex-client.js";

type HistoryRow = Record<string, unknown>;

function historyRow(overrides: HistoryRow = {}): HistoryRow {
	return {
		historyKey: "/status/sessions/history/1",
		ratingKey: "142",
		parentRatingKey: "141",
		parentKey: "/library/metadata/141",
		grandparentRatingKey: "",
		grandparentKey: "/library/metadata/140",
		type: "episode",
		title: "Episode",
		viewedAt: 1_700_000_000,
		accountID: 1,
		librarySectionID: "7",
		...overrides,
	};
}

it("does not discard a competing season path", async () => {
	const [item] = await clientFor(historyRow({ parentKey: "/library/metadata/177" })).getHistory({
		requireComplete: true,
	});
	expect(item?.ratingKeyConflict).toBe(true);
});
it.each(["", "  "])(
	"preserves the canonical season path beside a blank direct field %#",
	async (direct) => {
		const [item] = await clientFor(
			historyRow({ parentRatingKey: direct, parentKey: "/library/metadata/177/children" }),
		).getHistory({ requireComplete: true });
		expect(item?.parentRatingKey).toBe("177");
	},
);

it("cannot turn a malformed history section into the current show section", async () => {
	const [item] = await clientFor(historyRow({ librarySectionID: [7] })).getHistory({
		requireComplete: true,
	});
	expect(item?.librarySectionID).toBe("");
});

function page(row: HistoryRow): Response {
	return new Response(
		JSON.stringify({
			MediaContainer: { offset: 0, size: 1, totalSize: 1, Metadata: [row] },
		}),
		{ headers: { "Content-Type": "application/json" } },
	);
}

function clientFor(...rows: HistoryRow[]): PlexClient {
	const fetchMock = vi.fn();
	for (const row of rows) fetchMock.mockResolvedValueOnce(page(row));
	vi.stubGlobal("fetch", fetchMock);
	return new PlexClient("http://plex.invalid", "synthetic-token", { warn: vi.fn() } as never);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

it.each(["", null, undefined])(
	"exposes a canonical movie key only as a positive fallback for %j",
	async (ratingKey) => {
		const client = clientFor(
			historyRow({ type: "movie", ratingKey, key: "/library/metadata/142" }),
		);
		const [item] = await client.getHistory({ requireComplete: true });
		expect(item).toMatchObject({ ratingKey: "142", ratingKeyFallback: true });
	},
);

it.each([
	"/library/metadata/142/children",
	"/library/metadata/142?x=1",
	"https://server/library/metadata/142",
	"/library/metadata/0",
])("does not infer a movie identity from %s", async (key) => {
	const client = clientFor(historyRow({ type: "movie", ratingKey: "", key }));
	const [item] = await client.getHistory({ requireComplete: true });
	expect(item?.ratingKey).toBe("");
});

it("preserves a null direct show field as an explicit blank instead of dropping the whole page", async () => {
	const [item] = await clientFor(historyRow({ grandparentRatingKey: null })).getHistory({
		requireComplete: true,
	});
	expect(item).toMatchObject({ grandparentRatingKey: "140", grandparentKeyFallback: true });
});

it.each(["movie", "episode"])("refuses a changed %s identity on the second pass", async (type) => {
	const row = historyRow({ type, ratingKey: "142", key: "/library/metadata/142" });
	const client = clientFor(row, { ...row, key: "/library/metadata/143" });
	const history = await client.getHistory({ requireComplete: true });
	await expect(client.verifyHistorySnapshot(history)).rejects.toThrow(/changed/);
});

it("derives a blank episode show ID only from its canonical same-level key", async () => {
	const history = await clientFor(historyRow()).getHistory({
		maxResults: 100_000,
		requireComplete: true,
	});
	expect(history[0]).toMatchObject({
		grandparentRatingKey: "140",
		grandparentKeyFallback: true,
	});
});

it.each(["/library/metadata/140/children", "/library/metadata/140?x=1", "/library/metadata/0"])(
	"leaves a blank show ID unresolved for a noncanonical key: %s",
	async (grandparentKey) => {
		const history = await clientFor(historyRow({ grandparentKey })).getHistory({
			maxResults: 100_000,
			requireComplete: true,
		});
		expect(history[0]?.grandparentRatingKey).toBe("");
		expect(history[0]?.grandparentKeyFallback).toBeUndefined();
	},
);

it("preserves ordinary omitted-field fallback behavior", async () => {
	const row = historyRow({
		grandparentRatingKey: undefined,
		grandparentKey: "/library/metadata/140/children",
	});
	const history = await clientFor(row).getHistory({ maxResults: 100_000, requireComplete: true });
	expect(history[0]?.grandparentRatingKey).toBe("140");
	expect(history[0]?.grandparentKeyFallback).toBeUndefined();
	expect(history[0]?.grandparentKeyDerived).toBe(true);
});
it("retains a children path as a contradiction check while the show stays blank", async () => {
	const row = historyRow({ grandparentKey: "/library/metadata/240/children" });
	const client = clientFor(row, { ...row, grandparentKey: "/library/metadata/140/children" });
	const history = await client.getHistory({ requireComplete: true });
	expect(history[0]?.grandparentRatingKey).toBe("");
	expect(history[0]?.grandparentKeyHint).toBe("240");
	await expect(client.verifyHistorySnapshot(history)).rejects.toThrow("changed");
});

it.each([
	"https://other.invalid/library/metadata/140",
	"/library/metadata/140?x=1",
	"/library/metadata/140/children/more",
	"/library/metadata/140junk",
	"/library/metadata/0",
	"/library/metadata/0140",
])("does not parse an omitted direct ID from an untrusted path %s", async (grandparentKey) => {
	const row = historyRow({ grandparentRatingKey: undefined, grandparentKey });
	const [item] = await clientFor(row).getHistory({ maxResults: 100_000, requireComplete: true });
	expect(item?.grandparentRatingKey).toBeUndefined();
});

it("preserves a nonblank direct show ID even when the canonical path differs", async () => {
	const history = await clientFor(historyRow({ grandparentRatingKey: "141" })).getHistory({
		maxResults: 100_000,
		requireComplete: true,
	});
	expect(history[0]?.grandparentRatingKey).toBe("141");
	expect(history[0]?.grandparentKeyFallback).toBeUndefined();
	expect(history[0]?.grandparentKeyConflict).toBe(true);
});

it.each([
	{ grandparentRatingKey: "140", grandparentKey: "/library/metadata/141" },
	{ grandparentRatingKey: undefined, grandparentKey: "/library/metadata/140" },
])("rejects a changed source of show identity on readback", async (change) => {
	const client = clientFor(historyRow({ grandparentRatingKey: "140" }), historyRow(change));
	const history = await client.getHistory({ maxResults: 100_000, requireComplete: true });
	await expect(client.verifyHistorySnapshot(history)).rejects.toThrow("changed");
});

it("rejects a changed fallback identity on complete history readback", async () => {
	const client = clientFor(historyRow(), historyRow({ grandparentKey: "/library/metadata/143" }));
	const history = await client.getHistory({ maxResults: 100_000, requireComplete: true });
	await expect(client.verifyHistorySnapshot(history)).rejects.toThrow("changed");
});
