import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

if (process.platform !== "linux") {
	test("Linux storage witness is not built on other platforms", { skip: true }, () => {});
} else {
	const source = readFileSync(
		new URL("../native/sqlite-storage-witness.c", import.meta.url),
		"utf8",
	);
	test("native implementation is metadata-only and pins the target without opening contents", () => {
		assert.match(source, /O_PATH\s*\|\s*O_NOFOLLOW\s*\|\s*O_CLOEXEC/);
		assert.match(source, /fstat\s*\(/);
		assert.match(source, /fstatfs\s*\(/);
		assert.match(source, /name_to_handle_at\s*\(fd,\s*"",[\s\S]*AT_EMPTY_PATH/);
		assert.doesNotMatch(source, /open_by_handle_at|\bO_RDONLY\b|\bO_RDWR\b|\bread\s*\(/);
	});
	let inspect;
	try {
		({ inspect } = createRequire(import.meta.url)(
			fileURLToPath(new URL("../dist/sqlite-storage-witness.node", import.meta.url)),
		));
	} catch {
		throw new Error("Build the Linux storage witness before running its tests.");
	}
	const root = mkdtempSync(join(tmpdir(), "arr-storage-witness-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	const probe = join(root, "handle-capability");
	const compile = spawnSync(
		process.env.CC || "cc",
		[
			"-std=c11",
			"-Wall",
			"-Wextra",
			"-Werror",
			fileURLToPath(new URL("./fixtures/linux-storage-handle-capability.c", import.meta.url)),
			"-o",
			probe,
		],
		{ encoding: "utf8" },
	);
	assert.ifError(compile.error);
	assert.equal(compile.status, 0, compile.stderr);

	const hasNativeHandle = (path) => {
		const result = spawnSync(probe, [path], { encoding: "utf8", timeout: 5_000 });
		assert.ifError(result.error);
		if (result.status === 77) return false;
		assert.equal(result.status, 0, result.stderr);
		return true;
	};
	const assertUnavailable = (path) => {
		assert.throws(() => inspect(path), { message: "Storage identity evidence is unavailable." });
	};

	const database = join(root, "database.sqlite");
	const nestedDirectory = join(root, "nested");
	mkdirSync(nestedDirectory);
	writeFileSync(database, "synthetic database bytes");

	test("reports bounded native metadata or refuses unavailable fixture handles", (t) => {
		for (const [kind, entry] of [
			["file", database],
			["directory", nestedDirectory],
		]) {
			const path = realpathSync(entry);
			if (!hasNativeHandle(path)) {
				t.diagnostic("Kernel does not support a fixture " + kind + " handle");
				assertUnavailable(path);
				continue;
			}
			t.diagnostic("Kernel supports a fixture " + kind + " handle");
			const result = inspect(path);
			assert.equal(typeof result.filesystemType, "bigint");
			assert.equal(typeof result.device, "bigint");
			assert.equal(typeof result.inode, "bigint");
			assert.match(result.lineage, /^[0-9a-f]{16}$/);
			assert.notEqual(result.lineage, "0000000000000000");
			assert.match(result.handle, /^(0|[1-9][0-9]*):[0-9a-f]{2,256}$/);
			assert.ok(result.handle.split(":")[1].length <= 256);
			assert.ok(Number.isSafeInteger(result.mountId) && result.mountId > 0);
		}
	});

	test("rejects relative, noncanonical, missing, and symlink paths generically", () => {
		const link = join(root, "link.sqlite");
		symlinkSync(database, link);
		for (const path of [
			"relative",
			`${root}/./database.sqlite`,
			`${root}/../database.sqlite`,
			link,
			join(root, "missing"),
		]) {
			assert.throws(() => inspect(path), {
				message: "Storage identity evidence is unavailable.",
			});
		}
	});

	test("does not disclose input paths or metadata on failure", () => {
		assert.throws(
			() => inspect(join(root, "private-name.sqlite")),
			(error) => {
				assert.equal(error.message, "Storage identity evidence is unavailable.");
				assert.equal(error.message.includes(root), false);
				return true;
			},
		);
	});

	test("does not change synthetic SQLite-shaped bytes", () => {
		const path = realpathSync(database);
		const before = readFileSync(path);
		if (hasNativeHandle(path)) {
			const witnessBefore = inspect(path);
			assert.deepEqual(readFileSync(path), before);
			const witnessAfter = inspect(path);
			assert.equal(witnessAfter.device, witnessBefore.device);
			assert.equal(witnessAfter.inode, witnessBefore.inode);
		} else {
			assertUnavailable(path);
			assert.deepEqual(readFileSync(path), before);
		}
	});

	test("preserves an independent SQLite EXCLUSIVE lock while inspecting its database", () => {
		const Database = require("better-sqlite3");
		const lockPath = join(root, "exclusive-lock.sqlite");
		const owner = new Database(lockPath, { timeout: 0 });
		const peerScript = `
			const Database = require(process.argv[1]);
			let db;
			try {
				db = new Database(process.argv[2], { readonly: true, timeout: 0 });
				process.stdout.write(JSON.stringify(db.prepare("SELECT value FROM lock_probe").all()));
			} catch (error) {
				if (error.code !== "SQLITE_BUSY") throw error;
				process.stdout.write(JSON.stringify("SQLITE_BUSY"));
			} finally {
				db?.close();
			}
		`;
		const readFromPeer = () => {
			const peer = spawnSync(
				process.execPath,
				["--eval", peerScript, require.resolve("better-sqlite3"), lockPath],
				{ encoding: "utf8", timeout: 5_000 },
			);
			assert.ifError(peer.error);
			assert.equal(peer.status, 0, peer.stderr);
			return JSON.parse(peer.stdout);
		};
		try {
			owner.pragma("journal_mode = DELETE");
			owner.exec(
				"CREATE TABLE lock_probe (value INTEGER NOT NULL); INSERT INTO lock_probe VALUES (1)",
			);
			const path = realpathSync(lockPath);
			const supportsHandle = hasNativeHandle(path);
			owner.exec("BEGIN EXCLUSIVE");
			assert.equal(readFromPeer(), "SQLITE_BUSY");
			if (supportsHandle) inspect(path);
			else assertUnavailable(path);
			assert.equal(readFromPeer(), "SQLITE_BUSY");
			owner.exec("ROLLBACK");
			assert.deepEqual(readFromPeer(), [{ value: 1 }]);
		} finally {
			try {
				owner.exec("ROLLBACK");
			} catch {}
			owner.close();
		}
	});
}
