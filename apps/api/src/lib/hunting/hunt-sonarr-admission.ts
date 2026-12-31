import { randomUUID } from "node:crypto";
import { readSonarrQueueTarget } from "arr-sdk/protocol";
import type { ArrClientFactory } from "../arr/client-factory.js";
import {
	assertRestoreRuntimeOperation,
	assertRestoreRuntimeTicket,
	type RestoreRuntime,
} from "../backup/restore-runtime-admission.js";
import type { HuntDispatchCursor, Prisma, PrismaClient } from "../prisma.js";
import { huntQuietWindowEndMs, nextAnchoredHuntResetAtMs } from "./hunt-anchored-window.js";
import { huntSonarrBlockingClaims, normalizeHuntSonarrTarget } from "./hunt-dispatch-target.js";
import { readSonarrControls } from "./hunt-sonarr-enrollment.js";
import {
	isScheduledSonarrMissingDue,
	readSonarrMissingConnection,
	readSonarrMissingDispatchContext,
} from "./hunt-sonarr-witness.js";
import {
	readBoundedHuntSonarrResponse,
	readSonarrEpisodeSearchResponse,
	readSonarrSeasonSearchResponse,
	type SonarrResponseFailure,
} from "./sonarr-episode-search-receipt.js";
import { isWantedDiscoveryCursor, type WantedCatalogCursor } from "./wanted-coverage.js";

export type HuntAdmissionDatabase = Pick<PrismaClient, "$transaction">;

export type SonarrRunAuthority = Readonly<{
	// Protocol 3 names every slot, including the root. An absent id is a
	// singleton witness and must never authorize work after promotion.
	controlId?: number;
	incarnation: string;
	authorityEpoch: bigint;
	ownerId: string;
	instanceId: string;
	origin: "manual" | "scheduled";
	connectionWitness: string;
	policyWitness: string;
	operationDeadline: number;
	entryDeadline?: number;
	budgetResetAtMs?: bigint;
}>;

type SonarrOfferTarget = Readonly<{ seriesId: number; seasonNumber: number }> &
	(Readonly<{ episodeId: number }> | Readonly<{ episodeIds: readonly number[] }>);

export type SonarrOfferRequest = SonarrRunAuthority & Readonly<{ target: SonarrOfferTarget }>;

function claimScope(target: SonarrOfferTarget) {
	return "episodeIds" in target
		? normalizeHuntSonarrTarget({
				kind: "season",
				seriesId: target.seriesId,
				seasonNumber: target.seasonNumber,
			})
		: normalizeHuntSonarrTarget({
				kind: "episode",
				seriesId: target.seriesId,
				seasonNumber: target.seasonNumber,
				episodeId: target.episodeId,
			});
}

function copyOfferTarget(target: SonarrOfferTarget): SonarrOfferTarget {
	if (!("episodeIds" in target)) return { ...target };
	const members = [...target.episodeIds];
	if (
		target.seasonNumber <= 0 ||
		members.length === 0 ||
		members.length > 3000 ||
		new Set(members).size !== members.length ||
		members.some((id) => !Number.isInteger(id) || id <= 0 || id > 2147483647)
	) {
		throw new Error("Invalid Sonarr season membership");
	}
	return { ...target, episodeIds: members };
}

declare const preparedReservation: unique symbol;
declare const committedDispatchMarker: unique symbol;

type Reservation = Readonly<{ operationId: string; [preparedReservation]: true }>;
export type CommittedSonarrDispatchMarker = Readonly<{
	operationId: string;
	[committedDispatchMarker]: true;
}>;
const knownReservations = new WeakMap<
	Reservation,
	Readonly<{ prisma: HuntAdmissionDatabase; request: SonarrOfferRequest; budgetResetAtMs: bigint }>
>();

type CommittedOffer = Readonly<{
	prisma: HuntAdmissionDatabase;
	request: SonarrOfferRequest;
	markedAtMs: bigint;
	budgetResetAtMs: bigint;
}>;

const committedMarkers = new WeakMap<CommittedSonarrDispatchMarker, CommittedOffer>();

function claimIdentity(operationId: string, request: SonarrOfferRequest) {
	return {
		operationId,
		incarnation: request.incarnation,
		authorityEpoch: request.authorityEpoch,
		provider: "SONARR",
		ownerId: request.ownerId,
		instanceId: request.instanceId,
		connectionWitness: request.connectionWitness,
		policyWitness: request.policyWitness,
		...claimScope(request.target),
	} as const satisfies Prisma.HuntDispatchClaimWhereInput;
}

function remainingMs(deadline: number): number {
	const remaining = Math.floor(deadline - performance.now());
	if (!Number.isSafeInteger(remaining) || remaining <= 0) {
		throw new Error("Hunting admission deadline elapsed");
	}
	return remaining;
}

function entryDeadline(request: SonarrRunAuthority) {
	return Math.min(request.operationDeadline, request.entryDeadline ?? Infinity);
}

export function canEnterSonarrMissingTransport(
	request: SonarrRunAuthority,
	budgetResetAtMs: bigint,
) {
	const nowMs = BigInt(Date.now());
	return (
		nowMs <= budgetResetAtMs &&
		budgetResetAtMs <= huntQuietWindowEndMs(nowMs) &&
		performance.now() < entryDeadline(request)
	);
}

