import type { Encryptor } from "../auth/encryption.js";
import { Prisma, type PrismaClient } from "../prisma.js";
import { huntQuietWindowEndMs } from "./hunt-anchored-window.js";
import { validHuntControlLayout } from "./hunt-control-layout.js";
import {
	type AdditionalHunt,
	readSavedSonarrConnection,
	readSonarrMissingConnection,
} from "./hunt-sonarr-witness.js";

type Database = Pick<PrismaClient, "$transaction">;
type EnrollmentInput = Readonly<{
	scope?: AdditionalHunt;
	encryptor?: Pick<Encryptor, "decrypt">;
	destination: string;
	ownerId: string;
	instanceId: string;
	connectionWitness: string;
}>;

export type SonarrMissingAllowance =
	| Readonly<{
			kind: "active";
			controlId?: number;
			protocolVersion?: 4;
			incarnation: string;
			authorityEpoch: bigint;
			budgetResetAtMs: bigint;
			reservedReads: number;
			reservedOffers: number;
	  }>
	| Readonly<{
			kind: "held";
			reason: string;
			nextEligibleAt?: string;
	  }>;

const HOUR_MS = 60n * 60n * 1000n;
const MAX_DATE_MS = 8_640_000_000_000_000n;
const MAX_AUTHORITY_EPOCH = 9_223_372_036_854_775_807n;

const controlSelection = {
	id: true,
	protocolVersion: true,
	incarnation: true,
	state: true,
	authorityEpoch: true,
	boundInstanceId: true,
	boundConnectionWitness: true,
	lastRestoreId: true,
	budgetResetAtMs: true,
	reservedReads: true,
	reservedOffers: true,
} as const satisfies Prisma.HuntDispatchControlSelect;

type Control = Prisma.HuntDispatchControlGetPayload<{ select: typeof controlSelection }>;
type QuietWitness = Readonly<{ wallStartedAtMs: bigint; monotonicStartedAtMs: number }>;

// This evidence is intentionally process-local. A restart loses it and forces
// a new full quiet observation before any bootstrap can become active.
const quietWitnesses = new Map<string, QuietWitness>();

function held(reason: string, nextEligibleAt?: bigint): SonarrMissingAllowance {
	if (nextEligibleAt === undefined || nextEligibleAt <= 0n || nextEligibleAt > MAX_DATE_MS) {
		return { kind: "held", reason };
	}
	return { kind: "held", reason, nextEligibleAt: new Date(Number(nextEligibleAt)).toISOString() };
}

