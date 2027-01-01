import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueCleanerConfig, ServiceInstance } from "../../prisma.js";
import { executeEnhancedPreview, executeQueueCleaner } from "../cleaner-executor.js";

const autoImportMocks = vi.hoisted(() => ({ attemptAutoImport: vi.fn() }));

vi.mock("../auto-import-handler.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../auto-import-handler.js")>();
	return { ...actual, attemptAutoImport: autoImportMocks.attemptAutoImport };
});

const SHARED_DOWNLOAD_ID = "a".repeat(40);
const MISSING = Symbol("missing");

type TagState = number[] | typeof MISSING;
type QueueRow = Record<string, unknown>;

function makeInstance(overrides: Partial<ServiceInstance> = {}): ServiceInstance {
	return {
		id: "sonarr-a",
		userId: "user-a",
		service: "SONARR",
		label: "Synthetic Sonarr",
		baseUrl: "http://sonarr-a.invalid",
		externalUrl: null,
		encryptedApiKey: "synthetic-cipher",
		encryptionIv: "synthetic-iv",
		enabled: true,
		isDefault: true,
		storageGroupId: null,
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
		id: `config-${instanceId}`,
		instanceId,
		enabled: true,
		dryRunMode: false,
		minQueueAgeMins: 0,
		maxRemovalsPerRun: 100,
		stalledEnabled: true,
		stalledThresholdMins: 60,
		slowEnabled: false,
		slowSpeedThreshold: 0,
		slowGracePeriodMins: 0,
		importPendingEnabled: false,
		importPendingThresholdMins: 0,
		importBlockEnabled: false,
		importBlockCleanupLevel: "item",
		importBlockPatternMode: "any",
		errorPatternsEnabled: false,
		errorPatterns: null,
		fileExtensionAllowlistEnabled: false,
		allowedFileExtensions: null,
		seedingTimeoutEnabled: false,
		seedingTimeoutHours: 0,
		estimatedEnabled: false,
		estimatedMultiplier: 2,
		skipFutureEpisodes: true,
		whitelistEnabled: false,
		whitelistPatterns: null,
		tagFilterEnabled: true,
		includeTags: null,
		excludeTags: "[99]",
		profileFilterEnabled: false,
		includeProfiles: null,
		excludeProfiles: null,
		strikeSystemEnabled: true,
		maxStrikes: 2,
		strikeDecayHours: 24,
		autoImportEnabled: false,
		autoImportCustomPatterns: null,
		autoImportNeverPatterns: null,
		blocklistOnRemove: false,
		removeFromClient: true,
		addToBlocklist: false,
		searchAfterRemoval: false,
		changeCategoryEnabled: false,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
		...overrides,
	} as QueueCleanerConfig;
}

function sonarrRow(
	id: number,
	episodeId: number,
	{
		tags = [],
		airDateUtc = "2026-12-02T00:00:00.000Z",
		downloadId = SHARED_DOWNLOAD_ID,
	}: { tags?: TagState; airDateUtc?: string; downloadId?: string } = {},
): QueueRow {
	const series: Record<string, unknown> = { id: 101, qualityProfileId: 7 };
	if (tags !== MISSING) series.tags = tags;
	return {
		id,
		title: `Synthetic.Show.S01E${String(episodeId).padStart(2, "0")}`,
		added: "2026-12-02T00:00:00.000Z",
		size: 1_000_000_000,
		sizeleft: 1_000_000_000,
		status: "warning",
		trackedDownloadStatus: "warning",
		trackedDownloadState: "stalled",
		statusMessages: [{ title: "Stalled", messages: ["The download is stalled"] }],
		errorMessage: "The download is stalled",
		protocol: "torrent",
		indexer: "SyntheticIndexer",
		downloadId,
		seriesId: 101,
		episodeId,
		episode: { id: episodeId, seriesId: 101, airDateUtc },
		series,
	};
}