function transactionOptions(deadline: number) {
	const remaining = remainingMs(deadline);
	return { isolationLevel: "Serializable", maxWait: remaining, timeout: remaining } as const;
}

function controlIdentity(request: SonarrRunAuthority) {
	return {
		id: request.controlId ?? 1,
		protocolVersion: request.controlId === undefined ? 2 : 3,
		incarnation: request.incarnation,
		authorityEpoch: request.authorityEpoch,
		state: "ACTIVE",
		lastRestoreId: null,
		boundInstanceId: request.instanceId,
		boundConnectionWitness: request.connectionWitness,
	} as const satisfies Prisma.HuntDispatchControlWhereUniqueInput;
}

async function loadCurrentSonarrContext(tx: Prisma.TransactionClient, request: SonarrRunAuthority) {
	const context = await readSonarrMissingDispatchContext(tx, request.ownerId, request.instanceId);
	const witnesses = context?.witnesses;
	if (
		!context ||
		!witnesses ||
		(request.origin !== "manual" &&
			(request.origin !== "scheduled" ||
				!witnesses.scheduledMissingEnabled ||
				!isScheduledSonarrMissingDue(
					context.lastMissingHunt,
					context.policy.missingIntervalMins,
				))) ||
		witnesses.connectionWitness !== request.connectionWitness ||
		witnesses.policyWitness !== request.policyWitness
	) {
		throw new Error("Hunting connection or policy changed");
	}
	remainingMs(request.operationDeadline);
	return context;
}

async function lockSonarrHuntParent(
	tx: Prisma.TransactionClient,
	request: SonarrRunAuthority,
	deadline = request.operationDeadline,
) {
	remainingMs(deadline);
	// Serialize every destination with legacy claims, connection edits, settings
	// and Restore before taking the exact spender lock. Never split the ledger.
	if ((request.controlId ?? 1) !== 1) {
		const parent = await tx.huntDispatchControl.updateMany({
			where: { id: 1, protocolVersion: 3, incarnation: request.incarnation, lastRestoreId: null },
			data: { authorityEpoch: { increment: 0n } },
		});
		if (parent.count !== 1) throw new Error("Hunting installation authority unavailable");
	}
	const locked = await tx.huntDispatchControl.updateMany({
		where: controlIdentity(request),
		data: { authorityEpoch: { increment: 0n } },
	});
	if (locked.count !== 1) throw new Error("Hunting local authority unavailable");
}

async function acquireSonarrHuntParent(tx: Prisma.TransactionClient, request: SonarrRunAuthority) {
	await lockSonarrHuntParent(tx, request);
	return await loadCurrentSonarrContext(tx, request);
}

/** Observe and renew the shared allowance while holding the authority row lock. */
export async function renewSonarrMissingBudget(
	prisma: HuntAdmissionDatabase,
	request: SonarrRunAuthority,
) {
	const deadline = entryDeadline(request);
	const observation = await prisma.$transaction(async (tx) => {
		await acquireSonarrHuntParent(tx, request);
		const previous = await tx.huntDispatchControl.findUnique({
			where: controlIdentity(request),
			select: { budgetResetAtMs: true, reservedReads: true, reservedOffers: true },
		});
		const observedAtMonotonic = performance.now();
		const observedAtMs = BigInt(Date.now());
		if (
			!previous ||
			previous.budgetResetAtMs === null ||
			previous.budgetResetAtMs <= 0n ||
			previous.budgetResetAtMs > huntQuietWindowEndMs(observedAtMs) ||
			!Number.isSafeInteger(previous.reservedReads + previous.reservedOffers) ||
			!Number.isSafeInteger(previous.reservedReads) ||
			!Number.isSafeInteger(previous.reservedOffers) ||
			previous.reservedReads < 0 ||
			previous.reservedOffers < 0
		) {
			throw new Error("Hunting budget period unavailable");
		}
		const budgetResetAtMs = nextAnchoredHuntResetAtMs(previous.budgetResetAtMs, observedAtMs);
		const clock = { observedAtMs, observedAtMonotonic };
		remainingMs(deadline);
		if (previous.budgetResetAtMs === budgetResetAtMs) {
			return { ...previous, ...clock, budgetResetAtMs };
		}
		const current = { budgetResetAtMs, reservedReads: 0, reservedOffers: 0 };
		const renewed = await tx.huntDispatchControl.updateMany({
			where: { ...controlIdentity(request), ...previous },
			data: current,
		});
		if (renewed.count !== 1) throw new Error("Hunting budget period changed");
		remainingMs(deadline);
		return { ...current, ...clock };
	}, transactionOptions(deadline));
	if (!canEnterSonarrMissingTransport(request, observation.budgetResetAtMs)) {
		throw new Error("Hunting budget period changed");
	}
	return observation;
}

// No provider series has ID zero. The existing catalog key holds the Wanted discovery hint.
function cursorKey(instanceId: string, seriesId: number) {
	if (!Number.isInteger(seriesId) || seriesId < 0 || seriesId > 2147483647) {
		throw new Error("Invalid Sonarr Missing cursor scope");
	}
	return { instanceId, scope: seriesId === 0 ? "CATALOG" : "SERIES", seriesId } as const;
}

function validCursorPosition(position: WantedCatalogCursor, seriesId: number) {
	if (seriesId === 0) return isWantedDiscoveryCursor(position);
	return (
		Number.isInteger(position.after) &&
		Number.isInteger(position.through) &&
		position.after > 0 &&
		position.after <= position.through &&
		position.through <= 2147483647
	);
}

