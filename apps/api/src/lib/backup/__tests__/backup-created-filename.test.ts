import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BackupFileInfo, ListBackupsResponse } from "@arr/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupRoutes } from "../../../routes/backup.js";
import type { PrismaClient } from "../../prisma.js";
import { decryptBackupData } from "../backup-crypto.js";
import { BackupService } from "../backup-service.js";

const { exportDatabase } = vi.hoisted(() => ({ exportDatabase: vi.fn() }));
vi.mock("../backup-database.js", () => ({ exportDatabase }));

const TIMESTAMP = "2026-01-02T03:04:05.678Z";
const FILE_NAME = "arr-dashboard-backup-2026-01-02T03-04-05-678Z.json";
const PASSWORD = "synthetic-backup-test-password";
const FIRST = { users: [{ id: "first" }] };
const SECOND = { users: [{ id: "second", username: "another synthetic account" }] };

describe("manual backup creation identity", () => {
	let directory: string | undefined;
	let app: FastifyInstance | undefined;
	let service: BackupService;
	let manualDir: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "backup-created-filename-"));
	});

	async function setup(directoryName = "arrdata") {
		if (!directory) throw new Error("Missing synthetic temporary directory");
		const dataDir = path.join(directory, directoryName);
		await fs.mkdir(dataDir);
		const secretsPath = path.join(dataDir, "secrets.json");
		manualDir = path.join(dataDir, "backups", "manual");
		await fs.writeFile(
			secretsPath,
			JSON.stringify({
				encryptionKey: "a".repeat(64),
				sessionCookieSecret: "synthetic-session-secret",
			}),
			{ mode: 0o600 },
		);
		exportDatabase.mockReset().mockResolvedValue(FIRST);
		vi.stubEnv("BACKUP_PASSWORD", PASSWORD);
		vi.setSystemTime(new Date(TIMESTAMP));

		// The export boundary is mocked. No database file or connection is needed.
		const prisma = {
			backupSettings: { findFirst: vi.fn().mockResolvedValue(null) },
		} as unknown as PrismaClient;
		service = new BackupService(prisma, secretsPath);
		app = Fastify();
		app.decorate("prisma", prisma);
		app.decorate("config", {
			DATABASE_URL: `file:${path.join(dataDir, "unused.db")}`,
		} as FastifyInstance["config"]);
		app.decorate("secretsSynchronized", true);
		await app.register(registerBackupRoutes, { prefix: "/api/backup" });
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.useRealTimers();
		try {
			await app?.close();
		} finally {
			app = undefined;
			if (directory) await fs.rm(directory, { recursive: true, force: true });
			directory = undefined;
		}
	});

	function server() {
		if (!app) throw new Error("Missing synthetic backup application");
		return app;
	}

	function requestCreate() {
		return server().inject({
			method: "POST",
			url: "/api/backup/create",
			payload: {},
		});
	}

	async function create() {
		const response = await requestCreate();
		expect(response.statusCode).toBe(200);
		return response.json<BackupFileInfo>();
	}

	async function checkSavedArchive(created: BackupFileInfo, data: typeof FIRST) {
		const list = await server().inject({ method: "GET", url: "/api/backup" });
		expect(list.statusCode).toBe(200);
		const listed = list.json<ListBackupsResponse>().backups.find(({ id }) => id === created.id);
		if (!listed) throw new Error("New archive ID is missing from the list");

		const saved = await fs.readFile(path.join(manualDir, listed.filename));
		const download = await server().inject({
			method: "GET",
			url: `/api/backup/${created.id}/download`,
		});
		expect(download.statusCode).toBe(200);
		expect(download.headers["content-disposition"]).toBe(
			`attachment; filename="${listed.filename}"`,
		);
		expect(download.rawPayload).toEqual(saved);
		expect(saved.byteLength).toBe(created.size);
		const plaintext = await decryptBackupData(JSON.parse(saved.toString("utf8")), PASSWORD);
		expect(JSON.parse(plaintext)).toMatchObject({ timestamp: TIMESTAMP, data });
		expect(created).toEqual(listed);
		return saved;
	}

	it("returns the saved timestamp name, ID and size without a collision", async () => {
		await setup();
		const created = await create();
		expect(created.filename).toBe(FILE_NAME);
		await checkSavedArchive(created, FIRST);
	});

	it.each(["arrdata", "arrdata.json.local"])(
		"keeps collision retries in the original backup directory under %s",
		async (directoryName) => {
			await setup(directoryName);
			const write = vi.spyOn(fs, "writeFile");
			const first = await create();
			const firstBytes = await fs.readFile(path.join(manualDir, first.filename));
			exportDatabase.mockResolvedValueOnce(SECOND);

			const response = await requestCreate();
			const writes = await Promise.allSettled(write.mock.results.map(({ value }) => value));
			expect(await fs.readFile(path.join(manualDir, first.filename))).toEqual(firstBytes);
			for (const [, , options] of write.mock.calls) {
				expect(options).toMatchObject({ flag: "wx", mode: 0o600 });
			}
			expect({
				status: response.statusCode,
				originalDirectory: write.mock.calls.map(
					([filename]) => path.dirname(String(filename)) === manualDir,
				),
				outcomes: writes.map((outcome) =>
					outcome.status === "rejected" ? outcome.reason.code : outcome.status,
				),
			}).toEqual({
				status: 200,
				originalDirectory: [true, true, true],
				outcomes: ["fulfilled", "EEXIST", "fulfilled"],
			});

			const second = response.json<BackupFileInfo>();
			expect(second.id).not.toBe(first.id);
			expect(second.size).toBeGreaterThan(first.size);
			expect(await checkSavedArchive(first, FIRST)).toEqual(firstBytes);
			await checkSavedArchive(second, SECOND);
			expect(second.filename).toMatch(
				/^arr-dashboard-backup-2026-01-02T03-04-05-678Z-[0-9a-f]{8}\.json$/,
			);
			expect((await fs.readdir(manualDir)).sort()).toEqual(
				[first.filename, second.filename].sort(),
			);
		},
	);

	it.each([
		["EEXIST", 5],
		["EACCES", 1],
	] as const)(
		"propagates %s after %i exclusive write attempt(s) without publishing a backup",
		async (code, attempts) => {
			await setup();
			const first = await service.createBackup("2.25.4");
			const priorBytes = await fs.readFile(path.join(manualDir, first.filename));
			const error = Object.assign(new Error("Synthetic write failure"), { code });
			const write = vi.spyOn(fs, "writeFile").mockRejectedValue(error);

			await expect(service.createBackup("2.25.4")).rejects.toBe(error);
			expect(write).toHaveBeenCalledTimes(attempts);
			for (const [filename, , options] of write.mock.calls) {
				expect(path.dirname(String(filename))).toBe(manualDir);
				expect(options).toMatchObject({ flag: "wx", mode: 0o600 });
			}
			expect(await fs.readdir(manualDir)).toEqual([first.filename]);
			expect(await fs.readFile(path.join(manualDir, first.filename))).toEqual(priorBytes);
			expect(await service.listBackups()).toEqual([first]);
		},
	);
});
