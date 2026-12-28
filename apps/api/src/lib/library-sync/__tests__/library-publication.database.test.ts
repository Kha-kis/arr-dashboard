import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SonarrClient } from "arr-sdk";
import Database from "better-sqlite3";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { registerFetchRoutes } from "../../../routes/library/fetch-routes.js";
import { registerMonitorRoutes } from "../../../routes/library/monitor-routes.js";
import { registerSyncRoutes } from "../../../routes/library/sync-routes.js";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { createArrServiceFingerprint } from "../../arr/service-fingerprint.js";
import * as runtime from "../../backup/restore-runtime-client.js";
import {
	JellyfinMutationRepository,
	recoverLabelSyncMutationAttempts,
} from "../../label-sync/jellyfin-mutation-repository.js";
import { registerLabelSyncMutationAdmission } from "../../label-sync/mutation-admission.js";
import { triggerLabelSyncForItem } from "../../label-sync/trigger-for-item.js";
import { buildSeriesItem } from "../../library/series-normalizer.js";
import { publishSonarrEpisodeDeletion } from "../../library-cleanup/episode-cache-publication.js";
import { getLibrarySyncScheduler, LibrarySyncScheduler } from "../sync-scheduler.js";

vi.mock("../../label-sync/trigger-for-item.js", () => ({
	triggerLabelSyncForItem: vi.fn().mockResolvedValue({
		rulesFired: 1,
		results: [{ outcome: { status: "success" } }],
		totals: { failures: 0 },
	}),
}));

const schema = new SqliteSchemaFixture((path) => {
	const db = new Database(path);
	try {
		const sql = readFileSync(
			new URL("../../../../prisma/runtime-schema/sqlite-v1.sql", import.meta.url),
			"utf8",
		);
		// The registry also contains upgrade-only ALTERs. Start from the current empty model.
		for (const atom of sql.split(/^-- arr-schema-atom [^\n]+\n/m)) {
			if (/^\s*CREATE (?:UNIQUE )?(?:TABLE|INDEX)\b/.test(atom)) db.exec(atom);
		}
	} finally {
		db.close();
	}
});
beforeAll(() => schema.initialize());
afterAll(() => schema.dispose());
const dispose: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const release of dispose.splice(0)) await release();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const lastSuccess = new Date("2025-01-01T00:00:00Z");
const instanceId = "series-library";
function response(items: unknown[], stop: number, whole = false) {
	const prefix =
		"[" +
		items
			.slice(0, stop)
			.map((x) => JSON.stringify(x))
			.join(",");
	const suffix = stop === items.length ? "]" : ",null]";
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const part of whole ? [prefix + suffix] : [prefix, suffix])
					controller.enqueue(encoder.encode(part));
				controller.close();
			},
		}),
	);
}
async function fixture(target = 1, tagChange = true) {
	const dir = mkdtempSync(join(tmpdir(), "library-publication-"));
	const dbPath = join(dir, "library.db");
	schema.copyTo(dbPath);
	const db = createTestPrismaClient(dbPath);
	const app = Fastify({ logger: false });
	dispose.push(async () => {
		await app.close();
		await db.$disconnect();
		rmSync(dir, { force: true, recursive: true });
	});
	const user = await db.user.create({ data: { id: "library-owner", username: "synthetic" } });
	const instance = await db.serviceInstance.create({
		data: {
			id: instanceId,
			userId: user.id,
			service: "SONARR",
			label: "Synthetic",
			baseUrl: "https://synthetic.invalid",
			encryptedApiKey: "test",
			encryptionIv: "test",
		},
	});
	await db.restoreRuntimeControl.create({
		data: { id: 1, phase: "running", destinationInstallationId: "test-installation" },
	});
	await db.librarySyncStatus.create({
		data: { instanceId, lastFullSync: lastSuccess, itemCount: 101 },
	});
	const items = Array.from({ length: 101 }, (_, idx) => ({
		id: idx + 1,
		title: `New ${idx + 1}`,
		tmdbId: idx + 100,
		monitored: true,
		tags: tagChange && target === idx + 1 ? [1] : [],
		statistics: { episodeFileCount: target === idx + 1 ? 1 : 0 },
	}));
	await db.libraryCache.createMany({
		data: items.map(({ id }) => ({
			id: `prior-${id}`,
			cachedAt: lastSuccess,
			instanceId,
			arrItemId: id,
			itemType: "series" as const,
			title: `Prior ${id}`,
			data: JSON.stringify({
				id,
				instanceId,
				instanceName: "Synthetic",
				service: "sonarr",
				type: "series",
				title: `Prior ${id}`,
				monitored: true,
				tags: [],
			}),
		})),
	});
	const client = new SonarrClient({ baseUrl: instance.baseUrl, apiKey: "synthetic" });
	vi.spyOn(client.wanted, "cutoff").mockResolvedValue({
		page: 1,
		pageSize: 1000,
		sortKey: "title",
		sortDirection: "ascending",
		totalRecords: 0,
		records: [],
	});
	const names = vi.spyOn(client.tag, "getAll").mockResolvedValue([{ id: 1, label: "test-tag" }]);
	const notify = vi.fn().mockResolvedValue(undefined);
	const streamEdit = async (edit: () => Promise<void>, records = items) => {
		rawRequest.mockImplementationOnce(async () => {
			await edit();
			return response(records, records.length);
		});
		return scheduler().triggerSync(instanceId);
	};
	const rawRequest = vi.fn();
	app.decorate("prisma", db);
	app.decorate("dbProvider", "sqlite");
	app.addHook("onRequest", async (r) => {
		r.currentUser = { id: user.id } as typeof r.currentUser;
	});
	app.decorate("arrClientFactory", {
		create: () => client,
	} as unknown as FastifyInstance["arrClientFactory"]);
	await app.register(registerMonitorRoutes);
	await app.register(registerSyncRoutes);
	await app.register(registerFetchRoutes);
	await app.ready();
	const scheduler = () => {
		const worker = new LibrarySyncScheduler();
		worker.initialize({
			log: app.log,
			prisma: db,
			dbProvider: "sqlite",
			encryptor: {},
			arrClientFactory: { create: () => client, rawRequest },
			notificationService: { notify },
		} as unknown as FastifyInstance);
		return worker;
	};
	return {
		db,
		dbPath,
		client,
		items,
		instance,
		names,
		notify,
		rawRequest,
		scheduler,
		streamEdit,
		app,
		async run(stop = 101, whole = false) {
			rawRequest.mockResolvedValueOnce(response(items, stop, whole));
			// A new scheduler has no memory of a previous failed collection.
			return scheduler().triggerSync(instanceId);
		},
		async observe() {
			const r = await app.inject({
				method: "GET",
				url: `/library?instanceId=${instanceId}&limit=200`,
			});
			expect(r.statusCode).toBe(200);
			const page = r.json<{
				items: Array<{ title: string }>;
				syncStatus: { lastSync: string; syncInProgress: boolean };
			}>();
			const cold = createTestPrismaClient(dbPath);
			try {
				const status = await cold.librarySyncStatus.findUniqueOrThrow({ where: { instanceId } });
				const newer = await cold.libraryCache.count({
					where: { instanceId, title: { startsWith: "New " } },
				});
				const old = await cold.libraryCache.count({
					where: { instanceId, title: { startsWith: "Prior " } },
				});
				expect(page.items).toHaveLength(101);
				expect(page.items.filter((i) => i.title.startsWith("New "))).toHaveLength(newer);
				expect(page.syncStatus.lastSync).toEqual(status.lastFullSync?.toISOString());
				expect(page.syncStatus.syncInProgress).toEqual(status.syncInProgress);
				return {
					old,
					newer,
					prior: status.lastFullSync?.getTime() === lastSuccess.getTime(),
					busy: status.syncInProgress,
					failed: !!status.lastError,
				};
			} finally {
				await cold.$disconnect();
			}
		},
	};
}

