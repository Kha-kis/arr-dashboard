/**
 * Pulse Action Dispatcher
 *
 * Maps a validated {@link PulseAction} envelope (parsed from the
 * `POST /pulse/:id/action` request body) to the existing service call
 * that actually effects the change — no new backend capability is
 * introduced here.
 *
 * Error contract:
 * - `InstanceNotFoundError` (404) — target instance missing or not owned by user
 * - `AppValidationError` (400)    — target instance exists but is the wrong service type
 * - `ConflictError` (409)         — action is already satisfied (scheduler already running)
 *
 * All three error classes map to their status codes via the centralized
 * error handler in `server.ts`, so the route handler just re-throws.
 */

import type { PulseAction, PulseCacheType, QueueRetryService, SchedulerJobId } from "@arr/shared";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import {
	isLidarrClient,
	isRadarrClient,
	isReadarrClient,
	isSonarrClient,
} from "../arr/client-helpers.js";
import { requireEnabledInstance } from "../arr/instance-helpers.js";
import { parseQueueId } from "../dashboard/queue-utils.js";
import { AppValidationError, ConflictError, InstanceNotFoundError } from "../errors.js";
import { getHuntingSearchPauseReason } from "../hunting/command-pause.js";
import { getHuntingScheduler } from "../hunting/scheduler.js";
import { refreshOwnedJellyfinCacheWithAttempt } from "../jellyfin/jellyfin-cache-refresher.js";
import { runJellyfinCacheRefreshSingleFlightWithAttempt } from "../jellyfin/jellyfin-cache-singleflight.js";
import { refreshOwnedPlexCacheWithAttempt } from "../plex/plex-refresh-orchestration.js";
import { startProviderCacheRefreshInBackground } from "../provider-observation/background-cache-refresh.js";
import { getQueueCleanerScheduler } from "../queue-cleaner/scheduler.js";
import type {
	EpisodeRefreshProvider,
	FastifyWithEpisodeRefreshScheduler,
} from "../services/episode-refresh-scheduler-bridge.js";
import type { FastifyWithLibraryRefreshRecovery } from "../services/library-refresh-recovery.js";
import {
	claimProviderCacheRefreshAttempt,
	type ProviderCacheRefreshAttempt,
} from "../services/provider-cache-status.js";
import { createProviderPublicationAuthority } from "../services/provider-identity-guard.js";
import { findOwnedEnabledTautulliInstance } from "../tautulli/tautulli-cache-authority.js";
import { refreshOwnedTautulliCacheWithAttempt } from "../tautulli/tautulli-cache-refresher.js";

export interface PulseActionResult {
	status: "ok";
	detail?: string;
	/**
	 * Optional promise resolving when any fire-and-forget background task
	 * kicked off by the dispatcher completes. The HTTP route handler
	 * **ignores** this — it returns 200 as soon as the dispatcher returns.
	 * Tests await it to verify post-refresh state without polling.
	 *
	 * Only populated by cache.refresh today; scheduler.enable and
	 * queue.retry complete synchronously within the request.
	 */
	backgroundTask?: Promise<void>;
}

/**
 * Dispatch a Pulse action to the corresponding service call.
 *
 * Callers must pre-validate `action` against `pulseActionSchema` from
 * `@arr/shared` — the `switch` below relies on the discriminated union
 * narrowing, not runtime validation.
 */
export async function dispatchPulseAction(
	app: FastifyInstance,
	userId: string,
	action: PulseAction,
	log: FastifyBaseLogger,
): Promise<PulseActionResult> {
	switch (action.kind) {
		case "scheduler.enable":
			return dispatchSchedulerEnable(app, action.target.jobId, log);
		case "cache.refresh":
			return dispatchCacheRefresh(
				app,
				userId,
				action.target.instanceId,
				action.target.cacheType,
				log,
			);
		case "queue.retry":
			return dispatchQueueRetry(
				app,
				userId,
				action.target.instanceId,
				action.target.queueItemId,
				action.target.service,
				log,
			);
	}
}

// ---------------------------------------------------------------------------
// scheduler.enable
// ---------------------------------------------------------------------------
//
// Single-admin architecture — the scheduler is global, not per-user, so no
// ownership check. Matches the existing `/hunting/scheduler/toggle` and
// `/queue-cleaner/scheduler/toggle` endpoints' authorization model.