export async function readSonarrMissingCursor(
	prisma: Pick<PrismaClient, "huntDispatchCursor">,
	authority: SonarrRunAuthority,
	seriesId = 0,
) {
	const previous = await prisma.huntDispatchCursor.findUnique({
		where: { instanceId_scope_seriesId: cursorKey(authority.instanceId, seriesId) },
	});
	const position =
		previous === null ? undefined : { after: previous.afterId, through: previous.throughId };
	const matches =
		previous !== null &&
		previous.incarnation === authority.incarnation &&
		previous.authorityEpoch === authority.authorityEpoch &&
		previous.connectionWitness === authority.connectionWitness &&
		previous.policyWitness === authority.policyWitness;
	return {
		previous,
		position: matches && position && validCursorPosition(position, seriesId) ? position : undefined,
	};
}

/** Publish only a scheduling hint. This mutation neither reads nor changes any claim. */
export async function advanceSonarrMissingCursor(
	prisma: HuntAdmissionDatabase,
	authority: SonarrRunAuthority & { budgetResetAtMs: bigint },
	previous: HuntDispatchCursor | null,
	position: WantedCatalogCursor,
	seriesId = 0,
) {
	if (!validCursorPosition(position, seriesId))
		throw new Error("Invalid Sonarr Missing cursor position");
	const key = cursorKey(authority.instanceId, seriesId);
	if (
		previous &&
		(previous.instanceId !== key.instanceId ||
			previous.scope !== key.scope ||
			previous.seriesId !== key.seriesId)
	) {
		throw new Error("Invalid Sonarr Missing cursor snapshot");
	}
	await prisma.$transaction(
		async (tx) => {
			await acquireSonarrHuntParent(tx, authority);
			const current = await tx.huntDispatchControl.findUnique({
				where: { ...controlIdentity(authority), budgetResetAtMs: authority.budgetResetAtMs },
				select: { id: true },
			});
			if (!current || !canEnterSonarrMissingTransport(authority, authority.budgetResetAtMs)) {
				throw new Error("Sonarr Missing cursor authority or hour changed");
			}
			const data = {
				incarnation: authority.incarnation,
				authorityEpoch: authority.authorityEpoch,
				connectionWitness: authority.connectionWitness,
				policyWitness: authority.policyWitness,
				afterId: position.after,
				throughId: position.through,
			};
			if (previous) {
				const updated = await tx.huntDispatchCursor.updateMany({ where: previous, data });
				if (updated.count !== 1) throw new Error("Sonarr Missing cursor changed");
			} else {
				await tx.huntDispatchCursor.create({ data: { ...key, ...data } });
			}
			remainingMs(entryDeadline(authority));
		},
		transactionOptions(entryDeadline(authority)),
	);
	remainingMs(entryDeadline(authority));
}

export class SonarrMissingOfferBudgetExhausted extends Error {
	constructor(readonly resetAtMs?: bigint) {
		super("Hunting allowance cannot cover the remaining work");
	}
}

/**
 * Reserve the offer and its mandatory queue observations together. A known
 * budget shortfall must stop before creating a claim that can hold future work.
 */
export async function reserveSonarrMissingOffer(
	prisma: HuntAdmissionDatabase,
	input: SonarrOfferRequest,
) {
	const request = { ...input, target: copyOfferTarget(input.target) };
	const target = claimScope(request.target);
	const seasonMembers = "episodeIds" in request.target ? request.target.episodeIds : undefined;
	const finalReads = 2; // Active threshold and complete overlap, for either command.
	const operationId = randomUUID();
	const budgetResetAtMs = await prisma.$transaction(
		async (tx) => {
			const {
				witnesses: { hourlyApiCap, researchAfterDays },
			} = await acquireSonarrHuntParent(tx, request);
			const nowMs = BigInt(Date.now());
			const current = await tx.huntDispatchControl.findUnique({
				where: controlIdentity(request),
				select: { budgetResetAtMs: true, reservedReads: true, reservedOffers: true },
			});
			if (
				!current ||
				current.budgetResetAtMs === null ||
				!canEnterSonarrMissingTransport(request, current.budgetResetAtMs) ||
				(request.budgetResetAtMs !== undefined &&
					current.budgetResetAtMs !== request.budgetResetAtMs) ||
				current.reservedReads < 0 ||
				current.reservedOffers < 0
			) {
				throw new Error("Hunting allowance unavailable");
			}

			if (current.reservedReads + current.reservedOffers + finalReads + 1 > hourlyApiCap) {
				throw new SonarrMissingOfferBudgetExhausted(current.budgetResetAtMs);
			}

			const overlap = await tx.huntDispatchClaim.findFirst({
				where: huntSonarrBlockingClaims(target, nowMs, researchAfterDays, request, seasonMembers),
				select: { operationId: true },
			});
			if (overlap) throw new Error("Hunting search already held");

			const counted = await tx.huntDispatchControl.updateMany({
				where: { ...controlIdentity(request), ...current },
				data: { reservedReads: { increment: finalReads }, reservedOffers: { increment: 1 } },
			});
			if (counted.count !== 1) throw new Error("Hunting allowance changed");
			await tx.huntDispatchClaim.create({
				data: {
					operationId,
					incarnation: request.incarnation,
					authorityEpoch: request.authorityEpoch,
					provider: "SONARR",
					ownerId: request.ownerId,
					instanceId: request.instanceId,
					connectionWitness: request.connectionWitness,
					policyWitness: request.policyWitness,
					...target,
					phase: "PREPARED",
					reservedAtMs: nowMs,
				},
				select: { operationId: true },
			});
			remainingMs(entryDeadline(request));
			return current.budgetResetAtMs;
		},
		transactionOptions(entryDeadline(request)),
	);
	// Even a late acknowledged preparation can be handed to its owner for
	// retirement. Marking still uses the original entry deadline.
	const reservation = Object.freeze({ operationId }) as Reservation;
	knownReservations.set(reservation, { prisma, request, budgetResetAtMs });
	return reservation;
}

