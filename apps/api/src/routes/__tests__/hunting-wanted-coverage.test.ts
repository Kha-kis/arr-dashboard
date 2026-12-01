import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerHuntingRoutes } from "../hunting.js";
import {
	createInjectAuthenticated,
	registerTestErrorHandler,
	setupAuthInjection,
} from "./test-helpers.js";

const instance = {
	id: "owned",
	userId: "user-1",
	service: "SONARR",
	enabled: true,
	baseUrl: "http://provider.example.invalid",
	encryptedApiKey: "synthetic",
	encryptionIv: "fixture",
	encryptedHttpAuthCredentials: null,
	httpAuthEncryptionIv: null,
	connectionGeneration: 3,
};
const path = "/api/hunting/wanted-coverage/owned";
const available = [
	{ appName: "Sonarr", version: "5.0.0.3041" },
	[{ id: 14 }],
	[{ id: 14 }],
	{ page: 1, pageSize: 500, totalRecords: 1, records: [{ id: 17, seriesId: 14 }] },
	{ page: 1, pageSize: 500, totalRecords: 1, records: [{ id: 17, seriesId: 14 }] },
];

async function boot() {
	const app = Fastify();
	const findFirst = vi.fn().mockResolvedValue(instance);
	const bodies = [...available];
	const rawRequest = vi.fn(async () => Response.json(bodies.shift()));
	app.decorate("prisma", { serviceInstance: { findFirst } } as never);
	app.decorate("arrClientFactory", { rawRequest } as never);
	app.decorate("huntingSchedulerEnabled", true);
	setupAuthInjection(app);
	registerTestErrorHandler(app);
	await app.register(registerHuntingRoutes, { prefix: "/api" });
	return { app, findFirst, rawRequest, inject: createInjectAuthenticated(app) };
}

describe("Wanted coverage HTTP boundary", () => {
	it("reads the owned enabled instance with fixed GET requests and no redirects", async () => {
		const f = await boot();
		try {
			const response = await f.inject("GET", path);
			expect(response.statusCode).toBe(200);
			expect(response.json()).toMatchObject({
				status: "scoped",
				globalCoverage: "incomplete",
				observedEpisodes: 1,
			});
			expect(f.findFirst.mock.calls).toEqual([
				[{ where: { id: "owned", userId: "user-1", enabled: true } }],
				[{ where: { id: "owned", userId: "user-1", enabled: true } }],
			]);
			expect(f.rawRequest).toHaveBeenCalledTimes(5);
			for (let n = 1; n <= 5; n++) {
				expect(f.rawRequest).toHaveBeenNthCalledWith(
					n,
					instance,
					expect.stringMatching(/^\/api\/v[35]\//),
					{ method: "GET", redirect: "error", timeout: expect.any(Number) },
				);
			}
		} finally {
			await f.app.close();
		}
	});

	it("refuses an absent owner scope and incomplete bookmark before any provider request", async () => {
		const f = await boot();
		try {
			f.findFirst.mockResolvedValue(null);
			expect((await f.inject("GET", path)).statusCode).toBe(404);
			expect((await f.inject("GET", path + "?after=14")).statusCode).toBe(400);
			expect(f.rawRequest).not.toHaveBeenCalled();
		} finally {
			await f.app.close();
		}
	});

	it("does not return a bookmark for a connection that changed during the reads", async () => {
		const f = await boot();
		try {
			f.findFirst
				.mockResolvedValueOnce(instance)
				.mockResolvedValue({ ...instance, connectionGeneration: 4 });
			const response = await f.inject("GET", path);
			expect(response.json()).toEqual({
				status: "unavailable",
				globalCoverage: "incomplete",
				reason: "connection-changed",
				bookmark: null,
			});
		} finally {
			await f.app.close();
		}
	});
});
