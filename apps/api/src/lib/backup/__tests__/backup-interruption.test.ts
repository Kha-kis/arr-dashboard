import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ListBackupsResponse } from "@arr/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupRoutes } from "../../../routes/backup.js";
import type { PrismaClient } from "../../prisma.js";
import { decryptBackupData, encryptBackupData } from "../backup-crypto.js";
import { generateBackupId } from "../backup-file-utils.js";
import { BackupScheduler } from "../backup-scheduler.js";
import { BackupService, scheduledRetentionPlan } from "../backup-service.js";

const { exportDatabase } = vi.hoisted(() => ({ exportDatabase: vi.fn() }));
vi.mock("../backup-database.js", () => ({ exportDatabase }));

const FIRST = Date.parse("2026-12-17T16:22:00Z");
const WEEK = 7 * 24 * 60 * 60 * 1000;
const OLD = "synthetic-week-one";
const NEW = "synthetic-week-two";
let root: string;
let secrets: string;
let dir: string;
let app: FastifyInstance;
let prisma: PrismaClient;
let service: BackupService;
let due: Date;
const update = vi.fn();
const notify = vi.fn();

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "scheduled-interruption-"));
	secrets = path.join(root, "secrets.json");
	dir = path.join(root, "backups", "scheduled");
	await fs.writeFile(
		secrets,
		JSON.stringify({
			encryptionKey: "a".repeat(64),
			sessionCookieSecret: "synthetic-session-secret",
		}),
		{ mode: 0o600 },
	);
	vi.setSystemTime(FIRST);
	vi.stubEnv("BACKUP_PASSWORD", OLD);
	due = new Date(FIRST);
	const current = () => ({
		id: 1,
		enabled: true,
		intervalType: "WEEKLY",
		intervalValue: 1,
		retentionCount: 2,
		nextRunAt: due,
	});
	exportDatabase.mockReset().mockImplementation(async () => ({
		users: [{ id: Date.now() < FIRST + WEEK ? "one" : "two" }],
		backupSettings: [current()],
	}));
	update.mockReset().mockImplementation(async ({ data }) => {
		due = data.nextRunAt;
	});
	notify.mockReset().mockResolvedValue(undefined);
	prisma = {
		backupSettings: { findUnique: async () => current(), update },
	} as unknown as PrismaClient;
	service = new BackupService(prisma, secrets);
	app = Fastify();
	app.decorate("prisma", prisma);
	app.decorate("config", {
		DATABASE_URL: `file:${path.join(root, "unused.db")}`,
	} as FastifyInstance["config"]);
	app.decorate("secretsSynchronized", true);
	await app.register(registerBackupRoutes, { prefix: "/api/backup" });
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	await app.close();
	await fs.rm(root, { recursive: true, force: true });
});

// A new scheduler and service each time. Only the files and simulated settings survive.
async function tick(at: number) {
	vi.setSystemTime(at);
	const scheduler = new BackupScheduler(prisma, app.log, secrets, notify);
	await (scheduler as unknown as { checkAndRunBackup(): Promise<void> }).checkAndRunBackup();
}

async function inventory() {
	const response = await app.inject("/api/backup");
	expect(response.statusCode).toBe(200);
	return response.json<ListBackupsResponse>().backups;
}

function download(file: string) {
	return app.inject(`/api/backup/${generateBackupId(file)}/download`);
}

