import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HistoryService, historyResponseV2Schema } from "@arr/shared";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { LidarrClient, ProwlarrClient, RadarrClient, ReadarrClient, SonarrClient } from "arr-sdk";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../../generated/prisma/client.js";
import { historyRoutes } from "../../../routes/dashboard/history-routes.js";
import type { ArrClient } from "../../arr/client-factory.js";
import { Encryptor } from "../../auth/encryption.js";
import { normalizeHistoryObservation } from "../../dashboard/history-utils.js";
import { collectHistoryObservationsForOwner } from "../history-collector.js";
import { parseHistoryReadQuery } from "../history-read-contract.js";
import { readHistoryRepository } from "../history-read-repository.js";

const OWNER_ID = "history-five-provider-owner";
const DATABASE_KEY = "a".repeat(64);
const SYNTHETIC_CREDENTIAL = "encrypted-looking-history-credential";
const SYNTHETIC_URL = "http://history-five-provider.invalid";
const PRIVATE_SENTINEL = "private-provider-error-sentinel";
const PRIVATE_PAYLOAD = "raw-private-provider-payload-sentinel";
const SONARR_ID = "history-five-sonarr";

const SERVICES = [
	{ id: "history-five-lidarr", service: "lidarr", type: "LIDARR" },
	{ id: "history-five-prowlarr", service: "prowlarr", type: "PROWLARR" },
	{ id: "history-five-radarr", service: "radarr", type: "RADARR" },
	{ id: "history-five-readarr", service: "readarr", type: "READARR" },
	{ id: "history-five-sonarr", service: "sonarr", type: "SONARR" },
] as const satisfies readonly { id: string; service: HistoryService; type: string }[];

type ServiceFixture = (typeof SERVICES)[number];

function rawRecord(
	fixture: ServiceFixture,
	providerEventId: number,
	eventDate: string,
): Record<string, unknown> {
	const common = {
		id: providerEventId,
		date: eventDate,
		eventType: "Downloaded",
		title: `Synthetic ${fixture.service} observation`,
		sourceTitle: `Synthetic ${fixture.service} source`,
		downloadClient: "synthetic-client",
		protocol: "torrent",
		privatePayload: PRIVATE_PAYLOAD,
		error: PRIVATE_SENTINEL,
	};
	switch (fixture.service) {
		case "sonarr":
			return {
				...common,
				seriesId: 10,
				episodeId: 20,
				series: { id: 10, title: "Synthetic Series", titleSlug: "synthetic-series" },
				episode: { id: 20 },
			};
		case "radarr":
			return {
				...common,
				movieId: 30,
				movie: { id: 30, title: "Synthetic Movie", titleSlug: "synthetic-movie" },
			};
		case "prowlarr":
			return {
				...common,
				indexerId: 40,
				data: { releaseTitle: "Synthetic Release", indexer: "Synthetic Indexer" },
			};
		case "lidarr":
			return {
				...common,
				artistId: 50,
				albumId: 60,
				trackId: 70,
				artist: { id: 50, artistName: "Synthetic Artist" },
				album: { id: 60, title: "Synthetic Album" },
				track: { id: 70 },
			};
		case "readarr":
			return {
				...common,
				authorId: 80,
				bookId: 90,
				author: { id: 80, authorName: "Synthetic Author" },
				book: { id: 90, title: "Synthetic Book" },
			};
	}
}

function makeClient(fixture: ServiceFixture): ArrClient {
	const config = { baseUrl: SYNTHETIC_URL, apiKey: SYNTHETIC_CREDENTIAL };
	switch (fixture.service) {
		case "sonarr":
			return new SonarrClient(config);
		case "radarr":
			return new RadarrClient(config);
		case "prowlarr":
			return new ProwlarrClient(config);
		case "lidarr":
			return new LidarrClient(config);
		case "readarr":
			return new ReadarrClient(config);
	}
}

function parseQuery(input: Record<string, unknown>) {
	const parsed = parseHistoryReadQuery(input);
	if (!parsed.ok) throw new Error("synthetic query must be valid");
	return parsed.query;
}

