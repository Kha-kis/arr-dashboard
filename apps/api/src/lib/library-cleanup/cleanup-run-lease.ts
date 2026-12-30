import { randomUUID } from "node:crypto";
import { Prisma } from "../prisma.js";
import { withExclusiveCleanupOperationGuard } from "./cleanup-maintenance-gate.js";
import type { CleanupExecutorDeps } from "./types.js";

export const CLEANUP_RUN_LEASE_MS = 2 * 60 * 60 * 1000;
const CLEANUP_RUN_HEARTBEAT_MS = 60 * 1000;

export class CleanupRunAlreadyInProgressError extends Error {
	constructor() {
		super("A cleanup operation is already in progress");
		this.name = "CleanupRunAlreadyInProgressError";
	}
}

export class CleanupRunLeaseLostError extends Error {
	constructor() {
		super("The cleanup run lost its database execution lease");
		this.name = "CleanupRunLeaseLostError";
	}
}

async function updateCleanupRunClaim(
	prisma: Pick<CleanupExecutorDeps["prisma"], "libraryCleanupConfig">,
	where: Prisma.LibraryCleanupConfigWhereUniqueInput,
	data: Prisma.LibraryCleanupConfigUpdateInput,
): Promise<boolean> {
	try {
		// Keep the full guard on a scalar update so SQLite needs no deferred
		// transaction with an earlier read snapshot.
		await prisma.libraryCleanupConfig.update({ where, data, select: { id: true } });
		return true;
	} catch (error) {
		if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025")
			return false;
		throw error;
	}
}

export async function acquireCleanupRunLease(
	prisma: CleanupExecutorDeps["prisma"],
	userId: string,
	configId: string,
	now: Date = new Date(),
	runClaimToken: string = randomUUID(),
	unclaimedDueAt?: Date,
): Promise<string | null> {
	const claimed = await updateCleanupRunClaim(
		prisma,
		// The scheduler may have read this row before a different owner paused.
		// When exclusive recovery was refused, guard the write itself, even if
		// that intervening owner's heartbeat is already overdue.
		unclaimedDueAt
			? { id: configId, userId, enabled: true, nextRunAt: unclaimedDueAt, runClaimToken: null }
			: {
					id: configId,
					userId,
					OR: [
						{ runClaimToken: null },
						{ runClaimedAt: null },
						{ runClaimedAt: { lt: new Date(now.getTime() - CLEANUP_RUN_LEASE_MS) } },
					],
				},
		{ runClaimToken, runClaimedAt: now },
	);
	return claimed ? runClaimToken : null;
}

// A settings change can supersede the due time after successful work. A
// missed comparison preserves the newer schedule and the actual run result.
export function completeUnclaimedSchedule(
	prisma: CleanupExecutorDeps["prisma"],
	slot: { id: string; userId: string; dueAt: Date; runClaimToken: string | null },
	data: { lastRunAt: Date; nextRunAt: Date },
): Promise<boolean> {
	const { id, userId, dueAt, runClaimToken } = slot;
	return updateCleanupRunClaim(prisma, { id, userId, nextRunAt: dueAt, runClaimToken }, data);
}

/**
 * A disabled configuration may never get another cleanup run to take over
 * an expired lease. Provider publishers still require the token to be absent.
 * Use the same expiry as acquisition, then compare both the token and the
 * observed heartbeat so a concurrent renewal or replacement wins.
 */
