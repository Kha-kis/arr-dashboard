import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireSqliteRestoreOperationLock } from "../restore-runtime-sqlite.js";
import { assertSqliteRestoreRuntimeStorageBinding } from "../restore-runtime-sqlite-enrollment.js";
import { resolveSqliteRestoreStorage } from "../restore-runtime-sqlite-storage.js";
import { synchronizeSqliteRuntimeSchema } from "../runtime-schema-sqlite.js";

const witness = vi.hoisted(() => ({
	type: 0xef53n,
	domain: "1234567890abcdef1234567890abcdef:0000000000000100",
	failure: undefined as "loader" | "native" | undefined,
	lineage: "9876543201234567",
	mountId: 41,
	foreignMount: "",
}));

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		statfsSync(path: string, options: { bigint: true }) {
			const value = fs.statfsSync(path, options);
			return { ...value, type: witness.type };
		},
	};
});

vi.mock("../restore-runtime-sqlite-witness.js", async (original) => {
	const actual = await original<typeof import("../restore-runtime-sqlite-witness.js")>();
	return {
		...actual,
		inspectSqliteNativeWitness(path: string) {
			if (witness.failure === "loader") throw new actual.SqliteStorageWitnessUnavailableError();
			if (witness.failure === "native")
				throw new Error("Storage identity evidence is unavailable.");
			const stat = lstatSync(path, { bigint: true });
			return {
				filesystemType: witness.type,
				btrfsIdentity:
					stat.isDirectory() && witness.type === 0x9123683en ? witness.domain : undefined,
				device: stat.dev,
				inode: stat.ino,
				lineage: witness.lineage,
				handle: `1:${stat.ino.toString(16).padStart(16, "0")}`,
				mountId: path === witness.foreignMount ? witness.mountId + 1 : witness.mountId,
			};
		},
	};
});

