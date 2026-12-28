import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../prisma.js";
import { fingerprintJellyfinEpisodeRows } from "../jellyfin-generation-metadata.js";
import {
	canUsePostgresPublication,
	createPostgresPublicationCheckpoint,
	fingerprintOrderedPostgresEpisodes,
	hasPostgresPassEquality,
	writePostgresEpisodes,
	writePostgresWatches,
} from "../jellyfin-publication-postgres.js";

const row = {
	showTmdbId: 1,
	seasonNumber: 0,
	episodeNumber: 0,
	jellyfinId: "ep'\n☕",
	title: "🚀",
	watched: false,
	watchedByUsers: '["two"]',
	lastWatchedAt: null,
};
const provenance = { instanceId: "instance", connectionGeneration: 3, identityGeneration: 2 };
function fixture() {
	const packets: string[] = [];
	const execute = vi.fn(async (query: Prisma.Sql) => {
		expect(query.values).toHaveLength(1);
		expect(query.text).toContain("json_to_recordset");
		const packet = String(query.values[0]);
		expect(Buffer.byteLength(packet)).toBeLessThanOrEqual(1048576);
		packets.push(packet);
		return JSON.parse(packet).length;
	});
	const fallback = vi.fn(async () => ({ count: 1 }));
	const tx = {
		$executeRaw: execute,
		jellyfinEpisodeCache: { createMany: fallback },
		jellyfinNativeWatchRow: { createMany: fallback },
	} as unknown as Prisma.TransactionClient;
	return { tx, packets, execute, fallback };
}
describe("PostgreSQL inline inserts", () => {
	it.each(["postgres", "postgresql"])("requires matching %s configuration and driver", (scheme) => {
		const db = `${scheme}://127.0.0.1/private`;
		const client = { _activeProvider: "postgresql" };
		expect(canUsePostgresPublication(client, db, db)).toBe(true);
		for (const url of [undefined, "file:a", "postgresql://", `${db}/other`])
			expect(canUsePostgresPublication(client, url, db)).toBe(false);
		expect(canUsePostgresPublication({}, db, db)).toBe(false);
		expect(canUsePostgresPublication({ _activeProvider: "sqlite" }, db, db)).toBe(false);
		expect(canUsePostgresPublication(client, undefined, undefined)).toBe(false);
	});
	it.each([0, 1, 99, 100, 101, 499, 500, 501, 999, 1000, 1001])(
		"writes exactly %i episodes in bounded packets",
		async (n) => {
			const { tx, packets } = fixture();
			await writePostgresEpisodes(
				tx,
				provenance,
				Array.from({ length: n }, (_, i) => ({
					...row,
					episodeNumber: i,
					names: new Set(["private"]),
				})),
			);
			expect(packets).toHaveLength(Math.ceil(n / 1000));
			const rows = packets.flatMap((x) => JSON.parse(x));
			expect(rows).toHaveLength(n);
			expect(new Set(rows.map((r) => r.id)).size).toBe(n);
			if (n) expect(rows[0]).toEqual({ ...row, ...provenance, id: expect.any(String) });
		},
	);
	it("bounds UTF-8 bytes and chooses a single oversized fallback before dispatch", async () => {
		const { tx, packets, fallback } = fixture();
		await writePostgresEpisodes(tx, provenance, [
			{ ...row, title: "界".repeat(200000) },
			{ ...row, title: "界".repeat(200000) },
			{ ...row, title: "界".repeat(360000) },
		]);
		expect(packets).toHaveLength(2);
		expect(fallback).toHaveBeenCalledTimes(1);
	});
	it("preserves nullable native fields and dates", async () => {
		const { tx, packets } = fixture();
		const observedAt = new Date("2026-01-01T10:01:02.123+04:00");
		const watch = {
			userKeyDigest: "digest",
			libraryId: "library",
			seriesId: "show",
			jellyfinId: "k",
			seasonNumber: 1,
			episodeNumber: 2,
			played: false,
			lastPlayedAt: null,
			playCount: 0,
		};
		await writePostgresWatches(tx, { ...provenance, observedAt, runId: "r" }, [
			watch,
			{ ...watch, playCount: null, lastPlayedAt: observedAt },
		]);
		const data = JSON.parse(packets[0]!);
		expect(data[0]).toEqual({
			...watch,
			...provenance,
			observedAt: observedAt.toISOString(),
			runId: "r",
			id: expect.any(String),
		});
		expect(data[1]).toMatchObject({ playCount: null, lastPlayedAt: observedAt.toISOString() });
	});
	it.each(["short", "uncertain"])("aborts without retry after a %s result", async (failure) => {
		const { tx, execute, fallback } = fixture();
		if (failure === "short") execute.mockResolvedValueOnce(0);
		else execute.mockRejectedValueOnce(new Error("lost response"));
		await expect(writePostgresEpisodes(tx, provenance, [row])).rejects.toThrow();
		expect(execute).toHaveBeenCalledTimes(1);
		expect(fallback).not.toHaveBeenCalled();
	});
	it("rejects nonfinite values before serialization can turn them into null", async () => {
		const { tx, execute } = fixture();
		for (const invalid of [
			{ episodeNumber: NaN },
			{ lastWatchedAt: new Date(NaN) },
			{ showTmdbId: 2 ** 32 },
			{ watched: 0 as unknown as boolean },
		]) {
			await expect(
				writePostgresEpisodes(tx, provenance, [{ ...row, ...invalid }]),
			).rejects.toThrow();
		}
		expect(execute).not.toHaveBeenCalled();
	});
});

