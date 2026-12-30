import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import fp from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as runtime from "../../lib/backup/restore-runtime-admission.js";
import * as client from "../../lib/backup/restore-runtime-client.js";
import * as gate from "../../lib/library-cleanup/cleanup-maintenance-gate.js";
import {
	withCleanupMaintenanceGuard,
	withIndependentCleanupOperationGuard,
} from "../../lib/library-cleanup/cleanup-maintenance-gate.js";
import { JOB_ID } from "../../lib/scheduler-registry/job-definitions.js";
import backup from "../backup-scheduler.js";
import librarySync from "../library-sync-scheduler.js";
import queueCleaner from "../queue-cleaner-scheduler.js";
import registry, { periodicCheck } from "../scheduler-registry.js";
import seerrHealth from "../seerr-health-scheduler.js";
import trashUpdate from "../trash-update-scheduler.js";

vi.mock("node:timers/promises", { spy: true });

// Use the actual startup checks. Substitute the two admission boundaries and
// stop at the first configuration read, before any backup or provider effect.
describe("periodic checks during SQLite contention", () => {
	const busy = new Error("typed admission refusal");
	const settings = vi.fn(async () => null);
	const instances = vi.fn(async (): Promise<unknown[]> => []);
	const deleteStrikes = vi.fn(async () => ({ count: 0 }));
	const enter = async (operation: () => Promise<unknown>) => operation();
	const admit = vi.fn(enter);
	const producer = vi.fn(withIndependentCleanupOperationGuard);
	let app: ReturnType<typeof Fastify>;

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		vi.spyOn(runtime, "isRestoreRuntimeContention").mockImplementation((err) => err === busy);
		vi.mocked(delay).mockReset().mockResolvedValue(undefined);
		admit.mockReset();
		producer.mockReset();
		settings.mockReset();
		instances.mockReset();
		deleteStrikes.mockClear();
		app = Fastify();
		app.decorate("restoreRuntime", { runIndependentOperation: admit } as never);
		app.decorate("config", { DATABASE_URL: "file:./unused.db" } as never);
		app.decorate("notificationService", { runProducer: producer } as never);
		await app.register(
			fp(
				async (server: typeof app) => {
					server.decorate("prisma", {
						backupSettings: { findUnique: settings },
						trashSettings: { findFirst: async () => null },
						serviceInstance: { findMany: instances },
						queueCleanerLog: { findMany: async () => [] },
						queueCleanerConfig: { findMany: instances },
						queueCleanerStrike: { deleteMany: deleteStrikes },
					} as never);
				},
				{ name: "prisma" },
			),
		);
		await app.register(fp(async () => {}, { name: "security" }));
		await app.register(fp(async () => {}, { name: "seerr-circuit-breaker" }));
		await app.register(fp(async () => {}, { name: "arr-client" }));
		await app.register(fp(async () => {}, { name: "deployment-executor" }));
		await app.register(fp(async () => {}, { name: "notification-service" }));
		await app.register(registry);
	});

	afterEach(async () => {
		await app.close();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	it("admits the Seerr timer once after a busy proof", async () => {
		admit.mockRejectedValueOnce(busy);
		await app.register(seerrHealth);
		await app.ready();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(instances).toHaveBeenCalledOnce();
		expect(admit).toHaveBeenCalledTimes(2);
		expect(app.schedulerRegistry.getStatus(JOB_ID.seerrHealth)).toMatchObject({
			totalRuns: 1,
			totalFailures: 0,
		});
	});

	it.each([JOB_ID.backup, JOB_ID.librarySync, JOB_ID.trashUpdate])(
		"releases the producer between both proofs and enters %s only once",
		async (job) => {
			producer.mockRejectedValueOnce(busy);
			admit.mockRejectedValueOnce(busy);
			const free = vi.fn();
			vi.mocked(delay).mockImplementation(async () => {
				await withCleanupMaintenanceGuard(async () => free());
			});
			vi.stubEnv("TRASH_UPDATE_SCHEDULER_ENABLED", "true");
			if (job === JOB_ID.trashUpdate) await app.register(trashUpdate);
			else if (job === JOB_ID.librarySync) await app.register(librarySync);
			else await app.register(backup);
			await app.ready();
			if (job === JOB_ID.trashUpdate) {
				// Replace the first method that can contact GitHub before starting the real timer.
				const scheduler = app.trashUpdateScheduler as unknown as {
					checkForUpdates: () => Promise<void>;
				};
				const check = vi.spyOn(scheduler, "checkForUpdates").mockResolvedValue(undefined);
				app.trashUpdateScheduler.start();
				await vi.advanceTimersByTimeAsync(0);
				expect(check).toHaveBeenCalledOnce();
			} else if (job === JOB_ID.librarySync) {
				await vi.advanceTimersByTimeAsync(60_000);
				expect(instances).toHaveBeenCalledOnce();
			} else {
				await vi.advanceTimersByTimeAsync(0);
				expect(settings).toHaveBeenCalledOnce();
			}
			expect(free).toHaveBeenCalledTimes(2);
			expect(producer).toHaveBeenCalledTimes(3);
			expect(admit).toHaveBeenCalledTimes(2);
			expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([200, 4_800]);
			expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
				totalRuns: 1,
				totalFailures: 0,
			});
		},
	);

	it("preserves the last failures when a queued check is retired during the wait", async () => {
		await app.register(queueCleaner);
		await app.ready();
		const job = JOB_ID.queueCleaner;
		// Seed a Pulse warning. Only a real check from the new schedule may clear it.
		for (let i = 0; i < 2; i++) {
			await expect(
				app.schedulerRegistry.track(job, async () => {
					throw new Error("earlier failure");
				}),
			).rejects.toThrow("earlier failure");
		}
		const previous = app.schedulerRegistry.getStatus(job);
		expect(previous?.consecutiveFailures).toBe(2);
		admit.mockRejectedValueOnce(busy);
		vi.mocked(delay).mockImplementationOnce(async () => {
			app.queueCleanerScheduler.stop();
			app.queueCleanerScheduler.start(app);
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(delay).toHaveBeenCalledOnce();
		expect(instances).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toEqual(previous);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(instances).toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			totalRuns: 3,
			totalFailures: 2,
			consecutiveFailures: 0,
		});
	});

	it.each([
		["strike decay read", 3, 0],
		["rejected initial strike decay read", 3, 0],
		["successful initial enabled read", 4, 0],
		["rejected initial enabled read", 4, 0],
		["wait", 4, 1],
		["rejected read", 5, 1],
	] as const)(
		"preserves Pulse and Queue Cleaner failures after retirement during a %s",
		async (stage, reads, waits) => {
			const proof = new Error("busy config proof");
			vi.spyOn(client, "isSqliteReadAdmissionBusy").mockImplementation((error) => error === proof);
			await app.register(queueCleaner);
			await app.ready();
			const job = JOB_ID.queueCleaner;
			const scheduler = app.queueCleanerScheduler;
			instances.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("previous failure"));
			await vi.advanceTimersByTimeAsync(60_000);
			const previous = app.schedulerRegistry.getStatus(job);
			const health = scheduler.getHealth();
			expect(previous?.consecutiveFailures).toBe(1);
			expect(health.consecutiveFailures).toBeGreaterThan(0);

			const restart = () => {
				scheduler.stop();
				scheduler.start(app);
			};
			if (stage === "strike decay read" || stage === "rejected initial strike decay read") {
				instances.mockImplementationOnce(async () => {
					restart();
					if (stage === "rejected initial strike decay read") throw new Error("stale decay");
					return [{ instanceId: "stale", strikeDecayHours: 12 }];
				});
			} else if (
				stage === "successful initial enabled read" ||
				stage === "rejected initial enabled read"
			) {
				instances.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
					restart();
					if (stage === "rejected initial enabled read") throw new Error("stale config");
					return [];
				});
			} else {
				instances.mockResolvedValueOnce([]).mockRejectedValueOnce(proof);
				if (stage === "wait") {
					vi.mocked(delay).mockImplementationOnce(async () => restart());
				} else {
					vi.mocked(delay).mockResolvedValueOnce(undefined);
					instances.mockImplementationOnce(async () => {
						restart();
						throw proof;
					});
				}
			}
			await vi.advanceTimersByTimeAsync(60_000);
			expect(delay).toHaveBeenCalledTimes(waits);
			expect(deleteStrikes).not.toHaveBeenCalled();
			expect(instances).toHaveBeenCalledTimes(reads);
			expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
				totalRuns: previous?.totalRuns,
				totalFailures: previous?.totalFailures,
				lastError: previous?.lastError,
				lastSuccessAt: previous?.lastSuccessAt,
				consecutiveFailures: 1,
			});
			expect(scheduler.getHealth()).toMatchObject({
				consecutiveFailures: health.consecutiveFailures,
				lastSuccessfulTick: health.lastSuccessfulTick,
				lastError: health.lastError,
			});
			await vi.advanceTimersByTimeAsync(60_000);
			expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
				totalRuns: 2,
				consecutiveFailures: 0,
			});
			expect(scheduler.getHealth().consecutiveFailures).toBe(0);
		},
	);

	it("reports a rejected strike deletion but ignores a retired initial decay lookup", async () => {
		await app.register(queueCleaner);
		await app.ready();
		const scheduler = app.queueCleanerScheduler;
		const restart = () => {
			scheduler.stop();
			scheduler.start(app);
		};
		// Start from a completed tick, even if the singleton was used in another test.
		await vi.advanceTimersByTimeAsync(60_000);
		for (let i = 0; i < 2; i++) {
			instances.mockRejectedValueOnce(new Error("current decay failure"));
			await vi.advanceTimersByTimeAsync(60_000);
		}
		instances.mockResolvedValueOnce([{ instanceId: "accepted", strikeDecayHours: 12 }]);
		deleteStrikes.mockImplementationOnce(async () => {
			restart();
			throw new Error("deletion outcome unknown");
		});
		await vi.advanceTimersByTimeAsync(60_000);
		const previous = scheduler.getHealth().warnings;
		expect(previous).toContainEqual(
			expect.stringMatching(/3 consecutive failures.*deletion outcome unknown/),
		);
		instances.mockImplementationOnce(async () => {
			restart();
			throw new Error("retired decay failure");
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(scheduler.getHealth().warnings).toEqual(previous);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(scheduler.getHealth().healthy).toBe(true);
		expect(deleteStrikes).toHaveBeenCalledOnce();
		expect(delay).not.toHaveBeenCalled();
	});

	it("abandons a retired check before asking a busy runtime for a new proof", async () => {
		await app.register(queueCleaner);
		await app.ready();
		const job = JOB_ID.queueCleaner;
		await expect(
			app.schedulerRegistry.track(job, async () => {
				throw new Error("previous warning");
			}),
		).rejects.toThrow("previous warning");
		const previous = app.schedulerRegistry.getStatus(job);
		admit.mockClear().mockRejectedValue(busy);
		vi.mocked(delay).mockImplementationOnce(async () => {
			app.queueCleanerScheduler.stop();
			app.queueCleanerScheduler.start(app);
		});

		await vi.advanceTimersByTimeAsync(60_000);
		expect(instances).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toEqual(previous);
		expect(admit).toHaveBeenCalledOnce();
		expect(delay).toHaveBeenCalledOnce();

		admit.mockImplementation(enter);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(instances).toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			totalRuns: 2,
			totalFailures: 1,
			consecutiveFailures: 0,
		});
	});

	it("leaves Pulse unchanged when the last admission rejects after retirement", async () => {
		const job = JOB_ID.queueCleaner;
		const check = periodicCheck(app, job);
		await app.ready();
		const previous = app.schedulerRegistry.getStatus(job);
		let current = true;
		admit
			.mockRejectedValueOnce(busy)
			.mockRejectedValueOnce(busy)
			.mockImplementationOnce(async () => {
				current = false;
				throw busy;
			});

		await expect(check(instances, () => current)).rejects.toBe(busy);
		expect(instances).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toEqual(previous);
		expect(admit).toHaveBeenCalledTimes(3);
		expect(delay).toHaveBeenCalledTimes(2);
	});

	it("keeps a failure from a check that entered before retirement", async () => {
		const job = JOB_ID.queueCleaner;
		const check = periodicCheck(app, job);
		await app.ready();
		let current = true;
		await expect(
			check(
				async () => {
					current = false;
					throw busy;
				},
				() => current,
			),
		).rejects.toBe(busy);
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			totalRuns: 1,
			totalFailures: 1,
			consecutiveFailures: 1,
			lastError: busy.message,
		});
		expect(admit).toHaveBeenCalledOnce();
		expect(delay).not.toHaveBeenCalled();
	});

	// The registry proves entry first. Backup then verifies the inherited ticket
	// immediately before checking settings, inside the same producer.
	function refuseBackupProof() {
		const prove = gate.withCleanupOperationGuard;
		return vi
			.spyOn(gate, "withCleanupOperationGuard")
			.mockImplementationOnce(prove)
			.mockRejectedValueOnce(busy);
	}

	it("holds one producer and its cleanup lease while rechecking the Backup ticket", async () => {
		const proof = refuseBackupProof();
		let resume: (() => void) | undefined;
		vi.mocked(delay).mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					resume = resolve;
				}),
		);
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		try {
			expect(settings).not.toHaveBeenCalled();
			expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([1_500]);
			await expect(withCleanupMaintenanceGuard(async () => undefined)).rejects.toBeInstanceOf(
				gate.CleanupMaintenanceConflictError,
			);
		} finally {
			resume?.();
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(proof).toHaveBeenCalledTimes(3);
		expect(settings).toHaveBeenCalledOnce();
		expect(admit).toHaveBeenCalledOnce();
		expect(producer).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
			totalRuns: 1,
			totalFailures: 0,
		});
		await expect(withCleanupMaintenanceGuard(async () => undefined)).resolves.toBeUndefined();
	});

	it.each([busy, new runtime.RestoreRuntimeAdmissionError()])(
		"fails a second Backup proof refusal once and admits a later tick (%s)",
		async (refusal) => {
			refuseBackupProof().mockRejectedValueOnce(refusal);
			await app.register(backup);
			await app.ready();
			await vi.advanceTimersByTimeAsync(0);
			expect(settings).not.toHaveBeenCalled();
			expect(delay).toHaveBeenCalledOnce();
			expect(producer).toHaveBeenCalledOnce();
			expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
				totalRuns: 1,
				totalFailures: 1,
				lastError: refusal.message,
			});
			await vi.advanceTimersByTimeAsync(60_000);
			expect(settings).toHaveBeenCalledOnce();
			expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
				totalRuns: 2,
				totalFailures: 1,
				consecutiveFailures: 0,
			});
		},
	);

	it.each([false, true])(
		"retires the deferred Backup proof across restart (reject=%s)",
		async (reject) => {
			refuseBackupProof().mockImplementationOnce(async (operation) => {
				app.backupScheduler.stop();
				app.backupScheduler.start();
				if (reject) throw busy;
				return operation();
			});
			await app.register(backup);
			await app.ready();
			await vi.advanceTimersByTimeAsync(0);
			expect(delay).toHaveBeenCalledOnce();
			expect(producer).toHaveBeenCalledTimes(2);
			expect(settings).toHaveBeenCalledOnce();
			expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
				totalRuns: 1,
				totalFailures: 0,
			});
		},
	);

	it("aborts a pending Backup proof wait on shutdown before any settings read", async () => {
		const proof = refuseBackupProof();
		vi.mocked(delay).mockImplementationOnce(
			(_ms, _, options) =>
				new Promise<void>((_, reject) => {
					options?.signal?.addEventListener("abort", () => reject(busy), { once: true });
				}),
		);
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		expect(delay).toHaveBeenCalledOnce();
		await app.close();
		expect(settings).not.toHaveBeenCalled();
		expect(proof).toHaveBeenCalledTimes(2);
		expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
			totalRuns: 0,
			totalFailures: 0,
		});
	});

	it("never repeats the Backup body after a refusal on guard exit", async () => {
		const prove = gate.withCleanupOperationGuard;
		vi.spyOn(gate, "withCleanupOperationGuard")
			.mockImplementationOnce(prove)
			.mockImplementationOnce(async (operation) => {
				await prove(operation);
				throw busy;
			});
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		expect(delay).not.toHaveBeenCalled();
		expect(producer).toHaveBeenCalledOnce();
		expect(settings).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
			totalRuns: 1,
			totalFailures: 1,
		});
	});

	it("cancels the wait before closing the producer, without entering work", async () => {
		admit.mockRejectedValueOnce(busy);
		vi.mocked(delay).mockImplementationOnce(
			(_ms, _, options) =>
				new Promise<void>((_, reject) => {
					options?.signal?.addEventListener("abort", () => reject(busy), { once: true });
				}),
		);
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		expect(delay).toHaveBeenCalledOnce();
		await app.close();
		expect(settings).not.toHaveBeenCalled();
		expect(admit).toHaveBeenCalledOnce();
		expect(producer).toHaveBeenCalledOnce();
	});

	it("honors a lost owner on the second proof without entering work", async () => {
		producer.mockRejectedValueOnce(busy);
		admit.mockRejectedValueOnce(new runtime.RestoreRuntimeAdmissionError());
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		expect(settings).not.toHaveBeenCalled();
		expect(delay).toHaveBeenCalledOnce();
		expect(producer).toHaveBeenCalledTimes(2);
		expect(admit).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(JOB_ID.backup)).toMatchObject({
			totalRuns: 1,
			totalFailures: 1,
		});
	});

	it("does not replay an accepted check when the producer release is uncertain", async () => {
		producer.mockImplementationOnce(async (operation) => {
			await withIndependentCleanupOperationGuard(operation);
			throw busy;
		});
		await app.register(backup);
		await app.ready();
		await vi.advanceTimersByTimeAsync(0);
		expect(settings).toHaveBeenCalledOnce();
		expect(producer).toHaveBeenCalledOnce();
		expect(delay).not.toHaveBeenCalled();
	});
});
