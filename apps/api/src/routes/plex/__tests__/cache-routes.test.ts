import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlexClient } from "../../../lib/plex/plex-client.js";
import { collectPlexNativeInventory } from "../../../lib/plex/plex-native-inventory.js";
import { createInjectAuthenticated, setupAuthInjection } from "../../__tests__/test-helpers.js";
import { sectionCatalogFixture } from "./section-catalog-fixture.js";

const mocks = vi.hoisted(() => ({
	refreshWithAttempt: vi.fn(),
	claim: vi.fn(),
	start: vi.fn(),
	requireClient: vi.fn(),
	recordFailure: vi.fn(),
	getPublishedGenerationObservation: vi.fn(),
	loadUserGenerationObservations: vi.fn().mockResolvedValue([]),
	getPublishedEpisodeGenerationObservation: vi.fn(),
	recovery: { admit: vi.fn(), arm: vi.fn() },
}));

vi.mock("../../../lib/plex/plex-refresh-orchestration.js", () => ({
	refreshOwnedPlexCacheWithAttempt: mocks.refreshWithAttempt,
}));
vi.mock("../../../lib/provider-observation/background-cache-refresh.js", () => ({
	startProviderCacheRefreshInBackground: mocks.start,
}));
vi.mock("../../../lib/services/provider-cache-status.js", () => ({
	claimProviderCacheRefreshAttempt: mocks.claim,
}));
vi.mock("../../../lib/plex/plex-helpers.js", () => ({
	requirePlexClient: mocks.requireClient,
}));
vi.mock("../../../lib/plex/plex-evidence-repository.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../lib/plex/plex-evidence-repository.js")>()),
	getPublishedGenerationObservation: mocks.getPublishedGenerationObservation,
	loadUserGenerationObservations: mocks.loadUserGenerationObservations,
	getPublishedEpisodeGenerationObservation: mocks.getPublishedEpisodeGenerationObservation,
}));

vi.mock("../../../lib/plex/plex-authority-service.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../../lib/plex/plex-authority-service.js")>();
	return {
		...actual,
		PlexAuthorityService: class {
			async readInstance() {
				return await mocks.getPublishedGenerationObservation();
			}
		},
	};
});

import { registerCacheRoutes } from "../cache-routes.js";

