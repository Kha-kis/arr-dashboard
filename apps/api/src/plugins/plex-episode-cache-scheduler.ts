/**
 * Plex Episode Cache Scheduler Plugin
 *
 * Periodically refreshes PlexEpisodeCache data from all enabled Plex instances.
 * Runs every 6 hours with a 45-second startup delay (after plex-cache-scheduler
 * at 30s, since episode refresher reads from PlexCache).
 */

import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { isRestoreRuntimeContention } from "../lib/backup/restore-runtime-admission.js";
import {
	CleanupMaintenanceConflictError,
	withIndependentCleanupOperationGuard,
} from "../lib/library-cleanup/cleanup-maintenance-gate.js";
import { getPublishedEpisodeGenerationObservation } from "../lib/plex/plex-persisted-observation-repository.js";
import {
	type PlexEpisodeWorkDiagnostics,
	plexEpisodeAttemptForPublicationRefusal,
	refreshOwnedPlexEpisodeCache,
} from "../lib/plex/plex-refresh-orchestration.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import {
	type EpisodeRefreshRetryResult,
	ensureEpisodeRefreshScheduler,
} from "../lib/services/episode-refresh-scheduler-bridge.js";
import type { PlexCacheRefreshAttempt } from "../lib/services/provider-cache-status.js";
import {
	createProviderPublicationAuthority,
	sameProviderPublicationAuthority,
} from "../lib/services/provider-identity-guard.js";

const INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const STARTUP_DELAY_MS = 5 * 60_000; // 5 minutes — staggered well after plex-cache (30s) + tautulli (2min) to avoid overlapping memory peaks
const DEPENDENCY_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000] as const;
const EXCEPTION_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000] as const;

type RefreshErrorCategory =
	| "database-busy"
	| "database-timeout"
	| "database-query-error"
	| "serialization-conflict"
	| "transaction-error"
	| "unknown";

/** Only fixed reasons. Provider errors and persisted progress can contain private values. */
function episodeOutcomeReason(category: unknown) {
	switch (category) {
		case "parent-refresh-unavailable":
		case "parent-refresh-in-progress":
		case "identity-unavailable":
			return category;
		default:
			return "no-publication";
	}
}

function classifyRefreshError(error: unknown): RefreshErrorCategory {
	if (typeof error !== "object" || error === null) return "unknown";
	try {
		const candidate = error as {
			code?: unknown;
			meta?: { driverAdapterError?: { cause?: { originalCode?: unknown; kind?: unknown } } };
		};
		const code = candidate.code;
		if (code === "P1008" || code === "P2010") {
			const cause = candidate.meta?.driverAdapterError?.cause;
			if (cause?.originalCode === "SQLITE_BUSY" && cause.kind === "SocketTimeout")
				return "database-busy";
			return code === "P1008" ? "database-timeout" : "database-query-error";
		}
		switch (code) {
			case "DB_BUSY":
			case "SQLITE_BUSY":
			case "SQLITE_BUSY_TIMEOUT":
				return "database-busy";
			case "P2034":
				return "serialization-conflict";
			case "P2028":
				return "transaction-error";
			default:
				return "unknown";
		}
	} catch {
		return "unknown";
	}
}

/** Diagnostic only: names and codes never grant admission or change retries. */
function projectRefreshError(error: unknown) {
	const fallback = { errorKind: "other", errorCode: "unknown" };
	if (typeof error !== "object" || error === null) return fallback;
	try {
		// Do not invoke accessors, traverse arbitrary causes, or serialize the error.
		const ownData = (key: string): unknown => {
			const descriptor = Object.getOwnPropertyDescriptor(error, key);
			return descriptor && "value" in descriptor ? descriptor.value : undefined;
		};
		const name = ownData("name");
		const errorKind =
			name === "RestoreRuntimeAdmissionError"
				? "runtime-admission"
				: name === "SqliteRestoreRuntimeOwnershipError"
					? "sqlite-ownership"
					: name === "PrismaClientKnownRequestError"
						? "prisma-known-request"
						: name === "PrismaClientUnknownRequestError"
							? "prisma-unknown-request"
							: name === "PrismaClientValidationError"
								? "prisma-validation"
								: name === "PrismaClientInitializationError"
									? "prisma-initialization"
									: "other";
		const code = ownData(name === "PrismaClientInitializationError" ? "errorCode" : "code");
		switch (code) {
			case "P1000":
			case "P1001":
			case "P1002":
			case "P1008":
			case "P1017":
			case "P2002":
			case "P2003":
			case "P2009":
			case "P2010":
			case "P2024":
			case "P2025":
			case "P2028":
			case "P2034":
			case "DB_BUSY":
			case "SQLITE_BUSY":
			case "SQLITE_BUSY_TIMEOUT":
			case "SQLITE_BUSY_SNAPSHOT":
			case "SQLITE_LOCKED":
				return { errorKind, errorCode: code };
			default:
				return { errorKind, errorCode: "unknown" };
		}
	} catch {
		return fallback;
	}
}

