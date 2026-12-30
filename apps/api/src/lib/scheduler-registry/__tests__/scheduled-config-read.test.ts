import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackupScheduler } from "../../backup/backup-scheduler.js";
import * as runtime from "../../backup/restore-runtime-client.js";
import { withCleanupMaintenanceGuard } from "../../library-cleanup/cleanup-maintenance-gate.js";
import type { PrismaClient } from "../../prisma.js";
import { SCHEDULER_TICK_MS } from "../../queue-cleaner/constants.js";
import { getQueueCleanerScheduler } from "../../queue-cleaner/scheduler.js";

vi.mock("node:timers/promises", { spy: true });

const busy = Object.assign(new Error("refused read proof"), { code: "P1008" });

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(runtime, "isSqliteReadAdmissionBusy").mockImplementation((error) => error === busy);
	vi.mocked(delay).mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
	await getQueueCleanerScheduler().shutdown();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function queue() {
	const configs = vi.fn().mockResolvedValue([]);
	const remove = vi.fn().mockResolvedValue({ count: 1 });
	const app = {
		prisma: {
			queueCleanerConfig: { findMany: configs },
			queueCleanerStrike: { deleteMany: remove },
			queueCleanerLog: { findMany: vi.fn().mockResolvedValue([]) },
		},
	};
	const scheduler = getQueueCleanerScheduler();
	const entries = vi.fn();
	scheduler.setTrackTick((fn) => {
		entries();
		return fn();
	});
	return {
		scheduler,
		configs,
		remove,
		entries,
		async start() {
			await scheduler.initialize(app as never);
			scheduler.start(app as never);
		},
	};
}

function backup() {
	const read = vi.fn().mockResolvedValue(null);
	const update = vi.fn().mockResolvedValue({});
	const notify = vi.fn().mockResolvedValue(undefined);
	const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
	const scheduler = new BackupScheduler(
		{ backupSettings: { findUnique: read, update } } as unknown as PrismaClient,
		logger as unknown as FastifyBaseLogger,
		"/unused",
		notify,
	);
	const create = vi
		.spyOn(
			scheduler as unknown as { runScheduledBackup(retentionCount: number): Promise<void> },
			"runScheduledBackup",
		)
		.mockResolvedValue(undefined);
	return { scheduler, read, update, notify, create };
}

const due = {
	enabled: true,
	intervalType: "HOURLY",
	intervalValue: 1,
	nextRunAt: new Date(0),
	retentionCount: 2,
};
const strikeConfig = [{ instanceId: "one", strikeDecayHours: 4 }];

