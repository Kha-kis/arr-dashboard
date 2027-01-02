/**
 * Pulse Signal Collectors
 *
 * Each collector gathers attention signals from a specific data source.
 * All collectors follow the same contract:
 *   (app, userId, log) → PulseItem[]
 *
 * Collectors never throw — internal errors are caught and surfaced as
 * warning-level PulseItems so partial failures don't block the response.
 */

import type {
	PlexEvidenceSummary,
	ProviderObservationReasonCode,
	ProviderObservationStatus,
	PulseAction,
	PulseCacheType,
	PulseItem,
	QueueRetryService,
	SchedulerJobId,
} from "@arr/shared";
import {
	ARR_SERVICES_UPPER,
	LIBRARY_SERVICES_UPPER,
	projectProviderObservationUi,
	providerObservationStatusFromPlexEvidence,
} from "@arr/shared";
import type { SonarrClient } from "arr-sdk";
import { LidarrClient, ProwlarrClient } from "arr-sdk";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { ArrClient } from "../arr/client-factory.js";
import {
	isLidarrClient,
	isRadarrClient,
	isReadarrClient,
	isSonarrClient,
} from "../arr/client-helpers.js";
import {
	withIsolatedRuntimePrismaBulkReadClient,
	withIsolatedRuntimePrismaReadClient,
} from "../backup/restore-runtime-client.js";
import { QuiApiError, QuiInstanceUnreachableError } from "../errors.js";
import { getHuntingSearchPauseReason } from "../hunting/command-pause.js";
import type { JellyfinCacheHealthInstance } from "../jellyfin/jellyfin-cache-health.js";
import {
	DEFAULT_JELLYFIN_CACHE_HEALTH_MAX_AGE_MS,
	readOwnedJellyfinCacheHealthSources,
} from "../jellyfin/jellyfin-cache-health.js";
import { createJellyfinClient } from "../jellyfin/jellyfin-client.js";
import { createPlexClient } from "../plex/plex-client.js";
import {
	describePlexCacheCoverage,
	projectPlexCacheCoverage,
} from "../plex/plex-coverage-summary.js";
import {
	decodePlexGenerationMetadata,
	normalizePlexAttemptState,
} from "../plex/plex-generation-metadata.js";
import {
	getPublishedEpisodeGenerationObservation,
	loadUserGenerationObservations,
} from "../plex/plex-persisted-observation-repository.js";
import { decodePlexPositiveEpisodeGenerationMetadata } from "../plex/plex-positive-episode-generation-metadata.js";
import { MAX_CONNECTION_ITEMS } from "../provider-observation/inventory-connection-repository.js";
import { readNativeInventoryPage } from "../provider-observation/native-inventory.js";
import { createQuiClient } from "../qui/client-factory.js";
import { listQuiInstances } from "../qui/instance-helpers.js";
import {
	calculateDiskTotals,
	type InstanceInfo,
	processHealthIssues,
	safeRequest,
} from "../statistics/statistics-utils.js";
import { createTautulliClient } from "../tautulli/tautulli-client.js";
import { readOwnedTautulliObservation } from "../tautulli/tautulli-observation-repository.js";
import { integrationHealth } from "../validation/integration-health.js";

// ============================================================================
// Helpers
// ============================================================================

const now = () => new Date().toISOString();

const STALE_CACHE_HOURS = 12;
const DISK_CRITICAL_PERCENT = 90;
const DISK_WARNING_PERCENT = 80;
const FAILURE_LOOKBACK_MS = 24 * 60 * 60 * 1000; // 24 hours

type Collector = (
	app: FastifyInstance,
	userId: string,
	log: FastifyBaseLogger,
) => Promise<PulseItem[]>;

// ============================================================================
// 1 & 2. ARR Health Issues + Disk Space (merged — shares client creation)
// ============================================================================

const collectArrSignals: Collector = async (app, userId, log) => {
	const instances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.serviceInstance.findMany({
			where: { enabled: true, userId },
		}),
	);

	const arrInstances = instances.filter((i) =>
		(ARR_SERVICES_UPPER as readonly string[]).includes(i.service),
	);

	if (arrInstances.length === 0) return [];

	const items: PulseItem[] = [];
	const seenStorageGroups = new Set<string>();

	await Promise.all(
		arrInstances.map(async (instance) => {
			const service = instance.service.toLowerCase();
			const client = app.arrClientFactory.create(instance);
			const info: InstanceInfo = {
				instanceId: instance.id,
				instanceName: instance.label,
				instanceBaseUrl: instance.baseUrl,
			};

			try {
				// Prowlarr has no disk space endpoint
				const hasDiskSpace = !(client instanceof ProwlarrClient);

				// Lidarr uses .get() instead of .getAll() for health and diskSpace
				// (older API convention); all other ARR services use .getAll()
				const isLidarr = client instanceof LidarrClient;
				const typedClient = client as SonarrClient;
				const lidarrClient = client as LidarrClient;

				// Normalize health/diskSpace results to a shared shape; Lidarr returns
				// .get() (string wikiUrl) while other services return .getAll() (object wikiUrl).
				// processHealthIssues accepts both via its HealthEntry constraint.
				type ArrHealth = Array<{
					type?: string | null;
					message?: string | null;
					source?: string | null;
					wikiUrl?: string | { toString(): string } | null;
				}>;
				type ArrDisk = Array<{ totalSpace?: number | null; freeSpace?: number | null }>;

				const [rawHealthUntyped, rawDiskUntyped] = await Promise.all([
					isLidarr
						? safeRequest(() => lidarrClient.health.get(), `${service} health`)
						: safeRequest(() => typedClient.health.getAll(), `${service} health`),
					hasDiskSpace
						? isLidarr
							? safeRequest(() => lidarrClient.diskSpace.get(), `${service} disk`)
							: safeRequest(() => typedClient.diskSpace.getAll(), `${service} disk`)
						: Promise.resolve([] as ArrDisk),
				]);
				const rawHealth = rawHealthUntyped as ArrHealth | undefined;
				const rawDisk = rawDiskUntyped as ArrDisk | undefined;

				// If health call failed, the instance is likely unreachable
				if (rawHealth === undefined) {
					items.push({
						id: `arr-unreachable-${instance.id}`,
						severity: "critical",
						category: "health",
						title: `${instance.label} is unreachable`,
						detail: `Could not connect to ${service.charAt(0).toUpperCase() + service.slice(1)} instance`,
						actionUrl: "/settings",
						actionLabel: "Check connection",
						source: service,
						timestamp: now(),
					});
					return;
				}

				const healthData = rawHealth;
				const diskData = rawDisk ?? [];

				// Health issues → pulse items
				const healthIssues = processHealthIssues(
					healthData,
					info,
					service as "sonarr" | "radarr" | "prowlarr" | "lidarr" | "readarr",
				);

				for (const issue of healthIssues) {
					items.push({
						id: `arr-health-${instance.id}-${issue.message.slice(0, 30)}`,
						severity: issue.type === "error" ? "critical" : "warning",
						category: "health",
						title: `${instance.label}: ${issue.message}`,
						detail: issue.source ? `Source: ${issue.source}` : "",
						actionUrl: "/statistics",
						actionLabel: "View health issues",
						source: service,
						timestamp: now(),
					});
				}

				// Disk space → pulse items (deduplicate by storage group)
				if (hasDiskSpace && diskData.length > 0) {
					const shouldCount =
						!instance.storageGroupId || !seenStorageGroups.has(instance.storageGroupId);

					if (instance.storageGroupId) {
						seenStorageGroups.add(instance.storageGroupId);
					}

					if (shouldCount) {
						const totals = calculateDiskTotals(diskData);
						if (totals.usagePercent >= DISK_CRITICAL_PERCENT) {
							items.push({
								id: `disk-${instance.id}`,
								severity: "critical",
								category: "storage",
								title: `${instance.label}: Disk ${Math.round(totals.usagePercent)}% full`,
								detail: `${formatBytes(totals.free)} free of ${formatBytes(totals.total)}`,
								actionUrl: "/statistics",
								actionLabel: "View storage",
								source: service,
								timestamp: now(),
							});
						} else if (totals.usagePercent >= DISK_WARNING_PERCENT) {
							items.push({
								id: `disk-${instance.id}`,
								severity: "warning",
								category: "storage",
								title: `${instance.label}: Disk ${Math.round(totals.usagePercent)}% full`,
								detail: `${formatBytes(totals.free)} free of ${formatBytes(totals.total)}`,
								actionUrl: "/statistics",
								actionLabel: "View storage",
								source: service,
								timestamp: now(),
							});
						}
					}
				}
			} catch (error) {
				log.warn({ err: error, instance: instance.id }, "pulse: ARR signal fetch failed");
				items.push({
					id: `arr-unreachable-${instance.id}`,
					severity: "critical",
					category: "health",
					title: `${instance.label} is unreachable`,
					detail: `Could not connect to ${service.charAt(0).toUpperCase() + service.slice(1)} instance`,
					actionUrl: "/settings",
					actionLabel: "Check connection",
					source: service,
					timestamp: now(),
				});
			}
		}),
	);

	return items;
};

