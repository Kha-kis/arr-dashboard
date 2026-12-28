import type { ArrClient } from "../arr/client-factory.js";
import { acquireArrItemWriteLock } from "../arr/item-write-lock.js";
import { arrLabelWritePending, arrTagTarget } from "../label-sync/label-target-fence.js";
import type { PrismaClient, ServiceInstance } from "../prisma.js";
import { AutoTagAuthorityChangedError } from "./target-authorization.js";

export { acquireArrItemWriteLock as acquireAutoTagTargetLock };

// A tag belongs to the whole destination, regardless of which item prompted it.
export async function ensureAutoTag(
	prisma: PrismaClient,
	instance: ServiceInstance,
	client: ArrClient,
	label: string,
	beforeCreate?: () => Promise<void>,
): Promise<number> {
	const key = arrTagTarget(label);
	const release = await acquireArrItemWriteLock(instance, key);
	try {
		const tags = (await client.tag.getAll()) as Array<{ id: number; label: string }>;
		const existing = tags.find((t) => t.label === label);
		if (existing) return existing.id;
		await beforeCreate?.();
		if (await arrLabelWritePending(prisma, instance, key)) throw new AutoTagAuthorityChangedError();
		// biome-ignore lint/suspicious/noExplicitAny: SDK Tag union typing requires the cast
		const created = (await (client.tag as any).create({ label })) as { id: number; label: string };
		return created.id;
	} finally {
		release();
	}
}
