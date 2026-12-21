import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

test("only pinned directories can be reopened for Btrfs identity queries", () => {
	const source = readFileSync(
		new URL("../native/sqlite-storage-witness.c", import.meta.url),
		"utf8",
	);
	assert.deepEqual(source.match(/\bopen(?:at)?\s*\([^;]+\);/g)?.sort(), [
		"open(path, O_PATH | O_NOFOLLOW | O_CLOEXEC);",
		'openat(pin, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);',
	]);
	assert.match(source, /if \(!S_ISDIR\(st->st_mode\)\) return 0;\s*int directory = openat/);
	assert.match(source, /fstat\s*\(/);
	assert.match(source, /fstatfs\s*\(/);
	assert.match(source, /name_to_handle_at\s*\(fd,\s*"",[\s\S]*AT_EMPTY_PATH/);
	assert.doesNotMatch(
		source,
		/open_by_handle_at|\bO_RDWR\b|\bO_WRONLY\b|\b(?:fopen|read|pread)\s*\(/,
	);
});

// Compile the actual directory helper with synthetic descriptor and ioctl results.
// This exercises both kernel behaviors even when the test volume isn't Btrfs.
test("Btrfs subvolume identity requires a successful ioctl and a populated tree", (t) => {
	const msvc = process.platform === "win32" && process.env.VCToolsInstallDir;
	if (process.platform !== "linux" && !msvc) return t.skip("Requires a C11 compiler");

	const source = readFileSync(
		new URL("../native/sqlite-storage-witness.c", import.meta.url),
		"utf8",
	);
	const start = source.indexOf("struct arr_fs_info {");
	const end = source.indexOf("static void reject(");
	assert.ok(start >= 0 && end > start);

	const root = mkdtempSync(join(tmpdir(), "arr-subvol-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const exe = join(root, msvc ? "subvol.exe" : "subvol");
	const fixture = join(root, "subvol.c");
	writeFileSync(
		fixture,
		`#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#define HANDLE_MAX 128
#define _IOR(type, nr, size) (nr)
struct file_handle { unsigned handle_bytes; int handle_type; };
struct stat { int st_mode, st_dev, st_ino; };
#define S_ISDIR(mode) ((mode) == 1)
#define openat(pin, path, flags) (pin)
#define fstat(fd, result) (*(result) = *st, 0)
#define name_to_handle_at(fd, path, header, id, flags) (check = *expected, *(id) = mount_id, 0)
#define close(fd) ((fd) != 7)
static int fs_result, subvol_result, copy_tree;
static uint64_t tree;
static int mock_ioctl(int, int, void *);
#define ioctl mock_ioctl

${source.slice(start, end)}

static int mock_ioctl(int fd, int request, void *out) {
	if (fd != 7) return -1;
	if (request == ARR_FS_INFO) {
		((struct arr_fs_info *)out)->fsid[0] = 0xab;
		return fs_result;
	}
	if (request != ARR_SUBVOL_INFO) return -1;
	if (copy_tree) ((struct arr_subvol_info *)out)->treeid = tree;
	return subvol_result;
}

int main(void) {
	const struct stat st = {1, 52, 257};
	const struct witness_handle handle = {{1, 77}, {42}};
	const struct { int fs, result, copy; uint64_t id; } cases[] = {
		{0, 0, 1, 5}, {0, 1, 1, 256}, {0, 1, 0, 0}, {0, -1, 1, 256},
		{0, 0, 1, 0}, {1, 0, 1, 5}
	};
	for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
		char identity[50] = {0};
		fs_result = cases[i].fs;
		subvol_result = cases[i].result;
		copy_tree = cases[i].copy;
		tree = cases[i].id;
		puts(btrfs_directory_identity(7, &st, 432, &handle, identity) ? identity : "refused");
	}
	return 0;
}
`,
	);
	const compile = msvc
		? spawnSync("cl.exe", ["/nologo", "/std:c11", "/W4", "/WX", fixture, `/Fe:${exe}`], {
				cwd: root,
				encoding: "utf8",
			})
		: spawnSync(
				process.env.CC || "cc",
				["-std=c11", "-Wall", "-Wextra", "-Werror", fixture, "-o", exe],
				{ cwd: root, encoding: "utf8" },
			);
	assert.ifError(compile.error);
	assert.equal(compile.status, 0, compile.stdout + compile.stderr);
	const run = spawnSync(exe, [], { encoding: "utf8", timeout: 5_000 });
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
	assert.deepEqual(run.stdout.trim().split(/\r?\n/), [
		"ab000000000000000000000000000000:0000000000000005",
		"ab000000000000000000000000000000:0000000000000100",
		"refused", // Positive result without copyout.
		"refused", // Error even if the buffer contains a tree.
		"refused", // Zero tree.
		"refused", // FS_INFO still requires exactly zero.
	]);
});

if (process.platform !== "linux") {
	test("Linux storage witness is not built on other platforms", { skip: true }, () => {});
} else {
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
			if (kind === "directory" && statfsSync(path, { bigint: true }).type === 0x9123683en) {
				assert.match(result.btrfsIdentity, /^(?!0{32}:)[0-9a-f]{32}:(?!0{16}$)[0-9a-f]{16}$/);
				assert.equal(result.btrfsIdentity, inspect(realpathSync(root)).btrfsIdentity);
			} else {
				assert.equal(result.btrfsIdentity, undefined);
			}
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
			if (hasNativeHandle(realpathSync(root))) inspect(realpathSync(root));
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
