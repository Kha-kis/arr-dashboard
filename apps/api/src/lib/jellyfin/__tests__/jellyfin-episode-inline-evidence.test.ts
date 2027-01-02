import { describe, expect, it, vi } from "vitest";
import { evidenceFingerprint } from "../../evidence-fingerprint.js";
import {
	fitsInlineEpisodeReadBudget,
	InlineEpisodeLimitError,
	readCompleteInlineEpisodes,
} from "../jellyfin-episode-inline-evidence.js";
import { fingerprintJellyfinEpisodeRows } from "../jellyfin-generation-metadata.js";

const item = (i: number) => ({
	id: i % 2 ? `cuid${i}` : `00000000-0000-4000-8000-${(`${i}`).padStart(12, "0")}`,
	instanceId: "one",
	showTmdbId: 42,
	seasonNumber: 1,
	episodeNumber: i,
	jellyfinId: `e${i}`,
	title: "Épisode",
	watched: i % 2 === 0,
	watchedByUsers: '["one"]',
	lastWatchedAt: i % 2 === 0 ? new Date("2025-06-01T00:00:00.123Z") : null,
	connectionGeneration: 1,
	identityGeneration: 1,
});
const page = (start: number, n: number) => Array.from({ length: n }, (_, i) => item(start + i));
function scan(pages: unknown[][], expected: number) {
	let i = 0;
	const query = vi.fn(async () =>
		i++ === 0
			? [{ found: pages.flat().length, ends: pages.filter((p) => p.length).map((p) => p.at(-1)) }]
			: [{ payload: JSON.stringify(pages[i - 2]) }],
	);
	return readCompleteInlineEpisodes({ $queryRaw: query } as never, "one", "owner", expected, true);
}
describe("bounded exact inline generation", () => {
	it("checks the encoded display budget before replacing a readable inline publication", async () => {
		const scope = { instanceId: "one", connectionGeneration: 1, identityGeneration: 1 };
		const row = { ...item(1), title: '界"\n'.repeat(150) };
		const check = () => undefined;
		const rows = Array(100_001).fill(row);
		expect(await fitsInlineEpisodeReadBudget(scope, rows, check)).toBe(true);
		// The title fits as JS characters, but exceeds the cap in escaped UTF-8.
		row.title = '界"\n'.repeat(180);
		expect(await fitsInlineEpisodeReadBudget(scope, rows, check)).toBe(false);
		expect(await fitsInlineEpisodeReadBudget(scope, Array(300_001).fill(item(1)), check)).toBe(
			false,
		);
	});

	it("conserves both fingerprints with tied coordinates across a page and mixed IDs", async () => {
		const rows = page(0, 501);
		const actual = await scan([rows.slice(0, 500), rows.slice(500)], 501);
		const expected = [...rows].sort((a, b) => a.id.localeCompare(b.id));
		expect(actual.rows).toEqual(expected);
		expect(actual.contentFingerprint).toBe(fingerprintJellyfinEpisodeRows(rows));
		expect(actual.rowFingerprint).toBe(evidenceFingerprint(expected));
	});
	it("confirms exhaustion and rejects omissions, surplus and duplicate IDs or coordinates", async () => {
		const full = page(0, 500);
		expect((await scan([full, []], 500)).rows).toHaveLength(500);
		const shifted = vi
			.fn()
			.mockResolvedValueOnce([{ found: 1, ends: [item(1)] }])
			.mockResolvedValue([{ payload: JSON.stringify([item(0)]) }]);
		await expect(
			readCompleteInlineEpisodes({ $queryRaw: shifted } as never, "one", "owner", 1, true),
		).rejects.toThrow("page boundary");
		await expect(scan([full, [item(500)]], 500)).rejects.toThrow();
		await expect(scan([full, []], 501)).rejects.toThrow();
		await expect(scan([full, [item(499)]], 501)).rejects.toThrow();
		await expect(scan([full, [{ ...item(500), id: item(0).id }]], 501)).rejects.toThrow();
		await expect(scan([[item(1), item(0)]], 2)).rejects.toThrow();
	});
	it("refuses capacity and an oversized page without returning a prefix", async () => {
		await expect(scan([], 300001)).rejects.toBeInstanceOf(InlineEpisodeLimitError);
		await expect(
			readCompleteInlineEpisodes(
				{
					$queryRaw: vi
						.fn()
						.mockResolvedValueOnce([{ found: 1, ends: [item(0)] }])
						.mockResolvedValue([{ payload: null }]),
				} as never,
				"one",
				"owner",
				1,
				false,
			),
		).rejects.toBeInstanceOf(InlineEpisodeLimitError);
		await expect(scan([page(0, 501)], 501)).rejects.toThrow();
	});
});