function makeQueueReader(snapshots: QueueRow[][], pageSize = 1000) {
	let requestCount = 0;
	return vi.fn(async (options?: Record<string, unknown>) => {
		const pagesPerPass = Math.max(
			1,
			Math.ceil(Math.max(...snapshots.map((rows) => rows.length)) / pageSize),
		);
		const snapshotIndex = Math.min(
			Math.floor(requestCount / (2 * pagesPerPass)),
			snapshots.length - 1,
		);
		requestCount += 1;
		const allRecords = (snapshots[snapshotIndex] ?? []).flatMap((row) => {
			if (!options?.includeUnknownSeriesItems && !row.series) return [];
			const expandedRow = { ...row };
			if (!options?.includeEpisode) delete expandedRow.episode;
			if (!options?.includeSeries) delete expandedRow.series;
			return [expandedRow];
		});
		const page = Number(options?.page ?? 1);
		return {
			page,
			pageSize,
			totalRecords: allRecords.length,
			records: allRecords.slice((page - 1) * pageSize, page * pageSize),
		};
	});
}

function makeExecutorApp(
	instance: ServiceInstance,
	config: QueueCleanerConfig,
	queueGet: ReturnType<typeof makeQueueReader>,
	{
		tagGet = vi.fn().mockResolvedValue([]),
		configRead,
	}: { tagGet?: ReturnType<typeof vi.fn>; configRead?: ReturnType<typeof vi.fn> } = {},
) {
	const del = vi.fn().mockResolvedValue(undefined);
	const apiPost = vi.fn();
	const strikeRows: Array<Record<string, unknown>> = [];
	const queueCleanerStrike = {
		findMany: vi.fn(async () => strikeRows.map((row) => ({ ...row }))),
		create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
			const row = { id: `strike-${String(data.downloadId)}`, ...data };
			strikeRows.push(row);
			return row;
		}),
		update: vi.fn(
			async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
				const row = strikeRows.find((entry) => entry.id === where.id);
				if (row) Object.assign(row, data);
				return row;
			},
		),
		upsert: vi.fn().mockResolvedValue({ id: "strike-upserted" }),
		updateMany: vi.fn().mockResolvedValue({ count: 1 }),
		deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
	};
	const prisma = {
		arrImportOperation: { findMany: vi.fn().mockResolvedValue([]) },
		arrImportSourceClaim: { findMany: vi.fn().mockResolvedValue([]) },
		serviceInstance: { findUnique: vi.fn().mockResolvedValue(instance) },
		queueCleanerConfig: { findUnique: configRead ?? vi.fn().mockResolvedValue(config) },
		queueCleanerImportReceipt: {
			findMany: vi.fn().mockResolvedValue([]),
			findUnique: vi.fn().mockResolvedValue(null),
			create: vi.fn().mockResolvedValue({ id: "receipt-created" }),
			updateMany: vi.fn().mockResolvedValue({ count: 1 }),
		},
		queueCleanerStrike,
		$transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma)),
	};
	const client = {
		get: vi.fn(),
		post: apiPost,
		manualImport: { get: vi.fn() },
		tag: { getAll: tagGet },
		queue: {
			get: queueGet,
			getById: vi.fn(async (id: number) => {
				const first = (await queueGet({ page: 1, pageSize: 1000 })) as { records: QueueRow[] };
				return first.records.find((row) => row.id === id);
			}),
			delete: del,
		},
	};
	const createClient = vi.fn(() => client);
	const app = {
		config: {},
		arrClientFactory: { create: createClient },
		prisma,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	};
	return {
		app: app as unknown as FastifyInstance,
		del,
		apiPost,
		tagGet,
		client,
		prisma,
		strikeRows,
		createClient,
	};
}

function expectSonarrProtectionReads(queueGet: ReturnType<typeof makeQueueReader>) {
	expect(queueGet).toHaveBeenCalled();
}

function expectSonarrProtectionExpansion(queueGet: ReturnType<typeof makeQueueReader>) {
	expect(
		queueGet.mock.calls.every(
			([options]) =>
				options?.includeEpisode === true &&
				options.includeSeries === true &&
				options.includeUnknownSeriesItems === true,
		),
	).toBe(true);
}

function expectProfileOnlyExpansion(queueGet: ReturnType<typeof makeQueueReader>) {
	expect(queueGet.mock.calls.length).toBeGreaterThan(0);
	expect(
		queueGet.mock.calls.every(
			([options]) =>
				options?.includeSeries === true &&
				options.includeUnknownSeriesItems === true &&
				options.includeEpisode === undefined,
		),
	).toBe(true);
}

