import { NotFoundError } from "arr-sdk";
import { describe, expect, it, vi } from "vitest";
import { evidenceFingerprint } from "../../evidence-fingerprint.js";
import { Prisma } from "../../prisma.js";
import { EPISODE_CACHE_PUBLICATION_WARNING } from "../episode-cache-publication.js";

const positiveEpisodeEvidence = vi.hoisted(() => new Map<string, unknown>());
const positiveEpisodeEvidenceByPrisma = vi.hoisted(() => new WeakMap<object, unknown>());
const positiveEpisodeReaderClients = vi.hoisted(() => [] as object[]);
const exactEpisodeEvidenceUnavailable = vi.hoisted(() => ({ value: false }));

vi.mock("../../plex/plex-authority-service.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../plex/plex-authority-service.js")>();
	const repository = await import("../../plex/plex-evidence-repository.js");
	return {
		...actual,
		PlexAuthorityService: class {
			constructor(
				private readonly deps: {
					prisma: Parameters<typeof repository.scanInstancePolicyEvidence>[0];
				},
			) {}

			async readInstance(input: Parameters<typeof repository.loadInstanceEvidence>[1]) {
				const evidence = await repository.loadUserEvidence(this.deps.prisma, input);
				return evidence.find((entry) => entry.instanceId === input.instanceId) ?? evidence[0];
			}

			async readTargetScopedWatchCountMutationEvidence(
				input: Parameters<typeof repository.loadTargetScopedPlexWatchCountMutationEvidenceBatch>[1],
			) {
				return await repository.loadTargetScopedPlexWatchCountMutationEvidenceBatch(
					this.deps.prisma,
					input,
				);
			}

			async scanInstancePolicy(input: Parameters<typeof repository.scanInstancePolicyEvidence>[1]) {
				const evidence = await repository.scanUserPolicyEvidence(this.deps.prisma, input);
				return evidence.find((entry) => entry.instanceId === input.instanceId) ?? evidence[0];
			}

			async scanInstanceExactPolicy(
				input: Parameters<typeof repository.scanInstancePolicyEvidence>[1],
			) {
				return await this.scanInstancePolicy(input);
			}

			async scanInstanceExactPolicyPersisted(
				input: Parameters<typeof repository.scanInstancePolicyEvidence>[1],
			) {
				return await this.scanInstancePolicy(input);
			}

			async readInstanceSelectedEpisodes(
				input: Parameters<typeof repository.loadInstanceSelectedEpisodeEvidence>[1],
			) {
				if (exactEpisodeEvidenceUnavailable.value) {
					return {
						available: false as const,
						evidence: { reasonCodes: ["exact_episode_unavailable"] },
					};
				}
				const instances = await this.deps.prisma.serviceInstance.findMany({
					where: { userId: input.userId, service: "PLEX", enabled: true },
				});
				const instance = instances.find((entry) => entry.id === input.instanceId);
				return await repository.loadInstanceSelectedEpisodeEvidence(this.deps.prisma, {
					...input,
					instance,
				});
			}

			async readInstanceEpisodes(
				input: Parameters<typeof repository.loadInstanceEpisodeEvidence>[1],
			) {
				const instances = await this.deps.prisma.serviceInstance.findMany({
					where: { userId: input.userId, service: "PLEX", enabled: true },
				});
				const instance = instances.find((entry) => entry.id === input.instanceId);
				return await repository.loadInstanceEpisodeEvidence(this.deps.prisma, {
					...input,
					instance,
				});
			}

			async readPositiveEpisodeEvidence(input: { instanceId: string }) {
				positiveEpisodeReaderClients.push(this.deps.prisma as object);
				return (
					positiveEpisodeEvidenceByPrisma.get(this.deps.prisma as object) ??
					positiveEpisodeEvidence.get(input.instanceId) ?? {
						available: false as const,
						instanceId: input.instanceId,
						evidence: { reasonCode: "positive_episode_unavailable" },
					}
				);
			}

			async revalidatePersistedSnapshot(
				input: Parameters<
					InstanceType<typeof actual.PlexAuthorityService>["revalidatePersistedSnapshot"]
				>[0],
			) {
				const instances = await this.deps.prisma.serviceInstance.findMany({
					where: { userId: input.userId, service: "PLEX", enabled: true },
				});
				const instance = instances.find((entry) => entry.id === input.instanceId);
				return await new actual.PlexAuthorityService({
					...this.deps,
					prisma: {
						...this.deps.prisma,
						serviceInstance: {
							...this.deps.prisma.serviceInstance,
							findFirst: vi.fn().mockResolvedValue(instance ?? null),
						},
					},
				} as never).revalidatePersistedSnapshot(input);
			}
		},
	};
});

import { PlexSeriesNotFoundError } from "../../plex/plex-client.js";
import { encodeAuthoritativePlexGenerationMetadata } from "../../plex/plex-generation-metadata.js";
import { createPlexTargetLedgerBinding } from "../../plex/plex-generation-target-ledger.js";
import { plexConnectionFingerprint } from "../../plex/service-instance-fingerprint.js";
import {
	CleanupRunLeaseLostError,
	executeApprovedItems,
	executeCleanupPreview,
	executeCleanupRun,
	executeDirectRemoval,
	executeRetryItems,
	INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
	SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
	SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
} from "../cleanup-executor.js";
import {
	assertVerifiedSonarrPeerOwnershipRetained,
	cleanupDeleteTargetKey,
	createArrServiceFingerprint,
	createSanitizedProviderEvidence,
	createSharedPlexSafetyContext,
	type ExecutableSharedMediaSafetyPlan,
	findSharedPlexDeleteBlocks,
	ProviderExecutionAuthorityChangedError,
	parseExecutableSafetyEnvelope,
	type SanitizedProviderEvidence,
	serializeExecutableSafetyPlan as serializeExecutableSafetyPlanRaw,
	type VerifiedSonarrTargetDeleteNotification,
} from "../shared-plex-safety.js";
import type { CleanupExecutorDeps } from "../types.js";

const silentLog = {
	warn: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
} as unknown as CleanupExecutorDeps["log"];

const PLEX_SOURCE_FINGERPRINT = plexConnectionFingerprint({
	baseUrl: "http://plex.internal:32400",
	encryptedApiKey: "encrypted",
	encryptionIv: "iv",
});
const POSITIVE_PARENT_DIGEST = "4".repeat(64);
const POSITIVE_EPISODE_DIGEST = "5".repeat(64);
const POSITIVE_RULE_FINGERPRINT = evidenceFingerprint({
	id: "episode-rule",
	parameters: JSON.stringify({ operator: "greater_than", count: 0 }),
	action: "delete",
});

function positiveEpisodeAuthorityFixture(observedAt: Date) {
	const soleParentTarget = {
		instanceId: "plex-1",
		generationId: "parent-v4",
		showTmdbId: 456,
		sectionId: "shows",
		sectionUuid: "shows-uuid",
		mediaType: "series" as const,
		tvdbId: 123,
		ratingKey: "show-123",
	};
	return {
		available: true as const,
		instanceId: "plex-1",
		connectionGeneration: 1,
		identityGeneration: 1,
		provenance: {
			publicationLevel: "positive-only" as const,
			completeness: "partial" as const,
			parentPlexGenerationId: "parent-v4",
			parentTargetDigest: POSITIVE_PARENT_DIGEST,
			episodeGenerationId: "episode-v3",
			episodeDigest: POSITIVE_EPISODE_DIGEST,
			publishedAt: observedAt.toISOString(),
		},
		rows: [
			{
				showTmdbId: 456,
				seasonNumber: 1,
				episodeNumber: 1,
				ratingKey: "episode-1",
				lowerBound: 2,
				sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
				soleParentTarget,
			},
		],
	};
}

const TEST_PLEX_PROVIDER_EVIDENCE = createSanitizedProviderEvidence(
	["plex_episode"],
	[
		{
			service: "PLEX",
			identityKind: "PLEX_MACHINE_IDENTIFIER",
			identityFingerprint: "1".repeat(64),
			connectionGeneration: 1,
			identityGeneration: 1,
			cacheType: "plex_episode",
			completedAt: "2026-07-27T12:00:00.000Z",
			itemCount: 1,
			verifiedAt: "2026-07-27T11:00:00.000Z",
			statusFingerprint: "2".repeat(64),
			rowFingerprint: "3".repeat(64),
		},
	],
);

function serializeExecutableSafetyPlan(
	plan: ExecutableSharedMediaSafetyPlan,
	providerEvidence?: SanitizedProviderEvidence,
): string {
	return serializeExecutableSafetyPlanRaw(
		plan,
		providerEvidence ??
			(plan.kind === "verified_sonarr_episode" ? TEST_PLEX_PROVIDER_EVIDENCE : undefined),
	);
}

const sonarrServiceFingerprint = createArrServiceFingerprint({
	id: "sonarr-4k",
	service: "SONARR",
	baseUrl: "http://sonarr.internal:8989",
	encryptedApiKey: "encrypted-sonarr-key",
	encryptionIv: "sonarr-iv",
	encryptedHttpAuthCredentials: null,
	httpAuthEncryptionIv: null,
} as never);

