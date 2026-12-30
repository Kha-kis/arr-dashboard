import { describe, expect, it, vi } from "vitest";
import { DeploymentExecutorService } from "../deployment-executor.js";
import { DeploymentPreviewService } from "../deployment-preview.js";
import { rollbackQualityProfileDeployment } from "../deployment-profile-state.js";
import { createDeploymentConnectionStateToken } from "../deployment-target.js";

const templateFormat = {
	trashId: "a".repeat(32),
	name: "Release group",
	originalConfig: { trash_scores: { default: 100 }, specifications: [] },
};
const original = { format: 8, name: "Other format", score: -12 };
const seeded = { format: 9, name: templateFormat.name, score: 0 };
const otherFormat = {
	...templateFormat,
	trashId: "b".repeat(32),
	name: "Another release group",
	scoreOverride: -7,
};
const initialProfile = {
	id: 4,
	name: "Any",
	cutoff: 1,
	upgradeAllowed: true,
	items: [{ quality: { id: 1, name: "Standard" }, allowed: true, items: [] }],
	minFormatScore: 0,
	cutoffFormatScore: 100,
	minUpgradeFormatScore: 1,
	formatItems: [original],
};
type Profile = typeof initialProfile;
type Format = { id: number; name: string; specifications: unknown[] };

function fixture(service: "RADARR" | "SONARR", { insertZero = true, multiple = false } = {}) {
	const instance = {
		id: "instance-1",
		userId: "user-1",
		service,
		enabled: true,
		label: service,
		baseUrl: "http://example.test",
		encryptedApiKey: "key",
		encryptionIv: "iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		connectionGeneration: 2,
	};
	const template = {
		id: "template-1",
		name: "Any",
		serviceType: service,
		sourceQualityProfileName: "Any",
		configData: JSON.stringify({
			customFormats: multiple ? [templateFormat, otherFormat] : [templateFormat],
		}),
		instanceOverrides: null,
	};
	let profile = structuredClone(initialProfile);
	const formats: Format[] = [{ id: original.format, name: original.name, specifications: [] }];
	const client = {
		system: { get: async () => ({ version: service === "RADARR" ? "7.0.0" : "5.0.0" }) },
		customFormat: {
			getAll: async () => structuredClone(formats),
			getById: vi.fn(async (id: number) => structuredClone(formats.find((f) => f.id === id))),
			create: vi.fn(async (body: Omit<Format, "id">) => {
				const created = { ...body, id: 8 + formats.length };
				formats.push(created);
				// Both providers handle CustomFormatAddedEvent by prepending a zero score to every profile.
				if (insertZero)
					profile.formatItems.unshift({ format: created.id, name: created.name, score: 0 });
				return structuredClone(created);
			}),
		},
		qualityProfile: {
			getAll: async () => [structuredClone(profile)],
			getById: vi.fn(async () => structuredClone(profile)),
			update: vi.fn(async (_id: number, body: Profile) => {
				profile = structuredClone(body);
				return profile;
			}),
		},
	};
	const history = () => ({
		findMany: async () => [],
		create: vi.fn(async () => ({ id: "history" })),
		update: vi.fn(),
	});
	const prisma = {
		libraryCleanupConfig: { findUnique: async () => ({ id: "config" }), update: vi.fn() },
		serviceInstance: { findFirst: async () => instance, findMany: async () => [instance] },
		trashTemplate: { findUnique: async () => template },
		templateQualityProfileMapping: {
			findMany: async () => [],
			deleteMany: vi.fn(),
			upsert: vi.fn(),
			updateMany: vi.fn(),
		},
		instanceQualityProfileOverride: {
			findMany: vi.fn().mockResolvedValue([]),
			deleteMany: vi.fn(),
			create: vi.fn(),
		},
		trashCache: { findFirst: vi.fn() },
		trashSettings: { findUnique: vi.fn() },
		trashSyncHistory: history(),
		templateDeploymentHistory: history(),
		trashBackup: {
			create: async () => ({ id: "backup" }),
			update: vi.fn(async (_save: { data: { backupData: string } }) => ({})),
		},
		$transaction: async (run: (db: unknown) => Promise<unknown>): Promise<unknown> => run(prisma),
	};
	const factory = { create: () => client };
	const previews = new DeploymentPreviewService(
		prisma as never,
		factory as never,
		{ warn: vi.fn() } as never,
	);
	const executor = new DeploymentExecutorService(prisma as never, factory as never);
	const ids = [template.id, instance.id, instance.userId] as const;
	const previewTarget = () => previews.generatePreview(...ids);
	const deploy = async () => {
		const preview = await previewTarget();
		return executor.deploySingleInstance(...ids, undefined, undefined, preview.executionToken);
	};
	const backup = () => {
		const last = prisma.trashBackup.update.mock.lastCall;
		if (!last) throw new Error("No backup checkpoint");
		return JSON.parse(last[0].data.backupData);
	};
	return { client, deploy, backup, profile, prisma, previewTarget, executor, instance, template };
}

