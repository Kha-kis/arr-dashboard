import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SonarrClient } from "arr-sdk";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import {
	openRestoreRuntime,
	RestoreRuntimeAdmissionError,
} from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import { withCleanupMaintenanceGuard } from "../../library-cleanup/cleanup-maintenance-gate.js";
import { getQueueCleanerScheduler } from "../scheduler.js";

let schema: SqliteSchemaFixture | undefined;
afterAll(() => schema?.dispose());

it.each([
	{ mode: "WAL", delayMs: 650, ackLost: false },
	{ mode: "DELETE", delayMs: 650, ackLost: false },
	{ mode: "WAL", delayMs: 2500, ackLost: false },
	{ mode: "DELETE", delayMs: 2500, ackLost: false },
	{ mode: "WAL", delayMs: 650, ackLost: true },
	{ mode: "DELETE", delayMs: 650, ackLost: true },
	{ mode: "WAL", delayMs: 5300, ackLost: false, fault: "exhaustion" },
	{ mode: "DELETE", delayMs: 5300, ackLost: false, fault: "exhaustion" },
	{ mode: "WAL", delayMs: 650, ackLost: false, fault: "late" },
	{ mode: "DELETE", delayMs: 650, ackLost: false, fault: "late" },
	{ mode: "WAL", delayMs: 650, ackLost: false, fault: "opaque-admission" },
	{ mode: "DELETE", delayMs: 650, ackLost: false, fault: "opaque-admission" },
])(
	"$mode persists a result under a $delayMs ms writer (acknowledgement lost: $ackLost, fault: $fault)",
	async ({ mode, delayMs, ackLost, fault }) => {
		const directory = mkdtempSync(join(tmpdir(), "queue-scheduler-result-"));
		const path = join(directory, "fixture.db");
		let runtime: Awaited<ReturnType<typeof openRestoreRuntime>> | undefined;
		let client: ReturnType<typeof createRuntimePrismaClient> | undefined;
		let writer: Database.Database | undefined;
		let peerRelease: Promise<void> | undefined;
		let provider: Server | undefined;
		const scheduler = getQueueCleanerScheduler();
		const instanceId = [mode, delayMs, ackLost, fault].join("-");
		try {
			if (!schema) {
				schema = new SqliteSchemaFixture();
				schema.initialize();
			}
			schema.copyTo(path);
			const databaseUrl = `file:${path}`;
			writer = new Database(path, { timeout: 0 });
			expect(writer.pragma(`journal_mode=${mode}`, { simple: true })).toBe(mode.toLowerCase());
			runtime = await openRestoreRuntime({ databaseUrl, onUnavailable() {} });
			await runtime.bindDestination("queue-scheduler-fixture");
			await runtime.activate();
			client = createRuntimePrismaClient(runtime);
			const prisma = client.prisma;
			await runtime.runOperation(async () => {
				await prisma.user.create({ data: { id: "owner", username: "owned-fixture" } });
				await prisma.serviceInstance.create({
					data: {
						id: instanceId,
						userId: "owner",
						service: "SONARR",
						label: "Synthetic provider",
						baseUrl: "http://127.0.0.1:8989",
						encryptedApiKey: "fixture",
						encryptionIv: "fixture",
					},
				});
				await prisma.queueCleanerConfig.create({
					data: {
						instanceId,
						enabled: true,
						dryRunMode: false,
						minQueueAgeMins: 0,
						stalledEnabled: true,
						stalledThresholdMins: 1,
						slowEnabled: false,
						importPendingEnabled: false,
						autoImportEnabled: false,
						strikeSystemEnabled: false,
						lastSeedProtection: false,
						removeFromClient: true,
					},
				});
			});

			const item = {
				id: 42,
				seriesId: 12,
				episodeId: 13,
				title: "Fixture.Show.S01E01",
				added: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
				size: 1_000_000_000,
				sizeleft: 1_000_000_000,
				status: "warning",
				trackedDownloadStatus: "warning",
				trackedDownloadState: "stalled",
				statusMessages: [
					{ title: "Stalled", messages: ["The download is stalled with no connections"] },
				],
				downloadId: "a".repeat(40),
				protocol: "torrent",
				indexer: "Fixture",
				errorMessage: "The download is stalled with no connections",
			};
			const episode = {
				id: item.episodeId,
				seriesId: item.seriesId,
				airDateUtc: "2020-01-01T00:00:00Z",
			};
			let records = [item];
			const remove = vi.fn(async (_id: number, _options: Record<string, string>) => {
				records = [];
			});
			const notify = vi.fn(async (_event: { eventType: string }) => {});
			let entries = 0;
			let actualCommits = 0;
			const fallback = vi.spyOn(prisma.queueCleanerLog, "updateMany");
			let firstWrite: Database.Database | undefined;
			let resultHandle: Database.Database | undefined;
			const resultStatements: string[] = [];
			let startedAt = 0;
			let rolledBackAt: number | undefined;
			let peerOutcome: string | undefined;
			let enterResult!: () => void;
			const resultEntered = new Promise<void>((resolve) => {
				enterResult = resolve;
			});
			const peer = writer;
			const prepare = Database.prototype.prepare;
			vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database.Database,
				sql: string,
			) {
				if (this === peer || this.name !== path) return prepare.call(this, sql);
				if (sql === "BEGIN" && remove.mock.calls.length === 1 && !peerRelease) {
					entries++;
					resultHandle = this;
					startedAt = performance.now();
					peer.exec("BEGIN IMMEDIATE");
					peer.prepare("UPDATE User SET username = ? WHERE id = ?").run("peer-committed", "owner");
					peerRelease = new Promise<void>((resolve) => {
						setTimeout(() => {
							try {
								peer.exec("COMMIT");
								peerOutcome = "committed";
							} catch (error) {
								peerOutcome = error instanceof Database.SqliteError ? error.code : "unknown";
								peer.exec("ROLLBACK");
							} finally {
								resolve();
							}
						}, delayMs);
					});
					enterResult();
				}
				const statement = prepare.call(this, sql);
				const transactionSql = this === resultHandle && this.inTransaction;
				if (transactionSql) resultStatements.push(sql);
				if (transactionSql && fault === "opaque-admission" && sql.endsWith("WHERE 0")) {
					const original = statement.run;
					statement.run = function (this: typeof statement, ...args: unknown[]) {
						try {
							return Reflect.apply(original, this, args);
						} catch (error) {
							if (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY")
								throw new RestoreRuntimeAdmissionError();
							throw error;
						}
					} as typeof statement.run;
				}
				if (transactionSql && sql === "ROLLBACK") rolledBackAt = performance.now();
				if (transactionSql && /UPDATE .*queue_cleaner_logs/i.test(sql)) {
					firstWrite = this;
					if (fault === "late") {
						const original = statement.all;
						statement.all = function (this: typeof statement, ...args: unknown[]) {
							const rows = Reflect.apply(original, this, args);
							// Native first DML has executed. A slow return across the
							// existing deadline must roll it back before any second write.
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4450);
							return rows;
						} as typeof statement.all;
					}
				}
				if (ackLost && peerRelease && sql.trim().toUpperCase() === "COMMIT") {
					const run = statement.run;
					statement.run = function (this: typeof statement, ...args: unknown[]) {
						const value = Reflect.apply(run, this, args);
						if (++actualCommits === 1) throw new Error("synthetic loss after native COMMIT");
						return value;
					} as typeof statement.run;
				}
				return statement;
			});

			let queueReads = 0;
			let unexpectedRequests = 0;
			provider = createServer((request, response) => {
				const url = new URL(request.url ?? "/", "http://127.0.0.1");
				if (request.method === "GET" && url.pathname === "/api/v3/queue") {
					queueReads++;
					response.setHeader("content-type", "application/json");
					response.end(
						JSON.stringify({
							page: Number(url.searchParams.get("page") ?? "1"),
							pageSize: Number(url.searchParams.get("pageSize") ?? "1000"),
							totalRecords: records.length,
							records:
								url.searchParams.get("includeEpisode") === "true"
									? records.map((row) => ({ ...row, episode }))
									: records,
						}),
					);
					return;
				}
				if (request.method === "DELETE" && url.pathname === "/api/v3/queue/42") {
					void remove(42, Object.fromEntries(url.searchParams)).then(() => {
						response.statusCode = 204;
						response.end();
					});
					return;
				}
				unexpectedRequests++;
				response.statusCode = 404;
				response.end();
			});
			provider.listen(0, "127.0.0.1");
			await once(provider, "listening");
			const address = provider.address();
			if (!address || typeof address === "string") throw new Error("No loopback provider port");
			const candidate = new SonarrClient({
				baseUrl: `http://127.0.0.1:${address.port}`,
				apiKey: "synthetic-test-key",
			});
			const app = {
				config: { DATABASE_URL: databaseUrl },
				prisma,
				arrClientFactory: { create: () => candidate },
				notificationService: { notify },
			} as unknown as FastifyInstance;
			await runtime.runOperation(async () => {
				await scheduler.initialize(app);
				await expect(scheduler.triggerManualClean(instanceId)).resolves.toMatchObject({
					triggered: true,
				});
				await Promise.race([
					resultEntered,
					new Promise<void>((_, reject) => {
						const timeout = setTimeout(
							() => reject(new Error("Result transaction not reached")),
							5000,
						);
						void resultEntered.then(() => clearTimeout(timeout));
					}),
				]);
				await expect(scheduler.triggerManualClean(instanceId)).resolves.toMatchObject({
					triggered: false,
				});
				await expect(withCleanupMaintenanceGuard(async () => {})).rejects.toMatchObject({
					statusCode: 409,
				});
				await scheduler.shutdown();
			});
			await peerRelease;
			await expect(withCleanupMaintenanceGuard(async () => "released")).resolves.toBe("released");
			const logs = writer
				.prepare("SELECT status, itemsCleaned, completedAt FROM queue_cleaner_logs")
				.all();
			const config = writer.prepare("SELECT lastRunItemsCleaned FROM queue_cleaner_configs").get();
			const owner = writer.prepare("SELECT username FROM User WHERE id='owner'").get();
			expect(entries).toBe(1);
			expect(remove).toHaveBeenCalledTimes(1);
			expect(queueReads).toBe(6);
			expect(unexpectedRequests).toBe(0);
			expect(peerOutcome).toBe("committed");
			expect(owner).toEqual({ username: "peer-committed" });
			expect(resultStatements[0]).toMatch(/UPDATE "RestoreRuntimeControl".*WHERE 0/i);
			if (fault) {
				expect(rolledBackAt).toBeDefined();
				if (fault !== "opaque-admission")
					expect(rolledBackAt! - startedAt).toBeGreaterThanOrEqual(4800);
				expect(resultStatements.some((sql) => /UPDATE .*queue_cleaner_configs/i.test(sql))).toBe(
					false,
				);
				expect(firstWrite === resultHandle).toBe(fault === "late");
				expect(resultHandle?.inTransaction).toBe(false);
				if (fault === "exhaustion" || fault === "opaque-admission") {
					expect(fallback).not.toHaveBeenCalled();
					expect(logs).toEqual([{ status: "running", itemsCleaned: 0, completedAt: null }]);
					expect(config).toEqual({ lastRunItemsCleaned: 0 });
					expect(notify).not.toHaveBeenCalled();
					await expect(
						runtime.runOperation(() =>
							prisma.user.findUniqueOrThrow({
								where: { id: "owner" },
								select: { username: true },
							}),
						),
					).resolves.toEqual({ username: "peer-committed" });
					return;
				}
				expect(logs).toEqual([
					{ status: "error", itemsCleaned: 0, completedAt: expect.anything() },
				]);
				expect(config).toEqual({ lastRunItemsCleaned: 0 });
				const terminal = writer.prepare("SELECT message FROM queue_cleaner_logs").get();
				expect(terminal).toEqual({
					message: expect.stringContaining("could not confirm its saved result"),
				});
				expect(notify).toHaveBeenCalledTimes(1);
				expect(notify.mock.calls[0]?.[0]).toMatchObject({
					eventType: "QUEUE_CLEANER_FAILED",
					title: expect.stringContaining("result unconfirmed"),
				});
				return;
			}
			expect(firstWrite).toBe(resultHandle);
			expect(logs).toEqual([
				{ status: "completed", itemsCleaned: 1, completedAt: expect.anything() },
			]);
			expect(config).toEqual({ lastRunItemsCleaned: 1 });
			if (ackLost) {
				expect(actualCommits).toBe(1);
				expect(notify).not.toHaveBeenCalled();
			} else {
				expect(notify).toHaveBeenCalledTimes(1);
				expect(notify.mock.calls[0]?.[0]).toMatchObject({ eventType: "QUEUE_ITEMS_REMOVED" });
			}
		} finally {
			await scheduler.shutdown();
			if (provider?.listening) {
				const closed = once(provider, "close");
				provider.close();
				provider.closeAllConnections();
				await closed;
			}
			await peerRelease;
			vi.restoreAllMocks();
			if (writer?.inTransaction) writer.exec("ROLLBACK");
			writer?.close();
			await client?.close();
			await runtime?.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	20000,
);