// ============================================================================
// 2a. Media-Server Reachability (Plex / Jellyfin / Tautulli)
// ============================================================================
//
// Mirrors the `arr-unreachable-*` pattern in collectArrSignals above, but
// for the three non-ARR media services. Without this collector, an
// unreachable Plex/Jellyfin/Tautulli surfaces to operators only as a
// "cache refresh errors" row — which is technically accurate (the cache
// refresh did fail) but misdirects the operator toward retrying a cache
// refresh when the actual fix is to restore the upstream connection.
//
// Design choices:
//   - **Critical severity** matches `arr-unreachable-*`. An unreachable
//     media server means the operator sees stale or missing data in
//     downstream surfaces (/statistics, recently-added, now-playing) —
//     that's trust-breaking and deserves the highest severity.
//   - **Cheap ping endpoints** — `getPublicInfo()` on Jellyfin
//     (unauthenticated, no data returned), `getIdentity()` on Plex
//     (unauthenticated), `getInfo()` on Tautulli. Each uses the
//     client's built-in 10–15s AbortSignal.timeout so a dead instance
//     fails fast without hanging the /pulse response.
//   - **DB filter by service type** — fetching instances already
//     filtered to PLEX/JELLYFIN/TAUTULLI means we don't risk an
//     AppValidationError from the require*Client helpers (which would
//     look like "unreachable" when it's actually a data-integrity
//     issue). We use the plain `create*Client()` factories instead.
//   - **Per-instance parallelism + per-instance try/catch** — matches
//     collectArrSignals. One bad instance doesn't silence the others.

const collectMediaServerReachability: Collector = async (app, userId, log) => {
	const instances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.serviceInstance.findMany({
			where: {
				enabled: true,
				userId,
				service: { in: ["PLEX", "JELLYFIN", "TAUTULLI"] },
			},
		}),
	);

	if (instances.length === 0) return [];

	const items: PulseItem[] = [];

	await Promise.all(
		instances.map(async (instance) => {
			const service = instance.service.toLowerCase() as "plex" | "jellyfin" | "tautulli";
			const serviceLabel =
				service === "plex" ? "Plex" : service === "jellyfin" ? "Jellyfin" : "Tautulli";
			try {
				if (service === "plex") {
					const client = createPlexClient(app.encryptor, instance, app.log);
					await client.getIdentity();
				} else if (service === "jellyfin") {
					const client = createJellyfinClient(app.encryptor, instance, app.log);
					await client.getPublicInfo();
				} else {
					const client = createTautulliClient(app.encryptor, instance, app.log);
					await client.getInfo();
				}
				// Reachable — no row emitted.
			} catch (error) {
				log.warn(
					{ err: error, instanceId: instance.id, service },
					"pulse: media server unreachable",
				);
				items.push({
					id: `${service}-unreachable-${instance.id}`,
					severity: "critical",
					category: "health",
					title: `${instance.label} is unreachable`,
					detail: `Could not connect to ${serviceLabel} instance`,
					actionUrl: "/settings",
					actionLabel: "Check connection",
					source: service,
					timestamp: now(),
				});
			}
		}),
	);

	return items;
};

// ============================================================================
// 2b. ARR Queue Failures (Sonarr / Radarr / Lidarr / Readarr)
// ============================================================================
//
// Surfaces per-queue-item failures — failed or stuck downloads — from each
// ARR instance the user owns, so operators can retry directly from the
// Pulse surface via the queue.retry action. Classification is intentionally
// tight: we flag only items the ARR app itself has reported as failed
// (trackedDownloadState=importFailed / status=failed / trackedDownloadStatus=error)
// or warned about *with an attached errorMessage* (trackedDownloadStatus=warning
// + non-empty errorMessage). Generic "warning" items without a concrete cause
// are deliberately left out — they risk emitting for items that just take
// longer than the ARR app's comfort threshold.
//
// **Fan-out control**: capped at QUEUE_FAILURE_CAP_PER_INSTANCE rows per
// instance. An instance with more matching items emits the capped set
// (prioritized failed-before-stuck, oldest-first) plus a single rollup
// row — with **no action** — pointing at the queue page. This keeps a bad
// download-client day from drowning Needs Attention with dozens of rows
// that push more-important system issues below the visible fold.
//
// **Performance**: relies entirely on the existing 60s per-user Pulse
// cache. One queue fetch per ARR instance per cache miss. Per-instance
// try/catch so one unreachable instance doesn't silence the others —
// collectArrSignals already emits the "unreachable" row separately, so we
// don't duplicate.

const QUEUE_FAILURE_CAP_PER_INSTANCE = 10;
const QUEUE_TITLE_MAX_LENGTH = 70;

type QueueItemRecord = Record<string, unknown>;
type QueueClassification = "failed" | "stuck";

interface ClassifiedQueueItem {
	id: string | number;
	title: string;
	added: string | null;
	classification: QueueClassification;
	errorMessage: string | null;
}

/** Exported for focused unit testing; pure function over the raw item fields. */
export function classifyQueueItem(item: QueueItemRecord): QueueClassification | null {
	const state = toLower(item.trackedDownloadState);
	const status = toLower(item.trackedDownloadStatus);
	const topStatus = toLower(item.status);
	const errorMessage = toStringField(item.errorMessage ?? item.error);

	// Failed: ARR explicitly declares the download failed. No ambiguity.
	if (state === "importfailed" || status === "error" || topStatus === "failed") {
		return "failed";
	}

	// Stuck: ARR flagged a warning AND attached a concrete error message.
	// Requiring the errorMessage keeps us out of the "this download is just
	// slow" false-positive trap — we only emit when ARR is actually
	// describing a problem.
	if (status === "warning" && errorMessage.length > 0) {
		return "stuck";
	}

	return null;
}

function toLower(v: unknown): string {
	return typeof v === "string" ? v.toLowerCase() : "";
}

