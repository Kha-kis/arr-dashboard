import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../prisma.js";
import { evaluateProviderCoverageReceipt } from "../../provider-observation/coverage-receipt.js";
import { projectProviderObservationStatus } from "../../provider-observation/status-projection.js";
import { readOwnedJellyfinCacheHealthSources } from "../jellyfin-cache-health.js";
import {
	readOwnedJellyfinEpisodeDisplaySources,
	readOwnedJellyfinLibraryAndEpisodeDisplaySources,
	readOwnedJellyfinLibraryDisplaySources,
} from "../jellyfin-display-evidence.js";
import { buildJellyfinEpisodeCatalogProvenance } from "../jellyfin-episode-catalog-provenance.js";
import * as parentDependencies from "../jellyfin-episode-parent-dependency.js";
import { fingerprintJellyfinEpisodeParentDependency } from "../jellyfin-episode-parent-dependency.js";
import type {
	JellyfinEpisodeRow,
	JellyfinEvidencePrisma,
	JellyfinLibraryObservation,
	JellyfinLibraryRow,
} from "../jellyfin-evidence-repository.js";
import {
	encodeJellyfinEpisodeGenerationMetadata,
	encodeJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinEpisodeRows,
	fingerprintJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryRows,
	type JellyfinEpisodeGenerationMetadataV4,
	type JellyfinLibraryGenerationMetadataV1,
} from "../jellyfin-generation-metadata.js";
import { readOwnedGenerationScopedEpisodeDisplay } from "../jellyfin-generation-scoped-display.js";

const repository = vi.hoisted(() => ({ readParent: vi.fn(), validateParent: vi.fn() }));
// Only the parent database boundary is replaced. V4 decoding, coverage,
// provenance compatibility, row digests and status projection remain real.
vi.mock("../jellyfin-evidence-repository.js", async (original) => {
	const actual = await original<typeof import("../jellyfin-evidence-repository.js")>();
	return {
		...actual,
		materializeOwnedJellyfinLibraryDisplayInTransaction: repository.readParent,
		validateOwnedJellyfinLibraryDisplaySnapshot: repository.validateParent.mockImplementation(
			(
				snapshot:
					| Parameters<typeof actual.validateOwnedJellyfinLibraryDisplaySnapshot>[0]
					| JellyfinLibraryObservation,
			) =>
				"snapshot" in snapshot
					? actual.validateOwnedJellyfinLibraryDisplaySnapshot(snapshot)
					: snapshot,
		),
	};
});

const publishedAt = new Date("2026-09-02T12:01:00.000Z");
const now = new Date("2026-09-02T12:02:00.000Z");
const maxAgeMs = 10 * 60 * 1_000;

