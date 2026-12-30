import type { FastifyInstance } from "fastify";
import {
	isUnenteredQueueCleanerResultError,
	persistQueueCleanerRunResult,
} from "../backup/restore-runtime-client.js";
import {
	acquireCleanupOperationGuard,
	withIndependentCleanupOperationGuard,
} from "../library-cleanup/cleanup-maintenance-gate.js";
import { loggers } from "../logger.js";
import type { QueueCleanerConfig } from "../prisma.js";
import {
	selectEnabledCleanerConfigs,
	selectedConfig,
	selectStrikeDecayConfigs,
} from "../scheduler-registry/scheduled-config-read.js";
import {
	passthroughTickWrapper,
	RetiredConfigReadError,
	type TickWrapper,
} from "../scheduler-registry/scheduler-registry.js";
import { withTimeout } from "../utils/delay.js";
import { getErrorMessage } from "../utils/error-message.js";
import {
	type CleanerResult,
	type EnhancedPreviewResult,
	executeEnhancedPreview,
	executeQueueCleaner,
} from "./cleaner-executor.js";
import {
	MANUAL_CLEAN_COOLDOWN_MINS,
	MAX_CLEAN_DURATION_MS,
	SCHEDULER_TICK_MS,
} from "./constants.js";
import { queueCleanerSqliteDiagnosticsFrom } from "./sqlite-contention-diagnostics.js";

const log = loggers.scheduler;

type ScheduledConfig = QueueCleanerConfig & { instance: { userId: string } };

interface ScheduledClean {
	sameSchedule(config: ScheduledConfig): boolean;
	onReportingDeadline(): void;
}

/**
 * Error thrown when scheduler operations are attempted before initialization.
 */
export class SchedulerNotInitializedError extends Error {
	readonly statusCode = 503;
	constructor(operation: string) {
		super(`Queue cleaner scheduler not initialized - cannot perform ${operation}`);
		this.name = "SchedulerNotInitializedError";
	}
}

/**
 * Queue Cleaner Scheduler
 *
 * Manages automated queue cleaner jobs for Sonarr/Radarr instances.
 * Mirrors the HuntingScheduler pattern with interval-based ticks.
 */
class QueueCleanerScheduler {
	private app: FastifyInstance | null = null;
	private running = false;
	private scheduledReads = new AbortController();
	private intervalId: NodeJS.Timeout | null = null;
	private trackTick: TickWrapper = passthroughTickWrapper;
	private trackClean: TickWrapper = passthroughTickWrapper;
	private shuttingDown = false;
	private shutdownComplete = false;
	private shutdownPromise: Promise<void> | null = null;
	private pendingWork = new Set<Promise<unknown>>();

	/**
	 * Wire an optional tick wrapper (used by the plugin to route ticks
	 * through the SchedulerRegistry). Safe to call multiple times.
	 */
	setTrackTick(trackTick: TickWrapper): void {
		this.trackTick = trackTick;
	}

	/** Wire accepted clean lifetime after initialization, including manual cleans. */
	setTrackClean(trackClean: TickWrapper): void {
		this.trackClean = trackClean;
	}
	private lastCleanTimes: Map<string, Date> = new Map();
	// Track instances currently being cleaned to prevent race conditions
	private cleaningInProgress: Set<string> = new Set();
	// A timeout does not cancel executeQueueCleaner. Retain per-instance
	// ownership until that raw executor promise actually settles.
	private activeCleanerExecutions = new Map<string, Promise<CleanerResult>>();
	// Health tracking
	private consecutiveTickFailures = 0;
	private lastTickError: string | null = null;
	private lastSuccessfulTick: Date | null = null;
	// Additional health tracking for silent failures
	private consecutiveDecayFailures = 0;
	private lastDecayError: string | null = null;
	private stuckLogsCleanupFailed = false;
	private orphanCleanAttempts: Array<{ instanceId: string; timestamp: Date }> = [];
	// Track failures where we couldn't even create an error log entry
	private failedLogAttempts: Array<{ instanceId: string; timestamp: Date; error: string }> = [];

