/**
 * Library Cleanup Scheduler
 *
 * Interval-based scheduler that checks if a cleanup run is due.
 * Follows the same pattern as BackupScheduler:
 * - Checks every minute
 * - In-flight guard prevents overlapping runs
 * - Calculates next run time after completion
 */

import type { FastifyBaseLogger } from "fastify";
import type { ArrClientFactory } from "../arr/client-factory.js";
import type { Encryptor } from "../auth/encryption.js";
import type { NotificationPayload } from "../notifications/types.js";
import type { Prisma, PrismaClient } from "../prisma.js";
import {
	passthroughTickWrapper,
	type TickWrapper,
} from "../scheduler-registry/scheduler-registry.js";
import { getErrorMessage } from "../utils/error-message.js";
import {
	expirePendingCleanupApprovals,
	withoutStartedEpisodeUnmonitor,
} from "./approval-unmonitor-state.js";
import {
	approvalRecordToAuditSnapshot,
	cleanupAuditEnabled,
	recordApprovalExpired,
	recordApprovalRecoveryTransition,
	runCleanupAuditBestEffort,
} from "./cleanup-audit.js";
import {
	CLEANUP_RUN_LEASE_MS,
	CleanupRunAlreadyInProgressError,
	executeCleanupRun,
	INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
	SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
	SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
	SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
} from "./cleanup-executor.js";
import {
	CleanupMaintenanceConflictError,
	withCleanupOperationGuard,
} from "./cleanup-maintenance-gate.js";
import { completeUnclaimedSchedule, recoverExpiredCleanupRunLeases } from "./cleanup-run-lease.js";
import {
	recoverAllPendingTerminalAudits,
	retryAllPendingMediaServerRescans,
} from "./media-server-rescan.js";
import type { CleanupExecutorDeps, CleanupRunResult } from "./types.js";

const CHECK_INTERVAL_MS = 60 * 1000; // Check every minute

function cleanupFailureCode(error: unknown): string {
	// Prisma messages can contain the query and its values.
	const code = error instanceof Error && "code" in error ? error.code : undefined;
	return typeof code === "string" &&
		/^(?:P\d{4}|SQLITE_(?:BUSY|BUSY_SNAPSHOT|LOCKED|IOERR|FULL|READONLY))$/.test(code)
		? code
		: "unknown";
}

export function buildCleanupNotification(
	result: CleanupRunResult,
): NotificationPayload | undefined {
	const hasActions =
		result.itemsRemoved > 0 || result.itemsUnmonitored > 0 || result.itemsFilesDeleted > 0;
	if (!hasActions && result.itemsFlagged === 0 && result.itemsSkipped === 0) return undefined;

	if (hasActions) {
		const needsReview = result.status === "partial" || result.itemsSkipped > 0;
		const parts: string[] = [];
		if (result.itemsRemoved > 0) parts.push(`${result.itemsRemoved} removed`);
		if (result.itemsUnmonitored > 0) parts.push(`${result.itemsUnmonitored} unmonitored`);
		if (result.itemsFilesDeleted > 0) parts.push(`${result.itemsFilesDeleted} files deleted`);
		if (result.itemsSkipped > 0) parts.push(`${result.itemsSkipped} skipped`);
		return {
			eventType: "CLEANUP_ITEMS_REMOVED",
			title: needsReview ? "Library cleanup needs review" : "Library cleanup completed",
			body: parts.join(", "),
			url: "/library-cleanup",
			metadata: {
				itemsRemoved: result.itemsRemoved,
				itemsUnmonitored: result.itemsUnmonitored,
				itemsFilesDeleted: result.itemsFilesDeleted,
				itemsSkipped: result.itemsSkipped,
			},
		};
	}

	const queued = result.details.filter((detail) => detail.action === "queued_for_approval").length;
	const dryRunMatches = result.details.filter((detail) => detail.action !== "skipped").length;
	const parts: string[] = [];
	if (queued > 0) parts.push(`${queued} queued for review`);
	else if (result.isDryRun && dryRunMatches > 0)
		parts.push(`${dryRunMatches} actionable matches in dry run`);
	else if (result.itemsFlagged > 0 && result.itemsSkipped === 0)
		parts.push(`${result.itemsFlagged} matched`);
	if (result.itemsSkipped > 0) parts.push(`${result.itemsSkipped} safety-blocked or skipped`);

	return {
		eventType: "CLEANUP_ITEMS_FLAGGED",
		title:
			result.status === "partial" || result.itemsSkipped > 0
				? "Library cleanup needs review"
				: "Library cleanup completed",
		body: parts.join(", "),
		url: "/library-cleanup",
		metadata: {
			itemsFlagged: result.itemsFlagged,
			itemsSkipped: result.itemsSkipped,
		},
	};
}