function toStringField(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function extractQueueTitle(item: QueueItemRecord, fallback: string): string {
	const direct = toStringField(item.title);
	if (direct) return direct;
	const series = (item.series as QueueItemRecord | undefined)?.title;
	const movie = (item.movie as QueueItemRecord | undefined)?.title;
	const artist = (item.artist as QueueItemRecord | undefined)?.artistName;
	const album = (item.album as QueueItemRecord | undefined)?.title;
	const author = (item.author as QueueItemRecord | undefined)?.authorName;
	const book = (item.book as QueueItemRecord | undefined)?.title;
	return toStringField(series ?? movie ?? artist ?? album ?? author ?? book) || fallback;
}

function truncateTitle(title: string): string {
	return title.length > QUEUE_TITLE_MAX_LENGTH
		? `${title.slice(0, QUEUE_TITLE_MAX_LENGTH - 1)}…`
		: title;
}

async function fetchRawQueue(client: ArrClient): Promise<QueueItemRecord[]> {
	if (isSonarrClient(client)) {
		const res = await client.queue.get({
			pageSize: 1000,
			includeUnknownSeriesItems: true,
		});
		return (res.records ?? []) as QueueItemRecord[];
	}
	if (isRadarrClient(client)) {
		const res = await client.queue.get({ pageSize: 1000 });
		return (res.records ?? []) as QueueItemRecord[];
	}
	if (isLidarrClient(client)) {
		const res = await client.queue.get({
			pageSize: 1000,
			includeUnknownArtistItems: true,
		});
		return (res.records ?? []) as QueueItemRecord[];
	}
	if (isReadarrClient(client)) {
		const res = await client.queue.get({
			pageSize: 1000,
			includeUnknownAuthorItems: true,
		});
		return (res.records ?? []) as QueueItemRecord[];
	}
	return [];
}

const collectArrQueueFailures: Collector = async (app, userId, log) => {
	const instances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.serviceInstance.findMany({
			where: {
				enabled: true,
				userId,
				service: { in: [...LIBRARY_SERVICES_UPPER] },
			},
		}),
	);

	if (instances.length === 0) return [];

	const items: PulseItem[] = [];

	await Promise.all(
		instances.map(async (instance) => {
			const service = instance.service.toLowerCase() as QueueRetryService;
			// Runtime-safe: we filtered `service: { in: LIBRARY_SERVICES_UPPER }`
			// above, so the factory returns a Sonarr/Radarr/Lidarr/Readarr client.
			// TS can't narrow the generic across the Prisma boundary, hence the cast.
			const client = app.arrClientFactory.create(instance) as ArrClient;

			let raw: QueueItemRecord[];
			try {
				raw = await fetchRawQueue(client);
			} catch (error) {
				// collectArrSignals emits the unreachable signal separately —
				// don't duplicate here.
				log.warn({ err: error, instanceId: instance.id, service }, "pulse: queue fetch failed");
				return;
			}

			const classified: ClassifiedQueueItem[] = [];
			for (const r of raw) {
				const classification = classifyQueueItem(r);
				if (!classification) continue;
				const rawId = r.id ?? r.queueId ?? r.queueItemId;
				if (typeof rawId !== "number" && typeof rawId !== "string") continue;
				classified.push({
					id: rawId,
					title: extractQueueTitle(r, "Unknown download"),
					added: typeof r.added === "string" ? r.added : null,
					classification,
					errorMessage: toStringField(r.errorMessage ?? r.error) || null,
				});
			}

			if (classified.length === 0) return;

			// Priority ordering: failed first (higher severity signal), then
			// stuck; within each group, oldest first (items that have been
			// sitting longest are more likely to genuinely need attention).
			classified.sort((a, b) => {
				if (a.classification !== b.classification) {
					return a.classification === "failed" ? -1 : 1;
				}
				return (a.added ?? "").localeCompare(b.added ?? "");
			});

			const visible = classified.slice(0, QUEUE_FAILURE_CAP_PER_INSTANCE);
			const overflow = classified.length - visible.length;

			for (const item of visible) {
				const titleStr = truncateTitle(item.title);
				const tag = item.classification === "failed" ? "failed" : "stuck";
				const suffix = item.classification === "failed" ? "failed" : "warning";
				const detail =
					item.errorMessage ??
					(item.classification === "failed"
						? "Download failed"
						: "Download has a tracked-download warning");

				items.push({
					id: `queue-${tag}-${instance.id}-${item.id}`,
					severity: "warning",
					category: "operations",
					title: `${instance.label}: ${titleStr} (${suffix})`,
					detail: truncate(detail),
					actionUrl: "/dashboard",
					actionLabel: "View in queue",
					source: service,
					timestamp: item.added ?? now(),
					action: {
						kind: "queue.retry",
						target: {
							instanceId: instance.id,
							queueItemId: String(item.id),
							service,
						},
						label: "Retry",
						destructive: false,
					},
				});
			}

			if (overflow > 0) {
				// Rollup row — intentionally NO `action` field. Exposing a
				// Retry button here would have to be ambiguous ("retry
				// which one?") and the whole point of the cap is to keep
				// the row count honest. Operators navigate to the queue
				// page to deal with the overflow in batch.
				items.push({
					id: `queue-overflow-${instance.id}`,
					severity: "warning",
					category: "operations",
					title: `${instance.label}: +${overflow} more failed items`,
					detail: "Open the queue to retry or clean them up",
					actionUrl: "/dashboard",
					actionLabel: "View queue",
					source: service,
					timestamp: now(),
				});
			}
		}),
	);

	return items;
};

// ============================================================================
// 3. Seerr Circuit Breaker
// ============================================================================

const collectSeerrCircuitBreaker: Collector = async (app, userId) => {
	const seerrInstances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.serviceInstance.findMany({
			where: { enabled: true, userId, service: "SEERR" },
		}),
	);

	if (seerrInstances.length === 0) return [];

	const items: PulseItem[] = [];
	for (const instance of seerrInstances) {
		const state = app.seerrCircuitBreaker.getState(instance.id);
		if (state === "OPEN") {
			items.push({
				id: `seerr-circuit-${instance.id}`,
				severity: "critical",
				category: "health",
				title: `${instance.label} is unreachable`,
				detail: "Multiple recent failures — requests are being blocked",
				actionUrl: "/requests",
				actionLabel: "View requests",
				source: "seerr",
				timestamp: now(),
			});
		} else if (state === "HALF_OPEN") {
			items.push({
				id: `seerr-circuit-${instance.id}`,
				severity: "warning",
				category: "health",
				title: `${instance.label} is recovering`,
				detail: "Testing connectivity after recent failures",
				actionUrl: "/requests",
				actionLabel: "View requests",
				source: "seerr",
				timestamp: now(),
			});
		}
	}
	return items;
};

// ============================================================================
// 4. Cache Staleness (Plex / Tautulli / Jellyfin)
// ============================================================================

// Cache types the pulse-action dispatcher knows how to refresh. Must stay
// in sync with `pulseCacheTypeSchema` in @arr/shared and with the dispatcher
// branch in apps/api/src/lib/pulse/actions.ts. Stale cache rows for other
// cacheType values (e.g. "plex_episode") still emit a warning — just
// without an action button, so we don't ship a click the backend can't
// fulfil.
const REFRESHABLE_CACHE_TYPES = new Set<PulseCacheType>([
	"plex",
	"plex_episode",
	"tautulli",
	"jellyfin",
	"jellyfin_episode",
]);

function actionForCache(
	instanceId: string,
	cacheType: string,
	label = "Refresh now",
): PulseAction | undefined {
	if (!REFRESHABLE_CACHE_TYPES.has(cacheType as PulseCacheType)) return undefined;
	return {
		kind: "cache.refresh",
		target: { instanceId, cacheType: cacheType as PulseCacheType },
		label,
		destructive: false,
	};
}

function cacheSource(cacheType: string, instanceService: string): string {
	if (cacheType === "tautulli") return "tautulli";
	if (instanceService === "EMBY" && cacheType.startsWith("jellyfin")) return "emby";
	if (cacheType.startsWith("jellyfin")) return "jellyfin";
	return "plex";
}

function plexCacheUiCondition(
	cacheStatus: {
		lastResult: string;
		lastAttemptAt?: Date | null;
		lastAttemptResult?: string | null;
		lastRefreshedAt: Date;
	},
	newerFailedAttempt: boolean,
	evidence: PlexEvidenceSummary | undefined,
) {
	const running =
		evidence?.attemptState === "in_progress" ||
		(normalizePlexAttemptState(cacheStatus.lastAttemptResult) === "in_progress" &&
			cacheStatus.lastAttemptAt != null &&
			cacheStatus.lastAttemptAt.getTime() >= cacheStatus.lastRefreshedAt.getTime());
	const failed =
		evidence?.attemptState === "error" || cacheStatus.lastResult === "error" || newerFailedAttempt;
	const status: ProviderObservationStatus = running
		? {
				availability: "unavailable",
				evidence: "unknown",
				observedAt: null,
				ageSeconds: null,
				latestAttempt: "running",
				reasonCodes: ["no-publication", "refresh-running"],
			}
		: failed
			? {
					availability: "unavailable",
					evidence: "unknown",
					observedAt: null,
					ageSeconds: null,
					latestAttempt: "failed",
					reasonCodes: ["refresh-failed"],
				}
			: providerObservationStatusFromPlexEvidence(evidence);
	return projectProviderObservationUi(status).condition;
}

type OwnedJellyfinHealthSource = Awaited<
	ReturnType<typeof readOwnedJellyfinCacheHealthSources>
>[number];

// A stale episode publication can also have aged out of its library generation.
// Don't explain identity, invalid receipts or unknown failures as simple aging.
const RETAINED_EPISODE_REASONS = new Set<ProviderObservationReasonCode>([
	"publication-stale",
	"publication-superseded",
	"positive-only",
	"coverage-incomplete",
	"accepted-skips",
	"provider-limit",
]);

