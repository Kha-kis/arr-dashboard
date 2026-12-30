import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client.js";

const executorMocks = vi.hoisted(() => ({ executeCleanupRun: vi.fn() }));
const rescanMocks = vi.hoisted(() => ({
	recoverAllPendingTerminalAudits: vi
		.fn()
		.mockResolvedValue({ candidates: 0, recovered: 0, failed: 0 }),
	retryAllPendingMediaServerRescans: vi
		.fn()
		.mockResolvedValue({ targets: 0, triggered: 0, failed: 0, warnings: [] }),
}));
vi.mock("../cleanup-executor.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../cleanup-executor.js")>()),
	executeCleanupRun: executorMocks.executeCleanupRun,
}));
vi.mock("../media-server-rescan.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../media-server-rescan.js")>()),
	recoverAllPendingTerminalAudits: rescanMocks.recoverAllPendingTerminalAudits,
	retryAllPendingMediaServerRescans: rescanMocks.retryAllPendingMediaServerRescans,
}));

import {
	SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
	SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE,
	SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
} from "../cleanup-executor.js";
import {
	acquireIndependentCleanupOperationGuard,
	CleanupMaintenanceConflictError,
	withCleanupMaintenanceGuard,
} from "../cleanup-maintenance-gate.js";
import { CleanupScheduler } from "../cleanup-scheduler.js";

async function runInFixture<T>(this: unknown, work: (tx: unknown) => Promise<T>) {
	return work(this);
}

