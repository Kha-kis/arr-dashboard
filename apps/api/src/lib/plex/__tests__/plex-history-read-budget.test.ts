import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateProviderCoverageReceipt } from "../../provider-observation/coverage-receipt.js";
import { collectSettledPlexCacheLiveEvidence } from "../plex-cache-refresher.js";
import { PlexClient } from "../plex-client.js";
import { collectWithinPlexBudget } from "../plex-collection-budget.js";

const log = {
	warn: vi.fn(),
	info: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
} as unknown as FastifyBaseLogger;
function dataClient(itemCount = 1, viewCount = 0): PlexClient {
	const settlementSections = [
		{
			key: "movies",
			uuid: "movies-uuid",
			title: "Movies",
			type: "movie",
			refreshing: false,
			scannedAt: 1_777_000_000,
			updatedAt: 1_777_000_100,
		},
	];
	const items = Array.from({ length: itemCount }, (_, index) => ({
		ratingKey: `movie-${index + 1}`,
		title: `Movie ${index + 1}`,
		type: "movie",
		viewCount,
		Guid: [{ id: `tmdb://${index + 42}` }],
	}));
	return {
		getActivities: vi.fn().mockResolvedValue([]),
		getLibrarySettlementSections: vi.fn().mockResolvedValue(settlementSections),
		getAccounts: vi.fn(async () => {
			return [{ id: 1, name: "Alice" }];
		}),
		getLibrarySections: vi
			.fn()
			.mockResolvedValue([{ key: "movies", title: "Movies", type: "movie" }]),
		getLibraryItems: vi.fn().mockResolvedValue(items),
		getLibraryItemsWithCoverage: vi.fn().mockResolvedValue({
			items,
			expectedRawCount: items.length,
			pagesAttempted: 1,
			pagesCompleted: 1,
			rawObserved: items.length,
			reason: null,
		}),
		getHistory: vi.fn().mockResolvedValue([]),
		verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
		getOnDeck: vi.fn().mockResolvedValue([]),
	} as unknown as PlexClient;
}

afterEach(() => vi.unstubAllGlobals());

