import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import type { PrismaClient } from "../../lib/prisma.js";
import type { Encryptor } from "../auth/encryption.js";
import {
	CleanupMaintenanceConflictError,
	withCleanupOperationGuard,
} from "../library-cleanup/cleanup-maintenance-gate.js";
import type { NotificationPayload } from "../notifications/types.js";
import {
	selectBackupSettings,
	selectedConfig,
} from "../scheduler-registry/scheduled-config-read.js";
import {
	passthroughTickWrapper,
	RetiredConfigReadError,
	type TickWrapper,
} from "../scheduler-registry/scheduler-registry.js";
import { getAppVersion } from "../utils/version.js";
import { BackupService, scheduledRetentionPlan } from "./backup-service.js";
import { isRestoreRuntimeContention } from "./restore-runtime-admission.js";

const CHECK_INTERVAL_MS = 60 * 1000; // Check every minute

export class BackupScheduler {
	private intervalId: NodeJS.Timeout | null = null;
	private scheduledReads = new AbortController();
	private admissionClosed = false;
	private pendingChecks = new Set<Promise<void>>();
	private shutdownPromise: Promise<void> | null = null;
	private backupService: BackupService;
	private runningDueAt?: Date;
	private backupAttempt = 0;
	private notifyFn?: (payload: NotificationPayload) => Promise<void>;
	private trackTick: TickWrapper;

	constructor(
		private prisma: PrismaClient,
		private logger: FastifyBaseLogger,
		secretsPath: string,
		notifyFn?: (payload: NotificationPayload) => Promise<void>,
		private options?: {
			trackTick?: TickWrapper;
			secretsSynchronized?: boolean;
			encryptor?: Encryptor;
		},
	) {
		this.backupService = new BackupService(
			prisma,
			secretsPath,
			options?.encryptor,
			options?.secretsSynchronized,
		);
		this.notifyFn = notifyFn;
		this.trackTick = this.options?.trackTick ?? passthroughTickWrapper;
	}

	/**
	 * Start the backup scheduler
	 */
	start() {
		if (this.admissionClosed) return;
		if (this.intervalId) {
			this.logger.warn("Backup scheduler already running");
			return;
		}
		if (this.options?.secretsSynchronized === false) {
			this.logger.warn(
				"Backup scheduler disabled because active environment secrets could not be synchronized",
			);
			return;
		}

		this.logger.info("Starting backup scheduler");
		this.scheduledReads = new AbortController();
		const { signal } = this.scheduledReads;

		// Then check every minute
		this.intervalId = setInterval(() => {
			void this.runCheck(signal, "Failed to run scheduled backup check");
		}, CHECK_INTERVAL_MS);

		// Install admission before the immediate startup check enters its wrapper.
		void this.runCheck(signal, "Failed to run initial backup check");
	}

	/**
	 * Stop the backup scheduler
	 */
	stop() {
		if (this.intervalId) {
			this.scheduledReads.abort();
			clearInterval(this.intervalId);
			this.intervalId = null;
			this.logger.info("Backup scheduler stopped");
		}
	}

	/** Close timer admission without delaying sibling plugins' preClose hooks. */
	closeAdmission(): void {
		this.admissionClosed = true;
		this.stop();
	}

	/** Retain complete checks through backup, retention, bookkeeping, and notifications. */
	shutdown(): Promise<void> {
		this.closeAdmission();
		this.shutdownPromise ??= (async () => {
			while (this.pendingChecks.size > 0) await Promise.all(this.pendingChecks);
		})();
		return this.shutdownPromise;
	}

