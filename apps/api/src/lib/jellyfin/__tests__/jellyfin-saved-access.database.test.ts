import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { ArrClientFactory } from "../../arr/client-factory.js";
import { Encryptor } from "../../auth/encryption.js";
import {
	executeCleanupPreview,
	executeCleanupRun,
} from "../../library-cleanup/cleanup-executor.js";
import { buildCleanupNotification } from "../../library-cleanup/cleanup-scheduler.js";
import { createArrServiceFingerprint } from "../../library-cleanup/shared-plex-safety.js";
import { testServiceConnection } from "../../services/connection-tester.js";
import { refreshOwnedJellyfinCache } from "../jellyfin-cache-refresher.js";
import { createJellyfinClient } from "../jellyfin-client.js";
import { refreshOwnedJellyfinEpisodeCache } from "../jellyfin-episode-cache-refresher.js";
import { readOwnedJellyfinObservation } from "../jellyfin-evidence-repository.js";

const schema = new SqliteSchemaFixture();
beforeAll(() => schema.initialize(), 60_000);
afterAll(() => schema.dispose());

async function setup(version = "12.4.0") {
	const dir = mkdtempSync(join(tmpdir(), "jellyfin-saved-read-"));
	const db = join(dir, "config.db");
	schema.copyTo(db);
	let prisma = createTestPrismaClient(db);
	onTestFinished(async () => {
		vi.unstubAllGlobals();
		await prisma.$disconnect();
		rmSync(dir, { recursive: true, force: true });
	});
	const userId = "fixture-owner";
	const key = "fixture-access-only";
	const encryptor = new Encryptor("d".repeat(64));
	const warnings = vi.fn();
	const log = {
		info: vi.fn(),
		warn: warnings,
		error: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
	} as unknown as FastifyBaseLogger;
	const server = { Id: "fixture-server", ServerName: "Synthetic", Version: version };
	const series = Array.from({ length: 8 }, (_, i) => ({
		Id: `series-${i}`,
		Name: `Series ${i}`,
		Type: "Series",
		ProviderIds: { Tmdb: String(100 + i) },
		UserData: { IsFavorite: i === 0, Played: i === 0, PlayCount: i === 0 ? 2 : 0 },
	}));
	const seasons = series.slice(0, 7).map((parent, i) => ({
		Id: `season-${i}`,
		Name: "Season",
		Type: "Season",
		SeriesId: parent.Id,
	}));
	const resume: {
		Id: string;
		Name: string;
		Type: string;
		ProviderIds: { Tmdb: string };
		SeriesId?: string;
	}[] = structuredClone(series);
	const nextUp: typeof resume = [];
	const page = (Items: unknown[]) => ({ Items, TotalRecordCount: Items.length, StartIndex: 0 });
	const requests: string[] = [];
	const rejected: string[] = [];
	const upstream = {
		duplicateName: false,
		primaryName: "Local",
		aliasName: "local",
		revoked: false,
		missingParent: false,
		changedView: false,
	};
	const episodeReads: Array<string | null> = [];
	// The page worker has its own fetch. Keep its sole endpoint on loopback
	// and verify the same saved authorization as the discovery client.
	const receiver = createServer((request, response) => {
		const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
		if (
			request.method !== "GET" ||
			request.headers.authorization?.startsWith(`MediaBrowser Token="${key}"`) !== true ||
			pathname !== "/Users/viewer/Items" ||
			searchParams.get("IncludeItemTypes") !== "Episode" ||
			searchParams.get("StartIndex") !== "0" ||
			searchParams.has("api_key") ||
			request.headers["x-emby-token"]
		) {
			rejected.push("unexpected worker request");
			response.writeHead(400).end();
			return;
		}
		episodeReads.push(searchParams.get("ParentId"));
		response.writeHead(200, { "content-type": "application/json", connection: "close" });
		response.end(
			JSON.stringify(
				page([
					{
						Id: "private-episode",
						Name: "private-title",
						Type: "Series",
						UserData: { Played: true },
					},
				]),
			),
		);
	});
	await new Promise<void>((resolve, reject) =>
		receiver.once("error", reject).listen(0, "127.0.0.1", resolve),
	);
	onTestFinished(
		() =>
			new Promise<void>((resolve, reject) => {
				receiver.close((error) => (error ? reject(error) : resolve()));
				receiver.closeAllConnections();
			}),
	);
	const address = receiver.address();
	if (!address || typeof address === "string") throw Error("expected bound loopback");
	const baseUrl = `http://127.0.0.1:${address.port}`;
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const { origin, pathname, searchParams } = new URL(request.url);
		requests.push(pathname);
		if (
			origin === "https://seerr.example.test" &&
			request.method === "GET" &&
			pathname === "/api/v1/request" &&
			request.headers.get("X-Api-Key") === "fake-seerr"
		) {
			const dates = {
				createdAt: "2024-01-01T00:00:00.000Z",
				updatedAt: "2024-01-02T00:00:00.000Z",
			};
			return Response.json({
				pageInfo: { pages: 1, results: 1, page: 1, pageSize: 100 },
				results: [
					{
						id: 77,
						type: "tv",
						is4k: false,
						media: { id: 77, tmdbId: 100, mediaType: "tv", status: 5, ...dates },
						status: 5,
						requestedBy: {
							id: 9,
							displayName: "Local",
							permissions: 0,
							requestCount: 1,
							userType: 1,
							...dates,
						},
						...dates,
					},
				],
			});
		}

		if (
			origin === "https://sonarr.example.test" &&
			request.method === "GET" &&
			pathname === "/api/v3/series/100" &&
			request.headers.get("X-Api-Key") === "fixture-sonarr-only"
		) {
			return Response.json({
				id: 100,
				title: "TV 100",
				year: 2021,
				path: "/series/TV 100",
				monitored: true,
				tvdbId: 1000,
				tmdbId: 100,
				statistics: { episodeFileCount: 7, sizeOnDisk: 5000 },
			});
		}
		if (
			origin !== baseUrl ||
			request.method !== "GET" ||
			request.headers.has("X-Emby-Token") ||
			request.headers.has("X-Emby-Authorization") ||
			searchParams.has("api_key")
		) {
			rejected.push("unexpected request");
			return new Response(null, { status: 400 });
		}
		if (pathname === "/System/Info/Public") return Response.json(server);
		if (!request.headers.get("Authorization")?.startsWith(`MediaBrowser Token="${key}"`)) {
			rejected.push("unexpected authentication");
			return new Response(null, { status: 401 });
		}
		if (pathname === "/System/Info") return Response.json(server);
		if (upstream.revoked) return new Response(null, { status: 401 });
		switch (
			upstream.duplicateName ? pathname.replace("/Users/alias/", "/Users/viewer/") : pathname
		) {
			case "/Sessions":
				return Response.json([]);
			case "/Users":
				return Response.json([
					{ Id: "viewer", Name: upstream.primaryName },
					...(upstream.duplicateName ? [{ Id: "alias", Name: upstream.aliasName }] : []),
				]);
			case "/Users/viewer/Views":
				return Response.json(
					page([
						{
							Id: upstream.changedView ? "second-view" : "shows",
							Name: "Series",
							Type: "CollectionFolder",
							CollectionType: "tvshows",
						},
						{
							Id: "collections",
							Name: "Collections",
							Type: "CollectionFolder",
							CollectionType: "boxsets",
						},
					]),
				);
			case "/Users/viewer/Items":
				if (searchParams.get("ParentId") !== "shows") rejected.push("unexpected library");
				return Response.json(page(series));
			case "/Users/viewer/Items/Resume":
				return Response.json(
					page([
						...seasons.map((season, index) =>
							upstream.missingParent && index === 0 ? { ...season, SeriesId: undefined } : season,
						),
						...resume,
					]),
				);
			case "/Shows/NextUp":
				return Response.json(page(nextUp));
			default:
				rejected.push("unexpected route");
				return new Response(null, { status: 404 });
		}
	});
	expect(await testServiceConnection(baseUrl, key, "jellyfin")).toMatchObject({
		success: true,
		version,
	});
	await prisma.user.create({ data: { id: userId, username: "test" } });
	const credential = encryptor.encrypt(key);
	const { id } = await prisma.serviceInstance.create({
		data: {
			userId,
			baseUrl,
			service: "JELLYFIN",
			label: "Fixture",
			encryptedApiKey: credential.value,
			encryptionIv: credential.iv,
			expectedIdentity: server.Id,
			identityKind: "JELLYFIN_SERVER_ID",
			identityStatus: "VERIFIED",
			identityVerifiedAt: new Date(),
		},
	});
	const arrCredential = encryptor.encrypt("fixture-sonarr-only");
	const arr = await prisma.serviceInstance.create({
		data: {
			userId,
			service: "SONARR",
			label: "Fixture Sonarr",
			baseUrl: "https://sonarr.example.test",
			encryptedApiKey: arrCredential.value,
			encryptionIv: arrCredential.iv,
		},
	});
	for (const tmdbId of [100, 999]) {
		await prisma.libraryCache.create({
			data: {
				instanceId: arr.id,
				arrItemId: tmdbId,
				itemType: "series",
				title: `TV ${tmdbId}`,
				year: 2021,
				monitored: true,
				hasFile: true,
				sizeOnDisk: 5000,
				data: JSON.stringify({
					id: tmdbId,
					instanceId: arr.id,
					type: "series",
					monitored: true,
					_arrDashboardSource: { serviceFingerprint: createArrServiceFingerprint(arr) },
					service: "sonarr",
					remoteIds: { tmdbId },
					path: `/series/TV ${tmdbId}`,
				}),
				cachedAt: new Date(),
				arrAddedAt: new Date("2021-07-01T00:00:00.000Z"),
			},
		});
	}
	await prisma.libraryCleanupConfig.create({
		data: {
			userId,
			enabled: true,
			requireApproval: true,
			dryRunMode: true,
			rules: {
				create: {
					priority: 1,
					enabled: true,
					id: "fixture-deck-rule",
					name: "Continue Watching",
					ruleType: "jellyfin_on_deck",
					parameters: JSON.stringify({ isDeck: true }),
					serviceFilter: JSON.stringify(["SONARR"]),
					targetScope: "series",
					action: "unmonitor",
				},
			},
		},
	});
	await prisma.$disconnect();
	prisma = createTestPrismaClient(db);
	const instance = await prisma.serviceInstance.findUniqueOrThrow({ where: { id } });
	const client = createJellyfinClient(encryptor, instance, log);
	expect(await client.getSessions()).toEqual([]);
	const refresh = () => refreshOwnedJellyfinCache({ prisma, instance, encryptor, log });
	expect(await refresh()).toMatchObject({ complete: true, errors: 0, upserted: 8 });
	const read = () =>
		prisma.jellyfinCache.findMany({ where: { instanceId: id }, orderBy: { id: "asc" } });
	const rows = await read();
	expect(rows).toHaveLength(8);
	expect(rows.every((row) => row.onDeck)).toBe(true);
	expect(requests).toEqual(
		expect.arrayContaining([
			"/System/Info",
			"/Users",
			"/Sessions",
			"/Users/viewer/Items/Resume",
			"/Shows/NextUp",
		]),
	);
	return {
		series,
		resume,
		seasons,
		nextUp,
		upstream,
		credential,
		rows,
		read,
		requests,
		rejected,
		refresh,
		client,
		instance,
		prisma,
		encryptor,
		userId,
		id,
		baseUrl,
		key,
		log,
		warnings,
		episodeReads,
	};
}