function fixture(service: "JELLYFIN" | "EMBY" = "JELLYFIN", catalogIds = [42]) {
	const provider = service === "EMBY" ? "emby" : "jellyfin";
	const instance = {
		id: "instance-1",
		service,
		enabled: true,
		expectedIdentity: "server-1",
		identityStatus: "VERIFIED",
		connectionGeneration: 7,
		identityGeneration: 3,
	};
	const libraryRow: JellyfinLibraryRow & { mediaType: "series" } = {
		id: "library-row",
		instanceId: instance.id,
		tmdbId: 42,
		mediaType: "series",
		libraryId: "library-1",
		libraryName: "Synthetic library",
		title: "Synthetic series",
		jellyfinId: "series-1",
		lastWatchedAt: publishedAt,
		watchCount: 1,
		watchedByUsers: '["user-1"]',
		onDeck: false,
		userRating: null,
		collections: "[]",
		addedAt: publishedAt,
		thumb: null,
		connectionGeneration: 7,
		identityGeneration: 3,
	};
	const libraryRows = catalogIds.map((tmdbId) => ({
		...libraryRow,
		id: tmdbId === 42 ? libraryRow.id : `library-row-${tmdbId}`,
		tmdbId,
		jellyfinId: tmdbId === 42 ? libraryRow.jellyfinId : `series-${tmdbId}`,
	}));
	const unit = {
		scopeKey: "user:user-1/library:library-1/inventory",
		expectedRawCount: libraryRows.length,
		pagesAttempted: 1,
		pagesCompleted: 1,
		rawObserved: libraryRows.length,
		sourceBindings: libraryRows.length,
		canonicalEntities: libraryRows.length,
		acceptedSkips: [],
		fatalCount: 0,
	};
	const parentMetadata: JellyfinLibraryGenerationMetadataV1 = {
		version: 1,
		provider,
		cacheType: "jellyfin",
		publicationLevel: "positive-only",
		completeness: "partial",
		canonicalizationVersion: 1,
		itemCount: libraryRows.length,
		connectionGeneration: 7,
		identityGeneration: 3,
		contentFingerprint: fingerprintJellyfinLibraryRows(libraryRows),
		coverageReceipt: {
			version: 2,
			provider,
			attemptStartedAt: "2026-09-02T12:00:00.000Z",
			observedAt: publishedAt.toISOString(),
			evidence: "positive-only",
			units: [unit],
			publishedCanonicalEntities: libraryRows.length,
			domains: [
				{
					domain: "library-inventory",
					evidence: "complete",
					valueSemantics: "exact",
					units: [unit],
				},
				{
					domain: "mapping",
					evidence: "complete",
					valueSemantics: "exact",
					units: [{ ...unit, scopeKey: "user:user-1/library:library-1/mapping" }],
					publishedCanonicalEntities: libraryRows.length,
				},
				{
					domain: "watch-count",
					evidence: "positive-only",
					valueSemantics: "lower-bound",
					units: [unit],
					publishedCanonicalEntities: libraryRows.length,
				},
				{ domain: "watch-attribution", evidence: "unknown", valueSemantics: "unknown", units: [] },
				{ domain: "on-deck", evidence: "unknown", valueSemantics: "unknown", units: [] },
			],
		},
	};
	const parent: JellyfinLibraryObservation = {
		available: true,
		instanceId: instance.id,
		service,
		cacheType: "jellyfin",
		generationId: "parent-generation",
		publishedAt,
		metadata: parentMetadata,
		rows: libraryRows,
		providerStatus: projectProviderObservationStatus({
			identity: "current",
			publication: {
				observedAt: publishedAt,
				evaluation: evaluateProviderCoverageReceipt(parentMetadata.coverageReceipt),
			},
			latestAttempt: { state: "successful", attemptedAt: publishedAt },
			now,
			maxAgeMs,
		}),
		mutationAvailable: false,
		authority: null,
	};
	const watched: JellyfinEpisodeRow = {
		id: "episode-1",
		instanceId: instance.id,
		showTmdbId: 42,
		seasonNumber: 1,
		episodeNumber: 1,
		jellyfinId: "native-episode-1",
		title: "Synthetic episode",
		watched: true,
		watchedByUsers: '["user-1"]',
		lastWatchedAt: publishedAt,
		connectionGeneration: 7,
		identityGeneration: 3,
	};
	const unwatched: JellyfinEpisodeRow = {
		...watched,
		id: "episode-2",
		episodeNumber: 2,
		jellyfinId: "native-episode-2",
		watched: false,
		watchedByUsers: "[]",
		lastWatchedAt: null,
	};
	const rows = [watched, unwatched];
	const catalogProvenance = buildJellyfinEpisodeCatalogProvenance(libraryRows, [
		{ userId: "user-1", libraryId: "library-1" },
	]);
	if (!catalogProvenance) throw new Error("Invalid synthetic catalog");
	const parentLibraryDependencyFingerprint = fingerprintJellyfinEpisodeParentDependency(
		instance.id,
		parentMetadata,
		libraryRows,
	);
	if (!parentLibraryDependencyFingerprint) throw new Error("Invalid synthetic parent receipt");
	const episodeUnit = {
		...unit,
		expectedRawCount: 2,
		rawObserved: 2,
		sourceBindings: 2,
		canonicalEntities: 2,
	};
	const metadata: JellyfinEpisodeGenerationMetadataV4 = {
		version: 4,
		storage: "generation-scoped",
		sourceVersion: 3,
		provider,
		cacheType: "jellyfin_episode",
		publicationLevel: "positive-only",
		completeness: "partial",
		canonicalizationVersion: 1,
		itemCount: 2,
		connectionGeneration: 7,
		identityGeneration: 3,
		parentLibraryGenerationId: "parent-generation",
		parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(parentMetadata),
		parentLibraryDependencyFingerprint,
		contentFingerprint: fingerprintJellyfinEpisodeRows(rows),
		catalogProvenance,
		coverageReceipt: {
			version: 2,
			provider: service === "EMBY" ? "emby_episode" : "jellyfin_episode",
			attemptStartedAt: "2026-09-02T12:00:00.000Z",
			observedAt: publishedAt.toISOString(),
			evidence: "positive-only",
			units: [episodeUnit],
			publishedCanonicalEntities: 2,
			domains: [
				{
					domain: "episode-inventory",
					evidence: "positive-only",
					valueSemantics: "lower-bound",
					units: [episodeUnit],
					publishedCanonicalEntities: 2,
				},
			],
		},
	};
	const status = {
		generationId: "episode-generation",
		generationMetadata: encodeJellyfinEpisodeGenerationMetadata(metadata),
		lastResult: "success",
		lastRefreshedAt: publishedAt,
		itemCount: 2,
		connectionGeneration: 7,
		identityGeneration: 3,
		lastAttemptAt: publishedAt,
		lastAttemptResult: "success",
	};
	const preparation = {
		instanceId: instance.id,
		generationId: status.generationId,
		state: "published",
		expectedRowCount: 2,
		contentFingerprint: metadata.contentFingerprint,
		observedAt: publishedAt,
	};
	const pointer = {
		activeRunId: status.generationId,
		activeCacheGenerationId: status.generationId,
		activeObservedAt: publishedAt,
		previousRunId: null,
		previousObservedAt: null,
		connectionGeneration: instance.connectionGeneration,
		identityGeneration: instance.identityGeneration,
	};
	const showReceipt = {
		instanceId: instance.id,
		generationId: status.generationId,
		showTmdbId: 42,
		rowCount: 2,
		contentFingerprint: fingerprintJellyfinEpisodeRows(rows),
	};
	const tx = {
		$queryRaw: vi.fn(async () => []),
		serviceInstance: { findFirst: vi.fn(async () => instance) },
		cacheRefreshStatus: { findUnique: vi.fn(async () => status) },
		jellyfinEpisodePreparation: { findUnique: vi.fn(async () => preparation) },
		jellyfinNativeWatchPublication: { findUnique: vi.fn(async () => pointer) },
		jellyfinEpisodeGenerationShowReceipt: {
			findUnique: vi.fn(async (...args: unknown[]) => {
				const query = args[0] as {
					where: { instanceId_generationId_showTmdbId: { showTmdbId: number } };
				};
				return query.where.instanceId_generationId_showTmdbId.showTmdbId === 42
					? showReceipt
					: null;
			}),
			findMany: vi.fn(async () => [showReceipt]),
		},
		jellyfinEpisodeGenerationRow: { findMany: vi.fn(async () => rows) },
	};
	const transaction = vi.fn(async (read: (value: typeof tx) => unknown) => read(tx));
	const prisma = { $transaction: transaction } as unknown as PrismaClient;
	repository.readParent.mockResolvedValue(parent);
	return {
		prisma,
		instance,
		libraryRow,
		parent,
		status,
		preparation,
		pointer,
		showReceipt,
		rows,
		tx,
		transaction,
		read: (at = now) =>
			readOwnedGenerationScopedEpisodeDisplay({
				prisma,
				userId: "owner-1",
				instanceId: instance.id,
				showTmdbIds: [42],
				now: at,
				maxAgeMs,
			}),
	};
}

