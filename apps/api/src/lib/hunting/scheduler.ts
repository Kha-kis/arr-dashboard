import type { FastifyInstance } from "fastify";
import { withIndependentCleanupOperationGuard } from "../library-cleanup/cleanup-maintenance-gate.js";
import { loggers } from "../logger.js";
import {
	passthroughTickWrapper,
	type TickWrapper,
} from "../scheduler-registry/scheduler-registry.js";
import { withTimeout } from "../utils/delay.js";
import { getErrorMessage } from "../utils/error-message.js";
import { getHuntingSearchPauseReason } from "./command-pause.js";
import {
	MAX_HUNT_DURATION_MS,
	MIN_INSTANCE_COOLDOWN_MINS,
	MIN_MANUAL_HUNT_COOLDOWN_MINS,
} from "./constants.js";
import { executeHuntWithSdk, type HuntResult } from "./hunt-executor.js";

const log = loggers.hunting;

/**
 * Hunting Scheduler
 *
 * Manages automated hunt jobs for missing content and quality upgrades.
 * Uses a simple interval-based approach that can be replaced with node-cron later.
 * Enforces minimum cooldown periods to prevent overwhelming arr instances.
 */

// Track last hunt times per instance (in-memory for cooldown enforcement)
type ManualBinding = {
	userId: string;
	configId: string;
	service: string;
	connectionGeneration: number;
};
interface InstanceHuntTimes {
	lastAnyHunt: Date | null;
	lastMissingHunt: Date | null;
	lastUpgradeHunt: Date | null;
}

class HuntingScheduler {
	private app: FastifyInstance | null = null;
	private running = false;
	private intervalId: NodeJS.Timeout | null = null;
	private trackTick: TickWrapper = passthroughTickWrapper;
	private trackHunt: TickWrapper = passthroughTickWrapper;
	private shuttingDown = false;
	private shutdownComplete = false;
	private shutdownPromise: Promise<void> | null = null;
	private pendingWork = new Set<Promise<unknown>>();
	// Tracks an in-flight scheduler tick so a new tick (fired by setInterval)
	// is suppressed while the prior one is still paginating. Slow ARR services
	// can make a single tick span many minutes; without this, hunt rounds stack
	// up and multiply paginator memory + API-cap pressure. See issue #457.
	private inFlightTick: Promise<void> | null = null;
	private skippedTicksWhileBusy = 0;
	// A tick may be awaiting slow database reads when scheduled hunts are
	// stopped. Bind admission to the start/stop lifecycle that created it so a
	// stale tick cannot resume after Stop, including across a quick restart.
	private scheduledRunGeneration = 0;
	// withTimeout does not cancel ARR commands. Keep per-instance ownership
	// until the raw executor settles so a later tick cannot duplicate it.
	private activeHuntExecutions = new Set<string>();

	/**
	 * Wire an optional tick wrapper (used by the plugin to route ticks
	 * through the SchedulerRegistry). Safe to call multiple times.
	 */
	setTrackTick(trackTick: TickWrapper): void {
		this.trackTick = trackTick;
	}

	/** Wire accepted hunt lifetime after initialization, including manual hunts. */
	setTrackHunt(trackHunt: TickWrapper): void {
		this.trackHunt = trackHunt;
	}
	// In-memory cooldown tracking (supplements database timestamps)
	private instanceHuntTimes: Map<string, InstanceHuntTimes> = new Map();

	/**
	 * Initialize the scheduler with the app instance
	 * This must be called before any hunts can run (manual or scheduled)
	 */
	initialize(app: FastifyInstance): Promise<void> {
		if (this.shuttingDown && !this.shutdownComplete) {
			throw new Error("Hunting scheduler is shutting down");
		}
		this.shuttingDown = false;
		this.shutdownComplete = false;
		this.shutdownPromise = null;
		this.app = app;
		// A new lifecycle must not retain a producer bound to the previous app.
		this.trackHunt = passthroughTickWrapper;

		// Join startup cleanup before activation closes starting admission.
		return this.trackWork(
			withIndependentCleanupOperationGuard(() => this.cleanupStuckHunts()).catch((error) => {
				log.error({ err: error }, "Failed to cleanup stuck hunts on init");
			}),
		);
	}