	private async runCheck(signal: AbortSignal, errorMessage: string): Promise<void> {
		const current = () => !this.admissionClosed && Boolean(this.intervalId) && !signal.aborted;
		if (!current()) return;
		let settle!: () => void;
		const completion = new Promise<void>((resolve) => {
			settle = resolve;
		});
		this.pendingChecks.add(completion);
		try {
			await this.trackTick(
				() => (current() ? this.checkAndRunBackup(signal) : Promise.resolve()),
				current,
			);
		} catch (err) {
			if (err instanceof RetiredConfigReadError) return;
			if (err instanceof CleanupMaintenanceConflictError) {
				this.logger.debug("Backup check paused during database maintenance");
			} else {
				this.logger.error({ err }, errorMessage);
			}
		} finally {
			this.pendingChecks.delete(completion);
			settle();
		}
	}

	/**
	 * Check if a backup should run and execute it
	 *
	 * This method includes an in-flight guard to prevent overlapping backup runs.
	 * Note: This in-memory flag only works for single-instance deployments. For
	 * multi-instance deployments (e.g., multiple Docker containers sharing a database),
	 * consider implementing a database advisory lock or a distributed lock mechanism.
	 */
	private async checkAndRunBackup(signal = this.scheduledReads.signal) {
		// A competing check may finish during either proof, even if it fails to
		// persist nextRunAt. Never turn this older check into a second backup.
		const wasRunning = this.runningDueAt !== undefined;
		const attempt = this.backupAttempt;
		let entered = false;
		const check = async () => {
			entered = true;
			if (wasRunning || this.backupAttempt !== attempt) return;
			await this.checkAndRunBackupGuarded(signal);
		};

		try {
			return await withCleanupOperationGuard(check);
		} catch (error) {
			if (entered || !isRestoreRuntimeContention(error)) throw error;
		}

		// The registry still holds the producer and cleanup lease. Only repeat
		// the inherited ticket proof, never an entered check or a whole tick.
		const requireCurrent = () => {
			if (signal.aborted) throw new RetiredConfigReadError();
		};
		requireCurrent();
		try {
			await delay(1_500, undefined, { signal });
			requireCurrent();
			return await withCleanupOperationGuard(() => {
				requireCurrent();
				return check();
			});
		} catch (error) {
			if (!entered) requireCurrent();
			throw error;
		}
	}

	private async checkAndRunBackupGuarded(signal: AbortSignal) {
		// In-flight guard: prevent overlapping backup runs
		if (this.runningDueAt) {
			this.logger.debug("Backup already running, skipping this check");
			return;
		}

		// Overlapping settings reads may drain together. Once either check starts
		// a backup, an older read must not run it again, even if bookkeeping failed.
		const observedAttempt = this.backupAttempt;
		try {
			const settings = selectedConfig(
				await selectBackupSettings(this.prisma, signal),
				signal,
				"drain-initial",
			);
			if (observedAttempt !== this.backupAttempt) return;

			// No settings or disabled
			if (!settings?.enabled || settings.intervalType === "DISABLED") {
				return;
			}

			// Check if it's time to run
			const now = new Date();
			if (!settings.nextRunAt || settings.nextRunAt > now) {
				return;
			}

			// Pin the persisted occurrence before executing any backup work.
			this.runningDueAt = settings.nextRunAt;
			this.backupAttempt++;

			this.logger.info(
				{
					intervalType: settings.intervalType,
					intervalValue: settings.intervalValue,
					retentionCount: settings.retentionCount,
				},
				"Running scheduled backup",
			);

			try {
				// Completing bookkeeping after a restart must not move the
				// recorded backup (or its next due date) to the restart time.
				const lastRunAt = (await this.runScheduledBackup(settings.retentionCount)) ?? now;

				// Calculate next run time
				const nextRunAt = this.calculateNextRunTime(
					settings.intervalType as "HOURLY" | "DAILY" | "WEEKLY",
					settings.intervalValue,
					lastRunAt,
				);

				// Update settings with last run and next run times
				await this.prisma.backupSettings.update({
					where: { id: 1, nextRunAt: settings.nextRunAt, enabled: true },
					data: {
						lastRunAt,
						nextRunAt,
					},
				});

				this.logger.info(
					{
						lastRunAt: lastRunAt.toISOString(),
						nextRunAt: nextRunAt.toISOString(),
					},
					"Scheduled backup completed",
				);

				await this.notifyFn?.({
					eventType: "BACKUP_COMPLETED",
					title: "Scheduled backup completed",
					body: `Next backup at ${nextRunAt.toISOString()}`,
					url: "/settings?tab=backups",
					metadata: {
						nextRunAt: nextRunAt.toISOString(),
						intervalType: settings.intervalType,
						retentionCount: settings.retentionCount,
					},
				}).catch((err) => {
					this.logger.debug({ err }, "Backup completed notification dispatch failed");
				});
			} finally {
				// Release this occurrence, including on an interrupted write.
				this.runningDueAt = undefined;
			}
		} catch (error) {
			if (error instanceof RetiredConfigReadError) throw error;
			this.logger.error({ err: error }, "Error checking/running scheduled backup");

			await this.notifyFn?.({
				eventType: "BACKUP_FAILED",
				title: "Scheduled backup failed",
				// Filesystem errors can include private paths and publication receipts.
				body: "Check backup storage and the server logs for details.",
				url: "/settings?tab=backups",
			}).catch((err) => {
				this.logger.debug({ err }, "Backup failed notification dispatch failed");
			});
		}
	}

