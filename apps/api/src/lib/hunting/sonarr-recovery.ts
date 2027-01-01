import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
	assertRestoreRuntimeOperation,
	assertRestoreRuntimeTicket,
	requireRestoreRuntimeDestination,
} from "../backup/restore-runtime-admission.js";
import type { HuntDispatchClaim, HuntDispatchControl, Prisma } from "../prisma.js";
import { lockSearchGrabConnectionRow } from "../search/grab-repository.js";
import {
	distinctSonarrEnrollment,
	newQuietEnd,
	observeRecoveredSonarrHold,
	validControl,
	validReset,
} from "./hunt-sonarr-enrollment.js";
import { readSonarrMissingConnection } from "./hunt-sonarr-witness.js";
import { readBoundedHuntSonarrResponse } from "./sonarr-episode-search-receipt.js";
import { isSupportedSonarrMissingVersion } from "./sonarr-missing-version.js";

export const recoveryRequest = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("challenge") }),
	z.strictObject({
		action: z.literal("confirm"),
		challengeId: z.string().regex(/^[a-f0-9]{32}$/),
		confirm: z.literal("re-enroll-sonarr"),
	}),
]);

const lifetime = 5 * 60_000;
const approvalLifetime = 15 * 60_000;
const transaction = { isolationLevel: "Serializable", timeout: 5_000 } as const;
const operationId = z.uuidv4();
const witness = /^[0-9a-f]{64}$/;
const status = z.object({ appName: z.literal("Sonarr"), version: z.string() });
const tags = z.array(
	z.object({
		id: z.number().int().positive().max(2147483647),
		label: z
			.string()
			.min(1)
			.refine((label) => label === label.trim()),
	}),
);
const unavailable = "Cannot establish a single previous Sonarr binding for this owner.";
const changed = "The recovery challenge expired, was used, or no longer matches the saved state.";
const unverified = "Could not verify the temporary tag on the saved Sonarr server.";
class Refusal extends Error {}

function requireEvidence(value: unknown, message = unavailable): asserts value {
	if (!value) throw new Refusal(message);
}

// No receipt can be reassigned or retired by recovery. An acknowledgement
// remains a peer's history, even when the operator retained the same database.
function settled(claim: HuntDispatchClaim, row: HuntDispatchControl, ownerId: string) {
	const { phase, reservedAtMs, markedAtMs, acknowledgedAtMs, providerCommandId, providerStatus } =
		claim;
	if (
		claim.provider !== "SONARR" ||
		claim.ownerId !== ownerId ||
		claim.incarnation !== row.incarnation ||
		!operationId.safeParse(claim.operationId).success ||
		claim.instanceId !== row.boundInstanceId ||
		claim.connectionWitness !== row.boundConnectionWitness ||
		!witness.test(claim.policyWitness) ||
		claim.authorityEpoch <= 0n ||
		claim.authorityEpoch > row.authorityEpoch ||
		!validReset(reservedAtMs) ||
		(markedAtMs !== null && (!validReset(markedAtMs) || markedAtMs < reservedAtMs)) ||
		claim.seriesId <= 0 ||
		!(claim.target === "EPISODE"
			? claim.episodeId > 0 && claim.seasonNumber >= 0
			: claim.target === "SEASON" && claim.seasonNumber > 0 && claim.episodeId === -1)
	)
		return false;
	if (phase === "PROVEN_NOT_OFFERED")
		return acknowledgedAtMs === null && providerCommandId === null && providerStatus === null;
	return (
		phase === "ACKNOWLEDGED" &&
		markedAtMs !== null &&
		validReset(acknowledgedAtMs) &&
		acknowledgedAtMs >= markedAtMs &&
		providerCommandId !== null &&
		providerCommandId > 0 &&
		providerStatus !== null &&
		["queued", "started", "completed", "failed", "aborted", "cancelled", "orphaned"].includes(
			providerStatus,
		)
	);
}

