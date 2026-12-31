import { z } from "zod";
import { buildArrRawRequestUrl } from "../arr/client-factory.js";
import { createArrServiceFingerprint } from "../arr/service-fingerprint.js";
import { ConflictError } from "../errors.js";
import { retireSonarrPreparationsForConnectionChange } from "../hunting/hunt-sonarr-admission.js";
import type { Prisma, PrismaClientInstance, ServiceInstance } from "../prisma.js";
import { lockSearchGrabConnectionRow } from "./grab-repository.js";

type ConnectionSnapshot = Pick<
	ServiceInstance,
	| "id"
	| "service"
	| "enabled"
	| "baseUrl"
	| "encryptedApiKey"
	| "encryptionIv"
	| "encryptedHttpAuthCredentials"
	| "httpAuthEncryptionIv"
>;
type ConnectionChanges = Partial<Omit<ConnectionSnapshot, "id">>;
const SONARR_BINDING_FIELDS = [
	"service",
	"enabled",
	"baseUrl",
	"encryptedApiKey",
	"encryptionIv",
	"encryptedHttpAuthCredentials",
	"httpAuthEncryptionIv",
] as const satisfies readonly (keyof ConnectionChanges)[];
function sameSonarrCommandEndpoint(current: ConnectionSnapshot, baseUrl: string): boolean {
	try {
		const commandPath = "/api/v3/command";
		// Bind the cosmetic exception to both the stored witness and the exact
		// request path. The witness trims all trailing slashes; transport trims one.
		return (
			createArrServiceFingerprint(current) ===
				createArrServiceFingerprint({ ...current, baseUrl }) &&
			new URL(buildArrRawRequestUrl(current.baseUrl, commandPath)).href ===
				new URL(buildArrRawRequestUrl(baseUrl, commandPath)).href
		);
	} catch {
		return false;
	}
}

const serializationRollback = z.object({
	code: z.literal("P2010"),
	meta: z.object({
		driverAdapterError: z.object({
			cause: z.object({
				kind: z.literal("TransactionWriteConflict"),
				originalCode: z.literal("40001"),
			}),
		}),
	}),
});

function connectionConflict(kind: "held" | "changed" | "unavailable") {
	return new ConflictError(
		kind === "held"
			? "This connection has an active or uncertain submission. Inspect its recorded status before changing its identity or deleting it; no submission was cancelled."
			: kind === "changed"
				? "The connection changed while this operation was starting. Review it before trying again."
				: "The connection write could not be safely established. Review its current state before trying again.",
		{ code: `SEARCH_GRAB_CONNECTION_${kind.toUpperCase()}` },
	);
}

/** No network await or automatic replay belongs in this short local transaction. */
export async function withSearchGrabConnectionTransaction<T>(
	prisma: PrismaClientInstance,
	operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
	try {
		return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
	} catch (error) {
		if (
			z.object({ code: z.literal("P2034") }).safeParse(error).success ||
			serializationRollback.safeParse(error).success
		)
			throw connectionConflict("changed");
		throw error;
	}
}

/** Recheck owner/binding and held state under the same row lock as new admission. */
export async function assertSearchGrabConnectionMutation(
	tx: Prisma.TransactionClient,
	options: {
		userId: string;
		expected: ConnectionSnapshot;
		changes?: ConnectionChanges;
		deleting?: boolean;
	},
): Promise<void> {
	const { expected, changes, userId } = options;
	const changesSonarrBinding =
		expected.service === "SONARR" &&
		(options.deleting || SONARR_BINDING_FIELDS.some((field) => field in (changes ?? {})));
	if (changesSonarrBinding) {
		// Use the same root-first order as Hunting reservation and marking.
		// A prepared claim still needs its original binding to prove no send.
		// A marked claim may already have taken effect upstream.
		await tx.huntDispatchControl.updateMany({
			where: { id: 1 },
			data: { authorityEpoch: { increment: 0n } },
		});
	}
	const current = await lockSearchGrabConnectionRow(tx, options.userId, options.expected.id);
	if (current.service === "SONARR" && expected.service !== "SONARR")
		throw connectionConflict("changed");
	if (changesSonarrBinding) {
		if (SONARR_BINDING_FIELDS.some((field) => current[field] !== expected[field]))
			throw connectionConflict("changed");
		const movesBinding =
			options.deleting ||
			SONARR_BINDING_FIELDS.some(
				(field) =>
					field !== "baseUrl" &&
					changes?.[field] !== undefined &&
					changes[field] !== current[field],
			) ||
			(changes?.baseUrl !== undefined &&
				changes.baseUrl !== current.baseUrl &&
				!sameSonarrCommandEndpoint(current, changes.baseUrl));
		if (movesBinding) {
			const unsettled = () =>
				tx.huntDispatchClaim.findFirst({
					where: {
						provider: "SONARR",
						ownerId: userId,
						instanceId: expected.id,
						phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
					},
					select: { phase: true },
				});
			const pending = await unsettled();
			if (
				pending &&
				(pending.phase !== "PREPARED" ||
					!(await retireSonarrPreparationsForConnectionChange(tx, userId, expected.id)) ||
					(await unsettled()))
			)
				throw new ConflictError(
					"This Sonarr connection has an unconfirmed Hunting submission. Its identity cannot change until that submission is settled.",
					{ code: "HUNTING_CONNECTION_HELD" },
				);
		}
	}
	const held = await tx.searchGrabClaim.findFirst({
		where: { userId: options.userId, serviceInstanceId: current.id },
		select: { attemptId: true },
	});
	const replacement = { ...current, ...options.changes };
	if (
		!held &&
		current.service !== "PROWLARR" &&
		options.expected.service !== "PROWLARR" &&
		replacement.service !== "PROWLARR"
	)
		return;
	let currentFingerprint: string, expectedFingerprint: string, replacementFingerprint: string;
	try {
		currentFingerprint = createArrServiceFingerprint(current);
		expectedFingerprint = createArrServiceFingerprint(options.expected);
		replacementFingerprint = createArrServiceFingerprint(replacement);
	} catch {
		throw connectionConflict("unavailable");
	}
	if (currentFingerprint !== expectedFingerprint || current.enabled !== options.expected.enabled)
		throw connectionConflict("changed");
	if (held && (options.deleting || replacementFingerprint !== currentFingerprint))
		throw connectionConflict("held");
}