describe("cooperative PostgreSQL computation", () => {
	const stage = (index: number) => ({
		userKeyDigest: String(index % 6),
		jellyfinId: `episode-${index}`,
		seriesId: 'series-\\\n"',
		seasonNumber: index % 4,
		episodeNumber: index,
		played: index % 2 === 0,
		playCount: index % 3 ? index : null,
		lastPlayedAt: index % 4 ? new Date(1234567800000 + index) : null,
	});
	type Stage = ReturnType<typeof stage>;
	// Independent copy of the synchronous V3 contract, including stable locale ties.
	const canonical = (rows: Stage[]) =>
		JSON.stringify(
			rows
				.map((item) => [
					item.userKeyDigest,
					item.jellyfinId,
					item.seriesId,
					item.seasonNumber,
					item.episodeNumber,
					item.played,
					item.playCount,
					item.lastPlayedAt?.toISOString() ?? null,
				])
				.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
		);
	const checkpoint = () => undefined;
	it("preserves multiplicity, reordering, replay differences and stable locale ties", async () => {
		const first = stage(1);
		const other = stage(2);
		const composed = { ...first, jellyfinId: "\u00e9" };
		const decomposed = { ...first, jellyfinId: "e\u0301" };
		const pairs: [Stage[], Stage[]][] = [
			[[], []],
			[[first], []],
			[
				[first, other],
				[other, first],
			],
			[
				[first, first, other],
				[other, first, first],
			],
			[
				[first, first, other],
				[first, other, other],
			],
			[
				[composed, decomposed],
				[decomposed, composed],
			],
			[[first], [{ ...first, lastPlayedAt: null }]],
			[[first], [{ ...first, playCount: null }]],
			[[first], [{ ...first, played: !first.played }]],
			[[first], [{ ...first, userKeyDigest: "" }]],
			[[first], [{ ...first, seriesId: "changed" }]],
			[[first], [{ ...first, episodeNumber: 9 }]],
			[[first], [{ ...first, seasonNumber: 9 }]],
			[[first], [{ ...first, jellyfinId: "changed" }]],
		];
		for (const [left, right] of pairs)
			expect(await hasPostgresPassEquality(left, right, checkpoint)).toBe(
				canonical(left) === canonical(right),
			);
	});
	it("yields to another turn and still checks a difference at the end", async () => {
		const left = Array.from({ length: 4097 }, (_, i) => stage(i));
		const right = left.slice().reverse();
		const snapshot = right.slice();
		let turns = 0;
		let steps = 0;
		const yieldSometimes = () =>
			++steps % 4096 === 0
				? new Promise<void>((resolve) =>
						setImmediate(() => {
							turns++;
							resolve();
						}),
					)
				: undefined;
		expect(await hasPostgresPassEquality(left, right, yieldSometimes)).toBe(true);
		expect(turns).toBeGreaterThan(10);
		expect(right).toEqual(snapshot);
		const end = { ...stage(5000), userKeyDigest: "zzz" };
		expect(
			await hasPostgresPassEquality(
				[...left, end],
				[...right, { ...end, lastPlayedAt: new Date(0) }],
				yieldSometimes,
			),
		).toBe(false);
	});
	it("keeps the exact canonical bytes across ordered coordinate and page boundaries", async () => {
		const rows = Array.from({ length: 1025 }, (_, i) => ({
			...row,
			showTmdbId: 1 + Math.floor(i / 512),
			seasonNumber: Math.floor(i / 128) % 4,
			episodeNumber: i % 128,
			lastWatchedAt: i % 2 ? new Date(1234567000000 + i) : null,
			watchedByUsers: i % 3 ? '["z","a","a"]' : "[]",
			id: String(1025 - i),
		}));
		for (const n of [0, 1, 499, 500, 501, 1024, 1025]) {
			const page = rows.slice(0, n);
			expect(await fingerprintOrderedPostgresEpisodes(page, checkpoint)).toBe(
				fingerprintJellyfinEpisodeRows(page),
			);
		}
		for (const bad of [
			rows[1024]!,
			rows[1023]!,
			{ ...row, showTmdbId: Number.NaN },
			{ ...row, showTmdbId: 5.5 },
		])
			await expect(
				fingerprintOrderedPostgresEpisodes([...rows, bad], checkpoint),
			).rejects.toThrow();
	});
	it("checks cancellation on both sides of a real event-loop turn", async () => {
		let aborted = false;
		const check = vi.fn(() => {
			if (aborted) throw Error("stopped");
		});
		const tick = createPostgresPublicationCheckpoint(check);
		setImmediate(() => {
			aborted = true;
		});
		await expect(tick(true)).rejects.toThrow("stopped");
		expect(check).toHaveBeenCalledTimes(2);
		expect(() => tick(true)).toThrow("stopped");
	});
	it("interrupts both computations at a checkpoint", async () => {
		const stop = () => Promise.reject(new Error("cancelled"));
		await expect(hasPostgresPassEquality([stage(1)], [stage(1)], stop)).rejects.toThrow(
			"cancelled",
		);
		await expect(fingerprintOrderedPostgresEpisodes([row], stop)).rejects.toThrow("cancelled");
	});
});
