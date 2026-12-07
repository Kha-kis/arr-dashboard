import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SonarrClient } from "arr-sdk";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { openRestoreRuntime } from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import { loggers } from "../../logger.js";
import { getQueueCleanerScheduler } from "../scheduler.js";

const targetId = "a-target";
const peerId = "b-peer";
const responseBody = JSON.stringify({ page: 1, pageSize: 100, totalRecords: 0, records: [] });
const queueCleanerLogInsertPattern =
	/^\s*INSERT\s+INTO\s+(?:(?:"main"|`main`|\[main\]|main)\s*\.\s*)?(?:"queue_cleaner_logs"|`queue_cleaner_logs`|\[queue_cleaner_logs\]|queue_cleaner_logs)(?![\w$])(?!\s*\.)/i;

function isQueueCleanerLogInsert(sql: string): boolean {
	return queueCleanerLogInsertPattern.test(sql);
}

let schema: SqliteSchemaFixture | undefined;
beforeAll(() => {
	schema = new SqliteSchemaFixture();
	schema.initialize();
}, 120_000);
afterAll(() => schema?.dispose());

async function startProvider() {
	const requests: Array<{ method: string; pathname: string }> = [];
	const server = createServer((request, response) => {
		const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
		requests.push({ method: request.method ?? "", pathname });
		if (request.method === "GET" && pathname === "/api/v3/queue") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(responseBody);
			return;
		}
		response.writeHead(404);
		response.end();
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No synthetic Sonarr port");
		return { server, requests, baseUrl: `http://127.0.0.1:${address.port}` };
	} catch (error) {
		try {
			await closeProvider(server);
		} catch (closeError) {
			throw new AggregateError([error, closeError], "Synthetic Sonarr startup and cleanup failed");
		}
		throw error;
	}
}

async function closeProvider(server: Server): Promise<void> {
	if (!server.listening) return;
	const closed = once(server, "close");
	server.close();
	server.closeAllConnections();
	await closed;
}

function createCanonicalScenarioDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "arr-qc-log-create-contention-"));
	try {
		return realpathSync(directory);
	} catch (error) {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"Scenario temp directory canonicalization and cleanup failed",
			);
		}
		throw error;
	}
}

type ScenarioOptions = { mode: "DELETE" | "WAL"; injectLock: boolean };