describe("interrupted scheduled publication", () => {
	it.each([
		"before writing",
		"partial write",
		"short success",
		"lost write reply",
		"published",
		"schedule saved",
	] as const)("keeps both weeks after an interruption at %s", async (cut) => {
		await tick(FIRST);
		expect(due.getTime()).toBe(FIRST + WEEK);
		const [first] = await inventory();
		const oldBytes = await fs.readFile(path.join(dir, first!.filename));
		vi.stubEnv("BACKUP_PASSWORD", NEW);
		notify.mockClear();
		let fragment: string | undefined;
		const writeFile = fs.writeFile;
		const writes = vi.spyOn(fs, "writeFile");
		if (cut === "before writing") writes.mockRejectedValueOnce(new Error("interrupted"));
		if (cut === "partial write" || cut === "short success")
			writes.mockImplementationOnce(async (file, data, opts) => {
				const partial = (await fs.readdir(dir)).find((name) => name !== first!.filename);
				fragment = path.join(dir, partial!);
				await writeFile(file, String(data).slice(0, 64), opts);
				if (cut === "partial write") throw new Error("stopped after 64 bytes");
			});
		if (cut === "lost write reply")
			writes.mockImplementationOnce(async (file, data, opts) => {
				await writeFile(file, data, opts);
				throw new Error("lost after successful write");
			});
		if (cut === "published") update.mockRejectedValueOnce(new Error("lost before settings update"));
		if (cut === "schedule saved")
			update.mockImplementationOnce(async ({ data }) => {
				due = data.nextRunAt;
				throw new Error("lost settings reply");
			});
		await tick(FIRST + WEEK);
		const published = cut === "lost write reply" || cut === "published" || cut === "schedule saved";
		expect(due.getTime()).toBe(FIRST + (cut === "schedule saved" ? 2 : 1) * WEEK);
		const afterCut = await inventory();
		expect.soft(afterCut).toHaveLength(published ? 2 : 1);
		if (fragment) {
			expect.soft((await download(fragment)).statusCode).toBe(404);
			expect.soft(await service.listBackups("retention")).toEqual([first]);
		}
		writes.mockClear();
		exportDatabase.mockClear();
		if (published) vi.stubEnv("BACKUP_PASSWORD", "changed-after-publication");
		await tick(FIRST + WEEK + 60_000);
		const retried = await inventory();
		await tick(FIRST + WEEK + 120_000);
		expect.soft(await inventory()).toEqual(retried);
		expect.soft(writes).toHaveBeenCalledTimes(published ? 0 : 1);
		expect
			.soft(notify.mock.calls.filter(([event]) => event.eventType === "BACKUP_COMPLETED"))
			.toHaveLength(cut === "schedule saved" ? 0 : 1);
		expect(exportDatabase).toHaveBeenCalledTimes(published ? 0 : 1);
		const secondTime = FIRST + WEEK + (published ? 0 : 60_000);
		expect(update.mock.lastCall?.[0]).toMatchObject({
			where: { id: 1, nextRunAt: new Date(FIRST + WEEK), enabled: true },
			data: { lastRunAt: new Date(secondTime), nextRunAt: new Date(secondTime + WEEK) },
		});
		expect(due.getTime()).toBe(secondTime + WEEK);
		expect(retried).toHaveLength(2);
		expect(retried[1]).toEqual(first);
		if (published) expect(retried).toEqual(afterCut);
		if (fragment) {
			expect((await fs.stat(fragment)).size).toBe(64);
			expect((await download(fragment)).statusCode).toBe(404);
			expect(await service.getBackupById(generateBackupId(fragment))).toBeNull();
		}
		expect(await fs.readFile(path.join(dir, first!.filename))).toEqual(oldBytes);
		for (const [index, password, account] of [
			[1, OLD, "one"],
			[0, NEW, "two"],
		] as const) {
			const backup = retried[index]!;
			const response = await download(path.join(dir, backup.filename));
			expect(response.statusCode).toBe(200);
			expect(JSON.parse(await decryptBackupData(response.json(), password))).toMatchObject({
				timestamp: backup.timestamp,
				data: { users: [{ id: account }] },
			});
		}
	});
});

it.each(["manual", "scheduled", "update"])(
	"never lists or streams a legacy %s fragment",
	async (type) => {
		const target = path.join(root, "backups", type);
		await fs.mkdir(target, { recursive: true });
		const valid = await encryptBackupData("old archive", OLD);
		const intact = path.join(target, "valid.json");
		await fs.writeFile(intact, JSON.stringify(valid));
		vi.stubEnv("BACKUP_PASSWORD", NEW);
		const [before] = await inventory();
		for (const [name, contents] of Object.entries({
			torn: JSON.stringify(valid).slice(0, 64),
			empty: "",
			incomplete: "{}",
			missingTag: JSON.stringify({ ...valid, tag: undefined }),
			shortTag: JSON.stringify({ ...valid, tag: "AAAA" }),
			badCipher: JSON.stringify({ ...valid, cipherText: "not base64!" }),
		})) {
			const file = path.join(target, `${name}.json`);
			await fs.writeFile(file, contents);
			expect.soft((await download(file)).statusCode).toBe(404);
		}
		expect(await inventory()).toEqual([before]);
		expect(await service.listBackups("retention")).toEqual([before]);
		expect((await download(intact)).rawPayload).toEqual(Buffer.from(JSON.stringify(valid)));
	},
);

