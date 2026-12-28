import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../prisma.js";
import {
	canUsePostgresPublication,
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
