import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueCleanerConfig, ServiceInstance } from "../../prisma.js";

const autoImportMocks = vi.hoisted(() => ({
	attemptAutoImport: vi.fn(),
}));

vi.mock("../auto-import-handler.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../auto-import-handler.js")>();
	return {
		...actual,
		attemptAutoImport: autoImportMocks.attemptAutoImport,
	};
});

import { executeEnhancedPreview, executeQueueCleaner } from "../cleaner-executor.js";
import { QueueObservationError, readCompleteQueue } from "../queue-observation.js";
import { arrQueueOptions } from "../sonarr-source-policy.js";

type NonSonarrService = "RADARR" | "LIDARR" | "READARR";
type QueueRow = Record<string, unknown>;
type QueueGetOptions = {
	page?: number;
	pageSize?: number;
	includeMovie?: boolean;
	includeUnknownMovieItems?: boolean;
	includeArtist?: boolean;
	includeUnknownArtistItems?: boolean;
	includeAuthor?: boolean;
	includeUnknownAuthorItems?: boolean;
};

const SERVICE_SPEC: Record<
	NonSonarrService,
	{
		idField: "movieId" | "artistId" | "authorId";
		objectField: "movie" | "artist" | "author";
		includeKey: "includeMovie" | "includeArtist" | "includeAuthor";
		unknownKey:
			| "includeUnknownMovieItems"
			| "includeUnknownArtistItems"
			| "includeUnknownAuthorItems";
		label: string;
	}
> = {
	RADARR: {
		idField: "movieId",
		objectField: "movie",
		includeKey: "includeMovie",
		unknownKey: "includeUnknownMovieItems",
		label: "Radarr",
	},
	LIDARR: {
		idField: "artistId",
		objectField: "artist",
		includeKey: "includeArtist",
		unknownKey: "includeUnknownArtistItems",
		label: "Lidarr",
	},
	READARR: {
		idField: "authorId",
		objectField: "author",
		includeKey: "includeAuthor",
		unknownKey: "includeUnknownAuthorItems",
		label: "Readarr",
	},
};

const MISSING = Symbol("missing");
type TagState = number[] | typeof MISSING;

function makeInstance(
	service: NonSonarrService,
	overrides: Partial<ServiceInstance> = {},
): ServiceInstance {
	return {
		id: `${service.toLowerCase()}-a`,
		userId: "user-1",
		service,
		label: `${SERVICE_SPEC[service].label} Fixture`,
		baseUrl: "http://127.0.0.1:7878",
		encryptedApiKey: "enc",
		encryptionIv: "iv",
		enabled: true,
		isDefault: false,
		storageGroupId: null,
		externalUrl: null,
		defaultQualityProfileId: null,
		defaultRootFolderPath: null,
		defaultLanguageProfileId: null,
		defaultMinimumAvailability: null,
		defaultTags: null,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		...overrides,
	} as ServiceInstance;
}

function makeConfig(
	instanceId: string,
	overrides: Partial<QueueCleanerConfig> = {},
): QueueCleanerConfig {
	return {
		id: `cfg-${instanceId}`,
		instanceId,
		enabled: true,
		intervalMins: 30,
		stalledEnabled: true,
		stalledThresholdMins: 60,
		failedEnabled: true,
		slowEnabled: false,
		slowSpeedThreshold: 100,
		slowGracePeriodMins: 30,
		errorPatternsEnabled: false,
		errorPatterns: null,
		strikeSystemEnabled: true,
		maxStrikes: 1,
		strikeDecayHours: 24,
		seedingTimeoutEnabled: false,
		seedingTimeoutHours: 72,
		estimatedCompletionEnabled: false,
		estimatedCompletionMultiplier: 2,
		importPendingEnabled: false,
		importPendingThresholdMins: 60,
		importBlockCleanupLevel: "safe",
		importBlockPatternMode: "defaults",
		importBlockPatterns: null,
		autoImportEnabled: false,
		autoImportMaxAttempts: 3,
		autoImportCooldownMins: 30,
		autoImportSafeOnly: true,
		autoImportCustomPatterns: null,
		autoImportNeverPatterns: null,
		minQueueAgeMins: 0,
		maxRemovalsPerRun: 10,
		skipFutureEpisodes: false,
		whitelistEnabled: false,
		whitelistPatterns: null,
		removeFromClient: true,
		addToBlocklist: false,
		searchAfterRemoval: false,
		changeCategoryEnabled: false,
		dryRunMode: false,
		tagFilterEnabled: true,
		includeTags: null,
		excludeTags: "[99]",
		profileFilterEnabled: false,
		includeProfiles: null,
		excludeProfiles: null,
		lastSeedProtection: false,
		quiAwareMode: false,
		fileExtensionAllowlistEnabled: false,
		allowedFileExtensions: null,
		lastRunAt: null,
		lastRunItemsCleaned: 0,
		lastRunItemsSkipped: 0,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		...overrides,
	} as QueueCleanerConfig;
}