async function useRealParentSnapshot(f: ReturnType<typeof fixture>) {
	const actual = await vi.importActual<typeof import("../jellyfin-evidence-repository.js")>(
		"../jellyfin-evidence-repository.js",
	);
	repository.readParent.mockImplementation(
		actual.materializeOwnedJellyfinLibraryDisplayInTransaction,
	);
	const parentStatus = {
		...f.status,
		instanceId: f.instance.id,
		cacheType: "jellyfin",
		generationId: f.parent.generationId!,
		generationMetadata: encodeJellyfinLibraryGenerationMetadata(f.parent.metadata!),
		itemCount: 1,
		lastErrorMessage: null,
		lastAttemptErrorMessage: null,
	};
	f.tx.cacheRefreshStatus.findUnique.mockImplementation(async (...args: unknown[]) => {
		const query = args[0] as { where: { instanceId_cacheType: { cacheType: string } } };
		return query.where.instanceId_cacheType.cacheType === "jellyfin" ? parentStatus : f.status;
	});
	Object.assign(f.tx, { jellyfinCache: { findMany: async () => f.parent.rows } });
}

afterEach(() => {
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

describe("generation-scoped episode display freshness", () => {
	it("batches 200 eligible receipts while preserving a present scope among missing scopes", async () => {
		const ids = Array.from({ length: 200 }, (_, index) => index + 42);
		const f = fixture("JELLYFIN", ids);
		const result = await readOwnedGenerationScopedEpisodeDisplay({
			prisma: f.prisma,
			userId: "owner-1",
			instanceId: f.instance.id,
			showTmdbIds: [...ids, 42],
			now,
			maxAgeMs,
		});
		expect(result).toMatchObject({
			available: true,
			mutationAvailable: false,
			authority: null,
			providerStatus: { availability: "partial", evidence: "positive-only" },
		});
		expect(result?.rows).toEqual([f.rows[0]]);
		expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findUnique).not.toHaveBeenCalled();
		expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findMany).toHaveBeenCalledExactlyOnceWith({
			where: {
				instanceId: "instance-1",
				generationId: "episode-generation",
				showTmdbId: { in: ids },
				instance: { userId: "owner-1", enabled: true },
			},
			select: {
				instanceId: true,
				generationId: true,
				showTmdbId: true,
				rowCount: true,
				contentFingerprint: true,
			},
			take: 200,
		});
		expect(f.tx.jellyfinEpisodeGenerationRow.findMany).toHaveBeenCalledTimes(1);
	});

	it.each([{ ids: [] }, { ids: [999] }])(
		"skips receipt retrieval with no eligible shows: $ids",
		async ({ ids }) => {
			const f = fixture();
			const result = await readOwnedGenerationScopedEpisodeDisplay({
				prisma: f.prisma,
				userId: "owner-1",
				instanceId: f.instance.id,
				showTmdbIds: ids,
				now,
				maxAgeMs,
			});
			expect(result).toMatchObject({
				available: true,
				rows: [],
				mutationAvailable: false,
				authority: null,
				providerStatus: { availability: "partial", evidence: "positive-only" },
			});
			expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findMany).not.toHaveBeenCalled();
			expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findUnique).not.toHaveBeenCalled();
			expect(f.tx.jellyfinEpisodeGenerationRow.findMany).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ returnedRows: 2, expectedShows: [43, 42], expectedQueries: 1 },
		{ returnedRows: 1, expectedShows: [43], expectedQueries: 1 },
		{ returnedRows: 5, expectedShows: [43], expectedQueries: 3 },
	])(
		"preserves partial display with canonical row count $returnedRows for a two-row receipt",
		async ({ returnedRows, expectedShows, expectedQueries }) => {
			const f = fixture("JELLYFIN", [42, 43, 44]);
			const otherRows = f.rows.map((row) => ({ ...row, showTmdbId: 43 }));
			const unexpectedProofOnlyRow = { ...f.rows[0]!, showTmdbId: 44 };
			const firstShowRows = Array.from(
				{ length: returnedRows },
				(_, index) => f.rows[index] ?? { ...f.rows[0]!, episodeNumber: index + 1 },
			);
			f.tx.jellyfinEpisodeGenerationShowReceipt.findMany.mockResolvedValue([
				f.showReceipt,
				{
					...f.showReceipt,
					showTmdbId: 43,
					contentFingerprint: fingerprintJellyfinEpisodeRows(otherRows),
				},
				{
					...f.showReceipt,
					showTmdbId: 44,
					rowCount: 0,
					contentFingerprint: fingerprintJellyfinEpisodeRows([]),
				},
			]);
			const rowReads = f.tx.jellyfinEpisodeGenerationRow.findMany;
			rowReads.mockImplementation(async (...args: unknown[]) => {
				const query = args[0] as { where: { showTmdbId: number | { in: number[] } }; take: number };
				const scope = query.where.showTmdbId;
				const rows = [unexpectedProofOnlyRow, ...firstShowRows, ...otherRows].filter((row) =>
					typeof scope === "number" ? row.showTmdbId === scope : scope.in.includes(row.showTmdbId),
				);
				return rows.slice(0, query.take);
			});
			const result = await readOwnedGenerationScopedEpisodeDisplay({
				prisma: f.prisma,
				userId: "owner-1",
				instanceId: f.instance.id,
				showTmdbIds: [43, 999, 44, 42, 43],
				now,
				maxAgeMs,
			});
			expect(result?.rows.map((row) => [row.showTmdbId, row.episodeNumber, row.watched])).toEqual(
				expectedShows.map((showTmdbId) => [showTmdbId, 1, true]),
			);
			expect(result).toMatchObject({
				available: true,
				mutationAvailable: false,
				authority: null,
				providerStatus: { availability: "partial", evidence: "positive-only" },
			});
			expect(rowReads).toHaveBeenCalledTimes(expectedQueries);
			expect(rowReads).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({
					where: {
						instanceId: "instance-1",
						generationId: "episode-generation",
						showTmdbId: { in: expect.arrayContaining([43, 42]) },
						instance: { userId: "owner-1", enabled: true },
					},
					take: 5,
				}),
			);
			if (expectedQueries === 3) {
				for (const [index, showTmdbId] of [43, 42].entries()) {
					expect(rowReads).toHaveBeenNthCalledWith(
						index + 2,
						expect.objectContaining({
							where: expect.objectContaining({ showTmdbId }),
							take: 100_001,
						}),
					);
				}
			}
			expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findMany).toHaveBeenCalledWith({
				where: {
					instanceId: "instance-1",
					generationId: "episode-generation",
					showTmdbId: { in: [43, 44, 42] },
					instance: { userId: "owner-1", enabled: true },
				},
				select: {
					instanceId: true,
					generationId: true,
					showTmdbId: true,
					rowCount: true,
					contentFingerprint: true,
				},
				take: 3,
			});
		},
	);

	it.each(["instance", "generation", "unrequested", "duplicate"] as const)(
		"fails closed on %s receipt identity",
		async (failure) => {
			const f = fixture();
			const invalid = { ...f.showReceipt };
			if (failure === "instance") invalid.instanceId = "other-instance";
			if (failure === "generation") invalid.generationId = "other-generation";
			if (failure === "unrequested") invalid.showTmdbId = 999;
			f.tx.jellyfinEpisodeGenerationShowReceipt.findMany.mockResolvedValue(
				failure === "duplicate" ? [f.showReceipt, invalid] : [invalid],
			);
			expect(await f.read()).toMatchObject({
				available: false,
				rows: [],
				mutationAvailable: false,
				authority: null,
				providerStatus: { availability: "unavailable", reasonCodes: ["rows-inconsistent"] },
			});
			expect(f.tx.jellyfinEpisodeGenerationRow.findMany).not.toHaveBeenCalled();
		},
	);

	it("propagates receipt query failure without materializing rows", async () => {
		const f = fixture();
		f.tx.jellyfinEpisodeGenerationShowReceipt.findMany.mockRejectedValue(
			new Error("receipt read failed"),
		);
		await expect(f.read()).rejects.toThrow("receipt read failed");
		expect(f.tx.jellyfinEpisodeGenerationRow.findMany).not.toHaveBeenCalled();
	});

	it.each(["missing-owner", "disabled"] as const)(
		"rejects %s before receipt retrieval",
		async (failure) => {
			const f = fixture();
			if (failure === "missing-owner") f.tx.serviceInstance.findFirst.mockResolvedValue(null!);
			else f.instance.enabled = false;
			const result = await f.read();
			if (failure === "missing-owner") expect(result).toBeNull();
			else
				expect(result).toMatchObject({
					available: false,
					rows: [],
					mutationAvailable: false,
					authority: null,
				});
			expect(f.tx.jellyfinEpisodeGenerationShowReceipt.findMany).not.toHaveBeenCalled();
		},
	);

	it.each(["JELLYFIN", "EMBY"] as const)(
		"skips unused parent dependency hashing for a validated positive-only %s display",
		async (service) => {
			const f = fixture(service);
			await useRealParentSnapshot(f);
			const dependency = vi.spyOn(parentDependencies, "fingerprintJellyfinEpisodeParentDependency");
			const result = await f.read();
			expect(result).toMatchObject({
				available: true,
				mutationAvailable: false,
				authority: null,
				providerStatus: {
					availability: "partial",
					evidence: "positive-only",
					latestAttempt: "successful",
					reasonCodes: ["positive-only", "coverage-incomplete"],
				},
			});
			expect(result?.rows).toEqual([f.rows[0]]);
			expect(dependency).not.toHaveBeenCalled();
		},
	);

	it.each([false, true])(
		"retains legacy parent dependency matching (mismatch: %s)",
		async (mismatch) => {
			const f = fixture();
			const metadata = JSON.parse(f.status.generationMetadata);
			metadata.sourceVersion = 2;
			delete metadata.catalogProvenance;
			if (mismatch) metadata.parentLibraryDependencyFingerprint = "f".repeat(64);
			f.status.generationMetadata = encodeJellyfinEpisodeGenerationMetadata(metadata);
			await useRealParentSnapshot(f);
			const expectedDependency = fingerprintJellyfinEpisodeParentDependency(
				f.instance.id,
				f.parent.metadata,
				[f.libraryRow],
			);
			const dependency = vi.spyOn(parentDependencies, "fingerprintJellyfinEpisodeParentDependency");
			const result = await f.read();
			expect(result).toMatchObject({
				available: !mismatch,
				rows: mismatch ? [] : [f.rows[0]],
				mutationAvailable: false,
				authority: null,
				providerStatus: mismatch
					? { availability: "unavailable", reasonCodes: ["rows-inconsistent"] }
					: { availability: "partial", evidence: "positive-only" },
			});
			expect(dependency).toHaveBeenCalledTimes(1);
			expect(expectedDependency).not.toBeNull();
			expect(dependency.mock.results[0]?.value).toBe(expectedDependency);
		},
	);

	it.each(["catalog-incompatible", "parent-corrupted"] as const)(
		"refuses %s positive-only evidence without dependency hashing",
		async (failure) => {
			const f = fixture();
			if (failure === "catalog-incompatible") {
				const metadata = JSON.parse(f.status.generationMetadata);
				metadata.catalogProvenance = buildJellyfinEpisodeCatalogProvenance(
					[{ ...f.libraryRow, jellyfinId: "replacement-series" }],
					[{ userId: "user-1", libraryId: "library-1" }],
				);
				f.status.generationMetadata = encodeJellyfinEpisodeGenerationMetadata(metadata);
			} else {
				f.parent.rows[0]!.title = "Corrupted parent title";
			}
			await useRealParentSnapshot(f);
			const dependency = vi.spyOn(parentDependencies, "fingerprintJellyfinEpisodeParentDependency");
			expect(await f.read()).toMatchObject({
				available: false,
				rows: [],
				mutationAvailable: false,
				authority: null,
				providerStatus: { availability: "unavailable", reasonCodes: ["rows-inconsistent"] },
			});
			expect(dependency).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ scenario: "an individually oversized count", counts: [1, 100_001, 2] },
		{ scenario: "multiple individually oversized counts", counts: [100_001, 100_001, 2] },
		{ scenario: "counts that exceed the cap in aggregate", counts: [50_000, 50_000, 2] },
		{ scenario: "a negative count", counts: [-1, 1, 2] },
	])("preserves the valid show when $scenario makes batching ineligible", async ({ counts }) => {
		const f = fixture();
		const metadata = JSON.parse(f.status.generationMetadata);
		metadata.sourceVersion = 2;
		delete metadata.catalogProvenance;
		f.status.generationMetadata = encodeJellyfinEpisodeGenerationMetadata(metadata);
		const valid = f.rows.map((row) => ({ ...row, showTmdbId: 44 }));
		const oversized = new Array<JellyfinEpisodeRow>(100_001).fill(f.rows[0]!);
		const scopes = new Map([
			[42, counts[0] === 100_001 ? oversized : [{ ...f.rows[0]!, jellyfinId: "" }]],
			[43, oversized],
			[44, valid],
		]);
		f.tx.jellyfinEpisodeGenerationShowReceipt.findMany.mockResolvedValue(
			[42, 43, 44].map((id, index) => ({
				...f.showReceipt,
				showTmdbId: id,
				rowCount: counts[index]!,
				contentFingerprint: id === 44 ? fingerprintJellyfinEpisodeRows(valid) : "invalid-digest",
			})),
		);
		f.tx.jellyfinEpisodeGenerationRow.findMany.mockImplementation(async (...args: unknown[]) => {
			const query = args[0] as { where: { showTmdbId: number }; take: number };
			expect(query.take).toBe(100_001);
			return scopes.get(query.where.showTmdbId)!;
		});
		const result = await readOwnedGenerationScopedEpisodeDisplay({
			prisma: f.prisma,
			userId: "owner-1",
			instanceId: f.instance.id,
			showTmdbIds: [42, 43, 44],
			now,
			maxAgeMs,
		});
		expect(result).toMatchObject({
			available: true,
			mutationAvailable: false,
			authority: null,
			providerStatus: {
				availability: "partial",
				evidence: "positive-only",
				reasonCodes: ["positive-only", "coverage-incomplete"],
			},
		});
		expect(result?.rows.map((row) => [row.showTmdbId, row.episodeNumber, row.watched])).toEqual([
			[44, 1, true],
		]);
	});

	it.each([{ requested: [] }, { requested: [42] }])(
		"validates the complete parent display snapshot after outer transaction settlement for $requested",
		async ({ requested }) => {
			const f = fixture();
			await useRealParentSnapshot(f);
			let settled = false;
			const visits: boolean[] = [];
			const row = f.parent.rows[0]!;
			const value = row.watchedByUsers;
			Object.defineProperty(row, "watchedByUsers", {
				get() {
					visits.push(settled);
					return value;
				},
			});
			f.prisma.$transaction = (async (read: (tx: typeof f.tx) => Promise<unknown>) => {
				const result = await read(f.tx);
				settled = true;
				return result;
			}) as unknown as typeof f.prisma.$transaction;
			const result = await readOwnedGenerationScopedEpisodeDisplay({
				prisma: f.prisma,
				userId: "owner-1",
				instanceId: f.instance.id,
				showTmdbIds: requested,
				now,
				maxAgeMs,
			});
			expect(result).toMatchObject({ available: true, mutationAvailable: false, authority: null });
			expect(result?.rows).toHaveLength(requested.length);
			expect(visits.length).toBeGreaterThanOrEqual(2);
			expect(visits.every(Boolean)).toBe(true);
		},
	);

	it.each(["JELLYFIN", "EMBY"] as const)(
		"keeps fresh partial %s evidence partial, not superseded",
		async (service) => {
			const f = fixture(service);
			expect(f.parent.providerStatus.availability).toBe("partial");
			const result = await f.read();
			expect(result).toMatchObject({
				available: true,
				mutationAvailable: false,
				authority: null,
				providerStatus: {
					availability: "partial",
					evidence: "positive-only",
					latestAttempt: "successful",
				},
			});
			expect(result?.providerStatus.reasonCodes).not.toContain("publication-superseded");
			expect(result?.rows.map((row) => [row.episodeNumber, row.watched])).toEqual([[1, true]]);
			expect(f.tx.serviceInstance.findFirst).toHaveBeenCalledWith(
				expect.objectContaining({
					where: { id: "instance-1", userId: "owner-1", service: { in: ["JELLYFIN", "EMBY"] } },
				}),
			);
		},
	);

	it("retains existing current-parent display behavior without promoting episode coverage", async () => {
		const f = fixture();
		f.parent.providerStatus = { ...f.parent.providerStatus, availability: "current" };
		expect(await f.read()).toMatchObject({
			available: true,
			mutationAvailable: false,
			authority: null,
			providerStatus: { availability: "partial", evidence: "positive-only" },
		});
	});

	it.each(["running", "failed"] as const)(
		"does not promote a parent with a newer %s attempt",
		async (state) => {
			const f = fixture();
			f.parent.providerStatus = projectProviderObservationStatus({
				identity: "current",
				publication: {
					observedAt: publishedAt,
					evaluation: evaluateProviderCoverageReceipt(f.parent.metadata!.coverageReceipt),
				},
				latestAttempt: { state, attemptedAt: new Date("2026-09-02T12:01:30.000Z") },
				now,
				maxAgeMs,
			});
			expect(await f.read()).toMatchObject({
				providerStatus: { availability: "last-known", evidence: "positive-only" },
				mutationAvailable: false,
				authority: null,
			});
		},
	);

	it("keeps an aged publication last-known", async () => {
		const f = fixture();
		expect(await f.read(new Date("2026-09-02T12:20:00.000Z"))).toMatchObject({
			providerStatus: { availability: "last-known" },
			mutationAvailable: false,
		});
	});

	it("marks the episode evidence superseded when the unchanged parent ages out", async () => {
		const f = fixture();
		f.parent.publishedAt = new Date(now.getTime() - maxAgeMs - 1);

		expect(await f.read()).toMatchObject({
			available: true,
			providerStatus: {
				availability: "last-known",
				reasonCodes: expect.arrayContaining(["publication-superseded"]),
			},
			mutationAvailable: false,
			authority: null,
		});
	});

	it("retains partial episode observations when both the publication and its parent age out", async () => {
		const f = fixture();
		const sources = await readOwnedJellyfinCacheHealthSources({
			prisma: f.prisma as unknown as JellyfinEvidencePrisma,
			userId: "owner-1",
			instances: [{ ...f.instance, label: "Media", createdAt: publishedAt }],
			now: new Date("2026-09-02T12:20:00.000Z"),
			maxAgeMs,
		});
		const episode = sources.find(({ item }) => item.cacheType === "jellyfin_episode");
		expect(episode?.item).toMatchObject({
			lastRefreshedAt: publishedAt.toISOString(),
			isStale: true,
			itemCount: null,
			observedItemCount: 2,
		});
		expect(episode?.item.providerStatus?.sources[0]?.status).toMatchObject({
			availability: "last-known",
			evidence: "positive-only",
			latestAttempt: "successful",
			reasonCodes: expect.arrayContaining([
				"positive-only",
				"coverage-incomplete",
				"publication-stale",
				"publication-superseded",
			]),
			domains: [{ domain: "episode-inventory", availability: "last-known" }],
		});
	});

	it("keeps a catalog-compatible replacement parent last-known", async () => {
		const f = fixture();
		f.parent.generationId = "replacement-generation";
		const result = await f.read();
		expect(result).toMatchObject({
			available: true,
			providerStatus: { availability: "last-known" },
			mutationAvailable: false,
		});
		expect(result?.providerStatus.reasonCodes).toContain("publication-superseded");
	});

	it.each([false, true])(
		"skips canonical reads for proof-only receipts without an admitted payload (opt-in: %s)",
		async (includeSeriesProgressProof) => {
			const f = fixture();
			f.parent.generationId = "replacement-generation";
			f.showReceipt.rowCount = 0;
			f.showReceipt.contentFingerprint = fingerprintJellyfinEpisodeRows([]);
			f.tx.jellyfinEpisodeGenerationRow.findMany.mockResolvedValue([]);
			const result = await readOwnedGenerationScopedEpisodeDisplay({
				prisma: f.prisma,
				userId: "owner-1",
				instanceId: f.instance.id,
				showTmdbIds: [42],
				includeSeriesProgressProof,
				now,
				maxAgeMs,
			});
			expect(result?.providerStatus).toMatchObject({
				availability: "partial",
				evidence: "positive-only",
			});
			expect(
				f.tx.jellyfinEpisodeGenerationRow.findMany,
				"no query for an unadmitted proof",
			).not.toHaveBeenCalled();
		},
	);

	it("refuses unverified identity", async () => {
		const f = fixture();
		f.instance.identityStatus = "UNVERIFIED";
		expect(await f.read()).toMatchObject({
			available: false,
			rows: [],
			providerStatus: { availability: "unavailable", reasonCodes: ["identity-unverified"] },
			mutationAvailable: false,
			authority: null,
		});
	});

	it("does not expose corrupted scoped rows", async () => {
		const f = fixture();
		f.rows[0]!.jellyfinId = "changed-native-id";
		const result = await f.read();
		expect(result).toMatchObject({
			rows: [],
			providerStatus: { evidence: "positive-only" },
			mutationAvailable: false,
			authority: null,
		});
		expect(result?.providerStatus.reasonCodes).toContain("coverage-incomplete");
	});

	it.each([
		["run", { activeRunId: "other-generation" }],
		["cache generation", { activeCacheGenerationId: "other-generation" }],
		["observation time", { activeObservedAt: new Date(0) }],
		["connection generation", { connectionGeneration: 8 }],
		["identity generation", { identityGeneration: 4 }],
	] as const)("refuses a mismatched active publication %s", async (_field, mismatch) => {
		const f = fixture();
		Object.assign(f.pointer, mismatch);
		expect(await f.read()).toMatchObject({
			available: false,
			rows: [],
			providerStatus: { availability: "unavailable", reasonCodes: ["rows-inconsistent"] },
			mutationAvailable: false,
		});
	});

	it("refuses receipt ownership-generation mismatch", async () => {
		const f = fixture();
		f.status.identityGeneration = 4;
		expect(await f.read()).toMatchObject({
			available: false,
			rows: [],
			providerStatus: { availability: "unavailable", reasonCodes: ["receipt-invalid"] },
			mutationAvailable: false,
		});
	});
});

