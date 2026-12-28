import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fingerprintJellyfinEpisodeParentDependency } from "../../jellyfin/jellyfin-episode-parent-dependency.js";
import { readOwnedJellyfinObservation } from "../../jellyfin/jellyfin-evidence-repository.js";
import type { JellyfinLibraryGenerationMetadataV1 } from "../../jellyfin/jellyfin-generation-metadata.js";
import {
	encodeJellyfinEpisodeGenerationMetadata,
	encodeJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinEpisodeRows,
	fingerprintJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryRows,
} from "../../jellyfin/jellyfin-generation-metadata.js";
import {
	providerIdentityAuthorityFingerprint,
	providerInstanceAuthorityFingerprint,
} from "../../services/service-identity.js";
import { loadExactProviderCacheRows } from "../provider-cache-evidence.js";
import {
	assertCurrentProviderEvidenceAuthority,
	captureCurrentProviderScanAuthority,
	createSanitizedProviderEvidence,
	parseProviderScanAuthority,
	serializeProviderScanAuthority,
} from "../shared-plex-safety.js";
import type { CleanupExecutorDeps } from "../types.js";

const authorityCalls = vi.hoisted(() => ({
	livePolicy: vi.fn(),
	persistedPolicy: vi.fn(),
	liveEpisodes: vi.fn(),
	persistedEpisodes: vi.fn(),
}));

vi.mock("../../plex/plex-authority-service.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../plex/plex-authority-service.js")>();
	const repository = await import("../../plex/plex-evidence-repository.js");
	return {
		...actual,
		PlexAuthorityService: class {
			private readonly prisma: {
				serviceInstance: { findMany: (input: unknown) => Promise<Array<Record<string, unknown>>> };
			};

			constructor(input: {
				prisma: {
					serviceInstance: {
						findMany: (input: unknown) => Promise<Array<Record<string, unknown>>>;
					};
				};
			}) {
				this.prisma = input.prisma;
			}

			private async instance(input: { userId: string; instanceId: string }) {
				const instances = await this.prisma.serviceInstance.findMany({
					where: { userId: input.userId, service: "PLEX", enabled: true },
				});
				return instances.find((instance) => instance.id === input.instanceId);
			}

			private repositoryWithInstance(instance: Record<string, unknown> | undefined) {
				return {
					...this.prisma,
					serviceInstance: {
						...this.prisma.serviceInstance,
						findFirst: vi.fn().mockResolvedValue(instance ?? null),
					},
				} as never;
			}

			async scanInstanceExactPolicy(input: { userId: string; instanceId: string }) {
				authorityCalls.livePolicy();
				const instance = await this.instance(input);
				return repository.scanInstancePolicyEvidence(this.repositoryWithInstance(instance), input);
			}

			async scanInstanceExactPolicyPersisted(input: { userId: string; instanceId: string }) {
				authorityCalls.persistedPolicy();
				const instance = await this.instance(input);
				return repository.scanInstancePolicyEvidence(this.repositoryWithInstance(instance), input);
			}

			async readInstanceEpisodes(input: { userId: string; instanceId: string }) {
				authorityCalls.liveEpisodes();
				const instance = await this.instance(input);
				return repository.loadInstanceEpisodeEvidence(
					this.prisma as never,
					{
						...input,
						instance: instance as never,
					} as never,
				);
			}

			async readInstanceEpisodesPersisted(input: { userId: string; instanceId: string }) {
				authorityCalls.persistedEpisodes();
				const instance = await this.instance(input);
				return repository.loadInstanceEpisodeEvidence(
					this.prisma as never,
					{
						...input,
						instance: instance as never,
					} as never,
				);
			}

			async readInstanceSelectedEpisodes(input: { userId: string; instanceId: string }) {
				const instance = await this.instance(input);
				return repository.loadInstanceSelectedEpisodeEvidence(
					this.prisma as never,
					{
						...input,
						instance: instance as never,
					} as never,
				);
			}

			async readPositiveEpisodeEvidence(input: { instanceId: string }) {
				return {
					available: false as const,
					instanceId: input.instanceId,
					evidence: { reasonCode: "positive_episode_unavailable" },
				};
			}
		},
	};
});

function plexV5Metadata(itemCount = 1, observedAt = new Date()) {
	return JSON.stringify({
		version: 5,
		publicationLevel: "authoritative",
		completeness: "complete",
		itemCount,
		canonicalizationVersion: 1,
		sections: [
			{
				key: "1",
				uuid: "movies-uuid",
				title: "Movies",
				type: "movie",
				refreshing: false,
				scannedAt: 1_777_000_000,
				updatedAt: 1_777_000_100,
			},
		],
		roots: [{ sectionKey: "1", domain: "membership", digest: "a".repeat(64) }],
		targetLedgerVersion: 1,
		targetCount: itemCount,
		targetDigest: "c".repeat(64),
		partialReasons: [],
		coverageReceipt: {
			version: 1,
			provider: "plex",
			attemptStartedAt: new Date(observedAt.getTime() - 1_000).toISOString(),
			observedAt: observedAt.toISOString(),
			evidence: "complete",
			units: [
				{
					scopeKey: "section:1",
					expectedRawCount: itemCount,
					pagesAttempted: 1,
					pagesCompleted: 1,
					rawObserved: itemCount,
					sourceBindings: itemCount,
					canonicalEntities: itemCount,
					acceptedSkips: [],
					fatalCount: 0,
				},
			],
		},
	});
}