	/**
	 * Initialize the scheduler with the app instance.
	 * Must be called before any cleans can run.
	 */
	initialize(app: FastifyInstance): Promise<void> {
		if (this.shuttingDown && !this.shutdownComplete) {
			throw new Error("Queue cleaner scheduler is shutting down");
		}
		// Reinitializing after stop must not inherit the old timer's aborted
		// signal. Pending reads keep the signal they captured before stop.
		if (this.scheduledReads.signal.aborted) this.scheduledReads = new AbortController();
		this.shuttingDown = false;
		this.shutdownComplete = false;
		this.shutdownPromise = null;
		this.app = app;
		// A new lifecycle must not retain a producer bound to the previous app.
		this.trackClean = passthroughTickWrapper;

		// Clean up any stuck logs from previous runs
		return this.trackWork(
			withIndependentCleanupOperationGuard(() => this.cleanupStuckLogs()).catch((error) => {
				log.error({ err: error }, "Failed to cleanup stuck queue cleaner logs on init");
			}),
		);
	}

	/**
	 * Clean up logs that were left in "running" state from previous app runs.
	 */
	private async cleanupStuckLogs(): Promise<void> {
		if (!this.app) {
			log.debug("cleanupStuckLogs called before app initialization - skipping");
			return;
		}

		try {
			const stuckLogs = await this.app.prisma.queueCleanerLog.findMany({
				where: { status: "running" },
			});

			if (stuckLogs.length > 0) {
				await this.app.prisma.queueCleanerLog.updateMany({
					where: { status: "running" },
					data: {
						status: "error",
						message:
							"Clean was interrupted (app restart or crash); one or more provider actions may have completed before the result was recorded. Review the upstream queue before retrying.",
						completedAt: new Date(),
					},
				});
			}
			this.stuckLogsCleanupFailed = false;
		} catch (error) {
			this.stuckLogsCleanupFailed = true;
			log.error(
				{ err: error },
				"Failed to cleanup stuck queue cleaner logs - Activity tab may show stale 'running' entries",
			);
		}
	}

	/**
	 * Start the scheduler (automatic/scheduled cleans).
	 */
	start(app: FastifyInstance): void {
		if (this.running || this.shuttingDown) return;

		if (!this.app) {
			this.app = app;
		}

		this.running = true;
		this.scheduledReads = new AbortController();
		const { signal } = this.scheduledReads;
		const current = () => this.running && !this.shuttingDown && !signal.aborted;

		this.intervalId = setInterval(() => {
			if (!current()) return;
			let tickStarted = false;
			this.trackWork(
				this.trackTick(async () => {
					// A pending proof can outlive stop(), including a stop/start pair.
					if (!current()) return;
					tickStarted = true;
					// The stopped tick completes quietly. Only the registry needs
					// the retirement signal to avoid recording a success.
					const retired = await this.tick(current);
					if (retired) throw retired;
				}, current)
					.then(() => {
						if (!tickStarted) return;
						// Success - reset failure tracking
						this.consecutiveTickFailures = 0;
						this.lastTickError = null;
						this.lastSuccessfulTick = new Date();
					})
					.catch((error) => {
						if ((!tickStarted || error instanceof RetiredConfigReadError) && !current()) return;
						// Track failures for health monitoring
						this.consecutiveTickFailures++;
						this.lastTickError = getErrorMessage(error, "Unknown error");
						log.error(
							{ err: error, consecutiveFailures: this.consecutiveTickFailures },
							"Queue cleaner scheduler tick failed",
						);
					}),
			);
		}, SCHEDULER_TICK_MS);
	}

	/**
	 * Stop the scheduler.
	 */
	stop(): void {
		if (!this.running) return;

		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}