export function plexEpisodeRefreshResultStatus(result: {
	errors: number;
	upserted: number;
	refreshedShows: number;
	capacityDegraded: boolean;
}): "success" | "partial" | "error" {
	if (result.errors > 0) {
		return result.upserted > 0 ? "partial" : "error";
	}
	return result.capacityDegraded ? "partial" : "success";
}

const plexEpisodeCacheSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const cancellation = new AbortController();
		let intervalHandle: ReturnType<typeof setInterval> | null = null;
		let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
		let roundRetryHandle: ReturnType<typeof setTimeout> | null = null;
		let isRunning = false;
		let closed = false;
		const runningInstances = new Set<string>();
		const continuationHandles = new Map<string, ReturnType<typeof setTimeout>>();
		const pendingOperations = new Set<Promise<void>>();
		type DurableProgress = { runId: string; refreshedShows: number };
		const retainedAttempts = new Map<
			string,
			{ attempt: PlexCacheRefreshAttempt; progress: DurableProgress | undefined }
		>();

		function retainAttempt(
			instanceId: string,
			attempt: PlexCacheRefreshAttempt,
			progress?: DurableProgress,
		): boolean {
			const previous = retainedAttempts.get(instanceId);
			const previousProgress =
				previous?.attempt.resultMarker === attempt.resultMarker &&
				previous.attempt.attemptedAt.getTime() === attempt.attemptedAt.getTime()
					? previous.progress
					: undefined;
			const comparable = previousProgress?.runId === progress?.runId ? previousProgress : undefined;
			const advanced =
				comparable !== undefined &&
				progress !== undefined &&
				progress.refreshedShows > comparable.refreshedShows;
			// A replacement run establishes its own baseline within the same attempt.
			retainedAttempts.set(instanceId, {
				attempt,
				progress:
					progress === undefined
						? previousProgress
						: advanced
							? progress
							: (comparable ?? progress),
			});
			return advanced;
		}

		async function runAccepted<T>(operation: () => Promise<T>): Promise<T> {
			let finish!: () => void;
			const completion = new Promise<void>((resolve) => {
				finish = resolve;
			});
			// Include round and owner lookups, not only pages admitted after those reads.
			pendingOperations.add(completion);
			try {
				return await withIndependentCleanupOperationGuard(operation);
			} finally {
				pendingOperations.delete(completion);
				finish();
			}
		}

		let nextBusyLogAt = 0;
		function logDeferral(busy: boolean) {
			// Limit sustained contention to one event per scheduler per minute.
			// Diagnostics are best-effort and run only after the wake is registered.
			try {
				if (!busy) {
					app.log.debug("Plex episode cache page paused for database maintenance");
					return;
				}
				const now = Date.now();
				if (now < nextBusyLogAt) return;
				nextBusyLogAt = now + 60_000;
				app.log.info(
					{ category: "plex-episode-cache-admission-deferred", reason: "database-busy" },
					"Plex episode cache admission deferred",
				);
			} catch {
				// Do not let diagnostic failure change either the timer or the caller's result.
			}
		}

		function observeTimer(task: Promise<void>) {
			// Join the terminal handler too. A failed diagnostic must not reject a detached task.
			const settled = task
				.catch(() => {
					app.log.error(
						{ category: "plex-episode-cache-timer-failed", phase: "continuation" },
						"Plex episode cache timer failed",
					);
				})
				.catch(() => undefined);
			pendingOperations.add(settled);
			void settled.then(() => pendingOperations.delete(settled));
		}

		async function refreshInstance(
			instance: Awaited<ReturnType<typeof app.prisma.serviceInstance.findMany>>[number],
			resumeFailed: boolean,
			dependencyRetry = 0,
			exceptionRetry = 0,
		) {
			if (closed) return;
			let phase: "runner" | "retry-state-read" = "runner";
			const diagnostics: PlexEpisodeWorkDiagnostics = { stage: "not-started" };
			try {
				const retainedAttempt = retainedAttempts.get(instance.id)?.attempt;
				const result = await refreshOwnedPlexEpisodeCache(
					{
						prisma: app.prisma,
						signal: cancellation.signal,
						encryptor: app.encryptor,
						instance,
						log: app.log,
						resumeFailed,
						diagnostics,
					},
					retainedAttempt,
				);
				if (closed) return;
				let madeProgress = false;
				if (result.continuationAttempt) {
					const canMeasureProgress =
						!result.complete &&
						!result.superseded &&
						!result.retryCategory &&
						result.errors === 0 &&
						!result.capacityDegraded;
					madeProgress = retainAttempt(
						instance.id,
						result.continuationAttempt,
						canMeasureProgress && result.progressRunId
							? { runId: result.progressRunId, refreshedShows: result.refreshedShows }
							: undefined,
					);
				} else {
					retainedAttempts.delete(instance.id);
				}
				app.log.info(
					{
						category: "plex-episode-cache-refresh-completed",
						upserted: result.upserted,
						errors: result.errors,
						refreshedShows: result.refreshedShows,
						complete: result.complete,
						...(!result.superseded && (result.errors > 0 || result.retryCategory)
							? {
									reason: episodeOutcomeReason(result.retryCategory),
									runnerStage: diagnostics.stage,
								}
							: {}),
					},
					"Plex episode cache refresh completed",
				);
				if (result.superseded) return;
				if (result.retryCategory === "parent-refresh-in-progress") {
					return planContinuation(instance, DEPENDENCY_RETRY_DELAYS_MS[0], 0, exceptionRetry);
				}
				if (result.retryCategory) {
					const dependencyRetryDelay = DEPENDENCY_RETRY_DELAYS_MS[dependencyRetry];
					if (dependencyRetryDelay !== undefined) {
						return planContinuation(
							instance,
							dependencyRetryDelay,
							dependencyRetry + 1,
							exceptionRetry,
						);
					}
					return;
				}
				phase = "retry-state-read";
				const failedRun =
					result.errors > 0
						? await app.prisma.providerObservationRun.findFirst({
								where: {
									instanceId: instance.id,
									provider: "plex_episode",
									cacheType: "plex_episode",
									state: "failed",
								},
								select: { nextAttemptAt: true },
							})
						: null;
				const delay = failedRun?.nextAttemptAt
					? Math.max(0, failedRun.nextAttemptAt.getTime() - Date.now())
					: 30_000;
				if (closed) return;
				if (!result.complete && (result.errors === 0 || failedRun?.nextAttemptAt)) {
					return planContinuation(instance, delay, 0, madeProgress ? 0 : exceptionRetry);
				}
			} catch (error) {
				const errorCategory = classifyRefreshError(error);
				const errorDiagnostic = projectRefreshError(error);
				if (!closed) {
					const ownedAttempt = plexEpisodeAttemptForPublicationRefusal(error);
					if (ownedAttempt) retainAttempt(instance.id, ownedAttempt);
				}
				const retryDelay = EXCEPTION_RETRY_DELAYS_MS[exceptionRetry];
				if (retryDelay === undefined) {
					app.log.error(
						{
							category: "plex-episode-cache-refresh-retry-exhausted",
							phase,
							runnerStage: diagnostics.stage,
							errorCategory,
							...errorDiagnostic,
						},
						"Plex episode cache refresh exception retries exhausted",
					);
				} else {
					app.log.error(
						{
							category: "plex-episode-cache-refresh-failed",
							phase,
							runnerStage: diagnostics.stage,
							errorCategory,
							...errorDiagnostic,
						},
						"Plex episode cache refresh failed",
					);
					if (!closed) {
						return planContinuation(instance, retryDelay, dependencyRetry, exceptionRetry + 1);
					}
				}
			}
		}

		type Instance = Awaited<ReturnType<typeof app.prisma.serviceInstance.findMany>>[number];
		type Timer = { delay: number; recheckOwner: boolean };

		// Arm only after the guard releases successfully, keeping the original due time.
		function planContinuation(
			instance: Instance,
			delay: number,
			dependencyRetry = 0,
			exceptionRetry = 0,
			resumeFailed = false,
			recheckOwner = false,
		) {
			const dueAt = Date.now() + delay;
			return () => {
				if (closed || continuationHandles.has(instance.id)) return false;
				const handle = setTimeout(
					() => {
						if (continuationHandles.get(instance.id) !== handle) return;
						continuationHandles.delete(instance.id);
						observeTimer(
							admitRefreshInstance(instance, resumeFailed, dependencyRetry, exceptionRetry, {
								delay,
								recheckOwner,
							}),
						);
					},
					Math.max(0, dueAt - Date.now()),
				);
				continuationHandles.set(instance.id, handle);
				return true;
			};
		}

		async function admitRefreshInstance(
			instance: Instance,
			resumeFailed: boolean,
			dependencyRetry = 0,
			exceptionRetry = 0,
			timer?: Timer,
		): Promise<void> {
			if (closed || runningInstances.has(instance.id) || continuationHandles.has(instance.id))
				return;
			// Reserve through proof and release, including when a manual request races the timer.
			runningInstances.add(instance.id);
			let entered = false;
			let busy = false;
			let arm: (() => boolean) | undefined;
			try {
				arm = await runAccepted(async () => {
					entered = true;
					if (closed) return;
					if (timer?.recheckOwner) {
						const current = await app.prisma.serviceInstance.findFirst({
							where: { id: instance.id, userId: instance.userId, service: "PLEX", enabled: true },
						});
						if (closed) return;
						if (
							!current ||
							!sameProviderPublicationAuthority(
								createProviderPublicationAuthority(instance),
								createProviderPublicationAuthority(current),
							)
						) {
							retainedAttempts.delete(instance.id);
							return;
						}
					}
					return refreshInstance(instance, resumeFailed, dependencyRetry, exceptionRetry);
				});
			} catch (error) {
				if (entered) throw error;
				if (!(error instanceof CleanupMaintenanceConflictError)) {
					if (!timer || !isRestoreRuntimeContention(error)) throw error;
					busy = true;
				}
				arm = planContinuation(
					instance,
					Math.max(DEPENDENCY_RETRY_DELAYS_MS[0], timer?.delay ?? 0),
					dependencyRetry,
					exceptionRetry,
					resumeFailed,
					true,
				);
			} finally {
				runningInstances.delete(instance.id);
			}
			const armed = arm?.();
			if (armed && !entered) logDeferral(busy);
		}

		async function refreshAllEpisodeCaches(resumeFailed: boolean, roundRetry = 0) {
			if (closed) return;
			if (isRunning) {
				app.log.warn("Plex episode cache refresh already running, skipping");
				return;
			}
			isRunning = true;
			let enumerationCompleted = false;
			try {
				await runAccepted(() =>
					app.notificationService.runProducer(() =>
						app.schedulerRegistry.track(JOB_ID.plexEpisodeCache, async () => {
							const instances = await app.prisma.serviceInstance.findMany({
								where: { service: "PLEX", enabled: true },
							});
							enumerationCompleted = true;

							if (instances.length === 0) {
								app.log.debug("Plex episode cache refresh: no enabled Plex instances, skipping");
								return;
							}

							app.log.info(
								{ count: instances.length },
								"Starting Plex episode cache refresh for all instances",
							);

							await Promise.all(
								instances.map(
									async (instance) => await admitRefreshInstance(instance, resumeFailed),
								),
							);
							if (closed) return;

							// Check for stale caches (>12h since last successful refresh)
							const staleThreshold = new Date(Date.now() - 12 * 60 * 60 * 1000);
							const publishedEntries = await app.prisma.cacheRefreshStatus.findMany({
								where: {
									cacheType: "plex_episode",
									instance: { enabled: true },
								},
								include: { instance: true },
							});
							const staleEntries = [];
							for (const entry of publishedEntries) {
								const evidence = await getPublishedEpisodeGenerationObservation(app.prisma, {
									userId: entry.instance.userId,
									instanceId: entry.instanceId,
									instance: entry.instance,
									maxAgeMs: 12 * 60 * 60 * 1000,
								});
								if (entry.lastRefreshedAt < staleThreshold || !evidence.available) {
									staleEntries.push(entry);
								}
							}
							if (staleEntries.length > 0) {
								const names = staleEntries
									.map((e) => e.instance.label.replace(/[<>&"']/g, "").slice(0, 50))
									.join(", ");
								app.log.warn(
									{ staleInstances: names },
									"Plex episode cache data is stale (>12h since last refresh)",
								);
								await app.notificationService
									.notify({
										eventType: "CACHE_REFRESH_STALE",
										title: "Plex episode cache data is stale",
										body: `Episode cache has not refreshed in over 12 hours for: ${names}`,
										url: "/settings",
									})
									.catch((notifyErr) => {
										app.log.warn({ err: notifyErr }, "Failed to send stale-cache notification");
									});
							}
						}),
					),
				);
			} catch (err) {
				// Before enumeration completes no provider work has been admitted.
				// Retry that read/admission boundary only, never a partly executed round.
				if (!enumerationCompleted && !closed && !roundRetryHandle) {
					const delay = EXCEPTION_RETRY_DELAYS_MS[roundRetry];
					if (delay === undefined) {
						app.log.error(
							{ category: "plex-episode-cache-round-retry-exhausted" },
							"Plex episode cache round admission retries exhausted",
						);
					} else {
						roundRetryHandle = setTimeout(() => {
							roundRetryHandle = null;
							if (closed) return;
							refreshAllEpisodeCaches(resumeFailed, roundRetry + 1).catch(() => {
								app.log.error(
									{ category: "plex-episode-cache-round-retry-failed" },
									"Plex episode cache round retry failed",
								);
							});
						}, delay);
					}
				}
				if (err instanceof CleanupMaintenanceConflictError) {
					app.log.debug("Plex episode cache round paused for database maintenance");
					return;
				}
				app.log.error({ err }, "Plex episode cache scheduler: failed to query instances");
			} finally {
				isRunning = false;
			}
		}

		const schedulerBridge = ensureEpisodeRefreshScheduler(app);
		const unregisterRetry = schedulerBridge.episodeRefreshScheduler.register(
			"plex_episode",
			async ({ userId, instanceId }) => {
				if (closed) return { status: "unavailable" };
				try {
					return await runAccepted<EpisodeRefreshRetryResult>(async () => {
						const instance = await app.prisma.serviceInstance.findFirst({
							where: { id: instanceId, userId, service: "PLEX", enabled: true },
						});
						if (!instance) return { status: "ineligible" };
						if (closed) return { status: "unavailable" };
						if (runningInstances.has(instance.id) || continuationHandles.has(instance.id)) {
							return { status: "accepted" };
						}
						const backgroundTask = admitRefreshInstance(instance, true);
						return { status: "accepted", backgroundTask };
					});
				} catch {
					return { status: "unavailable" };
				}
			},
		);

		app.addHook("onReady", async () => {
			if (closed) return;
			app.log.info("Plex episode cache scheduler initialized (6h interval, 5min startup delay)");

			// Initial refresh after startup delay
			timeoutHandle = setTimeout(() => {
				if (closed) return;
				refreshAllEpisodeCaches(true).catch((err) => {
					app.log.error({ err }, "Failed during initial Plex episode cache refresh");
				});
				// Recurring refresh
				if (closed) return;
				intervalHandle = setInterval(() => {
					refreshAllEpisodeCaches(false).catch((err) => {
						app.log.error({ err }, "Failed during scheduled Plex episode cache refresh");
					});
				}, INTERVAL_MS);
			}, STARTUP_DELAY_MS);
		});

		function closeAdmission() {
			if (closed) return;
			closed = true;
			cancellation.abort();
			unregisterRetry();
			if (timeoutHandle) clearTimeout(timeoutHandle);
			if (intervalHandle) clearInterval(intervalHandle);
			if (roundRetryHandle) clearTimeout(roundRetryHandle);
			for (const handle of continuationHandles.values()) clearTimeout(handle);
			continuationHandles.clear();
			retainedAttempts.clear();
			timeoutHandle = null;
			intervalHandle = null;
			roundRetryHandle = null;
		}

		app.addHook("preClose", async () => closeAdmission());
		app.addHook("onClose", async () => {
			closeAdmission();
			while (pendingOperations.size > 0) {
				await Promise.all([...pendingOperations]);
			}
			app.log.info("Plex episode cache scheduler stopped");
		});
	},
	{
		name: "plex-episode-cache-scheduler",
		dependencies: ["prisma", "security", "notification-service", "scheduler-registry"],
	},
);

export default plexEpisodeCacheSchedulerPlugin;