const NO_SEND_CLEANUP_MS = 1000;
const ABANDONED_PREPARATION_AGE_MS = 60_000n;

const preparedWithoutReceipt = {
	phase: "PREPARED",
	markedAtMs: null,
	acknowledgedAtMs: null,
	providerCommandId: null,
	providerStatus: null,
} as const satisfies Prisma.HuntDispatchClaimWhereInput;

/**
 * An exact claim can retire after its send deadline. This operation owns no
 * transport. Recheck the admitted Restore ticket and current binding under the
 * same lock as marking. A lost retirement result remains held to its caller.
 */
async function retireNoSendClaim(
	prisma: HuntAdmissionDatabase,
	runtime: RestoreRuntime,
	request: SonarrRunAuthority,
	where:
		| Prisma.HuntDispatchClaimWhereInput
		| ((tx: Prisma.TransactionClient) => Promise<Prisma.HuntDispatchClaimWhereInput>),
	deadline: number,
	eligibleAfterMs?: bigint,
) {
	let open = true;
	try {
		await assertRestoreRuntimeOperation(runtime);
		await prisma.$transaction(async (tx) => {
			await lockSonarrHuntParent(tx, request, deadline);
			const binding = await readSonarrMissingConnection(tx, request.ownerId, request.instanceId);
			const exactClaim = typeof where === "function" ? await where(tx) : where;
			if (
				binding?.connectionWitness !== request.connectionWitness ||
				!open ||
				(eligibleAfterMs !== undefined && BigInt(Date.now()) <= eligibleAfterMs)
			) {
				throw new Error("Hunting no-send authority changed");
			}
			assertRestoreRuntimeTicket(runtime);
			remainingMs(deadline);
			const retired = await tx.huntDispatchClaim.updateMany({
				where: exactClaim,
				data: { phase: "PROVEN_NOT_OFFERED" },
			});
			if (retired.count !== 1) throw new Error("Hunting claim changed");
			assertRestoreRuntimeTicket(runtime);
			remainingMs(deadline);
		}, transactionOptions(deadline));
		assertRestoreRuntimeTicket(runtime);
		remainingMs(deadline);
		return true;
	} catch {
		return false;
	} finally {
		open = false;
	}
}

// Callers already hold the installation root. Never derive the original
// claim's authority from the peer that happened to encounter it.
async function readPreparationBinding(
	tx: Prisma.TransactionClient,
	ownerId: string,
	instanceId: string,
	destination: string,
) {
	const current = await readSonarrMissingConnection(tx, ownerId, instanceId);
	if (!current) return null;
	const binding = { ownerId, instanceId, connectionWitness: current.connectionWitness };
	const ledger = await readSonarrControls(tx, { ...binding, destination });
	if ("reason" in ledger || ledger.row?.state !== "ACTIVE" || ledger.row.protocolVersion === 1)
		return null;
	const { incarnation, authorityEpoch, protocolVersion } = ledger.row;
	return { protocolVersion, identity: { ...binding, incarnation, authorityEpoch } };
}

// A season can disappear from Wanted before the next run. The connection
// writer already holds the root and service locks in its Restore-admitted
// transaction. Settle only exact, expired preparations with no receipt.
// A live marker must win the same root lock and PREPARED transition first.
export async function retireSonarrPreparationsForConnectionChange(
	tx: Prisma.TransactionClient,
	ownerId: string,
	instanceId: string,
) {
	const now = BigInt(Date.now());
	const runtime = await tx.restoreRuntimeControl.findUnique({ where: { id: 1 } });
	if (runtime?.phase !== "running" || !runtime.destinationInstallationId || !runtime.runtimeEpoch)
		return false;
	const binding = await readPreparationBinding(
		tx,
		ownerId,
		instanceId,
		runtime.destinationInstallationId,
	);
	if (!binding) return false;
	// A different epoch, a missing binding or any send evidence must stay
	// held. The caller rechecks *all* unresolved rows before allowing commit.
	const retired = await tx.huntDispatchClaim.updateMany({
		where: {
			...binding.identity,
			provider: "SONARR",
			reservedAtMs: { gt: 0n, lt: now - ABANDONED_PREPARATION_AGE_MS },
			...preparedWithoutReceipt,
		},
		data: { phase: "PROVEN_NOT_OFFERED" },
	});
	return retired.count > 0;
}

