import { describe, expect, it, vi } from "vitest";
import {
	type HuntWitnessClient,
	readSonarrMissingDispatchWitness,
} from "../hunt-sonarr-witness.js";

const service = {
	id: "synthetic",
	userId: "owner",
	service: "SONARR",
	enabled: true,
	connectionGeneration: 2,
	baseUrl: "http://127.0.0.1:1/sonarr",
	encryptedApiKey: "opaque-key",
	encryptionIv: "opaque-iv",
	encryptedHttpAuthCredentials: null,
	httpAuthEncryptionIv: null,
} as const;
const policy = {
	id: "synthetic-policy",
	huntMissingEnabled: true,
	missingBatchSize: 1,
	missingIntervalMins: 120,
	hourlyApiCap: 100,
	queueThreshold: 20,
	filterLogic: "AND",
	monitoredOnly: true,
	includeTags: null,
	excludeTags: null,
	includeQualityProfiles: null,
	excludeQualityProfiles: null,
	includeStatuses: null,
	yearMin: null,
	yearMax: null,
	ageThresholdDays: null,
	preferSeasonPacks: false,
	researchAfterDays: 5,
} as const;

function fixture(instances: readonly unknown[] = [service], settings: unknown = policy) {
	const findMany = vi.fn().mockResolvedValue(instances);
	const findConnection = vi.fn(
		async ({ where }: { where: { id: string } }) =>
			instances.find((item) => (item as { id?: string }).id === where.id) ?? null,
	);
	const findUnique = vi.fn().mockResolvedValue(settings);
	const client = {
		serviceInstance: { findMany, findUnique: findConnection },
		huntConfig: { findUnique },
	} as unknown as HuntWitnessClient;
	return { client, findMany, findConnection, findUnique };
}

describe("Sonarr Missing dispatch witnesses", () => {
	it("keeps the requested owner's exact witness when another owner saves a disabled alias", async () => {
		const f = fixture([
			{ ...service, id: "alias", userId: "another-user", enabled: false },
			service,
		]);
		await expect(
			readSonarrMissingDispatchWitness(f.client, "owner", "synthetic"),
		).resolves.toMatchObject({ connectionWitness: expect.any(String) });
		expect(f.findConnection).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "synthetic", userId: "owner", service: "SONARR" } }),
		);
		expect(f.findMany).not.toHaveBeenCalled();
	});

	it.each([
		{ enabled: false },
		{ userId: "different-user" },
		{ id: "different-instance" },
		{ baseUrl: "unsupported:somewhere" },
		{ connectionGeneration: -1 },
	])("refuses unproven local provider custody: %o", async (change) => {
		const f = fixture([{ ...service, ...change }]);
		await expect(
			readSonarrMissingDispatchWitness(f.client, "owner", "synthetic"),
		).resolves.toBeNull();
	});

	it("declines a policy outside the monitored-only implementation", async () => {
		const f = fixture([service], { ...policy, monitoredOnly: false });
		await expect(
			readSonarrMissingDispatchWitness(f.client, "owner", "synthetic"),
		).resolves.toBeNull();
	});

	it("uses both connection and credentials generation, and the actual policy fields", async () => {
		const read = (instance: unknown, settings: unknown) =>
			readSonarrMissingDispatchWitness(fixture([instance], settings).client, "owner", "synthetic");
		const current = await read(service, policy);
		const changedAuth = await read({ ...service, encryptionIv: "other" }, policy);
		const changedEpoch = await read({ ...service, connectionGeneration: 3 }, policy);
		const tightened = await read(service, { ...policy, queueThreshold: 10 });
		const samePolicy = await read(service, { ...policy, apiCallsThisHour: 99 });
		expect(current).toEqual({
			connectionWitness: expect.any(String),
			policyWitness: expect.any(String),
			hourlyApiCap: 100,
			scheduledMissingEnabled: true,
			researchAfterDays: 5,
		});
		expect(changedAuth?.connectionWitness).not.toBe(current?.connectionWitness);
		expect(changedEpoch?.connectionWitness).not.toBe(current?.connectionWitness);
		expect(tightened?.policyWitness).not.toBe(current?.policyWitness);
		expect(samePolicy).toEqual(current);
	});
});