async function executeFixture(
	snapshots: QueueRow[][],
	{
		instance = makeInstance(),
		config: configOverrides = {},
		tagGet,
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
	const queueGet = makeQueueReader(snapshots, pageSize);
	const fixture = makeExecutorApp(instance, config, queueGet, { tagGet, configRead });
	const result = await executeQueueCleaner(fixture.app, instance, config);
	return { ...fixture, config, instance, queueGet, result };
}

function setImportAdapterWithCurrentQueueGate(
	row: QueueRow,
	submit: () => void,
	gateReached: () => void,
) {
	autoImportMocks.attemptAutoImport.mockReset().mockImplementation(async (...args: unknown[]) => {
		const options = args[4] as {
			currentQueueGate: (item: QueueRow, preparedOperationId?: string) => Promise<boolean>;
		};
		gateReached();
		const admitted = await options.currentQueueGate(row, "synthetic-prepared-operation");
		if (!admitted) return { attempted: false, success: false, safetyBlocked: true };
		submit();
		return { attempted: true, success: true };
	});
}

describe("Sonarr shared-source protection", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
	});
	afterEach(() => vi.useRealTimers());

	it("requests episodes, parent series and unknown-series rows for active protections", async () => {
		const fixture = await executeFixture([[sonarrRow(42, 201, { tags: [] })]]);
		expectSonarrProtectionReads(fixture.queueGet);
		expectSonarrProtectionExpansion(fixture.queueGet);
	});

	it("allows a manual run when scheduled cleaning is disabled", async () => {
		const fixture = await executeFixture([[sonarrRow(42, 201, { tags: [] })]], {
			config: { enabled: false },
		});
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(1);
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("uses only parent-series expansion for an active profile filter", async () => {
		const config = {
			tagFilterEnabled: false,
			includeTags: null,
			excludeTags: null,
			profileFilterEnabled: true,
			includeProfiles: "[7]",
			excludeProfiles: null,
			skipFutureEpisodes: false,
		};
		const fixture = await executeFixture([[sonarrRow(42, 201)]], { config });
		expectProfileOnlyExpansion(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(1);
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("retains a shared source when an affected sibling has an excluded profile", async () => {
		const candidate = sonarrRow(42, 201);
		const sibling = sonarrRow(43, 202);
		(sibling.series as Record<string, unknown>).qualityProfileId = 8;
		const fixture = await executeFixture([[candidate, sibling]], {
			config: {
				tagFilterEnabled: false,
				includeTags: null,
				excludeTags: null,
				profileFilterEnabled: true,
				includeProfiles: "[7]",
				excludeProfiles: null,
				skipFutureEpisodes: false,
			},
		});
		expectProfileOnlyExpansion(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it.each([
		{
			label: "missing",
			mutate: (series: Record<string, unknown>) => delete series.qualityProfileId,
		},
		{
			label: "malformed",
			mutate: (series: Record<string, unknown>) => (series.qualityProfileId = "7"),
		},
	])(
		"withholds an active profile filter when parent profile evidence is $label",
		async ({ mutate }) => {
			const row = sonarrRow(42, 201);
			mutate(row.series as Record<string, unknown>);
			const fixture = await executeFixture([[row]], {
				config: {
					tagFilterEnabled: false,
					includeTags: null,
					excludeTags: null,
					profileFilterEnabled: true,
					includeProfiles: "[7]",
					excludeProfiles: null,
					skipFutureEpisodes: false,
				},
			});
			expectProfileOnlyExpansion(fixture.queueGet);
			expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
			expect(fixture.del).not.toHaveBeenCalled();
		},
	);

	it("sees an unknown shared sibling on page two when unknown rows are requested", async () => {
		const candidate = sonarrRow(42, 201, { tags: [] });
		const unknownSibling = sonarrRow(43, 202, { tags: [] });
		delete unknownSibling.series;
		const fixture = await executeFixture([[candidate, unknownSibling]], { pageSize: 1 });
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.queueGet.mock.calls.map(([options]) => options?.page)).toContain(2);
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});
	it.each([
		{
			label: "explicit empty authoritative tags",
			tags: [] as TagState,
			futureSibling: false,
			eligible: true,
		},
		{
			label: "missing authoritative tags",
			tags: MISSING as TagState,
			futureSibling: false,
			eligible: false,
		},
		{
			label: "an unaired shared sibling",
			tags: [] as TagState,
			futureSibling: true,
			eligible: false,
		},
		{
			label: "missing tags and an unaired shared sibling",
			tags: MISSING as TagState,
			futureSibling: true,
			eligible: false,
		},
	])(
		"$label: admission is source-wide before strike or removal",
		async ({ tags, futureSibling, eligible }) => {
			const rows = [
				sonarrRow(42, 201, { tags }),
				sonarrRow(43, 202, {
					tags,
					airDateUtc: futureSibling ? "2026-12-04T00:00:00.000Z" : "2026-12-02T00:00:00.000Z",
				}),
			];
			const fixture = await executeFixture([rows]);
			expectSonarrProtectionReads(fixture.queueGet);
			if (eligible) {
				expect(fixture.prisma.queueCleanerStrike.create).toHaveBeenCalled();
				expect(fixture.result.warnedItems).toHaveLength(2);
				expect(fixture.del).not.toHaveBeenCalled();
				const secondRun = await executeQueueCleaner(fixture.app, fixture.instance, fixture.config);
				expect(fixture.del).toHaveBeenCalled();
				expect(secondRun.itemsCleaned).toBeGreaterThan(0);
			} else {
				expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
				expect(fixture.prisma.queueCleanerStrike.update).not.toHaveBeenCalled();
				expect(fixture.prisma.queueCleanerStrike.upsert).not.toHaveBeenCalled();
				expect(fixture.del).not.toHaveBeenCalled();
				expect(fixture.apiPost).not.toHaveBeenCalled();
			}
		},
	);
	it.each([
		{ label: "unknown", tags: [] as TagState, changed: undefined as TagState | undefined },
		{ label: "now protected", tags: [] as TagState, changed: [99] as TagState },
	])(
		"rechecks authoritative parent tags changed before strike ($label)",
		async ({ tags, changed }) => {
			const initial = [sonarrRow(42, 201, { tags })];
			const changedRow = sonarrRow(42, 201, { tags: changed ?? MISSING });
			const fixture = await executeFixture([initial, [changedRow]]);
			expectSonarrProtectionReads(fixture.queueGet);
			expect(fixture.queueGet.mock.calls.length).toBeGreaterThanOrEqual(4);
			expect(fixture.prisma.queueCleanerConfig.findUnique).toHaveBeenCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({ instanceId: fixture.config.instanceId }),
				}),
			);
			expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
			expect(fixture.del).not.toHaveBeenCalled();
		},
	);

	it("rechecks source membership before strike when an unaired sibling appears", async () => {
		const candidate = sonarrRow(42, 201, { tags: [] });
		const newlyObservedSibling = sonarrRow(43, 202, {
			tags: [],
			airDateUtc: "2026-12-04T00:00:00.000Z",
		});
		const fixture = await executeFixture([[candidate], [candidate, newlyObservedSibling]]);
		expectSonarrProtectionReads(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("reuses one witnessed pre-strike batch snapshot across candidate sources and rejects late pre-strike siblings", async () => {
		const first = sonarrRow(42, 201, { tags: [], downloadId: "a".repeat(40) });
		const second = sonarrRow(43, 202, { tags: [], downloadId: "b".repeat(40) });
		const lateFutureSibling = sonarrRow(44, 203, {
			tags: [],
			downloadId: "b".repeat(40),
			airDateUtc: "2026-12-04T00:00:00.000Z",
		});
		const fixture = await executeFixture([
			[first, second],
			[first, second, lateFutureSibling],
		]);
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.queueGet.mock.calls.length).toBe(4);
		expect(fixture.prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(1);
		expect(fixture.prisma.queueCleanerStrike.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ downloadHash: "a".repeat(40) }),
			}),
		);
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("performs a fresh per-action queue read before each removal when a late sibling appears after pre-strike validation", async () => {
		const first = sonarrRow(42, 201, { tags: [], downloadId: "a".repeat(40) });
		const second = sonarrRow(43, 202, { tags: [], downloadId: "b".repeat(40) });
		const lateFutureSibling = sonarrRow(44, 203, {
			tags: [],
			downloadId: "b".repeat(40),
			airDateUtc: "2026-12-04T00:00:00.000Z",
		});
		const fixture = await executeFixture(
			[
				[first, second], // initial read
				[first, second], // shared pre-strike batch snapshot
				[first, second], // fresh pre-removal read for first
				[first, second, lateFutureSibling], // fresh pre-removal read for second
			],
			{ config: { maxStrikes: 1 } },
		);
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.queueGet.mock.calls.length).toBe(8);
		expect(fixture.del).toHaveBeenCalledTimes(1);
		expect(fixture.del).toHaveBeenCalledWith(42, expect.any(Object));
		expect(fixture.result.status).toBe("partial");
	});

	it.each(["preview", "dry run"] as const)(
		"retains a protected shared source in %s without strikes or writes",
		async (mode) => {
			const rows = [
				sonarrRow(42, 201, { tags: [] }),
				sonarrRow(43, 202, { tags: [], airDateUtc: "2026-12-04T00:00:00.000Z" }),
			];
			const fixture = await executeFixture([rows]);
			const result =
				mode === "preview"
					? await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config)
					: await executeQueueCleaner(fixture.app, fixture.instance, {
							...fixture.config,
							dryRunMode: true,
						});
			expectSonarrProtectionReads(fixture.queueGet);
			expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
			expect(fixture.prisma.queueCleanerStrike.upsert).not.toHaveBeenCalled();
			expect(fixture.del).not.toHaveBeenCalled();
			expect(fixture.apiPost).not.toHaveBeenCalled();
			if (mode === "preview") expect(result).toMatchObject({ wouldRemove: 0 });
			else expect(result).toMatchObject({ isDryRun: true, itemsCleaned: 0 });
		},
	);

	it("classifies a future shared sibling as skipped in enhanced preview", async () => {
		const rows = [
			sonarrRow(42, 201, { tags: [] }),
			sonarrRow(43, 202, { tags: [], airDateUtc: "2026-12-04T00:00:00.000Z" }),
		];
		const fixture = await executeFixture([rows]);
		const preview = await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config);
		expect(preview.previewItems).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: 42, action: "skip", rule: "future_episode" }),
				expect.objectContaining({ id: 43, action: "skip", rule: "future_episode" }),
			]),
		);
		expect(preview.ruleSummary.future_episode).toBe(2);
		expect(preview.wouldSkip).toBe(2);
	});

	it("classifies missing numeric-tag authority as retained in enhanced preview", async () => {
		const row = sonarrRow(42, 201, { tags: MISSING });
		const fixture = await executeFixture([[row]]);
		const preview = await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config);
		expect(preview.previewItems).toEqual([
			expect.objectContaining({ id: 42, action: "skip", rule: "source_retained" }),
		]);
		expect(preview.ruleSummary.source_retained).toBe(1);
		expect(preview.wouldSkip).toBe(1);
	});

	it("classifies a tag-name whitelist match in enhanced preview", async () => {
		const rows = [sonarrRow(42, 201, { tags: [5] }), sonarrRow(43, 202, { tags: [5] })];
		const fixture = await executeFixture([rows], {
			config: {
				tagFilterEnabled: false,
				includeTags: null,
				excludeTags: null,
				whitelistEnabled: true,
				whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "protected" }]),
			},
			tagGet: vi.fn().mockResolvedValue([{ id: 5, label: "protected" }]),
		});
		const preview = await executeEnhancedPreview(fixture.app, fixture.instance, fixture.config);
		expect(preview.previewItems).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: 42, action: "whitelist", rule: "whitelisted" }),
				expect.objectContaining({ id: 43, action: "whitelist", rule: "whitelisted" }),
			]),
		);
		expect(preview.ruleSummary.whitelisted).toBe(2);
		expect(preview.wouldSkip).toBe(2);
	});

	it("submits an eligible Sonarr auto-import only after the current queue gate passes", async () => {
		const row: QueueRow = {
			...sonarrRow(42, 201, { tags: [] }),
			status: "queued",
			trackedDownloadStatus: "ok",
			trackedDownloadState: "importPending",
			statusMessages: [],
			errorMessage: undefined,
			protocol: "usenet",
		};
		const submit = vi.fn(() => undefined);
		const gateReached = vi.fn(() => undefined);
		setImportAdapterWithCurrentQueueGate(row, submit, gateReached);
		const fixture = await executeFixture([[row], [row], [row], [row]], {
			config: {
				stalledEnabled: false,
				importPendingEnabled: true,
				importPendingThresholdMins: 0,
				autoImportEnabled: true,
				autoImportSafeOnly: false,
				autoImportMaxAttempts: 2,
				autoImportCooldownMins: 0,
				maxStrikes: 1,
			},
		});
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.queueGet).toHaveBeenCalledTimes(8);
		expect(fixture.prisma.queueCleanerConfig.findUnique).toHaveBeenCalled();
		expect(gateReached).toHaveBeenCalledOnce();
		expect(submit).toHaveBeenCalledOnce();
		expect(autoImportMocks.attemptAutoImport).toHaveBeenCalledOnce();
		expect(fixture.del).not.toHaveBeenCalled();
		expect(fixture.apiPost).not.toHaveBeenCalled();
	});

	it("reaches but fails the Sonarr auto-import gate when parent tags change", async () => {
		const row: QueueRow = {
			...sonarrRow(42, 201, { tags: [] }),
			status: "queued",
			trackedDownloadStatus: "ok",
			trackedDownloadState: "importPending",
			statusMessages: [],
			errorMessage: undefined,
			protocol: "usenet",
		};
		const changedTags = {
			...row,
			series: { ...(row.series as Record<string, unknown>), tags: [99] },
		};
		const submit = vi.fn(() => undefined);
		const gateReached = vi.fn(() => undefined);
		setImportAdapterWithCurrentQueueGate(row, submit, gateReached);
		const fixture = await executeFixture([[row], [row], [row], [changedTags]], {
			config: {
				stalledEnabled: false,
				importPendingEnabled: true,
				importPendingThresholdMins: 0,
				autoImportEnabled: true,
				autoImportSafeOnly: false,
				autoImportMaxAttempts: 2,
				autoImportCooldownMins: 0,
				maxStrikes: 1,
			},
		});
		expectSonarrProtectionExpansion(fixture.queueGet);
		expect(fixture.queueGet).toHaveBeenCalledTimes(8);
		expect(gateReached).toHaveBeenCalledOnce();
		expect(submit).not.toHaveBeenCalled();
		expect(autoImportMocks.attemptAutoImport).toHaveBeenCalledOnce();
		expect(fixture.del).not.toHaveBeenCalled();
		expect(fixture.apiPost).not.toHaveBeenCalled();
	});

	it("rechecks authoritative protection before action after removal-threshold admission", async () => {
		const candidate = sonarrRow(42, 201, { tags: [] });
		const tagsBecomeMissing = sonarrRow(42, 201, { tags: MISSING });
		const fixture = await executeFixture([[candidate], [candidate], [tagsBecomeMissing]], {
			config: { maxStrikes: 1 },
		});
		expectSonarrProtectionReads(fixture.queueGet);
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "missing mapping", tagRows: [] },
		{
			label: "ambiguous duplicate ID",
			tagRows: [
				{ id: 5, label: "safe" },
				{ id: 5, label: "other" },
			],
		},
	])("does not admit a tag-name whitelist with an $label", async ({ tagRows }) => {
		const tagGet = vi.fn().mockResolvedValue(tagRows);
		const rows = [sonarrRow(42, 201, { tags: [5] })];
		const fixture = await executeFixture([rows], {
			config: {
				tagFilterEnabled: false,
				includeTags: null,
				excludeTags: null,
				whitelistEnabled: true,
				whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "protected" }]),
			},
			tagGet,
		});
		expectSonarrProtectionReads(fixture.queueGet);
		expect(tagGet).toHaveBeenCalled();
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("does not need the instance tag dictionary for numeric-only filters", async () => {
		const tagGet = vi
			.fn()
			.mockRejectedValue(new Error("numeric filtering must not read tag labels"));
		const fixture = await executeFixture([[sonarrRow(42, 201, { tags: [5] })]], {
			config: { maxStrikes: 1 },
			tagGet,
		});
		expectSonarrProtectionReads(fixture.queueGet);
		expect(tagGet).not.toHaveBeenCalled();
		expect(fixture.del).toHaveBeenCalled();
	});

	it("does not reuse parent evidence across Sonarr instances sharing the same series ID", async () => {
		const firstInstance = makeInstance({ id: "sonarr-one", userId: "user-one" });
		const secondInstance = makeInstance({ id: "sonarr-two", userId: "user-two" });
		const first = await executeFixture([[sonarrRow(42, 201, { tags: [] })]], {
			instance: firstInstance,
		});
		const second = await executeFixture([[sonarrRow(42, 201, { tags: MISSING })]], {
			instance: secondInstance,
		});
		expectSonarrProtectionReads(first.queueGet);
		expectSonarrProtectionReads(second.queueGet);
		expect(first.prisma.queueCleanerStrike.create).toHaveBeenCalled();
		const firstRemoval = await executeQueueCleaner(first.app, first.instance, first.config);
		expect(firstRemoval.itemsCleaned).toBeGreaterThan(0);
		expect(first.del).toHaveBeenCalled();
		expect(second.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(second.del).not.toHaveBeenCalled();
		expect(first.createClient).toHaveBeenCalledWith(firstInstance);
		expect(second.createClient).toHaveBeenCalledWith(secondInstance);
	});

	it.each([
		{
			label: "episode parent binding missing",
			mutate: (row: QueueRow) => {
				delete (row.episode as Record<string, unknown>).seriesId;
			},
		},
		{
			label: "episode parent binding mismatched",
			mutate: (row: QueueRow) => {
				(row.episode as Record<string, unknown>).seriesId = 999;
			},
		},
		{
			label: "expanded series binding mismatched",
			mutate: (row: QueueRow) => {
				(row.series as Record<string, unknown>).id = 999;
			},
		},
	])("defers when expanded Sonarr identity is $label", async ({ mutate }) => {
		const row = sonarrRow(42, 201, { tags: [] });
		mutate(row);
		const fixture = await executeFixture([[row]]);
		expectSonarrProtectionReads(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it("does not admit a source when the stored protection config changed before strike", async () => {
		const current = makeConfig("sonarr-a", { skipFutureEpisodes: true });
		const configRead = vi.fn().mockResolvedValue(current);
		const future = [sonarrRow(42, 201, { tags: [], airDateUtc: "2026-12-04T00:00:00.000Z" })];
		const fixture = await executeFixture([future], {
			config: { skipFutureEpisodes: false },
			configRead,
		});
		expect(fixture.prisma.queueCleanerConfig.findUnique).toHaveBeenCalled();
		expectSonarrProtectionReads(fixture.queueGet);
		expect(fixture.prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(fixture.del).not.toHaveBeenCalled();
	});

	it.each([
		{ label: "changed", changed: true },
		{ label: "stable", changed: false },
	])("rechecks $label stored settings at the removal threshold", async ({ changed }) => {
		const row = sonarrRow(42, 201, { tags: [] });
		const initial = makeConfig("sonarr-a", { maxStrikes: 1 });
		const current = changed ? { ...initial, excludeTags: "[5]" } : initial;
		const configRead = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(current);
		const fixture = await executeFixture([[row]], { config: initial, configRead });

		expect(configRead.mock.calls).toEqual([
			[{ where: { instanceId: fixture.instance.id } }],
			[{ where: { instanceId: fixture.instance.id } }],
		]);
		expectSonarrProtectionReads(fixture.queueGet);
		if (changed) {
			expect(fixture.del).not.toHaveBeenCalled();
			expect(fixture.result.status).toBe("partial");
			expect(fixture.result.skippedItems).toContainEqual(
				expect.objectContaining({
					id: 42,
					reason: "Sonarr settings changed or are unavailable; action deferred.",
				}),
			);
		} else {
			expect(fixture.result.status).toBe("completed");
			expect(fixture.result.itemsCleaned).toBe(1);
			expect(fixture.del).toHaveBeenCalledTimes(1);
			expect(fixture.del).toHaveBeenCalledWith(42, expect.anything());
		}
	});
});
