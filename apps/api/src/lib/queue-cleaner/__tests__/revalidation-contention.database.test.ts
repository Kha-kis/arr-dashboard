import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { openRestoreRuntime } from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import { synchronizeRuntimeSchema } from "../../backup/runtime-schema-startup.js";
import { loggers } from "../../logger.js";
import { executeQueueCleaner } from "../cleaner-executor.js";

it.each(["DELETE", "WAL"] as const)(
	"preserves peer work and reports real %s revalidation read contention accurately",
	async (mode) => {
		const directory = await mkdtemp(join(tmpdir(), "arr-qc-read-contention-"));
		await chmod(directory, 0o700);
		const path = join(directory, "owned.db");
		const databaseUrl = "file:" + path;
		let peer: Database.Database | undefined;
		let runtime: Awaited<ReturnType<typeof openRestoreRuntime>> | undefined;
		let native: ReturnType<typeof createRuntimePrismaClient> | undefined;
		const warn = vi.spyOn(loggers.queueCleaner, "warn").mockImplementation(() => undefined);
		try {
			await synchronizeRuntimeSchema(databaseUrl);
			peer = new Database(path, { fileMustExist: true, timeout: 0 });
			const writer = peer;
			expect(writer.pragma("journal_mode = " + mode, { simple: true })).toBe(mode.toLowerCase());
			runtime = await openRestoreRuntime({ databaseUrl });
			await runtime.bindDestination("owned-queue-read-contention");
			await runtime.activate();
			native = createRuntimePrismaClient(runtime);
			const { prisma } = native;
			const { instance, config } = await runtime.runOperation(async () => {
				await prisma.user.create({ data: { id: "owner", username: "synthetic-queue-owner" } });
				const instance = await prisma.serviceInstance.create({
					data: {
						id: "owned-provider",
						userId: "owner",
						service: "SONARR",
						label: "Owned provider fixture",
						baseUrl: "http://127.0.0.1:1",
						encryptedApiKey: "fixture",
						encryptionIv: "fixture",
					},
				});
				const config = await prisma.queueCleanerConfig.create({
					data: {
						instanceId: instance.id,
						enabled: true,
						dryRunMode: false,
						minQueueAgeMins: 0,
						stalledEnabled: true,
						stalledThresholdMins: 1,
						slowEnabled: false,
						importPendingEnabled: false,
						autoImportEnabled: false,
						strikeSystemEnabled: false,
						lastSeedProtection: false,
						removeFromClient: true,
					},
				});
				return { instance, config };
			});
			let nativeErrorCode: unknown;
			let entered = 0;
			let peerCommitted = false;
			const findUnique = prisma.serviceInstance.findUnique.bind(prisma.serviceInstance);
			const seam = vi.spyOn(prisma.serviceInstance, "findUnique").mockImplementation((args) => {
				// Hold an independent native lock only when the executor reaches its
				// fresh owner/connection lookup. Run the actual Prisma query unchanged.
				if (entered++ === 0) {
					writer.exec("BEGIN EXCLUSIVE");
					writer
						.prepare("UPDATE User SET username = ? WHERE id = ?")
						.run("synthetic-peer-committed", "owner");
				}
				return findUnique(args).then(
					(row) => row,
					(error: unknown) => {
						nativeErrorCode =
							typeof error === "object" && error !== null && "code" in error
								? error.code
								: undefined;
						// Isolate the targeted read timeout from the later strike
						// lookup. Preserve the separate sustained-lock failure receipt.
						if (mode === "DELETE" && writer.inTransaction) {
							writer.exec("COMMIT");
							peerCommitted = true;
						}
						throw error;
					},
				) as ReturnType<typeof findUnique>;
			});
			const item = {
				id: 42,
				seriesId: 12,
				episodeId: 13,
				title: "Synthetic owned queue item",
				added: new Date(Date.now() - 3_600_000).toISOString(),
				size: 1000,
				sizeleft: 1000,
				status: "warning",
				trackedDownloadStatus: "warning",
				trackedDownloadState: "stalled",
				statusMessages: [
					{ title: "Synthetic stalled", messages: ["The download is stalled with no connections"] },
				],
				downloadId: "a".repeat(40),
				protocol: "torrent",
				indexer: "Synthetic fixture",
				errorMessage: "The download is stalled with no connections",
			};
			let records = [item];
			const remove = vi.fn(async () => {
				records = [];
			});
			let episodeAvailable = false;
			const episode = {
				id: item.episodeId,
				seriesId: item.seriesId,
				airDateUtc: "2020-01-01T00:00:00Z",
			};
			const get = vi.fn(async (options?: { includeEpisode?: boolean }) => ({
				page: 1,
				pageSize: 1000,
				totalRecords: records.length,
				records:
					episodeAvailable && options?.includeEpisode
						? records.map((row) => ({ ...row, episode }))
						: records,
			}));
			const app = {
				prisma,
				arrClientFactory: { create: () => ({ queue: { get, delete: remove } }) },
			} as unknown as FastifyInstance;
			try {
				const held = await runtime.runOperation(() => executeQueueCleaner(app, instance, config));
				expect(held).toMatchObject({
					status: "partial",
					itemsCleaned: 0,
					skippedItems: [
						{
							id: item.id,
							rule: "source_retained",
							reason: expect.stringContaining("episode air-date"),
						},
					],
				});
				expect(entered).toBe(0);
				expect(remove).not.toHaveBeenCalled();
				episodeAvailable = true;
				const result = await runtime.runOperation(() => executeQueueCleaner(app, instance, config));
				expect(entered).toBeGreaterThan(0);
				if (mode === "DELETE") {
					expect(result).toMatchObject({ status: "partial", itemsCleaned: 0 });
					expect(remove).not.toHaveBeenCalled();
					expect(nativeErrorCode).toBe("P1008");
					expect(warn.mock.calls).toEqual([
						[
							{
								operation: "target-revalidation",
								service: "SONARR",
								stage: "connection",
								category: "unavailable",
							},
							"Queue Cleaner target revalidation unavailable; action deferred",
						],
					]);
				} else {
					expect(result).toMatchObject({ status: "completed", itemsCleaned: 1 });
					expect(remove).toHaveBeenCalledOnce();
					expect(nativeErrorCode).toBeUndefined();
					expect(warn).not.toHaveBeenCalled();
				}
				if (mode === "WAL") {
					expect(writer.inTransaction).toBe(true);
					writer.exec("COMMIT");
					peerCommitted = true;
				}
				expect(peerCommitted).toBe(true);
				expect(
					await runtime.runOperation(() =>
						prisma.user.findUniqueOrThrow({
							where: { id: "owner" },
							select: { username: true },
						}),
					),
				).toEqual({ username: "synthetic-peer-committed" });
			} finally {
				seam.mockRestore();
			}
		} finally {
			warn.mockRestore();
			if (peer?.inTransaction) peer.exec("ROLLBACK");
			peer?.close();
			await native?.close();
			await runtime?.close();
			await rm(directory, { recursive: true, force: true });
		}
	},
	20_000,
);