/** Retire only an aged, exact PREPARED row before attempting an overlapping reservation. */
export async function retireAbandonedSonarrPreparation(
	prisma: HuntAdmissionDatabase,
	runtime: RestoreRuntime,
	request: SonarrRunAuthority,
	claim: Readonly<{ operationId: string; instanceId: string; reservedAtMs: bigint }>,
) {
	const { operationId, instanceId, reservedAtMs } = claim;
	const eligibleAfterMs = reservedAtMs + ABANDONED_PREPARATION_AGE_MS;
	if (reservedAtMs <= 0n || eligibleAfterMs >= BigInt(Date.now())) return false;
	// A surviving worker can advance PREPARED only under this parent lock.
	// Exactly one of marking or retirement can win, even on a wall-clock step.
	const exact = {
		operationId,
		reservedAtMs,
		provider: "SONARR",
		...preparedWithoutReceipt,
	} as const;
	const { ownerId, incarnation, authorityEpoch, connectionWitness } = request;
	return await retireNoSendClaim(
		prisma,
		runtime,
		request,
		async (tx) => {
			if (instanceId === request.instanceId)
				return { ...exact, ownerId, instanceId, incarnation, authorityEpoch, connectionWitness };
			// A vanished season may never be nominated by its original slot again.
			// Recheck the original slot without changing its binding or spend.
			if (request.controlId === undefined) throw new Error("Missing multi-slot authority");
			const original = await readPreparationBinding(tx, ownerId, instanceId, incarnation);
			if (original?.protocolVersion !== 3) throw new Error("Missing original Sonarr authority");
			return { ...exact, ...original.identity };
		},
		Math.min(entryDeadline(request), performance.now() + NO_SEND_CLEANUP_MS),
		eligibleAfterMs,
	);
}

/** Set the durable pre-send marker once. This function makes no provider request. */
export async function markSonarrMissingOffer(
	prisma: HuntAdmissionDatabase,
	reservation: Reservation,
	runtime: RestoreRuntime,
) {
	const prepared = knownReservations.get(reservation);
	if (!prepared || prepared.prisma !== prisma || !knownReservations.delete(reservation)) {
		throw new Error("Hunting reservation unavailable");
	}
	const { request, budgetResetAtMs } = prepared;
	const identity = claimIdentity(reservation.operationId, request);
	let markOpen = true;
	let bodyCompleted = false;
	let markedAtMs: bigint | undefined;
	try {
		markedAtMs = await prisma.$transaction(
			async (tx) => {
				await acquireSonarrHuntParent(tx, request);
				const nowMs = BigInt(Date.now());
				const control = await tx.huntDispatchControl.findUnique({
					where: controlIdentity(request),
					select: { budgetResetAtMs: true },
				});
				if (
					!markOpen ||
					!canEnterSonarrMissingTransport(request, budgetResetAtMs) ||
					control?.budgetResetAtMs !== budgetResetAtMs
				) {
					throw new Error("Hunting allowance period changed");
				}
				const marked = await tx.huntDispatchClaim.updateMany({
					where: { ...identity, ...preparedWithoutReceipt },
					data: { phase: "DISPATCH_MARKED", markedAtMs: nowMs },
				});
				if (marked.count !== 1) throw new Error("Hunting reservation changed");
				remainingMs(entryDeadline(request));
				bodyCompleted = true;
				return nowMs;
			},
			transactionOptions(entryDeadline(request)),
		);
		remainingMs(entryDeadline(request));
	} catch (error) {
		markOpen = false;
		// No token for provider entry escaped. When the transaction body
		// completed without a commit receipt, preserve the unknown result.
		if (markedAtMs !== undefined || !bodyCompleted) {
			await retireNoSendClaim(
				prisma,
				runtime,
				request,
				{
					...identity,
					...preparedWithoutReceipt,
					...(markedAtMs === undefined ? {} : { phase: "DISPATCH_MARKED", markedAtMs }),
				},
				performance.now() + NO_SEND_CLEANUP_MS,
			);
		}
		throw error;
	} finally {
		markOpen = false;
	}
	const marker = Object.freeze({
		operationId: reservation.operationId,
	}) as CommittedSonarrDispatchMarker;
	committedMarkers.set(marker, { prisma, request, markedAtMs, budgetResetAtMs });
	return marker;
}

// Preserve the active-status filter used by the existing Hunting queue path.
const ACTIVE_STATUSES = ["queued", "downloading", "paused", "delay"];
const ACTIVE_QUEUE_PATH = `/api/v3/queue?page=1&pageSize=1&status=${ACTIVE_STATUSES.join("&status=")}`;
const SEASON_QUEUE_SIZE = 512;
const SEASON_OVERLAP_QUEUE_PATH = `/api/v3/queue?page=1&pageSize=${SEASON_QUEUE_SIZE}&includeUnknownSeriesItems=true&includeEpisode=true`;
const MAX_ACTIVE_QUEUE_BYTES = 256 * 1024;
const MAX_SEASON_QUEUE_BYTES = 768 * 1024;
const MAX_QUEUE_AGE_MS = 1000;
type SeasonQueueFailure =
	| "incomplete-page"
	| "row-limit"
	| "invalid-identity"
	| "ambiguous-identity";
// rawRequest may fail during local setup before fetch.
export type OverlapObservation = {
	rawRequestInvoked: boolean;
	reason: SeasonQueueFailure | SonarrResponseFailure | "queue-ordering" | "request-rejected";
};
type FinalQueueEvidence =
	| { kind: "at-limit"; count: number; threshold: number }
	| { kind: "active-unverifiable" }
	| { kind: "unverifiable"; overlap?: OverlapObservation }
	| { kind: "scope-conflict" };
