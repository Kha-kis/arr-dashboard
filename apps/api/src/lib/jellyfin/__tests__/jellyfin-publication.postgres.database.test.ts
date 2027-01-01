import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { openRestoreRuntime } from "../../backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../backup/restore-runtime-client.js";
import type { PrismaClient } from "../../prisma.js";
import { createOrLoadObservationRun } from "../../provider-observation/observation-run-repository.js";
import * as cacheStatus from "../../services/provider-cache-status.js";
import { claimProviderCacheRefreshAttempt } from "../../services/provider-cache-status.js";
import {
	createProviderPublicationAuthority,
	withGuardedProviderPublication,
} from "../../services/provider-identity-guard.js";
import { JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS } from "../jellyfin-cache-refresher.js";
import {
	createJellyfinEpisodeWorkItemRunner,
	type JellyfinEpisodePublicationRetry,
} from "../jellyfin-episode-cache-refresher.js";
import {
	buildJellyfinEpisodeCatalogProvenance,
	jellyfinEpisodeCatalogGenerationKey,
} from "../jellyfin-episode-catalog-provenance.js";
import { fingerprintJellyfinEpisodeParentDependency } from "../jellyfin-episode-parent-dependency.js";
import {
	buildJellyfinEpisodeScopePlan,
	finalizeJellyfinEpisodeRun,
	type InlineEpisodeProposal,
	readCompletedJellyfinEpisodePublication,
} from "../jellyfin-episode-refresh-repository.js";
import { readOwnedJellyfinObservation } from "../jellyfin-evidence-repository.js";
import {
	decodeJellyfinLibraryGenerationMetadata,
	encodeJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryRows,
} from "../jellyfin-generation-metadata.js";

vi.mock("../../services/service-identity.js", async (original) => ({
	...(await original<typeof import("../../services/service-identity.js")>()),
	readProviderIdentity: vi.fn(async () => ({
		service: "JELLYFIN",
		identityKind: "jellyfin-server-id",
		rawIdentity: "verified-provider",
		confirmationDigest: "a".repeat(64),
		fingerprint: "a".repeat(12),
	})),
}));
const log = {
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
} as unknown as FastifyBaseLogger;
const instanceId = `p7-${randomUUID()}`,
	userId = `p7-${randomUUID()}`;