function projectJellyfinPulseItem(
	source: OwnedJellyfinHealthSource,
	observationNow: Date,
): PulseItem | null {
	const item = source.item;
	const status = item.providerStatus?.sources[0]?.status;
	const cacheType = item.cacheType;
	const episode = cacheType.endsWith("_episode");
	const provider = cacheType.startsWith("emby") ? "emby" : "jellyfin";
	const cacheLabel =
		cacheType === "jellyfin"
			? "Jellyfin"
			: cacheType === "jellyfin_episode"
				? "Jellyfin episodes"
				: cacheType === "emby"
					? "Emby"
					: "Emby episodes";
	const projection = status
		? projectProviderObservationUi(status)
		: { condition: "unavailable" as const };
	const coverage = source.watchCoverage;
	const incompleteWatch = coverage?.status === "available" && coverage.incompleteScopes > 0;
	const activeWatch =
		coverage?.status === "available" && !["idle", "failed"].includes(coverage.refreshPhase);
	const watchGap =
		incompleteWatch &&
		projection.condition !== "identity-action-required" &&
		projection.condition !== "retryable-failure" &&
		projection.condition !== "collecting";
	if (watchGap) {
		return {
			id: `cache-${provider}-watch-coverage-${item.instanceId}-${cacheType}`,
			severity: "info",
			category: "health",
			title: `${item.instanceName}: ${cacheLabel} watch observations have incomplete recorded coverage`,
			detail: activeWatch
				? "Watch refresh work is already active or unconfirmed; recorded values remain visible."
				: "Some watch observations were not verified. Recorded values remain visible.",
			actionUrl: "/settings",
			actionLabel: "View status",
			source: provider,
			timestamp: coverage.observedAt,
			...(!activeWatch
				? {
						action: actionForCache(
							item.instanceId,
							"jellyfin_episode",
							"Refresh watch observations",
						),
					}
				: {}),
		};
	}
	if (projection.condition === "current") return null;
	const details = {
		"informational-gap": {
			suffix: "cache has informational coverage gaps",
			detail: "Current mapped data remains available; some observations were not verified.",
			severity: "info" as const,
			actionLabel: "View status",
		},
		collecting: {
			suffix: "cache refresh is in progress",
			detail: "Cache collection is in progress.",
			severity: "info" as const,
			actionLabel: "View status",
		},
		"retryable-failure": {
			suffix: "cache refresh failed",
			detail: episode
				? "Check the library cache before retrying the episode refresh."
				: "Cache refresh did not complete.",
			severity: "warning" as const,
			actionLabel: "Check settings",
		},
		"identity-action-required": {
			suffix: "identity needs verification",
			detail: "Verify the service identity in Settings.",
			severity: "warning" as const,
			actionLabel: "Verify identity",
		},
		unavailable: {
			suffix: "cache evidence is unavailable",
			detail: "Cache evidence is unavailable.",
			severity: "warning" as const,
			actionLabel: "Check settings",
		},
	};
	let detail = details[projection.condition];
	if (
		projection.condition === "unavailable" &&
		episode &&
		status?.availability === "last-known" &&
		status.evidence !== "unknown" &&
		status.observedAt !== null &&
		status.reasonCodes.every((reason) => RETAINED_EPISODE_REASONS.has(reason))
	) {
		if (status.reasonCodes.includes("publication-stale")) {
			detail = {
				...details.unavailable,
				suffix: "cache is out of date",
				detail:
					status.evidence === "complete"
						? "The last saved episode scan had complete coverage."
						: "The last saved episode scan had incomplete coverage.",
			};
		} else if (
			status.evidence === "complete" &&
			status.reasonCodes.length === 1 &&
			status.reasonCodes[0] === "publication-superseded"
		) {
			detail = {
				...details.unavailable,
				suffix: "cache uses last-known evidence",
				detail: "Previous episode results were retained. A refresh needs current library evidence.",
				actionLabel: "View status",
			};
		}
	}
	const action =
		projection.condition === "retryable-failure" && !activeWatch
			? actionForCache(
					item.instanceId,
					cacheType === "emby"
						? "jellyfin"
						: cacheType === "emby_episode"
							? "jellyfin_episode"
							: cacheType,
					"Retry refresh",
				)
			: undefined;
	const itemCondition =
		projection.condition === "collecting"
			? "refreshing"
			: projection.condition === "retryable-failure" || projection.condition === "unavailable"
				? "error"
				: projection.condition;
	return {
		id: `cache-${provider}-${itemCondition}-${item.instanceId}-${cacheType}`,
		severity: detail.severity,
		category: "health",
		title: `${item.instanceName}: ${cacheLabel} ${detail.suffix}`,
		detail: detail.detail,
		actionUrl: "/settings",
		actionLabel: detail.actionLabel,
		source: provider,
		timestamp: item.lastRefreshedAt ?? source.fallbackObservedAt ?? observationNow.toISOString(),
		...(action ? { action } : {}),
	};
}

const TAUTULLI_PULSE_REASON_CODES = new Set<ProviderObservationReasonCode>([
	"no-publication",
	"identity-unverified",
	"identity-changed",
	"refresh-running",
	"refresh-failed",
	"publication-superseded",
	"receipt-invalid",
	"coverage-incomplete",
	"accepted-skips",
	"provider-limit",
	"provider-unavailable",
	"publication-stale",
	"rows-inconsistent",
	"positive-only",
	"unknown-failure",
]);

type OwnedTautulliObservation = NonNullable<
	Awaited<ReturnType<typeof readOwnedTautulliObservation>>
>;

function validTautulliStatus(status: ProviderObservationStatus): boolean {
	return (
		(status.availability === "current" ||
			status.availability === "partial" ||
			status.availability === "last-known" ||
			status.availability === "unavailable") &&
		((status.availability === "unavailable" && status.evidence === "unknown") ||
			(status.availability !== "unavailable" && status.evidence === "positive-only")) &&
		(status.latestAttempt === "idle" ||
			status.latestAttempt === "running" ||
			status.latestAttempt === "failed" ||
			status.latestAttempt === "successful") &&
		Array.isArray(status.reasonCodes) &&
		status.reasonCodes.every((reason) => TAUTULLI_PULSE_REASON_CODES.has(reason))
	);
}

function tautulliObservedAt(status: ProviderObservationStatus, fallback: Date): string {
	if (typeof status.observedAt === "string" && Number.isFinite(Date.parse(status.observedAt))) {
		return new Date(status.observedAt).toISOString();
	}
	return fallback.toISOString();
}

function tautulliReasonCodes(status: ProviderObservationStatus): string {
	return [...new Set(status.reasonCodes)].sort().join(", ");
}

function tautulliPositiveActivityLabel(count: number): string {
	return `${count} media item${count === 1 ? "" : "s"} with observed recent positive activity`;
}

function tautulliPositiveActivityAvailability(count: number): string {
	return `${tautulliPositiveActivityLabel(count)} ${count === 1 ? "is" : "are"} available`;
}

function tautulliPositiveActivityRemaining(count: number): string {
	return `${tautulliPositiveActivityLabel(count)} ${count === 1 ? "remains" : "remain"} available`;
}

function projectTautulliPulseItem(
	instance: { id: string; label: string; createdAt: Date },
	observation: OwnedTautulliObservation,
): PulseItem {
	const status = observation.providerStatus;
	const count = observation.rows.length;
	const timestamp = tautulliObservedAt(status, instance.createdAt);

	if (!validTautulliStatus(status)) {
		return {
			id: `cache-tautulli-unavailable-${instance.id}`,
			severity: "warning",
			category: "health",
			title: `${instance.label}: observations are unavailable`,
			detail: "Tautulli observations are unavailable (unknown-failure).",
			actionUrl: "/settings",
			actionLabel: "Check settings",
			source: "tautulli",
			timestamp,
		};
	}
	const projection = projectProviderObservationUi(status);
	if (projection.condition === "identity-action-required") {
		return {
			id: `cache-tautulli-identity-${instance.id}`,
			severity: "warning",
			category: "health",
			title: `${instance.label}: identity needs verification`,
			detail: "Verify the service identity in Settings.",
			actionUrl: "/settings",
			actionLabel: "Verify identity",
			source: "tautulli",
			timestamp,
		};
	}
	if (projection.condition === "retryable-failure") {
		return {
			id: `cache-tautulli-error-${instance.id}`,
			severity: "warning",
			category: "health",
			title: `${instance.label}: observation refresh failed`,
			detail: "Observation refresh did not complete.",
			actionUrl: "/settings",
			actionLabel: "Check settings",
			source: "tautulli",
			timestamp,
			...(actionForCache(instance.id, "tautulli", "Retry refresh")
				? { action: actionForCache(instance.id, "tautulli", "Retry refresh") }
				: {}),
		};
	}

	if (status.latestAttempt === "running") {
		return {
			id: `cache-tautulli-refreshing-${instance.id}`,
			severity: "info",
			category: "health",
			title: `${instance.label}: observation refresh is in progress`,
			detail:
				count > 0
					? `${tautulliPositiveActivityRemaining(count)} while the latest refresh is in progress.`
					: "No prior bounded positive observation is available yet.",
			actionUrl: "/settings",
			actionLabel: "View status",
			source: "tautulli",
			timestamp,
		};
	}

	if (
		(status.availability === "current" || status.availability === "partial") &&
		status.evidence === "positive-only"
	) {
		return {
			id: `cache-tautulli-partial-${instance.id}`,
			severity: "info",
			category: "health",
			title: `${instance.label}: Tautulli observed coverage is partial`,
			detail:
				count > 0
					? `${tautulliPositiveActivityAvailability(count)}; coverage is incomplete.`
					: "No media items with observed recent positive activity are available in this bounded window; coverage is incomplete.",
			actionUrl: "/settings",
			actionLabel: "View status",
			source: "tautulli",
			timestamp,
		};
	}

	if (status.availability === "last-known" && status.evidence === "positive-only") {
		return {
			id: `cache-tautulli-last-known-${instance.id}`,
			severity: "warning",
			category: "health",
			title: `${instance.label}: prior positive observations are not current`,
			detail:
				count > 0
					? `${tautulliPositiveActivityRemaining(count)}; the latest publication is not current.`
					: "The latest publication is not current; no bounded positive observation is available.",
			actionUrl: "/settings",
			actionLabel: "View status",
			source: "tautulli",
			timestamp,
		};
	}

	const reasons = tautulliReasonCodes(status) || "unknown-failure";
	return {
		id: `cache-tautulli-unavailable-${instance.id}`,
		severity: "warning",
		category: "health",
		title: `${instance.label}: observations are unavailable`,
		detail: `Tautulli observations are unavailable (${reasons}).`,
		actionUrl: "/settings",
		actionLabel: "Check settings",
		source: "tautulli",
		timestamp,
	};
}

