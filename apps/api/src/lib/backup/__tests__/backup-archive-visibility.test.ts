import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BackupFileInfo, ListBackupsResponse } from "@arr/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupRoutes } from "../../../routes/backup.js";
import { withCleanupOperationGuard } from "../../library-cleanup/cleanup-maintenance-gate.js";
import type { PrismaClient } from "../../prisma.js";
import { encryptBackupData } from "../backup-crypto.js";
import { generateBackupId } from "../backup-file-utils.js";
import { registerBackupMutationGuard } from "../backup-mutation-gate.js";
import { BackupScheduler } from "../backup-scheduler.js";
import { BackupService } from "../backup-service.js";

type Kind = BackupFileInfo["type"];
const prisma = {} as PrismaClient;
const payloads = new Map<number, Buffer>();
let root: string;
let app: FastifyInstance;
let service: BackupService;

beforeAll(async () => {
	for (const day of [1, 2, 3, 4, 5]) {
		const envelope = await encryptBackupData(JSON.stringify({ day }), "synthetic-only");
		payloads.set(day, Buffer.from(JSON.stringify(envelope)));
	}
});

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "backup-visibility-"));
	service = new BackupService(prisma, path.join(root, "secrets.json"));
	app = Fastify();
	app.decorate("prisma", prisma);
	app.decorate("config", {
		DATABASE_URL: `file:${path.join(root, "unused.db")}`,
	} as FastifyInstance["config"]);
	registerBackupMutationGuard(app);
	await app.register(registerBackupRoutes, { prefix: "/api/backup" });
});

afterEach(async () => {
	vi.restoreAllMocks();
	await app.close();
	await fs.rm(root, { recursive: true, force: true });
});

async function archive(type: Kind, day: number) {
	const timestamp = `2026-01-0${day}T00:00:00.000Z`;
	const filename = `arr-dashboard-backup-${timestamp.replace(/[:.]/g, "-")}.json`;
	const directory = path.join(root, "backups", type);
	const file = path.join(directory, filename);
	const bytes = payloads.get(day)!;
	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(file, bytes, { flag: "wx" });
	const info = { id: generateBackupId(file), type, filename, timestamp, size: bytes.length };
	return { directory, file, bytes, info };
}

async function readArchiveSnapshot(file: string) {
	const handle = await fs.open(file, "r");
	try {
		const stats = await handle.stat({ bigint: true });
		const bytes = await handle.readFile();
		return { stats, bytes };
	} finally {
		await handle.close();
	}
}

// Order is part of the witness. Change the real filesystem after enumeration,
// before the first stat, and only on the selected scan of this directory.
function afterEnumeration(directory: string, change: () => Promise<void>, pass = 1) {
	const io: { readdir(dir: string): Promise<string[]> } = fs;
	const readdir = fs.readdir;
	let scans = 0;
	const interleave = vi.fn(change);
	vi.spyOn(io, "readdir").mockImplementation(async (dir) => {
		const names = await readdir(dir);
		if (dir === directory && ++scans === pass) await interleave();
		return names.sort();
	});
	return interleave;
}

function vanish(entry: Awaited<ReturnType<typeof archive>>, pass = 1) {
	return afterEnumeration(
		entry.directory,
		() => fs.rename(entry.file, path.join(root, "parked")),
		pass,
	);
}

function download(info: BackupFileInfo) {
	return app.inject({ method: "GET", url: `/api/backup/${info.id}/download` });
}

describe.each(["manual", "scheduled"] as const)("%s archive discovery", (type) => {
	it.each(["list", "lookup", "download"])(
		"keeps a later intact archive available for %s",
		async (read) => {
			const a = await archive(type, 1);
			const b = await archive(type, 2);
			const c = await archive(type, 3);
			const update = await archive("update", 4);
			const changed = vanish(b);
			async function verifyRace() {
				expect(changed).toHaveBeenCalledOnce();
				expect(await fs.readFile(c.file)).toEqual(c.bytes);
			}

			if (read === "list") {
				const response = await app.inject("/api/backup");
				await verifyRace();
				expect(response.statusCode).toBe(200);
				expect(response.json<ListBackupsResponse>().backups).toEqual([update.info, c.info, a.info]);
			} else if (read === "lookup") {
				const result = await service.getBackupById(c.info.id);
				await verifyRace();
				expect(result).toEqual(c.info);
			} else {
				const response = await download(c.info);
				await verifyRace();
				expect(response.statusCode).toBe(200);
				expect(response.rawPayload).toEqual(c.bytes);
				expect(response.headers["content-disposition"]).toBe(
					`attachment; filename="${c.info.filename}"`,
				);
			}
		},
	);

	it("preserves a prior match and allows absent optional directories", async () => {
		const a = await archive(type, 1);
		const b = await archive(type, 2);
		expect(await service.listBackups()).toEqual([b.info, a.info]);
		const changed = vanish(b);
		expect((await download(a.info)).rawPayload).toEqual(a.bytes);
		expect(changed).toHaveBeenCalledOnce();
	});

	it("returns 404 for a missing target without substituting a sibling", async () => {
		const a = await archive(type, 1);
		const b = await archive(type, 2);
		const changed = vanish(a);
		const response = await download(a.info);
		expect(changed).toHaveBeenCalledOnce();
		expect(response.statusCode).toBe(404);
		expect(response.json()).toEqual({ error: "Backup not found" });
		expect(await fs.readFile(b.file)).toEqual(b.bytes);
	});
});