describe("library cleanup scheduler recovery", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("skips approval recovery writes when there are no approval rows", async () => {
		const approvalUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
		const configFindFirst = vi.fn().mockResolvedValue(null);
		const prisma = {
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue(null),
				updateMany: approvalUpdateMany,
			},
			libraryCleanupConfig: { findMany: vi.fn().mockResolvedValue([]), findFirst: configFindFirst },
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

		expect(approvalUpdateMany).not.toHaveBeenCalled();
		expect(configFindFirst).toHaveBeenCalledOnce();
		expect(rescanMocks.recoverAllPendingTerminalAudits).toHaveBeenCalledOnce();
		expect(rescanMocks.retryAllPendingMediaServerRescans).toHaveBeenCalledOnce();
	});

	it("does not contend with a writer when only terminal approvals are retained", async () => {
		const directory = await mkdtemp(join(tmpdir(), "cleanup-terminal-"));
		const databasePath = join(directory, "scheduler.db");
		const writer = new Database(databasePath);
		let client: PrismaClient | undefined;
		try {
			writer.exec(`
				CREATE TABLE "library_cleanup_configs" (
					"id" TEXT PRIMARY KEY, "runClaimToken" TEXT, "runClaimedAt" DATETIME
				);
				CREATE TABLE "library_cleanup_approvals" (
					"id" TEXT PRIMARY KEY, "configId" TEXT NOT NULL, "status" TEXT NOT NULL,
					"reviewedAt" DATETIME, "expiresAt" DATETIME NOT NULL,
					"lastExecutionError" TEXT, "executionToken" TEXT
				);
				INSERT INTO "library_cleanup_configs" ("id") VALUES ('config-1');
				INSERT INTO "library_cleanup_approvals" ("id", "configId", "status", "expiresAt")
				VALUES ('terminal-1', 'config-1', 'executed', '2027-01-01 00:00:00');
			`);
			client = new PrismaClient({
				adapter: new PrismaBetterSqlite3({ url: databasePath, timeout: 25 }),
			});
			await client.$connect();
			const configFindFirst = vi.fn().mockResolvedValue(null);
			const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
			const scheduler = new CleanupScheduler(
				{
					libraryCleanupApproval: client.libraryCleanupApproval,
					libraryCleanupConfig: {
						findMany: vi.fn().mockResolvedValue([]),
						findFirst: configFindFirst,
					},
				} as never,
				{} as never,
				{} as never,
				log as never,
			);
			writer.exec("BEGIN IMMEDIATE");

			await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

			expect(log.warn).not.toHaveBeenCalled();
			expect(log.error).not.toHaveBeenCalled();
			expect(configFindFirst).toHaveBeenCalledOnce();
			expect(
				writer.prepare('SELECT COUNT(*) AS count FROM "library_cleanup_approvals"').get(),
			).toEqual({
				count: 1,
			});
		} finally {
			if (writer.inTransaction) writer.exec("ROLLBACK");
			await client?.$disconnect();
			writer.close();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("retries durable media-server scans even when cleanup is disabled or not due", async () => {
		const prisma = {
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				updateMany: vi.fn().mockResolvedValue({ count: 0 }),
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue(null),
			},
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

		expect(rescanMocks.recoverAllPendingTerminalAudits).toHaveBeenCalledWith(
			expect.objectContaining({ prisma, auditTrigger: "recovery" }),
		);
		expect(rescanMocks.retryAllPendingMediaServerRescans).toHaveBeenCalledWith(
			expect.objectContaining({ prisma, auditTrigger: "recovery" }),
		);
		expect(executorMocks.executeCleanupRun).not.toHaveBeenCalled();
	});

	it("keeps scan retry independent when terminal-audit discovery fails", async () => {
		rescanMocks.recoverAllPendingTerminalAudits.mockRejectedValueOnce(
			new Error("approval query unavailable"),
		);
		const prisma = {
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				updateMany: vi.fn().mockResolvedValue({ count: 0 }),
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue(null),
			},
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

		expect(rescanMocks.retryAllPendingMediaServerRescans).toHaveBeenCalledOnce();
		expect(log.warn).toHaveBeenCalledWith(
			expect.objectContaining({ err: expect.any(Error) }),
			"Pending cleanup terminal audits could not be recovered",
		);
	});

	it("passes scheduled audit origin into an automatically consumed retry run", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-03T12:00:00.000Z"));
		executorMocks.executeCleanupRun.mockResolvedValue({
			isDryRun: false,
			status: "completed",
			itemsEvaluated: 0,
			itemsFlagged: 0,
			itemsRemoved: 0,
			itemsUnmonitored: 0,
			itemsFilesDeleted: 0,
			itemsSkipped: 0,
			details: [],
			durationMs: 1,
		});
		const prisma = {
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				updateMany: vi.fn().mockResolvedValue({ count: 0 }),
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue({
					id: "config-1",
					userId: "user-1",
					enabled: true,
					nextRunAt: new Date("2026-08-03T11:00:00.000Z"),
					intervalHours: 24,
					dryRunMode: false,
				}),
				update: vi.fn().mockResolvedValue({}),
			},
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

		expect(executorMocks.executeCleanupRun).toHaveBeenCalledWith(
			expect.objectContaining({ auditTrigger: "scheduled" }),
			"user-1",
		);
	});

	it("keeps evaluating an unclaimed due config while another operation blocks lease recovery", async () => {
		const other = {
			id: "guarded",
			userId: "other-owner",
			runClaimToken: "in-flight",
			runClaimedAt: new Date(0),
		};
		const unclaimed = {
			id: "unclaimed",
			userId: "user-1",
			enabled: true,
			nextRunAt: new Date(0),
			intervalHours: 24,
			dryRunMode: true,
			runClaimToken: null,
		};
		const prisma = {
			libraryCleanupApproval: { findFirst: vi.fn().mockResolvedValue(null) },
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([other]),
				findFirst: vi.fn().mockResolvedValue(unclaimed),
				update: vi.fn(),
			},
		};
		executorMocks.executeCleanupRun.mockImplementationOnce(async (deps) => {
			await deps.unclaimedSchedule.complete(null);
			return {
				itemsRemoved: 0,
				itemsUnmonitored: 0,
				itemsFilesDeleted: 0,
				itemsFlagged: 0,
				itemsSkipped: 0,
				details: [],
				isDryRun: true,
			};
		});
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);
		const release = acquireIndependentCleanupOperationGuard();
		try {
			await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
			expect(prisma.libraryCleanupConfig.findFirst).toHaveBeenCalledWith({
				where: { enabled: true, runClaimToken: null },
			});
			expect(executorMocks.executeCleanupRun).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					unclaimedSchedule: expect.objectContaining({
						configId: "unclaimed",
						dueAt: unclaimed.nextRunAt,
					}),
				}),
				"user-1",
			);
			expect(prisma.libraryCleanupConfig.update).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					where: {
						id: "unclaimed",
						userId: "user-1",
						nextRunAt: unclaimed.nextRunAt,
						runClaimToken: null,
					},
				}),
			);
			expect(log.error).not.toHaveBeenCalled();
		} finally {
			release();
		}
	});

	it.each(["approvals", "config", "owned run"] as const)(
		"never broadcasts a guarded %s failure or discloses query values",
		async (phase) => {
			const failure = Object.assign(new Error("private query parameter"), { code: "P2024" });
			const overdue = {
				id: "held",
				userId: "other-owner",
				runClaimToken: "busy",
				runClaimedAt: new Date(0),
			};
			const config = { id: "due", userId: "owner", nextRunAt: new Date(0), intervalHours: 24 };
			const prisma = {
				libraryCleanupConfig: {
					findMany: vi.fn().mockResolvedValue([overdue]),
					findFirst:
						phase === "config"
							? vi.fn().mockRejectedValue(failure)
							: vi.fn().mockResolvedValue(config),
				},
				libraryCleanupApproval: {
					findFirst:
						phase === "approvals"
							? vi.fn().mockRejectedValue(failure)
							: vi.fn().mockResolvedValue(null),
				},
			};
			if (phase === "owned run") executorMocks.executeCleanupRun.mockRejectedValueOnce(failure);
			const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
			const notify = vi.fn();
			const scheduler = new CleanupScheduler(
				prisma as never,
				{} as never,
				{} as never,
				log as never,
				notify,
			);
			const release = acquireIndependentCleanupOperationGuard();
			try {
				await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
				if (phase === "owned run") {
					expect(notify).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({ eventType: "SYSTEM_ERROR" }),
						"owner",
					);
				} else {
					expect(notify).not.toHaveBeenCalled();
					expect(executorMocks.executeCleanupRun).not.toHaveBeenCalled();
				}
				expect(log.error).toHaveBeenCalledExactlyOnceWith(
					{ code: "P2024" },
					"Error checking/running scheduled cleanup",
				);
				expect(JSON.stringify([log.error.mock.calls, notify.mock.calls])).not.toContain(
					"private query parameter",
				);
			} finally {
				release();
			}
		},
	);

	it("distinguishes a failed lease query from a busy operation without logging private values", async () => {
		const err = Object.assign(new Error("private query parameter"), { code: "P2024" });
		const findFirst = vi.fn();
		const prisma = {
			libraryCleanupConfig: { findMany: vi.fn().mockRejectedValue(err), findFirst },
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);
		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
		expect(log.warn).toHaveBeenCalledWith(
			{ code: "P2024" },
			"Expired library cleanup leases could not be reconciled",
		);
		expect(JSON.stringify(log.warn.mock.calls)).not.toContain("private query parameter");
		expect(executorMocks.executeCleanupRun).not.toHaveBeenCalled();
		expect(findFirst).not.toHaveBeenCalled();
	});

	it("recovers stale execution rows only when their config has no active run lease", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-27T15:00:00.000Z"));

		const rows = [
			{
				id: "active",
				status: "executing",
				lastExecutionError: null as string | null,
				reviewedAt: new Date("2026-07-27T13:00:00.000Z"),
				config: {
					runClaimToken: "live-owner",
					runClaimedAt: new Date("2026-07-27T14:59:00.000Z"),
				},
			},
			{
				id: "unleased",
				status: "executing",
				lastExecutionError: null as string | null,
				reviewedAt: new Date("2026-07-27T13:00:00.000Z"),
				config: { runClaimToken: null, runClaimedAt: null },
			},
			{
				id: "stale-lease",
				status: "retry_executing",
				lastExecutionError: null as string | null,
				reviewedAt: new Date("2026-07-27T13:00:00.000Z"),
				config: {
					runClaimToken: "crashed-owner",
					runClaimedAt: new Date("2026-07-27T12:00:00.000Z"),
				},
			},
			{
				id: "approved-after-crash",
				status: "approved",
				lastExecutionError: null as string | null,
				reviewedAt: new Date("2026-07-27T13:00:00.000Z"),
				config: { runClaimToken: null, runClaimedAt: null },
			},
		];
		const approvalUpdateMany = vi.fn(
			async ({
				where,
				data,
			}: {
				where: {
					status: string;
					lastExecutionError?: string;
					reviewedAt?: { lt: Date };
					config?: { OR: Array<{ runClaimedAt?: null | { lt: Date }; runClaimToken?: null }> };
				};
				data: { status: string; executionToken?: null; lastExecutionError?: string };
			}) => {
				let count = 0;
				const staleLeaseBefore = where.config?.OR.find(
					(condition) => condition.runClaimedAt && typeof condition.runClaimedAt === "object",
				)?.runClaimedAt as { lt: Date } | undefined;
				for (const row of rows) {
					if (row.status !== where.status) continue;
					if (
						typeof where.lastExecutionError === "string" &&
						row.lastExecutionError !== where.lastExecutionError
					) {
						continue;
					}
					if (where.reviewedAt && row.reviewedAt >= where.reviewedAt.lt) continue;
					if (where.config) {
						const leaseIsRecoverable =
							row.config.runClaimToken === null ||
							row.config.runClaimedAt === null ||
							(staleLeaseBefore !== undefined && row.config.runClaimedAt < staleLeaseBefore.lt);
						if (!leaseIsRecoverable) continue;
					}
					Object.assign(row, data);
					count++;
				}
				return { count };
			},
		);
		const prisma = {
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				updateMany: approvalUpdateMany,
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue(null),
			},
		};
		const log = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (
			scheduler as unknown as {
				checkAndRun: () => Promise<void>;
			}
		).checkAndRun();

		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "active", status: "executing" }),
				expect.objectContaining({ id: "unleased", status: "pending" }),
				expect.objectContaining({ id: "stale-lease", status: "retry_pending" }),
				expect.objectContaining({ id: "approved-after-crash", status: "pending" }),
			]),
		);
		expect(
			approvalUpdateMany.mock.calls.find(([args]) => args.where.status === "executing")?.[0].where
				.config,
		).toBeDefined();
	});

	it("preserves durable Sonarr episode phases while recovering interrupted execution", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-27T15:00:00.000Z"));
		const startedMessage = SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE;
		const confirmedMessage = SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE;
		const legacyPartialMessage = SONARR_EPISODE_UNMONITOR_PARTIAL_MESSAGE;
		const expiredAt = new Date("2026-07-27T14:00:00.000Z");
		const rows = [
			{ id: "started", status: "executing", lastExecutionError: startedMessage },
			{
				id: "confirmed",
				status: "executing",
				lastExecutionError: confirmedMessage,
				expiresAt: expiredAt,
			},
			{
				id: "legacy-partial",
				status: "executing",
				lastExecutionError: legacyPartialMessage,
			},
			{ id: "retry-started", status: "retry_executing", lastExecutionError: startedMessage },
			{ id: "retry-confirmed", status: "retry_executing", lastExecutionError: confirmedMessage },
			{ id: "ordinary", status: "executing", lastExecutionError: null },
			{ id: "ordinary-retry", status: "retry_executing", lastExecutionError: "retrying" },
		];
		const updateMany = vi.fn(
			async ({
				where,
				data,
			}: {
				where: {
					status: string;
					lastExecutionError?: string | { notIn?: string[] };
				};
				data: Record<string, unknown>;
			}) => {
				let count = 0;
				for (const row of rows) {
					if (row.status !== where.status) continue;
					if (typeof where.lastExecutionError === "string") {
						if (row.lastExecutionError !== where.lastExecutionError) continue;
					} else if (where.lastExecutionError?.notIn?.includes(row.lastExecutionError ?? "")) {
						continue;
					}
					Object.assign(row, data);
					count++;
				}
				return { count };
			},
		);
		const prisma = {
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				updateMany,
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue(null),
			},
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();

		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "started",
					status: "expired",
					lastExecutionError: startedMessage,
				}),
				expect.objectContaining({
					id: "confirmed",
					status: "retry_pending",
					lastExecutionError: confirmedMessage,
					expiresAt: expiredAt,
				}),
				expect.objectContaining({
					id: "legacy-partial",
					status: "retry_pending",
					lastExecutionError: legacyPartialMessage,
				}),
				expect.objectContaining({
					id: "retry-started",
					status: "expired",
					lastExecutionError: startedMessage,
				}),
				expect.objectContaining({
					id: "retry-confirmed",
					status: "retry_pending",
					lastExecutionError: confirmedMessage,
				}),
				expect.objectContaining({ id: "ordinary", status: "pending" }),
				expect.objectContaining({ id: "ordinary-retry", status: "retry_pending" }),
			]),
		);
	});

	it("appends expiry and crash-recovery events only after the authoritative transitions", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-30T15:00:00.000Z"));
		const expired = {
			id: "expired-1",
			configId: "config-1",
			instanceId: "radarr-1",
			arrItemId: 1,
			itemType: "movie",
			targetScope: "series",
			arrEpisodeId: null,
			title: "Expired",
			matchedRuleId: "rule-1",
			matchedRuleName: "Old",
			reason: "Matched",
			action: "delete",
			status: "pending",
			reviewedAt: null as Date | null,
			expiresAt: new Date("2026-07-30T14:00:00.000Z"),
			lastExecutionError: null as string | null,
		};
		const crashed = {
			...expired,
			id: "crashed-1",
			title: "Crashed",
			status: "executing",
			reviewedAt: new Date("2026-07-30T12:00:00.000Z"),
			expiresAt: new Date("2026-08-01T12:00:00.000Z"),
		};
		const auditCreate = vi.fn().mockResolvedValue({});
		const approvalFindMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
			if (where.expiresAt) return expired.status === "pending" ? [expired] : [];
			if (where.status === "approved" || where.status === "retry_executing") return [];
			if (where.status === "executing") return crashed.status === "executing" ? [crashed] : [];
			if (where.status === "pending" && "id" in where) return [crashed];
			return [];
		});
		const approvalUpdateMany = vi.fn(
			async ({
				where,
				data,
			}: {
				where: Record<string, unknown>;
				data: Record<string, unknown>;
			}) => {
				if (where.id === expired.id && expired.status === "pending") {
					Object.assign(expired, data);
					return { count: 1 };
				}
				if (
					where.status === "executing" &&
					crashed.status === "executing" &&
					(typeof where.lastExecutionError !== "string" ||
						crashed.lastExecutionError === where.lastExecutionError)
				) {
					Object.assign(crashed, data);
					return { count: 1 };
				}
				return { count: 0 };
			},
		);
		const prisma = {
			libraryCleanupAuditEvent: { create: auditCreate },
			$transaction: runInFixture,
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
				findMany: approvalFindMany,
				updateMany: approvalUpdateMany,
			},
			libraryCleanupConfig: {
				findMany: vi.fn().mockResolvedValue([]),
				findFirst: vi.fn().mockResolvedValue(null),
			},
		};
		const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const scheduler = new CleanupScheduler(prisma as never, {} as never, {} as never, log as never);

		await (
			scheduler as unknown as {
				checkAndRun: () => Promise<void>;
			}
		).checkAndRun();

		expect(expired).toMatchObject({
			status: "expired",
			lastExecutionError: "Approval expired before operator action.",
		});
		expect(crashed).toMatchObject({
			status: "pending",
			lastExecutionError: expect.stringContaining("interrupted"),
		});
		const events = auditCreate.mock.calls.map(([call]) => call.data);
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ actionId: "expired-1", eventType: "approval_expired" }),
				expect.objectContaining({
					actionId: "crashed-1",
					eventType: "recovery_transition",
					trigger: "scheduled",
					outcome: "failed",
					details: expect.stringContaining('"mutationOutcome":"unknown"'),
				}),
			]),
		);
		const executingWriteOrder = approvalUpdateMany.mock.invocationCallOrder.find(
			(_order, index) => approvalUpdateMany.mock.calls[index]?.[0].where.status === "executing",
		);
		const recoveryAuditOrder = auditCreate.mock.invocationCallOrder.find(
			(_order, index) =>
				auditCreate.mock.calls[index]?.[0].data.eventType === "recovery_transition",
		);
		expect(executingWriteOrder).toBeLessThan(recoveryAuditOrder!);
	});

	it("does not run recovery writes while database maintenance is active", async () => {
		const updateMany = vi.fn().mockResolvedValue({ count: 0 });
		const findFirst = vi.fn().mockResolvedValue(null);
		const log = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		const scheduler = new CleanupScheduler(
			{
				$transaction: runInFixture,
				libraryCleanupApproval: {
					findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
					updateMany,
				},
				libraryCleanupConfig: { findMany: vi.fn().mockResolvedValue([]), findFirst },
			} as never,
			{} as never,
			{} as never,
			log as never,
		);
		let finishMaintenance!: () => void;
		const maintenanceBlocked = new Promise<void>((resolve) => {
			finishMaintenance = resolve;
		});
		const maintenance = withCleanupMaintenanceGuard(() => maintenanceBlocked);

		try {
			await (
				scheduler as unknown as {
					checkAndRun: () => Promise<void>;
				}
			).checkAndRun();

			expect(updateMany).not.toHaveBeenCalled();
			expect(findFirst).not.toHaveBeenCalled();
			expect(log.debug).toHaveBeenCalledWith(
				"Database maintenance owns the library-cleanup operation guard",
			);
		} finally {
			finishMaintenance();
			await maintenance;
		}
	});

	it("keeps error notification work guarded against backup restore", async () => {
		const updateMany = vi.fn().mockResolvedValue({ count: 0 });
		const findFirst = vi.fn().mockRejectedValue(new Error("config read failed"));
		const log = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
		let finishNotification!: () => void;
		const notificationBlocked = new Promise<void>((resolve) => {
			finishNotification = resolve;
		});
		const notify = vi.fn(() => notificationBlocked);
		const scheduler = new CleanupScheduler(
			{
				$transaction: runInFixture,
				libraryCleanupApproval: {
					findFirst: vi.fn().mockResolvedValue({ id: "existing" }),
					updateMany,
				},
				libraryCleanupConfig: { findMany: vi.fn().mockResolvedValue([]), findFirst },
			} as never,
			{} as never,
			{} as never,
			log as never,
			notify,
		);

		const tick = (
			scheduler as unknown as {
				checkAndRun: () => Promise<void>;
			}
		).checkAndRun();

		try {
			await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
			await expect(withCleanupMaintenanceGuard(async () => undefined)).rejects.toBeInstanceOf(
				CleanupMaintenanceConflictError,
			);
		} finally {
			finishNotification();
			await tick;
		}
	});
});
