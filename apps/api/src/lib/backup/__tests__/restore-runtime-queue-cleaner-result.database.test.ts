import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { afterAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { openRestoreRuntime } from "../restore-runtime-admission.js";
import {
	createRuntimePrismaClient,
	persistQueueCleanerRunResult,
	withIsolatedRuntimePrismaReadTransaction,
} from "../restore-runtime-client.js";

const result = {
	logId: "owned-log",
	instanceId: "owned-instance",
	status: "completed",
	message: null,
	durationMs: 100,
	completedAt: new Date("2026-11-29T00:00:00Z"),
	itemsCleaned: 1,
	itemsSkipped: 0,
	itemsWarned: 0,
	isDryRun: false,
	cleanedItems: null,
	skippedItems: null,
	warnedItems: null,
};

let schema: SqliteSchemaFixture | undefined;
afterAll(() => schema?.dispose());

async function withFixture(
	mode: string,
	run: (context: {
		path: string;
		databaseUrl: string;
		peer: Database.Database;
		runtime: Awaited<ReturnType<typeof openRestoreRuntime>>;
		prisma: ReturnType<typeof createRuntimePrismaClient>["prisma"];
	}) => Promise<void>,
) {
	const directory = mkdtempSync(join(tmpdir(), "arr-queue-result-lifetime-"));
	const path = join(directory, "owned.db");
	const databaseUrl = `file:${path}`;
	let peer: Database.Database | undefined;
	let runtime: Awaited<ReturnType<typeof openRestoreRuntime>> | undefined;
	try {
		if (!schema) {
			schema = new SqliteSchemaFixture();
			schema.initialize();
		}
		schema.copyTo(path);
		peer = new Database(path, { timeout: 0 });
		expect(peer.pragma(`journal_mode=${mode}`, { simple: true })).toBe(mode.toLowerCase());
		runtime = await openRestoreRuntime({ databaseUrl });
		await runtime.bindDestination("queue-result-lifetime");
		await runtime.activate();
		const { prisma } = createRuntimePrismaClient(runtime);
		await runtime.runOperation(async () => {
			await prisma.user.create({ data: { id: "owner", username: "original" } });
			await prisma.serviceInstance.create({
				data: {
					id: result.instanceId,
					userId: "owner",
					service: "SONARR",
					label: "Owned fixture",
					baseUrl: "http://127.0.0.1:8989",
					encryptedApiKey: "synthetic",
					encryptionIv: "synthetic",
				},
			});
			await prisma.queueCleanerConfig.create({ data: { instanceId: result.instanceId } });
			await prisma.queueCleanerLog.createMany({
				data: [result.logId, "second-log"].map((id) => ({
					id,
					instanceId: result.instanceId,
					status: "running",
				})),
			});
		});
		await run({ path, databaseUrl, peer, runtime, prisma });
	} finally {
		vi.restoreAllMocks();
		if (peer?.inTransaction) peer.exec("ROLLBACK");
		peer?.close();
		try {
			await runtime?.close();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
}

function observeReservation(path: string, peer: Database.Database) {
	const handles = new Set<Database.Database>();
	let observe!: (handle: Database.Database) => void;
	const started = new Promise<Database.Database>((resolve) => {
		observe = resolve;
	});
	const prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		if (
			this !== peer &&
			this.name === path &&
			this.inTransaction &&
			sql.startsWith('UPDATE "RestoreRuntimeControl"') &&
			sql.endsWith("WHERE 0")
		) {
			handles.add(this);
			observe(this);
		}
		return prepare.call(this, sql);
	});
	return { handles, started };
}

function releaseWriter(peer: Database.Database, milliseconds: number) {
	peer.exec("BEGIN IMMEDIATE");
	peer.prepare("UPDATE User SET username = ? WHERE id = ?").run("peer-committed", "owner");
	return delay(milliseconds).then(() => {
		peer.exec("COMMIT");
	});
}

it.each(["WAL", "DELETE"])(
	"isolates one shared purpose slot and closes its physical handle in %s",
	async (mode) => {
		await withFixture(mode, async ({ path, databaseUrl, peer, runtime, prisma }) => {
			const second = createRuntimePrismaClient(runtime);
			const observed = observeReservation(path, peer);
			await expect(
				persistQueueCleanerRunResult(prisma, databaseUrl, result),
			).rejects.toHaveProperty("statusCode", 503);
			expect(observed.handles.size).toBe(0);
			const release = releaseWriter(peer, 2500);
			const first = runtime.runOperation(() =>
				persistQueueCleanerRunResult(prisma, databaseUrl, result),
			);
			try {
				const handle = await Promise.race([
					observed.started,
					first.then(() => {
						throw new Error("Result settled without reserving");
					}),
				]);
				const enqueuedAt = performance.now();
				const nextResult = { ...result, logId: "second-log", itemsCleaned: 3 };
				const queued = runtime
					.runOperation(() => persistQueueCleanerRunResult(second.prisma, databaseUrl, nextResult))
					.then(
						() => ({ status: 200, elapsed: performance.now() - enqueuedAt }),
						(error: { statusCode?: number }) => ({
							status: error.statusCode,
							elapsed: performance.now() - enqueuedAt,
						}),
					);
				const companion = runtime.runOperation(() =>
					withIsolatedRuntimePrismaReadTransaction(prisma, (tx) =>
						tx.user.findUniqueOrThrow({ where: { id: "owner" }, select: { username: true } }),
					),
				);
				await expect(companion).resolves.toEqual({ username: "original" });
				const outcome = await queued;
				expect(outcome.status).toBe(503);
				expect(outcome.elapsed).toBeGreaterThanOrEqual(1800);
				expect(peer.inTransaction).toBe(true);
				await Promise.all([first, release]);
				expect(handle.open).toBe(true);
				await runtime.runOperation(() =>
					persistQueueCleanerRunResult(second.prisma, databaseUrl, nextResult),
				);
				expect([...observed.handles]).toEqual([handle]);
				await second.close();
				expect(handle.open).toBe(true);
				await expect(
					runtime.runOperation(() =>
						persistQueueCleanerRunResult(second.prisma, databaseUrl, nextResult),
					),
				).rejects.toHaveProperty("statusCode", 503);
				await runtime.close();
				expect(handle.open).toBe(false);
				expect(
					peer.prepare("SELECT status, itemsCleaned FROM queue_cleaner_logs ORDER BY id").all(),
				).toEqual([
					{ status: "completed", itemsCleaned: 1 },
					{ status: "completed", itemsCleaned: 3 },
				]);
				expect(peer.prepare("SELECT lastRunItemsCleaned FROM queue_cleaner_configs").get()).toEqual(
					{ lastRunItemsCleaned: 3 },
				);
				expect(peer.prepare("SELECT username FROM User").get()).toEqual({
					username: "peer-committed",
				});
			} finally {
				await Promise.allSettled([first, release]);
				await second.close();
			}
		});
	},
	20_000,
);

it.each([
	["WAL", "owner.sqlite3"],
	["WAL", "operations.sqlite3"],
	["DELETE", "owner.sqlite3"],
	["DELETE", "operations.sqlite3"],
])(
	"refuses the result lane in %s after %s substitution",
	async (mode, filename) => {
		await withFixture(mode, async ({ path, databaseUrl, peer, runtime, prisma }) => {
			const { started } = observeReservation(path, peer);
			const release = releaseWriter(peer, 650);
			const first = runtime
				.runOperation(() => persistQueueCleanerRunResult(prisma, databaseUrl, result))
				.then(
					() => null,
					(error: unknown) => error,
				);
			const file = join(`${path}.arr-restore-runtime`, filename);
			const preserved = `${file}.original-fixture`;
			try {
				await Promise.race([
					started,
					first.then((error) => {
						throw error ?? new Error("Result settled without reserving");
					}),
				]);
				renameSync(file, preserved);
				try {
					new Database(file).close();
					expect(await first).toHaveProperty("statusCode", 503);
				} finally {
					renameSync(preserved, file);
				}
				await release;
				await expect(runtime.runOperation(() => "unavailable")).rejects.toHaveProperty(
					"statusCode",
					503,
				);
				expect(
					peer
						.prepare("SELECT status, itemsCleaned FROM queue_cleaner_logs WHERE id = ?")
						.get(result.logId),
				).toEqual({ status: "running", itemsCleaned: 0 });
				expect(peer.prepare("SELECT lastRunItemsCleaned FROM queue_cleaner_configs").get()).toEqual(
					{ lastRunItemsCleaned: 0 },
				);
				expect(peer.prepare("SELECT username FROM User").get()).toEqual({
					username: "peer-committed",
				});
			} finally {
				await Promise.allSettled([first, release]);
			}
		});
	},
	20_000,
);

it("rolls back a real BEGIN that crosses admission before any result SQL", async () => {
	await withFixture("WAL", async ({ path, databaseUrl, peer, runtime, prisma }) => {
		const prepare = Database.prototype.prepare;
		let resultHandle: Database.Database | undefined;
		const sqlInTransaction: string[] = [];
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql: string,
		) {
			if (this !== peer && this.name === path) {
				if (sql === "BEGIN" && !resultHandle) {
					resultHandle = this;
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2125);
				}
				if (this === resultHandle && this.inTransaction) sqlInTransaction.push(sql);
			}
			return prepare.call(this, sql);
		});
		await expect(
			runtime.runOperation(() => persistQueueCleanerRunResult(prisma, databaseUrl, result)),
		).rejects.toThrow();
		expect(sqlInTransaction).toEqual(["ROLLBACK"]);
		expect(resultHandle?.inTransaction).toBe(false);
		expect(peer.prepare("SELECT status FROM queue_cleaner_logs").all()).toEqual([
			{ status: "running" },
			{ status: "running" },
		]);
		await runtime.runOperation(() => persistQueueCleanerRunResult(prisma, databaseUrl, result));
		expect(
			peer.prepare("SELECT status FROM queue_cleaner_logs WHERE id = ?").get(result.logId),
		).toEqual({ status: "completed" });
	});
}, 20_000);

