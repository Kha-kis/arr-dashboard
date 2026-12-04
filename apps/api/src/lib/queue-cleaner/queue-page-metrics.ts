import { AsyncLocalStorage } from "node:async_hooks";
import { loggers } from "../logger.js";

interface PageMetrics {
	attempts: number;
	failures: number;
	active: number;
	elapsedMs: number;
	lastChange: number;
}

// A clean's secondary import client uses the same page reader and async context.
const scope = new AsyncLocalStorage<PageMetrics>();

function advanceClock(metrics: PageMetrics) {
	const now = performance.now();
	metrics.elapsedMs += metrics.active * (now - metrics.lastChange);
	metrics.lastChange = now;
}

export async function withQueuePageMetrics<T>(clean: () => Promise<T>, logId?: string): Promise<T> {
	const metrics = {
		attempts: 0,
		failures: 0,
		active: 0,
		elapsedMs: 0,
		lastChange: performance.now(),
	};
	try {
		return await scope.run(metrics, clean);
	} finally {
		// A read may outlive an automatic-import preparation deadline. Include its
		// elapsed portion up to clean settlement without awaiting or cancelling it.
		advanceClock(metrics);
		try {
			loggers.queueCleaner.info(
				{
					// The existing Activity row is the join key for overlapping instance cleans.
					...(logId === undefined ? {} : { logId }),
					queuePageAttempts: metrics.attempts,
					queuePageFailures: metrics.failures,
					queuePageCallMs: Math.round(metrics.elapsedMs),
				},
				metrics.active > 0
					? "Queue Cleaner page calls at clean settlement (page read still pending)"
					: "Queue Cleaner page calls at clean settlement",
			);
		} catch {
			// Diagnostics cannot replace the clean's result or error.
		}
	}
}

export async function measureQueuePage<T>(read: () => Promise<T>): Promise<T> {
	const metrics = scope.getStore();
	if (!metrics) return read();
	advanceClock(metrics);
	metrics.attempts++;
	metrics.active++;
	try {
		return await read();
	} catch (error) {
		metrics.failures++;
		throw error;
	} finally {
		advanceClock(metrics);
		metrics.active--;
	}
}