	/**
	 * Clean up hunts that were left in "running" state from previous app runs
	 * This can happen if the app crashes or is restarted during a hunt
	 */
	private async cleanupStuckHunts(): Promise<void> {
		if (!this.app) return;

		try {
			const stuckHunts = await this.app.prisma.huntLog.findMany({
				where: { status: "running" },
			});

			if (stuckHunts.length > 0) {
				await this.app.prisma.huntLog.updateMany({
					where: { status: "running" },
					data: {
						status: "error",
						message: "Hunt was interrupted (app restart or crash)",
						completedAt: new Date(),
					},
				});
			}
		} catch (error) {
			log.error({ err: error }, "Failed to cleanup stuck hunts");
		}
	}

	/**
	 * Start the hunting scheduler (automatic/scheduled hunts)
	 */
	start(app: FastifyInstance): void {
		if (this.running || this.shuttingDown || getHuntingSearchPauseReason()) {
			return;
		}

		// Initialize if not already done
		if (!this.app) {
			this.app = app;
		}
		const scheduledRunGeneration = ++this.scheduledRunGeneration;
		this.running = true;

		// Check every minute for hunts that need to run. Overlap protection
		// lives in runTickIfIdle so we don't pollute the SchedulerRegistry
		// stats with zero-work "ticks" when we skip due to a slow prior round.
		this.intervalId = setInterval(() => {
			this.runTickIfIdle(scheduledRunGeneration);
		}, 60 * 1000);
	}

	/**
	 * Run a scheduler tick only when no prior tick is in flight.
	 *
	 * The default 60s setInterval cadence is shorter than the worst-case tick
	 * duration on slow services (e.g., a 1.5M-track Lidarr with ~92k wanted
	 * albums paginated at several seconds per page). Without this guard a
	 * second tick fires before the first finishes — observed in issue #427
	 * as 16 concurrent `fetchWantedWithWrapAround` paginators rooted at the
	 * same scheduler. Skipped ticks are logged with a running counter so the
	 * condition is visible to operators; the counter is summarized when the
	 * busy tick finally completes.
	 */
	private runTickIfIdle(scheduledRunGeneration = this.scheduledRunGeneration): void {
		if (this.shuttingDown) return;
		if (this.inFlightTick) {
			this.skippedTicksWhileBusy += 1;
			log.warn(
				{ skippedSinceLastRun: this.skippedTicksWhileBusy },
				"Skipping hunt scheduler tick — prior tick still in flight",
			);
			return;
		}

		this.inFlightTick = this.trackWork(
			(async () => {
				try {
					const current = () =>
						!this.shuttingDown && this.scheduledRunGeneration === scheduledRunGeneration;
					await this.trackTick(
						() => (current() ? this.tick(scheduledRunGeneration) : Promise.resolve()),
						current,
					);
				} catch (error) {
					log.error({ err: error }, "Scheduler tick failed");
				} finally {
					if (this.skippedTicksWhileBusy > 0) {
						log.info(
							{ skippedSinceLastRun: this.skippedTicksWhileBusy },
							"Hunt scheduler tick completed; resuming normal cadence",
						);
						this.skippedTicksWhileBusy = 0;
					}
					this.inFlightTick = null;
				}
			})(),
		);
	}

	/**
	 * Stop the hunting scheduler (automatic/scheduled hunts only)
	 * Manual hunts can still be triggered when stopped
	 */
	stop(): void {
		if (!this.running) {
			return;
		}

		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}

