import { createHash, randomUUID } from "node:crypto";
import type { LibraryItem } from "@arr/shared";
import { z } from "zod";
import { createArrServiceFingerprint } from "../arr/service-fingerprint.js";
import { triggerLabelSyncForItem } from "../label-sync/trigger-for-item.js";
import type { PrismaClient, ServiceInstance } from "../prisma.js";
import type { StagedItem } from "./library-stage.js";
import type { SyncExecutorDeps } from "./sync-executor.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = z.number().int().positive();
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const transition = z.object({
	id: z.uuid(),
	tag: id,
	present: z.boolean(),
	scope: sha,
	target: id.nullable(),
	name: sha.optional(),
	// Unresolved names keep the digests of rules valid when the change
	// was first observed. A newly added rule cannot inherit that change.
	policies: z.record(sha, sha),
	phase: z.enum(["waiting", "pending", "dispatching", "held"]),
	offered: z.array(sha).optional(),
	reservations: z.record(sha, z.string().min(1).max(512)).optional(),
});
const evidence = z.object({
	known: z.record(z.string(), sha),
	pending: z.array(transition),
});
type Evidence = z.infer<typeof evidence>;

function tagIds(values: unknown): number[] | null {
	if (!Array.isArray(values)) return null;
	const result = new Set<number>();
	for (const value of values) {
		const tag = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
		if (typeof tag !== "number" || !Number.isSafeInteger(tag) || tag <= 0) return null;
		result.add(tag);
	}
	return [...result].sort((a, b) => a - b);
}