const collectCacheStaleness: Collector = async (app, userId) => {
	const observationNow = new Date();
	const [cacheStatuses, tautulliInstances, jellyfinInstances, plexInstances] = await Promise.all([
		withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.cacheRefreshStatus.findMany({
				where: {
					instance: { userId, enabled: true },
					cacheType: { notIn: ["jellyfin", "jellyfin_episode", "tautulli"] },
				},
				include: { instance: { select: { label: true, service: true } } },
			}),
		),
		withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.serviceInstance.findMany({
				where: { userId, enabled: true, service: "TAUTULLI" },
				select: { id: true, label: true, createdAt: true },
			}),
		),
		withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.serviceInstance.findMany({
				where: {
					userId,
					enabled: true,
					service: { in: ["JELLYFIN", "EMBY"] },
				},
				select: { id: true, label: true, service: true, createdAt: true },
			}),
		),
		withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.serviceInstance.findMany({
				where: { userId, enabled: true, service: "PLEX" },
				select: { id: true, label: true },
			}),
		),
	]);
	const jellyfinHealthSources = await withIsolatedRuntimePrismaBulkReadClient(
		app.prisma,
		(prisma) =>
			readOwnedJellyfinCacheHealthSources({
				prisma,
				userId,
				instances: jellyfinInstances as JellyfinCacheHealthInstance[],
				now: observationNow,
				maxAgeMs: DEFAULT_JELLYFIN_CACHE_HEALTH_MAX_AGE_MS,
			}),
		{ lease: "phase" },
	);

	const parentObservations = new Map<
		string,
		Awaited<ReturnType<typeof loadUserGenerationObservations>>[number]
	>();
	const plexEvidenceByStatus = new Map<
		string,
		Awaited<ReturnType<typeof loadUserGenerationObservations>>[number]["evidence"]
	>();
	if (cacheStatuses.some((status) => status.cacheType === "plex")) {
		for (const evidence of await withIsolatedRuntimePrismaBulkReadClient(
			app.prisma,
			(prisma) => loadUserGenerationObservations(prisma, { userId }),
			{ lease: "phase" },
		)) {
			if (evidence.instanceId) {
				plexEvidenceByStatus.set(`${evidence.instanceId}:plex`, evidence.evidence);
				parentObservations.set(evidence.instanceId, evidence);
			}
		}
	}
	for (const status of cacheStatuses) {
		if (status.cacheType !== "plex_episode") continue;
		const evidence = await withIsolatedRuntimePrismaBulkReadClient(
			app.prisma,
			(prisma) =>
				getPublishedEpisodeGenerationObservation(prisma, {
					userId,
					instanceId: status.instanceId,
				}),
			{ lease: "phase" },
		);
		plexEvidenceByStatus.set(`${status.instanceId}:plex_episode`, evidence.evidence);
	}

	const items: PulseItem[] = [];
	const staleThreshold = Date.now() - STALE_CACHE_HOURS * 60 * 60 * 1000;
	for (const source of jellyfinHealthSources) {
		const item = projectJellyfinPulseItem(source, observationNow);
		if (item) items.push(item);
	}

	for (const status of cacheStatuses) {
		const label = status.instance.label;
		const cacheLabels: Record<string, string> = {
			plex: "Plex",
			tautulli: "Tautulli",
			plex_episode: "Plex episodes",
			jellyfin: "Jellyfin",
			jellyfin_episode: "Jellyfin episodes",
			jellyfin_episode_positive: "Jellyfin episode watch",
		};
		const embyCacheLabels: Record<string, string> = {
			jellyfin_episode: "Emby episodes",
			jellyfin_episode_positive: "Emby episode watch",
		};
		const cacheLabel =
			status.instance.service === "EMBY" && status.cacheType.startsWith("jellyfin")
				? (embyCacheLabels[status.cacheType] ?? "Emby")
				: (cacheLabels[status.cacheType] ?? status.cacheType);
		const newerFailedAttempt =
			status.lastAttemptResult === "error" &&
			status.lastAttemptAt != null &&
			status.lastAttemptAt.getTime() > status.lastRefreshedAt.getTime();
		let effectiveResult =
			status.lastResult === "success" && (newerFailedAttempt || status.lastErrorMessage !== null)
				? "error"
				: status.lastResult;
		let effectiveError = status.lastAttemptErrorMessage ?? status.lastErrorMessage;
		const plexEvidence =
			status.cacheType === "plex" || status.cacheType === "plex_episode"
				? plexEvidenceByStatus.get(`${status.instanceId}:${status.cacheType}`)
				: undefined;
		if (status.cacheType === "plex" || status.cacheType === "plex_episode") {
			const evidence = plexEvidence;
			if (evidence?.attemptState === "in_progress") {
				effectiveResult = "in_progress";
				effectiveError =
					"Current Plex values are unavailable while the latest cache refresh is in progress.";
			} else if (status.lastResult === "success" && evidence?.publicationLevel === "unavailable") {
				effectiveResult = "error";
				effectiveError = `Published Plex evidence is unavailable (${evidence.reasonCodes.join(", ")})`;
			} else if (
				status.lastResult === "success" &&
				(evidence?.publicationLevel === "positive-only" || evidence?.completeness === "partial")
			) {
				effectiveResult = "informational";
				const metadata = decodePlexGenerationMetadata(status.generationMetadata);
				if (status.cacheType === "plex" && metadata.ok && metadata.metadata.version === 4) {
					effectiveError = [
						"publicationLevel: positive-only",
						`observedItemCount: ${metadata.metadata.itemCount}`,
						`partialReasons: ${metadata.metadata.partialReasons
							.map((reason) => `${reason.code}=${reason.count}`)
							.join(", ")}`,
					].join("; ");
				} else if (status.cacheType === "plex_episode") {
					const episodeMetadata = decodePlexPositiveEpisodeGenerationMetadata(
						status.generationMetadata,
					);
					if (episodeMetadata.ok) {
						effectiveError = [
							"publicationLevel: positive-only",
							`observedItemCount: ${episodeMetadata.metadata.itemCount}`,
							`partialReasons: ${episodeMetadata.metadata.partialReasons
								.map((reason) => `${reason.code}=${reason.count}`)
								.join(", ")}`,
						].join("; ");
					}
				}
			} else if (status.lastResult === "success" && !evidence) {
				effectiveResult = "error";
				effectiveError = "Published Plex evidence is unavailable (missing_status)";
			}
		}
		const effectiveTimestamp = status.lastAttemptAt ?? status.lastRefreshedAt;
		const plexCondition =
			status.cacheType === "plex" || status.cacheType === "plex_episode"
				? plexCacheUiCondition(status, newerFailedAttempt, plexEvidence)
				: undefined;
		if (plexCondition === "collecting") effectiveResult = "in_progress";
		else if (plexCondition === "retryable-failure") effectiveResult = "error";
		else if (plexCondition === "informational-gap") effectiveResult = "informational";
		else if (plexCondition === "unavailable") effectiveResult = "unavailable";

		if (effectiveResult === "in_progress") {
			items.push({
				id: `cache-refreshing-${status.id}`,
				severity: "info",
				category: "health",
				title: `${label}: ${cacheLabel} cache refresh is in progress`,
				detail:
					effectiveError ??
					"Current Plex values are unavailable while the latest cache refresh is in progress.",
				actionUrl: "/settings",
				actionLabel: "View status",
				source: cacheSource(status.cacheType, status.instance.service),
				timestamp: effectiveTimestamp.toISOString(),
			});
		} else if (effectiveResult === "error") {
			const action = actionForCache(status.instanceId, status.cacheType, "Retry refresh");
			items.push({
				id: `cache-error-${status.id}`,
				severity: "warning",
				category: "health",
				title: `${label}: ${cacheLabel} cache refresh failed`,
				detail: "Cache refresh did not complete.",
				actionUrl: "/settings",
				actionLabel: "Check settings",
				source: cacheSource(status.cacheType, status.instance.service),
				timestamp: effectiveTimestamp.toISOString(),
				...(action ? { action } : {}),
			});
		} else if (effectiveResult === "unavailable") {
			items.push({
				id: `cache-unavailable-${status.id}`,
				severity: "warning",
				category: "health",
				title: `${label}: ${cacheLabel} cache evidence is unavailable`,
				detail: "Cache evidence is unavailable.",
				actionUrl: "/settings",
				actionLabel: "Check settings",
				source: cacheSource(status.cacheType, status.instance.service),
				timestamp: effectiveTimestamp.toISOString(),
			});
		} else if (effectiveResult === "partial" || effectiveResult === "informational") {
			const parent =
				status.cacheType === "plex" &&
				status.lastRefreshedAt.getTime() >= staleThreshold &&
				parentObservations.get(status.instanceId);
			const coverage = parent && projectPlexCacheCoverage(status, parent);
			items.push({
				id: `cache-partial-${status.id}`,
				severity: "info",
				category: "health",
				title: `${label}: ${cacheLabel} cache has informational coverage gaps`,
				detail: coverage
					? describePlexCacheCoverage(coverage)
					: "Current mapped data remains available; some provider coverage is bounded.",
				actionUrl: "/settings",
				actionLabel: "View status",
				source: cacheSource(status.cacheType, status.instance.service),
				timestamp: effectiveTimestamp.toISOString(),
			});
		} else if (status.lastRefreshedAt.getTime() < staleThreshold) {
			const hoursAgo = Math.round(
				(Date.now() - status.lastRefreshedAt.getTime()) / (60 * 60 * 1000),
			);
			const action = actionForCache(status.instanceId, status.cacheType);
			items.push({
				id: `cache-stale-${status.id}`,
				severity: "warning",
				category: "health",
				title: `${label}: ${cacheLabel} cache is stale`,
				detail: `Last refreshed ${hoursAgo} hours ago`,
				actionUrl: "/settings",
				actionLabel: "Check settings",
				source: cacheSource(status.cacheType, status.instance.service),
				timestamp: status.lastRefreshedAt.toISOString(),
				...(action ? { action } : {}),
			});
		}
	}

	for (const instance of plexInstances) {
		const actionUrl = `/library?inventoryInstanceId=${encodeURIComponent(instance.id)}&inventoryDomain=library&inventoryMetadataFilter=missing-tmdb#media-server-inventory`;
		let inventory: Awaited<ReturnType<typeof readNativeInventoryPage>> | { status: "unavailable" };
		try {
			inventory = await withIsolatedRuntimePrismaBulkReadClient(
				app.prisma,
				(prisma) =>
					readNativeInventoryPage(prisma, {
						userId,
						instanceId: instance.id,
						domain: "library",
						limit: 1,
						now: observationNow,
					}),
				{ lease: "phase" },
			);
		} catch {
			inventory = { status: "unavailable" };
		}
		if (inventory.status !== "available") {
			items.push({
				id: `plex-native-metadata-unavailable-${instance.id}`,
				severity: "warning",
				category: "health",
				title: `${instance.label}: Plex inventory is unavailable`,
				detail: "Published Plex inventory is unavailable; metadata status is unknown.",
				actionUrl: "/library#media-server-inventory",
				actionLabel: "View inventory",
				source: "plex",
				timestamp: observationNow.toISOString(),
			});
			continue;
		}
		if (inventory.itemCount < 1) continue;
		if (inventory.itemCount > MAX_CONNECTION_ITEMS) {
			items.push({
				id: `plex-native-metadata-filter-unavailable-${instance.id}`,
				severity: "warning",
				category: "health",
				title: `${instance.label}: Plex metadata filter is unavailable`,
				detail:
					"Published Plex inventory exceeds the bounded metadata filter; metadata status is unknown.",
				actionUrl: "/library#media-server-inventory",
				actionLabel: "View inventory",
				source: "plex",
				timestamp: inventory.observedAt.toISOString(),
			});
			continue;
		}
		const isCurrent = inventory.freshness === "current";
		items.push({
			id: `plex-native-metadata-${instance.id}`,
			severity: "info",
			category: "health",
			title: `${instance.label}: Plex metadata review`,
			detail: isCurrent
				? "Open the published Plex library's bounded missing-TMDb filter."
				: "Open the last-known Plex library's bounded missing-TMDb filter; current coverage is unknown.",
			actionUrl,
			actionLabel: "Review inventory",
			source: "plex",
			timestamp: inventory.observedAt.toISOString(),
		});
	}

	for (const instance of tautulliInstances) {
		const observation = await withIsolatedRuntimePrismaBulkReadClient(
			app.prisma,
			(prisma) =>
				readOwnedTautulliObservation(prisma, {
					userId,
					instanceId: instance.id,
				}),
			{ lease: "phase" },
		);
		if (!observation) continue;
		items.push(projectTautulliPulseItem(instance, observation));
	}
	return items;
};

