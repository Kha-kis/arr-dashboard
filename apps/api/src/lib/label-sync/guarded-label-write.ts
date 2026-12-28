import { createHash } from "node:crypto";
import {
	deriveActiveOperationKey,
	JellyfinMutationRepository,
	type MutationClaimInput,
} from "./jellyfin-mutation-repository.js";
import { isLabelSyncMutationAdmitted } from "./mutation-admission.js";
import type { DestWriterOpts } from "./strategy-types.js";

type Target = Pick<MutationClaimInput, "mediaType" | "tmdbId" | "targetItemId" | "libraryId">;
function hash(data: unknown) {
	return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

async function current({ prisma, rule, destInstance: destination, eligible }: DestWriterOpts) {
	if (!isLabelSyncMutationAdmitted(prisma)) return false;
	const policy = await prisma.labelSyncRule.findFirst({
		where: {
			id: rule.id,
			enabled: true,
			userId: rule.userId,
			sourceService: rule.sourceService,
			sourceInstanceId: rule.sourceInstanceId,
			sourceTagName: rule.sourceTagName,
			destService: rule.destService,
			destInstanceId: rule.destInstanceId,
			destTagName: rule.destTagName,
		},
		select: { id: true },
	});
	if (!policy) return false;
	const destinationStillMatches = await prisma.serviceInstance.findFirst({
		where: {
			id: destination.id,
			userId: rule.userId,
			enabled: true,
			service: destination.service,
			connectionGeneration: destination.connectionGeneration,
			identityGeneration: destination.identityGeneration,
			expectedIdentity: destination.expectedIdentity,
			identityStatus: destination.identityStatus,
			baseUrl: destination.baseUrl,
			encryptedApiKey: destination.encryptedApiKey,
			encryptionIv: destination.encryptionIv,
			encryptedHttpAuthCredentials: destination.encryptedHttpAuthCredentials,
			httpAuthEncryptionIv: destination.httpAuthEncryptionIv,
		},
		select: { id: true },
	});
	return (
		!!destinationStillMatches &&
		(!eligible || (await eligible())) &&
		isLabelSyncMutationAdmitted(prisma)
	);
}

async function intent(opts: DestWriterOpts, target: Target): Promise<MutationClaimInput> {
	const { rule, destInstance: dest } = opts;
	const provider = rule.destService;
	if (
		(provider !== "radarr" && provider !== "sonarr" && provider !== "plex") ||
		dest.id !== rule.destInstanceId ||
		dest.userId !== rule.userId ||
		dest.service !== provider.toUpperCase() ||
		!(await current(opts))
	)
		throw new Error("Label mutation is no longer eligible");
	return {
		userId: rule.userId,
		ruleId: rule.id,
		destinationInstanceId: dest.id,
		provider,
		...target,
		connectionGeneration: dest.connectionGeneration,
		identityGeneration: dest.identityGeneration,
		intentFingerprint: hash([
			provider,
			dest.id,
			dest.baseUrl,
			dest.expectedIdentity,
			target.mediaType,
			target.tmdbId,
			target.libraryId,
			target.targetItemId,
			rule.destTagName,
		]),
		ruleFingerprint: hash([
			rule.id,
			rule.sourceInstanceId,
			rule.sourceService,
			rule.sourceTagName,
			rule.destService,
			rule.destInstanceId,
			rule.destTagName,
		]),
		destinationTag: rule.destTagName,
	};
}

/** A positive, read-only follow-up can settle a lost response. Load active
 * keys once per rule, not once per already-labelled library row. Never use a
 * changed generation or a negative read to release a hold. Reconciliation
 * of an imported record observes the desired state without authorizing a send. */
export async function pendingLabelObservations(opts: DestWriterOpts) {
	const { prisma, rule } = opts;
	const pending = await prisma.labelSyncMutationAttempt.findMany({
		where: {
			userId: rule.userId,
			ruleId: rule.id,
			destinationInstanceId: rule.destInstanceId,
			status: { in: ["unknown", "restored-held"] },
			claimToken: null,
		},
		select: {
			id: true,
			activeOperationKey: true,
			tmdbId: true,
			libraryId: true,
			targetItemId: true,
			connectionGeneration: true,
			identityGeneration: true,
			intentFingerprint: true,
			ruleFingerprint: true,
		},
	});
	const keys = new Map(pending.map((row) => [row.activeOperationKey, row]));
	return async (target: Target, positive: () => Promise<boolean>) => {
		if (!keys.size) return;
		// Creation applies to the service. The historical key also contains
		// the first matching item. Reuse that original value after reordering.
		if (target.libraryId === "tags") {
			const tags = pending.filter(
				(row) => row.libraryId === "tags" && row.targetItemId === target.targetItemId,
			);
			if (tags.length !== 1) return;
			target = { ...target, tmdbId: tags[0]!.tmdbId };
		}
		const input = await intent(opts, target);
		const activeOperationKey = deriveActiveOperationKey(input);
		const previous = keys.get(activeOperationKey);
		if (
			!previous ||
			previous.connectionGeneration !== input.connectionGeneration ||
			previous.identityGeneration !== input.identityGeneration ||
			(previous.intentFingerprint !== input.intentFingerprint &&
				previous.intentFingerprint !== `native-v1:${input.intentFingerprint}:pending`) ||
			previous.ruleFingerprint !== input.ruleFingerprint
		)
			return;
		const repository = new JellyfinMutationRepository(prisma);
		const envelope = {
			id: previous.id,
			userId: input.userId,
			ruleId: input.ruleId,
			destinationInstanceId: input.destinationInstanceId,
			activeOperationKey,
		};
		const claim = await repository.acquireReconciliation(envelope);
		if (claim.kind !== "acquired") return;
		const v = claim.snapshot;
		let verified = false;
		try {
			verified =
				(v.status === "unknown" || v.status === "restored-held") &&
				v.provider === input.provider &&
				v.connectionGeneration === input.connectionGeneration &&
				v.identityGeneration === input.identityGeneration &&
				v.targetItemId === target.targetItemId &&
				v.libraryId === target.libraryId &&
				v.intentFingerprint === previous.intentFingerprint &&
				(v.status === "restored-held" || v.intentFingerprint === input.intentFingerprint) &&
				v.ruleFingerprint === input.ruleFingerprint &&
				(await current(opts)) &&
				(await positive()) &&
				(await current(opts));
		} catch {
			/* Missing proof keeps the operation held. */
		}
		const done = await repository.completeReconciliation({
			...envelope,
			claimToken: claim.claimToken,
			reconcileAttemptCount: claim.reconcileAttemptCount,
			snapshot: v,
			outcome: verified
				? { status: "verified", reasonCode: "applied" }
				: { status: "unknown", reasonCode: "reconciliation_unavailable" },
			lastObservedAt: verified ? new Date() : undefined,
		});
		if (!verified || done.kind !== "applied") throw new Error("Label response remains uncertain");
		keys.delete(activeOperationKey);
	};
}

/** All scheduled, manual, and item triggers share one durable write boundary.
 * Retry database work only inside the repository. Never retry the remote call.
 * A missing reply, inconclusive readback, or crash leaves an active operation.
 */
export async function guardedLabelWrite<T>(
	opts: DestWriterOpts,
	target: Target,
	send: () => Promise<T>,
	observed: (response: T) => Promise<boolean>,
	stillRequired?: () => Promise<boolean>,
) {
	const input = await intent(opts, target);
	const { prisma, rule, destInstance: dest } = opts;
	const { provider } = input;
	const repository = new JellyfinMutationRepository(prisma);
	const pending = { ...input, intentFingerprint: `native-v1:${input.intentFingerprint}:pending` };
	const claim =
		provider === "plex"
			? await repository.claimPhysicalTarget(pending, dest.expectedIdentity ?? "")
			: await repository.claim(pending);
	if (claim.kind !== "acquired") throw new Error("Label write is pending reconciliation");
	const envelope = {
		id: claim.id,
		userId: rule.userId,
		ruleId: rule.id,
		destinationInstanceId: dest.id,
		claimToken: claim.claimToken,
		activeOperationKey: claim.activeOperationKey,
	};
	const valid = await current(opts).catch(() => undefined);
	if (!valid) {
		const retired = await repository.completePreSend({
			...envelope,
			sendAttemptCount: 0,
			status: valid === undefined ? "failed" : "blocked",
			reasonCode: valid === undefined ? "provider_unavailable" : "rule_changed",
		});
		if (valid === undefined && retired.kind === "applied") opts.delivery?.readFailed();
		throw new Error("Label configuration could not be confirmed");
	}
	let undoOffer: (() => void) | undefined;
	const allowed = await repository.startIfCurrent(
		{ ...envelope, sendAttemptCount: 0 },
		async () => {
			if (stillRequired && !(await stillRequired())) return "target_changed";
			if (!(await current(opts))) return false;
			if (!opts.delivery) return true;
			const reserved = await opts.delivery.reserve(
				rule.id,
				target.targetItemId,
				(undo) => {
					undoOffer = undo;
				},
				claim.id,
			);
			return reserved && (await current(opts));
		},
		(readFailed) => {
			undoOffer?.();
			if (readFailed || undoOffer) opts.delivery?.readFailed();
		},
		// No remote reads follow the durable permission. Check the origin
		// again because a source can be replaced while the bind commits.
		async () =>
			(await repository.bindNativeSend(
				{ ...envelope, sendAttemptCount: 0 },
				provider,
				input.intentFingerprint,
			)) && (await current(opts)),
	);
	if (!allowed) throw new Error("Label claim superseded or no longer required");
	const sending = { ...envelope, sendAttemptCount: 1 };
	let response: T;
	try {
		response = await send();
		if (!(await observed(response))) throw new Error("Unconfirmed label write");
	} catch {
		await repository.completeSend({ ...sending, status: "unknown" });
		throw new Error("Label response requires reconciliation");
	}
	const done = await repository.completeSend({
		...sending,
		status: "verified",
		lastObservedAt: new Date(),
	});
	if (done.kind !== "applied") throw new Error("Label outcome could not be committed");
	return response;
}