type Binding = { ownerId: string; instanceId: string; destination: string };

// Protocol 2 is the sole Sonarr slot from v2.25.4. A mixed slot has no
// provider column and cannot safely be inferred from a new connection.
async function snapshot(
	tx: Prisma.TransactionClient,
	{ ownerId, instanceId, destination }: Binding,
) {
	const rows = await tx.huntDispatchControl.findMany({ take: 2 });
	const row = rows[0];
	requireEvidence(
		rows.length === 1 &&
			row &&
			row.id === 1 &&
			row.protocolVersion === 2 &&
			row.lastRestoreId === null &&
			row.incarnation === destination &&
			row.boundInstanceId &&
			row.boundInstanceId === row.boundInstanceId.trim() &&
			row.boundConnectionWitness &&
			witness.test(row.boundConnectionWitness) &&
			validControl(row) &&
			row.reservedReads >= row.reservedOffers &&
			validReset(row.budgetResetAtMs) &&
			row.authorityEpoch > 0n &&
			row.authorityEpoch + 2n < 9_223_372_036_854_775_807n,
	);
	const saved = await readSonarrMissingConnection(tx, ownerId, instanceId);
	requireEvidence(saved && saved.connectionWitness !== row.boundConnectionWitness);
	const users = await tx.user.findMany({
		select: { id: true, createdAt: true, mustChangePassword: true, lockedUntil: true },
		take: 2,
	});
	const peers = await tx.serviceInstance.findMany({
		where: { OR: [{ service: "SONARR" }, { id: row.boundInstanceId }] },
		select: { id: true },
		take: 2,
	});
	requireEvidence(
		users.length === 1 &&
			users[0]?.id === ownerId &&
			peers.length === 1 &&
			peers[0]?.id === instanceId,
	);
	const policy = await tx.huntConfig.findUnique({
		where: { instanceId, instance: { userId: ownerId } },
	});
	requireEvidence(
		policy && !policy.huntMissingEnabled && !policy.huntUpgradesEnabled,
		"Create the Hunting configuration and turn off both scheduled hunts before recovery.",
	);
	// A movie receipt is inconsistent with a single, never-promoted Sonarr slot.
	requireEvidence(!(await tx.huntMovieDispatchClaim.findFirst({ select: { operationId: true } })));
	const digest = createHash("sha256");
	const include = (data: unknown) =>
		digest.update(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
	include([row, ownerId, instanceId, saved.connectionWitness, saved.instance.baseUrl, policy]);
	let identified = row.boundInstanceId === instanceId;
	let offset: string | undefined;
	let offers = 0;
	let hasClaims = false;
	for (;;) {
		const claims = await tx.huntDispatchClaim.findMany({
			where: offset ? { operationId: { gt: offset } } : {},
			orderBy: { operationId: "asc" },
			take: 256,
		});
		for (const claim of claims) {
			hasClaims = true;
			requireEvidence(
				settled(claim, row, ownerId),
				"Unresolved or inconsistent Hunting history prevents recovery.",
			);
			if (claim.authorityEpoch === row.authorityEpoch) {
				identified = true;
				offers++;
			}
			include(claim);
		}
		if (claims.length < 256) break;
		offset = claims[claims.length - 1]!.operationId;
	}
	requireEvidence(offers >= row.reservedOffers);
	// A replacement account could be the only account. A deleted ID with no
	// receipts needs separate host approval for a new enrollment, never an
	// inference that this user owned the original connection.
	if (!identified) {
		const user = users[0];
		requireEvidence(
			!hasClaims &&
				!user.mustChangePassword &&
				(!user.lockedUntil || user.lockedUntil.getTime() <= Date.now()) &&
				!(await tx.huntModeCursor.findFirst({ select: { instanceId: true } })) &&
				!(await tx.huntDispatchCursor.findFirst({
					where: {
						OR: [
							{ instanceId: { not: row.boundInstanceId } },
							{ incarnation: { not: destination } },
							{ connectionWitness: { not: row.boundConnectionWitness } },
							{ authorityEpoch: { lte: 0n } },
							{ authorityEpoch: { gt: row.authorityEpoch } },
						],
					},
					select: { instanceId: true },
				})),
		);
		include(user);
	}
	return { row, saved, fingerprint: digest.digest("hex"), needsApproval: !identified };
}

type DeploymentApproval = { value: string; boot: number; start: number };

function approvalValue(fingerprint: string, issued: number) {
	const digest = createHash("sha256")
		.update(JSON.stringify(["arr-dashboard/sonarr/fresh-enrollment/v1", issued, fingerprint]))
		.digest("hex");
	return `v1.${issued}.${digest}`;
}

function approvalExpiry(approval: DeploymentApproval, fingerprint: string) {
	const issued = Number(approval.value.split(".")[1]);
	const elapsed = performance.now() - approval.start;
	const now = Date.now();
	const expires = issued + approvalLifetime;
	requireEvidence(
		issued <= approval.boot &&
			now >= approval.boot &&
			now < expires &&
			elapsed >= 0 &&
			approval.boot + elapsed < expires &&
			approval.value === approvalValue(fingerprint, issued),
		"Deployment approval expired or no longer matches. Remove it and restart before requesting a new one.",
	);
	return expires;
}

type Challenge = {
	approval?: DeploymentApproval;
	challengeId: string;
	tag: string;
	fingerprint: string;
	issued: number;
	start: number;
};

function checkFresh(proof: Challenge) {
	if (proof.approval) approvalExpiry(proof.approval, proof.fingerprint);
	const wall = Date.now() - proof.issued;
	const elapsed = performance.now() - proof.start;
	requireEvidence(wall >= 0 && wall < lifetime && elapsed >= 0 && elapsed < lifetime, changed);
}

async function recover(app: FastifyInstance, binding: Binding, proof: Challenge) {
	const { prisma, restoreRuntime } = app;
	const checkBinding = async (tx: Prisma.TransactionClient) => {
		const current = await snapshot(tx, binding);
		requireEvidence(
			current.fingerprint === proof.fingerprint && current.needsApproval === !!proof.approval,
			changed,
		);
		checkFresh(proof);
		return current;
	};
	// Never hold a DB lock over a provider read. Never send the expected
	// tag, challenge ID or a user-selected path to the provider.
	const deadline = performance.now() + 10_000;
	const read = async (path: string, limit: number) => {
		const { saved } = await prisma.$transaction(checkBinding, transaction);
		await assertRestoreRuntimeOperation(restoreRuntime);
		checkFresh(proof);
		const timeout = Math.floor(deadline - performance.now());
		requireEvidence(timeout > 0, unverified);
		try {
			const response = await app.arrClientFactory.rawRequest(saved.instance, path, {
				method: "GET",
				redirect: "error",
				headers: { "Cache-Control": "no-cache, no-store" },
				timeout,
			});
			return await readBoundedHuntSonarrResponse(response, 200, deadline, limit);
		} catch {
			throw new Refusal(unverified);
		}
	};
	const server = status.safeParse(await read("/api/v3/system/status", 64 * 1024));
	requireEvidence(
		server.success && isSupportedSonarrMissingVersion(server.data.version),
		unverified,
	);
	const inventory = tags.safeParse(await read("/api/v3/tag", 256 * 1024));
	requireEvidence(
		inventory.success &&
			new Set(inventory.data.map((t) => t.id)).size === inventory.data.length &&
			new Set(inventory.data.map((t) => t.label.toLowerCase())).size === inventory.data.length &&
			inventory.data.filter((t) => t.label === proof.tag).length === 1,
		unverified,
	);

	requireEvidence(
		(await requireRestoreRuntimeDestination(restoreRuntime)) === binding.destination,
		changed,
	);
	const held = await prisma.$transaction(async (tx) => {
		const lock = await tx.huntDispatchControl.updateMany({
			where: { id: 1 },
			data: { authorityEpoch: { increment: 0n } },
		});
		requireEvidence(lock.count === 1, changed);
		await lockSearchGrabConnectionRow(tx, binding.ownerId, binding.instanceId);
		const { row, saved } = await checkBinding(tx);
		const data = {
			// Older readers cannot enforce overlap across a changed binding.
			// Fence them even if they restart and read the new epoch.
			protocolVersion: 4,
			state: "HELD" as const,
			authorityEpoch: row.authorityEpoch + 1n,
			boundInstanceId: binding.instanceId,
			boundConnectionWitness: saved.connectionWitness,
			budgetResetAtMs: newQuietEnd(BigInt(Date.now()), row.budgetResetAtMs),
		};
		const next = { ...row, ...data };
		requireEvidence(
			await distinctSonarrEnrollment(
				tx,
				{ ...binding, connectionWitness: saved.connectionWitness, encryptor: app.encryptor },
				[next],
			),
			changed,
		);
		assertRestoreRuntimeTicket(restoreRuntime);
		const result = await tx.huntDispatchControl.updateMany({ where: row, data });
		requireEvidence(result.count === 1, changed);
		assertRestoreRuntimeTicket(restoreRuntime);
		checkFresh(proof);
		requireEvidence(performance.now() < deadline, unverified);
		return next;
	}, transaction);
	observeRecoveredSonarrHold(held);
	return {
		state: held.state,
		queued: false,
		nextEligibleAt: new Date(Number(held.budgetResetAtMs)).toISOString(),
	};
}

export function createSonarrRecovery(app: FastifyInstance) {
	// Capture only the deployment value supplied at boot. The request cannot set it.
	const value = app.config?.HUNT_SONARR_RECOVERY_APPROVAL;
	const startup = value ? { value, boot: Date.now(), start: performance.now() } : undefined;
	// One outstanding challenge for the installation. Consumed before the
	// first await. Restart, rejection or an uncertain commit never retries it.
	let pending: Challenge | undefined;
	let busy = false;
	return async (ownerId: string, instanceId: string, input: z.infer<typeof recoveryRequest>) => {
		if (busy) return { error: changed };
		busy = true;
		try {
			const proof = pending;
			if (input.action === "confirm") {
				requireEvidence(proof && input.challengeId === proof.challengeId, changed);
				pending = undefined;
			}
			return await app.restoreRuntime.runIndependentOperation(async () => {
				const destination = await requireRestoreRuntimeDestination(app.restoreRuntime);
				const binding = { ownerId, instanceId, destination };
				if (input.action === "challenge") {
					const { fingerprint, needsApproval } = await app.prisma.$transaction(
						(tx) => snapshot(tx, binding),
						transaction,
					);
					const issued = Date.now();
					const approval = needsApproval ? startup : undefined;
					if (needsApproval && !approval) {
						return {
							error: "The deployment administrator must approve a fresh enrollment at startup.",
							deploymentApproval: approvalValue(fingerprint, issued),
							approvalExpiresAt: new Date(issued + approvalLifetime).toISOString(),
						};
					}
					const expires = approval
						? Math.min(issued + lifetime, approvalExpiry(approval, fingerprint))
						: issued + lifetime;
					pending = {
						fingerprint,
						approval,
						challengeId: randomBytes(16).toString("hex"),
						tag: `arr-hunt-${randomBytes(16).toString("hex")}`,
						issued,
						start: performance.now(),
					};
					return {
						challengeId: pending.challengeId,
						tag: pending.tag,
						expiresAt: new Date(expires).toISOString(),
					};
				}
				requireEvidence(proof, changed);
				return recover(app, binding, proof);
			});
		} catch (error) {
			if (error instanceof Refusal) return { error: error.message };
			return {
				error:
					"Recovery could not be confirmed. Check Hunting status before taking further action.",
			};
		} finally {
			busy = false;
		}
	};
}
