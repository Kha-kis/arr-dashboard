import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiStartupDiagnostic } from "../../lifecycle/api-startup-diagnostics.js";

const { loadAddon } = vi.hoisted(() => ({ loadAddon: vi.fn() }));
vi.mock("node:module", () => ({ createRequire: () => loadAddon }));

describe("required SQLite storage witness addon", () => {
	beforeEach(() => {
		vi.resetModules();
		loadAddon.mockReset();
	});

	it.each(["missing", "incompatible", "invalid exports"])(
		"reports a bounded startup category when the addon is %s",
		async (reason) => {
			if (reason === "invalid exports") loadAddon.mockReturnValue({ inspect: null });
			else
				loadAddon.mockImplementation(() => {
					throw new Error("private native load detail");
				});
			const { inspectSqliteNativeWitness } = await import("../restore-runtime-sqlite-witness.js");

			let failure: unknown;
			try {
				inspectSqliteNativeWitness("/disposable");
			} catch (error) {
				failure = error;
			}
			expect(failure).toMatchObject({
				name: "SqliteStorageWitnessUnavailableError",
				category: "sqlite-storage-witness-unavailable",
				message: "Database schema startup is unavailable.",
			});
			expect(getApiStartupDiagnostic("schema", failure)).toMatchObject({
				errorCategory: "sqlite-storage-witness-unavailable",
				code: null,
			});
		},
	);

	it("retains the native refusal when the loaded addon cannot produce evidence", async () => {
		const refusal = new Error("Storage identity evidence is unavailable.");
		loadAddon.mockReturnValue({
			inspect: () => {
				throw refusal;
			},
		});
		const { inspectSqliteNativeWitness } = await import("../restore-runtime-sqlite-witness.js");
		expect(() => inspectSqliteNativeWitness("/disposable")).toThrow(refusal);
	});
});