it("joins a result through shutdown until its physical SQLite connection closes", async () => {
	await withFixture("DELETE", async ({ path, databaseUrl, peer, runtime, prisma }) => {
		const { started } = observeReservation(path, peer);
		const release = releaseWriter(peer, 650);
		const active = runtime.runOperation(() =>
			persistQueueCleanerRunResult(prisma, databaseUrl, result),
		);
		try {
			const handle = await Promise.race([
				started,
				active.then(() => {
					throw new Error("Result settled without reserving");
				}),
			]);
			const closing = runtime.close();
			await expect(runtime.runOperation(() => "unexpected")).rejects.toHaveProperty(
				"statusCode",
				503,
			);
			expect(handle.open).toBe(true);
			expect(handle.inTransaction).toBe(true);
			await Promise.all([release, active, closing]);
			expect(handle.open).toBe(false);
			expect(
				peer.prepare("SELECT status FROM queue_cleaner_logs WHERE id = ?").get(result.logId),
			).toEqual({ status: "completed" });
			expect(peer.prepare("SELECT lastRunItemsCleaned FROM queue_cleaner_configs").get()).toEqual({
				lastRunItemsCleaned: 1,
			});
			expect(peer.prepare("SELECT username FROM User").get()).toEqual({
				username: "peer-committed",
			});
		} finally {
			await Promise.allSettled([release, active]);
		}
	});
}, 20_000);