async function runScheduledCreateScenario({ mode, injectLock }: ScenarioOptions): Promise<void> {
	const directory = createCanonicalScenarioDirectory();
	const path = join(directory, "fixture.db");
	const databaseUrl = `file:${path}`;
	const scheduler = getQueueCleanerScheduler();
	let setupErrors: ReturnType<typeof vi.spyOn> | undefined;
	let writer: Database.Database | undefined;
	let runtime: Awaited<ReturnType<typeof openRestoreRuntime>> | undefined;
	let client: ReturnType<typeof createRuntimePrismaClient> | undefined;
	let targetProvider: Awaited<ReturnType<typeof startProvider>> | undefined;
	let peerProvider: Awaited<ReturnType<typeof startProvider>> | undefined;
	const targetNativeBusyCodes: string[] = [];
	let lockAcquired = false;
	let lockReleased = false;
	let lockHeldThroughTargetCreateRefusal = false;
	let targetCreateRefused = false;
	let targetCreateInFlight = false;
	let nativeBusyAt: number | undefined;
	let targetCreateSettledAt: number | undefined;
	let targetInsertAttemptsWhileLocked = 0;
	let targetInsertSuccessesWhileLocked = 0;
	let nativeInsertExecutions = 0;
	let firstNativeInsertSql: string | undefined;
	let testFailed = false;
	let testError: unknown;
	let releaseTargetCreate!: () => void;
	const targetCreateSettled = new Promise<void>((resolve) => {
		releaseTargetCreate = resolve;
	});
	try {
		setupErrors = vi.spyOn(loggers.scheduler, "error").mockImplementation(() => undefined);
		if (!schema) throw new Error("SQLite schema fixture was not initialized before the scenario");
		schema.copyTo(path);
		writer = new Database(path, { timeout: 0 });
		expect(writer.pragma(`journal_mode=${mode}`, { simple: true })).toBe(mode.toLowerCase());
		runtime = await openRestoreRuntime({ databaseUrl, onUnavailable() {} });
		await runtime.bindDestination("queue-cleaner-log-create-contention");
		await runtime.activate();
		client = createRuntimePrismaClient(runtime);
		const { prisma } = client;
		targetProvider = await startProvider();
		peerProvider = await startProvider();
		const providers = new Map([
			[targetId, targetProvider],
			[peerId, peerProvider],
		]);
		const providerClientCreations = new Map<string, number>([
			[targetId, 0],
			[peerId, 0],
		]);
		await runtime.runOperation(async () => {
			await prisma.user.create({ data: { id: "owner", username: "synthetic-queue-owner" } });
			for (const [id, label] of [
				[targetId, "Target whose first Activity insert is contended"],
				[peerId, "Independent due peer"],
			] as const) {
				const provider = providers.get(id)!;
				const instance = await prisma.serviceInstance.create({
					data: {
						id,
						userId: "owner",
						service: "SONARR",
						label,
						baseUrl: provider.baseUrl,
						encryptedApiKey: "synthetic-key",
						encryptionIv: "synthetic-iv",
					},
				});
				await prisma.queueCleanerConfig.create({
					data: {
						instanceId: instance.id,
						enabled: true,
						intervalMins: 30,
						stalledEnabled: false,
						failedEnabled: false,
						slowEnabled: false,
						errorPatternsEnabled: false,
						fileExtensionAllowlistEnabled: false,
						removeFromClient: false,
						strikeSystemEnabled: false,
						lastSeedProtection: false,
						dryRunMode: false,
						minQueueAgeMins: 0,
						importPendingEnabled: false,
						lastRunAt: null,
					},
				});
			}
		});

		const app = {
			config: { DATABASE_URL: databaseUrl },
			prisma,
			arrClientFactory: {
				create: (instance: { id: string }) => {
					providerClientCreations.set(
						instance.id,
						(providerClientCreations.get(instance.id) ?? 0) + 1,
					);
					const provider = providers.get(instance.id);
					if (!provider) throw new Error(`Unexpected synthetic provider: ${instance.id}`);
					return new SonarrClient({ baseUrl: provider.baseUrl, apiKey: "synthetic-test-key" });
				},
			},
			notificationService: { notify: vi.fn(async () => undefined) },
		} as unknown as FastifyInstance;

		await runtime.runOperation(() => scheduler.initialize(app));

		// The scheduler's enabled-config query remains a real Prisma read. Sort its
		// returned rows only to make the intended first due target explicit; peers
		// still come from and are persisted by the disposable SQLite database.
		const configDelegate = prisma.queueCleanerConfig as unknown as {
			findMany: (args: { where?: { enabled?: boolean } }) => Promise<Array<{ instanceId: string }>>;
		};
		const findManyConfigs = configDelegate.findMany.bind(configDelegate);
		vi.spyOn(configDelegate, "findMany").mockImplementation((args) =>
			findManyConfigs(args).then((rows) =>
				args.where?.enabled === true
					? [...rows].sort((left, right) => left.instanceId.localeCompare(right.instanceId))
					: rows,
			),
		);
		const logDelegate = prisma.queueCleanerLog as unknown as {
			create: (args: { data: { instanceId: string } }) => Promise<unknown>;
		};
		const createLog = logDelegate.create.bind(logDelegate);
		vi.spyOn(logDelegate, "create").mockImplementation(async (args) => {
			const instanceId = args.data.instanceId;
			if (injectLock && instanceId === peerId) await targetCreateSettled;
			if (instanceId !== targetId) return createLog(args);
			targetCreateInFlight = true;
			let created: unknown;
			let createFailed = false;
			let createError: unknown;
			let rollbackFailed = false;
			let rollbackError: unknown;
			try {
				created = await createLog(args);
			} catch (error) {
				createFailed = true;
				createError = error;
				targetCreateRefused = true;
				lockHeldThroughTargetCreateRefusal = writer?.inTransaction === true;
			} finally {
				targetCreateInFlight = false;
				targetCreateSettledAt = performance.now();
				try {
					if (writer?.inTransaction) {
						writer.exec("ROLLBACK");
						lockReleased = true;
					}
				} catch (error) {
					rollbackFailed = true;
					rollbackError = error;
				} finally {
					releaseTargetCreate();
				}
			}
			if (createFailed && rollbackFailed) {
				throw new AggregateError(
					[createError, rollbackError],
					"Queue Cleaner Activity create and contention-writer rollback failed",
				);
			}
			if (createFailed) throw createError;
			if (rollbackFailed) throw rollbackError;
			return created;
		});

		const originalPrepare = Database.prototype.prepare;
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql: string,
		) {
			const statement = originalPrepare.call(this, sql);
			if (this.name !== path || !isQueueCleanerLogInsert(sql)) return statement;
			firstNativeInsertSql ??= sql;
			const methods = statement as unknown as Record<
				"run" | "get" | "all",
				(...args: unknown[]) => unknown
			>;
			for (const method of ["run", "get", "all"] as const) {
				const original = methods[method];
				methods[method] = (...args: unknown[]) => {
					nativeInsertExecutions++;
					if (targetCreateInFlight && writer?.inTransaction) {
						targetInsertAttemptsWhileLocked++;
					}
					if (!injectLock || lockAcquired || !targetCreateInFlight) {
						try {
							const result = Reflect.apply(original, statement, args);
							if (targetCreateInFlight && writer?.inTransaction) {
								targetInsertSuccessesWhileLocked++;
							}
							return result;
						} catch (error) {
							if (targetCreateInFlight && writer?.inTransaction) {
								if (error instanceof Database.SqliteError) {
									targetNativeBusyCodes.push(error.code);
									nativeBusyAt ??= performance.now();
								}
							}
							throw error;
						}
					}
					// Acquire at the actual first target Activity INSERT, so the ordinary
					// Prisma write and any exact SQLITE_BUSY retries remain contended by a
					// real independent SQLite writer until the outer create rejects.
					writer!.exec("BEGIN IMMEDIATE");
					lockAcquired = true;
					targetInsertAttemptsWhileLocked++;
					try {
						const result = Reflect.apply(original, statement, args);
						if (targetCreateInFlight && writer!.inTransaction) {
							targetInsertSuccessesWhileLocked++;
						}
						return result;
					} catch (error) {
						if (targetCreateInFlight) {
							if (error instanceof Database.SqliteError) {
								targetNativeBusyCodes.push(error.code);
								nativeBusyAt ??= performance.now();
							}
						}
						throw error;
					}
				};
			}
			return statement;
		});

		const runTick = () =>
			runtime!.runOperation(() => (scheduler as unknown as { tick(): Promise<void> }).tick());
		await runTick();

		const firstLogs = writer
			.prepare(
				'SELECT "instanceId" AS instanceId, status, "itemsCleaned" AS itemsCleaned, completedAt AS completedAt FROM queue_cleaner_logs ORDER BY "instanceId"',
			)
			.all();
		const firstSchedules = writer
			.prepare(
				'SELECT "instanceId" AS instanceId, "lastRunAt" AS lastRunAt FROM queue_cleaner_configs ORDER BY "instanceId"',
			)
			.all() as Array<{ instanceId: string; lastRunAt: string | null }>;
		const targetRequestsAfterFirstTick = targetProvider.requests.length;
		const peerRequestsAfterFirstTick = peerProvider.requests.length;

		if (injectLock) {
			expect(firstNativeInsertSql).toBeDefined();
			expect(isQueueCleanerLogInsert(firstNativeInsertSql!)).toBe(true);
			expect(nativeInsertExecutions).toBeGreaterThanOrEqual(2);
			expect(targetInsertAttemptsWhileLocked).toBeGreaterThanOrEqual(2);
			expect(targetInsertSuccessesWhileLocked).toBe(0);
			expect(targetNativeBusyCodes).toHaveLength(targetInsertAttemptsWhileLocked);
			expect(targetNativeBusyCodes.every((code) => code === "SQLITE_BUSY")).toBe(true);
			expect(lockAcquired).toBe(true);
			expect(targetCreateRefused).toBe(true);
			expect(lockHeldThroughTargetCreateRefusal).toBe(true);
			expect(nativeBusyAt).toBeDefined();
			expect(targetCreateSettledAt).toBeGreaterThanOrEqual(nativeBusyAt!);
			expect(lockReleased).toBe(true);
			expect(writer.inTransaction).toBe(false);
			expect(firstLogs).toEqual([
				{
					instanceId: peerId,
					status: "completed",
					itemsCleaned: 0,
					completedAt: expect.any(String),
				},
			]);
			expect(firstSchedules.find((row) => row.instanceId === targetId)?.lastRunAt).toBeNull();
			expect(firstSchedules.find((row) => row.instanceId === peerId)?.lastRunAt).toEqual(
				expect.any(String),
			);
			expect(providerClientCreations.get(targetId)).toBe(0);
			expect(providerClientCreations.get(peerId)).toBe(1);
			expect(targetRequestsAfterFirstTick).toBe(0);
			expect(peerRequestsAfterFirstTick).toBeGreaterThan(0);

			// The failed target remains due. The peer's successfully persisted result
			// makes it not due again during this immediate next tick.
			await runTick();
			expect(providerClientCreations.get(targetId)).toBe(1);
			expect(providerClientCreations.get(peerId)).toBe(1);
			expect(targetProvider.requests.length).toBeGreaterThan(0);
			expect(peerProvider.requests).toHaveLength(peerRequestsAfterFirstTick);
			const finalLogs = writer
				.prepare(
					'SELECT "instanceId" AS instanceId, status, "itemsCleaned" AS itemsCleaned, completedAt AS completedAt FROM queue_cleaner_logs ORDER BY "instanceId"',
				)
				.all();
			expect(finalLogs).toEqual([
				{
					instanceId: targetId,
					status: "completed",
					itemsCleaned: 0,
					completedAt: expect.any(String),
				},
				{
					instanceId: peerId,
					status: "completed",
					itemsCleaned: 0,
					completedAt: expect.any(String),
				},
			]);
			const finalSchedules = writer
				.prepare(
					'SELECT "instanceId" AS instanceId, "lastRunAt" AS lastRunAt FROM queue_cleaner_configs ORDER BY "instanceId"',
				)
				.all() as Array<{ instanceId: string; lastRunAt: string | null }>;
			expect(finalSchedules.find((row) => row.instanceId === targetId)?.lastRunAt).toEqual(
				expect.any(String),
			);
			expect(finalSchedules.find((row) => row.instanceId === peerId)?.lastRunAt).toBe(
				firstSchedules.find((row) => row.instanceId === peerId)?.lastRunAt,
			);
		} else {
			expect(firstNativeInsertSql).toBeDefined();
			expect(isQueueCleanerLogInsert(firstNativeInsertSql!)).toBe(true);
			expect(nativeInsertExecutions).toBeGreaterThanOrEqual(2);
			expect(lockAcquired).toBe(false);
			expect(firstLogs).toEqual([
				{
					instanceId: targetId,
					status: "completed",
					itemsCleaned: 0,
					completedAt: expect.any(String),
				},
				{
					instanceId: peerId,
					status: "completed",
					itemsCleaned: 0,
					completedAt: expect.any(String),
				},
			]);
			expect(providerClientCreations.get(targetId)).toBe(1);
			expect(providerClientCreations.get(peerId)).toBe(1);
			expect(targetRequestsAfterFirstTick).toBeGreaterThan(0);
			expect(peerRequestsAfterFirstTick).toBeGreaterThan(0);
			await runTick();
			expect(providerClientCreations.get(targetId)).toBe(1);
			expect(providerClientCreations.get(peerId)).toBe(1);
			expect(targetProvider.requests).toHaveLength(targetRequestsAfterFirstTick);
			expect(peerProvider.requests).toHaveLength(peerRequestsAfterFirstTick);
		}

		for (const provider of [targetProvider, peerProvider]) {
			expect(provider.requests.every((request) => request.method === "GET")).toBe(true);
			expect(
				provider.requests.filter((request) => request.pathname === "/api/v3/queue").length,
			).toBe(provider.requests.length);
		}
		expect(writer.pragma("quick_check", { simple: true })).toBe("ok");
		expect(writer.pragma("foreign_key_check")).toEqual([]);
		if (injectLock) {
			expect(setupErrors!.mock.calls).toContainEqual([
				expect.objectContaining({ instanceId: targetId, stage: "running-activity-create" }),
				"Queue Cleaner running Activity creation failed",
			]);
		} else {
			expect(setupErrors).not.toHaveBeenCalledWith(
				expect.objectContaining({ instanceId: targetId, stage: "running-activity-create" }),
				expect.anything(),
			);
		}
	} catch (error) {
		testFailed = true;
		testError = error;
	}
	const cleanupErrors: unknown[] = [];
	const attemptCleanup = async (action: () => void | Promise<void>) => {
		try {
			await action();
		} catch (error) {
			cleanupErrors.push(error);
		}
	};
	await attemptCleanup(() => releaseTargetCreate());
	await attemptCleanup(() => scheduler.shutdown());
	await attemptCleanup(() => {
		vi.restoreAllMocks();
	});
	await attemptCleanup(() => {
		if (writer?.inTransaction) writer.exec("ROLLBACK");
	});
	await attemptCleanup(() => {
		writer?.close();
	});
	await attemptCleanup(async () => client?.close());
	await attemptCleanup(async () => runtime?.close());
	await attemptCleanup(async () => {
		if (targetProvider) await closeProvider(targetProvider.server);
	});
	await attemptCleanup(async () => {
		if (peerProvider) await closeProvider(peerProvider.server);
	});
	await attemptCleanup(() => rmSync(directory, { recursive: true, force: true }));
	if (testFailed || cleanupErrors.length > 0) {
		throw new AggregateError(
			[...(testFailed ? [testError] : []), ...cleanupErrors],
			"Queue Cleaner scenario or fixture cleanup failed",
		);
	}
}

it.each(["DELETE", "WAL"] as const)(
	"keeps the target due and runs an independent peer after a native %s Activity-insert refusal",
	async (mode) => runScheduledCreateScenario({ mode, injectLock: true }),
	20_000,
);

it.each(["DELETE", "WAL"] as const)(
	"runs target and peer when the native %s Activity insert has no competing writer",
	async (mode) => runScheduledCreateScenario({ mode, injectLock: false }),
	20_000,
);