		this.running = false;
		this.scheduledRunGeneration += 1;
		// Keep app reference so manual hunts still work
	}

	/** Terminal drain, distinct from pausing automatic scheduling with stop(). */
	shutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.shuttingDown = true;
		this.stop();
		this.shutdownPromise = (async () => {
			// Admitted work may register a raw executor after an asynchronous lookup.
			// Re-snapshot until both outer bookkeeping and uncancelled work settle.
			while (this.pendingWork.size > 0) {
				await Promise.allSettled([...this.pendingWork]);
			}
			this.shutdownComplete = true;
		})();
		return this.shutdownPromise;
	}

	private trackWork<T>(work: Promise<T>): Promise<T> {
		this.pendingWork.add(work);
		void work.then(
			() => this.pendingWork.delete(work),
			() => this.pendingWork.delete(work),
		);
		return work;
	}

	/**
	 * Check if scheduler is running
	 */
	isRunning(): boolean {
		return this.running;
	}

	/**
	 * Trigger a manual hunt (with cooldown check)
	 * Starts the hunt immediately instead of waiting for scheduler tick
	 */
	triggerManualHunt(
		instanceId: string,
		type: "missing" | "upgrade",
		service?: string,
		binding?: ManualBinding,
	): { queued: boolean; message: string } {
		const pauseReason = getHuntingSearchPauseReason(service, type);
		if (pauseReason) return { queued: false, message: pauseReason };
		if (this.shuttingDown) {
			return { queued: false, message: "Hunting scheduler is shutting down" };
		}
		if (this.activeHuntExecutions.has(instanceId)) {
			return { queued: false, message: "Hunt already in progress for this instance" };
		}
		// Check cooldowns before running
		const cooldownCheck = this.checkCooldown(instanceId, type, true);
		if (!cooldownCheck.ok) {
			return { queued: false, message: cooldownCheck.message };
		}

		if (!this.app) {
			return { queued: false, message: "Scheduler not started" };
		}

		// Update hunt times immediately to prevent race conditions with rapid API calls
		this.updateHuntTimes(instanceId, type);

		// Run hunt immediately in background (don't await - let API return quickly)
		this.trackWork(
			this.runHunt(instanceId, type, true, binding).catch((error) => {
				log.error({ err: error, instanceId }, "Manual hunt failed");
			}),
		);

		return { queued: true, message: `${type} hunt started` };
	}

	/**
	 * Check if an instance is within cooldown period
	 */
	private checkCooldown(
		instanceId: string,
		type: "missing" | "upgrade",
		isManual: boolean,
	): { ok: boolean; message: string } {
		const now = new Date();
		const times = this.instanceHuntTimes.get(instanceId);

		if (!times) {
			return { ok: true, message: "No previous hunts recorded" };
		}

		// Check global instance cooldown (prevents back-to-back requests)
		if (times.lastAnyHunt) {
			const minsSinceLastHunt = (now.getTime() - times.lastAnyHunt.getTime()) / (60 * 1000);
			if (minsSinceLastHunt < MIN_INSTANCE_COOLDOWN_MINS) {
				const waitMins = Math.ceil(MIN_INSTANCE_COOLDOWN_MINS - minsSinceLastHunt);
				return {
					ok: false,
					message: `Instance cooldown: wait ${waitMins} minute(s) between hunts`,
				};
			}
		}

		// For manual hunts, also check type-specific cooldown
		if (isManual) {
			const lastTypeHunt = type === "missing" ? times.lastMissingHunt : times.lastUpgradeHunt;
			if (lastTypeHunt) {
				const minsSinceLastTypeHunt = (now.getTime() - lastTypeHunt.getTime()) / (60 * 1000);
				if (minsSinceLastTypeHunt < MIN_MANUAL_HUNT_COOLDOWN_MINS) {
					const waitMins = Math.ceil(MIN_MANUAL_HUNT_COOLDOWN_MINS - minsSinceLastTypeHunt);
					return {
						ok: false,
						message: `Manual hunt cooldown: wait ${waitMins} minute(s) before another ${type} hunt`,
					};
				}
			}
		}

		return { ok: true, message: "Cooldown satisfied" };
	}

	/**
	 * Update hunt times after a successful hunt
	 */
	private updateHuntTimes(instanceId: string, type: "missing" | "upgrade"): void {
		const now = new Date();
		const existing = this.instanceHuntTimes.get(instanceId) ?? {
			lastAnyHunt: null,
			lastMissingHunt: null,
			lastUpgradeHunt: null,
		};

		existing.lastAnyHunt = now;
		if (type === "missing") {
			existing.lastMissingHunt = now;
		} else {
			existing.lastUpgradeHunt = now;
		}

		this.instanceHuntTimes.set(instanceId, existing);
	}

	/**
	 * Main scheduler tick - runs every minute
	 */
	private async tick(scheduledRunGeneration: number): Promise<void> {
		if (!this.app) return;

		try {
			await this.processScheduledHunts(scheduledRunGeneration);
		} catch (error) {
			log.error({ err: error }, "Tick error");
		}
	}

	/**
	 * Check and process scheduled hunts
	 */
	private async processScheduledHunts(scheduledRunGeneration?: number): Promise<void> {
		if (!this.app || this.shuttingDown || getHuntingSearchPauseReason()) return;
		const isCurrentScheduledRun = () =>
			scheduledRunGeneration === undefined ||
			(this.running &&
				scheduledRunGeneration === this.scheduledRunGeneration &&
				!this.shuttingDown);

		const now = new Date();
		const ONE_HOUR_MS = 60 * 60 * 1000;

		// Reset expired portable counters only for an enabled legacy execution path.
		// Guarded Sonarr and Radarr searches use the destination's durable window instead.
		const expiredConfigs = await this.app.prisma.huntConfig.findMany({
			where: {
				OR: [{ huntMissingEnabled: true }, { huntUpgradesEnabled: true }],
				apiCallsResetAt: { lt: now },
			},
			select: {
				id: true,
				apiCallsResetAt: true,
				huntMissingEnabled: true,
				huntUpgradesEnabled: true,
				instance: { select: { service: true } },
			},
		});
		if (!isCurrentScheduledRun()) return;
		for (const ec of expiredConfigs) {
			if (!isCurrentScheduledRun()) return;
			const { service } = ec.instance;
			const legacyMissing =
				ec.huntMissingEnabled &&
				service !== "SONARR" &&
				service !== "RADARR" &&
				!getHuntingSearchPauseReason(service, "missing");
			const legacyUpgrade =
				ec.huntUpgradesEnabled &&
				service !== "SONARR" &&
				service !== "RADARR" &&
				!getHuntingSearchPauseReason(service, "upgrade");
			if (!legacyMissing && !legacyUpgrade) continue;
			// Advance from the original resetAt to avoid drift
			let nextReset = ec.apiCallsResetAt
				? new Date(ec.apiCallsResetAt.getTime() + ONE_HOUR_MS)
				: new Date(now.getTime() + ONE_HOUR_MS);
			// If still in the past (e.g., after long downtime), snap to now + 1h
			if (nextReset <= now) nextReset = new Date(now.getTime() + ONE_HOUR_MS);

			await this.app.prisma.huntConfig.update({
				where: { id: ec.id },
				data: { apiCallsThisHour: 0, apiCallsResetAt: nextReset },
			});
			if (!isCurrentScheduledRun()) return;
		}

		// Get all enabled hunt configs (after reset, so counts are fresh)
		if (!isCurrentScheduledRun()) return;
		const configs = await this.app.prisma.huntConfig.findMany({
			where: {
				OR: [{ huntMissingEnabled: true }, { huntUpgradesEnabled: true }],
			},
			include: {
				instance: true,
			},
		});
		if (!isCurrentScheduledRun()) return;

		for (const config of configs) {
			if (!isCurrentScheduledRun()) return;
			// Check if we're over API cap
			if (
				config.instance.service !== "SONARR" &&
				config.instance.service !== "RADARR" &&
				config.apiCallsThisHour >= config.hourlyApiCap
			) {
				continue;
			}

			// Note: Queue threshold check is intentionally done inside executeHuntWithSdk() rather than here.
			// This avoids making unnecessary API calls for instances that aren't due for a hunt,
			// and ensures the queue is checked at execution time (not scheduling time).

			// Both modes share the instance cooldown. A hold before the first
			// charged read leaves its persisted due time unchanged. Let the other
			// due mode go first after cooldown, even when that hold persists.
			const guarded = config.instance.service === "SONARR" || config.instance.service === "RADARR";
			const previous = this.instanceHuntTimes.get(config.instanceId);
			const upgradeFirst =
				guarded &&
				(previous?.lastMissingHunt?.getTime() ?? 0) > (previous?.lastUpgradeHunt?.getTime() ?? 0);
			const order = upgradeFirst
				? (["upgrade", "missing"] as const)
				: (["missing", "upgrade"] as const);
			for (const mode of order) {
				if (!isCurrentScheduledRun()) return;
				const missing = mode === "missing";
				const enabled = missing ? config.huntMissingEnabled : config.huntUpgradesEnabled;
				if (!enabled || getHuntingSearchPauseReason(config.instance.service, mode)) continue;
				const last = missing ? config.lastMissingHunt : config.lastUpgradeHunt;
				const minutes = missing ? config.missingIntervalMins : config.upgradeIntervalMins;
				if (now.getTime() >= (last?.getTime() ?? 0) + minutes * 60000)
					await this.runHunt(config.instanceId, mode);
			}
		}
	}

	/**
	 * Execute a hunt for an instance
	 */
	private runHunt(
		instanceId: string,
		type: "missing" | "upgrade",
		isManual = false,
		binding?: ManualBinding,
	): Promise<void> {
		if (this.shuttingDown || getHuntingSearchPauseReason()) return Promise.resolve();
		return this.trackWork(
			this.trackHunt(() => this.runHuntWork(instanceId, type, isManual, binding)),
		);
	}

	private async runHuntWork(
		instanceId: string,
		type: "missing" | "upgrade",
		isManual = false,
		binding?: ManualBinding,
	): Promise<void> {
		if (this.activeHuntExecutions.has(instanceId)) return;
		this.activeHuntExecutions.add(instanceId);
		let executionStarted = false;
		let executionSettled = false;
		let outerSettled = false;
		const releaseOwnershipIfSettled = () => {
			if (outerSettled && (!executionStarted || executionSettled)) {
				this.activeHuntExecutions.delete(instanceId);
			}
		};
		try {
			return await withIndependentCleanupOperationGuard(async () => {
				if (!this.app) return;

				// For scheduled hunts, enforce cooldown check here
				// For manual hunts, skip this check since triggerManualHunt already checked
				// and called updateHuntTimes (which would cause this check to fail)
				if (!isManual) {
					const cooldownCheck = this.checkCooldown(instanceId, type, false);
					if (!cooldownCheck.ok) {
						return;
					}
				}

				const startTime = Date.now();

				// Get config and instance
				const config = await this.app.prisma.huntConfig.findUnique({
					where: { instanceId },
					include: { instance: true },
				});

				if (!config) {
					log.error({ instanceId }, "No config found for instance");
					return;
				}

				// A queued manual request cannot transfer to a replacement config,
				// account or destination before the worker acquires its own authority.
				if (
					binding &&
					(binding.userId !== config.instance.userId ||
						binding.service !== config.instance.service ||
						binding.configId !== config.id ||
						binding.connectionGeneration !== config.instance.connectionGeneration)
				)
					return;
				if (getHuntingSearchPauseReason(config.instance.service, type)) return;

				if (!isManual) {
					const enabled =
						type === "missing" ? config.huntMissingEnabled : config.huntUpgradesEnabled;
					if (!enabled) return;

					// The tick's config list is only a candidate snapshot. A prior
					// manual/scheduled run or settings edit may have changed the
					// persisted due time while this instance waited in the batch.
					// Recheck the freshly loaded config immediately before admitting
					// the scheduled run. Stop still allows work that already reached
					// this guarded execution path to settle.
					const lastRun = type === "missing" ? config.lastMissingHunt : config.lastUpgradeHunt;
					const intervalMins =
						type === "missing" ? config.missingIntervalMins : config.upgradeIntervalMins;
					const nextRunAt = (lastRun?.getTime() ?? 0) + intervalMins * 60 * 1000;
					if (Date.now() < nextRunAt) return;
				}

				// Create log entry with "running" status
				const huntLogEntry = await this.app.prisma.huntLog.create({
					data: {
						instanceId,
						huntType: type,
						status: "running",
						itemsSearched: 0,
						itemsFound: 0,
					},
				});

				// Update hunt times immediately to prevent race conditions
				this.updateHuntTimes(instanceId, type);

				try {
					// Execute the actual hunt using hunt-executor with timeout protection
					const execution = this.trackWork(
						withIndependentCleanupOperationGuard(() =>
							executeHuntWithSdk(
								this.app!,
								config.instance,
								config,
								type,
								isManual ? "manual" : "scheduled",
							),
						),
					);
					executionStarted = true;
					void execution
						.finally(() => {
							executionSettled = true;
							releaseOwnershipIfSettled();
						})
						.catch(() => undefined);
					const result: HuntResult = await withTimeout(
						execution,
						MAX_HUNT_DURATION_MS,
						`Hunt timed out after ${MAX_HUNT_DURATION_MS / 1000} seconds`,
					);

					// Update log with results
					const durationMs = Date.now() - startTime;
					await this.app.prisma.huntLog.update({
						where: { id: huntLogEntry.id },
						data: {
							itemsSearched: result.itemsSearched,
							itemsFound: result.itemsGrabbed,
							// searchedItems = items we triggered searches for
							searchedItems:
								result.searchedItems.length > 0 ? JSON.stringify(result.searchedItems) : null,
							// foundItems = items that were actually grabbed (reusing existing field)
							foundItems:
								result.grabbedItems.length > 0 ? JSON.stringify(result.grabbedItems) : null,
							status: result.status,
							message: result.nextEligibleAt
								? `${result.message} Next eligible time: ${result.nextEligibleAt}.`
								: result.message,
							durationMs,
							completedAt: new Date(),
						},
					});

					log.info(
						{
							instanceLabel: config.instance.label,
							huntType: type,
							status: result.status,
							itemsSearched: result.itemsSearched,
							itemsGrabbed: result.itemsGrabbed,
							apiCalls: result.apiCallsMade,
							durationMs,
						},
						"Hunt completed",
					);

					// Fire-and-forget notification for hunt results
					const huntMeta = {
						instance: config.instance.label,
						service: config.instance.service,
						huntType: type,
						itemsSearched: result.itemsSearched,
						itemsGrabbed: result.itemsGrabbed,
						apiCalls: result.apiCallsMade,
						durationMs,
						grabbedItems: result.grabbedItems.slice(0, 5).map((g) => g.title),
					};
					if (result.itemsGrabbed > 0) {
						await this.app.notificationService
							?.notify(
								{
									eventType: "HUNT_CONTENT_FOUND",
									title: `Hunt found ${result.itemsGrabbed} item(s) on ${config.instance.label}`,
									body: result.message,
									url: "/hunting",
									metadata: huntMeta,
								},
								{ userId: config.instance.userId },
							)
							.catch((err) => {
								log.warn(
									{ err, instanceLabel: config.instance.label },
									"Hunt notification dispatch failed",
								);
							});
					} else if (result.status === "completed") {
						await this.app.notificationService
							?.notify(
								{
									eventType: "HUNT_COMPLETED",
									title: `Hunt completed on ${config.instance.label}`,
									body: result.message,
									url: "/hunting",
									metadata: huntMeta,
								},
								{ userId: config.instance.userId },
							)
							.catch((err) => {
								log.warn(
									{ err, instanceLabel: config.instance.label },
									"Hunt notification dispatch failed",
								);
							});
					} else if (result.status === "error") {
						// A returned error result (e.g., queue-check connectivity failure)
						// does not throw, so the outer catch below never fires for it.
						// Surface it explicitly so an offline instance doesn't silently
						// stop hunting. (Issue #438 follow-up.)
						await this.app.notificationService
							?.notify(
								{
									eventType: "HUNT_FAILED",
									title: result.commandOutcomeUnknown
										? `Hunt command outcome unknown on ${config.instance.label}`
										: `Hunt failed on ${config.instance.label}`,
									body: result.message,
									url: "/hunting",
									metadata: huntMeta,
								},
								{ userId: config.instance.userId },
							)
							.catch((err) => {
								log.warn(
									{ err, instanceLabel: config.instance.label },
									"Hunt failure notification dispatch failed",
								);
							});
					}

					// Update config timestamps and API call count (only if we actually made API calls)
					if (result.status !== "skipped" && result.apiCallsMade > 0) {
						const anchored =
							config.instance.service === "SONARR" || config.instance.service === "RADARR";
						const updateData: Record<string, unknown> = anchored
							? {}
							: { apiCallsThisHour: { increment: result.apiCallsMade } };

						if (type === "missing") {
							updateData.lastMissingHunt = new Date();
						} else {
							updateData.lastUpgradeHunt = new Date();
						}

						if (!anchored && !config.apiCallsResetAt) {
							updateData.apiCallsResetAt = new Date(Date.now() + 60 * 60 * 1000);
						}

						try {
							await this.app.prisma.huntConfig.update({
								where: { id: config.id },
								data: updateData,
							});
						} catch (error) {
							// Hunt Activity is already durable. Keep its result authoritative;
							// this separate usage write is unconfirmed and must not become HUNT_FAILED.
							log.error(
								{ err: error, instanceId, huntType: type },
								"Hunt result saved, but API usage accounting is unconfirmed",
							);
							await this.app.notificationService
								?.notify(
									{
										eventType: "SYSTEM_ERROR",
										title: "Hunt API usage accounting unconfirmed",
										body: "The Hunt result was saved, but its API usage count and last run time could not be confirmed.",
										url: "/hunting",
										metadata: { subsystem: "hunting", huntType: type },
									},
									{ userId: config.instance.userId },
								)
								.catch((notifyError) => {
									log.warn(
										{ err: notifyError, instanceId, huntType: type },
										"Failed to report unconfirmed Hunt API usage accounting",
									);
								});
						}
					}
				} catch (error) {
					const durationMs = Date.now() - startTime;
					const message = getErrorMessage(error, "Unknown error");

					await this.app.prisma.huntLog.update({
						where: { id: huntLogEntry.id },
						data: {
							status: "error",
							message,
							durationMs,
							completedAt: new Date(),
						},
					});

					log.error({ err: error, instanceLabel: config.instance.label }, "Hunt error");

					// Fire-and-forget notification for hunt failure
					await this.app.notificationService
						?.notify(
							{
								eventType: "HUNT_FAILED",
								title: `Hunt failed on ${config.instance.label}`,
								body: message,
								url: "/hunting",
								metadata: {
									instance: config.instance.label,
									service: config.instance.service,
									huntType: type,
									durationMs,
								},
							},
							{ userId: config.instance.userId },
						)
						.catch((err) => {
							log.warn(
								{ err, instanceLabel: config.instance.label },
								"Hunt failure notification dispatch failed",
							);
						});
				}
			});
		} finally {
			outerSettled = true;
			releaseOwnershipIfSettled();
		}
	}
}

// Singleton instance
let scheduler: HuntingScheduler | null = null;

/**
 * Retrieve the singleton HuntingScheduler instance.
 *
 * @returns The global HuntingScheduler singleton.
 */
export function getHuntingScheduler(): HuntingScheduler {
	if (!scheduler) {
		scheduler = new HuntingScheduler();
	}
	return scheduler;
}