const provenance = { connectionGeneration: 1, identityGeneration: 1 };
const scopes = Array.from({ length: 6 }, (_, i) => ({
	userId: `viewer-${i}`,
	userName: `Viewer ${i}`,
	libraryId: "library-1",
}));
async function owner(prisma: PrismaClient, now: Date) {
	await prisma.user.create({ data: { id: userId, username: userId } });
	const instance = await prisma.serviceInstance.create({
		data: {
			id: instanceId,
			userId,
			service: "JELLYFIN",
			label: "fixture",
			baseUrl: "http://jellyfin.invalid",
			encryptedApiKey: "cipher",
			encryptionIv: "iv",
			expectedIdentity: "verified-provider",
			identityStatus: "VERIFIED",
			identityVerifiedAt: now,
			...provenance,
		},
	});
	const parentRow = {
		id: randomUUID(),
		instanceId,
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
		...provenance,
	};
	const u = {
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
		...provenance,
		contentFingerprint: fingerprintJellyfinLibraryRows([parentRow]),
		coverageReceipt: {
			version: 2,
			provider: "jellyfin",
			attemptStartedAt: now.toISOString(),
			observedAt: now.toISOString(),
			evidence: "complete",
			units: [u],
			publishedCanonicalEntities: 1,
			domains: ["library-inventory", "mapping", "watch-count", "watch-attribution", "on-deck"].map(
				(domain) => ({
					domain,
					evidence: "complete" as const,
					valueSemantics: "exact" as const,
					units:
						domain === "library-inventory"
							? scopes.map((s) => ({
									...u,
									scopeKey: `user:${s.userId}/library:${s.libraryId}/inventory`,
								}))
							: [{ ...u, scopeKey: `${domain}:library-1` }],
					publishedCanonicalEntities: 1,
				}),
			),
		},
	});
	const decoded = decodeJellyfinLibraryGenerationMetadata(metadata);
	if (!decoded.ok) throw new Error("Invalid parent");
	const catalog = buildJellyfinEpisodeCatalogProvenance(
		[parentRow],
		scopes.map(({ userId, libraryId }) => ({ userId, libraryId })),
	);
	const dependency = fingerprintJellyfinEpisodeParentDependency(instanceId, decoded.metadata, [
		parentRow,
	]);
	if (!dependency || !catalog) throw new Error("Missing binding");
	const generationId = randomUUID();
	await prisma.jellyfinCache.create({ data: parentRow });
	await prisma.cacheRefreshStatus.create({
		data: {
			instanceId,
			cacheType: "jellyfin",
			lastRefreshedAt: now,
			lastResult: "success",
			itemCount: 1,
			generationId,
			generationMetadata: metadata,
			lastAttemptAt: now,
			lastAttemptResult: "success",
			...provenance,
		},
	});
	const plan = buildJellyfinEpisodeScopePlan(scopes, {
		parentLibraryGenerationId: generationId,
		parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
			decoded.metadata,
		),
		parentLibraryDependencyFingerprint: dependency,
		catalogProvenance: catalog,
	});
	return { instance, plan, parentGenerationId: jellyfinEpisodeCatalogGenerationKey(catalog)! };
}
async function stage(
	prisma: PrismaClient,
	fixture: Awaited<ReturnType<typeof owner>>,
	start: Date,
	adopt: boolean,
	n: number,
	shared: boolean,
) {
	const { instance, plan, parentGenerationId } = fixture;
	const authority = createProviderPublicationAuthority(instance);
	const claim = await claimProviderCacheRefreshAttempt(prisma, "jellyfin_episode", authority, {
		now: () => start,
	});
	if (claim.status !== "acquired") throw new Error("Expected new claim");
	let attempt = claim.attempt;
	if (adopt) {
		const second = await claimProviderCacheRefreshAttempt(prisma, "jellyfin_episode", authority, {
			now: () => new Date(start.getTime() + 20),
		});
		expect(second).toEqual({ status: "already-running", attempt: claim.attempt });
		if (second.status !== "already-running") throw Error("Expected adoption");
		attempt = second.attempt;
	}
	const run = await createOrLoadObservationRun(prisma, {
		authority: {
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			instanceId,
			parentGenerationId,
			targetDigest: plan.targetDigest,
			...provenance,
		},
		units: plan.units,
	});
	const units = await prisma.providerObservationUnit.findMany({
		where: { runId: run.id },
		orderBy: { ordinal: "asc" },
	});
	for (const unit of units) {
		const viewer = JSON.parse(unit.scopePayload!).userId as string;
		const i = scopes.findIndex((s) => s.userId === viewer);
		const count = Math.floor(n / 6) + (i < n % 6 ? 1 : 0);
		const offset = shared ? 0 : Math.floor(n / 6) * i + Math.min(i, n % 6);
		const digest = createHash("sha256")
			.update(JSON.stringify(["jellyfin-user", viewer]))
			.digest("hex");
		await prisma.providerObservationUnit.update({
			where: { id: unit.id },
			data: {
				state: "complete",
				completedAt: start,
				cursor: count,
				completedPages: Math.ceil(count / 1000),
				expectedRawCount: count,
				observedRawCount: count,
			},
		});
		await prisma.$executeRaw`INSERT INTO "jellyfin_episode_observation_stage" ("id","runId","unitId","userKeyDigest","pass","jellyfinId","seriesId","seasonNumber","episodeNumber","title","played","playCount","lastPlayedAt","userName")
SELECT ${unit.id}||':'||k, ${run.id}, ${unit.id}, ${digest}, ${unit.phase}, 'episode-'||k,'series-1',k/1000+1,k%1000+1,'Synthetic é '||k,k%3<>0,CASE WHEN k%3=0 THEN NULL ELSE 1 END,CASE WHEN k%3=0 THEN NULL ELSE TIMESTAMP '2026-09-06 12:34:56.789' END,''
FROM generate_series(${offset}::integer,${offset + count - 1}::integer) AS k`;
	}
	await prisma.providerObservationRun.update({
		where: { id: run.id },
		data: { completedUnits: units.length, completedWork: plan.targetCount },
	});
	return {
		runId: run.id,
		attempt,
		authority: { ...authority, apiKey: "synthetic" },
	};
}
it("publishes both inline tables atomically and proves only the exact lost reply, including adopted starts", {
	timeout: 60_000,
}, async () => {
	const project = process.env.RESTORE_RUNTIME_TEST_PROJECT;
	const url = process.env.RESTORE_RUNTIME_TEST_PG_URL;
	if (
		!project ||
		resolve(project) !== process.cwd() ||
		!project.replaceAll("\\", "/").endsWith("/artifacts/restore-application-admission-native") ||
		!url ||
		url !== process.env.DATABASE_URL
	)
		throw Error("Isolated native PostgreSQL project required");
	const parsed = new URL(url);
	if (
		parsed.hostname !== "127.0.0.1" ||
		!/^\/arr_native_[a-f0-9]{32}_test$/.test(parsed.pathname) ||
		parsed.search ||
		parsed.hash
	)
		throw Error("Isolated native PostgreSQL database required");
	const fixtureClient = new Client({ connectionString: url });
	await fixtureClient.connect();
	try {
		await fixtureClient.query('DELETE FROM "RestoreRuntimeControl"');
		await fixtureClient.query(
			`INSERT INTO "RestoreRuntimeControl" (id,"protocolVersion",phase) VALUES(1,1,'idle')`,
		);
	} finally {
		await fixtureClient.end();
	}
	const runtime = await openRestoreRuntime({ databaseUrl: url });
	try {
		await runtime.bindDestination("fixture-destination");
		await runtime.activate();
		await runtime.runOperation(async () => {
			const integrated = createRuntimePrismaClient(runtime);
			const prisma = integrated.prisma;
			const start = new Date(Date.now() - 10000);
			const fixture = await owner(prisma, start);
			let previous: (() => Promise<number | null>) | undefined;
			const before = async () => ({
				episodes: await prisma.jellyfinEpisodeCache.findMany({
					where: { instanceId },
					orderBy: { id: "asc" },
				}),
				watches: await prisma.jellyfinNativeWatchRow.findMany({
					where: { instanceId },
					orderBy: { id: "asc" },
				}),
				pointer: await prisma.jellyfinNativeWatchPublication.findUnique({ where: { instanceId } }),
			});
			const page = vi.fn();
			const createClient = vi.fn(
				() =>
					({
						getUsers: async () => scopes.map((s) => ({ id: s.userId, name: s.userName })),
						getLibraries: async () => [{ id: "library-1" }],
					}) as never,
			);
			const recover = (db: PrismaClient, retry: JellyfinEpisodePublicationRetry) =>
				createJellyfinEpisodeWorkItemRunner({ createClient, readPage: page })({
					prisma: db,
					databaseUrl: url,
					instance: fixture.instance,
					encryptor: { decrypt: () => "synthetic" },
					log,
					now: new Date(start.getTime() + 8000),
					expectedCompletedRunId: retry.runId,
					publicationRetry: retry,
				});
			async function publish(offset: number, adopt: boolean, fail = false) {
				const claimTime = new Date(start.getTime() + offset);
				const now = new Date(claimTime.getTime() + (offset === 0 ? 0 : 125));
				const { runId, attempt, authority } = await stage(
					prisma,
					fixture,
					claimTime,
					adopt,
					18,
					true,
				);
				const staged = await prisma.providerObservationRun.findUniqueOrThrow({
					where: { id: runId },
				});
				const retry: JellyfinEpisodePublicationRetry = {
					userId,
					instanceId,
					...provenance,
					runId,
					authorityKey: staged.authorityKey,
					activeSlotKey: staged.activeSlotKey,
					parentGenerationId: staged.parentGenerationId,
					targetDigest: staged.targetDigest,
					totalUnits: staged.totalUnits,
					totalWork: staged.totalWork,
					attemptedAt: attempt.attemptedAt.getTime(),
					resultMarker: attempt.resultMarker,
				};
				const input = {
					prisma,
					userId,
					runId,
					instance: fixture.instance,
					attempt,
					now,
					scopes,
					databaseUrl: url,
				};
				let competing: InlineEpisodeProposal | undefined;
				if (offset === 1000) {
					// The owner and adopted claimant have the same run, start and observation.
					// One proposal is known to have rolled back before the winner commits.
					await expect(
						withGuardedProviderPublication(
							prisma,
							authority,
							log,
							async () => undefined,
							async (transaction) =>
								finalizeJellyfinEpisodeRun({
									...input,
									transaction,
									onInlineProposal: (value) => {
										competing = value;
									},
									testHooks: {
										afterPublish() {
											throw new Error("other claimant rolled back");
										},
									},
								}),
							{ now: () => now, timeout: JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS },
						),
					).rejects.toThrow("other claimant rolled back");
					expect(competing).toBeDefined();
				}
				if (offset === 2000) {
					// These independent transactions have known rollback outcomes. Neither
					// proposal may disturb the previous generation or consume this attempt.
					const state = async () => ({
						...(await before()),
						receipts: await prisma.jellyfinNativeWatchScopeReceipt.findMany({
							where: { instanceId },
							orderBy: { id: "asc" },
						}),
						status: await prisma.cacheRefreshStatus.findUniqueOrThrow({
							where: { instanceId_cacheType: { instanceId, cacheType: "jellyfin_episode" } },
						}),
						run: await prisma.providerObservationRun.findUniqueOrThrow({ where: { id: runId } }),
					});
					const initial = await state();
					for (const fault of ["yield", "after-writes", "collision"] as const) {
						let cancelled = false;
						let checks = 0;
						let proposal: InlineEpisodeProposal | undefined;
						let entered = 0;
						const operation = withGuardedProviderPublication(
							prisma,
							authority,
							log,
							async () => undefined,
							async (transaction) => {
								entered++;
								const result = await finalizeJellyfinEpisodeRun({
									...input,
									transaction,
									onInlineProposal: (value) => {
										proposal = value;
									},
									checkCancellation: () => {
										// One initial check and one stage page precede the first compute yield.
										if (fault === "yield" && ++checks === 3)
											setImmediate(() => {
												cancelled = true;
											});
										if (cancelled) throw Error("publication cancelled");
									},
									testHooks: {
										beforePublish: () => {
											if (fault === "yield") throw Error("cancellation missed");
										},
									},
									recordTiming: () => {
										if (fault === "after-writes") cancelled = true;
									},
								});
								if (fault === "collision" && result.published) {
									expect(await transaction.jellyfinNativeWatchRow.count({ where: { runId } })).toBe(
										18,
									);
									await transaction.$executeRaw`INSERT INTO "jellyfin_native_watch_rows"
				("id","instanceId","runId","userKeyDigest","libraryId","jellyfinId","seriesId","seasonNumber","episodeNumber","played","playCount","lastPlayedAt","observedAt","connectionGeneration","identityGeneration")
				SELECT "id","instanceId","runId","userKeyDigest","libraryId",'never-seen',"seriesId","seasonNumber","episodeNumber","played","playCount","lastPlayedAt","observedAt","connectionGeneration","identityGeneration"
				FROM "jellyfin_native_watch_rows" WHERE "runId"=${runId} LIMIT 1`;
								}
								return result;
							},
							{ now: () => now, timeout: JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS },
						);

						await expect(operation).rejects.toThrow(
							fault === "collision"
								? /23505.*jellyfin_native_watch_rows_pkey/s
								: /publication cancelled/,
						);
						expect(entered).toBe(1);
						if (fault === "yield") {
							expect(checks).toBe(4);
							expect(proposal).toBeUndefined();
						} else {
							expect(proposal).toBeDefined();
							expect(
								await readCompletedJellyfinEpisodePublication(prisma, {
									userId,
									instanceId,
									runId,
									attempt,
									inlineV3: true,
									proposal,
								}),
							).toBeNull();
						}
						expect(await state()).toEqual(initial);
					}
				}
				const partial = offset === 2500;
				if (partial)
					await prisma.$executeRaw`UPDATE "jellyfin_episode_observation_stage" SET "seriesId"='unmapped' WHERE "runId"=${runId} AND "jellyfinId"='episode-1'`;
				if (offset === 1000) {
					// Simulate stale unpublished rows left by an interrupted pre-inline worker preparation.
					const staleDigest = createHash("sha256")
						.update(JSON.stringify(["jellyfin-user", "viewer-0"]))
						.digest("hex");
					await prisma.jellyfinNativeWatchRow.create({
						data: {
							instanceId,
							runId,
							userKeyDigest: staleDigest,
							libraryId: "library-1",
							jellyfinId: "episode-0",
							seriesId: "series-1",
							seasonNumber: 1,
							episodeNumber: 1,
							played: true,
							playCount: 99,
							lastPlayedAt: null,
							observedAt: claimTime,
							...provenance,
						},
					});
					await prisma.jellyfinNativeWatchScopeReceipt.create({
						data: {
							instanceId,
							runId,
							userKeyDigest: staleDigest,
							libraryId: "library-1",
							expectedRawCount: 3,
							observedRawCount: 99,
							exact: false,
							contentFingerprint: "0".repeat(64),
							observedAt: claimTime,
							...provenance,
						},
					});
				}
				let proposed: InlineEpisodeProposal | undefined;
				let entries = 0;
				const publishOnce = () =>
					withGuardedProviderPublication(
						prisma,
						authority,
						log,
						async () => undefined,
						async (transaction) => {
							entries++;
							return finalizeJellyfinEpisodeRun({
								...input,
								transaction,
								onInlineProposal: (value) => {
									proposed = value;
								},
								testHooks: fail
									? {
											afterPublish() {
												throw new Error("between writers");
											},
										}
									: undefined,
							});
						},
						{ now: () => now, timeout: JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS },
					);
				const readback = { userId, instanceId, runId, attempt, inlineV3: true as const };
				if (fail) {
					await expect(publishOnce()).rejects.toThrow("between writers");
					expect(entries).toBe(1);
					expect(
						await readCompletedJellyfinEpisodePublication(prisma, {
							...readback,
							proposal: proposed,
						}),
					).toBeNull();
					return retry;
				}
				await expect(
					publishOnce().then(() => {
						throw new Error("reply lost");
					}),
				).rejects.toThrow("reply lost");
				const proposal = proposed;
				if (!proposal) throw Error("missing proposal");
				const fresh = createRuntimePrismaClient(runtime);
				try {
					const db = fresh.prisma;
					// Even a caller without the completed receipt must be denied before acquiring or collecting.
					const published = await before();
					expect(await recover(db, retry)).toMatchObject({ superseded: true, progressed: false });
					expect(createClient).not.toHaveBeenCalled();
					expect(await before()).toEqual(published);
					const ack = () => readCompletedJellyfinEpisodePublication(db, { ...readback, proposal });
					if (competing) {
						expect(competing.generationId).not.toBe(proposal.generationId);
						expect(competing.metadata).toBe(proposal.metadata);
						expect(
							await readCompletedJellyfinEpisodePublication(db, {
								...readback,
								proposal: competing,
							}),
						).toBeNull();
					}
					if (partial) {
						const status = await db.cacheRefreshStatus.findUniqueOrThrow({
							where: { instanceId_cacheType: { instanceId, cacheType: "jellyfin_episode" } },
						});
						expect(JSON.parse(proposal.metadata)).toMatchObject({
							version: 3,
							publicationLevel: "positive-only",
							completeness: "partial",
						});
						expect(status.lastAttemptAt).toEqual(claimTime);
						expect(await ack()).toBe(status.itemCount);
						const observation = await readOwnedJellyfinObservation({
							userId,
							instanceId,
							prisma: db,
							mode: "mutation",
							cacheType: "jellyfin_episode",
							now,
						});
						expect(observation?.mutationAvailable).toBe(false);
						return;
					}
					expect(await ack()).toBe(3);
					if (previous) expect(await previous()).toBeNull();
					previous = () =>
						readCompletedJellyfinEpisodePublication(prisma, { ...readback, proposal });
					const rows = await db.jellyfinEpisodeCache.findMany({
						where: { instanceId },
						orderBy: { episodeNumber: "asc" },
					});
					expect(rows.map((row) => [row.episodeNumber, row.watched, row.title])).toEqual([
						[1, false, "Synthetic é 0"],
						[2, true, "Synthetic é 1"],
						[3, true, "Synthetic é 2"],
					]);
					expect(rows[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
					const watches = await db.jellyfinNativeWatchRow.findMany({
						where: { instanceId, runId },
						orderBy: { episodeNumber: "asc" },
					});
					expect(watches).toHaveLength(18);
					expect(watches[0]).toMatchObject({
						played: false,
						lastPlayedAt: null,
						playCount: null,
						observedAt: now,
						id: expect.stringMatching(/^[0-9a-f-]{36}$/),
					});
					expect(watches[6]!.lastPlayedAt?.toISOString()).toBe("2026-09-06T12:34:56.789Z");
					expect(
						await readCompletedJellyfinEpisodePublication(db, {
							...readback,
							proposal: { ...proposal, generationId: randomUUID() },
						}),
					).toBeNull();
					expect(
						await readCompletedJellyfinEpisodePublication(db, {
							...readback,
							proposal: { ...proposal, watchCount: 17 },
						}),
					).toBeNull();
					expect(
						await readCompletedJellyfinEpisodePublication(db, {
							...readback,
							attempt: { ...attempt, attemptedAt: new Date(claimTime.getTime() + 1) },
							proposal,
						}),
					).toBeNull();
					const where = { instanceId_cacheType: { instanceId, cacheType: "jellyfin_episode" } };
					expect(await db.cacheRefreshStatus.findUnique({ where })).toMatchObject({
						lastAttemptAt: now,
						lastRefreshedAt: now,
						itemCount: 3,
					});
					const evidence = await readOwnedJellyfinObservation({
						userId,
						instanceId,
						prisma: db,
						mode: "mutation",
						cacheType: "jellyfin_episode",
						now,
					});
					expect(evidence?.mutationAvailable).toBe(true);
					if (adopt) {
						await db.providerObservationRun.update({
							where: { id: runId },
							data: { activeSlotKey: "still-held" },
						});
						expect(await ack()).toBeNull();
						await db.providerObservationRun.update({
							where: { id: runId },
							data: { activeSlotKey: null },
						});
						await db.jellyfinNativeWatchPublication.update({
							where: { instanceId },
							data: { activeCacheGenerationId: randomUUID() },
						});
						expect(await ack()).toBeNull();
						await db.jellyfinNativeWatchPublication.update({
							where: { instanceId },
							data: { activeCacheGenerationId: proposal.generationId },
						});
						await db.serviceInstance.update({
							where: { id: instanceId },
							data: { identityGeneration: 2 },
						});
						expect(await ack()).toBeNull();
						await db.serviceInstance.update({
							where: { id: instanceId },
							data: { identityGeneration: 1 },
						});
						await db.serviceInstance.update({
							where: { id: instanceId },
							data: { expectedIdentity: "another-server" },
						});
						expect(await ack()).toBeNull();
						await db.serviceInstance.update({
							where: { id: instanceId },
							data: { expectedIdentity: "verified-provider" },
						});
						const receipt = await db.jellyfinNativeWatchScopeReceipt.findFirstOrThrow({
							where: { runId },
						});
						await db.jellyfinNativeWatchScopeReceipt.update({
							where: { id: receipt.id },
							data: { libraryId: "different" },
						});
						expect(await ack()).toBeNull();
						await db.jellyfinNativeWatchScopeReceipt.update({
							where: { id: receipt.id },
							data: { libraryId: receipt.libraryId },
						});
						await db.providerObservationRun.update({
							where: { id: runId },
							data: { totalWork: 0, completedWork: 0 },
						});
						expect(await ack()).toBeNull();
						await db.providerObservationRun.update({
							where: { id: runId },
							data: { totalWork: 6, completedWork: 6 },
						});
						await db.jellyfinNativeWatchRow.delete({ where: { id: watches[0]!.id } });
						expect(await readCompletedJellyfinEpisodePublication(db, readback)).toBeNull();
						await db.jellyfinNativeWatchRow.create({ data: watches[0]! });
						// Historical start-time success is valid but cannot prove this proposal.
						await db.cacheRefreshStatus.update({ where, data: { lastAttemptAt: claimTime } });
						expect(await readCompletedJellyfinEpisodePublication(db, readback)).toBe(3);
						expect(await ack()).toBeNull();
						await db.cacheRefreshStatus.update({
							where,
							data: { lastAttemptAt: new Date(claimTime.getTime() + 1) },
						});
						expect(await ack()).toBeNull();
						await db.cacheRefreshStatus.update({ where, data: { lastAttemptAt: now } });
					}
					expect(await ack()).toBe(3);
					expect(
						await db.jellyfinEpisodeCache.findMany({
							where: { instanceId },
							orderBy: { episodeNumber: "asc" },
						}),
					).toEqual(rows);
					expect(entries).toBe(1);
				} finally {
					await fresh.close();
				}
			}
			await publish(0, false);
			await publish(1000, false);
			await publish(2000, true);
			await publish(2500, false);
			const original = await before();
			const rollback = await publish(3000, false, true);
			if (!rollback) throw Error("missing rollback");
			expect(await before()).toEqual(original);
			const other = createRuntimePrismaClient(runtime);
			try {
				const db = other.prisma;
				const where = { instanceId_cacheType: { instanceId, cacheType: "jellyfin_episode" } };
				const prior = await db.cacheRefreshStatus.findUniqueOrThrow({ where });
				for (const stale of [
					{ ...rollback, resultMarker: `in_progress:${randomUUID()}` },
					{ ...rollback, attemptedAt: rollback.attemptedAt + 1 },
				]) {
					expect(await recover(db, stale)).toMatchObject({ superseded: true });
					expect(await db.cacheRefreshStatus.findUniqueOrThrow({ where })).toEqual(prior);
					expect(await before()).toEqual(original);
				}
				expect(createClient).not.toHaveBeenCalled();
				// Startup reconciliation does not take the publication lock. A concurrent
				// writer must be unable to replace this marker between the locked
				// precondition and the claim service's second status read.
				const observer = new Client({ connectionString: url });
				await observer.connect();
				const claim = cacheStatus.claimProviderCacheRefreshAttempt;
				let contention: string | undefined;
				const spy = vi
					.spyOn(cacheStatus, "claimProviderCacheRefreshAttempt")
					.mockImplementationOnce((prisma, cacheType, instance, options, precondition) =>
						claim(prisma, cacheType, instance, options, async (tx) => {
							if (!precondition || !(await precondition(tx))) return false;
							try {
								await observer.query(
									"SELECT id FROM cache_refresh_status WHERE id=$1 FOR UPDATE NOWAIT",
									[prior.id],
								);
								contention = "unlocked";
							} catch (error) {
								contention = (error as { code?: string }).code;
							}
							return true;
						}),
					);
				try {
					expect(await recover(db, rollback)).toMatchObject({
						state: "complete",
						publishedItemCount: 3,
					});
					expect(contention).toBe("55P03");
				} finally {
					spy.mockRestore();
					await observer.end();
				}
				const winner = await before();
				expect(winner.pointer?.activeRunId).toBe(rollback.runId);
				expect(winner.episodes).toHaveLength(3);
				expect(winner.watches.filter((row) => row.runId === rollback.runId)).toHaveLength(18);
				expect(await recover(db, rollback)).toMatchObject({ superseded: true });
				expect(createClient).toHaveBeenCalledOnce();
				expect(page).not.toHaveBeenCalled();
				expect(await before()).toEqual(winner);
			} finally {
				await other.close();
			}
			await integrated.close();
		});
	} finally {
		await runtime.close();
	}
});