function plexEpisodeV3Metadata(parentGenerationId: string) {
	return JSON.stringify({
		version: 3,
		parentPlexGenerationId: parentGenerationId,
		parentPublicationLevel: "authoritative",
		parentMetadataVersion: 5,
		canonicalizationVersion: 1,
		episodeDigest: "b".repeat(64),
		connectionGeneration: 3,
		identityGeneration: 7,
	});
}

function fingerprint(value: unknown): string {
	const canonicalize = (input: unknown): unknown => {
		if (input instanceof Date) return input.toISOString();
		if (Array.isArray(input)) return input.map(canonicalize);
		if (typeof input === "object" && input !== null) {
			return Object.fromEntries(
				Object.entries(input as Record<string, unknown>)
					.sort(([left], [right]) => left.localeCompare(right))
					.map(([key, entry]) => [key, canonicalize(entry)]),
			);
		}
		return input;
	};
	return createHash("sha256")
		.update(JSON.stringify(canonicalize(value)))
		.digest("hex");
}

function fixture(
	statusOverrides: Record<string, unknown> = {},
	instanceOverrides: Record<string, unknown> = {},
) {
	const now = new Date();
	const instance = {
		id: "plex-1",
		userId: "user-1",
		service: "PLEX",
		name: "Private label",
		label: "Private label",
		baseUrl: "http://private.invalid",
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		enabled: true,
		expectedIdentity: "plex-machine-a",
		identityKind: "PLEX_MACHINE_IDENTIFIER",
		identityStatus: "VERIFIED",
		identityVerifiedAt: new Date(now.getTime() - 5_000),
		connectionGeneration: 3,
		identityGeneration: 7,
		createdAt: new Date(now.getTime() - 20_000),
		updatedAt: new Date(now.getTime() - 10_000),
		...instanceOverrides,
	};
	let instances = [instance];
	const status = {
		instanceId: instance.id,
		cacheType: "plex",
		lastRefreshedAt: now,
		lastResult: "success",
		lastErrorMessage: null,
		lastAttemptAt: now,
		lastAttemptResult: "success",
		lastAttemptErrorMessage: null as string | null,
		itemCount: 1,
		connectionGeneration: 3,
		identityGeneration: 7,
		generationId: "generation-a",
		...statusOverrides,
		generationMetadata:
			statusOverrides.generationMetadata ??
			plexV5Metadata(
				1,
				statusOverrides.lastRefreshedAt instanceof Date ? statusOverrides.lastRefreshedAt : now,
			),
	};
	let rows = [
		{
			id: "plex-row-1",
			instanceId: instance.id,
			tmdbId: 42,
			mediaType: "movie",
			sectionId: "1",
			sectionTitle: "Movies",
			lastWatchedAt: now,
			watchCount: 2,
			watchedByUsers: "[]",
			onDeck: false,
			userRating: null,
			collections: "[]",
			labels: "[]",
			addedAt: null,
			connectionGeneration: 3,
			identityGeneration: 7,
		},
	];
	const statusFingerprint = fingerprint({
		instance: {
			id: instance.id,
			expectedIdentity: instance.expectedIdentity,
			identityKind: instance.identityKind,
			identityVerifiedAt: instance.identityVerifiedAt,
			connectionGeneration: instance.connectionGeneration,
			identityGeneration: instance.identityGeneration,
			updatedAt: instance.updatedAt,
		},
		status: {
			instanceId: status.instanceId,
			lastRefreshedAt: status.lastRefreshedAt,
			lastResult: status.lastResult,
			lastErrorMessage: status.lastErrorMessage,
			lastAttemptResult: status.lastAttemptResult,
			lastAttemptErrorMessage: status.lastAttemptErrorMessage,
			itemCount: status.itemCount,
			connectionGeneration: status.connectionGeneration,
			identityGeneration: status.identityGeneration,
			generationId: status.generationId,
			generationMetadata: status.generationMetadata,
		},
	});
	const evidence = createSanitizedProviderEvidence(
		["plex"],
		[
			{
				service: "PLEX",
				identityKind: instance.identityKind,
				identityFingerprint: fingerprint({
					service: instance.service,
					identityKind: instance.identityKind,
					expectedIdentity: instance.expectedIdentity,
				}),
				connectionGeneration: 3,
				identityGeneration: 7,
				cacheType: "plex",
				completedAt: status.lastRefreshedAt.toISOString(),
				itemCount: 1,
				verifiedAt: instance.identityVerifiedAt.toISOString(),
				statusFingerprint,
				rowFingerprint: fingerprint(rows),
				generationId: status.generationId,
				targetLedgerVersion: 1,
				targetCount: status.itemCount,
				targetDigest: "c".repeat(64),
			},
		],
	);
	const tx = {
		$queryRawUnsafe: vi.fn().mockResolvedValue([{ id: instance.id }]),
		serviceInstance: { findMany: vi.fn(async () => instances) },
		cacheRefreshStatus: { findMany: vi.fn(async () => [status]) },
		plexCache: { findMany: vi.fn(async () => rows) },
	};
	const identityReader = vi.fn(async () => ({
		service: "PLEX",
		identityKind: "plex-machine-identifier",
		rawIdentity: instance.expectedIdentity,
		confirmationDigest: "safe",
		fingerprint: "safe",
	}));
	const deps = {
		prisma: {
			serviceInstance: tx.serviceInstance,
			cacheRefreshStatus: tx.cacheRefreshStatus,
			plexCache: tx.plexCache,
			$transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
				callback(tx),
			),
		},
		encryptor: { decrypt: vi.fn(() => "decrypted") },
		providerIdentityReader: identityReader,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	} as unknown as CleanupExecutorDeps;
	return {
		deps,
		evidence,
		instance,
		status,
		identityReader,
		setInstances(next: typeof instances) {
			instances = next;
		},
		setRows(next: typeof rows) {
			rows = next;
		},
	};
}