describe("history work through the actual client and canonical collector", () => {
	for (const [size, gap, drift] of [
		[201, 0, "stable"],
		[201, 1, "stable"],
		[401, 1, "stable"],
		[1407, 1, "stable"],
		[201, 0, "second"],
		[201, 1, "before-deck"],
		[54047, 0, "stable"],
		[54047, 22703, "stable"],
	] as const) {
		it(`reads ${size} with ${gap} missing keys, ${drift}`, async () => {
			const large = size === 54047;
			const movieCount = large ? 3100 : 1;
			const movies = Array.from({ length: movieCount }, (_, i) => ({
				ratingKey: String(i + 1),
				title: `Movie ${i + 1}`,
				type: "movie",
				viewCount: i === 0 ? size : 0,
				Guid: [{ id: `tmdb://${i + 42}` }],
			}));
			const directory = {
				key: "movies",
				uuid: "movies-uuid",
				title: "Movies",
				type: "movie",
				refreshing: false,
				scannedAt: 1777000000,
				updatedAt: 1777000100,
			};
			let deckReads = 0;
			let walks = 0;
			let historyRequests = 0;
			let requests = 0;
			const response = (container: Record<string, unknown>) =>
				Response.json({ MediaContainer: container });
			vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
				const url = new URL(path);
				if (init.method !== "GET" || url.origin !== "https://plex.invalid")
					throw new Error("unexpected request");
				requests++;
				const offset = Number(url.searchParams.get("X-Plex-Container-Start"));
				const take = Number(url.searchParams.get("X-Plex-Container-Size"));
				if (url.pathname === "/activities") return response({ size: 0, Activity: [] });
				if (url.pathname === "/library/sections")
					return response({ size: 1, Directory: [directory] });
				if (url.pathname === "/accounts")
					return response({
						size: 6,
						Account: Array.from({ length: 6 }, (_, i) => ({ id: i + 1, name: `User ${i + 1}` })),
					});
				if (url.pathname === "/library/onDeck") {
					deckReads++;
					return response({ offset: 0, size: 0, totalSize: 0, Metadata: [] });
				}
				if (url.pathname === "/library/sections/movies/all") {
					const Metadata = movies.slice(offset, offset + take);
					return response({ offset, size: Metadata.length, totalSize: movieCount, Metadata });
				}
				if (url.pathname.startsWith("/library/metadata/")) {
					const Metadata = url.pathname
						.slice("/library/metadata/".length)
						.split(",")
						.map((key) => movies[Number(key) - 1]);
					return response({ size: Metadata.length, Metadata });
				}
				if (
					url.pathname !== "/status/sessions/history/all" ||
					take > 500 ||
					!take ||
					offset >= size
				)
					throw new Error("unexpected history page");
				historyRequests++;
				if (offset === 0) walks++;
				// The terminal recheck must see churn before on-deck even if it reverts afterwards.
				const changed =
					(drift === "second" && walks === 2) || (drift === "before-deck" && deckReads === 3);
				// A provider may still cap larger requested pages at 200.
				const k = Math.min(size - offset, take, size === 1407 ? 200 : take);
				const Metadata = Array.from({ length: k }, (_, j) => {
					const ix = offset + j;
					return {
						historyKey: `event-${ix}`,
						accountID: (ix % 6) + 1,
						librarySectionID: "movies",
						ratingKey: ix >= size - gap ? undefined : "1",
						title: "Movie 1",
						type: "movie",
						viewedAt: 1740000000 - ix + (changed && ix === 0 ? 4 : 0),
					};
				});
				return response({ offset, size: k, totalSize: size, Metadata });
			});
			const captured = vi.fn();
			const result = await collectWithinPlexBudget({ ...log, info: captured }, async (ctx) =>
				collectSettledPlexCacheLiveEvidence(
					new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx),
					"plex-1",
					log,
					{ beginTerminalCollection: ctx.beginTerminalCollection },
				),
			);
			const coverage = evaluateProviderCoverageReceipt(result.receipt);
			expect(coverage.domains?.get("library-inventory")).toMatchObject({
				availability: "current",
				valueSemantics: "exact",
			});
			expect(coverage.domains?.get("watch-attribution")?.valueSemantics).toBe(
				drift !== "stable" ? "unknown" : gap ? "lower-bound" : "exact",
			);
			const totals = captured.mock.calls.at(-1)?.[0];
			expect(totals.requests).toBe(requests);
			expect(totals.lastPass).toBe("terminal");
			expect(deckReads).toBe(4);
			if (drift !== "stable") {
				expect(result.kind).not.toBe("authoritative-snapshot");
				return;
			}
			const pages = large ? 109 : Math.ceil(size / 200);
			const verifies = gap ? 2 : 1;
			const capped = size === 1407 ? 6 : 0;
			expect(result.kind).toBe(gap ? "positive-observation" : "authoritative-snapshot");
			for (const phase of ["preliminary", "terminal"]) {
				expect(totals.passes[phase]).toMatchObject({
					read: { pages, rows: size, keyGaps: gap, duplicates: 0, cappedPages: capped },
					verify: {
						pages: pages * verifies,
						rows: size * verifies,
						keyGaps: gap * verifies,
						duplicates: 0,
						cappedPages: capped * verifies,
					},
					requests: {
						history: pages * (1 + verifies),
						accounts: 1,
						"on-deck": 2,
						library: 2 * Math.ceil(movieCount / 200),
						metadata: 2 * Math.ceil(movieCount / 50),
					},
				});
			}
			expect(walks).toBe(2 * (1 + verifies));
			expect(historyRequests).toBe(pages * walks);
			expect(requests).toBe(
				historyRequests + 19 + 4 * (Math.ceil(movieCount / 200) + Math.ceil(movieCount / 50)),
			);
			if (large) expect(requests).toBeLessThanOrEqual(1084);
		}, 25000);
	}
});