it("loads saved Jellyfin 12.4 credentials across restart and keeps an unauthorized read out of Cleanup", async () => {
	const {
		upstream,
		credential,
		rows,
		read,
		requests,
		rejected,
		refresh,
		client,
		prisma,
		encryptor,
		userId,
		id,
		baseUrl,
		key,
		log,
	} = await setup();
	const deps = { prisma, encryptor, arrClientFactory: new ArrClientFactory(encryptor), log };
	const preview = () => executeCleanupPreview(deps, userId);
	const reads = requests.length;
	// The aggregate is deliberately partial (watch counts only prove a lower bound).
	const mutation = () =>
		readOwnedJellyfinObservation({
			prisma,
			userId,
			instanceId: id,
			cacheType: "jellyfin",
			mode: "mutation",
			now: new Date(),
		});
	expect(await mutation()).toMatchObject({
		available: false,
		mutationAvailable: false,
		authority: null,
		rows: [],
	});
	const healthy = await preview();
	const expected = {
		isDryRun: true,
		itemsEvaluated: 2,
		itemsFlagged: 0,
		itemsRemoved: 0,
		itemsUnmonitored: 0,
		itemsFilesDeleted: 0,
		details: [],
		previewSelection: { total: 0, selectedFresh: 0 },
		prefetchHealth: { jellyfin: "failed" },
	};
	for (const result of [healthy, await executeCleanupRun(deps, userId)]) {
		expect(result).toMatchObject(expected);
		expect(result.warnings).toContainEqual(expect.stringContaining("1 on Continue Watching"));
		expect(buildCleanupNotification(result)).toBeUndefined();
	}
	expect(await mutation()).toMatchObject({
		available: false,
		mutationAvailable: false,
		authority: null,
		rows: [],
	});
	// No selection means no need to contact Sonarr, even for the scheduled dry run.
	expect(requests).toHaveLength(reads);

	const withheld = async () => {
		const result = await preview();
		expect(result).toMatchObject({ itemsFlagged: 0, prefetchHealth: { jellyfin: "failed" } });
		expect(
			result.warnings?.some((text) => text.startsWith("Jellyfin dry-run evidence")) ?? false,
		).toBe(false);
	};
	const changeRule = (ruleType: string, parameters: Record<string, unknown>) =>
		prisma.libraryCleanupRule.update({
			where: { id: "fixture-deck-rule" },
			data: { ruleType, parameters: JSON.stringify(parameters) },
		});
	// A missing row in Sonarr's peer library is not a negative on-deck fact.
	await changeRule("jellyfin_on_deck", { isDeck: false });
	await withheld();
	await changeRule("jellyfin_watch_count", { operator: "less_than", count: 2 });
	await withheld();
	await changeRule("jellyfin_on_deck", { isDeck: true });
	// Even a preview must not predict an eligible live cleanup from this data.
	await prisma.libraryCleanupConfig.update({ where: { userId }, data: { dryRunMode: false } });
	await withheld();
	await prisma.libraryCleanupConfig.update({ where: { userId }, data: { dryRunMode: true } });
	const duplicate = await prisma.serviceInstance.create({
		data: {
			userId,
			service: "JELLYFIN",
			label: "Another provider",
			baseUrl: "https://other.example.test",
			encryptedApiKey: credential.value,
			encryptionIv: credential.iv,
		},
	});
	await withheld();
	await prisma.serviceInstance.update({ where: { id: duplicate.id }, data: { enabled: false } });
	const statusKey = { instanceId_cacheType: { instanceId: id, cacheType: "jellyfin" } };
	const stored = await prisma.cacheRefreshStatus.findUniqueOrThrow({ where: statusKey });
	await prisma.cacheRefreshStatus.update({
		where: statusKey,
		data: { lastAttemptAt: new Date(stored.lastRefreshedAt!.getTime() - 10) },
	});
	await withheld();
	await prisma.cacheRefreshStatus.update({
		where: statusKey,
		data: { lastAttemptAt: stored.lastAttemptAt },
	});
	expect(requests).toHaveLength(reads);
	expect(await preview()).toMatchObject(expected);

	// A protected connection check is not a promise that later endpoints allow access.
	upstream.revoked = true;
	expect((await testServiceConnection(baseUrl, key, "jellyfin")).success).toBe(true);
	await expect(client.getSessions()).rejects.toThrow();
	const failure = await refresh();
	expect(failure.complete).not.toBe(true);
	expect(failure.errors).toBeGreaterThan(0);
	expect(await read()).toEqual(rows);
	const unavailable = await preview();
	expect(unavailable).toMatchObject({
		isDryRun: true,
		itemsFlagged: 0,
		itemsRemoved: 0,
		itemsUnmonitored: 0,
		itemsFilesDeleted: 0,
	});
	expect(JSON.stringify(unavailable.warnings)).toMatch(/jellyfin/i);
	expect(unavailable.prefetchHealth?.jellyfin).toBe("failed");
	upstream.revoked = false;
	upstream.missingParent = true;
	expect((await refresh()).complete).toBe(false);
	await withheld();
	expect(rejected).toEqual([]);
	expect(JSON.stringify([healthy, unavailable, failure])).not.toContain(key);
}, 30_000);