function historyRequestOptions(service: HistoryService, page: number): Record<string, unknown> {
	const common = { page, pageSize: 100, sortKey: "date", sortDirection: "descending" };
	switch (service) {
		case "sonarr":
			return { ...common, includeEpisode: true, includeSeries: true };
		case "radarr":
			return { ...common, includeMovie: true };
		case "prowlarr":
			return common;
		case "lidarr":
			return { ...common, includeArtist: true, includeAlbum: true, includeTrack: true };
		case "readarr":
			return { ...common, includeAuthor: true, includeBook: true };
	}
}

describe("assembled five-provider History observation proof", { timeout: 30_000 }, () => {
	let directory = "";
	let prisma: InstanceType<typeof PrismaClient> | null = null;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "history-five-provider-"));
		const databasePath = join(directory, "history.db");
		try {
			const schema = readFileSync(
				new URL("../../../../prisma/runtime-schema/sqlite-v1.sql", import.meta.url),
				"utf8",
			);
			const fixtureDatabase = new Database(databasePath);
			try {
				// Fresh fixtures use current table/index atoms and skip historical ALTERs.
				fixtureDatabase.transaction(() => {
					for (const atom of schema.split(/^-- arr-schema-atom [^\n]+\n/m)) {
						if (/^\s*CREATE (?:UNIQUE )?(?:TABLE|INDEX)\b/.test(atom)) fixtureDatabase.exec(atom);
					}
				})();
			} finally {
				fixtureDatabase.close();
			}
			prisma = new PrismaClient({
				adapter: new PrismaBetterSqlite3({ url: databasePath, timeout: 10_000 }),
			});
		} catch (error) {
			rmSync(directory, { recursive: true, force: true });
			directory = "";
			throw error;
		}
	}, 120_000);

	afterEach(async () => {
		try {
			if (prisma) await prisma.$disconnect();
		} finally {
			prisma = null;
			if (directory) rmSync(directory, { recursive: true, force: true });
			directory = "";
		}
	});

	it("serves bounded 25-row History pages across four providers with large upstream totals", async () => {
		if (!prisma) throw new Error("database was not initialized");
		const ownerId = "history-pagination-owner";
		const upstreamTotals = { lidarr: 5_032, prowlarr: 203_057, radarr: 7_973, sonarr: 94_484 };
		const retainedPerProvider = 2_500;
		const clients = new Map<string, ArrClient>();
		const previousDatabaseUrl = process.env.DATABASE_URL;
		const app = Fastify();
		try {
			process.env.DATABASE_URL = `file:${join(directory, "history.db")}`;
			await prisma.user.create({
				data: { id: ownerId, username: ownerId, hashedPassword: "synthetic-password" },
			});
			const eventAt = new Date(Date.now() - 3_600_000);
			const database = prisma;
			for (const fixture of SERVICES) {
				if (fixture.service === "readarr") continue;
				const instanceId = `pagination-${fixture.service}`;
				await database.serviceInstance.create({
					data: {
						id: instanceId,
						userId: ownerId,
						service: fixture.type,
						label: fixture.service,
						baseUrl: SYNTHETIC_URL,
						encryptedApiKey: SYNTHETIC_CREDENTIAL,
						encryptionIv: "synthetic-api-key-iv",
						connectionGeneration: 1,
					},
				});
				const client = makeClient(fixture);
				vi.spyOn(client.history, "get").mockResolvedValue({
					records: [rawRecord(fixture, retainedPerProvider, eventAt.toISOString())],
					totalRecords: upstreamTotals[fixture.service],
				} as never);
				clients.set(instanceId, client);

				// Seed previously retained pages directly. The collector below publishes
				// the newest observation through the real provider and publication paths.
				const priorRows = Array.from({ length: retainedPerProvider - 1 }, (_, index) => {
					const providerEventId = index + 1;
					const priorEventAt = new Date(eventAt.getTime() - (index + 1) * 1_000);
					const normalized = normalizeHistoryObservation(
						rawRecord(fixture, providerEventId, priorEventAt.toISOString()),
						fixture.service,
					);
					if (!normalized.ok) throw new Error("synthetic history row did not normalize");
					return {
						id: `${instanceId}-${providerEventId}`,
						instanceId,
						connectionGeneration: 1,
						providerEventId,
						eventAt: priorEventAt,
						eventTypeKey: normalized.observation.payload.eventType,
						searchText: normalized.observation.searchText,
						normalizedPayload: normalized.observation.normalizedPayload,
						firstObservedAt: eventAt,
						lastObservedAt: eventAt,
					};
				});
				for (let offset = 0; offset < priorRows.length; offset += 125) {
					await database.historyObservation.createMany({
						data: priorRows.slice(offset, offset + 125),
					});
				}
			}

			const clientFactory = {
				createAnyClient: vi.fn((instance: { id: string }) => {
					const client = clients.get(instance.id);
					if (!client) throw new Error("missing synthetic client");
					return client;
				}),
			};
			const collected = await collectHistoryObservationsForOwner(
				{ prisma: database, clientFactory, dialect: "sqlite" },
				ownerId,
			);
			expect(collected).toMatchObject({
				status: "completed",
				candidateSourceCount: 4,
				providerRequestCount: 4,
				publishedTurnCount: 4,
			});
			for (const client of clients.values()) expect(client.history.get).toHaveBeenCalledTimes(1);

			const orderedRows = await database.historyObservation.findMany({
				where: { instance: { userId: ownerId } },
				orderBy: [{ eventAt: "desc" }, { id: "desc" }],
				select: { id: true },
				take: 50,
			});
			const expectedIds = orderedRows.map((row) => row.id);
			const observationReads: { take: number | undefined; rows: number }[] = [];
			const measuredDatabase = database.$extends({
				query: {
					historyObservation: {
						async findMany({ args, query }) {
							const rows = await query(args);
							observationReads.push({ take: args.take, rows: rows.length });
							return rows;
						},
					},
				},
			});
			// The route uses the extended client's transaction and read methods.
			// Keep lifecycle methods such as disconnect on the original client.
			app.decorate("prisma", measuredDatabase as unknown as typeof database);
			app.decorate("encryptor", new Encryptor(DATABASE_KEY));
			app.decorate("dbProvider", "sqlite");
			app.addHook("preHandler", async (request) => {
				// Scope the real route to our fixture user. Session behavior has separate tests.
				Object.assign(request, { currentUser: { id: ownerId } });
			});
			app.register(historyRoutes, { prefix: "/api" });

			async function page(
				options: { cursor?: string; totals?: boolean; sonarrOnly?: boolean } = {},
				expectedTotals: Record<string, number | null> = upstreamTotals,
			) {
				observationReads.length = 0;
				const reply = await app.inject({
					method: "GET",
					url: "/api/dashboard/history",
					query: {
						limit: "25",
						...(options.cursor ? { cursor: options.cursor } : {}),
						...(options.totals ? { includeProviderTotals: "true" } : {}),
						...(options.sonarrOnly ? { service: "sonarr" } : {}),
					},
				});
				expect(reply.statusCode).toBe(200);
				expect(reply.rawPayload.length).toBeLessThan(16 * 1024);
				const body = reply.json();
				expect(Object.keys(body).sort()).toEqual(["items", "pageInfo", "sources", "version"]);
				const result = historyResponseV2Schema.parse(body);
				expect(result.items).toHaveLength(25);
				expect(result.pageInfo).toMatchObject({
					matchingObservedCount: options.sonarrOnly ? retainedPerProvider : 10_000,
					hasNextPage: true,
				});
				if (options.totals) {
					expect(
						Object.fromEntries(
							result.sources.map((source) => [source.service, source.providerTotal]),
						),
					).toEqual(expectedTotals);
				} else {
					for (const source of body.sources) expect(source).not.toHaveProperty("providerTotal");
				}
				if (options.sonarrOnly)
					expect(result.items.every((item) => item.service === "sonarr")).toBe(true);
				expect(
					result.sources.map(({ service, retainedObservationCount }) => ({
						service,
						retainedObservationCount,
					})),
				).toEqual(
					Object.keys(upstreamTotals).map((service) => ({
						service,
						retainedObservationCount: retainedPerProvider,
					})),
				);
				expect(observationReads).toEqual([{ take: 26, rows: 26 }]);
				return result;
			}

			const first = await page();
			expect(first.items.map((item) => item.id)).toEqual(expectedIds.slice(0, 25));
			const cursor = first.pageInfo.nextCursor;
			if (!cursor) throw new Error("first History page did not include a cursor");
			const second = await page({ cursor, totals: true });
			expect(second.items.map((item) => item.id)).toEqual(expectedIds.slice(25));
			expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(50);
			const repeatedFirst = await page({ totals: true });
			expect(repeatedFirst.items).toEqual(first.items);
			await page({ totals: true, sonarrOnly: true });
			// A reader predating provider totals must still recognize this publication
			// even when the next provider refresh fails.
			const instanceId = "pagination-sonarr";
			const status = await database.historySourceStatus.findUniqueOrThrow({
				where: { instanceId },
			});
			const metadata = JSON.parse(status.publicationMetadata ?? "{}");
			expect(metadata.version).toBe(1);
			expect(metadata).not.toHaveProperty("providerTotal");
			if (!status.publishedAt) throw new Error("expected a published source");
			const earlier = new Date(status.publishedAt.getTime() - 60_000);
			metadata.observedAt = earlier.toISOString();
			metadata.coverageReceipt.observedAt = metadata.observedAt;
			metadata.coverageReceipt.attemptStartedAt = metadata.observedAt;
			const where = { instanceId_cacheType: { instanceId, cacheType: "history_total" } };
			const saved = await database.cacheRefreshStatus.update({
				where,
				data: { lastRefreshedAt: earlier },
			});
			await database.historySourceStatus.update({
				where: { instanceId },
				data: {
					publishedAt: earlier,
					publicationMetadata: JSON.stringify(metadata),
					lastAttemptAt: status.publishedAt,
					lastAttemptResult: "error",
					lastAttemptReason: "provider-unavailable",
				},
			});
			const stale = await page({ totals: true });
			expect(stale.sources.find((source) => source.instanceId === instanceId)).toMatchObject({
				providerStatus: { availability: "last-known" },
				providerTotal: upstreamTotals.sonarr,
			});
			for (const mismatch of [
				{ generationId: "other-publication" },
				{ connectionGeneration: 2 },
				{ lastRefreshedAt: new Date(0) },
				{ generationMetadata: "invalid" },
				{ generationMetadata: "0" }, // the published page had one row
				{ generationMetadata: "9007199254740992" },
			]) {
				await database.cacheRefreshStatus.update({
					where,
					data: {
						generationId: saved.generationId,
						connectionGeneration: saved.connectionGeneration,
						lastRefreshedAt: saved.lastRefreshedAt,
						generationMetadata: saved.generationMetadata,
						...mismatch,
					},
				});
				const incomplete = await page({ totals: true }, { ...upstreamTotals, sonarr: null });
				expect(incomplete.items).toEqual(first.items);
			}
			await database.cacheRefreshStatus.delete({ where });
			const legacy = await page({ totals: true }, { ...upstreamTotals, sonarr: null });
			expect(legacy.items).toEqual(first.items);
			for (const client of clients.values()) expect(client.history.get).toHaveBeenCalledTimes(1);
		} finally {
			try {
				await app.close();
			} finally {
				if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
				else process.env.DATABASE_URL = previousDatabaseUrl;
			}
		}
	});

	it("keeps reported totals per instance across reconnects and clears missing or invalid reports", async () => {
		if (!prisma) throw new Error("database was not initialized");
		const database = prisma;
		const ownerId = "history-totals-owner";
		const previousDatabaseUrl = process.env.DATABASE_URL;
		try {
			process.env.DATABASE_URL = `file:${join(directory, "history.db")}`;
			await database.user.create({
				data: { id: ownerId, username: ownerId, hashedPassword: "synthetic-password" },
			});
			const clients = new Map<string, SonarrClient>();
			for (const id of ["alpha", "beta"]) {
				const baseUrl = `https://${id}.invalid`;
				await database.serviceInstance.create({
					data: {
						id,
						userId: ownerId,
						service: "SONARR",
						label: id,
						baseUrl,
						encryptedApiKey: SYNTHETIC_CREDENTIAL,
						encryptionIv: "synthetic-iv",
						connectionGeneration: 1,
					},
				});
				const client = new SonarrClient({ baseUrl, apiKey: SYNTHETIC_CREDENTIAL });
				const get = vi.spyOn(client.history, "get");
				if (id === "alpha") {
					// The provider can shrink between a full head and its backfill.
					const date = new Date(Date.now() - 60_000).toISOString();
					get.mockResolvedValueOnce({
						records: Array.from({ length: 100 }, (_, i) => rawRecord(SERVICES[4], i + 1, date)),
						totalRecords: 200,
					} as never);
				}
				get
					.mockResolvedValueOnce({
						records: [],
						totalRecords: id === "alpha" ? 0 : Number.MAX_SAFE_INTEGER,
					} as never)
					.mockResolvedValueOnce({ records: [], totalRecords: id === "alpha" ? 12 : -1 } as never)
					.mockResolvedValueOnce({ records: [] } as never);
				clients.set(id, client);
			}
			const clientFactory = {
				createAnyClient: vi.fn((instance: { id: string }) => clients.get(instance.id)!),
			};
			async function collectAndRead(requests = 2) {
				expect(
					await collectHistoryObservationsForOwner(
						{ prisma: database, clientFactory, dialect: "sqlite" },
						ownerId,
					),
				).toMatchObject({
					status: "completed",
					providerRequestCount: requests,
					publishedTurnCount: requests,
				});
				await database.$disconnect();
				const result = await readHistoryRepository({
					prisma: database,
					dialect: "sqlite",
					ownerId,
					encryptor: new Encryptor(DATABASE_KEY),
					query: parseQuery({ includeProviderTotals: "true" }),
				});
				if (result.kind !== "ok") throw new Error("expected a readable publication");
				expect(result.response.pageInfo.matchingObservedCount).toBe(100);
				return Object.fromEntries(
					result.response.sources.map((s) => [s.instanceId, s.providerTotal]),
				);
			}
			expect(await collectAndRead(3)).toEqual({ alpha: 0, beta: Number.MAX_SAFE_INTEGER });
			expect(clients.get("alpha")?.history.get).toHaveBeenNthCalledWith(
				2,
				historyRequestOptions("sonarr", 2),
			);
			expect(await collectAndRead()).toEqual({ alpha: 12, beta: null });
			expect(await collectAndRead()).toEqual({ alpha: null, beta: null });
			expect(clients.get("alpha")?.history.get).toHaveBeenCalledTimes(4);
			expect(clients.get("beta")?.history.get).toHaveBeenCalledTimes(3);
		} finally {
			if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = previousDatabaseUrl;
		}
	});

	it("collects all five concrete SDK shapes and reads the sanitized result locally across pages", async () => {
		if (!prisma) throw new Error("database was not initialized");
		const database = prisma;
		const previousDatabaseUrl = process.env.DATABASE_URL;
		const clients = new Map<string, ArrClient>();
		const providerSpies = new Map<string, ReturnType<typeof vi.spyOn>>();
		const failedService = SERVICES[1]!;
		try {
			process.env.DATABASE_URL = `file:${join(directory, "history.db")}`;
			// Keep the provider's explicit -05:00 offset for an event one hour before SQLite now.
			const [fixtureTime] = await database.$queryRaw<Array<{ eventDate: string }>>`
				SELECT strftime('%Y-%m-%dT%H:%M:%S-05:00', 'now', '-1 hour', '-5 hours') AS eventDate
			`;
			const eventDate = fixtureTime?.eventDate;
			if (!eventDate) throw new Error("database fixture timestamp unavailable");
			await database.user.create({
				data: { id: OWNER_ID, username: OWNER_ID, hashedPassword: "synthetic-password" },
			});
			await database.serviceInstance.createMany({
				data: SERVICES.map((fixture) => ({
					id: fixture.id,
					userId: OWNER_ID,
					service: fixture.type as never,
					label: `Synthetic ${fixture.service} instance`,
					baseUrl: SYNTHETIC_URL,
					encryptedApiKey: SYNTHETIC_CREDENTIAL,
					encryptionIv: "synthetic-api-key-iv",
					encryptedHttpAuthCredentials: null,
					httpAuthEncryptionIv: null,
					connectionGeneration: 1,
				})),
			});

			for (const [index, fixture] of SERVICES.entries()) {
				const client = makeClient(fixture);
				clients.set(fixture.id, client);
				const get = vi.spyOn(client.history, "get");
				if (fixture.id === failedService.id) {
					get.mockRejectedValue(new Error(PRIVATE_SENTINEL));
				} else if (fixture.id === SONARR_ID) {
					const firstPage = Array.from({ length: 100 }, (_, offset) =>
						rawRecord(fixture, 100 + offset, eventDate),
					);
					const secondPage = [firstPage[0]!, rawRecord(fixture, 200, eventDate)];
					get.mockImplementation(async (options?: { page?: number }) =>
						options?.page === 1
							? { records: firstPage, totalRecords: 102 }
							: { records: secondPage, totalRecords: 102 },
					);
				} else {
					get.mockResolvedValue({
						records: [rawRecord(fixture, index + 1, eventDate)],
						totalRecords: 1,
					} as never);
				}
				providerSpies.set(fixture.id, get);
			}

			const clientFactory = {
				createAnyClient: vi.fn((instance: { id: string }) => {
					const client = clients.get(instance.id);
					if (!client) throw new Error("missing synthetic client");
					return client;
				}),
			};
			const collected = await collectHistoryObservationsForOwner(
				{ prisma: database, clientFactory, dialect: "sqlite" },
				OWNER_ID,
			);

			expect(collected).toMatchObject({
				status: "completed",
				candidateSourceCount: 5,
				sourceTurnCount: 7,
				providerRequestCount: 7,
				rawRecordCount: 105,
				publishedTurnCount: 5,
				failedTurnCount: 0,
				leaseReleased: true,
			});
			expect(JSON.stringify(collected)).not.toContain(PRIVATE_SENTINEL);
			expect(JSON.stringify(collected)).not.toContain(PRIVATE_PAYLOAD);
			expect(JSON.stringify(collected)).not.toContain(SYNTHETIC_CREDENTIAL);
			expect(JSON.stringify(collected)).not.toContain(SYNTHETIC_URL);
			for (const fixture of SERVICES) {
				expect(clientFactory.createAnyClient).toHaveBeenCalledWith(
					expect.objectContaining({ id: fixture.id, service: fixture.type }),
					expect.objectContaining({ timeout: 20_000 }),
				);
			}
			for (const fixture of SERVICES) {
				const get = providerSpies.get(fixture.id);
				expect(get).toBeDefined();
				expect(get).toHaveBeenNthCalledWith(1, historyRequestOptions(fixture.service, 1));
				if (fixture.id !== failedService.id) {
					expect(get).toHaveBeenCalledTimes(fixture.id === SONARR_ID ? 2 : 1);
					if (fixture.id === SONARR_ID)
						expect(get).toHaveBeenNthCalledWith(2, historyRequestOptions(fixture.service, 2));
				} else {
					expect(get).toHaveBeenNthCalledWith(2, historyRequestOptions(fixture.service, 2));
					expect(get).toHaveBeenCalledTimes(2);
				}
			}

			const statuses = await database.historySourceStatus.findMany({
				orderBy: { instanceId: "asc" },
			});
			expect(statuses).toHaveLength(5);
			const persistedPublicMetadata = statuses
				.map((status) => status.publicationMetadata ?? "")
				.join("\n");
			for (const privateValue of [
				PRIVATE_SENTINEL,
				PRIVATE_PAYLOAD,
				SYNTHETIC_CREDENTIAL,
				SYNTHETIC_URL,
			]) {
				expect(persistedPublicMetadata).not.toContain(privateValue);
			}
			for (const status of statuses) {
				if (status.instanceId === failedService.id) {
					expect(status.publishedAt).toBeNull();
					expect(status.publicationMetadata).toBeNull();
					expect(status.lastAttemptReason).toBe("provider-unavailable");
					continue;
				}
				expect(status.publicationMetadata).not.toBeNull();
				const publicMetadata = JSON.parse(status.publicationMetadata!) as {
					service: HistoryService;
					publishedObservationCount: number;
					coverageReceipt: {
						provider: string;
						evidence: string;
						units: Array<Record<string, unknown>>;
					};
				};
				const expectedPageCount = status.instanceId === SONARR_ID ? 2 : 1;
				expect(publicMetadata.publishedObservationCount).toBe(expectedPageCount);
				expect(publicMetadata.coverageReceipt.provider).toBe(`${publicMetadata.service}_history`);
				expect(publicMetadata.coverageReceipt.evidence).toBe("positive-only");
				const [unit] = publicMetadata.coverageReceipt.units;
				expect(unit).toMatchObject({
					scopeKey: "history",
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: expectedPageCount === 2 ? 2 : 1,
					canonicalEntities: expectedPageCount === 2 ? 2 : 1,
					fatalCount: 0,
				});
				expect(status.retainedObservationCount).toBe(expectedPageCount === 2 ? 101 : 1);
				expect(status.lastAttemptResult).toBe("success");
				expect(status.activeCollectionPage).toBeNull();
				expect(status.collectHeadNext).toBe(true);
				expect(status.nextBackfillPage).toBe(2);
				expect(status.publicationRevision).toBe(expectedPageCount === 2 ? 2 : 1);
				expect(status.publicationMetadata).not.toContain(PRIVATE_SENTINEL);
				expect(status.publicationMetadata).not.toContain(PRIVATE_PAYLOAD);
				expect(status.publicationMetadata).not.toContain(SYNTHETIC_CREDENTIAL);
				expect(status.publicationMetadata).not.toContain(SYNTHETIC_URL);
			}
			expect(
				statuses.find((status) => status.instanceId === failedService.id)?.publicationMetadata,
			).toBeNull();
			expect(
				await database.historyObservation.count({ where: { instanceId: failedService.id } }),
			).toBe(0);
			expect(await database.historyObservation.count({ where: { instanceId: SONARR_ID } })).toBe(
				101,
			);
			const sonarrProviderEvents = await database.historyObservation.findMany({
				where: { instanceId: SONARR_ID },
				orderBy: { providerEventId: "asc" },
				select: { providerEventId: true },
			});
			expect(sonarrProviderEvents.map((row) => row.providerEventId)).toEqual([
				...Array.from({ length: 100 }, (_, offset) => 100 + offset),
				200,
			]);

			const readEncryptor = new Encryptor(DATABASE_KEY);
			const firstQuery = parseQuery({ limit: "100", includeProviderTotals: "true" });
			const first = await readHistoryRepository({
				prisma: database,
				encryptor: readEncryptor,
				dialect: "sqlite",
				ownerId: OWNER_ID,
				query: firstQuery,
			});
			expect(first).toMatchObject({ kind: "ok" });
			if (first.kind !== "ok") return;
			expect(first.response.sources).toHaveLength(5);
			expect(first.response.sources.map((source) => source.instanceId)).toEqual(
				SERVICES.map((fixture) => fixture.id),
			);
			expect(first.response.items).toHaveLength(100);
			expect(first.response.pageInfo).toMatchObject({
				hasNextPage: true,
				matchingObservedCount: 104,
			});
			const firstSource = first.response.sources.find(
				(source) => source.instanceId === failedService.id,
			);
			expect(firstSource).toMatchObject({
				retainedObservationCount: 0,
				providerTotal: null,
				providerStatus: { availability: "unavailable", evidence: "unknown" },
			});
			for (const source of first.response.sources.filter(
				(item) => item.instanceId !== failedService.id,
			)) {
				expect(source.retainedObservationCount).toBe(source.instanceId === SONARR_ID ? 101 : 1);
				expect(source.providerTotal).toBe(source.instanceId === SONARR_ID ? 102 : 1);
				expect(source.providerStatus.evidence).toBe("positive-only");
				expect(source.providerStatus.availability).not.toBe("unavailable");
			}

			const allPersistedRows = await database.historyObservation.findMany({
				orderBy: [{ eventAt: "desc" }, { id: "desc" }],
				select: { id: true, instanceId: true, connectionGeneration: true },
			});
			expect(allPersistedRows).toHaveLength(104);

			const lateRaw = rawRecord(SERVICES[4]!, 999, eventDate);
			const lateNormalized = normalizeHistoryObservation(lateRaw, "sonarr");
			if (!lateNormalized.ok) throw new Error("late synthetic row did not normalize");
			const nowRows = await database.$queryRawUnsafe<Array<{ now: string }>>(
				"SELECT CURRENT_TIMESTAMP AS now",
			);
			const now = nowRows[0]?.now;
			if (!now) throw new Error("database timestamp unavailable");
			const lateFirstObservedAt = new Date(`${now.replace(" ", "T")}Z`);
			lateFirstObservedAt.setSeconds(lateFirstObservedAt.getSeconds() + 1);
			await database.historyObservation.create({
				data: {
					id: "history-five-late-observation",
					instanceId: SERVICES[4]!.id,
					connectionGeneration: 1,
					providerEventId: 999,
					eventAt: new Date(eventDate),
					eventTypeKey: lateNormalized.observation.payload.eventType,
					searchText: lateNormalized.observation.searchText,
					normalizedPayload: lateNormalized.observation.normalizedPayload,
					firstObservedAt: lateFirstObservedAt,
					lastObservedAt: lateFirstObservedAt,
				},
			});

			const second = await readHistoryRepository({
				prisma: database,
				encryptor: readEncryptor,
				dialect: "sqlite",
				ownerId: OWNER_ID,
				query: parseQuery({ limit: "100", cursor: first.response.pageInfo.nextCursor }),
			});
			expect(second).toMatchObject({ kind: "ok" });
			if (second.kind !== "ok") return;
			expect(second.response.sources.map((source) => source.instanceId)).toEqual(
				SERVICES.map((fixture) => fixture.id),
			);
			expect(second.response.pageInfo).toMatchObject({
				hasNextPage: false,
				matchingObservedCount: 104,
				nextCursor: null,
			});
			expect(second.response.items).toHaveLength(4);
			const expectedIds = allPersistedRows.map((row) => row.id);
			const pages = [first.response, second.response];
			expect(pages).toHaveLength(2);
			for (const page of pages) {
				expect(page.sources.map((source) => source.instanceId)).toEqual(
					SERVICES.map((fixture) => fixture.id),
				);
				expect(page.sources.find((source) => source.instanceId === failedService.id)).toMatchObject(
					{
						retainedObservationCount: 0,
						providerStatus: { availability: "unavailable", evidence: "unknown" },
					},
				);
				for (const source of page.sources.filter((item) => item.instanceId !== failedService.id)) {
					expect(source.retainedObservationCount).toBe(source.instanceId === SONARR_ID ? 101 : 1);
					expect(source.providerStatus.evidence).toBe("positive-only");
					expect(source.providerStatus.availability).not.toBe("unavailable");
				}
			}
			const pageIds = pages.flatMap((page) => page.items.map((item) => item.id));
			expect(pageIds).toEqual(expectedIds);
			expect(new Set(pageIds).size).toBe(pageIds.length);
			expect(pageIds).not.toContain("history-five-late-observation");
			const serializedPages = JSON.stringify(pages);
			for (const privateValue of [
				PRIVATE_SENTINEL,
				PRIVATE_PAYLOAD,
				SYNTHETIC_CREDENTIAL,
				SYNTHETIC_URL,
			]) {
				expect(serializedPages).not.toContain(privateValue);
			}
		} finally {
			if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = previousDatabaseUrl;
		}
	});
});
