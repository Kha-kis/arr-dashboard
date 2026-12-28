/**
 * Jellyfin Episode Cache Scheduler Plugin
 *
 * Periodically refreshes JellyfinEpisodeCache for recently-watched series.
 * Runs every 6 hours with a 6-minute startup delay (after jellyfin-cache at 45s).
 */

import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { isRestoreRuntimeContention } from "../lib/backup/restore-runtime-admission.js";
import { withIsolatedRuntimePrismaReadClient } from "../lib/backup/restore-runtime-client.js";
import { runJellyfinCacheRefreshSingleFlight } from "../lib/jellyfin/jellyfin-cache-singleflight.js";
import {
	type JellyfinEpisodePublicationRetry,
	refreshOwnedJellyfinEpisodeCache,
} from "../lib/jellyfin/jellyfin-episode-cache-refresher.js";
import { cleanupObsoleteJellyfinEpisodeGenerations } from "../lib/jellyfin/jellyfin-episode-generation-repository.js";
import {
	JELLYFIN_EPISODE_PARENT_REFRESH_CONTINUATION_DELAY_MS,
	JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
} from "../lib/jellyfin/jellyfin-episode-refresh-policy.js";
import { cleanupCompletedJellyfinEpisodeArtifacts } from "../lib/jellyfin/jellyfin-native-watch-repository.js";
import {
	CleanupMaintenanceConflictError,
	withIndependentCleanupOperationGuard,
} from "../lib/library-cleanup/cleanup-maintenance-gate.js";
import type { ServiceInstance } from "../lib/prisma.js";
import type { AutomaticObservationRenewalMode } from "../lib/provider-observation/observation-run-repository.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import {
	type EpisodeRefreshRetryResult,
	ensureEpisodeRefreshScheduler,
} from "../lib/services/episode-refresh-scheduler-bridge.js";
import {
	createProviderPublicationAuthority,
	ProviderIdentityGuardError,
	sameProviderPublicationAuthority,
} from "../lib/services/provider-identity-guard.js";

const INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const STARTUP_DELAY_MS = 6 * 60 * 1000; // 6 minutes (after jellyfin-cache populates)
const TRANSIENT_IDENTITY_RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
const FIRST_CLAIM_CONTENTION_RETRY_DELAY_MS = 2_000;
const CLAIM_CONTENTION_RETRY_DELAY_MS = 10_000;
const MAX_CATALOG_REPLANS_PER_CHAIN = 1;
const COMPLETED_RUN_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const;

type CompletedRunRetry = {
	runId: string;
	index: number;
	publication?: JellyfinEpisodePublicationRetry;
};

export async function refreshScheduledJellyfinEpisodeCacheInstance(
	app: Pick<FastifyInstance, "encryptor" | "prisma" | "log" | "config">,
	instance: ServiceInstance,
	resumeFailed = true,
	automaticRenewal: AutomaticObservationRenewalMode | "none" = "none",
	signal?: AbortSignal,
	expectedCompletedRunId?: string,
	publicationRetry?: JellyfinEpisodePublicationRetry,
	onPublicationEntry?: (retry: JellyfinEpisodePublicationRetry) => void,
): Promise<Awaited<ReturnType<typeof refreshOwnedJellyfinEpisodeCache>> | null> {
	try {
		const authority = createProviderPublicationAuthority(instance);
		const result = await runJellyfinCacheRefreshSingleFlight(
			authority,
			"jellyfin_episode",
			async () =>
				await refreshOwnedJellyfinEpisodeCache({
					prisma: app.prisma,
					signal,
					...(typeof app.config?.DATABASE_URL === "string"
						? { databaseUrl: app.config.DATABASE_URL }
						: {}),
					encryptor: app.encryptor,
					instance,
					log: app.log,
					resumeFailed,
					...(automaticRenewal !== "none" ? { automaticRenewal } : {}),
					...(expectedCompletedRunId ? { expectedCompletedRunId } : {}),
					...(publicationRetry ? { publicationRetry } : {}),
					...(onPublicationEntry ? { onPublicationEntry } : {}),
				}),
		);
		app.log.info(
			{
				instanceId: instance.id,
				complete: result.complete,
				upserted: result.upserted,
				errors: result.errors,
				...(result.failureCategory ? { reasonCode: result.failureCategory } : {}),
			},
			"Jellyfin episode cache refresh completed",
		);
		return result;
	} catch (error) {
		if (
			signal?.aborted &&
			error instanceof ProviderIdentityGuardError &&
			error.code === "PUBLICATION_CANCELLED"
		) {
			app.log.info(
				{ instanceId: instance.id, category: "refresh-cancelled" },
				"Jellyfin episode cache refresh cancelled during shutdown",
			);
			return null;
		}
		app.log.error(
			{ instanceId: instance.id, category: "refresh-failed" },
			"Jellyfin episode cache refresh failed for instance",
		);
		return null;
	}
}

const jellyfinEpisodeCacheSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const cancellation = new AbortController();
		let intervalHandle: ReturnType<typeof setInterval> | null = null;
		let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
		let isRunning = false;
		let closing = false;
		const runningInstances = new Set<string>();
		type Wake = {
			handle: ReturnType<typeof setTimeout>;
			recovery: boolean;
			settleCompetition?: (resume: boolean) => void;
		};
		const wakes = new Map<string, Wake>();
		const pendingOperations = new Set<Promise<void>>();

		async function runAccepted<T>(operation: () => Promise<T>): Promise<T> {
			let finish!: () => void;
			const completion = new Promise<void>((resolve) => {
				finish = resolve;
			});
			// Retain lookups and cleanup as well as independently admitted pages.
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
					app.log.debug("Jellyfin episode cache page paused for database maintenance");
					return;
				}
				const now = Date.now();
				if (now < nextBusyLogAt) return;
				nextBusyLogAt = now + 60_000;
				app.log.info(
					{ category: "jellyfin-episode-cache-admission-deferred", reason: "database-busy" },
					"Jellyfin episode cache admission deferred",
				);
			} catch {
				// Do not let diagnostic failure change either the timer or the caller's result.
			}
		}

		function observeTimer(task: Promise<void>, recovery: boolean) {
			// Join the terminal handler too. A failed diagnostic must not reject a detached task.
			const settled = task
				.catch(() => {
					app.log.error(
						{
							category: "jellyfin-episode-cache-timer-failed",
							phase: recovery ? "recovery" : "continuation",
						},
						"Jellyfin episode cache timer failed",
					);
				})
				.catch(() => undefined);
			pendingOperations.add(settled);
			void settled.then(() => pendingOperations.delete(settled));
		}

		async function refreshInstance(
			instance: ServiceInstance,
			resumeFailed: boolean,
			transientIdentityRetry = 0,
			catalogReplans = 0,
			automaticRenewal: AutomaticObservationRenewalMode | "none" = "none",
			completedRunRetry?: CompletedRunRetry,
		) {
			if (closing) return;
			let publication: JellyfinEpisodePublicationRetry | undefined;
			const readActiveRun = () =>
				withIsolatedRuntimePrismaReadClient(
					app.prisma,
					(reader) =>
						reader.providerObservationRun.findFirst({
							where: {
								instanceId: instance.id,
								provider: "jellyfin_episode",
								cacheType: "jellyfin_episode",
								state: { in: ["running", "failed"] },
								activeSlotKey: { not: null },
							},
							select: { state: true, nextAttemptAt: true },
						}),
					{ maxWait: 5_000, signal: cancellation.signal },
				);
			let effectiveTransientIdentityRetry = transientIdentityRetry;
			let retryAfterOuterRefusal = false;
			let retryAfterLocalRefusal = false;
			try {
				const result = await refreshScheduledJellyfinEpisodeCacheInstance(
					app,
					instance,
					resumeFailed,
					automaticRenewal,
					cancellation.signal,
					completedRunRetry?.runId,
					completedRunRetry?.publication,
					(binding) => {
						publication = binding;
					},
				);
				// A post-entry wake has one chance to finish its original staged run.
				// It can never turn into a general refresh, even after another lost reply.
				if (closing || completedRunRetry?.publication) return;
				if (publication && !result?.progressed) {
					if (result && !result.retryableDependencyFailure) return;
					// The advisory read can suppress a needless wake. Losing this read
					// must not lose the claim or authorize a fresh attempt.
					const active = await readActiveRun().catch(() => undefined);
					if (closing || active === null || active?.state === "failed") return;
					return planContinuation(
						instance,
						COMPLETED_RUN_RETRY_DELAYS_MS[0],
						transientIdentityRetry,
						catalogReplans,
						automaticRenewal,
						false,
						{ runId: publication.runId, index: 0, publication },
					);
				}
				if (completedRunRetry) {
					if (result?.progressed && !result.complete) {
						return planContinuation(
							instance,
							JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
							transientIdentityRetry,
							catalogReplans,
							automaticRenewal,
						);
					}
					const index = completedRunRetry.index + 1;
					const delay = COMPLETED_RUN_RETRY_DELAYS_MS[index];
					if (
						delay !== undefined &&
						(result?.retryableOuterAttemptContention ||
							result?.retryableDependencyFailure ||
							result?.retryableClaimContention ||
							result?.retryablePreRenewalFailure ||
							result?.parentRefreshPending)
					) {
						return planContinuation(
							instance,
							delay,
							transientIdentityRetry,
							catalogReplans,
							automaticRenewal,
							false,
							{ runId: completedRunRetry.runId, index },
						);
					}
					return;
				}
				if (!result) {
					const transientDelay = TRANSIENT_IDENTITY_RETRY_DELAYS_MS[transientIdentityRetry];
					if (transientDelay === undefined) return;
					return planContinuation(
						instance,
						transientDelay,
						transientIdentityRetry + 1,
						catalogReplans,
					);
				}
				if (result.parentRefreshPending) {
					return planContinuation(
						instance,
						JELLYFIN_EPISODE_PARENT_REFRESH_CONTINUATION_DELAY_MS,
						transientIdentityRetry,
						catalogReplans,
						automaticRenewal,
					);
				}
				if (result.complete || result.superseded) return;
				if (result.retryablePreRenewalFailure && automaticRenewal !== "none") {
					const delay = TRANSIENT_IDENTITY_RETRY_DELAYS_MS[transientIdentityRetry];
					if (delay === undefined) return;
					return planContinuation(
						instance,
						delay,
						transientIdentityRetry + 1,
						catalogReplans,
						automaticRenewal,
					);
				}
				if (result.renewalDeadline) {
					return planProviderRecovery(instance, result.renewalDeadline);
				}
				if (result.renewalDeferred) return;
				if (result.progressed) effectiveTransientIdentityRetry = 0;
				retryAfterOuterRefusal = result.retryableOuterAttemptContention === true;
				retryAfterLocalRefusal = retryAfterOuterRefusal || result.retryableClaimContention === true;
				const activeRun = result.errors > 0 ? await readActiveRun() : null;
				if (closing) return;
				let nextTransientIdentityRetry = effectiveTransientIdentityRetry;
				let nextCatalogReplans = catalogReplans;
				let delay = result.progressed
					? JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS
					: 30_000;
				if (result.errors > 0) {
					if (result.replanRequired) {
						// A settled invalid plan has no active run. Never take over a
						// replacement worker, or reset this budget after a successful page.
						if (activeRun || catalogReplans >= MAX_CATALOG_REPLANS_PER_CHAIN) return;
						delay = 30_000;
						nextCatalogReplans += 1;
					} else if (!activeRun && !retryAfterOuterRefusal) return;
					else {
						const retryAt = activeRun?.state === "failed" ? activeRun.nextAttemptAt : null;
						const untilRetry = retryAt ? retryAt.getTime() - Date.now() : null;
						if (activeRun?.state === "failed" && !retryAfterOuterRefusal && untilRetry === null)
							return;
						const retryAfterMissingParent = result.failureCategory === "parent-status-missing";
						if (
							untilRetry !== null &&
							(untilRetry > 0 || (!retryAfterOuterRefusal && !retryAfterMissingParent))
						) {
							delay = Math.max(0, untilRetry);
						} else {
							// A refused outer claim or a missing parent can leave the durable
							// deadline unchanged. Use the finite retry budget once it is due.
							const retryCount = effectiveTransientIdentityRetry;
							const transientDelay = TRANSIENT_IDENTITY_RETRY_DELAYS_MS[retryCount];
							if (transientDelay === undefined) {
								// The page work is done. Give this exact generation a bounded
								// chance to reenter the ordinary, fenced publication path.
								if (!retryAfterOuterRefusal || activeRun?.state !== "running") return;
								const completedRun = await withIsolatedRuntimePrismaReadClient(
									app.prisma,
									(reader) =>
										reader.providerObservationRun.findFirst({
											where: {
												instanceId: instance.id,
												provider: "jellyfin_episode",
												cacheType: "jellyfin_episode",
												state: "running",
												activeSlotKey: { not: null },
												connectionGeneration: instance.connectionGeneration,
												identityGeneration: instance.identityGeneration,
												totalUnits: { gt: 0 },
											},
											select: { id: true, totalUnits: true, completedUnits: true },
										}),
									{ maxWait: 5_000, signal: cancellation.signal },
								);
								if (
									completedRun &&
									completedRun.totalUnits > 0 &&
									completedRun.completedUnits === completedRun.totalUnits
								) {
									return planContinuation(
										instance,
										COMPLETED_RUN_RETRY_DELAYS_MS[0],
										retryCount,
										catalogReplans,
										automaticRenewal,
										false,
										{ runId: completedRun.id, index: 0 },
									);
								}
								return;
							}
							const activeLocalContention =
								retryAfterLocalRefusal && activeRun?.state === "running";
							if (retryCount === 0 && activeLocalContention) {
								delay = FIRST_CLAIM_CONTENTION_RETRY_DELAY_MS;
							} else {
								delay =
									activeLocalContention || result.retryableClaimContention
										? CLAIM_CONTENTION_RETRY_DELAY_MS
										: transientDelay;
							}
							nextTransientIdentityRetry = retryCount + 1;
						}
					}
				}
				return planContinuation(
					instance,
					delay,
					nextTransientIdentityRetry,
					nextCatalogReplans,
					automaticRenewal,
				);
			} catch {
				if (closing) return;
				app.log.error(
					{ category: "episode-continuation-state-failed" },
					"Jellyfin episode cache continuation state unavailable",
				);
				if (publication || completedRunRetry?.publication) return;
				const transientDelay = TRANSIENT_IDENTITY_RETRY_DELAYS_MS[effectiveTransientIdentityRetry];
				if (transientDelay !== undefined) {
					return planContinuation(
						instance,
						transientDelay,
						effectiveTransientIdentityRetry + 1,
						catalogReplans,
						retryAfterLocalRefusal ? automaticRenewal : "none",
					);
				}
			}
		}

		type Timer = { delay: number; recheckOwner: boolean; recovery: boolean };

		function cancelRecovery(id: string) {
			const wake = wakes.get(id);
			if (!wake?.recovery) return;
			clearTimeout(wake.handle);
			wakes.delete(id);
		}

		function hasContinuation(id: string) {
			const wake = wakes.get(id);
			return wake !== undefined && (!wake.recovery || !!wake.settleCompetition);
		}

		// A future cooldown can be superseded only by an admitted page. If it
		// falls due during a competing proof, keep its own async context until
		// that proof settles. A refused manual attempt must not consume it.
		function planWake(
			id: string,
			dueAt: number,
			recovery: boolean,
			start: (waited: boolean) => Promise<void>,
		) {
			return () => {
				if (closing || hasContinuation(id)) return false;
				cancelRecovery(id);
				const fire = async () => {
					const wake = wakes.get(id);
					if (wake?.handle !== handle || wake.settleCompetition) return;
					const waited = runningInstances.has(id);
					if (waited) {
						const resume = await new Promise<boolean>((resolve) => {
							wake.settleCompetition = resolve;
						});
						if (wakes.get(id) !== wake) return;
						if (!resume) {
							wakes.delete(id);
							return;
						}
					}
					wakes.delete(id);
					await start(waited);
				};
				const handle = setTimeout(
					() => observeTimer(fire(), recovery),
					Math.max(0, dueAt - Date.now()),
				);
				wakes.set(id, { handle, recovery });
				return true;
			};
		}

		function planProviderRecovery(instance: ServiceInstance, deadline: Date) {
			const dueAt = deadline.getTime();
			if (!Number.isFinite(dueAt) || dueAt <= Date.now()) return;
			return planWake(instance.id, dueAt, true, (waited) =>
				admitRefreshInstance(instance, false, 0, 0, "provider-unavailable-cooldown", {
					delay: TRANSIENT_IDENTITY_RETRY_DELAYS_MS[0],
					recheckOwner: waited,
					recovery: true,
				}),
			);
		}

		// Arm only after the guard releases successfully, keeping the original due time.
		function planContinuation(
			instance: ServiceInstance,
			delay: number,
			transientIdentityRetry: number,
			catalogReplans: number,
			automaticRenewal: AutomaticObservationRenewalMode | "none" = "none",
			resumeFailed = false,
			completedRunRetry?: CompletedRunRetry,
			deferred?: "recovery" | "page",
		) {
			const recovery = deferred === "recovery";
			return planWake(instance.id, Date.now() + delay, recovery, () =>
				admitRefreshInstance(
					instance,
					resumeFailed,
					transientIdentityRetry,
					catalogReplans,
					automaticRenewal,
					{ delay, recheckOwner: deferred !== undefined, recovery },
					completedRunRetry,
				),
			);
		}

		async function admitRefreshInstance(
			instance: ServiceInstance,
			resumeFailed: boolean,
			transientIdentityRetry = 0,
			catalogReplans = 0,
			automaticRenewal: AutomaticObservationRenewalMode | "none" = "none",
			source: "manual" | "covered-by-round" | Timer = "manual",
			completedRunRetry?: CompletedRunRetry,
		): Promise<void> {
			if (closing || runningInstances.has(instance.id) || hasContinuation(instance.id)) return;
			const timer = typeof source === "object" ? source : undefined;
			// Reserve through proof and release, including when a manual request races the timer.
			runningInstances.add(instance.id);
			const competing = wakes.get(instance.id);
			let resumeCompeting = false;
			let entered = false;
			let busy = false;
			let arm: (() => boolean) | undefined;
			try {
				arm = await runAccepted(async () => {
					entered = true;
					if (closing) return;
					cancelRecovery(instance.id);
					if (timer?.recheckOwner) {
						const current = await app.prisma.serviceInstance.findFirst({
							where: {
								id: instance.id,
								userId: instance.userId,
								service: { in: ["JELLYFIN", "EMBY"] },
								enabled: true,
							},
						});
						if (
							closing ||
							!current ||
							!sameProviderPublicationAuthority(
								createProviderPublicationAuthority(instance),
								createProviderPublicationAuthority(current),
							)
						)
							return;
					}
					const refresh = () =>
						refreshInstance(
							instance,
							resumeFailed,
							transientIdentityRetry,
							catalogReplans,
							automaticRenewal,
							completedRunRetry,
						);
					return source === "covered-by-round"
						? refresh()
						: app.schedulerRegistry.observeAlreadyAdmitted(JOB_ID.jellyfinEpisodeCache, refresh);
				});
			} catch (error) {
				if (entered) throw error;
				if (!(error instanceof CleanupMaintenanceConflictError)) {
					if (!isRestoreRuntimeContention(error)) throw error;
					if (!timer) {
						resumeCompeting = true;
						throw error;
					}
					busy = true;
				}
				cancelRecovery(instance.id);
				arm = planContinuation(
					instance,
					Math.max(TRANSIENT_IDENTITY_RETRY_DELAYS_MS[0], timer?.delay ?? 0),
					transientIdentityRetry,
					catalogReplans,
					automaticRenewal,
					resumeFailed,
					completedRunRetry,
					timer?.recovery ? "recovery" : "page",
				);
			} finally {
				runningInstances.delete(instance.id);
				competing?.settleCompetition?.(resumeCompeting);
			}
			const armed = arm?.();
			if (armed && !entered) logDeferral(busy);
		}

		async function refreshAllEpisodeCaches(
			resumeFailed: boolean,
			automaticRenewal: AutomaticObservationRenewalMode | "none" = "none",
		) {
			if (closing) return;
			if (isRunning) {
				app.log.warn("Jellyfin episode cache refresh already running, skipping");
				return;
			}
			isRunning = true;
			try {
				await runAccepted(() =>
					app.schedulerRegistry.track(JOB_ID.jellyfinEpisodeCache, async () => {
						const instances = await app.prisma.serviceInstance.findMany({
							where: { service: { in: ["JELLYFIN", "EMBY"] }, enabled: true },
						});

						if (closing || instances.length === 0) return;

						await Promise.all(
							instances.map(async (instance) => {
								if (closing) return;
								try {
									await cleanupCompletedJellyfinEpisodeArtifacts(app.prisma, instance.id, {
										signal: cancellation.signal,
										dbProvider: app.dbProvider,
									});
								} catch (error) {
									if (cancellation.signal.aborted && error === cancellation.signal.reason) return;
									app.log.warn(
										{ category: "jellyfin-episode-post-publication-cleanup-failed" },
										"Jellyfin episode post-publication cleanup deferred",
									);
								}
								if (closing) return;
								try {
									await cleanupObsoleteJellyfinEpisodeGenerations(
										app.prisma,
										{ userId: instance.userId, instanceId: instance.id },
										{ signal: cancellation.signal },
									);
								} catch (error) {
									if (cancellation.signal.aborted && error === cancellation.signal.reason) return;
									app.log.warn(
										{ category: "jellyfin-episode-generation-cleanup-failed" },
										"Jellyfin episode generation cleanup deferred",
									);
								}
								if (closing) return;
								// Initial pages belong to the single tracked round. Detached
								// continuations and bridge retries receive their own observation.
								await admitRefreshInstance(
									instance,
									resumeFailed,
									0,
									0,
									automaticRenewal,
									"covered-by-round",
								);
							}),
						);
					}),
				);
			} catch (error) {
				if (!(error instanceof CleanupMaintenanceConflictError)) throw error;
				app.log.debug("Jellyfin episode cache round paused for database maintenance");
			} finally {
				isRunning = false;
			}
		}

		const schedulerBridge = ensureEpisodeRefreshScheduler(app);
		const unregisterRetry = schedulerBridge.episodeRefreshScheduler.register(
			"jellyfin_episode",
			async ({ userId, instanceId }) => {
				if (closing) return { status: "unavailable" };
				try {
					return await runAccepted<EpisodeRefreshRetryResult>(async () => {
						const instance = await app.prisma.serviceInstance.findFirst({
							where: {
								id: instanceId,
								userId,
								service: { in: ["JELLYFIN", "EMBY"] },
								enabled: true,
							},
						});
						if (!instance) return { status: "ineligible" };
						if (closing) return { status: "unavailable" };
						if (runningInstances.has(instance.id) || hasContinuation(instance.id)) {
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
			if (closing) return;
			timeoutHandle = setTimeout(() => {
				if (closing) return;
				refreshAllEpisodeCaches(true, "provider-unavailable-cooldown").catch(() =>
					app.log.error(
						{ category: "initial-refresh-failed" },
						"Jellyfin episode cache initial refresh failed",
					),
				);
				if (closing) return;
				intervalHandle = setInterval(() => {
					refreshAllEpisodeCaches(false, "provider-unavailable-cooldown").catch(() =>
						app.log.error(
							{ category: "scheduled-refresh-failed" },
							"Jellyfin episode cache scheduled refresh failed",
						),
					);
				}, INTERVAL_MS);
			}, STARTUP_DELAY_MS);
		});

		function closeAdmission() {
			if (closing) return;
			closing = true;
			cancellation.abort();
			unregisterRetry();
			if (timeoutHandle) clearTimeout(timeoutHandle);
			if (intervalHandle) clearInterval(intervalHandle);
			for (const { handle } of wakes.values()) clearTimeout(handle);
			wakes.clear();
			timeoutHandle = null;
			intervalHandle = null;
		}

		app.addHook("preClose", async () => closeAdmission());
		app.addHook("onClose", async () => {
			closeAdmission();
			while (pendingOperations.size > 0) {
				await Promise.all([...pendingOperations]);
			}
		});

		app.log.info(
			{ intervalMs: INTERVAL_MS, startupDelayMs: STARTUP_DELAY_MS },
			"Jellyfin episode cache scheduler initialized",
		);
	},
	{
		name: "jellyfin-episode-cache-scheduler",
		dependencies: ["prisma", "security", "scheduler-registry"],
	},
);

export default jellyfinEpisodeCacheSchedulerPlugin;
