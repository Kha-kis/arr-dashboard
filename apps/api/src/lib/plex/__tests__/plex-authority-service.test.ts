import { describe, expect, it, vi } from "vitest";
import type { PlexCanonicalObservation } from "../plex-canonical-projection.js";
import { createPositivePlexEpisodeDigest } from "../plex-episode-live-collector.js";

const repositoryMocks = vi.hoisted(() => ({
	loadInstanceSelectedEvidence: vi.fn(),
	loadUserSelectedDisplayEvidence: vi.fn(),
	loadInstanceMutationEvidence: vi.fn(),
	loadPositiveEpisodeEvidence: vi.fn(),
	loadPositiveEpisodeDisplayEvidence: vi.fn(),
	loadPositiveEpisodeParentEvidence: vi.fn(),
	loadTargetScopedPlexWatchCountMutationEvidenceBatch: vi.fn(),
	scanInstanceEpisodeParentPolicyEvidence: vi.fn(),
}));
const refresherMocks = vi.hoisted(() => ({
	collectSettledPlexCacheLiveEvidence: vi.fn(),
}));

vi.mock("../plex-evidence-repository.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../plex-evidence-repository.js")>();
	return {
		...actual,
		loadInstanceSelectedEvidence: repositoryMocks.loadInstanceSelectedEvidence,
		loadUserSelectedDisplayEvidence: repositoryMocks.loadUserSelectedDisplayEvidence,
		loadInstanceMutationEvidence: repositoryMocks.loadInstanceMutationEvidence,
		loadPositiveEpisodeEvidence: repositoryMocks.loadPositiveEpisodeEvidence,
		loadPositiveEpisodeDisplayEvidence: repositoryMocks.loadPositiveEpisodeDisplayEvidence,
		loadPositiveEpisodeParentEvidence: repositoryMocks.loadPositiveEpisodeParentEvidence,
		loadTargetScopedPlexWatchCountMutationEvidenceBatch:
			repositoryMocks.loadTargetScopedPlexWatchCountMutationEvidenceBatch,
		scanInstanceEpisodeParentPolicyEvidence:
			repositoryMocks.scanInstanceEpisodeParentPolicyEvidence,
	};
});

vi.mock("../plex-cache-refresher.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../plex-cache-refresher.js")>();
	return {
		...actual,
		collectSettledPlexCacheLiveEvidence: refresherMocks.collectSettledPlexCacheLiveEvidence,
	};
});

import {
	PlexAuthorityService,
	PlexAuthorityUnavailableError,
	type PlexPersistedSelectionObservation,
	plexEpisodeParentAuthorityChanged,
	settlePlexAuthorityWindow,
} from "../plex-authority-service.js";
import { createPlexTargetLedgerBinding } from "../plex-generation-target-ledger.js";

const section = {
	key: "movies",
	uuid: "movies-uuid",
	title: "Movies",
	type: "movie" as const,
	refreshing: false as const,
	scannedAt: 1_777_000_000,
	updatedAt: 1_777_000_100,
};
const musicSection = {
	key: "music",
	uuid: "music-uuid",
	title: "Music",
	type: "artist",
	refreshing: false,
	scannedAt: 1_777_000_000,
	updatedAt: 1_777_000_100,
};
const secondMovieSection = {
	...section,
	key: "movies-b",
	uuid: "movies-b-uuid",
	title: "Movies B",
};
const firstShowSection = {
	...section,
	key: "shows-a",
	uuid: "shows-a-uuid",
	title: "Shows A",
	type: "show" as const,
};
const secondShowSection = {
	...firstShowSection,
	key: "shows-b",
	uuid: "shows-b-uuid",
	title: "Shows B",
};
const rowA: PlexCanonicalObservation = {
	sectionId: "movies",
	sectionTitle: "Movies",
	mediaType: "movie",
	tmdbId: 1,
	ratingKey: "101",
	title: "A",
	labels: ["Keep"],
	collections: [],
	watchCount: 1,
	watchedByUsers: ["admin"],
	lastWatchedAt: "2026-08-20T12:00:00.000Z",
	onDeck: false,
	userRating: null,
	addedAt: null,
	thumb: null,
};
const rowB: PlexCanonicalObservation = {
	...rowA,
	tmdbId: 2,
	ratingKey: "102",
	title: "B",
	labels: ["Other"],
	watchCount: 0,
	watchedByUsers: [],
	lastWatchedAt: null,
};

function persisted(
	overrides: Partial<PlexPersistedSelectionObservation> = {},
): PlexPersistedSelectionObservation {
	return {
		generationId: "generation-1",
		connectionGeneration: 4,
		identityGeneration: 9,
		providerIdentity: "plex-machine-a",
		metadata: {
			version: 5,
			publicationLevel: "authoritative",
			completeness: "complete",
			itemCount: 2,
			canonicalizationVersion: 1,
			sections: [section],
			roots: [{ sectionKey: "movies", domain: "membership", digest: "a".repeat(64) }],
			targetLedgerVersion: 1,
			targetCount: 2,
			targetDigest: "b".repeat(64),
			partialReasons: [],
			coverageReceipt: {
				version: 1,
				provider: "plex",
				attemptStartedAt: "2026-08-20T11:59:00.000Z",
				observedAt: "2026-08-20T12:00:00.000Z",
				evidence: "complete",
				units: [
					{
						scopeKey: "section:movies",
						expectedRawCount: 2,
						pagesAttempted: 1,
						pagesCompleted: 1,
						rawObserved: 2,
						sourceBindings: 2,
						canonicalEntities: 2,
						acceptedSkips: [],
						fatalCount: 0,
					},
				],
			},
		},
		rows: [rowA, rowB],
		...overrides,
	};
}

function v6Receipt(evidence: "complete" | "positive-only" = "complete") {
	const unit = (scopeKey: string) => ({
		scopeKey,
		expectedRawCount: 1,
		pagesAttempted: 1,
		pagesCompleted: 1,
		rawObserved: 1,
		sourceBindings: 1,
		canonicalEntities: 1,
		acceptedSkips: [],
		fatalCount: 0,
	});
	return {
		version: 2 as const,
		provider: "plex" as const,
		attemptStartedAt: "2026-08-20T11:59:00.000Z",
		observedAt: "2026-08-20T12:00:00.000Z",
		evidence,
		units: [unit("plex:aggregate")],
		publishedCanonicalEntities: 1,
		domains: ["library-inventory", "mapping", "watch-count", "watch-attribution", "on-deck"].map(
			(domain) => ({
				domain,
				evidence: "complete" as const,
				valueSemantics: "exact" as const,
				units: [unit(`plex:${domain}`)],
				...(domain === "mapping" || domain === "watch-count"
					? { publishedCanonicalEntities: 1 }
					: {}),
			}),
		),
	};
}

function probe(overrides: Record<string, unknown> = {}) {
	return {
		activities: [],
		sections: [section, musicSection],
		...overrides,
	};
}

async function settle(
	input: {
		persisted?: PlexPersistedSelectionObservation;
		probes?: Array<ReturnType<typeof probe> | Error>;
		fresh?: PlexCanonicalObservation[][];
		reread?: PlexPersistedSelectionObservation;
		selection?:
			| { kind: "all" }
			| { kind: "targets"; targets: Array<{ mediaType: string; tmdbId: number }> };
		domains?: Array<"membership" | "labels" | "watch">;
		mutation?: boolean;
	} = {},
) {
	const before = input.persisted ?? persisted();
	const probes = [...(input.probes ?? [probe(), probe(), probe()])];
	const fresh = [
		...(input.fresh ?? [
			[rowA, rowB],
			[rowA, rowB],
		]),
	];
	return await settlePlexAuthorityWindow({
		persisted: before,
		selection: input.selection ?? { kind: "all" },
		domains: input.domains ?? ["membership", "labels", "watch"],
		mutation: input.mutation ?? false,
		loadProbe: vi.fn(async () => {
			const value = probes.shift();
			if (value instanceof Error) throw value;
			return value ?? probe();
		}),
		loadFreshRows: vi.fn(async () => fresh.shift() ?? [rowA, rowB]),
		rereadPersisted: vi.fn(async () => input.reread ?? before),
	});
}

