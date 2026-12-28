import type { FastifyBaseLogger } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { PlexClient } from "../plex-client.js";

afterEach(() => vi.unstubAllGlobals());
const target = { mediaType: "movie" as const, tmdbId: 1 };
function read(partial: Record<string, unknown>) {
	const entry = { type: "movie", ratingKey: "101", Guid: [{ id: "tmdb://1" }], ...partial };
	const fetcher = vi.fn(
		async () =>
			new Response(JSON.stringify({ MediaContainer: { size: 1, Metadata: [entry] } }), {
				headers: { "Content-Type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetcher);
	const client = new PlexClient("http://synthetic.invalid", "test", {} as FastifyBaseLogger);
	return client.hasMetadataLabel("101", "Keep", target);
}
it.each([true, false])(
	"requires matching identity before using a label observation (%s)",
	async (present) => {
		const tags = present ? { Label: [{ tag: "Keep" }] } : {};
		expect(await read(tags)).toBe(present);
		for (const changed of [
			{ type: "show" },
			{ Guid: [{ id: "tmdb://99" }] },
			{ Guid: [] },
			{ Guid: [{ id: "tmdb://1" }, { id: "tmdb://99" }] },
			{ Guid: undefined },
			{ type: undefined },
		]) {
			await expect(read({ ...tags, ...changed })).rejects.toThrow();
		}
	},
);