export class CleanupScheduler {
	private intervalId: NodeJS.Timeout | null = null;
	private scheduleGeneration = 0;
	private admissionClosed = false;
	private pendingChecks = new Set<Promise<void>>();
	private shutdownPromise: Promise<void> | null = null;
	private _isRunning = false;
	private notifyFn?: (payload: NotificationPayload, userId?: string) => Promise<void>;
	private trackTick: TickWrapper;
	private quiClientFactory?: CleanupExecutorDeps["quiClientFactory"];
	private quiFileHashIndexFactory?: CleanupExecutorDeps["quiFileHashIndexFactory"];

	/** Whether a cleanup run is currently in progress */
	get isRunning(): boolean {
		return this._isRunning;
	}

	constructor(
		private prisma: PrismaClient,
		private arrClientFactory: ArrClientFactory,
		private encryptor: Encryptor,
		private logger: FastifyBaseLogger,
		notifyFn?: (payload: NotificationPayload, userId?: string) => Promise<void>,
		options?: {
			trackTick?: TickWrapper;
			quiClientFactory?: CleanupExecutorDeps["quiClientFactory"];
			quiFileHashIndexFactory?: CleanupExecutorDeps["quiFileHashIndexFactory"];
		},
	) {
		this.notifyFn = notifyFn;
		this.trackTick = options?.trackTick ?? passthroughTickWrapper;
		this.quiClientFactory = options?.quiClientFactory;
		this.quiFileHashIndexFactory = options?.quiFileHashIndexFactory;
	}

	/**
	 * Start the cleanup scheduler.
	 */
	start(): void {
		if (this.admissionClosed) return;
		if (this.intervalId) {
			this.logger.warn("Cleanup scheduler already running");
			return;
		}

		this.logger.info("Starting library cleanup scheduler");

		const generation = ++this.scheduleGeneration;
		// Then check every minute
		this.intervalId = setInterval(() => {
			void this.runCheck(generation, "Failed to run scheduled cleanup check");
		}, CHECK_INTERVAL_MS);

		// Install admission before entering the startup recovery and due-run check.
		void this.runCheck(generation, "Failed to run initial cleanup check");
	}

