import { createHash } from "node:crypto";
import { arrEndpoint } from "../arr/item-write-lock.js";
import type { PrismaClient, ServiceInstance } from "../prisma.js";
import { LABEL_SYNC_MUTATION_UNRESOLVED_STATUSES } from "./jellyfin-mutation-state.js";

export function arrTagTarget(name: string) {
	return `tag:${createHash("sha256").update(name.trim().toLowerCase()).digest("hex")}`;
}

type DB = Pick<PrismaClient, "labelSyncMutationAttempt">;

/** Existence-only interlock on a shared physical item. Never return another
 * account's data. Normalize URLs exactly as the process-local write lock does. */
export async function arrLabelWritePending(
	db: DB,
	instance: Pick<ServiceInstance, "id" | "service" | "baseUrl">,
	targetId: string | number,
) {
	return (await arrLabelWriteConflict(db, instance, targetId)) !== null;
}

/** All aliases veto a conflicting write. Only a claim and a destination owned
 * by the authenticated caller justify a specific conflict response. */
export async function arrLabelWriteConflict(
	db: DB,
	instance: Pick<ServiceInstance, "id" | "service" | "baseUrl">,
	targetId: string | number,
	callerId?: string,
): Promise<"own" | "blocked" | null> {
	if (instance.service !== "SONARR" && instance.service !== "RADARR") return null;
	const rows = await db.labelSyncMutationAttempt.findMany({
		where: {
			provider: instance.service.toLowerCase(),
			targetItemId: String(targetId),
			status: { in: [...LABEL_SYNC_MUTATION_UNRESOLVED_STATUSES] },
		},
		select: {
			userId: true,
			destinationInstanceId: true,
			destination: { select: { baseUrl: true, userId: true } },
		},
	});
	const endpoint = arrEndpoint(instance.baseUrl);
	let blocked = false;
	for (const row of rows) {
		if (
			row.destinationInstanceId !== instance.id &&
			arrEndpoint(row.destination.baseUrl) !== endpoint
		)
			continue;
		if (callerId && row.userId === callerId && row.destination.userId === callerId) return "own";
		blocked = true;
	}
	return blocked ? "blocked" : null;
}

export async function plexLabelWritePending(
	db: DB,
	instanceId: string,
	expectedIdentity: string,
	ratingKey: string,
) {
	return (
		(await db.labelSyncMutationAttempt.count({
			where: {
				provider: "plex",
				targetItemId: ratingKey,
				status: { in: [...LABEL_SYNC_MUTATION_UNRESOLVED_STATUSES] },
				OR: [{ destinationInstanceId: instanceId }, { destination: { expectedIdentity } }],
			},
		})) !== 0
	);
}