// ============================================================================
// 5. Validation Health
// ============================================================================

const collectValidationHealth: Collector = async () => {
	const health = integrationHealth.getAll();
	const items: PulseItem[] = [];

	for (const [name, integration] of Object.entries(health.integrations)) {
		if (integration.totals.total === 0) continue; // No data — skip

		const displayName = name.charAt(0).toUpperCase() + name.slice(1);

		if (integration.state === "failing") {
			items.push({
				id: `validation-${name}`,
				severity: "critical",
				category: "health",
				title: `${displayName} validation failing`,
				detail: `${integration.consecutiveFailures} consecutive failures`,
				actionUrl: "/settings#system",
				actionLabel: "View validation health",
				source: "system",
				timestamp: integration.lastFailureAt ?? now(),
			});
		} else if (integration.state === "degraded") {
			items.push({
				id: `validation-${name}`,
				severity: "warning",
				category: "health",
				title: `${displayName} validation degraded`,
				detail: `${integration.consecutiveFailures} recent failure(s)`,
				actionUrl: "/settings#system",
				actionLabel: "View validation health",
				source: "system",
				timestamp: integration.lastFailureAt ?? now(),
			});
		}
	}
	return items;
};

// ============================================================================
// 6. Library Insight Counts
// ============================================================================

const collectLibraryInsightCounts: Collector = async (app, userId) => {
	// Check which services are available for correlation
	const instances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.serviceInstance.findMany({
			where: { enabled: true, userId },
			select: { service: true },
		}),
	);

	const hasArr = instances.some((i) =>
		(ARR_SERVICES_UPPER as readonly string[]).includes(i.service),
	);

	if (!hasArr) return [];

	// Cutoff-unmet is a pure ARR concept — no Plex/Seerr dependency
	const count = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.libraryCache.count({
			where: {
				instance: { userId },
				hasFile: true,
				cutoffUnmet: true,
			},
		}),
	);

	if (count === 0) return [];

	return [
		{
			id: "library-cutoff-unmet",
			severity: "info" as const,
			category: "quality" as const,
			title: `${count} item${count === 1 ? "" : "s"} below quality cutoff`,
			detail: "Quality upgrades available in your library",
			actionUrl: "/library?quality=cutoff-unmet",
			actionLabel: "View in library",
			source: "library",
			timestamp: now(),
		},
	];
};

// ============================================================================
// 7. Hunt Failures (last 24h)
// ============================================================================