async function mutateWithLedgerEvidence(input: {
	readFault?:
		| "probe"
		| "rows"
		| "mismatch"
		| "settlement"
		| "inner-sections"
		| "inner-inventory"
		| "inner-timeout"
		| "inner-incomplete";
	onReadFailure?: () => void;
	pendingLabel?: boolean;
	version?: 5 | 6;
	metadata?: PlexPersistedSelectionObservation["metadata"];
	reread?: Partial<{
		connectionGeneration: number;
		identityGeneration: number;
	}>;
	ledgerRows?: unknown[];
	withBinding?: boolean;
	writeLabel?: Parameters<PlexAuthorityService["mutateMetadataTag"]>[0]["writeLabel"];
	identity?: string;
	applied?: boolean;
	realRepositoryRace?: {
		boundary: "settlement" | "final mutation";
		lastAttemptResult: string;
	};
}) {
	const targetRow = { ...rowA, thumb: "/library/metadata/101/thumb/1" };
	const ledgerTarget = {
		id: "target-1",
		instanceId: "plex-1",
		generationId: "generation-1",
		sectionId: "movies",
		sectionUuid: "movies-uuid",
		mediaType: "movie" as const,
		tmdbId: 1,
		tvdbId: null,
		ratingKey: "101",
	};
	let metadata = (input.metadata ??
		(input.withBinding
			? {
					...persisted().metadata,
					...(input.version === 6 ? { version: 6, coverageReceipt: v6Receipt() } : {}),
					itemCount: 1,
					...createPlexTargetLedgerBinding({
						instanceId: "plex-1",
						generationId: "generation-1",
						connectionGeneration: 4,
						identityGeneration: 9,
						targets: [ledgerTarget],
					}),
				}
			: {
					...persisted().metadata,
					...(input.version === 6 ? { version: 6, coverageReceipt: v6Receipt() } : {}),
					itemCount: 1,
				})) as PlexPersistedSelectionObservation["metadata"];
	if (metadata.version !== 5 && metadata.version !== 6)
		throw new Error("expected receipt-backed mutation metadata");
	const itemCount = metadata.itemCount;
	const receipt = metadata.coverageReceipt;
	if (!receipt) throw new Error("expected receipt-backed mutation metadata");
	if (receipt.version === 1) {
		metadata = {
			...metadata,
			coverageReceipt: {
				...receipt,
				units: receipt.units.map((unit) => ({
					...unit,
					expectedRawCount: itemCount,
					rawObserved: itemCount,
					sourceBindings: itemCount,
					canonicalEntities: itemCount,
				})),
			},
		} as PlexPersistedSelectionObservation["metadata"];
	}
	const evidence = {
		available: true,
		instanceId: "plex-1",
		instanceName: "Plex",
		generationId: "generation-1",
		publishedAt: new Date("2026-08-20T12:00:00.000Z"),
		itemCount: 1,
		connectionGeneration: 4,
		identityGeneration: 9,
		metadata,
		generationStatus: {
			instanceId: "plex-1",
			lastRefreshedAt: new Date("2026-08-20T12:00:00.000Z"),
			lastResult: "success",
			lastErrorMessage: null,
			lastAttemptAt: new Date("2026-08-20T12:00:00.000Z"),
			lastAttemptResult: "success",
			lastAttemptErrorMessage: null,
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			generationId: "generation-1",
			generationMetadata: JSON.stringify(metadata),
		},
		sections: metadata.sections,
		rows: [targetRow],
		evidence: {
			availability: "current" as const,
			authority: "authoritative" as const,
			attemptState: "success" as const,
			publicationLevel: "authoritative" as const,
			completeness: "complete" as const,
			reasonCodes: [],
		},
	};
	const reread = { ...evidence, ...input.reread };
	repositoryMocks.loadInstanceSelectedEvidence.mockReset();
	repositoryMocks.loadInstanceSelectedEvidence
		.mockResolvedValueOnce(evidence)
		.mockResolvedValueOnce(reread)
		.mockResolvedValue(reread);
	const updateMetadataTags = vi.fn().mockResolvedValue(undefined);
	const plexGenerationTarget = {
		findMany: vi
			.fn()
			.mockResolvedValue(input.ledgerRows ?? (input.withBinding ? [ledgerTarget] : [])),
	};
	const plexCache = {
		findMany: vi.fn(() => {
			if (input.realRepositoryRace) {
				return Promise.resolve([
					{
						...targetRow,
						id: "row-1",
						instanceId: "plex-1",
						connectionGeneration: 4,
						identityGeneration: 9,
						labels: JSON.stringify(targetRow.labels),
						collections: JSON.stringify(targetRow.collections),
						watchedByUsers: JSON.stringify(targetRow.watchedByUsers),
						lastWatchedAt: new Date(targetRow.lastWatchedAt!),
					},
				]);
			}
			throw new Error("synthetic cache backfill");
		}),
		count: vi.fn().mockResolvedValue(1),
	};
	let statusReads = 0;
	if (input.realRepositoryRace) {
		const actual = await vi.importActual<typeof import("../plex-evidence-repository.js")>(
			"../plex-evidence-repository.js",
		);
		repositoryMocks.loadInstanceSelectedEvidence.mockReset();
		repositoryMocks.loadInstanceSelectedEvidence.mockImplementation(
			actual.loadInstanceSelectedEvidence,
		);
	}
	refresherMocks.collectSettledPlexCacheLiveEvidence.mockReset();
	refresherMocks.collectSettledPlexCacheLiveEvidence.mockResolvedValue({
		complete: true,
		inventoryTargets: [ledgerTarget],
	});
	if (input.readFault === "settlement" || input.readFault?.startsWith("inner-")) {
		const actual = await vi.importActual<typeof import("../plex-cache-refresher.js")>(
			"../plex-cache-refresher.js",
		);
		refresherMocks.collectSettledPlexCacheLiveEvidence.mockImplementationOnce(
			actual.collectSettledPlexCacheLiveEvidence,
		);
	}
	let sectionReads = 0;
	let pageReads = 0;
	let probeCount = 0;
	const service = new PlexAuthorityService({
		onReadFailure: input.onReadFailure,
		prisma: {
			serviceInstance: {
				findFirst: vi.fn().mockResolvedValue({
					id: "plex-1",
					userId: "user-1",
					service: "PLEX",
					enabled: true,
					expectedIdentity: "plex-machine-a",
					connectionGeneration: 4,
					identityGeneration: 9,
					identityStatus: "VERIFIED",
					identityKind: "plex-machine-identifier",
					identityVerifiedAt: new Date("2026-08-20T10:00:00.000Z"),
					updatedAt: new Date("2026-08-20T10:00:00.000Z"),
				}),
			},
			cacheRefreshStatus: {
				findMany: vi.fn(async () => {
					statusReads += 1;
					const race = input.realRepositoryRace;
					const transitionAt = race?.boundary === "settlement" ? 4 : 6;
					return [
						{
							...evidence.generationStatus,
							cacheType: "plex",
							...(race && statusReads >= transitionAt
								? { lastAttemptResult: race.lastAttemptResult }
								: {}),
						},
					];
				}),
			},
			labelSyncMutationAttempt: { count: vi.fn(async () => (input.pendingLabel ? 1 : 0)) },
			plexGenerationTarget,
			plexCache,
		} as never,
		log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
		createClient: () =>
			({
				getActivities: vi.fn(async () => {
					probeCount++;
					if (input.readFault === "probe" || (input.readFault === "settlement" && probeCount === 4))
						throw new DOMException("unavailable", "TimeoutError");
					return [];
				}),
				getLibrarySettlementSections: vi.fn().mockResolvedValue([section, musicSection]),
				getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "admin" }]),
				getLibrarySections: vi.fn(async () => {
					sectionReads++;
					return [
						{
							key: "movies",
							title:
								input.readFault === "inner-sections" && sectionReads === 2 ? "Edited" : "Movies",
							type: "movie",
						},
					];
				}),
				getLibraryItemsWithCoverage: vi.fn(async () => {
					pageReads++;
					if (input.readFault === "inner-timeout" && pageReads === 2)
						throw new DOMException("timeout", "TimeoutError");
					if (input.readFault === "inner-incomplete" && pageReads === 2)
						return {
							items: [],
							expectedRawCount: 1,
							rawObserved: 0,
							pagesAttempted: 1,
							pagesCompleted: 0,
							reason: "page-failure",
						};
					return {
						items: [
							{
								ratingKey: input.readFault === "inner-inventory" && pageReads === 2 ? "102" : "101",
								title: "A",
								type: "movie",
								viewCount: 0,
								Guid: [{ id: "tmdb://1" }],
							},
						],
						expectedRawCount: 1,
						rawObserved: 1,
						pagesAttempted: 1,
						pagesCompleted: 1,
						reason: null,
					};
				}),
				getLibraryItems: vi.fn().mockResolvedValue([
					{
						ratingKey: "101",
						title: "A",
						type: "movie",
						Guid: [{ id: "tmdb://1" }],
					},
				]),
				getHistory: vi.fn().mockResolvedValue([]),
				verifyHistorySnapshot: vi.fn().mockResolvedValue(undefined),
				getOnDeck: vi.fn().mockResolvedValue([]),
				getIdentity: vi
					.fn()
					.mockResolvedValue({ machineIdentifier: input.identity ?? "plex-machine-a" }),
				hasMetadataLabel: vi.fn().mockResolvedValue(input.applied ?? false),
				updateMetadataTags,
			}) as never,
	});
	const fresh = vi
		.spyOn(
			service as unknown as { freshRows: () => Promise<readonly PlexCanonicalObservation[]> },
			"freshRows",
		)
		.mockResolvedValue([targetRow]);
	if (input.readFault === "rows")
		fresh.mockRejectedValueOnce(new DOMException("read timeout", "TimeoutError"));
	if (input.readFault === "mismatch") fresh.mockResolvedValueOnce([]);
	const result = await service.mutateMetadataTag({
		writeLabel: input.writeLabel,
		userId: "user-1",
		instanceId: "plex-1",
		target: { mediaType: "movie", tmdbId: 1 },
		expectedRatingKey: "101",
		type: "label",
		action: "add",
		name: "Keep",
	});
	return {
		result,
		updateMetadataTags,
		plexGenerationTarget,
		plexCache,
		probeCount,
		sectionReads,
		pageReads,
	};
}