it("does not adopt a legacy neighbor at the same timestamp or a prior occurrence", async () => {
	await fs.mkdir(dir, { recursive: true });
	const legacy = path.join(dir, "arr-dashboard-backup-2026-12-17T16-22-00-000Z.json");
	const valid = JSON.stringify(await encryptBackupData("unrelated", OLD));
	await fs.writeFile(legacy, valid);
	await tick(FIRST);
	expect(exportDatabase).toHaveBeenCalledOnce();
	expect(await inventory()).toHaveLength(2);
	expect(await fs.readFile(legacy, "utf8")).toEqual(valid);
	await tick(FIRST + WEEK);
	expect(exportDatabase).toHaveBeenCalledTimes(2);
	expect(await inventory()).toHaveLength(2);
});

it("counts only complete weeks when the next real scheduled prune is due", async () => {
	await tick(FIRST);
	await tick(FIRST + WEEK);
	const [second, first] = await inventory();
	const fragment = path.join(dir, "arr-dashboard-backup-2026-12-25T00-00-00-000Z.json");
	const partial = (await fs.readFile(path.join(dir, second!.filename))).subarray(0, 64);
	await fs.writeFile(fragment, partial);
	await tick(FIRST + 2 * WEEK);
	const rows = await inventory();
	expect(rows.map((row) => row.timestamp)).toEqual([
		new Date(FIRST + 2 * WEEK).toISOString(),
		second!.timestamp,
	]);
	expect(await fs.readFile(fragment)).toEqual(partial);
	expect(await fs.readdir(dir)).toHaveLength(3);
	await expect(fs.stat(path.join(dir, first!.filename))).rejects.toMatchObject({ code: "ENOENT" });
	expect((await download(fragment)).statusCode).toBe(404);
});

it("holds ambiguous publication evidence and never acknowledges by the due time alone", async () => {
	update.mockRejectedValueOnce(new Error("interrupted"));
	await tick(FIRST);
	const [published] = await inventory();
	const name = published!.filename;
	const altered = `${name.slice(0, -6) + (name.at(-6) === "A" ? "B" : "A")}.json`;
	await fs.rename(path.join(dir, name), path.join(dir, altered));
	await tick(FIRST + 60_000);
	expect(update).toHaveBeenCalledTimes(1);
	expect(due.getTime()).toBe(FIRST);
	expect(exportDatabase).toHaveBeenCalledOnce();
	expect(await fs.readdir(dir)).toEqual([altered]);
});

it("rejects a different, well-formed envelope substituted for a scheduled write", async () => {
	update.mockRejectedValueOnce(new Error("interrupted"));
	await tick(FIRST);
	const [published] = await inventory();
	const file = path.join(dir, published!.filename);
	await fs.writeFile(file, JSON.stringify(await encryptBackupData("different", OLD)));
	expect(await inventory()).toEqual([]);
	expect(await service.listBackups("retention")).toEqual([]);
	expect((await download(file)).statusCode).toBe(404);
	await tick(FIRST + 60_000);
	await tick(FIRST + 120_000);
	expect(exportDatabase).toHaveBeenCalledTimes(2);
	expect(await inventory()).toHaveLength(1);
	expect((await download(file)).statusCode).toBe(404);
});

