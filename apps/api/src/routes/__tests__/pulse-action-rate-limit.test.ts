/**
 * Rate-limit test for POST /pulse/:id/action.
 *
 * The action route declares `config: { rateLimit: { max: 10, timeWindow:
 * "1m" } }`, which @fastify/rate-limit applies as a per-route override
 * on top of whatever global limit is registered. This test boots a
 * minimal Fastify app with the plugin registered (matching the
 * production topology), checks ten successful requests against the route,
 * and asserts the 11th is rejected with 429 before dispatch.
 *
 * Why this matters: without this guard, a runaway script (or an
 * overeager operator mashing "Refresh now") can hammer upstream
 * Plex/Tautulli via cache.refresh. 10/min is generous for real operator
 * use — a human clicking one button per minute stays well under — but
 * bot-scale abuse trips 429 before upstream suffers.
 */

import fastifyRateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep Queue Cleaner stopped so each admitted request can independently start it.
const queueCleanerScheduler = {
	isRunning: () => false,
	start: vi.fn(),
};
vi.mock("../../lib/queue-cleaner/scheduler.js", () => ({
	getQueueCleanerScheduler: () => queueCleanerScheduler,
}));
vi.mock("../../lib/plex/plex-cache-refresher.js", () => ({
	createOwnedPlexPublicationSnapshot: (_encryptor: unknown, instance: unknown) => instance,
	refreshPlexCache: vi.fn(),
}));
vi.mock("../../lib/tautulli/tautulli-cache-refresher.js", () => ({
	refreshTautulliCache: vi.fn(),
}));
vi.mock("../../lib/plex/plex-helpers.js", () => ({
	requirePlexClient: vi.fn(),
}));
vi.mock("../../lib/tautulli/tautulli-helpers.js", () => ({
	requireTautulliClient: vi.fn(),
}));
// No collectors — this test never calls GET /pulse.
vi.mock("../../lib/pulse/collectors.js", () => ({
	pulseCollectors: [],
}));

import { registerPulseRoutes } from "../pulse.js";
import { registerTestErrorHandler } from "./test-helpers.js";

const AUTH_HEADER = "x-test-auth";
let app: FastifyInstance;

function setupAuthGate(app: FastifyInstance) {
	app.decorateRequest("currentUser", null);
	app.decorateRequest("sessionToken", null);
	app.addHook("preHandler", async (req: any) => {
		if (req.headers[AUTH_HEADER]) {
			req.currentUser = { id: "rate-user", username: "admin" };
			req.sessionToken = "mock-session-token";
		}
	});
}

async function injectAction() {
	return app.inject({
		method: "POST",
		url: "/pulse/sig-1/action",
		headers: {
			[AUTH_HEADER]: "1",
			"content-type": "application/json",
			// Stable synthetic IP so every request maps to the same rate-limit
			// bucket — otherwise fastify-rate-limit keys off req.ip which in
			// the test harness can drift.
			"x-forwarded-for": "203.0.113.42",
		},
		payload: JSON.stringify({
			kind: "scheduler.enable",
			target: { jobId: "queue-cleaner" },
			label: "Enable",
			destructive: false,
		}),
	});
}

beforeEach(async () => {
	queueCleanerScheduler.start.mockReset();

	app = Fastify({ logger: false, trustProxy: true });
	setupAuthGate(app);
	// Stubs the dispatcher touches on successful scheduler.enable.
	app.decorate("schedulerRegistry", { list: () => [], markEnabled: () => {} } as unknown as never);
	app.decorate("prisma", { cacheRefreshStatus: { upsert: async () => ({}) } } as unknown as never);
	// Generous global default — the per-route override is what we're
	// testing, so the global must not trip first.
	await app.register(fastifyRateLimit, { max: 10000, timeWindow: "1m" });
	registerTestErrorHandler(app);
	await app.register(registerPulseRoutes);
	await app.ready();
});

afterEach(async () => {
	await app?.close();
});

describe("POST /pulse/:id/action — rate limit", () => {
	it("allows 10 requests/min from the same client and 429s the 11th", async () => {
		const codes: number[] = [];
		for (let i = 0; i < 11; i += 1) {
			const res = await injectAction();
			codes.push(res.statusCode);
		}

		expect(codes).toEqual([...Array(10).fill(200), 429]);
		expect(queueCleanerScheduler.start).toHaveBeenCalledTimes(10);
	});
});