function parentRow(
	service: NonSonarrService,
	id: number,
	parentId: number,
	{
		downloadId = "shared-download-hash-0000000000000000001",
		tags = [] as TagState,
		qualityProfileId = 7 as unknown,
		includeParent = true,
		parentOverrideId,
	}: {
		downloadId?: string;
		tags?: TagState;
		qualityProfileId?: unknown;
		includeParent?: boolean;
		parentOverrideId?: number;
	} = {},
): QueueRow {
	const spec = SERVICE_SPEC[service];
	const parent: Record<string, unknown> = {
		id: parentOverrideId ?? parentId,
	};
	if (qualityProfileId !== MISSING) parent.qualityProfileId = qualityProfileId;
	if (tags !== MISSING) parent.tags = tags;
	return {
		id,
		[spec.idField]: parentId,
		title: `Synthetic.${spec.label}.Item.${id}`,
		added: "2026-12-01T00:00:00.000Z",
		size: 1_000_000,
		sizeleft: 1_000_000,
		status: "warning",
		trackedDownloadStatus: "warning",
		trackedDownloadState: "stalled",
		statusMessages: [
			{ title: "Stalled", messages: ["The download is stalled with no connections"] },
		],
		errorMessage: "The download is stalled with no connections",
		downloadId,
		protocol: "usenet",
		indexer: "SyntheticIndexer",
		...(includeParent ? { [spec.objectField]: parent } : {}),
	};
}

function makeQueueReader(service: NonSonarrService, snapshots: QueueRow[][], pageSize = 1000) {
	const spec = SERVICE_SPEC[service];
	let snapshotIndex = 0;
	let passInSnapshot = 0;
	return vi.fn(async (options?: QueueGetOptions) => {
		const page = options?.page ?? 1;
		const rows = snapshots[Math.min(snapshotIndex, snapshots.length - 1)] ?? [];
		const totalRecords = rows.length;
		const start = (page - 1) * pageSize;
		const records = rows.slice(start, start + pageSize).map((row) => {
			if (options?.[spec.includeKey] === true) return row;
			const stripped = { ...row };
			delete stripped[spec.objectField];
			return stripped;
		});
		if (start + records.length >= totalRecords) {
			passInSnapshot++;
			if (passInSnapshot === 2) {
				passInSnapshot = 0;
				if (snapshotIndex < snapshots.length - 1) snapshotIndex++;
			}
		}
		return { page, pageSize, totalRecords, records };
	});
}