describe("POST /api/plex/cache/:instanceId/refresh publication authority", () => {
	let app: FastifyInstance;
	let logLines: string[];
	const instance = { id: "plex-1", service: "PLEX", connectionGeneration: 4 };

	beforeEach(async () => {
		mocks.refreshWithAttempt.mockReset().mockResolvedValue({
			complete: true,
			completedAt: new Date(),
			upserted: 1,
			errors: 0,
			errorMessages: [],
		});
		mocks.claim.mockReset().mockResolvedValue({
			status: "acquired",
			attempt: {
				attemptedAt: new Date("2026-09-05T00:00:00.000Z"),
				resultMarker: "in_progress:123e4567-e89b-42d3-a456-426614174000",
			},
		});
		mocks.start
			.mockReset()
			.mockImplementation(
				async (options: {
					claim: () => Promise<unknown>;
					produce: (attempt: unknown) => Promise<unknown>;
				}) => {
					const claim = await options.claim();
					const backgroundTask = Promise.resolve().then(() => {
						if (
							typeof claim === "object" &&
							claim !== null &&
							"status" in claim &&
							claim.status === "acquired" &&
							"attempt" in claim
						) {
							return options.produce((claim as { attempt: unknown }).attempt);
						}
					});
					return { accepted: true, backgroundTask };
				},
			);
		mocks.requireClient.mockReset().mockResolvedValue({
			client: { server: "caller-controlled" },
			instance,
		});
		mocks.recordFailure.mockReset();
		mocks.getPublishedGenerationObservation.mockReset();
		mocks.loadUserGenerationObservations.mockReset().mockResolvedValue([]);
		mocks.getPublishedEpisodeGenerationObservation.mockReset();

		logLines = [];
		app = Fastify({
			loggerInstance: pino(
				{ base: null, timestamp: false },
				{ write: (line: string) => logLines.push(line) },
			) as FastifyBaseLogger,
		});
		setupAuthInjection(app);
		app.addHook("preHandler", async (request) => {
			request.log = request.log.child({ userId: "private-user-canary" });
		});
		app.decorate("prisma", {
			plexCache: { count: vi.fn() },
			serviceInstance: {
				findFirst: vi.fn().mockResolvedValue(instance),
				findMany: vi.fn().mockResolvedValue([{ id: instance.id, label: "Plex" }]),
			},
			cacheRefreshStatus: { findMany: vi.fn().mockResolvedValue([]) },
			providerObservationRun: { findMany: vi.fn().mockResolvedValue([]) },
		} as never);
		app.decorate("encryptor", { decrypt: vi.fn() } as never);
		app.decorate("libraryRefreshRecovery", mocks.recovery as never);
		await app.register(registerCacheRoutes, { prefix: "/api/plex" });
		await app.ready();
	});

	afterEach(async () => {
		await app.close();
	});

	it("emits cache diagnostics through the application logger without authenticated user bindings", async () => {
		mocks.refreshWithAttempt.mockImplementation(async ({ log }) =>
			collectPlexNativeInventory(
				{
					getActivities: async () => [{ type: "library.update.item.metadata" }],
					getLibrarySettlementSections: async () => [],
				} as unknown as PlexClient,
				log,
			),
		);
		const response = await createInjectAuthenticated(app)("POST", "/api/plex/cache/plex-1/refresh");
		expect(response.statusCode).toBe(202);
		await mocks.refreshWithAttempt.mock.results[0]?.value;
		const diagnostics = logLines
			.map((line) => JSON.parse(line))
			.filter((event) => event.category === "plex-native-collection-rejected");
		expect(diagnostics).toEqual([
			expect.objectContaining({
				stage: "start-probe",
				reason: "plex_metadata_refresh_in_progress",
			}),
		]);
		expect(JSON.stringify(diagnostics)).not.toContain("private-user-canary");
	});

	it("reports verified coverage by domain and separates recovered keys from unresolved history", async () => {
		const { status, prisma, metadata, publishMetadata } = sectionCatalogFixture();
		const attribution = metadata.coverageReceipt.domains.find(
			(d) => d.domain === "watch-attribution",
		)!;
		Object.assign(attribution, { evidence: "positive-only", valueSemantics: "lower-bound" });
		Object.assign(attribution.units[0]!, {
			rawObserved: 10,
			expectedRawCount: 10,
			sourceBindings: 4,
			canonicalEntities: 4,
			acceptedSkips: [{ reason: "missing-supported-mapping", count: 6 }],
		});
		Object.assign(metadata, {
			partialReasons: [
				{ code: "currentHistoryItemsWithoutMappedMetadata", count: 2 },
				{ code: "currentItemsWithoutTmdbMetadata", count: 1 },
				{ code: "historyItemsWithUnknownAccounts", count: 1 },
				{ code: "historyItemsWithoutUsableMediaKey", count: 5 },
			],
		});
		publishMetadata();
		const real = await vi.importActual<
			typeof import("../../../lib/plex/plex-evidence-repository.js")
		>("../../../lib/plex/plex-evidence-repository.js");
		const observations = await real.loadUserGenerationObservations(prisma as never, {
			userId: "user-1",
		});
		expect(observations[0]?.available).toBe(true);
		mocks.loadUserGenerationObservations.mockResolvedValue(observations);
		vi.mocked(app.prisma.cacheRefreshStatus.findMany).mockResolvedValue([status] as never);
		const read = async () =>
			(await createInjectAuthenticated(app)("GET", "/api/plex/cache/health")).json().items[0];
		const item = await read();
		expect(item).toMatchObject({ lastResult: "partial", itemCount: null, observedItemCount: 1 });
		expect(item.plexCoverage).toEqual({
			libraryInventory: "complete",
			mapping: "positive-only",
			watchCount: "complete",
			watchAttribution: "positive-only",
			onDeck: "complete",
			libraryItems: 2,
			mappedItems: 1,
			historyKeyGaps: { recovered: 2, unresolved: 3 },
		});
		expect(JSON.stringify(item)).not.toMatch(
			/targetDigest|section:1|synthetic|machine-1|historyItems/,
		);
		for (const drift of [
			{ generationId: "other" },
			{ identityGeneration: 33 },
			{ connectionGeneration: 33 },
			{ generationMetadata: "{}" },
			{ lastAttemptResult: "in_progress" },
			{ itemCount: 99 },
		]) {
			vi.mocked(app.prisma.cacheRefreshStatus.findMany).mockResolvedValue([
				{ ...status, ...drift },
			] as never);
			expect((await read()).plexCoverage).toBeUndefined();
		}
	});

	it.each([false, true])(
		"reports all-unlinked history only from a settled observation (moving %s)",
		async (moving) => {
			const { status, prisma, metadata, publishMetadata } = sectionCatalogFixture();
			const attribution = metadata.coverageReceipt.domains.find(
				(d) => d.domain === "watch-attribution",
			)!;
			Object.assign(attribution, { evidence: "unknown", valueSemantics: "unknown" });
			const events = attribution.units[0]!;
			Object.assign(events, {
				rawObserved: 3,
				expectedRawCount: 3,
				sourceBindings: 0,
				canonicalEntities: 0,
				acceptedSkips: [{ reason: "missing-supported-mapping", count: 3 }],
			});
			attribution.units.push({
				...events,
				scopeKey: "plex:current-viewers:v1",
				expectedRawCount: 1,
				rawObserved: 1,
				acceptedSkips: [{ reason: "missing-supported-mapping", count: 1 }],
			});
			if (moving) {
				const count = metadata.coverageReceipt.domains.find((d) => d.domain === "watch-count")!;
				Object.assign(count, { evidence: "unknown", valueSemantics: "unknown" });
				attribution.units.pop();
			}
			Object.assign(metadata, {
				partialReasons: [
					{ code: "currentItemsWithoutTmdbMetadata", count: 1 },
					{ code: "historyItemsWithoutUsableMediaKey", count: 3 },
				],
			});
			publishMetadata();
			const real = await vi.importActual<
				typeof import("../../../lib/plex/plex-evidence-repository.js")
			>("../../../lib/plex/plex-evidence-repository.js");
			const observations = await real.loadUserGenerationObservations(prisma as never, {
				userId: "user-1",
			});
			expect(observations[0]?.available).toBe(true);
			mocks.loadUserGenerationObservations.mockResolvedValue(observations);
			vi.mocked(app.prisma.cacheRefreshStatus.findMany).mockResolvedValue([status] as never);
			const item = (await createInjectAuthenticated(app)("GET", "/api/plex/cache/health")).json()
				.items[0];
			expect(item.plexCoverage.watchAttribution).toBe("unknown");
			expect(item.plexCoverage.historyKeyGaps).toEqual(
				moving ? undefined : { recovered: 0, unresolved: 3 },
			);
			expect(item.plexCoverage.itemsWithUnexplainedPlayback).toBe(moving ? undefined : 1);
		},
	);

	it("fences health status and progress reads by the authenticated owner", async () => {
		const response = await createInjectAuthenticated(app)("GET", "/api/plex/cache/health");
		expect(response.statusCode).toBe(200);
		for (const query of [
			app.prisma.cacheRefreshStatus.findMany,
			app.prisma.providerObservationRun.findMany,
		]) {
			expect(query).toHaveBeenCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({
						instanceId: { in: [instance.id] },
						instance: { userId: "user-1" },
					}),
				}),
			);
		}
	});

	it("returns exact durable acceptance and passes the claim to the adapter", async () => {
		const response = await createInjectAuthenticated(app)("POST", "/api/plex/cache/plex-1/refresh");

		expect(response.statusCode).toBe(202);
		expect(response.json()).toEqual({ status: "accepted", cacheType: "plex" });
		expect(mocks.claim).toHaveBeenCalledWith(
			app.prisma,
			"plex",
			expect.objectContaining({ id: instance.id }),
		);
		expect(mocks.refreshWithAttempt).toHaveBeenCalledWith(
			{
				prisma: app.prisma,
				encryptor: app.encryptor,
				instance,
				log: expect.anything(),
				nativeInventoryMode: "force",
			},
			expect.objectContaining({ resultMarker: expect.stringMatching(/^in_progress:/) }),
		);
		expect(mocks.requireClient).not.toHaveBeenCalled();
		expect(mocks.refreshWithAttempt.mock.calls[0]).not.toContainEqual({
			server: "caller-controlled",
		});
		expect(mocks.start.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				recovery: expect.objectContaining({
					provider: "plex",
					userId: "user-1",
					instanceId: instance.id,
					handoff: mocks.recovery,
				}),
			}),
		);
	});

	it("returns before a deferred producer settles", async () => {
		let resolveProducer!: () => void;
		mocks.refreshWithAttempt.mockReturnValue(
			new Promise<void>((resolve) => {
				resolveProducer = resolve;
			}),
		);
		const response = await createInjectAuthenticated(app)("POST", "/api/plex/cache/plex-1/refresh");
		expect(response.statusCode).toBe(202);
		expect(mocks.refreshWithAttempt).toHaveBeenCalledTimes(1);
		resolveProducer();
	});

	it("does not accept an already-running claim as a new producer", async () => {
		mocks.claim.mockResolvedValueOnce({
			status: "already-running",
			attempt: {
				attemptedAt: new Date(),
				resultMarker: "in_progress:123e4567-e89b-42d3-a456-426614174000",
			},
		});
		const response = await createInjectAuthenticated(app)("POST", "/api/plex/cache/plex-1/refresh");
		expect(response.statusCode).toBe(202);
		expect(response.json()).toEqual({ status: "accepted", cacheType: "plex" });
		expect(mocks.refreshWithAttempt).not.toHaveBeenCalled();
	});

	it("rejects a missing instance before claim or background admission", async () => {
		const findFirst = app.prisma.serviceInstance.findFirst as ReturnType<typeof vi.fn>;
		findFirst.mockResolvedValueOnce(null);
		const response = await createInjectAuthenticated(app)(
			"POST",
			"/api/plex/cache/missing/refresh",
		);
		expect(response.statusCode).toBe(404);
		expect(mocks.claim).not.toHaveBeenCalled();
		expect(mocks.start).not.toHaveBeenCalled();
	});

	it("rejects a wrong-service instance before claim or background admission", async () => {
		const findFirst = app.prisma.serviceInstance.findFirst as ReturnType<typeof vi.fn>;
		findFirst.mockResolvedValueOnce({ ...instance, service: "JELLYFIN" });
		const response = await createInjectAuthenticated(app)("POST", "/api/plex/cache/plex-1/refresh");
		expect(response.statusCode).toBe(400);
		expect(mocks.claim).not.toHaveBeenCalled();
		expect(mocks.start).not.toHaveBeenCalled();
	});

	it.each([0, 42])(
		"withholds exact status values after a failed latest attempt (prior count %i)",
		async (itemCount) => {
			mocks.getPublishedGenerationObservation.mockResolvedValue({
				available: true,
				itemCount,
				evidence: {
					availability: "last-known",
					authority: "unavailable",
					attemptState: "error",
					publicationLevel: "unavailable",
					completeness: "unknown",
					reasonCodes: ["latest_attempt_failed"],
					publishedGeneration: {
						generationId: "generation-1",
						publicationLevel: "authoritative",
						publishedAt: "2026-08-20T12:00:00.000Z",
						itemCount,
					},
				},
			});

			const response = await createInjectAuthenticated(app)("GET", "/api/plex/cache/plex-1/status");

			expect(response.statusCode).toBe(503);
			expect(response.json()).toEqual({
				error: "Plex cache evidence is unavailable",
				evidence: {
					availability: "last-known",
					authority: "unavailable",
					attemptState: "error",
					publicationLevel: "unavailable",
					completeness: "unknown",
					reasonCodes: ["latest_attempt_failed"],
					publishedGeneration: {
						generationId: "generation-1",
						publicationLevel: "authoritative",
						publishedAt: "2026-08-20T12:00:00.000Z",
						itemCount,
					},
				},
			});
		},
	);
});
