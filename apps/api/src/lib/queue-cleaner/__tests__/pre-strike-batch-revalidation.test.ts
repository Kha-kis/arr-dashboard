import { NotFoundError } from "arr-sdk";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loggers } from "../../logger.js";
import type { QueueCleanerConfig, ServiceInstance } from "../../prisma.js";
import { executeQueueCleaner } from "../cleaner-executor.js";
import { QueueObservationError } from "../queue-observation.js";

const autoImportMocks = vi.hoisted(() => ({ attemptAutoImport: vi.fn() }));

vi.mock("../auto-import-handler.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../auto-import-handler.js")>();
	return { ...actual, attemptAutoImport: autoImportMocks.attemptAutoImport };
});

type QueueRow = Record<string, unknown>;

function makeInstance(
	service: "SONARR" | "RADARR" | "LIDARR" | "READARR",
	overrides: Partial<ServiceInstance> = {},
): ServiceInstance {
	return {
		id: `inst-${service.toLowerCase()}`,
		userId: "user-1",
		service,
		label: `Synthetic ${service}`,
		baseUrl: `http://${service.toLowerCase()}.invalid`,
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
		id: `cfg-${instanceId}`,
		instanceId,
		enabled: true,
		dryRunMode: false,
		minQueueAgeMins: 0,
		maxRemovalsPerRun: 10,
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
		skipFutureEpisodes: false,
		whitelistEnabled: false,
		whitelistPatterns: null,
		tagFilterEnabled: false,
		includeTags: null,
		excludeTags: null,
		profileFilterEnabled: false,
		includeProfiles: null,
		excludeProfiles: null,
		strikeSystemEnabled: true,
		maxStrikes: 3,
		strikeDecayHours: 24,
		autoImportEnabled: false,
		autoImportMaxAttempts: 3,
		autoImportCooldownMins: 30,
		autoImportSafeOnly: false,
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

function makeRow(
	service: "SONARR" | "RADARR" | "LIDARR" | "READARR",
	id: number,
	overrides: QueueRow = {},
): QueueRow {
	const downloadId = `${id.toString(16).padStart(40, "a")}`;
	const base: QueueRow = {
		id,
		title: `Synthetic.Release.${id}`,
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
	};
	if (service === "SONARR") {
		return {
			...base,
			seriesId: 100 + id,
			episodeId: 200 + id,
			episode: { id: 200 + id, seriesId: 100 + id, airDateUtc: "2026-12-02T00:00:00.000Z" },
			series: { id: 100 + id, tags: [], qualityProfileId: 7 },
			...overrides,
		};
	}
	if (service === "RADARR") {
		return {
			...base,
			movieId: 100 + id,
			movie: { id: 100 + id, tags: [], qualityProfileId: 7 },
			...overrides,
		};
	}
	if (service === "LIDARR") {
		return {
			...base,
			artistId: 100 + id,
			albumId: 200 + id,
			artist: { id: 100 + id, tags: [], qualityProfileId: 7 },
			...overrides,
		};
	}
	return {
		...base,
		authorId: 100 + id,
		bookId: 200 + id,
		author: { id: 100 + id, tags: [], qualityProfileId: 7 },
		...overrides,
	};
}

function makePagedReader(rows: QueueRow[], pageSize = 1000) {
	return vi.fn(async (options?: Record<string, unknown>) => {
		const page = Number(options?.page ?? 1);
		const start = (page - 1) * pageSize;
		return {
			page,
			pageSize,
			totalRecords: rows.length,
			records: rows.slice(start, start + pageSize),
		};
	});
}

function makeApp(
	instance: ServiceInstance,
	config: QueueCleanerConfig,
	{
		queueGet,
		queueGetById,
		tagGet = vi.fn().mockResolvedValue([]),
		serviceInstanceFindUnique,
		configFindUnique,
	}: {
		queueGet: ReturnType<typeof vi.fn>;
		queueGetById?: ReturnType<typeof vi.fn>;
		tagGet?: ReturnType<typeof vi.fn>;
		serviceInstanceFindUnique?: ReturnType<typeof vi.fn>;
		configFindUnique?: ReturnType<typeof vi.fn>;
	},
) {
	const del = vi.fn().mockResolvedValue(undefined);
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
		deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
	};
	const prisma = {
		arrImportOperation: { findMany: vi.fn().mockResolvedValue([]) },
		arrImportSourceClaim: { findMany: vi.fn().mockResolvedValue([]) },
		serviceInstance: {
			findUnique: serviceInstanceFindUnique ?? vi.fn().mockResolvedValue(instance),
		},
		queueCleanerConfig: {
			findUnique: configFindUnique ?? vi.fn().mockResolvedValue(config),
		},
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
		post: vi.fn(),
		manualImport: { get: vi.fn() },
		tag: { getAll: tagGet },
		queue: {
			get: queueGet,
			getById: queueGetById ?? vi.fn(),
			delete: del,
		},
	};
	const app = {
		config: {},
		arrClientFactory: { create: vi.fn(() => client) },
		prisma,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	} as unknown as FastifyInstance;
	return { app, prisma, del, queueGet, queueGetById, tagGet };
}

describe("Queue Cleaner pre-strike batch revalidation (Option 2)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
		autoImportMocks.attemptAutoImport.mockReset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("reuses one witnessed multi-page queue snapshot and one /tag read across all pre-strike candidates", async () => {
		const instance = makeInstance("SONARR");
		const config = makeConfig(instance.id, {
			tagFilterEnabled: true,
			excludeTags: "[99]",
			whitelistEnabled: true,
			whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "keep-me" }]),
			strikeSystemEnabled: true,
			maxStrikes: 3,
		});
		const rows = [1, 2, 3, 4, 5].map((id) => makeRow("SONARR", id));
		const queueGet = makePagedReader(rows, 3);
		const tagGet = vi.fn().mockResolvedValue([{ id: 50, label: "keep-me" }]);
		const { app, prisma, del } = makeApp(instance, config, { queueGet, tagGet });

		const result = await executeQueueCleaner(app, instance, config);

		expect(result).toMatchObject({ status: "completed", itemsWarned: 5, itemsCleaned: 0 });
		// 2 pages x 2 passes for initial read + 2 pages x 2 passes for one pre-strike batch snapshot.
		expect(queueGet).toHaveBeenCalledTimes(8);
		// 1 initial /tag read + 1 pre-strike batch /tag read (not 1 + 5).
		expect(tagGet).toHaveBeenCalledTimes(2);
		expect(prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(5);
		expect(del).not.toHaveBeenCalled();
	});

	it("reuses one witnessed multi-page snapshot for Radarr without parent protection", async () => {
		const instance = makeInstance("RADARR");
		const config = makeConfig(instance.id, { strikeSystemEnabled: true, maxStrikes: 3 });
		const rows = [1, 2, 3, 4, 5].map((id) => makeRow("RADARR", id));
		const queueGet = makePagedReader(rows, 3);
		const tagGet = vi.fn().mockResolvedValue([]);
		const { app, prisma, del } = makeApp(instance, config, { queueGet, tagGet });

		const result = await executeQueueCleaner(app, instance, config);

		expect(result).toMatchObject({ status: "completed", itemsWarned: 5, itemsCleaned: 0 });
		expect(queueGet).toHaveBeenCalledTimes(8);
		expect(tagGet).not.toHaveBeenCalled();
		expect(prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(5);
		expect(del).not.toHaveBeenCalled();
	});

	it("checks connection and configuration before taking any pre-strike queue snapshot", async () => {
		const instance = makeInstance("RADARR");
		const config = makeConfig(instance.id, {
			tagFilterEnabled: true,
			excludeTags: "[99]",
			strikeSystemEnabled: true,
			maxStrikes: 3,
		});
		const rows = [1, 2, 3].map((id) => makeRow("RADARR", id));

		const connQueueGet = makePagedReader(rows);
		const connTagGet = vi.fn().mockResolvedValue([]);
		const connFixture = makeApp(instance, config, {
			queueGet: connQueueGet,
			tagGet: connTagGet,
			serviceInstanceFindUnique: vi.fn().mockResolvedValue(null),
		});
		const connResult = await executeQueueCleaner(connFixture.app, instance, config);
		expect(connResult).toMatchObject({ status: "partial", itemsWarned: 0, itemsCleaned: 0 });
		expect(connResult.skippedItems).toHaveLength(3);
		// Only the initial 2-pass read ran; zero pre-strike queue reads occurred.
		expect(connQueueGet).toHaveBeenCalledTimes(2);
		expect(connTagGet).not.toHaveBeenCalled();

		const cfgQueueGet = makePagedReader(rows);
		const cfgFixture = makeApp(instance, config, {
			queueGet: cfgQueueGet,
			configFindUnique: vi.fn().mockResolvedValue({ ...config, excludeTags: "[99, 100]" }),
		});
		const cfgResult = await executeQueueCleaner(cfgFixture.app, instance, config);
		expect(cfgResult).toMatchObject({ status: "partial", itemsWarned: 0, itemsCleaned: 0 });
		expect(cfgResult.skippedItems).toHaveLength(3);
		expect(cfgQueueGet).toHaveBeenCalledTimes(2);
	});

	it("caches pre-strike snapshot failure across all candidates without retrying provider calls", async () => {
		const instance = makeInstance("RADARR");
		const config = makeConfig(instance.id, { strikeSystemEnabled: true, maxStrikes: 3 });
		const rows = [1, 2, 3, 4].map((id) => makeRow("RADARR", id));
		const queueGet = vi
			.fn()
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 4, records: rows })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 4, records: rows })
			.mockRejectedValue(new NotFoundError("synthetic private provider error"));
		const { app, prisma, del } = makeApp(instance, config, { queueGet });
		const warn = vi.spyOn(loggers.queueCleaner, "warn").mockImplementation(() => undefined);

		try {
			const result = await executeQueueCleaner(app, instance, config);
			expect(result).toMatchObject({ status: "partial", itemsWarned: 0, itemsCleaned: 0 });
			expect(result.skippedItems).toHaveLength(4);
			expect(
				result.skippedItems.every(
					(item) =>
						item.reason ===
						"Queue target identity or safety evidence is unavailable (at queue-observation: provider-not-found); action deferred.",
				),
			).toBe(true);
			// 2 initial passes + exactly 1 failed pre-strike attempt (not retried 4 times).
			expect(queueGet).toHaveBeenCalledTimes(3);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
			expect(del).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("caches unreachable /tag failure during pre-strike batch and fails closed for all candidates", async () => {
		const instance = makeInstance("SONARR");
		const config = makeConfig(instance.id, {
			whitelistEnabled: true,
			whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "keep-me" }]),
			strikeSystemEnabled: true,
			maxStrikes: 3,
		});
		const rows = [1, 2, 3].map((id) => makeRow("SONARR", id));
		const queueGet = makePagedReader(rows);
		const tagGet = vi
			.fn()
			.mockResolvedValueOnce([{ id: 50, label: "keep-me" }])
			.mockRejectedValue(new Error("synthetic tag outage"));
		const { app, prisma, del } = makeApp(instance, config, { queueGet, tagGet });

		const result = await executeQueueCleaner(app, instance, config);

		expect(result).toMatchObject({ status: "partial", itemsWarned: 0, itemsCleaned: 0 });
		expect(result.skippedItems).toHaveLength(3);
		// 1 initial /tag call + 1 failed pre-strike /tag call (cached across remaining candidates).
		expect(tagGet).toHaveBeenCalledTimes(2);
		expect(queueGet).toHaveBeenCalledTimes(4);
		expect(prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(del).not.toHaveBeenCalled();
	});

	it("preserves Readarr getById without batch queue reads when unprotected, and batches when parent protection is active", async () => {
		const instance = makeInstance("READARR");
		const rows = [1, 2, 3].map((id) => makeRow("READARR", id));

		// Unprotected Readarr: keeps lightweight getById per candidate (no pre-strike full-queue read).
		const unprotectedConfig = makeConfig(instance.id, { strikeSystemEnabled: true, maxStrikes: 3 });
		const unprotectedQueueGet = makePagedReader(rows);
		const unprotectedGetById = vi.fn(async (id: number) => rows.find((row) => row.id === id));
		const unprotectedFixture = makeApp(instance, unprotectedConfig, {
			queueGet: unprotectedQueueGet,
			queueGetById: unprotectedGetById,
		});
		const unprotectedResult = await executeQueueCleaner(
			unprotectedFixture.app,
			instance,
			unprotectedConfig,
		);
		expect(unprotectedResult).toMatchObject({ status: "completed", itemsWarned: 3 });
		expect(unprotectedQueueGet).toHaveBeenCalledTimes(2);
		expect(unprotectedGetById).toHaveBeenCalledTimes(3);

		// Protected Readarr: uses one witnessed batch snapshot in pre-strike instead of 3 full-queue reads.
		const protectedConfig = makeConfig(instance.id, {
			tagFilterEnabled: true,
			excludeTags: "[99]",
			strikeSystemEnabled: true,
			maxStrikes: 3,
		});
		const protectedQueueGet = makePagedReader(rows);
		const protectedGetById = vi.fn();
		const protectedFixture = makeApp(instance, protectedConfig, {
			queueGet: protectedQueueGet,
			queueGetById: protectedGetById,
		});
		const protectedResult = await executeQueueCleaner(
			protectedFixture.app,
			instance,
			protectedConfig,
		);
		expect(protectedResult).toMatchObject({ status: "completed", itemsWarned: 3 });
		expect(protectedQueueGet).toHaveBeenCalledTimes(4);
		expect(protectedGetById).not.toHaveBeenCalled();
	});

	it("always performs fresh live revalidation before removal and before auto-import submission", async () => {
		// 1) Removal path: pre-strike batch sees both items eligible, then item 2 drifts before delete.
		const radarr = makeInstance("RADARR");
		const removeConfig = makeConfig(radarr.id, {
			tagFilterEnabled: true,
			excludeTags: "[99]",
			strikeSystemEnabled: true,
			maxStrikes: 1,
		});
		const row1 = makeRow("RADARR", 1);
		const row2 = makeRow("RADARR", 2);
		const row2NowProtected = makeRow("RADARR", 2, {
			movie: { id: 102, tags: [99], qualityProfileId: 7 },
		});
		let removeCall = 0;
		const snapshots = [
			[row1, row2], // initial read (calls 1-2)
			[row1, row2], // shared pre-strike batch snapshot (calls 3-4)
			[row1, row2], // fresh pre-removal read for row1 (calls 5-6)
			[row1, row2NowProtected], // fresh pre-removal read for row2 (calls 7-8)
		];
		const removeQueueGet = vi.fn(async () => {
			const snapshot = snapshots[Math.min(Math.floor(removeCall / 2), snapshots.length - 1)]!;
			removeCall++;
			return { page: 1, pageSize: 1000, totalRecords: snapshot.length, records: snapshot };
		});
		const removeFixture = makeApp(radarr, removeConfig, { queueGet: removeQueueGet });
		const removeResult = await executeQueueCleaner(removeFixture.app, radarr, removeConfig);
		expect(removeResult).toMatchObject({ status: "partial", itemsCleaned: 1 });
		expect(removeQueueGet).toHaveBeenCalledTimes(8);
		expect(removeFixture.del).toHaveBeenCalledTimes(1);
		expect(removeFixture.del).toHaveBeenCalledWith(1, expect.any(Object));

		// 2) Auto-import path: currentQueueGate triggers a fresh live read (not the batch snapshot).
		const importConfig = makeConfig(radarr.id, {
			stalledEnabled: false,
			importPendingEnabled: true,
			importPendingThresholdMins: 0,
			autoImportEnabled: true,
			strikeSystemEnabled: false,
		});
		const importRow = makeRow("RADARR", 10, {
			status: "completed",
			sizeleft: 0,
			trackedDownloadState: "importPending",
			statusMessages: [{ title: "Import pending", messages: ["Waiting to import"] }],
			errorMessage: null,
		});
		const importQueueGet = vi
			.fn()
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockResolvedValueOnce({ page: 1, pageSize: 1000, totalRecords: 1, records: [importRow] })
			.mockRejectedValue(
				new QueueObservationError(
					"queue-changed",
					"Queue changed between observations; cleanup deferred.",
				),
			);
		let gateResult: boolean | undefined;
		autoImportMocks.attemptAutoImport.mockImplementationOnce(
			async (
				_app: unknown,
				_inst: unknown,
				_dl: unknown,
				_title: unknown,
				options: { currentQueueGate: (cur: unknown, opId: string) => Promise<boolean> },
			) => {
				gateResult = await options.currentQueueGate(importRow, "op-1");
				return { success: false, safetyBlocked: true, commandState: "blocked" };
			},
		);
		const importFixture = makeApp(radarr, importConfig, { queueGet: importQueueGet });
		const importResult = await executeQueueCleaner(importFixture.app, radarr, importConfig);
		expect(gateResult).toBe(false);
		expect(importResult).toMatchObject({ status: "partial", itemsCleaned: 0 });
		// 2 initial + 2 pre-strike batch + 2 pre-action revalidate + 1 failed fresh gate attempt.
		expect(importQueueGet).toHaveBeenCalledTimes(7);
		expect(importFixture.del).not.toHaveBeenCalled();
	});

	it("recovers lazily when candidate 1 fails connection and candidate 2 succeeds", async () => {
		const instance = makeInstance("RADARR");
		const config = makeConfig(instance.id, { strikeSystemEnabled: true, maxStrikes: 3 });
		const rows = [makeRow("RADARR", 1), makeRow("RADARR", 2)];
		const queueGet = makePagedReader(rows);
		const serviceInstanceFindUnique = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValue(instance);
		const { app, prisma, del } = makeApp(instance, config, {
			queueGet,
			serviceInstanceFindUnique,
		});

		const result = await executeQueueCleaner(app, instance, config);

		expect(result).toMatchObject({ status: "partial", itemsWarned: 1, itemsCleaned: 0 });
		expect(result.skippedItems).toHaveLength(1);
		expect(result.skippedItems[0]?.id).toBe(1);
		expect(queueGet).toHaveBeenCalledTimes(4);
		expect(prisma.queueCleanerStrike.create).toHaveBeenCalledTimes(1);
		expect(del).not.toHaveBeenCalled();
	});

	it("caches pass-2 queue-changed drift across all pre-strike candidates with sanitized attribution", async () => {
		const instance = makeInstance("RADARR");
		const config = makeConfig(instance.id, { strikeSystemEnabled: true, maxStrikes: 3 });
		const row1 = makeRow("RADARR", 1);
		const row2 = makeRow("RADARR", 2);
		const row3 = makeRow("RADARR", 3);
		const driftedRow3 = makeRow("RADARR", 3, { downloadId: "f".repeat(40) });
		const queueGet = vi
			.fn()
			.mockResolvedValueOnce({
				page: 1,
				pageSize: 1000,
				totalRecords: 3,
				records: [row1, row2, row3],
			})
			.mockResolvedValueOnce({
				page: 1,
				pageSize: 1000,
				totalRecords: 3,
				records: [row1, row2, row3],
			})
			.mockResolvedValueOnce({
				page: 1,
				pageSize: 1000,
				totalRecords: 3,
				records: [row1, row2, row3],
			})
			.mockResolvedValueOnce({
				page: 1,
				pageSize: 1000,
				totalRecords: 3,
				records: [row1, row2, driftedRow3],
			});
		const { app, prisma, del } = makeApp(instance, config, { queueGet });

		const result = await executeQueueCleaner(app, instance, config);

		expect(result).toMatchObject({ status: "partial", itemsWarned: 0, itemsCleaned: 0 });
		expect(result.skippedItems).toHaveLength(3);
		expect(
			result.skippedItems.every(
				(item) =>
					item.reason ===
					"Queue target identity or safety evidence is unavailable (at queue-observation: queue-changed); action deferred.",
			),
		).toBe(true);
		// 2 initial passes + 2 pre-strike passes (pass-2 drift cached across all 3 candidates).
		expect(queueGet).toHaveBeenCalledTimes(4);
		expect(prisma.queueCleanerStrike.create).not.toHaveBeenCalled();
		expect(del).not.toHaveBeenCalled();
	});

	it("re-reads /tag fresh before removal and bounds fresh reads to maxRemovalsPerRun when strikeSystemEnabled is false", async () => {
		// 1) Tag-label rename between pre-strike batch and pre-removal blocks deletion.
		const sonarr = makeInstance("SONARR");
		const tagConfig = makeConfig(sonarr.id, {
			whitelistEnabled: true,
			whitelistPatterns: JSON.stringify([{ type: "tag", pattern: "keep-me" }]),
			strikeSystemEnabled: false,
			maxRemovalsPerRun: 10,
		});
		const taggedRow = makeRow("SONARR", 1, {
			series: { id: 101, tags: [50], qualityProfileId: 7 },
		});
		const tagQueueGet = makePagedReader([taggedRow]);
		const tagGet = vi
			.fn()
			.mockResolvedValueOnce([{ id: 50, label: "other-tag" }]) // initial read
			.mockResolvedValueOnce([{ id: 50, label: "other-tag" }]) // pre-strike batch
			.mockResolvedValueOnce([{ id: 50, label: "keep-me" }]); // fresh pre-removal read
		const tagFixture = makeApp(sonarr, tagConfig, { queueGet: tagQueueGet, tagGet });
		const tagResult = await executeQueueCleaner(tagFixture.app, sonarr, tagConfig);
		expect(tagResult).toMatchObject({ status: "partial", itemsCleaned: 0 });
		expect(tagGet).toHaveBeenCalledTimes(3);
		expect(tagFixture.del).not.toHaveBeenCalled();

		// 2) With strikeSystemEnabled=false and 4 candidates vs maxRemovalsPerRun=2:
		// 1 initial read (2) + 1 pre-strike batch (2) + 2 fresh pre-removal reads (4) = 8 calls.
		const radarr = makeInstance("RADARR");
		const capConfig = makeConfig(radarr.id, {
			strikeSystemEnabled: false,
			maxRemovalsPerRun: 2,
		});
		const capRows = [1, 2, 3, 4].map((id) => makeRow("RADARR", id));
		const capQueueGet = makePagedReader(capRows);
		const capFixture = makeApp(radarr, capConfig, { queueGet: capQueueGet });
		const capResult = await executeQueueCleaner(capFixture.app, radarr, capConfig);
		expect(capResult).toMatchObject({ status: "completed", itemsCleaned: 2, itemsSkipped: 2 });
		expect(capQueueGet).toHaveBeenCalledTimes(8);
		expect(capFixture.del).toHaveBeenCalledTimes(2);
	});
});