const cacheCases = {
	plex: {
		service: "PLEX",
		identityKind: "PLEX_MACHINE_IDENTIFIER",
		observationKind: "plex-machine-identifier",
		model: "plexCache",
		row: {
			id: "plex-row",
			instanceId: "provider-1",
			tmdbId: 42,
			mediaType: "movie",
			sectionId: "1",
			sectionTitle: "Movies",
			lastWatchedAt: null,
			watchCount: 2,
			watchedByUsers: "[]",
			onDeck: false,
			userRating: null,
			collections: "[]",
			labels: "[]",
			addedAt: null,
			connectionGeneration: 3,
			identityGeneration: 7,
		},
	},
	plex_episode: {
		service: "PLEX",
		identityKind: "PLEX_MACHINE_IDENTIFIER",
		observationKind: "plex-machine-identifier",
		model: "plexEpisodeCache",
		row: {
			id: "plex-episode-row",
			instanceId: "provider-1",
			showTmdbId: 42,
			seasonNumber: 1,
			episodeNumber: 2,
			ratingKey: "episode-key",
			watched: true,
			watchedByUsers: "[]",
			lastWatchedAt: null,
			watchCount: 1,
			refreshedAt: new Date("2026-08-15T00:00:00.000Z"),
			sourceFingerprint: "source",
			connectionGeneration: 3,
			identityGeneration: 7,
		},
	},
	jellyfin: {
		service: "JELLYFIN",
		identityKind: "JELLYFIN_SERVER_ID",
		observationKind: "jellyfin-server-id",
		model: "jellyfinCache",
		row: {
			id: "jellyfin-row",
			instanceId: "provider-1",
			tmdbId: 42,
			mediaType: "movie",
			lastWatchedAt: null,
			watchCount: 2,
			watchedByUsers: "[]",
			onDeck: false,
			userRating: null,
			addedAt: null,
			connectionGeneration: 3,
			identityGeneration: 7,
		},
		extraRow: {
			libraryId: "library-id",
			libraryName: "Private library",
			jellyfinId: "upstream-item",
			collections: "[]",
		},
	},
	jellyfin_episode: {
		service: "EMBY",
		identityKind: "EMBY_SERVER_ID",
		observationKind: "emby-server-id",
		model: "jellyfinEpisodeCache",
		row: {
			id: "jellyfin-episode-row",
			instanceId: "provider-1",
			showTmdbId: 42,
			seasonNumber: 1,
			episodeNumber: 2,
			jellyfinId: "episode-id",
			watched: true,
			watchedByUsers: "[]",
			lastWatchedAt: null,
			connectionGeneration: 3,
			identityGeneration: 7,
		},
	},
	tautulli: {
		service: "TAUTULLI",
		identityKind: "TAUTULLI_PMS_IDENTIFIER",
		observationKind: "tautulli-pms-identifier",
		model: "tautulliCache",
		row: {
			id: "tautulli-row",
			instanceId: "provider-1",
			tmdbId: 42,
			mediaType: "movie",
			lastWatchedAt: null,
			watchCount: 2,
			watchedByUsers: "[]",
			connectionGeneration: 3,
			identityGeneration: 7,
		},
	},
} as const;