describe("PlexAuthorityService settlement window", () => {
	it("owns target-scoped watch-count mutation evidence delegation", async () => {
		const prisma = {};
		const input = {
			userId: "user-1",
			instanceId: "plex-1",
			targets: [{ mediaType: "series" as const, tmdbId: 42 }],
			maxAgeMs: 60_000,
		};
		const expected = { available: false as const };
		repositoryMocks.loadTargetScopedPlexWatchCountMutationEvidenceBatch.mockResolvedValue(expected);
		const service = new PlexAuthorityService({ prisma: prisma as never, log: {} as never });
		const readEvidence = (
			service as unknown as {
				readTargetScopedWatchCountMutationEvidence?: (value: typeof input) => Promise<unknown>;
			}
		).readTargetScopedWatchCountMutationEvidence;

		expect(readEvidence).toBeTypeOf("function");
		await expect(readEvidence!.call(service, input)).resolves.toEqual(expected);
		expect(
			repositoryMocks.loadTargetScopedPlexWatchCountMutationEvidenceBatch,
		).toHaveBeenCalledWith(prisma, input);
	});

	it("reads admitted selected cache evidence without entering live settlement", async () => {
		const prisma = {
			serviceInstance: {
				findMany: vi.fn(() => {
					throw new Error("display reads must not resolve instances or probe Plex");
				}),
			},
		} as never;
		const displayEvidence = {
			available: true,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "generation-1",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: persisted().metadata,
			generationStatus: {
				instanceId: "plex-1",
				lastRefreshedAt: new Date("2026-08-20T12:00:00.000Z"),
				lastResult: "partial",
				lastErrorMessage: null,
				lastAttemptAt: new Date("2026-08-20T12:00:00.000Z"),
				lastAttemptResult: "partial",
				lastAttemptErrorMessage: null,
				itemCount: 1,
				connectionGeneration: 4,
				identityGeneration: 9,
				generationId: "generation-1",
				generationMetadata: JSON.stringify(persisted().metadata),
			},
			sections: [section],
			rows: [rowA],
			selection: { kind: "on-deck", limit: 50 },
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		} as never;
		repositoryMocks.loadUserSelectedDisplayEvidence.mockResolvedValue([displayEvidence]);
		const service = new PlexAuthorityService({ prisma, log: {} as never });
		const input = {
			userId: "user-1",
			selection: { kind: "on-deck", limit: 50 } as const,
			domains: ["membership", "display", "on-deck"] as const,
		};

		await expect(service.readUserSelectedDisplay(input)).resolves.toEqual([displayEvidence]);
		expect(repositoryMocks.loadUserSelectedDisplayEvidence).toHaveBeenCalledWith(prisma, input);
	});

	it("reads final attempt provenance through the real user display repository without live authority", async () => {
		const actual = await vi.importActual<typeof import("../plex-evidence-repository.js")>(
			"../plex-evidence-repository.js",
		);
		repositoryMocks.loadUserSelectedDisplayEvidence.mockImplementation(
			actual.loadUserSelectedDisplayEvidence,
		);
		const metadata = persisted().metadata;
		let statusReads = 0;
		const service = new PlexAuthorityService({
			prisma: {
				serviceInstance: {
					findMany: vi.fn().mockResolvedValue([
						{
							id: "plex-1",
							userId: "user-1",
							service: "PLEX",
							enabled: true,
							label: "Plex",
							expectedIdentity: "plex-machine-a",
							connectionGeneration: 4,
							identityGeneration: 9,
							identityStatus: "VERIFIED",
							identityKind: "plex-machine-identifier",
							identityVerifiedAt: new Date("2026-08-20T10:00:00.000Z"),
							updatedAt: new Date("2026-08-20T10:00:00.000Z"),
						},
					]),
				},
				cacheRefreshStatus: {
					findMany: vi.fn(async () => [
						{
							instanceId: "plex-1",
							cacheType: "plex",
							generationId: "generation-1",
							generationMetadata: JSON.stringify(metadata),
							itemCount: 2,
							connectionGeneration: 4,
							identityGeneration: 9,
							lastRefreshedAt: new Date("2026-08-20T12:00:00.000Z"),
							lastResult: "success",
							lastErrorMessage: null,
							lastAttemptAt: new Date("2026-08-20T12:00:00.000Z"),
							lastAttemptResult: ++statusReads === 1 ? "success" : "in_progress:next-attempt",
							lastAttemptErrorMessage: null,
						},
					]),
				},
				plexCache: {
					count: vi.fn().mockResolvedValue(2),
					findMany: vi.fn().mockResolvedValue(
						[rowA, rowB].map((row, index) => ({
							...row,
							id: `row-${index}`,
							instanceId: "plex-1",
							connectionGeneration: 4,
							identityGeneration: 9,
							labels: JSON.stringify(row.labels),
							collections: JSON.stringify(row.collections),
							watchedByUsers: JSON.stringify(row.watchedByUsers),
							lastWatchedAt: row.lastWatchedAt == null ? null : new Date(row.lastWatchedAt),
						})),
					),
				},
			} as never,
			log: {} as never,
			createClient: () => {
				throw new Error("display must not probe live authority");
			},
		});
		await expect(
			service.readUserSelectedDisplay({
				userId: "user-1",
				selection: {
					kind: "targets",
					targets: [
						{ tmdbId: 1, mediaType: "movie" },
						{ tmdbId: 2, mediaType: "movie" },
					],
				},
				domains: ["membership", "display"],
				now: new Date("2026-08-20T12:00:30.000Z"),
			}),
		).resolves.toMatchObject([
			{
				available: true,
				rows: [{ tmdbId: 1 }, { tmdbId: 2 }],
				evidence: {
					availability: "last-known",
					authority: "unavailable",
					attemptState: "in_progress",
					reasonCodes: ["latest_attempt_in_progress"],
				},
				providerStatus: { availability: "last-known", latestAttempt: "running" },
				generationStatus: { lastAttemptResult: "in_progress:next-attempt" },
			},
		]);
	});

	it("keeps cleanup-facing exact scans from delivering a batch after the scanner observes a failed attempt", async () => {
		const target = {
			id: "target-1",
			instanceId: "plex-1",
			generationId: "generation-1",
			sectionId: "movies",
			sectionUuid: "movies-uuid",
			mediaType: "movie" as const,
			tmdbId: 1,
			tvdbId: null,
			ratingKey: "101",
		};
		const base = persisted();
		if (base.metadata.version !== 5) throw new Error("expected V5 metadata");
		const metadata = {
			...base.metadata,
			itemCount: 1,
			...createPlexTargetLedgerBinding({
				instanceId: "plex-1",
				generationId: "generation-1",
				connectionGeneration: 4,
				identityGeneration: 9,
				targets: [target],
			}),
			coverageReceipt: {
				...base.metadata.coverageReceipt,
				units: base.metadata.coverageReceipt.units.map((unit) => ({
					...unit,
					expectedRawCount: 1,
					rawObserved: 1,
					sourceBindings: 1,
					canonicalEntities: 1,
				})),
			},
		};
		const failedStatus = {
			instanceId: "plex-1",
			lastRefreshedAt: new Date("2026-08-20T12:00:00.000Z"),
			lastResult: "success",
			lastErrorMessage: null,
			lastAttemptAt: new Date("2026-08-20T13:00:00.000Z"),
			lastAttemptResult: "error",
			lastAttemptErrorMessage: "private failed scan marker",
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			generationId: "generation-1",
			generationMetadata: JSON.stringify(metadata),
		};
		const current = {
			available: true as const,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "generation-1",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata,
			generationStatus: {
				...failedStatus,
				lastAttemptAt: failedStatus.lastRefreshedAt,
				lastAttemptResult: "success",
				lastAttemptErrorMessage: null,
			},
			sections: metadata.sections,
			rows: [rowA],
			providerStatus: {
				availability: "current" as const,
				evidence: "complete" as const,
				observedAt: "2026-08-20T12:00:00.000Z",
				ageSeconds: 0,
				latestAttempt: "successful" as const,
				reasonCodes: [],
			},
			evidence: {
				availability: "current" as const,
				authority: "authoritative" as const,
				attemptState: "success" as const,
				publicationLevel: "authoritative" as const,
				completeness: "complete" as const,
				reasonCodes: [],
			},
		};
		const findMany = vi.fn(async () => [failedStatus]);
		const plexCache = {
			findMany: vi.fn(async () => [
				{
					...rowA,
					id: "row-1",
					instanceId: "plex-1",
					connectionGeneration: 4,
					identityGeneration: 9,
				},
			]),
		};
		const service = new PlexAuthorityService({
			prisma: {
				serviceInstance: {
					findFirst: vi.fn().mockResolvedValue({
						id: "plex-1",
						userId: "user-1",
						service: "PLEX",
						enabled: true,
						label: "Plex",
						expectedIdentity: "plex-machine-a",
						identityStatus: "VERIFIED",
						identityKind: "PLEX_MACHINE_IDENTIFIER",
						identityVerifiedAt: new Date("2026-08-20T10:00:00.000Z"),
						connectionGeneration: 4,
						identityGeneration: 9,
					}),
				},
				cacheRefreshStatus: { findMany },
				plexCache,
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue([target]) },
			} as never,
			log: {} as never,
		});
		vi.spyOn(service, "readInstance").mockResolvedValue(current as never);
		const batches: string[] = [];

		const result = await service.scanInstanceExactPolicy({
			userId: "user-1",
			instanceId: "plex-1",
			domains: ["membership"],
			mutation: true,
			now: new Date("2026-08-20T14:00:00.000Z"),
			maxAgeMs: 3 * 60 * 60 * 1000,
			onBatch: ({ rows }) => {
				batches.push(...rows.map((entry) => entry.id));
			},
		});

		expect(batches).toEqual([]);
		expect(result).toMatchObject({
			available: false,
			providerStatus: { availability: "last-known", latestAttempt: "failed" },
		});
		expect(JSON.stringify(result)).not.toContain("private failed scan marker");
	});

	it("exposes ledger-bound positive episode rows as lower bounds", async () => {
		const target = {
			id: "target-episode",
			instanceId: "plex-1",
			generationId: "generation-v4",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 42,
			tvdbId: 84,
			ratingKey: "show-42",
		};
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			targets: [target],
		});
		const positiveEpisodeRow = {
			id: "episode-1",
			instanceId: "plex-1",
			showTmdbId: 42,
			seasonNumber: 1,
			episodeNumber: 1,
			ratingKey: "episode-1",
			title: "Pilot",
			watched: true,
			watchedByUsers: "[]",
			lastWatchedAt: null,
			watchCount: 3,
			refreshedAt: new Date("2026-08-20T12:00:00.000Z"),
			sourceFingerprint: "source-1",
			connectionGeneration: 4,
			identityGeneration: 9,
		};
		const episodeDigest = createPositivePlexEpisodeDigest(
			[
				{
					instanceId: target.instanceId,
					generationId: target.generationId,
					showTmdbId: target.tmdbId,
					sectionId: target.sectionId,
					sectionUuid: target.sectionUuid,
					mediaType: "series",
					tvdbId: target.tvdbId,
					ratingKey: target.ratingKey,
				},
			],
			[positiveEpisodeRow],
		);
		const observed = {
			available: true,
			instanceId: "plex-1",
			generationId: "episode-generation-v3",
			parentGenerationId: "generation-v4",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 3,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 1,
				canonicalizationVersion: 1,
				capability: {
					domain: "episodes",
					field: "watchCount",
					semantics: "lower-bound",
					operator: "greater_than",
				},
				parentPlexGenerationId: "generation-v4",
				parentMetadataVersion: 4,
				parentPublicationLevel: "positive-only",
				parentTargetDigest: targetBinding.targetDigest,
				episodeDigest,
				partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
				connectionGeneration: 4,
				identityGeneration: 9,
			},
			parentMetadata: {
				version: 4,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 1,
				canonicalizationVersion: 1,
				sections: [firstShowSection],
				observedRoots: [
					{ sectionKey: firstShowSection.key, domain: "episode-parents", digest: "a".repeat(64) },
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				...targetBinding,
				partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
			},
			rows: [positiveEpisodeRow],
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		};
		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValue(observed);
		repositoryMocks.loadPositiveEpisodeDisplayEvidence.mockResolvedValue({
			...observed,
			evidence: {
				...observed.evidence,
				availability: "last-known",
				authority: "unavailable",
				attemptState: "error",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_failed"],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue([target]) },
			} as never,
			log: {} as never,
		});

		const result = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});

		expect(result).toMatchObject({
			available: true,
			capability: {
				domain: "episodes",
				field: "watchCount",
				semantics: "lower-bound",
				operator: "greater_than",
			},
			provenance: {
				parentPlexGenerationId: "generation-v4",
				parentTargetDigest: targetBinding.targetDigest,
			},
			rows: [
				{
					showTmdbId: 42,
					seasonNumber: 1,
					episodeNumber: 1,
					ratingKey: "episode-1",
					lowerBound: 3,
					sourceFingerprint: "source-1",
					soleParentTarget: expect.objectContaining({
						generationId: "generation-v4",
						sectionId: "shows-a",
						ratingKey: "show-42",
					}),
				},
			],
		});
		if (result.available) expect(result.rows[0]).not.toHaveProperty("watchCount");

		const display = await service.readPositiveEpisodeDisplayEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(display).toMatchObject({
			available: true,
			provenance: {
				publicationLevel: "positive-only",
				completeness: "partial",
			},
			evidence: {
				availability: "last-known",
				authority: "unavailable",
				attemptState: "error",
				publicationLevel: "positive-only",
			},
			rows: [
				{
					showTmdbId: 42,
					seasonNumber: 1,
					episodeNumber: 1,
					title: "Pilot",
					watched: true,
					watchedByUsers: "[]",
					lastWatchedAt: null,
					soleParentTarget: {
						sectionId: "shows-a",
						ratingKey: "show-42",
					},
				},
			],
		});

		const strictWithInjectedDisplayFlag = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
			displayOnly: true,
		} as never);
		expect(strictWithInjectedDisplayFlag).toMatchObject({
			available: true,
			evidence: { availability: "current", authority: "positive-only" },
		});

		repositoryMocks.loadPositiveEpisodeDisplayEvidence.mockResolvedValueOnce({
			...observed,
			evidence: {
				...observed.evidence,
				availability: "last-known",
				authority: "unavailable",
				attemptState: "in_progress",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_in_progress"],
			},
		});
		const runningDisplay = await service.readPositiveEpisodeDisplayEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(runningDisplay).toMatchObject({
			available: true,
			evidence: {
				availability: "last-known",
				authority: "unavailable",
				attemptState: "in_progress",
				publicationLevel: "positive-only",
			},
		});

		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValueOnce({
			available: false,
			evidence: {
				availability: "last-known",
				authority: "unavailable",
				attemptState: "in_progress",
				publicationLevel: "unavailable",
				completeness: "unknown",
				reasonCodes: ["latest_attempt_in_progress"],
			},
		});
		const strictRunningUnavailable = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(strictRunningUnavailable).toMatchObject({
			available: false,
			evidence: { authority: "unavailable", reasonCodes: ["latest_attempt_in_progress"] },
		});

		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValueOnce({
			available: false,
			evidence: {
				availability: "last-known",
				authority: "unavailable",
				attemptState: "error",
				publicationLevel: "unavailable",
				completeness: "unknown",
				reasonCodes: ["latest_attempt_failed"],
			},
		});
		const strictUnavailable = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(strictUnavailable).toMatchObject({
			available: false,
			evidence: { authority: "unavailable", reasonCodes: ["latest_attempt_failed"] },
		});

		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValueOnce({
			...observed,
			parentMetadata: {
				...observed.parentMetadata,
				version: 6,
				ambiguousTmdbCandidates: [{ mediaType: "movie", tmdbId: 42 }],
			},
		});
		const crossMediaTypeAmbiguity = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(crossMediaTypeAmbiguity).toMatchObject({ available: true, rows: [{ showTmdbId: 42 }] });

		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValueOnce({
			...observed,
			metadata: {
				...observed.metadata,
				episodeDigest: createPositivePlexEpisodeDigest([], [positiveEpisodeRow]),
			},
			parentMetadata: {
				...observed.parentMetadata,
				version: 6,
				ambiguousTmdbCandidates: [
					{ mediaType: "series", tmdbId: 42 },
					{ mediaType: "movie", tmdbId: 84 },
				],
			},
		});
		const ambiguousParent = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(ambiguousParent).toMatchObject({ available: true, rows: [] });

		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValueOnce({
			...observed,
			metadata: { ...observed.metadata, episodeDigest: "d".repeat(64) },
		});
		const tampered = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});
		expect(tampered).toMatchObject({
			available: false,
			evidence: { reasonCodes: ["plex_content_digest_changed"] },
		});
	});

	it("omits positive episode rows for duplicate parent targets", async () => {
		const targets = [
			{
				id: "target-42-a",
				instanceId: "plex-1",
				generationId: "generation-v4-duplicate",
				sectionId: "shows-a",
				sectionUuid: "shows-a-uuid",
				mediaType: "series" as const,
				tmdbId: 42,
				tvdbId: 84,
				ratingKey: "show-42-a",
			},
			{
				id: "target-42-b",
				instanceId: "plex-1",
				generationId: "generation-v4-duplicate",
				sectionId: "shows-b",
				sectionUuid: "shows-b-uuid",
				mediaType: "series" as const,
				tmdbId: 42,
				tvdbId: 84,
				ratingKey: "show-42-b",
			},
		];
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: "plex-1",
			generationId: "generation-v4-duplicate",
			connectionGeneration: 4,
			identityGeneration: 9,
			targets,
		});
		repositoryMocks.loadPositiveEpisodeEvidence.mockResolvedValue({
			available: true,
			instanceId: "plex-1",
			generationId: "episode-generation-v3-duplicate",
			parentGenerationId: "generation-v4-duplicate",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 3,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 0,
				canonicalizationVersion: 1,
				capability: {
					domain: "episodes",
					field: "watchCount",
					semantics: "lower-bound",
					operator: "greater_than",
				},
				parentPlexGenerationId: "generation-v4-duplicate",
				parentMetadataVersion: 4,
				parentPublicationLevel: "positive-only",
				parentTargetDigest: targetBinding.targetDigest,
				episodeDigest: createPositivePlexEpisodeDigest([], []),
				partialReasons: [{ code: "ambiguous_episode_parent_targets", count: 2 }],
				connectionGeneration: 4,
				identityGeneration: 9,
			},
			parentMetadata: {
				version: 4,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 2,
				canonicalizationVersion: 1,
				sections: [firstShowSection, secondShowSection],
				observedRoots: [
					{ sectionKey: firstShowSection.key, domain: "episode-parents", digest: "a".repeat(64) },
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				...targetBinding,
				partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
			},
			rows: [],
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue(targets) },
			} as never,
			log: {} as never,
		});

		const result = await service.readPositiveEpisodeEvidence({
			userId: "user-1",
			instanceId: "plex-1",
		});

		expect(result).toMatchObject({ available: true, rows: [] });
	});

	it("reads only ledger-verified observed Show parents from a positive V4 generation", async () => {
		const target = {
			id: "target-1",
			instanceId: "plex-1",
			generationId: "generation-v4",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 42,
			tvdbId: 84,
			ratingKey: "show-42",
		};
		const duplicateTarget = {
			...target,
			id: "target-42-copy",
			sectionId: "shows-b",
			sectionUuid: "shows-b-uuid",
			ratingKey: "show-42-copy",
		};
		const sameSectionDuplicateTarget = {
			...target,
			id: "target-42-same-section-copy",
			ratingKey: "show-42-same-section-copy",
		};
		const otherTarget = {
			...duplicateTarget,
			id: "target-99",
			tmdbId: 99,
			tvdbId: 198,
			ratingKey: "show-99",
		};
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			targets: [target, sameSectionDuplicateTarget, duplicateTarget, otherTarget],
		});
		repositoryMocks.loadPositiveEpisodeParentEvidence.mockResolvedValue({
			available: true,
			instanceId: "plex-1",
			generationId: "generation-v4",
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 4,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 2,
				canonicalizationVersion: 1,
				sections: [firstShowSection, secondShowSection],
				observedRoots: [
					{ sectionKey: firstShowSection.key, domain: "episode-parents", digest: "a".repeat(64) },
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				...targetBinding,
				partialReasons: [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }],
			},
			rows: [
				{
					...rowA,
					instanceId: "plex-1",
					mediaType: "series",
					tmdbId: 42,
					sectionId: "shows-a",
					ratingKey: "show-42",
					connectionGeneration: 4,
					identityGeneration: 9,
				},
				{
					...rowA,
					instanceId: "plex-1",
					mediaType: "series",
					tmdbId: 99,
					sectionId: "shows-b",
					ratingKey: "show-99",
					connectionGeneration: 4,
					identityGeneration: 9,
				},
			],
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				serviceInstance: {
					findFirst: vi.fn().mockResolvedValue({
						id: "plex-1",
						userId: "user-1",
						service: "PLEX",
						enabled: true,
					}),
				},
				plexGenerationTarget: {
					findMany: vi
						.fn()
						.mockResolvedValue([target, sameSectionDuplicateTarget, duplicateTarget, otherTarget]),
				},
			} as never,
			log: {} as never,
		});

		const result = await service.readPositiveEpisodeParents({
			userId: "user-1",
			instanceId: "plex-1",
			showTmdbIds: [42, 99, 999],
		});
		expect(result.available).toBe(true);
		if (!result.available) return;
		expect(result).toMatchObject({
			available: true,
			capability: {
				domain: "episode-parents",
				field: "membership",
				semantics: "observed-targets-only",
			},
			rows: expect.arrayContaining([
				expect.objectContaining({ tmdbId: 42, sectionId: "shows-a", ratingKey: "show-42" }),
				expect.objectContaining({ tmdbId: 99, sectionId: "shows-b", ratingKey: "show-99" }),
			]),
			targets: expect.arrayContaining([
				expect.objectContaining({ tmdbId: 42, ratingKey: "show-42" }),
				expect.objectContaining({
					tmdbId: 42,
					sectionId: "shows-a",
					ratingKey: "show-42-same-section-copy",
				}),
				expect.objectContaining({ tmdbId: 99, ratingKey: "show-99" }),
			]),
		});
		expect(result.targets).toHaveLength(3);
		expect(result.targets).not.toContainEqual(
			expect.objectContaining({ ratingKey: "show-42-copy" }),
		);
		expect(result).not.toMatchObject({
			rows: [expect.objectContaining({ watchCount: expect.anything() })],
		});
	});

	it("preserves partial reasons from a receipt-valid positive V5 parent", async () => {
		const target = {
			id: "target-v5",
			instanceId: "plex-1",
			generationId: "generation-v5-positive",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 42,
			tvdbId: 84,
			ratingKey: "show-42",
		};
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			targets: [target],
		});
		const partialReasons = [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }];
		repositoryMocks.loadPositiveEpisodeParentEvidence.mockResolvedValue({
			available: true,
			instanceId: "plex-1",
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 5,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 1,
				canonicalizationVersion: 1,
				sections: [firstShowSection],
				observedRoots: [
					{ sectionKey: firstShowSection.key, domain: "episode-parents", digest: "a".repeat(64) },
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				...targetBinding,
				partialReasons,
				coverageReceipt: {
					version: 1,
					provider: "plex",
					attemptStartedAt: "2026-08-20T11:59:00.000Z",
					observedAt: "2026-08-20T12:00:00.000Z",
					evidence: "positive-only",
					units: [
						{
							scopeKey: "section:shows-a",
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
			},
			rows: [
				{
					...rowA,
					instanceId: "plex-1",
					mediaType: "series",
					tmdbId: 42,
					sectionId: "shows-a",
					ratingKey: "show-42",
					connectionGeneration: 4,
					identityGeneration: 9,
				},
			],
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue([target]) },
			} as never,
			log: {} as never,
		});

		const result = await service.readPositiveEpisodeParents({
			userId: "user-1",
			instanceId: "plex-1",
		});

		expect(result).toMatchObject({
			available: true,
			partialReasons,
			provenance: {
				publicationLevel: "positive-only",
				completeness: "partial",
			},
			rows: [
				{
					instanceId: "plex-1",
					tmdbId: 42,
					sectionId: "shows-a",
					ratingKey: "show-42",
				},
			],
		});
	});

	it("preserves partial reasons from a receipt-valid positive V6 parent", async () => {
		const target = {
			id: "target-v6",
			instanceId: "plex-1",
			generationId: "generation-v6-positive",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 42,
			tvdbId: 84,
			ratingKey: "show-42",
		};
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			targets: [target],
		});
		const partialReasons = [{ code: "currentItemsWithoutTmdbMetadata", count: 1 }];
		repositoryMocks.loadPositiveEpisodeParentEvidence.mockResolvedValue({
			available: true,
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 6,
				publicationLevel: "positive-only",
				completeness: "partial",
				itemCount: 1,
				canonicalizationVersion: 1,
				sections: [firstShowSection],
				observedRoots: [
					{ sectionKey: firstShowSection.key, domain: "episode-parents", digest: "a".repeat(64) },
				],
				capabilities: [
					{
						domain: "episode-parents",
						field: "membership",
						semantics: "observed-targets-only",
						operators: [],
					},
				],
				...targetBinding,
				partialReasons,
				coverageReceipt: v6Receipt("positive-only"),
			},
			rows: [
				{
					...rowA,
					instanceId: target.instanceId,
					mediaType: "series",
					tmdbId: target.tmdbId,
					sectionId: target.sectionId,
					ratingKey: target.ratingKey,
					connectionGeneration: 4,
					identityGeneration: 9,
				},
			],
			evidence: {
				availability: "current",
				authority: "positive-only",
				attemptState: "partial",
				publicationLevel: "positive-only",
				completeness: "partial",
				reasonCodes: ["latest_attempt_partial"],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue([target]) },
			} as never,
			log: {} as never,
		});

		await expect(
			service.readPositiveEpisodeParents({ userId: "user-1", instanceId: target.instanceId }),
		).resolves.toMatchObject({ available: true, partialReasons });
	});

	it("uses an authoritative V3 generation through the positive parent reader", async () => {
		const target = {
			id: "target-v3",
			instanceId: "plex-1",
			generationId: "generation-v3",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 42,
			tvdbId: 84,
			ratingKey: "show-42",
		};
		const targetBinding = createPlexTargetLedgerBinding({
			instanceId: target.instanceId,
			generationId: target.generationId,
			connectionGeneration: 4,
			identityGeneration: 9,
			targets: [target],
		});
		repositoryMocks.loadPositiveEpisodeParentEvidence.mockResolvedValue({
			available: true,
			instanceId: "plex-1",
			generationId: "generation-v3",
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: {
				version: 3,
				publicationLevel: "authoritative",
				completeness: "complete",
				itemCount: 1,
				canonicalizationVersion: 1,
				sections: [firstShowSection],
				roots: [{ sectionKey: "shows-a", domain: "episode-parents", digest: "a".repeat(64) }],
				...targetBinding,
			},
			rows: [
				{
					...rowA,
					instanceId: "plex-1",
					mediaType: "series",
					tmdbId: 42,
					sectionId: "shows-a",
					ratingKey: "show-42",
					connectionGeneration: 4,
					identityGeneration: 9,
				},
			],
			evidence: {
				availability: "current",
				authority: "authoritative",
				attemptState: "success",
				publicationLevel: "authoritative",
				completeness: "complete",
				reasonCodes: [],
			},
		});
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue([target]) },
			} as never,
			log: {} as never,
		});

		const result = await service.readPositiveEpisodeParents({
			userId: "user-1",
			instanceId: "plex-1",
			showTmdbIds: [42],
		});

		expect(result).toMatchObject({
			available: true,
			provenance: { publicationLevel: "authoritative", completeness: "complete" },
			partialReasons: [],
			rows: [{ tmdbId: 42, ratingKey: "show-42" }],
		});
	});
	it.each([
		[
			1,
			{
				version: 1,
				publicationLevel: "authoritative",
				completeness: "complete",
				itemCount: null,
				sections: [{ key: "movies", title: "Movies", type: "movie" }],
			},
		],
		[
			2,
			{
				version: 2,
				publicationLevel: "authoritative",
				completeness: "complete",
				itemCount: 2,
				sections: [{ key: "movies", title: "Movies", type: "movie" }],
			},
		],
	] as const)("%s. legacy metadata cannot authorize exact evidence", async (_case, metadata) => {
		await expect(
			settle({ persisted: persisted({ metadata: structuredClone(metadata) as never }) }),
		).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_settlement_metadata_missing",
		});
	});

	it("3. settled unchanged V3 becomes authoritative", async () => {
		await expect(settle()).resolves.toMatchObject({
			ok: true,
			persisted: { generationId: "generation-1" },
		});
	});

	it("settles an unchanged complete V6 authority window", async () => {
		const metadata = {
			...persisted().metadata,
			version: 6 as const,
			coverageReceipt: v6Receipt(),
		};

		await expect(
			settle({ persisted: persisted({ metadata: metadata as never }) }),
		).resolves.toMatchObject({
			ok: true,
			persisted: { metadata: { version: 6 } },
		});
	});

	it("4. a relevant section scan is unavailable", async () => {
		await expect(
			settle({
				probes: [
					probe({
						activities: [
							{ type: "library.update.section", Context: { librarySectionID: "movies" } },
						],
					}),
				],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_library_scan_in_progress" });
	});

	it("5. a refreshing selected section is unavailable", async () => {
		await expect(
			settle({ probes: [probe({ sections: [{ ...section, refreshing: true }, musicSection] })] }),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_library_scan_in_progress" });
	});

	it("6. unattributable metadata activity blocks the instance", async () => {
		await expect(
			settle({ probes: [probe({ activities: [{ type: "library.update.item.metadata" }] })] }),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_metadata_refresh_in_progress" });
	});

	it("7. an attributed music scan does not invalidate Movie authority", async () => {
		await expect(
			settle({
				probes: [
					probe({
						activities: [
							{ type: "library.update.section", Context: { librarySectionID: "music" } },
						],
					}),
					probe(),
					probe(),
				],
			}),
		).resolves.toMatchObject({ ok: true });
	});

	it("8. activities failure is unavailable", async () => {
		await expect(
			settle({ probes: [new PlexAuthorityUnavailableError("plex_activity_unavailable")] }),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_activity_unavailable" });
	});

	it("9. section-state failure is unavailable", async () => {
		await expect(
			settle({ probes: [new PlexAuthorityUnavailableError("plex_section_state_unavailable")] }),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_section_state_unavailable" });
	});

	it("10. section UUID change is unavailable", async () => {
		await expect(
			settle({
				probes: [probe(), probe({ sections: [{ ...section, uuid: "changed" }, musicSection] })],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_library_revision_changed" });
	});

	it("11. a scan that starts after publication is unavailable", async () => {
		await expect(
			settle({
				probes: [
					probe({
						activities: [
							{ type: "library.update.section", Context: { librarySectionID: "movies" } },
						],
					}),
				],
			}),
		).resolves.toMatchObject({ ok: false });
	});

	it("12. a missed completed scan with changed content is unavailable", async () => {
		await expect(settle({ fresh: [[rowA], [rowA]] })).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_content_digest_changed",
		});
	});

	it("13. same-second scannedAt cannot hide deletion", async () => {
		await expect(
			settle({ probes: [probe(), probe(), probe()], fresh: [[rowA], [rowA]] }),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_content_digest_changed" });
	});

	it("14. a completed no-op scan may regain authority", async () => {
		await expect(
			settle({
				probes: [
					probe({ sections: [{ ...section, scannedAt: section.scannedAt + 1 }, musicSection] }),
					probe({ sections: [{ ...section, scannedAt: section.scannedAt + 1 }, musicSection] }),
					probe({ sections: [{ ...section, scannedAt: section.scannedAt + 1 }, musicSection] }),
				],
			}),
		).resolves.toMatchObject({ ok: true });
	});

	it("15. an addition invalidates the old generation", async () => {
		const added = { ...rowA, tmdbId: 3, ratingKey: "103", title: "Added" };
		await expect(
			settle({
				fresh: [
					[rowA, rowB, added],
					[rowA, rowB, added],
				],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_content_digest_changed" });
	});

	it("16. a legitimate deletion invalidates the old generation until refresh", async () => {
		await expect(settle({ fresh: [[rowA], [rowA]] })).resolves.toMatchObject({ ok: false });
	});

	it("17. provider identity change during the window is unavailable", async () => {
		await expect(
			settle({ reread: persisted({ providerIdentity: "plex-machine-b" }) }),
		).resolves.toMatchObject({ ok: false, reasonCode: "identity_generation_mismatch" });
	});

	it("18. connection generation change during the window is unavailable", async () => {
		await expect(settle({ reread: persisted({ connectionGeneration: 5 }) })).resolves.toMatchObject(
			{ ok: false, reasonCode: "connection_generation_mismatch" },
		);
	});

	it("19. persisted generation change during the window is unavailable", async () => {
		await expect(
			settle({ reread: persisted({ generationId: "generation-2" }) }),
		).resolves.toMatchObject({ ok: false, reasonCode: "generation_changed" });
	});

	it("20. preliminary and final live projections must match", async () => {
		await expect(
			settle({
				fresh: [
					[rowA, rowB],
					[{ ...rowA, labels: ["Changed"] }, rowB],
				],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_content_digest_changed" });
	});

	it("21. final live projection must equal the persisted selection", async () => {
		await expect(settle({ fresh: [[rowA], [rowA]] })).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_content_digest_changed",
		});
	});

	it("22. unrelated target label changes preserve selected target authority", async () => {
		await expect(
			settle({
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership", "labels"],
				fresh: [
					[rowA, { ...rowB, labels: ["Changed"] }],
					[rowA, { ...rowB, labels: ["Changed"] }],
				],
			}),
		).resolves.toMatchObject({ ok: true });
	});

	it("23. unrelated watch-domain changes preserve selected label authority", async () => {
		await expect(
			settle({
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership", "labels"],
				fresh: [
					[rowA, { ...rowB, watchCount: 99 }],
					[rowA, { ...rowB, watchCount: 99 }],
				],
			}),
		).resolves.toMatchObject({ ok: true });
	});

	it.each([1, 2] as const)("24. V%s cannot authorize a mutation", async (version) => {
		const metadata =
			version === 1
				? {
						version: 1 as const,
						publicationLevel: "authoritative" as const,
						completeness: "complete" as const,
						itemCount: null,
						sections: [{ key: "movies", title: "Movies", type: "movie" as const }],
					}
				: {
						version: 2 as const,
						publicationLevel: "authoritative" as const,
						completeness: "complete" as const,
						itemCount: 2,
						sections: [{ key: "movies", title: "Movies", type: "movie" as const }],
					};
		await expect(
			settle({ persisted: persisted({ metadata }), mutation: true }),
		).resolves.toMatchObject({ ok: false });
	});

	it("25. mutation cannot proceed while live settlement is unavailable", async () => {
		await expect(
			settle({
				mutation: true,
				probes: [probe({ activities: [{ type: "library.update.item.metadata" }] })],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_metadata_refresh_in_progress" });
	});

	it("26. makes the final live projection the terminal upstream observation", async () => {
		const events: string[] = [];
		const before = persisted();
		const result = await settlePlexAuthorityWindow({
			persisted: before,
			selection: { kind: "all" },
			domains: ["membership"],
			mutation: true,
			loadProbe: vi.fn(async () => {
				events.push("probe");
				return probe();
			}),
			loadFreshRows: vi.fn(async () => {
				events.push("fresh");
				return [rowA, rowB];
			}),
			rereadPersisted: vi.fn(async () => {
				events.push("reread");
				return before;
			}),
		});

		expect(result).toMatchObject({ ok: true });
		expect(events).toEqual(["probe", "fresh", "probe", "probe", "fresh", "reread"]);
	});

	it("27. full section-catalog authority rejects a newly scanning supported section", async () => {
		const addedSection = {
			...section,
			key: "new-movies",
			uuid: "new-movies-uuid",
			title: "New Movies",
		};
		await expect(
			settle({
				probes: [
					probe({
						activities: [
							{
								type: "library.update.section",
								Context: { librarySectionID: "new-movies" },
							},
						],
						sections: [section, addedSection, musicSection],
					}),
				],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_library_scan_in_progress" });
	});

	it("28. full section-catalog authority rejects a newly idle supported section", async () => {
		const addedSection = {
			...section,
			key: "new-movies",
			uuid: "new-movies-uuid",
			title: "New Movies",
		};
		await expect(
			settle({
				probes: [probe({ sections: [section, addedSection, musicSection] })],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_library_revision_changed" });
	});

	it("29. episode parent comparison detects a changed live parent fixed point", () => {
		const after = {
			...persisted(),
			rows: [{ ...rowA, ratingKey: "changed-parent" }, rowB],
		};
		expect(
			plexEpisodeParentAuthorityChanged(persisted(), after, [{ tmdbId: 1, mediaType: "movie" }]),
		).toBe("plex_content_digest_changed");
	});

	it("30. a selected target with multiple live provider identities fails closed", async () => {
		const edition = { ...rowA, ratingKey: "edition-2" };
		await expect(
			settle({
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership"],
				fresh: [
					[rowA, edition, rowB],
					[rowA, edition, rowB],
				],
			}),
		).resolves.toMatchObject({ ok: false, reasonCode: "plex_content_digest_changed" });
	});

	it("31. the all-episodes path rejects a show added after its initial parent fixed point", async () => {
		const initialParent = {
			available: true,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "parent-1",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: persisted().metadata,
			generationStatus: {},
			sections: [section],
			rows: [{ ...rowA, mediaType: "series" }],
			evidence: {
				availability: "current",
				authority: "current",
				attemptState: "success",
				publicationLevel: "authoritative",
				completeness: "complete",
				reasonCodes: [],
			},
		};
		const changedParent = {
			...initialParent,
			generationId: "parent-2",
			itemCount: 2,
			rows: [...initialParent.rows, { ...rowB, mediaType: "series", tmdbId: 3, ratingKey: "103" }],
		};
		const episodeEvidence = {
			...initialParent,
			generationId: "episode-1",
			parentGenerationId: "parent-1",
			rows: [],
		};
		const findFirst = vi.fn().mockResolvedValue({
			id: "plex-1",
			expectedIdentity: "plex-machine-a",
		});
		const service = new PlexAuthorityService({
			prisma: { serviceInstance: { findFirst } } as never,
			log: {} as never,
		});
		const readParent = vi
			.spyOn(service, "readInstance")
			.mockResolvedValueOnce(initialParent as never)
			.mockResolvedValueOnce(changedParent as never);
		vi.spyOn(service, "readInstanceSelectedEpisodes").mockResolvedValue(episodeEvidence as never);

		const result = await service.readInstanceEpisodes({
			userId: "user-1",
			instanceId: "plex-1",
		});

		expect(readParent).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({
			available: false,
			evidence: { reasonCodes: ["generation_changed"] },
		});
	});

	it("32. selected target authority rejects a scan in another persisted supported section", async () => {
		const before = persisted({
			metadata: {
				...persisted().metadata,
				itemCount: 1,
				sections: [section, secondMovieSection],
			},
			rows: [rowA],
		});
		const scanningProbe = probe({
			activities: [
				{
					type: "library.update.section",
					Context: { librarySectionID: secondMovieSection.key },
				},
			],
			sections: [section, secondMovieSection, musicSection],
		});

		await expect(
			settle({
				persisted: before,
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership"],
				probes: [scanningProbe, scanningProbe, scanningProbe],
				fresh: [[rowA], [rowA]],
			}),
		).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_library_scan_in_progress",
		});
	});

	it("33. selected target authority accepts the complete unchanged supported catalog", async () => {
		const before = persisted({
			metadata: {
				...persisted().metadata,
				itemCount: 1,
				sections: [section, secondMovieSection],
			},
			rows: [rowA],
		});
		const settledProbe = probe({ sections: [section, secondMovieSection, musicSection] });

		await expect(
			settle({
				persisted: before,
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership"],
				probes: [settledProbe, settledProbe, settledProbe],
				fresh: [[rowA], [rowA]],
			}),
		).resolves.toMatchObject({ ok: true });
	});

	it("34. selected target authority rejects an idle supported section absent from V3", async () => {
		const expandedProbe = probe({ sections: [section, secondMovieSection, musicSection] });

		await expect(
			settle({
				persisted: persisted({ rows: [rowA] }),
				selection: { kind: "targets", targets: [{ mediaType: "movie", tmdbId: 1 }] },
				domains: ["membership"],
				probes: [expandedProbe, expandedProbe, expandedProbe],
				fresh: [[rowA], [rowA]],
			}),
		).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_library_revision_changed",
		});
	});

	it("35. full exact authority rejects an active newly added supported section", async () => {
		const expandedScanningProbe = probe({
			activities: [
				{
					type: "library.update.section",
					Context: { librarySectionID: secondMovieSection.key },
				},
			],
			sections: [section, secondMovieSection, musicSection],
		});

		await expect(
			settle({
				probes: [expandedScanningProbe, expandedScanningProbe, expandedScanningProbe],
			}),
		).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_library_scan_in_progress",
		});
	});

	it("36. selected episode parent authority rejects a scan in another supported Show section", async () => {
		const showRow = {
			...rowA,
			sectionId: firstShowSection.key,
			sectionTitle: firstShowSection.title,
			mediaType: "series",
		};
		const before = persisted({
			metadata: {
				...persisted().metadata,
				itemCount: 1,
				sections: [firstShowSection, secondShowSection],
			},
			rows: [showRow],
		});
		const scanningProbe = probe({
			activities: [
				{
					type: "library.update.section",
					Context: { librarySectionID: secondShowSection.key },
				},
			],
			sections: [firstShowSection, secondShowSection, musicSection],
		});

		await expect(
			settle({
				persisted: before,
				selection: { kind: "targets", targets: [{ mediaType: "series", tmdbId: 1 }] },
				domains: ["membership"],
				probes: [scanningProbe, scanningProbe, scanningProbe],
				fresh: [[showRow], [showRow]],
			}),
		).resolves.toMatchObject({
			ok: false,
			reasonCode: "plex_library_scan_in_progress",
		});
	});

	it("37. target mutation does not reach Plex while another supported section scans", async () => {
		const targetRow = {
			...rowA,
			thumb: "/library/metadata/101/thumb/1",
		};
		const baseMetadata = persisted().metadata;
		if (baseMetadata.version !== 5) throw new Error("expected V5 mutation metadata");
		const metadata = {
			...baseMetadata,
			itemCount: 1,
			sections: [section, secondMovieSection],
			coverageReceipt: {
				...baseMetadata.coverageReceipt,
				units: baseMetadata.coverageReceipt.units.map((unit) => ({
					...unit,
					expectedRawCount: 1,
					rawObserved: 1,
					sourceBindings: 1,
					canonicalEntities: 1,
				})),
			},
		};
		const evidence = {
			available: true,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "generation-1",
			publishedAt: new Date("2026-08-20T12:00:00.000Z"),
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata,
			generationStatus: {
				instanceId: "plex-1",
				lastRefreshedAt: new Date("2026-08-20T12:00:00.000Z"),
				lastResult: "success",
				lastErrorMessage: null,
				lastAttemptAt: new Date("2026-08-20T12:00:00.000Z"),
				lastAttemptResult: "success",
				lastAttemptErrorMessage: null,
				itemCount: 1,
				connectionGeneration: 4,
				identityGeneration: 9,
				generationId: "generation-1",
				generationMetadata: JSON.stringify(metadata),
			},
			sections: metadata.sections,
			rows: [targetRow],
			evidence: {
				availability: "current",
				authority: "authoritative",
				attemptState: "success",
				publicationLevel: "authoritative",
				completeness: "complete",
				reasonCodes: [],
			},
		};
		repositoryMocks.loadInstanceSelectedEvidence.mockResolvedValue(evidence);
		const updateMetadataTags = vi.fn().mockResolvedValue(undefined);
		const client = {
			getActivities: vi.fn().mockResolvedValue([
				{
					type: "library.update.section",
					Context: { librarySectionID: secondMovieSection.key },
				},
			]),
			getLibrarySettlementSections: vi
				.fn()
				.mockResolvedValue([section, secondMovieSection, musicSection]),
			updateMetadataTags,
		};
		const service = new PlexAuthorityService({
			prisma: {
				serviceInstance: {
					findFirst: vi.fn().mockResolvedValue({
						id: "plex-1",
						userId: "user-1",
						service: "PLEX",
						enabled: true,
						expectedIdentity: "plex-machine-a",
					}),
				},
			} as never,
			log: {} as never,
			createClient: () => client as never,
		});
		vi.spyOn(
			service as unknown as {
				freshRows: (...args: unknown[]) => Promise<readonly PlexCanonicalObservation[]>;
			},
			"freshRows",
		).mockResolvedValue([targetRow]);
		const result = await service.mutateMetadataTag({
			userId: "user-1",
			instanceId: "plex-1",
			target: { mediaType: "movie", tmdbId: 1 },
			expectedRatingKey: "101",
			type: "label",
			action: "add",
			name: "Keep",
		});

		expect(updateMetadataTags).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["plex_library_scan_in_progress"] },
		});
	});

	it("13/16/29. ledger-dependent mutation denies an old V3 binding without reading PlexCache to synthesize targets", async () => {
		const { result, updateMetadataTags, plexGenerationTarget, plexCache } =
			await mutateWithLedgerEvidence({
				metadata: { ...persisted().metadata, itemCount: 1 },
				ledgerRows: [],
			});

		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["target_count_mismatch"] },
		});
		expect(updateMetadataTags).not.toHaveBeenCalled();
		expect(plexGenerationTarget.findMany).toHaveBeenCalledOnce();
		expect(plexCache.findMany).not.toHaveBeenCalled();
	});

	it("15. ordinary policy observation preserves an authoritative old V3 generation", async () => {
		const now = new Date();
		const metadata = persisted().metadata;
		if (metadata.version !== 5) throw new Error("expected V5 test metadata");
		const status = {
			instanceId: "plex-1",
			lastRefreshedAt: now,
			lastResult: "success",
			lastErrorMessage: null,
			lastAttemptAt: now,
			lastAttemptResult: "success",
			lastAttemptErrorMessage: null,
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			generationId: "generation-1",
			generationMetadata: JSON.stringify({
				...metadata,
				itemCount: 1,
				coverageReceipt: {
					...metadata.coverageReceipt,
					attemptStartedAt: new Date(now.getTime() - 1_000).toISOString(),
					observedAt: now.toISOString(),
					units: metadata.coverageReceipt.units.map((unit) => ({
						...unit,
						expectedRawCount: 1,
						rawObserved: 1,
						sourceBindings: 1,
						canonicalEntities: 1,
					})),
				},
				targetCount: 1,
			}),
		};
		const instance = {
			id: "plex-1",
			userId: "user-1",
			service: "PLEX",
			enabled: true,
			label: "Plex",
			expectedIdentity: "plex-machine-a",
			identityKind: "PLEX_MACHINE_IDENTIFIER",
			identityStatus: "VERIFIED",
			identityVerifiedAt: now,
			connectionGeneration: 4,
			identityGeneration: 9,
		};
		const cacheRow = {
			id: "cache-1",
			instanceId: "plex-1",
			tmdbId: 1,
			mediaType: "movie",
			sectionId: "movies",
			sectionTitle: "Movies",
			lastWatchedAt: null,
			watchCount: 0,
			watchedByUsers: "[]",
			onDeck: false,
			userRating: null,
			collections: "[]",
			labels: "[]",
			addedAt: null,
			connectionGeneration: 4,
			identityGeneration: 9,
		};
		const service = new PlexAuthorityService({
			prisma: {
				serviceInstance: { findFirst: vi.fn().mockResolvedValue(instance) },
				cacheRefreshStatus: { findMany: vi.fn().mockResolvedValue([status]) },
				plexCache: { findMany: vi.fn().mockResolvedValue([cacheRow]) },
			} as never,
			log: {} as never,
		});
		vi.spyOn(service, "readInstance").mockResolvedValue({
			available: true,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "generation-1",
			publishedAt: now,
			itemCount: 1,
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata: { ...metadata, itemCount: 1 },
			generationStatus: status,
			sections: metadata.sections,
			rows: [rowA],
			evidence: {
				availability: "current",
				authority: "authoritative",
				attemptState: "success",
				publicationLevel: "authoritative",
				completeness: "complete",
				reasonCodes: [],
			},
		} as never);

		await expect(
			service.scanInstancePolicy({
				userId: "user-1",
				instanceId: "plex-1",
				domains: ["membership"],
			}),
		).resolves.toMatchObject({ available: true, generationId: "generation-1", rowCount: 1 });
	});

	it("38. episode parent scans send every selected duplicate Show rating key from the verified ledger", async () => {
		const showRow = {
			...rowA,
			sectionId: "shows-a",
			sectionTitle: "Shows A",
			mediaType: "series" as const,
			tmdbId: 7,
			ratingKey: "show-a",
		};
		const targets = ["show-a", "show-b"].map((ratingKey) => ({
			id: `target-${ratingKey}`,
			instanceId: "plex-1",
			generationId: "generation-1",
			sectionId: "shows-a",
			sectionUuid: "shows-a-uuid",
			mediaType: "series" as const,
			tmdbId: 7,
			tvdbId: 70,
			ratingKey,
		}));
		const metadata = {
			...persisted().metadata,
			itemCount: 1,
			sections: [firstShowSection],
			...createPlexTargetLedgerBinding({
				instanceId: "plex-1",
				generationId: "generation-1",
				connectionGeneration: 4,
				identityGeneration: 9,
				targets,
			}),
		};
		const current = {
			available: true,
			instanceId: "plex-1",
			instanceName: "Plex",
			generationId: "generation-1",
			connectionGeneration: 4,
			identityGeneration: 9,
			metadata,
			rows: [showRow],
			evidence: persisted().metadata,
		};
		repositoryMocks.scanInstanceEpisodeParentPolicyEvidence.mockImplementation(
			async (
				_prisma: unknown,
				input: { onBatch?: (batch: { rows: (typeof showRow)[] }) => Promise<void> },
			) => {
				await input.onBatch?.({ rows: [showRow] });
				return current;
			},
		);
		const service = new PlexAuthorityService({
			prisma: {
				plexGenerationTarget: { findMany: vi.fn().mockResolvedValue(targets) },
			} as never,
			log: {} as never,
		});
		vi.spyOn(service, "readInstance").mockResolvedValue(current as never);
		const received: string[] = [];

		await expect(
			service.scanInstanceEpisodeParentPolicy({
				userId: "user-1",
				instanceId: "plex-1",
				domains: ["membership", "episode-parents", "watch"],
				onTargets: (selected) => {
					received.push(...selected.map((target) => target.ratingKey));
				},
			}),
		).resolves.toMatchObject({ available: true });

		expect(received.sort()).toEqual(["show-a", "show-b"]);

		repositoryMocks.loadInstanceMutationEvidence.mockResolvedValue({
			available: false,
			providerStatus: {
				availability: "last-known",
				evidence: "complete",
				latestAttempt: "failed",
				observedAt: null,
				ageSeconds: null,
				reasonCodes: ["refresh-failed"],
			},
		});
		const withheld: string[] = [];
		await expect(
			service.scanInstanceEpisodeParentPolicy({
				userId: "user-1",
				instanceId: "plex-1",
				domains: ["membership", "episode-parents", "watch"],
				mutation: true,
				onTargets: (selected) => {
					withheld.push(...selected.map((target) => target.ratingKey));
				},
			}),
		).resolves.toMatchObject({
			available: false,
			providerStatus: { availability: "last-known", latestAttempt: "failed" },
		});
		expect(withheld).toEqual([]);
	});

	it.each([
		"probe",
		"rows",
		"mismatch",
		"settlement",
		"inner-sections",
		"inner-inventory",
		"inner-timeout",
		"inner-incomplete",
	] as const)(
		"tells the Library about an interrupted Plex read without weakening selection (%s)",
		async (readFault) => {
			const onReadFailure = vi.fn();
			const writeLabel = vi.fn(async () => {});
			const { result, updateMetadataTags, probeCount, sectionReads, pageReads } =
				await mutateWithLedgerEvidence({
					readFault,
					onReadFailure,
					writeLabel,
					withBinding: true,
				});
			expect(result.ok).toBe(false);
			expect(writeLabel).not.toHaveBeenCalled();
			expect(updateMetadataTags).not.toHaveBeenCalled();
			if (readFault === "settlement") expect(probeCount).toBe(4);
			if (readFault.startsWith("inner-")) {
				expect(sectionReads).toBe(2);
				expect(pageReads).toBe(readFault === "inner-sections" ? 1 : 2);
			}
			expect(onReadFailure).toHaveBeenCalledTimes(
				["mismatch", "inner-sections", "inner-inventory", "inner-incomplete"].includes(readFault)
					? 0
					: 1,
			);
		},
	);
	it("24. ledger-dependent mutation denies connection generation that changes during verification", async () => {
		const { result, updateMetadataTags, plexGenerationTarget } = await mutateWithLedgerEvidence({
			reread: { connectionGeneration: 5 },
			withBinding: true,
		});

		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["connection_generation_mismatch"] },
		});
		expect(updateMetadataTags).not.toHaveBeenCalled();
		expect(plexGenerationTarget.findMany).not.toHaveBeenCalled();
	});

	it("25. ledger-dependent mutation denies identity generation that changes during verification", async () => {
		const { result, updateMetadataTags, plexGenerationTarget } = await mutateWithLedgerEvidence({
			reread: { identityGeneration: 10 },
			withBinding: true,
		});

		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["identity_generation_mismatch"] },
		});
		expect(updateMetadataTags).not.toHaveBeenCalled();
		expect(plexGenerationTarget.findMany).not.toHaveBeenCalled();
	});

	it("keeps a complete V6 mutation closed when its target ledger is missing", async () => {
		const { result, updateMetadataTags } = await mutateWithLedgerEvidence({
			version: 6,
			withBinding: true,
			ledgerRows: [],
		});

		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["target_count_mismatch"] },
		});
		expect(updateMetadataTags).not.toHaveBeenCalled();
	});

	it.each(["present", "absent", "wrong-machine"] as const)(
		"uses fresh Plex label evidence for %s",
		async (variant) => {
			const events: string[] = [];
			const { result, updateMetadataTags } = await mutateWithLedgerEvidence({
				version: 6,
				withBinding: true,
				identity: variant === "wrong-machine" ? "different" : "plex-machine-a",
				applied: variant === "present",
				writeLabel: async (send, observe) => {
					if (variant === "wrong-machine") {
						await expect(observe()).rejects.toThrow("authority changed");
						await expect(send()).rejects.toThrow("authority changed");
						events.push("refused");
						return;
					}
					if (await observe()) {
						events.push("present");
						return;
					}
					events.push("write");
					await send();
				},
			});
			expect(result).toMatchObject({ ok: true });
			expect(events).toEqual([
				variant === "present" ? "present" : variant === "absent" ? "write" : "refused",
			]);
			expect(updateMetadataTags).toHaveBeenCalledTimes(variant === "absent" ? 1 : 0);
		},
	);

	it("verifies the selected target ledger before allowing a complete V6 mutation", async () => {
		const { result, updateMetadataTags, plexGenerationTarget } = await mutateWithLedgerEvidence({
			version: 6,
			withBinding: true,
		});

		expect(result).toMatchObject({ ok: true });
		expect(updateMetadataTags).toHaveBeenCalledOnce();
		expect(plexGenerationTarget.findMany).toHaveBeenCalled();
	});

	it("keeps complete V6 mutation closed when persisted authority changes during settlement", async () => {
		const { result, updateMetadataTags, plexGenerationTarget } = await mutateWithLedgerEvidence({
			version: 6,
			withBinding: true,
			reread: { connectionGeneration: 5 },
		});

		expect(result).toMatchObject({
			ok: false,
			evidence: { reasonCodes: ["connection_generation_mismatch"] },
		});
		expect(updateMetadataTags).not.toHaveBeenCalled();
		expect(plexGenerationTarget.findMany).not.toHaveBeenCalled();
	});

	it.each([
		["settlement", "in_progress:next-attempt"],
		["settlement", "error"],
		["final mutation", "in_progress:next-attempt"],
		["final mutation", "error"],
	] as const)(
		"denies composed mutation when the real repository sees a %s reread attempt become %s",
		async (boundary, lastAttemptResult) => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-08-20T12:00:30.000Z"));
			try {
				const { result, updateMetadataTags } = await mutateWithLedgerEvidence({
					withBinding: true,
					realRepositoryRace: { boundary, lastAttemptResult },
				});
				expect
					.soft(result)
					.toMatchObject({ ok: false, evidence: { reasonCodes: ["generation_changed"] } });
				expect(updateMetadataTags).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("allows composed mutation with the real repository when the attempt stays successful", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-20T12:00:30.000Z"));
		try {
			const { result, updateMetadataTags } = await mutateWithLedgerEvidence({
				withBinding: true,
				realRepositoryRace: { boundary: "final mutation", lastAttemptResult: "success" },
			});
			expect(result).toEqual({ ok: true });
			expect(updateMetadataTags).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});

it("refuses a manual label edit while Label Sync has an unresolved delivery", async () => {
	const { result, updateMetadataTags } = await mutateWithLedgerEvidence({
		version: 6,
		withBinding: true,
		pendingLabel: true,
	});
	expect(result.ok).toBe(false);
	expect(updateMetadataTags).not.toHaveBeenCalled();
});