it.each(["changed view", "bad first row"] as const)(
	"separates episode plan and item failures with a TV and a Collections view (%s)",
	async (state) => {
		const {
			upstream,
			instance,
			prisma,
			encryptor,
			log,
			warnings,
			episodeReads,
			rejected,
			read,
			rows,
		} = await setup();
		upstream.changedView = state === "changed view";
		warnings.mockClear();
		const result = await refreshOwnedJellyfinEpisodeCache({ prisma, instance, encryptor, log });
		const calls = warnings.mock.calls;
		expect(episodeReads).toEqual(upstream.changedView ? [] : ["shows"]);
		expect(calls).toContainEqual([
			expect.objectContaining({
				category: upstream.changedView ? "scope-plan-failed" : "episode-row-invariant",
			}),
			upstream.changedView
				? "Jellyfin episode refresh pre-page dependency unavailable"
				: "Jellyfin episode page unavailable",
		]);
		expect(JSON.stringify(calls)).not.toMatch(
			/private-episode|private-title|second-view|fixture-access-only/,
		);
		expect(result).toMatchObject({ complete: false, errors: 1, upserted: 0 });
		expect(await read()).toEqual(rows);
		expect(await prisma.jellyfinEpisodeCache.count()).toBe(0);
		expect(await prisma.jellyfinEpisodeObservationStage.count()).toBe(0);
		if (!upstream.changedView) {
			expect(log.info).toHaveBeenCalledWith(
				expect.objectContaining({
					stage: "provider-read",
					state: "failed",
					providerFailureKind: "episode-row-invariant",
					httpStatus: 200,
				}),
				"Jellyfin episode work stage",
			);
		}
		expect(rejected).toEqual([]);
	},
	30_000,
);