describe("first deployment to an existing quality profile", () => {
	it.each(["RADARR", "SONARR"] as const)(
		"applies reviewed scores to %s defaults once and records the actual pre-PUT state",
		async (service) => {
			const { client, deploy, backup } = fixture(service, { multiple: true });
			const result = await deploy();
			expect(client.customFormat.create).toHaveBeenCalledTimes(2);
			expect(result).toMatchObject({ success: true, customFormatsCreated: 2, errors: [] });
			expect(client.qualityProfile.update).toHaveBeenCalledTimes(1);
			expect(client.qualityProfile.update).toHaveBeenCalledWith(4, {
				...initialProfile,
				formatItems: [{ format: 10, score: -7 }, { format: 9, score: 100 }, original],
			});
			const saved = backup();
			expect(saved.qualityProfileDeployment).toMatchObject({
				status: "applied",
				beforeProfile: {
					...initialProfile,
					formatItems: [{ format: 10, name: otherFormat.name, score: 0 }, seeded, original],
				},
			});
			expect(saved.managedCustomFormats).toMatchObject([
				{ resourceId: 9, appliedScore: 100 },
				{ resourceId: 10, appliedScore: -7 },
			]);
			await expect(
				rollbackQualityProfileDeployment(client as never, saved.qualityProfileDeployment),
			).rejects.toThrow("no conditional update");
			expect(client.qualityProfile.update).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps the unchanged-profile path when the server adds no rows", async () => {
		const { client, deploy } = fixture("SONARR", { insertZero: false });
		expect(await deploy()).toMatchObject({ success: true, customFormatsCreated: 1 });
		expect(client.qualityProfile.update).toHaveBeenCalledWith(4, {
			...initialProfile,
			formatItems: [original, { format: 9, score: 100 }],
		});
	});

	it.each([
		["a manual score", { formatItems: [{ ...seeded, score: 3 }, original] }],
		["a different ID", { formatItems: [{ ...seeded, format: 13 }, original] }],
		["a renamed format", { formatItems: [{ ...seeded, name: "Unexpected" }, original] }],
		["an extra field", { formatItems: [{ ...seeded, extra: true }, original] }],
		["a duplicate", { formatItems: [seeded, seeded, original] }],
		["a second addition", { formatItems: [seeded, { ...seeded, format: 77 }, original] }],
		["a removed item", { formatItems: [seeded] }],
		["an edited existing item", { formatItems: [seeded, { ...original, score: 0 }] }],
		["a reordered list", { formatItems: [original, seeded] }],
		["a cutoff change", { cutoff: 2 }],
		["a replacement profile", { id: 5 }],
	] as const)("refuses %s alongside a creation", async (_reason, change) => {
		const { client, deploy, profile, prisma } = fixture("RADARR");
		client.customFormat.getById.mockImplementationOnce(async () => {
			Object.assign(profile, change);
			return (await client.customFormat.getAll())[1];
		});
		expect(await deploy()).toMatchObject({ success: false, customFormatsCreated: 1 });
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
		expect(prisma.templateQualityProfileMapping.upsert).not.toHaveBeenCalled();
	});

	it("sends the single reviewed score through bulk once without writing at preview time", async () => {
		const { client, previewTarget, executor, prisma } = fixture("SONARR");
		const preview = await previewTarget();
		expect(preview.customFormats).toMatchObject([{ name: seeded.name, scoreOverride: 100 }]);
		expect(client.customFormat.create).not.toHaveBeenCalled();
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
		expect(prisma.trashBackup.update).not.toHaveBeenCalled();
		if (!preview.executionToken) throw new Error("Missing preview token");
		const result = await executor.deployBulkInstances(
			preview.templateId,
			[preview.instanceId],
			"user-1",
			undefined,
			{ [preview.instanceId]: "manual" },
			{ [preview.instanceId]: preview.executionToken },
		);
		expect(result).toMatchObject({
			successfulInstances: 1,
			results: [{ instanceId: preview.instanceId, customFormatsCreated: 1 }],
		});
		expect(client.customFormat.create).toHaveBeenCalledTimes(1);
		expect(client.qualityProfile.update).toHaveBeenCalledTimes(1);
		expect(client.qualityProfile.update).toHaveBeenCalledWith(4, {
			...initialProfile,
			formatItems: [{ format: 9, score: 100 }, original],
		});
	});

	it("rejects a partial set of generated entries", async () => {
		const { client, deploy, profile } = fixture("SONARR", { multiple: true });
		client.customFormat.getById.mockImplementation(async (id) => {
			if (id === 10) profile.formatItems.shift();
			return (await client.customFormat.getAll()).find((f) => f.id === id);
		});
		expect(await deploy()).toMatchObject({ success: false, customFormatsCreated: 2 });
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
	});

	it("refuses an intervening edit at the final check", async () => {
		const { client, deploy, profile } = fixture("SONARR");
		const read = client.qualityProfile.getById;
		read.mockImplementation(async () => {
			if (client.customFormat.create.mock.calls.length) {
				const snapshot = structuredClone(profile);
				profile.cutoff = 2;
				return snapshot;
			}
			return structuredClone(profile);
		});
		const result = await deploy();
		expect(result.errors).toContainEqual(expect.stringContaining("saved score overrides changed"));
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
	});

	it("refuses a second creation claiming the first creation's ID", async () => {
		const { client, deploy } = fixture("SONARR", { multiple: true });
		const create = client.customFormat.create.getMockImplementation();
		if (!create) throw new Error("Missing test provider");
		client.customFormat.create
			.mockImplementationOnce(create)
			.mockImplementationOnce(async (body) => ({ ...body, id: seeded.format }));
		expect(await deploy()).toMatchObject({
			success: false,
			status: "UNCERTAIN",
			customFormatsCreated: 1,
		});
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
	});

	it.each(["missing reply", "different readback ID", "reused ID"] as const)(
		"does not infer a new score after %s",
		async (failure) => {
			const { client, deploy, profile } = fixture("RADARR");
			const created = {
				...templateFormat.originalConfig,
				name: seeded.name,
				includeCustomFormatWhenRenaming: false,
				id: 9,
			};
			if (failure === "missing reply")
				client.customFormat.create.mockImplementationOnce(async () => {
					profile.formatItems.unshift({ ...seeded });
					throw new Error("reply lost");
				});
			if (failure === "different readback ID")
				client.customFormat.getById.mockResolvedValueOnce({ ...created, id: 10 });
			if (failure === "reused ID") {
				client.customFormat.create.mockImplementationOnce(async () => {
					profile.formatItems.unshift({ ...seeded, format: original.format });
					return { ...created, id: original.format };
				});
				client.customFormat.getById.mockResolvedValueOnce({ ...created, id: original.format });
			}
			const result = await deploy();
			expect(result).toMatchObject({
				success: false,
				status: "UNCERTAIN",
				customFormatsCreated: 0,
			});
			expect(client.customFormat.create).toHaveBeenCalledTimes(1);
			expect(client.qualityProfile.update).not.toHaveBeenCalled();
		},
	);

	it("does not transfer a saved override for a missing ID to the new format", async () => {
		const { client, prisma, deploy, previewTarget, instance } = fixture("SONARR");
		prisma.instanceQualityProfileOverride.findMany.mockImplementation(({ where }) =>
			where.status === "APPLIED"
				? [
						{
							instanceId: instance.id,
							connectionGeneration: instance.connectionGeneration,
							connectionStateToken: createDeploymentConnectionStateToken(instance),
							status: "APPLIED",
							qualityProfileId: initialProfile.id,
							customFormatId: seeded.format,
							score: -9999,
						},
					]
				: [],
		);
		expect((await previewTarget()).customFormats[0]?.scoreOverride).toBe(100);
		const result = await deploy();
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
		expect(result).toMatchObject({ success: false, status: "UNCERTAIN", customFormatsCreated: 0 });
		expect(prisma.templateQualityProfileMapping.upsert).not.toHaveBeenCalled();
	});

	it("refuses an ID that appeared on the last inventory read before POST", async () => {
		const { client, deploy, prisma } = fixture("RADARR");
		const before = await client.customFormat.getAll();
		client.customFormat.getAll = async () => {
			const appeared = prisma.templateDeploymentHistory.create.mock.calls.length > 0;
			return appeared
				? [...before, { id: seeded.format, name: "Concurrent addition", specifications: [] }]
				: before;
		};
		const result = await deploy();
		expect(client.customFormat.create).toHaveBeenCalledTimes(1);
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
		expect(result.status).toBe("UNCERTAIN");
	});

	it.each(["duplicate", "incomplete"] as const)(
		"does not extend a %s profile based on the prefix",
		async (problem) => {
			const { client, deploy, profile } = fixture("RADARR");
			if (problem === "duplicate") profile.formatItems.push({ ...original, score: 21 });
			else Reflect.deleteProperty(profile, "cutoff");
			const result = await deploy();
			expect(client.qualityProfile.update).not.toHaveBeenCalled();
			expect(result.success).toBe(false);
		},
	);

	it.each(["before the profile PUT", "after the profile PUT"] as const)(
		"refuses a changed Custom Format %s",
		async (phase) => {
			const { client, deploy, prisma } = fixture("SONARR");
			const cf = client.customFormat;
			const read = cf.getById.getMockImplementation();
			if (!read) throw new Error("Missing test provider");
			cf.getById.mockImplementation(async (id) => {
				const saved = await read(id);
				const changed =
					phase === "before the profile PUT"
						? cf.create.mock.calls.length && cf.getById.mock.calls.length > 1
						: client.qualityProfile.update.mock.calls.length;
				return changed && saved
					? { ...saved, specifications: [{ name: "Other definition" }] }
					: saved;
			});
			const result = await deploy();
			expect(client.qualityProfile.update).toHaveBeenCalledTimes(
				phase === "before the profile PUT" ? 0 : 1,
			);
			expect(prisma.templateQualityProfileMapping.upsert).not.toHaveBeenCalled();
			expect(result.success).toBe(false);
			if (phase === "after the profile PUT") expect(result.status).toBe("UNCERTAIN");
		},
	);

	it.each([true, false])(
		"ignores a stale keep choice on a new format, provider default = %s",
		async (insertZero) => {
			const { client, executor, previewTarget } = fixture("SONARR", { insertZero });
			const preview = await previewTarget();
			expect(preview.customFormats[0]?.scoreOverride).toBe(100);
			const result = await executor.deploySingleInstance(
				preview.templateId,
				preview.instanceId,
				"user-1",
				undefined,
				{ [templateFormat.trashId]: "keep_existing" },
				preview.executionToken,
			);
			expect(result.success).toBe(true);
			expect(client.qualityProfile.update).toHaveBeenCalledWith(
				4,
				expect.objectContaining({
					formatItems: expect.arrayContaining([{ format: 9, score: 100 }]),
				}),
			);
		},
	);
	it("refuses ambiguous template identities before creating formats", async () => {
		const { client, deploy, template } = fixture("RADARR");
		template.configData = JSON.stringify({
			customFormats: [templateFormat, { ...otherFormat, trashId: templateFormat.trashId }],
		});
		await expect(deploy()).rejects.toThrow(/ambiguous|duplicate/i);
		expect(client.customFormat.create).not.toHaveBeenCalled();
		expect(client.qualityProfile.update).not.toHaveBeenCalled();
	});

	it("does not record a later manual score as the one applied by deployment", async () => {
		const { client, deploy, prisma } = fixture("SONARR");
		const read = client.qualityProfile.getById.getMockImplementation();
		if (!read) throw new Error("Missing test provider");
		let afterPut = 0;
		client.qualityProfile.getById.mockImplementation(async () => {
			const current = await read();
			if (client.qualityProfile.update.mock.calls.length && ++afterPut > 1) {
				current.formatItems[0] = { ...seeded, score: -71 };
			}
			return current;
		});
		const result = await deploy();
		expect(client.qualityProfile.update).toHaveBeenCalledTimes(1);
		expect(prisma.templateQualityProfileMapping.upsert).not.toHaveBeenCalled();
		expect(result.status).toBe("UNCERTAIN");
	});

	it("retains an existing manual score and keep choice alongside a newly created default", async () => {
		const { client, previewTarget, executor, template, backup } = fixture("SONARR");
		template.configData = JSON.stringify({
			customFormats: [{ ...otherFormat, name: original.name }, templateFormat],
		});
		const preview = await previewTarget();
		const result = await executor.deploySingleInstance(
			preview.templateId,
			preview.instanceId,
			"user-1",
			undefined,
			{ [otherFormat.trashId]: "keep_existing" },
			preview.executionToken,
		);
		expect(result).toMatchObject({
			success: true,
			customFormatsSkipped: 1,
			customFormatsCreated: 1,
		});
		expect(client.customFormat.create).toHaveBeenCalledTimes(1);
		expect(client.qualityProfile.update).toHaveBeenCalledWith(
			4,
			expect.objectContaining({
				formatItems: [
					{ format: 9, score: 100 },
					{ format: 8, score: original.score },
				],
			}),
		);
		expect(backup().managedCustomFormats).toMatchObject([
			{ resourceId: 8, appliedScore: -12 },
			{ resourceId: 9, appliedScore: 100 },
		]);
	});

	it.each(["profile", "format"] as const)(
		"keeps pending recovery when the managed %s read fails after the PUT",
		async (kind) => {
			const { client, deploy, prisma, backup } = fixture("RADARR");
			const qp = client.qualityProfile;
			const cf = client.customFormat;
			const readProfile = qp.getById.getMockImplementation();
			const readFormat = cf.getById.getMockImplementation();
			if (!readProfile || !readFormat) throw new Error("Missing test provider");
			let reads = 0;
			qp.getById.mockImplementation(async () => {
				if (qp.update.mock.calls.length && ++reads === 2 && kind === "profile")
					throw new Error("private lost profile read");
				return readProfile();
			});
			cf.getById.mockImplementation(async (id) => {
				if (qp.update.mock.calls.length && kind === "format")
					throw new Error("private lost format read");
				return readFormat(id);
			});
			const result = await deploy();
			expect(qp.update).toHaveBeenCalledTimes(1);
			expect(cf.create).toHaveBeenCalledTimes(1);
			expect(prisma.templateQualityProfileMapping.upsert).not.toHaveBeenCalled();
			expect(backup().qualityProfileDeployment.status).toBe("pending");
			expect(result).toMatchObject({ success: false, status: "UNCERTAIN" });
			expect(result.errors?.join(" ")).not.toContain("private lost");
		},
	);
});