const previous = { old: 101, newer: 0, prior: true, busy: false, failed: true };
const current = { old: 0, newer: 101, prior: false, busy: false, failed: false };
it.each([
	["3.50.4", "json_each"],
	["3.51.0", "jsonb_each"],
])("uses SQLite %s projection %s for the same atomic publication", async (version, iterator) => {
	const f = await fixture();
	const transaction = runtime.withIsolatedRuntimePrismaTransaction;
	const projections: string[] = [];
	let probes = 0;
	// Change just the version result. Both UPDATE statements must execute
	// on the real, isolated SQLite transaction with real data.
	const branch = vi
		.spyOn(runtime, "withIsolatedRuntimePrismaTransaction")
		.mockImplementationOnce((prisma, operation, options) =>
			transaction(
				prisma,
				async (tx) => {
					const wrapped = new Proxy(tx, {
						get(target, key) {
							if (key === "$queryRaw")
								return (query: TemplateStringsArray, ...parameters: unknown[]) => {
									if (query[0] === "SELECT sqlite_version() AS version") {
										probes++;
										return Promise.resolve([{ version }]);
									}
									return target.$queryRaw(query, ...parameters);
								};
							if (key === "$executeRaw")
								return (
									query: Parameters<typeof target.$executeRaw>[0],
									...parameters: unknown[]
								) => {
									if ("sql" in query && query.sql.includes('UPDATE "library_cache"'))
										projections.push(query.sql);
									return target.$executeRaw(query, ...parameters);
								};
							return Reflect.get(target, key);
						},
					});
					return operation(wrapped);
				},
				options,
			),
		);
	try {
		expect((await f.run())?.success).toBe(true);
		expect(await f.observe()).toEqual(current);
		expect(probes).toBe(1);
		expect(projections).toHaveLength(1);
		expect(projections[0]).toContain(`FROM ${iterator}(?)`);
	} finally {
		branch.mockRestore();
	}
});
it.each([99, 100, 101])(
	"keeps the previous publication until the array ends at %i",
	async (stop) => {
		const f = await fixture(1, false);
		const first = await f.run(stop);
		expect(first?.success).toBe(stop === 101);
		expect.soft(await f.observe()).toEqual(stop === 101 ? current : previous);
		expect.soft(f.notify).toHaveBeenCalledTimes(stop === 101 ? 1 : 0);
		expect((await f.run())?.success).toBe(true);
		expect(await f.observe()).toEqual(current);
		expect((await f.run())?.success).toBe(true);
		expect(f.notify).toHaveBeenCalledTimes(1);
		expect(f.rawRequest).toHaveBeenCalledTimes(3);
		expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	},
	30000,
);
it.each(["healthy", "before-batch", "interrupted", "tail-change", "bad-whole-chunk", "no-tag-map"])(
	"preserves the notification and label transition with %s",
	async (variant) => {
		const id = variant === "tail-change" ? 101 : 1;
		const f = await fixture(id);
		if (variant === "no-tag-map")
			f.names.mockRejectedValueOnce(new Error("tag list temporarily unavailable"));
		const good = variant === "no-tag-map" || variant === "healthy";
		const first = await f.run(
			good ? 101 : variant === "before-batch" ? 99 : 100,
			variant === "bad-whole-chunk",
		);
		expect(first?.success).toBe(good);
		expect.soft(await f.observe()).toEqual(good ? current : previous);
		expect.soft(f.notify).toHaveBeenCalledTimes(good ? 1 : 0);
		expect.soft(triggerLabelSyncForItem).toHaveBeenCalledTimes(variant === "healthy" ? 1 : 0);
		expect((await f.run())?.success).toBe(true);
		expect(await f.observe()).toEqual(current);
		expect((await f.run())?.success).toBe(true);
		expect.soft(f.notify).toHaveBeenCalledTimes(1);
		expect.soft(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
		expect.soft(triggerLabelSyncForItem).toHaveBeenCalledWith(
			expect.objectContaining({
				arrItemId: id,
				sourceInstanceId: instanceId,
				tagName: "test-tag",
			}),
		);
		expect(f.rawRequest).toHaveBeenCalledTimes(3);
	},
	30000,
);

it.each(["monitor", "backfill", "delete", "repoint", "different-attempt"])(
	"rejects a stale stream after a local %s change",
	async (variant) => {
		const f = await fixture();
		const result = await f.streamEdit(async () => {
			const where = { id: "prior-101" };
			if (variant === "monitor") {
				const current = await f.db.libraryCache.findUniqueOrThrow({ where });
				await f.db.libraryCache.update({
					where,
					data: {
						monitored: false,
						data: JSON.stringify({ ...JSON.parse(current.data), monitored: false }),
					},
				});
			}
			if (variant === "backfill")
				await f.db.libraryCache.update({
					where,
					data: { torrentState: "seeding", infoHash: "fixture" },
				});
			if (variant === "delete") await f.db.libraryCache.delete({ where });
			if (variant === "repoint")
				await f.db.serviceInstance.update({
					where: { id: instanceId },
					data: { baseUrl: "https://other.invalid", connectionGeneration: { increment: 1 } },
				});
			if (variant === "different-attempt")
				await f.db.librarySyncStatus.update({
					where: { instanceId },
					data: { syncInProgress: true, updatedAt: new Date("2031-01-02") },
				});
		});
		expect(result).toMatchObject({ success: false, itemsProcessed: 0, newDownloads: [] });
		const cold = createTestPrismaClient(f.dbPath);
		try {
			expect(await cold.libraryCache.count({ where: { title: { startsWith: "New " } } })).toBe(0);
			const status = await cold.librarySyncStatus.findUniqueOrThrow({ where: { instanceId } });
			expect(status.lastFullSync).toEqual(lastSuccess);
			expect(status.syncInProgress).toBe(variant === "different-attempt");
			const tail = await cold.libraryCache.findUnique({ where: { id: "prior-101" } });
			if (variant === "monitor") expect(tail?.monitored).toBe(false);
			if (variant === "backfill")
				expect(tail).toMatchObject({ torrentState: "seeding", infoHash: "fixture" });
			if (variant === "delete") expect(tail).toBeNull();
			const page = await f.app.inject({
				method: "GET",
				url: `/library?instanceId=${instanceId}&limit=200`,
			});
			expect(page.statusCode).toBe(200);
			const view = page.json().items.find((item: { id: number }) => item.id === 101);
			if (variant === "delete") expect(view).toBeUndefined();
			if (variant === "monitor") expect(view.monitored).toBe(false);
			// No verified qUI snapshot accompanies a backfill. The API must still
			// withhold the uncorroborated state preserved in the database.
			if (variant === "backfill") expect(view.torrentState).toBeFalsy();
		} finally {
			await cold.$disconnect();
		}
		expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	},
);

it("preserves a confirmed episode removal while a provider snapshot is in flight", async () => {
	const f = await fixture();
	const series = {
		id: 41,
		tvdbId: 99,
		title: "Prior 41",
		path: "/tv/show",
		monitored: true,
		statistics: { sizeOnDisk: 0, episodeFileCount: 0, totalEpisodeCount: 4, episodeCount: 4 },
		seasons: [
			{
				seasonNumber: 1,
				monitored: true,
				statistics: { sizeOnDisk: 0, episodeFileCount: 0, totalEpisodeCount: 4 },
			},
		],
	};
	const stamp = createArrServiceFingerprint(f.instance);
	const old = {
		...buildSeriesItem(f.instance, "sonarr", series),
		hasFile: true,
		sizeOnDisk: 2000,
		statistics: { episodeFileCount: 1, totalEpisodeCount: 4 },
		seasons: [
			{
				seasonNumber: 1,
				monitored: true,
				episodeCount: 4,
				episodeFileCount: 1,
				missingEpisodeCount: 3,
			},
		],
		_arrDashboardSource: { serviceFingerprint: stamp },
	};
	await f.db.libraryCache.update({
		where: { id: "prior-41" },
		data: { data: JSON.stringify(old), sizeOnDisk: 2000n, hasFile: true },
	});
	await f.db.episodeFileCache.create({
		data: {
			id: "file",
			instanceId,
			arrSeriesId: 41,
			arrEpisodeFileId: 61,
			seasonNumber: 1,
			path: "/tv/show/61.mkv",
			relativePath: "61.mkv",
			size: 2000n,
		},
	});
	f.items[40]!.statistics.episodeFileCount = 1;
	type Options = Parameters<typeof publishSonarrEpisodeDeletion>[0];
	let removal: Awaited<ReturnType<typeof publishSonarrEpisodeDeletion>> | undefined;
	const candidate = await f.streamEdit(async () => {
		removal = await publishSonarrEpisodeDeletion({
			prisma: f.db,
			instance: f.instance,
			arrItemId: 41,
			deletedFileIds: [61],
			log: f.app.log,
			arrClientFactory: {
				createSonarrClient: () => ({
					series: { getById: async () => series },
					episodeFile: { getBySeries: async () => [] },
				}),
			} as unknown as Options["arrClientFactory"],
			plan: {
				kind: "verified_sonarr_episode",
				selectedFile: { episodeFileId: 61 },
				target: {
					serviceFingerprint: stamp,
					externalId: 99,
					mediaPath: { value: "/tv/show", windows: false },
				},
			} as Options["plan"],
		});
	});
	expect(removal).toEqual({ published: true });
	expect(candidate?.success).toBe(false);
	expect(await f.observe()).toEqual(previous);
	const page = await f.app.inject({
		method: "GET",
		url: `/library?instanceId=${instanceId}&limit=200`,
	});
	expect(page.json().items.find((item: { id: number }) => item.id === 41)).toMatchObject({
		hasFile: false,
		statistics: { episodeFileCount: 0 },
	});
	const cold = createTestPrismaClient(f.dbPath);
	try {
		expect(await cold.episodeFileCache.count()).toBe(0);
		expect(await cold.libraryCache.findUnique({ where: { id: "prior-41" } })).toMatchObject({
			hasFile: false,
			sizeOnDisk: 0n,
		});
	} finally {
		await cold.$disconnect();
	}
	expect(f.notify).not.toHaveBeenCalled();
	expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
});

it("keeps the committed publication and reconciles its pending label after an acknowledgement loss", async () => {
	const f = await fixture(101);
	const transaction = runtime.withIsolatedRuntimePrismaTransaction;
	const fault = vi
		.spyOn(runtime, "withIsolatedRuntimePrismaTransaction")
		.mockImplementationOnce(async (...args) => {
			await transaction(...args);
			throw new Error("reply lost after COMMIT");
		});
	expect(await f.run()).toMatchObject({
		success: false,
		error: expect.stringContaining("reply lost after COMMIT"),
	});
	expect(fault).toHaveBeenCalled();
	expect(await f.observe()).toEqual(current);
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	expect((await f.run())?.success).toBe(true);
	expect((await f.run())?.success).toBe(true);
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it.each(["scheduled", "manual"])("admits just one stream when %s runs first", async (origin) => {
	const f = await fixture();
	const scheduler = f.scheduler();
	const tick = () => (scheduler as unknown as { tick: () => Promise<void> }).tick();
	const fire = () => scheduler.triggerSync(instanceId);
	const barrier = () => {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	};
	const started = barrier();
	const proceed = barrier();
	f.rawRequest.mockImplementationOnce(async () => {
		started.resolve();
		await proceed.promise;
		return response(f.items, 101);
	});
	const running = origin === "manual" ? fire() : tick();
	await started.promise;
	try {
		if (origin === "manual") await tick();
		else expect(await fire()).toBeNull();
		expect(f.rawRequest).toHaveBeenCalledTimes(1);
	} finally {
		proceed.resolve();
		await running;
	}
	expect(await f.observe()).toEqual(current);
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it("does not borrow an equal item id or publication from a second instance", async () => {
	const f = await fixture();
	const other = "other-library";
	await f.db.serviceInstance.create({
		data: { ...f.instance, id: other, label: "Other", baseUrl: "https://other.invalid" },
	});
	const otherData = {
		instanceId: other,
		arrItemId: 1,
		itemType: "series" as const,
		title: "Other",
		data: "{}",
		cachedAt: lastSuccess,
		hasFile: true,
	};
	await f.db.libraryCache.create({ data: otherData });
	await f.db.librarySyncStatus.create({
		data: { instanceId: other, lastFullSync: lastSuccess, itemCount: 1 },
	});
	expect((await f.run())?.success).toBe(true);
	expect(await f.observe()).toEqual(current);
	const cold = createTestPrismaClient(f.dbPath);
	try {
		expect(await cold.libraryCache.findMany({ where: { instanceId: other } })).toMatchObject([
			otherData,
		]);
		expect(await cold.librarySyncStatus.findUnique({ where: { instanceId: other } })).toMatchObject(
			{ lastFullSync: lastSuccess },
		);
	} finally {
		await cold.$disconnect();
	}
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it("builds a first baseline silently then notices an item added and completed between polls", async () => {
	const f = await fixture();
	await f.db.libraryCache.deleteMany();
	await f.db.librarySyncStatus.deleteMany();
	expect((await f.run())?.success).toBe(true);
	expect(await f.observe()).toEqual(current);
	expect(f.notify).not.toHaveBeenCalled();
	expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	const cold = createTestPrismaClient(f.dbPath);
	const start = await cold.librarySyncStatus.findUniqueOrThrow({ where: { instanceId } });
	await cold.$disconnect();
	const added = new Date(start.lastFullSync!.getTime() + 1).toISOString();
	const extra = { ...f.items[0]!, id: 102, title: "Completed", tmdbId: 8000, added, tags: [] };
	const rows = [...f.items, extra];
	expect(await f.streamEdit(async () => {}, rows)).toMatchObject({
		success: true,
		itemsAdded: 1,
		newDownloads: [{ title: "Completed" }],
	});
	expect(await f.streamEdit(async () => {}, rows)).toMatchObject({
		success: true,
		itemsAdded: 0,
		newDownloads: [],
	});
	expect(f.notify).toHaveBeenCalledTimes(1);
});

it("rejects a duplicate and distinguishes a valid empty inventory", async () => {
	const f = await fixture();
	const duplicate = await f.streamEdit(async () => {}, [...f.items, f.items[0]!]);
	expect(duplicate?.success).toBe(false);
	expect(await f.observe()).toEqual(previous);
	expect(await f.streamEdit(async () => {}, [])).toMatchObject({
		success: true,
		itemsProcessed: 0,
		itemsRemoved: 101,
	});
	expect(await f.db.libraryCache.count()).toBe(0);
	expect(await f.db.librarySyncStatus.findFirst()).toMatchObject({
		syncInProgress: false,
		itemCount: 0,
		lastError: null,
	});
	expect(f.notify).not.toHaveBeenCalled();
});

it("rolls back inventory, pruning and status if notification acceptance fails", async () => {
	const f = await fixture();
	f.notify.mockRejectedValueOnce(new Error("outbox rejected insert"));
	const first = await f.streamEdit(async () => {}, f.items.slice(0, 100));
	expect(first).toMatchObject({
		success: false,
		itemsProcessed: 0,
		itemsRemoved: 0,
		newDownloads: [],
	});
	expect(await f.observe()).toEqual(previous);
	expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	expect((await f.run())?.success).toBe(true);
	expect(await f.observe()).toEqual(current);
	expect(f.notify).toHaveBeenCalledTimes(2);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it.each(["reverted", "rule-deleted", "restored", "renamed", "uncertain"])(
	"withholds a %s label transition across restarts",
	async (variant) => {
		const f = await fixture();
		if (variant === "rule-deleted")
			await f.db.labelSyncRule.create({
				data: {
					id: "rule",
					userId: f.instance.userId,
					name: "synthetic",
					sourceService: "sonarr",
					sourceInstanceId: instanceId,
					sourceTagName: "test-tag",
					destInstanceId: "dest",
					destTagName: "test-tag",
				},
			});
		if (variant === "uncertain")
			vi.mocked(triggerLabelSyncForItem).mockRejectedValueOnce(new Error("reply lost"));
		else f.names.mockRejectedValueOnce(new Error("no dictionary"));
		expect((await f.run())?.success).toBe(true);
		if (variant === "reverted") f.items[0]!.tags = [];
		if (variant === "rule-deleted") await f.db.labelSyncRule.delete({ where: { id: "rule" } });
		if (variant === "restored")
			await f.db.restoreRuntimeControl.update({
				where: { id: 1 },
				data: { lastCommittedRestoreId: "restored" },
			});
		expect((await f.run())?.success).toBe(true);
		if (variant === "renamed") f.names.mockResolvedValue([{ id: 1, label: "renamed-tag" }]);
		expect((await f.run())?.success).toBe(true);
		expect((await f.run())?.success).toBe(true);
		expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(variant === "uncertain" ? 1 : 0);
		expect(f.notify).toHaveBeenCalledTimes(1);
	},
	30000,
);

it("rebuilds a mixed legacy baseline without historical effects, then observes a fresh change", async () => {
	const f = await fixture();
	await f.db.libraryCache.update({
		where: { id: "prior-2" },
		data: { cachedAt: new Date(lastSuccess.getTime() + 1) },
	});
	expect((await f.run(100))?.success).toBe(false);
	expect(await f.observe()).toEqual(previous);
	expect((await f.run())?.success).toBe(true);
	expect(await f.observe()).toEqual(current);
	expect(f.notify).not.toHaveBeenCalled();
	expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
	f.items[1]!.statistics.episodeFileCount = 1;
	f.items[1]!.tags = [1];
	expect((await f.run())?.success).toBe(true);
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it("scopes dates, cache counts and progress to the effective owner, instance and service", async () => {
	const { app, instance, db } = await fixture();
	const d1 = "2026-12-01T00:00:00.000Z",
		d2 = "2026-12-22T00:00:00.000Z";
	await db.librarySyncStatus.update({
		where: { instanceId },
		data: { lastFullSync: new Date(d1) },
	});
	const read = async (query: string) => {
		const response = await app.inject({ method: "GET", url: `/library?${query}` });
		expect(response.statusCode).toBe(200);
		return response.json().syncStatus;
	};
	const single = { totalCachedItems: 101, lastSync: d1, syncInProgress: false };
	expect(await read(`instanceId=${instanceId}`)).toMatchObject(single);
	await db.serviceInstance.create({
		data: {
			id: "movies",
			userId: instance.userId,
			service: "RADARR",
			label: "Other",
			baseUrl: "https://other.invalid",
			encryptedApiKey: "test",
			encryptionIv: "test",
		},
	});
	await db.librarySyncStatus.create({
		data: { instanceId: "movies", lastFullSync: new Date(d2), itemCount: 0 },
	});
	await db.user.create({ data: { id: "foreign", username: "foreign" } });
	await db.serviceInstance.create({
		data: {
			id: "other-owner",
			userId: "foreign",
			service: "SONARR",
			label: "Unrelated",
			baseUrl: "https://third.invalid",
			encryptedApiKey: "test",
			encryptionIv: "test",
		},
	});
	await db.librarySyncStatus.create({
		data: { instanceId: "other-owner", lastFullSync: new Date(d2), itemCount: 0 },
	});
	expect(
		(await app.inject({ method: "GET", url: "/library?instanceId=other-owner" })).statusCode,
	).toBe(403);
	const active = vi
		.spyOn(getLibrarySyncScheduler(), "isInstanceSyncing")
		.mockImplementation((id) => id === "movies");
	expect((await read("service=radarr")).syncInProgress).toBe(true);
	expect((await read("")).syncInProgress).toBe(true);
	expect.soft(await read(`instanceId=${instanceId}`)).toMatchObject(single);
	expect.soft(await read("service=sonarr")).toMatchObject(single);
	expect
		.soft(await read("service=radarr"))
		.toMatchObject({ totalCachedItems: 0, lastSync: d2, isCached: true });
	expect.soft(await read("")).toMatchObject({
		totalCachedItems: 101,
		lastSync: d1,
		sources: expect.arrayContaining([
			expect.objectContaining({ instanceId, lastSync: d1 }),
			expect.objectContaining({ instanceId: "movies", lastSync: d2 }),
		]),
	});
	active.mockRestore();
	await db.librarySyncStatus.update({
		where: { instanceId: "movies" },
		data: { lastFullSync: null },
	});
	expect.soft(await read("")).toMatchObject({ lastSync: null });
	await db.serviceInstance.update({ where: { id: "movies" }, data: { enabled: false } });
	expect(await read("")).toMatchObject(single);
	expect((await app.inject({ method: "GET", url: "/library?instanceId=movies" })).statusCode).toBe(
		403,
	);
});

it("keeps sparse by-TMDB records readable without disclosing internal cursors", async () => {
	const { app, db } = await fixture();
	const item = { title: "Prior 1", remoteIds: { tmdbId: 884 } };
	await db.libraryCache.update({
		where: { id: "prior-1" },
		data: {
			data: JSON.stringify({
				...item,
				_arrDashboardLabels: { pending: { id: "must-not-leak" } },
				_arrDashboardSource: { serviceFingerprint: "private" },
			}),
		},
	});
	const result = await app.inject({ method: "GET", url: "/library/by-tmdb/884" });
	expect(result.statusCode).toBe(200);
	expect(result.json()).toEqual({ item });
	const list = await app.inject({
		method: "GET",
		url: `/library?instanceId=${instanceId}&limit=200`,
	});
	expect(list.body).not.toContain("_arrDashboard");
});

it.each(["claim", "monitor", "rebuild"] as const)(
	"preserves an intervening %s during monitoring publication without another Sonarr write",
	async (variant) => {
		const { db, app, client, dbPath } = await fixture();
		const current = { id: 1, monitored: true, seasons: [{ seasonNumber: 1, monitored: true }] };
		vi.spyOn(client.series, "getById").mockResolvedValue(current as never);
		const write = vi.spyOn(client.series, "update").mockResolvedValue({
			...current,
			monitored: false,
			seasons: [{ seasonNumber: 1, monitored: false }],
		} as never);
		const prior = await db.libraryCache.findUniqueOrThrow({ where: { id: "prior-1" } });
		const record = {
			...JSON.parse(prior.data),
			_arrDashboardLabels: { pending: { id: "retained", phase: "pending" } },
		};
		const seeded = await db.libraryCache.update({
			where: { id: prior.id },
			data: { monitored: true, data: JSON.stringify(record) },
		});
		const other = createTestPrismaClient(dbPath);
		const select = db.libraryCache.findFirst.bind(db.libraryCache);
		try {
			const reader: {
				findFirst: (
					args: Parameters<typeof select>[0],
				) => Promise<Awaited<ReturnType<typeof select>>>;
			} = db.libraryCache;
			vi.spyOn(reader, "findFirst").mockImplementationOnce(async (args) => {
				const row = await select(args);
				const updated =
					variant === "claim"
						? { ...record, _arrDashboardLabels: { pending: { id: "retained", phase: "held" } } }
						: variant === "monitor"
							? { ...record, seasons: [{ seasonNumber: 2, monitored: true }] }
							: { ...record, title: "Newer" };
				await other.libraryCache.update({
					where: { id: prior.id },
					data: { updatedAt: seeded.updatedAt, data: JSON.stringify(updated) },
				});
				return row;
			});
			const result = await app.inject({
				method: "POST",
				url: "/library/monitor",
				payload: { instanceId, service: "sonarr", itemId: 1, monitored: false },
			});
			expect(write).toHaveBeenCalledTimes(1);
			const after = await other.libraryCache.findUniqueOrThrow({ where: { id: prior.id } });
			if (variant === "claim") {
				expect(JSON.parse(after.data)).toMatchObject({
					monitored: false,
					_arrDashboardLabels: { pending: { id: "retained", phase: "held" } },
				});
				expect(result.statusCode).toBe(204);
			} else {
				expect(result.statusCode).toBe(502);
				expect(JSON.parse(after.data)).toMatchObject(
					variant === "monitor"
						? { seasons: [{ seasonNumber: 2, monitored: true }] }
						: { title: "Newer" },
				);
			}
		} finally {
			await other.$disconnect();
		}
	},
);

it.each([1, 101])(
	"preserves independent torrent progress on row %i while publishing",
	async (id) => {
		const f = await fixture(1, false);
		const where = { id: `prior-${id}` };
		const at = new Date("2026-11-13T01:02:03Z");
		await f.db.libraryCache.update({
			where,
			data: { infoHash: "fixed", infoHashSource: "inode-v2", torrentRatio: 0.1 },
		});
		const r = await f.streamEdit(async () => {
			await f.db.libraryCache.update({
				where,
				data: { torrentRatio: 0.5, torrentState: "seeding", torrentSyncedAt: at },
			});
		});
		expect(r).toMatchObject({ success: true, itemsUpdated: 101 });
		const cold = createTestPrismaClient(f.dbPath);
		try {
			expect(await cold.libraryCache.findUniqueOrThrow({ where })).toMatchObject({
				title: `New ${id}`,
				infoHash: "fixed",
				infoHashSource: "inode-v2",
				torrentRatio: 0.5,
				torrentState: "seeding",
				torrentSyncedAt: at,
			});
		} finally {
			await cold.$disconnect();
		}
	},
);
it("notices a complete import during the previous stream exactly once", async () => {
	const f = await fixture(1, false);
	const end = new Date("2026-12-23T18:50:00.000Z");
	await f.db.librarySyncStatus.update({
		where: { instanceId },
		data: { lastFullSync: end, lastSyncDurationMs: 20000 },
	});
	const extra = {
		...f.items[1]!,
		id: 102,
		tmdbId: 8800,
		title: "Overlap",
		statistics: { episodeFileCount: 1 },
		added: new Date(end.getTime() - 5000).toISOString(),
	};
	const older = {
		...extra,
		id: 103,
		tmdbId: 8801,
		title: "Historic",
		added: new Date(end.getTime() - 90000).toISOString(),
	};
	const rows = [...f.items, extra, older];
	expect((await f.streamEdit(async () => {}, rows))?.newDownloads.map((x) => x.title)).toEqual([
		"New 1",
		"Overlap",
	]);
	expect((await f.streamEdit(async () => {}, rows))?.newDownloads).toEqual([]);
});
it.each(["publish", "fail"])(
	"keeps live settings and clears only its own busy marker on %s",
	async (outcome) => {
		const f = await fixture(1, false);
		let code = 0;
		const result = await f.streamEdit(async () => {
			const response = await f.app.inject({
				method: "PATCH",
				url: `/library/sync/${instanceId}`,
				payload: { pollingIntervalMins: 80, pollingEnabled: false },
			});
			code = response.statusCode;
			if (outcome === "fail") throw new Error("interrupted");
		});
		expect(code).toBe(200);
		expect(result?.success).toBe(outcome === "publish");
		const status = await f.db.librarySyncStatus.findUniqueOrThrow({ where: { instanceId } });
		expect(status).toMatchObject({
			pollingEnabled: false,
			pollingIntervalMins: 80,
			syncInProgress: false,
			lastError: outcome === "fail" ? expect.any(String) : null,
		});
	},
);
it.each([23, 101])("detects a local edit without a wall clock tick at row %i", async (id) => {
	const f = await fixture(1, false);
	const where = { id: `prior-${id}` };
	const { updatedAt } = await f.db.libraryCache.findUniqueOrThrow({ where });
	const result = await f.streamEdit(async () => {
		await f.db.libraryCache.update({ where, data: { monitored: false, updatedAt } });
	});
	expect(result?.success).toBe(false);
	expect(await f.db.libraryCache.findUniqueOrThrow({ where })).toMatchObject({
		title: `Prior ${id}`,
		monitored: false,
	});
});

it("cannot replace a durable in-progress claim from an independent scheduler", async () => {
	const f = await fixture();
	let nested: unknown;
	const outer = await f.streamEdit(async () => {
		nested = await f.scheduler().triggerSync(instanceId);
	});
	expect(outer?.success).toBe(true);
	expect(nested).not.toMatchObject({ success: true });
	expect(f.rawRequest).toHaveBeenCalledTimes(1);
	expect(f.notify).toHaveBeenCalledTimes(1);
});

it.each([
	{ id: 1 },
	{ monitored: undefined },
	{ monitored: 1 },
	{ tags: undefined },
	{ tags: [-1] },
	{ statistics: {} },
	{ statistics: { episodeFileCount: -1 } },
	{ statistics: { episodeFileCount: 1.5 } },
])("preserves pending tags and download evidence for incomplete fields %o", async (patch) => {
	const f = await fixture();
	f.names.mockRejectedValueOnce(new Error("lookup unavailable"));
	expect((await f.run())?.success).toBe(true);
	const where = { id: "prior-1" };
	const before = await f.db.libraryCache.findUniqueOrThrow({ where });
	expect(JSON.parse(before.data)._arrDashboardLabels.pending[0].phase).toBe("waiting");
	const invalid =
		Object.keys(patch).length === 1 && "id" in patch ? patch : { ...f.items[0], ...patch };
	const result = await f.streamEdit(async () => {}, [
		invalid as (typeof f.items)[number],
		...f.items.slice(1),
	]);
	expect(result?.success).toBe(false);
	expect(await f.db.libraryCache.findUniqueOrThrow({ where })).toEqual(before);
	expect((await f.run())?.success).toBe(true);
	expect((await f.run())?.success).toBe(true);
	expect(f.notify).toHaveBeenCalledTimes(1);
	expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
});

it.each(["unrelated-rule", "unrelated-held", "two-names"])(
	"recovers eligible tag work despite %s",
	async (variant) => {
		const f = await fixture();
		if (variant === "unrelated-rule") {
			f.names.mockRejectedValueOnce(new Error("unavailable"));
		} else {
			vi.mocked(triggerLabelSyncForItem).mockRejectedValueOnce(new Error("uncertain"));
			f.names.mockResolvedValue([
				{ id: 1, label: "test-tag" },
				{ id: 2, label: "second-tag" },
			]);
			if (variant === "two-names") f.items[0]!.tags = [1, 2];
		}
		expect((await f.run())?.success).toBe(true);
		if (variant === "unrelated-rule") {
			await f.db.labelSyncRule.create({
				data: {
					id: "different",
					userId: f.instance.userId,
					name: "other",
					sourceService: "sonarr",
					sourceTagName: "another",
					destInstanceId: "dest",
					destTagName: "another",
				},
			});
		} else f.items[0]!.tags = [1, 2];
		for (let i = 0; i < 3; i++) expect((await f.run())?.success).toBe(true);
		expect(vi.mocked(triggerLabelSyncForItem).mock.calls.map(([args]) => args.tagName)).toEqual(
			variant === "unrelated-rule" ? ["test-tag"] : ["test-tag", "second-tag"],
		);
	},
);

it.each(["monitor", "stop-after-claim", "source-changed"])(
	"handles %s between persisting the tag claim and its first dispatch",
	async (mode) => {
		const f = await fixture();
		const other = createTestPrismaClient(f.dbPath);
		const save = f.db.libraryCache.updateMany.bind(f.db.libraryCache);
		const holder: {
			updateMany: (arg: Parameters<typeof save>[0]) => Promise<Awaited<ReturnType<typeof save>>>;
		} = f.db.libraryCache;
		let fired = false;
		const patch = vi.spyOn(holder, "updateMany").mockImplementation(async (args) => {
			const result = await save(args);
			if (
				!fired &&
				typeof args?.data.data === "string" &&
				args.data.data.includes("_arrDashboardLabels")
			) {
				fired = true;
				if (mode === "stop-after-claim") throw new Error("worker lost after durable claim");
				const updated = {
					...JSON.parse(args.data.data),
					monitored: false,
					...(mode === "source-changed" ? { tags: [] } : {}),
				};
				await other.libraryCache.update({
					where: { id: "prior-1" },
					data: { monitored: false, data: JSON.stringify(updated) },
				});
			}
			return result;
		});
		try {
			await f.run();
		} finally {
			patch.mockRestore();
			await other.$disconnect();
		}
		expect(fired).toBe(true);
		if (mode === "stop-after-claim") {
			expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
			expect((await f.run())?.success).toBe(true);
		} else {
			const saved = JSON.parse(
				(await f.db.libraryCache.findUniqueOrThrow({ where: { id: "prior-1" } })).data,
			);
			expect(saved.monitored).toBe(false);
			if (mode === "source-changed") {
				expect(saved.tags).toEqual([]);
				expect(triggerLabelSyncForItem).not.toHaveBeenCalled();
				return;
			}
			expect(saved._arrDashboardLabels.pending).toHaveLength(0);
		}
		expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
		await f.run();
		expect(triggerLabelSyncForItem).toHaveBeenCalledTimes(1);
	},
);
it.each([
	{ status: "unknown", foreign: false },
	{ status: "restored-held", foreign: false },
	{ status: "sending", foreign: false },
	{ status: "unknown", foreign: true },
	{ status: "restored-held", foreign: true },
	{ status: "sending", foreign: true },
])(
	"refuses monitoring through a second saved connection during a $status label attempt (foreign=$foreign)",
	async ({ status, foreign }) => {
		const f = await fixture();
		const userId = foreign
			? (await f.db.user.create({ data: { id: "other-owner", username: "other-owner" } })).id
			: f.instance.userId;
		await f.db.serviceInstance.create({
			data: {
				id: "alias",
				userId,
				service: "SONARR",
				label: "another",
				baseUrl: "https://SYNTHETIC.invalid:443/",
				encryptedApiKey: "fake",
				encryptionIv: "iv",
			},
		});
		await f.db.labelSyncRule.create({
			data: {
				id: "rule",
				userId,
				name: "pause",
				sourceService: "sonarr",
				sourceTagName: "from",
				destService: "sonarr",
				destInstanceId: "alias",
				destTagName: "to",
			},
		});
		await f.db.labelSyncMutationAttempt.create({
			data: {
				userId,
				ruleId: "rule",
				destinationInstanceId: "alias",
				provider: "sonarr",
				mediaType: "series",
				tmdbId: 50,
				connectionGeneration: 0,
				identityGeneration: 0,
				targetItemId: "1",
				libraryId: "series",
				intentFingerprint: "a".repeat(64),
				ruleFingerprint: "b".repeat(64),
				destinationTag: "to",
				status,
			},
		});
		const read = vi
			.spyOn(f.client.series, "getById")
			.mockImplementation(async (id) => ({ id, monitored: true, seasons: [] }) as never);
		const write = vi
			.spyOn(f.client.series, "update")
			.mockImplementation(async (id) => ({ id, monitored: false, seasons: [] }) as never);
		const attempt = (itemId: number) =>
			f.app.inject({
				method: "POST",
				url: "/library/monitor",
				payload: { instanceId, service: "sonarr", itemId, monitored: false },
			});
		if (foreign) {
			const before = await f.db.labelSyncMutationAttempt.findMany();
			read
				.mockRejectedValueOnce(new Error("Connection unavailable"))
				.mockRejectedValueOnce(new Error("Connection unavailable"));
			const unavailable = await attempt(2);
			const blocked = await attempt(1);
			expect(unavailable.statusCode).toBe(502);
			expect(blocked.statusCode).toBe(unavailable.statusCode);
			expect(blocked.json()).toEqual(unavailable.json());
			expect(read).toHaveBeenCalledTimes(2);
			const reachable = await attempt(1);
			expect(reachable.statusCode).toBe(unavailable.statusCode);
			expect(reachable.json()).toEqual(unavailable.json());
			const badSeason = (itemId: number) =>
				f.app.inject({
					method: "POST",
					url: "/library/monitor",
					payload: { instanceId, service: "sonarr", itemId, monitored: false, seasonNumbers: [8] },
				});
			const invalid = await badSeason(2);
			const heldInvalid = await badSeason(1);
			expect(invalid.statusCode).toBe(400);
			expect(heldInvalid.statusCode).toBe(invalid.statusCode);
			expect(heldInvalid.json()).toEqual(invalid.json());
			expect(await f.db.labelSyncMutationAttempt.findMany()).toEqual(before);
		} else {
			expect((await attempt(1)).statusCode).toBe(409);
			expect(read).not.toHaveBeenCalled();
		}
		expect(write).not.toHaveBeenCalled();
		await attempt(2);
		expect(write).toHaveBeenCalledTimes(1);
	},
);

it.each([
	"lost-cleanup",
	"read-timeout",
	"witness-timeout",
	"source-timeout",
	"wildcard-source-timeout",
	"inventory-timeout",
	"initial-tag-timeout",
	"initial-item-timeout",
	"created-before-timeout",
	"lost-create",
	"lost-put",
	"save-timeout",
	"reservation-lost-response",
	"monitor-conflicts",
	"late-timeout",
	"late-refusal",
	"stopped-after-reserve",
	"stopped-repoint",
	"stopped-busy",
	"two-destinations",
])(
	"reconciles a real destination ledger after %s without inferring permission from fresh absence",
	async (fault) => {
		const f = await fixture();
		const recoverable = !["lost-cleanup", "lost-put", "lost-create", "stopped-repoint"].includes(
			fault,
		);
		const missingTag = ["witness-timeout", "created-before-timeout", "lost-create"].includes(fault);
		const early = [
			"witness-timeout",
			"source-timeout",
			"wildcard-source-timeout",
			"initial-tag-timeout",
			"initial-item-timeout",
			"inventory-timeout",
		].includes(fault);
		const second = fault === "two-destinations";
		const wildcard = fault === "wildcard-source-timeout";
		const other = { id: 15, tmdbId: 100, title: "Other", tags: [] as number[] };
		const otherPut = vi.fn(async (_id: number, item: typeof other) => {
			other.tags = item.tags;
			return item;
		});
		const userId = f.instance.userId;
		await f.db.serviceInstance.create({
			data: {
				id: "dest",
				userId,
				service: "SONARR",
				baseUrl: "https://target.invalid",
				label: "target",
				encryptedApiKey: "synthetic",
				encryptionIv: "iv",
			},
		});
		await f.db.labelSyncRule.create({
			data: {
				id: "rule",
				userId,
				name: "label",
				sourceInstanceId: wildcard ? null : instanceId,
				sourceService: "sonarr",
				sourceTagName: "test-tag",
				destService: "sonarr",
				destInstanceId: "dest",
				destTagName: "sync",
			},
		});
		if (wildcard) {
			await f.db.serviceInstance.create({
				data: {
					id: "unrelated-source",
					userId,
					service: "SONARR",
					baseUrl: "https://unrelated.invalid",
					label: "unrelated",
					encryptedApiKey: "test",
					encryptionIv: "iv",
				},
			});
		}
		if (second) {
			await f.db.serviceInstance.create({
				data: {
					id: "other-dest",
					userId,
					service: "SONARR",
					baseUrl: "https://another.invalid",
					label: "other target",
					encryptedApiKey: "test",
					encryptionIv: "iv",
				},
			});
			await f.db.labelSyncRule.create({
				data: {
					id: "another-rule",
					userId,
					name: "other label",
					sourceInstanceId: instanceId,
					sourceService: "sonarr",
					sourceTagName: "test-tag",
					destService: "sonarr",
					destInstanceId: "other-dest",
					destTagName: "sync",
				},
			});
		}
		const unregister = registerLabelSyncMutationAdmission(f.db, { isOpen: () => true });
		const live = { id: 11, tmdbId: 100, title: "Target", tags: [] as number[] };
		let reads = 0;
		const sourceTags = vi.fn(async () => [{ id: 1, label: "test-tag" }]);
		const unrelated = { id: 17, tmdbId: 444, title: "Independent", tags: [1] };
		const inventory = vi.fn(async () =>
			wildcard ? [structuredClone(live), { ...unrelated, tags: [] }] : [structuredClone(live)],
		);
		const tags = vi.fn(async () => (missingTag ? [] : [{ id: 8, label: "sync" }]));
		const createTag = vi.fn(async () => {
			if (fault === "lost-create") throw new Error("lost response after tag creation");
			tags.mockResolvedValue([{ id: 8, label: "sync" }]);
			return { id: 8, label: "sync" };
		});
		if (fault === "source-timeout" || wildcard)
			sourceTags.mockRejectedValueOnce(new Error("unavailable"));
		if (fault === "inventory-timeout") inventory.mockRejectedValueOnce(new Error("unavailable"));
		if (fault === "initial-tag-timeout") tags.mockRejectedValueOnce(new Error("unavailable"));
		const read = vi.fn(async () => {
			reads++;
			if (reads === 1 && ["witness-timeout", "initial-item-timeout"].includes(fault))
				throw new Error("unavailable before claim");
			if (reads === 3 && fault === "created-before-timeout")
				throw new Error("unavailable after verified tag before item claim");
			if (reads === 2 && fault === "read-timeout") throw new Error("failed before PUT");
			return structuredClone(live);
		});
		const put = vi.fn(async (_id: number, item: typeof live) => {
			live.tags = item.tags;
			if (fault === "lost-put") throw new Error("lost reply");
			return item;
		});
		const native = await vi.importActual<typeof import("../../label-sync/trigger-for-item.js")>(
			"../../label-sync/trigger-for-item.js",
		);
		const trigger = vi.mocked(triggerLabelSyncForItem);
		const original = trigger.getMockImplementation()!;
		trigger.mockImplementation((args) =>
			native.triggerLabelSyncForItem({
				...args,
				arrClientFactory: {
					create: ({ id }: { id: string }) =>
						id === "unrelated-source"
							? {
									tag: { getAll: async () => [{ id: 1, label: "test-tag" }] },
									series: { getAll: async () => [unrelated] },
								}
							: id === "other-dest"
								? {
										tag: { getAll: async () => [{ id: 8, label: "sync" }] },
										series: {
											getAll: async () => [structuredClone(other)],
											getById: async () => structuredClone(other),
											update: otherPut,
										},
									}
								: id === instanceId
									? {
											tag: { getAll: sourceTags },
											series: { getAll: async () => [f.items[0]] },
										}
									: {
											tag: { getAll: tags, create: createTag },
											series: {
												getAll: inventory,
												getById: read,
												update: put,
											},
										},
				} as never,
			}),
		);
		let lost = false;
		let conflicts = 0;
		const save = f.db.libraryCache.updateMany.bind(f.db.libraryCache);
		const holder: {
			updateMany: (arg: Parameters<typeof save>[0]) => Promise<Awaited<ReturnType<typeof save>>>;
		} = f.db.libraryCache;
		const patch = vi.spyOn(holder, "updateMany").mockImplementation(async (args) => {
			if (
				fault === "lost-cleanup" &&
				typeof args?.data.data === "string" &&
				JSON.parse(args.data.data)._arrDashboardLabels?.pending.length === 0
			) {
				lost = true;
				throw new Error("worker lost before source cursor settlement");
			}
			const offered =
				typeof args?.data.data === "string" &&
				JSON.parse(args.data.data)._arrDashboardLabels?.pending[0]?.offered;
			if (fault.startsWith("stopped-") && lost) throw new Error("source worker no longer running");
			const reserving = offered?.length > 0 && !lost && reads >= 2;
			if (reserving && fault === "monitor-conflicts" && conflicts < 2) {
				const previous = await f.db.libraryCache.findUniqueOrThrow({ where: { id: "prior-1" } });
				await f.db.libraryCache.update({
					where: { id: previous.id },
					data: {
						data: JSON.stringify({
							...JSON.parse(previous.data),
							monitored: !JSON.parse(previous.data).monitored,
						}),
					},
				});
				conflicts++;
			}
			if (reserving && fault === "save-timeout") {
				lost = true;
				throw new Error("lost before committing reservation");
			}
			const result = await save(args);
			if (reserving && fault === "reservation-lost-response") {
				lost = true;
				throw new Error("lost acknowledgement of committed reservation");
			}
			if (reserving && fault.startsWith("stopped-")) lost = true;
			if (reserving && fault === "late-refusal") {
				lost = true;
				vi.spyOn(f.db.labelSyncRule, "findFirst").mockResolvedValueOnce(null);
			}
			if (reserving && (fault === "late-timeout" || second)) {
				lost = true;
				vi.spyOn(f.db.labelSyncRule, "findFirst").mockRejectedValueOnce(
					new Error("eligibility unavailable after save"),
				);
			}
			return result;
		});
		// Model a process departure between the durable source reservation
		// and the final send authorization. Do not execute normal cleanup.
		const crash = fault.startsWith("stopped-");
		const interrupt = crash
			? vi
					.spyOn(JellyfinMutationRepository.prototype, "startIfCurrent")
					.mockImplementationOnce(async function (this: JellyfinMutationRepository, input, check) {
						await this.markSending(input);
						if (await check()) throw new Error("worker departed");
						return false;
					})
			: undefined;
		try {
			await f.run();
			patch.mockRestore();
			if (crash) {
				expect(interrupt).toHaveBeenCalledOnce();
				expect(put).not.toHaveBeenCalled();
				const prior = await f.db.libraryCache.findUniqueOrThrow({ where: { id: "prior-1" } });
				const data = JSON.parse(prior.data);
				expect(data._arrDashboardLabels.pending[0].offered).toHaveLength(1);
				expect(data._arrDashboardLabels.pending[0].phase).toBe("dispatching");
				await f.db.$disconnect();
				expect(await recoverLabelSyncMutationAttempts(f.db)).toBe(1);
			}
			const attempts = await f.db.labelSyncMutationAttempt.findMany();
			expect(attempts).toHaveLength(early ? 0 : second ? 2 : 1);
			if (second) {
				expect(otherPut).toHaveBeenCalledOnce();
				other.tags = [];
			}
			if (early || fault === "created-before-timeout" || fault === "lost-create") {
				expect(createTag).toHaveBeenCalledTimes(early ? 0 : 1);
				expect(put).not.toHaveBeenCalled();
				if (!early)
					expect(attempts[0]?.status).toBe(fault === "lost-create" ? "unknown" : "verified");
			} else if (recoverable || crash) {
				if (fault === "monitor-conflicts") expect(conflicts).toBe(2);
				expect(attempts.find((a) => a.ruleId === "rule")?.sendAttemptCount).toBe(0);
				expect(put).not.toHaveBeenCalled();
			} else {
				expect(attempts[0]?.status).toBe(fault === "lost-put" ? "unknown" : "verified");
				expect(lost).toBe(fault === "lost-cleanup");
				expect(put).toHaveBeenCalledOnce();
				live.tags = []; // operator removed it before the next collection
			}
			if (fault === "stopped-repoint") {
				await f.db.serviceInstance.update({
					where: { id: "dest" },
					data: { baseUrl: "https://replacement.invalid" },
				});
			}
			if (fault === "stopped-busy") {
				const row = attempts[0]!;
				await f.db.labelSyncMutationAttempt.createMany({
					data: Array.from({ length: 32 }, (_, i) => ({
						...row,
						id: `prior-${i}`,
						completedAt: new Date(row.completedAt!.getTime() + 1 + i),
					})),
				});
			}
			await f.db.$disconnect();
			for (let i = 0; i < 2; i++) expect((await f.run())?.success).toBe(true);
			expect(put).toHaveBeenCalledTimes(
				fault === "lost-create" || fault === "stopped-repoint" ? 0 : 1,
			);
			expect(createTag).toHaveBeenCalledTimes(missingTag ? 1 : 0);
			if (wildcard) {
				expect(put).toHaveBeenCalledWith(
					live.id,
					expect.objectContaining({ tmdbId: live.tmdbId, tags: [8] }),
				);
				expect(sourceTags).toHaveBeenCalledTimes(2);
				expect(read.mock.calls.every((args) => (args as unknown[])[0] === live.id)).toBe(true);
			}
			expect(live.tags).toEqual(recoverable ? [8] : []);
			const cursor = JSON.parse(
				(await f.db.libraryCache.findUniqueOrThrow({ where: { id: "prior-1" } })).data,
			)._arrDashboardLabels;
			if (second) {
				expect(otherPut).toHaveBeenCalledOnce();
				expect(other.tags).toEqual([]);
				expect(cursor.pending[0]?.phase).toBe("held");
			} else if (recoverable) expect(cursor.pending).toHaveLength(0);
			else expect(cursor.pending[0]?.phase).toEqual("held");
		} finally {
			interrupt?.mockRestore();
			patch.mockRestore();
			trigger.mockImplementation(original);
			unregister();
		}
	},
);