function cleanupDeps({ prisma, encryptor, log }: Awaited<ReturnType<typeof setup>>) {
	return { prisma, encryptor, arrClientFactory: new ArrClientFactory(encryptor), log };
}

it("retains the ordinary provider evidence when all five domains are complete", async () => {
	const fixture = await setup();
	const { prisma, userId, id } = fixture;
	const where = { instanceId_cacheType: { instanceId: id, cacheType: "jellyfin" } };
	const stored = await prisma.cacheRefreshStatus.findUniqueOrThrow({ where });
	const metadata = JSON.parse(stored.generationMetadata!);
	for (const domain of metadata.coverageReceipt.domains) {
		if (!["watch-count", "watch-attribution"].includes(domain.domain)) continue;
		domain.evidence = "complete";
		domain.valueSemantics = "exact";
	}
	await prisma.cacheRefreshStatus.update({
		where,
		data: { generationMetadata: JSON.stringify(metadata) },
	});
	expect(
		await readOwnedJellyfinObservation({
			prisma,
			userId,
			instanceId: id,
			cacheType: "jellyfin",
			mode: "mutation",
			now: new Date(),
		}),
	).toMatchObject({
		available: true,
		mutationAvailable: true,
		providerStatus: { availability: "current" },
	});
	for (const run of [executeCleanupPreview, executeCleanupRun]) {
		const result = await run(cleanupDeps(fixture), userId);
		expect(result).toMatchObject({
			itemsFlagged: 1,
			providerEvidence: {
				sources: [
					{ service: "JELLYFIN", cacheType: "jellyfin", generationId: stored.generationId },
				],
			},
		});
		expect(JSON.stringify(result.warnings)).not.toMatch(/Jellyfin dry-run evidence/i);
	}
});

