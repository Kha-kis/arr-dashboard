import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "../../../generated/prisma/client.js";
import { projectJellyfinSeriesProgress } from "../../../routes/jellyfin/series-progress-routes.js";

const identityModuleMocks = vi.hoisted(() => ({
	readProviderIdentity: vi.fn(),
}));

vi.mock("../../services/service-identity.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../services/service-identity.js")>()),
	readProviderIdentity: identityModuleMocks.readProviderIdentity,
}));

import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { seedRuntimeJellyfinFinalization } from "../../backup/__tests__/fixtures/restore-runtime-finalizer-fixture.js";
import { openRestoreRuntime } from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import { jellyfinReaderFromTransaction } from "../../library-cleanup/cleanup-executor.js";
import {
	evaluateProviderCoverageReceipt,
	evaluateProviderDomainCoverageMap,
} from "../../provider-observation/coverage-receipt.js";
import {
	beginNativeInventoryAttempt,
	publishNativeInventoriesInTransaction,
	readNativeInventoryPage,
} from "../../provider-observation/native-inventory.js";
import {
	claimJellyfinObservationBatch,
	claimObservationUnit,
	createOrLoadObservationRun,
	getAutomaticObservationRenewalDeadline,
	recoverAbandonedObservationRuns,
} from "../../provider-observation/observation-run-repository.js";
import {
	buildObservationActiveSlotKey,
	buildObservationAuthorityKey,
} from "../../provider-observation/observation-run-types.js";
import {
	claimProviderCacheRefreshAttempt,
	finishProviderCacheRefreshAttemptFailure,
	reconcileInterruptedProviderCacheRefreshAttempts,
} from "../../services/provider-cache-status.js";
import * as identityGuard from "../../services/provider-identity-guard.js";
import { createProviderPublicationAuthority } from "../../services/provider-identity-guard.js";
import { readOwnedJellyfinCacheHealthSources } from "../jellyfin-cache-health.js";
import { JellyfinClient, type JellyfinEpisodeItemsPage } from "../jellyfin-client.js";
import {
	readOwnedJellyfinEpisodeDisplaySources,
	readOwnedJellyfinLibraryAndEpisodeDisplaySources,
} from "../jellyfin-display-evidence.js";
import {
	createJellyfinEpisodeWorkItemRunner as createProductionJellyfinEpisodeWorkItemRunner,
	type JellyfinEpisodePublicationRetry,
	type JellyfinEpisodeWorkItemRunnerDependencies,
} from "../jellyfin-episode-cache-refresher.js";
import {
	buildJellyfinEpisodeCatalogProvenance,
	jellyfinEpisodeCatalogGenerationKey,
} from "../jellyfin-episode-catalog-provenance.js";
import { executeJellyfinEpisodeFinalization } from "../jellyfin-episode-finalizer-worker.js";
import {
	type JellyfinEpisodeFinalizationWorkerPayload,
	runJellyfinEpisodeFinalizerWorker,
} from "../jellyfin-episode-finalizer-worker-transport.js";
import {
	acquireJellyfinEpisodePreparation,
	prepareJellyfinEpisodeGeneration,
} from "../jellyfin-episode-generation-repository.js";
import { runJellyfinEpisodePageWorker } from "../jellyfin-episode-page-worker-transport.js";
import {
	fingerprintJellyfinEpisodeParentDependency,
	jellyfinEpisodeParentGenerationKey,
} from "../jellyfin-episode-parent-dependency.js";
import * as episodeRepository from "../jellyfin-episode-refresh-repository.js";
import {
	buildJellyfinEpisodeScopePlan,
	claimJellyfinEpisodeReplayPage,
	commitPreparedJellyfinEpisodeRun,
	type FinalizeJellyfinEpisodeRunInput,
	finalizeJellyfinEpisodeRun,
	hasPlausibleJellyfinEpisodePageCount,
	invalidateJellyfinEpisodeRun,
	type JellyfinEpisodeFinalizationTiming,
	type JellyfinEpisodePageRejectionReason,
	type PreparedJellyfinEpisodeRun,
	prepareJellyfinEpisodeRun,
	readCompletedJellyfinEpisodePublication,
	reserveJellyfinEpisodeScopeReplay,
	settleJellyfinEpisodeFinalizationRejection,
	stageJellyfinEpisodePage,
	stageJellyfinEpisodeReplayPage,
	validateJellyfinEpisodeSavedV2Plan,
	validateJellyfinEpisodeSavedV3Plan,
} from "../jellyfin-episode-refresh-repository.js";
import {
	readOwnedJellyfinObservation,
	readOwnedJellyfinObservationInTransaction,
} from "../jellyfin-evidence-repository.js";
import {
	decodeJellyfinEpisodeGenerationMetadata,
	decodeJellyfinLibraryGenerationMetadata,
	encodeJellyfinEpisodeGenerationMetadata,
	encodeJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinEpisodeRows,
	fingerprintJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryRows,
	hasAuthoritativeJellyfinLibraryReceipt,
} from "../jellyfin-generation-metadata.js";
import { jellyfinMappedSeriesProgressProof } from "../jellyfin-generation-scoped-display.js";
import { MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH } from "../jellyfin-mapped-progress-receipt.js";
import {
	cleanupPublishedJellyfinEpisodeArtifacts,
	prepareNativeWatchGeneration,
} from "../jellyfin-native-watch-repository.js";

const databases: Array<{ directory: string; prisma: ReturnType<typeof createTestPrismaClient> }> =
	[];
const schemaFixture = new SqliteSchemaFixture();
beforeAll(() => schemaFixture.initialize(), 60_000);
afterAll(() => schemaFixture.dispose());

// Native repository fixtures deliberately use their synthetic page provider;
// production composition has no direct-client fallback.
function createJellyfinEpisodeWorkItemRunner(
	deps: Pick<JellyfinEpisodeWorkItemRunnerDependencies, "createClient"> &
		Partial<Pick<JellyfinEpisodeWorkItemRunnerDependencies, "readPage">>,
) {
	return createProductionJellyfinEpisodeWorkItemRunner({
		...deps,
		readPage:
			deps.readPage ??
			(async (input, client) =>
				await client.getEpisodeItemsPageWithCoverage(
					input.userId,
					input.libraryId,
					input.startIndex,
					input.limit,
				)),
	});
}

function heldPageWorker() {
	let entered!: () => void;
	let stopped!: () => void;
	const enteredPromise = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const stoppedPromise = new Promise<void>((resolve) => {
		stopped = resolve;
	});
	const worker = Object.assign(new EventEmitter(), {
		stdout: null,
		stderr: null,
		terminate: vi.fn(async () => {
			stopped();
			return 1;
		}),
	});
	return { worker, entered, enteredPromise, stoppedPromise };
}

function heldWorkerPage(startIndex: number): JellyfinEpisodeItemsPage {
	return {
		startIndex,
		totalRecordCount: 2,
		items: [
			{
				type: "Episode",
				id: `episode-${startIndex + 1}`,
				seriesId: "series-1",
				name: "Episode",
				seasonNumber: 1,
				episodeNumber: startIndex + 1,
				played: false,
				playCount: null,
				lastPlayedDate: null,
			},
		],
	};
}

async function pageWorkerRunnerFixture(v3 = false) {
	const prisma = await database();
	const seed = await completeFinalizerFixture(prisma);
	if (v3) await bindV2Fixture(prisma, seed.run.id, seed.scopes);
	await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
	await prisma.cacheRefreshStatus.update({
		where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
	});
	const instance = await prisma.serviceInstance.update({
		where: { id: "jellyfin-1" },
		data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
	});
	identityModuleMocks.readProviderIdentity.mockResolvedValue({
		service: "JELLYFIN",
		identityKind: "jellyfin-server-id",
		rawIdentity: "verified-provider",
		confirmationDigest: "a".repeat(64),
		fingerprint: "a".repeat(12),
	});
	const client = {
		getUsers: async () => [{ id: "user-1", name: "Current User" }],
		getLibraries: async () => [{ id: "library-1" }],
	};
	const context = {
		prisma,
		instance,
		encryptor: { decrypt: () => "plaintext" },
		log: { error() {} } as never,
		now: new Date("2026-09-07T12:00:00.000Z"),
	};
	return { prisma, client, context };
}

async function joinedFailureFixture(rejectedPage = false, v3 = false, code = "P1008") {
	const { prisma, client, context } = await pageWorkerRunnerFixture(v3);
	let unavailable = true;
	let runWriteUnavailable = false;
	let statusWriteUnavailable = false;
	let writes = 0;
	const cursors: number[] = [];
	const failure = new Prisma.PrismaClientKnownRequestError("Synthetic persistence outage", {
		code,
		clientVersion: "test",
	});
	const injected = prisma.$extends({
		query: {
			cacheRefreshStatus: {
				async updateMany({ args, query }) {
					if (args.data.lastAttemptResult === "error" && statusWriteUnavailable) throw failure;
					return await query(args);
				},
			},
			providerObservationRun: {
				async updateMany({ args, query }) {
					if (args.data.state === "failed" && runWriteUnavailable) throw failure;
					return await query(args);
				},
			},
			providerObservationUnit: {
				async updateMany({ args, query }) {
					if (args.data.state === "failed") {
						writes++;
						if (unavailable) throw failure;
					}
					return await query(args);
				},
			},
		},
	});
	const current = {
		...context,
		prisma: injected as unknown as typeof prisma,
		log: { warn() {}, error() {} } as never,
	};
	const createRunner = () =>
		createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () => client as never,
			readPage: async (input) => {
				cursors.push(input.startIndex);
				if (cursors.length === 2) {
					if (rejectedPage) return { startIndex: input.startIndex, totalRecordCount: 2, items: [] };
					throw Object.assign(new Error("Synthetic provider timeout"), { name: "TimeoutError" });
				}
				return heldWorkerPage(input.startIndex);
			},
		});
	const runner = createRunner();
	expect(await runner(current)).toMatchObject({ progressed: true });
	const published = await prisma.jellyfinEpisodeCache.findMany();
	await expect(runner({ ...current, now: new Date("2026-09-07T12:00:01.000Z") })).rejects.toBe(
		failure,
	);
	expect(writes).toBe(code === "P2002" ? 1 : 3);
	const run = await prisma.providerObservationRun.findFirstOrThrow({
		where: { instanceId: "jellyfin-1", activeSlotKey: { not: null } },
	});
	const collect = () =>
		prisma.providerObservationUnit.findFirstOrThrow({ where: { runId: run.id, phase: "collect" } });
	expect(await collect()).toMatchObject({
		state: "running",
		cursor: 1,
		attemptCount: 0,
		nextAttemptAt: new Date("2026-09-07T13:00:01.000Z"),
	});
	return {
		prisma,
		current,
		runner,
		createRunner,
		published,
		cursors,
		failure,
		run,
		collect,
		setAvailable: () => {
			unavailable = false;
		},
		setRunWriteUnavailable: (value: boolean) => {
			runWriteUnavailable = value;
		},
		setStatusWriteUnavailable: (value: boolean) => {
			statusWriteUnavailable = value;
		},
		writes: () => writes,
	};
}

describe("guarded episode scope discovery", () => {
	it.each([false, true])(
		"stages the first page without a discovery-only authority write (catalog: %s)",
		async (catalog) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture(catalog);
			const published = await prisma.jellyfinEpisodeCache.findMany();
			let scopeCollected = false;
			let runCreated = false;
			let blockedWrites = 0;
			const injected = prisma.$extends({
				query: {
					libraryCleanupConfig: {
						async upsert({ args, query }) {
							// Fail only the no-op publication after discovery. Actual attempt,
							// run creation, staging, and failure recording remain real writes.
							if (scopeCollected && !runCreated && blockedWrites === 0) {
								blockedWrites++;
								throw new Prisma.PrismaClientKnownRequestError("Synthetic SQLITE_BUSY", {
									code: "P1008",
									clientVersion: "test",
								});
							}
							return await query(args);
						},
					},
					providerObservationRun: {
						async create({ args, query }) {
							runCreated = true;
							return await query(args);
						},
					},
				},
			});
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						...client,
						getLibraries: async () => {
							const libraries = await client.getLibraries();
							scopeCollected = true;
							return libraries;
						},
					}) as never,
				readPage: async (input) => heldWorkerPage(input.startIndex),
			});
			expect(
				await runner({ ...context, prisma: injected as unknown as typeof prisma }),
			).toMatchObject({
				state: "running",
				progressed: true,
			});
			const run = await prisma.providerObservationRun.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", activeSlotKey: { not: null } },
			});
			expect(
				await prisma.providerObservationUnit.findFirstOrThrow({
					where: { runId: run.id, phase: "collect" },
				}),
			).toMatchObject({ cursor: 1, observedRawCount: 1, attemptCount: 0 });
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				1,
			);
			expect(
				await prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: {
						instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
					},
				}),
			).toMatchObject({ lastAttemptErrorMessage: null });
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			expect(blockedWrites).toBe(0);
		},
	);

	it.each(["owner", "connection", "cleanup"] as const)(
		"rejects scopes when %s authority changes during discovery",
		async (changed) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const published = await prisma.jellyfinEpisodeCache.findMany();
			await prisma.user.create({ data: { id: "user-2", username: "other-owner" } });
			let pageReads = 0;
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						...client,
						getLibraries: async () => {
							if (changed === "cleanup") {
								await prisma.libraryCleanupConfig.update({
									where: { userId: "user-1" },
									data: { runClaimToken: "replacement-cleanup-claim" },
								});
							} else {
								await prisma.serviceInstance.update({
									where: { id: "jellyfin-1" },
									data: changed === "owner" ? { userId: "user-2" } : { connectionGeneration: 2 },
								});
							}
							return await client.getLibraries();
						},
					}) as never,
				readPage: async (input) => {
					pageReads++;
					return heldWorkerPage(input.startIndex);
				},
			});
			expect(await runner(context)).toMatchObject({ progressed: false });
			expect(await prisma.providerObservationRun.count()).toBe(0);
			expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(0);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			expect(pageReads).toBe(0);
		},
	);
});

describe("bounded native page-stage contention", { timeout: 30_000 }, () => {
	it.each(["claim", "attempt", "identity"] as const)(
		"does not release changed %s authority after a local BUSY rollback",
		async (changed) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const writer = new Database(join(databases.at(-1)!.directory, "test.db"));
			writer.pragma("journal_mode = WAL");
			let failStage = false;
			let rolledBack = 0;
			const cursors: number[] = [];
			const injected = prisma.$extends({
				query: {
					jellyfinEpisodeObservationStage: {
						async createMany({ args, query }) {
							if (!failStage) return await query(args);
							writer.exec("BEGIN IMMEDIATE");
							try {
								return await query(args);
							} finally {
								writer.exec("ROLLBACK");
							}
						},
					},
				},
			});
			const intercepted = new Proxy(injected, {
				get(target, property, receiver) {
					if (property !== "$transaction") return Reflect.get(target, property, receiver);
					const transaction = Reflect.get(target, property);
					if (typeof transaction !== "function") throw new Error("Synthetic transaction missing");
					return async (...args: unknown[]) => {
						try {
							return await Reflect.apply(transaction, target, args);
						} catch (error) {
							if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P1008") {
								rolledBack++;
								// Compete only after the failed transaction has actually rolled
								// back, before the runner tries to release its joined claim.
								if (rolledBack === 3) {
									if (changed === "claim")
										await prisma.providerObservationUnit.updateMany({
											where: { state: "running", phase: "collect" },
											data: { claimToken: "replacement-current-claim" },
										});
									if (changed === "attempt")
										await prisma.cacheRefreshStatus.updateMany({
											where: { cacheType: "jellyfin_episode" },
											data: { lastAttemptResult: "replacement-current-attempt" },
										});
									if (changed === "identity")
										await prisma.serviceInstance.update({
											where: { id: context.instance.id },
											data: { connectionGeneration: { increment: 1 } },
										});
								}
							}
							throw error;
						}
					};
				},
			});
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async (input) => {
					cursors.push(input.startIndex);
					return heldWorkerPage(input.startIndex);
				},
			});
			try {
				await expect(runner(context)).resolves.toMatchObject({ progressed: true });
				const published = await prisma.jellyfinEpisodeCache.findMany();
				failStage = true;
				await expect(
					runner({
						...context,
						prisma: intercepted as unknown as typeof prisma,
						now: new Date("2026-09-07T12:00:01.000Z"),
					}),
				).resolves.toMatchObject({ progressed: false, retryableDependencyFailure: true });
				expect(rolledBack).toBe(3);
				expect(cursors).toEqual([0, 1]);
				expect(
					await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
				).toMatchObject({
					state: "running",
					claimToken: changed === "claim" ? "replacement-current-claim" : expect.any(String),
					cursor: 1,
					completedPages: 1,
					attemptCount: 0,
				});
				if (changed === "attempt")
					expect(
						await prisma.cacheRefreshStatus.findFirstOrThrow({
							where: { cacheType: "jellyfin_episode" },
						}),
					).toMatchObject({ lastAttemptResult: "replacement-current-attempt" });
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(1);
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			} finally {
				writer.close();
			}
		},
	);

	it.each(["retry", "twice", "exhaustion", "cancel", "non-busy"] as const)(
		"handles native page-stage %s without another provider read or duplicate progress",
		async (mode) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const writer = new Database(join(databases.at(-1)!.directory, "test.db"));
			writer.pragma("journal_mode = WAL");
			let writerHeld = false;
			let stageAttempts = 0;
			let contentionReleased = false;
			const controller = new AbortController();
			const failures: unknown[] = [];
			const cursors: number[] = [];
			const injected = prisma.$extends({
				query: {
					jellyfinEpisodeObservationStage: {
						async createMany({ args, query }) {
							stageAttempts++;
							if (
								stageAttempts >= 2 &&
								mode !== "non-busy" &&
								((mode === "exhaustion" && !contentionReleased) ||
									stageAttempts === 2 ||
									(mode === "twice" && stageAttempts === 3))
							) {
								writer.exec("BEGIN IMMEDIATE");
								writerHeld = true;
							}
							try {
								if (mode === "non-busy" && stageAttempts === 2) {
									const rows = Array.isArray(args.data) ? args.data : [args.data];
									return await query({ ...args, data: [...rows, ...rows] });
								}
								return await query(args);
							} catch (error) {
								failures.push(error);
								throw error;
							} finally {
								if (writerHeld) {
									writer.exec("ROLLBACK");
									writerHeld = false;
								}
								if (mode === "cancel" && stageAttempts === 2) controller.abort();
							}
						},
					},
				},
			});
			const current = {
				...context,
				prisma: injected as unknown as typeof prisma,
				signal: controller.signal,
			};
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async (input) => {
					cursors.push(input.startIndex);
					return heldWorkerPage(input.startIndex);
				},
			});
			try {
				expect(await runner(current)).toMatchObject({ progressed: true });
				const published = await prisma.jellyfinEpisodeCache.findMany();
				const next = runner({ ...current, now: new Date("2026-09-07T12:00:01.000Z") });
				if (mode === "cancel") {
					await expect(next).rejects.toMatchObject({ code: "PUBLICATION_CANCELLED" });
				} else {
					await expect(next).resolves.toMatchObject({
						progressed: mode === "retry" || mode === "twice",
						...(mode === "exhaustion"
							? { state: "running", retryableDependencyFailure: true }
							: {}),
					});
				}
				expect(failures).toHaveLength(mode === "twice" ? 2 : mode === "exhaustion" ? 3 : 1);
				expect(failures[0]).toMatchObject({
					code: mode === "non-busy" ? "P2002" : "P1008",
					...(mode === "non-busy"
						? {}
						: { meta: { driverAdapterError: { cause: { originalCode: "SQLITE_BUSY" } } } }),
				});
				expect(cursors).toEqual([0, 1]);
				expect(stageAttempts).toBe(
					mode === "retry" ? 3 : mode === "twice" || mode === "exhaustion" ? 4 : 2,
				);
				const progressed = mode === "retry" || mode === "twice";
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(progressed ? 2 : 1);
				expect(
					await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
				).toMatchObject({
					state: progressed
						? "complete"
						: mode === "cancel" || mode === "exhaustion"
							? "pending"
							: "failed",
					cursor: progressed ? 2 : 1,
					completedPages: progressed ? 2 : 1,
					attemptCount: progressed || mode === "cancel" || mode === "exhaustion" ? 0 : 1,
					claimToken: null,
				});
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
				if (mode === "exhaustion") {
					contentionReleased = true;
					await expect(
						runner({ ...current, now: new Date("2026-09-07T12:00:31.000Z") }),
					).resolves.toMatchObject({ state: "running", progressed: true });
					expect(cursors).toEqual([0, 1, 1]);
					expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(2);
					expect(
						await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
					).toMatchObject({ state: "complete", cursor: 2, completedPages: 2, attemptCount: 0 });
					expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
				}
			} finally {
				if (writerHeld) writer.exec("ROLLBACK");
				writer.close();
			}
		},
	);
});

describe("joined page transaction timeout deferral", { timeout: 30_000 }, () => {
	it.each(["rollback", "commit-acknowledgement", "claim", "attempt", "identity", "owner"] as const)(
		"preserves the durable cursor after a page transaction timeout (%s)",
		async (mode) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const published = await prisma.jellyfinEpisodeCache.findMany();
			const cursors: number[] = [];
			if (mode === "owner")
				await prisma.user.create({
					data: { id: "replacement-owner", username: "replacement-owner" },
				});
			let armed = false;
			let stageWrites = 0;
			let injectedTimeouts = 0;
			const timeout = new Prisma.PrismaClientKnownRequestError("Synthetic transaction timeout", {
				code: "P2028",
				clientVersion: "test",
			});
			const injected = prisma.$extends({
				query: {
					jellyfinEpisodeObservationStage: {
						async createMany({ args, query }) {
							stageWrites++;
							const result = await query(args);
							if (armed && mode !== "commit-acknowledgement") throw timeout;
							return result;
						},
					},
				},
			});
			const intercepted = new Proxy(injected, {
				get(target, property, receiver) {
					if (property !== "$transaction") return Reflect.get(target, property, receiver);
					const transaction = Reflect.get(target, property);
					if (typeof transaction !== "function") throw new Error("Synthetic transaction missing");
					return async (...args: unknown[]) => {
						const priorWrites = stageWrites;
						try {
							const result = await Reflect.apply(transaction, target, args);
							// Lose only the acknowledgement of the actual committed page.
							if (armed && mode === "commit-acknowledgement" && stageWrites > priorWrites)
								throw timeout;
							return result;
						} catch (error) {
							if (error === timeout) {
								injectedTimeouts++;
								// Change authority only after the real transaction has settled.
								if (mode === "claim")
									await prisma.providerObservationUnit.updateMany({
										where: { state: "running", phase: "collect" },
										data: { claimToken: "replacement-current-claim" },
									});
								if (mode === "attempt")
									await prisma.cacheRefreshStatus.updateMany({
										where: { cacheType: "jellyfin_episode" },
										data: { lastAttemptResult: "replacement-current-attempt" },
									});
								if (mode === "identity")
									await prisma.serviceInstance.update({
										where: { id: context.instance.id },
										data: { connectionGeneration: { increment: 1 } },
									});
								if (mode === "owner")
									await prisma.serviceInstance.update({
										where: { id: context.instance.id },
										data: { userId: "replacement-owner" },
									});
							}
							throw error;
						}
					};
				},
			});
			const current = { ...context, prisma: intercepted as unknown as typeof prisma };
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async (input) => {
					cursors.push(input.startIndex);
					return { ...heldWorkerPage(input.startIndex), totalRecordCount: 3 };
				},
			});
			expect(await runner(current)).toMatchObject({ progressed: true });
			armed = true;
			expect(await runner({ ...current, now: new Date("2026-09-07T12:00:01.000Z") })).toMatchObject(
				{ state: "running", progressed: false, retryableDependencyFailure: true },
			);
			// A timeout is never immediately replayed, even after a successful commit.
			expect(injectedTimeouts).toBe(1);
			expect(stageWrites).toBe(2);
			expect(cursors).toEqual([0, 1]);
			const collect = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { phase: "collect" },
			});
			const committed = mode === "commit-acknowledgement";
			const changed =
				mode === "claim" || mode === "attempt" || mode === "identity" || mode === "owner";
			expect(collect).toMatchObject({
				state: changed ? "running" : "pending",
				claimToken:
					mode === "claim" ? "replacement-current-claim" : changed ? expect.any(String) : null,
				cursor: committed ? 2 : 1,
				completedPages: committed ? 2 : 1,
				attemptCount: 0,
			});
			expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(committed ? 2 : 1);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			if (mode === "attempt")
				expect(
					await prisma.cacheRefreshStatus.findFirstOrThrow({
						where: { cacheType: "jellyfin_episode" },
					}),
				).toMatchObject({ lastAttemptResult: "replacement-current-attempt" });
			if (!changed) {
				armed = false;
				expect(
					await runner({ ...current, now: new Date("2026-09-07T12:00:31.000Z") }),
				).toMatchObject({ state: "running", progressed: true });
				expect(cursors).toEqual([0, 1, committed ? 2 : 1]);
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(committed ? 3 : 2);
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			}
		},
	);
});

describe("joined failure recovery", { timeout: 30_000 }, () => {
	it.each([false, true])(
		"recovers nonretryable settlement intent without provider replay after persistent failure=%s",
		async (persistent) => {
			const f = await joinedFailureFixture(false, false, "P2002");
			const before = await f.collect();
			const staged = await f.prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: f.run.id },
			});
			const status = () =>
				f.prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: {
						instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
					},
				});
			const beforeStatus = await status();
			expect(before.claimToken).not.toBeNull();
			expect(beforeStatus.lastAttemptResult).toMatch(/^in_progress:/);
			if (persistent) {
				await expect(
					f.runner({ ...f.current, now: new Date("2026-09-07T12:00:02.000Z") }),
				).rejects.toBe(f.failure);
				expect(f.writes()).toBe(2);
				expect(await f.collect()).toEqual(before);
				expect(await status()).toEqual(beforeStatus);
			}
			f.setAvailable();
			expect(
				await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:03.000Z") }),
			).toMatchObject({ state: "failed", reasonCode: "provider-unavailable", progressed: false });
			expect(await f.collect()).toMatchObject({
				id: before.id,
				runId: f.run.id,
				state: "failed",
				claimToken: null,
				attemptCount: 1,
				cursor: 1,
				completedPages: 1,
				observedRawCount: 1,
				expectedRawCount: 2,
				nextAttemptAt: new Date("2026-09-07T12:00:31.000Z"),
			});
			expect(await status()).toMatchObject({
				lastAttemptAt: beforeStatus.lastAttemptAt,
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "collection-deferred",
			});
			expect(
				await f.prisma.jellyfinEpisodeObservationStage.findMany({ where: { runId: f.run.id } }),
			).toEqual(staged);
			expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
			expect(f.cursors).toEqual([0, 1]);
			expect(f.writes()).toBe(persistent ? 3 : 2);
		},
	);

	it("returns the recovered outer attempt deadline with the production clock", async () => {
		const f = await joinedFailureFixture(false, true);
		await f.prisma.providerObservationUnit.update({
			where: { id: (await f.collect()).id },
			data: { attemptCount: 3 },
		});
		f.setAvailable();
		const recovered = await f.runner({ ...f.current, now: undefined });
		const failed = await f.prisma.providerObservationRun.findUniqueOrThrow({
			where: { id: f.run.id },
		});
		const unit = await f.collect();
		expect(recovered.renewalDeadline).toEqual(
			new Date(Math.max(failed.updatedAt.getTime(), unit.updatedAt.getTime()) + 1_800_000),
		);
	});

	it("settles the recovered outer attempt and resumes automatic renewal after exhausted retries", async () => {
		const f = await joinedFailureFixture(false, true);
		expect(f.run.parentGenerationId).toMatch(/^jellyfin-episode-parent-v3:/);
		const unit = await f.collect();
		await f.prisma.providerObservationUnit.update({
			where: { id: unit.id },
			data: { attemptCount: 3 },
		});
		f.setAvailable();
		const recovered = await f.runner({
			...f.current,
			automaticRenewal: "provider-unavailable-cooldown",
			resumeFailed: true,
			now: new Date(Date.now() + 10_000),
		});
		const status = await f.prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(status).toMatchObject({
			lastAttemptResult: "error",
			lastAttemptErrorMessage: "provider-unavailable",
		});
		const failedRun = await f.prisma.providerObservationRun.findUniqueOrThrow({
			where: { id: f.run.id },
		});
		const failedUnit = await f.collect();
		expect(failedUnit).toMatchObject({ state: "failed", attemptCount: 4, nextAttemptAt: null });
		expect(recovered.renewalDeadline).toEqual(
			new Date(Math.max(failedRun.updatedAt.getTime(), failedUnit.updatedAt.getTime()) + 1_800_000),
		);
		expect(f.cursors).toEqual([0, 1]);
		// Advance only the disposable ledger clock; no wall-clock wait or production data changes.
		const failedAt = new Date("2026-09-07T12:00:01.000Z");
		await f.prisma
			.$executeRaw`UPDATE "provider_observation_runs" SET "updatedAt" = ${failedAt} WHERE "id" = ${f.run.id}`;
		await f.prisma
			.$executeRaw`UPDATE "provider_observation_units" SET "updatedAt" = ${failedAt} WHERE "id" = ${unit.id}`;
		const resumed = await f.runner({
			...f.current,
			automaticRenewal: "provider-unavailable-cooldown",
			resumeFailed: true,
			now: new Date("2026-09-07T12:30:01.000Z"),
		});
		expect(resumed).toMatchObject({ progressed: true, state: "running" });
		expect(resumed.renewalDeferred).toBeUndefined();
		expect(f.cursors).toEqual([0, 1, 1]);
		expect(await f.collect()).toMatchObject({ state: "complete", cursor: 2, attemptCount: 0 });
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("keeps the recovered outer attempt retryable if its status write fails without debiting twice", async () => {
		const f = await joinedFailureFixture(true);
		f.setAvailable();
		f.setStatusWriteUnavailable(true);
		const before = await f.collect();
		const staged = await f.prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId: f.run.id },
		});
		await expect(
			f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		).rejects.toBe(f.failure);
		expect(await f.collect()).toEqual(before);
		expect(
			await f.prisma.jellyfinEpisodeObservationStage.findMany({ where: { runId: f.run.id } }),
		).toEqual(staged);
		f.setStatusWriteUnavailable(false);
		await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") });
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			attemptCount: 1,
			cursor: 0,
		});
		expect(
			await f.prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
			}),
		).toMatchObject({ lastAttemptResult: "error", lastAttemptErrorMessage: "collection-deferred" });
		expect(f.cursors).toEqual([0, 1]);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("rolls back reset and budget together if the recovery transaction fails after its unit write", async () => {
		const f = await joinedFailureFixture(true);
		f.setAvailable();
		f.setRunWriteUnavailable(true);
		const before = await f.collect();
		const saved = await f.prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId: f.run.id },
		});
		await expect(
			f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		).rejects.toBe(f.failure);
		expect(await f.collect()).toEqual(before);
		expect(
			await f.prisma.jellyfinEpisodeObservationStage.findMany({ where: { runId: f.run.id } }),
		).toEqual(saved);
		expect(f.writes()).toBe(6);
		f.setRunWriteUnavailable(false);
		await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") });
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			attemptCount: 1,
			cursor: 0,
		});
		expect(
			await f.prisma.jellyfinEpisodeObservationStage.count({ where: { runId: f.run.id } }),
		).toBe(0);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("does not reset an exhausted retry budget when the database recovers", async () => {
		const f = await joinedFailureFixture();
		const unit = await f.collect();
		await f.prisma.providerObservationUnit.update({
			where: { id: unit.id },
			data: { attemptCount: 3 },
		});
		f.setAvailable();
		await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") });
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			attemptCount: 4,
			nextAttemptAt: null,
		});
		await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") });
		expect(f.cursors).toEqual([0, 1]);
		expect(await f.collect()).toMatchObject({ state: "failed", attemptCount: 4 });
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("does not apply one instance's failure to a peer sharing its provider", async () => {
		const f = await joinedFailureFixture();
		f.setAvailable();
		const peer = await f.prisma.serviceInstance.create({
			data: { ...f.current.instance, id: "jellyfin-peer", label: "Synthetic peer" },
		});
		const before = await f.collect();
		await f.runner({ ...f.current, instance: peer, now: new Date("2026-09-07T12:00:31.000Z") });
		expect(await f.collect()).toEqual(before);
		expect(f.writes()).toBe(3);
		await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") });
		expect(await f.collect()).toMatchObject({ claimToken: null, attemptCount: 1 });
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("refuses changed caller authority without replaying a retained failure", async () => {
		const f = await joinedFailureFixture(true);
		f.setAvailable();
		const unit = await f.collect();
		const changed = { ...f.current.instance, connectionGeneration: 2 };
		expect(
			await f.runner({
				...f.current,
				instance: changed,
				now: new Date("2026-09-07T12:00:31.000Z"),
			}),
		).toMatchObject({ superseded: true, progressed: false });
		expect(await f.collect()).toEqual(unit);
		expect(f.writes()).toBe(3);
		expect(f.cursors).toEqual([0, 1]);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("uses startup reconciliation rather than inheriting another runner's local intent", async () => {
		const f = await joinedFailureFixture();
		f.setAvailable();
		await reconcileInterruptedProviderCacheRefreshAttempts(f.prisma, {
			now: () => new Date("2026-09-07T12:00:31.000Z"),
		});
		const fresh = f.createRunner();
		expect(await fresh({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") })).toMatchObject({
			progressed: true,
		});
		expect(f.cursors).toEqual([0, 1, 1]);
		expect(await f.collect()).toMatchObject({ state: "complete", cursor: 2, attemptCount: 0 });
		expect(
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") }),
		).toMatchObject({ superseded: true });
		expect(f.writes()).toBe(3);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("cannot retain or settle failure until the provider worker physically exits", async () => {
		const { prisma, client, context } = await pageWorkerRunnerFixture();
		const worker = heldPageWorker();
		let unavailable = true,
			reads = 0,
			writes = 0;
		const failure = new Prisma.PrismaClientKnownRequestError("Synthetic persistence outage", {
			code: "P1008",
			clientVersion: "test",
		});
		const injected = prisma.$extends({
			query: {
				providerObservationUnit: {
					async updateMany({ args, query }) {
						if (args.data.state === "failed") {
							writes++;
							if (unavailable) throw failure;
						}
						return await query(args);
					},
				},
			},
		});
		const current = { ...context, prisma: injected as unknown as typeof prisma };
		const runner = createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () => client as never,
			readPage: async (input) => {
				if (++reads === 1) return heldWorkerPage(input.startIndex);
				return await runJellyfinEpisodePageWorker(input, {
					timeoutMs: 50,
					createWorker: () => {
						worker.entered();
						return worker.worker;
					},
				});
			},
		});
		await runner(current);
		let settled = false;
		const operation = runner({ ...current, now: new Date("2026-09-07T12:00:01.000Z") }).finally(
			() => {
				settled = true;
			},
		);
		const rejection = expect(operation).rejects.toBe(failure);
		try {
			await worker.enteredPromise;
			await worker.stoppedPromise;
			expect(settled).toBe(false);
			expect(writes).toBe(0);
			await runner({ ...current, now: new Date("2026-09-07T12:00:31.000Z") });
			expect(reads).toBe(2);
			expect(writes).toBe(0);
		} finally {
			worker.worker.emit("exit", 0);
		}
		await rejection;
		expect(writes).toBe(3);
		unavailable = false;
		expect(await runner({ ...current, now: new Date("2026-09-07T12:01:01.000Z") })).toMatchObject({
			state: "failed",
			progressed: false,
		});
		expect(reads).toBe(2);
		expect(writes).toBe(4);
		expect(
			await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
		).toMatchObject({ claimToken: null, attemptCount: 1, cursor: 1 });
	});

	it("settles on the next admitted call after all immediate writes failed, then resumes the saved page", async () => {
		const f = await joinedFailureFixture();
		f.setAvailable();
		expect(
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		).toMatchObject({ state: "failed", reasonCode: "provider-unavailable", progressed: false });
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			cursor: 1,
			completedPages: 1,
			observedRawCount: 1,
			attemptCount: 1,
		});
		expect(f.cursors).toEqual([0, 1]);
		expect(f.writes()).toBe(4);
		expect(
			await f.prisma.jellyfinEpisodeObservationStage.count({ where: { runId: f.run.id } }),
		).toBe(1);
		expect(
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") }),
		).toMatchObject({ progressed: true });
		expect(f.cursors).toEqual([0, 1, 1]);
		expect(await f.collect()).toMatchObject({ state: "complete", cursor: 2, attemptCount: 1 });
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("retains the same intent through repeated database outage without provider replay", async () => {
		const f = await joinedFailureFixture();
		await expect(
			f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		).rejects.toBe(f.failure);
		expect(f.writes()).toBe(6);
		expect(f.cursors).toEqual([0, 1]);
		f.setAvailable();
		expect(
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") }),
		).toMatchObject({ state: "failed", progressed: false });
		expect(await f.collect()).toMatchObject({ claimToken: null, attemptCount: 1, cursor: 1 });
		expect(f.writes()).toBe(7);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it("retains rejected-page reset semantics across a later recovery call", async () => {
		const f = await joinedFailureFixture(true);
		f.setAvailable();
		expect(
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		).toMatchObject({ reasonCode: "coverage-incomplete", progressed: false });
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			cursor: 0,
			completedPages: 0,
			observedRawCount: 0,
			expectedRawCount: null,
			attemptCount: 1,
		});
		expect(
			await f.prisma.jellyfinEpisodeObservationStage.count({ where: { runId: f.run.id } }),
		).toBe(0);
		expect(f.cursors).toEqual([0, 1]);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it.each([
		["claim", "P1008", 3],
		["attempt", "P1008", 3],
		["owner", "P1008", 3],
		["generation", "P1008", 3],
		["claim", "P2002", 1],
		["attempt", "P2002", 1],
		["owner", "P2002", 1],
		["generation", "P2002", 1],
	] as const)(
		"does not settle after %s authority is replaced following %s",
		async (change, code, initialWrites) => {
			const f = await joinedFailureFixture(true, false, code);
			f.setAvailable();
			const unit = await f.collect();
			if (change === "claim")
				await f.prisma.providerObservationUnit.update({
					where: { id: unit.id },
					data: { claimToken: "replacement-claim" },
				});
			if (change === "attempt")
				await f.prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
					},
					data: { lastAttemptResult: "in_progress:22222222-2222-4222-8222-222222222222" },
				});
			if (change === "owner") {
				await f.prisma.user.create({
					data: { id: "replacement-owner", username: "synthetic-owner" },
				});
				await f.prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { userId: "replacement-owner" },
				});
			}
			if (change === "generation")
				await f.prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { identityGeneration: 2 },
				});
			const before = await f.collect();
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") });
			expect(await f.collect()).toEqual(before);
			expect(f.writes()).toBe(initialWrites);
			expect(f.cursors).toEqual([0, 1]);
			expect(
				await f.prisma.jellyfinEpisodeObservationStage.count({ where: { runId: f.run.id } }),
			).toBe(1);
			expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
		},
	);

	it.each(["P1008", "P2002"])(
		"retains %s intent while cleanup authority temporarily refuses admission",
		async (code) => {
			const f = await joinedFailureFixture(false, false, code);
			const initialWrites = f.writes();
			f.setAvailable();
			await f.prisma.libraryCleanupConfig.update({
				where: { userId: "user-1" },
				data: { runClaimToken: "another-operation" },
			});
			expect(
				await f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
			).toMatchObject({ retryableDependencyFailure: true, progressed: false });
			expect(f.writes()).toBe(initialWrites);
			expect(f.cursors).toEqual([0, 1]);
			await f.prisma.libraryCleanupConfig.update({
				where: { userId: "user-1" },
				data: { runClaimToken: null },
			});
			expect(
				await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") }),
			).toMatchObject({ state: "failed", progressed: false });
			expect(await f.collect()).toMatchObject({ claimToken: null, attemptCount: 1 });
		},
	);

	it("concurrent recovery calls debit the provider failure only once", async () => {
		const f = await joinedFailureFixture();
		f.setAvailable();
		await Promise.all([
			f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
			f.runner({ ...f.current, now: new Date("2026-09-07T12:00:31.000Z") }),
		]);
		expect(await f.collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			attemptCount: 1,
			cursor: 1,
		});
		expect(f.cursors).toEqual([0, 1]);
		expect(await f.prisma.jellyfinEpisodeCache.findMany()).toEqual(f.published);
	});

	it.each(["P1008", "P2002"])(
		"does not replay %s intent from a different database client",
		async (code) => {
			const f = await joinedFailureFixture(false, false, code);
			const initialWrites = f.writes();
			f.setAvailable();
			await f.runner({ ...f.current, prisma: f.prisma, now: new Date("2026-09-07T12:00:31.000Z") });
			expect(await f.collect()).toMatchObject({ state: "running", attemptCount: 0 });
			expect(f.writes()).toBe(initialWrites);
			expect(
				await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") }),
			).toMatchObject({ state: "failed" });
			expect(await f.collect()).toMatchObject({ claimToken: null, attemptCount: 1 });
		},
	);

	it.each(["P1008", "P2002"])(
		"keeps %s intent across a cancelled retry without consuming its failure budget",
		async (code) => {
			const f = await joinedFailureFixture(false, false, code);
			const initialWrites = f.writes();
			f.setAvailable();
			const cancel = new AbortController();
			cancel.abort();
			await expect(
				f.runner({
					...f.current,
					signal: cancel.signal,
					now: new Date("2026-09-07T12:00:31.000Z"),
				}),
			).rejects.toMatchObject({ code: "PUBLICATION_CANCELLED" });
			expect(f.writes()).toBe(initialWrites);
			expect(await f.collect()).toMatchObject({ state: "running", attemptCount: 0 });
			await f.runner({ ...f.current, now: new Date("2026-09-07T12:01:01.000Z") });
			expect(await f.collect()).toMatchObject({ claimToken: null, attemptCount: 1 });
		},
	);
});

describe("native page-worker settlement and fences", { timeout: 30_000 }, () => {
	it.each([
		["P1008", 1],
		["P1008", 2],
		["P2028", 1],
		["P2028", 2],
	] as const)(
		"recovers %s settlement contention after %i failed writes without an hour-long orphan",
		async (code, failures) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const cursors: number[] = [];
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async (input) => {
					cursors.push(input.startIndex);
					if (cursors.length === 2)
						throw Object.assign(new Error("Synthetic provider timeout"), { name: "TimeoutError" });
					return heldWorkerPage(input.startIndex);
				},
			});
			expect(await runner(context)).toMatchObject({ progressed: true });
			const run = await prisma.providerObservationRun.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", activeSlotKey: { not: null } },
			});
			const collect = () =>
				prisma.providerObservationUnit.findFirstOrThrow({
					where: { runId: run.id, phase: "collect" },
				});
			const published = await prisma.jellyfinEpisodeCache.findMany();
			let settlementWrites = 0;
			// Inject only the low-level transaction fault. Claims, rollback, retries,
			// staging, attempt budgets and the production runner all remain real.
			const contended = prisma.$extends({
				query: {
					providerObservationUnit: {
						async updateMany({ args, query }) {
							if (args.data.state === "failed" && ++settlementWrites <= failures)
								throw new Prisma.PrismaClientKnownRequestError("Synthetic transaction contention", {
									code,
									clientVersion: "test",
								});
							return await query(args);
						},
					},
				},
			});
			await expect(
				runner({
					...context,
					prisma: contended as unknown as typeof prisma,
					now: new Date("2026-09-07T12:00:01.000Z"),
				}),
			).resolves.toMatchObject({
				state: "failed",
				reasonCode: "provider-unavailable",
				progressed: false,
			});
			expect(settlementWrites).toBe(failures + 1);
			expect(await collect()).toMatchObject({
				state: "failed",
				claimToken: null,
				cursor: 1,
				completedPages: 1,
				observedRawCount: 1,
				expectedRawCount: 2,
				attemptCount: 1,
				nextAttemptAt: new Date("2026-09-07T12:00:31.000Z"),
			});
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				1,
			);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			expect(await runner({ ...context, now: new Date("2026-09-07T12:00:30.999Z") })).toMatchObject(
				{ progressed: false },
			);
			expect(cursors).toEqual([0, 1]);
			expect(await runner({ ...context, now: new Date("2026-09-07T12:00:31.000Z") })).toMatchObject(
				{ progressed: true },
			);
			expect(cursors).toEqual([0, 1, 1]);
			expect(await collect()).toMatchObject({
				state: "complete",
				cursor: 2,
				observedRawCount: 2,
				attemptCount: 1,
			});
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
		},
	);

	it.each([
		["P1008", 3],
		["P2002", 1],
	] as const)(
		"keeps %s persistence failure explicit and bounded to %i attempts",
		async (code, expectedAttempts) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			let settlementWrites = 0;
			const failure = new Prisma.PrismaClientKnownRequestError("Synthetic persistence failure", {
				code,
				clientVersion: "test",
			});
			const unavailable = prisma.$extends({
				query: {
					providerObservationUnit: {
						async updateMany({ args, query }) {
							if (args.data.state === "failed") {
								settlementWrites++;
								throw failure;
							}
							return await query(args);
						},
					},
				},
			});
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async () => {
					throw Object.assign(new Error("Synthetic provider timeout"), { name: "TimeoutError" });
				},
			});
			const published = await prisma.jellyfinEpisodeCache.findMany();
			await expect(
				runner({ ...context, prisma: unavailable as unknown as typeof prisma }),
			).rejects.toBe(failure);
			expect(settlementWrites).toBe(expectedAttempts);
			expect(
				await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
			).toMatchObject({
				state: "running",
				attemptCount: 0,
				cursor: 0,
				observedRawCount: 0,
				nextAttemptAt: new Date("2026-09-07T13:00:00.000Z"),
			});
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
		},
	);

	it.each([false, true])(
		"keeps rejected-page reset semantics when settlement remains unavailable=%s",
		async (persistent) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			let pages = 0;
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: async (input) => {
					pages++;
					return pages === 1
						? heldWorkerPage(input.startIndex)
						: { startIndex: input.startIndex, totalRecordCount: 2, items: [] };
				},
			});
			expect(await runner(context)).toMatchObject({ progressed: true });
			const published = await prisma.jellyfinEpisodeCache.findMany();
			let writes = 0;
			const failure = new Prisma.PrismaClientKnownRequestError("Synthetic contention", {
				code: "P1008",
				clientVersion: "test",
			});
			const contended = prisma.$extends({
				query: {
					providerObservationUnit: {
						async updateMany({ args, query }) {
							if (args.data.state === "failed" && (++writes === 1 || persistent)) throw failure;
							return await query(args);
						},
					},
				},
			});
			const operation = runner({
				...context,
				prisma: contended as unknown as typeof prisma,
				now: new Date("2026-09-07T12:00:01.000Z"),
			});
			if (persistent) {
				await expect(operation).rejects.toBe(failure);
				expect(writes).toBe(3);
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(1);
			} else {
				await expect(operation).resolves.toMatchObject({
					reasonCode: "coverage-incomplete",
					progressed: false,
				});
				expect(writes).toBe(2);
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(0);
				expect(
					await prisma.providerObservationUnit.findFirstOrThrow({ where: { phase: "collect" } }),
				).toMatchObject({
					state: "failed",
					claimToken: null,
					cursor: 0,
					observedRawCount: 0,
					completedPages: 0,
					expectedRawCount: null,
					attemptCount: 1,
					lastReasonCode: "coverage-incomplete",
				});
			}
			expect(pages).toBe(2);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
		},
	);

	it("keeps a timed-out claim and saved page until exit, then retries the same cursor without overlap", async () => {
		const { prisma, client, context } = await pageWorkerRunnerFixture();
		const timed = heldPageWorker();
		const delayed = heldPageWorker();
		const cursors: number[] = [];
		let activeWorkers = 0;
		const runner = createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () => client as never,
			readPage: async (input) => {
				cursors.push(input.startIndex);
				if (cursors.length === 1) return heldWorkerPage(input.startIndex);
				expect(activeWorkers).toBe(0);
				const control = cursors.length === 2 ? timed : delayed;
				return await runJellyfinEpisodePageWorker(input, {
					timeoutMs: cursors.length === 2 ? 50 : 10000,
					createWorker: () => {
						activeWorkers++;
						control.worker.once("exit", () => {
							activeWorkers--;
						});
						control.entered();
						return control.worker;
					},
				});
			},
		});
		expect(await runner(context)).toMatchObject({ state: "running", progressed: true });
		const run = await prisma.providerObservationRun.findFirstOrThrow({
			where: { activeSlotKey: { not: null } },
		});
		const collect = () =>
			prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: run.id, phase: "collect" },
			});
		const published = await prisma.jellyfinEpisodeCache.findMany();
		let settled = false;
		const pending = runner({ ...context, now: new Date("2026-09-07T12:00:01.000Z") }).finally(
			() => {
				settled = true;
			},
		);
		try {
			await timed.enteredPromise;
			await timed.stoppedPromise;
			expect(settled).toBe(false);
			expect(activeWorkers).toBe(1);
			expect(await collect()).toMatchObject({
				state: "running",
				cursor: 1,
				completedPages: 1,
				observedRawCount: 1,
				expectedRawCount: 2,
				attemptCount: 0,
			});
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				1,
			);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
			timed.worker.emit("message", { status: "page", page: heldWorkerPage(1) });
		} finally {
			timed.worker.emit("exit", 0);
		}
		expect(await pending).toMatchObject({
			state: "failed",
			reasonCode: "provider-unavailable",
			progressed: false,
		});
		expect(activeWorkers).toBe(0);
		expect(timed.worker.terminate).toHaveBeenCalledOnce();
		expect(await collect()).toMatchObject({
			state: "failed",
			claimToken: null,
			cursor: 1,
			completedPages: 1,
			observedRawCount: 1,
			expectedRawCount: 2,
			attemptCount: 1,
			nextAttemptAt: new Date("2026-09-07T12:00:31.000Z"),
		});
		expect(await runner({ ...context, now: new Date("2026-09-07T12:00:30.999Z") })).toMatchObject({
			progressed: false,
		});
		expect(cursors).toEqual([0, 1]);
		settled = false;
		const retry = runner({ ...context, now: new Date("2026-09-07T12:00:31.000Z") }).finally(() => {
			settled = true;
		});
		try {
			await delayed.enteredPromise;
			delayed.worker.emit("message", { status: "page", page: heldWorkerPage(1) });
			await Promise.resolve();
			expect(settled).toBe(false);
			expect(await collect()).toMatchObject({ state: "running", cursor: 1, completedPages: 1 });
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				1,
			);
		} finally {
			delayed.worker.emit("exit", 0);
		}
		expect(await retry).toMatchObject({ state: "running", progressed: true, completedUnits: 1 });
		expect(cursors).toEqual([0, 1, 1]);
		expect(activeWorkers).toBe(0);
		expect(await collect()).toMatchObject({
			state: "complete",
			cursor: 2,
			completedPages: 2,
			observedRawCount: 2,
		});
		expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
			2,
		);
		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
	});

	it.each(["identity", "owner"] as const)(
		"rejects a successful page when %s changes before its worker exits",
		async (change) => {
			const { prisma, client, context } = await pageWorkerRunnerFixture();
			const control = heldPageWorker();
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => client as never,
				readPage: (input) =>
					runJellyfinEpisodePageWorker(input, {
						createWorker: () => {
							control.entered();
							return control.worker;
						},
					}),
			});
			const published = await prisma.jellyfinEpisodeCache.findMany();
			const pending = runner(context);
			try {
				await control.enteredPromise;
				control.worker.emit("message", { status: "page", page: heldWorkerPage(0) });
				if (change === "owner") {
					await prisma.user.create({ data: { id: "user-2", username: "second-owner" } });
					await prisma.serviceInstance.update({
						where: { id: "jellyfin-1" },
						data: { userId: "user-2" },
					});
				} else
					await prisma.serviceInstance.update({
						where: { id: "jellyfin-1" },
						data: { identityGeneration: 2 },
					});
				expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(0);
			} finally {
				control.worker.emit("exit", 0);
			}
			expect(await pending).toMatchObject({ progressed: false });
			expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(0);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(published);
		},
	);
});

async function stagePreparedCommit(
	prisma: ReturnType<typeof createTestPrismaClient>,
	input: FinalizeJellyfinEpisodeRunInput,
	prepared: Extract<PreparedJellyfinEpisodeRun, { kind: "ready" }>,
) {
	const lease = await acquireJellyfinEpisodePreparation(prisma, {
		userId: input.userId,
		instanceId: input.instance.id,
		runId: input.runId,
		generationId: prepared.cacheGenerationId,
		now: new Date(),
	});
	if (!lease) throw new Error("Fixture did not acquire a preparation lease");
	await prepareJellyfinEpisodeGeneration(prisma, {
		userId: input.userId,
		instanceId: input.instance.id,
		runId: input.runId,
		generationId: prepared.cacheGenerationId,
		token: lease.token,
		rows: prepared.publishedRows,
		...(prepared.coveredShowTmdbIds ? { coveredShowTmdbIds: prepared.coveredShowTmdbIds } : {}),
		...(prepared.mappedSeriesProgress && { mappedSeriesProgress: prepared.mappedSeriesProgress }),
		expectedFingerprint: prepared.contentFingerprint,
		observedAt: prepared.observedAt,
		now: new Date(),
	});
	return { ...prepared, episodePreparationToken: lease.token };
}

describe("native inventory independence from Jellyfin watch finalization", {
	timeout: 30_000,
}, () => {
	it.each(["active", "malformed", "other-scope"] as const)(
		"keeps the original head and run when a %s replay record cannot publish yet",
		async (state) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			};
			const collect = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: seed.run.id, phase: "collect" },
			});
			const record =
				state === "malformed"
					? '{"version":0}'
					: JSON.stringify({
							version: 1,
							collectUnitId: state === "other-scope" ? "unrelated-unit" : collect.id,
							...(state === "active"
								? {
										state: "collecting",
										deadlineMs: input.now.getTime() + 60_000,
										rowBudget: 100,
										completedPages: 0,
										cursor: 0,
										expectedRawCount: null,
										collectRawCount: null,
										lease: null,
									}
								: { state: "original", reason: "deadline" }),
						});
			const before = await finalizerState(prisma, seed.run.id);
			expect(await prepareJellyfinEpisodeRun(input)).toMatchObject({ kind: "ready" });
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id, phase: "verify" },
				data: { jellyfinReplayState: record },
			});

			expect(await prepareJellyfinEpisodeRun(input)).toEqual({
				kind: state === "active" ? "replay-pending" : "not-published",
				...(state === "active" ? {} : { guardReason: "replay-state" }),
			});
			expect(await finalizeJellyfinEpisodeRun(input)).toEqual({
				published: false,
				itemCount: 0,
				...(state === "active" && { replayPending: true }),
			});
			expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
			expect(
				await prisma.providerObservationUnit.findFirst({
					where: { runId: seed.run.id, phase: "verify" },
					select: { jellyfinReplayState: true },
				}),
			).toEqual({ jellyfinReplayState: record });
		},
	);

	it("fences a prepared publication when the replay later settles back to the original pair", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready") throw new Error("Fixture did not project a generation");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		const before = await finalizerState(prisma, seed.run.id);
		const collect = await prisma.providerObservationUnit.findFirstOrThrow({
			where: { runId: seed.run.id, phase: "collect" },
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id, phase: "verify" },
			data: {
				jellyfinReplayState: JSON.stringify({
					version: 1,
					collectUnitId: collect.id,
					state: "original",
					reason: "deadline",
				}),
			},
		});
		expect(
			await prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, prepared)),
		).toEqual({ published: false, itemCount: 0 });
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
		const fresh = await prepareJellyfinEpisodeRun(input);
		expect(fresh.kind).toBe("ready");
		if (fresh.kind === "ready") expect(fresh.unitFingerprint).not.toBe(prepared.unitFingerprint);
	});

	it.each(["collect", "verify"] as const)(
		"reserves one durable scope replay for a %s deficit without changing accepted evidence",
		async (repeatPhase) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { createdAt: seed.attempt.attemptedAt },
			});
			await addStagePair(prisma, seed.run.id, {
				jellyfinId: "scope-extra",
				seriesId: "series-1",
				episodeNumber: 2,
			});
			await prisma.jellyfinEpisodeObservationStage.deleteMany({
				where: { runId: seed.run.id, pass: "collect", jellyfinId: "scope-extra" },
			});
			if (repeatPhase === "collect") {
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id },
					data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
				});
			} else {
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id, phase: "verify" },
					data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
				});
			}
			const units = await prisma.providerObservationUnit.findMany({
				where: { runId: seed.run.id },
			});
			const collect = units.find((unit) => unit.phase === "collect")!;
			const verify = units.find((unit) => unit.phase === "verify")!;
			const repeated = await prisma.jellyfinEpisodeObservationExclusion.create({
				data: {
					runId: seed.run.id,
					unitId: repeatPhase === "collect" ? collect.id : verify.id,
					userKeyDigest: hash(["jellyfin-user", seed.scopes[0]!.userId]),
					pass: repeatPhase,
					jellyfinId: "episode-1",
					reason: "repeated-episode:1:agrees",
				},
			});
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
				testHooks: { commitClock: () => seed.attempt.attemptedAt },
			};
			await prisma.jellyfinEpisodeObservationExclusion.update({
				where: { id: repeated.id },
				data: { reason: "repeated-episode:1:conflicts" },
			});
			const conflicting = await prepareJellyfinEpisodeRun({ ...input, allowScopeReplay: true });
			expect(conflicting).toMatchObject({ kind: "ready" });
			if (conflicting.kind !== "ready") throw new Error("Conflict must preserve original evidence");
			expect(conflicting.replayEligible).toBeUndefined();
			expect(
				await prisma.$transaction((tx) =>
					reserveJellyfinEpisodeScopeReplay(tx, input, conflicting),
				),
			).toBe(false);
			await prisma.jellyfinEpisodeObservationExclusion.update({
				where: { id: repeated.id },
				data: { reason: "repeated-episode:1:agrees" },
			});
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready") throw new Error("Fixture did not prepare incomplete evidence");
			expect(prepared.nativePublication?.receipts[0]?.exact).toBe(false);
			const before = await finalizerState(prisma, seed.run.id);
			const reserve = (now: Date, userId = input.userId) =>
				prisma.$transaction((tx) =>
					reserveJellyfinEpisodeScopeReplay(
						tx,
						{ ...input, userId, testHooks: { commitClock: () => now } },
						prepared,
					),
				);
			expect(await reserve(input.now, "wrong-owner")).toBe(false);
			await prisma.cacheRefreshStatus.update({
				where: { id: before.status.id },
				data: { lastAttemptResult: "in_progress:replacement" },
			});
			expect(await reserve(input.now)).toBe(false);
			await prisma.cacheRefreshStatus.update({
				where: { id: before.status.id },
				data: { lastAttemptResult: before.status.lastAttemptResult },
			});
			const beforeReservation = await finalizerState(prisma, seed.run.id);
			expect(await reserve(new Date(input.now.getTime() + 30 * 60_000))).toBe(false);
			expect(await reserve(input.now)).toBe(true);
			expect(await reserve(input.now)).toBe(false);
			const saved = await prisma.providerObservationUnit.findUniqueOrThrow({
				where: { id: verify.id },
			});
			expect(JSON.parse(saved.jellyfinReplayState!)).toMatchObject({
				version: 1,
				collectUnitId: collect.id,
				state: "collecting",
				lease: null,
				cursor: 0,
			});
			expect(saved).toMatchObject({
				state: verify.state,
				cursor: verify.cursor,
				attemptCount: verify.attemptCount,
				observedRawCount: verify.observedRawCount,
				updatedAt: verify.updatedAt,
			});
			expect(
				await prisma.providerObservationUnit.findUnique({ where: { id: collect.id } }),
			).toEqual(collect);
			expect(await finalizerState(prisma, seed.run.id)).toEqual(beforeReservation);
		},
	);

	it.each([false, true])(
		"checks bounded replay for equal-cardinality substitutions (watch drift=%s)",
		async (watchDrift) => {
			const prisma = await database();
			const now = new Date("2026-09-07T00:01:00.000Z");
			const seed = await completeFinalizerFixture(prisma, now);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { createdAt: new Date(now.getTime() - 60_000) },
			});
			await addStagePair(prisma, seed.run.id, {
				jellyfinId: "collect-only",
				seriesId: "series-1",
				episodeNumber: 2,
				played: false,
			});
			await prisma.jellyfinEpisodeObservationStage.updateMany({
				where: { runId: seed.run.id, pass: "verify", jellyfinId: "collect-only" },
				data: { jellyfinId: "verify-only", episodeNumber: 3 },
			});
			if (watchDrift) {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1" },
					data: { playCount: 2 },
				});
			}
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now,
				allowScopeReplay: true as const,
				testHooks: { commitClock: () => now },
			};
			const before = await finalizerState(prisma, seed.run.id);
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready") throw new Error("Fixture did not prepare original evidence");
			const receipt = prepared.nativePublication?.receipts[0];
			expect(receipt).toMatchObject({ expectedRawCount: 2, observedRawCount: 2, exact: false });
			expect(JSON.parse(receipt!.diagnosticsJson!)).toMatchObject({
				collectUnits: 1,
				verifyUnits: 1,
				collectStageRows: 2,
				verifyStageRows: 2,
				expectedCountsMatch: true,
				missingVerifyCoordinates: 1,
				verifyOnlyCoordinates: 1,
				changedObservationCoordinates: watchDrift ? 1 : 0,
				invalidCollectRows: 0,
				invalidVerifyRows: 0,
				duplicateCollectCoordinates: 0,
				duplicateVerifyCoordinates: 0,
				conflictedCoordinates: 0,
				excludedRows: 0,
			});
			expect(prepared.publishedRows).toEqual([
				expect.objectContaining({ jellyfinId: "episode-1", watched: true }),
			]);
			expect(prepared.replayEligible).toBe(watchDrift ? undefined : true);
			const reserve = () =>
				prisma.$transaction((tx) => reserveJellyfinEpisodeScopeReplay(tx, input, prepared));
			expect(await reserve()).toBe(!watchDrift);
			expect(await reserve()).toBe(false);
			const verify = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: seed.run.id, phase: "verify" },
			});
			if (watchDrift) expect(verify.jellyfinReplayState).toBeNull();
			else expect(JSON.parse(verify.jellyfinReplayState!)).toMatchObject({ state: "collecting" });
			expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
		},
	);

	it("rejects replay for a full-count substitution with a globally conflicted verify-only ID", async () => {
		const prisma = await database();
		const now = new Date("2026-09-07T00:00:00.000Z");
		const seed = await completeFinalizerFixture(prisma, now);
		const scopes = [
			...seed.scopes,
			{ userId: "user-2", userName: "Second User", libraryId: "library-1" },
		];
		const stable = { jellyfinId: "episode-1", played: true, playCount: 1, lastPlayedAt: now };
		const unwatched = { played: false, playCount: 0, lastPlayedAt: null };
		const { run } = await replaceRunWithV3Scopes(
			prisma,
			scopes,
			{
				"user-1": [stable, { ...unwatched, jellyfinId: "scope-original" }],
				"user-2": [stable, { ...unwatched, jellyfinId: "scope-collision" }],
			},
			now,
		);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		await prisma.providerObservationRun.update({
			where: { id: run.id },
			data: { createdAt: now },
		});
		const originalUser = hash(["jellyfin-user", scopes[0]!.userId]);
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: {
				runId: run.id,
				pass: "verify",
				userKeyDigest: originalUser,
				jellyfinId: "scope-original",
			},
			data: { jellyfinId: "scope-collision", episodeNumber: 3 },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: run.id,
			scopes,
			attempt: seed.attempt,
			now,
			allowScopeReplay: true as const,
			testHooks: { commitClock: () => now },
		};
		const before = await finalizerState(prisma, run.id);
		const prepared = await prepareJellyfinEpisodeRun(input);
		if (prepared.kind !== "ready") throw new Error("Fixture did not prepare original evidence");
		const receipt = prepared.nativePublication?.receipts.find(
			(receipt) => receipt.userKeyDigest === originalUser,
		);
		expect(receipt).toMatchObject({ expectedRawCount: 2, observedRawCount: 2, exact: false });
		expect(JSON.parse(receipt!.diagnosticsJson!)).toMatchObject({
			collectStageRows: 2,
			verifyStageRows: 2,
			expectedCountsMatch: true,
			missingVerifyCoordinates: 1,
			verifyOnlyCoordinates: 1,
			conflictedCoordinates: 1,
		});
		expect(prepared.replayEligible).toBeUndefined();
		expect(
			await prisma.$transaction((tx) => reserveJellyfinEpisodeScopeReplay(tx, input, prepared)),
		).toBe(false);
		expect(prepared.publishedRows).toEqual([
			expect.objectContaining({ jellyfinId: "episode-1", watched: true }),
		]);
		expect(await finalizerState(prisma, run.id)).toEqual(before);
	});

	it.each(["none", "same-user", "cross-user", "activated-sibling-conflict"] as const)(
		"reserves, dispatches and publishes replay or original evidence (conflict=%s)",
		async (conflict) => {
			const prisma = await database();
			const now = new Date();
			const seed = await completeFinalizerFixture(prisma, now);
			const scopes = [
				...seed.scopes,
				{ userId: "user-2", userName: "Second User", libraryId: "library-1" },
			];
			const activatedConflict = conflict === "activated-sibling-conflict";
			if (activatedConflict)
				scopes.push({ userId: "user-3", userName: "Third User", libraryId: "library-1" });
			const { run } = await replaceRunWithV3Scopes(
				prisma,
				scopes,
				{
					"user-1": [{ jellyfinId: "episode-1", played: true, playCount: 1, lastPlayedAt: now }],
					"user-2": activatedConflict
						? [
								{ jellyfinId: "episode-2", played: false, playCount: 0, lastPlayedAt: null },
								{ jellyfinId: "sibling-positive", played: true, playCount: 1, lastPlayedAt: now },
							]
						: [{ jellyfinId: "episode-2", played: true, playCount: 1, lastPlayedAt: now }],
					"user-3": [{ jellyfinId: "episode-2", played: false, playCount: 0, lastPlayedAt: null }],
				},
				now,
			);
			if (activatedConflict)
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: {
						runId: run.id,
						userKeyDigest: hash(["jellyfin-user", "user-3"]),
						jellyfinId: "episode-2",
					},
					data: { episodeNumber: 3 },
				});
			const affected = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: run.id, phase: "verify", scopeKey: "verify:user-1:library-1" },
			});
			const sibling = await prisma.jellyfinEpisodeObservationStage.findFirstOrThrow({
				where: {
					runId: run.id,
					pass: "verify",
					jellyfinId: "episode-2",
					userKeyDigest: hash(["jellyfin-user", "user-2"]),
				},
			});
			const { id: _id, ...row } = sibling;
			await prisma.jellyfinEpisodeObservationStage.create({
				data: { ...row, unitId: affected.id, userKeyDigest: hash(["jellyfin-user", "user-1"]) },
			});
			await prisma.providerObservationUnit.update({
				where: { id: affected.id },
				data: { expectedRawCount: 2, observedRawCount: 2, cursor: 2 },
			});
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "verified-provider" },
			});
			await prisma.providerObservationRun.update({
				where: { id: run.id },
				data: { createdAt: now },
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			const context = {
				prisma,
				instance,
				now,
				encryptor: { decrypt: () => "synthetic" },
				log: { info() {}, warn() {}, error() {} } as never,
			};
			const readPage = vi.fn(async ({ startIndex }: { startIndex: number }) => {
				const page = heldWorkerPage(startIndex);
				const episode = page.items[0];
				if (
					episode &&
					!episode.excludedReason &&
					(conflict === "same-user" ||
						((conflict === "cross-user" || activatedConflict) && startIndex === 1))
				) {
					episode.episodeNumber = 1;
					episode.played = true;
				}
				return page;
			});
			const createRunner = () =>
				createJellyfinEpisodeWorkItemRunner({
					createClient: () =>
						({
							getUsers: async () =>
								scopes.map(({ userId, userName }) => ({ id: userId, name: userName })),
							getLibraries: async () => [{ id: "library-1" }],
						}) as never,
					readPage,
				});
			const original = await prisma.jellyfinEpisodeCache.findMany();
			expect(await createRunner()(context)).toMatchObject({ state: "running", progressed: true });
			expect(readPage).not.toHaveBeenCalled();
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(original);
			for (const _ of [0, 1, 0, 1]) {
				expect(await createRunner()(context)).toMatchObject({ state: "running", progressed: true });
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(original);
			}
			expect(readPage.mock.calls.map(([input]) => input.startIndex)).toEqual([0, 1, 0, 1]);
			const readSibling = () =>
				prisma.providerObservationUnit.findMany({
					where: { runId: run.id, scopeKey: { not: { contains: ":user-1:" } } },
					orderBy: { ordinal: "asc" },
				});
			const siblingBefore = await readSibling();
			if (conflict !== "none") {
				expect(await createRunner()(context)).toMatchObject({ state: "running", progressed: true });
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(original);
				const verify = await prisma.providerObservationUnit.findFirstOrThrow({
					where: { id: affected.id },
				});
				expect(JSON.parse(verify.jellyfinReplayState!)).toMatchObject({
					state: "original",
					reason: "coverage",
				});
				expect(
					await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } }),
				).toBe(activatedConflict ? 13 : 9);
				expect(await readSibling()).toEqual(siblingBefore);
			}
			expect(await createRunner()(context)).toMatchObject({
				state: "complete",
				publishedItemCount: 2,
			});
			expect(
				await prisma.jellyfinEpisodeCache.findMany({
					orderBy: { episodeNumber: "asc" },
					select: { jellyfinId: true, watched: true },
				}),
			).toEqual([
				{ jellyfinId: "episode-1", watched: conflict !== "none" },
				{ jellyfinId: activatedConflict ? "sibling-positive" : "episode-2", watched: true },
			]);
			expect(
				await readCompletedJellyfinEpisodePublication(prisma, {
					userId: "user-1",
					instanceId: instance.id,
					runId: run.id,
					attempt: seed.attempt,
					inlineV3: true,
				}),
			).toBe(2);
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				0,
			);
		},
	);

	async function replayFixture(rowBudget = 4) {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const run = await prisma.providerObservationRun.findUniqueOrThrow({
			where: { id: seed.run.id },
			include: { units: true },
		});
		const collect = run.units.find((unit) => unit.phase === "collect")!;
		const verify = run.units.find((unit) => unit.phase === "verify")!;
		const now = seed.attempt.attemptedAt;
		await prisma.providerObservationUnit.update({
			where: { id: verify.id },
			data: {
				jellyfinReplayState: JSON.stringify({
					version: 1,
					collectUnitId: collect.id,
					state: "collecting",
					rowBudget,
					completedPages: 0,
					deadlineMs: now.getTime() + 30 * 60_000,
					cursor: 0,
					expectedRawCount: null,
					collectRawCount: null,
					lease: null,
				}),
			},
		});
		const input = {
			prisma,
			authority: createProviderPublicationAuthority(instance),
			attempt: seed.attempt,
			runId: run.id,
			catalogKey: run.parentGenerationId!,
			scopes: seed.scopes,
		};
		const readState = async () =>
			JSON.parse(
				(
					await prisma.providerObservationUnit.findUniqueOrThrow({
						where: { id: verify.id },
					})
				).jellyfinReplayState!,
			);
		return { input, now, prisma, run, collect, verify, readState };
	}

	it("reclaims a replay page after lease expiry and stages one complete independent pair", async () => {
		const { input, now, prisma, run, readState } = await replayFixture();
		input.attempt = {
			...input.attempt,
			resultMarker: "in_progress:123e4567-e89b-42d3-a456-426614174000",
		};
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: input.attempt.resultMarker },
		});
		const before = await finalizerState(prisma, run.id);
		const first = await claimJellyfinEpisodeReplayPage(input, now);
		if (first.kind !== "claimed") throw new Error("Expected initial lease");
		expect(await claimJellyfinEpisodeReplayPage(input, now)).toMatchObject({ kind: "busy" });
		await reconcileInterruptedProviderCacheRefreshAttempts(prisma, { now: () => now });
		expect((await finalizerState(prisma, run.id)).status.lastAttemptResult).toBe(
			input.attempt.resultMarker,
		);
		const restartedAt = new Date(first.claim.untilMs);
		const replacement = await claimJellyfinEpisodeReplayPage(input, restartedAt);
		if (replacement.kind !== "claimed") throw new Error("Expected replacement lease");
		expect(replacement.claim).toMatchObject({ phase: "collect", cursor: 0 });
		expect(
			await stageJellyfinEpisodeReplayPage(input, first.claim, heldWorkerPage(0), restartedAt),
		).toBe("stale");
		expect(
			await stageJellyfinEpisodeReplayPage(
				input,
				replacement.claim,
				heldWorkerPage(0),
				restartedAt,
			),
		).toBe("advanced");
		expect(await readState()).toMatchObject({ state: "collecting", cursor: 1, lease: null });

		for (const [phase, cursor] of [
			["collect", 1],
			["verify", 0],
			["verify", 1],
		] as const) {
			const result = await claimJellyfinEpisodeReplayPage(input, restartedAt);
			if (result.kind !== "claimed") throw new Error("Expected continuation lease");
			expect(result.claim).toMatchObject({ phase, cursor });
			expect(
				await stageJellyfinEpisodeReplayPage(
					input,
					result.claim,
					heldWorkerPage(cursor),
					restartedAt,
				),
			).toBe(phase === "verify" && cursor === 1 ? "selected" : "advanced");
		}
		expect(await readState()).toMatchObject({ state: "selected", rawCount: 2 });
		await reconcileInterruptedProviderCacheRefreshAttempts(prisma, { now: () => restartedAt });
		expect((await finalizerState(prisma, run.id)).status.lastAttemptResult).toBe(
			input.attempt.resultMarker,
		);

		const prepare = () =>
			prepareJellyfinEpisodeRun({
				prisma,
				runId: run.id,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				scopes: input.scopes,
				attempt: input.attempt,
				now,
			});
		expect(await prepare()).toMatchObject({
			kind: "ready",
			publishedRows: [{ jellyfinId: "episode-1" }, { jellyfinId: "episode-2" }],
			nativePublication: { receipts: [{ exact: true, expectedRawCount: 2, observedRawCount: 2 }] },
		});
		const after = await finalizerState(prisma, run.id);
		expect(after.stages.filter((row) => row.pass.endsWith("-replay"))).toHaveLength(4);
		expect({
			...after,
			stages: after.stages.filter((row) => !row.pass.endsWith("-replay")),
		}).toEqual(before);
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId: run.id, pass: "verify-replay", jellyfinId: "episode-2" },
			data: { played: true },
		});
		expect(await prepare()).toMatchObject({ kind: "replay-rejected" });
	});

	it.each([
		"capacity",
		"changed-total",
		"duplicate",
		"cross-library",
		"transport",
		"deadline",
	] as const)("falls back to the original evidence on replay %s", async (failure) => {
		const { input, now, prisma, run, collect, readState } = await replayFixture(
			failure === "capacity" ? 2 : 4,
		);
		const first = await claimJellyfinEpisodeReplayPage(input, now);
		if (first.kind !== "claimed") throw new Error("Expected replay lease");
		const stage = async (page: JellyfinEpisodeItemsPage | null, date = now) =>
			await stageJellyfinEpisodeReplayPage(input, first.claim, page, date);
		if (failure === "deadline") {
			expect(await stage(heldWorkerPage(0), new Date(now.getTime() + 30 * 60_000))).toBe(
				"fallback",
			);
		} else if (failure === "capacity") {
			expect(await stage(heldWorkerPage(0))).toBe("fallback");
		} else if (failure === "transport") {
			expect(await stage(null)).toBe("fallback");
		} else if (failure === "cross-library") {
			const sibling = await prisma.providerObservationUnit.create({
				data: {
					runId: run.id,
					phase: "collect",
					ordinal: 10,
					state: "complete",
					scopeKey: "collect:user-1:library-2",
					scopeDigest: "another-scope",
					expectedTargets: 1,
				},
			});
			const original = await prisma.jellyfinEpisodeObservationStage.findFirstOrThrow({
				where: { runId: run.id, unitId: collect.id },
			});
			const { id: _id, ...row } = original;
			await prisma.jellyfinEpisodeObservationStage.create({
				data: { ...row, unitId: sibling.id, jellyfinId: "sibling-only" },
			});
			const page = heldWorkerPage(0);
			page.items[0]!.id = "sibling-only";
			expect(await stage(page)).toBe("fallback");
		} else {
			expect(await stage(heldWorkerPage(0))).toBe("advanced");
			const next = await claimJellyfinEpisodeReplayPage(input, now);
			if (next.kind !== "claimed") throw new Error("Expected continuation lease");
			const page = heldWorkerPage(1);
			if (failure === "changed-total") page.totalRecordCount = 3;
			else page.items[0]!.id = heldWorkerPage(0).items[0]!.id;
			expect(await stageJellyfinEpisodeReplayPage(input, next.claim, page, now)).toBe("fallback");
		}
		expect(await readState()).toMatchObject({
			state: "original",
			reason: failure === "deadline" || failure === "transport" ? failure : "coverage",
		});
		expect(await claimJellyfinEpisodeReplayPage(input, now)).toEqual({ kind: "none" });
		if (failure === "duplicate") {
			expect(
				await prisma.jellyfinEpisodeObservationStage.count({
					where: { runId: run.id, pass: "collect-replay" },
				}),
			).toBe(1);
			expect(
				await prepareJellyfinEpisodeRun({
					prisma,
					runId: run.id,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					scopes: input.scopes,
					attempt: input.attempt,
					now,
				}),
			).toMatchObject({
				kind: "ready",
				publishedRows: [{ jellyfinId: "episode-1" }],
				nativePublication: {
					receipts: [{ exact: true, expectedRawCount: 1, observedRawCount: 1 }],
				},
			});
		}
	});

	it("prepares a complete V3 run without changing visible publication", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		};
		const before = await finalizerState(prisma, seed.run.id);

		const prepared = await prepareJellyfinEpisodeRun(input);

		expect(prepared.kind).toBe("ready");
		if (prepared.kind === "ready") {
			expect(prepared.nativePublication?.receipts).toHaveLength(1);
			expect(JSON.parse(prepared.nativePublication!.receipts[0]!.diagnosticsJson!)).toMatchObject({
				version: 1,
				collectUnits: 1,
				verifyUnits: 1,
				collectStageRows: 1,
				verifyStageRows: 1,
				expectedCountsMatch: true,
				excludedRows: 0,
				changedObservationCoordinates: 0,
			});
			expect(prepared.nativePublication!.receipts[0]!.exact).toBe(true);
		}
		if (prepared.kind === "ready")
			expect(decodeJellyfinEpisodeGenerationMetadata(prepared.generationMetadata)).toMatchObject({
				ok: true,
				metadata: { version: 4, storage: "generation-scoped", sourceVersion: 3 },
			});
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
		expect(
			await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: "jellyfin-1" },
			}),
		).toBeNull();
	});

	it("defers an oversized completed stage before allocating its rows or changing last-good", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id, ordinal: 0 },
			data: {
				expectedRawCount: 600_001,
				observedRawCount: 600_001,
				cursor: 600_001,
				completedPages: 301,
			},
		});
		const before = await finalizerState(prisma, seed.run.id);
		const stageReader = vi.spyOn(prisma.jellyfinEpisodeObservationStage, "findMany");
		const prepared = await prepareJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		});
		expect(prepared.kind).toBe("not-published");
		expect(stageReader).not.toHaveBeenCalled();
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
	});

	it("preserves an exact V3 projection across ordered stage cursor pages", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const units = await prisma.providerObservationUnit.findMany({ where: { runId: seed.run.id } });
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { expectedRawCount: 1_001, observedRawCount: 1_001, cursor: 1_001 },
		});
		for (const unit of units) {
			await prisma.jellyfinEpisodeObservationStage.createMany({
				data: Array.from({ length: 1_000 }, (_, index) => ({
					runId: seed.run.id,
					unitId: unit.id,
					userKeyDigest: hash(["jellyfin-user", "user-1"]),
					pass: unit.phase,
					jellyfinId: `synthetic-${index + 2}`,
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: index + 2,
					title: "Synthetic",
					played: true,
					playCount: 1,
					lastPlayedAt: seed.attempt.attemptedAt,
					userName: "",
				})),
			});
		}
		const stageReader = vi.spyOn(prisma.jellyfinEpisodeObservationStage, "findMany");
		const prepared = await prepareJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		});
		expect(prepared.kind).toBe("ready");
		if (prepared.kind !== "ready") return;
		expect(prepared.publishedRows).toHaveLength(1_001);
		expect(stageReader).not.toHaveBeenCalled();
		expect(decodeJellyfinEpisodeGenerationMetadata(prepared.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 4, itemCount: 1_001, publicationLevel: "authoritative" },
		});
	});

	it.skipIf(process.env.JELLYFIN_LOADED_BENCH !== "1")(
		"prepares a synthetic QA-sized V3 stage within the worker memory budget",
		{ timeout: 3_600_000 },
		async () => {
			const started = performance.now();
			let peakRss = process.memoryUsage().rss;
			const sample = setInterval(() => {
				peakRss = Math.max(peakRss, process.memoryUsage().rss);
			}, 250);
			try {
				const prisma = await database();
				const seed = await completeFinalizerFixture(prisma);
				await bindV3Fixture(prisma, seed.run.id);
				await prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
				});
				const rowsPerPass = 248_928;
				const units = await prisma.providerObservationUnit.findMany({
					where: { runId: seed.run.id },
				});
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id },
					data: {
						expectedRawCount: rowsPerPass,
						observedRawCount: rowsPerPass,
						cursor: rowsPerPass,
					},
				});
				for (const unit of units) {
					for (let first = 1; first < rowsPerPass; first += 500) {
						const count = Math.min(500, rowsPerPass - first);
						await prisma.jellyfinEpisodeObservationStage.createMany({
							data: Array.from({ length: count }, (_, offset) => {
								const ordinal = first + offset;
								return {
									runId: seed.run.id,
									unitId: unit.id,
									userKeyDigest: hash(["jellyfin-user", "user-1"]),
									pass: unit.phase,
									jellyfinId: `synthetic-${ordinal}`,
									seriesId: "series-1",
									seasonNumber: Math.floor(ordinal / 1_000) + 1,
									episodeNumber: (ordinal % 1_000) + 1,
									title: "Synthetic episode with bounded title length",
									played: true,
									playCount: 1,
									lastPlayedAt: seed.attempt.attemptedAt,
									userName: "",
								};
							}),
						});
					}
				}
				const prepared = await prepareJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				});
				peakRss = Math.max(peakRss, process.memoryUsage().rss);
				expect(prepared.kind).toBe("ready");
				if (prepared.kind !== "ready") return;
				expect(prepared.publishedRows).toHaveLength(rowsPerPass);
				expect(
					await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
				).toBe(497_856);
				process.stdout.write(
					`JELLYFIN_LOADED_BENCH stageRows=497856 projectedRows=${prepared.publishedRows.length} peakRssMiB=${Math.ceil(peakRss / 1_048_576)} elapsedSeconds=${Math.ceil((performance.now() - started) / 1_000)}\n`,
				);
				expect(peakRss).toBeLessThan(2.5 * 1_024 ** 3);
			} finally {
				clearInterval(sample);
			}
		},
	);

	it("commits only a verified prepared V3 generation", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready") throw new Error("Fixture did not project a generation");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		if (prepared.kind !== "ready" || !prepared.nativePublication)
			throw new Error("Fixture did not prepare V3 publication");
		await prisma.jellyfinEpisodeCache.create({
			data: {
				instanceId: input.instance.id,
				showTmdbId: 1000,
				seasonNumber: 1,
				episodeNumber: 1,
				jellyfinId: "legacy-row",
				title: "Synthetic last-good row",
				watched: true,
				watchedByUsers: "[]",
				connectionGeneration: 1,
				identityGeneration: 1,
			},
		});
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		const advertised = JSON.parse(prepared.generationMetadata) as Record<string, unknown>;
		const inconsistent = {
			...prepared,
			generationMetadata: JSON.stringify({ ...advertised, contentFingerprint: "0".repeat(64) }),
		};
		expect(
			await prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, inconsistent)),
		).toEqual({ published: false, itemCount: 0 });

		const result = await prisma.$transaction((tx) =>
			commitPreparedJellyfinEpisodeRun(tx, input, prepared),
		);

		expect(result).toEqual({ published: true, itemCount: 1 });
		expect(
			await prisma.jellyfinEpisodeCache.findMany({
				where: { instanceId: input.instance.id },
				select: { jellyfinId: true },
			}),
		).toContainEqual({ jellyfinId: "legacy-row" });
		expect(
			await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: "jellyfin-1" },
			}),
		).toMatchObject({ activeRunId: seed.run.id });
		expect(
			await prisma.providerObservationRun.findUnique({ where: { id: seed.run.id } }),
		).toMatchObject({ state: "complete", activeSlotKey: null });
		expect(
			await readCompletedJellyfinEpisodePublication(prisma, {
				userId: input.userId,
				instanceId: input.instance.id,
				runId: input.runId,
				attempt: input.attempt,
			}),
		).toBe(1);
		const scoped = await readOwnedJellyfinEpisodeDisplaySources({
			prisma,
			userId: input.userId,
			instances: [{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" }],
			showTmdbIds: [prepared.publishedRows[0]!.showTmdbId],
			now: seed.attempt.attemptedAt,
		});
		expect(scoped.sources[0]?.rows).toHaveLength(1);
		expect(scoped.providerStatus?.sources[0]?.status.availability).toBe("current");
		const instanceForHealth = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: input.instance.id },
			select: { id: true, label: true, createdAt: true },
		});
		const health = await readOwnedJellyfinCacheHealthSources({
			prisma,
			userId: input.userId,
			instances: [{ ...instanceForHealth, service: "JELLYFIN" }],
			now: seed.attempt.attemptedAt,
		});
		expect(health.find((entry) => entry.item.cacheType === "jellyfin_episode")?.item).toMatchObject(
			{
				lastResult: "success",
				itemCount: 1,
			},
		);
		const receipt = await prisma.jellyfinEpisodeGenerationShowReceipt.findFirstOrThrow({
			where: { instanceId: input.instance.id, generationId: prepared.cacheGenerationId },
		});
		await prisma.jellyfinEpisodeGenerationShowReceipt.update({
			where: { id: receipt.id },
			data: { contentFingerprint: "0".repeat(64) },
		});
		const damaged = await readOwnedJellyfinEpisodeDisplaySources({
			prisma,
			userId: input.userId,
			instances: [{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" }],
			showTmdbIds: [prepared.publishedRows[0]!.showTmdbId],
			now: seed.attempt.attemptedAt,
		});
		expect(damaged.providerStatus?.sources[0]?.status).toMatchObject({
			availability: "partial",
			evidence: "positive-only",
		});
		expect(damaged.sources[0]?.rows).toEqual([]);
	});

	it.each([
		"verification-removal",
		"collection-overlap",
		"played-conflict",
		"legacy-overlap",
	] as const)(
		"publishes stable mapped progress after a neighboring episode mismatch: %s",
		async (scenario) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", tmdbId: 42 },
			});
			await prisma.jellyfinCache.createMany({
				data: [
					{ ...parentRow, tmdbId: 43, jellyfinId: "neighbor-series" },
					{ ...parentRow, tmdbId: 44, jellyfinId: "unobserved-series" },
				],
			});
			await rewriteAuthoritativeParent(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			if (scenario === "verification-removal") {
				await addStagePair(prisma, seed.run.id, {
					jellyfinId: "stable-unwatched",
					seriesId: "series-1",
					episodeNumber: 2,
					played: false,
				});
				await addStagePair(prisma, seed.run.id, {
					jellyfinId: "neighbor-unwatched",
					seriesId: "neighbor-series",
					played: false,
				});
				await prisma.jellyfinEpisodeObservationStage.deleteMany({
					where: {
						runId: seed.run.id,
						pass: "verify",
						jellyfinId: "neighbor-unwatched",
					},
				});
				await prisma.providerObservationUnit.updateMany({
					where: {
						runId: seed.run.id,
						phase: "collect",
					},
					data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
				});
			} else {
				await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id },
					data: {
						state: "pending",
						claimToken: null,
						nextAttemptAt: null,
						completedAt: null,
						cursor: 0,
						expectedRawCount: null,
						observedRawCount: 0,
						completedPages: 0,
					},
				});
				await prisma.providerObservationRun.update({
					where: { id: seed.run.id },
					data: { state: "running", completedUnits: 0, completedWork: 0 },
				});
				const watched = {
					id: "episode-1",
					type: "Episode" as const,
					name: "Pilot",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					playCount: null,
					lastPlayedDate: null,
				};
				const unwatched = { ...watched, id: "stable-unwatched", episodeNumber: 2, played: false };
				const other = { ...unwatched, id: "other-unwatched", seriesId: "unobserved-series" };
				const neighbor = { ...unwatched, id: "neighbor-unwatched", seriesId: "neighbor-series" };
				const pages = [
					{ phase: "collect", startIndex: 0, items: [watched, unwatched] },
					{
						phase: "collect",
						startIndex: 2,
						items: [{ ...unwatched, played: scenario === "played-conflict" }, other],
					},
					{ phase: "verify", startIndex: 0, items: [watched, unwatched, other, neighbor] },
				];
				for (const [index, page] of pages.entries()) {
					const now = new Date(seed.attempt.attemptedAt.getTime() - (3 - index) * 11_000);
					const claim = await claimObservationUnit(prisma, {
						runId: seed.run.id,
						now,
						claimToken: `mapped-page-${index}`,
					});
					expect(claim).toMatchObject({ phase: page.phase, cursor: page.startIndex });
					await expect(
						stageJellyfinEpisodePage(
							prisma,
							claim!,
							seed.scopes[0]!,
							{ startIndex: page.startIndex, totalRecordCount: 4, items: page.items },
							now,
						),
					).resolves.toBe(true);
				}
			}
			if (scenario === "legacy-overlap") {
				await prisma.jellyfinEpisodeObservationExclusion.deleteMany({
					where: { runId: seed.run.id },
				});
			}
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			};
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready")
				throw new Error("Fixture did not prepare the positive publication");
			expect(prepared.coveredShowTmdbIds).toBeNull();
			expect(prepared.publishedRows).toMatchObject([
				{ showTmdbId: 42, episodeNumber: 1, watched: true },
			]);
			expect([...(prepared.mappedSeriesProgress?.keys() ?? [])]).toEqual(
				{
					"played-conflict": [44],
					"collection-overlap": [42, 44],
					"verification-removal": [42],
					"legacy-overlap": [],
				}[scenario],
			);

			const staged = await stagePreparedCommit(prisma, input, prepared);
			if (!staged.nativePublication) throw new Error("Missing native observation fixture");
			await prepareNativeWatchGeneration(prisma, {
				...staged.nativePublication,
				userId: input.userId,
				preparationToken: staged.episodePreparationToken,
			});
			expect(
				await prisma.$transaction((tx) =>
					commitPreparedJellyfinEpisodeRun(
						tx,
						{ ...input, testHooks: { commitClock: () => input.now } },
						staged,
					),
				),
			).toEqual({ published: true, itemCount: 1 });
			const instances = [
				{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" as const },
			];
			const showTmdbIds = [42, 43, 44];
			const display = await readOwnedJellyfinLibraryAndEpisodeDisplaySources({
				prisma,
				userId: input.userId,
				instances,
				showTmdbIds,
				now: input.now,
			});
			const { progress } = projectJellyfinSeriesProgress(instances, display.episodes, showTmdbIds);
			if (scenario !== "legacy-overlap") {
				expect(progress[scenario === "played-conflict" ? 44 : 42]).toMatchObject({
					status: "mapped",
					total: scenario === "played-conflict" ? 1 : 2,
					watched: scenario === "played-conflict" ? 0 : 1,
					watchedSemantics: "matched",
				});
			}
			for (const tmdbId of [
				43,
				...(scenario === "verification-removal" || scenario === "legacy-overlap" ? [44] : []),
			]) {
				expect(progress[tmdbId]).toMatchObject({
					status: "unknown",
					total: null,
					watched: null,
				});
			}
			if (scenario === "played-conflict" || scenario === "legacy-overlap")
				expect(progress[42]).toMatchObject({ status: "partial", total: null, watched: 1 });
		},
	);
	it.each(["agreeing-repeat", "conflicting-repeat", "missing-metadata", "new-series"] as const)(
		"observes verification count drift through publication and display: %s",
		async (scenario) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", tmdbId: 42 },
			});
			await prisma.jellyfinCache.createMany({
				data: [
					{ ...parentRow, tmdbId: 43, jellyfinId: "neighbor-series" },
					{ ...parentRow, tmdbId: 44, jellyfinId: "unobserved-series" },
				],
			});
			await rewriteAuthoritativeParent(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id },
				data: {
					state: "pending",
					claimToken: null,
					nextAttemptAt: null,
					completedAt: null,
					cursor: 0,
					expectedRawCount: null,
					observedRawCount: 0,
					completedPages: 0,
				},
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { state: "running", completedUnits: 0, completedWork: 0 },
			});
			const watched = {
				id: "episode-1",
				type: "Episode" as const,
				name: "Pilot",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 1,
				played: true,
				playCount: null,
				lastPlayedDate: null,
			};
			const unwatched = { ...watched, id: "stable-unwatched", episodeNumber: 2, played: false };
			const extra =
				scenario === "missing-metadata"
					? {
							id: "unplaced",
							type: "Episode" as const,
							excludedReason: "missing-episode-metadata" as const,
						}
					: scenario === "new-series"
						? { ...unwatched, id: "new-episode", seriesId: "neighbor-series" }
						: { ...unwatched, played: scenario === "conflicting-repeat" };
			const pages = [
				{ phase: "collect", startIndex: 0, total: 2, items: [watched, unwatched] },
				{ phase: "verify", startIndex: 0, total: 3, items: [watched, unwatched] },
				{ phase: "verify", startIndex: 2, total: 3, items: [extra] },
			];
			for (const [index, page] of pages.entries()) {
				const now = new Date(seed.attempt.attemptedAt.getTime() - (3 - index) * 11_000);
				const claim = await claimObservationUnit(prisma, {
					runId: seed.run.id,
					now,
					claimToken: `mapped-page-${index}`,
				});
				expect(claim).toMatchObject({ phase: page.phase, cursor: page.startIndex });
				await expect(
					stageJellyfinEpisodePage(
						prisma,
						claim!,
						seed.scopes[0]!,
						{ startIndex: page.startIndex, totalRecordCount: page.total, items: page.items },
						now,
					),
				).resolves.toBe(true);
			}
			const sidecars = await prisma.jellyfinEpisodeObservationExclusion.findMany({
				where: { runId: seed.run.id },
				select: { pass: true, reason: true },
			});
			const reasons = {
				"agreeing-repeat": [{ pass: "verify", reason: "repeated-episode:1:agrees" }],
				"conflicting-repeat": [{ pass: "verify", reason: "repeated-episode:1:conflicts" }],
				"missing-metadata": [{ pass: "verify", reason: "missing-episode-metadata" }],
				"new-series": [],
			};
			expect(sidecars).toEqual(reasons[scenario]);
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			};
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready")
				throw new Error("Fixture did not prepare the positive publication");
			expect(prepared.coveredShowTmdbIds).toBeNull();
			expect(prepared.publishedRows).toMatchObject([
				{ showTmdbId: 42, episodeNumber: 1, watched: true },
			]);

			expect(prepared.nativePublication?.receipts).toEqual([
				expect.objectContaining({ expectedRawCount: 2, observedRawCount: 3, exact: false }),
			]);
			const staged = await stagePreparedCommit(prisma, input, prepared);
			if (!staged.nativePublication) throw new Error("Missing native observation fixture");
			await prepareNativeWatchGeneration(prisma, {
				...staged.nativePublication,
				userId: input.userId,
				preparationToken: staged.episodePreparationToken,
			});
			expect(
				await prisma.$transaction((tx) =>
					commitPreparedJellyfinEpisodeRun(
						tx,
						{ ...input, testHooks: { commitClock: () => input.now } },
						staged,
					),
				),
			).toEqual({ published: true, itemCount: 1 });
			const instances = [
				{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" as const },
			];
			const showTmdbIds = [42, 43, 44];
			const display = await readOwnedJellyfinLibraryAndEpisodeDisplaySources({
				prisma,
				userId: input.userId,
				instances,
				showTmdbIds,
				now: input.now,
			});
			const { progress } = projectJellyfinSeriesProgress(instances, display.episodes, showTmdbIds);

			expect(progress[42]).toMatchObject(
				scenario === "new-series"
					? { status: "mapped", total: 2, watched: 1 }
					: { status: "partial", total: null, watched: 1 },
			);
			expect(progress[43]).toMatchObject({ status: "unknown", total: null });
			expect(progress[44]).toMatchObject({ status: "unknown", total: null });
			if (scenario !== "new-series") return;
			const nextTime = new Date(input.now.getTime() + 60_000);
			const nextAttempt = {
				attemptedAt: nextTime,
				resultMarker: "in_progress:next-episode-attempt",
			};
			await prisma.cacheRefreshStatus.update({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
				data: { lastAttemptAt: nextTime, lastAttemptResult: nextAttempt.resultMarker },
			});
			const next = await createOrLoadObservationRun(prisma, {
				authority: {
					provider: "jellyfin_episode",
					cacheType: "jellyfin_episode",
					instanceId: "jellyfin-1",
					parentGenerationId: "parent-1",
					targetDigest: seed.plan.targetDigest,
					connectionGeneration: 1,
					identityGeneration: 1,
				},
				units: seed.plan.units,
			});
			expect(next.id).not.toBe(input.runId);
			await bindV3Fixture(prisma, next.id);
			for (const phase of ["collect", "verify"] as const) {
				const claim = await claimObservationUnit(prisma, {
					runId: next.id,
					now: nextTime,
					claimToken: `next-${phase}`,
				});
				expect(claim?.phase).toBe(phase);
				const items =
					phase === "collect"
						? [watched, { ...unwatched, played: true }]
						: [
								watched,
								{ ...unwatched, played: true },
								{
									id: "unplaced",
									type: "Episode" as const,
									excludedReason: "missing-episode-metadata" as const,
								},
							];
				expect(
					await stageJellyfinEpisodePage(
						prisma,
						claim!,
						seed.scopes[0]!,
						{
							startIndex: 0,
							totalRecordCount: items.length,
							items,
						},
						nextTime,
					),
				).toBe(true);
			}
			const nextInput = { ...input, runId: next.id, attempt: nextAttempt, now: nextTime };
			const nextPrepared = await prepareJellyfinEpisodeRun(nextInput);
			if (nextPrepared.kind !== "ready") throw new Error("Second publication did not prepare");
			expect(nextPrepared.mappedSeriesProgress?.get(42)).toBeUndefined();
			expect(nextPrepared.publishedRows).toHaveLength(2);
			const nextStaged = await stagePreparedCommit(prisma, nextInput, nextPrepared);
			if (!nextStaged.nativePublication) throw new Error("Missing next native observation");
			await prepareNativeWatchGeneration(prisma, {
				...nextStaged.nativePublication,
				userId: input.userId,
				preparationToken: nextStaged.episodePreparationToken,
			});
			expect(
				await prisma.$transaction((tx) =>
					commitPreparedJellyfinEpisodeRun(
						tx,
						{
							...nextInput,
							testHooks: { commitClock: () => nextTime },
						},
						nextStaged,
					),
				),
			).toEqual({ published: true, itemCount: 2 });
			expect(
				await prisma.jellyfinNativeWatchPublication.findUnique({
					where: { instanceId: input.instance.id },
				}),
			).toMatchObject({
				activeRunId: next.id,
				previousRunId: input.runId,
				previousObservedAt: input.now,
			});
			const readLatest = async (maxAgeMs?: number, userId = input.userId, ids = showTmdbIds) => {
				const display = await readOwnedJellyfinLibraryAndEpisodeDisplaySources({
					prisma,
					userId,
					instances,
					showTmdbIds: ids,
					now: nextTime,
					maxAgeMs,
				});
				return projectJellyfinSeriesProgress(instances, display.episodes, ids).progress[42];
			};
			const partial = { status: "partial", total: null, watched: 2 };
			expect(
				await readLatest(),
				"previous verified ratio and timestamp stay separate from the current positive count",
			).toMatchObject({
				status: "mapped-last-known",
				total: 2,
				watched: 1,
				currentWatchedLowerBound: 2,
				observedAt: input.now.toISOString(),
			});
			expect(await readLatest(30_000)).toMatchObject(partial);
			expect(await readLatest(undefined, "another-owner")).toMatchObject({ status: "unknown" });
			for (const resultMarker of ["in_progress:newer-episode-attempt", "error"]) {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: { instanceId: input.instance.id, cacheType: "jellyfin_episode" },
					},
					data: {
						lastAttemptAt: new Date(nextTime.getTime() + 1),
						lastAttemptResult: resultMarker,
					},
				});
				expect(await readLatest(undefined, input.userId, [42])).toMatchObject({
					status: "mapped-last-known",
					watched: 1,
					currentWatchedLowerBound: 2,
				});
				expect(await readLatest()).toEqual(await readLatest(undefined, input.userId, [42]));
			}
			const alias = await prisma.jellyfinCache.create({
				data: { ...parentRow, libraryId: "second-library", tmdbId: 45 },
			});
			await rewriteAuthoritativeParent(prisma);
			expect(await readLatest()).toMatchObject(partial);
			await prisma.jellyfinCache.delete({ where: { id: alias.id } });
			await rewriteAuthoritativeParent(prisma);
			const activeReceipt = await prisma.jellyfinEpisodeGenerationShowReceipt.findFirstOrThrow({
				where: { instanceId: input.instance.id, generationId: next.id, showTmdbId: 42 },
			});
			await prisma.jellyfinEpisodeGenerationShowReceipt.update({
				where: { id: activeReceipt.id },
				data: { mappedProgressJson: "malformed" },
			});
			expect(await readLatest()).toMatchObject(partial);
			await prisma.jellyfinEpisodeGenerationShowReceipt.update({
				where: { id: activeReceipt.id },
				data: { mappedProgressJson: null },
			});
			const previousReceipt = await prisma.jellyfinEpisodeGenerationShowReceipt.findFirstOrThrow({
				where: { instanceId: input.instance.id, generationId: input.runId, showTmdbId: 42 },
			});
			await prisma.jellyfinEpisodeGenerationShowReceipt.update({
				where: { id: previousReceipt.id },
				data: { mappedProgressJson: "malformed" },
			});
			expect(await readLatest()).toMatchObject(partial);
		},
	);

	it("prepares matched Jellyfin progress alongside positive-only V4 rows", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", tmdbId: 42 },
		});
		await prisma.jellyfinCache.create({
			data: { ...parentRow, tmdbId: 43, jellyfinId: "all-unwatched-series" },
		});
		await rewriteAuthoritativeParent(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "unwatched",
			seriesId: "series-1",
			episodeNumber: 2,
			played: false,
		});
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "unmapped",
			seriesId: "unmapped-series",
			played: false,
		});
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "other-unwatched",
			seriesId: "all-unwatched-series",
			played: false,
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 4, expectedRawCount: 4, observedRawCount: 4 },
		});
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1" },
			data: { playCount: 2 },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		};
		const prepared = await prepareJellyfinEpisodeRun(input);
		if (prepared.kind !== "ready") throw new Error("Fixture did not project a generation");
		expect(decodeJellyfinEpisodeGenerationMetadata(prepared.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 4, publicationLevel: "positive-only", itemCount: 1 },
		});
		expect(prepared.publishedRows).toMatchObject([{ episodeNumber: 1, watched: true }]);
		expect(prepared.coveredShowTmdbIds).toBeNull();
		expect(prepared.mappedSeriesProgress, "verified coordinates for the bound show").toEqual(
			new Map([
				[
					42,
					[
						{ seasonNumber: 1, episodeNumber: 1, watched: true },
						{ seasonNumber: 1, episodeNumber: 2, watched: false },
					],
				],
				[43, [{ seasonNumber: 1, episodeNumber: 1, watched: false }]],
			]),
		);

		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 5, expectedRawCount: 5, observedRawCount: 5 },
		});
		const withStageGap = await prepareJellyfinEpisodeRun(input);
		if (withStageGap.kind !== "ready") throw new Error("Expected existing positive publication");
		expect(withStageGap.publishedRows).toEqual(prepared.publishedRows);
		expect(withStageGap.mappedSeriesProgress).toBeUndefined();
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 4, expectedRawCount: 4, observedRawCount: 4 },
		});
		const addAlias = async () => {
			const alias = await prisma.jellyfinCache.create({
				data: { ...parentRow, libraryId: "second-library", tmdbId: 44 },
			});
			await rewriteAuthoritativeParent(prisma);
			return alias.id;
		};
		const removeAlias = async (id: string) => {
			await prisma.jellyfinCache.delete({ where: { id } });
			await rewriteAuthoritativeParent(prisma);
		};
		const preparingAlias = await addAlias();
		const ambiguous = await prepareJellyfinEpisodeRun(input);
		if (ambiguous.kind !== "ready") throw new Error("Expected existing positive publication");
		expect(ambiguous.publishedRows).toEqual(prepared.publishedRows);
		const ambiguousPreparedProof = ambiguous.mappedSeriesProgress;
		await removeAlias(preparingAlias);
		const staged = await stagePreparedCommit(prisma, input, prepared);
		if (!staged.nativePublication) throw new Error("Missing native observation fixture");
		await prepareNativeWatchGeneration(prisma, {
			...staged.nativePublication,
			userId: input.userId,
			preparationToken: staged.episodePreparationToken,
		});
		expect(
			await prisma.$transaction((tx) =>
				commitPreparedJellyfinEpisodeRun(
					tx,
					{ ...input, testHooks: { commitClock: () => input.now } },
					staged,
				),
			),
		).toEqual({ published: true, itemCount: 1 });
		await cleanupPublishedJellyfinEpisodeArtifacts(prisma, input.instance.id, input.runId);
		const readInput = {
			prisma,
			userId: input.userId,
			instances: [{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" as const }],
			showTmdbIds: [42, 987654],
			now: input.now,
		};
		const read = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			includeSeriesProgressProof: true,
		});
		expect(read.sources[0]?.rows).toMatchObject([{ episodeNumber: 1, watched: true }]);
		expect(
			read.sources[0]?.[jellyfinMappedSeriesProgressProof],
			"published mapped progress proof",
		).toEqual({
			observedAt: prepared.observedAt.toISOString(),
			coordinatesByShow: new Map([[42, prepared.mappedSeriesProgress?.get(42)]]),
		});
		const bundled = await readOwnedJellyfinLibraryAndEpisodeDisplaySources(readInput);
		for (const display of [read, bundled.episodes]) {
			expect(
				projectJellyfinSeriesProgress(readInput.instances, display, readInput.showTmdbIds).progress,
			).toEqual({
				42: {
					status: "mapped",
					total: 2,
					watched: 1,
					percent: 50,
					watchedSemantics: "matched",
					observedAt: prepared.observedAt.toISOString(),
				},
				987654: {
					status: "unknown",
					total: null,
					watched: null,
					percent: null,
					watchedSemantics: "unknown",
					reason: "no-verified-match",
				},
			});
		}
		const ordinary = await readOwnedJellyfinEpisodeDisplaySources(readInput);
		expect(ordinary.sources[0]?.[jellyfinMappedSeriesProgressProof]).toBeUndefined();
		const newCatalogMatch = await prisma.jellyfinCache.create({
			data: { ...parentRow, tmdbId: 987654, jellyfinId: "newly-matched-series" },
		});
		await rewriteAuthoritativeParent(prisma);
		const currentCatalogOnly = await readOwnedJellyfinLibraryAndEpisodeDisplaySources(readInput);
		const currentProgress = projectJellyfinSeriesProgress(
			readInput.instances,
			currentCatalogOnly.episodes,
			readInput.showTmdbIds,
		).progress;
		expect(currentProgress[42]?.status).toBe("mapped");
		expect(currentProgress[987654]).toEqual({
			status: "unknown",
			total: null,
			watched: null,
			percent: null,
			watchedSemantics: "unknown",
		});
		await removeAlias(newCatalogMatch.id);
		const publishedAlias = await addAlias();
		const ambiguousRead = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			includeSeriesProgressProof: true,
			showTmdbIds: [42, 43],
		});
		expect(ambiguousRead.sources[0]?.rows).toEqual(read.sources[0]?.rows);
		const ambiguousPublishedProof =
			ambiguousRead.sources[0]?.[jellyfinMappedSeriesProgressProof]?.coordinatesByShow;
		const zeroOrdinary = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			showTmdbIds: [43],
		});
		await removeAlias(publishedAlias);
		await prisma.jellyfinEpisodeGenerationShowReceipt.updateMany({
			where: {
				instanceId: input.instance.id,
				generationId: prepared.cacheGenerationId,
				showTmdbId: 42,
			},
			data: { mappedProgressJson: "x".repeat(MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH + 1) },
		});
		const proofSelects: string[] = [];
		const prepareSqlite = Database.prototype.prepare;
		const receiptRead = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (/^(?:SELECT|WITH)\s/i.test(sql.trim()) && sql.includes("mappedProgressJson"))
				proofSelects.push(sql);
			return prepareSqlite.call(this, sql);
		});
		const oversized = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			includeSeriesProgressProof: true,
			showTmdbIds: [42, 43],
		});
		receiptRead.mockRestore();
		expect(proofSelects).toHaveLength(1);
		expect(oversized.sources[0]?.rows).toEqual(read.sources[0]?.rows);
		expect([
			...oversized.sources[0]![jellyfinMappedSeriesProgressProof]!.coordinatesByShow.keys(),
		]).toEqual([43]);
		expect(
			{
				preparedAmbiguous: ambiguousPreparedProof?.has(42),
				publishedAmbiguous: ambiguousPublishedProof?.has(42),
				publishedUnaffected: ambiguousPublishedProof?.has(43),
				zeroCanonicalAvailability: zeroOrdinary.providerStatus?.sources[0]?.status.availability,
				selectedUnboundedPayload: proofSelects.some((query) => !query.includes("OCTET_LENGTH")),
			},
			"mapped review findings",
		).toEqual({
			preparedAmbiguous: false,
			publishedAmbiguous: false,
			publishedUnaffected: true,
			zeroCanonicalAvailability: "partial",
			selectedUnboundedPayload: false,
		});
		const stale = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			includeSeriesProgressProof: true,
			now: new Date(input.now.getTime() + 1),
			maxAgeMs: 0,
		});
		expect(stale.sources[0]?.[jellyfinMappedSeriesProgressProof]).toBeUndefined();
		const staleProgress = projectJellyfinSeriesProgress(
			readInput.instances,
			stale,
			readInput.showTmdbIds,
		).progress[987654];
		expect(staleProgress?.status).toBe("unknown");
		expect(staleProgress).not.toHaveProperty("reason");
		await prisma.jellyfinEpisodeGenerationShowReceipt.updateMany({
			where: { instanceId: input.instance.id, generationId: prepared.cacheGenerationId },
			data: { mappedProgressJson: '[1,"altered",[[1,1,1],[1,2,0]]]' },
		});
		const damaged = await readOwnedJellyfinEpisodeDisplaySources({
			...readInput,
			includeSeriesProgressProof: true,
		});
		expect(damaged.sources[0]?.[jellyfinMappedSeriesProgressProof]).toBeUndefined();
		expect(damaged.sources[0]?.rows).toEqual(read.sources[0]?.rows);
	});

	it("keeps an older in-flight run readable without inventing native-watch authority", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready") throw new Error("Fixture did not prepare an older run");
		expect(projected.nativePublication).toBeNull();
		const prepared = await stagePreparedCommit(prisma, input, projected);
		expect(
			await prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, prepared)),
		).toEqual({ published: true, itemCount: 1 });
		const scoped = await readOwnedJellyfinEpisodeDisplaySources({
			prisma,
			userId: input.userId,
			instances: [{ id: input.instance.id, label: "Synthetic", service: "JELLYFIN" }],
			showTmdbIds: [prepared.publishedRows[0]!.showTmdbId],
			now: seed.attempt.attemptedAt,
		});
		expect(scoped.sources[0]?.rows).toHaveLength(1);
		expect(
			await readCompletedJellyfinEpisodePublication(prisma, {
				userId: input.userId,
				instanceId: input.instance.id,
				runId: input.runId,
				attempt: input.attempt,
			}),
		).toBe(1);
	});

	it("keeps authoritative V4 episode completion actionable without legacy rows", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready") throw new Error("Fixture did not prepare V2 publication");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prisma.jellyfinEpisodeCache.deleteMany({ where: { instanceId: "jellyfin-1" } });
		expect(
			await prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, prepared)),
		).toEqual({ published: true, itemCount: 1 });
		expect(await prisma.jellyfinEpisodeCache.count({ where: { instanceId: "jellyfin-1" } })).toBe(
			0,
		);
		const observation = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "mutation",
			now: seed.attempt.attemptedAt,
		});
		expect(observation).toMatchObject({
			available: true,
			mutationAvailable: true,
			rows: [
				{
					showTmdbId: prepared.publishedRows[0]!.showTmdbId,
					seasonNumber: 1,
					episodeNumber: 1,
				},
			],
		});
		expect(observation?.authority?.generationId).toBe(seed.run.id);
		const transactional = await prisma.$transaction((tx) =>
			readOwnedJellyfinObservationInTransaction(jellyfinReaderFromTransaction(tx), {
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				mode: "mutation",
				now: seed.attempt.attemptedAt,
			}),
		);
		expect(transactional).toMatchObject({ available: true, mutationAvailable: true });
		expect(transactional?.authority).toEqual(observation?.authority);
		await prisma.jellyfinEpisodePreparation.update({
			where: { runId: seed.run.id },
			data: { state: "verified" },
		});
		const tampered = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "mutation",
			now: seed.attempt.attemptedAt,
		});
		expect(tampered).toMatchObject({ available: false, mutationAvailable: false, rows: [] });
	});

	it("serves one scoped show and health from a generation above the legacy 100k read cap", {
		timeout: 180_000,
	}, async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready" || !projected.nativePublication)
			throw new Error("Fixture did not prepare an exact V3 generation");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		expect(
			await prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, prepared)),
		).toEqual({ published: true, itemCount: 1 });

		const parentBase = await prisma.jellyfinCache.findFirstOrThrow({
			where: { instanceId: "jellyfin-1" },
		});
		const { id: _parentId, ...parentFields } = parentBase;
		const additionalParents = Array.from({ length: 400 }, (_, index) => ({
			...parentFields,
			tmdbId: index + 1_000,
			jellyfinId: `series-${index + 1_000}`,
			title: "Synthetic series",
		}));
		await prisma.jellyfinCache.createMany({ data: additionalParents });
		const parentRows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
		const parentStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const decodedParent = decodeJellyfinLibraryGenerationMetadata(parentStatus.generationMetadata);
		if (!decodedParent.ok) throw new Error("Synthetic parent metadata is invalid");
		const broaden = (unit: Record<string, unknown>, count: number) => ({
			...unit,
			expectedRawCount: count,
			rawObserved: count,
			sourceBindings: count,
			canonicalEntities: count,
		});
		const parentReceipt = decodedParent.metadata.coverageReceipt as unknown as {
			units: Array<Record<string, unknown>>;
			domains: Array<Record<string, unknown> & { units: Array<Record<string, unknown>> }>;
		};
		const parentMetadataEncoded = encodeJellyfinLibraryGenerationMetadata({
			...decodedParent.metadata,
			itemCount: 401,
			contentFingerprint: fingerprintJellyfinLibraryRows(
				parentRows.map((row) => ({
					...row,
					mediaType: row.mediaType as "series" | "movie",
				})),
			),
			coverageReceipt: {
				...parentReceipt,
				units: parentReceipt.units.map((unit) => broaden(unit, 401)),
				publishedCanonicalEntities: 401,
				domains: parentReceipt.domains.map((domain) => ({
					...domain,
					units: domain.units.map((unit) => broaden(unit, 401)),
					publishedCanonicalEntities: 401,
				})),
			},
		});
		const widenedParent = decodeJellyfinLibraryGenerationMetadata(parentMetadataEncoded);
		if (!widenedParent.ok) throw new Error("Widened synthetic parent is invalid");
		await prisma.cacheRefreshStatus.update({
			where: { id: parentStatus.id },
			data: { itemCount: 401, generationMetadata: parentMetadataEncoded },
		});

		const extraRows = Array.from({ length: 100_000 }, (_, index) => ({
			instanceId: "jellyfin-1",
			generationId: prepared.cacheGenerationId,
			showTmdbId: 1_000 + Math.floor(index / 250),
			seasonNumber: 1,
			episodeNumber: (index % 250) + 1,
			jellyfinId: `synthetic-${index}`,
			title: "Synthetic episode",
			watched: false,
			watchedByUsers: "[]",
			lastWatchedAt: null,
			connectionGeneration: 1,
			identityGeneration: 1,
		}));
		for (let offset = 0; offset < extraRows.length; offset += 500)
			await prisma.jellyfinEpisodeGenerationRow.createMany({
				data: extraRows.slice(offset, offset + 500),
			});
		await prisma.jellyfinEpisodeGenerationShowReceipt.createMany({
			data: Array.from({ length: 400 }, (_, index) => ({
				instanceId: "jellyfin-1",
				generationId: prepared.cacheGenerationId,
				showTmdbId: index + 1_000,
				rowCount: 250,
				contentFingerprint: fingerprintJellyfinEpisodeRows(
					extraRows.slice(index * 250, index * 250 + 250),
				),
			})),
		});
		const originalRows = await prisma.jellyfinEpisodeGenerationRow.findMany({
			where: { instanceId: "jellyfin-1", generationId: prepared.cacheGenerationId, showTmdbId: 42 },
		});
		const fingerprint = fingerprintJellyfinEpisodeRows([...originalRows, ...extraRows]);
		const episodeStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const decodedEpisode = decodeJellyfinEpisodeGenerationMetadata(
			episodeStatus.generationMetadata,
		);
		if (!decodedEpisode.ok || decodedEpisode.metadata.version !== 4)
			throw new Error("Synthetic episode metadata is invalid");
		const episodeReceipt = decodedEpisode.metadata.coverageReceipt as unknown as {
			units: Array<Record<string, unknown>>;
		};
		const episodeMetadataEncoded = encodeJellyfinEpisodeGenerationMetadata({
			...decodedEpisode.metadata,
			itemCount: 100_001,
			contentFingerprint: fingerprint,
			parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
				widenedParent.metadata,
			),
			parentLibraryDependencyFingerprint: fingerprintJellyfinEpisodeParentDependency(
				"jellyfin-1",
				widenedParent.metadata,
				parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "series" | "movie" })),
			),
			coverageReceipt: {
				...episodeReceipt,
				units: episodeReceipt.units.map((unit) => broaden(unit, 100_001)),
				publishedCanonicalEntities: 100_001,
			},
		});
		await prisma.cacheRefreshStatus.update({
			where: { id: episodeStatus.id },
			data: { itemCount: 100_001, generationMetadata: episodeMetadataEncoded },
		});
		await prisma.jellyfinEpisodePreparation.update({
			where: { runId: seed.run.id },
			data: {
				expectedRowCount: 100_001,
				expectedReceiptCount: 401,
				contentFingerprint: fingerprint,
			},
		});
		const scoped = await readOwnedJellyfinEpisodeDisplaySources({
			prisma,
			userId: input.userId,
			instances: [{ id: "jellyfin-1", label: "Synthetic", service: "JELLYFIN" }],
			showTmdbIds: [42],
			now: seed.attempt.attemptedAt,
		});
		expect(scoped.sources[0]?.rows).toHaveLength(1);
		expect(scoped.providerStatus?.sources[0]?.status.availability).toBe("current");
		const instanceForHealth = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
			select: { id: true, label: true, createdAt: true },
		});
		const health = await readOwnedJellyfinCacheHealthSources({
			prisma,
			userId: input.userId,
			instances: [{ ...instanceForHealth, service: "JELLYFIN" }],
			now: seed.attempt.attemptedAt,
		});
		expect(health.find((entry) => entry.item.cacheType === "jellyfin_episode")?.item).toMatchObject(
			{
				lastResult: "success",
				itemCount: 100_001,
			},
		);
		const mutation = await readOwnedJellyfinObservation({
			prisma,
			userId: input.userId,
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "mutation",
			now: seed.attempt.attemptedAt,
		});
		expect(mutation?.mutationAvailable).toBe(false);
	});

	it("keeps the prior publication when the parent changes after preparation", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready" || !projected.nativePublication)
			throw new Error("Fixture did not prepare V3 publication");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		const before = await finalizerState(prisma, seed.run.id);
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
			data: { generationId: "new-parent-generation" },
		});

		const refusalReasons: string[] = [];
		const result = await prisma.$transaction((tx) =>
			commitPreparedJellyfinEpisodeRun(tx, input, prepared, (reason) =>
				refusalReasons.push(reason),
			),
		);

		expect(result).toEqual({ published: false, itemCount: 0 });
		expect(refusalReasons).toEqual(["parent-publication"]);
		expect(
			await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: "jellyfin-1" },
			}),
		).toBeNull();
		const after = await finalizerState(prisma, seed.run.id);
		expect(after.run).toEqual(before.run);
		expect(after.status).toEqual(before.status);
		expect(after.rows).toEqual(before.rows);
	});

	it("rejects a parent that expires while an invisible generation is prepared", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready" || !projected.nativePublication)
			throw new Error("Fixture did not prepare V3 publication");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		const before = await finalizerState(prisma, seed.run.id);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-09-08T00:02:01.000Z"));
			const refusalReasons: string[] = [];
			const result = await prisma.$transaction((tx) =>
				commitPreparedJellyfinEpisodeRun(tx, input, prepared, (reason) =>
					refusalReasons.push(reason),
				),
			);
			expect(result).toEqual({ published: false, itemCount: 0 });
			expect(refusalReasons).toEqual(["parent-age"]);
		} finally {
			vi.useRealTimers();
		}
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
		expect(
			await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: "jellyfin-1" },
			}),
		).toBeNull();
	});

	it.each(["attempt", "identity", "target", "unit", "owner"] as const)(
		"rejects a prepared V3 commit after %s authority changes",
		async (change) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
				testHooks: { commitClock: () => seed.attempt.attemptedAt },
			};
			const projected = await prepareJellyfinEpisodeRun(input);
			if (projected.kind !== "ready" || !projected.nativePublication)
				throw new Error("Fixture did not prepare V3 publication");
			const prepared = await stagePreparedCommit(prisma, input, projected);
			await prepareNativeWatchGeneration(prisma, {
				...prepared.nativePublication!,
				userId: input.userId,
				preparationToken: prepared.episodePreparationToken!,
			});
			if (change === "attempt") {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
					},
					data: { lastAttemptResult: "in_progress:new-attempt" },
				});
			} else if (change === "identity") {
				await prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { identityGeneration: { increment: 1 } },
				});
			} else if (change === "target") {
				await prisma.providerObservationRun.update({
					where: { id: seed.run.id },
					data: { targetDigest: "new-target" },
				});
			} else if (change === "unit") {
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id, ordinal: 0 },
					data: { state: "pending" },
				});
			}
			const callInput = change === "owner" ? { ...input, userId: "other-owner" } : input;
			const refusalReasons: string[] = [];
			const result = await prisma.$transaction((tx) =>
				commitPreparedJellyfinEpisodeRun(tx, callInput, prepared, (reason) => {
					refusalReasons.push(reason);
					throw new Error("diagnostic callback failed");
				}),
			);
			expect(result).toEqual({ published: false, itemCount: 0 });
			expect(refusalReasons).toEqual([
				(
					{
						attempt: "attempt-binding",
						identity: "service-identity",
						target: "run-authority",
						unit: "run-completeness",
						owner: "input-binding",
					} as const
				)[change],
			]);
			expect(
				await prisma.jellyfinNativeWatchPublication.findUnique({
					where: { instanceId: "jellyfin-1" },
				}),
			).toBeNull();
			expect(
				await prisma.providerObservationRun.findUnique({ where: { id: seed.run.id } }),
			).toMatchObject({ state: "running" });
		},
	);

	it.each(["generation", "lease"] as const)(
		"reports a bounded %s refusal without changing the current publication",
		async (change) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
				testHooks: { commitClock: () => seed.attempt.attemptedAt },
			};
			const projected = await prepareJellyfinEpisodeRun(input);
			if (projected.kind !== "ready") throw new Error("Fixture did not prepare V3 publication");
			const prepared = await stagePreparedCommit(prisma, input, projected);
			if (change === "lease") {
				await prisma.jellyfinEpisodePreparation.updateMany({
					where: { runId: seed.run.id },
					data: { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") },
				});
			}
			const stateBefore = await finalizerState(prisma, seed.run.id);
			const refusalReasons: string[] = [];
			const result = await prisma.$transaction((tx) =>
				commitPreparedJellyfinEpisodeRun(
					tx,
					input,
					change === "generation" ? { ...prepared, generationMetadata: "{}" } : prepared,
					(reason) => refusalReasons.push(reason),
				),
			);
			expect(result).toEqual({ published: false, itemCount: 0 });
			expect(refusalReasons).toEqual([
				change === "generation" ? "prepared-generation" : "preparation-lease",
			]);
			expect(await finalizerState(prisma, seed.run.id)).toEqual(stateBefore);
		},
	);

	it("rolls back episode status and rows if prepared native rows vanish before the pointer switch", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			testHooks: { commitClock: () => seed.attempt.attemptedAt },
		};
		const projected = await prepareJellyfinEpisodeRun(input);
		if (projected.kind !== "ready" || !projected.nativePublication)
			throw new Error("Fixture did not prepare V3 publication");
		const prepared = await stagePreparedCommit(prisma, input, projected);
		await prepareNativeWatchGeneration(prisma, {
			...prepared.nativePublication!,
			userId: input.userId,
			preparationToken: prepared.episodePreparationToken!,
		});
		await prisma.jellyfinNativeWatchRow.deleteMany({ where: { runId: seed.run.id } });
		const before = await finalizerState(prisma, seed.run.id);

		await expect(
			prisma.$transaction((tx) => commitPreparedJellyfinEpisodeRun(tx, input, prepared)),
		).rejects.toThrow();

		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
		expect(
			await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: "jellyfin-1" },
			}),
		).toBeNull();
	});

	it("does not invalidate staged work because the parent is temporarily unavailable", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
			data: { lastAttemptResult: "error" },
		});
		const before = await finalizerState(prisma, seed.run.id);

		const prepared = await prepareJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		});

		expect(prepared).toEqual({
			kind: "not-published",
			guardReason: "parent-publication",
		});
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
	});

	it("refuses a stale prepared invalidation after replay reservation changes the units", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: [{ ...seed.scopes[0]!, libraryId: "obsolete-library" }],
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		};
		const prepared = await prepareJellyfinEpisodeRun(input);
		if (prepared.kind !== "invalid") throw new Error("Expected stale invalidation candidate");
		const collect = await prisma.providerObservationUnit.findFirstOrThrow({
			where: { runId: seed.run.id, phase: "collect" },
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id, phase: "verify" },
			data: {
				jellyfinReplayState: JSON.stringify({
					version: 1,
					collectUnitId: collect.id,
					state: "collecting",
					rowBudget: 4,
					completedPages: 0,
					deadlineMs: input.now.getTime() + 60_000,
					cursor: 0,
					expectedRawCount: null,
					collectRawCount: null,
					lease: null,
				}),
			},
		});
		const before = await finalizerState(prisma, seed.run.id);
		const refusalReasons: string[] = [];
		expect(
			await prisma.$transaction((tx) =>
				settleJellyfinEpisodeFinalizationRejection(tx, input, prepared, (reason) =>
					refusalReasons.push(reason),
				),
			),
		).toBe(false);
		expect(refusalReasons).toEqual(["run-completeness"]);
		expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
	});

	it("marks a proven-invalid owned run before bounded staging cleanup", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id, ordinal: 0 },
			data: { state: "pending" },
		});
		const input = {
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		};
		const stageCount = await prisma.jellyfinEpisodeObservationStage.count({
			where: { runId: seed.run.id },
		});
		const prepared = await prepareJellyfinEpisodeRun(input);
		if (prepared.kind !== "invalid") throw new Error("Fixture did not prove invalid run state");
		expect(prepared.guardReason).toBe("run-completeness");

		expect(
			await prisma.$transaction((tx) =>
				settleJellyfinEpisodeFinalizationRejection(tx, input, prepared),
			),
		).toBe(true);
		expect(
			await prisma.providerObservationRun.findUnique({ where: { id: seed.run.id } }),
		).toMatchObject({ state: "invalidated", activeSlotKey: null });
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
		).toBe(stageCount);
		await cleanupPublishedJellyfinEpisodeArtifacts(prisma, "jellyfin-1", seed.run.id);
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
		).toBe(0);
	});
	it("reports only aggregate finalization phase timing without changing publication", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
		});
		const records: JellyfinEpisodeFinalizationTiming[] = [];
		const result = await finalizeJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
			recordTiming: (timing) => records.push(timing),
		});
		expect(result).toEqual({ published: true, itemCount: 1 });
		expect(records).toHaveLength(1);
		expect(Object.keys(records[0] ?? {}).sort()).toEqual([
			"authorityMs",
			"computeMs",
			"episodeWriteMs",
			"nativeCandidates",
			"nativeProjectionMs",
			"nativeWatchDiagnostics",
			"nativeWatchWriteMs",
			"stageLoadMs",
			"stageRows",
			"totalMs",
		]);
		const { nativeWatchDiagnostics, ...numericTiming } = records[0]!;
		for (const value of Object.values(numericTiming)) {
			expect(Number.isSafeInteger(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
		}
		expect(nativeWatchDiagnostics).toBeDefined();
		for (const value of Object.values(nativeWatchDiagnostics ?? {})) {
			expect(Number.isSafeInteger(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
		}
		expect(records[0]?.stageRows).toBeGreaterThan(0);
		expect(records[0]?.nativeCandidates).toBeGreaterThan(0);
	});

	it.each([
		["normal", true],
		["overlap", true],
		["watch-drift", true],
		["catalog-growth", true],
		["scope-drift", true],
		["superseded", true],
		["transaction-failure", true],
		["normal", false],
	] as const)(
		"preserves native publication during %s with existing inventory=%s",
		async (scenario, existingInventory) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "native-server" },
			});
			if (existingInventory) {
				const observedAt = new Date(seed.attempt.attemptedAt.getTime() - 1_000);
				const begun = await beginNativeInventoryAttempt(prisma, {
					userId: "user-1",
					instance,
					domains: ["episode"],
					now: observedAt,
				});
				if (begun.status !== "acquired") throw new Error("native fixture claim failed");
				await prisma.$transaction((tx) =>
					publishNativeInventoriesInTransaction(tx, {
						userId: "user-1",
						authority: begun.authority,
						attempt: begun.attempt,
						snapshots: [
							{
								domain: "episode",
								scopeKeys: ["native-scope"],
								rows: ["episode-1", "unmatched-native"].map((nativeId) => ({
									nativeId,
									mediaType: "episode" as const,
									libraryIds: ["library-1"],
									parentNativeId: null,
									seasonNumber: null,
									episodeNumber: null,
									title: "Native episode",
								})),
							},
						],
						now: observedAt,
					}),
				);
			}
			const beforeSnapshots = await prisma.providerNativeInventorySnapshot.findMany();
			const beforeItems = await prisma.providerNativeInventoryItem.findMany({
				orderBy: { nativeId: "asc" },
			});
			if (scenario === "overlap") {
				// The provider added an item before the next offset: one repeated
				// observation is usable watch evidence, but is not a complete inventory.
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id, phase: "collect" },
					data: {
						cursor: { increment: 1 },
						expectedRawCount: { increment: 1 },
						observedRawCount: { increment: 1 },
					},
				});
			}
			if (scenario === "watch-drift") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify" },
					data: { played: false, playCount: 0, lastPlayedAt: null },
				});
			}
			if (scenario === "catalog-growth") {
				const parent = await prisma.jellyfinCache.findFirstOrThrow({
					where: { instanceId: instance.id },
				});
				await prisma.jellyfinCache.create({
					data: { ...parent, id: "new-parent", jellyfinId: "new-series", tmdbId: 43 },
				});
				await rewriteAuthoritativeParent(prisma);
			}
			if (scenario === "superseded") {
				await prisma.cacheRefreshStatus.updateMany({
					where: { instanceId: instance.id, cacheType: "jellyfin_episode" },
					data: { lastAttemptResult: "in_progress:replacement" },
				});
			}
			const finalization = finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance,
				runId: seed.run.id,
				scopes: scenario === "scope-drift" ? [] : seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
				...(scenario === "transaction-failure"
					? {
							testHooks: {
								afterPublish: () => {
									throw new Error("injected transaction failure");
								},
							},
						}
					: {}),
			});
			if (scenario === "transaction-failure") {
				await expect(finalization).rejects.toThrow("injected transaction failure");
				expect(
					await prisma.jellyfinEpisodeCache.findFirst({ where: { instanceId: instance.id } }),
				).toMatchObject({ jellyfinId: "old" });
			} else {
				const result = await finalization;
				expect(result.published).toBe(scenario !== "scope-drift" && scenario !== "superseded");
				expect(result).not.toHaveProperty("nativeInventoryRetryRequired");
			}
			const watchPublication = await prisma.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: instance.id },
			});
			if (
				scenario === "scope-drift" ||
				scenario === "superseded" ||
				scenario === "transaction-failure"
			) {
				expect(watchPublication).toBeNull();
			} else {
				expect(watchPublication).toMatchObject({ activeRunId: seed.run.id });
				expect(
					await prisma.jellyfinNativeWatchRow.count({ where: { instanceId: instance.id } }),
				).toBe(scenario === "watch-drift" ? 0 : 1);
			}
			expect(await prisma.providerNativeInventorySnapshot.findMany()).toEqual(beforeSnapshots);
			expect(
				await prisma.providerNativeInventoryItem.findMany({ orderBy: { nativeId: "asc" } }),
			).toEqual(beforeItems);
			const inventory = await readNativeInventoryPage(prisma, {
				userId: "user-1",
				instanceId: instance.id,
				domain: "episode",
				now: seed.attempt.attemptedAt,
			});
			if (existingInventory)
				expect(inventory).toMatchObject({
					status: "available",
					freshness: "current",
					complete: true,
					itemCount: 2,
				});
			else expect(inventory.status).toBe("unavailable");
		},
	);
});

describe("saved V2 scope plan validation", () => {
	function fixture() {
		const parentGenerationId = jellyfinEpisodeParentGenerationKey("a".repeat(64));
		const plan = buildJellyfinEpisodeScopePlan(
			[
				{ userId: "user-1", userName: "Not persisted", libraryId: "library-1" },
				{ userId: "user-2", userName: "Not persisted", libraryId: "library-2" },
			],
			{
				parentLibraryGenerationId: "original-parent",
				parentLibraryMetadataFingerprint: "b".repeat(64),
			},
		);
		const authority = {
			provider: "jellyfin_episode" as const,
			cacheType: "jellyfin_episode" as const,
			instanceId: "jellyfin-1",
			parentGenerationId,
			targetDigest: plan.targetDigest,
			connectionGeneration: 1,
			identityGeneration: 1,
		};
		return {
			run: {
				...authority,
				authorityKey: buildObservationAuthorityKey(authority),
				activeSlotKey: buildObservationActiveSlotKey(authority),
				state: "running",
				targetCount: plan.targetCount,
				totalUnits: plan.units.length,
			},
			units: plan.units.map((unit) => ({
				...unit,
				scopePayload: unit.scopePayload ?? null,
				state: "pending",
			})),
			instanceId: authority.instanceId,
			parentGenerationId,
			connectionGeneration: 1,
			identityGeneration: 1,
		};
	}
	it("accepts an exact saved plan without returning stored display names", () => {
		const result = validateJellyfinEpisodeSavedV2Plan(fixture());
		expect(result?.scopes).toHaveLength(2);
		expect(result?.scopes.every((scope) => scope.userName === "")).toBe(true);
	});
	it.each([
		"duplicate-verify",
		"missing-unit",
		"total-units",
		"legacy-parent",
		"authority-key",
		"slot-key",
		"provenance",
		"target-digest",
		"failed-run",
	])("rejects %s", (corruption) => {
		const input = fixture();
		if (corruption === "duplicate-verify") input.units[3] = { ...input.units[2]! };
		if (corruption === "missing-unit") input.units.pop();
		if (corruption === "total-units") input.run.totalUnits++;
		if (corruption === "legacy-parent")
			input.parentGenerationId = input.run.parentGenerationId = "legacy-parent";
		if (corruption === "authority-key") input.run.authorityKey = "c".repeat(64);
		if (corruption === "slot-key") input.run.activeSlotKey = "c".repeat(64);
		if (corruption === "provenance")
			input.units[0]!.scopePayload = input.units[0]!.scopePayload!.replace(
				"original-parent",
				"another-parent",
			);
		if (corruption === "target-digest") input.run.targetDigest = "c".repeat(64);
		if (corruption === "failed-run") input.run.state = "failed";
		expect(validateJellyfinEpisodeSavedV2Plan(input)).toBeNull();
	});
});

describe("full-watch counted checkpoints", () => {
	async function fixture(pageSize: 1_000 | 2_000 = 1_000) {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id, { pageSize });
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: {
				expectedIdentity: "verified-provider",
				identityStatus: "VERIFIED",
			},
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			data: {
				lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111",
			},
		});
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
		seed.attempt.resultMarker = "in_progress:11111111-1111-4111-8111-111111111111";
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: {
				state: "pending",
				claimToken: null,
				nextAttemptAt: null,
				completedAt: null,
				cursor: 0,
				expectedRawCount: null,
				observedRawCount: 0,
				completedPages: 0,
			},
		});
		await prisma.providerObservationRun.update({
			where: { id: seed.run.id },
			data: {
				state: "running",
				completedUnits: 0,
				completedWork: 0,
			},
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		return { prisma, seed, instance };
	}
	function episodes(total: number) {
		return Array.from({ length: total }, (_, index) => ({
			id: `episode-${index + 1}`,
			type: "Episode" as const,
			name: "Episode",
			seriesId: "series-1",
			seasonNumber: 1,
			episodeNumber: index + 1,
			played: true,
			playCount: 1,
			lastPlayedDate: null,
		}));
	}

	it.each(["success", "late-constraint", "late-unique", "busy"] as const)(
		"bounds native stage inserts and rolls back failed pages: %s",
		async (scenario) => {
			const fail = scenario !== "success";
			const { prisma, seed, instance } = await fixture(2_000);
			if (scenario === "late-constraint") {
				await prisma.$executeRaw`
				CREATE TRIGGER reject_later_episode BEFORE INSERT ON jellyfin_episode_observation_stage
				WHEN NEW.jellyfinId = 'episode-501'
				BEGIN SELECT RAISE(ABORT, 'synthetic-late-batch'); END
			`;
			}
			if (scenario === "late-unique") {
				await prisma.$executeRaw`
					CREATE UNIQUE INDEX fixture_stage_unique ON jellyfin_episode_observation_stage (title)
					WHERE episodeNumber IN (501, 502)
				`;
			}
			const claim = (await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: seed.attempt.attemptedAt,
			}))!;
			const prepare = Database.prototype.prepare;
			let inserts = 0;
			const observe = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
				this: Database.Database,
				sql,
			) {
				if (
					/^\s*INSERT\s+INTO\s+(?:(?:["`]?main["`]?)\.)?["`]?jellyfin_episode_observation_stage\b/i.test(
						sql,
					)
				) {
					inserts++;
					if (scenario === "busy" && inserts === 2)
						throw new Database.SqliteError("synthetic-stage-contention", "SQLITE_BUSY");
				}
				return prepare.call(this, sql);
			});
			const date = "2026-01-02T03:04:05.678Z";
			const items = episodes(2_000).map((item, index) =>
				index === 0 ? { ...item, played: false, playCount: 0, lastPlayedDate: date } : item,
			);
			const stage = () =>
				stageJellyfinEpisodePage(
					prisma,
					claim,
					seed.scopes[0]!,
					{ startIndex: 0, totalRecordCount: items.length, items },
					seed.attempt.attemptedAt,
					undefined,
					{ authority: createProviderPublicationAuthority(instance), attempt: seed.attempt },
				);
			try {
				if (scenario === "busy")
					await expect(stage()).rejects.toMatchObject({
						code: "P1008",
						meta: { driverAdapterError: { cause: { originalCode: "SQLITE_BUSY" } } },
					});
				else if (scenario === "late-unique")
					await expect(stage()).rejects.toMatchObject({ code: "P2002" });
				else if (fail) await expect(stage()).rejects.toThrow();
				else await expect(stage()).resolves.toBe(true);
			} finally {
				observe.mockRestore();
			}
			const staged = await prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: seed.run.id, unitId: claim.unitId, pass: claim.phase },
				orderBy: { episodeNumber: "asc" },
			});
			if (fail) {
				expect(inserts).toBeGreaterThan(1);
				expect(staged).toHaveLength(0);
				expect(
					await prisma.providerObservationUnit.findUniqueOrThrow({
						where: { id: claim.unitId },
					}),
				).toMatchObject({ state: "running", cursor: 0, observedRawCount: 0 });
				if (scenario === "busy") {
					await expect(stage()).resolves.toBe(true);
					expect(
						await prisma.jellyfinEpisodeObservationStage.count({
							where: { runId: seed.run.id, unitId: claim.unitId },
						}),
					).toBe(2_000);
				}
				return;
			}
			expect(staged.map(({ jellyfinId, episodeNumber }) => [jellyfinId, episodeNumber])).toEqual(
				items.map(({ id, episodeNumber }) => [id, episodeNumber]),
			);
			expect(staged[0]).toMatchObject({
				played: false,
				playCount: 0,
				lastPlayedAt: new Date(date),
				userName: "",
			});
			expect(
				await prisma.providerObservationUnit.findUniqueOrThrow({
					where: { id: claim.unitId },
				}),
			).toMatchObject({ state: "complete", cursor: 2_000, observedRawCount: 2_000 });
			expect(inserts).toBeGreaterThan(0);
			expect(inserts).toBeLessThanOrEqual(4);
		},
	);

	async function batchFixture() {
		const { prisma, seed, instance } = await fixture();
		const scopes = [
			{ userId: "user-1", userName: "First", libraryId: "library-1" },
			{ userId: "user-2", userName: "Second", libraryId: "library-1" },
		];
		const now = seed.attempt.attemptedAt;
		const { run } = await replaceRunWithV3Scopes(prisma, scopes, {}, now);
		await prisma.providerObservationUnit.updateMany({
			where: { runId: run.id },
			data: {
				state: "pending",
				completedAt: null,
				expectedRawCount: null,
			},
		});
		await prisma.providerObservationRun.update({
			where: { id: run.id },
			data: { completedUnits: 0, completedWork: 0 },
		});
		return { prisma, instance, run, scopes, now };
	}

	it.each([
		"success",
		"one failure",
		"both fail",
		"settlement rollback",
		"cancel",
		"cleanup acquired",
	] as const)("joins a two-scope V3 batch before staging or settling: %s", async (mode) => {
		const { prisma, instance, run, scopes, now } = await batchFixture();
		const controller = new AbortController();
		let releaseFirst!: () => void;
		let releaseSecond!: () => void;
		const first = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const second = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		let firstJoined = false;
		let readCount = 0;
		const entered = new Set<string>();
		const runner = createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () =>
						scopes.map(({ userId, userName }) => ({ id: userId, name: userName })),
					getLibraries: async () => [{ id: "library-1" }],
				}) as never,
			readPage: async ({ userId, startIndex }) => {
				readCount++;
				entered.add(userId);
				await (userId === "user-1" ? first : second);
				if (
					mode === "both fail" ||
					mode === "settlement rollback" ||
					(mode === "one failure" && userId === "user-1")
				)
					throw new Error("Synthetic provider failure");
				return { startIndex, totalRecordCount: 1, items: episodes(1) };
			},
		});
		const context = {
			prisma,
			instance,
			encryptor: { decrypt: () => "plaintext" },
			log: {
				info(record: { stage?: string; state?: string }) {
					if (record.stage === "guarded-read" && record.state !== "entered") firstJoined = true;
				},
				warn() {},
				error() {},
			} as never,
			now,
		};
		if (mode === "settlement rollback") {
			await prisma.$executeRaw`
					CREATE TRIGGER reject_synthetic_batch_settlement BEFORE UPDATE OF "state"
					ON "provider_observation_units"
					WHEN NEW."scopeKey" = 'collect:user-2:library-1' AND NEW."state" = 'failed'
					BEGIN SELECT RAISE(ABORT, 'synthetic second failure refusal'); END
				`;
		}
		const operation = runner({ ...context, signal: controller.signal });
		const joined = Promise.allSettled([operation]);
		try {
			await vi.waitFor(() => expect(entered).toEqual(new Set(["user-1", "user-2"])));
			if (mode === "cancel") controller.abort();
			if (mode === "cleanup acquired") {
				await prisma.libraryCleanupConfig.update({
					where: { userId: instance.userId },
					data: { runClaimToken: "synthetic-cleanup" },
				});
			}
			releaseFirst();
			await vi.waitFor(() => expect(firstJoined).toBe(true));
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				0,
			);
			expect(
				await prisma.providerObservationUnit.count({
					where: { runId: run.id, state: "running" },
				}),
			).toBe(2);
		} finally {
			releaseFirst();
			releaseSecond();
			await joined;
		}
		const countUnits = (state: string, attemptCount: number) =>
			prisma.providerObservationUnit.count({
				where: { runId: run.id, phase: "collect", state, attemptCount, claimToken: null },
			});
		const stageCount = () =>
			prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } });
		if (mode === "cancel") {
			await expect(operation).rejects.toMatchObject({ code: "PUBLICATION_CANCELLED" });
			expect(await countUnits("pending", 0)).toBe(2);
			expect(await stageCount()).toBe(0);
			return;
		}
		if (mode === "cleanup acquired") {
			await expect(operation).resolves.toMatchObject({ retryableDependencyFailure: true });
			expect(await stageCount()).toBe(0);
			await prisma.libraryCleanupConfig.update({
				where: { userId: instance.userId },
				data: { runClaimToken: null },
			});
			await expect(runner(context)).resolves.toMatchObject({ retryableDependencyFailure: true });
			expect(await countUnits("pending", 0)).toBe(2);
			expect(await stageCount()).toBe(0);
			return;
		}
		let settlement = operation;
		if (mode === "settlement rollback") {
			await expect(operation).rejects.toThrow();
			expect(
				await prisma.providerObservationUnit.count({
					where: { runId: run.id, state: "running", attemptCount: 0 },
				}),
			).toBe(2);
			await prisma.$executeRaw`DROP TRIGGER reject_synthetic_batch_settlement`;
			settlement = runner(context);
		}
		const failedCount =
			mode === "both fail" || mode === "settlement rollback" ? 2 : mode === "one failure" ? 1 : 0;
		await expect(settlement).resolves.toMatchObject({
			state: failedCount ? "failed" : "running",
			progressed: failedCount < 2,
		});
		expect(await countUnits("failed", 1)).toBe(failedCount);
		expect(await countUnits("complete", 0)).toBe(2 - failedCount);
		expect(await stageCount()).toBe(2 - failedCount);
		expect(readCount).toBe(2);
		if (mode === "success") {
			await expect(
				runner({ ...context, now: new Date(now.getTime() + 11_000) }),
			).resolves.toMatchObject({ state: "running", progressed: true, completedUnits: 4 });
			expect(readCount).toBe(4);
			await expect(
				runner({ ...context, now: new Date(now.getTime() + 22_000) }),
			).resolves.toMatchObject({ state: "complete", publishedItemCount: 1 });
			const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			});
			expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
				ok: true,
				metadata: { publicationLevel: "authoritative", itemCount: 1 },
			});
		}
		if (failedCount) {
			await expect(
				prisma.cacheRefreshStatus.findFirst({
					where: { instanceId: instance.id, cacheType: "jellyfin_episode" },
				}),
			).resolves.toMatchObject({
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "collection-deferred",
			});
			const early = new Date(now.getTime() + 29_999);
			await expect(runner({ ...context, now: early })).resolves.toMatchObject({
				state: "failed",
				progressed: false,
			});
			expect(await countUnits("failed", 1)).toBe(failedCount);
		}
	});

	it("pairs counted continuations after recovery and settles both subsequent failures", async () => {
		const { prisma, instance, run, now } = await batchFixture();
		const at = (seconds: number) => new Date(now.getTime() + seconds * 1_000);
		const requests: Array<[string, number]> = [];
		let allowRecoveryPage = false;
		const runner = createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () => ({}) as never,
			readPage: async ({ userId, startIndex }) => {
				requests.push([userId, startIndex]);
				if (!allowRecoveryPage || startIndex !== 0) throw new Error("Synthetic read failure");
				return { startIndex, totalRecordCount: 2, items: episodes(1) };
			},
		});
		const context = {
			prisma,
			instance,
			encryptor: { decrypt: () => "plaintext" },
			log: { warn() {}, error() {} } as never,
		};
		const units = () =>
			prisma.providerObservationUnit.findMany({
				where: { runId: run.id, phase: "collect" },
				orderBy: { ordinal: "asc" },
			});

		await runner({ ...context, now });
		expect(await units()).toMatchObject([
			{ state: "failed", attemptCount: 1 },
			{ state: "failed", attemptCount: 1 },
		]);
		allowRecoveryPage = true;
		requests.length = 0;
		await runner({ ...context, now: at(30) });
		expect(requests).toEqual([["user-1", 0]]);
		await runner({ ...context, now: at(30) });
		expect(requests).toEqual([
			["user-1", 0],
			["user-2", 0],
		]);
		const recovered = {
			state: "pending",
			attemptCount: 1,
			cursor: 1,
			expectedRawCount: 2,
			lastReasonCode: null,
		};
		expect(await units()).toMatchObject([recovered, recovered]);

		requests.length = 0;
		await runner({ ...context, now: at(41) });
		expect(requests.sort(([left], [right]) => left.localeCompare(right))).toEqual([
			["user-1", 1],
			["user-2", 1],
		]);
		const failed = {
			state: "failed",
			attemptCount: 2,
			cursor: 1,
			claimToken: null,
			nextAttemptAt: at(161),
		};
		expect(await units()).toMatchObject([failed, failed]);
	});

	it.each(["startup", "expired"] as const)(
		"keeps both failed V3 scopes retryable until their own outcome is known: %s",
		async (recovery) => {
			const { prisma, instance, run, now } = await batchFixture();
			const requests: string[] = [];
			const context = {
				prisma,
				instance,
				encryptor: { decrypt: () => "plaintext" },
				log: { warn() {}, error() {} } as never,
			};
			const makeRunner = (recoverSecond = false) =>
				createProductionJellyfinEpisodeWorkItemRunner({
					createClient: () => ({}) as never,
					readPage: async ({ userId, startIndex }) => {
						requests.push(userId);
						if (recoverSecond && userId === "user-2")
							return { startIndex, totalRecordCount: 2, items: episodes(1) };
						throw new Error("Synthetic provider unavailable");
					},
				});
			const runner = makeRunner();
			const at = (seconds: number) => new Date(now.getTime() + seconds * 1_000);
			const ledger = () =>
				prisma.providerObservationRun.findUniqueOrThrow({ where: { id: run.id } });
			const outer = () =>
				prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: {
						instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
					},
				});
			await runner({ ...context, now });
			for (const seconds of [30, 150]) {
				requests.length = 0;
				await runner({ ...context, now: at(seconds) });
				expect(await ledger()).toMatchObject({ state: "failed", nextAttemptAt: at(seconds) });
				expect(await outer()).toMatchObject({
					lastAttemptResult: "error",
					lastAttemptErrorMessage: "collection-deferred",
				});
				await runner({ ...context, now: at(seconds) });
				expect(requests).toEqual(["user-1", "user-2"]);
			}
			requests.length = 0;
			await runner({ ...context, now: at(750) });
			expect(await ledger()).toMatchObject({ state: "failed", nextAttemptAt: at(750) });
			const authority = createProviderPublicationAuthority(instance);
			const acquired = await claimProviderCacheRefreshAttempt(
				prisma,
				"jellyfin_episode",
				authority,
				{
					now: () => at(750),
				},
			);
			expect(acquired.status).toBe("acquired");
			const inherited = await claimJellyfinObservationBatch(prisma, {
				runId: run.id,
				now: at(750),
			});
			expect(inherited.map((claim) => claim.scopeKey)).toEqual(["collect:user-2:library-1"]);
			if (recovery === "startup") {
				await expect(
					reconcileInterruptedProviderCacheRefreshAttempts(prisma, {
						now: () => at(751),
					}),
				).resolves.toBe(1);
				await expect(ledger()).resolves.toMatchObject({ state: "failed", nextAttemptAt: at(751) });
			} else {
				await prisma.providerObservationUnit.update({
					where: { id: inherited[0]!.unitId },
					data: { nextAttemptAt: at(751) },
				});
			}
			await expect(makeRunner(true)({ ...context, now: at(751) })).resolves.toMatchObject({
				state: "failed",
				progressed: true,
			});
			expect(requests).toEqual(["user-1", "user-2"]);
			expect(await ledger()).toMatchObject({ state: "failed", nextAttemptAt: null });
			expect(await outer()).toMatchObject({
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "provider-unavailable",
			});
			await expect(
				prisma.providerObservationUnit.findFirst({
					where: { runId: run.id, scopeKey: "collect:user-2:library-1" },
				}),
			).resolves.toMatchObject({ state: "pending", attemptCount: 3, cursor: 1, claimToken: null });
			const renewalDeadline = () =>
				getAutomaticObservationRenewalDeadline(prisma, {
					runId: run.id,
					instanceId: instance.id,
					userId: instance.userId,
					parentGenerationId: run.parentGenerationId!,
					targetDigest: run.targetDigest,
					authorityKey: run.authorityKey,
					connectionGeneration: authority.connectionGeneration,
					identityGeneration: authority.identityGeneration,
					now: new Date(),
				});
			await expect(renewalDeadline()).resolves.toBeInstanceOf(Date);
			await prisma.providerObservationUnit.updateMany({
				where: { runId: run.id, scopeKey: "collect:user-2:library-1" },
				data: { cursor: 0, observedRawCount: 0, completedPages: 0 },
			});
			await expect(renewalDeadline()).resolves.toBeNull();
		},
	);

	it.each(["user-1", "user-2"])(
		"records a known V3 failure beside an ambiguous stage for %s",
		async (ambiguousUser) => {
			const { prisma, instance, run, now } = await batchFixture();
			const timedOut = new Prisma.PrismaClientKnownRequestError("Synthetic stage timeout", {
				code: "P2028",
				clientVersion: "test",
			});
			const injected = prisma.$extends({
				query: {
					jellyfinEpisodeObservationStage: {
						async createMany() {
							throw timedOut;
						},
					},
				},
			});
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () => ({}) as never,
				readPage: async ({ userId, startIndex }) => {
					if (userId !== ambiguousUser) throw new Error("Synthetic provider unavailable");
					return { startIndex, totalRecordCount: 1, items: episodes(1) };
				},
			});
			await expect(
				runner({
					prisma: injected as unknown as typeof prisma,
					instance,
					encryptor: { decrypt: () => "plaintext" },
					log: { warn() {}, error() {} } as never,
					now,
				}),
			).resolves.toMatchObject({ state: "failed", progressed: false });
			const units = await prisma.providerObservationUnit.findMany({
				where: { runId: run.id, phase: "collect" },
				select: { scopeKey: true, state: true, attemptCount: true, claimToken: true, cursor: true },
			});
			expect(units).toHaveLength(2);
			for (const unit of units) {
				const ambiguous = unit.scopeKey === `collect:${ambiguousUser}:library-1`;
				expect(unit).toMatchObject({
					state: ambiguous ? "pending" : "failed",
					attemptCount: ambiguous ? 0 : 1,
					claimToken: null,
					cursor: 0,
				});
			}
			await expect(
				prisma.providerObservationRun.findUnique({ where: { id: run.id } }),
			).resolves.toMatchObject({
				state: "failed",
				nextAttemptAt: new Date(now.getTime() + 30_000),
			});
		},
	);

	it("reports committed V3 peer progress once during deferred failure settlement", async () => {
		const { prisma, instance, run, now } = await batchFixture();
		let blocked = false;
		let reads = 0;
		const injected = prisma.$extends({
			query: {
				libraryCleanupConfig: {
					async findUnique({ args, query }) {
						const row = await query(args);
						return blocked && row ? { ...row, runClaimToken: "synthetic-cleanup" } : row;
					},
				},
			},
		});
		const runner = createProductionJellyfinEpisodeWorkItemRunner({
			createClient: () => ({}) as never,
			readPage: async ({ userId, startIndex }) => {
				reads++;
				if (userId === "user-1") throw new Error("Synthetic provider unavailable");
				return { startIndex, totalRecordCount: 1, items: episodes(1) };
			},
		});
		const context = {
			prisma: injected as unknown as typeof prisma,
			instance,
			now,
			encryptor: { decrypt: () => "plaintext" },
			log: {
				info(record: { stage?: string; state?: string }) {
					if (record.stage === "page-stage" && record.state === "succeeded") blocked = true;
				},
			} as never,
		};
		await expect(runner(context)).resolves.toMatchObject({
			retryableDependencyFailure: true,
			progressed: true,
		});
		await expect(runner(context)).resolves.toMatchObject({
			retryableDependencyFailure: true,
			progressed: false,
		});
		blocked = false;
		const before = await prisma.providerObservationUnit.findMany({
			where: { runId: run.id },
			orderBy: { ordinal: "asc" },
		});
		await expect(
			runner({ ...context, expectedCompletedRunId: "older-completed-run" }),
		).resolves.toMatchObject({
			superseded: true,
			progressed: false,
		});
		expect(
			await prisma.providerObservationUnit.findMany({
				where: { runId: run.id },
				orderBy: { ordinal: "asc" },
			}),
		).toEqual(before);
		await expect(runner(context)).resolves.toMatchObject({ state: "failed", progressed: false });
		expect(reads).toBe(2);
		await expect(
			prisma.providerObservationUnit.findFirst({
				where: { runId: run.id, scopeKey: "collect:user-1:library-1" },
			}),
		).resolves.toMatchObject({ state: "failed", attemptCount: 1, claimToken: null });
		await expect(
			prisma.providerObservationUnit.findFirst({
				where: { runId: run.id, scopeKey: "collect:user-2:library-1" },
			}),
		).resolves.toMatchObject({ state: "complete", cursor: 1, attemptCount: 0, claimToken: null });
	});

	it.each(["current", "replaced attempt", "cleanup acquired"] as const)(
		"stages an owned V3 page only while its write authority is current: %s",
		async (mode) => {
			const { prisma, seed, instance } = await fixture();
			const claim = await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: seed.attempt.attemptedAt,
			});
			if (!claim) throw new Error("Expected a collecting claim");
			if (mode === "replaced attempt") {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
					},
					data: { lastAttemptResult: "in_progress:22222222-2222-4222-8222-222222222222" },
				});
			}
			if (mode === "cleanup acquired") {
				await prisma.libraryCleanupConfig.create({
					data: { userId: instance.userId, runClaimToken: "synthetic-cleanup" },
				});
			}
			const onRejected = vi.fn();
			const progressed = await stageJellyfinEpisodePage(
				prisma,
				claim,
				seed.scopes[0]!,
				{ startIndex: 0, totalRecordCount: 1, items: episodes(1) },
				seed.attempt.attemptedAt,
				onRejected,
				{ authority: createProviderPublicationAuthority(instance), attempt: seed.attempt },
			);
			const accepted = mode === "current";
			expect(progressed).toBe(accepted);
			if (accepted) expect(onRejected).not.toHaveBeenCalled();
			else expect(onRejected).toHaveBeenCalledWith("attempt-authority-unavailable");
			expect(
				await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: claim.runId } }),
			).toBe(accepted ? 1 : 0);
			await expect(
				prisma.providerObservationUnit.findUnique({ where: { id: claim.unitId } }),
			).resolves.toMatchObject({
				cursor: accepted ? 1 : 0,
				attemptCount: 0,
				claimToken: accepted ? null : claim.claimToken,
			});
		},
	);

	it.each(["stable", "growth", "shrink", "retry", "empty-unknown", "coordinate-conflict"] as const)(
		"counts first/last/retry reads and retains both runner passes: %s",
		async (mode) => {
			const { prisma, seed, instance } = await fixture();
			const requests: Array<{ cursor: number; uncounted: boolean }> = [];
			let interrupted = false;
			const retryMode =
				mode === "retry" || mode === "empty-unknown" || mode === "coordinate-conflict";
			const finalTotal = mode === "growth" ? 4_000 : mode === "shrink" ? 2_500 : 3_000;
			const items = episodes(Math.max(3_000, finalTotal));
			const runner = createProductionJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: async () => [{ id: "user-1", name: "Current User" }],
						getLibraries: async () => [{ id: "library-1" }],
					}) as never,
				readPage: async (input) => {
					expect(input.limit).toBe(1_000);
					requests.push({ cursor: input.startIndex, uncounted: input.uncounted === true });
					// A wrong first/last/retry policy cannot satisfy this provider contract.
					expect(input.uncounted === true).toBe(!interrupted && input.startIndex === 1_000);
					if (retryMode && input.startIndex === 1_000 && !interrupted) {
						interrupted = true;
						if (mode === "retry") throw new Error("synthetic provider unavailable");
						return {
							startIndex: 1_000,
							totalRecordCount: null,
							countMode: "uncounted",
							items: mode === "empty-unknown" ? [] : [{ ...items[0]!, episodeNumber: 99 }],
						};
					}
					const total = input.startIndex < 2_000 ? 3_000 : finalTotal;
					return {
						startIndex: input.startIndex,
						items: items.slice(input.startIndex, Math.min(input.startIndex + input.limit, total)),
						...(input.uncounted
							? { totalRecordCount: null, countMode: "uncounted" as const }
							: { totalRecordCount: total }),
					};
				},
			});
			const context = {
				prisma,
				instance,
				encryptor: { decrypt: () => "plaintext" },
				log: { warn() {}, error() {} } as never,
			};
			const pageReads = mode === "growth" ? 8 : 6;
			for (let index = 0; index < (retryMode ? 3 : pageReads); index++) {
				const result = await runner({
					...context,
					// Retry admission must honor the persisted 30-second backoff
					// after the failure at second11, rather than reset its epoch.
					now: new Date(
						seed.attempt.attemptedAt.getTime() +
							(retryMode && index === 2 ? 42_000 : index * 11_000),
					),
				});
				expect(result, JSON.stringify(requests)).toMatchObject({
					state: retryMode && index === 1 ? "failed" : "running",
					progressed: !retryMode || index !== 1,
				});
				if (retryMode && index === 1) {
					const reset = mode === "coordinate-conflict";
					expect(
						await prisma.providerObservationUnit.findFirstOrThrow({
							where: { runId: seed.run.id, phase: "collect" },
						}),
					).toMatchObject({
						state: "failed",
						cursor: reset ? 0 : 1_000,
						observedRawCount: reset ? 0 : 1_000,
						expectedRawCount: reset ? null : 3_000,
						attemptCount: 1,
					});
					expect(
						await prisma.jellyfinEpisodeObservationStage.count({
							where: { runId: seed.run.id, pass: "collect" },
						}),
					).toBe(reset ? 0 : 1_000);
				}
			}
			if (retryMode) {
				expect(requests[2]).toEqual({
					cursor: mode === "coordinate-conflict" ? 0 : 1_000,
					uncounted: false,
				});
				expect(
					await prisma.providerObservationUnit.findFirstOrThrow({
						where: { runId: seed.run.id, phase: "collect" },
					}),
				).toMatchObject({
					state: "pending",
					cursor: mode === "coordinate-conflict" ? 1_000 : 2_000,
					attemptCount: 1,
				});
				return;
			}
			expect(requests).toEqual(
				Array.from({ length: 2 }, () => [
					{ cursor: 0, uncounted: false },
					{ cursor: 1_000, uncounted: true },
					{ cursor: 2_000, uncounted: false },
					...(mode === "growth" ? [{ cursor: 3_000, uncounted: false }] : []),
				]).flat(),
			);
			expect(requests.filter((request) => !request.uncounted)).toHaveLength(
				mode === "growth" ? 6 : 4,
			);
			for (const pass of ["collect", "verify"]) {
				const rows = await prisma.jellyfinEpisodeObservationStage.findMany({
					where: { runId: seed.run.id, pass },
					orderBy: { episodeNumber: "asc" },
				});
				expect(rows).toHaveLength(finalTotal);
				expect(new Set(rows.map((row) => row.jellyfinId)).size).toBe(finalTotal);
				expect(rows.map((row) => row.episodeNumber)).toEqual(
					Array.from({ length: finalTotal }, (_, index) => index + 1),
				);
			}
			expect(
				await runner({
					...context,
					now: new Date(seed.attempt.attemptedAt.getTime() + pageReads * 11_000),
				}),
			).toMatchObject({ state: "complete", publishedItemCount: finalTotal });
		},
		15_000,
	);

	it("admits only interior unknown pages and requires counted last pages before publication", async () => {
		const { prisma, seed } = await fixture(2_000);
		const firstPageRows = 1;
		const lastPageCursor = 2_001;
		const total = lastPageCursor + 1;
		const items = episodes(total);
		let tick = 0;
		const claim = () =>
			claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: new Date(seed.attempt.attemptedAt.getTime() + tick++ * 11_000),
				claimToken: `checkpoint-${tick}`,
			});
		const finalize = () =>
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			});
		for (const phase of ["collect", "verify"]) {
			const first = (await claim())!;
			expect(first.phase).toBe(phase);
			const firstUnknown = {
				startIndex: 0,
				totalRecordCount: null,
				countMode: "uncounted" as const,
				items: items.slice(0, firstPageRows),
			};
			expect(await stageJellyfinEpisodePage(prisma, first, seed.scopes[0]!, firstUnknown)).toBe(
				false,
			);
			expect(
				await stageJellyfinEpisodePage(
					prisma,
					first,
					seed.scopes[0]!,
					{ startIndex: 0, totalRecordCount: total, items: items.slice(0, firstPageRows) },
					seed.attempt.attemptedAt,
				),
			).toBe(true);
			const middle = (await claim())!;
			expect(middle).toMatchObject({ cursor: firstPageRows, expectedRawCount: total });
			for (const invalid of [
				{
					startIndex: firstPageRows,
					totalRecordCount: null,
					countMode: "uncounted" as const,
					items: [],
				},
				{
					startIndex: firstPageRows,
					totalRecordCount: null,
					countMode: "uncounted" as const,
					items: items.slice(firstPageRows),
				},
			])
				expect(await stageJellyfinEpisodePage(prisma, middle, seed.scopes[0]!, invalid)).toBe(
					false,
				);
			expect(
				await stageJellyfinEpisodePage(
					prisma,
					middle,
					seed.scopes[0]!,
					{
						startIndex: firstPageRows,
						totalRecordCount: null,
						countMode: "uncounted",
						items: items.slice(firstPageRows, lastPageCursor),
					},
					seed.attempt.attemptedAt,
				),
			).toBe(true);
			expect(
				await prisma.providerObservationUnit.findUniqueOrThrow({ where: { id: middle.unitId } }),
			).toMatchObject({
				state: "pending",
				cursor: lastPageCursor,
				observedRawCount: lastPageCursor,
				expectedRawCount: total,
			});
			const boundary = (await claim())!;
			expect(boundary).toMatchObject({ unitId: middle.unitId, cursor: lastPageCursor });
			expect(
				await stageJellyfinEpisodePage(prisma, boundary, seed.scopes[0]!, {
					startIndex: lastPageCursor,
					totalRecordCount: null,
					countMode: "uncounted",
					items: items.slice(lastPageCursor),
				}),
			).toBe(false);
			expect(
				await stageJellyfinEpisodePage(
					prisma,
					boundary,
					seed.scopes[0]!,
					{
						startIndex: lastPageCursor,
						totalRecordCount: total,
						items: items.slice(lastPageCursor),
					},
					seed.attempt.attemptedAt,
				),
			).toBe(true);
		}
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
		).toBe(total * 2);
		expect(await finalize()).toEqual({ published: true, itemCount: total });
		const rows = await prisma.jellyfinEpisodeCache.findMany({
			where: { instanceId: "jellyfin-1" },
			orderBy: { jellyfinId: "asc" },
		});
		expect(rows).toHaveLength(total);
	});

	it("refuses finalization of pending interior pages without replacing published rows", async () => {
		const { prisma, seed } = await fixture();
		const items = episodes(3_000);
		const first = (await claimObservationUnit(prisma, {
			runId: seed.run.id,
			now: seed.attempt.attemptedAt,
		}))!;
		expect(
			await stageJellyfinEpisodePage(
				prisma,
				first,
				seed.scopes[0]!,
				{ startIndex: 0, totalRecordCount: 3_000, items: items.slice(0, 1_000) },
				seed.attempt.attemptedAt,
			),
		).toBe(true);
		const middle = (await claimObservationUnit(prisma, {
			runId: seed.run.id,
			now: new Date(seed.attempt.attemptedAt.getTime() + 11_000),
		}))!;
		expect(
			await stageJellyfinEpisodePage(
				prisma,
				middle,
				seed.scopes[0]!,
				{
					startIndex: 1_000,
					totalRecordCount: null,
					countMode: "uncounted",
					items: items.slice(1_000, 2_000),
				},
				seed.attempt.attemptedAt,
			),
		).toBe(true);
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).toMatchObject({ published: false });
		expect(
			await prisma.jellyfinEpisodeCache.findMany({ where: { instanceId: "jellyfin-1" } }),
		).toEqual([expect.objectContaining({ jellyfinId: "old" })]);
	});
});

describe("saved V3 scope plan validation", () => {
	function fixture(pageSize: 1_000 | 2_000 = 1_000) {
		const catalogProvenance = buildJellyfinEpisodeCatalogProvenance(
			[
				{
					tmdbId: 42,
					mediaType: "series",
					libraryId: "library-1",
					libraryName: "Shows",
					title: "Series",
					jellyfinId: "series-1",
					lastWatchedAt: null,
					watchCount: 0,
					watchedByUsers: "[]",
					onDeck: false,
					userRating: null,
					collections: "[]",
					addedAt: null,
					thumb: null,
				},
			],
			[{ userId: "user-1", libraryId: "library-1" }],
		);
		if (!catalogProvenance) throw new Error("fixture catalog provenance is invalid");
		const parentLibraryDependencyFingerprint = "a".repeat(64);
		const plan = buildJellyfinEpisodeScopePlan(
			[{ userId: "user-1", userName: "not persisted", libraryId: "library-1" }],
			{
				parentLibraryGenerationId: "parent-generation",
				parentLibraryMetadataFingerprint: "b".repeat(64),
				parentLibraryDependencyFingerprint,
				catalogProvenance,
			},
			pageSize,
		);
		const parentGenerationId = jellyfinEpisodeCatalogGenerationKey(catalogProvenance)!;
		const authority = {
			provider: "jellyfin_episode" as const,
			cacheType: "jellyfin_episode" as const,
			instanceId: "jellyfin-1",
			parentGenerationId,
			targetDigest: plan.targetDigest,
			connectionGeneration: 1,
			identityGeneration: 1,
		};
		return {
			run: {
				...authority,
				authorityKey: buildObservationAuthorityKey(authority),
				activeSlotKey: buildObservationActiveSlotKey(authority),
				state: "running",
				targetCount: plan.targetCount,
				totalUnits: plan.units.length,
			},
			units: plan.units.map((unit) => ({
				...unit,
				scopePayload: unit.scopePayload ?? null,
				state: "pending",
			})),
			instanceId: authority.instanceId,
			parentGenerationId,
			connectionGeneration: 1,
			identityGeneration: 1,
		};
	}

	it("accepts an exact immutable V3 plan and rejects catalog provenance drift", () => {
		const input = fixture();
		expect(validateJellyfinEpisodeSavedV3Plan(input)?.scopes).toEqual([
			{ userId: "user-1", userName: "", libraryId: "library-1" },
		]);
		input.units[0]!.scopePayload = input.units[0]!.scopePayload!.replace(
			'"tmdbId":42',
			'"tmdbId":84',
		);
		expect(validateJellyfinEpisodeSavedV3Plan(input)).toBeNull();
	});
	it("preserves legacy 1,000-page runs and accepts only uniform pinned 2,000-page plans", () => {
		const legacy = fixture();
		expect(validateJellyfinEpisodeSavedV3Plan(legacy)?.plan).toEqual(
			expect.objectContaining({ targetDigest: legacy.run.targetDigest }),
		);
		const larger = fixture(2_000);
		expect(validateJellyfinEpisodeSavedV3Plan(larger)?.plan.units).toEqual(
			larger.units.map(({ state: _state, ...unit }) => unit),
		);
		larger.units[1]!.scopePayload = legacy.units[1]!.scopePayload;
		expect(validateJellyfinEpisodeSavedV3Plan(larger)).toBeNull();
	});
	it("accepts only claim-free failed V3 plans with a recorded failed unit", () => {
		const input = fixture();
		input.run.state = "failed";
		expect(validateJellyfinEpisodeSavedV3Plan(input)).toBeNull();
		input.units[0]!.state = "failed";
		expect(validateJellyfinEpisodeSavedV3Plan(input)).not.toBeNull();
		input.units[1]!.state = "running";
		expect(validateJellyfinEpisodeSavedV3Plan(input)).toBeNull();
		input.units[1]!.state = "pending";
		input.units[0]!.scopePayload = input.units[0]!.scopePayload!.replace(
			'"tmdbId":42',
			'"tmdbId":84',
		);
		expect(validateJellyfinEpisodeSavedV3Plan(input)).toBeNull();
	});

	it("stores one bounded catalog and small immutable references across sixteen units", () => {
		const input = fixture();
		const payload = JSON.parse(input.units[0]!.scopePayload!);
		const scopes = Array.from({ length: 8 }, (_, index) => ({
			userId: `user-${index}`,
			libraryId: "library-1",
		}));
		const catalog = {
			version: 3 as const,
			bindings: Array.from({ length: 4165 }, (_, index) => ({
				libraryId: "library-1",
				seriesId: `series-${String(index).padStart(32, "0")}`,
				tmdbId: index + 1,
			})),
			scopes,
		};
		const plan = buildJellyfinEpisodeScopePlan(
			scopes.map((scope) => ({ ...scope, userName: "" })),
			{ ...payload, catalogProvenance: catalog },
		);
		expect(plan.units).toHaveLength(16);
		expect(
			plan.units.filter((unit) => "catalogProvenance" in JSON.parse(unit.scopePayload!)),
		).toHaveLength(1);
		expect(Buffer.byteLength(plan.units[0]!.scopePayload!)).toBeLessThanOrEqual(1048576);
		for (const unit of plan.units.slice(1))
			expect(Buffer.byteLength(unit.scopePayload!)).toBeLessThanOrEqual(4096);
	});

	it("rejects a replaced non-root catalog reference without modifying its root", () => {
		const input = fixture();
		const payload = JSON.parse(input.units[1]!.scopePayload!);
		input.units[1]!.scopePayload = JSON.stringify({
			...payload,
			catalogGenerationKey: `jellyfin-episode-parent-v3:${"f".repeat(64)}`,
		});
		expect(validateJellyfinEpisodeSavedV3Plan(input)).toBeNull();
	});
});

describe("durable Jellyfin episode page-count bounds", () => {
	it.each([
		[0, 1, true],
		[4_000, 1, false],
		[4_000, 2, true],
		[4_000, 4, true],
		[4_000, 4_001, false],
	] as const)("checks %i observed rows and %i completed pages", (rows, pages, valid) => {
		expect(hasPlausibleJellyfinEpisodePageCount(rows, pages, 2_000)).toBe(valid);
	});
});

async function database() {
	const directory = mkdtempSync(join(tmpdir(), "jellyfin-episode-stage-"));
	const dbPath = join(directory, "test.db");
	schemaFixture.copyTo(dbPath);
	const prisma = createTestPrismaClient(dbPath);
	databases.push({ directory, prisma });
	await prisma.user.create({
		data: { id: "user-1", username: `episode-${Date.now()}-${Math.random()}` },
	});
	await prisma.serviceInstance.create({
		data: {
			id: "jellyfin-1",
			userId: "user-1",
			service: "JELLYFIN",
			label: "Jellyfin",
			baseUrl: "http://jellyfin.invalid",
			encryptedApiKey: "cipher",
			encryptionIv: "iv",
			connectionGeneration: 1,
			identityGeneration: 1,
		},
	});
	return prisma;
}

afterEach(async () => {
	for (const entry of databases.splice(0)) {
		await entry.prisma.$disconnect();
		rmSync(entry.directory, { recursive: true, force: true });
	}
	vi.clearAllMocks();
});

function hash(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function completeFinalizerFixture(
	prisma: Awaited<ReturnType<typeof database>>,
	now = new Date("2026-09-07T00:00:00.000Z"),
) {
	const attempt = { attemptedAt: now, resultMarker: "in_progress:episode-attempt" };
	const scopes = [{ userId: "user-1", userName: "Current User", libraryId: "library-1" }];
	const plan = buildJellyfinEpisodeScopePlan(scopes);
	const parentRow = {
		instanceId: "jellyfin-1",
		tmdbId: 42,
		mediaType: "series" as const,
		libraryId: "library-1",
		libraryName: "Library",
		title: "Show",
		jellyfinId: "series-1",
		lastWatchedAt: null,
		watchCount: 0,
		watchedByUsers: "[]",
		onDeck: false,
		userRating: null,
		collections: "[]",
		addedAt: null,
		thumb: null,
		connectionGeneration: 1,
		identityGeneration: 1,
	};
	const receiptUnit = {
		scopeKey: "library:library-1",
		expectedRawCount: 1,
		pagesAttempted: 1,
		pagesCompleted: 1,
		rawObserved: 1,
		sourceBindings: 1,
		canonicalEntities: 1,
		acceptedSkips: [],
		fatalCount: 0,
	};
	const metadata = encodeJellyfinLibraryGenerationMetadata({
		version: 1,
		provider: "jellyfin",
		cacheType: "jellyfin",
		publicationLevel: "authoritative",
		completeness: "complete",
		canonicalizationVersion: 1,
		itemCount: 1,
		connectionGeneration: 1,
		identityGeneration: 1,
		contentFingerprint: fingerprintJellyfinLibraryRows([parentRow]),
		coverageReceipt: {
			version: 2,
			provider: "jellyfin",
			attemptStartedAt: now.toISOString(),
			observedAt: now.toISOString(),
			evidence: "complete",
			units: [receiptUnit],
			publishedCanonicalEntities: 1,
			domains: ["library-inventory", "mapping", "watch-count", "watch-attribution", "on-deck"].map(
				(domain) => ({
					domain,
					evidence: "complete" as const,
					valueSemantics: "exact" as const,
					units: [{ ...receiptUnit, scopeKey: `${domain}:library-1` }],
					publishedCanonicalEntities: 1,
				}),
			),
		},
	});
	await prisma.jellyfinCache.create({ data: parentRow });
	await prisma.cacheRefreshStatus.createMany({
		data: [
			{
				instanceId: "jellyfin-1",
				cacheType: "jellyfin",
				lastRefreshedAt: now,
				lastResult: "success",
				itemCount: 1,
				generationId: "parent-1",
				generationMetadata: metadata,
				lastAttemptAt: now,
				lastAttemptResult: "success",
				connectionGeneration: 1,
				identityGeneration: 1,
			},
			{
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				lastRefreshedAt: now,
				lastResult: "success",
				itemCount: 1,
				generationId: "old",
				generationMetadata: "old",
				lastAttemptAt: now,
				lastAttemptResult: attempt.resultMarker,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
		],
	});
	await prisma.jellyfinEpisodeCache.create({
		data: {
			instanceId: "jellyfin-1",
			showTmdbId: 99,
			seasonNumber: 1,
			episodeNumber: 1,
			jellyfinId: "old",
			title: "Old",
			watched: false,
			watchedByUsers: "[]",
			connectionGeneration: 1,
			identityGeneration: 1,
		},
	});
	const run = await createOrLoadObservationRun(prisma, {
		authority: {
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			instanceId: "jellyfin-1",
			parentGenerationId: "parent-1",
			targetDigest: plan.targetDigest,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
		units: plan.units,
	});
	const units = await prisma.providerObservationUnit.findMany({
		where: { runId: run.id },
		orderBy: { ordinal: "asc" },
	});
	await prisma.providerObservationUnit.updateMany({
		where: { runId: run.id },
		data: {
			state: "complete",
			completedAt: now,
			cursor: 1,
			expectedRawCount: 1,
			observedRawCount: 1,
		},
	});
	await prisma.providerObservationRun.update({
		where: { id: run.id },
		data: { completedUnits: 2, completedWork: 1 },
	});
	const digest = hash(["jellyfin-user", "user-1"]);
	for (const unit of units) {
		await prisma.jellyfinEpisodeObservationStage.create({
			data: {
				runId: run.id,
				unitId: unit.id,
				userKeyDigest: digest,
				pass: unit.phase,
				jellyfinId: "episode-1",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 1,
				title: "Pilot",
				played: true,
				playCount: 1,
				lastPlayedAt: now,
				userName: "",
			},
		});
	}
	return { attempt, plan, run, scopes };
}

async function expectInvalidatedWithPublishedCachePreserved(
	prisma: Awaited<ReturnType<typeof database>>,
	runId: string,
) {
	expect(
		await prisma.jellyfinEpisodeCache.findMany({ where: { instanceId: "jellyfin-1" } }),
	).toEqual([expect.objectContaining({ showTmdbId: 99, jellyfinId: "old" })]);
	expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId } })).toBe(0);
	expect(await prisma.providerObservationRun.findUnique({ where: { id: runId } })).toMatchObject({
		state: "invalidated",
		activeSlotKey: null,
	});
	expect(
		await prisma.cacheRefreshStatus.findUnique({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
		}),
	).toMatchObject({ generationId: "old", lastResult: "success" });
}

async function bindV2Fixture(
	prisma: Awaited<ReturnType<typeof database>>,
	runId: string,
	scopes: Parameters<typeof buildJellyfinEpisodeScopePlan>[0],
) {
	const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
		where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
	});
	const rows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
	const decoded = decodeJellyfinLibraryGenerationMetadata(parent.generationMetadata);
	if (!decoded.ok) throw new Error("fixture parent metadata is invalid");
	if (decoded.metadata.coverageReceipt.version !== 2) throw new Error("fixture receipt must be V2");
	const inventory = decoded.metadata.coverageReceipt.domains.find(
		(domain) => domain.domain === "library-inventory",
	);
	if (!inventory) throw new Error("fixture inventory domain is missing");
	const normalizedParentMetadata = encodeJellyfinLibraryGenerationMetadata({
		...decoded.metadata,
		coverageReceipt: {
			...decoded.metadata.coverageReceipt,
			domains: decoded.metadata.coverageReceipt.domains.map((domain) =>
				domain.domain === "library-inventory"
					? {
							...domain,
							units: domain.units.map((unit) => ({
								...unit,
								scopeKey: "user:user-1/library:library-1/inventory",
							})),
						}
					: domain,
			),
		},
	});
	await prisma.cacheRefreshStatus.update({
		where: { id: parent.id },
		data: { generationMetadata: normalizedParentMetadata },
	});
	const persistedDecoded = decodeJellyfinLibraryGenerationMetadata(normalizedParentMetadata);
	if (!persistedDecoded.ok) throw new Error("normalized parent metadata is invalid");
	const provenance = {
		parentLibraryGenerationId: parent.generationId!,
		parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
			persistedDecoded.metadata,
		),
	};
	const dependency = fingerprintJellyfinEpisodeParentDependency(
		"jellyfin-1",
		persistedDecoded.metadata,
		rows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
	);
	if (!dependency) throw new Error("fixture parent dependency is invalid");
	const plan = buildJellyfinEpisodeScopePlan(scopes, provenance);
	const authority = {
		provider: "jellyfin_episode" as const,
		cacheType: "jellyfin_episode" as const,
		instanceId: "jellyfin-1",
		parentGenerationId: jellyfinEpisodeParentGenerationKey(dependency),
		targetDigest: plan.targetDigest,
		connectionGeneration: 1,
		identityGeneration: 1,
	};
	await prisma.providerObservationRun.update({
		where: { id: runId },
		data: {
			parentGenerationId: authority.parentGenerationId,
			targetDigest: plan.targetDigest,
			targetCount: plan.targetCount,
			authorityKey: buildObservationAuthorityKey(authority),
		},
	});
	for (const unit of plan.units) {
		await prisma.providerObservationUnit.updateMany({
			where: { runId, ordinal: unit.ordinal },
			data: { scopePayload: unit.scopePayload },
		});
	}
	return provenance;
}

async function bindV3Fixture(
	prisma: Awaited<ReturnType<typeof database>>,
	runId: string,
	options: {
		extraVerify?: boolean;
		watchDrift?: boolean;
		pageSize?: 1_000 | 2_000;
		episodeScopes?: Array<{ userId: string; userName: string; libraryId: string }>;
	} = {},
) {
	await bindV2Fixture(prisma, runId, [
		{ userId: "user-1", userName: "Current User", libraryId: "library-1" },
	]);
	const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
		where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
	});
	const decoded = decodeJellyfinLibraryGenerationMetadata(parent.generationMetadata);
	if (!decoded.ok) throw new Error("fixture parent metadata is invalid");
	const parentRows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
	const dependency = fingerprintJellyfinEpisodeParentDependency(
		"jellyfin-1",
		decoded.metadata,
		parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
	);
	if (!dependency) throw new Error("fixture parent dependency is invalid");
	const catalog = buildJellyfinEpisodeCatalogProvenance(
		parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
		[{ userId: "user-1", libraryId: "library-1" }],
	);
	if (!catalog) throw new Error("fixture catalog provenance is invalid");
	const scopes = options.episodeScopes ?? [
		{ userId: "user-1", userName: "Current User", libraryId: "library-1" },
	];
	const plan = buildJellyfinEpisodeScopePlan(
		scopes,
		{
			parentLibraryGenerationId: parent.generationId!,
			parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
				decoded.metadata,
			),
			parentLibraryDependencyFingerprint: dependency,
			catalogProvenance: catalog,
		},
		options.pageSize,
	);
	const parentGenerationId = jellyfinEpisodeCatalogGenerationKey(catalog)!;
	const authority = {
		provider: "jellyfin_episode" as const,
		cacheType: "jellyfin_episode" as const,
		instanceId: "jellyfin-1",
		parentGenerationId,
		targetDigest: plan.targetDigest,
		connectionGeneration: 1,
		identityGeneration: 1,
	};
	await prisma.providerObservationRun.update({
		where: { id: runId },
		data: {
			parentGenerationId,
			targetDigest: plan.targetDigest,
			targetCount: plan.targetCount,
			authorityKey: buildObservationAuthorityKey(authority),
		},
	});
	for (const unit of plan.units) {
		await prisma.providerObservationUnit.updateMany({
			where: { runId, ordinal: unit.ordinal },
			data: { scopePayload: unit.scopePayload },
		});
	}
	const verify = plan.units.find((unit) => unit.phase === "verify");
	if (!verify) throw new Error("fixture verify unit is missing");
	if (options.watchDrift) {
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId, pass: "verify" },
			data: { played: false, playCount: 0, lastPlayedAt: null },
		});
	}
	if (options.extraVerify) {
		await prisma.providerObservationUnit.update({
			where: {
				id: (
					await prisma.providerObservationUnit.findFirstOrThrow({
						where: { runId, phase: "verify" },
					})
				).id,
			},
			data: { expectedRawCount: 2, observedRawCount: 2, cursor: 2 },
		});
		await prisma.jellyfinEpisodeObservationStage.create({
			data: {
				runId,
				unitId: (
					await prisma.providerObservationUnit.findFirstOrThrow({
						where: { runId, phase: "verify" },
					})
				).id,
				userKeyDigest: hash(["jellyfin-user", "user-1"]),
				pass: "verify",
				jellyfinId: "episode-2",
				seriesId: "unmapped-series",
				seasonNumber: 1,
				episodeNumber: 2,
				title: "Added",
				played: true,
				playCount: 1,
				lastPlayedAt: null,
				userName: "",
			},
		});
	}
}

async function replaceRunWithV3Scopes(
	prisma: Awaited<ReturnType<typeof database>>,
	scopes: Array<{ userId: string; userName: string; libraryId: string }>,
	itemsByUser: Record<
		string,
		Array<{ jellyfinId: string; played: boolean; playCount: number; lastPlayedAt: Date | null }>
	>,
	attemptedAt: Date,
	retainPrior = false,
) {
	const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
		where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
	});
	const parentRows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
	const parentMetadata = decodeJellyfinLibraryGenerationMetadata(parent.generationMetadata);
	if (!parentMetadata.ok || parentMetadata.metadata.coverageReceipt.version !== 2)
		throw new Error("fixture parent metadata is invalid");
	const coverageReceipt = parentMetadata.metadata.coverageReceipt;
	const inventoryScopeRows = scopes.map(({ userId, libraryId }) => ({
		...coverageReceipt.domains.find((domain) => domain.domain === "library-inventory")!.units[0]!,
		scopeKey: `user:${userId}/library:${libraryId}/inventory`,
	}));
	const normalizedParentMetadata = encodeJellyfinLibraryGenerationMetadata({
		...parentMetadata.metadata,
		coverageReceipt: {
			...coverageReceipt,
			domains: coverageReceipt.domains.map((domain) =>
				domain.domain === "library-inventory" ? { ...domain, units: inventoryScopeRows } : domain,
			),
		},
	});
	await prisma.cacheRefreshStatus.update({
		where: { id: parent.id },
		data: { generationMetadata: normalizedParentMetadata },
	});
	const normalizedParent = decodeJellyfinLibraryGenerationMetadata(normalizedParentMetadata);
	if (!normalizedParent.ok) throw new Error("normalized parent metadata is invalid");
	const dependency = fingerprintJellyfinEpisodeParentDependency(
		"jellyfin-1",
		normalizedParent.metadata,
		parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
	);
	if (!dependency) throw new Error("fixture parent dependency is invalid");
	const catalog = buildJellyfinEpisodeCatalogProvenance(
		parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
		scopes.map(({ userId, libraryId }) => ({ userId, libraryId })),
	);
	if (!catalog) throw new Error("fixture catalog provenance is invalid");
	const plan = buildJellyfinEpisodeScopePlan(scopes, {
		parentLibraryGenerationId: parent.generationId!,
		parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
			normalizedParent.metadata,
		),
		parentLibraryDependencyFingerprint: dependency,
		catalogProvenance: catalog,
	});
	if (!retainPrior) {
		await prisma.providerObservationRun.deleteMany({
			where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
		});
	}
	const parentGenerationId = jellyfinEpisodeCatalogGenerationKey(catalog)!;
	const run = await createOrLoadObservationRun(prisma, {
		authority: {
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			instanceId: "jellyfin-1",
			parentGenerationId,
			targetDigest: plan.targetDigest,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
		units: plan.units,
	});
	const units = await prisma.providerObservationUnit.findMany({
		where: { runId: run.id },
		orderBy: { ordinal: "asc" },
	});
	for (const unit of units) {
		const payload = JSON.parse(unit.scopePayload!) as { userId: string };
		const items = itemsByUser[payload.userId] ?? [];
		await prisma.providerObservationUnit.update({
			where: { id: unit.id },
			data: {
				state: "complete",
				completedAt: attemptedAt,
				cursor: items.length,
				expectedRawCount: items.length,
				observedRawCount: items.length,
			},
		});
		for (const item of items) {
			await prisma.jellyfinEpisodeObservationStage.create({
				data: {
					runId: run.id,
					unitId: unit.id,
					userKeyDigest: hash(["jellyfin-user", payload.userId]),
					pass: unit.phase,
					jellyfinId: item.jellyfinId,
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: item.jellyfinId === "episode-1" ? 1 : 2,
					title: item.jellyfinId === "episode-1" ? "Pilot" : "Second",
					played: item.played,
					playCount: item.playCount,
					lastPlayedAt: item.lastPlayedAt,
					userName: "",
				},
			});
		}
	}
	await prisma.providerObservationRun.update({
		where: { id: run.id },
		data: { completedUnits: units.length, completedWork: plan.targetCount },
	});
	return { run, plan };
}

async function finalizerState(prisma: Awaited<ReturnType<typeof database>>, runId: string) {
	return {
		rows: await prisma.jellyfinEpisodeCache.findMany({
			where: { instanceId: "jellyfin-1" },
			orderBy: { id: "asc" },
		}),
		status: await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: {
					instanceId: "jellyfin-1",
					cacheType: "jellyfin_episode",
				},
			},
		}),
		run: await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: runId } }),
		stages: await prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId },
			orderBy: { id: "asc" },
		}),
	};
}

async function rewriteAuthoritativeParent(prisma: Awaited<ReturnType<typeof database>>) {
	const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
		where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
	});
	const rows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
	const metadata = JSON.parse(status.generationMetadata!) as Record<string, unknown> & {
		coverageReceipt: {
			publishedCanonicalEntities?: number;
			units: Array<Record<string, unknown>>;
			domains: Array<{
				publishedCanonicalEntities?: number;
				units: Array<Record<string, unknown>>;
			}>;
		};
	};
	const updateUnit = (unit: Record<string, unknown>) => ({
		...unit,
		expectedRawCount: rows.length,
		rawObserved: rows.length,
		sourceBindings: rows.length,
		canonicalEntities: rows.length,
	});
	metadata.itemCount = rows.length;
	metadata.contentFingerprint = fingerprintJellyfinLibraryRows(
		rows.map((row) => ({
			...row,
			mediaType: row.mediaType as "movie" | "series",
		})),
	);
	metadata.coverageReceipt.publishedCanonicalEntities = rows.length;
	metadata.coverageReceipt.units = metadata.coverageReceipt.units.map(updateUnit);
	metadata.coverageReceipt.domains = metadata.coverageReceipt.domains.map((domain) => ({
		...domain,
		publishedCanonicalEntities: rows.length,
		units: domain.units.map(updateUnit),
	}));
	await prisma.cacheRefreshStatus.update({
		where: { id: status.id },
		data: {
			itemCount: rows.length,
			generationMetadata: encodeJellyfinLibraryGenerationMetadata(metadata),
		},
	});
}

function positiveOnlyParentMetadata(generationMetadata: string): string {
	const metadata = JSON.parse(generationMetadata) as Record<string, unknown> & {
		itemCount: number;
		coverageReceipt: {
			provider: "jellyfin" | "emby";
			attemptStartedAt: string;
			observedAt: string;
			units: Array<Record<string, unknown>>;
		};
	};
	metadata.publicationLevel = "positive-only";
	metadata.completeness = "partial";
	metadata.coverageReceipt = {
		version: 1,
		provider: metadata.coverageReceipt.provider,
		attemptStartedAt: metadata.coverageReceipt.attemptStartedAt,
		observedAt: metadata.coverageReceipt.observedAt,
		evidence: "positive-only",
		units: metadata.coverageReceipt.units,
		publishedCanonicalEntities: metadata.itemCount,
	} as typeof metadata.coverageReceipt;
	return encodeJellyfinLibraryGenerationMetadata(metadata);
}

function mixedDomainParentMetadata(generationMetadata: string): string {
	const metadata = JSON.parse(generationMetadata) as Record<string, unknown> & {
		coverageReceipt: {
			domains: Array<Record<string, unknown>>;
		};
	};
	metadata.coverageReceipt.domains = metadata.coverageReceipt.domains.map((domain) =>
		domain.domain === "watch-count"
			? { ...domain, evidence: "positive-only", valueSemantics: "lower-bound" }
			: domain,
	);
	return encodeJellyfinLibraryGenerationMetadata(metadata);
}

function lowerBoundMappingParentMetadata(generationMetadata: string): string {
	const metadata = JSON.parse(generationMetadata) as Record<string, unknown> & {
		coverageReceipt: { evidence: string; domains: Array<Record<string, unknown>> };
	};
	metadata.publicationLevel = "positive-only";
	metadata.completeness = "partial";
	metadata.coverageReceipt.evidence = "positive-only";
	metadata.coverageReceipt.domains = metadata.coverageReceipt.domains.map((domain) =>
		domain.domain === "mapping"
			? { ...domain, evidence: "positive-only", valueSemantics: "lower-bound" }
			: domain,
	);
	return encodeJellyfinLibraryGenerationMetadata(metadata);
}

async function addStagePair(
	prisma: Awaited<ReturnType<typeof database>>,
	runId: string,
	row: {
		jellyfinId: string;
		seriesId: string;
		seasonNumber?: number;
		episodeNumber?: number;
		played?: boolean;
	},
) {
	const units = await prisma.providerObservationUnit.findMany({
		where: { runId },
		orderBy: { ordinal: "asc" },
	});
	const userKeyDigest = hash(["jellyfin-user", "user-1"]);
	for (const unit of units) {
		await prisma.jellyfinEpisodeObservationStage.create({
			data: {
				runId,
				unitId: unit.id,
				userKeyDigest,
				pass: unit.phase,
				jellyfinId: row.jellyfinId,
				seriesId: row.seriesId,
				seasonNumber: row.seasonNumber ?? 1,
				episodeNumber: row.episodeNumber ?? 1,
				title: "Second copy",
				played: row.played ?? true,
				playCount: row.played === false ? 0 : 1,
				lastPlayedAt: row.played === false ? null : new Date("2026-09-07T00:00:00.000Z"),
				userName: "",
			},
		});
	}
	await prisma.providerObservationUnit.updateMany({
		where: { runId },
		data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
	});
}

async function replaceRunWithScopes(
	prisma: Awaited<ReturnType<typeof database>>,
	attempt: { attemptedAt: Date; resultMarker: string },
	scopes: Array<{ userId: string; userName: string; libraryId: string }>,
	itemsByScope: Record<
		string,
		Array<{
			jellyfinId: string;
			seriesId: string;
			seasonNumber: number;
			episodeNumber: number;
			played: boolean;
			lastPlayedAt: Date | null;
		}>
	>,
) {
	await prisma.providerObservationRun.deleteMany({
		where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
	});
	const plan = buildJellyfinEpisodeScopePlan(scopes);
	const run = await createOrLoadObservationRun(prisma, {
		authority: {
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			instanceId: "jellyfin-1",
			parentGenerationId: "parent-1",
			targetDigest: plan.targetDigest,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
		units: plan.units,
	});
	const units = await prisma.providerObservationUnit.findMany({
		where: { runId: run.id },
		orderBy: { ordinal: "asc" },
	});
	for (const unit of units) {
		const scope = JSON.parse(unit.scopePayload!) as { userId: string; libraryId: string };
		const items = itemsByScope[`${scope.userId}:${scope.libraryId}`] ?? [];
		await prisma.providerObservationUnit.update({
			where: { id: unit.id },
			data: {
				state: "complete",
				completedAt: attempt.attemptedAt,
				cursor: items.length,
				expectedRawCount: items.length,
				observedRawCount: items.length,
			},
		});
		for (const item of items) {
			await prisma.jellyfinEpisodeObservationStage.create({
				data: {
					runId: run.id,
					unitId: unit.id,
					userKeyDigest: hash(["jellyfin-user", scope.userId]),
					pass: unit.phase,
					jellyfinId: item.jellyfinId,
					seriesId: item.seriesId,
					seasonNumber: item.seasonNumber,
					episodeNumber: item.episodeNumber,
					title: "Episode",
					played: item.played,
					playCount: item.played ? 1 : 0,
					lastPlayedAt: item.lastPlayedAt,
					userName: "",
				},
			});
		}
	}
	await prisma.providerObservationRun.update({
		where: { id: run.id },
		data: { completedUnits: units.length, completedWork: plan.targetCount },
	});
	return { plan, run };
}

type WorkerInvocation = (
	payload: JellyfinEpisodeFinalizationWorkerPayload,
) => ReturnType<typeof runJellyfinEpisodeFinalizerWorker>;

async function withRecoveryWorker(
	databaseUrl: string,
	db: ReturnType<typeof createTestPrismaClient>,
	verify: (
		prisma: ReturnType<typeof createTestPrismaClient>,
		invoke: WorkerInvocation,
	) => Promise<void>,
	direct = false,
) {
	const actor = !direct && process.env.SQLITE_RESTORE_ACTUAL_FINALIZER_FILE;
	if (actor) {
		// The native SQLite CI launcher supplies the production worker bundle.
		await db.$disconnect();
		const runtime = await openRestoreRuntime({ databaseUrl });
		try {
			await runtime.bindDestination("worker-recovery-fixture");
			await runtime.activate();
			const client = createRuntimePrismaClient(runtime);
			try {
				await runtime.runOperation(() =>
					verify(client.prisma, (payload) =>
						runJellyfinEpisodeFinalizerWorker(payload, {
							createWorker: (_url, workerData, transferList) =>
								new Worker(pathToFileURL(actor), { workerData, transferList }),
						}),
					),
				);
			} finally {
				await client.close();
			}
		} finally {
			await runtime.close();
		}
		return;
	}
	// Direct unit runs lack the native launcher's storage owner and bundled actor.
	// Exercise the same worker entry against SQLite, substituting only its runtime and identity.
	const admission = await import("../../backup/restore-runtime-admission.js");
	const runtimeClient = await import("../../backup/restore-runtime-client.js");
	const open = vi.spyOn(admission, "openRestoreRuntimeWorker").mockResolvedValue({
		runOperation: (operation: () => unknown) => operation(),
		close: async () => {},
	} as never);
	const client = vi
		.spyOn(runtimeClient, "createRuntimePrismaClient")
		.mockReturnValue({ prisma: db } as never);
	identityModuleMocks.readProviderIdentity.mockResolvedValue({
		service: "JELLYFIN",
		identityKind: "jellyfin-server-id",
		rawIdentity: "synthetic-server",
		confirmationDigest: "a".repeat(64),
		fingerprint: "a".repeat(12),
	});
	try {
		await verify(db, (payload) =>
			executeJellyfinEpisodeFinalization({
				...payload,
				runtimeBinding: { record: { phase: "running" } } as never,
			}),
		);
	} finally {
		client.mockRestore();
		open.mockRestore();
	}
}

describe("SQLite v4 publication recovery transport", { timeout: 60_000 }, () => {
	it.each([
		"ordinary",
		"recovery",
		"lease",
		"episode-stage",
		"watch-stage",
		"between-batches",
		"absent",
	] as const)("checks %s against same-time takeover before and after staging", async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), "jellyfin-recovery-worker-"));
		const path = join(directory, "worker.db");
		schemaFixture.copyTo(path);
		chmodSync(path, 0o600);
		const databaseUrl = `file:${path}`;
		const requests: string[] = [];
		const server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ Id: "synthetic-server", ServerName: "Synthetic", Version: "1.0" }));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw Error("Missing test listener");
		const db = createTestPrismaClient(path);
		databases.push({ directory, prisma: db });
		try {
			const seed = await seedRuntimeJellyfinFinalization(db, `http://127.0.0.1:${address.port}`);
			const where = {
				instanceId_cacheType: { instanceId: seed.instance.id, cacheType: "jellyfin_episode" },
			};
			const attempt = {
				...seed.attempt,
				resultMarker: "in_progress:11111111-1111-4111-8111-111111111111",
			};
			await db.cacheRefreshStatus.update({
				where,
				data: { lastAttemptResult: attempt.resultMarker },
			});
			const direct = mode !== "ordinary" && mode !== "recovery";
			await withRecoveryWorker(
				databaseUrl,
				db,
				async (prisma, invoke) => {
					const state = async () => ({
						status: await prisma.cacheRefreshStatus.findUniqueOrThrow({ where }),
						run: await prisma.providerObservationRun.findUniqueOrThrow({
							where: { id: seed.runId },
						}),
						stages: await prisma.jellyfinEpisodeObservationStage.findMany({
							where: { runId: seed.runId },
							orderBy: { id: "asc" },
						}),
						units: await prisma.providerObservationUnit.findMany({
							where: { runId: seed.runId },
							orderBy: { id: "asc" },
						}),
						pointer: await prisma.jellyfinNativeWatchPublication.findUnique({
							where: { instanceId: seed.instance.id },
						}),
						exclusions: await prisma.jellyfinEpisodeObservationExclusion.findMany({
							where: { runId: seed.runId },
						}),
						lease: await prisma.jellyfinEpisodePreparation.findUnique({
							where: { runId: seed.runId },
						}),
						watches: await prisma.jellyfinNativeWatchRow.findMany({ where: { runId: seed.runId } }),
						rows: await prisma.jellyfinEpisodeGenerationRow.findMany(),
						showReceipts: await prisma.jellyfinEpisodeGenerationShowReceipt.findMany(),
						scopeReceipts: await prisma.jellyfinNativeWatchScopeReceipt.findMany(),
					});
					const before = await state();
					const wake = { ...seed, databaseUrl, attempt, recoveryOnly: true as const };
					if (direct) {
						const episode = await import("../jellyfin-episode-generation-repository.js");
						const watch = await import("../jellyfin-native-watch-repository.js");
						let replaced: Awaited<ReturnType<typeof state>> | undefined;
						const takeover = async () => {
							await prisma.cacheRefreshStatus.update({
								where,
								data:
									mode === "episode-stage"
										? { lastAttemptAt: new Date(attempt.attemptedAt.getTime() + 1) }
										: { lastAttemptResult: "in_progress:33333333-3333-4333-8333-333333333333" },
							});
							replaced = await state();
						};
						if (mode === "between-batches" || mode === "absent") {
							// After the row transaction commits, displace the claim before receipts.
							const transactions = prisma as unknown as {
								$transaction: (...args: unknown[]) => Promise<unknown>;
							};
							const transaction = transactions.$transaction.bind(prisma);
							const spy = vi
								.spyOn(transactions, "$transaction")
								.mockImplementation(async (...args) => {
									const result = await transaction(...args);
									if (
										!replaced &&
										(await prisma.jellyfinNativeWatchRow.count({ where: { runId: seed.runId } }))
									) {
										if (mode === "absent") {
											await prisma.cacheRefreshStatus.delete({ where });
											const lease = await prisma.jellyfinEpisodePreparation.findUniqueOrThrow({
												where: { runId: seed.runId },
											});
											replaced = { ...before, lease };
										} else await takeover();
									}
									return result;
								});
							try {
								expect((await invoke(wake)).status).not.toBe("published");
								expect(replaced?.lease?.state).toBe("verified");
								expect(await prisma.jellyfinNativeWatchScopeReceipt.count()).toBe(0);
								expect(await prisma.jellyfinNativeWatchRow.count()).toBe(1);
								expect(
									await prisma.jellyfinEpisodePreparation.findUnique({
										where: { runId: seed.runId },
									}),
								).toEqual(replaced!.lease);
								if (mode === "absent") {
									expect(await prisma.cacheRefreshStatus.findUnique({ where })).toBeNull();
									return;
								}
								expect(await state()).toEqual(replaced);
							} finally {
								spy.mockRestore();
							}
							// A stale worker cannot release this lease. Only its existing expiry
							// lets the new owner reset the partial generation and finish normally.
							const next = {
								...seed,
								databaseUrl,
								attempt: { ...attempt, resultMarker: replaced!.status.lastAttemptResult! },
							};
							expect(await invoke(next)).toMatchObject({
								status: "not-published",
								reason: "lease-busy",
							});
							expect(await state()).toEqual(replaced);
							await prisma.jellyfinEpisodePreparation.update({
								where: { runId: seed.runId },
								data: { leaseExpiresAt: new Date(0) },
							});
							expect(await invoke(next)).toMatchObject({
								status: "published",
								itemCount: 1,
								cleanupFailed: false,
							});
							const complete = await state();
							expect(complete.lease?.token).not.toBe(replaced!.lease?.token);
							expect(complete.watches).toHaveLength(1);
							expect(complete.scopeReceipts).toHaveLength(1);
							expect(complete.stages).toHaveLength(0);
							expect(complete.run.state).toBe("complete");
							return;
						}
						const acquire = episode.acquireJellyfinEpisodePreparation;
						const prepare = episode.prepareJellyfinEpisodeGeneration;
						const native = watch.prepareNativeWatchGeneration;
						const boundary =
							mode === "lease"
								? vi
										.spyOn(episode, "acquireJellyfinEpisodePreparation")
										.mockImplementationOnce(async (...args) => {
											await takeover();
											return acquire(...args);
										})
								: mode === "episode-stage"
									? vi
											.spyOn(episode, "prepareJellyfinEpisodeGeneration")
											.mockImplementationOnce(async (...args) => {
												await takeover();
												return prepare(...args);
											})
									: vi
											.spyOn(watch, "prepareNativeWatchGeneration")
											.mockImplementationOnce(async (...args) => {
												await takeover();
												return native(...args);
											});
						try {
							const declined = await invoke(wake);
							expect(boundary).toHaveBeenCalledTimes(1);
							expect(replaced).toBeDefined();
							expect(declined.status).not.toBe("published");
							expect(await state()).toEqual(replaced);
						} finally {
							boundary.mockRestore();
						}
						return;
					}
					const refusal = await invoke({ ...wake, scopes: [] });
					expect(refusal).toMatchObject({ status: "not-published" });
					expect(await state()).toEqual(before);
					const successor = {
						...attempt,
						resultMarker: "in_progress:22222222-2222-4222-8222-222222222222",
					};
					await prisma.cacheRefreshStatus.update({
						where,
						data: { lastAttemptResult: successor.resultMarker },
					});
					const result = await invoke({
						...seed,
						databaseUrl,
						attempt: successor,
						...(mode === "recovery" && { recoveryOnly: true as const }),
					});
					expect(result).toMatchObject({ status: "published", itemCount: 1, cleanupFailed: false });
					const committed = await state();
					expect(committed.run.state).toBe("complete");
					expect(committed.stages).toEqual([]);
					expect(committed.status.lastAttemptAt).toEqual(attempt.attemptedAt);
					expect(JSON.parse(committed.status.generationMetadata!).version).toBe(4);
					expect(committed.pointer?.activeRunId).toBe(seed.runId);
					expect(committed.watches).toHaveLength(1);
					expect(committed.lease?.state).toBe("published");
					// The same timestamp identifies a winning generation but cannot attribute it to this wake.
					expect(
						await readCompletedJellyfinEpisodePublication(prisma, {
							userId: seed.userId,
							instanceId: seed.instance.id,
							runId: seed.runId,
							attempt,
						}),
					).toBe(1);
					const calls = requests.length;
					expect(await invoke(wake)).toMatchObject({ status: "superseded" });
					expect(await state()).toEqual(committed);
					expect(requests).toHaveLength(calls);
					if (process.env.SQLITE_RESTORE_ACTUAL_FINALIZER_FILE)
						expect(requests.length).toBeGreaterThan(0);
					expect(requests.every((request) => request.startsWith("GET /System/Info"))).toBe(true);
				},
				direct,
			);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("publication-only recovery after a lost reply", { timeout: 30_000 }, () => {
	it.each(["acquired", "adopted"] as const)(
		"refuses a second publication after a committed %s attempt",
		async (mode) => {
			await checkRecovery(mode, "committed");
		},
	);
	it.each(["acquired", "adopted"] as const)(
		"finishes only the preserved %s attempt after rollback with a fresh client",
		async (mode) => {
			await checkRecovery(mode, "rollback");
		},
	);
	it.each([
		"marker",
		"time",
		"cleared",
		"owner",
		"generation",
		"scope",
		"during discovery",
		"restart",
		"unfinished",
		"removed",
		"superseded",
	] as const)("withholds the rollback wake after %s changes", async (change) => {
		await checkRecovery("adopted", change);
	});

	async function checkRecovery(
		mode: "acquired" | "adopted",
		outcome:
			| "committed"
			| "rollback"
			| "marker"
			| "time"
			| "cleared"
			| "owner"
			| "generation"
			| "scope"
			| "during discovery"
			| "restart"
			| "unfinished"
			| "removed"
			| "superseded",
	) {
		const prisma = await database();
		const now = new Date("2026-09-07T12:00:00Z");
		const { run } = await completeFinalizerFixture(prisma, now);
		await bindV3Fixture(prisma, run.id);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const where = {
			instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
		};
		await prisma.cacheRefreshStatus.update({ where, data: { lastAttemptResult: "success" } });
		if (mode === "adopted") {
			const acquired = await claimProviderCacheRefreshAttempt(
				prisma,
				"jellyfin_episode",
				createProviderPublicationAuthority(instance),
				{ now: () => now },
			);
			expect(acquired.status).toBe("acquired");
		}
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		let libraryId = "library-1";
		let duringDiscovery: (() => Promise<void>) | undefined;
		const page = vi.fn();
		const createClient = vi.fn(
			() =>
				({
					getUsers: async () => {
						await duringDiscovery?.();
						return [{ id: "user-1", name: "Current User" }];
					},
					getLibraries: async () => [{ id: libraryId }],
					getEpisodeItemsPageWithCoverage: page,
				}) as never,
		);
		const context = {
			prisma,
			instance,
			encryptor: { decrypt: () => "plaintext" },
			log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
			now: new Date(now.getTime() + 100),
		};
		const entered = vi.fn<(binding: JellyfinEpisodePublicationRetry) => void>();
		const guarded = identityGuard.withGuardedProviderPublication;
		let reachedPublication = false;
		const fault = vi
			.spyOn(identityGuard, "withGuardedProviderPublication")
			.mockImplementationOnce(async (db, snapshot, log, collect, publish, options) => {
				await guarded(
					db,
					snapshot,
					log,
					collect,
					async (tx, data) => {
						const result = await publish(tx, data);
						expect(result).toMatchObject({ published: true });
						reachedPublication = true;
						if (outcome !== "committed") throw new Error("rollback after publication writes");
						return result;
					},
					options,
				);
				throw new Error("lost commit acknowledgement");
			});
		const lostRead = vi
			.spyOn(episodeRepository, "readCompletedJellyfinEpisodePublication")
			.mockRejectedValueOnce(new Error("receipt unavailable"));
		try {
			const work = createJellyfinEpisodeWorkItemRunner({ createClient });
			const initial = await work({ ...context, onPublicationEntry: entered });
			expect(initial).toMatchObject({
				state: "running",
				progressed: false,
				retryableDependencyFailure: true,
			});
			expect(initial).not.toHaveProperty("publishedItemCount");
			expect(fault).toHaveBeenCalledOnce();
			expect(reachedPublication).toBe(true);
			expect(lostRead).toHaveBeenCalledOnce();
			expect(entered).toHaveBeenCalledOnce();
		} finally {
			fault.mockRestore();
			lostRead.mockRestore();
		}
		const retry = entered.mock.calls[0]![0];
		expect(retry).toMatchObject({
			runId: run.id,
			attemptedAt: mode === "acquired" ? context.now.getTime() : now.getTime(),
			resultMarker: expect.stringMatching(/^in_progress:[a-f0-9-]{36}$/),
		});
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({ where });
		if (outcome === "committed") expect(status.lastAttemptResult).toBe("success");
		else {
			expect(status.lastAttemptResult).toBe(retry.resultMarker);
			expect(status.lastAttemptAt?.getTime()).toBe(retry.attemptedAt);
			expect(status.generationId).toBe("old");
		}
		if (outcome === "marker")
			await prisma.cacheRefreshStatus.update({
				where,
				data: { lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111" },
			});
		if (outcome === "time")
			await prisma.cacheRefreshStatus.update({
				where,
				data: { lastAttemptAt: new Date(retry.attemptedAt + 1) },
			});
		if (outcome === "cleared")
			await prisma.cacheRefreshStatus.update({
				where,
				data: { lastAttemptResult: "error", lastAttemptErrorMessage: "interrupted" },
			});
		if (outcome === "generation")
			await prisma.cacheRefreshStatus.update({ where, data: { identityGeneration: 0 } });
		if (outcome === "owner") {
			await prisma.user.create({ data: { id: "other", username: "other" } });
			await prisma.serviceInstance.update({
				where: { id: instance.id },
				data: { userId: "other" },
			});
		}
		if (outcome === "unfinished")
			await prisma.providerObservationUnit.updateMany({
				where: { runId: run.id, phase: "verify" },
				data: { state: "pending" },
			});
		if (outcome === "removed")
			await prisma.providerObservationRun.delete({ where: { id: run.id } });
		if (outcome === "superseded")
			await prisma.providerObservationRun.update({
				where: { id: run.id },
				data: { activeSlotKey: null, state: "invalidated" },
			});
		const later = new Date(now.getTime() + 30_100);
		// A new client and runner have no process-local observations of the transaction.
		const directory = databases.find((entry) => entry.prisma === prisma)!.directory;
		await prisma.$disconnect();
		const db = createTestPrismaClient(join(directory, "test.db"));
		try {
			if (outcome === "restart" || outcome === "committed")
				await reconcileInterruptedProviderCacheRefreshAttempts(db, { now: () => later });
			const read = async () => ({
				status: await db.cacheRefreshStatus.findUnique({ where }),
				runs: await db.providerObservationRun.findMany(),
				units: await db.providerObservationUnit.findMany({ orderBy: { id: "asc" } }),
				stages: await db.jellyfinEpisodeObservationStage.findMany({ orderBy: { id: "asc" } }),
				episodes: await db.jellyfinEpisodeCache.findMany(),
				watches: await db.jellyfinNativeWatchRow.findMany(),
				receipts: await db.jellyfinNativeWatchScopeReceipt.findMany(),
				pointer: await db.jellyfinNativeWatchPublication.findUnique({
					where: { instanceId: instance.id },
				}),
			});
			const before = await read();
			if (outcome === "scope") libraryId = "changed-library";
			if (outcome === "during discovery") {
				duringDiscovery = async () => {
					// A new claimant owns this same run between the two provider locks.
					before.status = await db.cacheRefreshStatus.update({
						where,
						data: { lastAttemptResult: "in_progress:22222222-2222-4222-8222-222222222222" },
					});
				};
			}
			if (outcome === "restart") {
				// Startup settles a fully staged attempt without an outstanding replay.
				// It leaves the saved progress for ordinary admission, never this stale wake.
				expect(before.status?.lastAttemptResult).toBe("error");
				expect(before.runs).toMatchObject([{ id: run.id, state: "running", completedUnits: 2 }]);
				expect(before.stages).toHaveLength(2);
			}
			const resume = createJellyfinEpisodeWorkItemRunner({ createClient });
			const recover = () =>
				resume({
					...context,
					prisma: db,
					now: later,
					expectedCompletedRunId: retry.runId,
					publicationRetry: retry,
				});
			createClient.mockClear();
			const result = await recover();
			if (outcome === "rollback") {
				expect(result).toMatchObject({ state: "complete", publishedItemCount: 1 });
				expect(createClient).toHaveBeenCalledOnce();
			} else {
				expect(result).toMatchObject({ superseded: true, progressed: false });
				expect(result.state).not.toBe("complete");
				expect(await read()).toEqual(before);
				expect(createClient).toHaveBeenCalledTimes(
					outcome === "during discovery" || outcome === "scope" ? 1 : 0,
				);
			}
			if (outcome === "committed" || outcome === "rollback") {
				const after = await read();
				expect(after.runs).toMatchObject([{ id: run.id, activeSlotKey: null, state: "complete" }]);
				expect(after.status).toMatchObject({ lastAttemptResult: "success", itemCount: 1 });
				expect(after.pointer).toMatchObject({
					activeRunId: run.id,
					activeCacheGenerationId: after.status!.generationId,
				});
				expect(after.episodes).toMatchObject([{ jellyfinId: "episode-1" }]);
				expect(after.watches).toMatchObject([{ runId: run.id, jellyfinId: "episode-1" }]);
				expect(after.receipts).toHaveLength(1);
				expect(JSON.parse(after.status!.generationMetadata!).coverageReceipt.attemptStartedAt).toBe(
					new Date(retry.attemptedAt).toISOString(),
				);
				expect(await recover()).toMatchObject({ superseded: true });
				expect(await read()).toEqual(after);
			}
			expect(page).not.toHaveBeenCalled();
		} finally {
			await db.$disconnect();
		}
	}
});

describe("Jellyfin durable episode refresh repository", { timeout: 30_000 }, () => {
	it.each(["unchanged", "automatic", "explicit"])(
		"admits a production V3 run with 4165 catalog bindings and resumes failed references: %s",
		async (resumeMode) => {
			const failReferencePage = resumeMode !== "unchanged";
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await invalidateJellyfinEpisodeRun(prisma, seed.run.id, seed.attempt.attemptedAt);
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const original = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: instance.id },
			});
			await prisma.jellyfinCache.createMany({
				data: Array.from({ length: 4164 }, (_, index) => ({
					...original,
					id: `synthetic-row-${index}`,
					jellyfinId: `synthetic-series-${String(index).padStart(32, "0")}`,
					tmdbId: index + 100,
				})),
			});
			await rewriteAuthoritativeParent(prisma);
			const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin" } },
			});
			const decoded = decodeJellyfinLibraryGenerationMetadata(parent.generationMetadata);
			if (!decoded.ok || decoded.metadata.coverageReceipt.version !== 2)
				throw new Error("fixture receipt");
			const users = Array.from({ length: 8 }, (_, index) => ({
				id: `user-${index + 1}`,
				name: "User",
			}));
			await prisma.cacheRefreshStatus.update({
				where: { id: parent.id },
				data: {
					generationMetadata: encodeJellyfinLibraryGenerationMetadata({
						...decoded.metadata,
						coverageReceipt: {
							...decoded.metadata.coverageReceipt,
							domains: decoded.metadata.coverageReceipt.domains.map((domain) =>
								domain.domain === "library-inventory"
									? {
											...domain,
											units: users.map((user) => ({
												...domain.units[0]!,
												scopeKey: `user:${user.id}/library:library-1/inventory`,
											})),
										}
									: domain,
							),
						},
					}),
				},
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			let discoveryAllowed = true;
			let discoveryCalls = 0;
			const referenceUserId = users[1]!.id;
			const pageUsers: string[] = [];
			const runner = createJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: async () => {
							discoveryCalls++;
							if (!discoveryAllowed) throw new Error("discovery intentionally unavailable");
							return users;
						},
						getLibraries: async () => [{ id: "library-1" }],
						getEpisodeItemsPageWithCoverage: async (userId: string) => {
							const firstPage = !pageUsers.includes(userId);
							pageUsers.push(userId);
							if (failReferencePage && userId === referenceUserId && firstPage)
								throw new Error("temporary provider failure");
							return {
								startIndex: 0,
								totalRecordCount: 1,
								items: [
									{
										type: "Episode",
										id: "episode-1",
										seriesId: "series-1",
										seasonNumber: 1,
										episodeNumber: 1,
										name: "Episode",
										played: true,
										playCount: 1,
										lastPlayedDate: null,
									},
								],
							};
						},
					}) as never,
			});
			const context = {
				prisma,
				instance,
				encryptor: { decrypt: () => "plaintext" },
				log: { warn: () => undefined, error: () => undefined } as never,
				now: seed.attempt.attemptedAt,
				resumeFailed: false,
			};
			let completedUnits = failReferencePage ? 1 : 2;
			expect(await runner(context)).toMatchObject({
				state: failReferencePage ? "failed" : "running",
				progressed: true,
				completedUnits,
			});
			const run = await prisma.providerObservationRun.findFirstOrThrow({
				where: { instanceId: instance.id, activeSlotKey: { not: null } },
				include: { units: { orderBy: { ordinal: "asc" } } },
			});
			expect(run.units).toHaveLength(16);
			expect(Buffer.byteLength(run.units[0]!.scopePayload!, "utf8")).toBeGreaterThan(4096);
			expect(Buffer.byteLength(run.units[0]!.scopePayload!, "utf8")).toBeLessThanOrEqual(1048576);
			for (const unit of run.units.slice(1)) {
				expect(Buffer.byteLength(unit.scopePayload!, "utf8")).toBeLessThanOrEqual(4096);
				expect(JSON.parse(unit.scopePayload!)).toMatchObject({
					catalogGenerationKey: run.parentGenerationId,
				});
				expect(JSON.parse(unit.scopePayload!)).not.toHaveProperty("catalogProvenance");
			}
			if (failReferencePage) {
				expect(run.units[0]).toMatchObject({ state: "complete" });
				expect(run.units[1]).toMatchObject({
					scopeKey: `collect:${referenceUserId}:library-1`,
					state: "failed",
				});
				await prisma.jellyfinCache.create({
					data: {
						...original,
						id: "retry-added-row",
						jellyfinId: "retry-added-series",
						tmdbId: 999999,
					},
				});
				await rewriteAuthoritativeParent(prisma);
				discoveryAllowed = false;
				context.now = new Date(context.now.getTime() + 10_000);
				expect(await runner(context)).toMatchObject({
					state: "failed",
					progressed: false,
					completedUnits: 1,
				});
				expect([...pageUsers].sort()).toEqual([users[0]!.id, referenceUserId]);
				expect(discoveryCalls).toBe(1);
				if (resumeMode === "explicit") {
					await prisma.providerObservationUnit.updateMany({
						where: { runId: run.id, state: "failed" },
						data: { attemptCount: 4, nextAttemptAt: null },
					});
					await prisma.providerObservationRun.update({
						where: { id: run.id },
						data: { nextAttemptAt: null },
					});
					context.resumeFailed = true;
				}
				context.now = new Date(context.now.getTime() + 21_000);
				completedUnits = resumeMode === "explicit" ? 3 : 2;
				expect(await runner(context)).toMatchObject({
					state: "running",
					progressed: true,
					completedUnits,
				});
				expect(discoveryCalls).toBe(1);
				expect(pageUsers.filter((userId) => userId === users[0]!.id)).toHaveLength(1);
				expect(pageUsers.filter((userId) => userId === referenceUserId)).toHaveLength(2);
				const resumed = await prisma.providerObservationRun.findFirstOrThrow({
					where: { instanceId: instance.id, activeSlotKey: { not: null } },
				});
				expect(resumed.id).toBe(run.id);
				expect(resumed.parentGenerationId).toBe(run.parentGenerationId);
				expect(
					await prisma.providerObservationUnit.findFirstOrThrow({
						where: { runId: run.id, ordinal: 1 },
					}),
				).toMatchObject({ attemptCount: resumeMode === "explicit" ? 0 : 1, state: "complete" });
				discoveryAllowed = true;
			}

			while (completedUnits < run.units.length) {
				const phaseEnd = completedUnits < users.length ? users.length : run.units.length;
				completedUnits = Math.min(completedUnits + 2, phaseEnd);
				expect(await runner(context)).toMatchObject({
					state: "running",
					progressed: true,
					completedUnits,
				});
			}
			expect(await runner(context)).toMatchObject({ state: "complete", publishedItemCount: 1 });
			// A later run must reject a corrupted non-root reference and preserve publication.
			expect(await runner(context)).toMatchObject({ state: "running", progressed: true });
			const replacement = await prisma.providerObservationRun.findFirstOrThrow({
				where: { instanceId: instance.id, activeSlotKey: { not: null } },
			});
			const reference = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: replacement.id, ordinal: 1 },
			});
			await prisma.providerObservationUnit.update({
				where: { id: reference.id },
				data: {
					scopePayload: JSON.stringify({
						...JSON.parse(reference.scopePayload!),
						catalogGenerationKey: `jellyfin-episode-parent-v3:${"f".repeat(64)}`,
					}),
				},
			});
			expect(await runner(context)).toMatchObject({ state: "failed", replanRequired: true });
			expect(await prisma.jellyfinEpisodeCache.count({ where: { instanceId: instance.id } })).toBe(
				1,
			);
		},
	);

	it.each([2, 3])(
		"accounts for incomplete episode metadata durably only in V%i",
		async (version) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			if (version === 3) await bindV3Fixture(prisma, seed.run.id);
			else await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id },
				data: {
					state: "pending",
					claimToken: null,
					nextAttemptAt: null,
					completedAt: null,
					cursor: 0,
					expectedRawCount: null,
					observedRawCount: 0,
				},
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { state: "running", completedUnits: 0, completedWork: 0 },
			});
			for (const phase of ["collect", "verify"]) {
				const claim = await claimObservationUnit(prisma, {
					runId: seed.run.id,
					now: seed.attempt.attemptedAt,
					claimToken: `excluded-${phase}`,
				});
				expect(claim?.phase).toBe(phase);
				const staged = await stageJellyfinEpisodePage(
					prisma,
					claim!,
					seed.scopes[0]!,
					{
						startIndex: 0,
						totalRecordCount: 2,
						items: [
							{
								id: "episode-1",
								type: "Episode",
								name: "Pilot",
								seriesId: "series-1",
								seasonNumber: 1,
								episodeNumber: 1,
								played: true,
								playCount: 1,
								lastPlayedDate: null,
							},
							{ id: "orphan", type: "Episode", excludedReason: "missing-episode-metadata" },
						],
					},
					seed.attempt.attemptedAt,
				);
				if (version === 2) {
					expect(staged).toBe(false);
					return;
				}
				expect(staged).toBe(true);
				expect(
					await prisma.providerObservationUnit.findUnique({ where: { id: claim!.unitId } }),
				).toMatchObject({ state: "complete", cursor: 2, observedRawCount: 2 });
			}
			expect(
				await finalizeJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				}),
			).toEqual({ published: true, itemCount: 1 });
			const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
			});
			const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
			expect(decoded).toMatchObject({
				ok: true,
				metadata: { publicationLevel: "positive-only", completeness: "partial" },
			});
			if (!decoded.ok) throw new Error("invalid metadata");
			for (const unit of decoded.metadata.coverageReceipt.units) {
				expect(unit).toMatchObject({
					rawObserved: 2,
					sourceBindings: 1,
					canonicalEntities: 1,
					acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
				});
			}
		},
	);

	it("publishes a V3 collected subset when verify sees a newly added series", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id, { extraVerify: true });
		const result = await finalizeJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		});
		expect(result).toEqual({ published: true, itemCount: 1 });
		expect(await prisma.jellyfinEpisodeCache.count({ where: { instanceId: "jellyfin-1" } })).toBe(
			1,
		);
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 3, publicationLevel: "positive-only", completeness: "partial" },
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		if (!decoded.ok) throw new Error("expected V3 episode metadata");
		expect(decoded.metadata.coverageReceipt.units).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					scopeKey: expect.stringContaining("collect:"),
					rawObserved: 1,
					sourceBindings: 1,
					canonicalEntities: 1,
				}),
				expect.objectContaining({
					scopeKey: expect.stringContaining("verify:"),
					rawObserved: 2,
					sourceBindings: 1,
					canonicalEntities: 1,
				}),
			]),
		);
	});

	it("publishes a fully verified stable V3 run as authoritative V2", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const currentParent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const currentParentMetadata = decodeJellyfinLibraryGenerationMetadata(
			currentParent.generationMetadata,
		);
		if (!currentParentMetadata.ok) throw new Error("current parent metadata is invalid");
		const currentParentRows = await prisma.jellyfinCache.findMany({
			where: { instanceId: "jellyfin-1" },
		});
		const currentParentDependency = fingerprintJellyfinEpisodeParentDependency(
			"jellyfin-1",
			currentParentMetadata.metadata,
			currentParentRows.map((row) => ({
				...row,
				mediaType: row.mediaType as "movie" | "series",
			})),
		);
		if (!currentParentDependency) throw new Error("current parent dependency is invalid");

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });

		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const rawMetadata = JSON.parse(status.generationMetadata!) as Record<string, unknown>;
		expect(rawMetadata).toMatchObject({
			version: 2,
			publicationLevel: "authoritative",
			completeness: "complete",
			parentLibraryGenerationId: currentParent.generationId,
			parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
				currentParentMetadata.metadata,
			),
			parentLibraryDependencyFingerprint: currentParentDependency,
		});
		expect("catalogProvenance" in rawMetadata).toBe(false);
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 2, publicationLevel: "authoritative", completeness: "complete" },
		});
		await expect(
			readOwnedJellyfinObservation({
				prisma,
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				mode: "mutation",
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toMatchObject({ available: true, mutationAvailable: true, rows: expect.any(Array) });
	});

	it.each([
		"coherent",
		"source-coordinate-conflict",
		"duplicate-publication-candidate",
		"collect-verify-disagreement",
	] as const)(
		"returns the actual worker result for ordinary V3 %s evidence",
		async (scenario) => {
			let prisma = await database();
			const seed = await completeFinalizerFixture(prisma, new Date());
			await bindV3Fixture(prisma, seed.run.id);
			const parentRows = await prisma.jellyfinCache.findMany({
				where: { instanceId: "jellyfin-1" },
			});
			const positiveGenerationId = "independent-positive-generation";
			const positiveStatus = await prisma.cacheRefreshStatus.create({
				data: {
					instanceId: "jellyfin-1",
					cacheType: "jellyfin_episode_positive",
					lastRefreshedAt: seed.attempt.attemptedAt,
					lastResult: "success",
					lastAttemptAt: seed.attempt.attemptedAt,
					lastAttemptResult: "success",
					generationId: positiveGenerationId,
					itemCount: 1,
					connectionGeneration: 1,
					identityGeneration: 1,
				},
			});
			const positiveRow = await prisma.jellyfinPositiveWatchRow.create({
				data: {
					instanceId: "jellyfin-1",
					generationId: positiveGenerationId,
					userKeyDigest: "b".repeat(64),
					libraryId: "library-1",
					jellyfinId: "positive-episode",
					seriesId: "positive-series",
					seasonNumber: 1,
					episodeNumber: 1,
					playCount: 1,
					lastPlayedAt: seed.attempt.attemptedAt,
					observedAt: seed.attempt.attemptedAt,
					connectionGeneration: 1,
					identityGeneration: 1,
				},
			});
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: {
					expectedIdentity: "synthetic-server",
					identityStatus: "VERIFIED",
				},
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "synthetic-server",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			if (scenario === "source-coordinate-conflict") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1" },
					data: { episodeNumber: 2 },
				});
			} else if (scenario === "duplicate-publication-candidate") {
				for (const pass of ["collect", "verify"] as const) {
					const row = await prisma.jellyfinEpisodeObservationStage.findFirstOrThrow({
						where: { runId: seed.run.id, pass },
					});
					const { id: _id, ...copy } = row;
					await prisma.jellyfinEpisodeObservationStage.create({
						data: {
							...copy,
							jellyfinId: "episode-2",
							title: "Duplicate coordinate",
							played: true,
							playCount: 1,
						},
					});
				}
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id },
					data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
				});
			} else if (scenario === "collect-verify-disagreement") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1" },
					data: { jellyfinId: "episode-2" },
				});
			}
			const ordinaryUnits = await prisma.providerObservationUnit.findMany({
				where: { runId: seed.run.id },
				select: { id: true, phase: true, jellyfinReplayState: true },
			});
			expect(ordinaryUnits.map((unit) => unit.phase).sort()).toEqual(["collect", "verify"]);
			expect(ordinaryUnits.every((unit) => unit.jellyfinReplayState === null)).toBe(true);

			const runtimeAdmission = await import("../../backup/restore-runtime-admission.js");
			const runtimeClient = await import("../../backup/restore-runtime-client.js");
			const openWorker = vi.spyOn(runtimeAdmission, "openRestoreRuntimeWorker");
			const createRuntimeClient = vi.spyOn(runtimeClient, "createRuntimePrismaClient");
			openWorker.mockResolvedValue({
				runOperation: (operation: () => unknown) => operation(),
				close: async () => {},
			} as never);
			createRuntimeClient.mockReturnValue({ prisma } as never);
			let result: Awaited<ReturnType<typeof executeJellyfinEpisodeFinalization>>;
			try {
				result = await executeJellyfinEpisodeFinalization({
					databaseUrl: "file:synthetic",
					runtimeBinding: { record: { phase: "running" } } as never,
					userId: instance.userId,
					instance: { ...instance, service: "JELLYFIN", apiKey: "synthetic" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				});
			} finally {
				openWorker.mockRestore();
				createRuntimeClient.mockRestore();
			}

			const fixture = databases.find((db) => db.prisma === prisma)!;
			await prisma.$disconnect();
			prisma = createTestPrismaClient(join(fixture.directory, "test.db"));
			fixture.prisma = prisma;
			expect(await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } })).toEqual(
				parentRows,
			);
			expect(
				await prisma.jellyfinPositiveWatchRow.findMany({ where: { instanceId: "jellyfin-1" } }),
			).toEqual([positiveRow]);
			expect(
				await prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin_episode_positive",
						},
					},
				}),
			).toEqual(positiveStatus);
			if (scenario === "coherent") {
				expect(result, JSON.stringify(result)).toMatchObject({ status: "published", itemCount: 1 });
				expect(
					await prisma.providerObservationRun.findUnique({ where: { id: seed.run.id } }),
				).toMatchObject({ state: "complete" });
				return;
			}

			expect(result, JSON.stringify(result)).toMatchObject({
				status: "not-published",
				reason: "invalidated",
				guardReason: "replay-state",
				evidenceConflict: scenario,
			});
			await expectInvalidatedWithPublishedCachePreserved(prisma, seed.run.id);
			const settledUnits = await prisma.providerObservationUnit.findMany({
				where: { runId: seed.run.id },
				select: { id: true, jellyfinReplayState: true },
			});
			expect(settledUnits.map((unit) => unit.id).sort()).toEqual(
				ordinaryUnits.map((unit) => unit.id).sort(),
			);
			expect(settledUnits).toHaveLength(2);
			expect(settledUnits.every((unit) => unit.jellyfinReplayState === null)).toBe(true);
		},
		60_000,
	);

	it.each(["inline", "prepared"] as const)(
		"withholds duplicate distinct-ID watched coordinates in V3 %s publication while publishing unaffected positive episodes",
		async (path) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", tmdbId: 42 },
			});
			await prisma.jellyfinCache.create({
				data: { ...parentRow, tmdbId: 43, jellyfinId: "series-2", title: "Unaffected Series" },
			});
			await rewriteAuthoritativeParent(prisma);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const scopes = [
				{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
				{ userId: "user-2", userName: "Bob", libraryId: "library-1" },
			];
			const watchedAt = new Date("2026-09-07T00:00:00.000Z");
			const { run } = await replaceRunWithScopes(prisma, seed.attempt, scopes, {
				"user-1:library-1": [
					{
						jellyfinId: "episode-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "episode-1-dup",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "episode-2",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 2,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "series2-ep1",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 1,
						played: false,
						lastPlayedAt: null,
					},
					{
						jellyfinId: "series2-ep2",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 2,
						played: false,
						lastPlayedAt: null,
					},
				],
				"user-2:library-1": [
					{
						jellyfinId: "episode-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "episode-1-dup",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: false,
						lastPlayedAt: null,
					},
					{
						jellyfinId: "episode-2",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 2,
						played: false,
						lastPlayedAt: null,
					},
					{
						jellyfinId: "series2-ep1",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "series2-ep2",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 2,
						played: false,
						lastPlayedAt: null,
					},
				],
			});
			await bindV3Fixture(prisma, run.id, { episodeScopes: scopes });
			const input = {
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			};
			if (path === "prepared") {
				const prepared = await prepareJellyfinEpisodeRun(input);
				expect(prepared.kind).toBe("ready");
				if (prepared.kind !== "ready") throw new Error("Expected ready V4 positive-only run");
				expect(prepared.publishedRows).toEqual([
					expect.objectContaining({
						showTmdbId: 42,
						seasonNumber: 1,
						episodeNumber: 2,
						jellyfinId: "episode-2",
						watched: true,
						watchedByUsers: '["Alice"]',
					}),
					expect.objectContaining({
						showTmdbId: 43,
						seasonNumber: 1,
						episodeNumber: 1,
						jellyfinId: "series2-ep1",
						watched: true,
						watchedByUsers: '["Bob"]',
					}),
				]);
				// Colliding series-1 is withheld from series progress; unaffected series-2 retains verified progress.
				expect(prepared.mappedSeriesProgress?.has(42)).toBe(false);
				expect(prepared.mappedSeriesProgress?.get(43)).toEqual([
					{ seasonNumber: 1, episodeNumber: 1, watched: true },
					{ seasonNumber: 1, episodeNumber: 2, watched: false },
				]);
				expect(prepared.nativePublication?.candidates).toHaveLength(10);
				const staged = await stagePreparedCommit(prisma, input, prepared);
				await prepareNativeWatchGeneration(prisma, {
					...staged.nativePublication!,
					userId: input.userId,
					preparationToken: staged.episodePreparationToken,
				});
				await expect(
					prisma.$transaction((tx) =>
						commitPreparedJellyfinEpisodeRun(
							tx,
							{ ...input, testHooks: { commitClock: () => input.now } },
							staged,
						),
					),
				).resolves.toEqual({ published: true, itemCount: 2 });
			} else {
				await expect(finalizeJellyfinEpisodeRun(input)).resolves.toEqual({
					published: true,
					itemCount: 2,
				});
			}

			const publishedCacheRows =
				path === "prepared"
					? await prisma.jellyfinEpisodeGenerationRow.findMany({
							where: { instanceId: "jellyfin-1", generationId: run.id },
							orderBy: [{ showTmdbId: "asc" }, { seasonNumber: "asc" }, { episodeNumber: "asc" }],
						})
					: await prisma.jellyfinEpisodeCache.findMany({
							where: { instanceId: "jellyfin-1" },
							orderBy: [{ showTmdbId: "asc" }, { seasonNumber: "asc" }, { episodeNumber: "asc" }],
						});
			expect(publishedCacheRows).toHaveLength(2);
			expect(
				publishedCacheRows.map((row) => ({
					showTmdbId: row.showTmdbId,
					seasonNumber: row.seasonNumber,
					episodeNumber: row.episodeNumber,
					jellyfinId: row.jellyfinId,
					watched: row.watched,
					watchedByUsers: row.watchedByUsers,
				})),
			).toEqual([
				{
					showTmdbId: 42,
					seasonNumber: 1,
					episodeNumber: 2,
					jellyfinId: "episode-2",
					watched: true,
					watchedByUsers: '["Alice"]',
				},
				{
					showTmdbId: 43,
					seasonNumber: 1,
					episodeNumber: 1,
					jellyfinId: "series2-ep1",
					watched: true,
					watchedByUsers: '["Bob"]',
				},
			]);

			const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
			});
			const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
			expect(decoded.ok).toBe(true);
			if (!decoded.ok) throw new Error("Expected valid episode generation metadata");
			expect(decoded.metadata).toMatchObject({
				version: path === "prepared" ? 4 : 3,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 2,
			});
			// Every unit's canonicalEntities excludes the withheld colliding coordinate (series-1 S01E01).
			for (const unit of decoded.metadata.coverageReceipt.units) {
				expect(unit).toMatchObject({
					rawObserved: 5,
					sourceBindings: 5,
					canonicalEntities: 2,
				});
			}
			expect(evaluateProviderCoverageReceipt(decoded.metadata.coverageReceipt)).toMatchObject({
				valid: true,
				complete: false,
				evidence: "positive-only",
				publishedCanonicalEntities: 2,
			});
			expect(
				evaluateProviderDomainCoverageMap(decoded.metadata.coverageReceipt).get(
					"episode-inventory",
				),
			).toMatchObject({
				availability: "current",
				evidence: "positive-only",
				valueSemantics: "lower-bound",
			});

			// Positive-only episode cache must remain strictly display-only and never grant mutation authority.
			await expect(
				readOwnedJellyfinObservation({
					prisma,
					userId: "user-1",
					instanceId: "jellyfin-1",
					cacheType: "jellyfin_episode",
					mode: "mutation",
					now: seed.attempt.attemptedAt,
				}),
			).resolves.toMatchObject({ available: false, mutationAvailable: false });
			if (path === "prepared") {
				const display = await readOwnedJellyfinEpisodeDisplaySources({
					prisma,
					userId: "user-1",
					instances: [{ id: "jellyfin-1", label: "Synthetic", service: "JELLYFIN" }],
					showTmdbIds: [42, 43],
					now: seed.attempt.attemptedAt,
					includeSeriesProgressProof: true,
				});
				expect(display.sources[0]?.rows).toEqual([
					expect.objectContaining({ showTmdbId: 42, seasonNumber: 1, episodeNumber: 2 }),
					expect.objectContaining({ showTmdbId: 43, seasonNumber: 1, episodeNumber: 1 }),
				]);
				const progress = projectJellyfinSeriesProgress(
					[{ id: "jellyfin-1", label: "Synthetic", service: "JELLYFIN" }],
					display,
					[42, 43],
				).progress;
				expect(progress[42]).toMatchObject({
					status: "partial",
					total: null,
					watched: 1,
					percent: null,
					watchedSemantics: "lower-bound",
				});
				expect(progress[43]).toMatchObject({
					status: "mapped",
					total: 2,
					watched: 1,
					percent: 50,
					watchedSemantics: "matched",
				});
			} else {
				await expect(
					readOwnedJellyfinObservation({
						prisma,
						userId: "user-1",
						instanceId: "jellyfin-1",
						cacheType: "jellyfin_episode",
						mode: "display",
						now: seed.attempt.attemptedAt,
					}),
				).resolves.toMatchObject({
					available: true,
					mutationAvailable: false,
					rows: [
						expect.objectContaining({ showTmdbId: 42, seasonNumber: 1, episodeNumber: 2 }),
						expect.objectContaining({ showTmdbId: 43, seasonNumber: 1, episodeNumber: 1 }),
					],
				});
			}
		},
		60_000,
	);

	it("still fails closed when only unmapped positive rows survive duplicate coordinate withholding", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "episode-1-dup",
			seriesId: "series-1",
			seasonNumber: 1,
			episodeNumber: 1,
			played: true,
		});
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "unmapped-ep-1",
			seriesId: "unmapped-series",
			seasonNumber: 1,
			episodeNumber: 1,
			played: true,
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
		});

		await expect(
			prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toMatchObject({
			kind: "invalid",
			guardReason: "replay-state",
			evidenceConflict: "duplicate-publication-candidate",
		});
	});

	it.each(["missing-in-verify", "coordinate-changed-in-verify"] as const)(
		"still fails closed when a duplicate positive coordinate fails verify (%s)",
		async (drift) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await addStagePair(prisma, seed.run.id, {
				jellyfinId: "episode-1-dup",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 1,
				played: true,
			});
			await addStagePair(prisma, seed.run.id, {
				jellyfinId: "episode-2",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 2,
				played: true,
			});
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id },
				data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
			});
			if (drift === "missing-in-verify") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1-dup" },
					data: { jellyfinId: "episode-1-other" },
				});
			} else {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1-dup" },
					data: { episodeNumber: 9 },
				});
			}

			await expect(
				prepareJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				}),
			).resolves.toMatchObject({
				kind: "invalid",
				guardReason: "replay-state",
				evidenceConflict:
					drift === "missing-in-verify"
						? "collect-verify-disagreement"
						: "source-coordinate-conflict",
			});
		},
	);

	it("still fails closed on duplicate distinct-ID coordinates in non-V3 runs", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "episode-1-dup",
			seriesId: "series-1",
			seasonNumber: 1,
			episodeNumber: 1,
			played: true,
		});
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "episode-2",
			seriesId: "series-1",
			seasonNumber: 1,
			episodeNumber: 2,
			played: true,
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
		});

		await expect(
			prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toMatchObject({
			kind: "invalid",
			guardReason: "replay-state",
		});
	});

	it.each(["unplayed", "played"] as const)(
		"downgrades cross-user disjoint-visibility distinct-ID collisions (%s) and never grants mutation authority",
		async (mode) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", tmdbId: 42 },
			});
			await prisma.jellyfinCache.create({
				data: { ...parentRow, tmdbId: 43, jellyfinId: "series-2", title: "Unaffected Series" },
			});
			await rewriteAuthoritativeParent(prisma);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const scopes = [
				{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
				{ userId: "user-2", userName: "Bob", libraryId: "library-1" },
			];
			const watchedAt = new Date("2026-09-07T00:00:00.000Z");
			const played = mode === "played";
			const { run } = await replaceRunWithScopes(prisma, seed.attempt, scopes, {
				"user-1:library-1": [
					{
						jellyfinId: "ep-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played,
						lastPlayedAt: played ? watchedAt : null,
					},
					{
						jellyfinId: "series2-ep1",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
				],
				"user-2:library-1": [
					{
						jellyfinId: "ep-2",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played,
						lastPlayedAt: played ? watchedAt : null,
					},
					{
						jellyfinId: "series2-ep1",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 1,
						played: false,
						lastPlayedAt: null,
					},
				],
			});
			await bindV3Fixture(prisma, run.id, { episodeScopes: scopes });

			await expect(
				finalizeJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: run.id,
					scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				}),
			).resolves.toEqual({ published: true, itemCount: 1 });

			const rows = await prisma.jellyfinEpisodeCache.findMany({
				where: { instanceId: "jellyfin-1" },
			});
			expect(rows).toEqual([
				expect.objectContaining({
					showTmdbId: 43,
					seasonNumber: 1,
					episodeNumber: 1,
					jellyfinId: "series2-ep1",
					watched: true,
				}),
			]);
			const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
			});
			expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
				ok: true,
				metadata: {
					version: 3,
					publicationLevel: "positive-only",
					completeness: "partial",
					itemCount: 1,
				},
			});
			await expect(
				readOwnedJellyfinObservation({
					prisma,
					userId: "user-1",
					instanceId: "jellyfin-1",
					cacheType: "jellyfin_episode",
					mode: "mutation",
					now: seed.attempt.attemptedAt,
				}),
			).resolves.toMatchObject({ available: false, mutationAvailable: false });
		},
	);

	it.each(["with-unaffected", "no-unaffected"] as const)(
		"withholds shared multi-version cross-user watched collisions without merging (%s)",
		async (variant) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: "jellyfin-1", tmdbId: 42 },
			});
			if (variant === "with-unaffected") {
				await prisma.jellyfinCache.create({
					data: { ...parentRow, tmdbId: 43, jellyfinId: "series-2", title: "Unaffected Series" },
				});
				await rewriteAuthoritativeParent(prisma);
			}
			const scopes = [
				{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
				{ userId: "user-2", userName: "Bob", libraryId: "library-1" },
			];
			const watchedAt = new Date("2026-09-07T00:00:00.000Z");
			const extra =
				variant === "with-unaffected"
					? [
							{
								jellyfinId: "series2-ep1",
								seriesId: "series-2",
								seasonNumber: 1,
								episodeNumber: 1,
								played: true,
								lastPlayedAt: watchedAt,
							},
						]
					: [];
			const { run } = await replaceRunWithScopes(prisma, seed.attempt, scopes, {
				"user-1:library-1": [
					{
						jellyfinId: "ep-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					{
						jellyfinId: "ep-2",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: false,
						lastPlayedAt: null,
					},
					...extra,
				],
				"user-2:library-1": [
					{
						jellyfinId: "ep-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: false,
						lastPlayedAt: null,
					},
					{
						jellyfinId: "ep-2",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						lastPlayedAt: watchedAt,
					},
					...extra.map((row) => ({ ...row, played: false, lastPlayedAt: null })),
				],
			});
			await bindV3Fixture(prisma, run.id, { episodeScopes: scopes });
			const prepared = await prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			});
			if (variant === "no-unaffected") {
				expect(prepared).toMatchObject({
					kind: "invalid",
					guardReason: "replay-state",
					evidenceConflict: "duplicate-publication-candidate",
				});
				return;
			}
			expect(prepared).toMatchObject({
				kind: "ready",
				publishedRows: [
					expect.objectContaining({
						showTmdbId: 43,
						seasonNumber: 1,
						episodeNumber: 1,
						jellyfinId: "series2-ep1",
					}),
				],
			});
		},
	);

	it("still rejects duplicate (user, jellyfinId) across ordinary and selected replay units alongside unaffected rows", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const { id: _parentRowId, ...parentRow } = await prisma.jellyfinCache.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", tmdbId: 42 },
		});
		await prisma.jellyfinCache.create({
			data: {
				...parentRow,
				tmdbId: 43,
				libraryId: "library-2",
				libraryName: "Other Library",
				jellyfinId: "series-2",
				title: "Unaffected Series",
			},
		});
		await rewriteAuthoritativeParent(prisma);
		const scopes = [
			{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
			{ userId: "user-1", userName: "Alice", libraryId: "library-2" },
		];
		const watchedAt = new Date("2026-09-07T00:00:00.000Z");
		const { run } = await replaceRunWithScopes(prisma, seed.attempt, scopes, {
			"user-1:library-1": [
				{
					jellyfinId: "episode-1",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					lastPlayedAt: watchedAt,
				},
			],
			"user-1:library-2": [
				{
					jellyfinId: "series2-ep1",
					seriesId: "series-2",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					lastPlayedAt: watchedAt,
				},
			],
		});
		await bindV3Fixture(prisma, run.id, { episodeScopes: scopes });
		const units = await prisma.providerObservationUnit.findMany({
			where: { runId: run.id },
			orderBy: { ordinal: "asc" },
		});
		const lib2Collect = units.find((u) => u.scopeKey === "collect:user-1:library-2")!;
		const lib2Verify = units.find((u) => u.scopeKey === "verify:user-1:library-2")!;
		await prisma.providerObservationUnit.update({
			where: { id: lib2Verify.id },
			data: {
				jellyfinReplayState: JSON.stringify({
					version: 1,
					collectUnitId: lib2Collect.id,
					state: "selected",
					rawCount: 2,
					collectPages: 1,
					verifyPages: 1,
					completedMs: seed.attempt.attemptedAt.getTime(),
				}),
			},
		});
		for (const [pass, unitId] of [
			["collect-replay", lib2Collect.id],
			["verify-replay", lib2Verify.id],
		] as const) {
			await prisma.jellyfinEpisodeObservationStage.createMany({
				data: [
					{
						runId: run.id,
						unitId,
						userKeyDigest: hash(["jellyfin-user", "user-1"]),
						pass,
						jellyfinId: "episode-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						title: "Overlapping Item",
						played: true,
						playCount: 1,
						lastPlayedAt: watchedAt,
						userName: "",
					},
					{
						runId: run.id,
						unitId,
						userKeyDigest: hash(["jellyfin-user", "user-1"]),
						pass,
						jellyfinId: "series2-ep1",
						seriesId: "series-2",
						seasonNumber: 1,
						episodeNumber: 1,
						title: "Unaffected Episode",
						played: true,
						playCount: 1,
						lastPlayedAt: watchedAt,
						userName: "",
					},
				],
			});
		}

		await expect(
			prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toMatchObject({
			kind: "replay-rejected",
			verifyUnitId: lib2Verify.id,
		});
	});

	it.each([
		["edition-a", "edition-b", "edition-a"],
		["edition-b", "edition-a", "edition-a"],
		["edition-a", "edition-b", "edition-b"],
		["edition-b", "edition-a", "edition-b"],
	])(
		"restores original evidence when a selected replay repeats a colliding ID (%s, %s, replay %s)",
		async (first, second, replayId) => {
			const prisma = await database();
			const now = new Date();
			const { attempt, scopes } = await completeFinalizerFixture(prisma, now);
			scopes.push(
				{ userId: "user-2", userName: "Second", libraryId: "library-1" },
				{ userId: "user-3", userName: "Third", libraryId: "library-1" },
			);
			const watched = (jellyfinId: string) => ({
				jellyfinId,
				played: true,
				playCount: 1,
				lastPlayedAt: now,
			});
			// Both editions are S1E2. The third viewer's original S1E1 is the only
			// publishable positive, with one extra unplayed item on verification.
			const { run } = await replaceRunWithV3Scopes(
				prisma,
				scopes,
				{
					"user-1": [watched(first)],
					"user-2": [watched(second)],
					"user-3": [watched("episode-1")],
				},
				now,
			);
			const original = await prisma.jellyfinEpisodeObservationStage.findFirstOrThrow({
				where: { runId: run.id, pass: "verify", jellyfinId: "episode-1" },
			});
			await prisma.jellyfinEpisodeObservationStage.create({
				data: {
					...original,
					id: undefined,
					jellyfinId: "verify-only",
					episodeNumber: 3,
					played: false,
					playCount: 0,
					lastPlayedAt: null,
				},
			});
			await prisma.providerObservationUnit.update({
				where: { id: original.unitId },
				data: { expectedRawCount: 2, observedRawCount: 2, cursor: 2 },
			});
			await prisma.providerObservationRun.update({
				where: { id: run.id },
				data: { createdAt: now },
			});
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityStatus: "VERIFIED", expectedIdentity: "verified-provider" },
			});
			const input = {
				prisma,
				instance,
				userId: "user-1",
				runId: run.id,
				scopes,
				attempt,
				now,
				allowScopeReplay: true as const,
				testHooks: { commitClock: () => now },
			};
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready") throw new Error("Expected original evidence");
			expect(prepared.publishedRows.map((row) => row.jellyfinId)).toEqual(["episode-1"]);
			expect(
				await prisma.$transaction((tx) => reserveJellyfinEpisodeScopeReplay(tx, input, prepared)),
			).toBe(true);
			const replay = {
				...input,
				authority: createProviderPublicationAuthority(instance),
				catalogKey: run.parentGenerationId!,
			};
			for (const phase of ["collect", "verify"]) {
				const result = await claimJellyfinEpisodeReplayPage(replay, now);
				if (result.kind !== "claimed") throw new Error("Expected replay claim");
				expect(result.claim.phase).toBe(phase);
				const page = heldWorkerPage(0);
				page.totalRecordCount = 1;
				const item = page.items[0]!;
				if (item.excludedReason) throw new Error("Expected an episode");
				item.id = replayId;
				item.episodeNumber = 2;
				item.played = true;
				item.playCount = 1;
				expect(await stageJellyfinEpisodeReplayPage(replay, result.claim, page, now)).toBe(
					phase === "collect" ? "advanced" : "selected",
				);
			}
			const rejected = await prepareJellyfinEpisodeRun(input);
			expect(rejected).toMatchObject({ kind: "replay-rejected", verifyUnitId: original.unitId });
			if (rejected.kind !== "replay-rejected") throw new Error("Expected replay rejection");
			expect(
				await prisma.$transaction((tx) =>
					settleJellyfinEpisodeFinalizationRejection(tx, input, rejected),
				),
			).toBe(true);
			const restored = await prepareJellyfinEpisodeRun(input);
			if (restored.kind !== "ready") throw new Error("Original pair was not restored");
			expect(restored.publishedRows.map((row) => row.jellyfinId)).toEqual(["episode-1"]);
			expect(restored.replayEligible).toBeUndefined();
		},
	);

	it("returns replay-rejected when zero mapped positive rows survive duplicate coordinate withholding on a selected replay", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const units = await prisma.providerObservationUnit.findMany({
			where: { runId: seed.run.id },
			orderBy: { ordinal: "asc" },
		});
		const collectUnit = units.find((u) => u.phase === "collect")!;
		const verifyUnit = units.find((u) => u.phase === "verify")!;
		const watchedAt = new Date("2026-09-07T00:00:00.000Z");
		await prisma.providerObservationUnit.update({
			where: { id: verifyUnit.id },
			data: {
				jellyfinReplayState: JSON.stringify({
					version: 1,
					collectUnitId: collectUnit.id,
					state: "selected",
					rawCount: 2,
					collectPages: 1,
					verifyPages: 1,
					completedMs: seed.attempt.attemptedAt.getTime(),
				}),
			},
		});
		for (const [pass, unitId] of [
			["collect-replay", collectUnit.id],
			["verify-replay", verifyUnit.id],
		] as const) {
			await prisma.jellyfinEpisodeObservationStage.createMany({
				data: [
					{
						runId: seed.run.id,
						unitId,
						userKeyDigest: hash(["jellyfin-user", "user-1"]),
						pass,
						jellyfinId: "episode-1",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						title: "Copy 1",
						played: true,
						playCount: 1,
						lastPlayedAt: watchedAt,
						userName: "",
					},
					{
						runId: seed.run.id,
						unitId,
						userKeyDigest: hash(["jellyfin-user", "user-1"]),
						pass,
						jellyfinId: "episode-1-dup",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						title: "Copy 2",
						played: true,
						playCount: 1,
						lastPlayedAt: watchedAt,
						userName: "",
					},
				],
			});
		}

		await expect(
			prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toMatchObject({
			kind: "replay-rejected",
			verifyUnitId: verifyUnit.id,
		});
	});

	it("publishes a fully verified empty V3 scan as authoritative V2", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 0, expectedRawCount: 0, observedRawCount: 0 },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 0 });

		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: {
				version: 2,
				publicationLevel: "authoritative",
				completeness: "complete",
				itemCount: 0,
			},
		});
	});

	it("publishes stable watched and unwatched rows for multiple users as authoritative V2", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const scopes = [
			{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
			{ userId: "user-2", userName: "Bob", libraryId: "library-1" },
		];
		await prisma.user.create({
			data: { id: "user-2", username: `episode-second-${Date.now()}-${Math.random()}` },
		});
		const { run } = await replaceRunWithV3Scopes(
			prisma,
			scopes,
			{
				"user-1": [
					{
						jellyfinId: "episode-1",
						played: true,
						playCount: 2,
						lastPlayedAt: new Date("2026-09-06T10:00:00.000Z"),
					},
					{ jellyfinId: "episode-2", played: false, playCount: 0, lastPlayedAt: null },
				],
				"user-2": [
					{
						jellyfinId: "episode-1",
						played: true,
						playCount: 1,
						lastPlayedAt: new Date("2026-09-07T00:00:00.000Z"),
					},
					{ jellyfinId: "episode-2", played: false, playCount: 0, lastPlayedAt: null },
				],
			},
			seed.attempt.attemptedAt,
		);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 2 });
		const rows = await prisma.jellyfinEpisodeCache.findMany({
			where: { instanceId: "jellyfin-1" },
			orderBy: [{ seasonNumber: "asc" }, { episodeNumber: "asc" }],
		});
		expect(rows).toEqual([
			expect.objectContaining({
				episodeNumber: 1,
				watched: true,
				watchedByUsers: '["Alice","Bob"]',
				lastWatchedAt: new Date("2026-09-07T00:00:00.000Z"),
			}),
			expect.objectContaining({
				episodeNumber: 2,
				watched: false,
				watchedByUsers: "[]",
				lastWatchedAt: null,
			}),
		]);
	});

	it.each(["user-1", "user-2"])(
		"withholds false zero progress across libraries after a cold V4 read (other library viewer %s)",
		async (viewer) => {
			const prisma = await database();
			const { attempt } = await completeFinalizerFixture(prisma);
			const now = attempt.attemptedAt;
			await prisma.jellyfinCache.create({
				data: {
					...(await prisma.jellyfinCache.findFirstOrThrow()),
					id: undefined,
					jellyfinId: "series-2",
					tmdbId: 43,
					libraryId: "library-2",
					libraryName: "Other Library",
				},
			});
			await rewriteAuthoritativeParent(prisma);
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const scopes = [
				{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
				{ userId: viewer, userName: viewer === "user-1" ? "Alice" : "Bob", libraryId: "library-2" },
			];
			const episode = (jellyfinId: string, seriesId: string, played: boolean) => ({
				jellyfinId,
				seriesId,
				seasonNumber: 1,
				episodeNumber: 1,
				played,
				lastPlayedAt: played ? now : null,
			});
			// The catalog binds series-1 only in library-1. The other two editions
			// contradict its otherwise complete, unwatched singleton.
			const { run } = await replaceRunWithScopes(prisma, attempt, scopes, {
				"user-1:library-1": [episode("unplayed", "series-1", false)],
				[`${viewer}:library-2`]: [
					episode("edition-a", "series-1", true),
					episode("edition-b", "series-1", true),
					episode("unrelated", "series-2", true),
				],
			});
			await bindV3Fixture(prisma, run.id, { episodeScopes: scopes });
			const input = { prisma, userId: "user-1", instance, runId: run.id, scopes, attempt, now };
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready") throw new Error("Expected a partial V4 publication");
			expect(prepared.publishedRows.map((row) => row.jellyfinId)).toEqual(["unrelated"]);
			expect(prepared.nativePublication?.candidates).toHaveLength(4);
			const staged = await stagePreparedCommit(prisma, input, prepared);
			await prepareNativeWatchGeneration(prisma, {
				...staged.nativePublication!,
				userId: input.userId,
				preparationToken: staged.episodePreparationToken,
			});
			await expect(
				prisma.$transaction((tx) =>
					commitPreparedJellyfinEpisodeRun(
						tx,
						{ ...input, testHooks: { commitClock: () => now } },
						staged,
					),
				),
			).resolves.toEqual({ published: true, itemCount: 1 });

			const fixture = databases.find((entry) => entry.prisma === prisma)!;
			await prisma.$disconnect();
			const cold = createTestPrismaClient(join(fixture.directory, "test.db"));
			fixture.prisma = cold;
			const status = await cold.cacheRefreshStatus.findUniqueOrThrow({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			});
			const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
			if (!decoded.ok) throw new Error("Invalid V4 metadata");
			expect(decoded.metadata).toMatchObject({
				version: 4,
				publicationLevel: "positive-only",
				completeness: "partial",
			});
			const { units } = decoded.metadata.coverageReceipt;
			expect(units).toHaveLength(4);
			for (const unit of units) {
				expect(unit).toMatchObject(
					unit.scopeKey.endsWith(":library-1")
						? { rawObserved: 1, sourceBindings: 1, canonicalEntities: 0, acceptedSkips: [] }
						: {
								rawObserved: 3,
								sourceBindings: 1,
								canonicalEntities: 1,
								acceptedSkips: [{ reason: "missing-supported-mapping", count: 2 }],
							},
				);
			}
			expect(await cold.jellyfinNativeWatchRow.count({ where: { runId: run.id } })).toBe(4);
			const instances = [{ id: instance.id, label: "Synthetic", service: "JELLYFIN" as const }];
			const display = await readOwnedJellyfinEpisodeDisplaySources({
				prisma: cold,
				userId: input.userId,
				instances,
				showTmdbIds: [42, 43],
				now,
				includeSeriesProgressProof: true,
			});
			const { progress } = projectJellyfinSeriesProgress(instances, display, [42, 43]);
			expect(progress[43]).toMatchObject({ status: "mapped", watched: 1, total: 1, percent: 100 });
			expect(progress[42]).toMatchObject({
				status: "unknown",
				watched: null,
				total: null,
				percent: null,
			});
			expect(prepared.mappedSeriesProgress?.has(42)).toBe(false);
			await expect(
				readOwnedJellyfinObservation({
					prisma: cold,
					userId: input.userId,
					instanceId: instance.id,
					cacheType: "jellyfin_episode",
					mode: "mutation",
					now,
				}),
			).resolves.toMatchObject({ available: false, mutationAvailable: false });
		},
	);

	it.each([
		"new same item",
		"new other edition",
		"new repeat in collect",
		"new repeat in verify",
		"new agreeing repeat",
		"legacy same item",
		"legacy other edition",
		"legacy second page same item",
		"legacy second page other edition",
		"previous same item",
		"previous other edition",
		"legacy missing row",
		"legacy changed play",
		"legacy changed version",
		"legacy inexact",
		"legacy oversized",
		"legacy over budget",
		"legacy changed identity",
		"legacy lookup failure",
		"previous lookup failure",
		"legacy transaction failure",
		"previous transaction failure",
	] as const)("checks cross-library progress after staging cleanup (%s)", async (scenario) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.jellyfinCache.create({
			data: {
				...(await prisma.jellyfinCache.findFirstOrThrow()),
				id: undefined,
				jellyfinId: "series-2",
				tmdbId: 43,
				libraryId: "library-2",
				libraryName: "Other Library",
			},
		});
		await rewriteAuthoritativeParent(prisma);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const scopes = [...seed.scopes, { userId: "user-2", userName: "Bob", libraryId: "library-2" }];
		// Retain a different edition only with trustworthy historical evidence.
		const different = scenario.endsWith("other edition");
		const separate =
			different ||
			["legacy inexact", "legacy over budget", "legacy changed identity"].includes(scenario);
		const repeat = scenario.includes("repeat");
		const keepsRatio = different || scenario === "new agreeing repeat";
		const publish = async (attempt: typeof seed.attempt, later: boolean) => {
			const now = attempt.attemptedAt;
			const item = (jellyfinId: string, played = true) => ({
				jellyfinId,
				played,
				playCount: played ? 1 : 0,
				lastPlayedAt: played ? now : null,
			});
			const { run } = await replaceRunWithV3Scopes(
				prisma,
				scopes,
				{
					"user-1": [
						item("episode-1"),
						item("local", later),
						...(later ? [item("collision")] : []),
					],
					"user-2": [
						item("unrelated"),
						...(later ? [] : [item(separate ? "other" : "local", !repeat)]),
					],
				},
				now,
				later,
			);
			await prisma.jellyfinEpisodeObservationStage.updateMany({
				where: { runId: run.id, jellyfinId: "unrelated" },
				data: { seriesId: "series-2" },
			});
			if (repeat) {
				// Finish a shifted page through the real stager. The first copy
				// survives on the stage; the repeat is recorded separately.
				const phase = scenario.endsWith("collect") ? "collect" : "verify";
				const unit = await prisma.providerObservationUnit.update({
					where: {
						id: (
							await prisma.providerObservationUnit.findFirstOrThrow({
								where: { runId: run.id, scopeKey: `${phase}:user-2:library-2` },
							})
						).id,
					},
					data: { state: "pending", completedAt: null, expectedRawCount: 3, completedPages: 1 },
				});
				await prisma.providerObservationRun.update({
					where: { id: run.id },
					data: {
						state: "running",
						completedUnits: { decrement: 1 },
						completedWork: { decrement: unit.expectedTargets },
					},
				});
				const claim = await claimObservationUnit(prisma, {
					runId: run.id,
					now,
					claimToken: "foreign-repeat",
				});
				expect(claim).toMatchObject({ phase, cursor: 2 });
				await expect(
					stageJellyfinEpisodePage(
						prisma,
						claim!,
						scopes[1]!,
						{
							startIndex: 2,
							totalRecordCount: 3,
							items: [
								{
									id: "local",
									type: "Episode",
									name: "Second",
									seriesId: "series-1",
									seasonNumber: 1,
									episodeNumber: 2,
									played: !keepsRatio,
									playCount: null,
									lastPlayedDate: null,
								},
							],
						},
						now,
					),
				).resolves.toBe(true);
				await expect(
					prisma.jellyfinEpisodeObservationExclusion.findFirstOrThrow({ where: { runId: run.id } }),
				).resolves.toMatchObject({
					pass: phase,
					reason: keepsRatio ? "repeated-episode:1:agrees" : "repeated-episode:1:conflicts",
				});
			}
			const input = { prisma, userId: "user-1", instance, runId: run.id, scopes, attempt, now };
			const prepared = await prepareJellyfinEpisodeRun(input);
			if (prepared.kind !== "ready") throw new Error("Expected a partial V4 publication");
			expect(prepared.coveredShowTmdbIds).toBeNull();
			expect(prepared.publishedRows.map((row) => row.jellyfinId).sort()).toEqual([
				"episode-1",
				"unrelated",
			]);
			if (scenario.startsWith("new") || later)
				expect(prepared.mappedSeriesProgress?.has(42) ?? false).toBe(!later && keepsRatio);
			const staged = await stagePreparedCommit(prisma, input, prepared);
			await prepareNativeWatchGeneration(prisma, {
				...staged.nativePublication!,
				userId: input.userId,
				preparationToken: staged.episodePreparationToken,
			});
			await expect(
				prisma.$transaction((tx) =>
					commitPreparedJellyfinEpisodeRun(
						tx,
						{ ...input, testHooks: { commitClock: () => now } },
						staged,
					),
				),
			).resolves.toEqual({ published: true, itemCount: 2 });
			await cleanupPublishedJellyfinEpisodeArtifacts(prisma, instance.id, run.id);
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				0,
			);
			return run.id;
		};
		const generationId = await publish(seed.attempt, false);
		const observedAt = seed.attempt.attemptedAt;
		if (!scenario.startsWith("new")) {
			// Pre-fix receipts had no item IDs and could seal a false 1/2. Keep
			// the original digest format independent of the current encoder.
			const receipt = await prisma.jellyfinEpisodeGenerationShowReceipt.findFirstOrThrow({
				where: { instanceId: instance.id, generationId, showTmdbId: 42 },
			});
			const tuples = [
				[1, 1, 1],
				[1, 2, 0],
			];
			const digest = hash([
				"jellyfin-mapped-progress-v1",
				instance.id,
				generationId,
				42,
				instance.connectionGeneration,
				instance.identityGeneration,
				observedAt,
				receipt.contentFingerprint,
				tuples,
			]);
			await prisma.jellyfinEpisodeGenerationShowReceipt.update({
				where: { id: receipt.id },
				data: {
					mappedProgressJson: JSON.stringify([
						scenario === "legacy changed version" ? 2 : 1,
						digest,
						tuples,
					]),
				},
			});
		}
		if (scenario.startsWith("legacy second page")) {
			// Fill page one ahead of *both* scopes' original observations. A
			// second page distinguishes a conflicting play from another edition.
			const { id: _id, ...first } = await prisma.jellyfinNativeWatchRow.findFirstOrThrow({
				where: { runId: generationId },
				orderBy: { userKeyDigest: "asc" },
			});
			await prisma.jellyfinNativeWatchRow.createMany({
				data: Array.from({ length: 2048 }, (_, index) => ({
					...first,
					jellyfinId: `00-${index}`,
					seriesId: "not-requested",
					episodeNumber: index + 1,
					played: false,
					playCount: 0,
					lastPlayedAt: null,
				})),
			});
			const where = { runId: generationId, userKeyDigest: first.userKeyDigest };
			const rows = await prisma.jellyfinNativeWatchRow.findMany({
				where,
				orderBy: { jellyfinId: "asc" },
			});
			expect(
				await prisma.jellyfinNativeWatchScopeReceipt.updateMany({
					where,
					data: {
						expectedRawCount: rows.length,
						observedRawCount: rows.length,
						contentFingerprint: hash(
							rows.map((r) => [
								r.jellyfinId,
								r.seriesId,
								r.seasonNumber,
								r.episodeNumber,
								r.played,
								r.playCount,
								r.lastPlayedAt,
							]),
						),
					},
				}),
			).toEqual({ count: 1 });
		}
		if (scenario === "legacy inexact" || scenario === "legacy over budget") {
			await prisma.jellyfinNativeWatchScopeReceipt.updateMany({
				where: { runId: generationId, libraryId: "library-2" },
				data:
					scenario === "legacy inexact"
						? { exact: false }
						: { expectedRawCount: 100_000, observedRawCount: 100_000 },
			});
		}
		if (scenario === "legacy changed identity") {
			await prisma.jellyfinNativeWatchRow.updateMany({
				where: { runId: generationId, libraryId: "library-2" },
				data: { identityGeneration: { increment: 1 } },
			});
		}
		const foreign = { runId: generationId, libraryId: "library-2", jellyfinId: "local" };
		if (scenario === "legacy oversized")
			expect(
				await prisma.jellyfinNativeWatchRow.updateMany({
					where: foreign,
					data: { seriesId: "x".repeat(1024 * 1024) },
				}),
			).toEqual({ count: 1 });
		if (scenario === "legacy missing row")
			expect(await prisma.jellyfinNativeWatchRow.deleteMany({ where: foreign })).toEqual({
				count: 1,
			});
		if (scenario === "legacy changed play")
			expect(
				await prisma.jellyfinNativeWatchRow.updateMany({ where: foreign, data: { played: false } }),
			).toEqual({ count: 1 });
		const previous = scenario.startsWith("previous");
		const now = new Date(observedAt.getTime() + 60_000);
		if (previous) {
			const next = { attemptedAt: now, resultMarker: "in_progress:second-attempt" };
			await prisma.cacheRefreshStatus.update({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
				data: { lastAttemptAt: now, lastAttemptResult: next.resultMarker },
			});
			const activeRunId = await publish(next, true);
			await expect(
				prisma.jellyfinNativeWatchPublication.findUniqueOrThrow({
					where: { instanceId: instance.id },
				}),
			).resolves.toMatchObject({
				activeRunId,
				previousRunId: generationId,
				previousObservedAt: observedAt,
			});
		}
		const fixture = databases.find((entry) => entry.prisma === prisma)!;
		await prisma.$disconnect();
		const cold = createTestPrismaClient(join(fixture.directory, "test.db"));
		fixture.prisma = cold;
		const instances = [{ id: instance.id, label: "Synthetic", service: "JELLYFIN" as const }];
		const sqlReads: string[] = [];
		const originalPrepare = Database.prototype.prepare;
		const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			if (/^(?:SELECT|WITH)\s/i.test(sql.trim())) {
				if (sql.includes("jellyfin_native_watch_rows")) {
					sqlReads.push("native");
					if (scenario.endsWith("lookup failure")) throw new Error("Optional legacy read failed");
				}
				if (sql.includes("jellyfin_native_watch_scope_receipts")) sqlReads.push("scopes");
			}
			return originalPrepare.call(this, sql);
		});
		// An interactive transaction may expire after the last optional
		// query returns. Losing the result must not repeat the expensive read.
		const transactions = cold as unknown as {
			$transaction: (...args: unknown[]) => Promise<unknown>;
		};
		const transaction = transactions.$transaction.bind(cold);
		const lateFailure = scenario.endsWith("transaction failure")
			? vi.spyOn(transactions, "$transaction").mockImplementation(async (...args) => {
					const before = sqlReads.length;
					const result = await transaction(...args);
					if (sqlReads.slice(before).includes("native"))
						throw new Error("Optional legacy snapshot expired");
					return result;
				})
			: null;
		const display = await readOwnedJellyfinLibraryAndEpisodeDisplaySources({
			prisma: cold,
			userId: "user-1",
			instances,
			showTmdbIds: [42, 43],
			now,
		}).finally(() => {
			lateFailure?.mockRestore();
			spy.mockRestore();
		});
		if (scenario.startsWith("new") || scenario === "legacy changed version")
			expect(sqlReads).toEqual([]);
		if (scenario === "legacy inexact" || scenario === "legacy over budget")
			expect(sqlReads).toEqual(["scopes"]);
		if (scenario.endsWith("failure")) expect.soft(sqlReads).toEqual(["scopes", "native"]);
		if (scenario.startsWith("legacy second page"))
			expect(sqlReads).toEqual(["scopes", "native", "native"]);
		const { progress } = projectJellyfinSeriesProgress(instances, display.episodes, [42, 43]);
		expect(progress[43]).toMatchObject(
			repeat ? { watched: 1 } : { status: "mapped", watched: 1, total: 1, percent: 100 },
		);
		expect(progress[42]).toMatchObject(
			keepsRatio
				? {
						status: previous ? "mapped-last-known" : "mapped",
						watched: 1,
						total: 2,
						percent: 50,
						observedAt: observedAt.toISOString(),
						...(previous && { currentWatchedLowerBound: 1 }),
					}
				: {
						status: "partial",
						watched: 1,
						total: null,
						percent: null,
						watchedSemantics: "lower-bound",
					},
		);
		await expect(
			readOwnedJellyfinObservation({
				prisma: cold,
				userId: "user-1",
				instanceId: instance.id,
				cacheType: "jellyfin_episode",
				mode: "mutation",
				now,
			}),
		).resolves.toMatchObject({ available: false, mutationAvailable: false });
	});

	it.each(["clean", "two-editions", "changed-coordinate"] as const)(
		"verifies the entire two-library episode publication on a cold read (%s)",
		async (scenario) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			const now = seed.attempt.attemptedAt;
			const parent = await prisma.jellyfinCache.findFirstOrThrow();
			await prisma.jellyfinCache.create({
				data: {
					...parent,
					id: undefined,
					jellyfinId: "series-2",
					tmdbId: 43,
					libraryId: "library-2",
					libraryName: "Other Library",
				},
			});
			await rewriteAuthoritativeParent(prisma);
			const scopes = [
				...seed.scopes,
				{ userId: "user-2", userName: "Current User", libraryId: "library-2" },
			];
			const played = (jellyfinId: string) => ({
				jellyfinId,
				played: true,
				playCount: 1,
				lastPlayedAt: now,
			});
			const { run } = await replaceRunWithV3Scopes(
				prisma,
				scopes,
				{
					"user-1":
						scenario === "two-editions"
							? [played("episode-1"), played("alternate")]
							: [played("episode-1")],
					"user-2": [played("episode-2")],
				},
				now,
			);
			// This other library has a distinct viewer, series, item and TMDB mapping.
			await prisma.jellyfinEpisodeObservationStage.updateMany({
				where: { runId: run.id, jellyfinId: "episode-2" },
				data: { seriesId: "series-2" },
			});
			if (scenario === "two-editions") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: run.id, jellyfinId: "alternate" },
					data: { episodeNumber: 1 },
				});
			} else if (scenario === "changed-coordinate") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: run.id, jellyfinId: "episode-1", pass: "verify" },
					data: { episodeNumber: 3 },
				});
			}
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const before = await finalizerState(prisma, run.id);
			const { attempt } = seed;
			const published = scenario !== "changed-coordinate";
			const expectedCount = scenario === "clean" ? 2 : scenario === "two-editions" ? 1 : 0;
			const result = await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance,
				runId: run.id,
				scopes,
				attempt,
				now,
			});
			expect(result).toEqual({ published, itemCount: expectedCount });
			if (!published) {
				expect(
					await finishProviderCacheRefreshAttemptFailure(
						prisma,
						"jellyfin_episode",
						"coverage-incomplete",
						createProviderPublicationAuthority({ ...instance, service: "JELLYFIN" }),
						attempt,
						{ warn: vi.fn() },
					),
				).toBe("recorded");
			}
			await cleanupPublishedJellyfinEpisodeArtifacts(prisma, instance.id, run.id, {
				dbProvider: "sqlite",
			});
			const fixture = databases.find((db) => db.prisma === prisma)!;
			await prisma.$disconnect();
			const cold = createTestPrismaClient(join(fixture.directory, "test.db"));
			fixture.prisma = cold;
			const after = await finalizerState(cold, run.id);
			expect(after.run).toMatchObject({
				state: published ? "complete" : "invalidated",
				activeSlotKey: null,
			});
			expect(after.stages).toHaveLength(0);
			expect(
				await readCompletedJellyfinEpisodePublication(cold, {
					userId: "user-1",
					instanceId: instance.id,
					runId: run.id,
					attempt,
					inlineV3: true,
				}),
			).toBe(published ? expectedCount : null);
			const read = {
				prisma: cold,
				userId: "user-1",
				instanceId: instance.id,
				cacheType: "jellyfin_episode" as const,
				now,
			};
			const mutation = await readOwnedJellyfinObservation({ ...read, mode: "mutation" });
			if (scenario === "clean") {
				expect(after.rows.map((row) => row.showTmdbId).sort()).toEqual([42, 43]);
				expect(after.status.lastAttemptResult).toBe("success");
				expect(
					(await readOwnedJellyfinObservation({ ...read, mode: "display" }))?.rows,
				).toHaveLength(2);
				return;
			}
			if (scenario === "two-editions") {
				// Library-1's colliding coordinate is withheld while library-2's verified
				// positive episode publishes strictly as display-only partial evidence.
				expect(after.rows.map((row) => row.showTmdbId)).toEqual([43]);
				expect(after.status.lastAttemptResult).toBe("success");
				expect(
					decodeJellyfinEpisodeGenerationMetadata(after.status.generationMetadata),
				).toMatchObject({
					ok: true,
					metadata: {
						version: 3,
						publicationLevel: "positive-only",
						completeness: "partial",
						itemCount: 1,
					},
				});
				expect((await readOwnedJellyfinObservation({ ...read, mode: "display" }))?.rows).toEqual([
					expect.objectContaining({ showTmdbId: 43 }),
				]);
				expect(mutation).toMatchObject({
					available: false,
					mutationAvailable: false,
					authority: null,
				});
				return;
			}
			expect(after.rows).toEqual(before.rows);
			expect(after.status).toMatchObject({
				lastRefreshedAt: before.status.lastRefreshedAt,
				generationId: before.status.generationId,
				lastAttemptAt: now,
				lastAttemptResult: "error",
			});
			expect(mutation).toMatchObject({
				available: false,
				mutationAvailable: false,
				authority: null,
			});
		},
	);

	it("keeps cache health and Pulse on the same old parent and one manual episode retry", async () => {
		const prisma = await database();
		const now = new Date(Date.now() - 60_000);
		const seed = await completeFinalizerFixture(prisma, now);
		await bindV3Fixture(prisma, seed.run.id);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const authority = createProviderPublicationAuthority(instance);
		const { userId, id: instanceId } = instance;
		const cacheType = "jellyfin_episode";
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId,
				instance,
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now,
			}),
		).toMatchObject({ published: true, itemCount: 1 });
		const { default: fastify } = await import("fastify");
		const { registerCacheRoutes } = await import("../../../routes/jellyfin/cache-routes.js");
		const { registerPulseRoutes, invalidatePulseCache } = await import("../../../routes/pulse.js");
		const { pulseCollectors, collectCacheStaleness } = await import("../../pulse/collectors.js");
		const { ensureEpisodeRefreshScheduler } = await import(
			"../../services/episode-refresh-scheduler-bridge.js"
		);
		const app = fastify({ logger: false });
		app.decorate("prisma", prisma as never);
		app.addHook("onRequest", async (request) => {
			request.currentUser = { id: userId } as never;
		});
		app.register(registerCacheRoutes);
		app.register(registerPulseRoutes);
		const scheduler = ensureEpisodeRefreshScheduler(app).episodeRefreshScheduler;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let worker: Promise<void> | undefined;
		const retry = vi.fn(async () => {
			const claim = await claimProviderCacheRefreshAttempt(prisma, cacheType, authority);
			if (claim.status !== "acquired") throw new Error("Episode retry was not admitted");
			worker = gate.then(async () => {
				const { run } = await replaceRunWithV3Scopes(
					prisma,
					seed.scopes,
					{
						"user-1": [{ jellyfinId: "episode-1", played: true, playCount: 1, lastPlayedAt: now }],
					},
					claim.attempt.attemptedAt,
				);
				const result = await finalizeJellyfinEpisodeRun({
					prisma,
					userId,
					instance,
					runId: run.id,
					scopes: seed.scopes,
					attempt: claim.attempt,
					now: claim.attempt.attemptedAt,
				});
				if (!result.published) throw new Error("Episode control did not publish");
			});
			return { status: "accepted" as const, backgroundTask: worker };
		});
		scheduler.register(cacheType, retry);
		// Only cache evidence belongs to this fixture. Other collectors can contact live services.
		const otherCollectors = pulseCollectors.splice(
			0,
			pulseCollectors.length,
			collectCacheStaleness,
		);
		const read = async () => {
			const health = await app.inject({ url: "/cache/health" });
			const pulse = await app.inject({ url: "/pulse" });
			expect([health.statusCode, pulse.statusCode]).toEqual([200, 200]);
			const item = health
				.json()
				.items.find((it: { cacheType: string }) => it.cacheType === cacheType);
			const warnings = pulse
				.json()
				.items.filter((it: { id: string }) => it.id.endsWith("-jellyfin_episode"));
			return { item, status: item.providerStatus.sources[0].status, warnings };
		};
		invalidatePulseCache(userId);
		try {
			expect((await read()).status.availability).toBe("current");
			await prisma.jellyfinCache.updateMany({ where: { instanceId }, data: { tmdbId: 43 } });
			await rewriteAuthoritativeParent(prisma);
			await prisma.cacheRefreshStatus.updateMany({
				where: { instanceId, cacheType: "jellyfin" },
				data: { generationId: "changed-parent" },
			});
			invalidatePulseCache(userId);
			const stale = await read();
			expect(stale.status).toMatchObject({
				availability: "last-known",
				reasonCodes: expect.arrayContaining(["publication-superseded"]),
			});
			const failed = await claimProviderCacheRefreshAttempt(prisma, cacheType, authority, {
				now: () => new Date(now.getTime() + 30_000),
			});
			if (failed.status !== "acquired") throw new Error("Failed-refresh control missing");
			expect(
				await finishProviderCacheRefreshAttemptFailure(
					prisma,
					cacheType,
					"coverage-incomplete",
					authority,
					failed.attempt,
					{ warn: vi.fn() },
				),
			).toBe("recorded");
			invalidatePulseCache(userId);
			const retryable = await read();
			expect(retryable.status).toMatchObject({
				availability: "last-known",
				latestAttempt: "failed",
			});
			expect(retryable.warnings).toHaveLength(1);
			const [warning] = retryable.warnings;
			expect(warning.action).toMatchObject({
				kind: "cache.refresh",
				target: { instanceId, cacheType },
			});
			const response = await app.inject({
				method: "POST",
				url: `/pulse/${encodeURIComponent(warning.id)}/action`,
				payload: warning.action,
			});
			expect(response.statusCode).toBe(200);
			expect(retry).toHaveBeenCalledTimes(1);
			expect(retry).toHaveBeenCalledWith({ userId, instanceId });
			const running = await read();
			expect(running.status).toMatchObject({ latestAttempt: "running" });
			expect(running.warnings.every((it: { action?: unknown }) => !it.action)).toBe(true);
			release();
			await worker;
			const current = await read();
			expect(current.status).toMatchObject({
				availability: "current",
				latestAttempt: "successful",
			});
			expect(current.warnings).toHaveLength(0);
			expect(await prisma.jellyfinEpisodeCache.findMany({ select: { showTmdbId: true } })).toEqual([
				{ showTmdbId: 43 },
			]);
		} finally {
			release();
			await worker?.catch(() => undefined);
			pulseCollectors.splice(0, pulseCollectors.length, ...otherCollectors);
			invalidatePulseCache(userId);
			await app.close();
		}
	}, 30_000);

	it("keeps V3 fallback when one native ID maps to different canonical shows", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const parentRow = await prisma.jellyfinCache.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", libraryId: "library-1", jellyfinId: "series-1" },
		});
		await prisma.jellyfinCache.create({
			data: {
				...parentRow,
				id: undefined,
				tmdbId: 43,
				libraryId: "library-2",
				libraryName: "Other Library",
			},
		});
		await rewriteAuthoritativeParent(prisma);
		await prisma.user.create({
			data: { id: "user-2", username: `episode-canonical-${Date.now()}-${Math.random()}` },
		});
		const scopes = [
			{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
			{ userId: "user-2", userName: "Bob", libraryId: "library-2" },
		];
		const { run } = await replaceRunWithV3Scopes(
			prisma,
			scopes,
			{
				"user-1": [
					{
						jellyfinId: "episode-1",
						played: true,
						playCount: 1,
						lastPlayedAt: new Date("2026-09-06T10:00:00.000Z"),
					},
				],
				"user-2": [
					{
						jellyfinId: "episode-1",
						played: true,
						playCount: 1,
						lastPlayedAt: new Date("2026-09-07T00:00:00.000Z"),
					},
				],
			},
			seed.attempt.attemptedAt,
		);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 2 });
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 3, publicationLevel: "positive-only", completeness: "partial" },
		});
	});

	it("keeps V3 fallback for an unwatched cross-user native identity collision", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.user.create({
			data: { id: "user-2", username: `episode-collision-${Date.now()}-${Math.random()}` },
		});
		const scopes = [
			{ userId: "user-1", userName: "Alice", libraryId: "library-1" },
			{ userId: "user-2", userName: "Bob", libraryId: "library-1" },
		];
		const { run } = await replaceRunWithV3Scopes(
			prisma,
			scopes,
			{
				"user-1": [{ jellyfinId: "episode-1", played: false, playCount: 0, lastPlayedAt: null }],
				"user-2": [{ jellyfinId: "episode-1", played: false, playCount: 0, lastPlayedAt: null }],
			},
			seed.attempt.attemptedAt,
		);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId: run.id, userKeyDigest: hash(["jellyfin-user", "user-2"]) },
			data: { episodeNumber: 2 },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 0 });
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 3, publicationLevel: "positive-only", completeness: "partial" },
		});
	});

	it("excludes an identity whose metadata disappears in verify without losing unrelated positives", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "episode-2",
			seriesId: "series-1",
			episodeNumber: 2,
			played: true,
		});
		const verify = await prisma.providerObservationUnit.findFirstOrThrow({
			where: { runId: seed.run.id, phase: "verify" },
		});
		await prisma.jellyfinEpisodeObservationStage.deleteMany({
			where: { runId: seed.run.id, unitId: verify.id, jellyfinId: "episode-1" },
		});
		await prisma.jellyfinEpisodeObservationExclusion.create({
			data: {
				runId: seed.run.id,
				unitId: verify.id,
				pass: "verify",
				userKeyDigest: hash(["jellyfin-user", "user-1"]),
				jellyfinId: "episode-1",
				reason: "missing-episode-metadata",
			},
		});
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).toEqual({ published: true, itemCount: 1 });
		expect(
			await prisma.jellyfinEpisodeCache.findMany({
				select: { jellyfinId: true, episodeNumber: true },
			}),
		).toEqual([{ jellyfinId: "episode-2", episodeNumber: 2 }]);
		expect(await prisma.jellyfinEpisodeObservationExclusion.count()).toBe(1);
		await cleanupPublishedJellyfinEpisodeArtifacts(prisma, "jellyfin-1", seed.run.id);
		expect(await prisma.jellyfinEpisodeObservationExclusion.count()).toBe(0);
		const observation = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "mutation",
			now: seed.attempt.attemptedAt,
		});
		expect(observation).toMatchObject({ available: false, mutationAvailable: false, rows: [] });
	});

	it("publishes an all-excluded V3 pass as partial without inventing zero watch evidence", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const stages = await prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId: seed.run.id },
		});
		await prisma.jellyfinEpisodeObservationExclusion.createMany({
			data: stages.map((row) => ({
				runId: row.runId,
				unitId: row.unitId,
				userKeyDigest: row.userKeyDigest,
				pass: row.pass,
				jellyfinId: row.jellyfinId,
				reason: "missing-episode-metadata",
			})),
		});
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).toEqual({ published: true, itemCount: 0 });
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { completeness: "partial", publicationLevel: "positive-only" },
		});
		expect(await prisma.jellyfinEpisodeObservationExclusion.count()).toBe(2);
		await cleanupPublishedJellyfinEpisodeArtifacts(prisma, "jellyfin-1", seed.run.id);
		expect(await prisma.jellyfinEpisodeObservationExclusion.count()).toBe(0);
	});

	it.each([
		{ reason: "unrecognized-reason" },
		{ userKeyDigest: "wrong-user" },
		{ pass: "unknown-phase" },
	])("rejects inconsistent exclusion authority: %j", async (corruption) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const unit = await prisma.providerObservationUnit.findFirstOrThrow({
			where: { runId: seed.run.id, phase: "verify" },
		});
		await prisma.jellyfinEpisodeObservationExclusion.create({
			data: {
				runId: seed.run.id,
				unitId: unit.id,
				userKeyDigest: hash(["jellyfin-user", "user-1"]),
				pass: "verify",
				jellyfinId: "orphan",
				reason: "missing-episode-metadata",
				...corruption,
			},
		});
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).toEqual({ published: false, itemCount: 0 });
		await expectInvalidatedWithPublishedCachePreserved(prisma, seed.run.id);
		expect(await prisma.jellyfinEpisodeObservationExclusion.count()).toBe(0);
	});

	it("bounds catalog scope parsing independently of staged V3 rows", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const units = await prisma.providerObservationUnit.findMany({
			where: { runId: seed.run.id },
			orderBy: { ordinal: "asc" },
		});
		const catalogPayload = units[0]?.scopePayload;
		if (!catalogPayload?.includes('"catalogProvenance"'))
			throw new Error("Catalog scope is missing");

		for (const unit of units) {
			await prisma.jellyfinEpisodeObservationStage.createMany({
				data: Array.from({ length: 5 }, (_, index) => ({
					runId: seed.run.id,
					unitId: unit.id,
					userKeyDigest: hash(["jellyfin-user", "user-1"]),
					pass: unit.phase,
					jellyfinId: `episode-${index + 2}`,
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: index + 2,
					title: "Synthetic episode",
					played: true,
					playCount: 1,
					lastPlayedAt: seed.attempt.attemptedAt,
					userName: "",
				})),
			});
		}
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 6, expectedRawCount: 6, observedRawCount: 6 },
		});

		const parse = JSON.parse;
		let catalogParses = 0;
		const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
			if (text === catalogPayload) catalogParses += 1;
			return parse(text, reviver);
		});
		try {
			const prepared = await prepareJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			});
			expect(prepared.kind).toBe("ready");
			if (prepared.kind !== "ready") throw new Error("Expected prepared episode rows");
			expect(prepared.publishedRows).toHaveLength(6);
			expect(catalogParses).toBeLessThanOrEqual(4);
		} finally {
			spy.mockRestore();
		}
	});

	it("publishes V3 coverage using unique staged rows when raw positions overlap", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
		});
		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		if (!decoded.ok) throw new Error("expected V3 episode metadata");
		expect(decoded.metadata.coverageReceipt.units).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					scopeKey: expect.stringContaining("collect:"),
					rawObserved: 2,
					sourceBindings: 1,
					canonicalEntities: 1,
				}),
				expect.objectContaining({
					scopeKey: expect.stringContaining("verify:"),
					rawObserved: 2,
					sourceBindings: 1,
					canonicalEntities: 1,
				}),
			]),
		);
	});

	it.each([1, 0])(
		"publishes consistent positive-only V3 counts with %i watched episodes",
		async (positiveCount) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			if (positiveCount === 0)
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id },
					data: { played: false, playCount: 0, lastPlayedAt: null },
				});
			const stages = await prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: seed.run.id },
			});
			for (const stage of stages) {
				const { id: _id, ...row } = stage;
				await prisma.jellyfinEpisodeObservationStage.create({
					data: {
						...row,
						jellyfinId: "unwatched-episode",
						episodeNumber: 2,
						played: false,
						playCount: 0,
						lastPlayedAt: null,
					},
				});
			}
			// Keep this scenario genuinely partial: the provider's watch state
			// changed between collect and verify while native coordinates stayed
			// stable, so exact V2 publication must be refused.
			await prisma.jellyfinEpisodeObservationStage.updateMany({
				where: { runId: seed.run.id, pass: "verify", jellyfinId: "episode-1" },
				data: { playCount: positiveCount + 1 },
			});
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id },
				data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
			});
			expect(
				await finalizeJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				}),
			).toEqual({ published: true, itemCount: positiveCount });
			const state = await finalizerState(prisma, seed.run.id);
			expect(state.rows).toHaveLength(positiveCount);
			if (positiveCount) expect(state.rows[0]).toMatchObject({ watched: true, episodeNumber: 1 });
			expect(state.status.itemCount).toBe(positiveCount);
			expect(JSON.parse(state.status.generationMetadata!)).toMatchObject({
				version: 3,
				itemCount: positiveCount,
				publicationLevel: "positive-only",
			});
			const display = await readOwnedJellyfinObservation({
				prisma,
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				mode: "display",
				now: seed.attempt.attemptedAt,
			});
			expect(display).toMatchObject({
				available: true,
				mutationAvailable: false,
				authority: null,
				providerStatus: { availability: "partial" },
			});
			expect(display?.rows).toHaveLength(positiveCount);
		},
	);

	it.each(
		[2, 3].flatMap((version) =>
			(["missing", "duplicate", "same-positive-coordinate", "changed-coordinate"] as const).map(
				(drift) => ({ version, drift }),
			),
		),
	)("positive projection V$version isolates $drift", async ({ version, drift }) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		if (version === 3) await bindV3Fixture(prisma, seed.run.id);
		else await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const original = await prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId: seed.run.id },
		});
		for (const stage of original) {
			if (drift === "missing" && stage.pass === "verify") continue;
			const { id: _id, ...row } = stage;
			const copies = drift === "duplicate" ? 2 : 1;
			for (let copy = 0; copy < copies; copy++)
				await prisma.jellyfinEpisodeObservationStage.create({
					data: {
						...row,
						jellyfinId: `0-unwatched-copy-${copy}`,
						episodeNumber:
							drift === "same-positive-coordinate"
								? 1
								: drift === "changed-coordinate" && stage.pass === "verify"
									? 3
									: 2,
						played: false,
						playCount: 0,
						lastPlayedAt: null,
					},
				});
		}
		const units = await prisma.providerObservationUnit.findMany({ where: { runId: seed.run.id } });
		for (const unit of units) {
			const count = await prisma.jellyfinEpisodeObservationStage.count({
				where: { unitId: unit.id },
			});
			await prisma.providerObservationUnit.update({
				where: { id: unit.id },
				data: { cursor: count, observedRawCount: count, expectedRawCount: count },
			});
		}
		const result = await finalizeJellyfinEpisodeRun({
			prisma,
			userId: "user-1",
			instance: { id: "jellyfin-1" },
			runId: seed.run.id,
			scopes: seed.scopes,
			attempt: seed.attempt,
			now: seed.attempt.attemptedAt,
		});
		expect(result, drift).toEqual({
			published: version === 3,
			itemCount: version === 3 ? 1 : 0,
		});
		if (version === 2) {
			await expectInvalidatedWithPublishedCachePreserved(prisma, seed.run.id);
			return;
		}
		const state = await finalizerState(prisma, seed.run.id);
		expect(state.rows).toEqual([
			expect.objectContaining({ jellyfinId: "episode-1", episodeNumber: 1, watched: true }),
		]);
		const decoded = decodeJellyfinEpisodeGenerationMetadata(state.status.generationMetadata);
		expect(decoded).toMatchObject({
			ok: true,
			metadata: {
				version: 3,
				itemCount: 1,
				publicationLevel: "positive-only",
				completeness: "partial",
			},
		});
		const display = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "display",
			now: seed.attempt.attemptedAt,
		});
		expect(display).toMatchObject({ available: true, mutationAvailable: false, authority: null });
		expect(display?.rows).toHaveLength(1);
	});

	it.each([
		"missing-played",
		"changed-played",
		"duplicate-played",
		"cross-user-source-conflict",
	] as const)(
		"positive projection V3 rejects %s and preserves published rows",
		async (conflict) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			if (conflict === "missing-played") {
				await prisma.jellyfinEpisodeObservationStage.deleteMany({
					where: { runId: seed.run.id, pass: "verify" },
				});
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id, phase: "verify" },
					data: { cursor: 0, observedRawCount: 0, expectedRawCount: 0 },
				});
			} else if (conflict === "changed-played") {
				await prisma.jellyfinEpisodeObservationStage.updateMany({
					where: { runId: seed.run.id, pass: "verify" },
					data: { episodeNumber: 2 },
				});
			} else {
				const stages = await prisma.jellyfinEpisodeObservationStage.findMany({
					where: { runId: seed.run.id },
				});
				for (const stage of stages) {
					const { id: _id, ...row } = stage;
					await prisma.jellyfinEpisodeObservationStage.create({
						data: {
							...row,
							...(conflict === "duplicate-played"
								? { jellyfinId: "duplicate-played" }
								: {
										userKeyDigest: hash(["jellyfin-user", "other-user"]),
										episodeNumber: 2,
										played: false,
										playCount: 0,
										lastPlayedAt: null,
									}),
						},
					});
				}
				await prisma.providerObservationUnit.updateMany({
					where: { runId: seed.run.id },
					data: { cursor: 2, observedRawCount: 2, expectedRawCount: 2 },
				});
			}
			await expect(
				finalizeJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: seed.run.id,
					scopes: seed.scopes,
					attempt: seed.attempt,
					now: seed.attempt.attemptedAt,
				}),
			).resolves.toEqual({ published: false, itemCount: 0 });
			await expectInvalidatedWithPublishedCachePreserved(prisma, seed.run.id);
		},
	);

	it("rejects V3 publication when the current parent receipt changes user scope after discovery", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const metadata = status.generationMetadata!.replaceAll(
			"user:user-1/library:library-1/inventory",
			"user:replacement-user/library:library-1/inventory",
		);
		await prisma.cacheRefreshStatus.update({
			where: { id: status.id },
			data: { generationMetadata: metadata },
		});
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).toEqual({ published: false, itemCount: 0 });
		await expectInvalidatedWithPublishedCachePreserved(prisma, seed.run.id);
	});

	it("ignores volatile watch drift between V3 collect and verify", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id, { watchDrift: true });
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		expect(decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata)).toMatchObject({
			ok: true,
			metadata: { version: 3, publicationLevel: "positive-only", completeness: "partial" },
		});
	});

	it("finalizes a V2 run after a volatile parent refresh without losing its staged work", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const originalParent = await bindV2Fixture(prisma, run.id, scopes);
		// A resumed finalization has a fresh outer attempt, but already verified
		// pages still belong to the original parent observation.
		attempt.attemptedAt = new Date("2026-09-07T00:02:00.000Z");
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptAt: attempt.attemptedAt },
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const refreshedAt = new Date("2026-09-07T00:01:00.000Z");
		await prisma.jellyfinCache.updateMany({
			where: { instanceId: "jellyfin-1" },
			data: {
				title: "Show (refreshed)",
				thumb: "thumb-refreshed",
				watchCount: 3,
				lastWatchedAt: refreshedAt,
			},
		});
		const parentStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const parentRows = await prisma.jellyfinCache.findMany({ where: { instanceId: "jellyfin-1" } });
		const parentMetadata = JSON.parse(parentStatus.generationMetadata!) as Record<
			string,
			unknown
		> & {
			contentFingerprint: string;
			coverageReceipt: Record<string, unknown>;
		};
		parentMetadata.contentFingerprint = fingerprintJellyfinLibraryRows(
			parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
		);
		parentMetadata.coverageReceipt.observedAt = refreshedAt.toISOString();
		const parentMetadataEncoded = encodeJellyfinLibraryGenerationMetadata(parentMetadata);
		const parentDependencyFingerprint = fingerprintJellyfinEpisodeParentDependency(
			"jellyfin-1",
			parentMetadataEncoded,
			parentRows.map((row) => ({
				...row,
				mediaType: row.mediaType as "movie" | "series",
			})),
		);
		expect(parentDependencyFingerprint).toMatch(/^[a-f0-9]{64}$/);
		await prisma.cacheRefreshStatus.update({
			where: { id: parentStatus.id },
			data: {
				generationId: "parent-2",
				generationMetadata: parentMetadataEncoded,
				lastRefreshedAt: refreshedAt,
				lastAttemptAt: refreshedAt,
			},
		});
		await prisma.providerObservationRun.update({
			where: { id: run.id },
			data: {
				parentGenerationId: jellyfinEpisodeParentGenerationKey(parentDependencyFingerprint!),
			},
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
		const observationInput = {
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode" as const,
			now: new Date("2026-09-07T00:02:00.000Z"),
		};
		expect(
			await readOwnedJellyfinObservation({ ...observationInput, mode: "display" }),
		).toMatchObject({ available: true });
		expect(
			await readOwnedJellyfinObservation({ ...observationInput, mode: "mutation" }),
		).toMatchObject({ available: false, mutationAvailable: false, rows: [], authority: null });
		const episodeStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(episodeStatus.generationMetadata);
		expect(decoded.ok).toBe(true);
		if (decoded.ok && decoded.metadata.version === 2) {
			expect(decoded.metadata.version).toBe(2);
			expect(decoded.metadata).toMatchObject(originalParent);
			expect(decoded.metadata.parentLibraryDependencyFingerprint).toBe(parentDependencyFingerprint);
		}
	});

	it("retains mutation eligibility for a fresh V2 run with unchanged parent provenance", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, run.id, scopes);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: {
				expectedIdentity: "verified-provider",
				identityStatus: "VERIFIED",
			},
		});
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: attempt.attemptedAt,
			}),
		).toEqual({ published: true, itemCount: 1 });
		expect(
			await readOwnedJellyfinObservation({
				prisma,
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				mode: "mutation",
				now: attempt.attemptedAt,
			}),
		).toMatchObject({ available: true, mutationAvailable: true });
	});

	it.each(["missing", "malformed", "mixed-generation", "mixed-fingerprint"])(
		"rejects %s original parent provenance before V2 publication",
		async (kind) => {
			const prisma = await database();
			const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
			const provenance = await bindV2Fixture(prisma, run.id, scopes);
			const scope = { userId: "user-1", libraryId: "library-1" };
			const payload =
				kind === "missing"
					? scope
					: {
							...scope,
							...provenance,
							...(kind === "malformed" ? { parentLibraryMetadataFingerprint: "invalid" } : {}),
							...(kind === "mixed-generation"
								? { parentLibraryGenerationId: "different-parent" }
								: {}),
							...(kind === "mixed-fingerprint"
								? { parentLibraryMetadataFingerprint: "b".repeat(64) }
								: {}),
						};
			await prisma.providerObservationUnit.updateMany({
				where: { runId: run.id, ordinal: 1 },
				data: { scopePayload: JSON.stringify(payload) },
			});
			expect(
				await finalizeJellyfinEpisodeRun({
					prisma,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: run.id,
					scopes,
					attempt,
					now: attempt.attemptedAt,
				}),
			).toEqual({ published: false, itemCount: 0 });
			await expectInvalidatedWithPublishedCachePreserved(prisma, run.id);
		},
	);

	it("counts actual short 2,000-request pages through terminal publication", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		await prisma.cacheRefreshStatus.update({
			where: { id: parent.id },
			data: { generationMetadata: lowerBoundMappingParentMetadata(parent.generationMetadata!) },
		});
		await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
		await prisma.cacheRefreshStatus.update({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
			data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		const cursors: number[] = [];
		const requestedLimits: number[] = [];
		const client = {
			getUsers: async () => [{ id: "user-1", name: "Current User" }],
			getLibraries: async () => [{ id: "library-1" }],
			getEpisodeItemsPageWithCoverage: async (
				_userId: string,
				_libraryId: string,
				cursor: number,
				limit: number,
			) => {
				cursors.push(cursor);
				requestedLimits.push(limit);
				const count = Math.min(1_000, limit, 4_163 - cursor);
				return {
					startIndex: cursor,
					totalRecordCount: 4_163,
					items: Array.from({ length: count }, (_, offset) => {
						const ordinal = cursor + offset + 1;
						return {
							type: "Episode" as const,
							id: `episode-${ordinal}`,
							seriesId: ordinal === 4_163 ? "unmapped-series" : "series-1",
							name: "Episode",
							seasonNumber: 1,
							episodeNumber: ordinal,
							played: true,
							playCount: 1,
							lastPlayedDate: null,
						};
					}),
				};
			},
		};
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () => client as never,
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const startedAt = new Date("2026-09-07T12:00:00.000Z").getTime();
		for (let invocation = 0; invocation < 10; invocation += 1) {
			await runner({
				prisma,
				encryptor: { decrypt: () => "plaintext" },
				instance,
				log: { error: () => undefined } as never,
				now: new Date(startedAt + invocation * 31_000),
			});
		}
		const run = await prisma.providerObservationRun.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			include: { units: { orderBy: { ordinal: "asc" } } },
		});
		expect(run).toMatchObject({
			state: "running",
			completedUnits: 2,
			completedWork: 1,
			totalUnits: 2,
			totalWork: 1,
		});
		expect(
			run.units.map((unit) => ({
				phase: unit.phase,
				state: unit.state,
				cursor: unit.cursor,
				expectedRawCount: unit.expectedRawCount,
				observedRawCount: unit.observedRawCount,
			})),
		).toEqual([
			{
				phase: "collect",
				state: "complete",
				cursor: 4_163,
				expectedRawCount: 4_163,
				observedRawCount: 4_163,
			},
			{
				phase: "verify",
				state: "complete",
				cursor: 4_163,
				expectedRawCount: 4_163,
				observedRawCount: 4_163,
			},
		]);
		for (const unit of run.units) {
			expect(
				await prisma.jellyfinEpisodeObservationStage.count({ where: { unitId: unit.id } }),
			).toBe(4_163);
		}
		expect(cursors).toEqual([0, 1_000, 2_000, 3_000, 4_000, 0, 1_000, 2_000, 3_000, 4_000]);
		expect(requestedLimits).toEqual(Array(10).fill(2_000));
		expect((client as { getEpisodes?: unknown }).getEpisodes).toBeUndefined();

		const terminal = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date(startedAt + 10 * 31_000),
		});
		expect(terminal).toMatchObject({
			state: "complete",
			completedUnits: 2,
			totalUnits: 2,
			completedWork: 1,
			totalWork: 1,
			publishedItemCount: 4_162,
		});
		const publishedStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const publishedMetadata = decodeJellyfinEpisodeGenerationMetadata(
			publishedStatus.generationMetadata,
		);
		expect(publishedMetadata.ok).toBe(true);
		if (!publishedMetadata.ok) throw new Error("expected episode metadata");
		expect(
			publishedMetadata.metadata.coverageReceipt.units.map((unit) => ({
				pagesAttempted: unit.pagesAttempted,
				pagesCompleted: unit.pagesCompleted,
			})),
		).toEqual([
			{ pagesAttempted: 5, pagesCompleted: 5 },
			{ pagesAttempted: 5, pagesCompleted: 5 },
		]);
		expect(await prisma.jellyfinEpisodeCache.count({ where: { instanceId: "jellyfin-1" } })).toBe(
			4_162,
		);
		expect(
			await prisma.jellyfinEpisodeCache.findFirst({
				where: { instanceId: "jellyfin-1", jellyfinId: "episode-4163" },
			}),
		).toBeNull();
		const observedAt = new Date(startedAt + 10 * 31_000);
		const display = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "display",
			now: observedAt,
		});
		const mutation = await readOwnedJellyfinObservation({
			prisma,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType: "jellyfin_episode",
			mode: "mutation",
			now: observedAt,
		});
		expect(display).toMatchObject({
			available: true,
			mutationAvailable: false,
			authority: null,
			providerStatus: {
				availability: "partial",
				domains: [
					expect.objectContaining({
						domain: "episode-inventory",
						availability: "current",
						valueSemantics: "lower-bound",
					}),
				],
			},
		});
		if (!display) throw new Error("expected a displayable lower-bound observation");
		expect(display.rows).toHaveLength(4_162);
		expect(mutation).toMatchObject({
			available: false,
			rows: [],
			mutationAvailable: false,
			authority: null,
		});
	});

	it.each([false, true])(
		"preserves native claimed-page settlement when a provider warning throws (database failure=%s)",
		async (databaseFailure) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await invalidateJellyfinEpisodeRun(prisma, seed.run.id, seed.attempt.attemptedAt);
			await prisma.cacheRefreshStatus.update({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
				data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
			});
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			const claims: Array<{ token: string; cursor: number; nextAttemptAt: Date | null }> = [];
			const runner = createJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: async () => [{ id: "user-1", name: "Current User" }],
						getLibraries: async () => [{ id: "library-1" }],
						getEpisodeItemsPageWithCoverage: async (
							_userId: string,
							_libraryId: string,
							cursor: number,
						) => {
							const claimed = await prisma.providerObservationUnit.findFirstOrThrow({
								where: { state: "running", run: { activeSlotKey: { not: null } } },
							});
							expect(claimed.claimToken).toEqual(expect.any(String));
							expect(claimed.cursor).toBe(cursor);
							claims.push({
								token: claimed.claimToken!,
								cursor,
								nextAttemptAt: claimed.nextAttemptAt,
							});
							if (claims.length === 2) throw new Error("private provider response unavailable");
							return {
								startIndex: cursor,
								totalRecordCount: 2,
								items: [
									{
										type: "Episode" as const,
										id: `episode-${cursor + 1}`,
										seriesId: "series-1",
										name: "Episode",
										seasonNumber: 1,
										episodeNumber: cursor + 1,
										played: true,
										playCount: 1,
										lastPlayedDate: null,
									},
								],
							};
						},
					}) as never,
			});
			const warningError = new Error("diagnostic warning unavailable");
			const warnings: unknown[][] = [];
			const context = {
				prisma,
				encryptor: { decrypt: () => "plaintext" },
				instance,
				log: {
					warn: (...args: unknown[]) => {
						warnings.push(args);
						throw warningError;
					},
					error: () => undefined,
				} as never,
				now: new Date("2026-09-07T12:00:00.000Z"),
			};
			expect(await runner(context)).toMatchObject({ state: "running", progressed: true });
			const run = await prisma.providerObservationRun.findFirstOrThrow({
				where: { activeSlotKey: { not: null }, state: "running" },
			});
			const readCollect = () =>
				prisma.providerObservationUnit.findFirstOrThrow({
					where: { runId: run.id, phase: "collect" },
				});
			expect(await readCollect()).toMatchObject({
				state: "pending",
				cursor: 1,
				observedRawCount: 1,
				expectedRawCount: 2,
				completedPages: 1,
			});
			const publishedBefore = await prisma.jellyfinEpisodeCache.findMany();
			if (databaseFailure)
				await prisma.$executeRawUnsafe(
					`CREATE TRIGGER block_claim_settlement BEFORE UPDATE ON provider_observation_units
				 WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'synthetic settlement blocked'); END`,
				);
			const failureNow = new Date("2026-09-07T12:00:01.000Z");
			let failure: unknown;
			let result: unknown;
			try {
				result = await runner({ ...context, now: failureNow });
			} catch (error) {
				failure = error;
			}
			const unit = await readCollect();
			if (databaseFailure) {
				expect(failure).toMatchObject({ name: expect.stringMatching(/^PrismaClient/) });
				expect(failure).not.toBe(warningError);
				expect(result).toBeUndefined();
				expect(unit).toMatchObject({
					state: "running",
					claimToken: claims[1]!.token,
					cursor: 1,
					observedRawCount: 1,
					attemptCount: 0,
					nextAttemptAt: claims[1]!.nextAttemptAt,
					lastReasonCode: null,
				});
				expect(
					await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: run.id } }),
				).toMatchObject({ state: "running", lastReasonCode: null, nextAttemptAt: null });
			} else {
				expect(unit.state).toBe("failed");
				expect(failure).toBeUndefined();
				expect(result).toMatchObject({
					state: "failed",
					reasonCode: "provider-unavailable",
					progressed: false,
				});
				expect(unit).toMatchObject({
					claimToken: null,
					cursor: 1,
					observedRawCount: 1,
					expectedRawCount: 2,
					completedPages: 1,
					attemptCount: 1,
					nextAttemptAt: new Date("2026-09-07T12:00:31.000Z"),
					lastReasonCode: "provider-unavailable",
				});
				expect(
					await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: run.id } }),
				).toMatchObject({
					state: "failed",
					lastReasonCode: "provider-unavailable",
					nextAttemptAt: unit.nextAttemptAt,
				});
				expect(
					await runner({ ...context, now: new Date("2026-09-07T12:00:30.999Z") }),
				).toMatchObject({ state: "failed", progressed: false });
				expect(claims).toHaveLength(2);
				expect(await runner({ ...context, now: unit.nextAttemptAt! })).toMatchObject({
					state: "running",
					progressed: true,
					completedUnits: 1,
					completedWork: 1,
				});
				expect(claims.map((claim) => claim.cursor)).toEqual([0, 1, 1]);
				expect(claims[2]!.token).not.toBe(claims[1]!.token);
				expect(await readCollect()).toMatchObject({
					state: "complete",
					claimToken: null,
					cursor: 2,
					observedRawCount: 2,
					attemptCount: 1,
				});
			}
			expect(warnings).toEqual([
				[{ category: "provider-response-unavailable" }, "Jellyfin episode page unavailable"],
			]);
			expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
				databaseFailure ? 1 : 2,
			);
			expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(publishedBefore);
		},
	);

	it("resumes a recovered future lease through the production runner factory without replacing staged pages", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		const pageCalls: Array<{ userId: string; libraryId: string; cursor: number }> = [];
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => [{ id: "user-1", name: "Current User" }],
					getLibraries: async () => [{ id: "library-1" }],
					getEpisodeItemsPageWithCoverage: async (
						userId: string,
						libraryId: string,
						cursor: number,
					) => {
						pageCalls.push({ userId, libraryId, cursor });
						return {
							startIndex: 0,
							totalRecordCount: 1,
							items: [
								{
									type: "Episode" as const,
									id: "episode-1",
									seriesId: "series-1",
									name: "Episode",
									seasonNumber: 1,
									episodeNumber: 1,
									played: true,
									playCount: 1,
									lastPlayedDate: "2026-09-07T00:00:00.000Z",
								},
							],
						};
					},
				}) as never,
		});
		const context = {
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date("2026-09-07T12:00:00.000Z"),
		};
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		expect(
			await readOwnedJellyfinObservation({
				prisma,
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin",
				mode: "mutation",
				now: context.now,
			}),
		).toMatchObject({ available: true, mutationAvailable: true });
		const authoritativeParentStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const authoritativeParent = decodeJellyfinLibraryGenerationMetadata(
			authoritativeParentStatus.generationMetadata,
		);
		expect(authoritativeParent).toMatchObject({ ok: true });
		expect(authoritativeParentStatus.lastAttemptAt).toEqual(
			authoritativeParentStatus.lastRefreshedAt,
		);
		const authoritativeRows = await prisma.jellyfinCache.findMany({
			where: { instanceId: "jellyfin-1" },
		});
		const authoritativeFingerprintRows = authoritativeRows.map((row) => ({
			...row,
			mediaType: row.mediaType === "movie" ? ("movie" as const) : ("series" as const),
			connectionGeneration: row.connectionGeneration!,
			identityGeneration: row.identityGeneration!,
		}));
		expect(authoritativeParent).toMatchObject({
			metadata: {
				provider: "jellyfin",
				connectionGeneration: 1,
				identityGeneration: 1,
				itemCount: 1,
				contentFingerprint: fingerprintJellyfinLibraryRows(authoritativeFingerprintRows),
			},
		});
		if (!authoritativeParent.ok) throw new Error("expected decoded parent metadata");
		expect(
			evaluateProviderCoverageReceipt(authoritativeParent.metadata.coverageReceipt),
		).toMatchObject({
			valid: true,
			complete: true,
			evidence: "complete",
			provider: "jellyfin",
			publishedCanonicalEntities: 1,
		});

		const firstProgress = await runner(context);
		expect(firstProgress).toMatchObject({
			state: "running",
			completedUnits: 1,
			completedWork: 1,
		});
		expect(firstProgress).not.toHaveProperty("reasonCode");
		const firstRun = await prisma.providerObservationRun.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
		});
		expect(firstRun).toMatchObject({
			id: expect.any(String),
			targetDigest: buildJellyfinEpisodeScopePlan(seed.scopes).targetDigest,
			completedUnits: 1,
			completedWork: 1,
		});
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: firstRun.id } }),
		).toBe(1);
		expect(pageCalls).toEqual([{ userId: "user-1", libraryId: "library-1", cursor: 0 }]);
		const firstOuterAttempt = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
		});
		expect(firstOuterAttempt.lastAttemptResult).toMatch(/^in_progress:/);

		const inherited = await claimObservationUnit(prisma, {
			runId: firstRun.id,
			now: context.now,
			claimToken: "inherited-future-lease",
		});
		expect(inherited).not.toBeNull();
		const beforeRecoveryStages = await prisma.jellyfinEpisodeObservationStage.count({
			where: { runId: firstRun.id },
		});
		expect(
			await reconcileInterruptedProviderCacheRefreshAttempts(prisma, {
				now: () => context.now,
			}),
		).toBe(1);
		expect(await recoverAbandonedObservationRuns(prisma)).toBe(0);
		expect(
			await stageJellyfinEpisodePage(
				prisma,
				inherited!,
				seed.scopes[0]!,
				{
					startIndex: 0,
					totalRecordCount: 1,
					items: [],
				},
				context.now,
			),
		).toBe(false);

		await runner(context);
		const recovered = await prisma.providerObservationRun.findUniqueOrThrow({
			where: { id: firstRun.id },
		});
		expect(recovered).toMatchObject({
			id: firstRun.id,
			targetDigest: firstRun.targetDigest,
			completedUnits: 2,
			completedWork: 1,
			state: "running",
		});
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: firstRun.id } }),
		).toBe(beforeRecoveryStages + 1);
		expect(pageCalls).toEqual([
			{ userId: "user-1", libraryId: "library-1", cursor: 0 },
			{ userId: "user-1", libraryId: "library-1", cursor: 0 },
		]);
		const resumedOuterAttempt = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
		});
		expect(resumedOuterAttempt.lastAttemptResult).toMatch(/^in_progress:/);
		expect(resumedOuterAttempt.lastAttemptResult).not.toBe(firstOuterAttempt.lastAttemptResult);
		// Validated V2 continuation skips the repeated users/libraries discovery,
		// reducing identity reads while retaining the page/finalization guards.
		expect(identityModuleMocks.readProviderIdentity).toHaveBeenCalledTimes(6);
		const beforeStaleFinalize = await prisma.jellyfinEpisodeObservationStage.count({
			where: { runId: firstRun.id },
		});
		expect(
			await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance,
				runId: firstRun.id,
				scopes: seed.scopes,
				attempt: {
					attemptedAt: new Date("2026-09-06T00:00:00.000Z"),
					resultMarker: "in_progress:11111111-1111-4111-8111-111111111111",
				},
				now: context.now,
			}),
		).toEqual({ published: false, itemCount: 0 });
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: firstRun.id } }),
		).toBe(beforeStaleFinalize);
	});

	it("keeps the same production run and cursor across a volatile parent republish", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		const pageCalls: number[] = [];
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => [{ id: "user-1", name: "Current User" }],
					getLibraries: async () => [{ id: "library-1" }],
					getEpisodeItemsPageWithCoverage: async (
						_userId: string,
						_libraryId: string,
						cursor: number,
						limit: number,
					) => {
						pageCalls.push(cursor);
						return {
							startIndex: cursor,
							totalRecordCount: 2_001,
							items: Array.from({ length: Math.min(limit, 2_001 - cursor) }, (_, index) => ({
								type: "Episode" as const,
								id: `episode-${cursor + index + 1}`,
								seriesId: "series-1",
								name: "Episode",
								seasonNumber: 1,
								episodeNumber: cursor + index + 1,
								played: true,
								playCount: 1,
								lastPlayedDate: null,
							})),
						};
					},
				}) as never,
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const firstNow = new Date("2026-09-07T12:00:00.000Z");
		const context = {
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: firstNow,
		};
		const first = await runner(context);
		expect(first).toMatchObject({ state: "running", completedUnits: 0, completedWork: 0 });
		const firstRun = await prisma.providerObservationRun.findFirstOrThrow({
			where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			include: { units: { orderBy: { ordinal: "asc" } } },
		});
		expect(firstRun.units[0]).toMatchObject({ state: "pending", cursor: 2_000 });
		const parentStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const refreshedAt = new Date("2026-09-07T12:00:30.000Z");
		await prisma.jellyfinCache.updateMany({
			where: { instanceId: "jellyfin-1" },
			data: { title: "Show (refreshed)", watchCount: 2, lastWatchedAt: refreshedAt },
		});
		const refreshedRows = await prisma.jellyfinCache.findMany({
			where: { instanceId: "jellyfin-1" },
		});
		const refreshedMetadata = JSON.parse(parentStatus.generationMetadata!) as Record<
			string,
			unknown
		> & {
			contentFingerprint: string;
			coverageReceipt: { observedAt: string };
		};
		refreshedMetadata.contentFingerprint = fingerprintJellyfinLibraryRows(
			refreshedRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
		);
		refreshedMetadata.coverageReceipt.observedAt = refreshedAt.toISOString();
		await prisma.cacheRefreshStatus.update({
			where: { id: parentStatus.id },
			data: {
				generationId: "parent-refreshed",
				generationMetadata: encodeJellyfinLibraryGenerationMetadata(refreshedMetadata),
				lastRefreshedAt: refreshedAt,
				lastAttemptAt: refreshedAt,
			},
		});

		const second = await runner({ ...context, now: new Date("2026-09-07T12:01:00.000Z") });
		const secondRuns = await prisma.providerObservationRun.findMany({
			where: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			include: { units: { orderBy: { ordinal: "asc" } } },
		});
		expect(second).toMatchObject({ state: "running", completedUnits: 1, completedWork: 1 });
		expect(secondRuns).toHaveLength(1);
		expect(secondRuns[0]?.id).toBe(firstRun.id);
		expect(secondRuns[0]?.units[0]).toMatchObject({ state: "complete", cursor: 2_001 });
		expect(secondRuns[0]?.units.map((unit) => unit.scopePayload)).toEqual(
			firstRun.units.map((unit) => unit.scopePayload),
		);
		expect(pageCalls).toEqual([0, 2_000]);
	});

	it("reuses a validated V2 page plan without rediscovering scopes", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: {
				state: "pending",
				completedAt: null,
				cursor: 0,
				expectedRawCount: null,
				observedRawCount: 0,
				nextAttemptAt: null,
				claimToken: null,
			},
		});
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
		await prisma.providerObservationRun.update({
			where: { id: seed.run.id },
			data: { completedUnits: 0, completedWork: 0, state: "running", completedAt: null },
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
			data: {
				lastAttemptAt: new Date("2026-09-07T11:59:00.000Z"),
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "provider-unavailable",
			},
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const pageCalls: number[] = [];
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => {
						throw new Error("scope discovery must not run for a validated V2 continuation");
					},
					getLibraries: async () => {
						throw new Error("scope discovery must not run for a validated V2 continuation");
					},
					getEpisodeItemsPageWithCoverage: async (
						_userId: string,
						_libraryId: string,
						cursor: number,
					) => {
						pageCalls.push(cursor);
						return {
							startIndex: cursor,
							totalRecordCount: 1,
							items: [
								{
									type: "Episode" as const,
									id: "episode-1",
									seriesId: "series-1",
									name: "Episode",
									seasonNumber: 1,
									episodeNumber: 1,
									played: true,
									playCount: 1,
									lastPlayedDate: null,
								},
							],
						};
					},
				}) as never,
		});

		const result = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date("2026-09-07T12:00:00.000Z"),
		});
		expect(result).toMatchObject({ state: "running", completedUnits: 1, completedWork: 1 });
		expect(pageCalls).toEqual([0]);
	});

	it("preserves completed V2 staging while a compatible parent attempt is unavailable", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
			data: {
				lastAttemptAt: new Date("2026-09-07T11:59:00.000Z"),
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "provider-unavailable",
			},
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const beforeStages = await prisma.jellyfinEpisodeObservationStage.findMany({
			where: { runId: seed.run.id },
			orderBy: { id: "asc" },
		});
		const beforeEpisodeCache = await prisma.jellyfinEpisodeCache.findMany({
			where: { instanceId: "jellyfin-1" },
			orderBy: { id: "asc" },
		});
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => {
						throw new Error("fresh discovery must wait for parent recovery");
					},
					getLibraries: async () => {
						throw new Error("fresh discovery must wait for parent recovery");
					},
				}) as never,
		});
		const result = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date("2026-09-07T12:00:00.000Z"),
		});
		expect(result).toMatchObject({ state: "running", completedUnits: 2, completedWork: 1 });
		expect(result).toHaveProperty("retryableDependencyFailure", true);
		expect(
			await prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: seed.run.id },
				orderBy: { id: "asc" },
			}),
		).toEqual(beforeStages);
		expect(
			await prisma.jellyfinEpisodeCache.findMany({
				where: { instanceId: "jellyfin-1" },
				orderBy: { id: "asc" },
			}),
		).toEqual(beforeEpisodeCache);
	});

	it.each([
		"new-run",
		"failed-run",
		"legacy-run",
		"expired-parent",
		"changed-rows",
		"changed-count",
		"changed-identity",
		"changed-parent-key",
		"wrong-error",
		"in-progress",
		"future-attempt",
		"old-attempt",
	])("rejects last-good parent continuation for %s", async (scenario) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		if (scenario !== "legacy-run") await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
			data: {
				lastAttemptAt: new Date("2026-09-07T11:59:00.000Z"),
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "provider-unavailable",
			},
		});
		if (scenario === "new-run")
			await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
		if (scenario === "failed-run")
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { state: "failed" },
			});
		if (scenario === "changed-parent-key")
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { parentGenerationId: jellyfinEpisodeParentGenerationKey("c".repeat(64)) },
			});
		if (scenario === "changed-rows")
			await prisma.jellyfinCache.updateMany({
				where: { instanceId: "jellyfin-1" },
				data: { title: "Changed after receipt" },
			});
		if (scenario === "changed-identity")
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { identityGeneration: 2 },
			});
		if (
			["changed-count", "wrong-error", "in-progress", "future-attempt", "old-attempt"].includes(
				scenario,
			)
		)
			await prisma.cacheRefreshStatus.update({
				where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
				data: {
					...(scenario === "changed-count" ? { itemCount: 2 } : {}),
					...(scenario === "wrong-error" ? { lastAttemptErrorMessage: "coverage-incomplete" } : {}),
					...(scenario === "in-progress"
						? { lastAttemptResult: "in_progress:another-attempt" }
						: {}),
					...(scenario === "future-attempt"
						? { lastAttemptAt: new Date("2026-09-08T00:00:00Z") }
						: {}),
					...(scenario === "old-attempt"
						? { lastAttemptAt: new Date("2026-09-06T00:00:00Z") }
						: {}),
				},
			});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		const read = vi.fn(async () => {
			throw new Error("provider must not be read");
		});
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({ getUsers: read, getLibraries: read, getEpisodeItemsPageWithCoverage: read }) as never,
		});
		const before = await prisma.jellyfinEpisodeCache.findMany({
			where: { instanceId: "jellyfin-1" },
			orderBy: { id: "asc" },
		});
		const result = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date(
				scenario === "expired-parent" ? "2026-09-08T12:00:00Z" : "2026-09-07T12:00:00Z",
			),
		});
		expect(result.state).toBe("failed");
		expect(read).not.toHaveBeenCalled();
		expect(
			await prisma.jellyfinEpisodeCache.findMany({
				where: { instanceId: "jellyfin-1" },
				orderBy: { id: "asc" },
			}),
		).toEqual(before);
		if (scenario === "new-run") expect(await prisma.providerObservationRun.count()).toBe(0);
	});

	it.each(["discovery-timeout", "parent-failure-during-discovery"])(
		"preserves completed stage after %s and publishes only after recovery",
		async (failure) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const instance = await prisma.serviceInstance.findUniqueOrThrow({
				where: { id: "jellyfin-1" },
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			const libraries = vi
				.fn()
				.mockImplementationOnce(async () => {
					if (failure === "discovery-timeout") throw new Error("synthetic Views timeout");
					await prisma.cacheRefreshStatus.update({
						where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
						data: {
							lastAttemptAt: new Date("2026-09-07T11:59:00Z"),
							lastAttemptResult: "error",
							lastAttemptErrorMessage: "provider-unavailable",
						},
					});
					return [{ id: "library-1" }];
				})
				.mockResolvedValue([{ id: "library-1" }]);
			const runner = createJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: async () => [{ id: "user-1", name: "Fresh Name" }],
						getLibraries: libraries,
					}) as never,
			});
			const context = {
				prisma,
				encryptor: { decrypt: () => "plaintext" },
				instance,
				log: { error: () => undefined } as never,
				now: new Date("2026-09-07T12:00:00Z"),
			};
			const before = await finalizerState(prisma, seed.run.id);
			expect(await runner(context)).toMatchObject({
				state: "running",
				completedUnits: 2,
				retryableDependencyFailure: true,
			});
			const after = await finalizerState(prisma, seed.run.id);
			expect(after.stages).toEqual(before.stages);
			expect(after.rows).toEqual(before.rows);
			if (failure === "parent-failure-during-discovery") {
				const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
				});
				await prisma.cacheRefreshStatus.update({
					where: { id: parent.id },
					data: {
						lastAttemptAt: parent.lastRefreshedAt,
						lastAttemptResult: "success",
						lastAttemptErrorMessage: null,
					},
				});
			}
			expect(await runner({ ...context, now: new Date("2026-09-07T12:01:00Z") })).toMatchObject({
				state: "complete",
				publishedItemCount: 1,
			});
			expect(libraries).toHaveBeenCalledTimes(2);
		},
	);

	it.each([false, true])(
		"resumes immutable V3 staged progress with overlap=%s and completes the next refresh",
		async (overlap) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await bindV3Fixture(prisma, seed.run.id);
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			await prisma.cacheRefreshStatus.update({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
				data: { lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111" },
			});
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id, phase: "verify" },
				data: { state: "pending", completedAt: null, expectedRawCount: 2 },
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { completedUnits: 1 },
			});
			const before = await finalizerState(prisma, seed.run.id);
			const originalRow = await prisma.jellyfinCache.findFirstOrThrow({
				where: { instanceId: instance.id },
			});
			await prisma.jellyfinCache.create({
				data: { ...originalRow, id: "added-series-row", jellyfinId: "added-series", tmdbId: 43 },
			});
			await rewriteAuthoritativeParent(prisma);
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			const items = ["series-1", "added-series"].map((seriesId, index) => ({
				type: "Episode" as const,
				id: `episode-${index + 1}`,
				seriesId,
				name: "Episode",
				seasonNumber: 1,
				episodeNumber: 1,
				played: true,
				playCount: 1,
				lastPlayedDate: null,
			}));
			const page = vi.fn(async (_user: string, _library: string, cursor: number) => ({
				startIndex: cursor,
				totalRecordCount: overlap ? (cursor === 0 ? 2 : 3) : 2,
				items: overlap ? (cursor === 0 ? [items[0]!] : items) : items.slice(cursor),
			}));
			const users = vi.fn(async () => [{ id: "user-1", name: "Current User" }]);
			const runner = createJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: users,
						getLibraries: async () => [{ id: "library-1" }],
						getEpisodeItemsPageWithCoverage: page,
					}) as never,
			});
			const context = {
				prisma,
				instance,
				encryptor: { decrypt: () => "plaintext" },
				log: { warn: () => undefined, error: () => undefined } as never,
				now: new Date("2026-09-07T12:00:00Z"),
			};
			expect(await runner(context)).toMatchObject({
				state: "running",
				progressed: true,
				completedUnits: 2,
			});
			expect(page.mock.calls[0]?.[2]).toBe(1);
			expect(users).not.toHaveBeenCalled();
			const resumed = await finalizerState(prisma, seed.run.id);
			expect(resumed.run.parentGenerationId).toBe(before.run.parentGenerationId);
			expect(resumed.run.targetDigest).toBe(before.run.targetDigest);
			for (const original of before.stages) expect(resumed.stages).toContainEqual(original);
			expect(await runner(context)).toMatchObject({ state: "complete", publishedItemCount: 1 });
			const first = await finalizerState(prisma, seed.run.id);
			expect(JSON.parse(first.status.generationMetadata!)).toMatchObject({ version: 3 });
			expect(first.rows.map((row) => row.showTmdbId)).toEqual([42]);
			for (let index = 0; index < (overlap ? 5 : 3); index++)
				await runner({
					...context,
					now: new Date(Date.parse("2026-09-07T12:01:00Z") + index * 11_000),
				});
			const second = await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			});
			expect(second.generationId).not.toBe(first.status.generationId);
			expect(second.itemCount).toBe(2);
			expect(second.lastAttemptResult).toBe("success");
			const decoded = decodeJellyfinEpisodeGenerationMetadata(second.generationMetadata);
			expect(decoded.ok).toBe(true);
			if (!decoded.ok) throw new Error("expected usable positive metadata");
			for (const unit of decoded.metadata.coverageReceipt.units) {
				expect(unit).toMatchObject({
					rawObserved: overlap ? 3 : 2,
					sourceBindings: 2,
					canonicalEntities: 2,
				});
				expect(unit.acceptedSkips).toEqual(
					overlap ? [{ reason: "duplicate-source-observation", count: 1 }] : [],
				);
			}
			const receiptEvaluation = evaluateProviderCoverageReceipt(decoded.metadata.coverageReceipt);
			const readInput = {
				prisma,
				userId: "user-1",
				instanceId: instance.id,
				cacheType: "jellyfin_episode" as const,
				now: new Date("2026-09-07T12:02:00Z"),
			};
			const display = await readOwnedJellyfinObservation({ ...readInput, mode: "display" });
			if (!display) throw new Error("expected display observation");
			if (overlap) {
				expect(receiptEvaluation).toMatchObject({ valid: true, evidence: "positive-only" });
				const inventory = evaluateProviderDomainCoverageMap(decoded.metadata.coverageReceipt).get(
					"episode-inventory",
				);
				expect(inventory?.reasonCodes).toEqual([
					"positive-only",
					"accepted-skips",
					"coverage-incomplete",
				]);
				expect(inventory).toMatchObject({
					availability: "current",
					evidence: "positive-only",
					valueSemantics: "lower-bound",
				});
				expect(display).toMatchObject({ available: true, mutationAvailable: false });
				expect(display.rows).toHaveLength(2);
				expect(
					await readOwnedJellyfinObservation({ ...readInput, mode: "mutation" }),
				).toMatchObject({ available: false, mutationAvailable: false });
				expect(JSON.parse(second.generationMetadata!)).toMatchObject({
					version: 3,
					publicationLevel: "positive-only",
					completeness: "partial",
				});
			} else {
				expect(receiptEvaluation).toMatchObject({
					valid: true,
					complete: true,
					evidence: "complete",
				});
				expect(decoded.metadata).toMatchObject({
					version: 2,
					publicationLevel: "authoritative",
					completeness: "complete",
				});
				expect(decoded.metadata.coverageReceipt).toMatchObject({
					version: 1,
					evidence: "complete",
					publishedCanonicalEntities: 2,
				});
				expect(display).toMatchObject({
					available: true,
					mutationAvailable: false,
					providerStatus: { availability: "current" },
				});
				expect(display.rows).toHaveLength(2);
				const mutation = await readOwnedJellyfinObservation({ ...readInput, mode: "mutation" });
				// The runner settles this publication after the attempt start time;
				// mutation authority additionally requires those timestamps to match.
				expect(mutation).toMatchObject({
					available: false,
					mutationAvailable: false,
					providerStatus: { availability: "current" },
				});
			}
		},
	);

	it.each([
		["due", new Date("2026-09-07T05:29:00.000Z")],
		["due-fails", new Date("2026-09-07T05:29:00.000Z")],
		["future", new Date("2026-09-07T05:31:00.000Z")],
		["future-joined", new Date("2026-09-07T05:31:00.000Z")],
	] as const)(
		"keeps a retryable failed V3 run on its persisted retry path: %s",
		async (mode, retryAt) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV3Fixture(prisma, seed.run.id);
			const instance = await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const failedUnit = await prisma.providerObservationUnit.findFirstOrThrow({
				where: { runId: seed.run.id, phase: "collect" },
			});
			await prisma.providerObservationUnit.update({
				where: { id: failedUnit.id },
				data: {
					state: "failed",
					cursor: 1,
					expectedRawCount: 2,
					observedRawCount: 1,
					attemptCount: 2,
					nextAttemptAt: retryAt,
					claimToken: null,
					lastReasonCode: "provider-unavailable",
				},
			});
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id, id: { not: failedUnit.id } },
				data: { state: "pending", claimToken: null, nextAttemptAt: null },
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: {
					state: "failed",
					completedUnits: 0,
					completedWork: 0,
					nextAttemptAt: retryAt,
					lastReasonCode: "provider-unavailable",
				},
			});
			await prisma.cacheRefreshStatus.update({
				where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
				data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
			});
			if (mode === "future-joined") {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
					},
					data: {
						lastAttemptAt: new Date("2026-09-07T05:29:00.000Z"),
						lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111",
						lastAttemptErrorMessage: null,
					},
				});
			}
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			const page = vi.fn(async (_user: string, _library: string, cursor: number) => {
				if (mode === "due-fails") throw new Error("temporary provider outage");
				return {
					startIndex: cursor,
					totalRecordCount: 2,
					items: [
						{
							type: "Episode" as const,
							id: "episode-2",
							seriesId: "series-1",
							name: "Episode 2",
							seasonNumber: 1,
							episodeNumber: 2,
							played: true,
							playCount: 1,
							lastPlayedDate: null,
						},
					],
				};
			});
			const runner = createJellyfinEpisodeWorkItemRunner({
				createClient: () =>
					({
						getUsers: async () => [{ id: "user-1", name: "Current User" }],
						getLibraries: async () => [{ id: "library-1" }],
						getEpisodeItemsPageWithCoverage: page,
					}) as never,
			});
			const result = await runner({
				prisma,
				encryptor: { decrypt: () => "plaintext" },
				instance,
				log: { warn: () => undefined, error: () => undefined } as never,
				automaticRenewal: "provider-unavailable-cooldown",
				resumeFailed: true,
				now: new Date("2026-09-07T05:30:00.000Z"),
			});
			expect(result.renewalDeferred).toBeUndefined();
			if (mode === "due") {
				expect(result).toMatchObject({ state: "running", progressed: true });
				expect(page).toHaveBeenCalledOnce();
				expect(page.mock.calls[0]?.[2]).toBe(1);
			} else if (mode === "due-fails") {
				expect(result).toMatchObject({ state: "failed", progressed: false });
				expect(page).toHaveBeenCalledOnce();
				expect(
					await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: seed.run.id } }),
				).toMatchObject({ state: "failed", nextAttemptAt: expect.any(Date) });
				expect(
					await prisma.cacheRefreshStatus.findUniqueOrThrow({
						where: {
							instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
						},
					}),
				).toMatchObject({
					lastAttemptResult: "error",
					lastAttemptErrorMessage: "collection-deferred",
				});
			} else {
				expect(result).toMatchObject({ state: "failed", progressed: false });
				expect(page).not.toHaveBeenCalled();
				expect(
					await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: seed.run.id } }),
				).toMatchObject({ state: "failed", nextAttemptAt: retryAt });
				expect(
					await prisma.providerObservationUnit.findUniqueOrThrow({ where: { id: failedUnit.id } }),
				).toMatchObject({ state: "failed", attemptCount: 2, nextAttemptAt: retryAt });
				expect(
					await prisma.cacheRefreshStatus.findUniqueOrThrow({
						where: {
							instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
						},
					}),
				).toMatchObject({
					lastAttemptResult: "error",
					lastAttemptErrorMessage: "collection-deferred",
				});
			}
			expect(
				await prisma.jellyfinEpisodeCache.findMany({ where: { instanceId: instance.id } }),
			).toEqual([expect.objectContaining({ jellyfinId: "old" })]);
		},
	);

	it.each([
		["eligible", new Date("2026-09-07T05:30:00.000Z")],
		["legacy-startup", new Date("2026-09-07T05:29:59.999Z")],
		["deferred", new Date("2026-09-07T05:29:59.999Z")],
		["invalid-reason", new Date("2026-09-07T05:30:00.000Z")],
		["mixed-reasons", new Date("2026-09-07T05:30:00.000Z")],
	])("runs an exhausted V3 outage through the real caller path: %s", async (mode, now) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		if (mode !== "legacy-startup") await bindV3Fixture(prisma, seed.run.id);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const runBefore = await prisma.providerObservationRun.findUniqueOrThrow({
			where: { id: seed.run.id },
			include: { units: { orderBy: { ordinal: "asc" } } },
		});
		const failedUnit = runBefore.units.find((unit) => unit.phase === "collect");
		if (!failedUnit) throw new Error("V3 fixture collect unit is missing");
		await prisma.providerObservationUnit.update({
			where: { id: failedUnit.id },
			data: {
				state: "failed",
				cursor: 1,
				expectedRawCount: 2,
				observedRawCount: 1,
				attemptCount: 4,
				nextAttemptAt: null,
				claimToken: null,
				lastReasonCode: "provider-unavailable",
			},
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id, id: { not: failedUnit.id } },
			data: { state: "pending", claimToken: null, nextAttemptAt: null },
		});
		await prisma.providerObservationRun.update({
			where: { id: seed.run.id },
			data: {
				state: "failed",
				completedUnits: 0,
				completedWork: 0,
				nextAttemptAt: null,
				lastReasonCode: "provider-unavailable",
			},
		});
		if (mode === "invalid-reason") {
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { lastReasonCode: "coverage-incomplete" },
			});
			await prisma.providerObservationUnit.update({
				where: { id: failedUnit.id },
				data: { lastReasonCode: "coverage-incomplete" },
			});
		}
		if (mode === "mixed-reasons") {
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id, id: { not: failedUnit.id } },
				data: { state: "failed", attemptCount: 4, lastReasonCode: "coverage-incomplete" },
			});
		}
		const old = new Date("2026-09-07T05:00:00.000Z");
		await prisma.$executeRaw`UPDATE "provider_observation_runs" SET "updatedAt" = ${old} WHERE "id" = ${seed.run.id}`;
		await prisma.$executeRaw`UPDATE "provider_observation_units" SET "updatedAt" = ${old} WHERE "runId" = ${seed.run.id}`;
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			data: {
				lastAttemptAt: old,
				lastAttemptResult: "success",
				lastAttemptErrorMessage: null,
			},
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const before = await finalizerState(prisma, seed.run.id);
		const page = vi.fn(async (_user: string, _library: string, cursor: number, limit: number) => ({
			startIndex: cursor,
			totalRecordCount: 2,
			items: [
				...(cursor === 0 && limit === 2_000
					? [
							{
								type: "Episode" as const,
								id: "episode-1",
								seriesId: "series-1",
								name: "Episode 1",
								seasonNumber: 1,
								episodeNumber: 1,
								played: true,
								playCount: 1,
								lastPlayedDate: null,
							},
						]
					: []),
				{
					type: "Episode" as const,
					id: "episode-2",
					seriesId: "series-1",
					name: "Episode 2",
					seasonNumber: 1,
					episodeNumber: 2,
					played: true,
					playCount: 1,
					lastPlayedDate: null,
				},
			],
		}));
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => [{ id: "user-1", name: "Current User" }],
					getLibraries: async () => [{ id: "library-1" }],
					getEpisodeItemsPageWithCoverage: page,
				}) as never,
		});
		const result = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { warn: () => undefined, error: () => undefined } as never,
			automaticRenewal: "provider-unavailable-cooldown",
			resumeFailed: true,
			now,
		});
		if (mode !== "eligible" && mode !== "legacy-startup") {
			expect(result).toMatchObject({
				state: "failed",
				renewalDeferred: true,
				progressed: false,
			});
			expect(result.renewalDeadline).toEqual(
				mode === "deferred" ? new Date("2026-09-07T05:30:00.000Z") : undefined,
			);
			expect(page).not.toHaveBeenCalled();
			const after = await finalizerState(prisma, seed.run.id);
			expect(after.rows).toEqual(before.rows);
			expect(after.stages).toEqual(before.stages);
			expect(after.run).toEqual(before.run);
			expect(after.status).toMatchObject({
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "collection-deferred",
			});
		} else {
			expect(result).toMatchObject({ state: "running", progressed: true });
			expect(page).toHaveBeenCalledOnce();
			if (mode === "legacy-startup") {
				expect(page.mock.calls[0]?.[2]).toBe(0);
				expect((await finalizerState(prisma, seed.run.id)).rows).toEqual(before.rows);
				return;
			}
			expect(page.mock.calls[0]?.[2]).toBe(1);
			expect(
				await prisma.providerObservationUnit.findUnique({ where: { id: failedUnit.id } }),
			).toMatchObject({ state: "complete", cursor: 2, attemptCount: 0 });
		}
	});

	it("keeps normal periodic creation available when no saved failed run exists", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await prisma.providerObservationRun.delete({ where: { id: seed.run.id } });
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
		});
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const page = vi.fn(async () => ({
			startIndex: 0,
			totalRecordCount: 1,
			items: [
				{
					type: "Episode" as const,
					id: "episode-fresh",
					seriesId: "series-1",
					name: "Fresh Episode",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					playCount: 1,
					lastPlayedDate: null,
				},
			],
		}));
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => [{ id: "user-1", name: "Current User" }],
					getLibraries: async () => [{ id: "library-1" }],
					getEpisodeItemsPageWithCoverage: page,
				}) as never,
		});
		const result = await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { warn: () => undefined, error: () => undefined } as never,
			automaticRenewal: "provider-unavailable-cooldown",
			now: new Date("2026-09-07T12:00:00.000Z"),
		});
		expect(result).toMatchObject({ state: "running", progressed: true });
		expect(page).toHaveBeenCalledOnce();
		expect(await prisma.providerObservationRun.count()).toBe(1);
	});

	it("settles an inherited V2 attempt after an added series and admits a fresh plan without restart", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		const instance = await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const marker = "in_progress:11111111-1111-4111-8111-111111111111";
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: marker },
		});
		const originalRow = await prisma.jellyfinCache.findFirstOrThrow({
			where: { instanceId: instance.id },
		});
		await prisma.jellyfinCache.create({
			data: { ...originalRow, id: "added-series-row", jellyfinId: "added-series", tmdbId: 43 },
		});
		await rewriteAuthoritativeParent(prisma);
		const before = await finalizerState(prisma, seed.run.id);
		expect(before.stages).toHaveLength(2);
		identityModuleMocks.readProviderIdentity.mockResolvedValue({
			service: "JELLYFIN",
			identityKind: "jellyfin-server-id",
			rawIdentity: "verified-provider",
			confirmationDigest: "a".repeat(64),
			fingerprint: "a".repeat(12),
		});
		const users = vi.fn(async () => [{ id: "user-1", name: "Current User" }]);
		const libraries = vi.fn(async () => [{ id: "library-1" }]);
		const page = vi.fn(async () => ({ startIndex: 0, totalRecordCount: 0, items: [] }));
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: users,
					getLibraries: libraries,
					getEpisodeItemsPageWithCoverage: page,
				}) as never,
		});
		const context = {
			prisma,
			instance,
			encryptor: { decrypt: () => "plaintext" },
			log: { warn: () => undefined, error: () => undefined } as never,
			now: new Date("2026-09-07T12:00:00Z"),
		};

		expect(await runner(context)).toMatchObject({ state: "failed", replanRequired: true });
		const after = await finalizerState(prisma, seed.run.id);
		expect(after.rows).toEqual(before.rows);
		expect(after.stages).toHaveLength(0);
		expect(after.run).toMatchObject({ state: "invalidated", activeSlotKey: null });
		expect(after.status).toMatchObject({
			lastAttemptResult: "error",
			lastAttemptErrorMessage: "coverage-incomplete",
			generationId: before.status?.generationId,
			generationMetadata: before.status?.generationMetadata,
		});
		expect(users).not.toHaveBeenCalled();
		expect(page).not.toHaveBeenCalled();

		expect(await runner({ ...context, now: new Date("2026-09-07T12:00:30Z") })).toMatchObject({
			state: "running",
			completedUnits: 1,
			progressed: true,
		});
		const replacement = await prisma.providerObservationRun.findFirstOrThrow({
			where: { instanceId: instance.id, activeSlotKey: { not: null } },
		});
		expect(replacement.id).not.toBe(seed.run.id);
		expect(users).toHaveBeenCalledOnce();
		expect(libraries).toHaveBeenCalledOnce();
		expect(page).toHaveBeenCalledOnce();
		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(before.rows);
	});

	it.each(["ordinary", "same run", "replacement", "incomplete"] as const)(
		"checks the %s run before publishing a completed V2 plan",
		async (mode) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			await prisma.serviceInstance.update({
				where: { id: "jellyfin-1" },
				data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
			});
			const instance = await prisma.serviceInstance.findUniqueOrThrow({
				where: { id: "jellyfin-1" },
			});
			identityModuleMocks.readProviderIdentity.mockResolvedValue({
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			});
			if (mode === "incomplete") {
				await prisma.providerObservationRun.update({
					where: { id: seed.run.id },
					data: { completedUnits: 1 },
				});
			}
			const before = await finalizerState(prisma, seed.run.id);
			const users = vi.fn(async () => [{ id: "user-1", name: "Fresh User Name" }]);
			const libraries = vi.fn(async () => [{ id: "library-1" }]);
			const createClient = vi.fn(() => ({ getUsers: users, getLibraries: libraries }) as never);
			const runner = createJellyfinEpisodeWorkItemRunner({ createClient });
			const result = await runner({
				prisma,
				encryptor: { decrypt: () => "plaintext" },
				instance,
				log: { error: () => undefined } as never,
				now: new Date("2026-09-07T12:00:00.000Z"),
				expectedCompletedRunId:
					mode === "ordinary" ? undefined : mode === "replacement" ? "old-run" : seed.run.id,
			});
			if (mode === "replacement" || mode === "incomplete") {
				expect(result).toMatchObject({ superseded: true, progressed: false });
				expect(createClient).not.toHaveBeenCalled();
				expect(await finalizerState(prisma, seed.run.id)).toEqual(before);
				return;
			}
			expect(result).toMatchObject({ state: "complete", completedUnits: 2, publishedItemCount: 1 });
			expect(users).toHaveBeenCalledOnce();
			expect(libraries).toHaveBeenCalledOnce();
		},
	);

	it("does not invalidate completed staged work when a newer outer attempt supersedes runner finalization", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		const parent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		await prisma.cacheRefreshStatus.update({
			where: { id: parent.id },
			data: { generationMetadata: lowerBoundMappingParentMetadata(parent.generationMetadata!) },
		});
		const currentParent = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const currentParentRows = await prisma.jellyfinCache.findMany({
			where: { instanceId: "jellyfin-1" },
		});
		const currentParentDependency = fingerprintJellyfinEpisodeParentDependency(
			"jellyfin-1",
			currentParent.generationMetadata,
			currentParentRows.map((row) => ({
				...row,
				mediaType: row.mediaType as "movie" | "series",
			})),
		);
		expect(currentParentDependency).toMatch(/^[a-f0-9]{64}$/);
		await prisma.providerObservationRun.update({
			where: { id: seed.run.id },
			data: {
				parentGenerationId: jellyfinEpisodeParentGenerationKey(currentParentDependency!),
				authorityKey: buildObservationAuthorityKey({
					provider: "jellyfin_episode",
					cacheType: "jellyfin_episode",
					instanceId: "jellyfin-1",
					parentGenerationId: jellyfinEpisodeParentGenerationKey(currentParentDependency!),
					targetDigest: seed.run.targetDigest,
					connectionGeneration: 1,
					identityGeneration: 1,
				}),
			},
		});
		await prisma.cacheRefreshStatus.update({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
			data: {
				lastAttemptAt: new Date("2026-09-07T12:00:00.000Z"),
				lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111",
				lastAttemptErrorMessage: null,
			},
		});
		await prisma.serviceInstance.update({
			where: { id: "jellyfin-1" },
			data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
		});
		const instance = await prisma.serviceInstance.findUniqueOrThrow({
			where: { id: "jellyfin-1" },
		});
		await bindV2Fixture(prisma, seed.run.id, seed.scopes);
		const before = await finalizerState(prisma, seed.run.id);
		const attemptA = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
			},
		});
		const markerB = "in_progress:22222222-2222-4222-8222-222222222222";
		let identityReads = 0;
		identityModuleMocks.readProviderIdentity.mockImplementation(async () => {
			identityReads += 1;
			if (identityReads === 4) {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin_episode",
						},
					},
					data: {
						lastAttemptAt: new Date("2026-09-07T12:00:01.000Z"),
						lastAttemptResult: markerB,
						lastAttemptErrorMessage: null,
					},
				});
			}
			return {
				service: "JELLYFIN" as const,
				identityKind: "jellyfin-server-id" as const,
				rawIdentity: "verified-provider",
				confirmationDigest: "a".repeat(64),
				fingerprint: "a".repeat(12),
			};
		});
		const runner = createJellyfinEpisodeWorkItemRunner({
			createClient: () =>
				({
					getUsers: async () => [{ id: "user-1", name: "Current User" }],
					getLibraries: async () => [{ id: "library-1" }],
				}) as never,
		});

		await runner({
			prisma,
			encryptor: { decrypt: () => "plaintext" },
			instance,
			log: { error: () => undefined } as never,
			now: new Date("2026-09-07T12:00:00.000Z"),
		});

		expect(identityReads).toBe(4);
		const after = await finalizerState(prisma, seed.run.id);
		expect(after.stages).toEqual(before.stages);
		expect(after.run).toMatchObject({
			id: seed.run.id,
			state: "running",
			activeSlotKey: expect.any(String),
			completedUnits: before.run.completedUnits,
			completedWork: before.run.completedWork,
		});
		expect(after.status.lastAttemptResult).toBe(markerB);
		expect(after.status.lastAttemptResult).not.toBe(attemptA.lastAttemptResult);
		expect(after.rows).toEqual(before.rows);
	});

	it("refuses a future-lease Jellyfin claim without a matching outer marker", async () => {
		const prisma = await database();
		const scope = { userId: "user-1", userName: "Current User", libraryId: "library-1" };
		const plan = buildJellyfinEpisodeScopePlan([scope]);
		const run = await createOrLoadObservationRun(prisma, {
			authority: {
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				instanceId: "jellyfin-1",
				parentGenerationId: "parent-1",
				targetDigest: plan.targetDigest,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
			units: plan.units,
		});
		const claim = await claimObservationUnit(prisma, {
			runId: run.id,
			now: new Date("2026-09-07T00:00:00.000Z"),
			claimToken: "inherited",
		});
		expect(claim).not.toBeNull();
		await prisma.jellyfinEpisodeObservationStage.create({
			data: {
				runId: run.id,
				unitId: claim!.unitId,
				userKeyDigest: hash(["jellyfin-user", scope.userId]),
				pass: "collect",
				jellyfinId: "episode-1",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 1,
				title: "Episode",
				played: true,
				playCount: 1,
				lastPlayedAt: null,
				userName: "",
			},
		});

		await expect(reconcileInterruptedProviderCacheRefreshAttempts(prisma)).rejects.toThrow(
			"unmatched inherited claim",
		);
		expect(await prisma.providerObservationRun.findUnique({ where: { id: run.id } })).toMatchObject(
			{
				id: run.id,
				targetDigest: plan.targetDigest,
				state: "running",
			},
		);
		expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
			1,
		);
		expect(
			await claimObservationUnit(prisma, {
				runId: run.id,
				now: new Date("2026-09-07T00:00:00.000Z"),
				claimToken: "resumed",
			}),
		).toBeNull();
	});

	it("atomically publishes cache and run, then reclaims stages after commit", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:01:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });

		expect(
			await prisma.jellyfinEpisodeCache.findMany({ where: { instanceId: "jellyfin-1" } }),
		).toEqual([
			expect.objectContaining({
				showTmdbId: 42,
				jellyfinId: "episode-1",
				watchedByUsers: '["Current User"]',
			}),
		]);
		expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
			2,
		);
		expect(await prisma.providerObservationRun.findUnique({ where: { id: run.id } })).toMatchObject(
			{
				state: "complete",
				activeSlotKey: null,
			},
		);
		expect(
			await prisma.cacheRefreshStatus.findUnique({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
			}),
		).toMatchObject({ lastResult: "success", itemCount: 1, lastAttemptResult: "success" });
		await cleanupPublishedJellyfinEpisodeArtifacts(prisma, "jellyfin-1", run.id);
		expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
			0,
		);
	});

	it("uses a caller-provided authority transaction for the final replacement", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);

		await expect(
			prisma.$transaction(async (tx) => {
				return await finalizeJellyfinEpisodeRun({
					prisma,
					transaction: tx,
					userId: "user-1",
					instance: { id: "jellyfin-1" },
					runId: run.id,
					scopes,
					attempt,
					now: new Date("2026-09-07T00:01:00.000Z"),
					testHooks: {
						beforePublish: (publicationTx) => {
							expect(publicationTx).toBe(tx);
						},
					},
				});
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
	});

	it("preserves the active run and staged rows when a newer exact outer attempt supersedes finalization", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await prisma.cacheRefreshStatus.update({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
			data: { lastAttemptResult: "in_progress:replacement" },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });

		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
			expect.objectContaining({ showTmdbId: 99, jellyfinId: "old" }),
		]);
		expect(await prisma.providerObservationRun.findUnique({ where: { id: run.id } })).toMatchObject(
			{
				state: "running",
				activeSlotKey: expect.any(String),
			},
		);
		expect(await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: run.id } })).toBe(
			2,
		);
	});

	it("invalidates a run with missing finalization authority and permits a replacement run", async () => {
		const prisma = await database();
		const { attempt, plan, run } = await completeFinalizerFixture(prisma);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				attempt,
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });

		await expectInvalidatedWithPublishedCachePreserved(prisma, run.id);
		const replacement = await createOrLoadObservationRun(prisma, {
			authority: {
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				instanceId: "jellyfin-1",
				parentGenerationId: "parent-1",
				targetDigest: plan.targetDigest,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
			units: plan.units,
		});
		expect(replacement.id).not.toBe(run.id);
		expect(replacement).toMatchObject({ state: "running", activeSlotKey: expect.any(String) });
	});

	it("rolls back rows, status, run, and stages when terminalization throws after publication", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const before = await finalizerState(prisma, run.id);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
				testHooks: {
					afterPublish: () => {
						throw new Error("injected Jellyfin terminalization failure");
					},
				},
			}),
		).rejects.toThrow("injected Jellyfin terminalization failure");

		expect(await finalizerState(prisma, run.id)).toEqual(before);
	});

	it("rolls back an exact status-attempt CAS loss without consuming staged work", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const before = await finalizerState(prisma, run.id);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
				testHooks: {
					beforePublish: async (tx) => {
						await tx.cacheRefreshStatus.update({
							where: {
								instanceId_cacheType: {
									instanceId: "jellyfin-1",
									cacheType: "jellyfin_episode",
								},
							},
							data: { lastAttemptResult: "in_progress:replacement" },
						});
					},
				},
			}),
		).rejects.toThrow("Jellyfin episode publication was superseded");

		expect(await finalizerState(prisma, run.id)).toEqual(before);
	});

	it.each([
		["item identity", { jellyfinId: "episode-replaced" }],
		["Played", { played: false }],
		["PlayCount", { playCount: 2 }],
		["LastPlayedDate", { lastPlayedAt: new Date("2026-09-07T00:00:01.000Z") }],
	])("invalidates changed %s facts between collect and verify", async (_field, drift) => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const verifyUnit = await prisma.providerObservationUnit.findFirstOrThrow({
			where: { runId: run.id, phase: "verify" },
		});
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId: run.id, unitId: verifyUnit.id },
			data: drift,
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });

		await expectInvalidatedWithPublishedCachePreserved(prisma, run.id);
	});

	it("does not invalidate another owner's run when finalization ownership is absent", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const before = await finalizerState(prisma, run.id);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "different-user",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });

		expect(await finalizerState(prisma, run.id)).toEqual(before);
	});

	it("merges distinct provider-series copies mapped to one TMDB episode coordinate", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await prisma.jellyfinCache.create({
			data: {
				instanceId: "jellyfin-1",
				tmdbId: 42,
				mediaType: "series",
				libraryId: "library-2",
				libraryName: "Second Library",
				title: "Second Show Copy",
				jellyfinId: "series-2",
				lastWatchedAt: null,
				watchCount: 0,
				watchedByUsers: "[]",
				onDeck: false,
				userRating: null,
				collections: "[]",
				addedAt: null,
				thumb: null,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
		});
		await rewriteAuthoritativeParent(prisma);
		await addStagePair(prisma, run.id, {
			jellyfinId: "episode-2",
			seriesId: "series-2",
			played: true,
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });

		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
			expect.objectContaining({ showTmdbId: 42, jellyfinId: "episode-1", watched: true }),
		]);
	});

	it("publishes known mapped episodes while retaining unrelated ambiguous mappings as unknown", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await prisma.jellyfinCache.create({
			data: {
				instanceId: "jellyfin-1",
				tmdbId: 44,
				mediaType: "series",
				libraryId: "library-2",
				libraryName: "Mapped Library",
				title: "Known Mapping",
				jellyfinId: "series-2",
				lastWatchedAt: null,
				watchCount: 0,
				watchedByUsers: "[]",
				onDeck: false,
				userRating: null,
				collections: "[]",
				addedAt: null,
				thumb: null,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
		});
		await prisma.jellyfinCache.create({
			data: {
				instanceId: "jellyfin-1",
				tmdbId: 43,
				mediaType: "series",
				libraryId: "library-2",
				libraryName: "Second Library",
				title: "Conflicting Mapping",
				jellyfinId: "series-1",
				lastWatchedAt: null,
				watchCount: 0,
				watchedByUsers: "[]",
				onDeck: false,
				userRating: null,
				collections: "[]",
				addedAt: null,
				thumb: null,
				connectionGeneration: 1,
				identityGeneration: 1,
			},
		});
		await rewriteAuthoritativeParent(prisma);
		await addStagePair(prisma, run.id, {
			jellyfinId: "episode-2",
			seriesId: "series-2",
			episodeNumber: 2,
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: run.id },
			data: { cursor: 2, expectedRawCount: 2, observedRawCount: 2 },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
			expect.objectContaining({ showTmdbId: 44, jellyfinId: "episode-2" }),
		]);
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		expect(decoded.ok).toBe(true);
		if (decoded.ok) {
			expect(decoded.metadata).toMatchObject({
				publicationLevel: "positive-only",
				completeness: "partial",
				coverageReceipt: {
					version: 2,
					evidence: "positive-only",
					domains: [
						expect.objectContaining({
							domain: "episode-inventory",
							valueSemantics: "lower-bound",
						}),
					],
				},
			});
			expect(decoded.metadata.coverageReceipt.units).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
					}),
				]),
			);
		}
	});

	it("publishes no false row for an unmapped provider series and records the accepted skip", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await prisma.jellyfinEpisodeObservationStage.updateMany({
			where: { runId: run.id },
			data: { seriesId: "unmapped-series" },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 0 });

		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([]);
		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: {
				instanceId_cacheType: {
					instanceId: "jellyfin-1",
					cacheType: "jellyfin_episode",
				},
			},
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		expect(decoded.ok).toBe(true);
		if (decoded.ok) {
			expect(decoded.metadata.coverageReceipt.units).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						sourceBindings: 0,
						canonicalEntities: 0,
						acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
					}),
				]),
			);
		}
	});

	it("accounts for mapped and unmapped rows in an overlapping V3 page", async () => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await addStagePair(prisma, seed.run.id, {
			jellyfinId: "episode-unmapped",
			seriesId: "unmapped-series",
			episodeNumber: 2,
		});
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: { cursor: 3, expectedRawCount: 3, observedRawCount: 3 },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: seed.attempt.attemptedAt,
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });

		const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" } },
		});
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		expect(decoded.ok).toBe(true);
		if (!decoded.ok) throw new Error("expected V3 episode metadata");
		for (const unit of decoded.metadata.coverageReceipt.units) {
			expect(unit).toMatchObject({ rawObserved: 3, sourceBindings: 1, canonicalEntities: 1 });
			expect(unit.acceptedSkips).toEqual([
				{ reason: "missing-supported-mapping", count: 1 },
				{ reason: "duplicate-source-observation", count: 1 },
			]);
		}
		const evaluation = evaluateProviderCoverageReceipt(decoded.metadata.coverageReceipt);
		expect(evaluation).toMatchObject({ valid: true, evidence: "positive-only" });
		expect(
			evaluateProviderDomainCoverageMap(decoded.metadata.coverageReceipt).get("episode-inventory"),
		).toMatchObject({ availability: "current", valueSemantics: "lower-bound" });
	});

	it("accepts a mixed-domain parent when inventory and mapping remain exact", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		const parentStatus = await prisma.cacheRefreshStatus.findUniqueOrThrow({
			where: { instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin" } },
		});
		const mixedMetadata = mixedDomainParentMetadata(parentStatus.generationMetadata!);
		const decodedParent = decodeJellyfinLibraryGenerationMetadata(mixedMetadata);
		expect(decodedParent.ok).toBe(true);
		if (decodedParent.ok) {
			expect(hasAuthoritativeJellyfinLibraryReceipt(decodedParent.metadata.coverageReceipt)).toBe(
				true,
			);
		}
		await prisma.cacheRefreshStatus.update({
			where: { id: parentStatus.id },
			data: {
				generationMetadata: mixedMetadata,
			},
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });
	});

	it("publishes an exact empty episode inventory and evicts only stale episode rows", async () => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await prisma.jellyfinCache.deleteMany({ where: { instanceId: "jellyfin-1" } });
		await rewriteAuthoritativeParent(prisma);
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: run.id } });
		await prisma.providerObservationUnit.updateMany({
			where: { runId: run.id },
			data: { cursor: 0, expectedRawCount: 0, observedRawCount: 0 },
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 0 });

		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([]);
		expect(
			await prisma.cacheRefreshStatus.findUniqueOrThrow({
				where: {
					instanceId_cacheType: {
						instanceId: "jellyfin-1",
						cacheType: "jellyfin_episode",
					},
				},
			}),
		).toMatchObject({ lastResult: "success", itemCount: 0 });
	});

	it("merges current multi-user overlap with deterministic attribution and latest time", async () => {
		const prisma = await database();
		const base = await completeFinalizerFixture(prisma);
		const scopes = [
			{ userId: "provider-user-a", userName: "Alice", libraryId: "library-1" },
			{ userId: "provider-user-b", userName: "Bob", libraryId: "library-1" },
		];
		const { run } = await replaceRunWithScopes(prisma, base.attempt, scopes, {
			"provider-user-a:library-1": [
				{
					jellyfinId: "episode-1",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					lastPlayedAt: new Date("2026-09-06T10:00:00.000Z"),
				},
			],
			"provider-user-b:library-1": [
				{
					jellyfinId: "episode-1",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					lastPlayedAt: new Date("2026-09-07T00:00:00.000Z"),
				},
			],
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: base.attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: true, itemCount: 1 });

		expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
			expect.objectContaining({
				watched: true,
				watchedByUsers: '["Alice","Bob"]',
				lastWatchedAt: new Date("2026-09-07T00:00:00.000Z"),
			}),
		]);
	});

	it("invalidates one provider item identity that changes coordinate across users", async () => {
		const prisma = await database();
		const base = await completeFinalizerFixture(prisma);
		const scopes = [
			{ userId: "provider-user-a", userName: "Alice", libraryId: "library-1" },
			{ userId: "provider-user-b", userName: "Bob", libraryId: "library-1" },
		];
		const { run } = await replaceRunWithScopes(prisma, base.attempt, scopes, {
			"provider-user-a:library-1": [
				{
					jellyfinId: "episode-1",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 1,
					played: true,
					lastPlayedAt: null,
				},
			],
			"provider-user-b:library-1": [
				{
					jellyfinId: "episode-1",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: 2,
					played: true,
					lastPlayedAt: null,
				},
			],
		});

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt: base.attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });
		await expectInvalidatedWithPublishedCachePreserved(prisma, run.id);
	});

	it.each([
		[
			"an incomplete unit",
			async (prisma: Awaited<ReturnType<typeof database>>, runId: string) => {
				const unit = await prisma.providerObservationUnit.findFirstOrThrow({ where: { runId } });
				await prisma.providerObservationUnit.update({
					where: { id: unit.id },
					data: { state: "pending", completedAt: null },
				});
			},
		],
		[
			"a changed service generation",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { connectionGeneration: 2 },
				});
			},
		],
		[
			"a changed unit scope digest",
			async (prisma: Awaited<ReturnType<typeof database>>, runId: string) => {
				const unit = await prisma.providerObservationUnit.findFirstOrThrow({ where: { runId } });
				await prisma.providerObservationUnit.update({
					where: { id: unit.id },
					data: { scopeDigest: "0".repeat(64) },
				});
			},
		],
		[
			"invalid parent metadata",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: { generationMetadata: "{}" },
				});
			},
		],
		[
			"a parent item-count mismatch",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: { itemCount: 2 },
				});
			},
		],
		[
			"parent row fingerprint drift",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.jellyfinCache.updateMany({
					where: { instanceId: "jellyfin-1" },
					data: { title: "Drifted title" },
				});
			},
		],
		[
			"a failed latest parent attempt",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: {
						lastAttemptAt: new Date("2026-09-07T00:01:00.000Z"),
						lastAttemptResult: "error",
					},
				});
			},
		],
		[
			"a running latest parent attempt",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: {
						lastAttemptAt: new Date("2026-09-07T00:01:00.000Z"),
						lastAttemptResult: "in_progress:parent-replacement",
					},
				});
			},
		],
		[
			"a stale parent publication",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: {
						lastRefreshedAt: new Date("2026-09-01T00:00:00.000Z"),
						lastAttemptAt: new Date("2026-09-01T00:00:00.000Z"),
					},
				});
			},
		],
		[
			"a changed parent generation",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				await prisma.cacheRefreshStatus.update({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
					data: { generationId: "parent-replacement" },
				});
			},
		],
		[
			"a positive-only parent without exact mapping authority",
			async (prisma: Awaited<ReturnType<typeof database>>) => {
				const status = await prisma.cacheRefreshStatus.findUniqueOrThrow({
					where: {
						instanceId_cacheType: {
							instanceId: "jellyfin-1",
							cacheType: "jellyfin",
						},
					},
				});
				await prisma.cacheRefreshStatus.update({
					where: { id: status.id },
					data: {
						generationMetadata: positiveOnlyParentMetadata(status.generationMetadata!),
					},
				});
			},
		],
	])("invalidates %s while retaining the last published episode cache", async (_name, drift) => {
		const prisma = await database();
		const { attempt, run, scopes } = await completeFinalizerFixture(prisma);
		await drift(prisma, run.id);

		await expect(
			finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: run.id,
				scopes,
				attempt,
				now: new Date("2026-09-07T00:02:00.000Z"),
			}),
		).resolves.toEqual({ published: false, itemCount: 0 });
		await expectInvalidatedWithPublishedCachePreserved(prisma, run.id);
	});

	it("plans collect and verify units from opaque user and library identifiers", () => {
		const plan = buildJellyfinEpisodeScopePlan([
			{ userId: "user-b", userName: "Private B", libraryId: "library-2" },
			{ userId: "user-a", userName: "Private A", libraryId: "library-1" },
		]);

		expect(plan.targetCount).toBe(2);
		expect(plan.units).toHaveLength(4);
		expect(plan.units.map((unit) => unit.phase)).toEqual([
			"collect",
			"collect",
			"verify",
			"verify",
		]);
		expect(JSON.stringify(plan.units)).not.toContain("Private");
	});

	it.each([
		[
			"an early empty page",
			{ startIndex: 0, totalRecordCount: 1, items: [] },
			"invalid-page-envelope-or-row",
		],
		[
			"a changed frozen total",
			{ startIndex: 1, totalRecordCount: 3, items: [] },
			"invalid-page-envelope-or-row",
		],
		[
			"a blank item identity",
			{
				startIndex: 1,
				totalRecordCount: 2,
				items: [
					{
						id: "",
						name: "Episode",
						type: "Episode",
						seriesId: "series-1",
						seasonNumber: 1,
						episodeNumber: 1,
						played: true,
						playCount: 1,
						lastPlayedDate: null,
					},
				],
			},
			"invalid-page-envelope-or-row",
		],
		[
			"a duplicate item identity",
			{
				startIndex: 0,
				totalRecordCount: 2,
				items: [1, 2].map((episodeNumber) => ({
					id: "episode-1",
					name: "Episode",
					type: "Episode" as const,
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber,
					played: true,
					playCount: 1,
					lastPlayedDate: null,
				})),
			},
			"invalid-page-envelope-or-row",
		],
		[
			"an invalid episode coordinate",
			{
				startIndex: 0,
				totalRecordCount: 1,
				items: [
					{
						id: "episode-1",
						name: "Episode",
						type: "Episode",
						seriesId: "series-1",
						seasonNumber: -1,
						episodeNumber: 1,
						played: true,
						playCount: 1,
						lastPlayedDate: null,
					},
				],
			},
			"invalid-page-envelope-or-row",
		],
	] satisfies Array<[string, JellyfinEpisodeItemsPage, JellyfinEpisodePageRejectionReason]>)(
		"rejects %s before opening a staging transaction",
		async (_name, page, expectedReason) => {
			const transaction = vi.fn();
			const scope = { userId: "user-1", userName: "private", libraryId: "library-1" };
			const unit = buildJellyfinEpisodeScopePlan([scope]).units[0]!;
			const claim = {
				runId: "run-1",
				unitId: "unit-1",
				claimToken: "claim-1",
				authorityKey: "authority-1",
				scopeKey: unit.scopeKey,
				scopePayload: unit.scopePayload ?? null,
				phase: "collect" as const,
				cursor: page.startIndex,
				expectedRawCount: page.startIndex === 1 ? 2 : null,
				observedRawCount: page.startIndex,
				attemptCount: 0,
			};

			const reasons: JellyfinEpisodePageRejectionReason[] = [];
			await expect(
				stageJellyfinEpisodePage(
					{ $transaction: transaction } as never,
					claim,
					scope,
					page,
					new Date(),
					(reason) => {
						reasons.push(reason);
						throw new Error("diagnostic reporter failed");
					},
				),
			).resolves.toBe(false);
			expect(transaction).not.toHaveBeenCalled();
			expect(reasons).toEqual([expectedReason]);
		},
	);

	it("makes a stale page claim a no-op without staging or advancing progress", async () => {
		const scope = { userId: "user-1", userName: "private", libraryId: "library-1" };
		const planned = buildJellyfinEpisodeScopePlan([scope]).units[0]!;
		const createMany = vi.fn();
		const unitUpdate = vi.fn();
		const tx = {
			providerObservationRun: {
				findFirst: vi.fn().mockResolvedValue({
					id: "run-1",
					authorityKey: "authority-1",
					connectionGeneration: 1,
					identityGeneration: 1,
					instance: {
						enabled: true,
						service: "JELLYFIN",
						connectionGeneration: 1,
						identityGeneration: 1,
					},
				}),
				updateMany: vi.fn(),
			},
			providerObservationUnit: {
				findFirst: vi.fn().mockResolvedValue(null),
				updateMany: unitUpdate,
			},
			jellyfinEpisodeObservationStage: { createMany, findMany: vi.fn().mockResolvedValue([]) },
		};
		const prisma = {
			$transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx),
		};
		const claim = {
			runId: "run-1",
			unitId: "unit-1",
			claimToken: "stale-claim",
			authorityKey: "authority-1",
			scopeKey: planned.scopeKey,
			scopePayload: planned.scopePayload ?? null,
			phase: "collect" as const,
			cursor: 0,
			expectedRawCount: null,
			observedRawCount: 0,
			attemptCount: 0,
		};

		const reasons: JellyfinEpisodePageRejectionReason[] = [];
		await expect(
			stageJellyfinEpisodePage(
				prisma as never,
				claim,
				scope,
				{
					startIndex: 0,
					totalRecordCount: 1,
					items: [
						{
							id: "episode-1",
							name: "Episode",
							type: "Episode",
							seriesId: "series-1",
							seasonNumber: 1,
							episodeNumber: 1,
							played: true,
							playCount: 1,
							lastPlayedDate: null,
						},
					],
				},
				new Date(),
				(reason) => reasons.push(reason),
			),
		).resolves.toBe(false);
		expect(reasons).toEqual(["claim-mismatch"]);
		expect(createMany).not.toHaveBeenCalled();
		expect(unitUpdate).not.toHaveBeenCalled();
	});

	it("stages one page and makes the next cursor due within one second without terminalizing the run", async () => {
		const scope = { userId: "user-1", userName: "private", libraryId: "library-1" };
		const plannedUnit = buildJellyfinEpisodeScopePlan([scope]).units[0]!;
		const unitUpdate = vi.fn().mockResolvedValue({ count: 1 });
		const runUpdate = vi.fn().mockResolvedValue({ count: 1 });
		const tx = {
			providerObservationRun: {
				findFirst: vi.fn().mockResolvedValue({
					id: "run-1",
					authorityKey: "authority-1",
					instanceId: "instance-1",
					connectionGeneration: 1,
					identityGeneration: 1,
					instance: {
						service: "JELLYFIN",
						enabled: true,
						connectionGeneration: 1,
						identityGeneration: 1,
					},
				}),
				updateMany: runUpdate,
			},
			providerObservationUnit: {
				findFirst: vi.fn().mockResolvedValue({
					id: "unit-1",
					ordinal: 0,
					scopeKey: "collect:user-1:library-1",
					scopeDigest: plannedUnit.scopeDigest,
					scopePayload: plannedUnit.scopePayload,
					expectedTargets: 1,
					cursor: 0,
					expectedRawCount: null,
					observedRawCount: 0,
					phase: "collect",
				}),
				updateMany: unitUpdate,
			},
			jellyfinEpisodeObservationStage: {
				createMany: vi.fn().mockResolvedValue({ count: 1 }),
				findMany: vi.fn().mockResolvedValue([]),
			},
		};
		const prisma = {
			$transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx),
		};
		const claim = {
			runId: "run-1",
			unitId: "unit-1",
			claimToken: "claim-1",
			authorityKey: "authority-1",
			scopeKey: "collect:user-1:library-1",
			scopePayload: plannedUnit.scopePayload ?? null,
			phase: "collect" as const,
			cursor: 0,
			expectedRawCount: null,
			observedRawCount: 0,
			attemptCount: 0,
		};

		const now = new Date("2026-09-08T00:00:00.000Z");
		await expect(
			stageJellyfinEpisodePage(
				prisma as never,
				claim,
				scope,
				{
					startIndex: 0,
					totalRecordCount: 2,
					items: [
						{
							id: "episode-1",
							name: "private",
							type: "Episode",
							seriesId: "series-1",
							seasonNumber: 1,
							episodeNumber: 1,
							played: true,
							playCount: 1,
							lastPlayedDate: null,
						},
					],
				},
				now,
			),
		).resolves.toBe(true);
		expect(unitUpdate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					cursor: 1,
					expectedRawCount: 2,
					observedRawCount: 1,
					state: "pending",
					claimToken: null,
					nextAttemptAt: new Date(now.getTime() + 1_000),
				}),
			}),
		);
		expect(runUpdate).not.toHaveBeenCalled();
	});

	it.each([2, 3])(
		"keeps version %i total-count drift within its pagination evidence contract",
		async (version) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			if (version === 3) await bindV3Fixture(prisma, seed.run.id);
			else await bindV2Fixture(prisma, seed.run.id, seed.scopes);
			if (version === 3)
				await prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: { expectedIdentity: "verified-provider", identityStatus: "VERIFIED" },
				});
			await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
			await prisma.providerObservationUnit.updateMany({
				where: { runId: seed.run.id },
				data: {
					state: "pending",
					claimToken: null,
					nextAttemptAt: null,
					completedAt: null,
					cursor: 0,
					expectedRawCount: null,
					observedRawCount: 0,
				},
			});
			await prisma.providerObservationRun.update({
				where: { id: seed.run.id },
				data: { state: "running", completedUnits: 0, completedWork: 0 },
			});
			const scope = seed.scopes[0]!;
			const firstNow = new Date("2026-09-07T00:00:00.000Z");
			const firstClaim = await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: firstNow,
				claimToken: "overlap-first",
			});
			expect(firstClaim?.phase).toBe("collect");
			const item = (id: string, episodeNumber: number, name: string, played = true) => ({
				id,
				name,
				type: "Episode" as const,
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber,
				played,
				playCount: played ? 1 : 0,
				lastPlayedDate: null,
			});
			await expect(
				stageJellyfinEpisodePage(
					prisma,
					firstClaim!,
					scope,
					{
						startIndex: 0,
						totalRecordCount: 4,
						items: [item("episode-1", 1, "Pilot"), item("episode-2", 2, "Second", false)],
					},
					firstNow,
				),
			).resolves.toBe(true);
			const secondClaim = await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: new Date(firstNow.getTime() + 11_000),
				claimToken: "overlap-second",
			});
			expect(secondClaim).toMatchObject({
				unitId: firstClaim!.unitId,
				cursor: 2,
				expectedRawCount: 4,
				observedRawCount: 2,
			});
			if (version === 2) {
				const result = stageJellyfinEpisodePage(
					prisma,
					secondClaim!,
					scope,
					{
						startIndex: 2,
						totalRecordCount: 4,
						items: [
							item("episode-2", 2, "Changed duplicate", false),
							item("episode-3", 3, "Third"),
						],
					},
					new Date(firstNow.getTime() + 12_000),
				);
				await expect(result).rejects.toMatchObject({ code: "P2002" });
				expect(
					await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
				).toBe(2);
				expect(
					await prisma.providerObservationUnit.findUniqueOrThrow({
						where: { id: secondClaim!.unitId },
					}),
				).toMatchObject({ state: "running", cursor: 2, observedRawCount: 2 });
				return;
			}
			const invalidDecreaseReasons: JellyfinEpisodePageRejectionReason[] = [];
			await expect(
				stageJellyfinEpisodePage(
					prisma,
					secondClaim!,
					scope,
					{ startIndex: 2, totalRecordCount: 1, items: [] },
					new Date(firstNow.getTime() + 12_000),
					(reason) => invalidDecreaseReasons.push(reason),
				),
			).resolves.toBe(false);
			expect(invalidDecreaseReasons).toEqual(["invalid-page-envelope-or-row"]);
			expect(
				await prisma.providerObservationUnit.findUniqueOrThrow({
					where: { id: secondClaim!.unitId },
				}),
			).toMatchObject({ state: "running", cursor: 2, expectedRawCount: 4, observedRawCount: 2 });
			const result = stageJellyfinEpisodePage(
				prisma,
				secondClaim!,
				scope,
				{
					startIndex: 2,
					totalRecordCount: 3,
					items: [item("episode-4", 4, "Fourth", false)],
				},
				new Date(firstNow.getTime() + 12_000),
			);
			await expect(result).resolves.toBe(true);
			const staged = await prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: seed.run.id, unitId: firstClaim!.unitId, pass: "collect" },
				orderBy: { jellyfinId: "asc" },
			});
			expect(staged.map((row) => row.jellyfinId)).toEqual(["episode-1", "episode-2", "episode-4"]);
			expect(staged.find((row) => row.jellyfinId === "episode-2")).toMatchObject({
				title: "Second",
				played: false,
			});
			expect(
				await prisma.providerObservationUnit.findUniqueOrThrow({
					where: { id: firstClaim!.unitId },
				}),
			).toMatchObject({ state: "complete", cursor: 3, expectedRawCount: 3, observedRawCount: 3 });
			const verifyFirstClaim = await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: new Date(firstNow.getTime() + 20_000),
				claimToken: "overlap-verify-first",
			});
			expect(verifyFirstClaim?.phase).toBe("verify");
			await expect(
				stageJellyfinEpisodePage(
					prisma,
					verifyFirstClaim!,
					scope,
					{
						startIndex: 0,
						totalRecordCount: 4,
						items: [item("episode-1", 1, "Pilot"), item("episode-3", 3, "Third", false)],
					},
					new Date(firstNow.getTime() + 20_000),
				),
			).resolves.toBe(true);
			const verifySecondClaim = await claimObservationUnit(prisma, {
				runId: seed.run.id,
				now: new Date(firstNow.getTime() + 31_000),
				claimToken: "overlap-verify-second",
			});
			expect(verifySecondClaim).toMatchObject({
				cursor: 2,
				expectedRawCount: 4,
				observedRawCount: 2,
			});
			await expect(
				stageJellyfinEpisodePage(
					prisma,
					verifySecondClaim!,
					scope,
					{ startIndex: 2, totalRecordCount: 3, items: [item("episode-4", 4, "Fourth", false)] },
					new Date(firstNow.getTime() + 31_000),
				),
			).resolves.toBe(true);
			const verified = await prisma.jellyfinEpisodeObservationStage.findMany({
				where: { runId: seed.run.id, unitId: verifyFirstClaim!.unitId, pass: "verify" },
				orderBy: { jellyfinId: "asc" },
			});
			expect(verified.map((row) => row.jellyfinId)).toEqual([
				"episode-1",
				"episode-3",
				"episode-4",
			]);
			const published = await finalizeJellyfinEpisodeRun({
				prisma,
				userId: "user-1",
				instance: { id: "jellyfin-1" },
				runId: seed.run.id,
				scopes: seed.scopes,
				attempt: seed.attempt,
				now: new Date(firstNow.getTime() + 32_000),
			});
			expect(published).toEqual({
				published: true,
				itemCount: 1,
			});
			const state = await finalizerState(prisma, seed.run.id);
			expect(state.rows).toEqual([
				expect.objectContaining({ jellyfinId: "episode-1", watched: true, episodeNumber: 1 }),
			]);
			expect(JSON.parse(state.status.generationMetadata!)).toMatchObject({
				version: 3,
				itemCount: 1,
				publicationLevel: "positive-only",
				completeness: "partial",
			});
			const display = await readOwnedJellyfinObservation({
				prisma,
				userId: "user-1",
				instanceId: "jellyfin-1",
				cacheType: "jellyfin_episode",
				mode: "display",
				now: new Date(firstNow.getTime() + 32_000),
			});
			expect(display).toMatchObject({ available: true, mutationAvailable: false });
			expect(display?.rows).toHaveLength(1);
		},
	);

	it.each([
		["a cross-unit identity", "cross-unit"],
		["a same-unit coordinate conflict", "coordinate-conflict"],
	])("rejects %s during V3 overlap admission", async (_name, corruption) => {
		const prisma = await database();
		const seed = await completeFinalizerFixture(prisma);
		await bindV3Fixture(prisma, seed.run.id);
		await prisma.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: seed.run.id } });
		await prisma.providerObservationUnit.updateMany({
			where: { runId: seed.run.id },
			data: {
				state: "pending",
				claimToken: null,
				nextAttemptAt: null,
				completedAt: null,
				cursor: 0,
				expectedRawCount: null,
				observedRawCount: 0,
			},
		});
		await prisma.providerObservationRun.update({
			where: { id: seed.run.id },
			data: { state: "running", completedUnits: 0, completedWork: 0 },
		});
		const claim = await claimObservationUnit(prisma, {
			runId: seed.run.id,
			now: new Date("2026-09-07T00:00:00.000Z"),
			claimToken: "overlap-conflict",
		});
		expect(claim).not.toBeNull();
		const units = await prisma.providerObservationUnit.findMany({
			where: { runId: seed.run.id },
			orderBy: { ordinal: "asc" },
		});
		const otherUnit = units.find((unit) => unit.id !== claim!.unitId)!;
		await prisma.jellyfinEpisodeObservationStage.create({
			data: {
				runId: seed.run.id,
				unitId: corruption === "cross-unit" ? otherUnit.id : claim!.unitId,
				userKeyDigest: hash(["jellyfin-user", "user-1"]),
				pass: "collect",
				jellyfinId: "episode-conflict",
				seriesId: "series-1",
				seasonNumber: 1,
				episodeNumber: 1,
				title: "Original",
				played: true,
				playCount: 1,
				lastPlayedAt: null,
				userName: "",
			},
		});
		const result = await stageJellyfinEpisodePage(prisma, claim!, seed.scopes[0]!, {
			startIndex: 0,
			totalRecordCount: 1,
			items: [
				{
					id: "episode-conflict",
					name: "Incoming",
					type: "Episode",
					seriesId: "series-1",
					seasonNumber: 1,
					episodeNumber: corruption === "coordinate-conflict" ? 2 : 1,
					played: true,
					playCount: 1,
					lastPlayedDate: null,
				},
			],
		});
		expect(result).toBe(false);
		expect(
			await prisma.jellyfinEpisodeObservationStage.count({ where: { runId: seed.run.id } }),
		).toBe(1);
		expect(
			await prisma.providerObservationUnit.findUniqueOrThrow({ where: { id: claim!.unitId } }),
		).toMatchObject({
			state: "running",
			cursor: 0,
			observedRawCount: 0,
		});
	});
});

describe("episode view scope and unexpected provider rows", { timeout: 30_000 }, () => {
	it.each([
		"external-view",
		"saved-external-view",
		"saved-v2-external-view",
		"regular-library",
		"regular-mixed",
		"missing-confirmed-view",
	] as const)(
		"keeps correct page and publication boundaries with an unexpected row in %s",
		async (where) => {
			const prisma = await database();
			const seed = await completeFinalizerFixture(prisma);
			await prisma.user.create({ data: { id: "user-2", username: "scope-fixture-user" } });
			const scopes = [
				{ userId: "user-1", userName: "Synthetic A", libraryId: "library-1" },
				{ userId: "user-2", userName: "Synthetic B", libraryId: "library-1" },
			];
			const { run, plan } = await replaceRunWithV3Scopes(
				prisma,
				scopes,
				{},
				seed.attempt.attemptedAt,
			);
			await prisma.providerObservationRun.delete({ where: { id: run.id } });
			const legacyRun = where === "saved-v2-external-view";
			const externalView =
				where === "external-view" || where === "saved-external-view" || legacyRun;
			let savedRunId: string | null = null;
			if (where === "saved-external-view" || legacyRun) {
				const {
					parentLibraryGenerationId,
					parentLibraryMetadataFingerprint,
					parentLibraryDependencyFingerprint,
					catalogProvenance,
				} = JSON.parse(plan.units[0]!.scopePayload!);
				const previous = buildJellyfinEpisodeScopePlan(
					[...scopes, { userId: "user-2", userName: "", libraryId: "live-view" }],
					{
						parentLibraryGenerationId,
						parentLibraryMetadataFingerprint,
						...(legacyRun ? {} : { parentLibraryDependencyFingerprint, catalogProvenance }),
					},
				);
				const saved = await createOrLoadObservationRun(prisma, {
					authority: {
						instanceId: run.instanceId,
						provider: "jellyfin_episode",
						cacheType: "jellyfin_episode",
						parentGenerationId: legacyRun
							? jellyfinEpisodeParentGenerationKey(parentLibraryDependencyFingerprint)
							: run.parentGenerationId,
						targetDigest: previous.targetDigest,
						connectionGeneration: run.connectionGeneration,
						identityGeneration: run.identityGeneration,
					},
					units: previous.units,
				});
				savedRunId = saved.id;
			}

			await prisma.cacheRefreshStatus.update({
				where: {
					instanceId_cacheType: { instanceId: "jellyfin-1", cacheType: "jellyfin_episode" },
				},
				data: { lastAttemptResult: "success", lastAttemptErrorMessage: null },
			});
			const pages: Array<{ user: string; parent: string | null; start: string | null }> = [];
			const watchEpisode = {
				Id: "episode-1",
				Name: "Synthetic episode",
				Type: "Episode",
				SeriesId: "series-1",
				IndexNumber: 1,
				ParentIndexNumber: 1,
				UserData: { Played: true, PlayCount: 1 },
			};
			const unexpected = {
				Id: "different-object",
				Name: "Synthetic non-episode",
				Type: "TvProgram",
				ChannelId: "fixture-channel",
				MediaType: "Video",
				IsFolder: false,
				LocationType: "Virtual",
				RunTimeTicks: 1,
				UserData: { Played: false, PlayCount: 0 },
			};
			const server = createServer((req, res) => {
				const url = new URL(req.url!, "http://fixture.invalid");
				const [, , user, method] = url.pathname.split("/");
				const list = (Items: unknown[]) => ({
					Items,
					TotalRecordCount: Items.length,
					StartIndex: 0,
				});
				res.setHeader("Content-Type", "application/json; charset=utf-8");
				if (url.pathname === "/Users") {
					res.end(
						JSON.stringify(scopes.map((scope) => ({ Id: scope.userId, Name: scope.userName }))),
					);
				} else if (method === "Views") {
					if (where === "missing-confirmed-view" && user === "user-2") {
						res.end(JSON.stringify(list([])));
						return;
					}

					res.end(
						JSON.stringify(
							list([
								{
									Id: "library-1",
									Name: "Synthetic TV",
									Type: "CollectionFolder",
									CollectionType: "tvshows",
								},
								...(externalView && user === "user-2"
									? [
											{
												Id: "live-view",
												Name: "Synthetic Live TV",
												Type: "UserView",
												CollectionType: "livetv",
											},
										]
									: []),
							]),
						),
					);
				} else if (method === "Items") {
					const parent = url.searchParams.get("ParentId");
					pages.push({ user: user!, parent, start: url.searchParams.get("StartIndex") });
					res.end(
						JSON.stringify(
							list(
								user === "user-1"
									? []
									: parent === "live-view" || where === "regular-library"
										? [unexpected]
										: where === "regular-mixed"
											? [watchEpisode, unexpected]
											: [watchEpisode],
							),
						),
					);
				} else {
					res.writeHead(404).end();
				}
			});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			try {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("Missing fixture server");
				const instance = await prisma.serviceInstance.update({
					where: { id: "jellyfin-1" },
					data: {
						baseUrl: "http://127.0.0.1:" + address.port,
						expectedIdentity: "verified-provider",
						identityStatus: "VERIFIED",
					},
				});
				identityModuleMocks.readProviderIdentity.mockResolvedValue({
					service: "JELLYFIN",
					identityKind: "jellyfin-server-id",
					rawIdentity: "verified-provider",
					confirmationDigest: "a".repeat(64),
					fingerprint: "a".repeat(12),
				});
				const info = vi.fn();
				const log = { info, warn: vi.fn(), error: vi.fn() } as never;
				const runner = createProductionJellyfinEpisodeWorkItemRunner({
					createClient: ({ baseUrl, apiKey, log, httpAuthHeaders }) =>
						new JellyfinClient(baseUrl, apiKey, log, undefined, httpAuthHeaders),
					readPage: (input, _client, signal) => runJellyfinEpisodePageWorker(input, { signal }),
				});
				const context = {
					prisma,
					instance,
					encryptor: { decrypt: () => "fixture-key" },
					log,
					now: seed.attempt.attemptedAt,
				};
				if (savedRunId) {
					const before = await prisma.jellyfinEpisodeCache.findMany();
					expect(await runner(context)).toMatchObject({ replanRequired: true });
					expect(pages).toEqual([]);
					expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual(before);
					expect(
						await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: savedRunId } }),
					).toMatchObject({ activeSlotKey: null, state: "invalidated" });
				}
				let result = await runner(context);
				if (where === "missing-confirmed-view") {
					expect(result).toMatchObject({ state: "failed", progressed: false });
					expect(pages).toEqual([]);
					expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
						expect.objectContaining({ jellyfinId: "old" }),
					]);
					return;
				}

				for (let i = 0; i < 6 && result.state === "running"; i++) {
					result = await runner(context);
				}
				if (!externalView) {
					expect(info).toHaveBeenCalledWith(
						expect.objectContaining({
							stage: "provider-read",
							state: "failed",
							errorCategory: "provider-response",
							providerFailureKind: "episode-row-invariant",
							httpStatus: 200,
						}),
						"Jellyfin episode work stage",
					);
					const unit = await prisma.providerObservationUnit.findFirstOrThrow({
						where: { scopeKey: "collect:user-2:library-1" },
					});
					expect(unit).toMatchObject({ cursor: 0, observedRawCount: 0 });
					expect(
						await prisma.jellyfinEpisodeObservationStage.findMany({ where: { unitId: unit.id } }),
					).toEqual([]);
					expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
						expect.objectContaining({ jellyfinId: "old" }),
					]);
					expect(
						await readOwnedJellyfinObservation({
							prisma,
							userId: "user-1",
							instanceId: instance.id,
							cacheType: "jellyfin_episode",
							mode: "mutation",
							now: context.now,
						}),
					).toMatchObject({ available: false, mutationAvailable: false });
					return;
				}
				expect(pages).toHaveLength(4);
				expect(pages.every(({ parent, start }) => parent === "library-1" && start === "0")).toBe(
					true,
				);
				for (const user of ["user-1", "user-2"]) {
					expect(pages.filter((page) => page.user === user)).toHaveLength(2);
				}
				expect(result).toMatchObject({ state: "complete", publishedItemCount: 1 });
				expect(await prisma.jellyfinEpisodeCache.findMany()).toEqual([
					expect.objectContaining({
						jellyfinId: "episode-1",
						watched: true,
						watchedByUsers: '["Synthetic B"]',
					}),
				]);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	);
});
