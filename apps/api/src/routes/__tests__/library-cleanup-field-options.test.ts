/**
 * Cursor-pagination behavior for `GET /api/library-cleanup/field-options`
 * (issue #427 follow-up).
 *
 * Pins the v2.18.4 OOM fix: the field-options endpoint must walk
 * `libraryCache`, `plexCache`, and `jellyfinCache` via
 * cursor pagination at FIELD_OPTIONS_BATCH_SIZE = 500. The previous
 * shape ran a single unbounded `findMany` per cache type, which
 * for a 50k+ Sonarr-heavy library trivially OOMs the 768 MB container
 * heap when the `data` JSON blob is loaded for every row.
 *
 * Specifically pinned:
 *   - libraryCache walk advances cursor across multiple batches and
 *     aggregates videoCodec values from BOTH batches.
 *   - plexCache walk is a SINGLE merged pass (not three) and aggregates
 *     users + libraries + collections + labels in one cursor loop.
 *   - Loop terminates on a short batch without an extra round-trip.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeJellyfinLibraryGenerationMetadata } from "../../lib/jellyfin/jellyfin-generation-metadata.js";
import { createPlexTargetLedgerBinding } from "../../lib/plex/plex-generation-target-ledger.js";

vi.mock("../../lib/plex/plex-authority-service.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/plex/plex-authority-service.js")>();
	const repository = await import("../../lib/plex/plex-evidence-repository.js");
	return {
		...actual,
		PlexAuthorityService: class {
			constructor(
				private readonly deps: { prisma: Parameters<typeof repository.scanUserPolicyEvidence>[0] },
			) {}

			async scanUserPolicy(input: Parameters<typeof repository.scanUserPolicyEvidence>[1]) {
				return await repository.scanUserPolicyEvidence(this.deps.prisma, input);
			}
		},
	};
});

import { registerLibraryCleanupRoutes } from "../library-cleanup.js";
import { createInjectAuthenticated, setupAuthInjection } from "./test-helpers.js";

// Unique user per test — the route caches field options per-user for 5
// minutes via a module-level Map. Without a unique id, test 2 + 3 see the
// cached response from test 1 and the prisma mocks are never invoked.
const counter = { value: 0 };
const SONARR_INSTANCE_ID = "sonarr-1";
const PLEX_INSTANCE_ID = "plex-1";
const JELLYFIN_INSTANCE_ID = "jellyfin-1";

function makeLibraryRow(id: string, videoCodec: string) {
	return {
		id,
		data: JSON.stringify({
			episodeFile: { videoCodec, audioCodec: "AC3", resolution: "1080p" },
		}),
	};
}

function makePlexRow(
	id: string,
	overrides: {
		sectionTitle?: string;
		watchedByUsers?: string[];
		collections?: string[];
		labels?: string[];
	} = {},
) {
	return {
		id,
		instanceId: PLEX_INSTANCE_ID,
		tmdbId: Number(id.replace(/\D/g, "")) + 1,
		mediaType: overrides.sectionTitle === "TV Shows" ? "series" : "movie",
		sectionId: overrides.sectionTitle === "TV Shows" ? "shows" : "movies",
		sectionTitle: overrides.sectionTitle ?? "Movies",
		title: `Title ${id}`,
		ratingKey: `rating-${id}`,
		lastWatchedAt: null,
		watchCount: 0,
		watchedByUsers: JSON.stringify(overrides.watchedByUsers ?? []),
		onDeck: false,
		userRating: null,
		collections: JSON.stringify(overrides.collections ?? []),
		labels: JSON.stringify(overrides.labels ?? []),
		addedAt: null,
		thumb: null,
		connectionGeneration: 1,
		identityGeneration: 1,
	};
}

function makeJellyfinRow(id = "jf-1") {
	return {
		id,
		instanceId: JELLYFIN_INSTANCE_ID,
		watchedByUsers: JSON.stringify(["jellyfin-user"]),
		libraryName: "Jellyfin Movies",
	};
}

function makeJellyfinInstance(
	overrides: Partial<{
		enabled: boolean;
		expectedIdentity: string | null;
		identityStatus: string;
		connectionGeneration: number;
		identityGeneration: number;
	}> = {},
) {
	return {
		id: JELLYFIN_INSTANCE_ID,
		service: "JELLYFIN",
		enabled: true,
		expectedIdentity: "jellyfin-server-1",
		identityStatus: "VERIFIED",
		connectionGeneration: 1,
		identityGeneration: 1,
		...overrides,
	};
}

function makeJellyfinGenerationMetadata(overrides: Record<string, unknown> = {}): string {
	return encodeJellyfinLibraryGenerationMetadata({
		version: 1,
		provider: "jellyfin",
		cacheType: "jellyfin",
		publicationLevel: "authoritative",
		completeness: "complete",
		canonicalizationVersion: 1,
		itemCount: 1,
		connectionGeneration: 1,
		identityGeneration: 1,
		contentFingerprint: "a".repeat(64),
		coverageReceipt: {
			version: 1,
			provider: "jellyfin",
			attemptStartedAt: "2026-09-02T12:00:00.000Z",
			observedAt: "2026-09-02T12:01:00.000Z",
			evidence: "complete",
			units: [
				{
					scopeKey: "user:user-1/library:library-1",
					expectedRawCount: 1,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: 1,
					sourceBindings: 1,
					canonicalEntities: 1,
					acceptedSkips: [],
					fatalCount: 0,
				},
			],
			publishedCanonicalEntities: 1,
		},
		...overrides,
	} as never);
}

function makeJellyfinStatus(
	overrides: Partial<{
		lastResult: string;
		lastAttemptResult: string | null;
		generationId: string | null;
		generationMetadata: string | null;
		connectionGeneration: number | null;
		identityGeneration: number | null;
	}> = {},
) {
	return {
		instanceId: JELLYFIN_INSTANCE_ID,
		cacheType: "jellyfin",
		lastResult: "success",
		lastErrorMessage: null,
		lastRefreshedAt: new Date("2026-09-02T12:01:00.000Z"),
		itemCount: 1,
		lastAttemptAt: new Date("2026-09-02T12:01:00.000Z"),
		lastAttemptResult: "success",
		lastAttemptErrorMessage: null,
		generationId: "jellyfin-generation-1",
		generationMetadata: makeJellyfinGenerationMetadata(),
		connectionGeneration: 1,
		identityGeneration: 1,
		...overrides,
	};
}

let app: FastifyInstance;
let libraryCacheFindMany: ReturnType<typeof vi.fn>;
let plexCacheFindMany: ReturnType<typeof vi.fn>;
let jellyfinCacheFindMany: ReturnType<typeof vi.fn>;
let tautulliCacheFindMany: ReturnType<typeof vi.fn>;
let serviceInstanceFindMany: ReturnType<typeof vi.fn>;
let cacheRefreshStatusFindMany: ReturnType<typeof vi.fn>;
let plexGenerationTargetFindMany: ReturnType<typeof vi.fn>;
let currentUserId: string;

beforeEach(async () => {
	counter.value += 1;
	const userId = `user-${counter.value}`;
	currentUserId = userId;
	// Default to empty arrays so blocks tests don't exercise stay quiet —
	// each test overrides only the cache it cares about.
	libraryCacheFindMany = vi.fn().mockResolvedValue([]);
	plexCacheFindMany = vi.fn().mockResolvedValue([]);
	jellyfinCacheFindMany = vi.fn().mockResolvedValue([]);
	tautulliCacheFindMany = vi.fn().mockResolvedValue([]);
	serviceInstanceFindMany = vi.fn().mockResolvedValue([]);
	cacheRefreshStatusFindMany = vi.fn().mockResolvedValue([]);
	plexGenerationTargetFindMany = vi.fn().mockResolvedValue([]);

	app = Fastify({ logger: false });
	setupAuthInjection(app, { id: userId, username: "admin" });
	// Surface route errors as 500s — without this, Fastify's default reply
	// is a 200 with a serialization error in the body, which is harder to
	// debug when a test fixture is wrong.
	app.setErrorHandler((error: Error, _request, reply) =>
		reply.status(500).send({ error: error.message }),
	);

	app.decorate("prisma", {
		serviceInstance: { findMany: serviceInstanceFindMany },
		cacheRefreshStatus: { findMany: cacheRefreshStatusFindMany },
		plexGenerationTarget: { findMany: plexGenerationTargetFindMany },
		libraryCache: { findMany: libraryCacheFindMany, groupBy: vi.fn().mockResolvedValue([]) },
		plexCache: { findMany: plexCacheFindMany },
		jellyfinCache: { findMany: jellyfinCacheFindMany },
		tautulliCache: { findMany: tautulliCacheFindMany },
	} as never);

	// ARR client factory — returns a stub whose tag.getAll() yields nothing.
	// The field-options route fans out to each Sonarr/Radarr instance for
	// tags but failures are non-fatal, so we keep the stub minimal.
	app.decorate("arrClientFactory", {
		createAnyClient: () => ({ tag: { getAll: vi.fn().mockResolvedValue([]) } }),
	} as never);

	await app.register(registerLibraryCleanupRoutes);
	await app.ready();
});

afterEach(async () => {
	await app?.close();
});

describe("GET /library-cleanup/field-options — cursor pagination (issue #427)", () => {
	it.each([
		[[], false],
		[["TAUTULLI"], false],
		[["PLEX"], false],
		[["TAUTULLI", "PLEX"], true],
	])(
		"advertises only configured positive Tautulli watch support: %j",
		async (services, expected) => {
			serviceInstanceFindMany.mockImplementation(({ where }) => {
				if (Array.isArray(where.service?.in) && where.service.in.includes("TAUTULLI")) {
					expect(where).toEqual({
						userId: currentUserId,
						enabled: true,
						service: { in: ["TAUTULLI", "PLEX"] },
					});
					return Promise.resolve((services as string[]).map((service) => ({ service })));
				}
				return Promise.resolve([]);
			});

			const response = await createInjectAuthenticated(app)(
				"GET",
				"/library-cleanup/field-options",
			);
			expect(response.statusCode).toBe(200);
			expect(response.json()).toMatchObject({
				hasTautulli: false,
				hasTautulliPositiveWatchCount: expected,
				tautulliUsers: [],
			});
			expect(tautulliCacheFindMany).not.toHaveBeenCalled();
		},
	);

	it("rechecks positive Tautulli configuration when returning cached field options", async () => {
		let configured = true;
		serviceInstanceFindMany.mockImplementation(({ where }) =>
			Promise.resolve(
				configured && Array.isArray(where.service?.in) && where.service.in.includes("TAUTULLI")
					? [{ service: "TAUTULLI" }, { service: "PLEX" }]
					: [],
			),
		);
		const inject = createInjectAuthenticated(app);
		expect((await inject("GET", "/library-cleanup/field-options")).json()).toHaveProperty(
			"hasTautulliPositiveWatchCount",
			true,
		);
		configured = false;
		expect((await inject("GET", "/library-cleanup/field-options")).json()).toHaveProperty(
			"hasTautulliPositiveWatchCount",
			false,
		);
		configured = true;
		expect((await inject("GET", "/library-cleanup/field-options")).json()).toHaveProperty(
			"hasTautulliPositiveWatchCount",
			true,
		);
	});

	it("walks libraryCache via cursor across multiple batches and aggregates values from BOTH", async () => {
		// One Sonarr instance — only the libraryCache scan kicks in. The
		// other cache scans are gated behind their own `findMany` for
		// service instances (tautulli / plex / jellyfin) which we leave
		// at their default empty mock.
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			const svc = where.service;
			if (
				typeof svc === "object" &&
				svc &&
				"in" in svc &&
				Array.isArray((svc as { in: unknown[] }).in) &&
				(svc as { in: string[] }).in.includes("SONARR")
			) {
				return Promise.resolve([
					{
						id: SONARR_INSTANCE_ID,
						baseUrl: "http://sonarr",
						encryptedApiKey: "x",
						encryptionIv: "x",
						service: "SONARR",
						label: "Sonarr",
					},
				]);
			}
			return Promise.resolve([]);
		});

		// Batch 1: 500 rows ending in id=lc-499 with videoCodec=h264
		const batch1 = Array.from({ length: 499 }, (_, i) => makeLibraryRow(`lc-${i}`, "h264"));
		batch1.push(makeLibraryRow("lc-499", "h264"));
		// Batch 2: 1 row with a NEW codec (proves cross-batch aggregation)
		const batch2 = [makeLibraryRow("lc-500", "hevc")];

		libraryCacheFindMany.mockResolvedValueOnce(batch1).mockResolvedValueOnce(batch2);

		const inject = createInjectAuthenticated(app);
		const res = await inject("GET", "/library-cleanup/field-options");
		expect(res.statusCode).toBe(200);

		const body = JSON.parse(res.payload);
		expect(body.videoCodecs).toEqual(expect.arrayContaining(["h264", "hevc"]));
		expect(body.videoCodecs).toHaveLength(2);

		// Two findMany calls — pagination must have continued past batch 1.
		expect(libraryCacheFindMany).toHaveBeenCalledTimes(2);

		// First call has no cursor.
		const firstCallArg = libraryCacheFindMany.mock.calls[0]?.[0];
		expect(firstCallArg).toMatchObject({
			where: { instanceId: { in: [SONARR_INSTANCE_ID] } },
			take: 500,
			orderBy: { id: "asc" },
		});
		expect(firstCallArg?.cursor).toBeUndefined();

		// Second call advances past the last id of batch 1.
		const secondCallArg = libraryCacheFindMany.mock.calls[1]?.[0];
		expect(secondCallArg?.cursor).toEqual({ id: "lc-499" });
		expect(secondCallArg?.skip).toBe(1);
	});

	it("terminates after a short batch without an extra findMany call", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			const svc = where.service;
			if (
				typeof svc === "object" &&
				svc &&
				"in" in svc &&
				Array.isArray((svc as { in: unknown[] }).in) &&
				(svc as { in: string[] }).in.includes("SONARR")
			) {
				return Promise.resolve([
					{
						id: SONARR_INSTANCE_ID,
						baseUrl: "http://sonarr",
						encryptedApiKey: "x",
						encryptionIv: "x",
						service: "SONARR",
						label: "Sonarr",
					},
				]);
			}
			return Promise.resolve([]);
		});
		libraryCacheFindMany.mockResolvedValueOnce([makeLibraryRow("lc-1", "h264")]);

		const inject = createInjectAuthenticated(app);
		const res = await inject("GET", "/library-cleanup/field-options");
		expect(res.statusCode).toBe(200);

		// Only ONE call — short batch terminated the loop. The previous
		// (unbounded) shape made one call too; the proof here is no second
		// fetch when batch size < FIELD_OPTIONS_BATCH_SIZE.
		expect(libraryCacheFindMany).toHaveBeenCalledTimes(1);
	});

	it.each([false, true])("scans Plex options once with Tautulli enabled=%s", async (enabled) => {
		tautulliCacheFindMany.mockRejectedValue(new Error("No generic Tautulli history"));
		serviceInstanceFindMany.mockImplementation(({ where }) => {
			const svc = where.service;
			if (Array.isArray(svc?.in) && svc.in.includes("TAUTULLI")) {
				return Promise.resolve(
					enabled ? [{ service: "TAUTULLI" }, { service: "PLEX" }] : [{ service: "PLEX" }],
				);
			}
			if (svc === "PLEX") {
				return Promise.resolve([
					{
						id: PLEX_INSTANCE_ID,
						userId: currentUserId,
						service: "PLEX",
						enabled: true,
						label: "Plex",
						expectedIdentity: "plex-machine-1",
						identityKind: "PLEX_MACHINE_IDENTIFIER",
						identityStatus: "VERIFIED",
						identityVerifiedAt: new Date(0),
						connectionGeneration: 1,
						identityGeneration: 1,
						updatedAt: new Date(0),
					},
				]);
			}
			return Promise.resolve([]);
		});

		// Two batches of plexCache rows. The fix collapses three formerly-
		// separate full-table scans into ONE cursor walk; verify only one
		// scan happens AND that it aggregates all four field types. To
		// trigger the second fetch, batch 1 must hit the page-size cap
		// (FIELD_OPTIONS_BATCH_SIZE=500); batch 2 carries the new values
		// that the cross-batch aggregation must pick up.
		const plexBatch1 = Array.from({ length: 499 }, (_, i) =>
			makePlexRow(`pc-${i}`, {
				sectionTitle: "Movies",
				watchedByUsers: ["alice"],
				collections: ["Marvel"],
				labels: ["fav"],
			}),
		);
		plexBatch1.push(
			makePlexRow("pc-499", {
				sectionTitle: "Movies",
				watchedByUsers: ["alice"],
				collections: ["Marvel"],
				labels: ["fav"],
			}),
		);
		const plexBatch2 = [
			makePlexRow("pc-500", {
				sectionTitle: "TV Shows",
				watchedByUsers: ["bob"],
				collections: ["Sci-Fi"],
				labels: ["new"],
			}),
		];
		const completedAt = new Date();
		const generationId = "generation-1";
		const targetRows = [...plexBatch1, ...plexBatch2].map((row) => ({
			id: `target-${row.id}`,
			instanceId: row.instanceId,
			generationId,
			sectionId: row.sectionId,
			sectionUuid: row.sectionId === "movies" ? "movies-uuid" : "shows-uuid",
			mediaType: row.mediaType as "series" | "movie",
			tmdbId: row.tmdbId,
			tvdbId: null,
			ratingKey: row.ratingKey,
		}));
		const targetLedger = createPlexTargetLedgerBinding({
			instanceId: PLEX_INSTANCE_ID,
			generationId,
			connectionGeneration: 1,
			identityGeneration: 1,
			targets: targetRows,
		});
		plexGenerationTargetFindMany.mockResolvedValue(targetRows);
		plexCacheFindMany.mockResolvedValueOnce(plexBatch1).mockResolvedValueOnce(plexBatch2);
		cacheRefreshStatusFindMany.mockResolvedValue([
			{
				instanceId: PLEX_INSTANCE_ID,
				cacheType: "plex",
				lastRefreshedAt: completedAt,
				lastResult: "success",
				lastErrorMessage: null,
				lastAttemptAt: completedAt,
				lastAttemptResult: "success",
				lastAttemptErrorMessage: null,
				itemCount: 501,
				connectionGeneration: 1,
				identityGeneration: 1,
				generationId,
				generationMetadata: JSON.stringify({
					version: 5,
					publicationLevel: "authoritative",
					completeness: "complete",
					itemCount: 501,
					canonicalizationVersion: 1,
					sections: [
						{
							key: "movies",
							title: "Movies",
							type: "movie",
							uuid: "movies-uuid",
							refreshing: false,
							scannedAt: 1,
							updatedAt: 1,
						},
						{
							key: "shows",
							title: "TV Shows",
							type: "show",
							uuid: "shows-uuid",
							refreshing: false,
							scannedAt: 1,
							updatedAt: 1,
						},
					],
					roots: [
						{ sectionKey: "movies", domain: "membership", digest: "a".repeat(64) },
						{ sectionKey: "shows", domain: "membership", digest: "b".repeat(64) },
					],
					...targetLedger,
					partialReasons: [],
					coverageReceipt: {
						version: 1,
						provider: "plex",
						attemptStartedAt: completedAt.toISOString(),
						observedAt: completedAt.toISOString(),
						evidence: "complete",
						units: [
							{
								scopeKey: "section:movies",
								expectedRawCount: 500,
								pagesAttempted: 1,
								pagesCompleted: 1,
								rawObserved: 500,
								sourceBindings: 500,
								canonicalEntities: 500,
								acceptedSkips: [],
								fatalCount: 0,
							},
							{
								scopeKey: "section:shows",
								expectedRawCount: 1,
								pagesAttempted: 1,
								pagesCompleted: 1,
								rawObserved: 1,
								sourceBindings: 1,
								canonicalEntities: 1,
								acceptedSkips: [],
								fatalCount: 0,
							},
						],
					},
				}),
			},
		]);

		const inject = createInjectAuthenticated(app);
		const res = await inject("GET", "/library-cleanup/field-options");
		expect(res.statusCode).toBe(200);

		const body = JSON.parse(res.payload);
		expect(body.plexUsers).toEqual(["alice", "bob"]);
		expect(body.tautulliUsers).toEqual([]);
		expect(body.hasTautulli).toBe(false);
		expect(body.hasTautulliPositiveWatchCount).toBe(enabled);
		expect(tautulliCacheFindMany).not.toHaveBeenCalled();
		expect(body.plexLibraries).toEqual(expect.arrayContaining(["Movies", "TV Shows"]));
		expect(body.plexCollections).toEqual(expect.arrayContaining(["Marvel", "Sci-Fi"]));
		expect(body.plexLabels).toEqual(expect.arrayContaining(["fav", "new"]));
		expect(body.plexEvidence).toMatchObject({
			availability: "current",
			authority: "authoritative",
			attemptState: "success",
			publicationLevel: "authoritative",
			completeness: "complete",
			reasonCodes: [],
		});

		// CRITICAL: the merge means the same plex rows are scanned ONCE
		// per batch, not three times (users + libraries + collections/labels
		// previously each ran their own full-table scan). Two batches → 2
		// findMany calls total, NOT 6.
		expect(plexCacheFindMany).toHaveBeenCalledTimes(2);

		// Single merged select must include all four columns at once.
		const selectArg = plexCacheFindMany.mock.calls[0]?.[0]?.select;
		expect(selectArg).toMatchObject({
			id: true,
			sectionTitle: true,
			watchedByUsers: true,
			collections: true,
			labels: true,
		});
		// A warm answer must stop naming users and libraries immediately
		// after the owner removes the service, even before the TTL expires.
		serviceInstanceFindMany.mockResolvedValue([]);
		cacheRefreshStatusFindMany.mockResolvedValue([]);
		plexCacheFindMany.mockResolvedValue([]);
		plexGenerationTargetFindMany.mockResolvedValue([]);
		const removed = await inject("GET", "/library-cleanup/field-options");
		expect(removed.statusCode).toBe(200);
		expect(removed.json()).toMatchObject({
			hasPlex: false,
			plexUsers: [],
			plexLibraries: [],
			hasTautulliPositiveWatchCount: false,
		});
		expect(removed.json().plexEvidence?.authority).not.toBe("authoritative");
	});

	it("replaces cached codec choices as soon as a new inventory is visible", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }) =>
			Promise.resolve(
				where.service?.in?.includes("SONARR")
					? [
							{
								id: SONARR_INSTANCE_ID,
								baseUrl: "http://sonarr",
								service: "SONARR",
								label: "Sonarr",
							},
						]
					: [],
			),
		);
		const inject = createInjectAuthenticated(app);
		const read = async () => {
			const r = await inject("GET", "/library-cleanup/field-options");
			expect(r.statusCode).toBe(200);
			return r.json().videoCodecs;
		};
		libraryCacheFindMany.mockResolvedValue([makeLibraryRow("lib-row", "h264")]);
		expect(await read()).toEqual(["h264"]);
		libraryCacheFindMany.mockResolvedValue([makeLibraryRow("lib-row", "hevc")]);
		expect(await read()).toEqual(["hevc"]);
	});

	it("rejects a crossed ARR generation and never refills its replacement", async () => {
		let version = 1;
		serviceInstanceFindMany.mockImplementation(({ where }) =>
			Promise.resolve(
				where.service?.in?.includes("SONARR")
					? [
							{
								id: SONARR_INSTANCE_ID,
								service: "SONARR",
								librarySyncStatus: { lastFullSync: new Date(version) },
							},
						]
					: [],
			),
		);
		const inject = createInjectAuthenticated(app);
		const read = () => inject("GET", "/library-cleanup/field-options");
		let release!: () => void;
		let signal!: () => void;
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			signal = resolve;
		});
		libraryCacheFindMany
			.mockImplementationOnce(async () => {
				signal();
				await wait;
				return [makeLibraryRow("crossing-row", "h264")];
			})
			.mockResolvedValue([makeLibraryRow("crossing-row", "hevc")]);
		const old = read();
		await started;
		version++;
		try {
			expect((await read()).json().videoCodecs).toEqual(["hevc"]);
		} finally {
			release();
		}
		expect((await old).statusCode).toBe(503);
		expect((await read()).json().videoCodecs).toEqual(["hevc"]);
		expect(libraryCacheFindMany).toHaveBeenCalledTimes(2);
		vi.mocked(app.prisma.libraryCache.groupBy).mockResolvedValue([
			{ instanceId: SONARR_INSTANCE_ID, _count: { _all: 1 }, _max: { updatedAt: new Date(4) } },
		] as never);
		libraryCacheFindMany.mockResolvedValue([makeLibraryRow("crossing-row", "av1")]);
		expect((await read()).json().videoCodecs).toEqual(["av1"]);
		expect(libraryCacheFindMany).toHaveBeenCalledTimes(3);
	});

	it("returns degraded evidence instead of treating unavailable Plex selectors as empty current values", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (where.service === "PLEX") {
				return Promise.resolve([
					{
						id: PLEX_INSTANCE_ID,
						userId: currentUserId,
						service: "PLEX",
						enabled: true,
						label: "Plex",
						expectedIdentity: "plex-machine-1",
						identityKind: "PLEX_MACHINE_IDENTIFIER",
						identityStatus: "VERIFIED",
						identityVerifiedAt: new Date(0),
						connectionGeneration: 1,
						identityGeneration: 1,
						updatedAt: new Date(0),
					},
				]);
			}
			return Promise.resolve([]);
		});
		plexCacheFindMany.mockResolvedValue([makePlexRow("pc-1", { collections: ["Historical"] })]);
		cacheRefreshStatusFindMany.mockResolvedValue([
			{
				instanceId: PLEX_INSTANCE_ID,
				cacheType: "plex",
				lastRefreshedAt: new Date(),
				lastResult: "success",
				lastErrorMessage: null,
				lastAttemptAt: new Date(),
				lastAttemptResult: "error",
				lastAttemptErrorMessage: "refresh failed",
				itemCount: 1,
				connectionGeneration: 1,
				identityGeneration: 1,
				generationId: "generation-1",
				generationMetadata: JSON.stringify({ sections: [] }),
			},
		]);

		const response = await createInjectAuthenticated(app)("GET", "/library-cleanup/field-options");
		const body = response.json();

		expect(response.statusCode).toBe(200);
		expect(body.plexCollections).toEqual([]);
		expect(body.plexEvidence).toMatchObject({
			availability: "last-known",
			authority: "unavailable",
			attemptState: "error",
			publicationLevel: "unavailable",
			completeness: "unknown",
			reasonCodes: ["latest_attempt_failed"],
			publishedGeneration: { publicationLevel: "authoritative" },
		});
	});

	it("does not expose partial V4 rows as exact cleanup field options", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (where.service === "PLEX") {
				return Promise.resolve([
					{
						id: PLEX_INSTANCE_ID,
						userId: currentUserId,
						service: "PLEX",
						enabled: true,
						label: "Plex",
						expectedIdentity: "plex-machine-1",
						identityKind: "PLEX_MACHINE_IDENTIFIER",
						identityStatus: "VERIFIED",
						identityVerifiedAt: new Date(0),
						connectionGeneration: 1,
						identityGeneration: 1,
						updatedAt: new Date(0),
					},
				]);
			}
			return Promise.resolve([]);
		});
		plexCacheFindMany.mockResolvedValue([
			makePlexRow("pc-1", {
				sectionTitle: "TV Shows",
				watchedByUsers: ["must-not-leak"],
				collections: ["Partial Collection"],
				labels: ["partial-label"],
			}),
		]);
		const completedAt = new Date();
		cacheRefreshStatusFindMany.mockResolvedValue([
			{
				instanceId: PLEX_INSTANCE_ID,
				cacheType: "plex",
				lastRefreshedAt: completedAt,
				lastResult: "success",
				lastErrorMessage: null,
				lastAttemptAt: completedAt,
				lastAttemptResult: "partial",
				lastAttemptErrorMessage: null,
				itemCount: 1,
				connectionGeneration: 1,
				identityGeneration: 1,
				generationId: "generation-v4",
				generationMetadata: JSON.stringify({
					version: 4,
					publicationLevel: "positive-only",
					completeness: "partial",
					itemCount: 1,
					canonicalizationVersion: 1,
					sections: [
						{
							key: "shows",
							title: "TV Shows",
							type: "show",
							uuid: "shows-uuid",
							refreshing: false,
							scannedAt: 1,
							updatedAt: 1,
						},
					],
					observedRoots: [
						{ sectionKey: "shows", domain: "episode-parents", digest: "a".repeat(64) },
					],
					capabilities: [
						{
							domain: "episode-parents",
							field: "membership",
							semantics: "observed-targets-only",
							operators: [],
						},
					],
					targetLedgerVersion: 1,
					targetCount: 1,
					targetDigest: "b".repeat(64),
					partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
				}),
			},
		]);

		const response = await createInjectAuthenticated(app)("GET", "/library-cleanup/field-options");
		const body = response.json();

		expect(response.statusCode).toBe(200);
		expect(body.plexUsers).toEqual([]);
		expect(body.plexLibraries).toEqual([]);
		expect(body.plexCollections).toEqual([]);
		expect(body.plexLabels).toEqual([]);
		expect(body.plexEvidence).toMatchObject({
			authority: "unavailable",
			publicationLevel: "unavailable",
			completeness: "unknown",
		});
	});

	it("does not expose Jellyfin values from a positive-only published generation", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (
				typeof where.service === "object" &&
				where.service &&
				"in" in where.service &&
				(where.service as { in: string[] }).in.includes("JELLYFIN")
			) {
				return Promise.resolve([makeJellyfinInstance()]);
			}
			return Promise.resolve([]);
		});
		const positiveMetadata = JSON.parse(makeJellyfinGenerationMetadata()) as Record<
			string,
			unknown
		>;
		positiveMetadata.publicationLevel = "positive-only";
		positiveMetadata.completeness = "partial";
		(positiveMetadata.coverageReceipt as Record<string, unknown>).evidence = "positive-only";
		jellyfinCacheFindMany.mockResolvedValue([makeJellyfinRow()]);
		cacheRefreshStatusFindMany.mockResolvedValue([
			makeJellyfinStatus({ generationMetadata: JSON.stringify(positiveMetadata) }),
		]);

		const response = await createInjectAuthenticated(app)("GET", "/library-cleanup/field-options");
		const body = response.json();

		expect(response.statusCode).toBe(200);
		expect(body.jellyfinUsers).toEqual([]);
		expect(body.jellyfinLibraries).toEqual([]);
		expect(jellyfinCacheFindMany).not.toHaveBeenCalled();
	});

	it("exposes Jellyfin values only from a current authoritative-complete generation", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (
				typeof where.service === "object" &&
				where.service &&
				"in" in where.service &&
				(where.service as { in: string[] }).in.includes("JELLYFIN")
			) {
				return Promise.resolve([makeJellyfinInstance()]);
			}
			return Promise.resolve([]);
		});
		jellyfinCacheFindMany.mockResolvedValue([makeJellyfinRow()]);
		cacheRefreshStatusFindMany.mockResolvedValue([makeJellyfinStatus()]);

		const response = await createInjectAuthenticated(app)("GET", "/library-cleanup/field-options");
		const body = response.json();

		expect(response.statusCode).toBe(200);
		expect(body.jellyfinUsers).toEqual(["jellyfin-user"]);
		expect(body.jellyfinLibraries).toEqual(["Jellyfin Movies"]);
		expect(jellyfinCacheFindMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					instance: { userId: currentUserId },
					OR: [
						{
							instanceId: JELLYFIN_INSTANCE_ID,
							connectionGeneration: 1,
							identityGeneration: 1,
						},
					],
				},
			}),
		);

		const cachedResponse = await createInjectAuthenticated(app)(
			"GET",
			"/library-cleanup/field-options",
		);
		expect(cachedResponse.statusCode).toBe(200);
		expect(cachedResponse.json().jellyfinUsers).toEqual(["jellyfin-user"]);
		expect(jellyfinCacheFindMany).toHaveBeenCalledTimes(1);
	});

	it("discards candidate values when publication changes during the cursor scan", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (
				typeof where.service === "object" &&
				where.service &&
				"in" in where.service &&
				(where.service as { in: string[] }).in.includes("JELLYFIN")
			) {
				return Promise.resolve([makeJellyfinInstance()]);
			}
			return Promise.resolve([]);
		});
		const positiveMetadata = JSON.parse(makeJellyfinGenerationMetadata()) as Record<
			string,
			unknown
		>;
		positiveMetadata.publicationLevel = "positive-only";
		positiveMetadata.completeness = "partial";
		(positiveMetadata.coverageReceipt as Record<string, unknown>).evidence = "positive-only";
		jellyfinCacheFindMany.mockResolvedValueOnce([makeJellyfinRow()]);
		cacheRefreshStatusFindMany.mockResolvedValueOnce([makeJellyfinStatus()]).mockResolvedValueOnce([
			makeJellyfinStatus({
				generationId: "jellyfin-generation-2",
				generationMetadata: JSON.stringify(positiveMetadata),
			}),
		]);

		const inject = createInjectAuthenticated(app);
		const response = await inject("GET", "/library-cleanup/field-options");
		const body = response.json();

		expect(response.statusCode).toBe(200);
		expect(body.jellyfinUsers).toEqual([]);
		expect(body.jellyfinLibraries).toEqual([]);
		expect(jellyfinCacheFindMany).toHaveBeenCalledTimes(1);

		const cachedResponse = await inject("GET", "/library-cleanup/field-options");
		expect(cachedResponse.json().jellyfinUsers).toEqual([]);
		expect(cachedResponse.json().jellyfinLibraries).toEqual([]);
	});

	it("does not cache a fallback under a newer authoritative generation fingerprint", async () => {
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (
				typeof where.service === "object" &&
				where.service &&
				"in" in where.service &&
				(where.service as { in: string[] }).in.includes("JELLYFIN")
			) {
				return Promise.resolve([makeJellyfinInstance()]);
			}
			return Promise.resolve([]);
		});
		const generationOne = makeJellyfinStatus();
		const generationTwo = makeJellyfinStatus({ generationId: "jellyfin-generation-2" });
		cacheRefreshStatusFindMany
			.mockResolvedValueOnce([generationOne])
			.mockResolvedValueOnce([generationTwo])
			.mockResolvedValueOnce([generationTwo])
			.mockResolvedValueOnce([generationTwo]);
		jellyfinCacheFindMany
			.mockResolvedValueOnce([makeJellyfinRow("old-row")])
			.mockResolvedValueOnce([
				{
					...makeJellyfinRow("new-row"),
					watchedByUsers: JSON.stringify(["current-user"]),
					libraryName: "Current Library",
				},
			]);

		const inject = createInjectAuthenticated(app);
		const racedResponse = await inject("GET", "/library-cleanup/field-options");
		expect(racedResponse.json().jellyfinUsers).toEqual([]);
		expect(racedResponse.json().jellyfinLibraries).toEqual([]);

		const recomputedResponse = await inject("GET", "/library-cleanup/field-options");
		expect(recomputedResponse.json().jellyfinUsers).toEqual(["current-user"]);
		expect(recomputedResponse.json().jellyfinLibraries).toEqual(["Current Library"]);
		expect(jellyfinCacheFindMany).toHaveBeenCalledTimes(2);
	});

	it("invalidates cached selectors when only provider identity becomes mismatched", async () => {
		let jellyfinTopologyReads = 0;
		serviceInstanceFindMany.mockImplementation(({ where }: { where: { service: unknown } }) => {
			if (
				typeof where.service === "object" &&
				where.service &&
				"in" in where.service &&
				(where.service as { in: string[] }).in.includes("JELLYFIN")
			) {
				jellyfinTopologyReads += 1;
				return Promise.resolve([
					makeJellyfinInstance({
						identityStatus: jellyfinTopologyReads >= 3 ? "MISMATCH" : "VERIFIED",
					}),
				]);
			}
			return Promise.resolve([]);
		});
		cacheRefreshStatusFindMany.mockResolvedValue([makeJellyfinStatus()]);
		jellyfinCacheFindMany.mockResolvedValue([makeJellyfinRow()]);

		const inject = createInjectAuthenticated(app);
		const verifiedResponse = await inject("GET", "/library-cleanup/field-options");
		expect(verifiedResponse.json().jellyfinUsers).toEqual(["jellyfin-user"]);
		expect(verifiedResponse.json().jellyfinLibraries).toEqual(["Jellyfin Movies"]);

		const mismatchedResponse = await inject("GET", "/library-cleanup/field-options");
		expect(mismatchedResponse.json().jellyfinUsers).toEqual([]);
		expect(mismatchedResponse.json().jellyfinLibraries).toEqual([]);
		expect(jellyfinCacheFindMany).toHaveBeenCalledTimes(1);
	});
});
