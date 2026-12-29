import type { FastifyBaseLogger } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { PlexClient } from "../plex-client.js";
import { collectWithinPlexBudget } from "../plex-collection-budget.js";

const log = { info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const total = 20047;
const complete = { maxResults: 100000, requireComplete: true };

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

function server(cap: number, fault?: string) {
	const starts: number[] = [];
	const ends: number[] = [];
	let peak = 0;
	let calls = 0;
	let pass = 0;
	vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
		const url = new URL(path);
		if (url.pathname !== "/status/sessions/history/all" || init.method !== "GET") {
			throw new Error("Unexpected request");
		}
		const start = Number(url.searchParams.get("X-Plex-Container-Start"));
		const take = Number(url.searchParams.get("X-Plex-Container-Size"));
		if (!start) pass++;
		starts.push(start);
		peak = Math.max(peak, ++calls);
		try {
			await Promise.resolve();
			if (start === 200) await Promise.resolve();
			if (fault === "range" && take > 200) return new Response(null, { status: 416 });
			if (fault === "mixed" && pass === 2 && start === 300)
				return new Response(null, { status: 429 });
			if (fault === "rate" && start === 200) return new Response(null, { status: 429 });
			if (fault === "network" && start === 200) throw new TypeError("network unavailable");
			if (fault === "abort" && start >= 200) {
				const signal = init.signal;
				if (!signal) throw new Error("Missing cancellation signal");
				await new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			const n = Math.min(
				fault === "blip" && start === 0
					? 1
					: fault === "temporary" && (start === 200 || start === 250)
						? 50
						: cap,
				take,
				total - start,
			);
			const size =
				start !== 200
					? n
					: fault === "short"
						? n - 37
						: fault === "empty"
							? 0
							: fault === "over"
								? n + 1
								: n;
			const Metadata = Array.from({ length: size }, (_, i) => {
				const row = start + i;
				return {
					historyKey: fault === "duplicate" && row === 300 ? "event-99" : `event-${row}`,
					ratingKey: "1",
					type: "movie",
					viewedAt: 1740000000 - row,
					accountID: fault === "drift" && pass === 2 && row === 300 ? 2 : 1,
				};
			});
			return Response.json({
				MediaContainer: {
					offset: start === 200 && fault === "offset" ? 201 : start,
					size,
					totalSize:
						total +
						Number(start === 200 && (fault === "total" || (fault === "mixed" && pass === 2))),
					Metadata,
				},
			});
		} finally {
			ends.push(start);
			calls--;
		}
	});
	return {
		starts,
		ends,
		get peak() {
			return peak;
		},
		get active() {
			return calls;
		},
	};
}

it.each([
	[50, undefined],
	[100, undefined],
	[200, undefined],
	[200, "range"],
	[100, "short"],
] as const)("joins capped %i-row windows in order, including %s", async (cap, fault) => {
	const serverState = server(cap, fault);
	const history = await collectWithinPlexBudget(log, (ctx) =>
		new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
	);
	expect(history.map((row) => row.historyKey)).toEqual(
		Array.from({ length: total }, (_, i) => `event-${i}`),
	);
	expect(serverState.peak).toBe(4);
	expect(serverState.active).toBe(0);
	if (cap === 100)
		expect(serverState.ends.indexOf(300)).toBeLessThan(serverState.ends.indexOf(200));
	if (fault === "short") expect(serverState.starts.filter((v) => v === 263)).toHaveLength(1);
	const pages = Math.ceil(total / cap) + Number(fault === "short" || fault === "range");
	expect(serverState.starts).toHaveLength(pages);
	expect(log.info).toHaveBeenCalledWith(
		expect.objectContaining({
			requests: pages,
			passes: expect.objectContaining({
				preliminary: expect.objectContaining({
					read: expect.objectContaining({ pages, rows: total }),
				}),
			}),
		}),
		expect.any(String),
	);
});