export async function recoverExpiredCleanupRunLeases(
	prisma: CleanupExecutorDeps["prisma"],
	now: Date,
): Promise<number> {
	const threshold = new Date(now.getTime() - CLEANUP_RUN_LEASE_MS);
	const expired = await prisma.libraryCleanupConfig.findMany({
		where: { runClaimToken: { not: null }, runClaimedAt: { lt: threshold } },
		select: { id: true, userId: true, runClaimToken: true, runClaimedAt: true },
	});
	if (!expired.length) return 0;
	// An overdue heartbeat can belong to a paused process that has not
	// settled its provider request. On conflict the scheduler must leave
	// claimed configurations and their in-flight approvals alone.
	return withExclusiveCleanupOperationGuard(async () => {
		let released = 0;
		for (const { id, userId, runClaimToken, runClaimedAt } of expired) {
			if (!runClaimToken || !runClaimedAt || !(runClaimedAt < threshold)) continue;
			const matched = await updateCleanupRunClaim(
				prisma,
				{ id, userId, runClaimToken, runClaimedAt },
				{ runClaimToken: null, runClaimedAt: null },
			);
			if (matched) released++;
		}
		return released;
	});
}

export async function releaseCleanupRunLease(
	prisma: CleanupExecutorDeps["prisma"],
	userId: string,
	configId: string,
	runClaimToken: string,
): Promise<boolean> {
	return updateCleanupRunClaim(
		prisma,
		{ id: configId, userId, runClaimToken },
		{ runClaimToken: null, runClaimedAt: null },
	);
}

interface CleanupExecutionClaim {
	id: string;
	status: "executing" | "retry_executing";
	executionToken: string;
}

export async function renewCleanupRunLease(
	prisma: Pick<CleanupExecutorDeps["prisma"], "libraryCleanupConfig">,
	userId: string,
	configId: string,
	runClaimToken: string,
	now: Date = new Date(),
	claim?: CleanupExecutionClaim,
): Promise<boolean> {
	return updateCleanupRunClaim(
		prisma,
		{ id: configId, userId, runClaimToken, ...(claim ? { approvals: { some: claim } } : {}) },
		{ runClaimedAt: now },
	);
}

export interface CleanupRunLease {
	/** Internal token used to coordinate provider publication with this exact run. */
	claimToken: string;
	assertOwnership: (claim?: CleanupExecutionClaim) => Promise<void>;
	release: () => Promise<void>;
}

export async function startCleanupRunLease(
	deps: Pick<CleanupExecutorDeps, "prisma" | "log" | "unclaimedSchedule">,
	userId: string,
	configId: string,
): Promise<CleanupRunLease> {
	const { prisma, log } = deps;
	const runClaimToken = await acquireCleanupRunLease(
		prisma,
		userId,
		configId,
		new Date(),
		randomUUID(),
		deps.unclaimedSchedule?.dueAt,
	);
	if (!runClaimToken) throw new CleanupRunAlreadyInProgressError();

	let runLeaseLost = false;
	const assertOwnership = async (claim?: CleanupExecutionClaim) => {
		if (runLeaseLost) throw new CleanupRunLeaseLostError();
		try {
			if (
				!(await renewCleanupRunLease(prisma, userId, configId, runClaimToken, new Date(), claim))
			) {
				runLeaseLost = true;
				throw new CleanupRunLeaseLostError();
			}
		} catch (error) {
			runLeaseLost = true;
			if (error instanceof CleanupRunLeaseLostError) throw error;
			log.error({ err: error, configId }, "Library cleanup could not renew its database run lease");
			throw new CleanupRunLeaseLostError();
		}
	};
	const heartbeat = setInterval(() => {
		assertOwnership().catch((error) => {
			log.error(
				{ err: error, configId },
				"Library cleanup database run lease heartbeat failed; mutations will stop",
			);
		});
	}, CLEANUP_RUN_HEARTBEAT_MS);
	heartbeat.unref();

	return {
		claimToken: runClaimToken,
		assertOwnership,
		release: async () => {
			clearInterval(heartbeat);
			await releaseCleanupRunLease(prisma, userId, configId, runClaimToken)
				.then((released) => {
					if (!released) {
						log.warn(
							{ configId },
							"Library cleanup finished after its database run lease ownership changed",
						);
					}
				})
				.catch((error) => {
					log.error(
						{ err: error, configId },
						"Library cleanup finished but its database run lease could not be released",
					);
				});
		},
	};
}