it.each(["capped", "reordered", "changed", "changed-total", "duplicate", "truncated"] as const)(
	"verifies the terminal %s history across server-capped pages",
	async (variant) => {
		const client = Object.create(PlexClient.prototype) as PlexClient;
		const total = 201;
		let pass = 0;
		const offsets: number[] = [];
		const outer = dataClient(1, total);
		Object.assign(client, {
			request: async (path: string) => {
				const start = Number(new URLSearchParams(path.split("?")[1]).get("X-Plex-Container-Start"));
				if (!start) pass++;
				offsets.push(start);
				const last = pass === 6;
				const k =
					last && start === 150 && variant === "truncated" ? 0 : Math.min(total - start, 75);
				const items = Array.from({ length: k }, (_, j) => {
					const raw = start + j;
					const ix = last && variant === "reordered" ? total - 1 - raw : raw;
					return {
						historyKey: `k-${last && variant === "duplicate" && ix === 150 ? 0 : ix}`,
						accountID: last && ix === 199 && variant === "changed" ? 2 : 1,
						librarySectionID: "movies",
						ratingKey: ix === 200 ? undefined : "movie-1",
						title: "Movie",
						type: "movie",
						viewedAt: 1700000000 - ix,
					};
				});
				return {
					MediaContainer: {
						offset: start,
						size: k,
						totalSize: last && start === 75 && variant === "changed-total" ? 202 : total,
						Metadata: items,
					},
				};
			},
		});
		outer.getHistory = client.getHistory.bind(client);
		outer.verifyHistorySnapshot = client.verifyHistorySnapshot.bind(client);
		const captured = vi.fn();
		const result = await collectWithinPlexBudget(
			{ ...log, info: captured },
			async (readContext) => {
				Object.assign(client, { readContext });
				return collectSettledPlexCacheLiveEvidence(outer, "plex-b", log, {
					beginTerminalCollection: readContext.beginTerminalCollection,
				});
			},
		);
		expect(pass).toBe(6);
		expect(offsets.slice(0, 9)).toEqual([0, 75, 150, 0, 75, 150, 0, 75, 150]);
		const details = captured.mock.calls.at(-1)?.[0].passes;
		expect(details.preliminary.verify.cappedPages).toBe(4);
		expect(details.terminal.verify.duplicates).toBe(variant === "duplicate" ? 1 : 0);
		const domain = evaluateProviderCoverageReceipt(result.receipt).domains?.get(
			"watch-attribution",
		);
		if (variant === "capped" || variant === "reordered") {
			expect(result.kind).toBe("positive-observation");
			expect(domain?.valueSemantics).toBe("lower-bound");
			expect(offsets).toHaveLength(18);
		} else {
			expect(result.kind).not.toBe("authoritative-snapshot");
			if (result.kind !== "unpublished") expect(domain?.valueSemantics).toBe("unknown");
		}
	},
);

it.each([400, 413, 416, 422, 401, 429, 503])(
	"uses a smaller page only for an explicit history range rejection (%i)",
	async (status) => {
		const requests: Array<[number, number]> = [];
		const size = 1407;
		vi.stubGlobal("fetch", async (path: string) => {
			const params = new URL(path).searchParams;
			const offset = Number(params.get("X-Plex-Container-Start"));
			const take = Number(params.get("X-Plex-Container-Size"));
			requests.push([offset, take]);
			if (take > 200) return new Response(null, { status });
			const Metadata = Array.from({ length: Math.min(take, size - offset) }, (_, i) => ({
				historyKey: `event-${offset + i}`,
				ratingKey: "1",
				type: "movie",
				viewedAt: 1740000000 - offset - i,
				accountID: 1,
			}));
			return Response.json({
				MediaContainer: { offset, size: Metadata.length, totalSize: size, Metadata },
			});
		});
		const captured = vi.fn();
		const work = collectWithinPlexBudget({ ...log, info: captured }, async (context) => {
			const client = new PlexClient("https://plex.invalid", "test", log, undefined, {}, context);
			const rows = await client.getHistory({ maxResults: 100000, requireComplete: true });
			await client.verifyHistorySnapshot(rows);
			return rows.length;
		});
		if ([400, 413, 416, 422].includes(status)) {
			await expect(work).resolves.toBe(size);
			expect(requests.slice(0, 3)).toEqual([
				[0, 200],
				[200, 500],
				[200, 200],
			]);
			expect(requests.filter(([, take]) => take > 200)).toHaveLength(1);
			expect(captured.mock.calls.at(-1)?.[0]).toMatchObject({
				requests: 17,
				passes: {
					preliminary: { read: { pages: 9, rows: size }, verify: { pages: 8, rows: size } },
				},
			});
		} else {
			await expect(work).rejects.toThrow(`HTTP ${status}`);
			expect(requests).toEqual([
				[0, 200],
				[200, 500],
			]);
		}
	},
);

