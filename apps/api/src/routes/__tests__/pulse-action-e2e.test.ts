/**
 * End-to-end integration test for the Pulse actionability contract.
 *
 * Wires together everything PR 1 + PR 2 touched:
 *   - real `/pulse` route
 *   - real `/pulse/:id/action` route
 *   - real `collectSchedulerHealth` collector
 *   - real `dispatchPulseAction` dispatcher
 *
 * The only surfaces stubbed are the external ones (scheduler registry,
 * scheduler getters). This substitutes for the "manual: click the button
 * in a browser" checklist item — it proves the same contract the manual
 * test was asking for, is repeatable, and fails loudly if any link in
 * the chain (envelope → collector → route → dispatcher → cache
 * invalidation) breaks.
 *
 * Scenarios:
 *   1. Disabled hunting scheduler surfaces with an action.
 *   2. POST to the action route with that envelope returns 200 AND starts
 *      the scheduler.
 *   3. After success the per-user Pulse cache is invalidated — the row
 *      drops on the next GET /pulse poll (mirroring what the frontend
 *      sees after `pulseKeys` invalidation).
 *   4. A second POST against the same signal (now running) returns 409
 *      — the "already satisfied" safety net that protects the
 *      double-click case.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobStatus } from "../../lib/scheduler-registry/scheduler-registry.js";

// Stub scheduler getters so we can drive isRunning() deterministically and
// observe start() calls. The collector uses `app.schedulerRegistry.list()`
// (stubbed via app.decorate below), but the dispatcher reaches for the
// module-level getters — so both seams need coverage.
const huntingScheduler = {
	isRunning: vi.fn<() => boolean>(),
	start: vi.fn(),
	stop: vi.fn(),
};
const queueCleanerScheduler = {
	isRunning: vi.fn<() => boolean>(),
	start: vi.fn(),
	stop: vi.fn(),
};
vi.mock("../../lib/hunting/scheduler.js", () => ({
	getHuntingScheduler: () => huntingScheduler,
}));
vi.mock("../../lib/queue-cleaner/scheduler.js", () => ({
	getQueueCleanerScheduler: () => queueCleanerScheduler,
}));

// Expose only the collector under test — other collectors touch Prisma /
// ARR clients that we don't want to stand up for this e2e.
vi.mock("../../lib/pulse/collectors.js", async () => {
	const actual = await vi.importActual<typeof import("../../lib/pulse/collectors.js")>(
		"../../lib/pulse/collectors.js",
	);
	return { pulseCollectors: [actual.collectSchedulerHealth] };
});

import { registerPulseRoutes } from "../pulse.js";
import { registerTestErrorHandler } from "./test-helpers.js";

// Unique user per test — the /pulse route caches per-user for 60s. Without
// this, scenario (3) can't reliably observe a refetch.
let userCounter = 0;
let jobs: JobStatus[];
let app: FastifyInstance;

const AUTH_HEADER = "x-test-auth";

function setupAuthGate(app: FastifyInstance, userId: string) {
	app.decorateRequest("currentUser", null);
	app.decorateRequest("sessionToken", null);
	app.addHook("preHandler", async (req: any) => {
		if (req.headers[AUTH_HEADER]) {
			req.currentUser = { id: userId, username: "admin" };
			req.sessionToken = "mock-session-token";
		}
	});
}

function makeJob(overrides: Partial<JobStatus> = {}): JobStatus {
	return {
		id: "example-job",
		label: "Example Job",
		description: "",
		concurrency: "singleton",
		state: "idle",
		lastStartedAt: null,
		lastFinishedAt: null,
		lastSuccessAt: null,
		lastFailureAt: null,
		lastDurationMs: null,
		lastError: null,
		consecutiveFailures: 0,
		totalRuns: 0,
		totalFailures: 0,
		disabled: false,
		disabledReason: null,
		...overrides,
	};
}

async function injectGet(url: string) {
	return app.inject({ method: "GET", url, headers: { [AUTH_HEADER]: "1" } });
}

async function injectPost(url: string, body: unknown) {
	return app.inject({
		method: "POST",
		url,
		headers: { [AUTH_HEADER]: "1", "content-type": "application/json" },
		payload: JSON.stringify(body),
	});
}

beforeEach(async () => {
	userCounter += 1;
	huntingScheduler.isRunning.mockReset();
	huntingScheduler.start.mockReset();
	queueCleanerScheduler.isRunning.mockReset();
	queueCleanerScheduler.start.mockReset();

	app = Fastify({ logger: false });
	setupAuthGate(app, `e2e-user-${userCounter}`);
	app.decorate("huntingSchedulerEnabled", true);
	// Live registry stub: `markEnabled` mutates the `jobs` array in place so
	// a subsequent call to `list()` reflects the post-action state. This is
	// what proves the dispatcher's write-through genuinely lets the
	// collector drop the row on the next poll — without the markEnabled
	// call in the dispatcher, the row would persist forever.
	app.decorate("schedulerRegistry", {
		list: () => jobs,
		markEnabled: (jobId: string) => {
			jobs = jobs.map((j) =>
				j.id === jobId ? { ...j, disabled: false, disabledReason: null, state: "idle" } : j,
			);
		},
	} as unknown as never);
	registerTestErrorHandler(app);
	await app.register(registerPulseRoutes);
	await app.ready();
});

afterEach(async () => {
	await app?.close();
});

describe("Pulse actionability — end-to-end (PR 1 + PR 2)", () => {
	it("enables initialized Hunting from a disabled registry signal, invalidates the cache, and rejects a duplicate", async () => {
		// -------------------------------------------------------------------
		// 1. Seed a disabled registry row and check the collector's action envelope.
		// -------------------------------------------------------------------
		jobs = [
			makeJob({
				id: "hunting",
				label: "Hunting",
				state: "disabled",
				disabled: true,
				disabledReason: "Disabled in the scheduler registry",
			}),
		];
		huntingScheduler.isRunning.mockReturnValue(false); // the scheduler is down, matching the disabled state

		const firstPulse = await injectGet("/pulse");
		expect(firstPulse.statusCode).toBe(200);

		const firstBody = JSON.parse(firstPulse.payload);
		const disabledItem = firstBody.items.find(
			(i: { id: string }) => i.id === "scheduler-disabled-hunting",
		);
		expect(disabledItem).toBeDefined();
		expect(disabledItem.action).toEqual({
			kind: "scheduler.enable",
			target: { jobId: "hunting" },
			label: "Enable",
			destructive: false,
		});

		// -------------------------------------------------------------------
		// 2. POST the action envelope verbatim to the action route.
		//    This is exactly what <PulseActionButton /> does client-side.
		// -------------------------------------------------------------------
		const actionRes = await injectPost(
			`/pulse/${encodeURIComponent(disabledItem.id)}/action`,
			disabledItem.action,
		);
		expect(actionRes.statusCode).toBe(200);
		expect(JSON.parse(actionRes.payload)).toEqual({ status: "ok" });
		expect(huntingScheduler.start).toHaveBeenCalledTimes(1);

		// -------------------------------------------------------------------
		// 3. Next GET /pulse after invalidation should see the new state.
		//    The registry stub's markEnabled callback already flipped the
		//    job to enabled=false when the dispatcher wrote through — no
		//    manual setup here. We flip isRunning on the scheduler class to
		//    match what a real running scheduler would report for step 4's
		//    double-click assertion.
		// -------------------------------------------------------------------
		huntingScheduler.isRunning.mockReturnValue(true);

		const secondPulse = await injectGet("/pulse");
		const secondBody = JSON.parse(secondPulse.payload);
		const stillDisabled = secondBody.items.find(
			(i: { id: string }) => i.id === "scheduler-disabled-hunting",
		);
		expect(stillDisabled).toBeUndefined(); // row dropped on next poll

		// -------------------------------------------------------------------
		// 4. Double-click safety: a second POST against the same action
		//    must 409. This is what protects the operator from
		//    accidentally "re-enabling" something already running.
		// -------------------------------------------------------------------
		const duplicateRes = await injectPost(
			`/pulse/${encodeURIComponent(disabledItem.id)}/action`,
			disabledItem.action,
		);
		expect(duplicateRes.statusCode).toBe(409);
		expect(JSON.parse(duplicateRes.payload).error).toBe("ConflictError");
		// start() should NOT have been called a second time — the dispatcher
		// short-circuits on isRunning() before reaching scheduler.start(app).
		expect(huntingScheduler.start).toHaveBeenCalledTimes(1);
	});
});

// Exercise the existing execution behavior with the release pause lifted.
vi.mock("../../lib/hunting/command-pause.js", () => ({ getHuntingSearchPauseReason: () => null }));