const held = { kind: "held" } as const;
const unknown = { kind: "unknown" } as const;

/** Commit the read charge against the same authority and anchored window before entering transport. */
export async function reserveSonarrMissingRead(
	prisma: HuntAdmissionDatabase,
	request: SonarrRunAuthority,
	budgetResetAtMs: bigint,
	count: 1 | 2 = 1,
) {
	return await prisma.$transaction(
		async (tx) => {
			const context = await acquireSonarrHuntParent(tx, request);
			const { hourlyApiCap } = context.witnesses;
			const current = await tx.huntDispatchControl.findUnique({
				where: { ...controlIdentity(request), budgetResetAtMs },
				select: { reservedReads: true, reservedOffers: true },
			});
			if (
				!current ||
				current.reservedReads < 0 ||
				current.reservedOffers < 0 ||
				!canEnterSonarrMissingTransport(request, budgetResetAtMs)
			) {
				throw new Error("Hunting allowance unavailable");
			}
			if (current.reservedReads + current.reservedOffers + count > hourlyApiCap) {
				throw new SonarrMissingOfferBudgetExhausted(budgetResetAtMs);
			}
			const counted = await tx.huntDispatchControl.updateMany({
				where: { ...controlIdentity(request), budgetResetAtMs, ...current },
				data: { reservedReads: { increment: count } },
			});
			if (counted.count !== 1) throw new Error("Hunting allowance changed");
			remainingMs(entryDeadline(request));
			return context;
		},
		transactionOptions(entryDeadline(request)),
	);
}

function readQueueCount(body: unknown): number | undefined {
	if (!body || typeof body !== "object") return;
	const count = Reflect.get(body, "totalRecords");
	if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) return count;
}

function readActiveQueueCount(body: unknown): number | undefined {
	const count = readQueueCount(body);
	if (count === undefined || !body || typeof body !== "object") return;
	const records: unknown = Reflect.get(body, "records");
	if (
		Reflect.get(body, "page") !== 1 ||
		Reflect.get(body, "pageSize") !== 1 ||
		!Array.isArray(records) ||
		records.length !== Math.min(count, 1)
	)
		return;
	if (count > 0 && (!records[0] || typeof records[0] !== "object" || Array.isArray(records[0]))) {
		return;
	}
	return count;
}

/** A clear complete page returns its own active count, never a sum of two observations. */
function checkSeasonQueue(
	body: unknown,
	target: SonarrOfferTarget,
): number | "scope-conflict" | SeasonQueueFailure {
	if (!body || typeof body !== "object") return "incomplete-page";
	const count = readQueueCount(body);
	const records: unknown = Reflect.get(body, "records");
	if (count !== undefined && count > SEASON_QUEUE_SIZE) return "row-limit";
	if (
		count === undefined ||
		Reflect.get(body, "page") !== 1 ||
		Reflect.get(body, "pageSize") !== SEASON_QUEUE_SIZE ||
		!Array.isArray(records) ||
		records.length !== count
	) {
		return "incomplete-page";
	}
	const seen = new Set<number>();
	const downloadScopes = new Map<string, string>();
	const episodeScopes = new Map<number, string>();
	const members = new Set("episodeIds" in target ? target.episodeIds : [target.episodeId]);
	let conflict = false;
	let active = 0;
	for (const entry of records) {
		const row = readSonarrQueueTarget("v3", entry);
		if (row.kind === "unknown" || seen.has(row.queueId) || row.episodes.length !== 1)
			return "invalid-identity";
		if (ACTIVE_STATUSES.includes(entry.status)) active++;
		const { queueId: id, seriesId: series } = row;
		const { id: episode, seasonNumber: season } = row.episodes[0]!;
		// A proven pending release has a queue identity but no download yet.
		// Do not group unrelated pending rows under a shared missing download ID.
		const scope = `${series}/${season}`;
		const knownScope = row.kind === "matched" ? downloadScopes.get(row.downloadId) : undefined;
		const knownEpisodeScope = episodeScopes.get(episode);
		if (
			(knownScope !== undefined && knownScope !== scope) ||
			(knownEpisodeScope !== undefined && knownEpisodeScope !== scope)
		) {
			return "ambiguous-identity";
		}
		seen.add(id);
		if (row.kind === "matched") downloadScopes.set(row.downloadId, scope);
		episodeScopes.set(episode, scope);
		if (members.has(episode) || (series === target.seriesId && season === target.seasonNumber)) {
			conflict = true;
		}
	}
	return conflict ? "scope-conflict" : active;
}

function unsettledMarkedClaim(marker: CommittedSonarrDispatchMarker, marked: CommittedOffer) {
	return {
		...claimIdentity(marker.operationId, marked.request),
		phase: "DISPATCH_MARKED",
		markedAtMs: marked.markedAtMs,
		acknowledgedAtMs: null,
		providerCommandId: null,
		providerStatus: null,
	} as const satisfies Prisma.HuntDispatchClaimWhereInput;
}

async function assertOfferControl(tx: Prisma.TransactionClient, marked: CommittedOffer) {
	const { request, budgetResetAtMs } = marked;
	const control = await tx.huntDispatchControl.findUnique({
		where: { ...controlIdentity(request), budgetResetAtMs },
		select: { id: true },
	});
	if (!control || !canEnterSonarrMissingTransport(request, budgetResetAtMs)) {
		throw new Error("Hunting local authority or allowance unavailable");
	}
}