		this.scheduledReads.abort();
		this.running = false;
	}

	/** Terminal drain; stop() remains a manual-capable scheduling pause. */
	shutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;
		this.shuttingDown = true;
		this.stop();
		this.shutdownPromise = (async () => {
			// A timed-out outer job may still own a raw executor. Await both,
			// including child work registered by already-admitted lookups.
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
	 * Check if the scheduler is running.
	 */
	isRunning(): boolean {
		return this.running;
	}

	/**
	 * Get scheduler health status for monitoring.
	 * Returns running state plus health indicators like consecutive failures.
	 */
	getHealth(): {
		running: boolean;
		healthy: boolean;
		consecutiveFailures: number;
		lastError: string | null;
		lastSuccessfulTick: string | null;
		warnings: string[];
	} {
		const warnings: string[] = [];

		// Check for decay failures (Issue 2: could cause unexpected removals)
		if (this.consecutiveDecayFailures >= 3) {
			warnings.push(
				`Strike decay failing (${this.consecutiveDecayFailures} consecutive failures): ${this.lastDecayError ?? "Unknown error"}. Strikes may not decay properly.`,
			);
		}

		// Check for stuck logs cleanup failure (Issue 3: stale UI entries)
		if (this.stuckLogsCleanupFailed) {
			warnings.push(
				"Stuck log cleanup failed on startup - Activity tab may show stale 'running' entries.",
			);
		}

		// Check for orphan clean attempts (Issue 6: invisible skipped cleans)
		// Filter locally without mutating state (cleanup happens in tick())
		const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		const recentOrphanAttempts = this.orphanCleanAttempts.filter((o) => o.timestamp > oneHourAgo);
		if (recentOrphanAttempts.length > 0) {
			warnings.push(
				`${recentOrphanAttempts.length} scheduled clean(s) skipped - config not found for instance(s): ${recentOrphanAttempts.map((o) => o.instanceId).join(", ")}`,
			);
		}

		// Check for failed log attempts (Issue 1: fire-and-forget failures not visible)
		// Filter locally without mutating state (cleanup happens in tick())
		const recentFailedLogAttempts = this.failedLogAttempts.filter((f) => f.timestamp > oneHourAgo);
		if (recentFailedLogAttempts.length > 0) {
			warnings.push(
				`${recentFailedLogAttempts.length} clean failure(s) could not be logged to Activity tab - check server logs. Errors: ${recentFailedLogAttempts.map((f) => f.error).join("; ")}`,
			);
		}

		return {
			running: this.running,
			healthy: this.consecutiveTickFailures < 3 && this.consecutiveDecayFailures < 3,
			consecutiveFailures: this.consecutiveTickFailures,
			lastError: this.lastTickError,
			lastSuccessfulTick: this.lastSuccessfulTick?.toISOString() ?? null,
			warnings,
		};
	}

	/**
	 * Trigger a manual clean for an instance (with cooldown check).
	 * Creates a log entry first, then runs asynchronously.
	 * Failures are recorded in the log entry for user visibility in the Activity tab.
	 */
	async triggerManualClean(instanceId: string): Promise<{ triggered: boolean; message: string }> {
		if (this.shuttingDown) {
			return { triggered: false, message: "Queue cleaner scheduler is shutting down" };
		}
		// Check if clean is already in progress (prevents race condition)
		if (this.cleaningInProgress.has(instanceId) || this.activeCleanerExecutions.has(instanceId)) {
			return { triggered: false, message: "Clean already in progress for this instance" };
		}

		const cooldownCheck = this.checkCooldown(instanceId);
		if (!cooldownCheck.ok) {
			return { triggered: false, message: cooldownCheck.message };
		}

		if (!this.app) {
			throw new SchedulerNotInitializedError("manual clean");
		}
		const releaseOperationGuard = acquireCleanupOperationGuard();

		// Mark as in-progress BEFORE setting cooldown time (atomic-ish protection)
		this.cleaningInProgress.add(instanceId);
		this.lastCleanTimes.set(instanceId, new Date());

		// Run the clean asynchronously - runClean creates and manages its own log entry
		// Errors are captured in the log entry, making failures visible in Activity tab
		this.trackWork(
			this.runClean(instanceId)
				.catch(async (error) => {
					const message = getErrorMessage(error, "Unknown error");
					log.error(
						{ err: error, instanceId },
						"Manual queue clean failed before log entry creation",
					);

					// Create an error log entry so the failure is visible in Activity tab
					// This handles cases where runClean fails before creating its own log entry
					try {
						if (this.app) {
							await this.app.prisma.queueCleanerLog.create({
								data: {
									instanceId,
									status: "error",
									message: `Clean failed to start: ${message}`,
									completedAt: new Date(),
									isDryRun: false,
								},
							});
						}
					} catch (logError) {
						// Track this failure so it's visible in health status
						this.failedLogAttempts.push({
							instanceId,
							timestamp: new Date(),
							error: message,
						});
						log.error(
							{ err: logError, instanceId, originalError: message },
							"Failed to create error log entry for failed manual clean - check health status",
						);
					}
				})
				.finally(() => {
					// The independent lease outlives the queued HTTP response and includes error logging.
					this.cleaningInProgress.delete(instanceId);
					releaseOperationGuard();
				}),
		);

		// Message indicates job is queued, not necessarily completed
		// Check Activity tab for results
		return { triggered: true, message: "Queue clean queued - check Activity tab for results" };
	}

	/**
	 * Run a dry-run synchronously and return results directly.
	 */
	async triggerDryRun(instanceId: string): Promise<CleanerResult> {
		if (this.shuttingDown) {
			throw Object.assign(new Error("Queue cleaner scheduler is shutting down"), {
				statusCode: 503,
			});
		}
		return this.trackWork(this.runDryRun(instanceId));
	}

	private async runDryRun(instanceId: string): Promise<CleanerResult> {
		if (!this.app) {
			throw new SchedulerNotInitializedError("dry run");
		}

		const config = await this.app.prisma.queueCleanerConfig.findUnique({
			where: { instanceId },
			include: { instance: true },
		});

		if (!config) {
			return {
				itemsCleaned: 0,
				itemsSkipped: 0,
				itemsWarned: 0,
				cleanedItems: [],
				skippedItems: [],
				warnedItems: [],
				isDryRun: true,
				status: "error",
				message: "No queue cleaner config found for this instance",
			};
		}

		// Force dry-run mode for this execution
		const dryRunConfig = { ...config, dryRunMode: true };

		return withTimeout(
			this.trackWork(executeQueueCleaner(this.app, config.instance, dryRunConfig)),
			MAX_CLEAN_DURATION_MS,
			`Dry run timed out after ${MAX_CLEAN_DURATION_MS / 1000} seconds`,
		);
	}

	/**
	 * Run an enhanced preview and return rich preview data for the UI.
	 */
	async triggerEnhancedPreview(instanceId: string): Promise<EnhancedPreviewResult> {
		if (this.shuttingDown) {
			throw Object.assign(new Error("Queue cleaner scheduler is shutting down"), {
				statusCode: 503,
			});
		}
		return this.trackWork(this.runEnhancedPreview(instanceId));
	}

	private async runEnhancedPreview(instanceId: string): Promise<EnhancedPreviewResult> {
		if (!this.app) {
			throw new SchedulerNotInitializedError("enhanced preview");
		}

		const config = await this.app.prisma.queueCleanerConfig.findUnique({
			where: { instanceId },
			include: { instance: true },
		});

		if (!config) {
			return {
				instanceId,
				instanceLabel: "Unknown",
				instanceService: "sonarr",
				instanceReachable: false,
				errorMessage: "No queue cleaner configuration found for this instance",
				queueSummary: {
					totalItems: 0,
					downloading: 0,
					paused: 0,
					queued: 0,
					seeding: 0,
					importPending: 0,
					failed: 0,
				},
				wouldRemove: 0,
				wouldImport: 0,
				wouldWarn: 0,
				wouldSkip: 0,
				previewItems: [],
				ruleSummary: {},
				previewGeneratedAt: new Date().toISOString(),
				configSnapshot: {
					dryRunMode: true,
					strikeSystemEnabled: false,
					maxStrikes: 3,
					maxRemovalsPerRun: 10,
				},
			};
		}

		return withTimeout(
			this.trackWork(executeEnhancedPreview(this.app, config.instance, config)),
			MAX_CLEAN_DURATION_MS,
			`Enhanced preview timed out after ${MAX_CLEAN_DURATION_MS / 1000} seconds`,
		);
	}

	/**
	 * Check cooldown for an instance.
	 */
	private checkCooldown(instanceId: string): { ok: boolean; message: string } {
		const lastClean = this.lastCleanTimes.get(instanceId);
		if (!lastClean) {
			return { ok: true, message: "No previous cleans recorded" };
		}

		const now = new Date();
		const minsSinceLastClean = (now.getTime() - lastClean.getTime()) / (60 * 1000);

		if (minsSinceLastClean < MANUAL_CLEAN_COOLDOWN_MINS) {
			const waitMins = Math.ceil(MANUAL_CLEAN_COOLDOWN_MINS - minsSinceLastClean);
			return {
				ok: false,
				message: `Cooldown: wait ${waitMins} minute(s) between cleans`,
			};
		}

		return { ok: true, message: "Cooldown satisfied" };
	}

	/**
	 * Main scheduler tick — runs every minute.
	 * Note: Errors are re-thrown so the outer handler in start() can track failures.
	 */
	private async tick(current: () => boolean): Promise<RetiredConfigReadError | undefined> {
		if (!this.app || this.shuttingDown) return;

		// Clean up old entries to prevent memory growth (moved from getHealth to avoid mutation in getter)
		const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
		this.orphanCleanAttempts = this.orphanCleanAttempts.filter((o) => o.timestamp > oneHourAgo);
		this.failedLogAttempts = this.failedLogAttempts.filter((f) => f.timestamp > oneHourAgo);

		try {
			// Run strike decay first
			await this.decayStrikes();

			// Then process scheduled cleans
			await this.processScheduledCleans(current);
			return undefined;
		} catch (error) {
			if (error instanceof RetiredConfigReadError) return error;
			log.error({ err: error }, "Queue cleaner tick error");
			// Re-throw so outer handler tracks failure for health monitoring
			throw error;
		}
	}

	/**
	 * Decay strikes that haven't been updated within the decay period.
	 * Tracks consecutive failures to surface in health status.
	 */
	private async decayStrikes(): Promise<void> {
		if (!this.app) return;

		try {
			const { signal } = this.scheduledReads;
			const configs = selectedConfig(
				await selectStrikeDecayConfigs(this.app.prisma, signal),
				signal,
				"retire",
			);

			for (const config of configs) {
				// stop/start can happen while the preceding DELETE settles.
				if (signal.aborted) throw new RetiredConfigReadError();
				if (this.shuttingDown) return;
				const decayCutoff = new Date(Date.now() - config.strikeDecayHours * 60 * 60 * 1000);

				// Delete strikes older than decay threshold
				const deleted = await this.app.prisma.queueCleanerStrike.deleteMany({
					where: {
						instanceId: config.instanceId,
						lastStrikeAt: { lt: decayCutoff },
					},
				});

				if (deleted.count > 0) {
					log.debug(
						{ instanceId: config.instanceId, deletedCount: deleted.count },
						"Decayed old strikes",
					);
				}
			}
			// Reset failure tracking on success
			this.consecutiveDecayFailures = 0;
			this.lastDecayError = null;
		} catch (error) {
			if (error instanceof RetiredConfigReadError) throw error;
			// Track consecutive failures for health monitoring
			this.consecutiveDecayFailures++;
			this.lastDecayError = getErrorMessage(error, "Unknown error");
			log.error(
				{ err: error, consecutiveFailures: this.consecutiveDecayFailures },
				"Failed to decay strikes - strikes may accumulate unexpectedly",
			);
			// Don't throw - decay failure shouldn't stop the entire tick
			// But we track it for health status visibility
		}
	}

	/**
	 * Check for configs that are due to run and execute them.
	 * Each instance is processed independently - one failure doesn't stop others.
	 */
	private async processScheduledCleans(current = () => !this.shuttingDown): Promise<void> {
		const app = this.app;
		if (!app || !current()) return;
		const now = new Date();

		const { signal } = this.scheduledReads;
		let configs: ScheduledConfig[];
		try {
			configs = selectedConfig(
				await selectEnabledCleanerConfigs(app.prisma, signal),
				signal,
				"retire",
			);
		} catch (error) {
			if (error instanceof RetiredConfigReadError) throw error;
			log.error(
				{ err: error, stage: "enabled-config-read" },
				"Queue Cleaner scheduled configuration read failed",
			);
			// Keep the tick's health summary useful without exposing database details.
			throw new Error("Queue Cleaner scheduled configuration read failed", { cause: error });
		}

		if (!current()) return;
		const dueConfigs = configs.filter((config) => {
			const lastRun = config.lastRunAt ?? new Date(0);
			const nextRun = new Date(lastRun.getTime() + config.intervalMins * 60 * 1000);
			if (now < nextRun) return false;
			if (
				this.cleaningInProgress.has(config.instanceId) ||
				this.activeCleanerExecutions.has(config.instanceId)
			) {
				log.debug(
					{ instanceId: config.instanceId },
					"Skipping scheduled clean - already in progress",
				);
				return false;
			}
			return true;
		});

		// Preserve the usual joined tick until the existing reporting deadline. If
		// physical provider work is still settling then, let unrelated due instances
		// receive later ticks while this instance remains marked in progress and the
		// tracked run retains ownership through its final result.
		const scheduledRuns = dueConfigs.map((config) => {
			let notifyReportingDeadline!: () => void;
			const reportingDeadline = new Promise<void>((resolve) => {
				notifyReportingDeadline = resolve;
			});
			this.cleaningInProgress.add(config.instanceId);
			const launch = async () => {
				// A provider action can outlive the transaction recording lastRunAt.
				// Startup also converts interrupted running rows to errors. Neither
				// case should make the next minute tick a new live attempt.
				if (!config.dryRunMode) {
					const [recent] = await app.prisma.queueCleanerLog
						.findMany({
							where: {
								instanceId: config.instanceId,
								instance: { userId: config.instance.userId },
								isDryRun: false,
								status: { in: ["running", "error"] },
								startedAt: { gt: new Date(now.getTime() - config.intervalMins * 60_000) },
							},
							select: { id: true },
							take: 1,
						})
						.catch(() => {
							log.error(
								{ instanceId: config.instanceId, stage: "recent-activity-read" },
								"Queue Cleaner scheduled Activity check failed",
							);
							throw new Error("Queue Cleaner scheduled Activity check failed");
						});
					if (recent) return;
				}
				// Stop retires pending checks. Once runClean accepts a producer,
				// shutdown must drain its result and any notifications.
				if (!current()) return;
				return this.runClean(config.instanceId, {
					// A fresh config read must not turn a preview into a live clean
					// or use an interval different from the one checked above.
					sameSchedule: (fresh) =>
						fresh.instance.userId === config.instance.userId &&
						fresh.id === config.id &&
						fresh.enabled === config.enabled &&
						fresh.dryRunMode === config.dryRunMode &&
						fresh.intervalMins === config.intervalMins &&
						fresh.lastRunAt?.getTime() === config.lastRunAt?.getTime(),
					onReportingDeadline: notifyReportingDeadline,
				}).catch((error) => {
					log.error(
						{ err: error, instanceId: config.instanceId },
						"Unexpected error during scheduled clean",
					);
				});
			};
			const ownedRun = launch().finally(() => {
				this.cleaningInProgress.delete(config.instanceId);
			});
			// Each instance remains joined until its own executor reaches the existing
			// reporting deadline or its complete result work settles. A slow instance
			// cannot release the tick before a peer whose own work is still pre-deadline.
			return Promise.race([ownedRun, reportingDeadline]);
		});
		const results = await Promise.allSettled(scheduledRuns);
		const failure = results.find((result) => result.status === "rejected");
		if (failure) throw failure.reason;
	}

	/**
	 * Execute a clean for an instance.
	 */
	private runClean(instanceId: string, scheduled?: ScheduledClean): Promise<void> {
		if (this.shuttingDown) return Promise.resolve();
		return this.trackWork(this.trackClean(() => this.runCleanWork(instanceId, scheduled)));
	}

	private async runCleanWork(instanceId: string, scheduled?: ScheduledClean): Promise<void> {
		const app = this.app;
		if (!app) return;

		const startTime = Date.now();

		const config = await app.prisma.queueCleanerConfig
			.findUnique({
				where: { instanceId },
				include: { instance: true },
			})
			.catch((error: unknown) => {
				log.error(
					{ err: error, instanceId, stage: "instance-config-read" },
					"Queue Cleaner instance configuration read failed",
				);
				throw new Error("Queue Cleaner instance configuration read failed", { cause: error });
			});

		if (!config) {
			log.error({ instanceId }, "No queue cleaner config found for instance - clean skipped");
			// Track orphan attempts so they're visible in health status
			this.orphanCleanAttempts.push({ instanceId, timestamp: new Date() });

			// Create a skipped log entry so it appears in the Activity tab
			// This makes the failure visible to users, not just in server logs
			try {
				await app.prisma.queueCleanerLog.create({
					data: {
						instanceId,
						status: "skipped",
						message:
							"Clean skipped - no configuration found for instance (config may have been deleted)",
						completedAt: new Date(),
						isDryRun: false,
					},
				});
			} catch (logErr) {
				log.warn(
					{ err: logErr, instanceId },
					"Failed to create skipped log entry for orphan config",
				);
			}
			return;
		}

		if (scheduled && !scheduled.sameSchedule(config)) return;

		// Create log entry
		const logEntry = await app.prisma.queueCleanerLog
			.create({
				data: {
					instanceId,
					status: "running",
					isDryRun: config.dryRunMode,
				},
			})
			.catch((error: unknown) => {
				log.error(
					{ err: error, instanceId, stage: "running-activity-create" },
					"Queue Cleaner running Activity creation failed",
				);
				throw new Error("Queue Cleaner running Activity creation failed", { cause: error });
			});

		let exceededReportingDeadline = false;
		let sqliteResultPending = false;
		try {
			const execution = this.trackWork(
				withIndependentCleanupOperationGuard(() =>
					executeQueueCleaner(app, config.instance, config, logEntry.id),
				),
			);
			this.activeCleanerExecutions.set(instanceId, execution);
			void execution
				.finally(() => {
					if (this.activeCleanerExecutions.get(instanceId) === execution) {
						this.activeCleanerExecutions.delete(instanceId);
					}
				})
				.catch(() => undefined);
			const deadline = new Promise<"deadline">((resolve) => {
				const timer = setTimeout(() => resolve("deadline"), MAX_CLEAN_DURATION_MS);
				execution.then(
					() => clearTimeout(timer),
					() => clearTimeout(timer),
				);
			});
			const settledBeforeDeadline = execution.then(
				(result) => ({ kind: "result" as const, result }),
				(error: unknown) => ({ kind: "error" as const, error }),
			);
			const first = await Promise.race([settledBeforeDeadline, deadline]);
			let result: CleanerResult;
			if (first === "deadline") {
				exceededReportingDeadline = true;
				scheduled?.onReportingDeadline();
				const warningMessage =
					"Queue clean has not produced a final result after " +
					String(MAX_CLEAN_DURATION_MS / 1000) +
					" seconds. " +
					"Provider work or result persistence may still be active; do not retry while this run settles.";
				try {
					const warning = await app.prisma.queueCleanerLog.updateMany({
						where: { id: logEntry.id, instanceId, status: "running", completedAt: null },
						data: { message: warningMessage },
					});
					if (warning.count !== 1) {
						log.warn(
							{ instanceId, logId: logEntry.id, matchedRows: warning.count },
							"Queue Cleaner pending result warning was not applied to its running log",
						);
					}
				} catch (warningError) {
					log.error(
						{
							contentionDiagnostics: queueCleanerSqliteDiagnosticsFrom(warningError),
							instanceId,
							logId: logEntry.id,
						},
						"Queue Cleaner exceeded its reporting deadline but could not persist the pending warning",
					);
				}
				// The deadline bounds only when the pending warning becomes visible. Await
				// the original executor exactly once so operation ownership and shutdown
				// drain stay tied to physical settlement.
				result = await execution;
			} else if (first.kind === "error") {
				throw first.error;
			} else {
				result = first.result;
			}

			const durationMs = Date.now() - startTime;
			const completedAt = new Date();

			const databaseUrl = app.config?.DATABASE_URL;
			sqliteResultPending = databaseUrl?.startsWith("file:") === true;
			await persistQueueCleanerRunResult(app.prisma, databaseUrl, {
				logId: logEntry.id,
				instanceId,
				itemsCleaned: result.itemsCleaned,
				itemsSkipped: result.itemsSkipped,
				itemsWarned: result.itemsWarned,
				isDryRun: result.isDryRun,
				cleanedItems: result.cleanedItems.length > 0 ? JSON.stringify(result.cleanedItems) : null,
				skippedItems: result.skippedItems.length > 0 ? JSON.stringify(result.skippedItems) : null,
				warnedItems: result.warnedItems.length > 0 ? JSON.stringify(result.warnedItems) : null,
				status: result.status,
				message: result.message,
				durationMs,
				completedAt,
			});
			sqliteResultPending = false;

			// Best-effort notifications remain inside the operation lease.
			if (result.itemsCleaned > 0 && !result.isDryRun) {
				await app.notificationService
					?.notify(
						{
							eventType: "QUEUE_ITEMS_REMOVED",
							title: `Queue cleaner removed ${result.itemsCleaned} item(s) on ${config.instance.label}`,
							body:
								result.message ??
								`Cleaned ${result.itemsCleaned} items, skipped ${result.itemsSkipped}`,
							url: "/settings?tab=queue-cleaner",
							metadata: {
								instance: config.instance.label,
								service: config.instance.service,
								itemsCleaned: result.itemsCleaned,
								itemsSkipped: result.itemsSkipped,
								durationMs,
								cleanedItems: result.cleanedItems
									.slice(0, 5)
									.map(
										(i: { title?: string; rule?: string }) =>
											`${i.title ?? "Unknown"} (${i.rule ?? ""})`,
									),
							},
						},
						{ userId: config.instance.userId },
					)
					.catch((err) => {
						log.warn(
							{ err, instanceLabel: config.instance.label },
							"Queue cleaner notification dispatch failed",
						);
					});
			}
			if (result.itemsWarned > 0) {
				await app.notificationService
					?.notify(
						{
							eventType: "QUEUE_STRIKES_ISSUED",
							title: `Queue cleaner issued strikes on ${config.instance.label}`,
							body: `${result.itemsWarned} item(s) received strikes`,
							url: "/settings?tab=queue-cleaner",
							metadata: {
								instance: config.instance.label,
								service: config.instance.service,
								itemsWarned: result.itemsWarned,
								warnedItems: result.warnedItems
									.slice(0, 5)
									.map(
										(i: { title?: string; rule?: string }) =>
											`${i.title ?? "Unknown"} (${i.rule ?? ""})`,
									),
							},
						},
						{ userId: config.instance.userId },
					)
					.catch((err) => {
						log.warn(
							{ err, instanceLabel: config.instance.label },
							"Queue cleaner strikes notification dispatch failed",
						);
					});
			}
		} catch (error) {
			const durationMs = Date.now() - startTime;
			const message = exceededReportingDeadline
				? "Queue clean settled without a confirmed result after the " +
					String(MAX_CLEAN_DURATION_MS / 1000) +
					"-second reporting deadline. Some provider actions may have completed; review the upstream queue before retrying."
				: sqliteResultPending
					? "Queue Cleaner could not confirm its saved result. Provider actions may have completed. Review the upstream queue before retrying."
					: getErrorMessage(error, "Unknown error");
			const contentionDiagnostics = queueCleanerSqliteDiagnosticsFrom(error);
			if (contentionDiagnostics)
				log.error(contentionDiagnostics, "Queue Cleaner SQLite transaction failed");

			if (sqliteResultPending && isUnenteredQueueCleanerResultError(error)) {
				// Result admission refused before either write. An ordinary
				// fallback could compete with an independent writer or with a
				// different result sharing the slot. Keep the Activity unresolved.
				log.warn(
					{
						instanceId,
						logId: logEntry.id,
						operation: "run-result-commit",
						boundary: "transaction-admission",
						outcome: "unconfirmed",
					},
					"Queue Cleaner result remains unconfirmed after SQLite writer admission",
				);
				return;
			}

			// The result may already be committed when its acknowledgement is lost.
			// If even the guarded terminal check is unavailable, preserve the single
			// original Activity row as unresolved; do not escape into the manual
			// pre-start fallback, which would misrepresent completed provider work.
			let failureLog: { count: number };
			try {
				failureLog = await app.prisma.queueCleanerLog.updateMany({
					where: { id: logEntry.id, instanceId, status: "running", completedAt: null },
					data: {
						status: "error",
						message,
						durationMs,
						completedAt: new Date(),
					},
				});
			} catch {
				log.error(
					{ contentionDiagnostics, instanceId, logId: logEntry.id },
					"Queue Cleaner result could not be confirmed or written; preserving its original Activity row",
				);
				return;
			}

			if (!contentionDiagnostics) {
				if (exceededReportingDeadline || sqliteResultPending) {
					log.error({ instanceId }, "Queue Cleaner settled without a confirmed result");
				} else {
					log.error({ err: error, instanceLabel: config.instance.label }, "Queue cleaner error");
				}
			}

			if (failureLog.count !== 1) return;

			// Best-effort failure notification remains inside the operation lease.
			await app.notificationService
				?.notify(
					{
						eventType: "QUEUE_CLEANER_FAILED",
						title: sqliteResultPending
							? `Queue Cleaner result unconfirmed on ${config.instance.label}`
							: `Queue cleaner failed on ${config.instance.label}`,
						body: message,
						url: "/settings?tab=queue-cleaner",
						metadata: {
							instance: config.instance.label,
							service: config.instance.service,
							durationMs,
						},
					},
					{ userId: config.instance.userId },
				)
				.catch((err) => {
					log.warn(
						{ err, instanceLabel: config.instance.label },
						"Queue cleaner failure notification dispatch failed",
					);
				});
		}
	}
}

// Singleton instance
let scheduler: QueueCleanerScheduler | null = null;

/**
 * Retrieve the singleton QueueCleanerScheduler instance.
 */
export function getQueueCleanerScheduler(): QueueCleanerScheduler {
	if (!scheduler) {
		scheduler = new QueueCleanerScheduler();
	}
	return scheduler;
}