it("retains a target when another type loses a file", async () => {
	const other = await archive("manual", 1);
	const target = await archive("scheduled", 2);
	const changed = vanish(other);
	expect((await download(target.info)).rawPayload).toEqual(target.bytes);
	expect(changed).toHaveBeenCalledOnce();
});

it.each(["root", "type"])("preserves reads through a stable %s directory alias", async (level) => {
	const manual = await archive("manual", 1);
	const scheduled = await archive("scheduled", 2);
	const directory = level === "root" ? path.dirname(manual.directory) : manual.directory;
	const target = path.join(root, "storage");
	await fs.rename(directory, target);
	await fs.symlink(target, directory, "junction");
	expect(await service.listBackups()).toEqual([scheduled.info, manual.info]);
	expect((await download(manual.info)).rawPayload).toEqual(manual.bytes);
	expect((await download(scheduled.info)).rawPayload).toEqual(scheduled.bytes);
});

it("refuses a retargeted directory alias even when the same file name exists", async () => {
	const a = await archive("manual", 1);
	const target = path.join(root, "storage");
	await fs.rename(a.directory, target);
	await fs.symlink(target, a.directory, "junction");
	const changed = afterEnumeration(a.directory, async () => {
		const replacement = path.join(root, "replacement");
		await fs.mkdir(replacement);
		await fs.writeFile(path.join(replacement, a.info.filename), "different bytes", { flag: "wx" });
		await fs.rename(a.directory, path.join(root, "prior-link"));
		await fs.symlink(replacement, a.directory, "junction");
	});
	const response = await download(a.info);
	expect(changed).toHaveBeenCalledOnce();
	expect(response.statusCode).toBe(500);
	expect(response.body).not.toContain("different bytes");
});

it("does not treat an unresolved directory alias as an absent type", async () => {
	const a = await archive("manual", 1);
	await fs.symlink(path.join(root, "missing"), path.join(root, "backups", "scheduled"), "junction");
	const unlink = vi.spyOn(fs, "unlink");
	await expect(service.listBackups()).rejects.toThrow("unavailable");
	await expect(service.deleteBackup(a.info.id)).rejects.toThrow("unavailable");
	expect(unlink).not.toHaveBeenCalled();
});

it("refuses mutation when scheduled and manual refer to the same directory", async () => {
	const a = await archive("manual", 1);
	const b = await archive("manual", 2);
	await fs.symlink(a.directory, path.join(root, "backups", "scheduled"), "junction");
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(1);
	await expect(service.deleteBackup(b.info.id)).rejects.toThrow("unavailable");
	expect(unlink).not.toHaveBeenCalled();
	expect(await fs.readFile(a.file)).toEqual(a.bytes);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
});

it("excludes a .json directory from reads without using that scan for deletion", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	await fs.mkdir(path.join(a.directory, "old.json"));
	const unlink = vi.spyOn(fs, "unlink");
	expect(await service.listBackups()).toEqual([b.info, a.info]);
	expect((await download(a.info)).rawPayload).toEqual(a.bytes);
	await cleanup(1);
	await expect(service.deleteBackup(a.info.id)).rejects.toThrow("unavailable");
	expect(unlink).not.toHaveBeenCalled();
});