function validCounter(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

export function validReset(value: bigint | null): value is bigint {
	return typeof value === "bigint" && value > 0n && value <= MAX_DATE_MS;
}

export function validControl(row: Control): boolean {
	return (
		(row.state === "ACTIVE" || row.state === "HELD") &&
		row.authorityEpoch >= 0n &&
		row.authorityEpoch < MAX_AUTHORITY_EPOCH &&
		validCounter(row.reservedReads) &&
		validCounter(row.reservedOffers)
	);
}

export const SONARR_INITIAL_SELECTION_HOLD =
	"Hunting could not verify separate saved connections. Check for aliases or changed connections.";

type Ledger = Pick<Prisma.TransactionClient, "huntDispatchControl">;

export async function readSonarrControls(client: Ledger, input: EnrollmentInput) {
	const rows = await client.huntDispatchControl.findMany({
		orderBy: { id: "asc" },
		select: controlSelection,
	});
	const root = rows[0];
	if (!validHuntControlLayout(rows) || !rows.every(validControl))
		return { reason: "Hunting authority history requires review." } as const;
	if (root && root.lastRestoreId !== null)
		return {
			reason: "Hunting is held after Restore and requires recovery review.",
		} as const;
	if (root && root.incarnation !== input.destination)
		return { reason: "Hunting destination authority requires review." } as const;
	const row = rows.find((current) => current.boundInstanceId === input.instanceId);
	if (row && row.boundConnectionWitness !== input.connectionWitness)
		return { reason: "Hunting connection retarget requires review." } as const;
	if (
		!row &&
		root &&
		(root.protocolVersion === 1 || !root.boundInstanceId || !root.boundConnectionWitness)
	)
		return { reason: "Hunting is bound to a different saved connection." } as const;
	return { rows, row } as const;
}

// Reject known endpoint and API-key aliases, including independently encrypted
// keys and different HTTP-auth wrappers. Neither inequality proves two servers:
// overlapping commands must still contend in the shared Sonarr claim domain.
export async function distinctSonarrEnrollment(
	client: Pick<Prisma.TransactionClient, "serviceInstance" | "huntConfig">,
	input: EnrollmentInput,
	rows: readonly Control[],
): Promise<boolean> {
	const provider = input.scope?.provider ?? "SONARR";
	const mixed = !!input.scope || rows[0]?.protocolVersion === 4;
	const saved = await client.serviceInstance.findMany({
		where: { service: mixed ? { in: ["SONARR", "RADARR"] } : "SONARR" },
		select: { id: true, service: true },
	});
	const ids = new Set(saved.map(({ id }) => id));
	if (
		!ids.has(input.instanceId) ||
		rows.some((row) => !row.boundInstanceId || !ids.has(row.boundInstanceId))
	)
		return false;
	if (ids.size === 1 && !mixed) return true;
	if (!input.encryptor) return false;
	const endpoints = new Set<string>();
	const keys = new Set<string>();
	for (const { id, service } of saved) {
		// A service of another kind cannot spend this allowance. Keep its
		// existing slot intact without treating it as another local identity.
		if (mixed && service !== provider) {
			if (id === input.instanceId) return false;
			const prior = rows.find((row) => row.boundInstanceId === id);
			if (prior && prior.protocolVersion !== 4) {
				// Pre-v4 slots can only belong to Sonarr. Verify the old binding
				// before promoting it on behalf of a movie connection.
				const original = await readSavedSonarrConnection(client, input.ownerId, id);
				if (original?.connectionWitness !== prior.boundConnectionWitness) return false;
			}
			continue;
		}
		const connection = await readSavedSonarrConnection(client, input.ownerId, id, provider);
		if (!connection || (id === input.instanceId && !connection.instance.enabled)) return false;
		const previous = rows.find((row) => row.boundInstanceId === id);
		if (previous && previous.boundConnectionWitness !== connection.connectionWitness) return false;
		const { baseUrl, encryptedApiKey, encryptionIv } = connection.instance;
		try {
			const url = new URL(baseUrl);
			url.pathname = url.pathname.replace(/\/+$/, "") || "/";
			const key = input.encryptor
				.decrypt({ value: encryptedApiKey, iv: encryptionIv })
				.trim()
				.toLowerCase();
			if (!key || endpoints.has(url.href) || keys.has(key)) return false;
			endpoints.add(url.href);
			keys.add(key);
		} catch {
			return false;
		}
	}
	return true;
}

function witnessKey(row: Control): string {
	return JSON.stringify([
		row.id,
		row.incarnation,
		row.authorityEpoch.toString(),
		row.boundInstanceId,
		row.boundConnectionWitness,
	]);
}

function startQuietWitness(key: string) {
	quietWitnesses.set(key, {
		wallStartedAtMs: BigInt(Date.now()),
		monotonicStartedAtMs: performance.now(),
	});
}

/** Only a committed, newly fenced binding may begin a recovery quiet window. */
export function observeRecoveredSonarrHold(row: Control) {
	startQuietWitness(witnessKey(row));
}

function active(row: Control): SonarrMissingAllowance {
	if (row.budgetResetAtMs === null)
		return { kind: "held", reason: "Hunting allowance has no anchored reset" };
	return {
		kind: "active" as const,
		...(row.protocolVersion >= 3 ? { controlId: row.id } : {}),
		...(row.protocolVersion === 4 ? { protocolVersion: 4 as const } : {}),
		incarnation: row.incarnation,
		authorityEpoch: row.authorityEpoch,
		budgetResetAtMs: row.budgetResetAtMs,
		reservedReads: row.reservedReads,
		reservedOffers: row.reservedOffers,
	};
}

function quietElapsed(
	key: string,
	resetAtMs: bigint,
	nowMs: number,
	monotonicNow: number,
): boolean {
	const persistedEnd = resetAtMs;
	if (nowMs < 0 || !Number.isSafeInteger(nowMs) || !Number.isFinite(monotonicNow)) return false;
	let witness = quietWitnesses.get(key);
	if (!witness) {
		witness = { wallStartedAtMs: BigInt(nowMs), monotonicStartedAtMs: monotonicNow };
		quietWitnesses.set(key, witness);
		return false;
	}
	const elapsedMonotonicMs = monotonicNow - witness.monotonicStartedAtMs;
	const elapsedWallMs = BigInt(nowMs) - witness.wallStartedAtMs;
	return (
		elapsedMonotonicMs >= Number(HOUR_MS) &&
		elapsedWallMs >= HOUR_MS &&
		BigInt(nowMs) >= persistedEnd
	);
}

export function newQuietEnd(nowMs: bigint, oldResetAtMs: bigint | null): bigint {
	const candidate = huntQuietWindowEndMs(nowMs);
	return oldResetAtMs !== null && oldResetAtMs > candidate ? oldResetAtMs : candidate;
}

function whereExact(row: Control) {
	return { ...row } satisfies Prisma.HuntDispatchControlWhereInput;
}

async function hasClaims(tx: Prisma.TransactionClient): Promise<boolean> {
	const rows = await tx.huntDispatchClaim.findMany({
		select: { operationId: true },
		take: 1,
	});
	return (
		rows.length > 0 ||
		(await tx.huntMovieDispatchClaim.findMany({ select: { operationId: true }, take: 1 })).length >
			0
	);
}

export const UNCERTAIN_PROMOTION_HOLD = "Uncertain Hunting claims prevent promotion.";

export async function hasUncertainClaims(
	tx: Pick<Prisma.TransactionClient, "huntDispatchClaim" | "huntMovieDispatchClaim">,
): Promise<boolean> {
	const rows = await tx.huntDispatchClaim.findMany({
		where: { phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
		select: { operationId: true },
		take: 1,
	});
	return (
		rows.length > 0 ||
		(
			await tx.huntMovieDispatchClaim.findMany({
				where: { phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
				select: { operationId: true },
				take: 1,
			})
		).length > 0
	);
}

/**
 * Read or conservatively enroll the destination-local Hunting allowance.
 * The serializable singleton lock precedes every authority/claim read. This
 * function never imports portable HuntConfig counters and never resets spend
 * until a process-local, monotonic quiet window has been observed.
 */
export async function prepareSonarrMissingAllowance(
	prisma: Database,
	input: EnrollmentInput,
): Promise<SonarrMissingAllowance> {
	if (!input.destination || !input.ownerId || !input.instanceId || !input.connectionWitness) {
		return held("Hunting destination binding is incomplete");
	}

	const now = Date.now();
	const monotonicNow = performance.now();
	if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(monotonicNow)) {
		return held("Local clock evidence is unavailable");
	}
	const nowMs = BigInt(now);

	let startQuietAfterCommit: Readonly<{ key: string }> | undefined;
	const result = await prisma.$transaction(
		async (tx) => {
			// A no-op update obtains the singleton's write lock before reading its
			// contents. All admission and Restore writers use this same parent row.
			const lock = await tx.huntDispatchControl.updateMany({
				where: { id: 1 },
				data: { authorityEpoch: { increment: 0n } },
			});
			if (lock.count !== 0 && lock.count !== 1) return held("Hunting local authority is ambiguous");

			const ledger = await readSonarrControls(tx, input);
			if (ledger.reason !== undefined) return held(ledger.reason);
			const { rows, row } = ledger;
			const root = rows[0];
			if (lock.count !== (root ? 1 : 0)) return held("Hunting local authority changed");
			// An active incumbent does not re-enroll on every read. Promotion
			// validates the same aliases as bootstrap, including the quiet fence.
			const promoting = input.scope && root && root.protocolVersion !== 4;
			const incumbent = row?.state === "ACTIVE" && row.protocolVersion !== 1;
			if ((promoting || !incumbent) && !(await distinctSonarrEnrollment(tx, input, rows))) {
				// An observed alias during bootstrap must invalidate the quiet
				// evidence even when the alias itself was the attempted spender.
				// Cross-provider rows share the root lock, not the same enrollment.
				// Older layouts contain only Sonarr slots.
				const provider = input.scope?.provider ?? "SONARR";
				const peers =
					root?.protocolVersion === 4
						? new Set(
								(
									await tx.serviceInstance.findMany({
										where: { service: provider },
										select: { id: true },
									})
								).map((saved) => saved.id),
							)
						: null;
				for (const current of rows) {
					if (
						peers
							? !current.boundInstanceId || !peers.has(current.boundInstanceId)
							: provider !== "SONARR"
					)
						continue;
					if (current.state !== "HELD" || current.protocolVersion === 1) continue;
					if (current.authorityEpoch + 1n >= MAX_AUTHORITY_EPOCH)
						return held("Sonarr authority epoch is exhausted");
					const invalidated = await tx.huntDispatchControl.updateMany({
						where: whereExact(current),
						data: {
							authorityEpoch: { increment: 1n },
							budgetResetAtMs: newQuietEnd(nowMs, current.budgetResetAtMs),
						},
					});
					quietWitnesses.delete(witnessKey(current));
					if (invalidated.count !== 1) throw new Error("Sonarr enrollment changed during hold");
				}
				if (!row && root?.state === "ACTIVE")
					return held("Hunting is bound to a different saved connection.");
				return held(SONARR_INITIAL_SELECTION_HOLD);
			}

			// Protocol 4 fences every previous spender, including a worker that
			// already acquired a protocol-2 or -3 budget. Do not cross an
			// uncertain send or convert a legacy quiet hold into active credit.
			if (input.scope && root && root.protocolVersion !== 4) {
				if (root.protocolVersion === 1)
					return held("Complete legacy Sonarr Missing enrollment first.");
				if (await hasUncertainClaims(tx)) return held(UNCERTAIN_PROMOTION_HOLD);
				const original = await readSonarrMissingConnection(
					tx,
					input.ownerId,
					input.instanceId,
					input.scope.provider,
				);
				if (original?.connectionWitness !== input.connectionWitness)
					return held("The saved Hunting connection changed.");
				for (const control of rows) {
					const changed = await tx.huntDispatchControl.updateMany({
						where: whereExact(control),
						data: { protocolVersion: 4 },
					});
					if (changed.count !== 1) throw new Error("Hunting promotion changed");
					control.protocolVersion = 4;
				}
			}
			if (row?.protocolVersion !== 1 && row?.state === "ACTIVE") {
				if (!validReset(row.budgetResetAtMs))
					return held("Active Hunting allowance lacks a valid anchored reset");
				return active(row);
			}

			if (!row) {
				// Lock the connection as well: the very first enrollment has no
				// root row yet. The primary key serializes competing first inserts.
				const lockedConnection = await tx.$executeRaw(Prisma.sql`
					UPDATE "ServiceInstance" SET "id" = "id"
					WHERE "id" = ${input.instanceId} AND "userId" = ${input.ownerId}
				`);
				if (lockedConnection !== 1)
					return held("The saved Hunting connection is unavailable for initial enrollment");
				const currentConnection = await readSonarrMissingConnection(
					tx,
					input.ownerId,
					input.instanceId,
					input.scope?.provider,
				);
				if (!currentConnection || currentConnection.connectionWitness !== input.connectionWitness)
					return held("The saved Hunting connection changed before initial enrollment");
				if (!root && (await hasClaims(tx)))
					return held("Historical Hunting claims prevent fresh enrollment");
				if (root && (await hasUncertainClaims(tx)))
					return held("Uncertain Hunting claims keep Hunting authority held");
				// Fence singleton writers in the same commit that first makes a
				// peer visible. Keep the original spend, binding and quiet window.
				if (root?.protocolVersion === 2) {
					const promoted = await tx.huntDispatchControl.updateMany({
						where: whereExact(root),
						data: { protocolVersion: 3 },
					});
					if (promoted.count !== 1) throw new Error("Sonarr enrollment changed");
				}
				const resetAtMs = huntQuietWindowEndMs(nowMs);
				const createdRow = {
					id: rows.length + 1,
					protocolVersion: input.scope || root?.protocolVersion === 4 ? 4 : root ? 3 : 2,
					incarnation: input.destination,
					state: "HELD" as const,
					authorityEpoch: 1n,
					boundInstanceId: input.instanceId,
					boundConnectionWitness: input.connectionWitness,
					lastRestoreId: null,
					budgetResetAtMs: resetAtMs,
					reservedReads: 0,
					reservedOffers: 0,
				};
				const created = await tx.huntDispatchControl.create({
					data: createdRow,
					select: { id: true },
				});
				if (created.id !== createdRow.id) throw new Error("Sonarr enrollment changed");
				startQuietAfterCommit = { key: witnessKey(createdRow) };
				return held("Fresh Hunting enrollment requires a verified quiet window", resetAtMs);
			}

			if (await hasUncertainClaims(tx))
				return held("Uncertain Hunting claims keep Hunting authority held");

			let heldRow = row;
			if (row.protocolVersion === 1 || !validReset(row.budgetResetAtMs)) {
				if (row.authorityEpoch + 1n >= MAX_AUTHORITY_EPOCH)
					return held("Sonarr authority epoch is exhausted");
				const quietEnd = newQuietEnd(
					nowMs,
					validReset(row.budgetResetAtMs) ? row.budgetResetAtMs : null,
				);
				const updated = await tx.huntDispatchControl.updateMany({
					where: whereExact(row),
					data: {
						protocolVersion: row.protocolVersion === 1 ? 2 : row.protocolVersion,
						state: "HELD",
						authorityEpoch: { increment: 1n },
						budgetResetAtMs: quietEnd,
					},
				});
				if (updated.count !== 1)
					return held("Legacy allowance changed during enrollment", quietEnd);
				heldRow = {
					...row,
					protocolVersion: row.protocolVersion === 1 ? 2 : row.protocolVersion,
					state: "HELD",
					authorityEpoch: row.authorityEpoch + 1n,
					budgetResetAtMs: quietEnd,
				};
				startQuietAfterCommit = { key: witnessKey(heldRow) };
				return held(
					"Legacy allowance requires a complete quiet window before new authority",
					quietEnd,
				);
			}

			const key = witnessKey(heldRow);
			let quietEnd = heldRow.budgetResetAtMs;
			if (!quietWitnesses.has(key)) {
				quietEnd = newQuietEnd(nowMs, heldRow.budgetResetAtMs);
				if (quietEnd !== heldRow.budgetResetAtMs) {
					const rearmed = await tx.huntDispatchControl.updateMany({
						where: whereExact(heldRow),
						data: { budgetResetAtMs: quietEnd },
					});
					if (rearmed.count !== 1)
						return held("Quiet-window state changed during restart revalidation", quietEnd);
					heldRow = { ...heldRow, budgetResetAtMs: quietEnd };
				}
				startQuietAfterCommit = { key: witnessKey(heldRow) };
				return held("Process restart requires a new monotonic quiet window", quietEnd);
			}

			quietEnd = heldRow.budgetResetAtMs;
			if (!validReset(quietEnd))
				return held("Held Hunting allowance lacks a valid quiet-window boundary");
			if (!quietElapsed(key, quietEnd, now, monotonicNow)) {
				return held("Hunting enrollment quiet window is not complete", quietEnd);
			}
			if (row.authorityEpoch + 1n >= MAX_AUTHORITY_EPOCH)
				return held("Sonarr authority epoch is exhausted");

			const freshReset = huntQuietWindowEndMs(nowMs);
			const activated = await tx.huntDispatchControl.updateMany({
				where: whereExact(heldRow),
				data: {
					state: "ACTIVE",
					authorityEpoch: { increment: 1n },
					budgetResetAtMs: freshReset,
					reservedReads: 0,
					reservedOffers: 0,
				},
			});
			quietWitnesses.delete(key);
			if (activated.count !== 1) return held("Hunting allowance changed before activation");
			return {
				kind: "active" as const,
				...(heldRow.protocolVersion >= 3 ? { controlId: heldRow.id } : {}),
				...(heldRow.protocolVersion === 4 ? { protocolVersion: 4 as const } : {}),
				incarnation: heldRow.incarnation,
				authorityEpoch: heldRow.authorityEpoch + 1n,
				budgetResetAtMs: freshReset,
				reservedReads: 0,
				reservedOffers: 0,
			};
		},
		{ isolationLevel: "Serializable", maxWait: 5_000, timeout: 5_000 },
	);
	if (startQuietAfterCommit) {
		startQuietWitness(startQuietAfterCommit.key);
	}
	return result;
}