async function checkCurrentOffer(tx: Prisma.TransactionClient, marked: CommittedOffer) {
	await assertOfferControl(tx, marked);
	return await loadCurrentSonarrContext(tx, marked.request);
}

async function readFinalQueue(
	prisma: HuntAdmissionDatabase,
	marked: CommittedOffer,
	runtime: RestoreRuntime,
	factory: Pick<ArrClientFactory, "rawRequest">,
	instance: Awaited<ReturnType<typeof checkCurrentOffer>>["instance"],
	path: string,
	deadline: number,
	observation?: OverlapObservation,
) {
	let reply: Promise<Response> | undefined;
	let open = true;
	try {
		await prisma.$transaction(async (tx) => {
			await lockSonarrHuntParent(tx, marked.request, deadline);
			await assertOfferControl(tx, marked);
			assertRestoreRuntimeTicket(runtime);
			if (!open) return;
			if (observation) observation.reason = "deadline";
			const timeout = remainingMs(deadline);
			if (observation) {
				observation.reason = "request-rejected";
				observation.rawRequestInvoked = true;
			}
			reply = factory.rawRequest(instance, path, { method: "GET", redirect: "error", timeout });
			// A quick failed response can precede database settlement.
			void reply.catch(() => {});
		}, transactionOptions(deadline));
	} catch (error) {
		open = false;
		if (observation && reply) observation.reason = "queue-ordering";
		// No caller will consume this response after an unconfirmed ordering
		// transaction. Close its stream before releasing Restore admission.
		const discarded = await reply?.catch(() => undefined);
		await discarded?.body?.cancel().catch(() => {});
		throw error;
	} finally {
		open = false;
	}
	if (!reply) throw new Error("Hunting queue entry ended");
	return await reply;
}

/**
 * Offer once under an independent native Restore operation. Replacement can
 * refuse a new operation or drain an admitted one through transport settlement.
 */