const collectHuntFailures: Collector = async (app, userId) => {
	const hasConfigs = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.huntConfig.count({
			where: { instance: { userId } },
		}),
	);
	if (hasConfigs === 0) return [];

	const since = new Date(Date.now() - FAILURE_LOOKBACK_MS);
	const failures = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.huntLog.findMany({
			where: {
				instance: { userId },
				status: "error",
				startedAt: { gte: since },
			},
			include: { instance: { select: { label: true, service: true } } },
			orderBy: { startedAt: "desc" },
			take: 5,
		}),
	);

	return failures.map((f) => ({
		id: `hunt-error-${f.id}`,
		severity: "warning" as const,
		category: "operations" as const,
		title: `${f.instance.label}: Hunt failed`,
		detail: f.message ?? "Unknown error during content hunt",
		actionUrl: "/hunting",
		actionLabel: "View hunting",
		source: f.instance.service.toLowerCase(),
		timestamp: f.startedAt.toISOString(),
	}));
};

// ============================================================================
// 8. Queue Cleaner Failures (last 24h)
// ============================================================================

const collectQueueCleanerFailures: Collector = async (app, userId) => {
	const hasConfigs = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.queueCleanerConfig.count({
			where: { instance: { userId } },
		}),
	);
	if (hasConfigs === 0) return [];

	const since = new Date(Date.now() - FAILURE_LOOKBACK_MS);
	const failures = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.queueCleanerLog.findMany({
			where: {
				instance: { userId },
				status: "error",
				startedAt: { gte: since },
			},
			include: { instance: { select: { label: true, service: true } } },
			orderBy: { startedAt: "desc" },
			take: 5,
		}),
	);

	return failures.map((f) => ({
		id: `cleaner-error-${f.id}`,
		severity: "warning" as const,
		category: "operations" as const,
		title: `${f.instance.label}: Queue cleaner failed`,
		detail: f.message ?? "Unknown error during queue cleanup",
		actionUrl: "/queue-cleaner",
		actionLabel: "View queue cleaner",
		source: f.instance.service.toLowerCase(),
		timestamp: f.startedAt.toISOString(),
	}));
};

// ============================================================================
// 9. TRaSH Sync Failures (most recent per instance)
// ============================================================================

const collectTrashSyncFailures: Collector = async (app, userId) => {
	// Get the most recent sync per instance
	const recentSyncs = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.trashSyncHistory.findMany({
			where: { userId },
			orderBy: { startedAt: "desc" },
			distinct: ["instanceId"],
			include: { instance: { select: { label: true } } },
			take: 20,
		}),
	);

	if (recentSyncs.length === 0) return [];

	return recentSyncs
		.filter((s) => s.status === "FAILED")
		.map((s) => ({
			id: `trash-sync-${s.id}`,
			severity: "warning" as const,
			category: "operations" as const,
			title: `${s.instance.label}: TRaSH sync failed`,
			detail: s.errorLog
				? s.errorLog.slice(0, 120)
				: "Profile sync failed — check TRaSH guide settings",
			actionUrl: "/trash-guides",
			actionLabel: "View TRaSH guides",
			source: "trash",
			timestamp: s.startedAt.toISOString(),
		}));
};

// ============================================================================
// 10. Scheduler Health
// ============================================================================
//
// Surfaces background jobs that genuinely need operator attention.
//
// Two rules:
//   - `disabled: true` with a non-empty `disabledReason` → warning for failures.
//     An intentional Hunting pause is informational and has no Enable action.
//   - `consecutiveFailures >= 2` → warning. A single failure may be a
//     transient blip (network hiccup, momentary ARR restart); two in a row
//     is a pattern worth surfacing.
//
// When a job is both disabled and failing, we emit only the disabled item —
// it's the root cause; showing both would be duplicate noise.
//
// Healthy / idle jobs emit nothing. Failure severity stays at `warning`
// because the registry does not track whether a job is operationally critical.

const FAILING_THRESHOLD = 2;
const DETAIL_MAX_LENGTH = 140;

function truncate(text: string, max = DETAIL_MAX_LENGTH): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Schedulers the pulse-action dispatcher knows how to re-enable. Must stay
// in sync with `schedulerJobIdSchema` in @arr/shared and with the dispatcher
// branch in apps/api/src/lib/pulse/actions.ts. A disabled scheduler whose
// id is not in this set still emits a warning — just without an action.
const ENABLEABLE_JOB_IDS = new Set<SchedulerJobId>(["hunting", "queue-cleaner"]);

function actionForDisabledScheduler(jobId: string): PulseAction | undefined {
	if (!ENABLEABLE_JOB_IDS.has(jobId as SchedulerJobId)) return undefined;
	return {
		kind: "scheduler.enable",
		target: { jobId: jobId as SchedulerJobId },
		label: "Enable",
		destructive: false,
	};
}

const deviceHistoryPauseDetails = {
	"history-incomplete": "The 30-day session history could not verify whether a device is new.",
	"history-scan-limit":
		"The 30-day session history reached its scan limit before it could be verified.",
	"history-read-failed": "The 30-day session history could not be read.",
};

const collectSchedulerHealth: Collector = async (app) => {
	// Scheduler state is a process-global registry — all jobs are system-wide
	// (backup, library-sync, trash-sync, etc.), not per-user. arr-dashboard is
	// a single-admin self-hosted app (see docs/DEVELOPMENT.md), so the one operator
	// should see every job's health. If this ever becomes multi-user, this
	// collector needs per-user gating or the registry needs userId tracking.
	const jobs = app.schedulerRegistry.list();
	const items: PulseItem[] = [];
	const pause = app.getNewDeviceHistoryPause?.();
	if (pause) {
		const id = "new-device-history-paused";
		items.push({
			id,
			severity: "warning",
			category: "operations",
			title: "New-device alerts are paused",
			detail: deviceHistoryPauseDetails[pause.reason],
			actionUrl: `/pulse#${id}`,
			actionLabel: "View in Pulse",
			source: "system",
			timestamp: pause.observedAt,
		});
	}

	for (const job of jobs) {
		// Rule 1: disabled with a meaningful reason takes precedence.
		if (job.disabled) {
			if (!job.disabledReason) continue; // Defensive: no reason → nothing actionable to say.
			const id = `scheduler-disabled-${job.id}`;
			const huntingPause = job.id === "hunting" ? getHuntingSearchPauseReason() : null;
			const intentionallyPaused = job.disabledReason === huntingPause;
			const huntingInitializationFailed =
				job.id === "hunting" && app.huntingSchedulerEnabled === false;
			const action =
				huntingPause || huntingInitializationFailed
					? undefined
					: actionForDisabledScheduler(job.id);
			items.push({
				id,
				severity: intentionallyPaused ? "info" : "warning",
				category: "operations",
				title: intentionallyPaused ? "Hunting searches are paused" : `${job.label} is disabled`,
				detail: truncate(job.disabledReason),
				// /settings has no scheduler surface. Deep-link to /pulse with
				// the item id as a hash so the operator lands directly on the
				// matching row (pulse-client.tsx scrolls + highlights on hash)
				// instead of having to hunt in the full feed.
				actionUrl: `/pulse#${id}`,
				actionLabel: "View in Pulse",
				source: "system",
				timestamp: job.lastFailureAt ?? now(),
				...(action ? { action } : {}),
			});
			continue;
		}

		// Rule 2: repeated recent failures.
		if (job.consecutiveFailures >= FAILING_THRESHOLD) {
			const errorHint = job.lastError ? ` — last error: ${job.lastError}` : "";
			const id = `scheduler-failing-${job.id}`;
			items.push({
				id,
				severity: "warning",
				category: "operations",
				title: `${job.label} is failing`,
				detail: truncate(`${job.consecutiveFailures} consecutive failures${errorHint}`),
				actionUrl: `/pulse#${id}`,
				actionLabel: "View in Pulse",
				source: "system",
				timestamp: job.lastFailureAt ?? now(),
			});
		}
	}

	return items;
};

// ============================================================================
// 11. Cleanup Opportunities
// ============================================================================