function changes(a: number[], b: number[]) {
	const before = new Set(a),
		after = new Set(b);
	return [...a.filter((v) => !after.has(v)), ...b.filter((v) => !before.has(v))];
}
function target(item: { remoteIds?: { tmdbId?: unknown } | null; tmdbId?: unknown }) {
	const value = item.remoteIds?.tmdbId ?? item.tmdbId;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Hash configuration, never last-run counters. A new rule cannot inherit an old transition. */
export async function tagPolicy(prisma: PrismaClient, source: ServiceInstance) {
	const control = await prisma.restoreRuntimeControl.findUnique({ where: { id: 1 } });
	if (control?.phase !== "running" || !control.destinationInstallationId || control.activeRestoreId)
		return null;
	const rules = await prisma.labelSyncRule.findMany({
		where: {
			enabled: true,
			userId: source.userId,
			sourceService: source.service.toLowerCase(),
			OR: [{ sourceInstanceId: source.id }, { sourceInstanceId: null }],
		},
		select: {
			id: true,
			sourceInstanceId: true,
			sourceTagName: true,
			destService: true,
			destInstanceId: true,
			destTagName: true,
			createdAt: true,
		},
		orderBy: { id: "asc" },
	});
	const destinations = rules.length
		? await prisma.serviceInstance.findMany({
				where: { userId: source.userId, id: { in: rules.map((r) => r.destInstanceId) } },
				select: {
					id: true,
					enabled: true,
					baseUrl: true,
					identityStatus: true,
					service: true,
					encryptedApiKey: true,
					encryptionIv: true,
					encryptedHttpAuthCredentials: true,
					httpAuthEncryptionIv: true,
					connectionGeneration: true,
					identityGeneration: true,
					expectedIdentity: true,
				},
				orderBy: { id: "asc" },
			})
		: [];
	const byId = new Map(destinations.map((destination) => [destination.id, destination]));
	const grouped = new Map<string, unknown[]>();
	for (const rule of rules) {
		const key = digest(rule.sourceTagName);
		const list = grouped.get(key) ?? [];
		list.push([rule, byId.get(rule.destInstanceId)]);
		grouped.set(key, list);
	}
	return {
		scope: digest([
			control.destinationInstallationId,
			control.lastCommittedRestoreId,
			source.userId,
			createArrServiceFingerprint(source),
			source.identityGeneration,
			source.connectionGeneration,
		]),
		policies: Object.fromEntries([...grouped].map(([key, list]) => [key, digest(list)])) as Record<
			string,
			string
		>,
	};
}

export function sourceMatches(snapshot: ServiceInstance) {
	return {
		id: snapshot.id,
		userId: snapshot.userId,
		enabled: true,
		service: snapshot.service,
		connectionGeneration: snapshot.connectionGeneration,
		identityGeneration: snapshot.identityGeneration,
		baseUrl: snapshot.baseUrl,
		encryptedApiKey: snapshot.encryptedApiKey,
		encryptionIv: snapshot.encryptionIv,
		encryptedHttpAuthCredentials: snapshot.encryptedHttpAuthCredentials,
		httpAuthEncryptionIv: snapshot.httpAuthEncryptionIv,
	};
}

export function readPrior(data?: string | null) {
	if (!data) return null;
	try {
		const parsed = JSON.parse(data);
		if (!parsed || typeof parsed !== "object") return null;
		return {
			tags: tagIds(parsed.tags),
			target: target(parsed),
			source: parsed._arrDashboardSource?.serviceFingerprint as string | undefined,
			evidence:
				parsed._arrDashboardLabels === undefined
					? undefined
					: (evidence.safeParse(parsed._arrDashboardLabels).data ?? null),
		};
	} catch {
		return null;
	}
}

/**
 * The last published item is also the cursor for its label changes. Missing
 * dictionaries do not consume a change. A previously unseen mapping recovered
 * from an outage must agree twice. Renames, drift and ambiguous sends are held.
 */
export function planTags(
	item: LibraryItem,
	prior: ReturnType<typeof readPrior>,
	dictionary: ReadonlyMap<number, string>,
	policy: Awaited<ReturnType<typeof tagPolicy>>,
): { labels?: Evidence; ready: boolean } {
	const after = tagIds(item.tags);
	if (!after) throw new Error("Invalid provider tags");
	const known: Evidence["known"] = {};
	for (const n of after) {
		const name = dictionary.get(n);
		const hash = name ? digest(name) : prior?.evidence?.known[n];
		if (hash) known[n] = hash;
	}
	const pending: Evidence["pending"] = [];
	if (!prior?.tags || prior.evidence === null || !policy)
		return { labels: Object.keys(known).length ? { known, pending } : undefined, ready: false };

	const previous = new Map(prior.evidence?.pending.map((entry) => [entry.tag, entry]));
	const tmdb = target(item);
	const present = new Set(after);
	for (const tag of changes(prior.tags, after)) {
		// A change that reverted before dispatch is no longer eligible.
		// A previous send with unknown outcome stays protected by its
		// durable destination claim independently of this cache cursor.
		if (previous.has(tag)) {
			previous.delete(tag);
			continue;
		}
		previous.set(tag, {
			id: randomUUID(),
			tag,
			present: present.has(tag),
			scope: policy.scope,
			target: tmdb,
			policies: policy.policies,
			name: prior.evidence?.known[tag],
			phase: prior.target !== null && prior.target !== tmdb ? "held" : "pending",
		});
	}
	for (const entry of previous.values()) {
		const name = dictionary.get(entry.tag);
		const hash = name ? digest(name) : undefined;
		if (
			entry.scope !== policy.scope ||
			entry.target !== tmdb ||
			entry.present !== present.has(entry.tag) ||
			(hash &&
				((entry.name && entry.name !== hash) || entry.policies[hash] !== policy.policies[hash]))
		) {
			entry.phase = "held";
		} else if (entry.phase !== "held") {
			const unresolved = prior.evidence?.pending.some((p) => p.id === entry.id) && !entry.name;
			entry.phase = hash && !unresolved ? "pending" : "waiting";
			if (hash) {
				entry.name = hash;
				const matching = entry.policies[hash];
				entry.policies = matching ? { [hash]: matching } : {};
			}
		}
		pending.push(entry);
	}
	return {
		labels: Object.keys(known).length || pending.length ? { known, pending } : undefined,
		ready: pending.some((entry) => entry.phase === "pending"),
	};
}

/** Claim exactly one tag at a time. Never replay an ambiguous provider call. */
export async function dispatchTags(
	deps: SyncExecutorDeps,
	source: ServiceInstance,
	row: StagedItem & { formerId: string },
	dictionary: ReadonlyMap<number, string>,
	cachedAt: Date,
) {
	if (!row.formerId || (row.itemType !== "series" && row.itemType !== "movie")) return 0;
	const record = JSON.parse(row.data);
	const labels = evidence.parse(record._arrDashboardLabels);
	const where = {
		id: row.formerId,
		instanceId: source.id,
		arrItemId: row.arrItemId,
		itemType: row.itemType,
		cachedAt,
		instance: { is: sourceMatches(source) },
	};
	const { prisma, arrClientFactory, encryptor, log } = deps;
	let expected = digest(readPrior(row.data));
	let fired = 0;
	// Monitoring and season edits are independent of a tag change. Compare
	// the tag cursor and its source, then patch the latest JSON using a CAS.
	// Never write a stale monitoring result back into the row.
	const match = async () => {
		const latest = await prisma.libraryCache.findFirst({ where, select: { data: true } });
		if (!latest || digest(readPrior(latest.data)) !== expected) return null;
		return latest;
	};
	const save = async (reserving = false) => {
		for (let attempt = 0; attempt < 2; attempt++) {
			const latest = await match();
			if (!latest) return false;
			const next = JSON.stringify({ ...JSON.parse(latest.data), _arrDashboardLabels: labels });
			const updated = await prisma.libraryCache
				.updateMany({
					where: { ...where, data: latest.data },
					data: { data: next },
				})
				.catch(async (error: unknown) => {
					if (reserving) {
						// Reconcile only our exact cursor on the same source and
						// publication. This read never grants transport. A changed
						// or unreadable cursor still fails the next CAS.
						const stored = await prisma.libraryCache.findFirst({ where, select: { data: true } });
						const desired = digest(readPrior(next));
						if (stored && digest(readPrior(stored.data)) === desired) expected = desired;
					}
					throw error;
				});
			if (updated.count === 1) {
				expected = digest(readPrior(next));
				return true;
			}
		}
		return false;
	};
	for (const entry of [...labels.pending]) {
		if (entry.phase !== "pending") continue;
		const tagName = dictionary.get(entry.tag);
		if (!tagName || digest(tagName) !== entry.name) continue;
		const key = entry.name;
		const eligible = async () => {
			const current = await tagPolicy(prisma, source);
			return (
				current?.scope === entry.scope &&
				current.policies[key] === entry.policies[key] &&
				!!(await match())
			);
		};
		// A process may stop after this local save but before handing off.
		// Only the destination ledger can say whether transport started.
		// A fresh scan may reconcile this phase through that guarded path.
		let retryRead = false;
		entry.phase = "dispatching";
		if (!(await save())) return fired;
		try {
			if (!(await eligible())) {
				entry.phase = "held";
				if (!(await save())) return fired;
				continue;
			}
			const result = await triggerLabelSyncForItem({
				userId: source.userId,
				sourceInstanceId: source.id,
				sourceService: source.service,
				arrItemId: row.arrItemId,
				itemType: row.itemType,
				tmdbId: entry.target ?? undefined,
				tagName,
				prisma,
				arrClientFactory,
				encryptor,
				log,
				eligible,
				delivery: {
					// Keep only the local attempt id under a per-transition
					// digest in the private cursor. Never copy worker tokens.
					reserve: async (ruleId, targetItemId, onRetired, attemptId) => {
						const key = digest([entry.id, ruleId, targetItemId]);
						if (entry.offered?.includes(key)) {
							// A worker may have stopped after saving this reservation. Match
							// its exact zero-send retirement. Never infer this from a missing
							// claim, a different command, or current provider state.
							const receipt = entry.reservations?.[key];
							if (!attemptId || !receipt) return false;
							const retired = await prisma.labelSyncMutationAttempt.findFirst({
								where: {
									id: receipt,
									userId: source.userId,
									ruleId,
									targetItemId,
									status: { in: ["failed", "blocked"] },
									sendAttemptCount: 0,
									requestStartedAt: null,
									completedAt: { not: null },
									claimToken: null,
									activeOperationKey: null,
									restoreEvidence: null,
								},
								select: { id: true },
							});
							if (!retired) return false;
						}
						if (!(await eligible())) return false;
						entry.offered = [...new Set([...(entry.offered ?? []), key])];
						if (attemptId) {
							entry.reservations ??= {};
							entry.reservations[key] = attemptId;
						}
						onRetired(() => {
							entry.offered = entry.offered?.filter((value) => value !== key);
							if (entry.reservations) delete entry.reservations[key];
						});
						if (!(await save(true))) throw new Error("Library change reservation interrupted");
						return true;
					},
					readFailed: () => {
						retryRead = true;
					},
				},
			});
			if (result.rulesFired > 0) fired++;
			if (
				result.totals.failures === 0 &&
				result.results.every((r) => r.outcome.status === "success")
			) {
				labels.pending = labels.pending.filter((p) => p.id !== entry.id);
				if (!(await save())) return fired;
				continue;
			}
		} catch {
			// Keep this claim, but leave other tag names independently eligible.
		}
		// A read failure may resume after the next full publication only if
		// no claim was made or it was retired before transport. Previously
		// offered targets remain spent.
		entry.phase = retryRead ? "pending" : "held";
		if (!(await save())) return fired;
		log.warn(
			{ instanceId: source.id, arrItemId: row.arrItemId, transition: entry.id },
			retryRead ? "Label change pending a fresh read" : "Label change held for reconciliation",
		);
	}
	return fired;
}
