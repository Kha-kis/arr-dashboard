import type { Prisma, PrismaClient } from "../prisma.js";

export const SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE =
	"Cleanup stopped because an interrupted episode unmonitor could not be safely attributed. No file deletion was attempted; review the episode in Sonarr before trying again.";
// A generic expiry or request-release message must never replace an
// unresolved unmonitor. Use disjoint write predicates, including for mixed batches.
export function withoutStartedEpisodeUnmonitor() {
	return {
		OR: [
			{ lastExecutionError: null },
			{ lastExecutionError: { not: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE } },
		],
	};
}

export async function transitionApprovalsPreservingUnmonitor(
	prisma: PrismaClient,
	where: Pick<
		Prisma.LibraryCleanupApprovalWhereInput,
		"id" | "config" | "status" | "executionToken" | "expiresAt"
	>,
	data: { status: "expired"; reviewedAt: Date } | { status: "pending"; executionToken: null },
	reason: string,
) {
	return prisma.$transaction(async (tx) => {
		const ordinary = await tx.libraryCleanupApproval.updateMany({
			where: { ...where, ...withoutStartedEpisodeUnmonitor() },
			data: { ...data, lastExecutionError: reason },
		});
		const held = await tx.libraryCleanupApproval.updateMany({
			where: { ...where, lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE },
			data,
		});
		return { count: ordinary.count + held.count };
	});
}

export function expirePendingCleanupApprovals(
	prisma: PrismaClient,
	now: Date,
	scope: { userId: string } | "scheduled",
) {
	return transitionApprovalsPreservingUnmonitor(
		prisma,
		{
			status: "pending",
			...(scope === "scheduled"
				? { expiresAt: { lt: now } }
				: { config: { userId: scope.userId }, expiresAt: { lte: now } }),
		},
		{ status: "expired", reviewedAt: now },
		"Approval expired before operator action.",
	);
}