const collectCleanupOpportunities: Collector = async (app, userId, _log) => {
	const config = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
		prisma.libraryCleanupConfig.findFirst({
			where: { userId },
			select: {
				enabled: true,
				rules: { where: { enabled: true }, select: { id: true } },
				logs: {
					where: { status: "completed" },
					orderBy: { startedAt: "desc" },
					take: 1,
					select: { itemsFlagged: true, itemsEvaluated: true, startedAt: true },
				},
			},
		}),
	);

	if (!config) return [];

	const items: PulseItem[] = [];
	const ruleCount = config.rules.length;
	const lastLog = config.logs[0];

	// Cleanup disabled but rules exist
	if (!config.enabled && ruleCount > 0) {
		items.push({
			id: "cleanup-disabled",
			severity: "info",
			category: "quality",
			title: "Library cleanup is paused",
			detail: `${ruleCount} rule${ruleCount === 1 ? "" : "s"} configured but cleanup is disabled`,
			actionUrl: "/library-cleanup",
			actionLabel: "Review cleanup",
			source: "cleanup",
			timestamp: now(),
		});
	}

	// Last run flagged items
	if (lastLog && lastLog.itemsFlagged > 0) {
		items.push({
			id: "cleanup-items-flagged",
			severity: "info",
			category: "quality",
			title: `${lastLog.itemsFlagged} item${lastLog.itemsFlagged === 1 ? "" : "s"} match cleanup rules`,
			detail: `Found in last run (${lastLog.itemsEvaluated} evaluated)`,
			actionUrl: "/library-cleanup",
			actionLabel: "Review in cleanup",
			source: "cleanup",
			timestamp: lastLog.startedAt.toISOString(),
		});
	}

	// No rules configured but has a meaningful library
	if (ruleCount === 0) {
		const libraryCount = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.libraryCache.count({
				where: { instance: { userId } },
			}),
		);
		if (libraryCount > 50) {
			items.push({
				id: "cleanup-no-rules",
				severity: "info",
				category: "quality",
				title: "No cleanup rules configured",
				detail: `${libraryCount} items in library — templates available to get started`,
				actionUrl: "/library-cleanup",
				actionLabel: "Set up cleanup",
				source: "cleanup",
				timestamp: now(),
			});
		}
	}

	return items;
};

// ============================================================================
// Byte formatting utility
// ============================================================================

function formatBytes(bytes: number): string {
	if (bytes === 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	const value = bytes / 1024 ** i;
	return `${value.toFixed(i > 1 ? 1 : 0)} ${units[i]!}`;
}

// ============================================================================
// Exported: all collectors
// ============================================================================

// Exported for testing
export {
	collectArrQueueFailures,
	collectArrSignals,
	collectCacheStaleness,
	collectCleanupOpportunities,
	collectMediaServerReachability,
	collectSchedulerHealth,
};

// `collectQuiSignals` is declared after this block; re-exported below.

// ============================================================================
// 12. qui Seeding Health Domain (Phase 2.1b)
// ============================================================================
//
// Emits a single ROLLUP attention row per qui instance, NOT one row per
// disconnected qBit. The rollup uses the 5-state domain taxonomy
// (`domain-status-taxonomy.md`): healthy state emits nothing (Pulse is
// attention-only), `degraded` emits a warning rollup ("X of Y qBittorrent
// instances disconnected"), `offline` emits a critical rollup ("qui
// unreachable"). Settings → Services renders the per-instance
// `DomainStatusBadge` for the healthy case via `service-instance-card.tsx`.
//
// Pre-2.1b this emitted N per-qbit items, which scaled poorly: 3 qui × 5
// qBit each = 15 individual rows competing for attention with genuinely
// distinct problems elsewhere in the system. The rollup respects the
// operator's attention budget.
const collectQuiSignals: Collector = async (app, userId, log) => {
	const instances = await listQuiInstances(app, userId);

	if (instances.length === 0) return [];

	const items: PulseItem[] = [];

	// Webhook-drop signal: a failed QuiEventLog insert returns an error to qUI
	// and records a best-effort `qui_webhook_dropped` activity row. Sender
	// retries are not guaranteed. Surface as Pulse so the operator
	// sees the gap on their health dashboard, not just in pino logs.
	// Window: last 24h, matches the activity log retention floor.
	try {
		const dropCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
		const droppedCount = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.quiActivityLog.count({
				where: {
					userId,
					eventType: "qui_webhook_dropped",
					createdAt: { gte: dropCutoff },
				},
			}),
		);
		if (droppedCount > 0) {
			items.push({
				id: "qui-webhook-drops",
				severity: droppedCount >= 10 ? "critical" : "warning",
				category: "health",
				title: `${droppedCount} qui webhook event${droppedCount === 1 ? "" : "s"} dropped in the last 24h`,
				detail:
					"The dashboard couldn't persist these webhook deliveries. Failed saves return an error to qUI; sender retries are not guaranteed. Check the activity feed and arr-dashboard logs for persistence failure details.",
				actionUrl: "/qui-activity",
				actionLabel: "View qui Activity → Activity feed → qui_webhook_dropped",
				source: "qui",
				timestamp: new Date().toISOString(),
			});
		}
	} catch (countErr) {
		// Pulse collectors must be non-fatal — a count failure here just
		// means the operator won't see the drop signal this tick.
		log.warn(
			{ err: countErr, userId },
			"pulse: qui webhook-drop count failed; continuing without that signal",
		);
	}

	await Promise.all(
		instances.map(async (instance) => {
			try {
				const client = createQuiClient(app, instance);
				const qbitInstances = await client.listInstances();

				const totalQbit = qbitInstances.length;
				const disconnected = qbitInstances.filter((q) => !q.connected);

				// Healthy state: don't emit. Pulse is attention-only.
				if (disconnected.length === 0) return;

				// Degraded: some qBit disconnected, but qui itself is reachable.
				items.push({
					id: `qui-degraded-${instance.id}`,
					severity: "warning",
					category: "health",
					title: `${instance.label}: ${disconnected.length} of ${totalQbit} qBittorrent instances disconnected`,
					detail:
						disconnected.length === totalQbit
							? "All qBittorrent instances behind this qui are offline"
							: `qui itself is reachable; some qBittorrent instances need attention: ${disconnected.map((q) => q.name).join(", ")}`,
					actionUrl: "/settings#services",
					actionLabel: "Check connection",
					source: "qui",
					timestamp: new Date().toISOString(),
				});
			} catch (error) {
				// Distinguish three error classes so operators don't chase the
				// wrong rabbit hole during incidents:
				//
				// 1. `QuiInstanceUnreachableError` / `QuiApiError` — the documented
				//    qui transport contract. Real "qui unreachable" attention row.
				//
				// 2. Anything else (most importantly `app.encryptor.decrypt()`
				//    throwing on bad ciphertext or rotated `ENCRYPTION_KEY`) — NOT
				//    a qui networking issue. Surface as a config attention row so
				//    operators don't waste time on qui logs / network checks when
				//    the real fix is local config.
				const isQuiTransportError =
					error instanceof QuiInstanceUnreachableError || error instanceof QuiApiError;

				if (isQuiTransportError) {
					log.warn({ err: error, instanceId: instance.id }, "pulse: qui instance unreachable");
					items.push({
						id: `qui-offline-${instance.id}`,
						severity: "critical",
						category: "health",
						title: `${instance.label} is unreachable`,
						detail: "Could not connect to qui instance",
						actionUrl: "/settings#services",
						actionLabel: "Check connection",
						source: "qui",
						timestamp: new Date().toISOString(),
					});
				} else {
					// Local-config / programmer-error path. ENCRYPTION_KEY mismatch,
					// stale ciphertext after a key rotation, Prisma issues calling
					// listQuiInstances, etc. Distinct attention row + ERROR-level log.
					log.error(
						{ err: error, instanceId: instance.id, instanceLabel: instance.label },
						"pulse: qui collector hit local-config error (not a qui networking issue)",
					);
					items.push({
						id: `qui-config-error-${instance.id}`,
						severity: "critical",
						category: "health",
						title: `${instance.label}: configuration error`,
						detail:
							"qui instance config could not be used (likely encryption key mismatch or stale credential). Re-saving the qui API key in Settings → Services usually fixes this.",
						actionUrl: "/settings#services",
						actionLabel: "Re-save credentials",
						source: "qui",
						timestamp: new Date().toISOString(),
					});
				}
			}
		}),
	);

	return items;
};

export type { Collector };
// Test re-exports — collectQuiSignals + the Collector type alias.
export { collectQuiSignals };

export const pulseCollectors: Collector[] = [
	collectArrSignals,
	collectMediaServerReachability,
	collectArrQueueFailures,
	collectSeerrCircuitBreaker,
	collectCacheStaleness,
	collectValidationHealth,
	collectLibraryInsightCounts,
	collectHuntFailures,
	collectQueueCleanerFailures,
	collectTrashSyncFailures,
	collectSchedulerHealth,
	collectCleanupOpportunities,
	collectQuiSignals,
];