it("does not serve bytes from a path replaced after download validation", async () => {
	await tick(FIRST);
	const [row] = await inventory();
	const file = path.join(dir, row!.filename);
	const bytes = await fs.readFile(file);
	const stat = fs.stat;
	const replace = vi.fn(async () => fs.writeFile(file, bytes.subarray(0, 64)));
	vi.spyOn(fs, "stat").mockImplementation(async (target, opts) => {
		if (target === dir && !replace.mock.calls.length) await replace();
		return stat(target, opts);
	});
	const result = await download(file);
	expect(replace).toHaveBeenCalledOnce();
	expect(result.statusCode).toBe(200);
	expect(result.rawPayload).toEqual(bytes);
	expect((await download(file)).statusCode).toBe(404);
});

it("stops cleanup on unreadable data instead of treating it as a stable fragment", async () => {
	await tick(FIRST);
	await tick(FIRST + WEEK);
	const original = await inventory();
	const oldest = path.join(dir, original[1]!.filename);
	const open = fs.open;
	const fault = vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
		if (file === oldest) throw Object.assign(new Error(`private ${file}`), { code: "EIO" });
		return open(file, ...args);
	});
	await tick(FIRST + WEEK * 2);
	await expect(service.listBackups("retention")).rejects.toThrow("Backup storage is unavailable");
	const result = await download(oldest);
	expect(result.statusCode).toBe(500);
	expect(result.body).not.toContain(oldest);
	fault.mockRestore();
	expect(await inventory()).toHaveLength(3);
});

it.each([0, 1, 2])("inspects a multi-block legacy envelope, padding case %i", async (extra) => {
	await fs.mkdir(dir, { recursive: true });
	const envelope = await encryptBackupData("x".repeat(300_000 + extra), OLD);
	const contents = JSON.stringify(envelope, null, 2);
	const file = path.join(dir, "older.json");
	await fs.writeFile(file, contents);
	expect((await download(file)).rawPayload).toEqual(Buffer.from(contents));
	for (const damaged of [
		contents.slice(0, -1),
		`${contents.slice(0, 120_000)}!${contents.slice(120_001)}`,
	]) {
		await fs.writeFile(file, damaged);
		expect(await inventory()).toHaveLength(0);
		expect((await download(file)).statusCode).toBe(404);
	}
});

it("does not acknowledge a publication truncated before cleanup", async () => {
	await tick(FIRST);
	const [first] = await inventory();
	const publish = BackupService.prototype.createBackup;
	vi.spyOn(BackupService.prototype, "createBackup").mockImplementationOnce(async function (
		this: BackupService,
		...args
	) {
		const output = await publish.apply(this, args);
		await fs.truncate(path.join(dir, output.filename), 64);
		return output;
	});
	await tick(FIRST + WEEK);
	expect(await inventory()).toEqual([first]);
	expect(due.getTime()).toBe(FIRST + WEEK);
	expect(notify.mock.lastCall?.[0].eventType).toBe("BACKUP_FAILED");
	await tick(FIRST + WEEK + 60_000);
	expect(await inventory()).toHaveLength(2);
});

it("checks an initially negative directory read before publishing", async () => {
	await tick(FIRST);
	update.mockRejectedValueOnce(new Error("not recorded"));
	await tick(FIRST + WEEK);
	const original = await inventory();
	const readdir = fs.readdir;
	const io: { readdir(file: string): Promise<string[]> } = fs;
	let hide = true;
	vi.spyOn(io, "readdir").mockImplementation(async (target) => {
		if (target === dir && hide) {
			hide = false;
			return [];
		}
		return readdir(target);
	});
	await tick(FIRST + WEEK + 60_000);
	expect(hide).toBe(false);
	expect(await inventory()).toEqual(original);
	await tick(FIRST + WEEK + 120_000);
	expect(await inventory()).toEqual(original);
	expect(due.getTime()).toBe(FIRST + 2 * WEEK);
});

it("holds after one incomplete retry rather than accumulating a new fragment every tick", async () => {
	const write = fs.writeFile;
	const writes = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, opts) => {
		await write(file, String(data).slice(0, 64), opts);
		throw new Error("interrupted");
	});
	for (let i = 0; i < 4; i++) await tick(FIRST + i * 60_000);
	expect(writes).toHaveBeenCalledTimes(2);
	expect(update).not.toHaveBeenCalled();
	expect(await inventory()).toEqual([]);
	expect(notify.mock.lastCall?.[0].eventType).toBe("BACKUP_FAILED");
});