function episodeCleanupRule(action: "delete" | "delete_files" | "unmonitor" = "delete") {
	return {
		id: action === "delete" ? "episode-rule" : `episode-rule-${action}`,
		configId: "config-1",
		name: "Remove watched episodes",
		enabled: true,
		priority: 10,
		ruleType: "plex_watch_count",
		parameters: JSON.stringify({ operator: "greater_than", count: 0 }),
		serviceFilter: JSON.stringify(["SONARR"]),
		instanceFilter: null,
		excludeTags: null,
		excludeTitles: null,
		plexLibraryFilter: null,
		targetScope: "episode",
		action,
		operator: null,
		conditions: null,
		retentionMode: false,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}

function currentSeriesRule(
	id = "episode-rule",
	action: "delete" | "delete_files" | "unmonitor" = "delete",
	matches = true,
) {
	return {
		...episodeCleanupRule(action),
		id,
		name: "Current series cleanup rule",
		priority: 1,
		targetScope: "series",
		ruleType: "file_path",
		parameters: JSON.stringify({
			field: "path",
			operator: "matches",
			pattern: matches ? "." : "^$",
		}),
		serviceFilter: JSON.stringify(["SONARR"]),
	};
}

function monitoredSeriesUnmonitorRule() {
	return {
		...currentSeriesRule("episode-rule-unmonitor", "unmonitor"),
		name: "Currently monitored",
		ruleType: "monitored",
		parameters: "{}",
	};
}

function setSonarrMutationRules(
	deps: CleanupExecutorDeps,
	rules: ReturnType<typeof currentSeriesRule>[],
) {
	(
		deps as CleanupExecutorDeps & {
			__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
		}
	).__setTestMutationRules?.(rules);
}

function nestedSeriesRule(
	id: string,
	root: Record<string, unknown>,
	options: {
		retentionMode?: boolean;
		serviceFilter?: string[] | null;
	} = {},
) {
	return {
		...episodeCleanupRule("unmonitor"),
		id,
		name: id,
		priority: 1,
		targetScope: "series",
		ruleType: "composite",
		parameters: "{}",
		serviceFilter:
			options.serviceFilter === undefined
				? null
				: options.serviceFilter
					? JSON.stringify(options.serviceFilter)
					: null,
		action: "delete",
		operator: null,
		conditions: JSON.stringify({ version: 1, root }),
		retentionMode: options.retentionMode ?? false,
	};
}

interface SonarrTestOptions {
	action?: "delete" | "delete_files";
	livePlexWatchCount?: number;
	notificationKind?: "plex" | "mediabrowser" | "kodi" | "synology" | "none";
	onSeriesDelete?: boolean;
	onEpisodeFileDelete?: boolean;
	updateLibrary?: boolean;
	cleanLibrary?: boolean;
	mapFrom?: string;
	mapTo?: string;
	seriesTags?: number[];
	notificationTags?: number[];
	episodeFiles?: Array<{
		id?: number;
		path?: string | null;
		relativePath?: string | null;
		size?: number;
	}>;
	episodes?: Array<{
		id: number;
		seasonNumber: number;
		episodeNumber: number;
		episodeFileId: number;
		monitored: boolean;
	}>;
	plexSeries?: Array<{
		ratingKey: string;
		episodes: Array<{
			ratingKey: string;
			seasonNumber?: number;
			episodeNumber?: number;
			parts: Array<{ file: string; size: number }>;
		}>;
	}>;
	afterEpisodeFilesDelete?: () => void;
}

function notificationFields(options: SonarrTestOptions) {
	const fields: Array<{ name: string; value: unknown }> = [
		{ name: "host", value: "plex.internal" },
		{ name: "port", value: 32400 },
		{ name: "useSsl", value: false },
		{ name: "urlBase", value: "" },
		{ name: "updateLibrary", value: options.updateLibrary ?? true },
	];
	if (options.cleanLibrary !== undefined) {
		fields.push({ name: "cleanLibrary", value: options.cleanLibrary });
	}
	if (options.mapFrom !== undefined) fields.push({ name: "mapFrom", value: options.mapFrom });
	if (options.mapTo !== undefined) fields.push({ name: "mapTo", value: options.mapTo });
	return fields;
}

function makeSonarrDeps(options: SonarrTestOptions = {}) {
	const targetInstance = {
		id: "sonarr-4k",
		userId: "user-1",
		service: "SONARR",
		label: "4K Sonarr",
		baseUrl: "http://sonarr.internal:8989",
		encryptedApiKey: "encrypted-sonarr-key",
		encryptionIv: "sonarr-iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		enabled: true,
		updatedAt: new Date("2026-07-27T12:00:00.000Z"),
	};
	const plexInstance = {
		id: "plex-1",
		userId: "user-1",
		service: "PLEX",
		label: "Plex",
		baseUrl: "http://plex.internal:32400",
		enabled: true,
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		expectedIdentity: "plex-machine-1",
		identityKind: "PLEX_MACHINE_IDENTIFIER",
		identityStatus: "VERIFIED",
		identityVerifiedAt: new Date("2026-07-27T11:00:00.000Z"),
		connectionGeneration: 1,
		identityGeneration: 1,
		updatedAt: new Date("2026-07-27T12:00:00.000Z"),
	};
	const quiInstance = {
		id: "qui-1",
		userId: "user-1",
		service: "QUI",
		label: "qUI",
		baseUrl: "http://qui.internal",
		enabled: true,
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		hasLocalFilesystemAccess: true,
		pathPrefix: null,
	};
	const series = {
		id: 201,
		tvdbId: 123,
		tmdbId: 456,
		title: "Example Series",
		path: "/tv-4k/Example Series",
		tags: options.seriesTags ?? [],
		monitored: true,
		statistics: {
			sizeOnDisk: 4_003,
			episodeFileCount: 2,
			percentOfEpisodes: 100,
			releaseGroups: ["ExampleGroup"],
		},
		seasons: [
			{
				seasonNumber: 1,
				monitored: true,
				statistics: {
					episodeCount: 2,
					totalEpisodeCount: 2,
					sizeOnDisk: 4_003,
					episodeFileCount: 2,
					percentOfEpisodes: 100,
					releaseGroups: ["ExampleGroup"],
				},
			},
		],
	};
	const episodeFiles = options.episodeFiles ?? [
		{
			id: 3001,
			path: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
			relativePath: "Season 01/Example.S01E01.2160p.mkv",
			size: 2_001,
		},
		{
			id: 3002,
			path: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
			relativePath: "Season 01/Example.S01E02.2160p.mkv",
			size: 2_002,
		},
	];
	const notificationKind = options.notificationKind ?? "plex";
	const notificationIdentity =
		notificationKind === "mediabrowser"
			? { implementation: "MediaBrowser", configContract: "MediaBrowserSettings" }
			: notificationKind === "kodi"
				? { implementation: "Xbmc", configContract: "XbmcSettings" }
				: notificationKind === "synology"
					? {
							implementation: "SynologyIndexer",
							configContract: "SynologyIndexerSettings",
						}
					: { implementation: "PlexServer", configContract: "PlexServerSettings" };
	const notification = {
		...notificationIdentity,
		onSeriesDelete: options.onSeriesDelete ?? false,
		onEpisodeFileDelete: options.onEpisodeFileDelete ?? true,
		tags: options.notificationTags ?? [],
		fields: notificationFields(options),
	};

	let liveEpisodeFiles = [...episodeFiles];
	const liveEpisodes =
		options.episodes ??
		episodeFiles.map((file, index) => ({
			id: 9_001 + index,
			seasonNumber: 1,
			episodeNumber: index + 1,
			episodeFileId: file.id!,
			monitored: true,
		}));
	const setEpisodeMonitored = vi.fn(async (ids: number[], monitored: boolean) => {
		for (const episode of liveEpisodes) {
			if (ids.includes(episode.id)) episode.monitored = monitored;
		}
	});
	const bulkDelete = vi.fn(async (episodeFileIds: number[]) => {
		const ids = new Set(episodeFileIds);
		liveEpisodeFiles = liveEpisodeFiles.filter(
			(file) => file.id === undefined || !ids.has(file.id),
		);
		options.afterEpisodeFilesDelete?.();
	});
	let liveSeriesExists = true;
	const deleteSeries = vi.fn(async () => {
		liveSeriesExists = false;
	});
	const targetClient = {
		series: {
			getById: vi.fn(async () => {
				if (!liveSeriesExists) throw new NotFoundError("Series not found");
				const hasEpisodeFiles = liveEpisodeFiles.length > 0;
				const liveSizeOnDisk = liveEpisodeFiles.reduce((sum, file) => sum + (file.size ?? 0), 0);
				return {
					...series,
					statistics: {
						...series.statistics,
						sizeOnDisk: liveSizeOnDisk,
						episodeCount: liveEpisodeFiles.length,
						episodeFileCount: liveEpisodeFiles.length,
						percentOfEpisodes: hasEpisodeFiles ? 100 : 0,
						releaseGroups: hasEpisodeFiles ? ["ExampleGroup"] : [],
					},
					seasons: series.seasons.map((season) => ({
						...season,
						statistics: {
							...season.statistics,
							sizeOnDisk: liveSizeOnDisk,
							episodeCount: liveEpisodeFiles.length,
							episodeFileCount: liveEpisodeFiles.length,
							percentOfEpisodes: hasEpisodeFiles ? 100 : 0,
							releaseGroups: hasEpisodeFiles ? ["ExampleGroup"] : [],
						},
					})),
				};
			}),
			update: vi.fn(async (_seriesId: number, payload: { monitored?: boolean }) => {
				if (typeof payload.monitored === "boolean") series.monitored = payload.monitored;
				return payload;
			}),
			delete: deleteSeries,
		},
		episodeFile: {
			getBySeries: vi.fn(async () => liveEpisodeFiles),
			bulkDelete,
		},
		episode: {
			getAll: vi.fn(async () => liveEpisodes),
			setMonitored: setEpisodeMonitored,
		},
		notification: {
			getAll: vi.fn().mockResolvedValue(notificationKind === "none" ? [] : [notification]),
		},
	};
	const defaultPlexSeries = [
		{
			ratingKey: "show-123",
			episodes: episodeFiles.map((file, index) => ({
				ratingKey: `episode-${index + 1}`,
				seasonNumber: 1,
				episodeNumber: index + 1,
				parts: [{ file: file.path!, size: file.size! }],
			})),
		},
	];
	const getSeriesEpisodeMediaPartsByTvdbId = vi
		.fn()
		.mockResolvedValue(options.plexSeries ?? defaultPlexSeries);
	const getEpisodeWatchCount = vi.fn().mockResolvedValue(options.livePlexWatchCount ?? 1);
	const plexClientFactory = vi.fn(() => ({
		getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Owner" }]),
		getMovieMediaPartsByTmdbId: vi.fn(),
		getSeriesEpisodeMediaPartsByTvdbId,
		getEpisodeWatchCount,
	}));
	const approvalUpdate = vi.fn().mockResolvedValue({ count: 1 });
	const episodeFileCacheDeleteMany = vi.fn().mockResolvedValue({ count: episodeFiles.length });
	const publishedAt = new Date();
	const parentGenerationId = "plex-parent-generation-1";
	const parentRows = [
		{
			id: "plex-parent-row-1",
			instanceId: plexInstance.id,
			tmdbId: 456,
			mediaType: "series",
			sectionId: "shows",
			sectionTitle: "Shows",
			title: "Example Series",
			ratingKey: "show-123",
			lastWatchedAt: publishedAt,
			watchCount: 1,
			watchedByUsers: '["Owner"]',
			onDeck: false,
			userRating: null,
			collections: "[]",
			labels: "[]",
			addedAt: null,
			thumb: null,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
	];
	const episodeRows = liveEpisodes.map((episode) => ({
		id: `plex-episode-row-${episode.id}`,
		instanceId: plexInstance.id,
		showTmdbId: 456,
		seasonNumber: episode.seasonNumber,
		episodeNumber: episode.episodeNumber,
		ratingKey: `episode-${episode.episodeNumber}`,
		title: `Episode ${episode.episodeNumber}`,
		watched: true,
		watchedByUsers: '["Owner"]',
		lastWatchedAt: publishedAt,
		watchCount: 1,
		refreshedAt: publishedAt,
		sourceFingerprint: plexConnectionFingerprint(plexInstance),
		connectionGeneration: 1,
		identityGeneration: 1,
	}));
	const parentSections = [
		{
			key: "shows",
			title: "Shows",
			type: "show" as const,
			uuid: "shows-uuid",
			refreshing: false as const,
			scannedAt: 1,
			updatedAt: 1,
		},
	];
	const generationTargetRows = parentRows.map((row) => ({
		id: `target-${row.id}`,
		instanceId: row.instanceId,
		generationId: parentGenerationId,
		sectionId: row.sectionId,
		sectionUuid: "shows-uuid",
		mediaType: row.mediaType as "series" | "movie",
		tmdbId: row.tmdbId as number,
		tvdbId: null,
		ratingKey: row.ratingKey,
	}));
	const parentTargetLedger = createPlexTargetLedgerBinding({
		instanceId: plexInstance.id,
		generationId: parentGenerationId,
		connectionGeneration: 1,
		identityGeneration: 1,
		targets: generationTargetRows,
	});
	const parentCoverageReceipt = {
		version: 1 as const,
		provider: "plex" as const,
		attemptStartedAt: publishedAt.toISOString(),
		observedAt: publishedAt.toISOString(),
		evidence: "complete" as const,
		units: [
			{
				scopeKey: "section:shows",
				expectedRawCount: parentRows.length,
				pagesAttempted: 1,
				pagesCompleted: 1,
				rawObserved: parentRows.length,
				sourceBindings: parentRows.length,
				canonicalEntities: parentRows.length,
				acceptedSkips: [],
				fatalCount: 0,
			},
		],
	};
	const mainStatus = {
		instanceId: plexInstance.id,
		cacheType: "plex",
		lastRefreshedAt: publishedAt,
		lastResult: "success",
		lastErrorMessage: null,
		lastAttemptAt: publishedAt,
		lastAttemptResult: "success",
		lastAttemptErrorMessage: null,
		itemCount: parentRows.length,
		generationId: parentGenerationId,
		generationMetadata: encodeAuthoritativePlexGenerationMetadata({
			sections: parentSections,
			itemCount: parentRows.length,
			canonicalizationVersion: 1,
			roots: [{ sectionKey: "shows", domain: "membership", digest: "a".repeat(64) }],
			targetLedger: parentTargetLedger,
			partialReasons: [],
			coverageReceipt: parentCoverageReceipt,
		}),
		connectionGeneration: 1,
		identityGeneration: 1,
	};
	const episodeStatus = {
		...mainStatus,
		cacheType: "plex_episode",
		itemCount: episodeRows.length,
		generationId: "plex-episode-generation-1",
		generationMetadata: JSON.stringify({
			version: 3,
			parentPlexGenerationId: parentGenerationId,
			parentPublicationLevel: "authoritative",
			parentMetadataVersion: 5,
			canonicalizationVersion: 1,
			episodeDigest: "b".repeat(64),
			connectionGeneration: 1,
			identityGeneration: 1,
		}),
	};
	let cleanupRunLeaseToken: string | null = null;
	const cleanupConfigUpdateMany = vi.fn(
		async ({
			where,
			data,
		}: {
			where: { runClaimToken?: string };
			data: { runClaimToken?: string | null };
		}) => {
			if (data.runClaimToken === null) {
				if (where.runClaimToken !== cleanupRunLeaseToken) return { count: 0 };
				cleanupRunLeaseToken = null;
				return { count: 1 };
			}
			if (where.runClaimToken !== undefined) {
				return { count: where.runClaimToken === cleanupRunLeaseToken ? 1 : 0 };
			}
			if (cleanupRunLeaseToken !== null) return { count: 0 };
			cleanupRunLeaseToken = data.runClaimToken ?? null;
			return { count: 1 };
		},
	);

	const cleanupConfigUpdate = vi.fn(
		async ({
			where,
			data,
		}: {
			where: { id: string; userId: string; runClaimToken?: string };
			data: { runClaimToken?: string | null; runClaimedAt: Date | null };
		}) => {
			if (where.id !== "config-1" || where.userId !== "user-1")
				throw new Prisma.PrismaClientKnownRequestError("Synthetic cleanup config not found", {
					code: "P2025",
					clientVersion: "test",
				});
			const result = await cleanupConfigUpdateMany({ where, data });
			if (result.count !== 1)
				throw new Prisma.PrismaClientKnownRequestError("Synthetic cleanup lease not found", {
					code: "P2025",
					clientVersion: "test",
				});
			return { id: where.id };
		},
	);

	let currentMutationRules = [
		currentSeriesRule(
			options.action === "delete_files" ? "episode-rule-delete_files" : "episode-rule",
			options.action ?? "delete",
		),
	];
	const monitoringRows = new Map<
		number,
		{ id: string; data: string; monitored: boolean; updatedAt: Date }
	>();
	const monitoringRow = (id: number) => {
		let row = monitoringRows.get(id);
		if (!row) {
			row = {
				id: "monitoring-" + id,
				monitored: true,
				updatedAt: new Date("2026-07-27T12:00:00.000Z"),
				data: JSON.stringify({
					id,
					instanceId: targetInstance.id,
					service: "sonarr",
					type: "series",
					monitored: true,
					path: series.path,
					remoteIds: { tvdbId: series.tvdbId },
					_arrDashboardSource: {
						serviceFingerprint: createArrServiceFingerprint(targetInstance as never),
					},
				}),
			};
			monitoringRows.set(id, row);
		}
		return row;
	};
	const deps: CleanupExecutorDeps = {
		prisma: {
			$transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(deps.prisma)),
			labelSyncMutationAttempt: { findMany: vi.fn(async () => []) },
			cacheRefreshStatus: {
				findMany: vi.fn(async ({ where }: { where: { cacheType: string } }) => [
					where.cacheType === "plex" ? mainStatus : episodeStatus,
				]),
			},
			plexGenerationTarget: {
				findMany: vi.fn(({ where }: { where: { instanceId: string } }) =>
					Promise.resolve(
						generationTargetRows.filter((row) => row.instanceId === where.instanceId),
					),
				),
			},
			libraryCleanupConfig: {
				findUnique: vi.fn(async () => ({
					id: "config-1",
					enabled: true,
					dryRunMode: false,
					requireApproval: true,
					maxRemovalsPerRun: 10,
					respectQuiSeeding: false,
					rules: [
						episodeCleanupRule(),
						episodeCleanupRule("delete_files"),
						episodeCleanupRule("unmonitor"),
						...currentMutationRules,
					],
				})),
				updateMany: cleanupConfigUpdateMany,
				update: cleanupConfigUpdate,
			},
			serviceInstance: {
				findMany: vi.fn(({ where }: { where: { service: string } }) =>
					where.service === "PLEX"
						? Promise.resolve([plexInstance])
						: where.service === "QUI"
							? Promise.resolve([quiInstance])
							: Promise.resolve([targetInstance]),
				),
				findFirst: vi.fn().mockResolvedValue(targetInstance),
			},
			libraryCleanupApproval: {
				findFirst: vi.fn().mockResolvedValue(null),
				updateMany: approvalUpdate,
				findMany: vi.fn().mockResolvedValue([]),
				create: vi.fn().mockResolvedValue({}),
				update: vi.fn().mockResolvedValue({}),
			},
			libraryCache: {
				findFirst: vi.fn(async ({ where }: { where: { arrItemId: number } }) => ({
					...monitoringRow(where.arrItemId),
				})),
				findMany: vi.fn().mockResolvedValue([]),
				deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
				updateMany: vi.fn(
					async ({
						where,
						data,
					}: {
						where: { id?: string; data?: string };
						data: Record<string, unknown>;
					}) => {
						if (where.id) {
							const row = [...monitoringRows.values()].find((r) => r.id === where.id);
							if (!row || where.data !== row.data) return { count: 0 };
							Object.assign(row, data);
						}
						return { count: 1 };
					},
				),
			},
			episodeFileCache: {
				findMany: vi.fn().mockResolvedValue(
					episodeFiles.map((file) => ({
						arrEpisodeFileId: file.id,
						path: file.path,
						size: BigInt(file.size!),
						infoHash: null,
						torrentState: null,
					})),
				),
				findFirst: vi.fn().mockResolvedValue({ infoHash: "episode-hash", torrentState: "paused" }),
				deleteMany: episodeFileCacheDeleteMany,
			},
			plexCache: {
				findMany: vi.fn().mockResolvedValue(parentRows),
				count: vi.fn().mockResolvedValue(parentRows.length),
			},
			plexEpisodeCache: {
				findMany: vi.fn().mockResolvedValue(episodeRows),
				count: vi.fn(async () => episodeStatus.itemCount),
				findFirst: vi.fn().mockResolvedValue({
					watchCount: 1,
					refreshedAt: new Date(),
					sourceFingerprint: plexConnectionFingerprint(plexInstance),
				}),
			},
			libraryCleanupLog: {
				create: vi.fn().mockResolvedValue({}),
			},
		} as unknown as CleanupExecutorDeps["prisma"],
		arrClientFactory: {
			create: vi.fn(() => targetClient),
		} as unknown as CleanupExecutorDeps["arrClientFactory"],
		plexClientFactory,
		quiClientFactory: vi.fn(() => ({
			getTorrentsByHash: vi
				.fn()
				.mockResolvedValue([{ hash: "episode-hash", state: "pausedUP", instanceId: 7 }]),
		})),
		quiFileHashIndexFactory: vi.fn().mockResolvedValue({
			resolve: vi.fn().mockResolvedValue({ hashes: ["episode-hash"], complete: true }),
		}),
		providerEvidenceAuthorityChecker: vi.fn().mockResolvedValue(undefined),
		log: silentLog,
	} as CleanupExecutorDeps;
	Object.defineProperty(deps, "__setTestMutationRules", {
		value: (rules: ReturnType<typeof currentSeriesRule>[]) => {
			currentMutationRules = rules;
		},
	});

	return {
		deps,
		monitoringRow,
		replaceClaim: () => {
			cleanupRunLeaseToken = "successor";
		},
		targetInstance,
		plexInstance,
		quiInstance,
		targetClient,
		series,
		notification,
		episodeFiles,
		bulkDelete,
		deleteSeries,
		getSeriesEpisodeMediaPartsByTvdbId,
		getEpisodeWatchCount,
		approvalUpdate,
		episodeFileCacheDeleteMany,
		setEpisodeMonitored,
		parentRows,
		episodeRows,
		mainStatus,
		episodeStatus,
		generationTargetRows,
		setLiveEpisodeMonitored: (episodeId: number, monitored: boolean) => {
			const episode = liveEpisodes.find((candidate) => candidate.id === episodeId);
			if (episode) episode.monitored = monitored;
		},
		setLiveSeriesExists: (exists: boolean) => {
			liveSeriesExists = exists;
		},
		setLiveSeriesTags: (tags: number[]) => {
			series.tags = tags;
		},
	};
}

const target = {
	instanceId: "sonarr-4k",
	arrItemId: 201,
	itemType: "series",
	action: "delete",
};

function exactEpisodeTarget() {
	return {
		...target,
		targetScope: "episode",
		arrEpisodeId: 9_001,
		seasonNumber: 1,
		episodeNumber: 1,
		episodeFileId: 3_001,
		episodeFileConsumerIds: [9_001],
		plexWatchEvidence: [
			{
				plexInstanceId: "plex-1",
				sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
				ratingKey: "episode-1",
				watchCount: 1,
				refreshedAt: new Date(Date.now() - 60 * 60 * 1000),
			},
		],
		respectQuiSeeding: true,
		episodeFileInfoHash: "episode-hash",
		episodeFileTorrentState: "paused",
	};
}

function addSonarrPeer(
	fixture: ReturnType<typeof makeSonarrDeps>,
	options: {
		episodeFiles?: Array<{ id: number; path: string; relativePath?: string; size: number }>;
		seriesPath?: string;
		tvdbId?: number | null;
		notification?: Record<string, unknown>;
	} = {},
) {
	const seriesPath = options.seriesPath ?? "/tv-hd/Example Series";
	const episodeFiles = options.episodeFiles ?? [
		{
			id: 4003,
			path: `${seriesPath}/Season 01/Example.S01E03.1080p.mkv`,
			relativePath: "Season 01/Example.S01E03.1080p.mkv",
			size: 1_003,
		},
	];
	const peerInstance = {
		...fixture.targetInstance,
		id: "sonarr-hd",
		label: "HD Sonarr",
		baseUrl: "http://sonarr-hd.internal:8989",
		encryptedApiKey: "encrypted-sonarr-hd-key",
		encryptionIv: "sonarr-hd-iv",
	};
	const peerSeries = {
		...fixture.series,
		id: 202,
		path: seriesPath,
		...(options.tvdbId === null ? { tvdbId: undefined } : { tvdbId: options.tvdbId ?? 123 }),
	};
	const peerNotification = options.notification ?? fixture.notification;
	const peerClient = {
		series: {
			getAll: vi.fn().mockResolvedValue([peerSeries]),
			getById: vi.fn().mockResolvedValue(peerSeries),
		},
		episodeFile: {
			getBySeries: vi.fn().mockResolvedValue(episodeFiles),
		},
		notification: {
			getAll: vi.fn().mockResolvedValue([peerNotification]),
		},
	};
	vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(
		(args) =>
			(args?.where?.service === "PLEX"
				? Promise.resolve([fixture.plexInstance])
				: args?.where?.service === "QUI"
					? Promise.resolve([fixture.quiInstance])
					: Promise.resolve([fixture.targetInstance, peerInstance])) as never,
	);
	vi.mocked(fixture.deps.arrClientFactory.create).mockImplementation(
		(instance) => (instance.id === peerInstance.id ? peerClient : fixture.targetClient) as never,
	);
	return { peerInstance, peerSeries, peerClient, episodeFiles };
}

describe("shared Plex deletion safety for Sonarr", () => {
	it("blocks at scale when another Sonarr may mount the same storage under a different path", async () => {
		const targetEpisodeFiles = Array.from({ length: 1_000 }, (_, index) => ({
			id: 3_001 + index,
			path: `/tv-4k/Example Series/Season 01/Example.S01E${String(index + 1).padStart(4, "0")}.2160p.mkv`,
			relativePath: `Season 01/Example.S01E${String(index + 1).padStart(4, "0")}.2160p.mkv`,
			size: 2_001 + index,
		}));
		const { deps, targetInstance, targetClient } = makeSonarrDeps({
			notificationKind: "none",
			episodeFiles: targetEpisodeFiles,
		});
		const otherInstance = {
			...targetInstance,
			id: "sonarr-hd",
			label: "HD Sonarr",
			baseUrl: "http://sonarr-hd.internal:8989",
		};
		vi.mocked(deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([])
					: Promise.resolve([targetInstance, otherInstance])) as never,
		);

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage under a different path",
		);
		expect(deps.prisma.serviceInstance.findMany).toHaveBeenCalledWith({
			where: {
				userId: "user-1",
				service: { in: ["RADARR", "SONARR"] },
			},
		});
		expect(targetClient.notification.getAll).toHaveBeenCalledOnce();
	});

	it("verifies the complete exact episode-file set for a single-source Plex show", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target], context)).toEqual(new Map());
		expect(getSeriesEpisodeMediaPartsByTvdbId).toHaveBeenCalledWith(123);
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [{ episodeFileId: 3001 }, { episodeFileId: 3002 }] },
		});
	});

	it("snapshots one exact Sonarr episode while retaining sibling files", async () => {
		const { deps } = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		const episodeTarget = exactEpisodeTarget();

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [episodeTarget], context)).toEqual(
			new Map(),
		);
		expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).toMatchObject({
			kind: "verified_sonarr_episode",
			episode: {
				arrEpisodeId: 9_001,
				episodeFileId: 3_001,
				episodeFileConsumerIds: [9_001],
			},
			selectedFile: { episodeFileId: 3_001 },
			retainedTargetFiles: [{ episodeFileId: 3_002 }],
		});
	});

	it("blocks when the live Plex episode count dropped after cache refresh", async () => {
		const fixture = makeSonarrDeps({ livePlexWatchCount: 0 });
		const episodeTarget = exactEpisodeTarget();

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);

		expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
			"watched Plex episode could not be mapped",
		);
		expect(fixture.getEpisodeWatchCount).toHaveBeenCalledWith("episode-1");
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
	});

	it("accepts the configured account count when it still proves the evidence", async () => {
		const fixture = makeSonarrDeps();

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [exactEpisodeTarget()]),
		).resolves.toEqual(new Map());

		expect(fixture.getEpisodeWatchCount).toHaveBeenCalledWith("episode-1");
	});

	it("reproves a positive-only lower bound with the exact live rating key before a delete", async () => {
		const fixture = makeSonarrDeps();
		const observedAt = new Date();
		const soleParentTarget = {
			instanceId: "plex-1",
			generationId: "parent-v4",
			showTmdbId: 456,
			sectionId: "shows",
			sectionUuid: "shows-uuid",
			mediaType: "series" as const,
			tvdbId: 123,
			ratingKey: "show-1",
		};
		positiveEpisodeEvidence.set("plex-1", {
			available: true,
			instanceId: "plex-1",
			connectionGeneration: 1,
			identityGeneration: 1,
			provenance: {
				publicationLevel: "positive-only",
				completeness: "partial",
				parentPlexGenerationId: "parent-v4",
				parentTargetDigest: POSITIVE_PARENT_DIGEST,
				episodeGenerationId: "episode-v3",
				episodeDigest: POSITIVE_EPISODE_DIGEST,
				publishedAt: observedAt.toISOString(),
			},
			rows: [
				{
					showTmdbId: 456,
					seasonNumber: 1,
					episodeNumber: 1,
					ratingKey: "episode-1",
					lowerBound: 2,
					sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
					soleParentTarget,
				},
			],
		});
		const episodeTarget = {
			...exactEpisodeTarget(),
			plexWatchEvidence: [
				{
					...exactEpisodeTarget().plexWatchEvidence[0]!,
					watchCount: 0,
					lowerBound: 2,
					positiveProof: {
						connectionGeneration: 1,
						identityGeneration: 1,
						parentGenerationId: "parent-v4",
						parentPublicationLevel: "positive-only" as const,
						parentTargetDigest: POSITIVE_PARENT_DIGEST,
						soleParentTargetFingerprint: evidenceFingerprint(soleParentTarget),
						episodeGenerationId: "episode-v3",
						episodeDigest: POSITIVE_EPISODE_DIGEST,
						showTmdbId: 456,
						observedLowerBound: 2,
						observedAt,
						operator: "greater_than" as const,
						threshold: 0,
						ruleId: "episode-rule",
						ruleFingerprint: POSITIVE_RULE_FINGERPRINT,
					},
				},
			],
		};
		const context = createSharedPlexSafetyContext();

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context),
		).resolves.toEqual(new Map());
		expect(fixture.getEpisodeWatchCount).toHaveBeenCalledWith("episode-1");
		expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).toMatchObject({
			kind: "verified_sonarr_episode",
			watchProof: {
				watchCount: 1,
				positiveProof: {
					threshold: 0,
					observedLowerBound: 2,
					parentGenerationId: "parent-v4",
				},
			},
		});
		positiveEpisodeEvidence.clear();
	});

	it.each(["changed", "unchanged"] as const)(
		"rechecks bounded positive Plex approval evidence in its transaction when it is %s",
		async (evidenceState) => {
			const fixture = makeSonarrDeps();
			const observedAt = new Date();
			const currentEvidence = positiveEpisodeAuthorityFixture(observedAt);
			const changedEvidence = {
				...currentEvidence,
				provenance: {
					...currentEvidence.provenance,
					episodeDigest: "6".repeat(64),
				},
			};
			positiveEpisodeEvidence.clear();
			const rootPrisma = fixture.deps.prisma;
			positiveEpisodeEvidence.set("plex-1", currentEvidence);
			const transactionCreate = vi.fn().mockResolvedValue({ id: "transaction-approval" });
			const transactionPrisma = {
				...rootPrisma,
				libraryCleanupApproval: {
					...rootPrisma.libraryCleanupApproval,
					create: transactionCreate,
				},
			};
			positiveEpisodeEvidenceByPrisma.set(
				transactionPrisma,
				evidenceState === "changed" ? changedEvidence : currentEvidence,
			);
			const transaction = vi.fn(
				async (callback: (tx: typeof transactionPrisma) => Promise<unknown>, _options?: unknown) =>
					callback(transactionPrisma),
			);
			Object.assign(rootPrisma, { $transaction: transaction });
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				userId: "user-1",
				enabled: true,
				dryRunMode: false,
				requireApproval: true,
				maxRemovalsPerRun: 10,
				respectQuiSeeding: false,
				rules: [episodeCleanupRule()],
			} as never);
			vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(((args: {
				where?: { service?: string | { in?: string[] } };
			}) => {
				const service = args.where?.service;
				const services = typeof service === "string" ? [service] : (service?.in ?? []);
				if (services.includes("PLEX")) return Promise.resolve([fixture.plexInstance]);
				if (services.includes("QUI")) return Promise.resolve([fixture.quiInstance]);
				if (services.length > 0) return Promise.resolve([fixture.targetInstance]);
				return Promise.resolve([fixture.targetInstance, fixture.plexInstance]);
			}) as never);
			setSonarrMutationRules(fixture.deps, []);
			vi.mocked(fixture.deps.prisma.libraryCache.findMany).mockImplementation((async (args?: {
				cursor?: unknown;
			}) =>
				args?.cursor
					? []
					: [
							{
								id: "cache-series",
								instanceId: fixture.targetInstance.id,
								arrItemId: 201,
								itemType: "series",
								title: fixture.series.title,
								monitored: true,
								hasFile: true,
								status: "continuing",
								sizeOnDisk: 4_003n,
								cachedAt: new Date(),
								data: JSON.stringify({
									remoteIds: { tvdbId: 123, tmdbId: 456 },
									path: fixture.series.path,
									_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
								}),
							},
						]) as never);
			const readerStart = positiveEpisodeReaderClients.length;
			try {
				vi.stubEnv("DATABASE_URL", "file:positive-episode-approval-test.db");
				const result = await executeCleanupRun(fixture.deps, "user-1");

				expect(result.itemsFlagged).toBe(1);
				expect(fixture.deps.prisma.libraryCleanupApproval.create).not.toHaveBeenCalled();
				expect(transaction).toHaveBeenCalledOnce();
				expect(transaction.mock.calls[0]?.[1]).toEqual({ isolationLevel: "Serializable" });
				expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
				expect(fixture.bulkDelete).not.toHaveBeenCalled();
				expect(fixture.deleteSeries).not.toHaveBeenCalled();
				const positiveReads = positiveEpisodeReaderClients.slice(readerStart);
				expect(positiveReads.slice(-2)).toEqual([rootPrisma, transactionPrisma]);
				if (evidenceState === "changed") {
					expect(result).toMatchObject({ status: "partial", itemsSkipped: 1 });
					expect(transactionCreate).not.toHaveBeenCalled();
					expect(result.details).toEqual(
						expect.arrayContaining([expect.objectContaining({ action: "skipped" })]),
					);
				} else {
					expect(result).toMatchObject({ status: "completed", itemsSkipped: 0 });
					expect(transactionCreate).toHaveBeenCalledOnce();
				}
			} finally {
				vi.unstubAllEnvs();
				positiveEpisodeEvidence.clear();
				positiveEpisodeEvidenceByPrisma.delete(transactionPrisma);
			}
		},
	);

	it("matches the exact episode path across duplicate Plex show copies", async () => {
		const fixture = makeSonarrDeps({
			plexSeries: [
				{
					ratingKey: "show-library-a",
					episodes: [
						{
							ratingKey: "episode-1",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
					],
				},
				{
					ratingKey: "show-library-b",
					episodes: [
						{
							ratingKey: "duplicate-episode-1",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [
								{
									file: "/tv-hd/Example Series/Season 01/Example.S01E01.1080p.mkv",
									size: 1_001,
								},
							],
						},
						{
							ratingKey: "duplicate-episode-2",
							seasonNumber: 1,
							episodeNumber: 2,
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
									size: 2_002,
								},
							],
						},
					],
				},
			],
		});
		addSonarrPeer(fixture, {
			episodeFiles: [
				{
					id: 4_001,
					path: "/tv-hd/Example Series/Season 01/Example.S01E01.1080p.mkv",
					relativePath: "Season 01/Example.S01E01.1080p.mkv",
					size: 1_001,
				},
			],
		});
		const context = createSharedPlexSafetyContext();
		const episodeTarget = exactEpisodeTarget();

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context),
		).resolves.toEqual(new Map());
		expect(fixture.getEpisodeWatchCount).toHaveBeenCalledWith("episode-1");
		expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).toMatchObject({
			kind: "verified_sonarr_episode",
			selectedFile: { episodeFileId: 3_001 },
			watchProof: { ratingKey: "episode-1", watchCount: 1 },
		});
	});

	it.each([
		["disabled", { enable: false, onSeriesDelete: false, onEpisodeFileDelete: true }],
		["series-only", { enable: true, onSeriesDelete: true, onEpisodeFileDelete: false }],
	])(
		"does not let a %s Plex notification mapping authorize episode file deletion",
		async (_label, notificationState) => {
			const fixture = makeSonarrDeps();
			Object.assign(fixture.notification, notificationState);
			const episodeTarget = exactEpisodeTarget();

			const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);

			expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
				"watched Plex episode could not be mapped",
			);
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it("blocks when the watched Plex rating key belongs to a different physical copy", async () => {
		const fixture = makeSonarrDeps({
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [
								{
									file: "/other-copy/Example.S01E01.mkv",
									size: 2_001,
								},
							],
						},
						{
							ratingKey: "episode-2",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
					],
				},
			],
		});
		const episodeTarget = exactEpisodeTarget();

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);
		expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
			"watched Plex episode could not be mapped",
		);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
	});

	it("rejects unchanged episode evidence after its Plex service is repointed", async () => {
		const fixture = makeSonarrDeps();
		fixture.plexInstance.baseUrl = "http://replacement-plex.internal:32400";
		fixture.plexInstance.updatedAt = new Date(Date.now() - 30 * 60 * 1000);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [exactEpisodeTarget()]);

		expect([...blocks.values()][0]).toContain("watched Plex episode could not be mapped");
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks an exact episode target whose file is now seeding in qUI", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.prisma.episodeFileCache.findFirst).mockResolvedValue({
			infoHash: "abc",
			torrentState: "seeding",
		} as never);
		const episodeTarget = exactEpisodeTarget();

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);
		expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
			"exact Sonarr episode files",
		);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
	});

	it.each(["delete", "delete_files"] as const)(
		"blocks a whole-series %s when any exact physical file is active in qUI",
		async (action) => {
			const fixture = makeSonarrDeps({ action });
			const resolve = vi.fn().mockResolvedValue({
				hashes: ["episode-hash"],
				complete: true,
			});
			vi.mocked(fixture.deps.quiFileHashIndexFactory!).mockResolvedValue({ resolve });
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash: vi
					.fn()
					.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }]),
			} as never);
			const seriesTarget = {
				...target,
				action,
				respectQuiSeeding: true,
			};

			const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [seriesTarget]);

			expect(blocks.get(cleanupDeleteTargetKey(seriesTarget))).toContain(
				"every target physical file",
			);
			expect(resolve).toHaveBeenCalledTimes(2);
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).not.toHaveBeenCalled();
		},
	);

	it("allows an exact episode with no qUI torrent ownership", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.prisma.episodeFileCache.findFirst).mockResolvedValue({
			infoHash: null,
			torrentState: null,
		} as never);
		vi.mocked(fixture.deps.quiFileHashIndexFactory!).mockResolvedValue({
			resolve: vi.fn().mockResolvedValue({ hashes: [], complete: true }),
		});
		const episodeTarget = {
			...exactEpisodeTarget(),
			episodeFileInfoHash: null,
			episodeFileTorrentState: null,
		};

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]),
		).resolves.toEqual(new Map());
		expect(fixture.deps.quiClientFactory).not.toHaveBeenCalled();
	});

	it("treats respect-qUI as a no-op when no qUI instance exists", async () => {
		const fixture = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		vi.mocked(fixture.deps.prisma.episodeFileCache.findFirst).mockResolvedValue({
			infoHash: "episode-hash",
			torrentState: "seeding",
		} as never);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([fixture.plexInstance])
					: args?.where?.service === "QUI"
						? Promise.resolve([])
						: Promise.resolve([fixture.targetInstance])) as never,
		);
		const episodeTarget = { ...exactEpisodeTarget(), episodeFileTorrentState: "seeding" };
		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context),
		).resolves.toEqual(new Map());
		expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).not.toHaveProperty(
			"quiEvidence",
		);
		expect(fixture.deps.quiFileHashIndexFactory).not.toHaveBeenCalled();
		expect(fixture.deps.quiClientFactory).not.toHaveBeenCalled();
	});

	it("does not let stale cached qUI state suppress episode discovery after the last instance is removed", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: true,
			requireApproval: false,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([fixture.plexInstance])
					: args?.where?.service === "QUI"
						? Promise.resolve([])
						: args?.where?.service
							? Promise.resolve([fixture.targetInstance])
							: Promise.resolve([fixture.targetInstance, fixture.plexInstance])) as never,
		);
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([
			fixture.episodeRows[0],
		] as never);
		fixture.episodeStatus.itemCount = 1;
		vi.mocked(fixture.deps.prisma.episodeFileCache.findMany).mockResolvedValue(
			fixture.episodeFiles.map((file, index) => ({
				arrEpisodeFileId: file.id,
				path: file.path,
				size: BigInt(file.size!),
				infoHash: index === 0 ? "stale-episode-hash" : null,
				torrentState: index === 0 ? "seeding" : null,
			})) as never,
		);
		vi.mocked(fixture.deps.prisma.episodeFileCache.findFirst).mockResolvedValue({
			infoHash: "stale-episode-hash",
			torrentState: "seeding",
		} as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findMany)
			.mockResolvedValueOnce([
				{
					id: "series-cache-1",
					instanceId: "sonarr-4k",
					arrItemId: 201,
					itemType: "series",
					title: "Example Series",
					year: 2024,
					monitored: true,
					hasFile: true,
					status: "continuing",
					qualityProfileId: 1,
					qualityProfileName: "4K",
					sizeOnDisk: 4_003n,
					arrAddedAt: new Date("2025-01-01T00:00:00.000Z"),
					cachedAt: new Date(),
					data: JSON.stringify({
						remoteIds: { tvdbId: 123, tmdbId: 456 },
						path: "/tv-4k/Example Series",
						_arrDashboardSource: {
							serviceFingerprint: sonarrServiceFingerprint,
						},
					}),
					torrentState: "seeding",
					infoHash: "stale-series-hash",
				},
			] as never)
			.mockResolvedValueOnce([]);

		const result = await executeCleanupPreview(fixture.deps, "user-1");

		expect(result).toMatchObject({ itemsEvaluated: 2, itemsFlagged: 1 });
		expect(result.details).toEqual([
			expect.objectContaining({
				targetScope: "episode",
				arrEpisodeId: 9_001,
				action: "delete",
			}),
		]);
		expect(fixture.deps.quiFileHashIndexFactory).not.toHaveBeenCalled();
		expect(fixture.deps.quiClientFactory).not.toHaveBeenCalled();
	});

	function degradedPlexPreviewFixture(requireApproval = false) {
		const fixture = makeSonarrDeps();
		const secondPlexInstance = {
			...fixture.plexInstance,
			id: "plex-2",
			baseUrl: "http://plex-2.internal:32400",
			encryptedApiKey: "encrypted-2",
		};
		const observedAt = new Date();
		positiveEpisodeEvidence.set(fixture.plexInstance.id, {
			available: true,
			instanceId: fixture.plexInstance.id,
			connectionGeneration: 1,
			identityGeneration: 1,
			provenance: {
				publicationLevel: "positive-only",
				completeness: "partial",
				parentPlexGenerationId: "parent-v4",
				parentTargetDigest: POSITIVE_PARENT_DIGEST,
				episodeGenerationId: "episode-v3",
				episodeDigest: POSITIVE_EPISODE_DIGEST,
				publishedAt: observedAt.toISOString(),
			},
			rows: [
				{
					showTmdbId: 456,
					seasonNumber: 1,
					episodeNumber: 1,
					ratingKey: "episode-1",
					lowerBound: 2,
					sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
					soleParentTarget: { ratingKey: "show-123" },
				},
			],
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: true,
			requireApproval,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: false,
			rules: [episodeCleanupRule()],
		} as never);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(((args: {
			where?: { service?: string };
		}) => {
			if (args.where?.service === "PLEX") {
				return Promise.resolve([fixture.plexInstance, secondPlexInstance]);
			}
			if (args.where?.service === "QUI") return Promise.resolve([]);
			if (args.where?.service) return Promise.resolve([fixture.targetInstance]);
			return Promise.resolve([fixture.targetInstance, fixture.plexInstance, secondPlexInstance]);
		}) as never);
		vi.mocked(fixture.deps.prisma.cacheRefreshStatus.findMany).mockImplementation(((args: {
			where: { instanceId?: string; cacheType: string };
		}) => {
			if (args.where.instanceId === secondPlexInstance.id) return Promise.resolve([]);
			return Promise.resolve([
				args.where.cacheType === "plex" ? fixture.mainStatus : fixture.episodeStatus,
			]);
		}) as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findMany)
			.mockResolvedValueOnce([
				{
					id: "series-cache-1",
					instanceId: fixture.targetInstance.id,
					arrItemId: fixture.series.id,
					itemType: "series",
					title: fixture.series.title,
					year: 2024,
					monitored: true,
					hasFile: true,
					status: "continuing",
					qualityProfileId: 1,
					qualityProfileName: "4K",
					sizeOnDisk: 4_003n,
					arrAddedAt: new Date("2025-01-01T00:00:00.000Z"),
					cachedAt: new Date(),
					data: JSON.stringify({
						remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
						path: fixture.series.path,
						_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					}),
				},
			] as never)
			.mockResolvedValueOnce([]);

		return fixture;
	}

	it.each([
		{ requireApproval: false, file: 3001 },
		{ requireApproval: true, file: 3001 },
		{ requireApproval: true, file: 3000 },
		{ requireApproval: true, file: null },
	])(
		"checks an unresolved unmonitor in preview (approval $requireApproval, held file $file)",
		async ({ requireApproval, file }) => {
			const fixture = degradedPlexPreviewFixture(requireApproval);
			try {
				const store = fixture.deps.prisma.libraryCleanupApproval;
				vi.mocked(store.findMany).mockImplementation((async ({
					where,
				}: {
					where: { lastExecutionError?: string };
				}) => {
					if (where.lastExecutionError !== SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE)
						return [];
					if (file === null) throw new Error("synthetic unavailable holds");
					return [
						{
							id: "held",
							instanceId: "sonarr-4k",
							arrItemId: 201,
							arrEpisodeId: 9001,
							episodeFileId: file,
						},
					];
				}) as never);
				const result = await executeCleanupPreview(fixture.deps, "user-1");
				expect(store.findMany).toHaveBeenCalledWith(
					expect.objectContaining({
						where: {
							configId: "config-1",
							config: { userId: "user-1" },
							status: { not: "executed" },
							targetScope: "episode",
							lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
						},
					}),
				);
				if (file === null) {
					expect(result.details).toEqual([
						expect.objectContaining({
							previewDisposition: "deferred",
							reason: expect.stringContaining("could not be loaded"),
						}),
					]);
				} else if (file !== 3001) {
					expect(result.details).toEqual([
						expect.objectContaining({ arrEpisodeId: 9001, previewDisposition: "selected" }),
					]);
				} else {
					expect(result.details).toEqual([
						expect.objectContaining({
							targetScope: "episode",
							arrEpisodeId: 9001,
							previewDisposition: "deferred",
							reason: expect.stringContaining("cannot safely retry this file"),
						}),
					]);
				}
				expect(store.create).not.toHaveBeenCalled();
				expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
				expect(fixture.bulkDelete).not.toHaveBeenCalled();
			} finally {
				positiveEpisodeEvidence.clear();
			}
		},
	);

	it("selects the reporter episode from Plex A while Plex B remains degraded", async () => {
		const fixture = degradedPlexPreviewFixture();
		const result = await executeCleanupPreview(fixture.deps, "user-1");

		expect(result).toMatchObject({ itemsFlagged: 1, itemsRemoved: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({
				targetScope: "episode",
				arrEpisodeId: 9_001,
				previewDisposition: "selected",
			}),
		]);
		expect(result.warnings).toContainEqual(
			expect.stringContaining("no complete fresh published generation"),
		);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		positiveEpisodeEvidence.clear();
	});

	it("does not bypass shared-Plex safety when an independent Plex source is unavailable", async () => {
		const fixture = makeSonarrDeps();
		const secondPlexInstance = {
			...fixture.plexInstance,
			id: "plex-2",
			baseUrl: "http://plex-2.internal:32400",
			encryptedApiKey: "encrypted-2",
		};
		const primaryClient = fixture.deps.plexClientFactory!(fixture.plexInstance as never);
		vi.mocked(fixture.deps.plexClientFactory!).mockImplementation((instance) =>
			instance.id === secondPlexInstance.id
				? ({
						getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Owner" }]),
						getMovieMediaPartsByTmdbId: vi.fn(),
						getSeriesEpisodeMediaPartsByTvdbId: vi
							.fn()
							.mockRejectedValue(new Error("Plex B unavailable")),
						getEpisodeWatchCount: vi.fn(),
					} as never)
				: primaryClient,
		);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(((args: {
			where?: { service?: string };
		}) =>
			args.where?.service === "PLEX"
				? Promise.resolve([fixture.plexInstance, secondPlexInstance])
				: args.where?.service === "QUI"
					? Promise.resolve([fixture.quiInstance])
					: Promise.resolve([fixture.targetInstance])) as never);
		fixture.targetClient.notification.getAll.mockResolvedValue([
			fixture.notification,
			{
				...fixture.notification,
				fields: fixture.notification.fields.map((field) =>
					field.name === "host" ? { ...field, value: "plex-2.internal" } : field,
				),
			},
		]);
		const episodeTarget = exactEpisodeTarget();
		const flaggedItem = {
			cacheItem: {
				id: "series-cache",
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: fixture.series.title,
				year: 2024,
				monitored: true,
				hasFile: true,
				status: "continuing",
				qualityProfileId: 1,
				qualityProfileName: "HD",
				sizeOnDisk: 2_001n,
				arrAddedAt: new Date(),
				cachedAt: new Date(),
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: fixture.series.path,
					remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
				}),
			},
			match: {
				ruleId: "episode-rule",
				ruleName: "Remove watched episodes",
				reason: "Plex watch count 1 > 0",
				action: "delete",
			},
			rating: 8.2,
			episodeTarget: {
				...episodeTarget,
				seriesTitle: fixture.series.title,
				episodeTitle: "Episode 1",
				fileInfoHash: episodeTarget.episodeFileInfoHash,
				fileTorrentState: episodeTarget.episodeFileTorrentState,
			},
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			{
				id: "config-1",
				maxRemovalsPerRun: 10,
				respectQuiSeeding: true,
				rules: [episodeCleanupRule()],
			} as never,
			"user-1",
			[flaggedItem],
			1,
			1,
			Date.now(),
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({ action: "skipped", reason: expect.stringContaining("Plex") }),
		]);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
	});

	it("reuses one complete qUI inode snapshot across episode paths in a safety operation", async () => {
		const fixture = makeSonarrDeps();
		const first = exactEpisodeTarget();
		const second = {
			...exactEpisodeTarget(),
			arrEpisodeId: 9_002,
			episodeNumber: 2,
			episodeFileId: 3_002,
			episodeFileConsumerIds: [9_002],
			plexWatchEvidence: [
				{
					...exactEpisodeTarget().plexWatchEvidence[0]!,
					ratingKey: "episode-2",
				},
			],
		};

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [first, second]),
		).resolves.toEqual(new Map());

		expect(fixture.deps.quiFileHashIndexFactory).toHaveBeenCalledTimes(1);
		const index = await vi.mocked(fixture.deps.quiFileHashIndexFactory!).mock.results[0]!.value;
		expect(index.resolve).toHaveBeenCalledTimes(2);
	});

	it.each(["active", "error"] as const)(
		"fails closed when the fresh exact-hash qUI view is %s",
		async (mode) => {
			const fixture = makeSonarrDeps();
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash:
					mode === "active"
						? vi
								.fn()
								.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }])
						: vi.fn().mockRejectedValue(new Error("qUI unavailable")),
			} as never);
			const episodeTarget = exactEpisodeTarget();

			const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);

			expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
				"exact Sonarr episode files",
			);
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		},
	);

	it("blocks when any duplicate exact-hash torrent is active", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
			getTorrentsByHash: vi.fn().mockResolvedValue([
				{ hash: "episode-hash", state: "pausedUP", instanceId: 7 },
				{ hash: "episode-hash", state: "stalledUP", instanceId: 8 },
			]),
		} as never);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [exactEpisodeTarget()]);

		expect([...blocks.values()][0]).toContain("exact Sonarr episode files");
	});

	it("blocks when a different-hash physical-file sibling is active", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.quiFileHashIndexFactory!).mockResolvedValue({
			resolve: vi.fn().mockResolvedValue({
				hashes: ["episode-hash", "cross-seed-hash"],
				complete: true,
			}),
		});
		vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
			getTorrentsByHash: vi.fn(async (hash: string) => [
				{
					hash,
					state: hash === "cross-seed-hash" ? "stalledUP" : "pausedUP",
					instanceId: 7,
				},
			]),
		} as never);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [exactEpisodeTarget()]);

		expect([...blocks.values()][0]).toContain("exact Sonarr episode files");
	});

	it("suppresses episode candidates when the parent series already matches", async () => {
		const fixture = makeSonarrDeps();
		const seriesRule = {
			...episodeCleanupRule("unmonitor"),
			id: "series-rule",
			name: "Unmonitor old series",
			priority: 1,
			targetScope: "series",
			ruleType: "age",
			parameters: JSON.stringify({ operator: "older_than", days: 1 }),
		};
		const episodeRule = { ...episodeCleanupRule(), priority: 2 };
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: true,
			requireApproval: false,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [seriesRule, episodeRule],
		} as never);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([fixture.plexInstance])
					: args?.where?.service === "QUI"
						? Promise.resolve([fixture.quiInstance])
						: args?.where?.service
							? Promise.resolve([fixture.targetInstance])
							: Promise.resolve([
									fixture.targetInstance,
									fixture.plexInstance,
									fixture.quiInstance,
								])) as never,
		);
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([
			{
				instanceId: "plex-1",
				showTmdbId: 456,
				seasonNumber: 1,
				episodeNumber: 1,
				watchCount: 1,
				lastWatchedAt: new Date(),
				watchedByUsers: JSON.stringify(["Owner"]),
				ratingKey: "episode-1",
				refreshedAt: new Date(),
				sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
			},
		] as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findMany)
			.mockResolvedValueOnce([
				{
					id: "series-cache-1",
					instanceId: "sonarr-4k",
					arrItemId: 201,
					itemType: "series",
					title: "Example Series",
					year: 2024,
					monitored: true,
					hasFile: true,
					status: "continuing",
					qualityProfileId: 1,
					qualityProfileName: "4K",
					sizeOnDisk: 4_003n,
					arrAddedAt: new Date("2025-01-01T00:00:00.000Z"),
					cachedAt: new Date(),
					data: JSON.stringify({
						remoteIds: { tvdbId: 123, tmdbId: 456 },
						path: "/tv-4k/Example Series",
						_arrDashboardSource: {
							serviceFingerprint: sonarrServiceFingerprint,
						},
					}),
					torrentState: null,
					infoHash: null,
				},
			] as never)
			.mockResolvedValueOnce([]);
		fixture.targetClient.episode.getAll.mockClear();

		const result = await executeCleanupPreview(fixture.deps, "user-1");

		expect(result).toMatchObject({ itemsEvaluated: 1, itemsFlagged: 1 });
		expect(result.details).toHaveLength(1);
		expect(fixture.targetClient.episode.getAll).not.toHaveBeenCalled();
	});

	it("suppresses preview when mixed retention evidence remains unknown at mutation scope", async () => {
		const fixture = makeSonarrDeps();
		const retentionRule = nestedSeriesRule(
			"retain-old-and-plex",
			{
				type: "group",
				operator: "AND",
				children: [
					{
						type: "condition",
						ruleType: "age",
						parameters: { operator: "older_than", days: 30 },
					},
					{
						type: "condition",
						ruleType: "plex_collection",
						parameters: { operator: "includes_any", collections: ["Keep"] },
					},
				],
			},
			{ retentionMode: true },
		);
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: true,
			requireApproval: false,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [retentionRule, episodeCleanupRule()],
		} as never);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([fixture.plexInstance])
					: args?.where?.service === "QUI"
						? Promise.resolve([fixture.quiInstance])
						: args?.where?.service
							? Promise.resolve([fixture.targetInstance])
							: Promise.resolve([
									fixture.targetInstance,
									fixture.plexInstance,
									fixture.quiInstance,
								])) as never,
		);
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([
			{
				instanceId: "plex-1",
				showTmdbId: 456,
				seasonNumber: 1,
				episodeNumber: 1,
				watchCount: 1,
				lastWatchedAt: new Date(),
				watchedByUsers: JSON.stringify(["Owner"]),
				ratingKey: "episode-1",
				refreshedAt: new Date(),
				sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
			},
		] as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findMany)
			.mockResolvedValueOnce([
				{
					id: "series-cache-1",
					instanceId: "sonarr-4k",
					arrItemId: 201,
					itemType: "series",
					title: "Example Series",
					year: 2024,
					monitored: true,
					hasFile: true,
					status: "continuing",
					qualityProfileId: 1,
					qualityProfileName: "4K",
					sizeOnDisk: 4_003n,
					arrAddedAt: new Date("2020-01-01T00:00:00.000Z"),
					cachedAt: new Date(),
					data: JSON.stringify({
						added: "2020-01-01T00:00:00.000Z",
						remoteIds: { tvdbId: 123, tmdbId: 456 },
						path: "/tv-4k/Example Series",
						_arrDashboardSource: {
							serviceFingerprint: sonarrServiceFingerprint,
						},
					}),
					torrentState: null,
					infoHash: null,
				},
			] as never)
			.mockResolvedValueOnce([]);
		fixture.targetClient.episode.getAll.mockClear();

		const result = await executeCleanupPreview(fixture.deps, "user-1");

		expect(result).toMatchObject({ itemsEvaluated: 1, itemsFlagged: 0 });
		expect(result.details).toEqual([]);
		expect(fixture.targetClient.episode.getAll).not.toHaveBeenCalled();
	});

	it("fails closed when a Sonarr file is consumed by multiple episodes", async () => {
		const fixture = makeSonarrDeps({
			episodes: [
				{
					id: 9_001,
					seasonNumber: 1,
					episodeNumber: 1,
					episodeFileId: 3_001,
					monitored: true,
				},
				{
					id: 9_002,
					seasonNumber: 1,
					episodeNumber: 2,
					episodeFileId: 3_001,
					monitored: true,
				},
			],
		});
		const episodeTarget = {
			...exactEpisodeTarget(),
			episodeFileConsumerIds: [9_001, 9_002],
		};

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]);
		expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
			"exact Sonarr episode files",
		);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("allows a shared Plex show when every retained part has an exact peer Sonarr file", async () => {
		const fixture = makeSonarrDeps();
		const { episodeFiles: peerFiles } = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peerFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context)).toEqual(
			new Map(),
		);
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			peers: [
				{
					instanceId: "sonarr-hd",
					arrItemId: 202,
					files: { episodeFiles: [{ episodeFileId: 4003 }] },
				},
			],
			ownership: [
				{
					target: expect.arrayContaining([
						expect.objectContaining({ ratingKey: "show-123", size: 2_001 }),
						expect.objectContaining({ ratingKey: "show-123", size: 2_002 }),
					]),
					retained: [
						expect.objectContaining({
							instanceId: "sonarr-hd",
							ratingKey: "show-123",
							size: 1_003,
						}),
					],
				},
			],
		});
	});

	it("allows separate Plex show items when each one maps completely to a Sonarr instance", async () => {
		const fixture = makeSonarrDeps();
		const { episodeFiles: peerFiles } = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-4k",
				episodes: fixture.episodeFiles.map((file, index) => ({
					ratingKey: `target-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
			{
				ratingKey: "show-hd",
				episodes: peerFiles.map((file, index) => ({
					ratingKey: `peer-${index + 1}`,
					parts: [{ file: file.path, size: file.size }],
				})),
			},
		]);

		await expect(findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target])).resolves.toEqual(
			new Map(),
		);
	});

	it("snapshots a configured Sonarr peer that does not contain the TVDB series", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		peer.peerClient.series.getAll.mockResolvedValue([]);
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context)).toEqual(
			new Map(),
		);
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			peers: [
				{
					instanceId: "sonarr-hd",
					arrItemId: null,
					mediaPath: null,
					files: null,
				},
			],
		});
		expect(peer.peerClient.episodeFile.getBySeries).not.toHaveBeenCalled();
		expect(peer.peerClient.series.getAll).toHaveBeenCalledTimes(3);
	});

	it("applies the retained Sonarr peer's own Plex path mapping", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture, {
			notification: {
				...fixture.notification,
				fields: notificationFields({
					mapFrom: "/tv-hd",
					mapTo: "/media/tv-hd",
				}),
			},
		});
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [
					...fixture.episodeFiles.map((file, index) => ({
						ratingKey: `target-${index + 1}`,
						parts: [{ file: file.path!, size: file.size! }],
					})),
					{
						ratingKey: "peer-1",
						parts: [
							{
								file: peer.episodeFiles[0]!.path.replace("/tv-hd", "/media/tv-hd"),
								size: peer.episodeFiles[0]!.size,
							},
						],
					},
				],
			},
		]);
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context)).toEqual(
			new Map(),
		);
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			ownership: [
				{
					retained: [
						expect.objectContaining({
							mapping: {
								from: expect.objectContaining({ value: "/tv-hd" }),
								to: expect.objectContaining({ value: "/media/tv-hd" }),
							},
						}),
					],
				},
			],
		});
	});

	it("blocks a shared Plex show when any retained part lacks a peer Sonarr file", async () => {
		const fixture = makeSonarrDeps();
		const { episodeFiles: peerFiles } = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [
					...fixture.episodeFiles.map((file, index) => ({
						ratingKey: `target-${index + 1}`,
						parts: [{ file: file.path!, size: file.size! }],
					})),
					{
						ratingKey: "peer-1",
						parts: [{ file: peerFiles[0]!.path, size: peerFiles[0]!.size }],
					},
					{
						ratingKey: "unowned-1",
						parts: [{ file: "/tv-other/Example.S01E04.mkv", size: 1_004 }],
					},
				],
			},
		]);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain("Plex has multiple files merged");
	});

	it("blocks when target and peer Sonarr instances claim the same Plex part", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			episodeFiles: [
				{
					id: 4001,
					path: fixture.episodeFiles[0]!.path!,
					relativePath: fixture.episodeFiles[0]!.relativePath!,
					size: fixture.episodeFiles[0]!.size!,
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it.each([
		["a different TVDB ID", 999],
		["no TVDB ID", null],
	])("blocks a peer that tracks the target file under %s", async (_label, tvdbId) => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			tvdbId,
			seriesPath: fixture.series.path,
			episodeFiles: [
				{
					id: 4001,
					path: fixture.episodeFiles[0]!.path!,
					relativePath: fixture.episodeFiles[0]!.relativePath!,
					size: fixture.episodeFiles[0]!.size!,
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("allows an alternate-TVDB peer whose physical series path is unrelated", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, { tvdbId: 999 });

		await expect(findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target])).resolves.toEqual(
			new Map(),
		);
	});

	it("bounds concurrent episode-file reads while checking every untracked peer series", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture, { tvdbId: 998 });
		const allSeries = Array.from({ length: 12 }, (_, index) => ({
			...peer.peerSeries,
			id: 202 + index,
			tvdbId: 998 + index,
			path: `/tv-alt/Series ${index + 1}`,
		}));
		peer.peerClient.series.getAll.mockResolvedValue(allSeries);
		let activeReads = 0;
		let maximumActiveReads = 0;
		peer.peerClient.episodeFile.getBySeries.mockImplementation(async (seriesId) => {
			activeReads += 1;
			maximumActiveReads = Math.max(maximumActiveReads, activeReads);
			await new Promise((resolve) => setTimeout(resolve, 1));
			activeReads -= 1;
			return [
				{
					id: 4_000 + seriesId,
					seriesId,
					path: `/tv-alt/Series ${seriesId - 201}/Season 01/Episode.mkv`,
					relativePath: "Season 01/Episode.mkv",
					size: 1_000 + seriesId,
				},
			];
		});

		await expect(findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target])).resolves.toEqual(
			new Map(),
		);
		expect(peer.peerClient.episodeFile.getBySeries).toHaveBeenCalledTimes(allSeries.length * 2);
		expect(maximumActiveReads).toBeGreaterThan(1);
		expect(maximumActiveReads).toBeLessThanOrEqual(8);
	});

	it("reuses one stable peer inventory across a batch of target series", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture, { tvdbId: 998 });
		const secondTarget = { ...target, arrItemId: 202 };

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target, secondTarget]),
		).resolves.toEqual(new Map());

		expect(peer.peerClient.episodeFile.getBySeries).toHaveBeenCalledTimes(2);
		expect(peer.peerClient.series.getAll).toHaveBeenCalledTimes(3);
	});

	it("blocks an alternate-TVDB peer through its own Plex path mapping", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			tvdbId: 999,
			seriesPath: "/tv-alt/Example Series",
			episodeFiles: [
				{
					id: 4001,
					path: "/tv-alt/Example Series/Season 01/Example.S01E01.2160p.mkv",
					relativePath: "Season 01/Example.S01E01.2160p.mkv",
					size: fixture.episodeFiles[0]!.size!,
				},
			],
			notification: {
				...fixture.notification,
				fields: notificationFields({
					mapFrom: "/tv-alt",
					mapTo: "/tv-4k",
				}),
			},
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("fails closed when an alternate-TVDB peer has files but no target-Plex correlation", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			tvdbId: 999,
			notification: {
				...fixture.notification,
				fields: [
					{ name: "host", value: "different-plex.internal" },
					{ name: "port", value: 32400 },
					{ name: "useSsl", value: false },
					{ name: "urlBase", value: "" },
					{ name: "updateLibrary", value: true },
				],
			},
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("blocks an alternate-TVDB peer that claims the target path with a stale size", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			tvdbId: 999,
			seriesPath: fixture.series.path,
			episodeFiles: [
				{
					id: 4001,
					path: fixture.episodeFiles[0]!.path!,
					relativePath: fixture.episodeFiles[0]!.relativePath!,
					size: fixture.episodeFiles[0]!.size! + 1,
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("checks alternate-TVDB episode files even when the current series root is unrelated", async () => {
		const fixture = makeSonarrDeps();
		addSonarrPeer(fixture, {
			tvdbId: 999,
			seriesPath: "/tv-new/Example Series",
			episodeFiles: [
				{
					id: 4001,
					path: fixture.episodeFiles[0]!.path!,
					relativePath: fixture.episodeFiles[0]!.relativePath!,
					size: fixture.episodeFiles[0]!.size!,
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("refetches the peer catalog after Plex verification", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		peer.peerClient.series.getAll
			.mockResolvedValueOnce([])
			.mockResolvedValue([{ ...peer.peerSeries, tvdbId: 999, path: fixture.series.path }]);
		peer.peerClient.episodeFile.getBySeries.mockResolvedValue([
			{
				id: 4001,
				seriesId: peer.peerSeries.id,
				path: fixture.episodeFiles[0]!.path!,
				relativePath: fixture.episodeFiles[0]!.relativePath!,
				size: fixture.episodeFiles[0]!.size!,
			},
		]);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(fixture.getSeriesEpisodeMediaPartsByTvdbId).toHaveBeenCalledWith(123);
		expect(peer.peerClient.series.getAll).toHaveBeenCalledTimes(3);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("revalidates a tracked peer's path mapping after Plex verification", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture, {
			episodeFiles: [
				{
					id: 4001,
					path: fixture.episodeFiles[0]!.path!.replace("/tv-4k", "/tv-hd"),
					relativePath: fixture.episodeFiles[0]!.relativePath!,
					size: 1_001,
				},
			],
		});
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		peer.peerClient.notification.getAll
			.mockResolvedValueOnce([fixture.notification])
			.mockResolvedValue([
				{
					...fixture.notification,
					fields: notificationFields({
						mapFrom: "/tv-hd",
						mapTo: "/tv-4k",
					}),
				},
			]);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"another configured Sonarr instance may access the same storage",
		);
	});

	it("revalidates the target delete notification after Plex verification", async () => {
		const fixture = makeSonarrDeps();
		fixture.targetClient.notification.getAll
			.mockResolvedValueOnce([fixture.notification])
			.mockResolvedValue([
				{
					...fixture.notification,
					onEpisodeFileDelete: false,
				},
			]);

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(fixture.getSeriesEpisodeMediaPartsByTvdbId).toHaveBeenCalledWith(123);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"could not verify the live Sonarr series and Plex media state",
		);
	});

	it("revalidates the target delete notification after the terminal peer scan", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		peer.peerClient.series.getAll
			.mockResolvedValueOnce([peer.peerSeries])
			.mockImplementation(async () => {
				fixture.targetClient.notification.getAll.mockResolvedValue([
					{
						...fixture.notification,
						onEpisodeFileDelete: false,
					},
				]);
				return [peer.peerSeries];
			});

		const blocks = await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target]);

		expect(peer.peerClient.series.getAll).toHaveBeenCalledTimes(3);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"could not verify the live Sonarr series and Plex media state",
		);
	});

	it("revalidates retained peer files after the target episode files are gone", async () => {
		const fixture = makeSonarrDeps();
		const { episodeFiles: peerFiles } = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peerFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).resolves.toBeUndefined();
	});

	it("accepts a vanished Plex show after deletion when no peer parts were retained", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		peer.peerClient.series.getAll.mockResolvedValue([]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		expect(plan.ownership).toEqual([expect.objectContaining({ retained: [] })]);
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockRejectedValue(new PlexSeriesNotFoundError(123));

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).resolves.toBeUndefined();
	});

	it("accepts a legacy series-only notification snapshot after target files are gone", async () => {
		const fixture = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		expect(plan.targetDeleteNotifications).toEqual([
			expect.objectContaining({
				onSeriesDelete: false,
				onEpisodeFileDelete: true,
			}),
		]);
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, {
				...plan,
				targetDeleteNotifications: [],
			}),
		).resolves.toBeUndefined();
	});

	it("blocks a new alternate-TVDB peer claim after target files are gone", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		peer.peerClient.series.getAll.mockResolvedValue([]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		peer.peerClient.series.getAll.mockResolvedValue([
			{ ...peer.peerSeries, tvdbId: 999, path: fixture.series.path },
		]);
		peer.peerClient.episodeFile.getBySeries.mockResolvedValue([
			{
				id: 4001,
				seriesId: peer.peerSeries.id,
				path: fixture.episodeFiles[0]!.path!,
				relativePath: fixture.episodeFiles[0]!.relativePath!,
				size: fixture.episodeFiles[0]!.size!,
			},
		]);

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).rejects.toThrow("another configured Sonarr instance");
	});

	it("rejects a vanished Plex show when peer parts were retained", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockRejectedValue(new PlexSeriesNotFoundError(123));

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).rejects.toThrow("no series item for TVDB 123");
	});

	it("blocks record deletion when a retained peer episode file changes", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		peer.peerClient.episodeFile.getBySeries.mockResolvedValue([
			{
				...peer.episodeFiles[0]!,
				size: peer.episodeFiles[0]!.size + 1,
			},
		]);

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).rejects.toThrow("another configured Sonarr instance");
	});

	it("blocks record deletion when Plex gains an unowned part after file deletion", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		const initialPlexSeries = [
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		];
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue(initialPlexSeries);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				...initialPlexSeries[0]!,
				episodes: [
					...initialPlexSeries[0]!.episodes,
					{
						ratingKey: "episode-new",
						parts: [{ file: "/tv-other/Example.S01E04.mkv", size: 1_004 }],
					},
				],
			},
		]);

		await expect(
			assertVerifiedSonarrPeerOwnershipRetained(fixture.deps, "user-1", target.arrItemId, plan),
		).rejects.toThrow("another configured Sonarr instance");
	});

	it("caches initial Sonarr notifications and revalidates each target after Plex", async () => {
		const { deps, targetClient } = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();

		await findSharedPlexDeleteBlocks(
			deps,
			"user-1",
			[target, { ...target, arrItemId: 202 }],
			context,
		);

		expect(targetClient.notification.getAll).toHaveBeenCalledTimes(3);
		expect(targetClient.series.getById).toHaveBeenCalledTimes(4);
	});

	it("refetches Sonarr notifications across separate safety checks", async () => {
		const { deps, targetClient } = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		targetClient.notification.getAll.mockResolvedValueOnce([]).mockResolvedValue([
			{
				implementation: "MediaBrowser",
				configContract: "MediaBrowserSettings",
				onSeriesDelete: true,
				onEpisodeFileDelete: true,
				tags: [],
				fields: [{ name: "updateLibrary", value: true }],
			},
		]);

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target], context)).toEqual(new Map());
		const changedBlocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target], context);

		expect(changedBlocks.get(cleanupDeleteTargetKey(target))).toContain("Emby/Jellyfin");
		expect(targetClient.notification.getAll).toHaveBeenCalledTimes(2);
	});

	it("blocks a Plex show that also contains files from another ARR root", async () => {
		const { deps } = makeSonarrDeps({
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
								{
									file: "/tv-hd/Example Series/Season 01/Example.S01E01.1080p.mkv",
									size: 1_001,
								},
							],
						},
						{
							ratingKey: "episode-2",
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
									size: 2_002,
								},
							],
						},
					],
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain("Plex has multiple files merged");
	});

	it("blocks disjoint episodes from another root merged into the same Plex show", async () => {
		const { deps } = makeSonarrDeps({
			episodeFiles: [
				{
					id: 3001,
					path: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
					size: 2_001,
				},
			],
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
						{
							ratingKey: "episode-2",
							parts: [
								{
									file: "/tv-hd/Example Series/Season 02/Example.S02E01.1080p.mkv",
									size: 1_001,
								},
							],
						},
					],
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain("Plex has multiple files merged");
	});

	it("deduplicates one multi-episode physical file referenced by multiple Plex episodes", async () => {
		const sharedPart = {
			file: "/tv-4k/Example Series/Season 01/Example.S01E01-E02.2160p.mkv",
			size: 4_000,
		};
		const { deps } = makeSonarrDeps({
			episodeFiles: [{ id: 3001, path: sharedPart.file, size: sharedPart.size }],
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{ ratingKey: "episode-1", parts: [sharedPart] },
						{ ratingKey: "episode-2", parts: [{ ...sharedPart }] },
					],
				},
			],
		});

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target])).toEqual(new Map());
	});

	it("applies Sonarr's explicit Plex path mapping to every episode file", async () => {
		const { deps } = makeSonarrDeps({
			mapFrom: "/tv-4k",
			mapTo: "/plex/tv-4k",
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							parts: [
								{
									file: "/plex/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
						{
							ratingKey: "episode-2",
							parts: [
								{
									file: "/plex/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
									size: 2_002,
								},
							],
						},
					],
				},
			],
		});

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target])).toEqual(new Map());
	});

	it("fails closed when any exact Sonarr path or size cannot be matched", async () => {
		const { deps } = makeSonarrDeps({
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_999,
								},
							],
						},
					],
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"could not match the exact Sonarr episode files",
		);
	});

	it("does not inspect Plex when no library-mutating notification applies", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			notificationKind: "none",
		});
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target], context)).toEqual(new Map());
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [{ episodeFileId: 3001 }, { episodeFileId: 3002 }] },
		});
	});

	it("does not inspect Plex when the connection has library updates disabled", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			updateLibrary: false,
		});
		const context = createSharedPlexSafetyContext();

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target], context)).toEqual(new Map());
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
		expect(context.plans.get(cleanupDeleteTargetKey(target))).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [{ episodeFileId: 3001 }, { episodeFileId: 3002 }] },
		});
	});

	it("uses episode-file notification semantics for delete_files", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			action: "delete_files",
			onSeriesDelete: true,
			onEpisodeFileDelete: false,
		});
		const deleteFilesTarget = { ...target, action: "delete_files" };

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [deleteFilesTarget])).toEqual(
			new Map(),
		);
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it("blocks full deletion when an entity-only Plex trigger could not be preserved", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			onSeriesDelete: true,
			onEpisodeFileDelete: false,
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain("episode-file-delete");
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it("blocks a fileless series when full deletion still triggers a Plex refresh", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			episodeFiles: [],
			onSeriesDelete: true,
			onEpisodeFileDelete: true,
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"fileless Sonarr series still triggers a Plex refresh",
		);
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it("respects notification tags", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			seriesTags: [1],
			notificationTags: [2],
		});

		expect(await findSharedPlexDeleteBlocks(deps, "user-1", [target])).toEqual(new Map());
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it.each([
		["Emby/Jellyfin", "mediabrowser" as const],
		["Kodi", "kodi" as const],
		["Synology Indexer", "synology" as const],
	])("blocks an unmodeled %s library mutation", async (destination, notificationKind) => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			notificationKind,
		});
		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(destination);
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it("treats Kodi clean-library as mutating even when update-library is disabled", async () => {
		const { deps, getSeriesEpisodeMediaPartsByTvdbId } = makeSonarrDeps({
			notificationKind: "kodi",
			updateLibrary: false,
			cleanLibrary: true,
		});
		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);

		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain("Kodi");
		expect(getSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
	});

	it("fails closed when an episode file has no stable live identity", async () => {
		const { deps } = makeSonarrDeps({
			episodeFiles: [
				{
					id: undefined,
					path: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
					size: 2_001,
				},
			],
		});

		const blocks = await findSharedPlexDeleteBlocks(deps, "user-1", [target]);
		expect(blocks.get(cleanupDeleteTargetKey(target))).toContain(
			"could not match the exact Sonarr episode files",
		);
	});
});

describe("verified Sonarr mutation handoff", () => {
	it("W1007 completed queued fallback retains cache warning without replay", async () => {
		const fixture = makeSonarrDeps();
		const target = exactEpisodeTarget(),
			context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr_episode") throw new Error("Expected exact episode plan");
		const stored = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as Record<string, unknown>;
		const update = configureApprovalStore(fixture.deps, stored);
		const actualStoreWrite = update.getMockImplementation()!;
		let throws = 0;
		update.mockImplementation((async (args: {
			where: { id?: string };
			data: { status?: string };
		}) => {
			if (args.where.id === stored.id && args.data.status === "executed" && throws === 0) {
				throws++;
				throw new Error("synthetic first completion write failure");
			}
			return actualStoreWrite(args as never);
		}) as never);
		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);
		expect(result).toMatchObject({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(throws).toBe(1);
		expect(stored).toMatchObject({
			status: "executed",
			executionToken: null,
			lastExecutionError: EPISODE_CACHE_PUBLICATION_WARNING,
			executedAt: expect.any(Date),
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledOnce();
		expect(fixture.bulkDelete).toHaveBeenCalledExactlyOnceWith([3001]);
	});
	it("publishes normalized episode deletion facts after direct delete", async () => {
		const action = "delete";
		const fixture = makeSonarrDeps({ action });
		configureRetryStore(fixture.deps);
		const cached = {
			id: "series-cache",
			instanceId: fixture.targetInstance.id,
			arrItemId: 201,
			itemType: "series",
			hasFile: true,
			sizeOnDisk: 4003n,
			data: JSON.stringify({
				id: 201,
				path: fixture.series.path,
				remoteIds: { tvdbId: 123 },
				_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
				hasFile: true,
				sizeOnDisk: 4003,
				monitored: true,
				title: "Retained metadata",
				statistics: { episodeFileCount: 2, totalEpisodeCount: 2 },
				seasons: [
					{
						seasonNumber: 1,
						monitored: true,
						episodeCount: 2,
						episodeFileCount: 2,
						missingEpisodeCount: 0,
					},
				],
			}),
		};
		vi.mocked(fixture.deps.prisma.libraryCache.findFirst).mockResolvedValue(cached as never);
		(fixture.deps.prisma as unknown as { $transaction: unknown }).$transaction = vi.fn(
			async (callback: (tx: typeof fixture.deps.prisma) => Promise<unknown>) =>
				callback(fixture.deps.prisma),
		);
		const getFiles = fixture.targetClient.episodeFile.getBySeries.getMockImplementation()!;
		fixture.deps.arrClientFactory.createSonarrClient = vi.fn(() => fixture.targetClient) as never;
		fixture.targetClient.episodeFile.getBySeries.mockImplementation(async () =>
			(await getFiles()).map((file) => ({ ...file, seriesId: 201, seasonNumber: 1 })),
		);
		vi.mocked(fixture.deps.prisma.libraryCache.updateMany).mockImplementation((async ({
			data,
		}: {
			data: object;
		}) => {
			Object.assign(cached, data);
			return { count: 1 };
		}) as never);
		const result = await executeDirectRemoval(
			fixture.deps,
			{
				id: "config-1",
				maxRemovalsPerRun: 10,
				respectQuiSeeding: true,
				rules: [episodeCleanupRule(action)],
			} as never,
			"user-1",
			[directEpisodeFlaggedItem(fixture, action)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
		expect(result).toMatchObject(
			action === "delete" ? { itemsRemoved: 1 } : { itemsFilesDeleted: 1 },
		);
		expect(JSON.parse(cached.data)).toMatchObject({
			sizeOnDisk: 2002,
			monitored: true,
			title: "Retained metadata",
			statistics: { episodeFileCount: 1 },
			seasons: [{ seasonNumber: 1, monitored: true, episodeFileCount: 1, missingEpisodeCount: 1 }],
		});
	});
	it.each([
		{ kind: "positive-only", health: "ok", flagged: 1 },
		{ kind: "available-empty", health: "ok", flagged: 0 },
		{ kind: "exact", health: "ok", flagged: 2 },
		{ kind: "exact-empty", health: "ok", flagged: 0 },
		{ kind: "mixed-completion", health: "failed", flagged: 0 },
		{ kind: "mixed-missing-source", health: "failed", flagged: 1 },
		{ kind: "invalid-source", health: "failed", flagged: 0 },
		{ kind: "no-plex", health: "failed", flagged: 0 },
		{ kind: "no-relevant-rules", health: "skipped", flagged: 0 },
	])(
		"W1004 preview consumer reports $kind requested capability truthfully",
		async ({ kind, health, flagged }) => {
			const fixture = makeSonarrDeps();
			const rule = episodeCleanupRule("unmonitor");
			const rules =
				kind === "no-relevant-rules"
					? [currentSeriesRule("nonmatching", "unmonitor", false)]
					: [rule];
			if (kind === "mixed-completion")
				rules.push({
					...currentSeriesRule("completion", "unmonitor", false),
					ruleType: "plex_episode_completion",
					parameters: JSON.stringify({ operator: "greater_than", percent: 90 }),
				});
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				userId: "user-1",
				enabled: true,
				dryRunMode: true,
				requireApproval: false,
				maxRemovalsPerRun: 10,
				respectQuiSeeding: false,
				rules,
			} as never);
			const plexInstances = kind === "no-plex" ? [] : [fixture.plexInstance];
			if (kind === "mixed-missing-source")
				plexInstances.push({
					...fixture.plexInstance,
					id: "plex-missing",
					baseUrl: "http://missing.internal",
				});
			vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(((args: {
				where?: { service?: string | { in?: string[] } };
			}) => {
				const service = args?.where?.service;
				if (service === "PLEX") return Promise.resolve(plexInstances);
				if (service === "QUI") return Promise.resolve([]);
				if (service) return Promise.resolve([fixture.targetInstance]);
				return Promise.resolve([fixture.targetInstance, ...plexInstances]);
			}) as never);
			if (!kind.startsWith("exact"))
				vi.mocked(fixture.deps.prisma.cacheRefreshStatus.findMany).mockResolvedValue([]);
			if (kind === "exact-empty") {
				fixture.episodeStatus.itemCount = 0;
				vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([]);
			}
			positiveEpisodeEvidence.set(fixture.plexInstance.id, {
				available: true,
				instanceId: fixture.plexInstance.id,
				connectionGeneration: 1,
				identityGeneration: 1,
				provenance: {
					publicationLevel: "positive-only",
					completeness: "partial",
					parentPlexGenerationId: "parent-v4",
					parentTargetDigest: POSITIVE_PARENT_DIGEST,
					episodeGenerationId: "episode-v3",
					episodeDigest: POSITIVE_EPISODE_DIGEST,
					publishedAt: new Date().toISOString(),
				},
				rows:
					kind === "available-empty"
						? []
						: [
								{
									showTmdbId: 456,
									seasonNumber: 1,
									episodeNumber: 1,
									ratingKey: "episode-1",
									lowerBound: 2,
									sourceFingerprint: kind === "invalid-source" ? "wrong" : PLEX_SOURCE_FINGERPRINT,
									soleParentTarget: { ratingKey: "show-123" },
								},
							],
			});
			if (kind.startsWith("exact")) positiveEpisodeEvidence.clear();
			vi.mocked(fixture.deps.prisma.libraryCache.findMany).mockImplementation(((args: {
				cursor?: unknown;
			}) =>
				Promise.resolve(
					args.cursor
						? []
						: [
								{
									id: "cache-series",
									instanceId: fixture.targetInstance.id,
									arrItemId: 201,
									itemType: "series",
									title: fixture.series.title,
									monitored: true,
									hasFile: true,
									status: "continuing",
									sizeOnDisk: 4003n,
									cachedAt: new Date(),
									data: JSON.stringify({
										remoteIds: { tvdbId: 123, tmdbId: 456 },
										path: fixture.series.path,
										_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
									}),
								},
							],
				)) as never);
			try {
				const result = await executeCleanupPreview(fixture.deps, "user-1");
				expect.soft(result.prefetchHealth?.plex).toBe(health);
				expect(result.itemsFlagged).toBe(flagged);
				if (flagged)
					expect(result.details[0]).toMatchObject({
						targetScope: "episode",
						arrEpisodeId: 9001,
						episodeFileId: 3001,
					});
				expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
				expect(fixture.bulkDelete).not.toHaveBeenCalled();
			} finally {
				positiveEpisodeEvidence.clear();
			}
		},
	);

	it.each(["unchanged", "unavailable", "omitted", "changed-coordinate", "confirmed"] as const)(
		"W1004 nominal episode ACK requires exact %s readback",
		async (kind) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") throw Error("Expected verified episode plan");
			const rows = await fixture.targetClient.episode.getAll();
			let acknowledged = false;
			fixture.setEpisodeMonitored.mockImplementation(async () => {
				acknowledged = true;
				if (kind !== "unchanged") fixture.setLiveEpisodeMonitored(9001, false);
			});
			fixture.targetClient.episode.getAll.mockImplementation(async () => {
				if (acknowledged && kind === "unavailable") throw Error("private upstream read failure");
				if (acknowledged && kind === "omitted")
					return rows.map((row) => {
						const copy = { ...row };
						if (copy.id === 9001) delete (copy as Record<string, unknown>).monitored;
						return copy;
					});
				if (acknowledged && kind === "changed-coordinate")
					return rows.map((row) => (row.id === 9001 ? { ...row, episodeNumber: 9 } : row));
				return rows;
			});
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				respectQuiSeeding: true,
				rules: [episodeCleanupRule("unmonitor")],
			} as never);
			const stored = {
				...approval("unmonitor"),
				targetScope: "episode",
				arrEpisodeId: 9001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			} as Record<string, unknown>;
			configureApprovalStore(fixture.deps, stored);
			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);
			expect
				.soft(result)
				.toMatchObject(
					kind === "confirmed" ? { removed: 1, failed: 0 } : { removed: 0, failed: 1 },
				);
			expect
				.soft(stored.status)
				.toBe(
					kind === "confirmed"
						? "executed"
						: ["unchanged", "changed-coordinate"].includes(kind)
							? "pending"
							: "retry_pending",
				);
			if (kind !== "confirmed") expect(stored.executedAt ?? null).toBe(null);
			expect(rows.find((row) => row.id === 9002)).toMatchObject({
				monitored: true,
				episodeFileId: 3002,
			});
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.episodeFileCacheDeleteMany).not.toHaveBeenCalled();
			expect(fixture.setEpisodeMonitored).toHaveBeenCalledTimes(1);
			if (["unavailable", "omitted"].includes(kind)) {
				expect
					.soft(stored.lastExecutionError)
					.toEqual(expect.stringContaining("could not confirm"));
				expect(stored.lastExecutionError).not.toContain("private upstream read failure");
				fixture.targetClient.episode.getAll.mockResolvedValue(rows);
				const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);
				expect(retry).toMatchObject({ removed: 0, reconciled: 1, failed: 0 });
				expect(stored.status).toBe("executed");
				expect(fixture.setEpisodeMonitored).toHaveBeenCalledTimes(1);
			}
		},
	);

	it("joins reporter preview identity to the approved exact episode mutation", async () => {
		const fixture = makeSonarrDeps({
			episodes: [
				{
					id: 9_001,
					seasonNumber: 1,
					episodeNumber: 1,
					episodeFileId: 3_001,
					monitored: true,
				},
				{
					id: 9_002,
					seasonNumber: 1,
					episodeNumber: 2,
					episodeFileId: 3_002,
					monitored: true,
				},
			] as never,
		});
		const cleanupConfig = {
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: true,
			requireApproval: true,
			rejectionMemoryDays: 0,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: false,
			rules: [episodeCleanupRule()],
		};
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue(
			cleanupConfig as never,
		);
		const secondPlexInstance = {
			...fixture.plexInstance,
			id: "plex-2",
			baseUrl: "http://plex-2.internal:32400",
			encryptedApiKey: "encrypted-2",
		};
		const observedAt = new Date();
		positiveEpisodeEvidence.set(fixture.plexInstance.id, {
			available: true,
			instanceId: fixture.plexInstance.id,
			connectionGeneration: 1,
			identityGeneration: 1,
			provenance: {
				publicationLevel: "positive-only",
				completeness: "partial",
				parentPlexGenerationId: "parent-v4",
				parentTargetDigest: POSITIVE_PARENT_DIGEST,
				episodeGenerationId: "episode-v3",
				episodeDigest: POSITIVE_EPISODE_DIGEST,
				publishedAt: observedAt.toISOString(),
			},
			rows: [
				{
					showTmdbId: 456,
					seasonNumber: 1,
					episodeNumber: 1,
					ratingKey: "episode-1",
					lowerBound: 1,
					sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
					soleParentTarget: {
						instanceId: fixture.plexInstance.id,
						generationId: "parent-v4",
						showTmdbId: 456,
						sectionId: "shows",
						sectionUuid: "shows-uuid",
						mediaType: "series" as const,
						tvdbId: 123,
						ratingKey: "show-123",
					},
				},
			],
		});
		const serviceQueryResults: Array<{ services?: string[]; instanceIds: string[] }> = [];
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation((args) => {
			const where = (args?.where ?? {}) as {
				userId?: string;
				enabled?: boolean;
				service?: string | { in?: string[] };
			};
			const services = typeof where.service === "string" ? [where.service] : where.service?.in;
			const selectedInstances = [
				fixture.targetInstance,
				fixture.plexInstance,
				secondPlexInstance,
			].filter(
				(instance) =>
					(where.userId === undefined || instance.userId === where.userId) &&
					(services === undefined || services.includes(instance.service)) &&
					(where.enabled === undefined || instance.enabled === where.enabled),
			);
			serviceQueryResults.push({
				...(services === undefined ? {} : { services }),
				instanceIds: selectedInstances.map((instance) => instance.id),
			});
			return Promise.resolve(selectedInstances) as never;
		});
		vi.mocked(fixture.deps.prisma.cacheRefreshStatus.findMany).mockImplementation((({
			where,
		}: {
			where: { instanceId: string; cacheType: string };
		}) =>
			where.instanceId === secondPlexInstance.id
				? Promise.resolve([])
				: Promise.resolve([
						where.cacheType === "plex" ? fixture.mainStatus : fixture.episodeStatus,
					])) as never);
		fixture.episodeStatus.itemCount = 1;
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([
			fixture.episodeRows[0],
		] as never);
		const reporterSeriesCache = [
			{
				id: "series-cache-1",
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: "Example Series",
				year: 2024,
				monitored: true,
				hasFile: true,
				status: "continuing",
				qualityProfileId: 1,
				qualityProfileName: "4K",
				sizeOnDisk: 4_003n,
				arrAddedAt: new Date("2025-01-01T00:00:00.000Z"),
				cachedAt: new Date(),
				data: JSON.stringify({
					remoteIds: { tvdbId: 123, tmdbId: 456 },
					path: fixture.series.path,
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
				}),
				torrentState: null,
				infoHash: null,
			},
		] as never;
		vi.mocked(fixture.deps.prisma.libraryCache.findMany).mockImplementation(((args: {
			cursor?: unknown;
		}) => Promise.resolve(args.cursor ? [] : reporterSeriesCache)) as never);

		const dryRun = await executeCleanupRun(fixture.deps, "user-1");
		expect(dryRun).toMatchObject({
			isDryRun: true,
			itemsEvaluated: 2,
			itemsFlagged: 1,
			previewItemCount: 1,
		});
		expect(dryRun.details).toEqual([
			expect.objectContaining({
				targetScope: "episode",
				arrEpisodeId: 9_001,
				episodeNumber: 1,
				episodeFileId: 3_001,
				action: "delete",
				previewDisposition: "selected",
			}),
		]);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();

		let storedApproval: Record<string, unknown> | undefined;
		(
			fixture.deps.prisma as unknown as {
				$transaction: (
					callback: (tx: typeof fixture.deps.prisma) => Promise<unknown>,
				) => Promise<unknown>;
			}
		).$transaction = vi.fn(async (callback) => await callback(fixture.deps.prisma));
		vi.mocked(fixture.deps.prisma.libraryCleanupApproval.create).mockImplementation((async ({
			data,
		}: {
			data: Record<string, unknown>;
		}) => {
			storedApproval = { id: "approval-1", ...data };
			return storedApproval as never;
		}) as never);
		cleanupConfig.dryRunMode = false;
		const approvalRun = await executeCleanupRun(fixture.deps, "user-1");
		expect(approvalRun).toMatchObject({
			isDryRun: false,
			itemsFlagged: 1,
			itemsRemoved: 0,
			itemsFilesDeleted: 0,
		});
		expect(storedApproval).toMatchObject({
			status: "pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			episodeFileId: 3_001,
			action: "delete",
		});
		if (!storedApproval) throw new Error("Expected queued reporter approval");
		const envelope = parseExecutableSafetyEnvelope(storedApproval.safetySnapshot);
		if (envelope?.plan.kind !== "verified_sonarr_episode") {
			throw new Error("Expected approved exact episode plan");
		}
		const dryRunItem = dryRun.details[0];
		if (!dryRunItem) throw new Error("Expected reporter dry-run item");
		expect(dryRunItem).toMatchObject({
			targetScope: "episode",
			arrEpisodeId: envelope.plan.episode.arrEpisodeId,
			seasonNumber: envelope.plan.episode.seasonNumber,
			episodeNumber: envelope.plan.episode.episodeNumber,
			episodeFileId: envelope.plan.selectedFile.episodeFileId,
			action: storedApproval.action,
		});
		expect(fixture.deps.prisma.libraryCleanupApproval.create).toHaveBeenCalledOnce();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		storedApproval.status = "approved";
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(storedApproval).toMatchObject({
			targetScope: "episode",
			arrEpisodeId: 9_001,
			episodeFileId: 3_001,
			action: "delete",
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
		expect(fixture.bulkDelete).not.toHaveBeenCalledWith([3_002]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.serviceInstance.findMany).toHaveBeenCalledWith({
			where: { userId: "user-1" },
		});
		expect(fixture.deps.prisma.serviceInstance.findMany).toHaveBeenCalledWith({
			where: { userId: "user-1", service: "PLEX", enabled: true },
		});
		expect(fixture.deps.prisma.cacheRefreshStatus.findMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ instanceId: secondPlexInstance.id }),
			}),
		);
		expect(serviceQueryResults).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					instanceIds: expect.arrayContaining([
						fixture.targetInstance.id,
						fixture.plexInstance.id,
						secondPlexInstance.id,
					]),
				}),
				expect.objectContaining({
					services: ["PLEX"],
					instanceIds: expect.arrayContaining([fixture.plexInstance.id, secondPlexInstance.id]),
				}),
			]),
		);
		positiveEpisodeEvidence.clear();
	});

	it("blocks the reporter episode when its provider generation changes during execution", async () => {
		const fixture = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		const episodeTarget = exactEpisodeTarget();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") throw new Error("Expected episode plan");
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan, TEST_PLEX_PROVIDER_EVIDENCE),
		};
		configureApprovalStore(fixture.deps, storedApproval);
		const checker = (
			fixture.deps as CleanupExecutorDeps & {
				providerEvidenceAuthorityChecker: ReturnType<typeof vi.fn>;
			}
		).providerEvidenceAuthorityChecker;
		checker
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new ProviderExecutionAuthorityChangedError());

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(checker).toHaveBeenCalledTimes(3);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks direct episode mutation when its selected A provider evidence is superseded", async () => {
		const fixture = makeSonarrDeps();
		configureRetryStore(fixture.deps);
		const checker = (
			fixture.deps as CleanupExecutorDeps & {
				providerEvidenceAuthorityChecker: ReturnType<typeof vi.fn>;
			}
		).providerEvidenceAuthorityChecker;
		checker
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new ProviderExecutionAuthorityChangedError());
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0, itemsSkipped: 1 });
		expect(checker).toHaveBeenCalledTimes(2);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks retry episode mutation when its saved A provider evidence is superseded", async () => {
		const fixture = makeSonarrDeps();
		const context = createSharedPlexSafetyContext();
		const episodeTarget = exactEpisodeTarget();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") throw new Error("Expected episode plan");
		const storedRetry = {
			...approval(),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan, TEST_PLEX_PROVIDER_EVIDENCE),
		};
		configureApprovalStore(fixture.deps, storedRetry);
		const checker = (
			fixture.deps as CleanupExecutorDeps & {
				providerEvidenceAuthorityChecker: ReturnType<typeof vi.fn>;
			}
		).providerEvidenceAuthorityChecker;
		checker.mockRejectedValue(new ProviderExecutionAuthorityChangedError());

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, reconciled: 0, failed: 1 });
		expect(storedRetry).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("retains an honest partial retry when provider authority changes between ARR mutations", async () => {
		const fixture = makeSonarrDeps();
		setSonarrMutationRules(fixture.deps, [
			{ ...episodeCleanupRule(), targetScope: "series" } as ReturnType<typeof currentSeriesRule>,
		]);
		const storedApproval = approval();
		const envelope = parseExecutableSafetyEnvelope(storedApproval.safetySnapshot);
		if (!envelope) throw new Error("Expected executable approval envelope");
		storedApproval.safetySnapshot = serializeExecutableSafetyPlan(
			envelope.plan,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
		configureApprovalStore(fixture.deps, storedApproval);
		const checker = (
			fixture.deps as CleanupExecutorDeps & {
				providerEvidenceAuthorityChecker: ReturnType<typeof vi.fn>;
			}
		).providerEvidenceAuthorityChecker;
		checker
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new ProviderExecutionAuthorityChangedError());

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "pending" });
		expect(checker).toHaveBeenCalledTimes(3);
		expect(fixture.bulkDelete).toHaveBeenCalledOnce();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(JSON.parse(storedApproval.safetySnapshot).providerEvidence).toEqual(
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
	});

	function approval(
		action: "delete" | "delete_files" | "unmonitor" = "delete",
		episodeFiles: Array<{
			id?: number;
			path?: string | null;
			size?: number;
		}> = [
			{
				id: 3001,
				path: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
				size: 2_001,
			},
			{
				id: 3002,
				path: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
				size: 2_002,
			},
		],
		targetDeleteNotifications: VerifiedSonarrTargetDeleteNotification[] = [
			{
				plexServerUrl: "http://plex.internal:32400",
				onSeriesDelete: false,
				onEpisodeFileDelete: true,
				mapping: null,
			},
		],
	) {
		return {
			id: "approval-1",
			instanceId: "sonarr-4k",
			arrItemId: 201,
			itemType: "series",
			action,
			matchedRuleId: action === "delete" ? "episode-rule" : `episode-rule-${action}`,
			matchedRuleName: "Remove watched episodes",
			title: "Example Series",
			safetySnapshot: serializeExecutableSafetyPlan({
				kind: "verified_sonarr",
				target: {
					serviceFingerprint: createArrServiceFingerprint({
						id: "sonarr-4k",
						service: "SONARR",
						baseUrl: "http://sonarr.internal:8989",
						encryptedApiKey: "encrypted-sonarr-key",
						encryptionIv: "sonarr-iv",
						encryptedHttpAuthCredentials: null,
						httpAuthEncryptionIv: null,
					} as never),
					externalId: 123,
					mediaPath: { value: "/tv-4k/Example Series", windows: false },
				},
				files: {
					seriesPath: { value: "/tv-4k/Example Series", windows: false },
					episodeFiles: episodeFiles.map((file) => ({
						episodeFileId: file.id!,
						fullPath: { value: file.path!, windows: false },
						size: file.size!,
					})),
				},
				peers: [],
				ownership: [],
				targetDeleteNotifications,
			}),
		};
	}

	function seriesUnmonitorApproval(overrides: Record<string, unknown> = {}) {
		return {
			...approval("unmonitor", []),
			safetySnapshot: serializeExecutableSafetyPlan({
				kind: "verified_arr_target",
				target: {
					serviceFingerprint: sonarrServiceFingerprint,
					externalId: 123,
					mediaPath: { value: "/tv-4k/Example Series", windows: false },
				},
			}),
			...overrides,
		};
	}

	function sonarrUnmonitorFlaggedItem() {
		return {
			cacheItem: {
				instanceId: "sonarr-4k",
				arrItemId: 201,
				itemType: "series",
				title: "Example Series",
				year: 2024,
				monitored: true,
				hasFile: true,
				cachedAt: new Date("2026-07-27T12:05:00.000Z"),
				sizeOnDisk: 4_003n,
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: "/tv-4k/Example Series",
					remoteIds: { tvdbId: 123, tmdbId: 456 },
				}),
			},
			match: {
				ruleId: "episode-rule-unmonitor",
				ruleName: "Unmonitor monitored series",
				reason: "Series is monitored",
				action: "unmonitor",
			},
			rating: 8,
		} as never;
	}

	function configureRetryStore(deps: CleanupExecutorDeps) {
		const retries: Array<Record<string, unknown>> = [];
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockImplementation((async ({
			where,
		}: {
			where: { status?: string | { not: string }; lastExecutionError?: string };
		}) => {
			if (where.lastExecutionError === SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE) {
				const status = where.status;
				return retries.filter(
					(retry) =>
						retry.lastExecutionError === where.lastExecutionError &&
						(typeof status === "string" ? retry.status === status : retry.status !== status?.not),
				);
			}
			if (where.status === "retry_pending") {
				return retries.filter((retry) => retry.status === "retry_pending");
			}
			if (where.status === "retry_executing") {
				return retries.filter((retry) => retry.status === "retry_executing");
			}
			return [];
		}) as never);
		vi.mocked(deps.prisma.libraryCleanupApproval.updateMany).mockImplementation((async ({
			where,
			data,
		}: {
			where: { id: string; status: string };
			data: { status: string };
		}) => {
			const retry = retries.find(
				(candidate) => candidate.id === where.id && candidate.status === where.status,
			);
			if (!retry) return { count: 0 };
			Object.assign(retry, data);
			return { count: 1 };
		}) as never);
		vi.mocked(deps.prisma.libraryCleanupApproval.create).mockImplementation((async ({
			data,
		}: {
			data: Record<string, unknown>;
		}) => {
			const existing = retries.find((retry) => retry.id === data.id);
			if (existing) {
				const error = new Error("retry already exists") as Error & { code: string };
				error.code = "P2002";
				throw error;
			}
			const retry = { createdAt: new Date(), ...data };
			retries.push(retry);
			return retry;
		}) as never);
		vi.mocked(deps.prisma.libraryCleanupApproval.update).mockImplementation((async ({
			where,
			data,
		}: {
			where: { id: string };
			data: Record<string, unknown>;
		}) => {
			const retry = retries.find((candidate) => candidate.id === where.id);
			if (retry) Object.assign(retry, data);
			return retry ?? {};
		}) as never);
		return retries;
	}

	function configureApprovalStore(
		deps: CleanupExecutorDeps,
		storedApproval: Record<string, unknown>,
	) {
		storedApproval.status ??= "approved";
		storedApproval.executionToken ??= null;
		(
			deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([
			storedApproval.targetScope === "episode"
				? currentSeriesRule("unrelated-series-rule", "delete", false)
				: currentSeriesRule(
						(storedApproval.matchedRuleId as string | undefined) ?? "episode-rule",
						storedApproval.action as "delete" | "delete_files" | "unmonitor",
					),
		]);
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockImplementation((async ({
			where,
		}: {
			where: { status?: string };
		}) => (storedApproval.status === where.status ? [storedApproval] : [])) as never);
		const updateMany = vi.mocked(deps.prisma.libraryCleanupApproval.updateMany);
		updateMany.mockImplementation((async ({
			where,
			data,
		}: {
			where: {
				id?: string;
				status?: string;
				executionToken?: string;
				lastExecutionError?: { in?: string[]; notIn?: string[] } | null;
				OR?: Array<{ lastExecutionError: { notIn?: string[] } | null }>;
			};
			data: Record<string, unknown>;
		}) => {
			const matchesLastExecutionError = (
				filter: { in?: string[]; notIn?: string[] } | null | undefined,
			) => {
				const current = (storedApproval.lastExecutionError as string | null | undefined) ?? null;
				if (filter === null) return current === null;
				if (!filter) return true;
				if (filter.in && !filter.in.includes(current ?? "")) return false;
				if (filter.notIn && (current === null || filter.notIn.includes(current))) return false;
				return true;
			};
			if (where.id && where.id !== storedApproval.id) return { count: 0 };
			if (where.status && where.status !== storedApproval.status) return { count: 0 };
			if (
				where.executionToken !== undefined &&
				where.executionToken !== storedApproval.executionToken
			) {
				return { count: 0 };
			}
			if (!matchesLastExecutionError(where.lastExecutionError)) return { count: 0 };
			if (
				where.OR &&
				!where.OR.some((condition) => matchesLastExecutionError(condition.lastExecutionError))
			) {
				return { count: 0 };
			}
			Object.assign(storedApproval, data);
			return { count: 1 };
		}) as never);
		return updateMany;
	}

	async function executeApprovedEpisodeWithSeriesRules(
		fixture: ReturnType<typeof makeSonarrDeps>,
		seriesRules: Array<Record<string, unknown>>,
	) {
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [...seriesRules, episodeCleanupRule()],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		return {
			result: await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]),
			storedApproval,
		};
	}

	const RETENTION_TRUTH_TABLE_NOW = new Date("2026-08-10T12:00:00.000Z");
	const DAY_MS = 24 * 60 * 60 * 1000;

	async function withFixedRetentionClock<T>(run: () => Promise<T>): Promise<T> {
		vi.useFakeTimers();
		vi.setSystemTime(RETENTION_TRUTH_TABLE_NOW);
		try {
			return await run();
		} finally {
			vi.useRealTimers();
		}
	}

	function seriesAddedDaysAgo(days: number): string {
		return new Date(Date.now() - days * DAY_MS).toISOString();
	}

	function directEpisodeFlaggedItem(
		fixture: ReturnType<typeof makeSonarrDeps>,
		action: "delete" | "delete_files" = "delete",
	) {
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([currentSeriesRule("unrelated-series-rule", "delete", false)]);
		return {
			cacheItem: {
				id: "series-cache",
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: fixture.series.title,
				year: 2024,
				monitored: true,
				hasFile: true,
				status: "continuing",
				qualityProfileId: 1,
				qualityProfileName: "HD",
				sizeOnDisk: 2_001n,
				arrAddedAt: new Date(),
				cachedAt: new Date(),
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: fixture.series.path,
					remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
				}),
			},
			match: {
				ruleId: action === "delete" ? "episode-rule" : `episode-rule-${action}`,
				ruleName: "Remove watched episodes",
				reason: "Plex watch count 1 > 0",
				action,
			},
			rating: 8.2,
			episodeTarget: {
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 3_001,
				episodeFileConsumerIds: [9_001],
				seriesTitle: fixture.series.title,
				episodeTitle: "Episode 1",
				plexWatchEvidence: [
					{
						plexInstanceId: fixture.plexInstance.id,
						sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
						ratingKey: "episode-1",
						watchCount: 1,
						lastWatchedAt: new Date(),
						watchedByUsers: [],
						refreshedAt: new Date(),
					},
				],
				fileInfoHash: "episode-hash",
				fileTorrentState: "paused",
				respectQuiSeeding: true,
			},
		} as never;
	}

	function directSeriesFlaggedItem(
		fixture: ReturnType<typeof makeSonarrDeps>,
		action: "delete" | "delete_files",
	) {
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([currentSeriesRule(`series-rule-${action}`, action)]);
		return {
			cacheItem: {
				id: "series-cache",
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: fixture.series.title,
				year: 2024,
				monitored: true,
				hasFile: true,
				status: "continuing",
				qualityProfileId: 1,
				qualityProfileName: "HD",
				sizeOnDisk: 4_003n,
				arrAddedAt: new Date(),
				cachedAt: new Date(),
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: fixture.series.path,
					remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
				}),
			},
			match: {
				ruleId: `series-rule-${action}`,
				ruleName: "Remove series",
				reason: "Matched series cleanup rule",
				action,
			},
			rating: 8.2,
			respectQuiSeeding: true,
		} as never;
	}

	function addSecondPlexPolicySource(
		fixture: ReturnType<typeof makeSonarrDeps>,
		options: {
			enabled?: boolean;
			liveWatchCount?: number;
			mediaPath?: string;
			staleCache?: boolean;
			includeNotification?: boolean;
		} = {},
	) {
		const secondPlexInstance = {
			...fixture.plexInstance,
			id: "plex-2",
			label: "Second Plex",
			baseUrl: "http://plex-2.internal:32400",
			encryptedApiKey: "encrypted-2",
			enabled: options.enabled ?? true,
		};
		const secondGetSeriesEpisodeMediaPartsByTvdbId = vi.fn().mockResolvedValue([
			{
				ratingKey: "second-show-123",
				episodes: [
					{
						ratingKey: "second-episode-1",
						parts: [
							{
								file:
									options.mediaPath ?? "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
								size: 2_001,
							},
						],
					},
					{
						ratingKey: "second-episode-2",
						parts: [
							{
								file: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
								size: 2_002,
							},
						],
					},
				],
			},
		]);
		const secondGetEpisodeWatchCount = vi.fn().mockResolvedValue(options.liveWatchCount ?? 10);
		const publishedAt = options.staleCache ? new Date("2020-01-01T00:00:00.000Z") : new Date();
		const secondParentGenerationId = "plex-parent-generation-2";
		const secondParentRows = [
			{
				...fixture.parentRows[0],
				id: "plex-parent-row-2",
				instanceId: secondPlexInstance.id,
				ratingKey: "second-show-123",
				lastWatchedAt: publishedAt,
			},
		];
		const secondEpisodeRows = fixture.episodeRows.map((row, index) => ({
			...row,
			id: `plex-episode-row-2-${index + 1}`,
			instanceId: secondPlexInstance.id,
			ratingKey: `second-episode-${index + 1}`,
			refreshedAt: publishedAt,
			lastWatchedAt: publishedAt,
			sourceFingerprint: plexConnectionFingerprint(secondPlexInstance),
		}));
		const secondTargetRows = secondParentRows.map((row) => ({
			id: `target-${row.id}`,
			instanceId: row.instanceId,
			generationId: secondParentGenerationId,
			sectionId: row.sectionId as string,
			sectionUuid: "shows-uuid",
			mediaType: row.mediaType as "series" | "movie",
			tmdbId: row.tmdbId as number,
			tvdbId: null,
			ratingKey: row.ratingKey,
		}));
		fixture.generationTargetRows.push(...secondTargetRows);
		const secondTargetLedger = createPlexTargetLedgerBinding({
			instanceId: secondPlexInstance.id,
			generationId: secondParentGenerationId,
			connectionGeneration: 1,
			identityGeneration: 1,
			targets: secondTargetRows,
		});
		const secondMainStatus = {
			...fixture.mainStatus,
			instanceId: secondPlexInstance.id,
			lastRefreshedAt: publishedAt,
			lastAttemptAt: publishedAt,
			itemCount: secondParentRows.length,
			generationId: secondParentGenerationId,
			generationMetadata: encodeAuthoritativePlexGenerationMetadata({
				sections: [
					{
						key: "shows",
						title: "Shows",
						type: "show",
						uuid: "shows-uuid",
						refreshing: false,
						scannedAt: 1,
						updatedAt: 1,
					},
				],
				itemCount: secondParentRows.length,
				canonicalizationVersion: 1,
				roots: [{ sectionKey: "shows", domain: "membership", digest: "a".repeat(64) }],
				targetLedger: secondTargetLedger,
				partialReasons: [],
				coverageReceipt: {
					version: 1,
					provider: "plex",
					attemptStartedAt: publishedAt.toISOString(),
					observedAt: publishedAt.toISOString(),
					evidence: "complete",
					units: [
						{
							scopeKey: "section:shows",
							expectedRawCount: secondParentRows.length,
							pagesAttempted: 1,
							pagesCompleted: 1,
							rawObserved: secondParentRows.length,
							sourceBindings: secondParentRows.length,
							canonicalEntities: secondParentRows.length,
							acceptedSkips: [],
							fatalCount: 0,
						},
					],
				},
			}),
		};
		const secondEpisodeStatus = {
			...fixture.episodeStatus,
			instanceId: secondPlexInstance.id,
			lastRefreshedAt: publishedAt,
			lastAttemptAt: publishedAt,
			itemCount: secondEpisodeRows.length,
			generationId: "plex-episode-generation-2",
			generationMetadata: JSON.stringify({
				version: 3,
				parentPlexGenerationId: secondParentGenerationId,
				parentPublicationLevel: "authoritative",
				parentMetadataVersion: 5,
				canonicalizationVersion: 1,
				episodeDigest: "c".repeat(64),
				connectionGeneration: 1,
				identityGeneration: 1,
			}),
		};
		const plexFactory = vi.mocked(fixture.deps.plexClientFactory!);
		const primaryClient = plexFactory(fixture.plexInstance as never);
		plexFactory.mockClear();
		plexFactory.mockImplementation((instance) =>
			instance.id === secondPlexInstance.id
				? {
						getAccounts: vi.fn().mockResolvedValue([{ id: 1, name: "Owner" }]),
						getMovieMediaPartsByTmdbId: vi.fn(),
						getSeriesEpisodeMediaPartsByTvdbId: secondGetSeriesEpisodeMediaPartsByTvdbId,
						getEpisodeWatchCount: secondGetEpisodeWatchCount,
					}
				: primaryClient,
		);
		vi.mocked(fixture.deps.prisma.serviceInstance.findMany).mockImplementation(((args: {
			where: { service: string; enabled?: boolean };
		}) =>
			args.where.service === "PLEX"
				? Promise.resolve(
						[fixture.plexInstance, secondPlexInstance].filter(
							(instance) => args.where.enabled !== true || instance.enabled,
						),
					)
				: args.where.service === "QUI"
					? Promise.resolve([fixture.quiInstance])
					: Promise.resolve([fixture.targetInstance])) as never);
		vi.mocked(fixture.deps.prisma.cacheRefreshStatus.findMany).mockImplementation((({
			where,
		}: {
			where: { instanceId: string; cacheType: string };
		}) => {
			const isSecond = where.instanceId === secondPlexInstance.id;
			if (where.cacheType === "plex") {
				return Promise.resolve([isSecond ? secondMainStatus : fixture.mainStatus]);
			}
			return Promise.resolve([isSecond ? secondEpisodeStatus : fixture.episodeStatus]);
		}) as never);
		vi.mocked(fixture.deps.prisma.plexCache.findMany).mockImplementation((({
			where,
		}: {
			where: { instanceId: string };
		}) =>
			Promise.resolve(
				where.instanceId === secondPlexInstance.id ? secondParentRows : fixture.parentRows,
			)) as never);
		vi.mocked(fixture.deps.prisma.plexCache.count).mockImplementation((({
			where,
		}: {
			where: { instanceId: string };
		}) =>
			Promise.resolve(
				where.instanceId === secondPlexInstance.id
					? secondParentRows.length
					: fixture.parentRows.length,
			)) as never);
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockImplementation((({
			where,
		}: {
			where: { instanceId: string };
		}) =>
			Promise.resolve(
				where.instanceId === secondPlexInstance.id ? secondEpisodeRows : fixture.episodeRows,
			)) as never);
		const secondNotification = {
			...fixture.notification,
			fields: fixture.notification.fields.map((field) =>
				field.name === "host" ? { ...field, value: "plex-2.internal" } : field,
			),
		};
		fixture.targetClient.notification.getAll.mockResolvedValue(
			options.includeNotification === false
				? [fixture.notification]
				: [fixture.notification, secondNotification],
		);
		return {
			secondPlexInstance,
			secondGetEpisodeWatchCount,
			secondGetSeriesEpisodeMediaPartsByTvdbId,
		};
	}

	it("still uses exact-file deletion when no media-server notification applies", async () => {
		const { deps, targetClient, episodeFiles, bulkDelete, deleteSeries } = makeSonarrDeps({
			notificationKind: "none",
		});
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([
			approval("delete", undefined, []),
		] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([]);

		await expect(executeApprovedItems(deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(deleteSeries).toHaveBeenCalledWith(201, {
			deleteFiles: false,
			addImportListExclusion: false,
		});
	});

	it("blocks the Sonarr series delete when an excluding tag appears after file deletion", async () => {
		let applyRace = () => {};
		const fixture = makeSonarrDeps({
			notificationKind: "none",
			afterEpisodeFilesDelete: () => applyRace(),
		});
		applyRace = () => fixture.setLiveSeriesTags([99]);
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([
			{
				...currentSeriesRule(),
				excludeTags: JSON.stringify([99]) as never,
			},
		]);
		vi.mocked(fixture.deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([
			approval("delete", undefined, []) as never,
		]);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(fixture.bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(result).toMatchObject({ removed: 0, failed: 1 });
	});

	it.each(["delete", "delete_files"] as const)(
		"revalidates whole-series %s qUI evidence at the final file-mutation boundary",
		async (action) => {
			const fixture = makeSonarrDeps({ action });
			const seriesTarget = {
				...target,
				action,
				respectQuiSeeding: true,
			};
			const context = createSharedPlexSafetyContext();
			await expect(
				findSharedPlexDeleteBlocks(fixture.deps, "user-1", [seriesTarget], context),
			).resolves.toEqual(new Map());
			const plan = context.plans.get(cleanupDeleteTargetKey(seriesTarget));
			if (plan?.kind !== "verified_sonarr") {
				throw new Error("Expected verified Sonarr series plan");
			}
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				respectQuiSeeding: true,
				rules: [episodeCleanupRule(action)],
			} as never);
			const storedApproval = {
				...approval(action),
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			};
			configureApprovalStore(fixture.deps, storedApproval);
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash: vi
					.fn()
					.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }]),
			} as never);

			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(result.errors[0]).toContain("qUI");
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).not.toHaveBeenCalled();
		},
	);

	it("never credits independently missing Sonarr files after pre-send denial", async () => {
		const action = "delete_files" as const;
		const fixture = makeSonarrDeps({ action });
		configureRetryStore(fixture.deps);
		const currentRule = currentSeriesRule(`series-rule-${action}`, action);
		const config = {
			id: "config-1",
			userId: "user-1",
			enabled: true,
			dryRunMode: false,
			requireApproval: false,
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [currentRule],
		} as never;
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue(config);

		let checks = 0;
		const assertLease = async () => {
			if (++checks === 3) {
				fixture.targetClient.episodeFile.getBySeries.mockResolvedValue([]);
				throw new CleanupRunLeaseLostError();
			}
		};
		await expect(
			executeDirectRemoval(
				fixture.deps,
				config,
				"user-1",
				[directSeriesFlaggedItem(fixture, action)],
				1,
				1,
				Date.now(),
				undefined,
				undefined,
				new Map(),
				assertLease,
			),
		).rejects.toBeInstanceOf(CleanupRunLeaseLostError);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it.each(["delete", "delete_files"] as const)(
		"blocks direct whole-series %s when qUI becomes active after preflight",
		async (action) => {
			const fixture = makeSonarrDeps({ action });
			const intents = configureRetryStore(fixture.deps);
			const getTorrentsByHash = vi
				.fn()
				.mockResolvedValueOnce([{ hash: "episode-hash", state: "pausedUP", instanceId: 7 }])
				.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }]);
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash,
			} as never);
			const currentRule = currentSeriesRule(`series-rule-${action}`, action);
			const config = {
				id: "config-1",
				userId: "user-1",
				enabled: true,
				dryRunMode: false,
				requireApproval: false,
				maxRemovalsPerRun: 10,
				respectQuiSeeding: true,
				rules: [currentRule],
			} as never;
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue(config);

			const result = await executeDirectRemoval(
				fixture.deps,
				config,
				"user-1",
				[directSeriesFlaggedItem(fixture, action)],
				1,
				1,
				Date.now(),
			);

			expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
			expect(result.details).toEqual([
				expect.objectContaining({
					action: "skipped",
					reason: expect.stringContaining("qUI"),
				}),
			]);
			expect(intents).toEqual([
				expect.objectContaining({
					status: "expired",
					lastExecutionError: expect.stringContaining("qUI"),
				}),
			]);
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).not.toHaveBeenCalled();
		},
	);

	it.each(["pending", "rejected", "executing", "approved"])(
		"reserves the sole direct slot for another file after an unresolved unmonitor (%s)",
		async (status) => {
			const fixture = makeSonarrDeps();
			const intents = configureRetryStore(fixture.deps);
			intents.push({
				id: "older",
				configId: "config-1",
				instanceId: "sonarr-4k",
				arrItemId: 201,
				arrEpisodeId: 9002,
				episodeFileId: 3002,
				targetScope: "episode",
				status,
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
			});
			const eligible = directEpisodeFlaggedItem(fixture) as Parameters<
				typeof executeDirectRemoval
			>[3][number];
			const held = {
				...eligible,
				episodeTarget: {
					...eligible.episodeTarget!,
					arrEpisodeId: 9002,
					episodeNumber: 2,
					episodeFileId: 3002,
					episodeFileConsumerIds: [9002],
				},
			};
			const result = await executeDirectRemoval(
				fixture.deps,
				{
					id: "config-1",
					maxRemovalsPerRun: 1,
					respectQuiSeeding: true,
					rules: [episodeCleanupRule()],
				} as never,
				"user-1",
				[held, eligible],
				2,
				2,
				Date.now(),
			);
			expect(result.details).toContainEqual(
				expect.objectContaining({
					arrEpisodeId: 9002,
					action: "skipped",
					reason: expect.stringContaining("cannot safely retry this file"),
				}),
			);
			expect(result.itemsRemoved).toBe(1);
			expect(fixture.setEpisodeMonitored).toHaveBeenCalledExactlyOnceWith([9001], false);
			expect(fixture.bulkDelete).toHaveBeenCalledExactlyOnceWith([3001]);
			expect(intents[0]).toMatchObject({
				status,
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
			});
		},
	);
	it.each(["delete", "delete_files"] as const)(
		"reserves an episode file with an unknown unmonitor before direct %s selection",
		async (action) => {
			const fixture = makeSonarrDeps();
			const intents = configureRetryStore(fixture.deps);
			intents.push({
				id: "unresolved",
				configId: "config-1",
				instanceId: "sonarr-4k",
				arrItemId: 201,
				arrEpisodeId: 9_001,
				episodeFileId: 3_001,
				targetScope: "episode",
				status: "expired",
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
			});
			const result = await executeDirectRemoval(
				fixture.deps,
				{
					id: "config-1",
					maxRemovalsPerRun: 1,
					respectQuiSeeding: true,
					rules: [episodeCleanupRule()],
				} as never,
				"user-1",
				[directEpisodeFlaggedItem(fixture, action)],
				1,
				1,
				Date.now(),
			);
			expect(fixture.deps.prisma.libraryCleanupApproval.findMany).toHaveBeenCalledWith(
				expect.objectContaining({
					where: {
						configId: "config-1",
						config: { userId: "user-1" },
						targetScope: "episode",
						status: { not: "executed" },
						lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
					},
				}),
			);
			expect(fixture.deps.prisma.libraryCleanupApproval.findFirst).not.toHaveBeenCalled();
			expect(result).toMatchObject({
				itemsRemoved: 0,
				itemsFilesDeleted: 0,
				itemsSkipped: 1,
				details: [
					expect.objectContaining({
						reason: expect.stringContaining("cannot safely retry this file"),
					}),
				],
			});
			expect(intents).toHaveLength(1);
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it.each(["appears", "unreadable"] as const)(
		"withholds the new intent when an unknown unmonitor is %s at the final check",
		async (outcome) => {
			const fixture = makeSonarrDeps();
			const intents = configureRetryStore(fixture.deps);
			const lookup = vi.mocked(fixture.deps.prisma.libraryCleanupApproval.findFirst);
			if (outcome === "appears") lookup.mockResolvedValueOnce({ id: "expired-late" } as never);
			else lookup.mockRejectedValueOnce(new Error("read interrupted"));
			const result = await executeDirectRemoval(
				fixture.deps,
				{
					id: "config-1",
					maxRemovalsPerRun: 1,
					respectQuiSeeding: true,
					rules: [episodeCleanupRule()],
				} as never,
				"user-1",
				[directEpisodeFlaggedItem(fixture)],
				1,
				1,
				Date.now(),
			);
			expect(lookup).toHaveBeenCalledWith({
				where: {
					configId: "config-1",
					config: { userId: "user-1" },
					status: { not: "executed" },
					targetScope: "episode",
					lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
					instanceId: "sonarr-4k",
					arrItemId: 201,
					arrEpisodeId: 9_001,
					episodeFileId: 3_001,
				},
				select: { id: true },
			});
			expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0, itemsSkipped: 1 });
			expect(intents).toHaveLength(0);
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it("allows a replacement episode file after an unknown unmonitor on the old file", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		intents.push({
			id: "expired-unknown-old-file",
			configId: "config-1",
			instanceId: "sonarr-4k",
			arrItemId: 201,
			arrEpisodeId: 9_001,
			episodeFileId: 2_999,
			targetScope: "episode",
			status: "expired",
			lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
		});
		const result = await executeDirectRemoval(
			fixture.deps,
			{
				id: "config-1",
				maxRemovalsPerRun: 1,
				respectQuiSeeding: true,
				rules: [episodeCleanupRule()],
			} as never,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
		);
		expect(result).toMatchObject({ itemsRemoved: 1, itemsFilesDeleted: 0, itemsSkipped: 0 });
		expect(intents).toHaveLength(2);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it.each(["delete", "delete_files"] as const)(
		"blocks direct exact-episode %s when qUI becomes active after preflight",
		async (action) => {
			const fixture = makeSonarrDeps({ action });
			const intents = configureRetryStore(fixture.deps);
			const getTorrentsByHash = vi
				.fn()
				.mockResolvedValueOnce([{ hash: "episode-hash", state: "pausedUP", instanceId: 7 }])
				.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }]);
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash,
			} as never);
			const config = {
				id: "config-1",
				maxRemovalsPerRun: 10,
				respectQuiSeeding: true,
				rules: [episodeCleanupRule(action)],
			} as never;

			const result = await executeDirectRemoval(
				fixture.deps,
				config,
				"user-1",
				[directEpisodeFlaggedItem(fixture, action)],
				1,
				1,
				Date.now(),
				undefined,
				undefined,
				new Map(),
				undefined,
				TEST_PLEX_PROVIDER_EVIDENCE,
			);

			expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
			expect(result.details).toEqual([
				expect.objectContaining({
					action: "skipped",
					reason: expect.stringContaining("qUI"),
				}),
			]);
			expect(intents).toEqual([
				expect.objectContaining({
					status: "expired",
					lastExecutionError: expect.stringContaining("qUI"),
				}),
			]);
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it.each(["delete", "delete_files"] as const)(
		"blocks queued exact-episode %s when raw qUI state drifts",
		async (action) => {
			const fixture = makeSonarrDeps({ action });
			const episodeTarget = { ...exactEpisodeTarget(), action };
			const context = createSharedPlexSafetyContext();
			await expect(
				findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context),
			).resolves.toEqual(new Map());
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
				getTorrentsByHash: vi
					.fn()
					.mockResolvedValue([{ hash: "episode-hash", state: "pausedDL", instanceId: 7 }]),
			} as never);
			const storedApproval = {
				...approval(action),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			};
			configureApprovalStore(fixture.deps, storedApproval);

			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(storedApproval).toMatchObject({ status: "expired" });
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it("rejects a provider-dependent approval whose recorded envelope has empty evidence", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			safetySnapshot: serializeExecutableSafetyPlanRaw(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "expired" });
	});

	it("unmonitors and deletes only the approved episode without removing its series", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(fixture.episodeFileCacheDeleteMany).not.toHaveBeenCalled();
	});

	it.each(["approved", "direct"] as const)(
		"checks the %s owner again after storing the episode start and before sending",
		async (mode) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = exactEpisodeTarget();
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			const storedApproval = {
				...approval(),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			} as unknown as Record<string, unknown>;
			const intents = mode === "direct" ? configureRetryStore(fixture.deps) : [storedApproval];
			const update =
				mode === "direct"
					? vi.mocked(fixture.deps.prisma.libraryCleanupApproval.updateMany)
					: configureApprovalStore(fixture.deps, storedApproval);
			const baseUpdate = update.getMockImplementation()!;
			let lost = false;
			update.mockImplementation((async (args: { data: { lastExecutionError?: string } }) => {
				const result = await baseUpdate(args as never);
				if (
					args.data.lastExecutionError === SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE &&
					!lost
				) {
					fixture.replaceClaim();
					lost = true;
				}
				return result;
			}) as never);
			const config = {
				id: "config-1",
				maxRemovalsPerRun: 10,
				respectQuiSeeding: true,
				rules: [episodeCleanupRule()],
			} as never;
			const result =
				mode === "approved"
					? executeApprovedItems(fixture.deps, "user-1", ["approval-1"])
					: executeDirectRemoval(
							fixture.deps,
							config,
							"user-1",
							[directEpisodeFlaggedItem(fixture)],
							1,
							1,
							Date.now(),
							undefined,
							undefined,
							new Map(),
							async () => {
								if (lost) throw new CleanupRunLeaseLostError();
							},
							TEST_PLEX_PROVIDER_EVIDENCE,
						);
			await expect(result).rejects.toBeInstanceOf(CleanupRunLeaseLostError);
			expect(lost).toBe(true);
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(intents).toEqual([
				expect.objectContaining({
					status: mode === "approved" ? "pending" : "retry_pending",
					executionToken: null,
					lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				}),
			]);
		},
	);

	it("does not call Sonarr when the episode unmonitor phase cannot be persisted", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		const update = configureApprovalStore(fixture.deps, storedApproval);
		const baseUpdate = update.getMockImplementation()!;
		update.mockImplementation((async (args: { data: { lastExecutionError?: string } }) => {
			if (args.data.lastExecutionError?.includes("could not be safely attributed")) {
				throw new Error("Database phase write failed");
			}
			return baseUpdate(args as never);
		}) as never);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("Sonarr was not called"),
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("does not delete the episode file when the confirmed phase cannot be persisted", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		const update = configureApprovalStore(fixture.deps, storedApproval);
		const baseUpdate = update.getMockImplementation()!;
		update.mockImplementation((async (args: { data: { lastExecutionError?: string } }) => {
			if (args.data.lastExecutionError === SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE) {
				throw new Error("Database confirmation write failed");
			}
			return baseUpdate(args as never);
		}) as never);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("could not be safely attributed"),
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("does not call Sonarr for direct cleanup when the started phase cannot be persisted", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		const update = vi.mocked(fixture.deps.prisma.libraryCleanupApproval.updateMany);
		const baseUpdate = update.getMockImplementation()!;
		update.mockImplementation((async (args: { data: { lastExecutionError?: string } }) => {
			if (args.data.lastExecutionError?.includes("could not be safely attributed")) {
				throw new Error("Database phase write failed");
			}
			return baseUpdate(args as never);
		}) as never);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({
			status: "completed",
			itemsRemoved: 0,
			itemsFilesDeleted: 0,
			itemsSkipped: 1,
		});
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("Sonarr was not called"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("does not delete a direct episode file when the confirmed phase cannot be persisted", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		const update = vi.mocked(fixture.deps.prisma.libraryCleanupApproval.updateMany);
		const baseUpdate = update.getMockImplementation()!;
		update.mockImplementation((async (args: { data: { lastExecutionError?: string } }) => {
			if (args.data.lastExecutionError === SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE) {
				throw new Error("Database confirmation write failed");
			}
			return baseUpdate(args as never);
		}) as never);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({
			status: "completed",
			itemsRemoved: 0,
			itemsFilesDeleted: 0,
			itemsSkipped: 1,
		});
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("could not be safely attributed"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it.each([
		"scheduled",
		"scheduled-own",
		"scheduled-own-older",
		"scheduled-own-newer",
		"explicit",
		"unreadable",
		"replacement",
		"approved",
		"approved-replacement",
		"approved-unreadable",
		"approved-retry_pending",
		"approved-retry_executing",
		"explicit-pending",
		"explicit-executing",
		"approved-executed",
	] as const)(
		"checks an unresolved sibling before executing a queued episode with the same file (%s)",
		async (mode) => {
			const fixture = makeSonarrDeps();
			const target = exactEpisodeTarget();
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(target));
			if (plan?.kind !== "verified_sonarr_episode")
				throw new Error("Expected verified Sonarr episode plan");
			const approved = mode.startsWith("approved");
			const replacement = mode.endsWith("replacement");
			const own = mode.startsWith("scheduled-own");
			const resolved = mode === "approved-executed";
			const pending = {
				...approval(),
				sizeOnDisk: 2001n,
				status: approved ? "approved" : "retry_pending",
				configId: "config-1",
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				episodeFileId: 3001,
				lastExecutionError: own ? SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE : null,
				reviewedAt: null,
				createdAt: new Date(),
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			};
			const sibling = {
				...pending,
				id: "earlier-unknown",
				status:
					["retry_pending", "retry_executing", "pending", "executing", "executed"].find((status) =>
						mode.endsWith(`-${status}`),
					) ?? "expired",
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				episodeFileId: replacement ? 3_000 : 3_001,
			};
			configureApprovalStore(fixture.deps, pending);
			const store = fixture.deps.prisma.libraryCleanupApproval;
			const lookup = vi.mocked(store.findFirst);
			if (mode.endsWith("unreadable"))
				lookup.mockRejectedValue(new Error("synthetic query failure"));
			else
				lookup.mockImplementation((async ({
					where,
				}: {
					where: { status: string | { not: string }; id?: { not: string }; episodeFileId: number };
				}) => {
					const matches =
						typeof where.status === "string"
							? where.status === sibling.status
							: where.status.not !== sibling.status;
					return matches &&
						where.id?.not !== sibling.id &&
						where.episodeFileId === sibling.episodeFileId
						? { id: sibling.id }
						: null;
				}) as never);
			if (mode === "scheduled" || own) {
				const ordinary = {
					...pending,
					id: "another-retry",
					lastExecutionError: null,
					createdAt: new Date(
						pending.createdAt.getTime() + (mode === "scheduled-own-older" ? 1000 : -1000),
					),
				};
				const both = mode === "scheduled-own-older" || mode === "scheduled-own-newer";
				vi.mocked(store.findMany).mockImplementation((async ({
					where,
				}: {
					where: { status: string; lastExecutionError?: string };
				}) =>
					where.lastExecutionError === SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE
						? own
							? [pending]
							: [sibling]
						: where.status === pending.status
							? both && where.status === "retry_pending"
								? [pending, ordinary]
								: [pending]
							: []) as never);
				const result = await executeDirectRemoval(
					fixture.deps,
					{
						id: "config-1",
						maxRemovalsPerRun: 1,
						respectQuiSeeding: true,
						rules: [episodeCleanupRule()],
					} as never,
					"user-1",
					[],
					0,
					0,
					Date.now(),
				);
				if (own) {
					expect(ordinary.status).toBe("retry_pending");
					expect(pending).toMatchObject({
						status: "expired",
						lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
					});
					expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
					expect(fixture.bulkDelete).not.toHaveBeenCalled();
					return;
				}
				expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0, itemsSkipped: 1 });
				expect(result.details[0]?.reason).toContain("cannot safely retry this file");
				expect(store.updateMany).not.toHaveBeenCalled();
			} else {
				const execute = approved ? executeApprovedItems : executeRetryItems;
				const result = await execute(fixture.deps, "user-1", ["approval-1"]);
				if (!replacement && !resolved) {
					expect(result).toMatchObject({ removed: 0, failed: 1 });
					expect(result.errors).toContainEqual(
						expect.stringContaining(
							mode.endsWith("unreadable") ? "unable to verify" : "cannot safely retry this file",
						),
					);
				}
				expect(lookup).toHaveBeenCalledWith({
					where: {
						configId: "config-1",
						config: { userId: "user-1" },
						status: { not: "executed" },
						id: { not: "approval-1" },
						targetScope: "episode",
						lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
						instanceId: "sonarr-4k",
						arrItemId: 201,
						arrEpisodeId: 9_001,
						episodeFileId: 3_001,
					},
					select: { id: true },
				});
				if (replacement || resolved) {
					expect(result).toMatchObject({ removed: 1, failed: 0 });
					expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
					return;
				}
			}
			expect(pending.status).toBe(approved ? "pending" : "retry_pending");
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);
	it("expires an interrupted started phase without repeating an upstream mutation", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			status: "retry_pending",
			lastExecutionError:
				"Cleanup stopped because an interrupted episode unmonitor could not be safely attributed. No file deletion was attempted; review the episode in Sonarr before trying again.",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "expired",
			lastExecutionError: expect.stringContaining("could not be safely attributed"),
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("resumes a confirmed unmonitor without sending the unmonitor twice", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setLiveEpisodeMonitored(9_001, false);
		const storedApproval = {
			...approval(),
			status: "retry_pending",
			lastExecutionError: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 1, failed: 0 });
		expect(storedApproval).toMatchObject({
			status: "executed",
			lastExecutionError: EPISODE_CACHE_PUBLICATION_WARNING,
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it.each(["retry_pending", "approved"] as const)(
		"expires a started recovery before a transient instance lookup can erase its phase (%s)",
		async (status) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = exactEpisodeTarget();
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			const storedApproval = {
				...approval(),
				status,
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			} as unknown as Record<string, unknown>;
			configureApprovalStore(fixture.deps, storedApproval);
			vi.mocked(fixture.deps.prisma.serviceInstance.findFirst).mockRejectedValue(
				new Error("database offline"),
			);

			const execute = status === "approved" ? executeApprovedItems : executeRetryItems;
			const result = await execute(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(storedApproval).toMatchObject({
				status: "expired",
				lastExecutionError: SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
			});
			expect(fixture.deps.prisma.serviceInstance.findFirst).not.toHaveBeenCalled();
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it("preserves a confirmed recovery across a transient instance lookup failure", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setLiveEpisodeMonitored(9_001, false);
		const storedApproval = {
			...approval(),
			status: "retry_pending",
			lastExecutionError: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);
		vi.mocked(fixture.deps.prisma.serviceInstance.findFirst).mockRejectedValueOnce(
			new Error("database offline"),
		);

		const firstAttempt = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(firstAttempt).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(retry).toMatchObject({ removed: 1, failed: 0 });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it.each([
		SONARR_EPISODE_UNMONITOR_STARTED_RECOVERY_MESSAGE,
		SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
	])("preserves a durable episode phase when claimed approvals cannot be loaded", async (phase) => {
		const fixture = makeSonarrDeps();
		const storedApproval = {
			...approval(),
			status: "retry_pending",
			lastExecutionError: phase,
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);
		vi.mocked(fixture.deps.prisma.libraryCleanupApproval.findMany).mockRejectedValueOnce(
			new Error("database offline"),
		);

		await expect(executeRetryItems(fixture.deps, "user-1", ["approval-1"])).rejects.toThrow(
			"database offline",
		);

		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			executionToken: null,
			lastExecutionError: phase,
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("uses the Sonarr-to-Plex path mapping when revalidating an episode unmonitor", async () => {
		const fixture = makeSonarrDeps({
			mapFrom: "/tv-4k",
			mapTo: "/plex/tv-4k",
			plexSeries: [
				{
					ratingKey: "show-123",
					episodes: [
						{
							ratingKey: "episode-1",
							parts: [
								{
									file: "/plex/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
						{
							ratingKey: "episode-2",
							parts: [
								{
									file: "/plex/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
									size: 2_002,
								},
							],
						},
					],
				},
			],
		});
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule("unmonitor")],
		} as never);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.episodeFileCacheDeleteMany).not.toHaveBeenCalled();
	});

	it("reconciles an episode unmonitor whose successful Sonarr response was lost", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			throw new Error("Sonarr response timed out");
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule("unmonitor")],
		} as never);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("keeps an unconfirmed episode unmonitor retryable until Sonarr can be read back", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const liveEpisodes = await fixture.targetClient.episode.getAll();
		let unmonitorAttempted = false;
		fixture.setEpisodeMonitored.mockImplementation(async () => {
			unmonitorAttempted = true;
			throw new Error("Sonarr response timed out");
		});
		fixture.targetClient.episode.getAll.mockImplementation(async () => {
			if (unmonitorAttempted) throw new Error("Sonarr readback unavailable");
			return liveEpisodes;
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule("unmonitor")],
		} as never);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const firstAttempt = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(firstAttempt).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("could not confirm"),
		});
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		unmonitorAttempted = false;
		fixture.targetClient.episode.getAll.mockResolvedValue(liveEpisodes);
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
		});
		const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(retry).toMatchObject({ removed: 1, failed: 0 });
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("treats an omitted Sonarr monitored readback as an unknown unmonitor outcome", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const liveEpisodes = await fixture.targetClient.episode.getAll();
		fixture.setEpisodeMonitored.mockImplementation(async () => {
			const selected = liveEpisodes.find((episode) => episode.id === 9_001);
			if (selected) delete (selected as Record<string, unknown>).monitored;
			throw new Error("Sonarr response timed out");
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule("unmonitor")],
		} as never);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("could not confirm"),
		});
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("expires an unattributed episode retry even when a Plex mapping later becomes valid", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const liveEpisodes = await fixture.targetClient.episode.getAll();
		let unmonitorAttempted = false;
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			unmonitorAttempted = true;
			throw new Error("Sonarr response timed out");
		});
		fixture.targetClient.episode.getAll.mockImplementation(async () => {
			if (unmonitorAttempted) throw new Error("Sonarr readback unavailable");
			return liveEpisodes;
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const firstAttempt = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(firstAttempt).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "retry_pending" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		fixture.notification.fields.push(
			{ name: "mapFrom", value: "/tv-4k" },
			{ name: "mapTo", value: "/plex/tv-4k" },
		);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: fixture.episodeFiles.map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [
						{
							file: file.path!.replace("/tv-4k", "/plex/tv-4k"),
							size: file.size!,
						},
					],
				})),
			},
		]);
		fixture.targetClient.episode.getAll.mockResolvedValue(liveEpisodes);
		fixture.setEpisodeMonitored.mockResolvedValue(undefined);

		const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(retry).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "expired",
			lastExecutionError: expect.stringContaining("could not be safely attributed"),
		});
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("expires an already-unmonitored episode retry when qUI protection is enabled later", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), respectQuiSeeding: false };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const liveEpisodes = await fixture.targetClient.episode.getAll();
		let unmonitorAttempted = false;
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			unmonitorAttempted = true;
			throw new Error("Sonarr response timed out");
		});
		fixture.targetClient.episode.getAll.mockImplementation(async () => {
			if (unmonitorAttempted) throw new Error("Sonarr readback unavailable");
			return liveEpisodes;
		});
		const currentConfig = {
			id: "config-1",
			respectQuiSeeding: false,
			rules: [episodeCleanupRule()],
		};
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockImplementation(
			(async () => currentConfig) as never,
		);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const firstAttempt = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(firstAttempt).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "retry_pending" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		currentConfig.respectQuiSeeding = true;
		fixture.targetClient.episode.getAll.mockResolvedValue(liveEpisodes);
		fixture.setEpisodeMonitored.mockResolvedValue(undefined);

		const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(retry).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(storedApproval).toMatchObject({
			lastExecutionError: expect.stringContaining("could not be safely attributed"),
		});
		expect(fixture.deps.quiFileHashIndexFactory).not.toHaveBeenCalled();
		expect(fixture.deps.quiClientFactory).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it.each([
		["unmonitor", false],
		["delete", true],
		["delete_files", true],
	] as const)(
		"uses a non-file-delete Plex mapping for episode %s only when no file is removed",
		async (action, shouldBlock) => {
			const fixture = makeSonarrDeps({
				onSeriesDelete: true,
				onEpisodeFileDelete: false,
				mapFrom: "/tv-4k",
				mapTo: "/plex/tv-4k",
				plexSeries: [
					{
						ratingKey: "show-123",
						episodes: [
							{
								ratingKey: "episode-1",
								parts: [
									{
										file: "/plex/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
										size: 2_001,
									},
								],
							},
							{
								ratingKey: "episode-2",
								parts: [
									{
										file: "/plex/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
										size: 2_002,
									},
								],
							},
						],
					},
				],
			});
			const episodeTarget = { ...exactEpisodeTarget(), action };
			const context = createSharedPlexSafetyContext();

			const blocks = await findSharedPlexDeleteBlocks(
				fixture.deps,
				"user-1",
				[episodeTarget],
				context,
			);

			if (shouldBlock) {
				expect(blocks.get(cleanupDeleteTargetKey(episodeTarget))).toContain(
					"watched Plex episode could not be mapped",
				);
				expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).toMatchObject({
					kind: "blocked",
				});
			} else {
				expect(blocks).toEqual(new Map());
				expect(context.plans.get(cleanupDeleteTargetKey(episodeTarget))).toMatchObject({
					kind: "verified_sonarr_episode",
					targetDeleteNotifications: [],
				});
			}
		},
	);

	it.each([
		["deleted", null],
		["disabled", { enabled: false }],
		["action changed", { action: "delete_files" }],
		["threshold raised", { parameters: JSON.stringify({ operator: "greater_than", count: 1 }) }],
		["instance excluded", { instanceFilter: JSON.stringify(["another-sonarr"]) }],
	] as const)(
		"expires an approved episode when its matched rule is %s",
		async (_scenario, override) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = exactEpisodeTarget();
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				respectQuiSeeding: true,
				rules: override ? [{ ...episodeCleanupRule(), ...override }] : [],
			} as never);
			const storedApproval = {
				...approval(),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			};
			configureApprovalStore(fixture.deps, storedApproval);

			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(storedApproval).toMatchObject({ status: "expired" });
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).not.toHaveBeenCalled();
		},
	);

	it("expires an approved episode when cleanup is disabled after approval", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			enabled: false,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("evaluates the current episode rule against the live Plex count", async () => {
		const fixture = makeSonarrDeps({ livePlexWatchCount: 3 });
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule(),
					parameters: JSON.stringify({ operator: "greater_than", count: 2 }),
				},
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(plan.watchProof.watchCount).toBe(1);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("expires an approval when a higher-priority episode rule becomes the current match", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule("unmonitor"),
					id: "higher-priority-unmonitor",
					priority: 0,
				},
				{ ...episodeCleanupRule(), priority: 10 },
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("revalidates rule priority against live counts from every Plex source", async () => {
		const fixture = makeSonarrDeps();
		addSecondPlexPolicySource(fixture);
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule("unmonitor"),
					id: "higher-priority-unmonitor",
					priority: 0,
					parameters: JSON.stringify({ operator: "greater_than", count: 5 }),
				},
				{ ...episodeCleanupRule(), priority: 10 },
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("does not authorize an edited rule from another Plex source with a different file", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		addSecondPlexPolicySource(fixture, {
			mediaPath: "/different-copy/Example.S01E01.2160p.mkv",
			includeNotification: false,
		});
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule(),
					parameters: JSON.stringify({ operator: "greater_than", count: 5 }),
				},
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("allows a mapped Plex source to satisfy an edited rule for the same exact file", async () => {
		const fixture = makeSonarrDeps();
		addSecondPlexPolicySource(fixture);
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule(),
					parameters: JSON.stringify({ operator: "greater_than", count: 5 }),
				},
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("ignores stale policy evidence from a disabled Plex source", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const second = addSecondPlexPolicySource(fixture, {
			enabled: false,
			staleCache: true,
			includeNotification: false,
		});
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(second.secondGetEpisodeWatchCount).not.toHaveBeenCalled();
		expect(second.secondGetSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("fails closed for stale policy evidence from an enabled Plex source without target authority", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const second = addSecondPlexPolicySource(fixture, {
			staleCache: true,
			includeNotification: false,
		});
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 0,
			failed: 1,
			errors: [expect.stringContaining("could not be mapped")],
		});
		expect(storedApproval).toMatchObject({ status: "pending" });
		expect(second.secondGetEpisodeWatchCount).not.toHaveBeenCalled();
		expect(second.secondGetSeriesEpisodeMediaPartsByTvdbId).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks direct cleanup when only a different Plex copy satisfies the edited rule", async () => {
		const fixture = makeSonarrDeps();
		addSecondPlexPolicySource(fixture, {
			mediaPath: "/different-copy/Example.S01E01.2160p.mkv",
			includeNotification: false,
		});
		const currentRule = {
			...episodeCleanupRule(),
			parameters: JSON.stringify({ operator: "greater_than", count: 5 }),
		};
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [currentRule],
		} as never);
		const intents = configureRetryStore(fixture.deps);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "skipped",
				reason: expect.stringContaining("current episode cleanup"),
			}),
		]);
		expect(intents).toEqual([expect.objectContaining({ status: "expired" })]);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it.each([
		[
			"executes after the live count decreases but remains above threshold",
			false,
			false,
			1,
			false,
			true,
		],
		[
			"accepts authoritative recovery when the same predicate remains true",
			true,
			false,
			1,
			false,
			true,
		],
		["blocks execution when the live count falls to the threshold", false, false, 0, false, false],
		["reproves the same positive predicate for a retry", false, true, 1, false, true],
		["blocks execution when the positive generation changes", false, false, 2, true, false],
	] as const)(
		"%s",
		async (_case, recoverToAuthoritative, retry, liveCount, driftGeneration, succeeds) => {
			const fixture = makeSonarrDeps({ livePlexWatchCount: 2 });
			const observedAt = new Date();
			const soleParentTarget = {
				instanceId: "plex-1",
				generationId: "parent-v4",
				showTmdbId: 456,
				sectionId: "shows",
				sectionUuid: "shows-uuid",
				mediaType: "series" as const,
				tvdbId: 123,
				ratingKey: "show-1",
			};
			const positiveEvidence = {
				available: true,
				instanceId: "plex-1",
				connectionGeneration: 1,
				identityGeneration: 1,
				provenance: {
					publicationLevel: "positive-only",
					completeness: "partial",
					parentPlexGenerationId: "parent-v4",
					parentTargetDigest: POSITIVE_PARENT_DIGEST,
					episodeGenerationId: "episode-v3",
					episodeDigest: POSITIVE_EPISODE_DIGEST,
					publishedAt: observedAt.toISOString(),
				},
				rows: [
					{
						showTmdbId: 456,
						seasonNumber: 1,
						episodeNumber: 1,
						ratingKey: "episode-1",
						lowerBound: 2,
						sourceFingerprint: PLEX_SOURCE_FINGERPRINT,
						soleParentTarget,
					},
				],
			};
			positiveEpisodeEvidence.set("plex-1", positiveEvidence);
			const episodeTarget = {
				...exactEpisodeTarget(),
				plexWatchEvidence: [
					{
						...exactEpisodeTarget().plexWatchEvidence[0]!,
						watchCount: 0,
						lowerBound: 2,
						positiveProof: {
							connectionGeneration: 1,
							identityGeneration: 1,
							parentGenerationId: "parent-v4",
							parentPublicationLevel: "positive-only" as const,
							parentTargetDigest: POSITIVE_PARENT_DIGEST,
							soleParentTargetFingerprint: evidenceFingerprint(soleParentTarget),
							episodeGenerationId: "episode-v3",
							episodeDigest: POSITIVE_EPISODE_DIGEST,
							showTmdbId: 456,
							observedLowerBound: 2,
							observedAt,
							operator: "greater_than" as const,
							threshold: 0,
							ruleId: "episode-rule",
							ruleFingerprint: POSITIVE_RULE_FINGERPRINT,
						},
					},
				],
			};
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			const storedApproval = {
				...approval(),
				...(retry
					? {
							status: "retry_pending",
							lastExecutionError: "Interrupted cleanup mutation requires recovery",
						}
					: {}),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlanRaw(
					plan,
					createSanitizedProviderEvidence([], []),
				),
			};
			configureApprovalStore(fixture.deps, storedApproval);
			if (recoverToAuthoritative) positiveEpisodeEvidence.clear();
			if (driftGeneration) {
				exactEpisodeEvidenceUnavailable.value = true;
				positiveEvidence.provenance.episodeGenerationId = "episode-v3-new";
				positiveEvidence.provenance.episodeDigest = "9".repeat(64);
				positiveEvidence.provenance.publishedAt = new Date(
					observedAt.getTime() + 1_000,
				).toISOString();
				positiveEvidence.rows[0]!.lowerBound = 3;
			}
			fixture.getEpisodeWatchCount.mockResolvedValue(liveCount);

			const result = retry
				? await executeRetryItems(fixture.deps, "user-1", ["approval-1"])
				: await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject(
				succeeds ? { removed: 1, failed: 0 } : { removed: 0, failed: 1 },
			);
			if (succeeds) {
				expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
			} else {
				expect(fixture.bulkDelete).not.toHaveBeenCalled();
			}
			positiveEpisodeEvidence.clear();
			exactEpisodeEvidenceUnavailable.value = false;
		},
	);

	it.each(["approved", "retry-recovery"] as const)(
		"blocks %s execution when same-coordinate media belongs to another Plex rating key",
		async (mode) => {
			const fixture = makeSonarrDeps();
			const context = createSharedPlexSafetyContext();
			const episodeTarget = exactEpisodeTarget();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
				{
					ratingKey: "show-hd",
					episodes: [
						{
							ratingKey: "episode-1",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [{ file: "/other-copy/Example.S01E01.mkv", size: 2_001 }],
						},
					],
				},
				{
					ratingKey: "show-4k",
					episodes: [
						{
							ratingKey: "episode-4k-1",
							seasonNumber: 1,
							episodeNumber: 1,
							parts: [
								{
									file: "/tv-4k/Example Series/Season 01/Example.S01E01.2160p.mkv",
									size: 2_001,
								},
							],
						},
					],
				},
			]);
			const storedApproval = {
				...approval(),
				status: mode === "approved" ? "approved" : "retry_pending",
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(plan),
				lastExecutionError:
					mode === "approved" ? null : "Interrupted cleanup mutation requires recovery",
			};
			configureApprovalStore(fixture.deps, storedApproval);

			const result =
				mode === "approved"
					? await executeApprovedItems(fixture.deps, "user-1", ["approval-1"])
					: await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		},
	);

	it("expires an episode retry when its matched rule is disabled", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [{ ...episodeCleanupRule(), enabled: false }],
		} as never);
		const storedRetry = {
			...approval(),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedRetry);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedRetry).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("expires an episode retry when cleanup is disabled before retry", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			enabled: false,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		const storedRetry = {
			...approval(),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedRetry);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("cleanup configuration was disabled");
		expect(storedRetry).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("expires an approved episode when its current rule needs malformed live tags", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [{ ...episodeCleanupRule(), excludeTags: JSON.stringify([123]) }],
		} as never);
		(fixture.series as Record<string, unknown>).tags = ["   "];
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("revalidates the matched rule again between episode unmonitor and file deletion", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const matchingConfig = {
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		};
		const disabledConfig = {
			...matchingConfig,
			rules: [{ ...episodeCleanupRule(), enabled: false }],
		};
		let currentConfig = matchingConfig;
		let interruptAfterUnmonitor = true;
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockImplementation(
			(async () => currentConfig) as never,
		);
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			if (monitored === false && interruptAfterUnmonitor) currentConfig = disabledConfig;
		});
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("accepted the episode unmonitor");
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("accepted the episode unmonitor"),
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();

		const blockedRetry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(blockedRetry).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("accepted the episode unmonitor"),
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledTimes(1);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		interruptAfterUnmonitor = false;
		currentConfig = matchingConfig;
		const completedRetry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(completedRetry).toMatchObject({ removed: 1, failed: 0 });
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("persists and retries a direct episode deletion after its unmonitor step", async () => {
		const fixture = makeSonarrDeps();
		const matchingConfig = {
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		};
		const disabledConfig = {
			...matchingConfig,
			rules: [{ ...episodeCleanupRule(), enabled: false }],
		};
		let currentConfig = matchingConfig;
		let interruptAfterUnmonitor = true;
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockImplementation(
			(async () => currentConfig) as never,
		);
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			if (monitored === false && interruptAfterUnmonitor) currentConfig = disabledConfig;
		});
		const intents = configureRetryStore(fixture.deps);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({
			status: "partial",
			itemsRemoved: 0,
			itemsFilesDeleted: 0,
		});
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "skipped",
				reason: expect.stringContaining("accepted the episode unmonitor"),
			}),
		]);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("accepted the episode unmonitor"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();

		let loseRetryLease = true;
		const assertRetryLease = vi.fn(async () => {
			if (loseRetryLease) throw new CleanupRunLeaseLostError();
		});
		await expect(
			executeDirectRemoval(
				fixture.deps,
				config,
				"user-1",
				[],
				0,
				0,
				Date.now(),
				undefined,
				undefined,
				new Map(),
				assertRetryLease,
			),
		).rejects.toBeInstanceOf(CleanupRunLeaseLostError);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("accepted the episode unmonitor"),
			}),
		]);

		loseRetryLease = false;
		const blockedRetry = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[],
			0,
			0,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			assertRetryLease,
		);

		expect(blockedRetry).toMatchObject({ itemsRemoved: 0 });
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("accepted the episode unmonitor"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledTimes(1);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();

		interruptAfterUnmonitor = false;
		currentConfig = matchingConfig;
		const retryResult = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[],
			0,
			0,
			Date.now(),
		);

		expect(retryResult).toMatchObject({
			status: "partial",
			itemsRemoved: 1,
			itemsFlagged: 0,
		});
		expect(intents).toEqual([expect.objectContaining({ status: "executed" })]);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledTimes(1);
		expect(fixture.bulkDelete).toHaveBeenCalledOnce();
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("refreshes expired Plex proof before completing a partial episode retry", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const stalePlan = {
			...plan,
			watchProof: {
				...plan.watchProof,
				refreshedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
			},
		};
		fixture.setLiveEpisodeMonitored(9_001, false);
		const storedRetry = {
			...approval(),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: SONARR_EPISODE_UNMONITOR_CONFIRMED_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(stalePlan),
		};
		configureApprovalStore(fixture.deps, storedRetry);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 1, failed: 0 });
		expect(storedRetry).toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
	});

	it("aborts queued episode cleanup after persisting an unmonitor interrupted by lease loss", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.updateMany).mockResolvedValue({
				count: 0,
			});
		});
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(
			executeApprovedItems(fixture.deps, "user-1", ["approval-1"]),
		).rejects.toBeInstanceOf(CleanupRunLeaseLostError);

		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			executionToken: null,
			lastExecutionError: expect.stringContaining("its file was not deleted"),
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("aborts direct episode cleanup after persisting an unmonitor interrupted by lease loss", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		let leaseLost = false;
		fixture.setEpisodeMonitored.mockImplementation(async (episodeIds, monitored) => {
			for (const episodeId of episodeIds) {
				fixture.setLiveEpisodeMonitored(episodeId, monitored);
			}
			leaseLost = true;
		});
		const assertRunLease = vi.fn(async () => {
			if (leaseLost) throw new CleanupRunLeaseLostError();
		});
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		await expect(
			executeDirectRemoval(
				fixture.deps,
				config,
				"user-1",
				[directEpisodeFlaggedItem(fixture)],
				1,
				1,
				Date.now(),
				undefined,
				undefined,
				new Map(),
				assertRunLease,
				TEST_PLEX_PROVIDER_EVIDENCE,
			),
		).rejects.toBeInstanceOf(CleanupRunLeaseLostError);

		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				executionToken: null,
				lastExecutionError: expect.stringContaining("its file was not deleted"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks an approved episode when its parent series becomes retained", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-unmonitored-series",
					configId: "config-1",
					name: "Keep unmonitored series",
					enabled: true,
					priority: 0,
					ruleType: "unmonitored",
					parameters: JSON.stringify({}),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findFirst).mockResolvedValue({
			id: "series-cache",
			instanceId: fixture.targetInstance.id,
			arrItemId: fixture.series.id,
			itemType: "series",
			title: fixture.series.title,
			year: 2024,
			monitored: true,
			hasFile: true,
			status: "continuing",
			qualityProfileId: 1,
			qualityProfileName: "HD",
			sizeOnDisk: 4_003n,
			arrAddedAt: new Date(),
			data: JSON.stringify({ ratings: { tmdb: { value: 8.2 } } }),
		} as never);
		fixture.series.monitored = false;
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.deps.prisma.libraryCache.findFirst).not.toHaveBeenCalled();
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks an approved episode when a series cleanup rule begins matching", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule(),
					priority: 10,
				},
				{
					id: "unmonitor-series",
					configId: "config-1",
					name: "Unmonitor series",
					enabled: true,
					priority: 0,
					ruleType: "unmonitored",
					parameters: JSON.stringify({}),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "unmonitor",
					operator: null,
					conditions: null,
					retentionMode: false,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		fixture.series.monitored = false;
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("live Sonarr series state could not be revalidated");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks a provider-backed series cleanup rule whose current live evidence is unknown", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					...episodeCleanupRule(),
					id: "series-plex-watch-count",
					name: "Series Plex watch count",
					priority: 0,
					targetScope: "series",
				},
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("live Sonarr series state could not be revalidated");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("blocks an approved episode when live Sonarr omits retention evidence", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-unmonitored-series",
					configId: "config-1",
					name: "Keep unmonitored series",
					enabled: true,
					priority: 0,
					ruleType: "unmonitored",
					parameters: JSON.stringify({}),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		delete (fixture.series as Record<string, unknown>).monitored;
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks an approved episode when live Sonarr returns malformed exclusion tags", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-unmonitored-series-with-tag-exclusion",
					configId: "config-1",
					name: "Keep unmonitored series except excluded tags",
					enabled: true,
					priority: 0,
					ruleType: "unmonitored",
					parameters: JSON.stringify({}),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: JSON.stringify([123]),
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		(fixture.series as Record<string, unknown>).tags = ["   "];
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("live Sonarr series state could not be revalidated");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("evaluates rating retention against the live Sonarr response", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-high-rated-series",
					configId: "config-1",
					name: "Keep high-rated series",
					enabled: true,
					priority: 0,
					ruleType: "rating",
					parameters: JSON.stringify({ operator: "greater_than", score: 8 }),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		(fixture.series as Record<string, unknown>).ratings = { value: 8.2, votes: 100 };
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("evaluates statistics runtime retention against the live Sonarr response", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-long-series",
					configId: "config-1",
					name: "Keep long series",
					enabled: true,
					priority: 0,
					ruleType: "runtime",
					parameters: JSON.stringify({ operator: "greater_than", minutes: 30 }),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		delete (fixture.series as Record<string, unknown>).runtime;
		(fixture.series as Record<string, unknown>).statistics = {
			episodeFileCount: 2,
			sizeOnDisk: 4_003,
			runtime: 60,
		};
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("allows an approved episode when live FALSE dominates provider UNKNOWN in retention AND", async () => {
		await withFixedRetentionClock(async () => {
			const fixture = makeSonarrDeps();
			(fixture.series as Record<string, unknown>).added = seriesAddedDaysAgo(29);
			const rule = nestedSeriesRule(
				"retain-old-and-plex",
				{
					type: "group",
					operator: "AND",
					children: [
						{
							type: "condition",
							ruleType: "age",
							parameters: { operator: "older_than", days: 30 },
						},
						{
							type: "condition",
							ruleType: "plex_collection",
							parameters: { operator: "includes_any", collections: ["Keep"] },
						},
					],
				},
				{ retentionMode: true },
			);

			const { result, storedApproval } = await executeApprovedEpisodeWithSeriesRules(fixture, [
				rule,
			]);

			expect(result).toMatchObject({ removed: 1, failed: 0 });
			expect(storedApproval).toMatchObject({ status: "executed" });
			expect(fixture.bulkDelete).toHaveBeenCalledWith([3001]);
		});
	});

	it.each([
		[
			"FALSE OR UNKNOWN",
			{
				type: "group",
				operator: "OR",
				children: [
					{
						type: "condition",
						ruleType: "age",
						parameters: { operator: "older_than", days: 30 },
					},
					{
						type: "condition",
						ruleType: "plex_collection",
						parameters: { operator: "includes_any", collections: ["Keep"] },
					},
				],
			},
		],
		[
			"NOT UNKNOWN",
			{
				type: "not",
				child: {
					type: "condition",
					ruleType: "plex_collection",
					parameters: { operator: "includes_any", collections: ["Keep"] },
				},
			},
		],
	])("blocks an approved episode when retention %s remains unknown", async (_name, root) => {
		const fixture = makeSonarrDeps();
		(fixture.series as Record<string, unknown>).added = "2026-07-31T00:00:00.000Z";
		const rule = nestedSeriesRule("retain-unknown", root, { retentionMode: true });

		const { result, storedApproval } = await executeApprovedEpisodeWithSeriesRules(fixture, [rule]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("honors a provable live cleanup OR before episode cleanup", async () => {
		const fixture = makeSonarrDeps();
		(fixture.series as Record<string, unknown>).added = "2020-01-01T00:00:00.000Z";
		const rule = nestedSeriesRule("cleanup-old-or-plex", {
			type: "group",
			operator: "OR",
			children: [
				{
					type: "condition",
					ruleType: "age",
					parameters: { operator: "older_than", days: 30 },
				},
				{
					type: "condition",
					ruleType: "plex_collection",
					parameters: { operator: "includes_any", collections: ["Keep"] },
				},
			],
		});

		const { result, storedApproval } = await executeApprovedEpisodeWithSeriesRules(fixture, [rule]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("live Sonarr series state could not be revalidated");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("allows cleanup AND when live FALSE dominates provider UNKNOWN", async () => {
		await withFixedRetentionClock(async () => {
			const fixture = makeSonarrDeps();
			(fixture.series as Record<string, unknown>).added = seriesAddedDaysAgo(29);
			const rule = nestedSeriesRule("cleanup-old-and-plex", {
				type: "group",
				operator: "AND",
				children: [
					{
						type: "condition",
						ruleType: "age",
						parameters: { operator: "older_than", days: 30 },
					},
					{
						type: "condition",
						ruleType: "plex_collection",
						parameters: { operator: "includes_any", collections: ["Keep"] },
					},
				],
			});

			const { result } = await executeApprovedEpisodeWithSeriesRules(fixture, [rule]);

			expect(result).toMatchObject({ removed: 1, failed: 0 });
			expect(fixture.bulkDelete).toHaveBeenCalledWith([3001]);
		});
	});

	it("keeps live TRUE AND provider UNKNOWN non-actionable", async () => {
		await withFixedRetentionClock(async () => {
			const fixture = makeSonarrDeps();
			(fixture.series as Record<string, unknown>).added = seriesAddedDaysAgo(31);
			const rule = nestedSeriesRule("cleanup-old-and-plex-unknown", {
				type: "group",
				operator: "AND",
				children: [
					{
						type: "condition",
						ruleType: "age",
						parameters: { operator: "older_than", days: 30 },
					},
					{
						type: "condition",
						ruleType: "plex_collection",
						parameters: { operator: "includes_any", collections: ["Keep"] },
					},
				],
			});

			const { result, storedApproval } = await executeApprovedEpisodeWithSeriesRules(fixture, [
				rule,
			]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(result.errors[0]).toContain("live Sonarr series state could not be revalidated");
			expect(storedApproval).toMatchObject({ status: "expired" });
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
		});
	});

	it("restores real timers after fixed retention truth-table tests", () => {
		expect(vi.isFakeTimers()).toBe(false);
	});

	it("applies filters before nested cleanup precedence", async () => {
		const fixture = makeSonarrDeps();
		(fixture.series as Record<string, unknown>).added = "2020-01-01T00:00:00.000Z";
		const rule = nestedSeriesRule(
			"cleanup-radarr-only",
			{
				type: "group",
				operator: "OR",
				children: [
					{
						type: "condition",
						ruleType: "age",
						parameters: { operator: "older_than", days: 30 },
					},
					{
						type: "condition",
						ruleType: "plex_collection",
						parameters: { operator: "includes_any", collections: ["Keep"] },
					},
				],
			},
			{ serviceFilter: ["RADARR"] },
		);

		const { result } = await executeApprovedEpisodeWithSeriesRules(fixture, [rule]);

		expect(result).toMatchObject({ removed: 1, failed: 0 });
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3001]);
	});

	it("blocks an approved episode instead of trusting cached provider retention evidence", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-plex-collection",
					configId: "config-1",
					name: "Keep Plex collection",
					enabled: true,
					priority: 0,
					ruleType: "plex_collection",
					parameters: JSON.stringify({
						operator: "includes_any",
						collections: ["Keep"],
					}),
					serviceFilter: null,
					instanceFilter: null,
					excludeTags: null,
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("parent series is protected");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("ignores provider retention rules that do not apply to the Sonarr target", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				episodeCleanupRule(),
				{
					id: "retain-radarr-plex-collection",
					configId: "config-1",
					name: "Keep Radarr Plex collection",
					enabled: true,
					priority: 0,
					ruleType: "plex_collection",
					parameters: JSON.stringify({
						operator: "includes_any",
						collections: ["Keep"],
					}),
					serviceFilter: JSON.stringify(["RADARR"]),
					instanceFilter: null,
					excludeTags: JSON.stringify([123]),
					excludeTitles: null,
					plexLibraryFilter: null,
					targetScope: "series",
					action: "delete",
					operator: null,
					conditions: null,
					retentionMode: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			],
		} as never);
		delete (fixture.series as Record<string, unknown>).tags;
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks direct episode execution when its parent series becomes retained", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		const retentionRule = {
			id: "retain-unmonitored-series",
			configId: "config-1",
			name: "Keep unmonitored series",
			enabled: true,
			priority: 0,
			ruleType: "unmonitored",
			parameters: JSON.stringify({}),
			serviceFilter: null,
			instanceFilter: null,
			excludeTags: null,
			excludeTitles: null,
			plexLibraryFilter: null,
			targetScope: "series",
			action: "delete",
			operator: null,
			conditions: null,
			retentionMode: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule(), retentionRule],
		} as never);
		vi.mocked(fixture.deps.prisma.libraryCache.findFirst).mockResolvedValue({
			id: "series-cache",
			instanceId: fixture.targetInstance.id,
			arrItemId: fixture.series.id,
			itemType: "series",
			title: fixture.series.title,
			year: 2024,
			monitored: true,
			hasFile: true,
			status: "continuing",
			qualityProfileId: 1,
			qualityProfileName: "HD",
			sizeOnDisk: 4_003n,
			arrAddedAt: new Date(),
			data: JSON.stringify({
				_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
				path: fixture.series.path,
				remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
				ratings: { tmdb: { value: 8.2 } },
			}),
		} as never);
		fixture.series.monitored = false;
		const flaggedItem = directEpisodeFlaggedItem(fixture);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[flaggedItem],
			1,
			1,
			Date.now(),
		);

		expect(result).toMatchObject({ itemsRemoved: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "skipped",
				reason: expect.stringContaining("parent series is protected"),
			}),
		]);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "expired",
				lastExecutionError: expect.stringContaining("parent series is protected"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("revalidates the exact episode file qUI state at the mutation boundary", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.episodeFileCache.findFirst).mockResolvedValue({
			infoHash: "abc123",
			torrentState: "seeding",
		} as never);
		configureApprovalStore(fixture.deps, {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("preserves the live retained size and durable retry when inventory changes after deletion", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const concurrentFile = {
			id: 3_003,
			path: "/tv-4k/Example Series/Season 01/Example.S01E03.2160p.mkv",
			relativePath: "Season 01/Example.S01E03.2160p.mkv",
			size: 2_003,
		};
		fixture.targetClient.episodeFile.getBySeries.mockImplementation(async () =>
			fixture.bulkDelete.mock.calls.length === 0
				? fixture.episodeFiles
				: [fixture.episodeFiles[1]!, concurrentFile],
		);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("retained series inventory changed");
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "retry_pending" });
		expect(result.warnings).toContain(EPISODE_CACHE_PUBLICATION_WARNING);
	});

	it("preserves the live retained size for direct episode cleanup partials", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		const concurrentFile = {
			id: 3_003,
			path: "/tv-4k/Example Series/Season 01/Example.S01E03.2160p.mkv",
			relativePath: "Season 01/Example.S01E03.2160p.mkv",
			size: 2_003,
		};
		fixture.targetClient.episodeFile.getBySeries.mockImplementation(async () =>
			fixture.bulkDelete.mock.calls.length === 0
				? fixture.episodeFiles
				: [fixture.episodeFiles[1]!, concurrentFile],
		);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 1 });
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "files_deleted",
				reason: expect.stringContaining("retained series inventory changed"),
			}),
		]);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("retained series inventory changed"),
			}),
		]);
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
		expect(result.warnings).toContain(EPISODE_CACHE_PUBLICATION_WARNING);
	});

	it("records a confirmed episode deletion when Sonarr loses the response", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const applyDelete = fixture.bulkDelete.getMockImplementation();
		if (!applyDelete) throw new Error("Expected Sonarr delete implementation");
		fixture.bulkDelete.mockImplementation(async (episodeFileIds) => {
			await applyDelete(episodeFileIds);
			throw new Error("response lost");
		});
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("response was lost");
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("response was lost"),
		});
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
		expect(result.warnings).toContain(EPISODE_CACHE_PUBLICATION_WARNING);
	});

	it("keeps an unverifiable direct episode deletion retryable without claiming a deletion", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		fixture.targetClient.episodeFile.getBySeries.mockImplementation(async () => {
			if (fixture.bulkDelete.mock.calls.length > 0) {
				throw new Error("readback unavailable");
			}
			return fixture.episodeFiles;
		});
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "skipped",
				reason: expect.stringContaining("outcome could not be verified"),
			}),
		]);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "retry_pending",
				lastExecutionError: expect.stringContaining("outcome could not be verified"),
			}),
		]);
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
	});

	it("keeps an unverifiable delete_files result action-neutral and retryable", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule("delete_files")],
		} as never);
		const episodeTarget = { ...exactEpisodeTarget(), action: "delete_files" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.targetClient.episodeFile.getBySeries.mockImplementation(async () => {
			if (fixture.bulkDelete.mock.calls.length > 0) {
				throw new Error("readback unavailable");
			}
			return fixture.episodeFiles;
		});
		const storedApproval = {
			...approval("delete_files"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("outcome could not be verified");
		expect(result.errors[0]).not.toContain("unmonitored");
		expect(storedApproval).toMatchObject({
			status: "retry_pending",
			lastExecutionError: expect.stringContaining("selected file may already be deleted"),
		});
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
	});

	it("expires direct episode cleanup when the live count no longer matches its rule", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [
				{
					...episodeCleanupRule(),
					parameters: JSON.stringify({ operator: "greater_than", count: 1 }),
				},
			],
		} as never);
		const config = {
			id: "config-1",
			maxRemovalsPerRun: 10,
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			config,
			"user-1",
			[directEpisodeFlaggedItem(fixture)],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsFilesDeleted: 0 });
		expect(result.details).toEqual([
			expect.objectContaining({
				action: "skipped",
				reason: expect.stringContaining("current episode cleanup and retention rules"),
			}),
		]);
		expect(intents).toEqual([
			expect.objectContaining({
				status: "expired",
				lastExecutionError: expect.stringContaining("current episode cleanup and retention rules"),
			}),
		]);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("enforces a newly enabled qUI policy against an older approval snapshot", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), respectQuiSeeding: false };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
			getTorrentsByHash: vi
				.fn()
				.mockResolvedValue([{ hash: "episode-hash", state: "stalledUP", instanceId: 7 }]),
		} as never);
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "pending" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("does not require live qUI proof while respectQuiSeeding remains false", async () => {
		const fixture = makeSonarrDeps();
		vi.mocked(fixture.deps.quiFileHashIndexFactory!).mockRejectedValue(new Error("offline"));
		const episodeTarget = { ...exactEpisodeTarget(), respectQuiSeeding: false };

		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget]),
		).resolves.toEqual(new Map());
	});

	it.each(["missing", "reset", "partial", "stale", "approved-seven-days-old"] as const)(
		"blocks approved episode deletion when current Plex proof is %s",
		async (mode) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = exactEpisodeTarget();
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			const approvedPlan =
				mode === "approved-seven-days-old"
					? {
							...plan,
							watchProof: {
								...plan.watchProof,
								refreshedAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
							},
						}
					: plan;
			if (mode === "missing") {
				vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue([]);
			} else if (mode === "reset") {
				vi.mocked(fixture.deps.prisma.plexEpisodeCache.findMany).mockResolvedValue(
					fixture.episodeRows.map((row, index) =>
						index === 0 ? { ...row, watchCount: 0, watched: false } : row,
					) as never,
				);
			} else if (mode === "stale") {
				fixture.episodeStatus.lastRefreshedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
			} else if (mode === "partial") {
				fixture.episodeStatus.lastResult = "partial";
				fixture.episodeStatus.lastAttemptResult = "partial";
			}
			const storedApproval = {
				...approval(),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				safetySnapshot: serializeExecutableSafetyPlan(approvedPlan),
			};
			configureApprovalStore(fixture.deps, storedApproval);

			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, failed: 1 });
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).not.toHaveBeenCalled();
			if (mode === "approved-seven-days-old") {
				expect(storedApproval).toMatchObject({
					status: "expired",
					lastExecutionError: expect.stringContaining("evidence expired"),
				});
				expect(result.errors[0]).toContain("evidence expired");
			}
		},
	);

	it("blocks an approved episode after Plex is repointed and freshly recached", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		fixture.plexInstance.encryptedApiKey = "replacement-encrypted-token";
		fixture.plexInstance.updatedAt = new Date(Date.now() - 5 * 60 * 1000);
		vi.mocked(fixture.deps.prisma.plexEpisodeCache.findFirst).mockResolvedValue({
			watchCount: 1,
			refreshedAt: new Date(),
			sourceFingerprint: plexConnectionFingerprint(fixture.plexInstance),
		} as never);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "pending" });
	});

	it("requires the approved monitored state for delete_files episode actions", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), action: "delete_files" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setLiveEpisodeMonitored(9_001, false);
		configureApprovalStore(fixture.deps, {
			...approval("delete_files"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("fails closed when Sonarr omits the selected episode monitored state", async () => {
		const episodes = [
			{
				id: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 3_001,
				monitored: false,
			},
			{
				id: 9_002,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeFileId: 3_002,
				monitored: true,
			},
		];
		const fixture = makeSonarrDeps({ episodes });
		const episodeTarget = { ...exactEpisodeTarget(), action: "delete_files" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		(episodes[0] as unknown as Record<string, unknown>).monitored = undefined;
		configureApprovalStore(fixture.deps, {
			...approval("delete_files"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks an episode file write if the user re-monitors after cleanup unmonitors it", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		fixture.setEpisodeMonitored.mockImplementation(async () => {
			fixture.setLiveEpisodeMonitored(9_001, true);
		});
		configureApprovalStore(fixture.deps, {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it.each([
		["delete", true, true, true],
		["delete", true, false, true],
		["delete", false, false, true],
		["delete", false, true, false],
		["delete_files", true, true, true],
		["delete_files", false, false, true],
		["delete_files", true, false, false],
		["delete_files", false, true, false],
		["unmonitor", true, true, true],
		["unmonitor", true, false, true],
		["unmonitor", false, false, true],
		["unmonitor", false, true, false],
	] as const)(
		"interrupted %s retry compares monitored %s -> %s directionally",
		async (action, approvedMonitored, liveMonitored, allowed) => {
			const fixture = makeSonarrDeps();
			fixture.setLiveEpisodeMonitored(9_001, approvedMonitored);
			const episodeTarget = { ...exactEpisodeTarget(), action };
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			fixture.setLiveEpisodeMonitored(9_001, liveMonitored);
			vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
				id: "config-1",
				respectQuiSeeding: true,
				rules: [episodeCleanupRule(action)],
			} as never);
			configureApprovalStore(fixture.deps, {
				...approval(action),
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			});

			const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result.failed).toBe(allowed ? 0 : 1);
			if (allowed && action !== "unmonitor") {
				expect(fixture.bulkDelete).toHaveBeenCalledWith([3_001]);
			} else if (allowed && liveMonitored) {
				expect(fixture.setEpisodeMonitored).toHaveBeenCalledWith([9_001], false);
			} else if (allowed) {
				expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			} else {
				expect(fixture.bulkDelete).not.toHaveBeenCalled();
			}
		},
	);

	it("does not reconcile an unmonitor retry from file absence while the episode is monitored", async () => {
		const episodes = [
			{
				id: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 3_001,
				monitored: true,
			},
			{
				id: 9_002,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeFileId: 3_002,
				monitored: true,
			},
		];
		const fixture = makeSonarrDeps({ episodes });
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		episodes[0]!.episodeFileId = 0;
		fixture.targetClient.episodeFile.getBySeries.mockResolvedValue([fixture.episodeFiles[1]!]);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).not.toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
	});

	it("reconciles an unmonitor retry only when the exact episode is already unmonitored", async () => {
		const episodes = [
			{
				id: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 0,
				monitored: false,
			},
			{
				id: 9_002,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeFileId: 3_002,
				monitored: true,
			},
		];
		const fixture = makeSonarrDeps({ episodes });
		episodes[0]!.episodeFileId = 3_001;
		episodes[0]!.monitored = true;
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		episodes[0]!.episodeFileId = 0;
		episodes[0]!.monitored = false;
		fixture.targetClient.episodeFile.getBySeries.mockResolvedValue([fixture.episodeFiles[1]!]);
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 0,
			failed: 0,
			errors: [],
		});
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
	});

	it("reconciles an already-unmonitored episode without hiding its retained file", async () => {
		const episodes = [
			{
				id: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 3_001,
				monitored: true,
			},
			{
				id: 9_002,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeFileId: 3_002,
				monitored: true,
			},
		];
		const fixture = makeSonarrDeps({ episodes });
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		episodes[0]!.monitored = false;
		const storedApproval = {
			...approval("unmonitor"),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 0,
			failed: 0,
			errors: [],
		});
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
	});

	it("reconciles a deleted episode despite unrelated retained-file changes", async () => {
		const episodes = [
			{
				id: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeFileId: 3_001,
				monitored: true,
			},
			{
				id: 9_002,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeFileId: 3_002,
				monitored: true,
			},
		];
		const fixture = makeSonarrDeps({ episodes });
		const context = createSharedPlexSafetyContext();
		const episodeTarget = exactEpisodeTarget();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		episodes[0]!.episodeFileId = 0;
		episodes[0]!.monitored = false;
		episodes[1]!.episodeFileId = 3_003;
		fixture.targetClient.episodeFile.getBySeries.mockResolvedValue([
			{
				id: 3_003,
				path: "/tv-4k/Example Series/Season 01/Example.S01E02.replaced.mkv",
				relativePath: "Season 01/Example.S01E02.replaced.mkv",
				size: 2_003,
			},
		]);
		const storedRetry = {
			...approval(),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedRetry);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toEqual({
			removed: 0,
			reconciled: 1,
			failed: 0,
			errors: [],
			warnings: [EPISODE_CACHE_PUBLICATION_WARNING],
		});
		expect(storedRetry).toMatchObject({ status: "executed", executionToken: null });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(result.warnings).toContain(EPISODE_CACHE_PUBLICATION_WARNING);
	});

	it("purges both caches when an episode-unmonitor retry finds its parent series absent", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = { ...exactEpisodeTarget(), action: "unmonitor" as const };
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") {
			throw new Error("Expected verified Sonarr episode plan");
		}
		await fixture.deleteSeries();
		fixture.deleteSeries.mockClear();
		const storedApproval = {
			...approval("unmonitor"),
			status: "retry_pending",
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toEqual({ removed: 0, reconciled: 1, failed: 0, errors: [] });
		expect(storedApproval).toMatchObject({ status: "executed", executionToken: null });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrSeriesId: 201 },
		});
		expect(fixture.deps.prisma.libraryCache.deleteMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
		});
	});

	it.each([
		[
			"episode",
			"unmonitor",
			(fixture: ReturnType<typeof makeSonarrDeps>) =>
				fixture.targetClient.episode.getAll.mockRejectedValue(
					new NotFoundError("Episodes unavailable"),
				),
		],
		[
			"episode-file",
			"delete_files",
			(fixture: ReturnType<typeof makeSonarrDeps>) =>
				fixture.targetClient.episodeFile.getBySeries.mockRejectedValue(
					new NotFoundError("Episode files unavailable"),
				),
		],
	] as const)(
		"does not treat a downstream %s 404 as an absent parent series",
		async (_endpoint, action, rejectDownstreamRead) => {
			const fixture = makeSonarrDeps();
			const episodeTarget = { ...exactEpisodeTarget(), action };
			const context = createSharedPlexSafetyContext();
			await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
			const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
			if (plan?.kind !== "verified_sonarr_episode") {
				throw new Error("Expected verified Sonarr episode plan");
			}
			rejectDownstreamRead(fixture);
			const storedApproval = {
				...approval(action),
				status: "retry_pending",
				targetScope: "episode",
				arrEpisodeId: 9_001,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
				safetySnapshot: serializeExecutableSafetyPlan(plan),
			};
			configureApprovalStore(fixture.deps, storedApproval);

			const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

			expect(result).toMatchObject({ removed: 0, reconciled: 0, failed: 1 });
			expect(storedApproval).not.toMatchObject({ status: "executed" });
			expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
			expect(fixture.deps.prisma.libraryCache.deleteMany).not.toHaveBeenCalled();
		},
	);

	it("deletes only the verified IDs, rechecks empty state, then removes the record without files", async () => {
		const {
			deps,
			targetClient,
			episodeFiles,
			bulkDelete,
			deleteSeries,
			episodeFileCacheDeleteMany,
		} = makeSonarrDeps();
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([]);

		await expect(executeApprovedItems(deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(deleteSeries).toHaveBeenCalledWith(201, {
			deleteFiles: false,
			addImportListExclusion: false,
		});
		expect(episodeFileCacheDeleteMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrSeriesId: 201 },
		});
	});

	it("deletes only the target Sonarr files after revalidating shared Plex ownership", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(peer.peerClient.episodeFile.getBySeries).toHaveBeenCalled();
		expect(fixture.deleteSeries).toHaveBeenCalledWith(201, {
			deleteFiles: false,
			addImportListExclusion: false,
		});
	});

	it("retains the series when peer ownership changes after target file deletion", async () => {
		const fixture = makeSonarrDeps();
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);
		peer.peerClient.episodeFile.getBySeries.mockImplementation(async () => {
			return fixture.bulkDelete.mock.calls.length === 0
				? peer.episodeFiles
				: [{ ...peer.episodeFiles[0]!, size: peer.episodeFiles[0]!.size + 1 }];
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(fixture.bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "pending" });
	});

	it("blocks when the Sonarr file set changes after Plex verification", async () => {
		const { deps, targetClient, episodeFiles, bulkDelete, deleteSeries, approvalUpdate } =
			makeSonarrDeps();
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries.mockResolvedValueOnce(episodeFiles).mockResolvedValueOnce([
			...episodeFiles,
			{
				id: 3003,
				path: "/tv-4k/Example Series/Season 01/Example.S01E03.2160p.mkv",
				size: 2_003,
			},
		]);

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("Sonarr episode files changed");
		expect(bulkDelete).not.toHaveBeenCalled();
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(approvalUpdate).toHaveBeenCalledWith({
			where: expect.objectContaining({ id: "approval-1", status: "executing" }),
			data: expect.objectContaining({ status: "pending" }),
		});
	});

	it("records exact partial progress when Sonarr bulk deletion removes only some files", async () => {
		const {
			deps,
			targetClient,
			episodeFiles,
			bulkDelete,
			deleteSeries,
			episodeFileCacheDeleteMany,
		} = makeSonarrDeps();
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([episodeFiles[1]!]);
		bulkDelete.mockRejectedValueOnce(new Error("bulk delete interrupted"));

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("only part of the verified episode-file set");
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(episodeFileCacheDeleteMany).toHaveBeenCalledWith({
			where: {
				instanceId: "sonarr-4k",
				arrSeriesId: 201,
				arrEpisodeFileId: { in: [3001] },
			},
		});
		expect(deps.prisma.libraryCache.updateMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
			data: { hasFile: true, sizeOnDisk: 2_002 },
		});
		const pendingUpdate = vi
			.mocked(deps.prisma.libraryCleanupApproval.updateMany)
			.mock.calls.slice()
			.reverse()
			.find((call) => call[0].data.status === "pending")?.[0];
		expect(pendingUpdate?.data).not.toHaveProperty("safetySnapshot");
	});

	it("retains the series and deletes only verified IDs for delete_files", async () => {
		const { deps, targetClient, episodeFiles, bulkDelete, deleteSeries } = makeSonarrDeps({
			action: "delete_files",
		});
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([
			approval("delete_files"),
		] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([]);

		await expect(executeApprovedItems(deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(deps.prisma.libraryCache.updateMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
			data: { hasFile: false, sizeOnDisk: 0 },
		});
	});

	it("retains the series when a new file appears after verified files are removed", async () => {
		const {
			deps,
			targetClient,
			episodeFiles,
			bulkDelete,
			deleteSeries,
			episodeFileCacheDeleteMany,
		} = makeSonarrDeps();
		const replacement = {
			id: 3003,
			path: "/tv-4k/Example Series/Season 01/Example.S01E03.2160p.mkv",
			size: undefined,
		};
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([replacement]);

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("another file appeared");
		expect(bulkDelete).toHaveBeenCalledWith([3001, 3002]);
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(episodeFileCacheDeleteMany).toHaveBeenCalledWith({
			where: {
				instanceId: "sonarr-4k",
				arrSeriesId: 201,
				arrEpisodeFileId: { in: [3001, 3002] },
			},
		});
		expect(deps.prisma.libraryCache.updateMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
			data: { hasFile: true, sizeOnDisk: 0 },
		});
	});

	it("keeps the cache conservative when a changed Sonarr file set cannot be read back", async () => {
		const { deps, targetClient, episodeFiles } = makeSonarrDeps();
		const replacement = {
			id: 3003,
			path: "/tv-4k/Example Series/Season 01/Example.S01E03.2160p.mkv",
			size: 2_003,
		};
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([replacement])
			.mockRejectedValueOnce(new Error("Sonarr read unavailable"));

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(deps.prisma.libraryCache.updateMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
			data: { hasFile: true, sizeOnDisk: 0 },
		});
	});

	it("records removed files but keeps the approval pending when series removal fails", async () => {
		const {
			deps,
			targetClient,
			episodeFiles,
			deleteSeries,
			episodeFileCacheDeleteMany,
			approvalUpdate,
		} = makeSonarrDeps();
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([]);
		deleteSeries.mockRejectedValue(new Error("series delete unavailable"));

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("episode files were deleted");
		expect(deleteSeries).toHaveBeenCalledTimes(2);
		expect(episodeFileCacheDeleteMany).toHaveBeenCalledWith({
			where: {
				instanceId: "sonarr-4k",
				arrSeriesId: 201,
				arrEpisodeFileId: { in: [3001, 3002] },
			},
		});
		expect(approvalUpdate).toHaveBeenCalledWith({
			where: expect.objectContaining({ id: "approval-1", status: "executing" }),
			data: expect.objectContaining({
				status: "pending",
				lastExecutionError: expect.stringContaining("episode files were deleted"),
			}),
		});
	});

	it("retries a verified fileless Sonarr approval without deleting files again", async () => {
		const { deps, bulkDelete, deleteSeries } = makeSonarrDeps();
		const storedApproval = approval() as unknown as Record<string, unknown>;
		configureApprovalStore(deps, storedApproval);
		deleteSeries
			.mockRejectedValueOnce(new Error("series delete unavailable"))
			.mockRejectedValueOnce(new Error("series delete unavailable"));

		const firstResult = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(firstResult).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({
			status: "pending",
			safetySnapshot: approval("delete", []).safetySnapshot,
		});

		storedApproval.status = "approved";
		const retryResult = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(retryResult).toEqual({ removed: 1, failed: 0, errors: [] });
		expect(bulkDelete).toHaveBeenCalledOnce();
		expect(deleteSeries).toHaveBeenCalledTimes(3);
		expect(storedApproval).toMatchObject({
			status: "executed",
			lastExecutionError: null,
		});
	});

	it("retries a shared Sonarr series-delete notification after target files were removed", async () => {
		const fixture = makeSonarrDeps({
			onSeriesDelete: true,
			onEpisodeFileDelete: true,
		});
		const peer = addSonarrPeer(fixture);
		peer.peerClient.series.getAll.mockResolvedValue([]);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: fixture.episodeFiles.map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);
		storedApproval.safetySnapshot = serializeExecutableSafetyPlan(
			plan,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
		fixture.deleteSeries
			.mockRejectedValueOnce(new Error("series delete unavailable"))
			.mockRejectedValueOnce(new Error("series delete unavailable"));

		const firstResult = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(firstResult).toMatchObject({ removed: 0, failed: 1 });
		const retryEnvelope = JSON.parse(storedApproval.safetySnapshot as string);
		expect(retryEnvelope.plan).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [] },
			peers: [expect.objectContaining({ instanceId: "sonarr-hd", arrItemId: null })],
			ownership: [expect.objectContaining({ retained: [] })],
		});
		expect(retryEnvelope.providerEvidence).toEqual(TEST_PLEX_PROVIDER_EVIDENCE);

		storedApproval.status = "approved";
		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(fixture.bulkDelete).toHaveBeenCalledOnce();
		expect(fixture.deleteSeries).toHaveBeenCalledTimes(3);
	});

	it("reconciles an interrupted approved Sonarr mutation to the unchanged file remainder", async () => {
		const remainingFile = {
			id: 3002,
			path: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
			relativePath: "Season 01/Example.S01E02.2160p.mkv",
			size: 2_002,
		};
		const { deps, bulkDelete, deleteSeries } = makeSonarrDeps({
			episodeFiles: [remainingFile],
		});
		const storedApproval = approval() as unknown as Record<string, unknown>;
		Object.assign(storedApproval, {
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		});
		const approvalUpdate = configureApprovalStore(deps, storedApproval);

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toEqual({ removed: 1, failed: 0, errors: [] });
		expect(bulkDelete).toHaveBeenCalledOnce();
		expect(bulkDelete).toHaveBeenCalledWith([3002]);
		expect(deleteSeries).toHaveBeenCalledOnce();
		expect(storedApproval).toMatchObject({
			status: "executed",
			safetySnapshot: approval("delete", [remainingFile]).safetySnapshot,
			lastExecutionError: null,
		});
		expect(approvalUpdate.mock.invocationCallOrder[0]).toBeLessThan(
			bulkDelete.mock.invocationCallOrder[0]!,
		);
	});

	it("expires an interrupted Sonarr remainder when its qUI service identity drifts", async () => {
		const fixture = makeSonarrDeps();
		const seriesTarget = { ...target, respectQuiSeeding: true };
		const context = createSharedPlexSafetyContext();
		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [seriesTarget], context),
		).resolves.toEqual(new Map());
		const plan = context.plans.get(cleanupDeleteTargetKey(seriesTarget));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3_001]);
		fixture.bulkDelete.mockClear();
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [
					{
						ratingKey: "episode-2",
						seasonNumber: 1,
						episodeNumber: 2,
						parts: [
							{
								file: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
								size: 2_002,
							},
						],
					},
				],
			},
		]);
		fixture.quiInstance.baseUrl = "http://replacement-qui.internal";
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("file identity changed");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("expires an interrupted Sonarr remainder when its exact raw qUI state drifts", async () => {
		const fixture = makeSonarrDeps();
		const seriesTarget = { ...target, respectQuiSeeding: true };
		const context = createSharedPlexSafetyContext();
		await expect(
			findSharedPlexDeleteBlocks(fixture.deps, "user-1", [seriesTarget], context),
		).resolves.toEqual(new Map());
		const plan = context.plans.get(cleanupDeleteTargetKey(seriesTarget));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3_001]);
		fixture.bulkDelete.mockClear();
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [
					{
						ratingKey: "episode-2",
						seasonNumber: 1,
						episodeNumber: 2,
						parts: [
							{
								file: "/tv-4k/Example Series/Season 01/Example.S01E02.2160p.mkv",
								size: 2_002,
							},
						],
					},
				],
			},
		]);
		vi.mocked(fixture.deps.quiClientFactory!).mockReturnValue({
			getTorrentsByHash: vi
				.fn()
				.mockResolvedValue([{ hash: "episode-hash", state: "pausedDL", instanceId: 7 }]),
		} as never);
		vi.mocked(fixture.deps.prisma.libraryCleanupConfig.findUnique).mockResolvedValue({
			id: "config-1",
			respectQuiSeeding: true,
			rules: [episodeCleanupRule()],
		} as never);
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedApproval);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("file identity changed");
		expect(storedApproval).toMatchObject({ status: "expired" });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("recovers a shared Sonarr crash after files were deleted but before the snapshot changed", async () => {
		const fixture = makeSonarrDeps({
			onSeriesDelete: true,
			onEpisodeFileDelete: true,
		});
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [target], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(target));
		if (plan?.kind !== "verified_sonarr") throw new Error("Expected verified Sonarr plan");
		await fixture.targetClient.episodeFile.bulkDelete([3001, 3002]);
		fixture.bulkDelete.mockClear();
		const storedApproval = {
			...approval(),
			safetySnapshot: serializeExecutableSafetyPlan(plan),
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		} as unknown as Record<string, unknown>;
		storedApproval.safetySnapshot = serializeExecutableSafetyPlan(
			plan,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
		configureApprovalStore(fixture.deps, storedApproval);

		await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).toHaveBeenCalledOnce();
		const recoveryEnvelope = JSON.parse(storedApproval.safetySnapshot as string);
		expect(recoveryEnvelope.plan).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [] },
			ownership: [
				expect.objectContaining({
					retained: [expect.objectContaining({ instanceId: "sonarr-hd" })],
				}),
			],
		});
		expect(recoveryEnvelope.providerEvidence).toEqual(TEST_PLEX_PROVIDER_EVIDENCE);
	});

	it("reconciles an interrupted Sonarr file-delete retry when no episode files remain", async () => {
		const { deps, bulkDelete } = makeSonarrDeps({
			action: "delete_files",
			episodeFiles: [],
		});
		const storedRetry = {
			...approval("delete_files"),
			status: "retry_pending",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		} as unknown as Record<string, unknown>;
		configureApprovalStore(deps, storedRetry);

		const result = await executeRetryItems(deps, "user-1", ["approval-1"]);

		expect(result).toEqual({ removed: 0, reconciled: 1, failed: 0, errors: [] });
		expect(bulkDelete).not.toHaveBeenCalled();
		expect(deps.prisma.libraryCache.updateMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
			data: { hasFile: false, sizeOnDisk: 0 },
		});
		expect(storedRetry).toMatchObject({ status: "executed", executionToken: null });
	});

	it("cleans both caches when an interrupted series unmonitor target is already absent", async () => {
		const fixture = makeSonarrDeps();
		await fixture.deleteSeries();
		fixture.deleteSeries.mockClear();
		const storedRetry = {
			...approval("unmonitor"),
			status: "retry_pending",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		} as unknown as Record<string, unknown>;
		configureApprovalStore(fixture.deps, storedRetry);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toEqual({ removed: 0, reconciled: 1, failed: 0, errors: [] });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrSeriesId: 201 },
		});
		expect(fixture.deps.prisma.libraryCache.deleteMany).toHaveBeenCalledWith({
			where: { instanceId: "sonarr-4k", arrItemId: 201, itemType: "series" },
		});
		expect(storedRetry).toMatchObject({ status: "executed", executionToken: null });
	});

	it("expires a record-only Sonarr retry when the service is repointed", async () => {
		const { deps, targetInstance, bulkDelete, deleteSeries } = makeSonarrDeps();
		const storedApproval = approval() as unknown as Record<string, unknown>;
		configureApprovalStore(deps, storedApproval);
		deleteSeries
			.mockRejectedValueOnce(new Error("series delete unavailable"))
			.mockRejectedValueOnce(new Error("series delete unavailable"));

		await executeApprovedItems(deps, "user-1", ["approval-1"]);
		targetInstance.baseUrl = "http://different-sonarr.internal:8989";

		storedApproval.status = "approved";
		const retryResult = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(retryResult).toMatchObject({ removed: 0, failed: 1 });
		expect(retryResult.errors[0]).toContain("ARR target identity changed");
		expect(bulkDelete).toHaveBeenCalledOnce();
		expect(deleteSeries).toHaveBeenCalledTimes(2);
		expect(storedApproval).toMatchObject({ status: "expired" });
	});

	it("expires an approved Sonarr mutation when the service is repointed after preflight", async () => {
		const { deps, targetInstance, bulkDelete, deleteSeries } = makeSonarrDeps();
		const storedApproval = approval() as unknown as Record<string, unknown>;
		configureApprovalStore(deps, storedApproval);
		const repointedInstance = {
			...targetInstance,
			baseUrl: "http://replacement-sonarr.internal:8989",
			updatedAt: new Date("2026-07-27T13:00:00.000Z"),
		};
		let arrInstanceReads = 0;
		vi.mocked(deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([
							{
								id: "plex-1",
								userId: "user-1",
								service: "PLEX",
								label: "Plex",
								baseUrl: "http://plex.internal:32400",
								enabled: true,
								encryptedApiKey: "encrypted",
								encryptionIv: "iv",
							},
						])
					: Promise.resolve([
							++arrInstanceReads === 1 ? targetInstance : repointedInstance,
						])) as never,
		);

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("ARR target changed during live verification");
		expect(bulkDelete).not.toHaveBeenCalled();
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "expired", executionToken: null });
	});

	it("expires an approved Sonarr mutation when a sibling instance appears after preflight", async () => {
		const { deps, targetInstance, bulkDelete, deleteSeries } = makeSonarrDeps();
		const storedApproval = approval() as unknown as Record<string, unknown>;
		configureApprovalStore(deps, storedApproval);
		const siblingInstance = {
			...targetInstance,
			id: "sonarr-hd",
			label: "HD Sonarr",
			baseUrl: "http://sonarr-hd.internal:8989",
		};
		let arrInstanceReads = 0;
		vi.mocked(deps.prisma.serviceInstance.findMany).mockImplementation(
			(args) =>
				(args?.where?.service === "PLEX"
					? Promise.resolve([
							{
								id: "plex-1",
								userId: "user-1",
								service: "PLEX",
								label: "Plex",
								baseUrl: "http://plex.internal:32400",
								enabled: true,
								encryptedApiKey: "encrypted",
								encryptionIv: "iv",
							},
						])
					: Promise.resolve(
							++arrInstanceReads === 1 ? [targetInstance] : [targetInstance, siblingInstance],
						)) as never,
		);

		const result = await executeApprovedItems(deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain(
			"another configured Sonarr instance may access the same storage",
		);
		expect(bulkDelete).not.toHaveBeenCalled();
		expect(deleteSeries).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "expired", executionToken: null });
	});

	it("blocks the reporter episode when a same-title duplicate library appears", async () => {
		const fixture = makeSonarrDeps();
		const episodeTarget = exactEpisodeTarget();
		const context = createSharedPlexSafetyContext();
		await findSharedPlexDeleteBlocks(fixture.deps, "user-1", [episodeTarget], context);
		const plan = context.plans.get(cleanupDeleteTargetKey(episodeTarget));
		if (plan?.kind !== "verified_sonarr_episode") throw new Error("Expected episode plan");
		const storedApproval = {
			...approval(),
			targetScope: "episode",
			arrEpisodeId: 9_001,
			seasonNumber: 1,
			episodeNumber: 1,
			episodeFileId: 3_001,
			safetySnapshot: serializeExecutableSafetyPlan(plan),
		};
		configureApprovalStore(fixture.deps, storedApproval);
		const sourceEpisodeFile = fixture.episodeFiles[0];
		if (
			!sourceEpisodeFile?.path ||
			!sourceEpisodeFile.relativePath ||
			sourceEpisodeFile.size === undefined
		) {
			throw new Error("Expected source episode file identity");
		}
		addSonarrPeer(fixture, {
			seriesPath: fixture.series.path,
			episodeFiles: [
				{
					id: 4_001,
					path: sourceEpisodeFile.path,
					relativePath: sourceEpisodeFile.relativePath,
					size: sourceEpisodeFile.size,
				},
			],
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain(
			"another configured Sonarr instance may access the same storage",
		);
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
		expect(storedApproval).toMatchObject({ status: "pending", executionToken: null });
	});

	it("durably retries direct shared-Sonarr record deletion after exact file removal", async () => {
		const fixture = makeSonarrDeps({
			onSeriesDelete: true,
			onEpisodeFileDelete: true,
		});
		const peer = addSonarrPeer(fixture);
		fixture.getSeriesEpisodeMediaPartsByTvdbId.mockResolvedValue([
			{
				ratingKey: "show-123",
				episodes: [...fixture.episodeFiles, ...peer.episodeFiles].map((file, index) => ({
					ratingKey: `episode-${index + 1}`,
					parts: [{ file: file.path!, size: file.size! }],
				})),
			},
		]);
		const { deps, episodeFiles, bulkDelete, deleteSeries } = fixture;
		const retries = configureRetryStore(deps);
		deleteSeries
			.mockRejectedValueOnce(new Error("series delete unavailable"))
			.mockRejectedValueOnce(new Error("series delete unavailable"));
		const flaggedItem = {
			cacheItem: {
				instanceId: "sonarr-4k",
				arrItemId: 201,
				itemType: "series",
				title: "Example Series",
				year: 2024,
				hasFile: true,
				cachedAt: new Date("2026-07-27T12:05:00.000Z"),
				sizeOnDisk: 4_003n,
				data: JSON.stringify({
					_arrDashboardSource: {
						serviceFingerprint: sonarrServiceFingerprint,
					},
					path: "/tv-4k/Example Series",
					remoteIds: { tvdbId: 123 },
				}),
			},
			match: {
				ruleId: "rule-1",
				ruleName: "Large series cleanup",
				reason: "Matched size rule",
				action: "delete",
			},
			rating: 8,
		} as never;
		const config = { id: "config-1", maxRemovalsPerRun: 10, rules: [] } as never;
		(
			deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([currentSeriesRule("rule-1", "delete")]);

		const firstResult = await executeDirectRemoval(
			deps,
			config,
			"user-1",
			[flaggedItem],
			1,
			1,
			Date.now(),
			undefined,
			undefined,
			new Map(),
			undefined,
			TEST_PLEX_PROVIDER_EVIDENCE,
		);
		const retryResult = await executeDirectRemoval(deps, config, "user-1", [], 0, 0, Date.now());

		expect(firstResult).toMatchObject({
			status: "partial",
			itemsRemoved: 0,
			itemsFilesDeleted: 1,
		});
		expect(retries).toHaveLength(1);
		expect(retries[0]).toMatchObject({
			status: "executed",
			safetySnapshot: expect.any(String),
		});
		const directRetryEnvelope = JSON.parse(retries[0]!.safetySnapshot as string);
		expect(directRetryEnvelope.plan).toMatchObject({
			kind: "verified_sonarr",
			files: { episodeFiles: [] },
			peers: [expect.objectContaining({ instanceId: "sonarr-hd" })],
			ownership: [
				expect.objectContaining({
					retained: [expect.objectContaining({ instanceId: "sonarr-hd" })],
				}),
			],
		});
		expect(directRetryEnvelope.providerEvidence).toEqual(TEST_PLEX_PROVIDER_EVIDENCE);
		expect(retryResult).toMatchObject({
			status: "completed",
			itemsRemoved: 1,
			itemsFlagged: 0,
		});
		expect(bulkDelete).toHaveBeenCalledOnce();
		expect(bulkDelete).toHaveBeenCalledWith(episodeFiles.map((file) => file.id));
		expect(deleteSeries).toHaveBeenCalledTimes(3);
	});

	it("removes an empty verified series without issuing a bulk file deletion", async () => {
		const { deps, targetClient, bulkDelete, deleteSeries } = makeSonarrDeps({
			episodeFiles: [],
			plexSeries: [],
		});
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([
			approval("delete", []),
		] as never);
		targetClient.episodeFile.getBySeries.mockResolvedValue([]);

		await expect(executeApprovedItems(deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(bulkDelete).not.toHaveBeenCalled();
		expect(deleteSeries).toHaveBeenCalledWith(201, {
			deleteFiles: false,
			addImportListExclusion: false,
		});
	});

	it.each(["delete", "delete_files"] as const)(
		"allows %s for a fileless no-notification series when a sibling Sonarr exists",
		async (action) => {
			const fixture = makeSonarrDeps({
				action,
				notificationKind: "none",
				episodeFiles: [],
			});
			const peer = addSonarrPeer(fixture);
			vi.mocked(fixture.deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([
				approval(action, [], []),
			] as never);

			await expect(executeApprovedItems(fixture.deps, "user-1", ["approval-1"])).resolves.toEqual({
				removed: action === "delete" ? 1 : 0,
				failed: 0,
				errors: [],
			});
			expect(fixture.bulkDelete).not.toHaveBeenCalled();
			expect(fixture.deleteSeries).toHaveBeenCalledTimes(action === "delete" ? 1 : 0);
			expect(peer.peerClient.series.getAll).not.toHaveBeenCalled();
		},
	);

	it("accepts a lost Sonarr record-delete response after a not-found readback", async () => {
		const { deps, targetClient, episodeFiles, deleteSeries, setLiveSeriesExists } =
			makeSonarrDeps();
		vi.mocked(deps.prisma.libraryCleanupApproval.findMany).mockResolvedValue([approval()] as never);
		targetClient.episodeFile.getBySeries
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce(episodeFiles)
			.mockResolvedValueOnce([]);
		deleteSeries.mockImplementationOnce(async () => {
			setLiveSeriesExists(false);
			throw new Error("response lost");
		});

		await expect(executeApprovedItems(deps, "user-1", ["approval-1"])).resolves.toEqual({
			removed: 1,
			failed: 0,
			errors: [],
		});
		expect(deleteSeries).toHaveBeenCalledOnce();
	});

	it("does not complete or publish a nominal Sonarr unmonitor that was not applied", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = seriesUnmonitorApproval();
		configureApprovalStore(fixture.deps, storedApproval);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		fixture.targetClient.series.update.mockResolvedValueOnce({ monitored: true } as never);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).not.toMatchObject({ status: "executed" });
		expect(storedApproval).not.toHaveProperty("executedAt", expect.anything());
		expect(fixture.targetClient.series.update).toHaveBeenCalledOnce();
		expect(fixture.monitoringRow(201).monitored).toBe(true);
		expect(JSON.parse(fixture.monitoringRow(201).data).monitored).toBe(true);
	});

	it("keeps an omitted Sonarr monitoring outcome retryable and reconciles without a second PUT", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = seriesUnmonitorApproval();
		configureApprovalStore(fixture.deps, storedApproval);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		const read = fixture.targetClient.series.getById.getMockImplementation()!;
		let omitted = false;
		fixture.targetClient.series.getById.mockImplementation(async (...args) => {
			const current = await read(...args);
			if (!omitted) return current;
			const { monitored: _monitored, ...rest } = current;
			return rest as never;
		});
		fixture.targetClient.series.update.mockImplementationOnce(async () => {
			fixture.series.monitored = false;
			omitted = true;
			return {} as never;
		});

		const unknown = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);
		expect(unknown).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "retry_pending" });
		expect(storedApproval).not.toHaveProperty("executedAt", expect.anything());
		expect(storedApproval).toHaveProperty(
			"lastExecutionError",
			expect.stringContaining("outcome remains unknown"),
		);
		expect(fixture.monitoringRow(201).monitored).toBe(true);
		expect(JSON.parse(fixture.monitoringRow(201).data).monitored).toBe(true);
		omitted = false;
		const retry = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);
		expect(retry).toMatchObject({ removed: 0, reconciled: 1, failed: 0 });
		expect(storedApproval).toMatchObject({ status: "executed" });
		expect(fixture.targetClient.series.update).toHaveBeenCalledOnce();
		expect(fixture.monitoringRow(201).monitored).toBe(false);
		expect(JSON.parse(fixture.monitoringRow(201).data).monitored).toBe(false);
	});

	it("preserves confirmed queued Sonarr success and its cache publication warning without retrying the PUT", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = seriesUnmonitorApproval();
		configureApprovalStore(fixture.deps, storedApproval);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		fixture.monitoringRow(201).data = "invalid cached JSON";
		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);
		expect(result).toMatchObject({ removed: 1, failed: 0 });
		const warning = result.warnings?.find((message) =>
			message.includes("Library cache could not be verified or updated"),
		);
		expect(warning).toBeTruthy();
		expect(storedApproval).toMatchObject({ status: "executed", lastExecutionError: warning });
		expect(fixture.monitoringRow(201)).toMatchObject({
			monitored: true,
			data: "invalid cached JSON",
		});
		expect(await executeRetryItems(fixture.deps, "user-1", ["approval-1"])).toMatchObject({
			removed: 0,
			reconciled: 0,
			failed: 1,
		});
		expect(fixture.targetClient.series.update).toHaveBeenCalledOnce();
	});

	it("reconciles a queued Sonarr series unmonitor when the successful PUT response is lost", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = seriesUnmonitorApproval();
		configureApprovalStore(fixture.deps, storedApproval);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		fixture.targetClient.series.update.mockImplementationOnce(async () => {
			fixture.series.monitored = false;
			throw new Error("response lost");
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ failed: 0 });
		expect(fixture.targetClient.series.update).toHaveBeenCalledOnce();
		expect(fixture.monitoringRow(201).monitored).toBe(false);
		expect(JSON.parse(fixture.monitoringRow(201).data).monitored).toBe(false);
		expect(storedApproval).toMatchObject({ status: "executed", executionToken: null });
	});

	it("reconciles a direct Sonarr series unmonitor intent when the successful PUT response is lost", async () => {
		const fixture = makeSonarrDeps();
		const intents = configureRetryStore(fixture.deps);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		fixture.targetClient.series.update.mockImplementationOnce(async () => {
			fixture.series.monitored = false;
			throw new Error("response lost");
		});

		const result = await executeDirectRemoval(
			fixture.deps,
			{ id: "config-1", maxRemovalsPerRun: 10, rules: [] } as never,
			"user-1",
			[sonarrUnmonitorFlaggedItem()],
			1,
			1,
			Date.now(),
		);

		expect(result).toMatchObject({ itemsUnmonitored: 1, itemsSkipped: 0 });
		expect(intents[0]).toMatchObject({ action: "unmonitor", status: "executed" });
		expect(fixture.targetClient.series.update).toHaveBeenCalledOnce();
	});

	it("reconciles an interrupted Sonarr series unmonitor only for the unchanged verified target", async () => {
		const fixture = makeSonarrDeps();
		fixture.series.monitored = false;
		const storedRetry = seriesUnmonitorApproval({
			status: "retry_pending",
			lastExecutionError: INTERRUPTED_CLEANUP_RECOVERY_MESSAGE,
		});
		configureApprovalStore(fixture.deps, storedRetry);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);

		const result = await executeRetryItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toEqual({ removed: 0, reconciled: 1, failed: 0, errors: [] });
		expect(fixture.targetClient.series.update).not.toHaveBeenCalled();
		expect(fixture.monitoringRow(201).monitored).toBe(false);
		expect(JSON.parse(fixture.monitoringRow(201).data).monitored).toBe(false);
		expect(fixture.deps.prisma.episodeFileCache.deleteMany).not.toHaveBeenCalled();
		expect(fixture.deps.prisma.libraryCache.deleteMany).not.toHaveBeenCalled();
		expect(storedRetry).toMatchObject({ status: "executed", executionToken: null });
	});

	it("does not reconcile a lost Sonarr unmonitor response against a replacement series", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = seriesUnmonitorApproval();
		configureApprovalStore(fixture.deps, storedApproval);
		setSonarrMutationRules(fixture.deps, [monitoredSeriesUnmonitorRule()]);
		fixture.targetClient.series.update.mockImplementationOnce(async () => {
			fixture.series.monitored = false;
			fixture.series.tvdbId = 999;
			fixture.series.path = "/tv-4k/Replacement Series";
			throw new Error("response lost");
		});

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(result.errors[0]).toContain("ARR target changed");
		expect(fixture.deps.prisma.libraryCache.updateMany).not.toHaveBeenCalled();
	});

	it("expires a queued Sonarr series mutation when current retention wins", async () => {
		const fixture = makeSonarrDeps();
		const storedApproval = approval();
		configureApprovalStore(fixture.deps, storedApproval);
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([
			{
				...currentSeriesRule("retain-rule", "delete"),
				priority: 0,
				retentionMode: true,
			},
			currentSeriesRule("episode-rule", "delete"),
		]);

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired", executionToken: null });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("blocks a direct Sonarr series mutation when a higher-priority action becomes current", async () => {
		const fixture = makeSonarrDeps();
		configureRetryStore(fixture.deps);
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([
			{ ...currentSeriesRule("higher-priority", "unmonitor"), priority: 0 },
			{ ...currentSeriesRule("episode-rule", "delete"), priority: 10 },
		]);
		const flaggedItem = {
			cacheItem: {
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: fixture.series.title,
				year: 2024,
				monitored: true,
				hasFile: true,
				cachedAt: new Date("2026-07-27T12:05:00.000Z"),
				sizeOnDisk: 4_003n,
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: fixture.series.path,
					remoteIds: {
						tvdbId: fixture.series.tvdbId,
						tmdbId: fixture.series.tmdbId,
					},
				}),
			},
			match: {
				ruleId: "episode-rule",
				ruleName: "Delete old series",
				reason: "Matched cleanup policy",
				action: "delete",
			},
			rating: 8,
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			{ id: "config-1", maxRemovalsPerRun: 10, rules: [] } as never,
			"user-1",
			[flaggedItem],
			1,
			1,
			Date.now(),
		);

		expect(result).toMatchObject({ itemsRemoved: 0, itemsSkipped: 1 });
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("expires queued Sonarr authority when a monitored series is now unmonitored", async () => {
		const fixture = makeSonarrDeps();
		const rule = {
			...currentSeriesRule("episode-rule-unmonitor", "unmonitor"),
			name: "Currently monitored",
			ruleType: "monitored",
			parameters: "{}",
		};
		const storedApproval = approval("unmonitor", []);
		configureApprovalStore(fixture.deps, storedApproval);
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([rule]);
		fixture.series.monitored = false;

		const result = await executeApprovedItems(fixture.deps, "user-1", ["approval-1"]);

		expect(result).toMatchObject({ removed: 0, failed: 1 });
		expect(storedApproval).toMatchObject({ status: "expired", executionToken: null });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});

	it("expires missing Sonarr monitoring evidence before a direct write", async () => {
		const fixture = makeSonarrDeps();
		const retries = configureRetryStore(fixture.deps);
		const rule = {
			...currentSeriesRule("episode-rule-unmonitor", "unmonitor"),
			name: "Currently monitored",
			ruleType: "monitored",
			parameters: "{}",
		};
		(
			fixture.deps as CleanupExecutorDeps & {
				__setTestMutationRules?: (rules: ReturnType<typeof currentSeriesRule>[]) => void;
			}
		).__setTestMutationRules?.([rule]);
		const { monitored: _omitted, ...seriesWithoutMonitoring } = fixture.series;
		fixture.targetClient.series.getById.mockResolvedValue(seriesWithoutMonitoring as never);
		const flaggedItem = {
			cacheItem: {
				instanceId: fixture.targetInstance.id,
				arrItemId: fixture.series.id,
				itemType: "series",
				title: fixture.series.title,
				year: 2024,
				monitored: true,
				hasFile: true,
				cachedAt: new Date("2026-07-27T12:05:00.000Z"),
				sizeOnDisk: 4_003n,
				data: JSON.stringify({
					_arrDashboardSource: { serviceFingerprint: sonarrServiceFingerprint },
					path: fixture.series.path,
					remoteIds: { tvdbId: fixture.series.tvdbId, tmdbId: fixture.series.tmdbId },
				}),
			},
			match: {
				ruleId: rule.id,
				ruleName: rule.name,
				reason: "Item is monitored",
				action: "unmonitor",
			},
			rating: 8,
		} as never;

		const result = await executeDirectRemoval(
			fixture.deps,
			{ id: "config-1", maxRemovalsPerRun: 10, rules: [rule] } as never,
			"user-1",
			[flaggedItem],
			1,
			1,
			Date.now(),
		);

		expect(result).toMatchObject({ itemsUnmonitored: 0, itemsSkipped: 1 });
		expect(retries[0]).toMatchObject({ status: "expired" });
		expect(fixture.setEpisodeMonitored).not.toHaveBeenCalled();
		expect(fixture.bulkDelete).not.toHaveBeenCalled();
		expect(fixture.deleteSeries).not.toHaveBeenCalled();
	});
});