function makeFixture(
	service: NonSonarrService,
	snapshots: QueueRow[][],
	{
		instance = makeInstance(service),
		config: configOverrides = {},
		tagGet = vi.fn().mockResolvedValue([]),
		configRead,
		pageSize = 1000,
	}: {
		instance?: ServiceInstance;
		config?: Partial<QueueCleanerConfig>;
		tagGet?: ReturnType<typeof vi.fn>;
		configRead?: ReturnType<typeof vi.fn>;
		pageSize?: number;
	} = {},
) {
	const config = makeConfig(instance.id, configOverrides);
	const queueGet = makeQueueReader(service, snapshots, pageSize);
	const del = vi.fn().mockResolvedValue(undefined);
	const getById = vi.fn(async (id: number) => {
		const first = snapshots[0] ?? [];
		return first.find((row) => row.id === id);
	});
	const prisma = {
		serviceInstance: {
			findUnique: vi.fn().mockResolvedValue(instance),
		},
		queueCleanerConfig: {
			findUnique: configRead ?? vi.fn().mockResolvedValue(config),
		},
		queueCleanerStrike: {
			findMany: vi.fn().mockResolvedValue([]),
			create: vi.fn().mockResolvedValue(undefined),
			update: vi.fn().mockResolvedValue(undefined),
			deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
		},
		queueCleanerImportReceipt: {
			findMany: vi.fn().mockResolvedValue([]),
			updateMany: vi.fn().mockResolvedValue({ count: 0 }),
		},
		arrImportOperation: { findMany: vi.fn().mockResolvedValue([]) },
		arrImportSourceClaim: { findMany: vi.fn().mockResolvedValue([]) },
		arrImportFileProof: { findMany: vi.fn().mockResolvedValue([]) },
		$transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
	};
	const client = {
		queue: { get: queueGet, getById, delete: del },
		tag: { getAll: tagGet },
	};
	const app = {
		config: {},
		arrClientFactory: { create: vi.fn(() => client) },
		prisma,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	} as unknown as FastifyInstance;
	return { app, instance, config, client, queueGet, getById, del, tagGet, prisma };
}

