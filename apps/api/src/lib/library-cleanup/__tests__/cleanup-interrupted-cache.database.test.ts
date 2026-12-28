import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import {
	claimProviderCacheRefreshAttempt,
	finishProviderCacheRefreshAttemptFailure,
} from "../../services/provider-cache-status.js";
import { createProviderPublicationAuthority } from "../../services/provider-identity-guard.js";
import { acquireIndependentCleanupOperationGuard } from "../cleanup-maintenance-gate.js";
import {
	acquireCleanupRunLease,
	CLEANUP_RUN_LEASE_MS,
	recoverExpiredCleanupRunLeases,
	releaseCleanupRunLease,
	renewCleanupRunLease,
} from "../cleanup-run-lease.js";
import { CleanupScheduler } from "../cleanup-scheduler.js";

const schema = new SqliteSchemaFixture();
beforeAll(() => schema.initialize(), 60_000);
afterAll(() => schema.dispose());

it.each(["expired", "active", "renewed", "outstanding"] as const)(
	"reconciles cleanup lease state %s before provider refresh even when cleanup is disabled",
	async (state) => {
		const dir = mkdtempSync(join(tmpdir(), "interrupted-cleanup-cache-"));
		const db = join(dir, "config.db");
		schema.copyTo(db);
		let prisma = createTestPrismaClient(db);
		try {
			const userId = "owner";
			await prisma.user.create({ data: { id: userId, username: "synthetic-owner" } });
			const instance = await prisma.serviceInstance.create({
				data: {
					id: "jellyfin",
					userId,
					service: "JELLYFIN",
					label: "Library",
					baseUrl: "http://jellyfin.invalid",
					encryptedApiKey: "test-only",
					encryptionIv: "test",
					connectionGeneration: 1,
					identityGeneration: 1,
					expectedIdentity: "fixture",
					identityStatus: "VERIFIED",
				},
			});
			const authority = createProviderPublicationAuthority(instance);
			const { id } = await prisma.libraryCleanupConfig.create({
				data: { userId, enabled: false, dryRunMode: true, requireApproval: true },
			});
			const expiredAt = new Date(Date.now() - CLEANUP_RUN_LEASE_MS - 60_000);
			const token = await acquireCleanupRunLease(
				prisma,
				userId,
				id,
				state === "active" ? new Date() : expiredAt,
			);
			if (!token) throw new Error("Missing fixture lease");
			await prisma.$disconnect();
			prisma = createTestPrismaClient(db);
			if (state === "renewed")
				expect(await renewCleanupRunLease(prisma, userId, id, token)).toBe(true);
			const claim = () => claimProviderCacheRefreshAttempt(prisma, "jellyfin", authority);
			expect((await claim()).status).toBe("superseded");
			const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
			const scheduler = new CleanupScheduler(prisma, {} as never, {} as never, log as never);
			// Execute one recovery check. Never start the interval or provide upstream clients.
			const tick = () =>
				(scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
			if (state === "outstanding") {
				for (const [index, status] of ["executing", "retry_executing", "pending"].entries()) {
					await prisma.libraryCleanupApproval.create({
						data: {
							configId: id,
							sizeOnDisk: 1n,
							status,
							executionToken: status === "pending" ? null : "original",
							reviewedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
							expiresAt: new Date(Date.now() + (status === "pending" ? -60000 : 60000)),
							instanceId: instance.id,
							arrItemId: 100 + index,
							itemType: "series",
							title: "Show",
							matchedRuleId: "rule",
							matchedRuleName: "Example",
							reason: "Observed",
						},
					});
				}
			}
			const finish =
				state === "outstanding" ? acquireIndependentCleanupOperationGuard() : undefined;
			try {
				await tick();
			} finally {
				finish?.();
			}
			expect(log.error).not.toHaveBeenCalled();
			expect(log.warn).not.toHaveBeenCalled();
			const current = await prisma.libraryCleanupConfig.findUniqueOrThrow({ where: { id } });
			expect(current.enabled).toBe(false);
			const refreshed = await claim();
			if (state === "expired") {
				expect(refreshed.status).toBe("acquired");
				expect(current).toMatchObject({ runClaimToken: null, runClaimedAt: null });
				expect(await renewCleanupRunLease(prisma, userId, id, token)).toBe(false);
				expect(await releaseCleanupRunLease(prisma, userId, id, token)).toBe(false);
				if (refreshed.status === "acquired") {
					expect(
						await finishProviderCacheRefreshAttemptFailure(
							prisma,
							"jellyfin",
							"provider-unavailable",
							authority,
							refreshed.attempt,
							{ warn: vi.fn() },
						),
					).toBe("recorded");
				}
			} else {
				expect(current.runClaimToken).toBe(token);
				expect(refreshed.status).toBe("superseded");
				if (state === "outstanding") {
					const ownership = () =>
						prisma.libraryCleanupApproval.findMany({
							where: { configId: id },
							select: { status: true, executionToken: true },
							orderBy: { arrItemId: "asc" },
						});
					expect(await ownership()).toEqual([
						{ status: "executing", executionToken: "original" },
						{ status: "retry_executing", executionToken: "original" },
						{ status: "expired", executionToken: null },
					]);
					await tick();
					expect(await ownership()).toEqual([
						{ status: "pending", executionToken: null },
						{ status: "retry_pending", executionToken: null },
						{ status: "expired", executionToken: null },
					]);
					expect(
						(await prisma.libraryCleanupConfig.findUniqueOrThrow({ where: { id } })).runClaimToken,
					).toBeNull();
				} else {
					expect(await releaseCleanupRunLease(prisma, userId, id, token)).toBe(true);
				}
			}
		} finally {
			await prisma.$disconnect();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30_000,
);

it("never clears a renewed, replaced, undated or exactly-at-expiry claim", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-lease-race-"));
	const db = join(dir, "config.db");
	schema.copyTo(db);
	const prisma = createTestPrismaClient(db);
	const peer = createTestPrismaClient(db);
	try {
		const now = new Date("2026-08-06T02:00:00Z");
		const boundary = new Date(now.getTime() - CLEANUP_RUN_LEASE_MS);
		const expired = new Date(boundary.getTime() - 1);
		for (const id of ["renewed", "replaced", "boundary", "unknown", "expired"]) {
			await prisma.user.create({ data: { id, username: id } });
			await prisma.libraryCleanupConfig.create({
				data: {
					id,
					userId: id,
					runClaimToken: "original",
					runClaimedAt: id === "unknown" ? null : id === "boundary" ? boundary : expired,
				},
			});
		}
		let observed = 0;
		const racing = prisma.$extends({
			query: {
				libraryCleanupConfig: {
					async findMany({ args, query }) {
						const rows = await query(args);
						observed++;
						expect(rows.map((row) => row.id).sort()).toEqual(["expired", "renewed", "replaced"]);
						expect(await renewCleanupRunLease(peer, "renewed", "renewed", "original", now)).toBe(
							true,
						);
						// Keep the timestamp identical to isolate the token comparison.
						await peer.libraryCleanupConfig.update({
							where: { id: "replaced" },
							data: { runClaimToken: "successor" },
						});
						return rows;
					},
				},
			},
		});
		expect(await recoverExpiredCleanupRunLeases(racing as unknown as typeof prisma, now)).toBe(1);
		expect(observed).toBe(1);
		expect(
			await peer.libraryCleanupConfig.findMany({
				select: { id: true, runClaimToken: true, runClaimedAt: true },
				orderBy: { id: "asc" },
			}),
		).toEqual([
			{ id: "boundary", runClaimToken: "original", runClaimedAt: boundary },
			{ id: "expired", runClaimToken: null, runClaimedAt: null },
			{ id: "renewed", runClaimToken: "original", runClaimedAt: now },
			{ id: "replaced", runClaimToken: "successor", runClaimedAt: expired },
			{ id: "unknown", runClaimToken: "original", runClaimedAt: null },
		]);
	} finally {
		await peer.$disconnect();
		await prisma.$disconnect();
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it("does not take an overdue claim acquired after an unclaimed scheduler read", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cleanup-claim-race-"));
	const db = join(dir, "config.db");
	schema.copyTo(db);
	const prisma = createTestPrismaClient(db);
	const peer = createTestPrismaClient(db);
	const release = acquireIndependentCleanupOperationGuard();
	try {
		const now = new Date();
		const due = new Date(now.getTime() - 10_000);
		for (const id of ["held", "due"]) {
			await prisma.user.create({ data: { id, username: id } });
			await prisma.libraryCleanupConfig.create({
				data: {
					id,
					userId: id,
					enabled: id === "due",
					dryRunMode: false,
					nextRunAt: due,
					...(id === "held" ? { runClaimToken: "paused", runClaimedAt: new Date(0) } : {}),
				},
			});
		}
		// Keep a different operation alive throughout the real scheduler tick.
		// A competing process claims the selected target immediately before the
		// scheduler's update, then both processes pause past the heartbeat bound.
		let pauses = 0;
		const racing = prisma.$extends({
			query: {
				libraryCleanupConfig: {
					async findUnique({ args, query }) {
						const row = await query(args);
						if (!pauses && args.where.userId === "due") {
							pauses++;
							expect(await acquireCleanupRunLease(peer, "due", "due", now, "competitor")).toBe(
								"competitor",
							);
							await peer.libraryCleanupApproval.create({
								data: {
									id: "claimed",
									configId: "due",
									sizeOnDisk: 1n,
									status: "executing",
									executionToken: "sender",
									reviewedAt: now,
									expiresAt: due,
									instanceId: "stub",
									arrItemId: 1,
									itemType: "series",
									title: "Series",
									matchedRuleId: "rule",
									matchedRuleName: "Example",
									reason: "Observed",
								},
							});
							vi.useFakeTimers({ toFake: ["Date"] });
							vi.setSystemTime(new Date(now.getTime() + CLEANUP_RUN_LEASE_MS + 1));
						}
						return row;
					},
				},
			},
		});
		const createAnyClient = vi.fn();
		const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
		const scheduler = new CleanupScheduler(
			racing as unknown as typeof prisma,
			{ createAnyClient } as never,
			{} as never,
			log as never,
		);
		await (scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
		expect(pauses).toBe(1);
		expect(
			await peer.libraryCleanupConfig.findUniqueOrThrow({ where: { id: "due" } }),
		).toMatchObject({
			runClaimToken: "competitor",
			runClaimedAt: now,
			nextRunAt: due,
			lastRunAt: null,
		});
		expect(
			await peer.libraryCleanupApproval.findUniqueOrThrow({ where: { id: "claimed" } }),
		).toMatchObject({ status: "executing", executionToken: "sender" });
		expect(createAnyClient).not.toHaveBeenCalled();
		expect(log.error).not.toHaveBeenCalled();
		expect(log.debug).toHaveBeenCalledWith(
			"Another app process owns the library-cleanup run lease",
		);
	} finally {
		vi.useRealTimers();
		release();
		await peer.$disconnect();
		await prisma.$disconnect();
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);

it.each(["new claimant", "changed schedule"] as const)(
	"settles the unclaimed due slot before releasing to a %s",
	async (change) => {
		const dir = mkdtempSync(join(tmpdir(), "cleanup-completed-race-"));
		const db = join(dir, "config.db");
		schema.copyTo(db);
		const prisma = createTestPrismaClient(db);
		const peer = createTestPrismaClient(db);
		const release = acquireIndependentCleanupOperationGuard();
		try {
			const due = new Date(0),
				edited = new Date("2099-01-01T00:00:00Z");
			for (const id of ["held", "due"]) {
				await prisma.user.create({ data: { id, username: id } });
				await prisma.libraryCleanupConfig.create({
					data: {
						id,
						userId: id,
						enabled: id === "due",
						dryRunMode: false,
						nextRunAt: due,
						...(id === "held" ? { runClaimToken: "paused", runClaimedAt: due } : {}),
					},
				});
			}
			let changed = false;
			let atRelease: Date | null | undefined;
			const racing = prisma.$extends({
				query: {
					libraryCleanupConfig: {
						async findUnique({ args, query }) {
							const row = await query(args);
							if (
								change === "changed schedule" &&
								args.where.userId === "due" &&
								row?.runClaimToken &&
								!changed
							) {
								await peer.libraryCleanupConfig.update({
									where: { id: "due" },
									data: { nextRunAt: edited },
								});
								changed = true;
							}
							return row;
						},
						async update({ args, query }) {
							const row = await query(args);
							if (args.where.id === "due" && args.data.runClaimToken === null) {
								atRelease = (
									await peer.libraryCleanupConfig.findUniqueOrThrow({ where: { id: "due" } })
								).nextRunAt;
								if (change === "new claimant") {
									changed =
										(await acquireCleanupRunLease(peer, "due", "due", new Date(), "new-owner")) ===
										"new-owner";
								}
							}
							return row;
						},
					},
				},
			});
			const log = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() };
			const notify = vi.fn();
			const scheduler = new CleanupScheduler(
				racing as unknown as typeof prisma,
				{} as never,
				{} as never,
				log as never,
				notify,
			);
			const tick = () =>
				(scheduler as unknown as { checkAndRun: () => Promise<void> }).checkAndRun();
			await tick();
			expect(changed).toBe(true);
			const result = await peer.libraryCleanupConfig.findUniqueOrThrow({ where: { id: "due" } });
			if (change === "new claimant") {
				expect(result.runClaimToken).toBe("new-owner");
				expect(atRelease?.getTime()).toBeGreaterThan(Date.now());
				expect(await releaseCleanupRunLease(peer, "due", "due", "new-owner")).toBe(true);
			} else expect(result.nextRunAt).toEqual(edited);
			expect(result.nextRunAt).toEqual(atRelease);
			expect(log.error).not.toHaveBeenCalled();
			expect(notify).not.toHaveBeenCalled();
			expect(log.info).toHaveBeenCalledWith(
				expect.anything(),
				"Scheduled library cleanup completed",
			);
			await tick();
			expect(
				log.info.mock.calls.filter(([, msg]) => msg === "Running scheduled library cleanup"),
			).toHaveLength(1);
		} finally {
			release();
			await peer.$disconnect();
			await prisma.$disconnect();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30000,
);