// Exercise the real cold selector and connection guard with deterministic kernel
// answers. The database suite separately verifies transactions and native locks.
describe("Btrfs enrollment and connection identity", () => {
	const root = "/config";
	const db = "/config/prod.db";
	const dir = `${db}.arr-restore-runtime`;
	const storage = {
		databasePath: db,
		directoryPath: root,
		coordinationDirectoryPath: dir,
		assertUnchanged: vi.fn(),
	};
	const paths = [db, root, dir, join(dir, "owner.sqlite3"), join(dir, "operations.sqlite3")];
	const domain = "1234567890abcdef1234567890abcdef:0000000000000100";
	const initial = () =>
		paths.map((path, i) => ({
			path,
			device: 54n,
			inode: BigInt(257 + i),
			mountId: 41,
			filesystemType: 0x9123683en,
			lineage: "1234567890abcdef",
			btrfsIdentity: path === root || path === dir ? domain : undefined,
			handle: `77:00000${i}`,
		}));
	let objects: ReturnType<typeof initial>;
	let inserted: Record<string, unknown> | undefined;
	const locate = (path: string) => {
		const object = objects.find((entry) => entry.path === path);
		if (!object) throw new Error("unexpected witness path");
		return object;
	};
	const inspect = vi.fn((path: string) => ({ ...locate(path) }));
	const prepare = vi.fn(() => ({}));
	beforeEach(() => {
		vi.resetModules();
		inserted = undefined;
		objects = initial();
		storage.assertUnchanged.mockReset();
		inspect.mockReset();
		prepare.mockClear();
		loadAddon.mockReset().mockReturnValue({ inspect });
		vi.doMock("node:fs", async (original) => ({
			...(await original<typeof import("node:fs")>()),
			statfsSync: (path: string) => ({ type: locate(path).filesystemType }),
			lstatSync(path: string) {
				const { device, inode } = locate(path);
				const directory = path === root || path === dir;
				return {
					dev: device,
					ino: inode,
					nlink: 1n,
					isFile: () => !directory,
					isDirectory: () => directory,
				};
			},
		}));
		vi.doMock("../restore-runtime-sqlite-storage.js", () => ({
			resolveSqliteRestoreStorage: () => storage,
			sqliteOpenedDescriptors: vi.fn().mockReturnValueOnce([]).mockReturnValue(["10"]),
		}));
		vi.doMock("../restore-runtime-sqlite-intent.js", () => ({
			hasSqliteEnrollmentIntent: () => false,
			prepareSqliteEnrollment: prepare,
			startSqliteEnrollmentPublication: () => ({}),
			retireSqliteEnrollment() {},
		}));
		vi.doMock("../restore-runtime-sqlite.js", () => ({
			acquireSqliteRestoreRuntimeOwnership: () => ({
				assertOwned() {},
				tryAcquireExclusive: () => true,
				close() {},
			}),
		}));
		vi.doMock("better-sqlite3", () => ({
			default: class {
				open = true;
				name = db;
				inTransaction = true;
				pragma() {}
				exec() {}
				close() {
					this.open = false;
				}
				prepare(sql: string) {
					if (sql.startsWith("SELECT ")) return { all: () => [] };
					if (!sql.startsWith("INSERT INTO SqliteRestoreStorageBinding "))
						throw new Error("unexpected statement");
					return {
						run(record: Record<string, unknown>) {
							inserted = { ...record };
						},
					};
				}
			},
		}));
	});

	afterEach(() => {
		vi.doUnmock("node:fs");
		vi.doUnmock("../restore-runtime-sqlite-storage.js");
		vi.doUnmock("../restore-runtime-sqlite-intent.js");
		vi.doUnmock("../restore-runtime-sqlite.js");
		vi.doUnmock("better-sqlite3");
	});

	async function enroll() {
		const { enrollSqliteRestoreRuntimeStorage, assertSqliteRestoreRuntimeBindingRecord } =
			await import("../restore-runtime-sqlite-enrollment.js");
		const { ownership } = await enrollSqliteRestoreRuntimeStorage(`file:${db}`);
		await ownership.close();
		if (!inserted) throw new Error("missing enrollment");
		const record = inserted;
		// Each comparison represents a fresh resolution after the preceding
		// owner closed. The real in-process storage fence is still mandatory.
		return () => assertSqliteRestoreRuntimeBindingRecord({ ...storage }, record);
	}

	it("retains fresh enrollment across a device and mount change with the same five witnesses", async () => {
		const check = await enroll();
		check();
		for (const entry of objects) {
			entry.device = 56n;
			entry.mountId = 42;
		}
		check();
		expect(inserted).toMatchObject({
			protocolVersion: 3,
			databaseDevice: domain,
			operationsDevice: domain,
		});
	});

	it.each([
		[
			"copied filesystem with identical handles",
			"2234567890abcdef1234567890abcdef:0000000000000100",
		],
		["snapshot with matching inodes", "1234567890abcdef1234567890abcdef:0000000000000101"],
	])("refuses a %s", async (_, identity) => {
		const check = await enroll();
		for (const path of [root, dir]) locate(path).btrfsIdentity = identity;
		expect(check).toThrow("SQLite Restore runtime enrollment is unavailable");
	});

	it.each(paths)("rejects a changed handle at %s even when inode numbers match", async (path) => {
		const check = await enroll();
		locate(path).handle = "77:ff";
		expect(check).toThrow();
	});

	it.each(paths)(
		"refuses a missing witness at %s without exposing native details",
		async (path) => {
			const check = await enroll();
			locate(path).handle = "";
			expect(check).toThrow(/^SQLite Restore runtime enrollment is unavailable$/);
		},
	);

	it("refuses a swapped owner and operations handle even with five distinct handles", async () => {
		const check = await enroll();
		const owner = locate(join(dir, "owner.sqlite3"));
		const operations = locate(join(dir, "operations.sqlite3"));
		[owner.handle, operations.handle] = [operations.handle, owner.handle];
		expect(check).toThrow();
	});

	it("requires the original handle type as well as its bytes", async () => {
		const check = await enroll();
		locate(db).handle = "78:000000";
		expect(check).toThrow(/^SQLite Restore runtime enrollment is unavailable$/);
	});

	it("refuses a lost in-process storage fence even if all five durable witnesses match", async () => {
		const check = await enroll();
		storage.assertUnchanged.mockImplementationOnce(() => {
			throw new Error("storage changed");
		});
		expect(check).toThrow("storage changed");
	});

	it.each([
		["absent directory evidence", undefined],
		["truncated identity", "1234567890abcdef"],
		["zero UUID", "00000000000000000000000000000000:0000000000000100"],
		["absent subvolume", "1234567890abcdef1234567890abcdef:0000000000000000"],
	])("refuses %s before creating an enrollment intent", async (_, identity) => {
		locate(root).btrfsIdentity = identity;
		await expect(enroll()).rejects.toThrow();
		expect(prepare).not.toHaveBeenCalled();
		expect(inserted).toBeUndefined();
	});

	it.each([
		["missing coordination identity", { btrfsIdentity: undefined }],
		["split subvolume", { btrfsIdentity: `${domain.slice(0, -1)}1` }],
		["split mount", { mountId: 42 }],
		["split device", { device: 55n }],
		["split native lineage", { lineage: "1334567890abcdef" }],
		["foreign filesystem", { filesystemType: 0x2fc12fc1n }],
		["duplicate handle", { handle: "77:000000" }],
		["malformed handle", { handle: "77:a" }],
		["untyped handle", { handle: "0:aa" }],
		["oversized handle", { handle: `77:${"aa".repeat(129)}` }],
		["unknown mount", { mountId: 0 }],
	] as const)("rejects %s before insertion", async (_, changes) => {
		Object.assign(locate(dir), changes);
		await expect(enroll()).rejects.toThrow();
		expect(inserted).toBeUndefined();
	});

	it("rejects a directory change between the initial probe and capture", async () => {
		inspect.mockImplementationOnce((path) => {
			const observed = { ...locate(path) };
			locate(root).handle = "77:ffff";
			return observed;
		});
		await expect(enroll()).rejects.toThrow();
		expect(inserted).toBeUndefined();
	});

	it("rejects descriptor disagreement on a live connection", async () => {
		const check = await enroll();
		inspect.mockImplementationOnce((path) => ({ ...locate(path), inode: 999n }));
		expect(check).toThrow();
	});

	it("refuses an inaccessible Btrfs directory before preparing an intent", async () => {
		inspect.mockImplementationOnce(() => {
			throw new Error("private native access failure");
		});
		await expect(enroll()).rejects.toThrow(/^SQLite Restore runtime enrollment is unavailable$/);
		expect(prepare).not.toHaveBeenCalled();
		expect(inserted).toBeUndefined();
	});

	it("refuses an unknown binding version without treating it as v1", async () => {
		const check = await enroll();
		if (!inserted) throw new Error("missing record");
		inserted.protocolVersion = 4;
		expect(check).toThrow("SQLite Restore runtime enrollment is unavailable");
	});

	it("rejects Btrfs records on ZFS and ZFS records on Btrfs", async () => {
		const check = await enroll();
		for (const entry of objects) entry.filesystemType = 0x2fc12fc1n;
		expect(check).toThrow();
		objects = initial();
		if (!inserted) throw new Error("missing record");
		inserted.protocolVersion = 2;
		for (const key of Object.keys(inserted))
			if (key.endsWith("Device")) inserted[key] = locate(root).lineage;
		expect(check).toThrow();
	});

	it.each([0xef53n, 0x58465342n])(
		"retains exact v1 behavior on local filesystem %s",
		async (type) => {
			for (const entry of objects) entry.filesystemType = type;
			const check = await enroll();
			expect(inserted?.protocolVersion).toBe(1);
			for (const entry of objects) entry.filesystemType = 0x9123683en;
			check();
			for (const entry of objects) entry.device = 56n;
			expect(check).toThrow();
			expect(inspect).not.toHaveBeenCalled();
		},
	);

	it("keeps the ZFS v2 record and refuses loss of native lineage", async () => {
		for (const entry of objects) entry.filesystemType = 0x2fc12fc1n;
		const check = await enroll();
		expect(inserted).toMatchObject({ protocolVersion: 2, databaseDevice: locate(root).lineage });
		for (const entry of objects) {
			entry.device = 56n;
			entry.mountId = 42;
		}
		check();
		for (const entry of objects) entry.lineage = "1334567890abcdef";
		expect(check).toThrow();
	});
});
