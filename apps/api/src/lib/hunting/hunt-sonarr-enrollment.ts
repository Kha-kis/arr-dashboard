import { Prisma, type PrismaClient } from "../prisma.js";
import { huntQuietWindowEndMs } from "./hunt-anchored-window.js";
import { readSonarrMissingConnection } from "./hunt-sonarr-witness.js";

type Database = Pick<PrismaClient, "$transaction">;
type EnrollmentInput = Readonly<{
	destination: string;
	ownerId: string;
	instanceId: string;
	connectionWitness: string;
}>;

export type SonarrMissingAllowance =
	| Readonly<{
			kind: "active";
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

function validReset(value: bigint | null): value is bigint {
	return typeof value === "bigint" && value > 0n && value <= MAX_DATE_MS;
}

function validControl(row: Control): boolean {
	return (
		row.id === 1 &&
		row.authorityEpoch >= 0n &&
		row.authorityEpoch < MAX_AUTHORITY_EPOCH &&
		validCounter(row.reservedReads) &&
		validCounter(row.reservedOffers)
	);
}

export const SONARR_INITIAL_SELECTION_HOLD =
	"Sonarr Missing requires one saved Sonarr connection for initial enrollment.";

export async function isSoleSavedSonarrConnection(
	client: Pick<Prisma.TransactionClient, "serviceInstance">,
	instanceId: string,
): Promise<boolean> {
	// Disabled and other users' records may still refer to the same library.
	const saved = await client.serviceInstance.findMany({
		where: { service: "SONARR" },
		select: { id: true },
		take: 2,
	});
	return saved.length === 1 && saved[0]?.id === instanceId;
}

export function sonarrBindingHold(
	row: Pick<
		Control,
		"incarnation" | "boundInstanceId" | "boundConnectionWitness" | "lastRestoreId"
	>,
	input: EnrollmentInput,
): string | undefined {
	if (row.lastRestoreId !== null)
		return "Sonarr Missing is held after Restore and requires recovery review.";
	if (row.incarnation !== input.destination)
		return "Sonarr Missing destination authority requires review.";
	if (row.boundInstanceId !== input.instanceId)
		return "Sonarr Missing is bound to a different saved connection.";
	if (row.boundConnectionWitness !== input.connectionWitness)
		return "Sonarr connection retarget requires review.";
}

function witnessKey(row: Control): string {
	return JSON.stringify([
		row.incarnation,
		row.authorityEpoch.toString(),
		row.boundInstanceId,
		row.boundConnectionWitness,
	]);
}

function active(row: Control): SonarrMissingAllowance {
	if (row.budgetResetAtMs === null)
		return { kind: "held", reason: "Sonarr allowance has no anchored reset" };
	return {
		kind: "active" as const,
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

function newQuietEnd(nowMs: bigint, oldResetAtMs: bigint | null): bigint {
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
	return rows.length > 0;
}

async function hasUncertainClaims(tx: Prisma.TransactionClient): Promise<boolean> {
	const rows = await tx.huntDispatchClaim.findMany({
		where: { phase: { in: ["PREPARED", "DISPATCH_MARKED"] } },
		select: { operationId: true },
		take: 1,
	});
	return rows.length > 0;
}

/**
 * Read or conservatively enroll the destination-local Sonarr allowance.
 * The serializable singleton lock precedes every authority/claim read. This
 * function never imports portable HuntConfig counters and never resets spend
 * until a process-local, monotonic quiet window has been observed.
 */
export async function prepareSonarrMissingAllowance(
	prisma: Database,
	input: EnrollmentInput,
): Promise<SonarrMissingAllowance> {
	if (!input.destination || !input.ownerId || !input.instanceId || !input.connectionWitness) {
		return held("Sonarr destination binding is incomplete");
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
			if (lock.count !== 0 && lock.count !== 1) return held("Sonarr local authority is ambiguous");

			const row = await tx.huntDispatchControl.findUnique({
				where: { id: 1 },
				select: controlSelection,
			});

			if (!row) {
				// When no singleton exists, its no-op update above cannot serialize
				// first enrollment against a concurrent connection edit. Take the
				// same owner-scoped ServiceInstance row lock used by connection
				// mutation, then recompute the canonical witness from that row.
				const lockedConnection = await tx.$executeRaw(Prisma.sql`
					UPDATE "ServiceInstance" SET "id" = "id"
					WHERE "id" = ${input.instanceId} AND "userId" = ${input.ownerId}
				`);
				if (lockedConnection !== 1)
					return held("The saved Sonarr connection is unavailable for initial enrollment");
				const currentConnection = await readSonarrMissingConnection(
					tx,
					input.ownerId,
					input.instanceId,
				);
				if (!currentConnection || currentConnection.connectionWitness !== input.connectionWitness)
					return held("The saved Sonarr connection changed before initial enrollment");
				if (!(await isSoleSavedSonarrConnection(tx, input.instanceId)))
					return held(SONARR_INITIAL_SELECTION_HOLD);
				if (await hasClaims(tx)) return held("Historical Hunting claims prevent fresh enrollment");
				const resetAtMs = huntQuietWindowEndMs(nowMs);
				const created = await tx.huntDispatchControl.create({
					data: {
						id: 1,
						protocolVersion: 2,
						incarnation: input.destination,
						state: "HELD",
						authorityEpoch: 1n,
						boundInstanceId: input.instanceId,
						boundConnectionWitness: input.connectionWitness,
						lastRestoreId: null,
						budgetResetAtMs: resetAtMs,
						reservedReads: 0,
						reservedOffers: 0,
					},
					select: { id: true },
				});
				if (created.id !== 1)
					return held("Fresh Sonarr authority could not be recorded", resetAtMs);
				const createdRow = {
					id: 1,
					protocolVersion: 2,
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
				startQuietAfterCommit = { key: witnessKey(createdRow) };
				return held("Fresh Sonarr enrollment requires a verified quiet window", resetAtMs);
			}

			if (!validControl(row)) return held("Sonarr Missing authority history requires review.");
			if (
				row.protocolVersion === 2 &&
				row.state === "HELD" &&
				row.lastRestoreId === null &&
				row.incarnation === input.destination &&
				row.boundInstanceId !== null &&
				!(await isSoleSavedSonarrConnection(tx, row.boundInstanceId))
			) {
				// Invalidate witnesses in every process. A new witness can start only
				// after the bound connection is observed as the sole saved connection again.
				if (row.authorityEpoch + 1n >= MAX_AUTHORITY_EPOCH)
					return held("Sonarr authority epoch is exhausted");
				const invalidated = await tx.huntDispatchControl.updateMany({
					where: whereExact(row),
					data: {
						authorityEpoch: { increment: 1n },
						budgetResetAtMs: newQuietEnd(nowMs, row.budgetResetAtMs),
					},
				});
				quietWitnesses.delete(witnessKey(row));
				if (invalidated.count !== 1)
					return held("Sonarr enrollment changed while withholding ambiguous authority");
				return held(SONARR_INITIAL_SELECTION_HOLD);
			}
			const bindingHold = sonarrBindingHold(row, input);
			if (bindingHold) return held(bindingHold);

			if (row.protocolVersion === 2 && row.state === "ACTIVE") {
				if (!validReset(row.budgetResetAtMs))
					return held("Active Sonarr allowance lacks a valid anchored reset");
				return active(row); // Existing spend is returned verbatim; renewal is separate.
			}

			if (
				(row.protocolVersion === 1 && row.state !== "HELD" && row.state !== "ACTIVE") ||
				(row.protocolVersion === 2 && row.state !== "HELD") ||
				(row.protocolVersion !== 1 && row.protocolVersion !== 2)
			) {
				return held("Sonarr authority protocol is unsupported");
			}
			if (row.protocolVersion === 1 && !(await isSoleSavedSonarrConnection(tx, input.instanceId)))
				return held(SONARR_INITIAL_SELECTION_HOLD);
			if (await hasUncertainClaims(tx))
				return held("Uncertain Hunting claims keep Sonarr authority held");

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
						protocolVersion: 2,
						state: "HELD",
						authorityEpoch: { increment: 1n },
						budgetResetAtMs: quietEnd,
					},
				});
				if (updated.count !== 1)
					return held("Legacy allowance changed during enrollment", quietEnd);
				heldRow = {
					...row,
					protocolVersion: 2,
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
				return held("Held Sonarr allowance lacks a valid quiet-window boundary");
			if (!quietElapsed(key, quietEnd, now, monotonicNow)) {
				return held("Sonarr enrollment quiet window is not complete", quietEnd);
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
			if (activated.count !== 1) return held("Sonarr allowance changed before activation");
			return {
				kind: "active" as const,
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
		quietWitnesses.set(startQuietAfterCommit.key, {
			wallStartedAtMs: BigInt(Date.now()),
			monotonicStartedAtMs: performance.now(),
		});
	}
	return result;
}
