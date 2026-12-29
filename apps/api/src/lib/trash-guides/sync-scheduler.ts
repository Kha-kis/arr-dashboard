/**
 * TRaSH Sync Scheduler
 *
 * Executes scheduled TRaSH template syncs based on TrashSyncSchedule rows.
 * Modeled after BackupScheduler — periodic check with in-flight guard.
 */

import type { NotificationEventType } from "@arr/shared";
import type { FastifyBaseLogger } from "fastify";
import type { ArrClientFactory } from "../arr/client-factory.js";
import {
	CleanupMaintenanceConflictError,
	withCleanupOperationGuard,
} from "../library-cleanup/cleanup-maintenance-gate.js";
import type { NotificationPayload } from "../notifications/types.js";
import type { PrismaClient } from "../prisma.js";
import {
	passthroughTickWrapper,
	type TickWrapper,
} from "../scheduler-registry/scheduler-registry.js";
import { getErrorMessage } from "../utils/error-message.js";
import { createCacheManager } from "./cache-manager.js";
import type { DeploymentExecutorService } from "./deployment-executor.js";
import { createTrashFetcher } from "./github-fetcher.js";
import { getGlobalRepoConfig } from "./repo-config.js";
import { createSyncEngine } from "./sync-engine.js";
import { createTemplateUpdater } from "./template-updater.js";
import { createVersionTracker } from "./version-tracker.js";

const CHECK_INTERVAL_MS = 60 * 1000; // Check every minute

export class TrashSyncScheduler {
	private intervalId: NodeJS.Timeout | null = null;
	private scheduleGeneration = 0;
	private admissionClosed = false;
	private pendingChecks = new Set<Promise<void>>();
	private shutdownPromise: Promise<void> | null = null;
	private isRunning = false;
	private trackTick: TickWrapper;

	constructor(
		private prisma: PrismaClient,
		private logger: FastifyBaseLogger,
		private deploymentExecutor: DeploymentExecutorService,
		private arrClientFactory: ArrClientFactory,
		private notifyFn?: (
			payload: NotificationPayload,
			options?: { userId?: string; fallbackEventTypes?: NotificationEventType[] },
		) => Promise<void>,
		options?: { trackTick?: TickWrapper },
	) {
		this.trackTick = options?.trackTick ?? passthroughTickWrapper;
	}

	start() {
		if (this.admissionClosed) return;
		if (this.intervalId) {
			this.logger.warn("TRaSH sync scheduler already running");
			return;
		}

		this.logger.info("Starting TRaSH sync scheduler");

		const generation = ++this.scheduleGeneration;
		// Then check every minute
		this.intervalId = setInterval(() => {
			void this.runCheck(generation, "Failed TRaSH sync schedule check");
		}, CHECK_INTERVAL_MS);

		// Install admission before checking overdue schedules immediately on startup.
		void this.runCheck(generation, "Failed initial TRaSH sync schedule check");
	}