it("counts enabled peers again in the evidence transaction when an instance is enabled after planning", async () => {
	const fixture = await setup();
	const { prisma, credential, userId } = fixture;
	const other = await prisma.serviceInstance.create({
		data: {
			userId,
			service: "EMBY",
			enabled: false,
			label: "Additional",
			baseUrl: "https://second.example.test",
			encryptedApiKey: credential.value,
			encryptionIv: credential.iv,
		},
	});
	let changed = false;
	const changing = prisma.$extends({
		query: {
			serviceInstance: {
				async findMany({ args, query }) {
					const rows = await query(args);
					if (!changed && args.where?.userId === userId && !args.select && !args.where?.service) {
						changed = true;
						await prisma.serviceInstance.update({
							where: { id: other.id },
							data: { enabled: true },
						});
					}
					return rows;
				},
			},
		},
	});
	const result = await executeCleanupPreview(
		{ ...cleanupDeps(fixture), prisma: changing as unknown as typeof prisma },
		userId,
	);
	expect(changed).toBe(true);
	expect(result).toMatchObject({ itemsFlagged: 0, prefetchHealth: { jellyfin: "failed" } });
});

it("keeps older mapped observations readable but does not grant them the new preview", async () => {
	const fixture = await setup();
	const { prisma, userId, id } = fixture;
	await prisma.cacheRefreshStatus.update({
		where: { instanceId_cacheType: { instanceId: id, cacheType: "jellyfin" } },
		data: { generationId: "bc0b4728-5749-4937-9e0b-91fc04e01839" },
	});
	expect(
		await readOwnedJellyfinObservation({
			prisma,
			userId,
			instanceId: id,
			cacheType: "jellyfin",
			mode: "display",
			now: new Date(),
		}),
	).toMatchObject({ available: true, providerStatus: { availability: "partial" } });
	expect(await executeCleanupPreview(cleanupDeps(fixture), userId)).toMatchObject({
		itemsFlagged: 0,
		prefetchHealth: { jellyfin: "failed" },
	});
});

it.each([
	"malformed ID",
	"conflicting ID",
	"wrong media type",
	"different resume ID",
	"invalid resume ID",
] as const)("excludes %s in a fresh mapped preview", async (cause) => {
	const fixture = await setup();
	const { series, resume, userId, refresh } = fixture;
	if (cause === "malformed ID") series[0]!.ProviderIds.Tmdb = "100x";
	if (cause === "conflicting ID") Object.assign(series[0]!.ProviderIds, { tmdb: "999" });
	if (cause === "wrong media type") resume[0]!.Type = "Movie";
	if (cause === "different resume ID") resume[0]!.ProviderIds.Tmdb = "999";
	if (cause === "invalid resume ID") resume[0]!.ProviderIds.Tmdb = "100x";
	await refresh();
	expect(await executeCleanupPreview(cleanupDeps(fixture), userId)).toMatchObject({
		itemsFlagged: 0,
		prefetchHealth: { jellyfin: "failed" },
	});
});

it.each(["consistent", "different parent", "parent collision", "different child kind"] as const)(
	"checks an Episode across Resume and NextUp (%s)",
	async (kind) => {
		const fixture = await setup();
		const { seasons, resume, nextUp, refresh, userId, read } = fixture;
		seasons.length = 0;
		resume.length = 0;
		const episode = {
			Id: kind === "parent collision" ? "series-2" : "episode-0",
			Name: "Episode 0",
			Type: "Episode",
			SeriesId: "series-0",
			ProviderIds: { Tmdb: "9999" },
		};
		resume.push(episode);
		nextUp.push({
			...episode,
			Type: kind === "different child kind" ? "Season" : "Episode",
			SeriesId: kind === "different parent" ? "series-1" : "series-0",
		});
		const result = await refresh();
		const consistent = kind === "consistent";
		const preview = await executeCleanupPreview(cleanupDeps(fixture), userId);
		expect(preview).toMatchObject({
			isDryRun: true,
			itemsFlagged: 0,
			prefetchHealth: { jellyfin: "failed" },
		});
		expect(preview.warnings?.some((text) => text.includes("1 on Continue Watching")) ?? false).toBe(
			consistent,
		);
		expect(result.complete).toBe(consistent);
		if (consistent)
			expect((await read()).filter((row) => row.onDeck).map((row) => row.tmdbId)).toEqual([100]);
	},
);