it("uses the original stat precision for fallback timestamps and retention order", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const first = path.join(a.directory, "a.json");
	const second = path.join(b.directory, "b.json");
	await fs.rename(a.file, first);
	await fs.rename(b.file, second);
	await fs.utimes(first, 1700000000, 1700000000.0001);
	await fs.utimes(second, 1700000000, 1700000000.0008);
	const before = await Promise.all(
		[first, second].map(async (file) => ({
			id: generateBackupId(file),
			timestamp: (await fs.stat(file)).mtime.toISOString(),
		})),
	);
	before.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
	afterEnumeration(a.directory, async () => {});
	expect(await service.listBackups("retention")).toMatchObject(before);
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(1);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(
		before[0]?.id === generateBackupId(first) ? second : first,
	);
});

// These tests exercise the actual retention loop, with no timer, export or database.
function cleanup(retentionCount: number) {
	const scheduler = new BackupScheduler(
		prisma,
		app.log,
		path.join(root, "secrets.json"),
	) as unknown as {
		cleanupOldBackups(count: number): Promise<void>;
	};
	return scheduler.cleanupOldBackups(retentionCount);
}

// Let the scheduler finish selection, then change storage before the real
// delete method starts its fresh scan. Forward the original arguments intact.
function beforePrune(turn: number, change: () => Promise<void>) {
	const remove = BackupService.prototype.deleteBackup;
	let count = 0;
	return vi.spyOn(BackupService.prototype, "deleteBackup").mockImplementation(async function (
		this: BackupService,
		...args: Parameters<typeof remove>
	) {
		if (++count === turn) await change();
		return remove.apply(this, args);
	});
}

