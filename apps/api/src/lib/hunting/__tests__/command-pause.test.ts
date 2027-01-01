import Fastify, { type FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import huntingSchedulerPlugin from "../../../plugins/hunting-scheduler.js";
import schedulerRegistryPlugin from "../../../plugins/scheduler-registry.js";
import {
	createInjectAuthenticated,
	registerTestErrorHandler,
	setupAuthInjection,
} from "../../../routes/__tests__/test-helpers.js";
import { registerHuntingRoutes } from "../../../routes/hunting.js";
import { dispatchPulseAction } from "../../pulse/actions.js";
import * as pause from "../command-pause.js";
import { executeHuntWithSdk, executeLegacyHunt } from "../hunt-executor.js";
import { getHuntingScheduler } from "../scheduler.js";

const modes = ["missing", "upgrade"] as const;

describe("release Hunting command pause", () => {
	const scheduler = getHuntingScheduler();

	afterEach(async () => {
		await scheduler.shutdown();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("enables the scheduler and the scoped Sonarr Missing path for this candidate", () => {
		expect(pause.getHuntingSearchPauseReason()).toBeNull();
		for (const service of ["SONARR", "RADARR"])
			for (const mode of modes) expect(pause.getHuntingSearchPauseReason(service, mode)).toBeNull();
		expect(pause.getHuntingSearchPauseReason("legacy")).toBeTruthy();
		expect(pause.getHuntingSearchPauseReason(undefined, "missing")).toBeTruthy();
	});

	it.each(["LIDARR", "READARR"])(
		"blocks unqualified %s modes before any provider or history access",
		async (service) => {
			const execute = vi.fn();
			const create = vi.fn(() => ({
				queue: { get: vi.fn().mockResolvedValue({ totalRecords: 100 }) },
				command: { execute },
			}));
			const findMany = vi.fn();
			const app = {
				arrClientFactory: { create },
				prisma: { huntSearchHistory: { findMany } },
				log: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn() }) },
			} as unknown as FastifyInstance;
			for (const type of modes) {
				const result = await executeHuntWithSdk(
					app,
					{ id: "test", service } as Parameters<typeof executeHuntWithSdk>[1],
					{
						id: "config",
						queueThreshold: 25,
						huntMissingEnabled: true,
						huntUpgradesEnabled: true,
					} as Parameters<typeof executeHuntWithSdk>[2],
					type,
				);
				expect(result).toMatchObject({
					status: "skipped",
					message: expect.stringMatching(/Hunting searches are paused/),
					itemsSearched: 0,
					itemsGrabbed: 0,
					apiCallsMade: 0,
				});
			}
			expect(create).not.toHaveBeenCalled();
			expect(execute).not.toHaveBeenCalled();
			expect(findMany).not.toHaveBeenCalled();
		},
	);

	it("checks the pause again at the provider boundary after inventory has settled", async () => {
		// Simulate a caller getting past the entry check. The production policy is fixed.
		const guard = vi.spyOn(pause, "getHuntingSearchPauseReason").mockReturnValueOnce(null);
		const execute = vi.fn();
		const writeHistory = vi.fn();
		const getMissing = vi.fn().mockResolvedValue({
			totalRecords: 1,
			records: [
				{
					id: 21,
					title: "Synthetic movie",
					monitored: true,
					digitalRelease: "2020-01-01T00:00:00Z",
					status: "released",
				},
			],
		});
		const app = {
			arrClientFactory: {
				create: vi.fn(() => ({ wanted: { missing: getMissing }, command: { execute } })),
			},
			prisma: {
				huntSearchHistory: {
					findMany: vi.fn().mockResolvedValue([]),
					createMany: writeHistory,
				},
			},
			log: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
		} as unknown as FastifyInstance;
		try {
			const result = await executeLegacyHunt(
				app,
				{ id: "test", service: "RADARR" } as Parameters<typeof executeHuntWithSdk>[1],
				{
					id: "config",
					queueThreshold: 0,
					missingBatchSize: 1,
					researchAfterDays: 7,
					yearMin: null,
					yearMax: null,
					ageThresholdDays: null,
				} as Parameters<typeof executeHuntWithSdk>[2],
				"missing",
			);
			expect(getMissing).toHaveBeenCalledOnce();
			expect(guard).toHaveBeenCalledTimes(2);
			expect(result).toMatchObject({
				status: "error",
				message: expect.stringMatching(/Hunting searches are paused/),
				itemsSearched: 0,
				itemsGrabbed: 0,
				apiCallsMade: 1,
			});
			expect(execute).not.toHaveBeenCalled();
			expect(writeHistory).not.toHaveBeenCalled();
		} finally {
			guard.mockRestore();
		}
	});

	it("keeps the Pulse scheduler action from reporting that paused Hunting was enabled", async () => {
		vi.spyOn(pause, "getHuntingSearchPauseReason").mockReturnValue("Hunting searches are paused");
		const markEnabled = vi.fn();
		const app = Fastify();
		app.decorate("schedulerRegistry", {
			markEnabled,
		} as unknown as FastifyInstance["schedulerRegistry"]);
		try {
			await expect(
				dispatchPulseAction(
					app,
					"user-1",
					{
						kind: "scheduler.enable",
						target: { jobId: "hunting" },
						label: "Enable scheduler",
						destructive: false,
					},
					app.log,
				),
			).rejects.toMatchObject({
				statusCode: 409,
				message: expect.stringMatching(/Hunting searches are paused/),
			});
			expect(markEnabled).not.toHaveBeenCalled();
		} finally {
			await app.close();
		}
	});

	it("starts the actual plugin in a paused state while leaving saved settings readable", async () => {
		vi.spyOn(pause, "getHuntingSearchPauseReason").mockReturnValue("Hunting searches are paused");
		const app = Fastify();
		const now = new Date("2026-10-25T12:00:00Z");
		const settings = {
			id: "fixture-config",
			huntMissingEnabled: true,
			huntUpgradesEnabled: true,
			createdAt: now,
			updatedAt: now,
		};
		const count = vi.fn().mockResolvedValue(1);
		const runProducer = vi.fn();
		setupAuthInjection(app);
		registerTestErrorHandler(app);
		await app.register(
			fastifyPlugin(
				async (server) => {
					server.decorate("prisma", {
						huntConfig: { count },
						huntLog: {
							findMany: vi.fn().mockResolvedValue([]),
							groupBy: vi.fn().mockResolvedValue([]),
							count: vi.fn().mockResolvedValue(0),
						},
						serviceInstance: {
							findMany: vi.fn().mockResolvedValue([
								{
									id: "test",
									service: "SONARR",
									label: "Synthetic Sonarr",
									huntConfig: settings,
								},
							]),
						},
					} as unknown as FastifyInstance["prisma"]);
				},
				{ name: "prisma" },
			),
		);
		await app.register(
			fastifyPlugin(
				async (server) => {
					server.decorate("notificationService", {
						runProducer,
					} as unknown as FastifyInstance["notificationService"]);
				},
				{ name: "notification-service" },
			),
		);
		await app.register(schedulerRegistryPlugin);
		await app.register(huntingSchedulerPlugin);
		await app.register(registerHuntingRoutes);
		try {
			await app.ready();
			const request = createInjectAuthenticated(app);
			const status = await request("GET", "/hunting/status");
			expect(status.statusCode).toBe(200);
			const reason = status.json().searchPauseReason;
			expect(reason).toMatch(/Hunting searches are paused/);
			expect(app.schedulerRegistry.list()).toContainEqual(
				expect.objectContaining({ id: "hunting", disabled: true, disabledReason: reason }),
			);
			const configs = await request("GET", "/hunting/configs");
			expect(configs.statusCode).toBe(200);
			expect(configs.json().configs).toEqual([
				expect.objectContaining({ huntMissingEnabled: true, huntUpgradesEnabled: true }),
			]);
			expect(count).not.toHaveBeenCalled();
			expect(runProducer).not.toHaveBeenCalled();
			expect(scheduler.isRunning()).toBe(false);
		} finally {
			await app.close();
		}
	});

	it("reports the pause and refuses both modes even after restart with enabled settings", async () => {
		vi.spyOn(pause, "getHuntingSearchPauseReason").mockReturnValue("Hunting searches are paused");
		const settings = { id: "config", huntMissingEnabled: true, huntUpgradesEnabled: true };
		const huntConfig = {
			findMany: vi.fn().mockResolvedValue([settings]),
			findUnique: vi.fn().mockResolvedValue(null),
			update: vi.fn(),
		};
		const huntLog = {
			findMany: vi.fn().mockResolvedValue([]),
			groupBy: vi.fn().mockResolvedValue([]),
			count: vi.fn().mockResolvedValue(1),
			create: vi.fn(),
		};
		const app = Fastify();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		setupAuthInjection(app);
		registerTestErrorHandler(app);
		app.decorate("huntingSchedulerEnabled", true);
		app.decorate("prisma", {
			huntConfig,
			huntLog,
			serviceInstance: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						{ id: "test", service: "SONARR", label: "Synthetic Sonarr", huntConfig: settings },
					]),
				findFirst: vi.fn().mockResolvedValue({
					id: "test",
					service: "SONARR",
					label: "Synthetic Sonarr",
					huntConfig: settings,
				}),
			},
		} as unknown as FastifyInstance["prisma"]);
		await app.register(registerHuntingRoutes);
		try {
			for (let boot = 0; boot < 2; boot++) {
				await scheduler.initialize(app);
				scheduler.start(app);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(scheduler.isRunning()).toBe(false);
				const request = createInjectAuthenticated(app);
				const status = await request("GET", "/hunting/status");
				expect(status.statusCode).toBe(200);
				expect(status.json()).toMatchObject({
					schedulerRunning: false,
					searchPauseReason: expect.stringMatching(/Hunting searches are paused/),
					recentActivityCount: 1,
					instances: [
						expect.objectContaining({ huntMissingEnabled: true, huntUpgradesEnabled: true }),
					],
				});
				const toggle = await request("POST", "/hunting/scheduler/toggle");
				expect(toggle.statusCode).toBe(503);
				expect(toggle.json()).toMatchObject({ running: false });
				for (const type of modes) {
					const manual = await request("POST", "/hunting/trigger/test", { body: { type } });
					expect(manual.statusCode).toBe(503);
					expect(manual.json()).toMatchObject({
						message: expect.stringMatching(/Hunting searches are paused/),
						queued: false,
					});
					expect(scheduler.triggerManualHunt("test", type)).toMatchObject({ queued: false });
				}
				await scheduler.shutdown();
			}
			expect(huntConfig.findMany).not.toHaveBeenCalled();
			expect(huntConfig.findUnique).not.toHaveBeenCalled();
			expect(huntConfig.update).not.toHaveBeenCalled();
			expect(huntLog.create).not.toHaveBeenCalled();
		} finally {
			await app.close();
		}
	});
});
