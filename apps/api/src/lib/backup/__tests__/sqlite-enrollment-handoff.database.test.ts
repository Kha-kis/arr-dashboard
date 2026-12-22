import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRestoreRuntime, RestoreRuntimeAdmissionError } from "../restore-runtime-admission.js";
import {
	loadRuntimeSchemaRegistry,
	prepareRuntimeSchemaExecution,
} from "../runtime-schema-registry.js";
import { synchronizeSqliteRuntimeSchema } from "../runtime-schema-sqlite.js";

const runPeer = promisify(execFile);
const lockProbe = `
	const Database = require(process.argv[1]);
	const db = new Database(process.argv[2], { fileMustExist: true, timeout: 0 });
	try {
		db.exec("BEGIN EXCLUSIVE; ROLLBACK;");
		process.stdout.write("acquired");
	} catch (error) {
		if (!(error instanceof Database.SqliteError) || error.code !== "SQLITE_BUSY") throw error;
		process.stdout.write("busy");
	} finally {
		db.close();
	}
`;

async function probeLock(path: string) {
	const { stdout } = await runPeer(
		process.execPath,
		[
			"--input-type=commonjs",
			"--eval",
			lockProbe,
			fileURLToPath(import.meta.resolve("better-sqlite3")),
			path,
		],
		{ timeout: 2000 },
	);
	return stdout;
}

