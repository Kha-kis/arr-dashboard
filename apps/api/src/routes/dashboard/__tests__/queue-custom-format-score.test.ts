import type { MultiInstanceQueueResponse } from "@arr/shared";
import { LidarrClient, RadarrClient, SonarrClient } from "arr-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { queueRoutes } from "../queue-routes.js";

it("exposes supported queue scores through the existing Sonarr and Radarr SDK reads", async () => {
	const formats = [{ id: 9, name: "Synthetic format" }];
	const sonarrContext = { seriesId: 12, customFormats: formats };
	const radarrContext = { movieId: 15, customFormats: formats };
	const records = {
		"sonarr.invalid": [
			{ id: 1, ...sonarrContext, customFormatScore: 27 },
			{ id: 2, ...sonarrContext, customFormatScore: -8 },
			{ id: 3, ...sonarrContext, customFormats: [], customFormatScore: 0 },
			{ id: 4, ...sonarrContext },
			{ id: 5, ...sonarrContext, customFormatScore: null },
			{ id: 6, ...sonarrContext, customFormatScore: "0" },
			{ id: 7, customFormatScore: 0 },
			{ id: 8, ...sonarrContext, customFormats: null, customFormatScore: 0 },
		],
		"radarr.invalid": [
			{ id: 11, ...radarrContext, customFormatScore: 39 },
			{ id: 12, ...radarrContext, customFormatScore: -12 },
			{ id: 13, ...radarrContext, customFormatScore: 0 },
			{ id: 14, ...radarrContext, customFormatScore: 1.5 },
			{ id: 15, ...radarrContext, customFormatScore: 2_147_483_648 },
			{ id: 16, ...radarrContext, customFormats: undefined, customFormatScore: 0 },
		],
		"lidarr.invalid": [{ id: 21, artistId: 3, ...radarrContext, customFormatScore: 16 }],
	};
	const fetch = vi.fn(async (url: URL, _options?: RequestInit) =>
		Response.json({ records: records[url.hostname as keyof typeof records] }),
	);
	vi.stubGlobal("fetch", fetch);
	const config = (provider: string) => ({
		baseUrl: `http://${provider}.invalid`,
		apiKey: "synthetic",
	});
	const clients = {
		SONARR: new SonarrClient(config("sonarr")),
		RADARR: new RadarrClient(config("radarr")),
		LIDARR: new LidarrClient(config("lidarr")),
	};
	const app = Fastify({ logger: false });
	try {
		app.decorateRequest("currentUser", null);
		app.addHook("preHandler", async (request) => {
			request.currentUser = { id: "fixture-owner" } as typeof request.currentUser;
		});
		app.decorate("prisma", {
			serviceInstance: {
				findMany: async () =>
					Object.keys(clients).map((service) => ({ id: service, label: service, service })),
			},
		} as unknown as FastifyInstance["prisma"]);
		app.decorate("arrClientFactory", {
			create: ({ id }: { id: keyof typeof clients }) => clients[id],
		} as unknown as FastifyInstance["arrClientFactory"]);
		app.register(queueRoutes, { prefix: "/api" });

		const response = await app.inject({ method: "GET", url: "/api/dashboard/queue" });
		expect(response.statusCode).toBe(200);
		const { instances, aggregated, totalCount } = response.json<MultiInstanceQueueResponse>();
		const expectedScores: Record<number, number> = {
			1: 27,
			2: -8,
			3: 0,
			7: 0,
			8: 0,
			11: 39,
			12: -12,
			13: 0,
			16: 0,
		};
		expect(totalCount).toBe(15);
		for (const rows of [aggregated, instances.flatMap((instance) => instance.data)]) {
			expect(rows.map((row) => row.id).sort((a, b) => Number(a) - Number(b))).toEqual([
				1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 16, 21,
			]);
			for (const row of rows) {
				if (Object.hasOwn(expectedScores, row.id)) {
					expect(row.customFormatScore).toBe(expectedScores[Number(row.id)]);
				} else {
					expect(row).not.toHaveProperty("customFormatScore");
				}
			}
		}
		expect(fetch.mock.calls.map(([url, options]) => [url.href, options?.method]).sort()).toEqual([
			["http://lidarr.invalid/api/v1/queue?pageSize=1000&includeUnknownArtistItems=true", "GET"],
			["http://radarr.invalid/api/v3/queue?pageSize=1000", "GET"],
			["http://sonarr.invalid/api/v3/queue?pageSize=1000&includeUnknownSeriesItems=true", "GET"],
		]);
	} finally {
		vi.unstubAllGlobals();
		await app.close();
	}
});