describe.each([2, 3])("SQLite startup and rollback for v%i", (version) => {
	const type = version === 3 ? 0x9123683en : 0x2fc12fc1n;
	let root: string;
	let path: string;
	let url: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "arr-native-binding-"));
		path = join(root, "prod.db");
		url = `file:${path}`;
		Object.assign(witness, {
			type: 0xef53n,
			domain: "1234567890abcdef1234567890abcdef:0000000000000100",
			failure: undefined,
			lineage: "9876543201234567",
			mountId: 41,
			foreignMount: "",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	function read<T>(callback: (db: Database.Database) => T): T {
		const db = new Database(path, { fileMustExist: true });
		try {
			return callback(db);
		} finally {
			db.close();
		}
	}

	const row = (table: "SqliteRestoreStorageBinding" | "RestoreRuntimeControl") =>
		read((db) => db.prepare(`SELECT * FROM ${table}`).get());
	const binding = () => row("SqliteRestoreStorageBinding");

	it("atomically migrates a healthy v1 database and keeps the successor across mount-ID changes", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		expect(binding()).toMatchObject({ protocolVersion: 1 });
		witness.type = type;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const identity = version === 3 ? witness.domain : witness.lineage;
		expect(retained).toMatchObject({
			protocolVersion: version,
			databaseDevice: identity,
			directoryDevice: identity,
			coordinationDevice: identity,
			ownerDevice: identity,
			operationsDevice: identity,
		});
		witness.mountId++;
		await synchronizeSqliteRuntimeSchema(url);
		expect(binding()).toEqual(retained);
		read((db) => {
			assertSqliteRestoreRuntimeStorageBinding(db, resolveSqliteRestoreStorage(url));
			expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
		});
	});

	it("uses the native protocol at cold enrollment and refuses loss of filesystem identity", async () => {
		witness.type = type;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		expect(retained).toMatchObject({ protocolVersion: version });
		const journal = row("RestoreRuntimeControl");
		if (version === 3) witness.domain = "abcdef9876543210abcdef9876543210:0000000000000100";
		else witness.lineage = "1234567898765432";
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toMatchObject({
			category: "startup-unavailable",
		});
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it("does not migrate a v1 device mismatch even with available witnesses", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		read((db) => db.exec("UPDATE SqliteRestoreStorageBinding SET databaseDevice = '99999999'"));
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		witness.type = type;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it.each([
		["loader", "sqlite-storage-witness-unavailable"],
		["native", "startup-unavailable"],
	] as const)("withholds migration after a %s witness failure", async (failure, category) => {
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		witness.type = type;
		witness.failure = failure;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toMatchObject({
			category,
			message: "Database schema startup is unavailable.",
		});
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it.each(["owner", "operations"])(
		"refuses %s substitution independently of journal state",
		async (role) => {
			witness.type = type;
			await synchronizeSqliteRuntimeSchema(url);
			const retained = binding();
			const journal = row("RestoreRuntimeControl");
			const file = join(`${path}.arr-restore-runtime`, `${role}.sqlite3`);
			const original = `${file}.original`;
			renameSync(file, original);
			const { copyFileSync } = await import("node:fs");
			copyFileSync(original, file);
			await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
			expect(binding()).toEqual(retained);
			expect(row("RestoreRuntimeControl")).toEqual(journal);
		},
	);

	it("cannot publish the successor while a native participant holds the operations lock", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		const participation = await acquireSqliteRestoreOperationLock(url);
		try {
			witness.type = type;
			await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
			expect(binding()).toEqual(retained);
			expect(row("RestoreRuntimeControl")).toEqual(journal);
			await participation.assertHeld();
		} finally {
			await participation.close();
		}
		await synchronizeSqliteRuntimeSchema(url);
		expect(binding()).toMatchObject({ protocolVersion: version });
	});

	it("refuses a different mount within the protected set and keeps the original binding", async () => {
		witness.type = type;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		witness.foreignMount = join(`${path}.arr-restore-runtime`, "owner.sqlite3");
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it("preserves an invalid Restore journal instead of authorizing a binding migration", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		read((db) =>
			db.exec(
				"UPDATE RestoreRuntimeControl SET phase='quiescing', activeRestoreId='pending-restore'",
			),
		);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		witness.type = type;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it.each([
		["delete", "rollback"],
		["delete", "acknowledgment lost"],
		["wal", "rollback"],
		["wal", "acknowledgment lost"],
	] as const)(
		"holds a coherent binding and journal in %s after migration commit fault %s",
		async (mode, failure) => {
			await synchronizeSqliteRuntimeSchema(url);
			const marker = randomUUID();
			read((db) => {
				expect(db.pragma(`journal_mode = ${mode}`, { simple: true })).toBe(mode);
				db.prepare(`UPDATE RestoreRuntimeControl SET phase='restart-required',
					activeRestoreId=?,lastCommittedRestoreId=?,lastCommittedAt=?,
					destinationInstallationId='synthetic-original'`).run(
					marker,
					marker,
					"2026-10-08T12:34:56.789+00:00",
				);
			});
			const retained = binding();
			const journal = row("RestoreRuntimeControl") as Record<string, unknown>;
			witness.type = type;
			const exec = Database.prototype.exec;
			let attempts = 0;
			let proposedBinding: unknown;
			let proposedJournal: Record<string, unknown> | undefined;
			vi.spyOn(Database.prototype, "exec").mockImplementation(function (
				this: Database.Database,
				sql: string,
			) {
				if (
					sql === "COMMIT" &&
					this.name === path &&
					this.prepare("SELECT protocolVersion FROM SqliteRestoreStorageBinding").pluck().get() ===
						version
				) {
					attempts++;
					proposedBinding = this.prepare("SELECT * FROM SqliteRestoreStorageBinding").get();
					proposedJournal = this.prepare("SELECT * FROM RestoreRuntimeControl").get() as Record<
						string,
						unknown
					>;
					if (failure === "acknowledgment lost") exec.call(this, sql);
					throw new Error("synthetic commit fault");
				}
				return exec.call(this, sql);
			});
			await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toMatchObject({
				category: "commit-unknown",
			});
			expect(attempts).toBe(1);
			vi.restoreAllMocks();
			expect(proposedBinding).toMatchObject({ protocolVersion: version });
			expect(proposedJournal).toEqual({
				...journal,
				phase: "starting",
				runtimeEpoch: expect.any(String),
				activeRestoreId: null,
			});
			expect(proposedJournal?.runtimeEpoch).not.toBe(journal.runtimeEpoch);
			if (failure === "rollback") {
				expect(binding()).toEqual(retained);
				expect(row("RestoreRuntimeControl")).toEqual(journal);
			} else {
				expect(binding()).toEqual(proposedBinding);
				expect(row("RestoreRuntimeControl")).toEqual(proposedJournal);
			}
			await synchronizeSqliteRuntimeSchema(url);
			expect(binding()).toEqual(proposedBinding);
			const restarted = row("RestoreRuntimeControl") as Record<string, unknown>;
			expect(restarted).toEqual({
				...journal,
				phase: "starting",
				runtimeEpoch: expect.any(String),
				activeRestoreId: null,
			});
			expect(restarted.runtimeEpoch).not.toBe(journal.runtimeEpoch);
			expect(restarted.runtimeEpoch).not.toBe(proposedJournal?.runtimeEpoch);
			expect(read((db) => db.pragma("journal_mode", { simple: true }))).toBe(mode);
		},
	);
});