it("avoids unrelated file reads on download and matching a torn occurrence, while pruning remains strict", async () => {
	await tick(FIRST);
	const [old] = await inventory();
	const other = await service.createBackup("test", "manual");
	const file = path.join(root, "backups", "manual", other.filename);
	const write = fs.writeFile;
	vi.spyOn(fs, "writeFile").mockImplementationOnce(async (p, data, opts) => {
		await write(p, String(data).slice(0, 64), opts);
		throw new Error("interrupted");
	});
	await tick(FIRST + WEEK);
	const open = fs.open;
	const fault = vi.spyOn(fs, "open").mockImplementation(async (p, ...args) => {
		if (p === file) throw Object.assign(new Error("IO fault"), { code: "EIO" });
		return open(p, ...args);
	});
	const response = await download(path.join(dir, old!.filename));
	expect.soft(response.statusCode).toBe(200);
	if (response.statusCode === 200)
		expect(response.rawPayload).toEqual(await fs.readFile(path.join(dir, old!.filename)));
	await tick(FIRST + WEEK + 60_000);
	await expect(service.listBackups("retention")).rejects.toThrow("unavailable");
	fault.mockRestore();
	expect(due.getTime()).toBe(FIRST + 2 * WEEK + 60_000);
	expect(await inventory()).toHaveLength(3);
});

it("keeps a denied recovery due without disclosing its path or receipt to subscribers", async () => {
	update.mockRejectedValueOnce(new Error("settings interrupted"));
	await tick(FIRST);
	const [archive] = await inventory();
	const target = path.join(dir, archive!.filename);
	const open = fs.open;
	const denied = vi.fn();
	vi.spyOn(fs, "open").mockImplementation(async (file, ...args) => {
		if (file === target) {
			denied();
			throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), {
				code: "EACCES",
			});
		}
		return open(file, ...args);
	});
	notify.mockClear();
	await tick(FIRST + 60_000);
	expect(denied).toHaveBeenCalledOnce();
	expect(due.getTime()).toBe(FIRST);
	expect(exportDatabase).toHaveBeenCalledOnce();
	expect(update).toHaveBeenCalledOnce();
	expect(notify).toHaveBeenCalledOnce();
	const [payload] = notify.mock.calls[0]!;
	expect(payload.eventType).toBe("BACKUP_FAILED");
	expect(JSON.stringify(payload)).not.toContain(archive!.filename);
	expect(payload.body).toContain("server logs");
});

it("does not advance or prune when a fully written occurrence cannot be synced on recovery", async () => {
	await tick(FIRST);
	await tick(FIRST + WEEK);
	const original = await inventory();
	const write = fs.writeFile;
	vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, data, opts) => {
		await write(file, data, opts);
		throw Object.assign(new Error("failed flush"), { code: "EIO" });
	});
	await tick(FIRST + 2 * WEEK);
	const probe = await fs.open(secrets, "r");
	const prototype = Object.getPrototypeOf(probe) as fs.FileHandle;
	await probe.close();
	const failed = vi
		.spyOn(prototype, "sync")
		.mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
	await tick(FIRST + 2 * WEEK + 60_000);
	expect.soft(failed).toHaveBeenCalledOnce();
	failed.mockRestore();
	expect.soft(due.getTime()).toBe(FIRST + 2 * WEEK);
	expect.soft((await inventory()).slice(1)).toEqual(original);
	await tick(FIRST + 2 * WEEK + 120_000);
	expect(await inventory()).toHaveLength(2);
	expect(exportDatabase).toHaveBeenCalledTimes(3);
	expect(due.getTime()).toBe(FIRST + 3 * WEEK);
});