	stop() {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
			this.logger.info("TRaSH sync scheduler stopped");
		}
	}

	/** Close admission without delaying sibling plugins' preClose hooks. */
	closeAdmission(): void {
		this.admissionClosed = true;
		this.stop();
	}

	/** Retain accepted serial batches through deployment, bookkeeping, and notification. */
	shutdown(): Promise<void> {
		this.closeAdmission();
		this.shutdownPromise ??= (async () => {
			while (this.pendingChecks.size > 0) await Promise.all(this.pendingChecks);
		})();
		return this.shutdownPromise;
	}

	private async runCheck(generation: number, errorMessage: string): Promise<void> {
		const current = () =>
			!this.admissionClosed && Boolean(this.intervalId) && generation === this.scheduleGeneration;
		if (!current()) return;
		let settle!: () => void;
		const completion = new Promise<void>((resolve) => {
			settle = resolve;
		});
		this.pendingChecks.add(completion);
		try {
			await this.trackTick(
				() => (current() ? this.checkAndRunSchedules() : Promise.resolve()),
				current,
			);
		} catch (err) {
			if (err instanceof CleanupMaintenanceConflictError) {
				this.logger.debug("TRaSH sync check paused during database maintenance");
			} else {
				this.logger.error({ err }, errorMessage);
			}
		} finally {
			this.pendingChecks.delete(completion);
			settle();
		}
	}

	private async checkAndRunSchedules() {
		return withCleanupOperationGuard(() => this.checkAndRunSchedulesGuarded());
	}

	private async checkAndRunSchedulesGuarded() {
		if (this.isRunning) {
			this.logger.debug("TRaSH sync scheduler already processing, skipping");
			return;
		}

		try {
			this.isRunning = true;

			// Find all enabled schedules that are due
			const now = new Date();
			const dueSchedules = await this.prisma.trashSyncSchedule.findMany({
				where: {
					enabled: true,
					nextRunAt: { lte: now },
				},
				include: {
					template: { select: { id: true, name: true, serviceType: true } },
					instance: { select: { id: true, label: true } },
				},
			});

			if (dueSchedules.length === 0) return;

			this.logger.info({ count: dueSchedules.length }, "Processing due TRaSH sync schedules");

			for (const schedule of dueSchedules) {
				await this.executeSchedule(schedule);
			}
		} catch (error) {
			this.logger.error({ err: error }, "Error checking TRaSH sync schedules");
		} finally {
			this.isRunning = false;
		}
	}

	private async executeSchedule(schedule: {
		id: string;
		templateId: string | null;
		instanceId: string | null;
		userId: string;
		frequency: string;
		autoApply: boolean;
		notifyUser: boolean;
		template: { id: string; name: string; serviceType: string } | null;
		instance: { id: string; label: string } | null;
	}) {
		const templateName = schedule.template?.name ?? "Unknown";
		const instanceLabel = schedule.instance?.label ?? "Unknown";

		if (!schedule.templateId || !schedule.instanceId) {
			this.logger.warn(
				{ scheduleId: schedule.id },
				"Skipping schedule with missing templateId or instanceId",
			);
			return;
		}

		this.logger.info(
			{
				scheduleId: schedule.id,
				templateName,
				instanceLabel,
				autoApply: schedule.autoApply,
			},
			"Executing scheduled TRaSH sync",
		);

		try {
			// Build repo-aware services
			const repoConfig = await getGlobalRepoConfig(this.prisma);
			const versionTracker = createVersionTracker(repoConfig);
			const cacheManager = createCacheManager(this.prisma);
			const githubFetcher = createTrashFetcher({ repoConfig, logger: this.logger });
			const templateUpdater = createTemplateUpdater(
				this.prisma,
				versionTracker,
				cacheManager,
				githubFetcher,
				this.deploymentExecutor,
			);
			const syncEngine = createSyncEngine(
				this.prisma,
				templateUpdater,
				this.deploymentExecutor,
				this.arrClientFactory,
			);

			// Validate first
			const validation = await syncEngine.validate({
				templateId: schedule.templateId,
				instanceId: schedule.instanceId,
				userId: schedule.userId,
				syncType: "SCHEDULED",
			});

			if (!validation.valid) {
				this.logger.warn(
					{
						scheduleId: schedule.id,
						templateName,
						errors: validation.errors,
					},
					"Scheduled sync validation failed",
				);

				// Update schedule timing even on validation failure to avoid retry storms
				await this.updateNextRunAt(schedule.id, schedule.frequency);

				if (schedule.notifyUser) {
					await this.notifyFn?.({
						eventType: "TRASH_SYNC_ERROR",
						title: `Scheduled sync skipped: ${templateName}`,
						body: `Validation failed for ${templateName} → ${instanceLabel}: ${validation.errors.join("; ")}`,
						url: "/trash-guides",
						metadata: {
							templateId: schedule.templateId,
							instanceId: schedule.instanceId,
							reason: "validation_failed",
						},
					}).catch((err) => {
						this.logger.debug({ err }, "Sync error notification dispatch failed");
					});
				}
				return;
			}

			// Execute sync
			const result = await syncEngine.execute(
				{
					templateId: schedule.templateId,
					instanceId: schedule.instanceId,
					userId: schedule.userId,
					syncType: "SCHEDULED",
				},
				// No conflict resolutions for scheduled syncs — skip conflicts
				undefined,
			);

			// Preserve the upstream result even if this schedule was changed or removed
			// while the sync was running. An UNCERTAIN mutation result is more important
			// than a local schedule-maintenance failure and must still reach the user.
			let scheduleAdvanceError: unknown;
			try {
				await this.updateNextRunAt(schedule.id, schedule.frequency);
			} catch (error) {
				scheduleAdvanceError = error;
				this.logger.error(
					{ err: error, scheduleId: schedule.id, syncId: result.syncId },
					"Failed to update nextRunAt after scheduled sync",
				);
			}

			if (result.status === "UNCERTAIN") {
				const errorSummary = result.errors.map((e) => e.error).join("; ") || "Unknown result";
				const scheduleSummary = scheduleAdvanceError
					? ` Schedule timing also could not be updated: ${getErrorMessage(scheduleAdvanceError)}`
					: "";
				this.logger.warn(
					{
						scheduleId: schedule.id,
						templateName,
						errors: result.errors,
					},
					"Scheduled TRaSH sync result is uncertain and requires reconciliation",
				);

				if (schedule.notifyUser) {
					await this.notifyFn?.(
						{
							eventType: "TRASH_DEPLOY_UNCERTAIN",
							title: `Scheduled sync needs review: ${templateName}`,
							body: `${templateName} → ${instanceLabel}: ARR may have applied changes, but the result could not be verified. ${errorSummary}${scheduleSummary}`,
							url: "/trash-guides",
							metadata: {
								templateId: schedule.templateId,
								instanceId: schedule.instanceId,
								syncId: result.syncId,
								reason: "uncertain_result",
								scheduleAdvanceFailed: Boolean(scheduleAdvanceError),
							},
						},
						{
							userId: schedule.userId,
							fallbackEventTypes: ["TRASH_SYNC_ERROR"],
						},
					).catch((err) => {
						this.logger.debug({ err }, "Sync review notification dispatch failed");
					});
				}
				return;
			}

			if (scheduleAdvanceError) {
				throw scheduleAdvanceError;
			}

			if (result.success) {
				this.logger.info(
					{
						scheduleId: schedule.id,
						templateName,
						instanceLabel,
						syncId: result.syncId,
					},
					"Scheduled TRaSH sync completed successfully",
				);

				if (schedule.notifyUser) {
					await this.notifyFn?.({
						eventType: "TRASH_PROFILE_UPDATED",
						title: `Scheduled sync completed: ${templateName}`,
						body: `${templateName} synced to ${instanceLabel} successfully`,
						url: "/trash-guides",
						metadata: {
							templateId: schedule.templateId,
							instanceId: schedule.instanceId,
							syncId: result.syncId,
						},
					}).catch((err) => {
						this.logger.debug({ err }, "Sync success notification dispatch failed");
					});
				}
			} else {
				const errorSummary = result.errors.map((e) => e.error).join("; ") || "Unknown error";
				this.logger.warn(
					{
						scheduleId: schedule.id,
						templateName,
						errors: result.errors,
					},
					"Scheduled TRaSH sync failed",
				);

				if (schedule.notifyUser) {
					await this.notifyFn?.({
						eventType: "TRASH_SYNC_ERROR",
						title: `Scheduled sync failed: ${templateName}`,
						body: `${templateName} → ${instanceLabel}: ${errorSummary}`,
						url: "/trash-guides",
						metadata: {
							templateId: schedule.templateId,
							instanceId: schedule.instanceId,
						},
					}).catch((err) => {
						this.logger.debug({ err }, "Sync error notification dispatch failed");
					});
				}
			}
		} catch (error) {
			this.logger.error(
				{ err: error, scheduleId: schedule.id, templateName },
				"Unexpected error executing scheduled sync",
			);

			// Still advance the schedule to prevent retry storms
			await this.updateNextRunAt(schedule.id, schedule.frequency).catch((updateErr) => {
				this.logger.error({ err: updateErr }, "Failed to update nextRunAt after error");
			});

			if (schedule.notifyUser) {
				await this.notifyFn?.({
					eventType: "TRASH_SYNC_ERROR",
					title: `Scheduled sync error: ${templateName}`,
					body: getErrorMessage(error),
					url: "/trash-guides",
				}).catch((err) => {
					this.logger.debug({ err }, "Sync error notification dispatch failed");
				});
			}
		}
	}

	private async updateNextRunAt(scheduleId: string, frequency: string) {
		const now = new Date();
		const nextRunAt = this.calculateNextRunTime(frequency);

		await this.prisma.trashSyncSchedule.update({
			where: { id: scheduleId },
			data: {
				lastRunAt: now,
				nextRunAt,
			},
		});

		this.logger.debug(
			{ scheduleId, nextRunAt: nextRunAt.toISOString() },
			"Updated schedule nextRunAt",
		);
	}

	private calculateNextRunTime(frequency: string): Date {
		const now = new Date();

		switch (frequency) {
			case "DAILY":
				return new Date(now.getTime() + 24 * 60 * 60 * 1000);
			case "WEEKLY":
				return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
			case "MONTHLY":
				return new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
			default:
				// Default to daily
				return new Date(now.getTime() + 24 * 60 * 60 * 1000);
		}
	}
}
