/**
 * Auto-tag executor orchestration tests.
 *
 * Mocks the criteria evaluator + prefetch context builder to focus on the
 * orchestration logic in `executeAutoTagRule`: instance resolution, item
 * filtering, tag-write batching, idempotency, partial failures.
 *
 * The criteria-evaluation correctness itself is covered by library-cleanup's
 * own evaluator tests (we share the same `evaluateSingleCondition`).
 */

import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderWatchCountFact } from "../../library-cleanup/types.js";
import type { ServiceInstance } from "../../prisma.js";
import type { AutoTagRuleInput } from "../execute-rule.js";

// Hoist-friendly mock holders the vi.mock factory writes into / reads from.
const mockState: {
	evaluateReason: string | null;
	evaluateCalls: number;
	buildContextThrows: boolean;
	failedSources: Set<string>;
} = {
	evaluateReason: "matched",
	evaluateCalls: 0,
	buildContextThrows: false,
	failedSources: new Set(),
};

function mockEvaluateCondition(...args: unknown[]) {
	mockState.evaluateCalls++;
	const item = args[0] as { monitored: boolean; data: string };
	const ruleType = args[1];
	const parameters = args[2] as { operator?: string; score?: number };
	const failedSources = args[5] as Set<string> | undefined;
	const parsed = JSON.parse(item.data) as {
		service?: string;
		ratings?: { value?: unknown; tmdb?: { value?: unknown }; imdb?: { value?: unknown } };
		_arrDashboardEvidence?: { monitored?: unknown; rating?: unknown; imdbRating?: unknown };
	};
	if (ruleType === "monitored" || ruleType === "unmonitored") {
		if (parsed._arrDashboardEvidence?.monitored !== true) return { state: "unknown" };
		const matches = ruleType === "monitored" ? item.monitored : !item.monitored;
		return matches ? { state: "true", reason: "matched" } : { state: "false" };
	}
	if (ruleType === "rating" || ruleType === "imdb_rating") {
		const evidenceKey = ruleType === "rating" ? "rating" : "imdbRating";
		if (parsed._arrDashboardEvidence?.[evidenceKey] !== true) return { state: "unknown" };
		const value =
			ruleType === "imdb_rating"
				? parsed.ratings?.imdb?.value
				: parsed.service === "sonarr"
					? parsed.ratings?.value
					: parsed.ratings?.tmdb?.value;
		if (typeof value !== "number" || value <= 0 || value > 10) return { state: "unknown" };
		const matches =
			parameters.operator === "less_than"
				? value < (parameters.score ?? 0)
				: value > (parameters.score ?? 10);
		return matches ? { state: "true", reason: "matched" } : { state: "false" };
	}
	if (typeof ruleType === "string" && ruleType.startsWith("plex_") && failedSources?.has("plex")) {
		return { state: "unknown" };
	}
	return mockState.evaluateReason
		? { state: "true", reason: mockState.evaluateReason }
		: { state: "false" };
}

const readTargetCounts = vi.hoisted(() => vi.fn());
vi.mock("../../library-cleanup/rule-evaluators.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../library-cleanup/rule-evaluators.js")>()),
	evaluateSingleConditionState: vi.fn(mockEvaluateCondition),
}));

vi.mock("../../library-cleanup/cleanup-executor.js", () => ({
	loadTargetScopedPlexWatchCountFacts: readTargetCounts,
	buildEvalContextWithHealth: vi.fn(async () => {
		if (mockState.buildContextThrows) {
			throw new Error("prefetch failed");
		}
		return { ctx: { now: new Date() }, failedSources: new Set(mockState.failedSources) };
	}),
}));

import { executeAutoTagRule } from "../execute-rule.js";