function signal() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("scheduled deletion eligibility", () => {
	it.each(["explicit first", "trailing IO", "prune first", "failed prune"] as const)(
		"orders separate service instances through settlement with %s",
		async (cut) => {
			const a = await archive("scheduled", 1);
			const b = await archive("scheduled", 2);
			const c = await archive("scheduled", 3);
			const update = await archive("update", 4);
			const explicitFirst = cut === "explicit first";
			const paused = signal();
			const release = signal();
			const queued = signal();
			const debug = vi.spyOn(app.log, "debug");
			const error = vi.spyOn(app.log, "error");
			const attempts: string[] = [];
			const completed: string[] = [];
			const unlink = fs.unlink;
			const remove = vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
				attempts.push(String(file));
				if (cut !== "trailing IO" && file === (explicitFirst ? c.file : a.file)) {
					paused.resolve();
					await release.promise;
				}
				if (cut === "failed prune" && file === a.file) throw new Error("synthetic unlink failure");
				await unlink(file);
				completed.push(String(file));
			});
			// The second update-directory validation follows the fresh scheduled
			// directory check. The other cuts pause after validation, inside unlink.
			const stat = fs.stat;
			let updates = 0;
			vi.spyOn(fs, "stat").mockImplementation(async (file, options) => {
				if (cut === "trailing IO" && file === update.directory && ++updates === 2) {
					paused.resolve();
					await release.promise;
				}
				return stat(file, options);
			});
			const scans = vi.spyOn(fs, "mkdir");
			const original = BackupService.prototype.deleteBackup;
			const requests = vi
				.spyOn(BackupService.prototype, "deleteBackup")
				.mockImplementation(function (this: BackupService, ...args: Parameters<typeof original>) {
					const pending = original.apply(this, args);
					if (args[0] === (explicitFirst ? a : c).info.id) queued.resolve();
					return pending;
				});
			const explicit = async () =>
				app.inject({ method: "DELETE", url: `/api/backup/${c.info.id}` });
			const prune = () => withCleanupOperationGuard(() => cleanup(2));
			const first = explicitFirst ? explicit() : prune();
			await paused.promise;
			const second = explicitFirst ? prune() : explicit();
			// Wait for admission only. Never await a queued DELETE while holding its predecessor.
			await queued.promise;
			const scansBeforeRelease = scans.mock.calls.length;
			release.resolve();
			const [response] = await Promise.all(explicitFirst ? [first, second] : [second, first]);
			expect(requests.mock.contexts[0]).not.toBe(requests.mock.contexts[1]);
			expect(requests.mock.calls.map(([id]) => id)).toEqual(
				(explicitFirst ? [c, a] : [a, c]).map((entry) => entry.info.id),
			);
			// Selection and the first caller's lookup only. A waiting caller must rescan after settlement.
			expect.soft(scansBeforeRelease).toBe(2);
			expect(response?.statusCode).toBe(200);
			expect(attempts).toEqual(explicitFirst ? [c.file] : [a.file, c.file]);
			const stopped = explicitFirst || cut === "failed prune";
			expect(completed).toEqual(stopped ? [c.file] : [a.file, c.file]);
			expect(remove.mock.settledResults.map((r) => r.type)).toEqual(
				explicitFirst ? ["fulfilled"] : [stopped ? "rejected" : "fulfilled", "fulfilled"],
			);
			expect(debug).toHaveBeenCalledTimes(stopped ? 0 : 1);
			expect(error).toHaveBeenCalledTimes(stopped ? 1 : 0);
			expect((await fs.readdir(a.directory)).sort()).toEqual(
				stopped ? [a.info.filename, b.info.filename] : [b.info.filename],
			);
			for (const entry of stopped ? [a, b, update] : [b, update])
				expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
		},
	);

	it.each(["target", "peer", "peer during directory validation", "peer during membership read"])(
		"refuses a changed fallback timestamp on the %s",
		async (who) => {
			const a = await archive("scheduled", 1);
			const b = await archive("scheduled", 2);
			const update = await archive("update", 3);
			const first = path.join(a.directory, "legacy-a.json");
			const second = path.join(a.directory, "legacy-b.json");
			await fs.rename(a.file, first);
			await fs.rename(b.file, second);
			await fs.utimes(first, 100, 100);
			await fs.utimes(second, 200, 200);
			const before = await fs.stat(a.directory, { bigint: true });
			const change = vi.fn(async () => {
				if (who === "target") await fs.utimes(first, 300, 300);
				else await fs.utimes(second, 50, 50);
			});
			if (who === "peer during directory validation") {
				const stat = fs.stat;
				let pass = 0;
				vi.spyOn(fs, "stat").mockImplementation(async (file, options) => {
					if (file === update.directory && ++pass === 2) await change();
					return stat(file, options);
				});
			} else if (who === "peer during membership read") {
				afterEnumeration(a.directory, change, 3);
			} else {
				afterEnumeration(update.directory, change, 2);
			}
			const unlink = vi.spyOn(fs, "unlink");
			const debug = vi.spyOn(app.log, "debug");
			await cleanup(1);
			expect(change).toHaveBeenCalledOnce();
			expect.soft(unlink).not.toHaveBeenCalled();
			expect.soft(debug).not.toHaveBeenCalled();
			const after = await fs.stat(a.directory, { bigint: true });
			expect([after.mtimeNs, after.ctimeNs]).toEqual([before.mtimeNs, before.ctimeNs]);
			const firstSnapshot = await readArchiveSnapshot(first);
			const secondSnapshot = await readArchiveSnapshot(second);
			expect(firstSnapshot.stats.mtimeNs).toBeGreaterThan(secondSnapshot.stats.mtimeNs);
			expect(firstSnapshot.bytes).toEqual(a.bytes);
			expect(secondSnapshot.bytes).toEqual(b.bytes);
		},
	);

	it("keeps remaining archives when membership changes during the file recheck", async () => {
		const oldest = await archive("scheduled", 1);
		const retained = await archive("scheduled", 2);
		const newest = await archive("scheduled", 3);
		const parked = path.join(root, "parked");
		const change = vi.fn(() => fs.rename(newest.file, parked));
		const prune = beforePrune(1, async () => {
			const lstat = fs.lstat;
			let samples = 0;
			vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
				if (file === retained.file && options?.bigint && ++samples === 2) await change();
				return lstat(file, options);
			});
		});
		const unlink = vi.spyOn(fs, "unlink");
		const debug = vi.spyOn(app.log, "debug");

		await cleanup(2);

		expect(prune.mock.calls.map(([id]) => id)).toEqual([oldest.info.id]);
		expect(change).toHaveBeenCalledOnce();
		expect.soft(unlink).not.toHaveBeenCalled();
		expect.soft(debug).not.toHaveBeenCalled();
		expect(await fs.readFile(parked)).toEqual(newest.bytes);
		for (const entry of [oldest, retained]) {
			expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
		}
	});

	it.each(["existing", "absent", "absent with unchanged root stamps"])(
		"refuses to prune when a manual directory (%s) becomes a scheduled alias",
		async (manualState) => {
			const oldest = await archive("scheduled", 1);
			const retained = await archive("scheduled", 2);
			const backupsDirectory = path.dirname(oldest.directory);
			const manualDirectory = path.join(backupsDirectory, "manual");
			const manual = manualState === "existing" ? await archive("manual", 3) : undefined;
			const parked = path.join(root, "prior-manual");
			const rootStats = await fs.stat(backupsDirectory, { bigint: true });
			const change = afterEnumeration(
				oldest.directory,
				async () => {
					if (manual) await fs.rename(manualDirectory, parked);
					await fs.symlink(oldest.directory, manualDirectory, "junction");
					if (manualState === "absent with unchanged root stamps") {
						const stat = fs.stat;
						vi.spyOn(fs, "stat").mockImplementation(async (file, options) =>
							file === backupsDirectory && options?.bigint ? rootStats : stat(file, options),
						);
					}
				},
				3,
			);
			const unlink = vi.spyOn(fs, "unlink");
			const debug = vi.spyOn(app.log, "debug");

			await cleanup(1);

			expect(change).toHaveBeenCalledOnce();
			expect.soft(unlink).not.toHaveBeenCalled();
			expect.soft(debug).not.toHaveBeenCalled();
			for (const entry of [oldest, retained]) {
				expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
			}
			if (manual) {
				expect(await fs.readFile(path.join(parked, manual.info.filename))).toEqual(manual.bytes);
			}
		},
	);

	it("keeps file identity private and refuses a copied selection", async () => {
		const a = await archive("scheduled", 1);
		const b = await archive("scheduled", 2);
		const selection = await service.listBackups("retention");
		expect(selection).toStrictEqual([b.info, a.info]);
		expect((await app.inject("/api/backup")).json()).toEqual({ backups: [b.info, a.info] });
		const unlink = vi.spyOn(fs, "unlink");
		await expect(
			service.deleteBackup(a.info.id, {
				retentionCount: 1,
				selected: { ...selection[1]! },
			}),
		).rejects.toThrow("unavailable");
		expect(unlink).not.toHaveBeenCalled();
		for (const entry of [a, b]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
	});

	it("refuses a scheduled file with another hard link", async () => {
		const a = await archive("scheduled", 1);
		const b = await archive("scheduled", 2);
		const alias = path.join(root, "also-a");
		await fs.link(a.file, alias);
		const unlink = vi.spyOn(fs, "unlink");
		await cleanup(1);
		expect(unlink).not.toHaveBeenCalled();
		expect(await fs.readFile(alias)).toEqual(a.bytes);
		for (const entry of [a, b]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
	});

	it("preserves a different file at the selected path with unchanged rank", async () => {
		const a = await archive("scheduled", 1);
		const b = await archive("scheduled", 2);
		const c = await archive("scheduled", 3);
		const parked = path.join(root, "original");
		const replacement = payloads.get(4)!;
		await fs.utimes(a.file, 100, 100);
		const original = await fs.lstat(a.file, { bigint: true });
		const change = beforePrune(1, async () => {
			await fs.rename(a.file, parked);
			await fs.writeFile(a.file, replacement, { flag: "wx" });
			await fs.utimes(a.file, 100, 100);
		});
		const unlink = vi.spyOn(fs, "unlink");
		const debug = vi.spyOn(app.log, "debug");
		await cleanup(2);
		expect(change).toHaveBeenCalledOnce();
		expect.soft(unlink).not.toHaveBeenCalled();
		expect.soft(debug).not.toHaveBeenCalled();
		expect(await fs.readFile(parked)).toEqual(a.bytes);
		const current = await readArchiveSnapshot(a.file);
		expect(current.stats.ino).not.toBe(original.ino);
		expect([current.stats.size, current.stats.mtimeNs]).toEqual([original.size, original.mtimeNs]);
		expect(current.bytes).toEqual(replacement);
		for (const entry of [b, c]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
	});
});

it("preserves both remaining archives when the newest leaves between complete scans", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const manual = await archive("manual", 4);
	const update = await archive("update", 5);
	const parked = path.join(root, "parked");
	const remove = beforePrune(1, () => fs.rename(c.file, parked));
	const reads = vi.spyOn(fs, "readdir");
	const unlink = vi.spyOn(fs, "unlink");
	const debug = vi.spyOn(app.log, "debug");
	await cleanup(2);
	expect(reads.mock.calls.filter(([dir]) => dir === a.directory)).toHaveLength(3);
	expect(remove.mock.calls.map(([id]) => id)).toEqual([a.info.id]);
	expect(await fs.readFile(parked)).toEqual(c.bytes);
	expect.soft(unlink.mock.calls).toEqual([]);
	expect.soft(unlink.mock.settledResults).toEqual([]);
	expect.soft((await fs.readdir(a.directory)).sort()).toEqual([a.info.filename, b.info.filename]);
	expect
		.soft(debug)
		.not.toHaveBeenCalledWith(
			expect.objectContaining({ backupId: a.info.id }),
			"Deleted old backup",
		);
	for (const entry of [manual, update, b, a]) {
		expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
	}
});