function cacheTypeFixture(
	cacheType: keyof typeof cacheCases,
	options: {
		now?: Date;
		providerOverrides?: Record<string, unknown>;
		statusOverrides?: Record<string, unknown>;
	} = {},
) {
	const cacheCase = cacheCases[cacheType];
	const now = options.now ?? new Date();
	const provider = {
		id: "provider-1",
		userId: "user-1",
		service: cacheCase.service,
		name: "Private label",
		label: "Private label",
		baseUrl: "http://private.invalid",
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		enabled: true,
		expectedIdentity: "provider-identity",
		identityKind: cacheCase.identityKind,
		identityStatus: "VERIFIED",
		identityVerifiedAt: new Date(now.getTime() - 5_000),
		connectionGeneration: 3,
		identityGeneration: 7,
		createdAt: new Date(now.getTime() - 20_000),
		updatedAt: new Date(now.getTime() - 10_000),
		...options.providerOverrides,
	};
	const status = {
		instanceId: provider.id,
		cacheType,
		lastRefreshedAt: now,
		lastResult: "success",
		lastErrorMessage: null,
		lastAttemptAt: now,
		lastAttemptResult: "success",
		lastAttemptErrorMessage: null,
		itemCount: 1,
		connectionGeneration: 3,
		identityGeneration: 7,
		generationId: "generation-a",
		...options.statusOverrides,
		generationMetadata:
			options.statusOverrides?.generationMetadata ??
			(cacheType === "plex"
				? plexV5Metadata(1, now)
				: cacheType === "plex_episode"
					? plexEpisodeV3Metadata("parent-generation-a")
					: "{}"),
	};
	const statusPayload = {
		instanceId: status.instanceId,
		lastRefreshedAt: status.lastRefreshedAt,
		lastResult: status.lastResult,
		lastErrorMessage: status.lastErrorMessage,
		lastAttemptResult: status.lastAttemptResult,
		lastAttemptErrorMessage: status.lastAttemptErrorMessage,
		itemCount: status.itemCount,
		connectionGeneration: status.connectionGeneration,
		identityGeneration: status.identityGeneration,
		generationId: status.generationId,
		generationMetadata: status.generationMetadata,
	};
	const evidence = createSanitizedProviderEvidence(
		[cacheType],
		[
			{
				service: cacheCase.service,
				identityKind: cacheCase.identityKind,
				identityFingerprint: fingerprint({
					service: provider.service,
					identityKind: provider.identityKind,
					expectedIdentity: provider.expectedIdentity,
				}),
				connectionGeneration: 3,
				identityGeneration: 7,
				cacheType,
				completedAt: now.toISOString(),
				itemCount: 1,
				verifiedAt: provider.identityVerifiedAt.toISOString(),
				statusFingerprint: fingerprint({
					instance: {
						id: provider.id,
						expectedIdentity: provider.expectedIdentity,
						identityKind: provider.identityKind,
						identityVerifiedAt: provider.identityVerifiedAt,
						connectionGeneration: provider.connectionGeneration,
						identityGeneration: provider.identityGeneration,
						updatedAt: provider.updatedAt,
					},
					status: statusPayload,
				}),
				rowFingerprint: fingerprint([cacheCase.row]),
				...(cacheType === "plex"
					? {
							generationId: status.generationId,
							targetLedgerVersion: 1 as const,
							targetCount: status.itemCount,
							targetDigest: "c".repeat(64),
						}
					: {}),
			},
		],
	);
	const databaseRow = { ...cacheCase.row, ...(cacheCase as { extraRow?: object }).extraRow };
	const findRows = vi.fn(async ({ select }: { select: Record<string, boolean> }) => [
		Object.fromEntries(
			Object.keys(select).map((key) => [key, databaseRow[key as keyof typeof databaseRow]]),
		),
	]);
	const tx = {
		$queryRawUnsafe: vi.fn(),
		serviceInstance: { findMany: vi.fn(async () => [provider]) },
		cacheRefreshStatus: {
			findMany: vi.fn(async ({ where }: { where: { cacheType: string } }) =>
				cacheType === "plex_episode" && where.cacheType === "plex"
					? [
							{
								...status,
								cacheType: "plex",
								generationId: "parent-generation-a",
								generationMetadata: plexV5Metadata(1, status.lastRefreshedAt),
							},
						]
					: [status],
			),
		},
		plexCache: { findMany: findRows, count: vi.fn().mockResolvedValue(1) },
		plexEpisodeCache: { findMany: findRows },
		jellyfinCache: { findMany: findRows },
		jellyfinEpisodeCache: { findMany: findRows },
		tautulliCache: { findMany: findRows },
	};
	const identityReader = vi.fn(async () => ({
		service: cacheCase.service,
		identityKind: cacheCase.observationKind,
		rawIdentity: provider.expectedIdentity,
		confirmationDigest: "safe",
		fingerprint: "safe",
	}));
	const deps = {
		prisma: {
			...tx,
			$transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
				callback(tx),
			),
		},
		encryptor: { decrypt: vi.fn(() => "decrypted") },
		providerIdentityReader: identityReader,
		log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	} as unknown as CleanupExecutorDeps;
	return { deps, evidence, identityReader };
}

