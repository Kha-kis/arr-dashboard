import { afterEach, expect, it, vi } from "vitest";
import { loggers } from "../../logger.js";
import { measureQueuePage, withQueuePageMetrics } from "../queue-page-metrics.js";

afterEach(() => vi.restoreAllMocks());

it("sums overlapping page time up to settlement without waiting for a detached read", async () => {
	const info = vi.spyOn(loggers.queueCleaner, "info").mockImplementation(() => {});
	let now = 100;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	let failLate!: (error: Error) => void;
	const pending = new Promise<void>((_resolve, reject) => {
		failLate = reject;
	});
	let detached!: Promise<void>;
	await withQueuePageMetrics(async () => {
		now = 110;
		detached = measureQueuePage(() => pending);
		now = 115;
		await measureQueuePage(async () => {
			now = 125;
		});
		now = 130;
	});
	expect(info.mock.calls).toEqual([
		[
			{ queuePageAttempts: 2, queuePageFailures: 0, queuePageCallMs: 30 },
			"Queue Cleaner page calls at clean settlement (page read still pending)",
		],
	]);
	now = 180;
	const rejection = new Error("page failed after clean settlement");
	failLate(rejection);
	await expect(detached).rejects.toBe(rejection);
	expect(info).toHaveBeenCalledTimes(1);
	expect(info.mock.calls[0]?.[0]).toMatchObject({ queuePageCallMs: 30, queuePageFailures: 0 });
});

it("preserves a result and the original rejection when the logger throws", async () => {
	const info = vi.spyOn(loggers.queueCleaner, "info").mockImplementation(() => {
		throw new Error("sink unavailable");
	});
	const original = new Error("provider rejection");
	const fail = async () => {
		throw original;
	};
	await expect(withQueuePageMetrics(() => measureQueuePage(fail))).rejects.toBe(original);
	await expect(withQueuePageMetrics(async () => 42)).resolves.toBe(42);
	expect(info).toHaveBeenCalledTimes(2);
});

it("continues when the structured logging method is missing", async () => {
	const logger = loggers.queueCleaner;
	const descriptor = Object.getOwnPropertyDescriptor(logger, "info");
	try {
		Object.defineProperty(logger, "info", { configurable: true, value: undefined });
		await expect(withQueuePageMetrics(async () => 42)).resolves.toBe(42);
	} finally {
		if (descriptor) Object.defineProperty(logger, "info", descriptor);
		else Reflect.deleteProperty(logger, "info");
	}
});
