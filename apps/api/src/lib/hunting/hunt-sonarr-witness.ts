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

export type HuntProvider = "SONARR" | "RADARR";
export type AdditionalHunt = Readonly<
	{ provider: "RADARR"; mode: "missing" | "upgrade" } | { provider: "SONARR"; mode: "upgrade" }
>;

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
	provider: HuntProvider = "SONARR",
) {
	// The durable allowance supplies send authority. Resolve only its requested
	// connection here so saving another record cannot redirect a running hunt.
	const current = await client.serviceInstance.findUnique({
		where: { id: instanceId, userId: ownerId, service: provider },
		select: connection,
	});
	if (
		current?.service !== provider ||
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
	provider: HuntProvider = "SONARR",
) {
	const saved = await readSavedSonarrConnection(client, ownerId, instanceId, provider);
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
	scope?: AdditionalHunt,
) {
	const bound = await readSonarrMissingConnection(client, ownerId, instanceId, scope?.provider);
	if (!bound) return null;
	const policy = await client.huntConfig.findUnique({
		where: { instanceId },
		select: {
			...missingPolicy,
			lastMissingHunt: true,
			huntUpgradesEnabled: true,
			upgradeBatchSize: true,
			upgradeIntervalMins: true,
			upgradeSearchAll: true,
			lastUpgradeHunt: true,
		},
	});
	if (!policy?.monitoredOnly) return null;
	const { lastMissingHunt, lastUpgradeHunt, ...settings } = policy;
	const upgrade = scope?.mode === "upgrade";
	// Preserve the existing Missing witness and cursor exactly. New policies
	// include the provider, mode and their own settings, never last-run times.
	const fields = policyFields
		.filter(
			(field) =>
				!upgrade ||
				![
					"huntMissingEnabled",
					"missingBatchSize",
					"missingIntervalMins",
					"preferSeasonPacks",
				].includes(field),
		)
		.map((field) => policy[field]);
	if (scope) fields.push(scope.provider, scope.mode);
	if (upgrade)
		fields.push(
			policy.huntUpgradesEnabled,
			policy.upgradeIntervalMins,
			policy.upgradeBatchSize,
			policy.upgradeSearchAll,
		);
	return {
		instance: bound.instance,
		policy: settings,
		lastMissingHunt,
		lastUpgradeHunt,
		queueThreshold: policy.queueThreshold,
		witnesses: {
			connectionWitness: bound.connectionWitness,
			policyWitness: digest(fields),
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
	scope?: AdditionalHunt,
) {
	return (
		(await readSonarrMissingDispatchContext(client, ownerId, instanceId, scope))?.witnesses ?? null
	);
}