describe.skipIf(process.platform !== "linux")("SQLite enrollment handoff", () => {
	let directory: string;
	let path: string;
	let url: string;
	let coordination: string;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "arr-enrollment-comparison-"));
		path = join(directory, "main.sqlite");
		url = `file:${path}`;
		coordination = `${path}.arr-restore-runtime`;
	});
	afterEach(() => rmSync(directory, { recursive: true, force: true }));

	function database<T>(action: (db: Database.Database) => T): T {
		const db = new Database(path, { timeout: 0 });
		try {
			return action(db);
		} finally {
			db.close();
		}
	}

	async function seed(mode: "DELETE" | "WAL", legacy: boolean) {
		const plan = legacy
			? prepareRuntimeSchemaExecution(loadRuntimeSchemaRegistry("sqlite"), {
					provider: "sqlite",
					tables: [],
				})
			: undefined;
		const db = new Database(path);
		chmodSync(path, 0o600);
		try {
			expect(db.pragma(`journal_mode = ${mode}`, { simple: true })).toBe(mode.toLowerCase());
			if (plan) {
				db.pragma("foreign_keys = ON");
				db.exec("BEGIN EXCLUSIVE");
				await plan.execute((sql) => {
					db.exec(sql);
				});
				db.exec(`DROP TABLE ArrSchemaMigrationReceipt;
					DROP TABLE ArrRuntimeDataFormatReceipt;
					INSERT INTO User(id,username,hashedPassword,createdAt,updatedAt)
					VALUES('fixture-owner','fixture-owner','opaque-fixture-password',0,0);
					COMMIT;`);
			}
		} finally {
			db.close();
		}
	}

	const mainState = () =>
		database((db) => ({
			mode: db.pragma("journal_mode", { simple: true }),
			integrity: db.pragma("integrity_check", { simple: true }),
			bindings: db.prepare("SELECT * FROM SqliteRestoreStorageBinding").all(),
			journal: db.prepare("SELECT * FROM RestoreRuntimeControl").all(),
			users: db.prepare("SELECT id, username FROM User").all(),
		}));

	const files = () => readdirSync(directory, { recursive: true }).sort();
	const mainBytes = () => readFileSync(path);
	const open = (strict: boolean) =>
		openRestoreRuntime({
			databaseUrl: url,
			...(strict ? { requireCompletedSqliteEnrollment: true } : {}),
		});

	async function holdOperationLock(check: () => Promise<void>) {
		const actorFile = process.env.SQLITE_RESTORE_ACTOR_FILE;
		if (!actorFile || !existsSync(actorFile)) throw new Error("Native SQLite actor is required");
		const child = fork(actorFile, [url, "participant"], {
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed = once(child, "close");
		void closed.catch(() => {});
		try {
			const [ready] = await once(child, "message", { signal: AbortSignal.timeout(4000) });
			expect(ready).toEqual({ kind: "ready" });
			await check();
			const closedReply = once(child, "message", { signal: AbortSignal.timeout(4000) });
			child.send("close");
			const [reply] = await closedReply;
			expect(reply).toEqual({ kind: "closed" });
			await expect(closed).resolves.toEqual([0, null]);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await closed;
		}
	}

	describe.each(["DELETE", "WAL"] as const)("%s", (mode) => {
		it.each([
			{ legacy: false, strict: false },
			{ legacy: false, strict: true },
			{ legacy: true, strict: false },
			{ legacy: true, strict: true },
		])(
			"preserves the database and both startup locks, legacy=$legacy strict=$strict",
			async ({ legacy, strict }) => {
				await seed(mode, legacy);
				await synchronizeSqliteRuntimeSchema(url);
				const oldState = mainState();
				expect(oldState.mode).toBe(mode.toLowerCase());
				expect(oldState.integrity).toBe("ok");
				expect(oldState.bindings).toHaveLength(1);
				expect(oldState.users).toEqual(
					legacy ? [{ id: "fixture-owner", username: "fixture-owner" }] : [],
				);
				const openedEpochs = new Set<unknown>();
				const takeLock = (file: string) => probeLock(join(coordination, file));

				await holdOperationLock(async () => {
					await expect(open(strict)).rejects.toBeInstanceOf(RestoreRuntimeAdmissionError);
					expect(mainState()).toEqual(oldState);
				});
				for (const pass of ["first start", "restart"]) {
					if (pass === "restart") await synchronizeSqliteRuntimeSchema(url);
					const runtime = await open(strict);
					try {
						await expect(takeLock("owner.sqlite3")).resolves.toBe("busy");
						await expect(takeLock("operations.sqlite3")).resolves.toBe("acquired");
					} finally {
						await runtime.close();
					}
					await expect(takeLock("owner.sqlite3")).resolves.toBe("acquired");

					const { journal, ...current } = mainState();
					expect(current).toEqual({
						mode: oldState.mode,
						integrity: oldState.integrity,
						bindings: oldState.bindings,
						users: oldState.users,
					});
					expect(journal).toEqual([
						{
							...(oldState.journal[0] as object),
							runtimeEpoch: expect.stringMatching(/^[a-f0-9-]{36}$/i),
						},
					]);
					openedEpochs.add((journal[0] as { runtimeEpoch: string }).runtimeEpoch);
				}
				expect(openedEpochs.size).toBe(2);
			},
			20_000,
		);

		it("rejects missing enrollment without authoring durable state, while baseline enrolls", async () => {
			await seed(mode, true);
			const original = mainState();
			const originalFiles = files();
			const originalBytes = mainBytes();
			expect(original.bindings).toEqual([]);
			expect(original.journal).toEqual([]);
			await expect(open(true)).rejects.toBeInstanceOf(RestoreRuntimeAdmissionError);
			expect(mainState()).toEqual(original);
			expect(files()).toEqual(originalFiles);
			expect(mainBytes().equals(originalBytes)).toBe(true);
			const runtime = await open(false);
			await runtime.close();
			expect(mainState()).toMatchObject({
				mode: original.mode,
				integrity: "ok",
				users: original.users,
				bindings: [expect.any(Object)],
				journal: [{ phase: "starting", activeRestoreId: null }],
			});
			expect(existsSync(coordination)).toBe(true);
		}, 20_000);

		it("preserves both files when storage identity changes after enrollment", async () => {
			await seed(mode, true);
			await synchronizeSqliteRuntimeSchema(url);
			const original = `${path}.original`;
			renameSync(path, original);
			copyFileSync(original, path);
			chmodSync(path, 0o600);
			const before = mainBytes();
			const filesBefore = files();
			for (const strict of [false, true]) {
				await expect(open(strict)).rejects.toBeInstanceOf(RestoreRuntimeAdmissionError);
				expect(mainBytes().equals(before)).toBe(true);
				expect(readFileSync(original).equals(before)).toBe(true);
				expect(files()).toEqual(filesBefore);
			}
		}, 20_000);

		it.each(["surviving intent", "unanchored coordination"] as const)(
			"keeps both modes fail-closed on %s",
			async (fault) => {
				await seed(mode, true);
				if (fault === "surviving intent") {
					database((db) =>
						db.exec(
							"CREATE TABLE ArrSqliteEnrollmentIntent(id INTEGER PRIMARY KEY); INSERT INTO ArrSqliteEnrollmentIntent VALUES(1)",
						),
					);
				} else {
					mkdirSync(coordination, { mode: 0o700 });
				}
				const before = mainState();
				const bytesBefore = mainBytes();
				const filesBefore = files();
				for (const strict of [false, true]) {
					await expect(open(strict)).rejects.toBeInstanceOf(RestoreRuntimeAdmissionError);
					expect(mainState()).toEqual(before);
					expect(mainBytes().equals(bytesBefore)).toBe(true);
					expect(files()).toEqual(filesBefore);
				}
			},
			20_000,
		);
	});
});