it("shows positive Jellyfin evidence in a configured dry run without selecting incomplete items", async () => {
	const f = await setup("10.11.11");
	const { prisma, userId, id } = f;
	let reads = 0;
	const counted = prisma.$extends({
		query: {
			jellyfinCache: {
				async findMany({ args, query }) {
					reads++;
					return query(args);
				},
			},
		},
	});
	const deps = { ...cleanupDeps(f), prisma: counted as unknown as typeof prisma };
	const saved = await prisma.libraryCleanupRule.findUniqueOrThrow({
		where: { id: "fixture-deck-rule" },
	});
	const configId = saved.configId;
	const rule = (ruleType: string, parameters: Record<string, unknown>, retentionMode = false) => ({
		configId,
		name: ruleType,
		ruleType,
		parameters: JSON.stringify(parameters),
		retentionMode,
		priority: 1,
		enabled: true,
		serviceFilter: JSON.stringify(["SONARR"]),
		targetScope: "series",
		action: "unmonitor",
	});
	const rating = rule("jellyfin_user_rating", { operator: "greater_than", rating: 9.5 }, true);
	const viewer = rule("jellyfin_watched_by", { operator: "includes_any", userNames: ["Local"] });
	const requester = {
		...rule("seerr_requester_watched", {}),
		operator: "AND",
		conditions: JSON.stringify([
			{ ruleType: "seerr_requester_watched", parameters: {} },
			{ ruleType: "age", parameters: { operator: "older_than", days: 1 } },
		]),
	};
	const credential = f.encryptor.encrypt("fake-seerr");
	await prisma.serviceInstance.create({
		data: {
			userId,
			service: "SEERR",
			label: "Seerr",
			baseUrl: "https://seerr.example.test",
			encryptedApiKey: credential.value,
			encryptionIv: credential.iv,
		},
	});
	const change = async (
		...rules: Array<
			typeof viewer & { instanceFilter?: string; operator?: string; conditions?: string }
		>
	) => {
		await prisma.libraryCleanupRule.deleteMany({ where: { configId } });
		for (const [i, r] of rules.entries())
			await prisma.libraryCleanupRule.create({ data: { ...r, priority: i + 1 } });
	};
	const check = async (run: typeof executeCleanupPreview) => {
		const result = await run(deps, userId);
		expect(result).toMatchObject({
			isDryRun: true,
			itemsFlagged: 0,
			itemsRemoved: 0,
			itemsUnmonitored: 0,
			itemsFilesDeleted: 0,
			details: [],
			prefetchHealth: { plex: "skipped", jellyfin: "failed" },
		});
		expect(result.previewSelection?.total).toBe(0);
		const info = result.warnings?.find((s) => s.startsWith("Jellyfin dry-run evidence"));
		if (info) expect(info).not.toMatch(/Local|fixture-owner|private-title|api.key/i);
		return info;
	};
	await change(rating);
	expect(await check(executeCleanupPreview)).toContain("1 with a confirmed favorite");
	expect(reads).toBe(1);
	await change(viewer);
	reads = 0;
	expect(await check(executeCleanupPreview)).toContain("1 with a matching viewer");
	expect(reads).toBe(1);
	const sonarr = await prisma.serviceInstance.findFirstOrThrow({
		where: { userId, service: "SONARR" },
	});
	const target = await prisma.libraryCache.findFirstOrThrow({
		where: { instanceId: sonarr.id, arrItemId: 100 },
	});
	const duplicate = await prisma.libraryCache.create({
		data: {
			instanceId: sonarr.id,
			arrItemId: 555,
			itemType: "series",
			title: "A second library copy",
			data: JSON.stringify({ ...JSON.parse(target.data), id: 555, path: "/other/root" }),
		},
	});
	expect.soft(await check(executeCleanupPreview), "multiple library copies").toBeUndefined();
	const deck = rule("jellyfin_on_deck", { isDeck: true });
	for (const stale of [duplicate, target] as const) {
		await prisma.libraryCache.update({
			where: { id: stale.id },
			data: {
				data: JSON.stringify({
					...JSON.parse(stale.data),
					_arrDashboardSource: { serviceFingerprint: "stale" },
				}),
			},
		});
		await change(viewer);
		expect.soft(await check(executeCleanupPreview), "stale viewer copy").toBeUndefined();
		await change(deck);
		expect.soft(await check(executeCleanupPreview), "stale Continue Watching copy").toBeUndefined();
		await prisma.libraryCache.update({ where: { id: stale.id }, data: { data: stale.data } });
	}
	const qui = await prisma.serviceInstance.create({
		data: {
			userId,
			service: "QUI",
			label: "Protected copies",
			baseUrl: "https://qui.example.test",
			encryptedApiKey: credential.value,
			encryptionIv: credential.iv,
		},
	});
	await prisma.libraryCleanupConfig.update({
		where: { userId },
		data: { respectQuiSeeding: true },
	});
	for (const torrentState of ["seeding", "downloading"]) {
		await prisma.libraryCache.update({ where: { id: duplicate.id }, data: { torrentState } });
		for (const candidate of [deck, viewer]) {
			await change(candidate);
			expect.soft(await check(executeCleanupPreview), torrentState).toBeUndefined();
		}
	}
	await prisma.serviceInstance.update({ where: { id: qui.id }, data: { enabled: false } });
	await prisma.libraryCache.delete({ where: { id: duplicate.id } });
	expect(await check(executeCleanupPreview)).toContain("1 with a matching viewer");
	for (const altered of [
		{ id: 999 },
		{ instanceId: "other" },
		{ service: "radarr" },
		{ type: "movie" },
		{ _arrDashboardSource: null },
	]) {
		await prisma.libraryCache.update({
			where: { id: target.id },
			data: { data: JSON.stringify({ ...JSON.parse(target.data), ...altered }) },
		});
		expect
			.soft(await check(executeCleanupPreview), `inconsistent ${Object.keys(altered)[0]}`)
			.toBeUndefined();
	}
	await prisma.libraryCache.update({ where: { id: target.id }, data: { data: target.data } });
	await prisma.serviceInstance.update({
		where: { id: sonarr.id },
		data: { baseUrl: "https://replacement.example.test", connectionGeneration: { increment: 1 } },
	});
	expect.soft(await check(executeCleanupPreview), "repointed instance").toBeUndefined();
	await prisma.serviceInstance.update({
		where: { id: sonarr.id },
		data: { baseUrl: sonarr.baseUrl, connectionGeneration: { increment: 1 } },
	});
	await prisma.serviceInstance.update({ where: { id: sonarr.id }, data: { enabled: false } });
	const excluded = await executeCleanupPreview(deps, userId);
	expect(excluded.warnings?.some((s) => s.startsWith("Jellyfin dry-run evidence")) ?? false).toBe(
		false,
	);
	expect(excluded.itemsFlagged).toBe(0);
	await prisma.serviceInstance.update({ where: { id: sonarr.id }, data: { enabled: true } });
	await change(requester);
	expect(await check(executeCleanupPreview)).toBeUndefined();
	await change(rating, viewer, requester);
	for (const run of [executeCleanupPreview, executeCleanupRun]) {
		const info = await check(run);
		expect(info).toContain("1 with a matching viewer");
		expect(info).toContain("1 with a confirmed favorite");
		expect(info).toContain("incomplete");
	}
	expect(f.requests.filter((path) => path === "/api/v1/request")).toHaveLength(6);
	await change(
		rule("jellyfin_watched_by", { operator: "excludes_all", userNames: ["Missing"] }),
		rule("jellyfin_user_rating", { operator: "unrated" }, true),
	);
	expect(await check(executeCleanupPreview)).toBeUndefined();
	await change(
		{ ...viewer, instanceFilter: JSON.stringify(["not-in-scope"]) },
		rule("jellyfin_watched_by", { operator: "includes_any", userNames: ["Other"] }),
	);
	expect(await check(executeCleanupPreview)).toBeUndefined();
	await change(viewer);
	const where = { instanceId_cacheType: { instanceId: id, cacheType: "jellyfin" } };
	const original = await prisma.cacheRefreshStatus.findUniqueOrThrow({ where });
	await prisma.cacheRefreshStatus.update({
		where,
		data: { generationId: "jellyfin-mapped-v2-previous" },
	});
	expect(await check(executeCleanupPreview)).toBeUndefined();
	await prisma.cacheRefreshStatus.update({
		where,
		data: {
			generationId: original.generationId,
			lastAttemptAt: new Date(),
			lastAttemptResult: "error",
		},
	});
	reads = 0;
	expect(await check(executeCleanupPreview)).toBeUndefined();
	expect(reads, "failed attempt").toBe(0);
	await prisma.cacheRefreshStatus.update({
		where,
		data: { lastAttemptAt: original.lastAttemptAt, lastAttemptResult: original.lastAttemptResult },
	});
	expect(await check(executeCleanupPreview)).toBeDefined();
	f.upstream.duplicateName = true;
	expect(await f.refresh()).toMatchObject({ complete: true, errors: 0 });
	expect(await check(executeCleanupPreview)).toBeUndefined();
	// The raw lowercase keys collide even though NFKC then lowercase differs.
	f.upstream.primaryName = "\u03f9";
	f.upstream.aliasName = "\u03f2";
	await change(rule("jellyfin_watched_by", { operator: "includes_any", userNames: ["\u03f2"] }));
	expect(await f.refresh()).toMatchObject({ complete: true, errors: 0 });
	expect.soft(await check(executeCleanupPreview), "distinct comparison keys").toBeUndefined();
	f.upstream.primaryName = "Local";
	await change(viewer);
	f.upstream.duplicateName = false;
	f.series.push({ ...f.series[0]!, Id: "same-title-different-edition" });
	expect(await f.refresh()).toMatchObject({ complete: true, errors: 0 });
	expect(await check(executeCleanupPreview)).toBeUndefined();
	f.series.pop();
	expect(await f.refresh()).toMatchObject({ complete: true, errors: 0 });
	expect(await check(executeCleanupPreview)).toBeDefined();
	await prisma.libraryCleanupConfig.update({ where: { userId }, data: { dryRunMode: false } });
	const livePreview = await executeCleanupPreview(deps, userId);
	expect(livePreview.itemsFlagged).toBe(0);
	expect(livePreview.warnings?.some((w) => w.startsWith("Jellyfin dry-run evidence"))).toBe(false);
	expect(await prisma.libraryCleanupApproval.count()).toBe(0);
	expect(f.rejected).toEqual([]);
}, 60_000);