it.each([1, 2])(
	"reports an expired history pass %i without later section failures",
	async (pass) => {
		vi.useFakeTimers();
		const capture = { ...log, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const client = dataClient();
		let reads = 0;
		try {
			const running = collectWithinPlexBudget(capture, async (ctx) => {
				client.getHistory = async () => {
					if (++reads !== pass) return [];
					ctx.onRequest("history");
					return new Promise((_, reject) =>
						ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }),
					);
				};
				return collectSettledPlexCacheLiveEvidence(client, "plex-timeout", capture, { ...ctx });
			});
			const rejected = expect(running).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(600_000);
			await rejected;
			expect(reads).toBe(pass);
			expect(capture.info).toHaveBeenCalledWith(
				expect.objectContaining({
					category: "plex-canonical-collection",
					lastRead: "history",
					outcome: "deadline-exceeded",
					lastPass: pass === 1 ? "preliminary" : "terminal",
				}),
				expect.any(String),
			);
			expect(client.getOnDeck).toHaveBeenCalledTimes(2 * (pass - 1));
			expect(capture.warn.mock.calls.flatMap(([event]) => event.category ?? [])).toEqual([]);
			expect(capture.error).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	},
);

it.each(["drift", "rate", "both", "slow"] as const)(
	"uses the first history failure by offset for publication (%s)",
	async (mode) => {
		const total = 10001;
		const client = dataClient(1, total);
		let pass = 0;
		let canceled = 0;
		if (mode === "slow") vi.useFakeTimers();
		vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
			const params = new URL(path).searchParams;
			const offset = Number(params.get("X-Plex-Container-Start"));
			const take = Number(params.get("X-Plex-Container-Size"));
			if (!offset) pass++;
			const verifying = pass % 2 === 0;
			if (mode === "slow" && pass === 4 && offset === 300) {
				const signal = init.signal;
				if (!signal) throw new Error("missing signal");
				await new Promise<void>((resolve, reject) => {
					const id = setTimeout(resolve, 10_000);
					signal.addEventListener(
						"abort",
						() => {
							clearTimeout(id);
							canceled++;
							reject(signal.reason);
						},
						{ once: true },
					);
				});
			}
			if (verifying && (mode === "rate" || mode === "both") && offset === 300)
				return new Response(null, { status: 429 });
			const count = Math.min(take, 100, total - offset);
			return Response.json({
				MediaContainer: {
					offset,
					size: count,
					totalSize: total + Number(verifying && mode !== "rate" && offset === 200),
					Metadata: Array.from({ length: count }, (_, j) => ({
						historyKey: String(offset + j + 1),
						accountID: 1,
						librarySectionID: "movies",
						ratingKey: "movie-1",
						title: "Movie 1",
						type: "movie",
						viewedAt: 1740000000 - offset - j,
					})),
				},
			});
		});
		const work = collectWithinPlexBudget(log, (ctx) => {
			if (mode === "slow") vi.advanceTimersByTime(592_000);
			const wire = new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx);
			client.getHistory = wire.getHistory.bind(wire);
			client.verifyHistorySnapshot = wire.verifyHistorySnapshot.bind(wire);
			return collectSettledPlexCacheLiveEvidence(client, "plex-test", log, { ...ctx });
		});
		if (mode === "slow") {
			// Consume the rejection immediately in the red control as well.
			const settled = work.catch(() => undefined);
			try {
				await vi.advanceTimersByTimeAsync(10_000);
				await settled;
			} finally {
				vi.useRealTimers();
			}
		}
		const result = await work;
		if (mode === "slow") expect(canceled).toBe(1);
		if (mode === "rate") {
			expect(result.kind).toBe("unpublished");
			return;
		}
		expect(result.kind).toBe("positive-observation");
		expect(
			evaluateProviderCoverageReceipt(result.receipt).domains?.get("watch-attribution")
				?.valueSemantics,
		).toBe("unknown");
		expect(pass).toBe(4);
	},
);