	/**
	 * Stop the cleanup scheduler.
	 */
	stop(): void {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
			this.logger.info("Cleanup scheduler stopped");
		}
	}

	/** Close admission without delaying sibling plugins' preClose hooks. */
	closeAdmission(): void {
		this.admissionClosed = true;
		this.stop();
	}

	/** Retain accepted recovery, execution, bookkeeping, and notification work. */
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
			await this.trackTick(() => (current() ? this.checkAndRun() : Promise.resolve()), current);
		} catch (err) {
			if (err instanceof CleanupMaintenanceConflictError) {
				this.logger.debug("Library cleanup check paused during database maintenance");
			} else {
				this.logger.error({ err }, errorMessage);
			}
		} finally {
			this.pendingChecks.delete(completion);
			settle();
		}
	}

	private async sendNotification(
		payload: NotificationPayload,
		failureMessage: string,
		userId?: string,
	): Promise<void> {
		if (!this.notifyFn) return;
		try {
			await withCleanupOperationGuard(() => this.notifyFn!(payload, userId));
		} catch (error) {
			if (error instanceof CleanupMaintenanceConflictError) {
				this.logger.debug("Database maintenance skipped a library-cleanup notification");
				return;
			}
			this.logger.warn({ err: error }, failureMessage);
		}
	}

	private async recoverInterruptedSonarrEpisodePhases(
		stuckThreshold: Date,
		recoverableConfigWhere: Prisma.LibraryCleanupConfigWhereInput,
	): Promise<void> {
		const transitions = [
			{
				fromStatus: "approved",
				toStatus: "expired",
				reason: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "executing",
				toStatus: "expired",
				reason: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "retry_executing",
				toStatus: "expired",
				reason: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "executing",
				toStatus: "retry_pending",
				reason: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "retry_executing",
				toStatus: "retry_pending",
				reason: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "executing",
				toStatus: "retry_pending",
				reason: SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
				mutationOutcome: "unknown",
			},
			{
				fromStatus: "retry_executing",
				toStatus: "retry_pending",
				reason: SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
				mutationOutcome: "unknown",
			},
		] as const;

		for (const transition of transitions) {
			const recoveryAt = new Date();
			const auditRows = cleanupAuditEnabled(this.prisma)
				? await this.prisma.libraryCleanupApproval.findMany({
						where: {
							status: transition.fromStatus,
							lastExecutionError: transition.reason,
							reviewedAt: { lt: stuckThreshold },
							config: recoverableConfigWhere,
						},
					})
				: [];
			try {
				const result = await this.prisma.libraryCleanupApproval.updateMany({
					where: {
						status: transition.fromStatus,
						lastExecutionError: transition.reason,
						reviewedAt: { lt: stuckThreshold },
						config: recoverableConfigWhere,
					},
					data: {
						status: transition.toStatus,
						executionToken: null,
						reviewedAt: recoveryAt,
					},
				});
				if (result.count === 0) continue;
				this.logger.warn(
					{ recoveredCount: result.count, phase: transition.reason },
					"Recovered interrupted Sonarr episode cleanup phase",
				);
				await runCleanupAuditBestEffort(
					async () => {
						const transitioned = await this.prisma.libraryCleanupApproval.findMany({
							where: {
								id: { in: auditRows.map((approval) => approval.id) },
								status: transition.toStatus,
								reviewedAt: recoveryAt,
								lastExecutionError: transition.reason,
							},
						});
						for (const approval of transitioned) {
							await recordApprovalRecoveryTransition(
								this.prisma,
								{
									approval: approvalRecordToAuditSnapshot(approval),
									correlationId: `recovery:${approval.id}:episode-phase:${approval.reviewedAt?.getTime() ?? 0}`,
									fromStatus: transition.fromStatus,
									toStatus: transition.toStatus,
									reason: transition.reason,
									mutationOutcome: transition.mutationOutcome,
									trigger: "scheduled",
								},
								this.logger,
							);
						}
					},
					this.logger,
					"scheduler Sonarr episode phase recovery",
				);
			} catch (error) {
				this.logger.warn(
					{ err: error, phase: transition.reason },
					"Failed to recover interrupted Sonarr episode cleanup phase",
				);
			}
		}
	}

	/**
	 * Check if a cleanup run should execute and run it.
	 */
	private async runDueCleanup(
		onOwnerResolved?: (userId: string) => void,
		unclaimedOnly = false,
	): Promise<void> {
		// Find any user's config that is enabled and due for a run.
		// (Single-admin app, so there's at most one config.)
		const config = await this.prisma.libraryCleanupConfig.findFirst({
			where: { enabled: true, ...(unclaimedOnly && { runClaimToken: null }) },
		});

		if (!config) return;
		onOwnerResolved?.(config.userId);

		const now = new Date();
		if (!config.nextRunAt || config.nextRunAt > now) return;

		this._isRunning = true;

		this.logger.info(
			{ intervalHours: config.intervalHours, dryRunMode: config.dryRunMode },
			"Running scheduled library cleanup",
		);

		try {
			const dueAt = config.nextRunAt;
			const nextRunAt = new Date(now.getTime() + config.intervalHours * 60 * 60 * 1000);
			const dates = { lastRunAt: now, nextRunAt };
			let advanced = false;
			const unclaimedSchedule = unclaimedOnly
				? {
						configId: config.id,
						dueAt,
						complete: async (runClaimToken: string | null) => {
							advanced = await completeUnclaimedSchedule(
								this.prisma,
								{ id: config.id, userId: config.userId, dueAt, runClaimToken },
								dates,
							);
						},
					}
				: undefined;
			const result = await executeCleanupRun(
				{
					prisma: this.prisma,
					arrClientFactory: this.arrClientFactory,
					encryptor: this.encryptor,
					quiClientFactory: this.quiClientFactory,
					quiFileHashIndexFactory: this.quiFileHashIndexFactory,
					auditTrigger: "scheduled",
					skipPendingMediaServerRescanRetry: true,
					...(unclaimedSchedule && { unclaimedSchedule }),
					log: this.logger,
				},
				config.userId,
			);

			if (!unclaimedOnly) {
				await this.prisma.libraryCleanupConfig.update({ where: { id: config.id }, data: dates });
				advanced = true;
			}

			this.logger.info(
				{
					itemsEvaluated: result.itemsEvaluated,
					itemsFlagged: result.itemsFlagged,
					itemsRemoved: result.itemsRemoved,
					...(advanced ? { nextRunAt: nextRunAt.toISOString() } : { scheduleAdvanced: false }),
				},
				"Scheduled library cleanup completed",
			);

			const notification = buildCleanupNotification(result);
			if (notification) {
				await this.sendNotification(
					notification,
					"Failed to send cleanup notification",
					config.userId,
				);
			}
		} finally {
			this._isRunning = false;
		}
	}

	private async checkAndRun(): Promise<void> {
		if (this._isRunning) {
			this.logger.debug("Cleanup already running, skipping check");
			return;
		}
		let notificationOwnerId: string | undefined;
		let unclaimedOnly = false;

		try {
			await withCleanupOperationGuard(async () => {
				try {
					const auditRecovery = await recoverAllPendingTerminalAudits({
						prisma: this.prisma,
						arrClientFactory: this.arrClientFactory,
						encryptor: this.encryptor,
						auditTrigger: "recovery",
						log: this.logger,
					});
					if (auditRecovery.failed > 0) {
						this.logger.warn(
							{ failedCount: auditRecovery.failed },
							"Pending cleanup terminal audits remain retryable",
						);
					}
				} catch (error) {
					this.logger.warn(
						{ err: error },
						"Pending cleanup terminal audits could not be recovered",
					);
				}

				try {
					const rescanResult = await retryAllPendingMediaServerRescans({
						prisma: this.prisma,
						arrClientFactory: this.arrClientFactory,
						encryptor: this.encryptor,
						auditTrigger: "recovery",
						log: this.logger,
					});
					if (rescanResult.failed > 0) {
						this.logger.warn(
							{ failedCount: rescanResult.failed },
							"Pending cleanup media-server scans remain retryable",
						);
					}
				} catch (error) {
					this.logger.warn(
						{ err: error },
						"Pending cleanup media-server scans could not be retried",
					);
				}

				// Skip no-op recovery writes when no approval is currently eligible.
				// The update predicates below remain the execution-time authority.
				const recoveryNow = new Date();
				const stuckThreshold = new Date(recoveryNow.getTime() - 60 * 60 * 1000);
				const staleRunLeaseThreshold = new Date(recoveryNow.getTime() - CLEANUP_RUN_LEASE_MS);
				// Run even without pending approvals or a scheduled cleanup. Do not
				// issue a write when the read found no expired token.
				try {
					const released = await recoverExpiredCleanupRunLeases(this.prisma, recoveryNow);
					if (released) this.logger.info({ released }, "Released expired library cleanup leases");
				} catch (error) {
					if (!(error instanceof CleanupMaintenanceConflictError)) {
						this.logger.warn(
							{ code: cleanupFailureCode(error) },
							"Expired library cleanup leases could not be reconciled",
						);
						return;
					}
					// Another local operation may still own an overdue claim. Pending
					// approvals can expire, but no claimed run or retry may be taken over.
					unclaimedOnly = true;
				}
				const recoverableConfigWhere = unclaimedOnly
					? { runClaimToken: null }
					: {
							OR: [
								{ runClaimToken: null },
								{ runClaimedAt: null },
								{ runClaimedAt: { lt: staleRunLeaseThreshold } },
							],
						};
				const runDue = () =>
					this.runDueCleanup((userId) => {
						notificationOwnerId = userId;
					}, unclaimedOnly);
				const dueApproval = await this.prisma.libraryCleanupApproval.findFirst({
					where: {
						OR: [
							{ status: "pending", expiresAt: { lt: recoveryNow } },
							{
								status: { in: ["approved", "executing", "retry_executing"] },
								reviewedAt: { lt: stuckThreshold },
								config: recoverableConfigWhere,
							},
						],
					},
					select: { id: true },
				});
				if (!dueApproval) {
					await runDue();
					return;
				}
				// Expire stale pending approvals
				const expiryNow = new Date();
				const expiryAuditRows = cleanupAuditEnabled(this.prisma)
					? await this.prisma.libraryCleanupApproval.findMany({
							where: { status: "pending", expiresAt: { lt: expiryNow } },
						})
					: [];
				if (!cleanupAuditEnabled(this.prisma)) {
					await expirePendingCleanupApprovals(this.prisma, expiryNow, "scheduled").catch((err) => {
						this.logger.warn({ err }, "Failed to expire stale approvals");
					});
				} else {
					for (const approval of expiryAuditRows) {
						try {
							const reason =
								approval.lastExecutionError === SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE
									? approval.lastExecutionError
									: "Approval expired before operator action.";
							const transition = await this.prisma.libraryCleanupApproval.updateMany({
								where: {
									id: approval.id,
									lastExecutionError: approval.lastExecutionError,
									status: "pending",
									expiresAt: { lt: expiryNow },
								},
								data: {
									status: "expired",
									reviewedAt: expiryNow,
									lastExecutionError: reason,
								},
							});
							if (transition.count !== 1) continue;
							await runCleanupAuditBestEffort(
								() =>
									recordApprovalExpired(
										this.prisma,
										approvalRecordToAuditSnapshot({
											...approval,
											status: "expired",
											reviewedAt: expiryNow,
											lastExecutionError: reason,
										}),
										this.logger,
									),
								this.logger,
								"scheduler approval expiry",
							);
						} catch (err) {
							this.logger.warn({ err, approvalId: approval.id }, "Failed to expire stale approval");
						}
					}
				}

				// Recover stuck "executing" items (crash recovery: >1 hour since approval).
				// The persisted safety snapshot is reconciled against the live file
				// remainder when the operator approves it again.
				const approvedRecoveryAuditRows = cleanupAuditEnabled(this.prisma)
					? await this.prisma.libraryCleanupApproval.findMany({
							where: {
								status: "approved",
								reviewedAt: { lt: stuckThreshold },
								config: recoverableConfigWhere,
							},
						})
					: [];
				const approvedRecoveryAt = new Date();
				await this.prisma.libraryCleanupApproval
					.updateMany({
						where: {
							status: "approved",
							...withoutStartedEpisodeUnmonitor(),
							reviewedAt: { lt: stuckThreshold },
							config: recoverableConfigWhere,
						},
						data: {
							status: "pending",
							executionToken: null,
							reviewedAt: approvedRecoveryAt,
							lastExecutionError:
								"Recovered an interrupted approval request. Review and approve again.",
						},
					})
					.then(async (result) => {
						if (result.count > 0) {
							this.logger.warn(
								{ recoveredCount: result.count },
								"Recovered stuck approved cleanup items — returned them to pending review",
							);
							await runCleanupAuditBestEffort(
								async () => {
									const transitioned = await this.prisma.libraryCleanupApproval.findMany({
										where: {
											id: { in: approvedRecoveryAuditRows.map((approval) => approval.id) },
											status: "pending",
											reviewedAt: approvedRecoveryAt,
											lastExecutionError:
												"Recovered an interrupted approval request. Review and approve again.",
										},
									});
									for (const approval of transitioned) {
										await recordApprovalRecoveryTransition(
											this.prisma,
											{
												approval: approvalRecordToAuditSnapshot(approval),
												correlationId: `recovery:${approval.id}:approved:${approval.reviewedAt?.getTime() ?? 0}`,
												fromStatus: "approved",
												toStatus: "pending",
												reason:
													"Recovered an interrupted approval request. Review and approve again.",
												mutationOutcome: "not_started",
												trigger: "scheduled",
											},
											this.logger,
										);
									}
								},
								this.logger,
								"scheduler approved recovery",
							);
						}
					})
					.catch((err) => {
						this.logger.warn({ err }, "Failed to recover stuck approved cleanup items");
					});
				await this.recoverInterruptedSonarrEpisodePhases(stuckThreshold, recoverableConfigWhere);
				const executingRecoveryAuditRows = cleanupAuditEnabled(this.prisma)
					? await this.prisma.libraryCleanupApproval.findMany({
							where: {
								status: "executing",
								reviewedAt: { lt: stuckThreshold },
								config: recoverableConfigWhere,
							},
						})
					: [];
				const executingRecoveryAt = new Date();
				await this.prisma.libraryCleanupApproval
					.updateMany({
						where: {
							status: "executing",
							OR: [
								{ lastExecutionError: null },
								{
									lastExecutionError: {
										notIn: [
											SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
											SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
											SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
										],
									},
								},
							],
							reviewedAt: { lt: stuckThreshold },
							config: recoverableConfigWhere,
						},
						data: {
							status: "pending",
							executionToken: null,
							reviewedAt: executingRecoveryAt,
							lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
						},
					})
					.then(async (result) => {
						if (result.count > 0) {
							this.logger.warn(
								{ recoveredCount: result.count },
								"Recovered stuck executing approval items — returned them to pending review",
							);
							await runCleanupAuditBestEffort(
								async () => {
									const transitioned = await this.prisma.libraryCleanupApproval.findMany({
										where: {
											id: { in: executingRecoveryAuditRows.map((approval) => approval.id) },
											status: "pending",
											reviewedAt: executingRecoveryAt,
											lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
										},
									});
									for (const approval of transitioned) {
										await recordApprovalRecoveryTransition(
											this.prisma,
											{
												approval: approvalRecordToAuditSnapshot(approval),
												correlationId: `recovery:${approval.id}:executing:${approval.reviewedAt?.getTime() ?? 0}`,
												fromStatus: "executing",
												toStatus: "pending",
												reason: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
												mutationOutcome: "unknown",
												trigger: "scheduled",
											},
											this.logger,
										);
									}
								},
								this.logger,
								"scheduler executing recovery",
							);
						}
					})
					.catch((err) => {
						this.logger.warn({ err }, "Failed to recover stuck executing approvals");
					});
				const retryRecoveryAuditRows = cleanupAuditEnabled(this.prisma)
					? await this.prisma.libraryCleanupApproval.findMany({
							where: {
								status: "retry_executing",
								reviewedAt: { lt: stuckThreshold },
								config: recoverableConfigWhere,
							},
						})
					: [];
				const retryRecoveryAt = new Date();
				const retryRecoveryReason =
					"Recovered an interrupted record-only cleanup retry for another safe attempt.";
				await this.prisma.libraryCleanupApproval
					.updateMany({
						where: {
							status: "retry_executing",
							OR: [
								{ lastExecutionError: null },
								{
									lastExecutionError: {
										notIn: [
											SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
											SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
											SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
										],
									},
								},
							],
							reviewedAt: { lt: stuckThreshold },
							config: recoverableConfigWhere,
						},
						data: {
							status: "retry_pending",
							executionToken: null,
							reviewedAt: retryRecoveryAt,
							lastExecutionError: retryRecoveryReason,
						},
					})
					.then(async (result) => {
						if (result.count > 0) {
							this.logger.warn(
								{ recoveredCount: result.count },
								"Recovered stuck record-only cleanup retries — returned them to retry pending",
							);
							await runCleanupAuditBestEffort(
								async () => {
									const transitioned = await this.prisma.libraryCleanupApproval.findMany({
										where: {
											id: { in: retryRecoveryAuditRows.map((approval) => approval.id) },
											status: "retry_pending",
											reviewedAt: retryRecoveryAt,
											lastExecutionError: retryRecoveryReason,
										},
									});
									for (const approval of transitioned) {
										await recordApprovalRecoveryTransition(
											this.prisma,
											{
												approval: approvalRecordToAuditSnapshot(approval),
												correlationId: `recovery:${approval.id}:retry:${approval.reviewedAt?.getTime() ?? 0}`,
												fromStatus: "retry_executing",
												toStatus: "retry_pending",
												reason: retryRecoveryReason,
												mutationOutcome: "unknown",
												trigger: "scheduled",
											},
											this.logger,
										);
									}
								},
								this.logger,
								"scheduler retry recovery",
							);
						}
					})
					.catch((err) => {
						this.logger.warn({ err }, "Failed to recover stuck record-only cleanup retries");
					});
				await runDue();
			});
		} catch (error) {
			this._isRunning = false;
			if (error instanceof CleanupMaintenanceConflictError) {
				this.logger.debug("Database maintenance owns the library-cleanup operation guard");
				return;
			}
			if (error instanceof CleanupRunAlreadyInProgressError) {
				this.logger.debug("Another app process owns the library-cleanup run lease");
				return;
			}
			this.logger.error(
				unclaimedOnly ? { code: cleanupFailureCode(error) } : { err: error },
				"Error checking/running scheduled cleanup",
			);

			// No owner during guarded discovery would fan the error out to all subscribers.
			if (unclaimedOnly && !notificationOwnerId) return;

			await this.sendNotification(
				{
					eventType: "SYSTEM_ERROR",
					title: "Library cleanup failed",
					body: unclaimedOnly
						? "The scheduled library cleanup could not finish. Check the server logs."
						: getErrorMessage(error),
					url: "/library",
				},
				"Failed to send cleanup error notification",
				notificationOwnerId,
			);
		}
	}
}