describe("scheduled configuration reads inside an admitted check", () => {
	it("reselects enabled configurations without repeating the tick or strike removal", async () => {
		const q = queue();
		q.configs.mockResolvedValueOnce(strikeConfig).mockRejectedValueOnce(busy);
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.entries).toHaveBeenCalledTimes(1);
		expect(q.configs).toHaveBeenCalledTimes(3);
		expect(q.configs.mock.calls[2]).toEqual(q.configs.mock.calls[1]);
		expect(q.remove).toHaveBeenCalledTimes(1);
		expect(q.scheduler.getHealth().consecutiveFailures).toBe(0);
	});

	it("uses the new decay selection and never repeats a failed deletion", async () => {
		const q = queue();
		q.configs.mockRejectedValueOnce(busy).mockResolvedValueOnce(strikeConfig);
		q.remove.mockRejectedValueOnce(busy);
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.configs).toHaveBeenCalledTimes(3);
		expect(q.configs.mock.calls[1]).toEqual(q.configs.mock.calls[0]);
		expect(q.remove).toHaveBeenCalledTimes(1);
		expect(delay).toHaveBeenCalledTimes(1);
	});

	it("leaves persistent refusal visible and the following tick usable", async () => {
		const q = queue();
		q.configs.mockResolvedValueOnce([]).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.configs).toHaveBeenCalledTimes(3);
		expect(q.scheduler.getHealth().consecutiveFailures).toBe(1);
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.scheduler.getHealth().consecutiveFailures).toBe(0);
		expect(q.entries).toHaveBeenCalledTimes(2);
	});

	it("retires the waiting decay lookup across a stop and restart", async () => {
		const q = queue();
		q.configs.mockRejectedValueOnce(busy).mockResolvedValueOnce(strikeConfig);
		let waiting: AbortSignal | undefined;
		vi.mocked(delay).mockImplementationOnce(async (_ms, _value, options) => {
			waiting = options?.signal;
			q.scheduler.stop();
			q.scheduler.start({} as never);
		});
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(delay).toHaveBeenCalledTimes(1);
		expect(waiting?.aborted).toBe(true);
		expect(q.configs).toHaveBeenCalledTimes(1);
		expect(q.remove).not.toHaveBeenCalled();
	});

	it("keeps maintenance excluded through the wait and runs a due backup only once", async () => {
		const b = backup();
		b.read.mockRejectedValueOnce(busy).mockResolvedValue(due);
		const maintenance = vi.fn();
		let release!: () => void;
		vi.mocked(delay).mockReturnValueOnce(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		b.scheduler.start();
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(delay).toHaveBeenCalledTimes(1);
			// Enter from a competing context. The backup itself can upgrade its lease.
			await expect(withCleanupMaintenanceGuard(maintenance)).rejects.toThrow("maintenance");
			expect(b.create).not.toHaveBeenCalled();
		} finally {
			release();
			await vi.advanceTimersByTimeAsync(0);
		}
		await b.scheduler.shutdown();
		expect(b.read).toHaveBeenCalledTimes(2);
		expect(maintenance).not.toHaveBeenCalled();
		expect(b.create).toHaveBeenCalledExactlyOnceWith(2);
		expect(b.update).toHaveBeenCalledTimes(1);
		expect(b.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ eventType: "BACKUP_COMPLETED" }),
		);
	});

	it("drains both accepted reads but never repeats a peer's unacknowledged backup", async () => {
		const b = backup();
		let finish!: (settings: typeof due) => void;
		b.read
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			)
			.mockResolvedValue(due);
		b.update.mockRejectedValueOnce(busy);
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(60_000);
		const before = b.read.mock.calls.length;
		finish(due);
		await b.scheduler.shutdown();
		expect(before).toBe(2);
		expect(b.create).toHaveBeenCalledTimes(1);
		expect(b.update).toHaveBeenCalledTimes(1);
		expect(b.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ eventType: "BACKUP_FAILED" }),
		);
	});

	it("discards a deferred due result superseded by a peer with a failed settings write", async () => {
		const b = backup();
		let finish!: (settings: typeof due) => void;
		b.read
			.mockRejectedValueOnce(busy)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					finish = resolve;
				}),
			)
			.mockResolvedValue(due);
		b.update.mockRejectedValueOnce(busy);
		b.scheduler.start();
		try {
			await vi.advanceTimersByTimeAsync(60_000);
			expect(b.read).toHaveBeenCalledTimes(3);
			expect(b.create).toHaveBeenCalledTimes(1);
			expect(b.notify).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ eventType: "BACKUP_FAILED" }),
			);
		} finally {
			finish(due);
			await vi.advanceTimersByTimeAsync(0);
			await b.scheduler.shutdown();
		}
		expect(delay).toHaveBeenCalledTimes(1);
		expect(b.create).toHaveBeenCalledTimes(1);
		expect(b.update).toHaveBeenCalledTimes(1);
		expect(b.notify).toHaveBeenCalledTimes(1);
	});

	it("does not start a backup when the deferred result reaches a retired caller", async () => {
		const b = backup();
		let finish!: (settings: typeof due) => void;
		b.read.mockRejectedValueOnce(busy).mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(b.read).toHaveBeenCalledTimes(2);
		finish(due);
		queueMicrotask(() => b.scheduler.closeAdmission());
		await vi.advanceTimersByTimeAsync(0);
		await b.scheduler.shutdown();
		expect(b.create).not.toHaveBeenCalled();
		expect(b.notify).not.toHaveBeenCalled();
	});

	it("does not delete strikes when the deferred result reaches a retired caller", async () => {
		const q = queue();
		let finish!: (rows: typeof strikeConfig) => void;
		q.configs.mockRejectedValueOnce(busy).mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.configs).toHaveBeenCalledTimes(2);
		finish(strikeConfig);
		queueMicrotask(() => q.scheduler.stop());
		await vi.advanceTimersByTimeAsync(0);
		expect(q.remove).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"reports a rejected deferred backup read only while current (retired=%s)",
		async (retired) => {
			const b = backup();
			let rejectRead!: (error: Error) => void;
			b.read.mockRejectedValueOnce(busy).mockReturnValueOnce(
				new Promise((_resolve, reject) => {
					rejectRead = reject;
				}),
			);
			b.scheduler.start();
			await vi.advanceTimersByTimeAsync(0);
			expect(b.read).toHaveBeenCalledTimes(2);
			rejectRead(busy);
			if (retired) queueMicrotask(() => b.scheduler.closeAdmission());
			await vi.advanceTimersByTimeAsync(0);
			await b.scheduler.shutdown();
			expect(b.create).not.toHaveBeenCalled();
			expect(b.notify.mock.calls.map(([notice]) => notice.eventType)).toEqual(
				retired ? [] : ["BACKUP_FAILED"],
			);
			expect(delay).toHaveBeenCalledTimes(1);
		},
	);

	it("finishes an admitted strike deletion but never starts the next one after a restart", async () => {
		const q = queue();
		q.configs
			.mockRejectedValueOnce(busy)
			.mockResolvedValueOnce([...strikeConfig, { instanceId: "two", strikeDecayHours: 8 }]);
		let finish!: () => void;
		q.remove.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = () => resolve({ count: 1 });
			}),
		);
		await q.start();
		await vi.advanceTimersByTimeAsync(SCHEDULER_TICK_MS);
		expect(q.remove).toHaveBeenCalledTimes(1);
		q.scheduler.stop();
		q.scheduler.start({} as never);
		finish();
		await vi.advanceTimersByTimeAsync(0);
		expect(q.remove).toHaveBeenCalledTimes(1);
		expect(q.configs).toHaveBeenCalledTimes(2);
	});

	it("rechecks disabled settings without emitting a backup failure", async () => {
		const b = backup();
		b.read.mockRejectedValueOnce(busy).mockResolvedValueOnce({ ...due, enabled: false });
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		await b.scheduler.shutdown();
		expect(b.read).toHaveBeenCalledTimes(2);
		expect(b.create).not.toHaveBeenCalled();
		expect(b.notify).not.toHaveBeenCalled();
	});

	it.each(["P1008", "P2028", "P2010"])("does not retry an unmarked %s", async (code) => {
		const b = backup();
		b.read
			.mockRejectedValueOnce(Object.assign(new Error("unknown failure"), { code }))
			.mockResolvedValue(due);
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		await b.scheduler.shutdown();
		expect(b.read).toHaveBeenCalledTimes(1);
		expect(b.create).not.toHaveBeenCalled();
		expect(b.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ eventType: "BACKUP_FAILED" }),
		);
		expect(delay).not.toHaveBeenCalled();
	});

	it("stops a pending wait on shutdown without reading or sending a notification", async () => {
		const b = backup();
		b.read.mockRejectedValueOnce(busy).mockResolvedValue(due);
		let waiting: AbortSignal | undefined;
		vi.mocked(delay).mockImplementationOnce(async (_ms, _value, options) => {
			b.scheduler.closeAdmission();
			waiting = options?.signal;
			throw new Error("interrupted");
		});
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		await b.scheduler.shutdown();
		expect(delay).toHaveBeenCalledTimes(1);
		expect(waiting?.aborted).toBe(true);
		expect(b.read).toHaveBeenCalledTimes(1);
		expect(b.create).not.toHaveBeenCalled();
		expect(b.notify).not.toHaveBeenCalled();
	});

	it("does not re-run the backup when the write outcome is unknown", async () => {
		const b = backup();
		b.read.mockResolvedValue(due);
		b.update.mockRejectedValueOnce(busy);
		b.scheduler.start();
		await vi.advanceTimersByTimeAsync(0);
		await b.scheduler.shutdown();
		expect(b.create).toHaveBeenCalledTimes(1);
		expect(b.update).toHaveBeenCalledTimes(1);
		expect(delay).not.toHaveBeenCalled();
		expect(b.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ eventType: "BACKUP_FAILED" }),
		);
	});
});