it("stops when a later target becomes protected, preserving the first deletion", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const d = await archive("scheduled", 4);
	const e = await archive("scheduled", 5);
	const parked = path.join(root, "parked");
	const remove = beforePrune(2, () => fs.rename(d.file, parked));
	const unlink = vi.spyOn(fs, "unlink");
	const debug = vi.spyOn(app.log, "debug");
	await cleanup(2);
	// E and B are now protected. A is still eligible but cannot replace B.
	expect(remove.mock.calls.map(([id]) => id)).toEqual([c.info.id, b.info.id]);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(c.file);
	expect(debug).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ backupId: c.info.id }),
		"Deleted old backup",
	);
	await expect(fs.stat(c.file)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await fs.readFile(parked)).toEqual(d.bytes);
	for (const entry of [e, b, a]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it("does not substitute another eligible archive when the original target is absent", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const d = await archive("scheduled", 4);
	const parked = path.join(root, "parked");
	const remove = beforePrune(1, () => fs.rename(b.file, parked));
	const unlink = vi.spyOn(fs, "unlink");
	const debug = vi.spyOn(app.log, "debug");
	await cleanup(2);
	expect(remove.mock.calls.map(([id]) => id)).toEqual([b.info.id]);
	expect(unlink).not.toHaveBeenCalled();
	expect(debug).not.toHaveBeenCalled();
	expect(await fs.readFile(parked)).toEqual(b.bytes);
	for (const entry of [d, c, a]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it("prunes each original over-limit ID on a clean multi-file pass", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const d = await archive("scheduled", 4);
	const e = await archive("scheduled", 5);
	const reads = vi.spyOn(fs, "readdir");
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(2);
	expect(reads.mock.calls.filter(([dir]) => dir === a.directory)).toHaveLength(7);
	expect(unlink.mock.calls).toEqual([[c.file], [b.file], [a.file]]);
	expect((await fs.readdir(a.directory)).sort()).toEqual([d.info.filename, e.info.filename]);
	for (const entry of [d, e]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it("stops after an unlink error and does not log a deletion", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const unlink = vi
		.spyOn(fs, "unlink")
		.mockRejectedValueOnce(new Error("synthetic unlink failure"));
	const debug = vi.spyOn(app.log, "debug");
	await cleanup(1);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(b.file);
	expect(debug).not.toHaveBeenCalled();
	for (const entry of [a, b, c]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it.each([1, 2])("refuses ambiguous identities on scan %i", async (pass) => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const io: { readdir(dir: string): Promise<string[]> } = fs;
	const readdir = fs.readdir;
	let scans = 0;
	vi.spyOn(io, "readdir").mockImplementation(async (dir) => {
		const names = await readdir(dir);
		if (dir === a.directory && ++scans === pass) names.push(b.info.filename);
		return names;
	});
	const remove = vi.spyOn(BackupService.prototype, "deleteBackup");
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(1);
	expect(scans).toBe(pass);
	expect(remove).toHaveBeenCalledTimes(pass - 1);
	expect(unlink).not.toHaveBeenCalled();
	for (const entry of [a, b, c]) expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it.each([false, true])(
	"uses current stable tie order when enumeration reverses: %s",
	async (reverse) => {
		const a = await archive("scheduled", 1);
		const second = path.join(a.directory, `other-${a.info.filename}`);
		const bytes = payloads.get(2)!;
		await fs.writeFile(second, bytes, { flag: "wx" });
		const io: { readdir(dir: string): Promise<string[]> } = fs;
		const readdir = fs.readdir;
		let scans = 0;
		vi.spyOn(io, "readdir").mockImplementation(async (dir) => {
			const names = (await readdir(dir)).sort();
			if (dir === a.directory && ++scans === 2 && reverse) names.reverse();
			return names;
		});
		const unlink = vi.spyOn(fs, "unlink");
		await cleanup(1);
		expect(scans).toBe(3);
		expect(await fs.readFile(a.file)).toEqual(a.bytes);
		if (reverse) {
			expect(unlink).not.toHaveBeenCalled();
			expect(await fs.readFile(second)).toEqual(bytes);
		} else {
			expect(unlink).toHaveBeenCalledExactlyOnceWith(second);
			await expect(fs.stat(second)).rejects.toMatchObject({ code: "ENOENT" });
		}
	},
);

it.each([100, 101])("honors a persisted keep count of %i", async (retentionCount) => {
	const oldest = await archive("scheduled", 1);
	const bytes = payloads.get(2)!;
	const kept = Array.from({ length: retentionCount }, (_, i) => {
		const timestamp = new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString();
		return `arr-dashboard-backup-${timestamp.replace(/[:.]/g, "-")}.json`;
	});
	for (const name of kept) {
		await fs.writeFile(path.join(oldest.directory, name), bytes, { flag: "wx" });
	}
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(retentionCount);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(oldest.file);
	expect((await fs.readdir(oldest.directory)).sort()).toEqual(kept);
	for (const name of kept) {
		expect(await fs.readFile(path.join(oldest.directory, name))).toEqual(bytes);
	}
});

it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
	"rejects invalid keep count %s at selection and execution",
	async (retentionCount) => {
		const a = await archive("scheduled", 1);
		await archive("scheduled", 2);
		const remove = vi.spyOn(BackupService.prototype, "deleteBackup");
		const unlink = vi.spyOn(fs, "unlink");
		await cleanup(retentionCount);
		expect(remove).not.toHaveBeenCalled();
		await expect(
			service.deleteBackup(a.info.id, { retentionCount, selected: a.info }),
		).rejects.toThrow("Invalid scheduled backup retention count");
		expect(unlink).not.toHaveBeenCalled();
		expect(await fs.readFile(a.file)).toEqual(a.bytes);
	},
);

it("restricts pruning to scheduled excess while explicit DELETE can remove a retained ID", async () => {
	const manual = await archive("manual", 1);
	const update = await archive("update", 2);
	const oldest = await archive("scheduled", 3);
	const kept = await archive("scheduled", 4);
	const unlink = vi.spyOn(fs, "unlink");
	for (const entry of [manual, update, kept]) {
		await expect(
			service.deleteBackup(entry.info.id, { retentionCount: 1, selected: entry.info }),
		).rejects.toThrow("no longer eligible");
	}
	expect(unlink).not.toHaveBeenCalled();
	const response = await app.inject({ method: "DELETE", url: `/api/backup/${kept.info.id}` });
	expect(response.statusCode).toBe(200);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(kept.file);
	await expect(fs.stat(kept.file)).rejects.toMatchObject({ code: "ENOENT" });
	for (const entry of [manual, update, oldest])
		expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
});

it.each(["lost", "replaced"] as const)(
	"refuses a %s parent even if the requested name reappears",
	async (state) => {
		const b = await archive("manual", 2);
		const c = await archive("manual", 3);
		const changed = afterEnumeration(b.directory, async () => {
			await fs.rename(b.directory, path.join(root, "original"));
			if (state === "replaced") {
				await fs.mkdir(b.directory);
				await fs.writeFile(c.file, "different bytes", { flag: "wx" });
			}
		});
		const response = await download(c.info);
		expect(changed).toHaveBeenCalledOnce();
		expect(response.statusCode).toBe(500);
		expect(response.body).not.toContain(path.basename(root));
		expect(response.body).not.toContain("different bytes");
		expect(await fs.readFile(path.join(root, "original", c.info.filename))).toEqual(c.bytes);
	},
);

it.each(["EACCES", "EIO"])("withholds partial results and refuses mutation on %s", async (code) => {
	const a = await archive("scheduled", 1);
	await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const unlink = vi.spyOn(fs, "unlink");
	const lstat = fs.lstat;
	const failure = Object.assign(new Error(`Cannot stat ${c.file}`), { code });
	const fault = vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
		if (file === c.file) throw failure;
		return lstat(file, options);
	});

	const list = await app.inject("/api/backup");
	expect(fault).toHaveBeenCalledWith(c.file);
	expect(list.statusCode).toBe(500);
	expect(list.body).not.toContain(c.info.filename);
	expect((await download(a.info)).statusCode).toBe(500);
	await cleanup(1);
	await expect(service.deleteBackup(a.info.id)).rejects.toThrow("unavailable");
	expect(unlink).not.toHaveBeenCalled();
	expect(await fs.readFile(a.file)).toEqual(a.bytes);
});

it.each([1, 3])(
	"refuses DELETE for day %i on a partial scan, even with an earlier match",
	async (day) => {
		const a = await archive("manual", 1);
		const b = await archive("manual", 2);
		const c = await archive("manual", 3);
		const target = day === 1 ? a : c;
		const changed = vanish(b);
		const unlink = vi.spyOn(fs, "unlink");
		const response = await app.inject({ method: "DELETE", url: `/api/backup/${target.info.id}` });
		expect(changed).toHaveBeenCalledOnce();
		expect(response.statusCode).toBe(500);
		expect(unlink).not.toHaveBeenCalled();
		expect(await fs.readFile(a.file)).toEqual(a.bytes);
		expect(await fs.readFile(c.file)).toEqual(c.bytes);
	},
);

it("deletes only the requested archive on a clean scan and reports a missing ID on repeat", async () => {
	const a = await archive("manual", 1);
	const b = await archive("manual", 2);
	const unlink = vi.spyOn(fs, "unlink");
	const request = { method: "DELETE", url: `/api/backup/${a.info.id}` } as const;
	expect((await app.inject(request)).statusCode).toBe(200);
	expect((await app.inject(request)).statusCode).toBe(404);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(a.file);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
});

it("does not unlink a same-name substitute in a replaced parent", async () => {
	const a = await archive("manual", 1);
	const unlink = vi.spyOn(fs, "unlink");
	const changed = afterEnumeration(a.directory, async () => {
		await fs.rename(a.directory, path.join(root, "original"));
		await fs.mkdir(a.directory);
		await fs.writeFile(a.file, "replacement", { flag: "wx" });
	});
	await expect(service.deleteBackup(a.info.id)).rejects.toThrow("unavailable");
	expect(changed).toHaveBeenCalledOnce();
	expect(unlink).not.toHaveBeenCalled();
	expect(await fs.readFile(a.file, "utf8")).toBe("replacement");
	expect(await fs.readFile(path.join(root, "original", a.info.filename))).toEqual(a.bytes);
});

it("does not treat a missing directory after discovery as an optional absent type", async () => {
	const a = await archive("manual", 1);
	const io: { readdir(dir: string): Promise<string[]> } = fs;
	const readdir = fs.readdir;
	const fault = vi.spyOn(io, "readdir").mockImplementation(async (dir) => {
		if (dir === a.directory) await fs.rename(dir, path.join(root, "original"));
		return readdir(dir);
	});
	await expect(service.listBackups()).rejects.toThrow("unavailable");
	expect(fault).toHaveBeenCalledWith(a.directory);
});

it("does not select from an incomplete scheduled list even with an over-limit prefix", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const changed = vanish(c);
	const remove = vi.spyOn(BackupService.prototype, "deleteBackup");
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(1);
	expect(changed).toHaveBeenCalledOnce();
	expect(remove).not.toHaveBeenCalled();
	expect(unlink).not.toHaveBeenCalled();
	expect(await fs.readFile(a.file)).toEqual(a.bytes);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
});

it("stops the batch when a previously selected archive has an incomplete fresh lookup", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const d = await archive("scheduled", 4);
	const changed = vanish(c, 2);
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(2);
	expect(changed).toHaveBeenCalledOnce();
	expect(unlink).not.toHaveBeenCalled();
	expect(await fs.readFile(a.file)).toEqual(a.bytes);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
	expect(await fs.readFile(d.file)).toEqual(d.bytes);
});

it("stops after an incomplete later lookup and selects afresh on a subsequent cleanup", async () => {
	const a = await archive("scheduled", 1);
	const b = await archive("scheduled", 2);
	const c = await archive("scheduled", 3);
	const d = await archive("scheduled", 4);
	const e = await archive("scheduled", 5);
	// Selection and the first prune take three reads, including its final membership check.
	const changed = vanish(d, 4);
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(2);
	expect(changed).toHaveBeenCalledOnce();
	expect(unlink).toHaveBeenCalledExactlyOnceWith(c.file);
	expect(await fs.readFile(a.file)).toEqual(a.bytes);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
	await cleanup(2);
	expect(unlink.mock.calls).toEqual([[c.file], [a.file]]);
	expect(await fs.readFile(b.file)).toEqual(b.bytes);
	expect(await fs.readFile(e.file)).toEqual(e.bytes);
});

it("prunes only the oldest scheduled archive on a complete scan", async () => {
	const manual = await archive("manual", 1);
	const update = await archive("update", 2);
	const oldest = await archive("scheduled", 3);
	const kept = await archive("scheduled", 4);
	const newest = await archive("scheduled", 5);
	const unlink = vi.spyOn(fs, "unlink");
	await cleanup(2);
	expect(unlink).toHaveBeenCalledExactlyOnceWith(oldest.file);
	await expect(fs.stat(oldest.file)).rejects.toMatchObject({ code: "ENOENT" });
	for (const entry of [manual, update, kept, newest]) {
		expect(await fs.readFile(entry.file)).toEqual(entry.bytes);
	}
});