it("keeps the full Jellyfin authority recheck and avoids extra scans on refusal", async () => {
	const f = await setup("10.11.11");
	const { prisma, userId, id } = f;
	await prisma.libraryCleanupRule.update({
		where: { id: "fixture-deck-rule" },
		data: {
			ruleType: "jellyfin_user_rating",
			parameters: JSON.stringify({ operator: "greater_than", rating: 9.5 }),
			retentionMode: true,
		},
	});
	const where = { instanceId_cacheType: { instanceId: id, cacheType: "jellyfin" } };
	const original = await prisma.cacheRefreshStatus.findUniqueOrThrow({ where });
	// A deliberately complete control. The provider fixture produces partial watch coverage.
	const metadata = JSON.parse(original.generationMetadata!);
	for (const domain of metadata.coverageReceipt.domains) {
		if (domain.domain === "watch-count" || domain.domain === "watch-attribution") {
			domain.evidence = "complete";
			domain.valueSemantics = "exact";
		}
	}
	await prisma.cacheRefreshStatus.update({
		where,
		data: { generationMetadata: JSON.stringify(metadata) },
	});
	let reads = 0;
	let simulateDrift = false;
	const counted = prisma.$extends({
		query: {
			jellyfinCache: {
				async findMany({ args, query }) {
					reads++;
					const page = await query(args);
					if (simulateDrift && reads === 2 && page[0]) {
						page[0].watchCount = (page[0].watchCount ?? 0) + 1;
					}
					return page;
				},
			},
		},
	});
	const deps = { ...cleanupDeps(f), prisma: counted as unknown as typeof prisma };
	const check = async (health: "ok" | "failed", expectedReads: number) => {
		reads = 0;
		const p = await executeCleanupPreview(deps, userId);
		expect(p.prefetchHealth?.jellyfin).toBe(health);
		expect(p.itemsFlagged).toBe(0);
		expect(p.warnings?.some((w) => w.startsWith("Jellyfin dry-run evidence")) ?? false).toBe(false);
		expect(reads).toBe(expectedReads);
	};
	// Complete receipts must still revalidate the ordinary policy snapshot.
	await check("ok", 2);
	simulateDrift = true;
	await check("failed", 2);
	simulateDrift = false;
	await prisma.cacheRefreshStatus.update({
		where,
		data: { generationMetadata: original.generationMetadata },
	});
	const count = await prisma.jellyfinCache.count({ where: { instanceId: id } });
	await prisma.jellyfinCache.createMany({
		data: Array.from({ length: 501 - count }, (_, i) => ({
			instanceId: id,
			tmdbId: 10000 + i,
			mediaType: "series",
			libraryId: "unknown",
			libraryName: "Fixture",
			watchedByUsers: "[]",
			collections: "[]",
		})),
	});
	// The extra page does not match the receipt. Do not scan it twice.
	await check("failed", 2);
	await prisma.cacheRefreshStatus.update({
		where,
		data: { lastAttemptAt: new Date(), lastAttemptResult: "error" },
	});
	await check("failed", 0);
	expect(await prisma.libraryCleanupApproval.count()).toBe(0);
	expect(f.rejected).toEqual([]);
}, 60000);