const log = {
	child: vi.fn().mockReturnThis(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	trace: vi.fn(),
	fatal: vi.fn(),
} as unknown as FastifyBaseLogger;

function makeInstance(overrides: Partial<ServiceInstance> = {}): ServiceInstance {
	return {
		id: "inst-1",
		userId: "user-1",
		service: "RADARR",
		label: "Radarr",
		baseUrl: "http://radarr:7878",
		externalUrl: null,
		encryptedApiKey: "x",
		encryptionIv: "y",
		enabled: true,
		isDefault: true,
		storageGroupId: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	} as ServiceInstance;
}

function makeCacheItem(over: {
	id: string;
	arrItemId: number;
	itemType: "movie" | "series";
	existingTags?: number[];
	monitored?: boolean | "missing";
	ratings?: Record<string, unknown>;
}) {
	const monitored = over.monitored === "missing" ? true : (over.monitored ?? true);
	const data = JSON.stringify({
		service: over.itemType === "movie" ? "radarr" : "sonarr",
		tags: over.existingTags ?? [],
		...(over.monitored === "missing" ? {} : { monitored }),
		...(over.ratings ? { ratings: over.ratings } : {}),
		_arrDashboardEvidence: {
			monitored: over.monitored !== "missing",
			rating: over.ratings !== undefined,
			imdbRating: over.ratings !== undefined,
		},
	});
	return {
		id: over.id,
		instanceId: "inst-1",
		arrItemId: over.arrItemId,
		itemType: over.itemType,
		title: `Title ${over.arrItemId}`,
		year: 2020,
		monitored,
		hasFile: true,
		status: "available",
		qualityProfileId: 1,
		qualityProfileName: "HD",
		sizeOnDisk: BigInt(1000000),
		arrAddedAt: new Date(),
		data,
	};
}

function makeRule(over: Partial<AutoTagRuleInput> = {}): AutoTagRuleInput {
	return {
		id: "rule-1",
		userId: "user-1",
		name: "Tag premium",
		// This suite mocks evaluation to isolate orchestration. File evidence is
		// exercised with the real evaluator in auto-tag-file-evidence-flow.test.ts.
		ruleType: "year_range",
		parameters: { operator: "after", year: 2000 },
		operator: null,
		conditions: null,
		serviceFilter: null,
		instanceFilter: null,
		excludeTags: null,
		excludeTitles: null,
		plexLibraryFilter: null,
		tagName: "premium",
		...over,
	};
}

interface MockArrClient {
	tag: {
		getAll: ReturnType<typeof vi.fn>;
		create: ReturnType<typeof vi.fn>;
	};
	movie: {
		getById: ReturnType<typeof vi.fn>;
		update: ReturnType<typeof vi.fn>;
	};
	series: {
		getById: ReturnType<typeof vi.fn>;
		update: ReturnType<typeof vi.fn>;
	};
}

// Minimal full-resource shapes for getById mocks. Fields chosen to mirror
// what Radarr/Sonarr's strict PUT validators check — qualityProfileId>0
// is the field that broke production (see issue #384).
const fullMovie = (id: number, tags: number[] = [], overrides: Record<string, unknown> = {}) => ({
	id,
	title: `Movie ${id}`,
	tmdbId: id,
	qualityProfileId: 1,
	monitored: true,
	hasFile: true,
	tags,
	rootFolderPath: "/movies",
	minimumAvailability: "released",
	...overrides,
});

const fullSeries = (id: number, tags: number[] = [], overrides: Record<string, unknown> = {}) => ({
	id,
	title: `Series ${id}`,
	tvdbId: id,
	qualityProfileId: 1,
	monitored: true,
	tags,
	rootFolderPath: "/tv",
	seasonFolder: true,
	languageProfileId: 1,
	...overrides,
});

function makeArrClient(): MockArrClient {
	return {
		tag: {
			getAll: vi.fn().mockResolvedValue([{ id: 7, label: "premium" }]),
			create: vi.fn().mockResolvedValue({ id: 7, label: "premium" }),
		},
		movie: {
			getById: vi.fn((id: number) => Promise.resolve(fullMovie(id))),
			update: vi.fn().mockResolvedValue({}),
		},
		series: {
			getById: vi.fn((id: number) => Promise.resolve(fullSeries(id))),
			update: vi.fn().mockResolvedValue({}),
		},
	};
}

describe("executeAutoTagRule (orchestration)", () => {
	it("previews the same candidates without creating tags or writing ARR resources", async () => {
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "cache", arrItemId: 1, itemType: "movie" })]),
			},
		};
		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: { create: () => arrClient } as never,
			encryptor: {} as never,
			log,
			dryRun: true,
		});
		expect(result.totals).toMatchObject({ itemsMatched: 1, tagsApplied: 0 });
		expect(result.preview?.items).toMatchObject([{ arrItemId: 1, state: "true" }]);
		expect(arrClient.tag.create).not.toHaveBeenCalled();
		expect(arrClient.movie.update).not.toHaveBeenCalled();
		expect(arrClient.series.update).not.toHaveBeenCalled();
	});
	beforeEach(async () => {
		mockState.evaluateReason = "matched";
		mockState.evaluateCalls = 0;
		mockState.buildContextThrows = false;
		mockState.failedSources = new Set();

		// Restore the default mock implementation — individual tests sometimes
		// override `evaluateSingleCondition.mockImplementation(...)` and the
		// override would otherwise leak into subsequent tests.
		const evalMod = await import("../../library-cleanup/rule-evaluators.js");
		(evalMod.evaluateSingleConditionState as ReturnType<typeof vi.fn>).mockImplementation(
			mockEvaluateCondition,
		);
	});

	it.each(["item", "tag"])(
		"holds another writer during an unresolved Label Sync %s",
		async (held) => {
			const arrClient = makeArrClient();
			(arrClient.tag.getAll as ReturnType<typeof vi.fn>).mockResolvedValue([]);
			const prisma = {
				labelSyncMutationAttempt: {
					findMany: vi.fn(async ({ where }: { where: { targetItemId: string } }) =>
						String(where.targetItemId).startsWith("tag:") === (held === "tag")
							? [{ destinationInstanceId: makeInstance().id }]
							: [],
					),
				},
				serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
				libraryCache: {
					findMany: vi
						.fn()
						.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
				},
			};
			const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

			const result = await executeAutoTagRule({
				rule: makeRule(),
				prisma: prisma as never,
				arrClientFactory: arrClientFactory as never,
				encryptor: {} as never,
				log,
			});

			expect(result.totals.tagsApplied).toBe(0);
			expect(arrClient.tag.create).not.toHaveBeenCalled();
			expect(arrClient.movie.update).not.toHaveBeenCalled();
			expect(arrClient.series.update).not.toHaveBeenCalled();
		},
	);
	it("happy path: matched item gets the tag applied via series/movie.update", async () => {
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("success");
		expect(result.totals.itemsMatched).toBe(1);
		expect(result.totals.tagsApplied).toBe(1);
		// Update body must include the full Radarr/Sonarr resource — Radarr's
		// PUT validator rejects partial bodies with "'Quality Profile Id' must
		// be greater than '0'" (issue #384). Spreading the getById result
		// preserves qualityProfileId, rootFolderPath, etc.
		expect(arrClient.movie.getById).toHaveBeenCalledWith(100);
		expect(arrClient.movie.update).toHaveBeenCalledWith(
			100,
			expect.objectContaining({
				id: 100,
				tags: [7],
				qualityProfileId: 1,
			}),
		);
	});

	it.each([
		["monitored", true, true],
		["monitored", false, false],
		["monitored", "missing", false],
		["unmonitored", false, true],
		["unmonitored", true, false],
		["unmonitored", "missing", false],
	] as const)("%s with state %s applies=%s", async (ruleType, monitored, shouldApply) => {
		const arrClient = makeArrClient();
		const latestMovie = fullMovie(100) as Record<string, unknown>;
		if (monitored === "missing") delete latestMovie.monitored;
		else latestMovie.monitored = monitored;
		arrClient.movie.getById.mockResolvedValue(latestMovie);
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						makeCacheItem({ id: "li-monitor", arrItemId: 100, itemType: "movie", monitored }),
					]),
			},
		};
		const result = await executeAutoTagRule({
			rule: makeRule({ ruleType, parameters: {} }),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
			encryptor: {} as never,
			log,
		});
		expect(result.totals.tagsApplied).toBe(shouldApply ? 1 : 0);
		expect(arrClient.movie.update).toHaveBeenCalledTimes(shouldApply ? 1 : 0);
	});

	it("idempotent: item that already has the tag counts as applied without re-update", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.getById.mockResolvedValue(fullMovie(100, [7]));
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie", existingTags: [7] }),
					]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("success");
		expect(result.totals.tagsApplied).toBe(1);
		expect(arrClient.movie.update).not.toHaveBeenCalled(); // skipped — already tagged
	});

	it("merges new tag id with existing tags rather than replacing", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.getById.mockResolvedValue(fullMovie(100, [3, 5]));
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi.fn().mockResolvedValue([
					makeCacheItem({
						id: "li-1",
						arrItemId: 100,
						itemType: "movie",
						existingTags: [3, 5],
					}),
				]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(arrClient.movie.update).toHaveBeenCalledWith(
			100,
			expect.objectContaining({
				id: 100,
				tags: [3, 5, 7],
				qualityProfileId: 1,
			}),
		);
	});

	it("revalidates monitoring immediately before PUT and skips a stale match", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.getById.mockResolvedValue(fullMovie(100, [], { monitored: false }));
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						makeCacheItem({ id: "li-race", arrItemId: 100, itemType: "movie", monitored: true }),
					]),
			},
		};

		const result = await executeAutoTagRule({
			rule: makeRule({ ruleType: "monitored", parameters: {} }),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsMatched).toBe(1);
		expect(result.totals.tagsApplied).toBe(0);
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	it("revalidates rating immediately before PUT and skips a stale match", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.getById.mockResolvedValue(
			fullMovie(100, [], { ratings: { tmdb: { value: 8.2 } } }),
		);
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi.fn().mockResolvedValue([
					makeCacheItem({
						id: "li-rating-race",
						arrItemId: 100,
						itemType: "movie",
						ratings: { tmdb: { value: 4.2 } },
					}),
				]),
			},
		};

		const result = await executeAutoTagRule({
			rule: makeRule({ ruleType: "rating", parameters: { operator: "less_than", score: 5 } }),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsMatched).toBe(1);
		expect(result.totals.tagsApplied).toBe(0);
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	it("merges a concurrent tag from the same live resource used for PUT", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.getById.mockResolvedValue(fullMovie(100, [3, 5]));
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi.fn().mockResolvedValue([
					makeCacheItem({
						id: "li-tag-race",
						arrItemId: 100,
						itemType: "movie",
						existingTags: [3],
					}),
				]),
			},
		};

		await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
			encryptor: {} as never,
			log,
		});

		expect(arrClient.movie.update).toHaveBeenCalledWith(
			100,
			expect.objectContaining({ tags: [3, 5, 7], monitored: true }),
		);
	});

	it.each([
		["movie", "RADARR"],
		["series", "SONARR"],
	] as const)(
		"skips a %s PUT when an excluded tag is added after the cache match",
		async (itemType, service) => {
			const arrClient = makeArrClient();
			const resource = itemType === "movie" ? arrClient.movie : arrClient.series;
			resource.getById.mockResolvedValue(
				itemType === "movie" ? fullMovie(100, [99]) : fullSeries(100, [99]),
			);
			const prisma = {
				labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
				serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance({ service })]) },
				libraryCache: {
					findMany: vi.fn().mockResolvedValue([
						makeCacheItem({
							id: `li-live-excluded-tag-${itemType}`,
							arrItemId: 100,
							itemType,
							existingTags: [],
						}),
					]),
				},
			};

			const result = await executeAutoTagRule({
				rule: makeRule({ excludeTags: [99] }),
				prisma: prisma as never,
				arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
				encryptor: {} as never,
				log,
			});

			expect(result.totals.itemsMatched).toBe(1);
			expect(result.totals.tagsApplied).toBe(0);
			expect(resource.update).not.toHaveBeenCalled();
		},
	);

	it.each([
		["movie", "RADARR"],
		["series", "SONARR"],
	] as const)(
		"skips a %s PUT when its live title changes into an exclusion",
		async (itemType, service) => {
			const arrClient = makeArrClient();
			const resource = itemType === "movie" ? arrClient.movie : arrClient.series;
			resource.getById.mockResolvedValue(
				itemType === "movie"
					? fullMovie(100, [], { title: "Blocked Movie" })
					: fullSeries(100, [], { title: "Blocked Series" }),
			);
			const prisma = {
				labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
				serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance({ service })]) },
				libraryCache: {
					findMany: vi.fn().mockResolvedValue([
						makeCacheItem({
							id: `li-live-excluded-title-${itemType}`,
							arrItemId: 100,
							itemType,
						}),
					]),
				},
			};

			const result = await executeAutoTagRule({
				rule: makeRule({ excludeTitles: ["^Blocked"] }),
				prisma: prisma as never,
				arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
				encryptor: {} as never,
				log,
			});

			expect(result.totals.itemsMatched).toBe(1);
			expect(result.totals.tagsApplied).toBe(0);
			expect(resource.update).not.toHaveBeenCalled();
		},
	);

	it("non-matching item: no write, status success with 'no items matched' message", async () => {
		mockState.evaluateReason = null;
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("success");
		expect(result.totals.itemsMatched).toBe(0);
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	describe("exact play counts in a partial Plex publication", () => {
		function fact(change: Partial<ProviderWatchCountFact> = {}): ProviderWatchCountFact {
			return {
				userId: "user-1",
				provider: "PLEX",
				cacheType: "plex",
				instanceId: "plex-1",
				generationId: "pub-1",
				targetKey: "movie:100",
				coordinate: "1:74",
				observedValue: 4,
				targetScoped: true,
				status: {
					availability: "partial",
					evidence: "positive-only",
					reasonCodes: [],
					observedAt: null,
					ageSeconds: 0,
					latestAttempt: "successful",
					domains: [
						{
							domain: "watch-count",
							availability: "current",
							evidence: "complete",
							valueSemantics: "exact",
							observedAt: null,
							reasonCodes: [],
						},
					],
				},
				...change,
			};
		}
		function batch(...items: ProviderWatchCountFact[]) {
			return new Map([["movie:100", items]]);
		}
		function harness(change: Partial<AutoTagRuleInput> = {}, series = false) {
			const rule = makeRule({
				ruleType: "plex_watch_count",
				parameters: { operator: "greater_than", count: 1 },
				...change,
			});
			const arr = makeArrClient();
			arr.tag.getAll.mockResolvedValue([]);
			const row = {
				...makeCacheItem({ id: "c1", arrItemId: 100, itemType: series ? "series" : "movie" }),
				data: JSON.stringify({
					remoteIds: { tmdbId: 100, ...(series ? { tvdbId: 93 } : {}) },
					tags: [],
				}),
			};
			const prisma = {
				labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
				serviceInstance: {
					findMany: vi
						.fn()
						.mockResolvedValue([makeInstance({ service: series ? "SONARR" : "RADARR" })]),
					findFirst: vi.fn().mockResolvedValue({ id: "inst-1" }),
				},
				libraryCache: { findMany: vi.fn().mockResolvedValue([row]) },
			};
			const run = (dryRun = false) =>
				executeAutoTagRule({
					prisma: prisma as never,
					arrClientFactory: { create: () => arr } as never,
					rule,
					encryptor: {} as never,
					log,
					dryRun,
				});
			return { arr, run };
		}
		beforeEach(async () => {
			mockState.failedSources = new Set(["plex"]);
			readTargetCounts.mockReset().mockResolvedValue(batch(fact()));
			const real = await vi.importActual<typeof import("../../library-cleanup/rule-evaluators.js")>(
				"../../library-cleanup/rule-evaluators.js",
			);
			vi.mocked(
				(await import("../../library-cleanup/rule-evaluators.js")).evaluateSingleConditionState,
			).mockImplementation(real.evaluateSingleConditionState);
		});
		it("uses the same positive grant in preview and before tag creation and update", async () => {
			const { arr, run } = harness();
			expect((await run(true)).preview).toMatchObject({ itemsMatched: 1, itemsUnknown: 0 });
			const previewRun = readTargetCounts.mock.calls[0]![4];
			expect(previewRun).toBeDefined();
			expect(arr.movie.getById).not.toHaveBeenCalled();
			expect(arr.tag.create).not.toHaveBeenCalled();
			readTargetCounts.mockClear();
			expect((await run()).totals).toMatchObject({ itemsMatched: 1, tagsApplied: 1, failures: 0 });
			expect(readTargetCounts).toHaveBeenCalledTimes(4);
			const writeRun = readTargetCounts.mock.calls[0]![4];
			expect(writeRun).toBeDefined();
			expect(writeRun).not.toBe(previewRun);
			for (const call of readTargetCounts.mock.calls) expect(call[4]).toBe(writeRun);
			expect(arr.tag.create).toHaveBeenCalledOnce();
			expect(arr.movie.update).toHaveBeenCalledExactlyOnceWith(
				100,
				expect.objectContaining({ tags: [7] }),
			);
		});
		it("stops at the fresh destination tag without another Plex proof", async () => {
			const { arr, run } = harness();
			arr.movie.getById.mockResolvedValue(fullMovie(100, [7]));
			arr.tag.getAll.mockResolvedValue([{ id: 7, label: "premium" }]);
			expect((await run()).totals).toMatchObject({ tagsApplied: 1, failures: 0 });
			expect(arr.movie.getById).toHaveBeenCalledTimes(2);
			expect(readTargetCounts).toHaveBeenCalledTimes(2);
			expect(arr.tag.create).not.toHaveBeenCalled();
			expect(arr.movie.update).not.toHaveBeenCalled();
		});
		it("rechecks the write if the destination tag disappears during the listing", async () => {
			const { arr, run } = harness();
			arr.movie.getById.mockResolvedValue(fullMovie(100, [7]));
			arr.tag.getAll.mockImplementation(async () => {
				arr.movie.getById.mockResolvedValue(fullMovie(100, [3]));
				return [{ id: 7, label: "premium" }];
			});
			expect((await run()).totals).toMatchObject({ tagsApplied: 1, failures: 0 });
			expect(readTargetCounts).toHaveBeenCalledTimes(3);
			expect(arr.tag.create).not.toHaveBeenCalled();
			expect(arr.movie.update).toHaveBeenCalledExactlyOnceWith(
				100,
				expect.objectContaining({ tags: [3, 7] }),
			);
		});
		it.each([false, true])(
			"does not count an already tagged replacement as applied (series: %s)",
			async (series) => {
				const { arr, run } = harness({}, series);
				arr.tag.getAll.mockResolvedValue([{ id: 7, label: "premium" }]);
				if (series) {
					const record = { ...fact({ targetKey: "series:100" }), tvdbId: 93 };
					readTargetCounts.mockResolvedValue(new Map([["series:100", [record]]]));
					arr.series.getById
						.mockResolvedValueOnce(fullSeries(100, [7], { tmdbId: 100, tvdbId: 93 }))
						.mockResolvedValue(fullSeries(100, [7], { tmdbId: 100, tvdbId: 94 }));
				} else {
					arr.movie.getById
						.mockResolvedValueOnce(fullMovie(100, [7]))
						.mockResolvedValue(fullMovie(100, [7], { tmdbId: 101 }));
				}
				expect((await run()).totals).toMatchObject({
					itemsMatched: 1,
					itemsSkipped: 1,
					tagsApplied: 0,
				});
				expect(readTargetCounts).toHaveBeenCalledTimes(2);
				expect(arr.tag.create).not.toHaveBeenCalled();
				expect(arr.movie.update).not.toHaveBeenCalled();
				expect(arr.series.update).not.toHaveBeenCalled();
			},
		);
		it.each(
			[
				undefined,
				null,
				"7",
				[7, 7],
				[2, "7"],
				[false],
				[0],
				[-1],
				[2.5],
				[Number.MAX_SAFE_INTEGER + 1],
			].map((tags) => ({ tags })),
		)("requires the entire existing tag list at creation and update %#", async ({ tags }) => {
			for (const boundary of [1, 2, 3]) {
				const { arr, run } = harness();
				for (let call = 1; call < boundary; call++)
					arr.movie.getById.mockResolvedValueOnce(fullMovie(100, [3]));
				arr.movie.getById.mockResolvedValue(fullMovie(100, [], { tags }));
				expect((await run()).totals).toMatchObject({ tagsApplied: 0, itemsSkipped: 1 });
				expect(arr.tag.create).toHaveBeenCalledTimes(boundary === 3 ? 1 : 0);
				expect(arr.movie.update).not.toHaveBeenCalled();
			}
		});
		it.each([
			[93, { tvdbId: 93 }, 1],
			[undefined, { tvdbId: 93 }, 0],
			[94, { tvdbId: 93 }, 0],
			[93, { tvdbId: 94 }, 0],
			[93, { tvdbId: undefined }, 0],
			[93, { tvdbId: 93, remoteIds: { tvdbId: 97 } }, 0],
		] as const)("agrees with the ledger on both series IDs %#", async (tvdbId, live, expected) => {
			const { arr, run } = harness({}, true);
			const record = { ...fact({ targetKey: "series:100" }), tvdbId };
			readTargetCounts.mockResolvedValue(new Map([["series:100", [record]]]));
			arr.series.getById.mockResolvedValue(fullSeries(100, [1], { tmdbId: 100, ...live }));
			expect((await run()).totals.tagsApplied).toBe(expected);
			expect(arr.tag.create).toHaveBeenCalledTimes(expected);
			expect(arr.series.update).toHaveBeenCalledTimes(expected);
		});
		it("preserves a known non-match for a verified count below the threshold", async () => {
			readTargetCounts.mockResolvedValue(batch(fact({ observedValue: 0 })));
			expect((await harness().run(true)).preview).toMatchObject({
				itemsMatched: 0,
				itemsUnknown: 0,
			});
		});
		it.each([
			{ parameters: { operator: "less_than", count: 10 } },
			{ parameters: { operator: "greater_than", count: -1 } },
			{ plexLibraryFilter: ["Missing Library"] },
			{ ruleType: "plex_last_watched", parameters: { operator: "never" } },
			{
				operator: "AND" as const,
				conditions: [
					{ ruleType: "plex_watch_count", parameters: { operator: "greater_than", count: 1 } },
				],
			},
		])("does not widen other rules %#", async (change) => {
			const { arr, run } = harness(change);
			expect((await run(true)).preview).toMatchObject({ itemsMatched: 0, itemsUnknown: 1 });
			expect(readTargetCounts).not.toHaveBeenCalled();
			expect(arr.movie.update).not.toHaveBeenCalled();
		});
		it.each(["missing", "ambiguous", "inexact", "stale", "wrong-owner", "unscoped", "unavailable"])(
			"keeps %s facts unknown",
			async (kind) => {
				const evidence = fact();
				if (kind === "inexact")
					Object.assign(evidence.status.domains![0]!, {
						evidence: "positive-only",
						valueSemantics: "lower-bound",
					});
				if (kind === "stale") evidence.status.availability = "last-known";
				if (kind === "wrong-owner") evidence.userId = "other";
				if (kind === "unscoped") delete evidence.targetScoped;
				if (kind === "unavailable")
					readTargetCounts.mockRejectedValue(new Error("read unavailable"));
				else
					readTargetCounts.mockResolvedValue(
						kind === "missing"
							? new Map()
							: kind === "ambiguous"
								? batch(evidence, fact({ instanceId: "other" }))
								: batch(evidence),
					);
				expect((await harness().run(true)).preview).toMatchObject({
					itemsMatched: 0,
					itemsUnknown: 1,
				});
			},
		);
		it.each([
			[2, { coordinate: "1:20" }],
			[3, { generationId: "pub-2" }],
			[4, { observedValue: 5 }],
			[4, { instanceId: "plex-2" }],
		] as const)("stops when a still-positive proof changes at read %i", async (n, change) => {
			const { arr, run } = harness();
			for (let i = 1; i < n; i++) readTargetCounts.mockResolvedValueOnce(batch(fact()));
			readTargetCounts.mockResolvedValueOnce(batch(fact(change)));
			expect((await run()).totals).toMatchObject({
				itemsMatched: 1,
				tagsApplied: 0,
				itemsSkipped: 1,
			});
			expect(arr.tag.create).toHaveBeenCalledTimes(n === 4 ? 1 : 0);
			expect(arr.movie.update).not.toHaveBeenCalled();
		});
		it("re-reads the ARR identity after listing tags and stops before create on a different title ID", async () => {
			const { arr, run } = harness();
			arr.movie.getById
				.mockResolvedValueOnce(fullMovie(100))
				.mockResolvedValue(fullMovie(100, [], { tmdbId: 300 }));
			expect((await run()).totals).toMatchObject({
				itemsMatched: 1,
				tagsApplied: 0,
				itemsSkipped: 1,
			});
			expect(arr.tag.create).not.toHaveBeenCalled();
			expect(arr.movie.update).not.toHaveBeenCalled();
		});
	});

	it("does not apply a tag for a negative Plex predicate when section evidence is missing", async () => {
		mockState.failedSources = new Set(["plex"]);
		const evalMod = await import("../../library-cleanup/rule-evaluators.js");
		(evalMod.evaluateSingleConditionState as ReturnType<typeof vi.fn>).mockImplementation(
			(
				_item: unknown,
				ruleType: string,
				_params: unknown,
				_ctx: unknown,
				_filter: unknown,
				failed,
			) =>
				ruleType.startsWith("plex_") && (failed as Set<string>).has("plex")
					? { state: "unknown" }
					: { state: "true", reason: "matched" },
		);
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};

		const result = await executeAutoTagRule({
			rule: makeRule({
				ruleType: "plex_watch_count",
				parameters: { operator: "less_than", count: 1 },
				plexLibraryFilter: ["Missing Library"],
			}),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn().mockReturnValue(arrClient) } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsMatched).toBe(0);
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	it("excludeTags filter: items carrying any excluded tag are skipped before evaluation", async () => {
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie", existingTags: [99] }),
						makeCacheItem({ id: "li-2", arrItemId: 200, itemType: "movie", existingTags: [] }),
					]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule({ excludeTags: [99] }),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsScanned).toBe(2);
		expect(result.totals.itemsMatched).toBe(1); // only li-2 evaluated
		expect(result.totals.tagsApplied).toBe(1);
	});

	it("composite AND rule: requires every condition to match", async () => {
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		// First condition matches, second does not — AND should be false
		let callCount = 0;
		const reasons: Array<string | null> = ["matched", null];
		mockState.evaluateReason = "matched"; // overridden per-call below
		const evalMod = await import("../../library-cleanup/rule-evaluators.js");
		(evalMod.evaluateSingleConditionState as ReturnType<typeof vi.fn>).mockImplementation(() => {
			const reason = reasons[callCount++] ?? null;
			return reason ? { state: "true", reason } : { state: "false" };
		});

		const result = await executeAutoTagRule({
			rule: makeRule({
				ruleType: "composite",
				operator: "AND",
				conditions: [
					{ ruleType: "genre", parameters: { operator: "includes_any", genres: ["family"] } },
					{ ruleType: "year_range", parameters: { operator: "after", year: 2020 } },
				],
			}),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsMatched).toBe(0);
	});

	it("no enabled *arr instances → failed without scanning", async () => {
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([]) },
			libraryCache: { findMany: vi.fn() },
		};

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn() } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("failed");
		expect(prisma.libraryCache.findMany).not.toHaveBeenCalled();
	});

	it("partial: tag-create succeeds, but one item update fails", async () => {
		const arrClient = makeArrClient();
		arrClient.movie.update.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("API error"));

		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([
						makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" }),
						makeCacheItem({ id: "li-2", arrItemId: 200, itemType: "movie" }),
					]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("partial");
		expect(result.totals.tagsApplied).toBe(1);
		expect(result.totals.failures).toBe(1);
	});

	it("buildEvalContextWithHealth throwing falls back to empty context (rule still runs)", async () => {
		mockState.buildContextThrows = true;
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.totals.itemsMatched).toBe(1);
	});

	// ── Edge cases (PR C — defensive coverage) ────────────────────────

	it("instanceFilter to a deleted instance → graceful failure, no crash", async () => {
		// User had `instanceFilter: ["inst-old"]` and then deleted that
		// instance from settings. The serviceInstance.findMany returns
		// empty for the (instance-id + userId + enabled) intersection.
		// Executor must handle this without throwing and report a clear
		// failure message.
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([]) },
			libraryCache: { findMany: vi.fn() },
		};

		const result = await executeAutoTagRule({
			rule: makeRule({ instanceFilter: ["inst-deleted-and-gone"] }),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn() } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("failed");
		expect(result.message).toMatch(/no enabled.*instance/i);
		// Library cache should not be queried — we bailed before that.
		expect(prisma.libraryCache.findMany).not.toHaveBeenCalled();
	});

	it("rule referencing a different user's instance is invisible (userId scope)", async () => {
		// Auto-tagger queries serviceInstance with userId in WHERE — a rule
		// pointing at instance-X owned by user B will see findMany return []
		// when run as user A. We assert the executor reports the same
		// "no instances" failure rather than silently picking up the other
		// user's instance.
		const findMany = vi.fn().mockResolvedValue([]); // Prisma WHERE filters out other user's instances
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany },
			libraryCache: { findMany: vi.fn() },
		};

		const result = await executeAutoTagRule({
			rule: makeRule({ userId: "user-A", instanceFilter: ["inst-owned-by-user-B"] }),
			prisma: prisma as never,
			arrClientFactory: { create: vi.fn() } as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("failed");
		// Verify the WHERE clause includes our userId — proves cross-user leak
		// would require Prisma itself to fail, not just our code.
		const callArgs = findMany.mock.calls[0]?.[0];
		expect(callArgs?.where).toMatchObject({ userId: "user-A" });
	});

	it("corrupted JSON in rule.parameters → wraps gracefully (executor doesn't see parse errors)", async () => {
		// The executor's input is `AutoTagRuleInput` (parsed parameters).
		// Corruption manifests at the route layer when reading the DB row —
		// `parseJsonRecord` returns {} on bad JSON. So the executor itself
		// never sees corrupted input; it sees an empty params object.
		// This test verifies the resulting empty-params rule doesn't crash
		// the executor — it just won't match anything (the per-rule-type
		// evaluator handles missing operator/value).
		mockState.evaluateReason = null; // empty params → no match
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule({ parameters: {} }), // empty params (post-parse-corruption)
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		// No throw — that's the test. Status is success-with-no-matches.
		expect(result.status).toBe("success");
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	it("ensureTag failure (e.g. tag name length rejected by *arr) → counts as failure for all matched items", async () => {
		// Sonarr/Radarr APIs reject tags above ~255 chars. The executor's
		// `ensureTag` does tag.create which throws ArrError. We expect the
		// rule's per-item write to count as failures (tag id never resolved)
		// rather than crashing the whole tick.
		const arrClient = makeArrClient();
		(arrClient.tag.getAll as ReturnType<typeof vi.fn>).mockResolvedValue([]); // tag not present
		(arrClient.tag.create as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error("Tag name exceeds 255 chars"),
		);
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule({ tagName: "x".repeat(300) }),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(result.status).toBe("failed");
		expect(result.totals.tagsApplied).toBe(0);
		expect(result.totals.failures).toBeGreaterThan(0);
		// item.update must NOT have been called — there's no tag id to merge
		expect(arrClient.movie.update).not.toHaveBeenCalled();
	});

	it("excludeTitles regex with malformed pattern is silently skipped, not crashed", async () => {
		// User typed an invalid regex like `[unclosed`. The compileTitlePatterns
		// helper logs a warn and skips the bad pattern; the rule still runs
		// against other criteria.
		const arrClient = makeArrClient();
		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: {
				findMany: vi
					.fn()
					.mockResolvedValue([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]),
			},
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule({ excludeTitles: ["[unclosed-bracket"] }), // invalid regex
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		// No throw, executor proceeds normally — the bad pattern is dropped.
		// Item still matches (mock evaluator returns truthy).
		expect(result.status).toBe("success");
		expect(arrClient.movie.update).toHaveBeenCalledTimes(1);
	});
});