describe("Radarr, Lidarr, and Readarr parent-media policy parity", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
	});
	afterEach(() => vi.useRealTimers());

	it.each(["RADARR", "LIDARR", "READARR"] as const)(
		"%s requests parent expansion and enforces numeric tag exclusion in live, dry-run, and preview without reading /tag",
		async (service) => {
			const spec = SERVICE_SPEC[service];
			const tagGet = vi
				.fn()
				.mockRejectedValue(new Error("numeric filtering must not read tag labels"));
			const excluded = parentRow(service, 42, 101, { tags: [99], downloadId: "dl-excluded" });
			const eligible = parentRow(service, 43, 102, { tags: [5], downloadId: "dl-eligible" });
			const fixture = makeFixture(service, [[excluded, eligible]], { tagGet });

			const live = await executeQueueCleaner(fixture.app, fixture.instance, fixture.config);
			expect(live.status).toBe("completed");
			expect(live.itemsCleaned).toBe(1);
			expect(live.cleanedItems.map((i) => i.id)).toEqual([43]);
			expect(fixture.del).toHaveBeenCalledTimes(1);
			expect(fixture.del).toHaveBeenCalledWith(43, expect.anything());
			expect(fixture.getById).not.toHaveBeenCalled();
			expect(tagGet).not.toHaveBeenCalled();
			expect(
				fixture.queueGet.mock.calls.every(
					([options]) => options?.[spec.includeKey] === true && options?.[spec.unknownKey] === true,
				),
			).toBe(true);

			const dry = await executeQueueCleaner(fixture.app, fixture.instance, {
				...fixture.config,
				dryRunMode: true,
			});
			expect(dry.skippedItems).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: 42, rule: "source_retained" }),
					expect.objectContaining({ id: 43, reason: expect.stringContaining("Would remove") }),
				]),
			);

			const preview = await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config);
			expect(preview.wouldRemove).toBe(1);
			expect(preview.previewItems).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: 42, action: "skip", rule: "source_retained" }),
					expect.objectContaining({ id: 43, action: "remove" }),
				]),
			);
		},
	);

	it.each(["RADARR", "LIDARR", "READARR"] as const)(
		"%s resolves tag-name whitelists via client.tag.getAll() and fails closed when /tag is unavailable or incomplete",
		async (service) => {
			const configOverrides: Partial<QueueCleanerConfig> = {
				tagFilterEnabled: false,
				excludeTags: null,
				whitelistEnabled: true,
				whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "keep" }]),
			};
			const row = parentRow(service, 42, 101, { tags: [5] });

			// Whitelisted match succeeds and protects the item
			const matched = makeFixture(service, [[row]], {
				config: configOverrides,
				tagGet: vi.fn().mockResolvedValue([{ id: 5, label: "keep-forever" }]),
			});
			const matchedLive = await executeQueueCleaner(matched.app, matched.instance, matched.config);
			expect(matchedLive.itemsCleaned).toBe(0);
			expect(matchedLive.skippedItems).toContainEqual(
				expect.objectContaining({ id: 42, rule: "whitelisted" }),
			);
			expect(matched.del).not.toHaveBeenCalled();

			const matchedPreview = await executeEnhancedPreview(
				matched.app,
				matched.instance,
				matched.config,
			);
			expect(matchedPreview.previewItems).toEqual([
				expect.objectContaining({ id: 42, action: "whitelist", rule: "whitelisted" }),
			]);

			// Unreachable /tag endpoint fails closed
			const unreachable = makeFixture(service, [[row]], {
				config: configOverrides,
				tagGet: vi.fn().mockRejectedValue(new Error("tag endpoint unavailable")),
			});
			const unreachableLive = await executeQueueCleaner(
				unreachable.app,
				unreachable.instance,
				unreachable.config,
			);
			expect(unreachableLive).toMatchObject({ status: "partial", itemsCleaned: 0 });
			expect(unreachable.del).not.toHaveBeenCalled();

			// Duplicate tag ID in /tag response fails closed
			const duplicate = makeFixture(service, [[row]], {
				config: configOverrides,
				tagGet: vi.fn().mockResolvedValue([
					{ id: 5, label: "other" },
					{ id: 5, label: "dup" },
				]),
			});
			const duplicateLive = await executeQueueCleaner(
				duplicate.app,
				duplicate.instance,
				duplicate.config,
			);
			expect(duplicateLive).toMatchObject({ status: "partial", itemsCleaned: 0 });
			expect(duplicate.del).not.toHaveBeenCalled();
		},
	);

	it.each(["RADARR", "LIDARR", "READARR"] as const)(
		"%s fails closed when parent object, tags, or qualityProfileId evidence is missing or mismatched",
		async (service) => {
			const missingParent = parentRow(service, 42, 101, { includeParent: false });
			const mismatchedParent = parentRow(service, 42, 101, { parentOverrideId: 999 });
			const missingTags = parentRow(service, 42, 101, { tags: MISSING });
			const missingProfile = parentRow(service, 42, 101, { qualityProfileId: MISSING });

			for (const [row, cfg] of [
				[missingParent, { tagFilterEnabled: true, excludeTags: "[99]" }],
				[mismatchedParent, { tagFilterEnabled: true, excludeTags: "[99]" }],
				[missingTags, { tagFilterEnabled: true, excludeTags: "[99]" }],
				[
					missingProfile,
					{
						tagFilterEnabled: false,
						excludeTags: null,
						profileFilterEnabled: true,
						excludeProfiles: "[8]",
					},
				],
			] as const) {
				const fixture = makeFixture(service, [[row]], { config: cfg });
				const live = await executeQueueCleaner(fixture.app, fixture.instance, fixture.config);
				expect(live).toMatchObject({ status: "partial", itemsCleaned: 0 });
				expect(fixture.del).not.toHaveBeenCalled();

				const preview = await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config);
				expect(preview.wouldRemove).toBe(0);
				expect(preview.previewItems[0]).toMatchObject({
					id: 42,
					action: "skip",
					rule: "source_retained",
				});
			}
		},
	);

	it("retains a shared download across siblings when one sibling is protected by profile filter", async () => {
		const eligible = parentRow("LIDARR", 42, 101, { qualityProfileId: 7 });
		const protectedSibling = parentRow("LIDARR", 43, 102, { qualityProfileId: 8 });
		const fixture = makeFixture("LIDARR", [[eligible, protectedSibling]], {
			config: {
				tagFilterEnabled: false,
				excludeTags: null,
				profileFilterEnabled: true,
				includeProfiles: "[7]",
			},
		});
		const live = await executeQueueCleaner(fixture.app, fixture.instance, fixture.config);
		expect(live.itemsCleaned).toBe(0);
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("defers Radarr when parent tags or stored settings change before removal", async () => {
		const initial = parentRow("RADARR", 42, 101, { tags: [] });
		const nowExcluded = parentRow("RADARR", 42, 101, { tags: [99] });

		const drifted = makeFixture("RADARR", [[initial], [initial], [nowExcluded]]);
		const driftedResult = await executeQueueCleaner(drifted.app, drifted.instance, drifted.config);
		expect(driftedResult).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(drifted.del).not.toHaveBeenCalled();

		const baseCfg = makeConfig("radarr-a");
		const changedCfg = { ...baseCfg, excludeTags: "[5]" };
		const configDrifted = makeFixture("RADARR", [[initial]], {
			configRead: vi.fn().mockResolvedValueOnce(baseCfg).mockResolvedValue(changedCfg),
		});
		const configDriftedResult = await executeQueueCleaner(
			configDrifted.app,
			configDrifted.instance,
			baseCfg,
		);
		expect(configDriftedResult).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(configDriftedResult.skippedItems).toContainEqual(
			expect.objectContaining({
				id: 42,
				reason: "Radarr settings changed or are unavailable; action deferred.",
			}),
		);
		expect(configDrifted.del).not.toHaveBeenCalled();
	});

	it("rejects Radarr pass-2 parent tag drift inside readWitnessedQueue as queue-changed", async () => {
		const pass1 = parentRow("RADARR", 42, 101, { tags: [] });
		const pass2 = parentRow("RADARR", 42, 101, { tags: [99] });
		const queueGet = vi
			.fn()
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [pass1] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [pass2] });
		const options = arrQueueOptions("RADARR", makeConfig("radarr-a"), []);
		const error = await readCompleteQueue(
			{ queue: { get: queueGet } } as never,
			"RADARR",
			options,
		).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(QueueObservationError);
		expect((error as QueueObservationError).category).toBe("queue-changed");
	});

	it("preserves Readarr single-item getById and avoids tag/config lookups when no parent protection is active", async () => {
		const row = parentRow("READARR", 42, 101, { includeParent: false });
		const fixture = makeFixture("READARR", [[row]], {
			config: { tagFilterEnabled: false, excludeTags: null, profileFilterEnabled: false },
		});
		const live = await executeQueueCleaner(fixture.app, fixture.instance, fixture.config);
		expect(live.status).toBe("completed");
		expect(live.itemsCleaned).toBe(1);
		expect(fixture.getById).toHaveBeenCalled();
		expect(fixture.tagGet).not.toHaveBeenCalled();
		expect(fixture.prisma.queueCleanerConfig.findUnique).not.toHaveBeenCalled();
		expect(fixture.queueGet).toHaveBeenCalledTimes(2);
		expect(fixture.queueGet.mock.calls.every(([opts]) => opts?.includeAuthor === undefined)).toBe(
			true,
		);
	});

	it("fails closed on malformed tag/profile filter JSON and on empty parent.tags when /tag fails", async () => {
		const row = parentRow("RADARR", 42, 101, { tags: [] });

		const malformed = makeFixture("RADARR", [[row]], {
			config: { tagFilterEnabled: true, excludeTags: "not-valid-json" },
		});
		const malformedLive = await executeQueueCleaner(
			malformed.app,
			malformed.instance,
			malformed.config,
		);
		expect(malformedLive).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(malformed.del).not.toHaveBeenCalled();

		const emptyTagsUnreachable = makeFixture("RADARR", [[row]], {
			config: {
				tagFilterEnabled: false,
				excludeTags: null,
				whitelistEnabled: true,
				whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "keep" }]),
			},
			tagGet: vi.fn().mockRejectedValue(new Error("tag endpoint down")),
		});
		const unreachableLive = await executeQueueCleaner(
			emptyTagsUnreachable.app,
			emptyTagsUnreachable.instance,
			emptyTagsUnreachable.config,
		);
		expect(unreachableLive).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(emptyTagsUnreachable.del).not.toHaveBeenCalled();
	});

	it("does not reuse parent evidence across Radarr instances sharing the same movieId", async () => {
		const one = makeFixture("RADARR", [[parentRow("RADARR", 42, 101, { tags: [] })]], {
			instance: makeInstance("RADARR", { id: "radarr-one", userId: "user-one" }),
		});
		const two = makeFixture("RADARR", [[parentRow("RADARR", 42, 101, { tags: MISSING })]], {
			instance: makeInstance("RADARR", { id: "radarr-two", userId: "user-two" }),
		});
		const r1 = await executeQueueCleaner(one.app, one.instance, one.config);
		const r2 = await executeQueueCleaner(two.app, two.instance, two.config);
		expect(r1.itemsCleaned).toBe(1);
		expect(one.del).toHaveBeenCalledTimes(1);
		expect(r2).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(two.del).not.toHaveBeenCalled();
	});
});