async function dispatchSchedulerEnable(
	app: FastifyInstance,
	jobId: SchedulerJobId,
	log: FastifyBaseLogger,
): Promise<PulseActionResult> {
	const pauseReason = jobId === "hunting" ? getHuntingSearchPauseReason() : null;
	if (pauseReason) throw new ConflictError(pauseReason);
	if (jobId === "hunting" && !app.huntingSchedulerEnabled) {
		throw new ConflictError("Hunting scheduler is not initialized");
	}

	const scheduler = jobId === "hunting" ? getHuntingScheduler() : getQueueCleanerScheduler();

	if (scheduler.isRunning()) {
		throw new ConflictError(`Scheduler "${jobId}" is already running`);
	}

	scheduler.start(app);

	// Write through to the source-of-truth collectSchedulerHealth reads from.
	// The scheduler class's `start()` flips its own `running` flag but does
	// not touch the registry — so without this call the collector would keep
	// emitting scheduler-disabled-<jobId> on the next poll and a second click
	// would 409 against a registry still marked disabled. The scheduler row
	// on the Pulse surface would never drop, which breaks the whole
	// "click action → issue resolves → row disappears" promise.
	app.schedulerRegistry.markEnabled(jobId);

	log.info({ jobId }, "pulse-action: scheduler enabled");
	return { status: "ok" };
}

// ---------------------------------------------------------------------------
// cache.refresh
// ---------------------------------------------------------------------------
//
// **Fire-and-forget semantics.** Ownership validation is synchronous (the
// owner-scoped instance helpers throw InstanceNotFoundError → 404 for
// missing/unowned instances and AppValidationError → 400 for wrong service
// type), but the actual refresh runs in the background. We return
// 200 as soon as the refresh is *accepted* — not when it completes —
// because:
//
//   1. Plex/Tautulli refreshes can run 30-60+ seconds on large libraries
//      (observed: 1082 Tautulli history items = ~43s).
//   2. Next.js dev-server's proxy (and most reverse proxies) time out
//      around 30s, returning a misleading 500 to the client even though
//      the backend work is succeeding.
//   3. The user-visible contract is already eventually-consistent: the
//      atomic refresher publishes the successful generation when it resolves,
//      so the request does not need to remain open.
//
// Failed or incomplete attempts preserve the prior successful generation and
// record degraded health so consumers cannot mistake old evidence for a fresh,
// unqualified success.
//
// The optional `backgroundTask` on the return is unused by the route
// handler (fire-and-forget) but awaited by tests that want to verify
// post-refresh state without polling.

async function dispatchCacheRefresh(
	app: FastifyInstance,
	userId: string,
	instanceId: string,
	cacheType: PulseCacheType,
	log: FastifyBaseLogger,
): Promise<PulseActionResult> {
	if (cacheType === "plex_episode") {
		const instance = await requireEnabledInstance(app, userId, instanceId);
		if (instance.service !== "PLEX") {
			throw new AppValidationError("Instance is not a Plex service");
		}
		return dispatchEpisodeSchedulerRetry(app, userId, instanceId, "plex_episode", log);
	}

	if (cacheType === "jellyfin_episode") {
		const instance = await requireEnabledInstance(app, userId, instanceId);
		if (instance.service !== "JELLYFIN" && instance.service !== "EMBY") {
			throw new AppValidationError("Instance is not a Jellyfin or Emby service");
		}
		return dispatchEpisodeSchedulerRetry(app, userId, instanceId, "jellyfin_episode", log);
	}

	if (cacheType === "plex") {
		const instance = await requireEnabledInstance(app, userId, instanceId);
		if (instance.service !== "PLEX") {
			throw new AppValidationError("Instance is not a Plex service");
		}
		const authority = createProviderPublicationAuthority(instance);
		const recovery = (app as FastifyWithLibraryRefreshRecovery).libraryRefreshRecovery;
		const admission = await startProviderCacheRefreshInBackground({
			cacheType: "plex",
			claim: () => claimProviderCacheRefreshAttempt(app.prisma, "plex", authority),
			produce: (attempt: ProviderCacheRefreshAttempt) =>
				refreshOwnedPlexCacheWithAttempt(
					{
						prisma: app.prisma,
						encryptor: app.encryptor,
						instance,
						// Request logging stays bound; provider diagnostics use the application logger.
						log: app.log,
						nativeInventoryMode: "force",
					},
					attempt,
				),
			log,
			...(recovery
				? {
						recovery: {
							provider: "plex" as const,
							userId,
							instanceId,
							authority,
							handoff: recovery,
						},
					}
				: {}),
		});
		log.info({ cacheType, settlement: "accepted" }, "pulse-action: cache refresh accepted");
		return { status: "ok", backgroundTask: admission.backgroundTask };
	}

	if (cacheType === "jellyfin") {
		const instance = await requireEnabledInstance(app, userId, instanceId);
		if (instance.service !== "JELLYFIN" && instance.service !== "EMBY") {
			throw new AppValidationError("Instance is not a Jellyfin or Emby service");
		}
		const authority = createProviderPublicationAuthority(instance);
		const recovery = (app as FastifyWithLibraryRefreshRecovery).libraryRefreshRecovery;
		const admission = await startProviderCacheRefreshInBackground({
			cacheType: "jellyfin",
			claim: () => claimProviderCacheRefreshAttempt(app.prisma, "jellyfin", authority),
			produce: (attempt: ProviderCacheRefreshAttempt) =>
				runJellyfinCacheRefreshSingleFlightWithAttempt(authority, "jellyfin", attempt, () =>
					refreshOwnedJellyfinCacheWithAttempt(
						{
							prisma: app.prisma,
							encryptor: app.encryptor,
							instance,
							log,
							nativeInventoryMode: "force",
						},
						attempt,
					),
				),
			log,
			...(recovery
				? {
						recovery: {
							provider: "jellyfin" as const,
							userId,
							instanceId,
							authority,
							handoff: recovery,
						},
					}
				: {}),
		});
		log.info({ cacheType, settlement: "accepted" }, "pulse-action: cache refresh accepted");
		return { status: "ok", backgroundTask: admission.backgroundTask };
	}

	// tautulli
	const instance = await findOwnedEnabledTautulliInstance(app.prisma, { userId, instanceId });
	if (!instance) throw new InstanceNotFoundError(instanceId);
	const authority = createProviderPublicationAuthority(instance);
	const admission = await startProviderCacheRefreshInBackground({
		cacheType: "tautulli",
		claim: () => claimProviderCacheRefreshAttempt(app.prisma, "tautulli", authority),
		produce: (attempt: ProviderCacheRefreshAttempt) =>
			refreshOwnedTautulliCacheWithAttempt(
				{
					prisma: app.prisma,
					encryptor: app.encryptor,
					instance,
					log,
				},
				attempt,
			),
		log,
	});
	log.info({ cacheType, settlement: "accepted" }, "pulse-action: cache refresh accepted");
	return { status: "ok", backgroundTask: admission.backgroundTask };
}