describe("executeAutoTagRule (cursor pagination — v2.18.4 OOM fix)", () => {
	beforeEach(async () => {
		mockState.evaluateReason = "matched";
		mockState.evaluateCalls = 0;
		mockState.buildContextThrows = false;
		mockState.failedSources = new Set();

		const evalMod = await import("../../library-cleanup/rule-evaluators.js");
		(evalMod.evaluateSingleConditionState as ReturnType<typeof vi.fn>).mockImplementation(() => {
			mockState.evaluateCalls++;
			return mockState.evaluateReason
				? { state: "true", reason: mockState.evaluateReason }
				: { state: "false" };
		});
	});

	/**
	 * Pagination contract: when libraryCache returns a full batch (500 rows),
	 * `executeAutoTagRule` must continue paging via cursor until a short batch
	 * tells it to stop. Mocks return 500 rows for the first call and a
	 * 1-row tail for the second; we assert both batches were processed and
	 * the cursor was advanced (skip:1, cursor:{id:<lastIdOfBatch1>}).
	 */
	it("paginates libraryCache via cursor and continues until a short batch terminates the loop", async () => {
		const arrClient = makeArrClient();
		const BATCH_SIZE = 500;

		// Build a batch of 500 cache items + a 1-item tail.
		const firstBatch = Array.from({ length: BATCH_SIZE }, (_, i) =>
			makeCacheItem({ id: `li-${i}`, arrItemId: 1000 + i, itemType: "movie" }),
		);
		const tail = [makeCacheItem({ id: `li-tail`, arrItemId: 9999, itemType: "movie" })];

		const findManySpy = vi.fn().mockResolvedValueOnce(firstBatch).mockResolvedValueOnce(tail);

		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: { findMany: findManySpy },
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		// Two findMany calls — initial + cursor follow-up.
		expect(findManySpy).toHaveBeenCalledTimes(2);

		// First call has no cursor; second call carries the last id from batch 1
		// and the skip:1 hop required by Prisma cursor pagination.
		const firstCall = findManySpy.mock.calls[0]?.[0];
		const secondCall = findManySpy.mock.calls[1]?.[0];
		expect(firstCall).toMatchObject({ take: BATCH_SIZE, orderBy: { id: "asc" } });
		expect(firstCall).not.toHaveProperty("cursor");
		expect(secondCall).toMatchObject({
			take: BATCH_SIZE,
			orderBy: { id: "asc" },
			skip: 1,
			cursor: { id: `li-${BATCH_SIZE - 1}` },
		});

		// totalScanned must aggregate across batches (501), and every matched
		// item must have triggered a tag-write.
		expect(result.totals.itemsScanned).toBe(BATCH_SIZE + 1);
		expect(result.totals.itemsMatched).toBe(BATCH_SIZE + 1);
		expect(arrClient.movie.update).toHaveBeenCalledTimes(BATCH_SIZE + 1);
	});

	it("stops after the first batch when it returns fewer than BATCH_SIZE rows (no extra fetch)", async () => {
		const arrClient = makeArrClient();
		const findManySpy = vi
			.fn()
			.mockResolvedValueOnce([makeCacheItem({ id: "li-1", arrItemId: 100, itemType: "movie" })]);

		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: { findMany: findManySpy },
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		// One short batch ends the loop — no second findMany call.
		expect(findManySpy).toHaveBeenCalledTimes(1);
		expect(result.totals.itemsScanned).toBe(1);
	});

	it("returns scanned: 0 when the first batch is empty (no instances or empty cache)", async () => {
		const arrClient = makeArrClient();
		const findManySpy = vi.fn().mockResolvedValueOnce([]);

		const prisma = {
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			serviceInstance: { findMany: vi.fn().mockResolvedValue([makeInstance()]) },
			libraryCache: { findMany: findManySpy },
		};
		const arrClientFactory = { create: vi.fn().mockReturnValue(arrClient) };

		const result = await executeAutoTagRule({
			rule: makeRule(),
			prisma: prisma as never,
			arrClientFactory: arrClientFactory as never,
			encryptor: {} as never,
			log,
		});

		expect(findManySpy).toHaveBeenCalledTimes(1);
		expect(result.totals.itemsScanned).toBe(0);
		expect(result.totals.itemsMatched).toBe(0);
	});
});