export async function offerMarkedSonarrMissingEpisode(
	prisma: HuntAdmissionDatabase,
	marker: CommittedSonarrDispatchMarker,
	factory: Pick<ArrClientFactory, "rawRequest">,
	runtime: RestoreRuntime,
	admission: "independent" | "existing",
	revalidateTarget: () => Promise<boolean>,
) {
	const marked = committedMarkers.get(marker);
	if (!marked || marked.prisma !== prisma || !committedMarkers.delete(marker)) return held;
	const { request, budgetResetAtMs } = marked;
	const { target } = request;
	const season = "episodeIds" in target;
	let attempted = false;
	// Reporting only. Capture evidence from this attempt's final queue read.
	let queueEvidence: FinalQueueEvidence | undefined;
	// Only the consumer of this in-memory marker has no-send evidence.
	const retireUnsent = async () => {
		if (attempted) return unknown;
		const retired = await retireNoSendClaim(
			prisma,
			runtime,
			request,
			unsettledMarkedClaim(marker, marked),
			performance.now() + NO_SEND_CLEANUP_MS,
		);
		return retired ? ({ kind: "not-offered" } as const) : held;
	};
	try {
		const work = async () => {
			await assertRestoreRuntimeOperation(runtime);
			// A successful, low sample may expire during local validation.
			// Only this case can purchase one more observation.
			for (let read = 0; read < 2; read++) {
				let stillWanted = false;
				let resetAtMs: bigint | undefined;
				try {
					stillWanted = await revalidateTarget();
				} catch (error) {
					if (error instanceof SonarrMissingOfferBudgetExhausted) resetAtMs = error.resetAtMs;
				}
				if (!stillWanted) {
					const outcome = await retireUnsent();
					return { ...outcome, scopeEvidence: "unverifiable" as const, resetAtMs };
				}
				const { instance, queueThreshold } =
					read === 0
						? await prisma.$transaction(
								(tx) => checkCurrentOffer(tx, marked),
								transactionOptions(entryDeadline(request)),
							)
						: await reserveSonarrMissingRead(prisma, request, budgetResetAtMs, 2);
				if (!Number.isSafeInteger(queueThreshold) || queueThreshold < 0)
					return await retireUnsent();
				const queueDeadline = Math.min(
					entryDeadline(request),
					performance.now() + MAX_QUEUE_AGE_MS,
				);
				await assertRestoreRuntimeOperation(runtime);
				if (!canEnterSonarrMissingTransport(request, budgetResetAtMs)) return await retireUnsent();
				queueEvidence = { kind: "active-unverifiable" };
				let count: number | undefined;
				try {
					const response = await readFinalQueue(
						prisma,
						marked,
						runtime,
						factory,
						instance,
						ACTIVE_QUEUE_PATH,
						queueDeadline,
					);
					const body = await readBoundedHuntSonarrResponse(
						response,
						200,
						queueDeadline,
						MAX_ACTIVE_QUEUE_BYTES,
					);
					count = readActiveQueueCount(body);
				} catch {
					// No command was offered. The count remains unverified.
				}
				if (count === undefined) return await retireUnsent();
				queueEvidence = undefined;
				if (queueThreshold > 0 && count >= queueThreshold) {
					queueEvidence = { kind: "at-limit", count, threshold: queueThreshold };
					return await retireUnsent();
				}

				// The configured active count excludes completed items waiting for import.
				// Require one complete unfiltered page. Sonarr does not snapshot across pages.
				await assertRestoreRuntimeOperation(runtime);
				if (!canEnterSonarrMissingTransport(request, budgetResetAtMs)) return await retireUnsent();
				if (performance.now() >= queueDeadline) continue;
				const observation: OverlapObservation = {
					rawRequestInvoked: false,
					reason: "queue-ordering",
				};
				queueEvidence = { kind: "unverifiable", overlap: observation };
				const overlapResponse = await readFinalQueue(
					prisma,
					marked,
					runtime,
					factory,
					instance,
					SEASON_OVERLAP_QUEUE_PATH,
					queueDeadline,
					observation,
				);
				observation.reason = "body-read";
				const responseObservation: { failure?: SonarrResponseFailure } = {};
				const overlap = await readBoundedHuntSonarrResponse(
					overlapResponse,
					200,
					queueDeadline,
					MAX_SEASON_QUEUE_BYTES,
					responseObservation,
				);
				const status = checkSeasonQueue(overlap, target);
				if (status === "scope-conflict") {
					queueEvidence = { kind: status };
					return await retireUnsent();
				}
				if (typeof status !== "number") {
					observation.reason = responseObservation.failure ?? status;
					return await retireUnsent();
				}
				// This later independent observation may already show a full queue.
				if (queueThreshold > 0 && status >= queueThreshold) {
					queueEvidence = { kind: "at-limit", count: status, threshold: queueThreshold };
					return await retireUnsent();
				}
				queueEvidence = undefined;

				await assertRestoreRuntimeOperation(runtime);
				if (performance.now() >= queueDeadline) continue;
				let replyPromise: Promise<Response | null> | undefined;
				let entryOpen = true;
				let orderingCommitted = false;
				try {
					await prisma.$transaction(
						async (tx) => {
							const { instance } = await acquireSonarrHuntParent(tx, request);
							await assertOfferControl(tx, marked);
							assertRestoreRuntimeTicket(runtime);
							if (!entryOpen || performance.now() >= queueDeadline) return;
							const timeout = remainingMs(request.operationDeadline);

							// Settings take the same parent lock before writing. Only
							// entry is ordered; rawRequest calls fetch before its
							// first await. Response and settlement stay outside.
							attempted = true;
							replyPromise = factory
								.rawRequest(instance, "/api/v3/command", {
									method: "POST",
									redirect: "error",
									timeout,
									body: season
										? {
												name: "SeasonSearch",
												seriesId: target.seriesId,
												seasonNumber: target.seasonNumber,
											}
										: { name: "EpisodeSearch", episodeIds: [target.episodeId] },
								})
								.catch(() => null);
						},
						transactionOptions(entryDeadline(request)),
					);
					orderingCommitted = true;
				} catch (error) {
					// A lost local commit is not no-send proof. Join the
					// started response before releasing the runtime operation.
					if (!replyPromise) throw error;
				} finally {
					entryOpen = false;
				}
				if (!replyPromise) continue;
				const reply = await replyPromise;
				if (!reply) return unknown;
				const receipt = season
					? await readSonarrSeasonSearchResponse(
							reply,
							target.seriesId,
							target.seasonNumber,
							request.operationDeadline,
						)
					: await readSonarrEpisodeSearchResponse(
							reply,
							target.episodeId,
							request.operationDeadline,
						);
				if (!orderingCommitted || receipt.kind === "unknown") return unknown;
				return await settleSonarrMissingReceipt(marker, marked, receipt);
			}
			return await retireUnsent();
		};
		const guarded = () => work().catch(retireUnsent);
		const outcome = await (admission === "existing"
			? guarded()
			: runtime.runIndependentOperation(guarded));
		if (queueEvidence && (outcome.kind === "held" || outcome.kind === "not-offered")) {
			return { ...outcome, queueEvidence };
		}
		return outcome;
	} catch {
		// A lost DB result cannot certify retirement. A possible HTTP send
		// keeps its separate unknown result even if local settlement fails.
		if (attempted) return unknown;
		return queueEvidence ? { ...held, queueEvidence } : held;
	}
}

async function settleSonarrMissingReceipt(
	marker: CommittedSonarrDispatchMarker,
	marked: CommittedOffer,
	receipt: Extract<
		Awaited<ReturnType<typeof readSonarrEpisodeSearchResponse>>,
		{ kind: "acknowledged" }
	>,
) {
	const { prisma, request, markedAtMs } = marked;
	const unknown = { kind: "unknown" } as const;
	try {
		await prisma.$transaction(async (tx) => {
			await acquireSonarrHuntParent(tx, request);
			const acknowledgedAtMs = BigInt(Date.now());
			if (acknowledgedAtMs < markedAtMs) throw new Error("Hunting receipt time changed");
			const settled = await tx.huntDispatchClaim.updateMany({
				where: unsettledMarkedClaim(marker, marked),
				data: {
					phase: "ACKNOWLEDGED",
					acknowledgedAtMs,
					providerCommandId: receipt.commandId,
					providerStatus: receipt.providerStatus,
				},
			});
			if (settled.count !== 1) throw new Error("Hunting receipt authority changed");
			remainingMs(request.operationDeadline);
		}, transactionOptions(request.operationDeadline));
		remainingMs(request.operationDeadline);
		return receipt;
	} catch {
		// A lost commit response does not prove rollback or permit another offer.
		return unknown;
	}
}
