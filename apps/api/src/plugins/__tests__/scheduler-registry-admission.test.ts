import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as admission from "../../lib/backup/restore-runtime-admission.js";
import { withCleanupMaintenanceGuard } from "../../lib/library-cleanup/cleanup-maintenance-gate.js";
import { JOB_ID } from "../../lib/scheduler-registry/job-definitions.js";
import { SerialJobBusyError } from "../../lib/scheduler-registry/scheduler-registry.js";
import registry from "../scheduler-registry.js";

vi.mock("node:timers/promises", { spy: true });

const job = JOB_ID.nativeInventoryRetention;

describe("periodic scheduler admission", () => {
	const busy = new Error("simulated refusal before entry");
	const operation = vi.fn(async () => "done");
	const admit = vi.fn(async (fn: () => Promise<unknown>) => fn());
	let app: ReturnType<typeof Fastify>;
	let shutdown: AbortController;

	beforeEach(async () => {
		vi.spyOn(admission, "isRestoreRuntimeContention").mockImplementation((error) => error === busy);
		shutdown = new AbortController();
		operation.mockClear();
		vi.mocked(delay).mockReset();
		admit.mockReset().mockImplementation(async (fn) => fn());
		app = Fastify();
		app.decorate("restoreRuntime", {
			runIndependentOperation: admit,
		} as unknown as admission.RestoreRuntime);
		await app.register(registry);
		await app.ready();
	});
	afterEach(async () => {
		shutdown.abort();
		await app.close();
		vi.restoreAllMocks();
	});

	const tick = () =>
		app.schedulerRegistry.track(job, operation, { retryBusyAdmission: shutdown.signal });

	it("holds the slot until a fresh proof succeeds, running the job exactly once", async () => {
		admit.mockRejectedValueOnce(busy);
		const run = tick();
		const passed = expect(run).resolves.toBe("done");
		await expect(app.schedulerRegistry.track(job, operation)).rejects.toBeInstanceOf(
			SerialJobBusyError,
		);
		await passed;
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			state: "idle",
			totalRuns: 1,
			totalFailures: 0,
		});
	});

	it("waits for a longer writer without losing the slot or repeating the job", async () => {
		let overlap: unknown;
		vi.mocked(delay)
			.mockResolvedValueOnce(undefined)
			.mockImplementationOnce(async () => {
				overlap = await app.schedulerRegistry
					.track(job, operation)
					.catch((error: unknown) => error);
			});
		admit.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
		await expect(tick()).resolves.toBe("done");
		expect(overlap).toBeInstanceOf(SerialJobBusyError);
		expect(vi.mocked(delay).mock.calls.map(([ms]) => ms)).toEqual([200, 4_800]);
		expect(admit).toHaveBeenCalledTimes(3);
		expect(operation).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({ totalRuns: 1, totalFailures: 0 });
	});

	it("reports persistent contention once without admitting or starting work", async () => {
		vi.mocked(delay).mockResolvedValue(undefined);
		admit.mockRejectedValue(busy);
		await expect(tick()).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledTimes(3);
		expect(delay).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			state: "idle",
			totalRuns: 1,
			totalFailures: 1,
			lastStartedAt: null,
		});
	});

	it("cancels the longer wait on shutdown without requesting a final proof", async () => {
		admit.mockRejectedValue(busy);
		vi.mocked(delay)
			.mockResolvedValueOnce(undefined)
			.mockImplementationOnce(async () => {
				shutdown.abort();
			});
		await expect(tick()).rejects.toBe(busy);
		expect(delay).toHaveBeenLastCalledWith(4_800, undefined, { signal: shutdown.signal });
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
	});

	it("rechecks maintenance after both independent and inherited contention", async () => {
		vi.mocked(delay).mockResolvedValue(undefined);
		admit.mockRejectedValueOnce(busy);
		vi.spyOn(admission, "withRestoreRuntimeOperation").mockRejectedValueOnce(busy);
		await withCleanupMaintenanceGuard(async () => {
			await tick();
		});
		expect(admit).toHaveBeenCalledTimes(3);
		expect(operation).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({ totalRuns: 0, totalFailures: 0 });
	});

	it("acquires maintenance protection again after a busy proof", async () => {
		admit.mockRejectedValueOnce(busy);
		await withCleanupMaintenanceGuard(async () => {
			await tick();
		});
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			totalRuns: 0,
			totalFailures: 0,
			lastStartedAt: null,
		});
	});

	it("preserves an ownership refusal and leaves ordinary jobs single-attempt", async () => {
		const lost = new admission.RestoreRuntimeAdmissionError();
		admit.mockRejectedValueOnce(lost).mockRejectedValueOnce(busy);
		await expect(tick()).rejects.toBe(lost);
		await expect(app.schedulerRegistry.track(job, operation)).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
	});

	it("does not request another proof during shutdown", async () => {
		admit.mockRejectedValueOnce(busy);
		const run = tick();
		await Promise.resolve();
		shutdown.abort();
		await expect(run).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledOnce();
		expect(operation).not.toHaveBeenCalled();
	});

	it("never replays a body error or an uncertain result after callback entry", async () => {
		operation.mockRejectedValueOnce(busy);
		await expect(tick()).rejects.toBe(busy);
		admit.mockImplementationOnce(async (fn) => {
			await fn();
			throw busy;
		});
		await expect(tick()).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).toHaveBeenCalledTimes(2);
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({ totalRuns: 2, totalFailures: 2 });
	});
	it("does not enter a job cancelled while its second proof is in flight", async () => {
		admit.mockRejectedValueOnce(busy).mockImplementationOnce(async (fn) => {
			shutdown.abort();
			return fn();
		});
		await expect(tick()).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
			totalRuns: 1,
			totalFailures: 1,
			lastStartedAt: null,
		});
	});

	it("propagates loss at the fresh proof rather than returning the earlier refusal", async () => {
		const lost = new admission.RestoreRuntimeAdmissionError();
		admit.mockRejectedValueOnce(busy).mockRejectedValueOnce(lost);
		await expect(tick()).rejects.toBe(lost);
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).not.toHaveBeenCalled();
	});

	it("does not replay an uncertain release after a successful second proof", async () => {
		admit.mockRejectedValueOnce(busy).mockImplementationOnce(async (fn) => {
			await fn();
			throw busy;
		});
		await expect(tick()).rejects.toBe(busy);
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({ totalRuns: 1, totalFailures: 1 });
	});
	it("waits on a busy inherited proof before the job enters cleanup protection", async () => {
		vi.spyOn(admission, "withRestoreRuntimeOperation").mockRejectedValueOnce(busy);
		await expect(tick()).resolves.toBe("done");
		expect(admit).toHaveBeenCalledTimes(2);
		expect(operation).toHaveBeenCalledOnce();
		expect(app.schedulerRegistry.getStatus(job)).toMatchObject({ totalRuns: 1, totalFailures: 0 });
	});

	it.each([false, true])(
		"checks cancellation again after the inherited proof, fresh=%s",
		async (fresh) => {
			if (fresh) admit.mockRejectedValueOnce(busy);
			vi.spyOn(admission, "withRestoreRuntimeOperation").mockImplementationOnce(
				async <T>(run: () => Promise<T>) => {
					shutdown.abort(busy);
					return run();
				},
			);
			await expect(tick()).rejects.toBe(busy);
			expect(admit).toHaveBeenCalledTimes(fresh ? 2 : 1);
			expect(operation).not.toHaveBeenCalled();
			expect(app.schedulerRegistry.getStatus(job)).toMatchObject({
				totalRuns: 1,
				totalFailures: 1,
				lastStartedAt: null,
			});
		},
	);
});
