import { createHash } from "node:crypto";
import { createArrServiceFingerprint } from "../arr/service-fingerprint.js";
import type { Prisma } from "../prisma.js";

export type HuntWitnessClient = Pick<Prisma.TransactionClient, "serviceInstance" | "huntConfig">;

const connection = {
	id: true,
	userId: true,
	service: true,
	enabled: true,
	connectionGeneration: true,
	baseUrl: true,
	encryptedApiKey: true,
	encryptionIv: true,
	encryptedHttpAuthCredentials: true,
	httpAuthEncryptionIv: true,
} as const satisfies Prisma.ServiceInstanceSelect;

const missingPolicy = {
	id: true,
	huntMissingEnabled: true,
	missingBatchSize: true,
	missingIntervalMins: true,
	hourlyApiCap: true,
	queueThreshold: true,
	filterLogic: true,
	monitoredOnly: true,
	includeTags: true,
	excludeTags: true,
	includeQualityProfiles: true,
	excludeQualityProfiles: true,
	includeStatuses: true,
	yearMin: true,
	yearMax: true,
	ageThresholdDays: true,
	preferSeasonPacks: true,
	researchAfterDays: true,
} as const satisfies Prisma.HuntConfigSelect;

type MissingPolicyField = keyof typeof missingPolicy;
const policyFields = (Object.keys(missingPolicy) as MissingPolicyField[]).sort();

function digest(fields: readonly unknown[]): string {
	return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** Disabled peers are relevant to alias checks, but cannot authorize a hunt. */
export async function readSavedSonarrConnection(
	client: HuntWitnessClient,
	ownerId: string,
	instanceId: string,
) {
	// The durable allowance supplies send authority. Resolve only its requested
	// connection here so saving another record cannot redirect a running hunt.
	const current = await client.serviceInstance.findUnique({
		where: { id: instanceId, userId: ownerId, service: "SONARR" },
		select: connection,
	});
	if (
		current?.service !== "SONARR" ||
		current.id !== instanceId ||
		current.userId !== ownerId ||
		!Number.isSafeInteger(current.connectionGeneration) ||
		current.connectionGeneration < 0
	) {
		return null;
	}

	let fingerprint: string;
	try {
		fingerprint = createArrServiceFingerprint(current);
	} catch {
		return null;
	}

	return {
		instance: current,
		connectionWitness: digest([fingerprint, current.connectionGeneration]),
	};
}

export async function readSonarrMissingConnection(
	client: HuntWitnessClient,
	ownerId: string,
	instanceId: string,
) {
	const saved = await readSavedSonarrConnection(client, ownerId, instanceId);
	return saved?.instance.enabled ? saved : null;
}

export function isScheduledSonarrMissingDue(lastMissingHunt: Date | null, intervalMins: number) {
	return (
		Number.isSafeInteger(intervalMins) &&
		intervalMins > 0 &&
		Date.now() - (lastMissingHunt?.getTime() ?? 0) >= intervalMins * 60_000
	);
}

/** Observe local authority inputs only. No remote identity or send permission is implied. */
export async function readSonarrMissingDispatchContext(
	client: HuntWitnessClient,
	ownerId: string,
	instanceId: string,
) {
	const bound = await readSonarrMissingConnection(client, ownerId, instanceId);
	if (!bound) return null;
	const policy = await client.huntConfig.findUnique({
		where: { instanceId },
		select: { ...missingPolicy, lastMissingHunt: true },
	});
	if (!policy?.monitoredOnly) return null;
	const { lastMissingHunt, ...settings } = policy;
	return {
		instance: bound.instance,
		policy: settings,
		lastMissingHunt,
		queueThreshold: policy.queueThreshold,
		witnesses: {
			connectionWitness: bound.connectionWitness,
			policyWitness: digest(policyFields.map((field) => policy[field])),
			hourlyApiCap: policy.hourlyApiCap,
			scheduledMissingEnabled: policy.huntMissingEnabled,
			researchAfterDays: policy.researchAfterDays,
		},
	};
}

export async function readSonarrMissingDispatchWitness(
	client: HuntWitnessClient,
	ownerId: string,
	instanceId: string,
) {
	return (await readSonarrMissingDispatchContext(client, ownerId, instanceId))?.witnesses ?? null;
}
