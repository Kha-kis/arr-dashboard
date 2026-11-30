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
	zfs: false,
	missing: false,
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
			return witness.zfs ? { ...value, type: 0x2fc12fc1n } : value;
		},
	};
});

vi.mock("../restore-runtime-sqlite-witness.js", async (original) => {
	const actual = await original<typeof import("../restore-runtime-sqlite-witness.js")>();
	return {
		...actual,
		inspectSqliteNativeWitness(path: string) {
			if (witness.missing) throw new actual.SqliteStorageWitnessUnavailableError();
			const stat = lstatSync(path, { bigint: true });
			return {
				filesystemType: 0x2fc12fc1n,
				device: stat.dev,
				inode: stat.ino,
				lineage: witness.lineage,
				handle: `1:${stat.ino.toString(16).padStart(16, "0")}`,
				mountId: path === witness.foreignMount ? witness.mountId + 1 : witness.mountId,
			};
		},
	};
});

describe("versioned SQLite storage binding under real startup and rollback", () => {
	let root: string;
	let path: string;
	let url: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "arr-zfs-binding-"));
		path = join(root, "prod.db");
		url = `file:${path}`;
		Object.assign(witness, {
			zfs: false,
			missing: false,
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
		witness.zfs = true;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		expect(retained).toMatchObject({
			protocolVersion: 2,
			databaseDevice: witness.lineage,
			directoryDevice: witness.lineage,
			coordinationDevice: witness.lineage,
			ownerDevice: witness.lineage,
			operationsDevice: witness.lineage,
		});
		witness.mountId++;
		await synchronizeSqliteRuntimeSchema(url);
		expect(binding()).toEqual(retained);
		read((db) => {
			assertSqliteRestoreRuntimeStorageBinding(db, resolveSqliteRestoreStorage(url));
			expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
		});
	});

	it("writes protocol 2 at new ZFS enrollment and refuses lineage loss", async () => {
		witness.zfs = true;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		expect(retained).toMatchObject({ protocolVersion: 2 });
		const journal = row("RestoreRuntimeControl");
		witness.lineage = "1234567898765432";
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
		witness.zfs = true;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it("withholds migration when a required witness is unavailable", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		witness.zfs = true;
		witness.missing = true;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toMatchObject({
			category: "sqlite-storage-witness-unavailable",
		});
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it("refuses protected-object substitution independently of journal state", async () => {
		witness.zfs = true;
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const operations = join(`${path}.arr-restore-runtime`, "operations.sqlite3");
		const original = `${operations}.original`;
		renameSync(operations, original);
		const { copyFileSync } = await import("node:fs");
		copyFileSync(original, operations);
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
	});

	it("cannot publish the successor while a native participant holds the operations lock", async () => {
		await synchronizeSqliteRuntimeSchema(url);
		const retained = binding();
		const journal = row("RestoreRuntimeControl");
		const participation = await acquireSqliteRestoreOperationLock(url);
		try {
			witness.zfs = true;
			await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
			expect(binding()).toEqual(retained);
			expect(row("RestoreRuntimeControl")).toEqual(journal);
			await participation.assertHeld();
		} finally {
			await participation.close();
		}
		await synchronizeSqliteRuntimeSchema(url);
		expect(binding()).toMatchObject({ protocolVersion: 2 });
	});

	it("refuses a different mount within the protected set and keeps the original binding", async () => {
		witness.zfs = true;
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
		witness.zfs = true;
		await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toThrow();
		expect(binding()).toEqual(retained);
		expect(row("RestoreRuntimeControl")).toEqual(journal);
	});

	it.each(["rollback", "acknowledgment lost"] as const)(
		"holds a coherent binding and journal after migration commit fault %s",
		async (failure) => {
			await synchronizeSqliteRuntimeSchema(url);
			const retained = binding();
			const journal = row("RestoreRuntimeControl");
			witness.zfs = true;
			const exec = Database.prototype.exec;
			let sawSuccessor = false;
			vi.spyOn(Database.prototype, "exec").mockImplementation(function (
				this: Database.Database,
				sql: string,
			) {
				if (
					sql === "COMMIT" &&
					this.name === path &&
					this.prepare("SELECT protocolVersion FROM SqliteRestoreStorageBinding").pluck().get() ===
						2
				) {
					sawSuccessor = true;
					if (failure === "acknowledgment lost") exec.call(this, sql);
					throw new Error("synthetic commit fault");
				}
				return exec.call(this, sql);
			});
			await expect(synchronizeSqliteRuntimeSchema(url)).rejects.toMatchObject({
				category: "commit-unknown",
			});
			expect(sawSuccessor).toBe(true);
			vi.restoreAllMocks();
			if (failure === "rollback") {
				expect(binding()).toEqual(retained);
				expect(row("RestoreRuntimeControl")).toEqual(journal);
			} else {
				expect(binding()).toMatchObject({ protocolVersion: 2 });
				expect(row("RestoreRuntimeControl")).not.toEqual(journal);
			}
			await synchronizeSqliteRuntimeSchema(url);
			expect(binding()).toMatchObject({ protocolVersion: 2 });
		},
	);
});