function jellyfinCleanupFixture(
	service: "JELLYFIN" | "EMBY",
	cacheType: "jellyfin" | "jellyfin_episode",
) {
	const observedAt = new Date();
	const provider = service === "EMBY" ? "emby" : "jellyfin";
	const instance = {
		id: "jellyfin-1",
		userId: "user-1",
		service,
		name: "Private label",
		label: "Private label",
		baseUrl: "http://private.invalid",
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		enabled: true,
		expectedIdentity: "server-1",
		identityKind: `${service}_SERVER_ID`,
		identityStatus: "VERIFIED",
		identityVerifiedAt: new Date("2026-08-20T11:00:00.000Z"),
		connectionGeneration: 1,
		identityGeneration: 1,
		createdAt: new Date("2026-08-19T00:00:00.000Z"),
		updatedAt: new Date("2026-08-20T10:00:00.000Z"),
	};
	const libraryRows = [
		{
			id: "library-row-1",
			instanceId: instance.id,
			tmdbId: 42,
			mediaType: "movie" as const,
			libraryId: "library-1",
			libraryName: "Movies",
			title: "Movie",
			jellyfinId: "item-1",
			lastWatchedAt: observedAt,
			watchCount: 1,
			watchedByUsers: '["user-1"]',
			onDeck: false,
			userRating: null,
			collections: "[]",
			addedAt: observedAt,
			thumb: null,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
	];
	const parentMetadata = encodeJellyfinLibraryGenerationMetadata({
		version: 1,
		provider,
		cacheType: "jellyfin",
		publicationLevel: "authoritative",
		completeness: "complete",
		canonicalizationVersion: 1,
		itemCount: libraryRows.length,
		connectionGeneration: 1,
		identityGeneration: 1,
		contentFingerprint: fingerprintJellyfinLibraryRows(libraryRows),
		coverageReceipt: {
			version: 1,
			provider,
			attemptStartedAt: observedAt.toISOString(),
			observedAt: observedAt.toISOString(),
			evidence: "complete",
			units: [
				{
					scopeKey: "library",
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
	});
	const episodeRows = [
		{
			id: "episode-row-1",
			instanceId: instance.id,
			showTmdbId: 42,
			seasonNumber: 1,
			episodeNumber: 1,
			jellyfinId: "episode-1",
			title: "Episode",
			watched: true,
			watchedByUsers: '["user-1"]',
			lastWatchedAt: observedAt,
			connectionGeneration: 1,
			identityGeneration: 1,
		},
	];
	const metadata =
		cacheType === "jellyfin"
			? parentMetadata
			: encodeJellyfinEpisodeGenerationMetadata({
					version: 1,
					provider,
					cacheType: "jellyfin_episode",
					publicationLevel: "authoritative",
					completeness: "complete",
					canonicalizationVersion: 1,
					itemCount: episodeRows.length,
					connectionGeneration: 1,
					identityGeneration: 1,
					parentLibraryGenerationId: "jellyfin-generation-1",
					parentLibraryMetadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(
						JSON.parse(parentMetadata),
					),
					contentFingerprint: fingerprintJellyfinEpisodeRows(episodeRows),
					coverageReceipt: {
						version: 1,
						provider: `${provider}_episode`,
						attemptStartedAt: observedAt.toISOString(),
						observedAt: observedAt.toISOString(),
						evidence: "complete",
						units: [
							{
								scopeKey: "library",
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
				});
	const status = (type: "jellyfin" | "jellyfin_episode", generationId: string) => ({
		instanceId: instance.id,
		cacheType: type,
		lastRefreshedAt: observedAt,
		lastResult: "success",
		lastErrorMessage: null,
		itemCount: 1,
		generationId,
		generationMetadata: type === "jellyfin" ? parentMetadata : metadata,
		lastAttemptAt: observedAt,
		lastAttemptResult: "success",
		lastAttemptErrorMessage: null,
		connectionGeneration: 1,
		identityGeneration: 1,
	});
	const statuses = {
		jellyfin: status("jellyfin", "jellyfin-generation-1"),
		jellyfin_episode: status("jellyfin_episode", "episode-generation-1"),
	};
	const tx = {
		serviceInstance: {
			findFirst: vi.fn(async () => instance),
			findMany: vi.fn(async () => [instance]),
		},
		cacheRefreshStatus: {
			findUnique: vi.fn(
				async ({ where }: { where: { instanceId_cacheType: { cacheType: string } } }) =>
					statuses[where.instanceId_cacheType.cacheType as "jellyfin" | "jellyfin_episode"] ?? null,
			),
			findMany: vi.fn(async () => []),
		},
		jellyfinCache: { findMany: vi.fn(async () => libraryRows) },
		jellyfinEpisodeCache: { findMany: vi.fn(async () => episodeRows) },
	};
	const prisma = {
		...tx,
		serviceInstance: tx.serviceInstance,
		$transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
	};
	const identityReader = vi.fn(async () => ({
		service: instance.service,
		identityKind: service === "EMBY" ? "emby-server-id" : "jellyfin-server-id",
		rawIdentity: instance.expectedIdentity,
		confirmationDigest: "safe",
		fingerprint: "safe",
	}));
	return {
		deps: {
			prisma,
			encryptor: { decrypt: vi.fn(() => "decrypted") },
			providerIdentityReader: identityReader,
			log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		} as unknown as CleanupExecutorDeps,
		prisma,
		instance,
		statuses,
		libraryRows,
		episodeRows,
		identityReader,
	};
}

async function currentJellyfinEvidence(
	subject: ReturnType<typeof jellyfinCleanupFixture>,
	cacheType: "jellyfin" | "jellyfin_episode",
) {
	const direct = await readOwnedJellyfinObservation({
		prisma: subject.prisma as never,
		userId: "user-1",
		instanceId: subject.instance.id,
		cacheType,
		mode: "mutation",
		now: new Date(),
	});
	if (!direct?.authority) throw new Error("fixture authority missing");
	return createSanitizedProviderEvidence(
		[cacheType],
		[
			{
				service: subject.instance.service,
				instanceFingerprint: providerInstanceAuthorityFingerprint(subject.instance.id),
				identityKind: subject.instance.identityKind,
				identityFingerprint: providerIdentityAuthorityFingerprint(subject.instance),
				connectionGeneration: direct.authority.connectionGeneration,
				identityGeneration: direct.authority.identityGeneration,
				cacheType,
				completedAt: direct.authority.publishedAt.toISOString(),
				itemCount: direct.authority.itemCount,
				verifiedAt: subject.instance.identityVerifiedAt.toISOString(),
				statusFingerprint: direct.authority.statusFingerprint,
				rowFingerprint: direct.authority.rowFingerprint,
				generationId: direct.authority.generationId,
			},
		],
	);
}

describe("provider execution authority", () => {
	beforeEach(() => {
		authorityCalls.livePolicy.mockClear();
		authorityCalls.persistedPolicy.mockClear();
		authorityCalls.liveEpisodes.mockClear();
		authorityCalls.persistedEpisodes.mockClear();
	});

	it.each([
		["JELLYFIN", "jellyfin"],
		["EMBY", "jellyfin"],
		["JELLYFIN", "jellyfin_episode"],
		["EMBY", "jellyfin_episode"],
	] as const)("captures sanitized current %s %s authority", async (service, cacheType) => {
		const subject = jellyfinCleanupFixture(service, cacheType);
		const direct = await readOwnedJellyfinObservation({
			prisma: subject.prisma as never,
			userId: "user-1",
			instanceId: "jellyfin-1",
			cacheType,
			mode: "mutation",
			now: new Date(),
		});
		expect(direct).toMatchObject({ available: true, mutationAvailable: true });
		const directAuthority = direct?.authority;
		expect(directAuthority).not.toBeNull();
		const directEvidence = createSanitizedProviderEvidence(
			[cacheType],
			[
				{
					service,
					instanceFingerprint: providerInstanceAuthorityFingerprint(subject.instance.id),
					identityKind: subject.instance.identityKind,
					identityFingerprint: providerIdentityAuthorityFingerprint(subject.instance),
					connectionGeneration: directAuthority!.connectionGeneration,
					identityGeneration: directAuthority!.identityGeneration,
					cacheType,
					completedAt: directAuthority!.publishedAt.toISOString(),
					itemCount: directAuthority!.itemCount,
					verifiedAt: subject.instance.identityVerifiedAt.toISOString(),
					statusFingerprint: directAuthority!.statusFingerprint,
					rowFingerprint: directAuthority!.rowFingerprint,
					generationId: directAuthority!.generationId,
				},
			],
		);
		expect(() =>
			serializeProviderScanAuthority(
				{
					instanceId: "jellyfin-1",
					service,
					mediaType: cacheType === "jellyfin_episode" ? "show" : "movie",
				},
				directEvidence,
			),
		).not.toThrow();
		expect(JSON.stringify(directEvidence)).not.toMatch(
			/scopeKey|Movie|"title":"Episode"|user-1|private\.invalid|encrypted|server-1|in_progress|error/i,
		);
		expect(directEvidence.sources[0]).toMatchObject({
			cacheType,
			generationId: directAuthority!.generationId,
		});
		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", directEvidence, vi.fn()),
		).resolves.toBeUndefined();
		expect(subject.prisma.$transaction).toHaveBeenCalledTimes(3);
	});

	it("reads complete inline evidence again on the locked PostgreSQL transaction", async () => {
		const subject = jellyfinCleanupFixture("JELLYFIN", "jellyfin_episode");
		const status = subject.statuses.jellyfin_episode;
		const rows = Array.from({ length: 10_000 }, (_, i) => ({
			...subject.episodeRows[0]!,
			id: String(i + 1),
			episodeNumber: i + 1,
			jellyfinId: String(i + 1),
		}));
		const metadata = JSON.parse(status.generationMetadata);
		metadata.version = 2;
		metadata.itemCount = status.itemCount = rows.length;
		metadata.parentLibraryDependencyFingerprint = fingerprintJellyfinEpisodeParentDependency(
			subject.instance.id,
			subject.statuses.jellyfin.generationMetadata,
			subject.libraryRows,
		);
		metadata.contentFingerprint = fingerprintJellyfinEpisodeRows(rows);
		metadata.coverageReceipt.publishedCanonicalEntities = rows.length;
		Object.assign(metadata.coverageReceipt.units[0], {
			expectedRawCount: rows.length,
			rawObserved: rows.length,
			sourceBindings: rows.length,
			canonicalEntities: rows.length,
			pagesAttempted: 10,
			pagesCompleted: 10,
		});
		status.generationMetadata = encodeJellyfinEpisodeGenerationMetadata(metadata);
		let lockedPages = 0;
		let change = false;
		subject.prisma.$transaction.mockImplementation(async (callback) => {
			let locked = false;
			let indexed = false;
			let offset = 0;
			return callback({
				...subject.prisma,
				...{
					_activeProvider: "postgresql",
					$queryRawUnsafe: async (sql: string, id: string) => {
						expect(sql).toContain("FOR UPDATE");
						expect(id).toBe(subject.instance.id);
						locked = true;
					},
					$queryRaw: async () => {
						if (locked) lockedPages++;
						if (!indexed) {
							indexed = true;
							return [{ found: rows.length, ends: rows.filter((_, index) => index % 500 === 499) }];
						}
						const page = rows.slice(offset, offset + 500);
						offset += 500;
						if (locked && change && page.length && offset === 500)
							page[0] = { ...page[0]!, id: "changed" };
						return [{ payload: JSON.stringify(page) }];
					},
				},
			});
		});
		vi.stubEnv("DATABASE_URL", "postgresql://synthetic.invalid/test");
		try {
			const accepted = await currentJellyfinEvidence(subject, "jellyfin_episode");
			await assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", accepted);
			expect(lockedPages).toBe(21);
			change = true;
			await expect(
				assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", accepted),
			).rejects.toThrow("Provider execution authority changed");
			expect(lockedPages).toBe(42);
			expect(subject.prisma.jellyfinEpisodeCache.findMany).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
		}
	}, 15_000);

	it("scans Jellyfin authority once per phase without a legacy bulk status read", async () => {
		const subject = jellyfinCleanupFixture("JELLYFIN", "jellyfin");
		const target = {
			instanceId: subject.instance.id,
			service: "JELLYFIN",
			mediaType: "movie",
		} as const;
		const serialized = await captureCurrentProviderScanAuthority(subject.deps, "user-1", target);
		const accepted = parseProviderScanAuthority(serialized, target);

		expect(accepted?.sources).toHaveLength(1);
		expect(accepted?.sources[0]?.cacheType).toBe("jellyfin");
		expect(subject.prisma.cacheRefreshStatus.findMany).not.toHaveBeenCalled();
		expect(subject.prisma.jellyfinCache.findMany).toHaveBeenCalledTimes(1);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", accepted!, vi.fn()),
		).resolves.toBeUndefined();
		expect(subject.prisma.jellyfinCache.findMany).toHaveBeenCalledTimes(3);
		expect(subject.prisma.$transaction).toHaveBeenCalledTimes(3);
	});

	it.each([
		["JELLYFIN", "jellyfin"],
		["EMBY", "jellyfin"],
		["JELLYFIN", "jellyfin_episode"],
		["EMBY", "jellyfin_episode"],
	] as const)("fails closed for reviewed %s %s authority drift", async (service, cacheType) => {
		const cases: Array<[string, (subject: ReturnType<typeof jellyfinCleanupFixture>) => void]> = [
			[
				"owner",
				(subject) => {
					subject.prisma.serviceInstance.findFirst.mockImplementation(async () => null as never);
				},
			],
			[
				"service",
				(subject) => {
					subject.instance.service = service === "JELLYFIN" ? "EMBY" : "JELLYFIN";
				},
			],
			[
				"receipt metadata",
				(subject) => {
					subject.statuses[cacheType].generationMetadata = "malformed";
				},
			],
			[
				"status count",
				(subject) => {
					subject.statuses[cacheType].itemCount = 2;
				},
			],
			[
				"semantic row",
				(subject) => {
					if (cacheType === "jellyfin") subject.libraryRows[0]!.tmdbId = 99;
					else subject.episodeRows[0]!.watched = false;
				},
			],
			[
				"generation rotation",
				(subject) => {
					subject.instance.connectionGeneration = 2;
				},
			],
		];
		if (cacheType === "jellyfin_episode") {
			cases.push([
				"parent binding",
				(subject) => {
					subject.statuses.jellyfin.generationId = "parent-generation-2";
				},
			]);
		}

		for (const [_label, mutate] of cases) {
			const subject = jellyfinCleanupFixture(service, cacheType);
			const accepted = await currentJellyfinEvidence(subject, cacheType);
			mutate(subject);
			await expect(
				assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", accepted, vi.fn()),
			).rejects.toThrow("Provider execution authority changed");
		}
	});

	it("rejects a newly valid Jellyfin generation rotated after live identity before the final fence", async () => {
		const subject = jellyfinCleanupFixture("JELLYFIN", "jellyfin");
		const accepted = await currentJellyfinEvidence(subject, "jellyfin");
		subject.identityReader.mockImplementationOnce(async () => {
			subject.instance.connectionGeneration = 2;
			subject.instance.identityGeneration = 2;
			subject.libraryRows[0]!.connectionGeneration = 2;
			subject.libraryRows[0]!.identityGeneration = 2;
			subject.statuses.jellyfin.connectionGeneration = 2;
			subject.statuses.jellyfin.identityGeneration = 2;
			subject.statuses.jellyfin.generationId = "jellyfin-generation-2";
			const rotatedMetadata = JSON.parse(
				String(subject.statuses.jellyfin.generationMetadata),
			) as JellyfinLibraryGenerationMetadataV1;
			subject.statuses.jellyfin.generationMetadata = encodeJellyfinLibraryGenerationMetadata({
				...rotatedMetadata,
				connectionGeneration: 2,
				identityGeneration: 2,
				contentFingerprint: fingerprintJellyfinLibraryRows(subject.libraryRows),
			});
			return {
				service: "JELLYFIN",
				identityKind: "jellyfin-server-id",
				rawIdentity: subject.instance.expectedIdentity,
				confirmationDigest: "safe",
				fingerprint: "safe",
			};
		});

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", accepted, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).toHaveBeenCalledOnce();
		expect(subject.prisma.$transaction).toHaveBeenCalledTimes(3);
	});

	it.each([
		["JELLYFIN", "jellyfin"],
		["EMBY", "jellyfin_episode"],
	] as const)(
		"loads exact %s %s rows through the owned repository projection",
		async (service, cacheType) => {
			const subject = jellyfinCleanupFixture(service, cacheType);
			const grouped = await loadExactProviderCacheRows(
				subject.prisma as never,
				cacheType,
				[subject.instance.id],
				"user-1",
				[subject.instance] as never,
			);

			expect(grouped.get(subject.instance.id)).toHaveLength(1);
			const row = grouped.get(subject.instance.id)?.[0] as Record<string, unknown>;
			expect(row).toMatchObject({ id: expect.any(String), instanceId: subject.instance.id });
			expect(row).not.toHaveProperty("title");
			expect(row).not.toHaveProperty("libraryName");
			expect(subject.prisma.cacheRefreshStatus.findUnique).toHaveBeenCalled();
			expect(
				cacheType === "jellyfin"
					? subject.prisma.jellyfinCache.findMany
					: subject.prisma.jellyfinEpisodeCache.findMany,
			).toHaveBeenCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({ instance: { userId: "user-1" } }),
				}),
			);
		},
	);

	for (const cacheType of ["plex", "plex_episode"] as const) {
		it(`accepts unchanged real ${cacheType} evidence`, async () => {
			const subject = cacheTypeFixture(cacheType);

			await expect(
				assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
			).resolves.toBeUndefined();
			expect(subject.identityReader).toHaveBeenCalledOnce();
		});
	}

	it("rejects unchanged Tautulli evidence because cleanup has no B1 mutation authority", async () => {
		const subject = cacheTypeFixture("tautulli");

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).not.toHaveBeenCalled();
	});

	it.each(["jellyfin", "tautulli"] as const)(
		"keeps the publication-order check for non-Plex %s evidence",
		async (cacheType) => {
			const now = new Date("2026-08-20T12:00:00.000Z");
			const subject = cacheTypeFixture(cacheType, {
				now,
				providerOverrides: {
					updatedAt: new Date("2026-08-20T11:50:00.000Z"),
					identityVerifiedAt: new Date("2026-08-20T11:50:00.000Z"),
				},
				statusOverrides: {
					lastRefreshedAt: new Date("2026-08-20T11:45:00.000Z"),
					lastAttemptAt: new Date("2026-08-20T11:45:00.000Z"),
				},
			});

			await expect(
				assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
			).rejects.toThrow("Provider execution authority changed");
			expect(subject.identityReader).not.toHaveBeenCalled();
		},
	);

	it("live-checks identity and exact rows, then fences the accepted snapshot", async () => {
		const subject = fixture();
		const assertLease = vi.fn().mockResolvedValue(undefined);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, assertLease),
		).resolves.toBeUndefined();

		expect(subject.identityReader).toHaveBeenCalledTimes(1);
		expect(assertLease).toHaveBeenCalledTimes(2);
		expect(subject.deps.prisma.$transaction).toHaveBeenCalledTimes(1);
		expect(authorityCalls.livePolicy).toHaveBeenCalledTimes(1);
		expect(authorityCalls.persistedPolicy).toHaveBeenCalledTimes(1);
	});

	it.each([
		["metadata-only instance update", "updatedAt"],
		["same-identity reverification", "identityVerifiedAt"],
	] as const)("accepts current Plex evidence after a %s", async (_label, field) => {
		const publicationAt = new Date(Date.now() - 30_000);
		const subject = fixture(
			{ lastRefreshedAt: publicationAt, lastAttemptAt: publicationAt },
			{ [field]: new Date(Date.now() - 10_000) },
		);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).resolves.toBeUndefined();
		expect(subject.identityReader).toHaveBeenCalledOnce();
	});

	it("fails closed when the live provider identity does not match", async () => {
		const subject = fixture();
		subject.identityReader.mockResolvedValueOnce({
			service: "PLEX",
			identityKind: "plex-machine-identifier",
			rawIdentity: "plex-machine-b",
			confirmationDigest: "safe",
			fingerprint: "safe",
		});

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.deps.prisma.$transaction).not.toHaveBeenCalled();
	});

	it("rejects row drift even while the status token lags unchanged", async () => {
		const subject = fixture();
		subject.setRows([]);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).not.toHaveBeenCalled();
	});

	it("does not reuse the first target check after rows drift", async () => {
		const subject = fixture();
		const assertLease = vi.fn();
		await assertCurrentProviderEvidenceAuthority(
			subject.deps,
			"user-1",
			subject.evidence,
			assertLease,
		);
		subject.setRows([]);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, assertLease),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).toHaveBeenCalledTimes(1);
	});

	it.each([
		["connection generation", "connectionGeneration"],
		["identity generation", "identityGeneration"],
	] as const)("rejects a changed %s", async (_label, field) => {
		const subject = fixture();
		subject.instance[field]++;

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).not.toHaveBeenCalled();
	});

	for (const state of ["disabled", "deleted", "mismatched"] as const) {
		it(`rejects a ${state} contributing instance`, async () => {
			const subject = fixture();
			if (state === "disabled") subject.instance.enabled = false;
			else if (state === "deleted") subject.setInstances([]);
			else subject.instance.identityStatus = "MISMATCH";

			await expect(
				assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
			).rejects.toThrow("Provider execution authority changed");
		});
	}

	it("rejects a same-identity refresh or invalidated cache status", async () => {
		const subject = fixture();
		subject.status.generationId = "generation-b";
		subject.status.lastAttemptErrorMessage = "refresh failed";

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
	});

	it("rejects execution when the exact Plex target-ledger digest changes", async () => {
		const subject = fixture();
		subject.status.generationMetadata = String(subject.status.generationMetadata).replace(
			"c".repeat(64),
			"d".repeat(64),
		);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).not.toHaveBeenCalled();
	});

	it("rejects completed A provider evidence for both direct and retry revalidation after B publishes", async () => {
		const subject = fixture();

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).resolves.toBeUndefined();

		subject.status.generationId = "generation-b";
		subject.status.lastRefreshedAt = new Date(subject.status.lastRefreshedAt.getTime() + 1_000);
		subject.status.lastAttemptAt = new Date(subject.status.lastRefreshedAt);
		subject.setRows([
			{
				...subject.status,
				id: "plex-row-b",
				instanceId: subject.instance.id,
				tmdbId: 43,
				mediaType: "movie",
				sectionId: "2",
				sectionTitle: "Movies B",
				lastWatchedAt: subject.status.lastRefreshedAt,
				watchCount: 5,
				watchedByUsers: "[]",
				onDeck: true,
				userRating: null,
				collections: "[]",
				labels: "[]",
				addedAt: null,
				connectionGeneration: 3,
				identityGeneration: 7,
			},
		]);

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
	});

	it("does not authorize retry or direct execution after a failed latest Plex attempt", async () => {
		const subject = fixture({
			lastAttemptResult: "error",
			lastAttemptErrorMessage: "Plex inventory changed",
			lastErrorMessage: "Plex inventory changed",
		});

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.identityReader).not.toHaveBeenCalled();
	});

	it("rejects identity dependency failure without entering the database fence", async () => {
		const subject = fixture();
		subject.identityReader.mockRejectedValueOnce(new Error("private upstream failure"));

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.deps.prisma.$transaction).not.toHaveBeenCalled();
	});

	it("rejects drift after the live read in the final protected fence", async () => {
		const subject = fixture();
		subject.identityReader.mockImplementationOnce(async () => {
			subject.setRows([]);
			return {
				service: "PLEX",
				identityKind: "plex-machine-identifier",
				rawIdentity: subject.instance.expectedIdentity,
				confirmationDigest: "safe",
				fingerprint: "safe",
			};
		});

		await expect(
			assertCurrentProviderEvidenceAuthority(subject.deps, "user-1", subject.evidence, vi.fn()),
		).rejects.toThrow("Provider execution authority changed");
		expect(subject.deps.prisma.$transaction).toHaveBeenCalledOnce();
	});
});