describe("paired Jellyfin watch and progress proof", () => {
	function pairedInput(f: ReturnType<typeof fixture>) {
		return {
			prisma: f.prisma as unknown as JellyfinEvidencePrisma,
			userId: "owner-1",
			instances: [{ id: f.instance.id, label: "Synthetic library", service: f.instance.service }],
			showTmdbIds: [42],
			now,
			maxAgeMs,
		};
	}

	it.each(["JELLYFIN", "EMBY"] as const)(
		"shares one materialized and validated %s parent with independent result parity",
		async (service) => {
			const f = fixture(service);
			await useRealParentSnapshot(f);
			const input = pairedInput(f);
			const library = await readOwnedJellyfinLibraryDisplaySources(input);
			const episodes = await readOwnedJellyfinEpisodeDisplaySources(input);
			expect(library.sources[0]?.rows).toEqual(f.parent.rows);
			expect(episodes.sources[0]?.rows).toEqual([f.rows[0]]);
			vi.clearAllMocks();

			expect(await readOwnedJellyfinLibraryAndEpisodeDisplaySources(input)).toEqual({
				library,
				episodes,
			});
			expect(f.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
				isolationLevel: "Serializable",
				timeout: 10_000,
			});
			expect(repository.readParent).toHaveBeenCalledExactlyOnceWith(f.tx, {
				instanceId: f.instance.id,
				userId: "owner-1",
				now,
				maxAgeMs,
			});
			expect(repository.validateParent).toHaveBeenCalledTimes(1);
		},
	);

	it("retains the shared library when episode catalog provenance fails", async () => {
		const f = fixture();
		// A valid replacement parent with a different provider item binding still
		// supplies watch evidence and must not validate the old episode catalog.
		const replacement = { ...f.libraryRow, jellyfinId: "replacement-series" };
		f.parent.rows = [replacement];
		f.parent.metadata = {
			...f.parent.metadata!,
			contentFingerprint: fingerprintJellyfinLibraryRows([replacement]),
		};
		await useRealParentSnapshot(f);

		const result = await readOwnedJellyfinLibraryAndEpisodeDisplaySources(pairedInput(f));

		expect(result.library.sources[0]?.rows).toEqual([replacement]);
		expect(result.episodes.sources[0]?.rows).toEqual([]);
		expect(result.episodes.providerStatus?.sources[0]?.status).toMatchObject({
			availability: "unavailable",
			reasonCodes: ["rows-inconsistent"],
		});
		expect(f.transaction).toHaveBeenCalledTimes(1);
		expect(repository.validateParent).toHaveBeenCalledTimes(1);
	});

	it("keeps an explicitly unavailable V4 episode result while reading watch independently", async () => {
		const f = fixture();
		f.pointer.activeRunId = "other-generation";
		await useRealParentSnapshot(f);

		const result = await readOwnedJellyfinLibraryAndEpisodeDisplaySources(pairedInput(f));

		expect(result.library.sources[0]?.rows).toEqual(f.parent.rows);
		expect(result.episodes.sources[0]?.rows).toEqual([]);
		expect(result.episodes.providerStatus?.sources[0]?.status).toMatchObject({
			availability: "unavailable",
			reasonCodes: ["rows-inconsistent"],
		});
		expect(f.transaction).toHaveBeenCalledTimes(2);
		expect(repository.readParent).not.toHaveBeenCalled();
	});

	it("rejects a parent observation for a different instance", async () => {
		const f = fixture();
		repository.readParent.mockResolvedValue({ ...f.parent, instanceId: "other-instance" });

		const result = await readOwnedJellyfinLibraryAndEpisodeDisplaySources(pairedInput(f));

		expect(result.library.sources[0]?.rows).toEqual([]);
		expect(result.library.providerStatus?.availability).toBe("unavailable");
		expect(result.episodes.sources[0]?.rows).toEqual([]);
		expect(result.episodes.providerStatus?.availability).toBe("unavailable");
		expect(f.transaction).toHaveBeenCalledTimes(1);
	});
});