/**
 * Admit a manual episode retry into the provider scheduler's existing
 * continuation chain. There is intentionally no one-page fallback: a
 * missing scheduler or an instance that became ineligible fails closed.
 */
async function dispatchEpisodeSchedulerRetry(
	app: FastifyInstance,
	userId: string,
	instanceId: string,
	provider: EpisodeRefreshProvider,
	log: FastifyBaseLogger,
): Promise<PulseActionResult> {
	const scheduler = (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler;
	if (!scheduler) {
		throw new ConflictError("Episode refresh scheduler is unavailable");
	}
	const admission = await scheduler.retry(provider, { userId, instanceId });
	if (admission.status === "unavailable") {
		throw new ConflictError("Episode refresh scheduler is unavailable");
	}
	if (admission.status === "ineligible") {
		throw new InstanceNotFoundError(instanceId);
	}
	log.info({ cacheType: provider, settlement: "accepted" }, "pulse-action: episode retry accepted");
	return { status: "ok", backgroundTask: admission.backgroundTask };
}

// ---------------------------------------------------------------------------
// queue.retry
// ---------------------------------------------------------------------------
//
// Retry a single failed/stuck ARR queue item. Reuses the exact SDK call
// the /dashboard/queue/action route uses: `client.queue.delete(id, {
// removeFromClient: true, blocklist: false, changeCategory: false })`.
// That semantics = "take the item out of the download client queue
// without blocklisting the release; the ARR app will search for it
// again on its next tick." Idempotent at the ARR layer — a retry of an
// already-retried item either succeeds or 404s on the SDK side, both
// of which surface honestly to the operator.
//
// No local DB writeback: queue state is not persisted here. The next
// GET /pulse poll re-fetches from the ARR queue and the retried item
// has already been removed from the queue listing — so the Pulse row
// drops naturally.

async function dispatchQueueRetry(
	app: FastifyInstance,
	userId: string,
	instanceId: string,
	queueItemId: string,
	service: QueueRetryService,
	log: FastifyBaseLogger,
): Promise<PulseActionResult> {
	// Ownership + enabled check — mirrors requirePlexClient/requireTautulliClient
	// semantics (InstanceNotFoundError → 404 for both missing and unowned).
	const instance = await requireEnabledInstance(app, userId, instanceId);

	if (instance.service.toLowerCase() !== service) {
		throw new AppValidationError(`Instance is not a ${service} service (got ${instance.service})`);
	}

	const queueId = parseQueueId(queueItemId);
	if (queueId === null) {
		throw new AppValidationError("Invalid queue item id");
	}

	const client = app.arrClientFactory.create(instance);
	const deleteOptions = {
		removeFromClient: true,
		blocklist: false,
		changeCategory: false,
	};

	if (isSonarrClient(client)) {
		await client.queue.delete(queueId, deleteOptions);
	} else if (isRadarrClient(client)) {
		await client.queue.delete(queueId, deleteOptions);
	} else if (isLidarrClient(client)) {
		await client.queue.delete(queueId, deleteOptions);
	} else if (isReadarrClient(client)) {
		await client.queue.delete(queueId, deleteOptions);
	} else {
		// Service enum and instance.service drifted apart. Surface it honestly
		// rather than silently no-opping the retry.
		throw new AppValidationError(`No queue retry path for service ${instance.service}`);
	}

	log.info(
		{ action: "queue.retry", instanceId, queueItemId: queueId, service },
		"pulse-action: queue item retried",
	);
	return { status: "ok" };
}
