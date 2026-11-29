import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { openRestoreRuntime } from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import { executeQueueCleaner } from "../cleaner-executor.js";
import { getQueueCleanerScheduler } from "../scheduler.js";

vi.mock("../cleaner-executor.js", () => ({
	executeQueueCleaner: vi.fn(),
	executeEnhancedPreview: vi.fn(),
}));

function barrier() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { wait, release };
}

let schema: SqliteSchemaFixture | undefined;
afterAll(() => schema?.dispose());

it.each(["WAL", "DELETE"])(
	"keeps a timed-out peer result from requesting another writer in %s",
	async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), "queue-competing-results-"));
		const path = join(directory, "owned.db");
		const databaseUrl = `file:${path}`;
		const scheduler = getQueueCleanerScheduler();
		const aEntered = barrier();
		const bEntered = barrier();
		const aResult = barrier();
		const bResult = barrier();
		let peer: Database.Database | undefined;
		let runtime: Awaited<ReturnType<typeof openRestoreRuntime>> | undefined;
		let releasePeer: Promise<boolean> | undefined;
		const ids = [`${mode}-a`, `${mode}-b`];
		try {
			if (!schema) {
				schema = new SqliteSchemaFixture();
				schema.initialize();
			}
			schema.copyTo(path);
			const writer = new Database(path, { timeout: 0 });
			peer = writer;
			expect(peer.pragma(`journal_mode=${mode}`, { simple: true })).toBe(mode.toLowerCase());
			runtime = await openRestoreRuntime({ databaseUrl });
			await runtime.bindDestination("queue-competing-results");
			await runtime.activate();
			const { prisma } = createRuntimePrismaClient(runtime);
			await runtime.runOperation(async () => {
				await prisma.user.create({ data: { id: "owner", username: "fixture" } });
				for (const id of ids) {
					await prisma.serviceInstance.create({
						data: {
							id,
							userId: "owner",
							service: "SONARR",
							label: id,
							baseUrl: "http://127.0.0.1:8989",
							encryptedApiKey: "fixture",
							encryptionIv: "fixture",
						},
					});
					await prisma.queueCleanerConfig.create({ data: { instanceId: id, enabled: true } });
				}
			});

			const execute = vi.mocked(executeQueueCleaner).mockImplementation(async (_app, instance) => {
				const isFirst = instance.id === ids[0];
				(isFirst ? aEntered : bEntered).release();
				await (isFirst ? aResult : bResult).wait;
				return {
					itemsCleaned: 1,
					itemsSkipped: 0,
					itemsWarned: 0,
					cleanedItems: [],
					skippedItems: [],
					warnedItems: [],
					isDryRun: false,
					status: "completed",
					message: "Owned fixture result",
				};
			});
			const notify = vi.fn(async () => {});
			const fallback = vi.spyOn(prisma.queueCleanerLog, "updateMany");
			const reservation = barrier();
			const prepare = Database.prototype.prepare;
			vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database.Database,
				sql: string,
			) {
				if (
					this !== writer &&
					this.name === path &&
					this.inTransaction &&
					sql.startsWith('UPDATE "RestoreRuntimeControl"') &&
					sql.endsWith("WHERE 0")
				)
					reservation.release();
				return prepare.call(this, sql);
			});
			const app = {
				prisma,
				config: { DATABASE_URL: databaseUrl },
				notificationService: { notify },
			} as unknown as FastifyInstance;
			await runtime.runOperation(async () => {
				await scheduler.initialize(app);
				await expect(scheduler.triggerManualClean(ids[0]!)).resolves.toMatchObject({
					triggered: true,
				});
				await expect(scheduler.triggerManualClean(ids[1]!)).resolves.toMatchObject({
					triggered: true,
				});
				await Promise.all([aEntered.wait, bEntered.wait]);
				writer.exec("BEGIN IMMEDIATE");
				writer.prepare("UPDATE User SET username = ? WHERE id = ?").run("peer-committed", "owner");
				aResult.release();
				await reservation.wait;
				bResult.release();
				releasePeer = delay(2500).then(() => {
					try {
						writer.exec("COMMIT");
						return true;
					} catch {
						writer.exec("ROLLBACK");
						return false;
					}
				});
				await scheduler.shutdown();
			});
			expect(execute.mock.calls.map(([, instance]) => instance.id).sort()).toEqual(ids);
			expect(fallback).not.toHaveBeenCalled();
			expect(await releasePeer).toBe(true);
			expect(writer.prepare("SELECT username FROM User").get()).toEqual({
				username: "peer-committed",
			});
			expect(
				writer
					.prepare(
						'SELECT status, itemsCleaned, completedAt FROM queue_cleaner_logs ORDER BY "instanceId"',
					)
					.all(),
			).toEqual([
				{ status: "completed", itemsCleaned: 1, completedAt: expect.anything() },
				{ status: "running", itemsCleaned: 0, completedAt: null },
			]);
			expect(
				writer
					.prepare('SELECT lastRunItemsCleaned FROM queue_cleaner_configs ORDER BY "instanceId"')
					.all(),
			).toEqual([{ lastRunItemsCleaned: 1 }, { lastRunItemsCleaned: 0 }]);
			expect(notify).toHaveBeenCalledTimes(1);
		} finally {
			aResult.release();
			bResult.release();
			await scheduler.shutdown();
			await releasePeer;
			vi.restoreAllMocks();
			vi.clearAllMocks();
			if (peer?.inTransaction) peer.exec("ROLLBACK");
			peer?.close();
			await runtime?.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	20_000,
);