	/**
	 * Run a scheduled backup and clean up old backups
	 */
	private async runScheduledBackup(retentionCount: number) {
		try {
			// Create the backup with version from root package.json
			const appVersion = getAppVersion();
			const published = await this.backupService.createBackup(appVersion, "scheduled", {
				scheduledFor: this.runningDueAt,
			});

			// Clean up old backups
			await this.cleanupOldBackups(retentionCount, published.id);
			await this.backupService.verifyScheduledPublication(published);
			return new Date(published.timestamp);
		} catch (error) {
			this.logger.error({ err: error }, "Failed to run scheduled backup");
			throw error;
		}
	}

	/**
	 * Clean up old scheduled backups based on retention count
	 */
	private async cleanupOldBackups(retentionCount: number, publishedId?: string) {
		try {
			const allBackups = await this.backupService.listBackups("retention");
			const { totalScheduled, toDelete } = scheduledRetentionPlan(allBackups, retentionCount);

			// Do not discard the only evidence for a still-due occurrence, even
			// if a future-dated archive would displace it before acknowledgement.
			if (
				publishedId &&
				(!allBackups.some((entry) => entry.id === publishedId) ||
					toDelete.some((entry) => entry.id === publishedId))
			)
				return;
			if (toDelete.length > 0) {
				this.logger.info(
					{
						totalScheduled,
						retentionCount,
						deletingCount: toDelete.length,
					},
					"Cleaning up old scheduled backups",
				);

				for (const backup of toDelete) {
					try {
						await this.backupService.deleteBackup(backup.id, { retentionCount, selected: backup });
						this.logger.debug(
							{ backupId: backup.id, filename: backup.filename },
							"Deleted old backup",
						);
					} catch (error) {
						this.logger.error(
							{ err: error, backupId: backup.id, filename: backup.filename },
							"Stopped scheduled backup cleanup",
						);
						break;
					}
				}
			}
		} catch (error) {
			this.logger.error({ err: error }, "Failed to cleanup old backups");
		}
	}

	/**
	 * Calculate the next run time based on interval settings
	 */
	private calculateNextRunTime(
		intervalType: "HOURLY" | "DAILY" | "WEEKLY",
		intervalValue: number,
		now = new Date(),
	): Date {
		switch (intervalType) {
			case "HOURLY":
				return new Date(now.getTime() + intervalValue * 60 * 60 * 1000);
			case "DAILY":
				return new Date(now.getTime() + intervalValue * 24 * 60 * 60 * 1000);
			case "WEEKLY":
				return new Date(now.getTime() + 7 * intervalValue * 24 * 60 * 60 * 1000);
			default:
				return new Date(now.getTime() + 24 * 60 * 60 * 1000); // Default to 24 hours
		}
	}
}
