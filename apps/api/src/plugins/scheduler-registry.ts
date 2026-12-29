import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { isRestoreRuntimeContention } from "../lib/backup/restore-runtime-admission.js";
import {
	CleanupMaintenanceConflictError,
	withCleanupOperationGuard,
} from "../lib/library-cleanup/cleanup-maintenance-gate.js";
import { KNOWN_JOBS } from "../lib/scheduler-registry/job-definitions.js";
import {
	SchedulerRegistry,
	type TickWrapper,
} from "../lib/scheduler-registry/scheduler-registry.js";

// A periodic check can outlast a short SQLite writer. A callback or a
// release failure can follow real work, so only pre-entry refusals may wait.
async function admitPeriodicTick<T>(
	admit: TickWrapper,
	operation: () => Promise<T>,
	signal: AbortSignal,
	isCurrent?: () => boolean,
): Promise<T> {
	let entered = false;
	const attempt = (refusal?: unknown) =>
		admit(() => {
			if (signal.aborted) throw refusal ?? signal.reason;
			// Cleanup verifies the inherited ticket again. Mark entry only after
			// both proofs and the maintenance gate, immediately before the job.
			return withCleanupOperationGuard(() => {
				if (signal.aborted) throw refusal ?? signal.reason;
				entered = true;
				return operation();
			});
		});
	// Keep the short path for brief writers. One last wait covers the rest of
	// SQLite's five-second busy budget without holding a ticket or polling.
	let refusal: unknown;
	for (const waitMs of [200, 4_800]) {
		try {
			return await attempt(refusal);
		} catch (error) {
			if (
				entered ||
				signal.aborted ||
				!isRestoreRuntimeContention(error) ||
				isCurrent?.() === false
			)
				throw error;
			refusal = error;
		}
		try {
			await delay(waitMs, undefined, { signal });
		} catch {
			throw refusal;
		}
		if (signal.aborted || isCurrent?.() === false) throw refusal;
	}
	return attempt(refusal);
}

/**
 * Bind only the timer's due-work check during plugin registration. Manual
 * actions and work launched by an admitted check stay single-attempt.
 */
export function periodicCheck(
	app: FastifyInstance,
	jobId: string,
	withProducer?: TickWrapper,
): TickWrapper {
	const shutdown = new AbortController();
	app.addHook("preClose", async () => shutdown.abort());
	return (operation, isCurrent) =>
		app.schedulerRegistry.track(jobId, operation, {
			retryBusyAdmission: shutdown.signal,
			isCurrent,
			withProducer,
		});
}

declare module "fastify" {
	interface FastifyInstance {
		/**
		 * Process-local catalog of background schedulers + their runtime status.
		 * Individual scheduler plugins call `app.schedulerRegistry.register(...)`
		 * in their `onReady` hook and may wrap ticks with `registry.track(...)`.
		 *
		 * See lib/scheduler-registry/scheduler-registry.ts for the full model.
		 */
		schedulerRegistry: SchedulerRegistry;
	}
}

/**
 * Registers the singleton SchedulerRegistry decoration.
 *
 * This plugin must be registered before any scheduler plugin so those plugins
 * can call `app.schedulerRegistry.register(...)` during their own `onReady`
 * hooks. The registry itself has no initialization — creation is synchronous.
 */
const schedulerRegistryPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const admit: TickWrapper = (operation) =>
			app.restoreRuntime.runIndependentOperation(operation, "scheduler");
		const registry = new SchedulerRegistry(
			undefined,
			(operation, { retryBusyAdmission: signal, withProducer, isCurrent }) => {
				// Reacquire the producer on each proof. Never sleep holding its
				// cleanup lease or a Restore ticket. Backup can upgrade this sole lease.
				const guarded: TickWrapper = withProducer ? (fn) => withProducer(() => admit(fn)) : admit;
				return signal
					? admitPeriodicTick(guarded, operation, signal, isCurrent)
					: guarded(() => withCleanupOperationGuard(operation));
			},
			(error) => error instanceof CleanupMaintenanceConflictError,
		);
		// Pre-register every known job so the /api/system/jobs surface always
		// reflects the full catalog — even jobs whose plugin has not yet adopted
		// `registry.track()` show up as idle with no execution data.
		for (const definition of KNOWN_JOBS) {
			registry.register(definition);
		}
		app.decorate("schedulerRegistry", registry);
	},
	{
		name: "scheduler-registry",
	},
);

export default schedulerRegistryPlugin;