it.each(["rate", "network", "empty", "over", "duplicate", "offset", "total"])(
	"stops after the rejected window and drains siblings on %s",
	async (fault) => {
		const probe = server(100, fault);
		await expect(
			collectWithinPlexBudget(log, (ctx) =>
				new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(
					complete,
				),
			),
		).rejects.toThrow();
		expect(probe.starts).toEqual([0, 100, 200, 300, 400, 500]);
		expect(probe.active).toBe(0);
	},
);

it("compares the complete second walk including a changed account in another range", async () => {
	const probe = server(100, "drift");
	await expect(
		collectWithinPlexBudget(log, async (ctx) => {
			const client = new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx);
			await client.verifyHistorySnapshot(await client.getHistory(complete));
		}),
	).rejects.toThrow(/history changed/);
	expect(probe.peak).toBe(4);
	expect(probe.starts).toHaveLength(2 * Math.ceil(total / 100));
});

it("cancels every in-flight read and schedules no further offsets", async () => {
	const controller = new AbortController();
	const probe = server(100, "abort");
	const work = collectWithinPlexBudget(
		log,
		(ctx) =>
			new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
		controller.signal,
	);
	await new Promise((resolve) => setImmediate(resolve));
	const rejected = expect(work).rejects.toThrow();
	controller.abort();
	await rejected;
	expect(probe.active).toBe(0);
	expect(probe.starts).toEqual([0, 100, 200, 300, 400, 500]);
});

it("leaves ordinary and uncapped reads serial", async () => {
	const plain = server(100);
	await new PlexClient("https://plex.invalid", "test", log).getHistory(complete);
	expect(plain.peak).toBe(1);
	const uncapped = server(500);
	await collectWithinPlexBudget(log, (ctx) =>
		new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
	);
	expect(uncapped.peak).toBe(1);
	expect(uncapped.starts.slice(0, 3)).toEqual([0, 200, 700]);
});

it("does not let one short probe shrink the remainder to one request per row", async () => {
	const probe = server(200, "blip");
	const rows = await collectWithinPlexBudget(log, (ctx) =>
		new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
	);
	expect(rows).toHaveLength(total);
	expect(probe.peak).toBe(1);
	expect(probe.starts.slice(0, 3)).toEqual([0, 1, 201]);
	expect(probe.starts).toHaveLength(1 + Math.ceil((total - 1) / 200));
});

it("recovers the original request size after two matching short pages", async () => {
	const probe = server(500, "temporary");
	const history = await collectWithinPlexBudget(log, (ctx) =>
		new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
	);
	expect(history).toHaveLength(total);
	expect(probe.starts.slice(0, 8)).toEqual([0, 200, 250, 300, 350, 400, 450, 950]);
	expect(probe.starts.length).toBeLessThanOrEqual(6 + Math.ceil(total / 500));
});

it("preserves the earliest verification failure if a later GET is rate limited", async () => {
	const probe = server(100, "mixed");
	await expect(
		collectWithinPlexBudget(log, async (ctx) => {
			const client = new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx);
			await client.verifyHistorySnapshot(await client.getHistory(complete));
		}),
	).rejects.toThrow("Plex history changed while it was being paged");
	expect(probe.starts.slice(-6)).toEqual([0, 100, 200, 300, 400, 500]);
	expect(probe.active).toBe(0);
});

it("releases non-OK history responses before reporting a failed window", async () => {
	const canceled = vi.fn();
	const serverState = server(100);
	const fetchPage = globalThis.fetch;
	vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
		const offset = Number(new URL(path).searchParams.get("X-Plex-Container-Start"));
		if (offset === 300)
			return new Response(new ReadableStream({ cancel: canceled }), { status: 429 });
		return fetchPage(path, init);
	});
	await expect(
		collectWithinPlexBudget(log, (ctx) =>
			new PlexClient("https://plex.invalid", "test", log, undefined, {}, ctx).getHistory(complete),
		),
	).rejects.toThrow(/429/);
	expect(serverState.active).toBe(0);
	expect(canceled).toHaveBeenCalledOnce();
});