it("rejects a payload over the actual Restore byte limit before creating a file", async () => {
	const byteLength = Buffer.byteLength;
	const full = vi
		.spyOn(Buffer, "byteLength")
		.mockImplementation((input, encoding) =>
			typeof input === "string" && input.includes('"appVersion":"spill"')
				? 200 * 1024 * 1024 + 1
				: byteLength(input, encoding),
		);
	const writes = vi.spyOn(fs, "writeFile");
	await expect(service.createBackup("spill", "scheduled", { scheduledFor: due })).rejects.toThrow(
		/size|limit/i,
	);
	expect(writes).not.toHaveBeenCalled();
	full.mockRestore();
});

it("accepts only a durable publication before acknowledging a due backup", async () => {
	const probe = await fs.open(secrets, "r");
	const prototype = Object.getPrototypeOf(probe) as fs.FileHandle;
	await probe.close();
	const sync = prototype.sync;
	const barrier = vi.spyOn(prototype, "sync").mockImplementation(async function (
		this: fs.FileHandle,
	) {
		if ((await this.stat()).isDirectory()) throw new Error("directory sync failed");
		await sync.call(this);
	});
	await tick(FIRST);
	expect(barrier).toHaveBeenCalled();
	barrier.mockRestore();
	if (process.platform !== "win32") {
		expect(update).not.toHaveBeenCalled();
		expect(notify.mock.lastCall?.[0].eventType).toBe("BACKUP_FAILED");
	}
	await tick(FIRST + 60_000);
	expect(update).toHaveBeenCalledOnce();
	expect(exportDatabase).toHaveBeenCalledOnce();
	expect(await inventory()).toHaveLength(1);
	expect(due.getTime()).toBe(FIRST + WEEK);
});

it("withdraws a growing neighbor from reads, and refuses to prune on the same change", async () => {
	await tick(FIRST);
	await tick(FIRST + WEEK);
	const [current, older] = await inventory();
	const file = path.join(dir, current!.filename);
	const bytes = await fs.readFile(file);
	const open = fs.open;
	vi.spyOn(fs, "open").mockImplementation(async (p, ...args) => {
		const handle = await open(p, ...args);
		if (p === file) await fs.truncate(file, 64);
		return handle;
	});
	expect(await inventory()).toEqual([older]);
	await fs.writeFile(file, bytes);
	await expect(service.listBackups("retention")).rejects.toThrow("unavailable");
	expect((await download(path.join(dir, older!.filename))).statusCode).toBe(200);
});

it("blocks pruning when two complete files claim one scheduled occurrence", async () => {
	await tick(FIRST);
	await tick(FIRST + WEEK);
	const [current] = await inventory();
	const file = path.join(dir, current!.filename);
	await fs.copyFile(file, path.join(dir, current!.filename.replace("16-22-00", "16-22-01")));
	const entries = await service.listBackups("retention");
	expect(entries).toHaveLength(3);
	expect(() => scheduledRetentionPlan(entries, 2)).toThrow("unavailable");
	await tick(FIRST + 2 * WEEK);
	expect(await fs.readdir(dir)).toHaveLength(4);
});

it("sets private writable permissions on the exclusive file before writing any scheduled bytes", async () => {
	const open = fs.open;
	const order: string[] = [];
	vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
		const exclusive = flags === "wx" && path.dirname(String(file)) === dir;
		// Simulate an owner-write-masking umask on just this descriptor.
		const handle = await open(
			file,
			flags,
			exclusive && process.platform !== "win32" ? 0o400 : mode,
		);
		if (exclusive) {
			order.push("open");
			const chmod = handle.chmod.bind(handle);
			vi.spyOn(handle, "chmod").mockImplementation(async (value) => {
				expect(value).toBe(0o600);
				await chmod(value);
				order.push("chmod");
			});
		}
		return handle;
	});
	const write = fs.writeFile;
	vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, opts) => {
		if (typeof file === "object" && "fd" in file) {
			expect((await file.stat()).size).toBe(0);
			if (process.platform !== "win32") expect((await file.stat()).mode & 0o777).toBe(0o600);
			order.push("write");
		}
		await write(file, data, opts);
	});
	await tick(FIRST);
	expect(order).toEqual(["open", "chmod", "write"]);
	expect(await inventory()).toHaveLength(1);
	expect(due.getTime()).toBe(FIRST + WEEK);
});
