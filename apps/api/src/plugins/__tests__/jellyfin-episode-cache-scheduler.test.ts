import Fastify, { type FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RestoreRuntimeAdmissionError } from "../../lib/backup/restore-runtime-admission.js";
import * as runtimeClient from "../../lib/backup/restore-runtime-client.js";
import {
	JELLYFIN_EPISODE_PARENT_REFRESH_CONTINUATION_DELAY_MS,
	JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
} from "../../lib/jellyfin/jellyfin-episode-refresh-policy.js";
import * as cleanupGate from "../../lib/library-cleanup/cleanup-maintenance-gate.js";

const mocks = vi.hoisted(() => ({
	contention: new Error("synthetic refused proof"),
	refresh: vi.fn(),
	runSingleFlight: vi.fn(),
	cleanupEpisodeGenerations: vi.fn(),
}));

// Exercise scheduler policy independently of the actor's native classifier test.
vi.mock("../../lib/backup/restore-runtime-admission.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../lib/backup/restore-runtime-admission.js")>();
	return {
		...actual,
		isRestoreRuntimeContention: (error: unknown) =>
			error === mocks.contention || actual.isRestoreRuntimeContention(error),
	};
});

vi.mock("../../lib/jellyfin/jellyfin-episode-cache-refresher.js", () => ({
	refreshOwnedJellyfinEpisodeCache: mocks.refresh,
}));
vi.mock("../../lib/jellyfin/jellyfin-cache-singleflight.js", () => ({
	runJellyfinCacheRefreshSingleFlight: mocks.runSingleFlight,
}));
vi.mock("../../lib/jellyfin/jellyfin-episode-generation-repository.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../lib/jellyfin/jellyfin-episode-generation-repository.js")
	>()),
	cleanupObsoleteJellyfinEpisodeGenerations: mocks.cleanupEpisodeGenerations,
}));

import { dispatchPulseAction } from "../../lib/pulse/actions.js";
import { KNOWN_JOBS } from "../../lib/scheduler-registry/job-definitions.js";
import { SchedulerRegistry } from "../../lib/scheduler-registry/scheduler-registry.js";
import type { FastifyWithEpisodeRefreshScheduler } from "../../lib/services/episode-refresh-scheduler-bridge.js";
import { ProviderIdentityGuardError } from "../../lib/services/provider-identity-guard.js";
import jellyfinEpisodeCacheSchedulerPlugin, {
	refreshScheduledJellyfinEpisodeCacheInstance,
} from "../jellyfin-episode-cache-scheduler.js";

function instance(service: "JELLYFIN" | "EMBY" = "EMBY") {
	return {
		id: "instance-1",
		userId: "user-1",
		service,
		label: "Private label",
		baseUrl: "https://provider.example.com",
		externalUrl: null,
		encryptedApiKey: "encrypted-api-key",
		encryptionIv: "api-iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
		isDefault: false,
		enabled: true,
		storageGroupId: null,
		hasLocalFilesystemAccess: false,
		pathPrefix: null,
		connectionGeneration: 7,
		expectedIdentity: "provider-1",
		identityKind: null,
		identityStatus: "VERIFIED",
		identityGeneration: 3,
		identityVerifiedAt: null,
		identityLastCheckedAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}

function app() {
	return {
		encryptor: { decrypt: vi.fn() },
		prisma: {},
		log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
	};
}

describe("refreshScheduledJellyfinEpisodeCacheInstance", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.runSingleFlight.mockImplementation(
			async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
				await refresh(),
		);
		mocks.refresh.mockResolvedValue({ complete: true, upserted: 1, errors: 0, progressed: false });
	});

	it.each(["JELLYFIN", "EMBY"] as const)(
		"forwards the raw %s instance and encryptor through the episode flight",
		async (service) => {
			const state = app();
			const stored = instance(service);
			const result = await refreshScheduledJellyfinEpisodeCacheInstance(
				state as never,
				stored as never,
				true,
			);

			expect(mocks.runSingleFlight).toHaveBeenCalledWith(
				expect.objectContaining({
					id: stored.id,
					userId: stored.userId,
					encryptedApiKey: stored.encryptedApiKey,
				}),
				"jellyfin_episode",
				expect.any(Function),
			);
			expect(mocks.refresh).toHaveBeenCalledWith({
				prisma: state.prisma,
				encryptor: state.encryptor,
				instance: stored,
				log: state.log,
				resumeFailed: true,
			});
			expect(result).toEqual({ complete: true, upserted: 1, errors: 0, progressed: false });
			expect(state.encryptor.decrypt).not.toHaveBeenCalled();
			expect(state.log.error).not.toHaveBeenCalled();
		},
	);

	it("passes the configured database URL internally to the episode finalizer context", async () => {
		const state = { ...app(), config: { DATABASE_URL: "file:/config/prod.db" } };
		await refreshScheduledJellyfinEpisodeCacheInstance(state as never, instance() as never);

		expect(mocks.refresh).toHaveBeenCalledWith(
			expect.objectContaining({ databaseUrl: "file:/config/prod.db" }),
		);
	});

	it("logs only bounded generic data when an owned refresh rejects", async () => {
		const state = app();
		const stored = instance();
		const secret = "secret-error-marker";
		mocks.runSingleFlight.mockRejectedValue(new Error(secret));

		await refreshScheduledJellyfinEpisodeCacheInstance(state as never, stored as never);

		const errorCalls = state.log.error.mock.calls;
		expect(errorCalls).toHaveLength(1);
		expect(errorCalls[0]).toEqual([
			{ instanceId: stored.id, category: "refresh-failed" },
			"Jellyfin episode cache refresh failed for instance",
		]);
		expect(errorCalls.flat()).not.toContain(secret);
		expect(errorCalls.flat()).not.toContain(stored.label);
		expect(errorCalls.flat()).not.toContain(stored.baseUrl);
		expect(state.log.error).toHaveBeenCalledWith(
			{ instanceId: stored.id, category: "refresh-failed" },
			"Jellyfin episode cache refresh failed for instance",
		);
	});

	it.each(["JELLYFIN", "EMBY"] as const)(
		"classifies typed %s shutdown cancellation without reporting success",
		async (service) => {
			const state = app();
			const stored = instance(service);
			const cancellation = new AbortController();
			cancellation.abort();
			mocks.refresh.mockRejectedValue(
				new ProviderIdentityGuardError("PUBLICATION_CANCELLED", "private cancellation detail"),
			);

			const result = await refreshScheduledJellyfinEpisodeCacheInstance(
				state as never,
				stored as never,
				true,
				"none",
				cancellation.signal,
			);

			expect(result).toBeNull();
			expect(state.log.error).not.toHaveBeenCalled();
			expect(state.log.info.mock.calls).toEqual([
				[
					{ instanceId: stored.id, category: "refresh-cancelled" },
					"Jellyfin episode cache refresh cancelled during shutdown",
				],
			]);
			expect(state.prisma).toEqual({});
		},
	);

	it.each([
		"absent signal",
		"live signal",
		"unrelated error during shutdown",
		"spoofed cancellation code",
		"other identity error during shutdown",
	] as const)("retains refresh failure for %s", async (scenario) => {
		const state = app();
		const stored = instance();
		const cancellation = new AbortController();
		if (scenario !== "live signal") cancellation.abort();
		const error =
			scenario === "unrelated error during shutdown"
				? new Error("private claim-release failure")
				: scenario === "spoofed cancellation code"
					? Object.assign(new Error("private failure"), { code: "PUBLICATION_CANCELLED" })
					: new ProviderIdentityGuardError(
							scenario === "other identity error during shutdown"
								? "IDENTITY_UNAVAILABLE"
								: "PUBLICATION_CANCELLED",
							"private failure",
						);
		mocks.refresh.mockRejectedValue(error);

		const result = await refreshScheduledJellyfinEpisodeCacheInstance(
			state as never,
			stored as never,
			true,
			"none",
			scenario === "absent signal" ? undefined : cancellation.signal,
		);

		expect(result).toBeNull();
		expect(state.log.info).not.toHaveBeenCalled();
		expect(state.log.error.mock.calls).toEqual([
			[
				{ instanceId: stored.id, category: "refresh-failed" },
				"Jellyfin episode cache refresh failed for instance",
			],
		]);
	});
});

describe("Jellyfin episode cache scheduler lifecycle", () => {
	let app: FastifyInstance;
	let findInstances: ReturnType<typeof vi.fn>;
	let findRetryInstance: ReturnType<typeof vi.fn>;
	let findFailedRun: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		mocks.runSingleFlight.mockImplementation(
			async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
				await refresh(),
		);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 0, progressed: false });
		findInstances = vi
			.fn()
			.mockResolvedValue([instance("JELLYFIN"), { ...instance("EMBY"), id: "instance-2" }]);
		findRetryInstance = vi.fn();
		findFailedRun = vi.fn().mockResolvedValue(null);
		app = Fastify({ logger: false });

		void app.register(
			fastifyPlugin(
				async (server) => {
					server.decorate("prisma", {
						serviceInstance: { findMany: findInstances, findFirst: findRetryInstance },
						providerObservationRun: { findFirst: findFailedRun },
					} as never);
				},
				{ name: "prisma" },
			),
		);
		void app.register(
			fastifyPlugin(
				async (server) => {
					server.decorate("encryptor", {} as never);
				},
				{ name: "security" },
			),
		);
		void app.register(
			fastifyPlugin(
				async (server) => {
					const registry = new SchedulerRegistry();
					for (const definition of KNOWN_JOBS) registry.register(definition);
					server.decorate("schedulerRegistry", registry);
				},
				{ name: "scheduler-registry" },
			),
		);
	});

	function manual(stored: { userId: string; id: string }) {
		return (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"jellyfin_episode",
			{ userId: stored.userId, instanceId: stored.id },
		);
	}

	function hold() {
		let release!: () => void;
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { wait, release };
	}

	async function pendingPage(recovery: boolean, service: "EMBY" | "JELLYFIN" = "JELLYFIN") {
		const stored = instance(service);
		findInstances.mockResolvedValue([stored]);
		findRetryInstance.mockResolvedValue(stored);
		const delay = recovery ? 90_000 : JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS;
		mocks.refresh
			.mockResolvedValueOnce(
				recovery
					? { complete: false, errors: 1, renewalDeadline: new Date(Date.now() + 360_000 + delay) }
					: { complete: false, errors: 0, progressed: true },
			)
			.mockResolvedValue({ complete: true, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(360_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		return { stored, delay, guard: vi.spyOn(cleanupGate, "withIndependentCleanupOperationGuard") };
	}

	it.each([
		["JELLYFIN", false],
		["JELLYFIN", true],
		["EMBY", false],
		["EMBY", true],
	] as const)(
		"defers detached admission after contention on %s (recovery %s)",
		async (service, recovery) => {
			const { guard, delay } = await pendingPage(recovery, service);
			guard.mockRejectedValueOnce(mocks.contention);
			await vi.advanceTimersByTimeAsync(delay);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(29_999);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			expect(guard).toHaveBeenCalledTimes(2);
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
			expect(mocks.refresh.mock.calls[1]?.[0]).toMatchObject({
				resumeFailed: false,
				automaticRenewal: "provider-unavailable-cooldown",
				instance: expect.objectContaining({ service }),
			});
		},
	);

	it.each([false, true])(
		"coalesces manual and scheduled work during proof while a sibling can proceed (recovery %s)",
		async (recovery) => {
			const { guard, delay, stored } = await pendingPage(recovery);
			const sibling = { ...stored, id: "sibling" };
			findInstances.mockResolvedValue([stored, sibling]);
			const proof = hold();
			guard.mockImplementationOnce(async (run) => {
				await proof.wait;
				return run();
			});
			try {
				await vi.advanceTimersByTimeAsync(delay);
				expect(guard).toHaveBeenCalledOnce();
				expect(await manual(stored)).toEqual({ status: "accepted" });
				await vi.advanceTimersByTimeAsync(6 * 3_600_000 - delay);
				expect(mocks.refresh).toHaveBeenCalledTimes(2);
				expect(mocks.refresh.mock.lastCall?.[0].instance.id).toBe(sibling.id);
			} finally {
				proof.release();
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(mocks.refresh).toHaveBeenCalledTimes(3);
			expect(mocks.refresh.mock.lastCall?.[0].instance.id).toBe(stored.id);
		},
	);

	it.each([false, true])(
		"joins a pending proof on close and fences callback entry (recovery %s)",
		async (recovery) => {
			const { guard, delay, stored } = await pendingPage(recovery);
			const proof = hold();
			guard.mockImplementationOnce(async (run) => {
				await proof.wait;
				return run();
			});
			await vi.advanceTimersByTimeAsync(delay);
			let done = false;
			const close = app.close().then(() => {
				done = true;
			});
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(done).toBe(false);
				expect(await manual(stored)).toEqual({ status: "unavailable" });
			} finally {
				proof.release();
				await close;
			}
			await vi.advanceTimersByTimeAsync(120_000);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledOnce();
		},
	);

	it.each([false, true])(
		"revalidates delayed ownership without consuming a replacement owner retry (recovery %s)",
		async (recovery) => {
			const { guard, delay, stored } = await pendingPage(recovery);
			const replacement = { ...stored, userId: "replacement" };
			guard
				.mockRejectedValueOnce(mocks.contention)
				.mockRejectedValueOnce(mocks.contention)
				.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError());
			await vi.advanceTimersByTimeAsync(delay + 89_999);
			expect(guard).toHaveBeenCalledTimes(3);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			if (!recovery) expect(await manual(stored)).toEqual({ status: "accepted" });
			findRetryInstance.mockResolvedValue(replacement);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			const next = await manual(replacement);
			expect(next.status).toBe("accepted");
			if (next.status === "accepted") await next.backgroundTask;
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
			expect(mocks.refresh.mock.lastCall?.[0].instance).toBe(replacement);
		},
	);

	it.each([false, true])(
		"contains permanent loss and even a failed diagnostic (recovery %s)",
		async (recovery) => {
			const { guard, delay } = await pendingPage(recovery);
			guard.mockRejectedValueOnce(new RestoreRuntimeAdmissionError());
			const info = vi.spyOn(app.log, "info");
			const diagnostic = vi.spyOn(app.log, "error").mockImplementationOnce(() => {
				throw new Error("diagnostic failure");
			});
			await vi.advanceTimersByTimeAsync(delay + 120_000);
			expect(info).not.toHaveBeenCalled();
			expect(diagnostic).toHaveBeenCalledWith(
				{
					category: "jellyfin-episode-cache-timer-failed",
					phase: recovery ? "recovery" : "continuation",
				},
				expect.any(String),
			);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledOnce();
		},
	);

	it.each([false, true])(
		"discards an unconfirmed successor after a counted page (recovery %s)",
		async (recovery) => {
			const { guard, delay } = await pendingPage(recovery);
			guard.mockImplementationOnce(async (run) => {
				await run();
				throw mocks.contention;
			});
			mocks.refresh.mockResolvedValueOnce({ complete: false, errors: 0, progressed: true });
			await vi.advanceTimersByTimeAsync(delay + 120_000);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		},
	);

	it("ignores a stale recovery callback after manual replacement and on close", async () => {
		const timers = vi.spyOn(globalThis, "setTimeout");
		const { stored, delay, guard } = await pendingPage(true);
		const stale = timers.mock.calls.find(([, ms]) => ms === delay)?.[0] as () => void;
		mocks.refresh.mockResolvedValueOnce({
			complete: false,
			errors: 1,
			renewalDeadline: new Date(Date.now() + 120_000),
		});
		const next = await manual(stored);
		if (next.status === "accepted") await next.backgroundTask;
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		const replacement = timers.mock.calls.find(([, ms]) => ms === 120_000)?.[0] as () => void;
		guard.mockClear();
		stale();
		await vi.advanceTimersByTimeAsync(119_999);
		expect(guard).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await app.close();
		replacement();
		await vi.advanceTimersByTimeAsync(1);
		expect(guard).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"joins cancelled work and a held release without arming a successor (recovery %s)",
		async (recovery) => {
			const { guard, delay } = await pendingPage(recovery, "EMBY");
			const release = hold();
			guard.mockImplementationOnce(async (run) => {
				const result = await run();
				await release.wait;
				return result;
			});
			mocks.refresh.mockImplementationOnce(
				({ signal }: { signal: AbortSignal }) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => reject(new ProviderIdentityGuardError("PUBLICATION_CANCELLED", "private")),
							{ once: true },
						);
					}),
			);
			await vi.advanceTimersByTimeAsync(delay);
			let done = false;
			const close = app.close().then(() => {
				done = true;
			});
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(mocks.refresh.mock.lastCall?.[0].signal.aborted).toBe(true);
				expect(done).toBe(false);
			} finally {
				release.release();
				await close;
			}
			await vi.advanceTimersByTimeAsync(600_000);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		},
	);

	it.each([
		null,
		{ identityGeneration: 4 },
		{ connectionGeneration: 8 },
		{ enabled: false },
		{ service: "EMBY" },
	])("fences removed or changed authority after a delayed recovery (%j)", async (change) => {
		const { stored, delay, guard } = await pendingPage(true);
		guard.mockRejectedValueOnce(mocks.contention);
		findRetryInstance.mockResolvedValue(change && { ...stored, ...change });
		await vi.advanceTimersByTimeAsync(delay + 120_000);
		expect(findRetryInstance).toHaveBeenCalledWith({
			where: {
				id: stored.id,
				userId: stored.userId,
				enabled: true,
				service: { in: ["JELLYFIN", "EMBY"] },
			},
		});
		expect(guard).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("does not leave a second cooldown after a maintenance-deferred manual replacement", async () => {
		const { stored, guard, delay } = await pendingPage(true);
		guard
			.mockImplementationOnce(async (run) => run())
			.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError());
		const result = await manual(stored);
		if (result.status !== "accepted") throw new Error("Expected accepted retry");
		await result.backgroundTask;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh.mock.lastCall?.[0]).toMatchObject({ resumeFailed: true });
		await vi.advanceTimersByTimeAsync(delay);
		expect(guard).toHaveBeenCalledTimes(3);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it.each(["busy", "entered", "lost", "release failed", "close"] as const)(
		"settles a cooldown due during a competing proof (%s)",
		async (outcome) => {
			const { guard, stored, delay } = await pendingPage(true, "EMBY");
			const proof = hold();
			await vi.advanceTimersByTimeAsync(delay - 50);
			guard
				.mockImplementationOnce(async (run) => run())
				.mockImplementationOnce(async (run) => {
					await proof.wait;
					if (outcome === "busy" || outcome === "close") throw mocks.contention;
					if (outcome === "lost") throw new RestoreRuntimeAdmissionError();
					const result = await run();
					if (outcome === "release failed") throw mocks.contention;
					return result;
				});
			const ack = await manual(stored);
			if (ack.status !== "accepted" || !ack.backgroundTask) throw new Error("Expected manual task");
			const task = ack.backgroundTask.catch((error: unknown) => error);
			let close: Promise<void> | undefined;
			try {
				await vi.advanceTimersByTimeAsync(60);
				expect(guard).toHaveBeenCalledTimes(2);
				expect(mocks.refresh).toHaveBeenCalledOnce();
				if (outcome === "close") {
					close = app.close();
					await vi.advanceTimersByTimeAsync(0);
				}
			} finally {
				proof.release();
			}
			const result = await task;
			await close;
			await vi.advanceTimersByTimeAsync(120_000);
			if (outcome === "busy") {
				expect(result).toBe(mocks.contention);
				expect(guard).toHaveBeenCalledTimes(3);
				expect(mocks.refresh.mock.lastCall?.[0]).toMatchObject({
					resumeFailed: false,
					automaticRenewal: "provider-unavailable-cooldown",
				});
			} else {
				expect(guard).toHaveBeenCalledTimes(2);
			}
			expect(mocks.refresh).toHaveBeenCalledTimes(
				outcome === "lost" || outcome === "close" ? 1 : 2,
			);
		},
	);

	it("retains manual supersession while recovery admission is deferred", async () => {
		const { guard, stored, delay } = await pendingPage(true);
		guard.mockRejectedValueOnce(mocks.contention);
		await vi.advanceTimersByTimeAsync(delay);
		const ack = await manual(stored);
		if (ack.status !== "accepted") throw new Error("Expected manual retry");
		expect(ack.backgroundTask).toBeInstanceOf(Promise);
		await ack.backgroundTask;
		expect(mocks.refresh.mock.lastCall?.[0]).toMatchObject({ resumeFailed: true });
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("keeps the maintenance wake even when debug logging throws", async () => {
		const { guard, delay } = await pendingPage(false);
		guard.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError());
		const debug = vi.spyOn(app.log, "debug").mockImplementationOnce(() => {
			throw new Error("diagnostic failure");
		});
		await vi.advanceTimersByTimeAsync(delay + 30_000);
		expect(debug).toHaveBeenCalledOnce();
		expect(guard).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("reports only confirmed busy deferrals once per minute even if info logging fails", async () => {
		const { guard, delay } = await pendingPage(true, "EMBY");
		const info = vi.spyOn(app.log, "info");
		guard
			.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError())
			.mockRejectedValueOnce(mocks.contention)
			.mockRejectedValueOnce(mocks.contention)
			.mockRejectedValueOnce(mocks.contention);
		await vi.advanceTimersByTimeAsync(delay);
		expect(info).not.toHaveBeenCalled();
		info.mockImplementationOnce((fields: unknown) => {
			if (fields && typeof fields === "object" && "category" in fields)
				throw new Error("diagnostic failure");
		});
		await vi.advanceTimersByTimeAsync(30_000);
		expect(info.mock.calls).toEqual([
			[
				{
					category: "jellyfin-episode-cache-admission-deferred",
					reason: "database-busy",
				},
				expect.any(String),
			],
		]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(info).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(info).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(guard).toHaveBeenCalledTimes(5);
	});

	it("routes Jellyfin Pulse Retry into the continuation chain with a fresh owner lookup", async () => {
		const stored = instance("JELLYFIN");
		findRetryInstance.mockResolvedValue(stored);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		const result = await dispatchPulseAction(
			app,
			stored.userId,
			{
				kind: "cache.refresh",
				target: { instanceId: stored.id, cacheType: "jellyfin_episode" },
				label: "Retry refresh",
				destructive: false,
			},
			app.log,
		);
		expect(result).toMatchObject({ status: "ok", backgroundTask: expect.any(Promise) });
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(mocks.refresh.mock.calls[0]![0].resumeFailed).toBe(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls.slice(1).map(([input]) => input.resumeFailed)).toEqual([false]);
	});

	it.each(["wrong owner", "disabled instance"])("rejects manual Retry for %s", async () => {
		findRetryInstance.mockResolvedValue(null);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		const result = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"jellyfin_episode",
			{
				userId: "user-1",
				instanceId: "instance-1",
			},
		);
		expect(result).toEqual({ status: "ineligible" });
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	afterEach(async () => {
		if (!app.initialConfig) return;
		await app.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("does not arm a timer before the earlier recovery onReady hook completes", async () => {
		const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const intervalSpy = vi.spyOn(globalThis, "setInterval");
		let schedulerTimersWhenRecoveryReady = -1;
		await app.register(
			fastifyPlugin(
				async (server) => {
					server.addHook("onReady", async () => {
						schedulerTimersWhenRecoveryReady =
							timeoutSpy.mock.calls.filter(([, delay]) => delay === 6 * 60 * 1000).length +
							intervalSpy.mock.calls.filter(([, delay]) => delay === 6 * 60 * 60 * 1000).length;
					});
				},
				{ name: "provider-cache-attempt-recovery" },
			),
		);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);

		await app.ready();

		expect(schedulerTimersWhenRecoveryReady).toBe(0);
		expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 6 * 60 * 1000)).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(intervalSpy.mock.calls.filter(([, delay]) => delay === 6 * 60 * 60 * 1000)).toHaveLength(
			1,
		);
	});

	it("continues each unfinished instance after 30 seconds without resuming failed units", async () => {
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls.map(([input]) => input.resumeFailed)).toEqual([true, true]);

		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		expect(mocks.refresh.mock.calls.slice(2).map(([input]) => input.resumeFailed)).toEqual([
			false,
			false,
		]);
	});

	it("rechecks a parent refresh wait after 30 seconds and completes automatically", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 0,
				progressed: false,
				parentRefreshPending: true,
			})
			.mockResolvedValueOnce({ complete: true, errors: 0, upserted: 16, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(findFailedRun).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(JELLYFIN_EPISODE_PARENT_REFRESH_CONTINUATION_DELAY_MS);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0]).toMatchObject({ resumeFailed: false });
	});

	it("retries one unexpected refresh rejection through the bounded continuation chain", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.runSingleFlight
			.mockRejectedValueOnce(new Error("private refresh failure"))
			.mockImplementation(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 0, progressed: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.runSingleFlight).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(mocks.refresh.mock.calls[0]![0].resumeFailed).toBe(false);
		expect(mocks.refresh.mock.calls[0]![0].automaticRenewal).toBeUndefined();
	});

	it("stops unexpected refresh rejections after the finite transient budget", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.runSingleFlight.mockRejectedValue(new Error("private refresh failure"));
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.runSingleFlight).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(4);
	});

	it("preserves the transient budget across no-progress and query failures", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockRejectedValue(new Error("private state failure"));
		mocks.runSingleFlight
			.mockRejectedValueOnce(new Error("private refresh failure"))
			.mockImplementationOnce(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			)
			.mockRejectedValueOnce(new Error("private refresh failure"))
			.mockImplementationOnce(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			)
			.mockRejectedValue(new Error("private refresh failure"));
		mocks.refresh
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 0, progressed: false })
			.mockResolvedValue({ complete: false, upserted: 0, errors: 1, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.runSingleFlight).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(5);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(5);
	});

	it("resets the transient budget only after durable progress", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		mocks.runSingleFlight
			.mockImplementationOnce(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			)
			.mockImplementationOnce(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			)
			.mockRejectedValueOnce(new Error("private refresh failure"))
			.mockImplementation(
				async (_authority: unknown, _cacheType: unknown, refresh: () => Promise<unknown>) =>
					await refresh(),
			);
		mocks.refresh
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: false })
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 0, progressed: true })
			.mockResolvedValue({ complete: true, upserted: 0, errors: 0, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.runSingleFlight).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(4);
	});

	it("uses a fresh retry budget when progressed work meets a state-query failure", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun
			.mockResolvedValueOnce({ state: "running", nextAttemptAt: null })
			.mockResolvedValueOnce({ state: "running", nextAttemptAt: null })
			.mockResolvedValueOnce({ state: "running", nextAttemptAt: null })
			.mockRejectedValueOnce(new Error("private state failure"));
		mocks.refresh
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: false })
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: false })
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: false })
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: true })
			.mockResolvedValue({ complete: true, upserted: 0, errors: 0, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.runSingleFlight).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(120_000);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(5);
		expect(mocks.refresh.mock.calls[4]![0].resumeFailed).toBe(false);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.runSingleFlight).toHaveBeenCalledTimes(5);
	});

	it("continues a successfully progressed instance after the shared ten-second delay", async () => {
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 0, progressed: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("stops after an explicit deferred renewal even when the run rereads as running", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 0,
			progressed: false,
			renewalDeferred: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
	});

	it.each([0, 1])(
		"does not continue when a refresh settles after close (errors=%i)",
		async (errors) => {
			findInstances.mockResolvedValue([instance("JELLYFIN")]);
			let settle!: (value: unknown) => void;
			mocks.refresh.mockImplementation(
				() =>
					new Promise((resolve) => {
						settle = resolve;
					}),
			);
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();
			await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
			expect(mocks.refresh).toHaveBeenCalledTimes(1);
			const closing = app.close();
			await vi.advanceTimersByTimeAsync(0);
			settle({ complete: false, upserted: 0, errors, progressed: true });
			await closing;
			await vi.advanceTimersByTimeAsync(60_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(1);
			expect(findFailedRun).not.toHaveBeenCalled();
		},
	);

	it("does not continue when the retry-state read settles after close", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 1, progressed: false });
		let settle!: (value: unknown) => void;
		findFailedRun.mockImplementation(
			() =>
				new Promise((resolve) => {
					settle = resolve;
				}),
		);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(findFailedRun).toHaveBeenCalledTimes(1);
		const closing = app.close();
		await vi.advanceTimersByTimeAsync(0);
		settle({ state: "running", nextAttemptAt: null });
		await closing;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
	});

	it("does not schedule continuation after a complete refresh", async () => {
		mocks.refresh.mockResolvedValue({ complete: true, upserted: 1, errors: 0, progressed: false });
		const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		const continuationTimerCount = timeoutSpy.mock.calls.filter(
			([, delay]) => delay === 1_000 || delay === 30_000,
		).length;

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(
			timeoutSpy.mock.calls.filter(([, delay]) => delay === 1_000 || delay === 30_000),
		).toHaveLength(continuationTimerCount);
	});

	it("continues successful episode pages after one second", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 0, progressed: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("uses cooldown admission at startup and on recurring ticks", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({ complete: true, upserted: 1, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);

		expect(mocks.refresh.mock.calls.map(([input]) => input.resumeFailed)).toEqual([true, false]);
		expect(mocks.refresh.mock.calls[0]![0].automaticRenewal).toBe("provider-unavailable-cooldown");
		expect(mocks.refresh.mock.calls[1]![0].automaticRenewal).toBe("provider-unavailable-cooldown");
	});

	it("replays obsolete generation cleanup before startup admission", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.cleanupEpisodeGenerations.mockResolvedValue(1);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.cleanupEpisodeGenerations).toHaveBeenCalledWith(
			app.prisma,
			{ userId: "user-1", instanceId: "instance-1" },
			{ signal: expect.any(AbortSignal) },
		);
		const signal = mocks.cleanupEpisodeGenerations.mock.calls[0]![2].signal;
		expect(signal.aborted).toBe(false);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await app.close();
		expect(signal.aborted).toBe(true);
	});

	it("starts separate instances independently instead of serializing provider work", async () => {
		let releaseFirst: (value: { complete: boolean; upserted: number; errors: number }) => void =
			() => undefined;
		mocks.refresh
			.mockImplementationOnce(
				async () =>
					await new Promise<{ complete: boolean; upserted: number; errors: number }>((resolve) => {
						releaseFirst = resolve;
					}),
			)
			.mockResolvedValue({ complete: true, upserted: 0, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		try {
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		} finally {
			releaseFirst({ complete: true, upserted: 0, errors: 0 });
			await Promise.resolve();
		}
	});

	it("honors persisted retry deadlines, retains recovery mode, and stops when exhausted", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		const delays = [30_000, 120_000, 600_000];
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 1 });
		findFailedRun.mockImplementation(async () => {
			const delay = delays.shift();
			return delay === undefined
				? { state: "failed", nextAttemptAt: null }
				: { state: "failed", nextAttemptAt: new Date(Date.now() + delay) };
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		for (const [index, [context]] of mocks.refresh.mock.calls.entries()) {
			expect(context).toMatchObject({
				resumeFailed: index === 0,
				automaticRenewal: "provider-unavailable-cooldown",
			});
		}
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("schedules one provider recovery callback at the trusted renewal deadline", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		const deadline = new Date(Date.now() + 36 * 60 * 1000);
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				progressed: false,
				renewalDeadline: deadline,
			})
			.mockResolvedValue({ complete: true, errors: 0, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0]).toMatchObject({
			resumeFailed: false,
			automaticRenewal: "provider-unavailable-cooldown",
		});
	});

	it("retains recovery mode for a bounded pre-renewal failure at the deadline", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				progressed: false,
				renewalDeadline: new Date(Date.now() + 36 * 60_000),
			})
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				progressed: false,
				retryablePreRenewalFailure: true,
			})
			.mockResolvedValue({ complete: true, errors: 0, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(36 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		expect(mocks.refresh.mock.calls[2]![0]).toMatchObject({
			resumeFailed: false,
			automaticRenewal: "provider-unavailable-cooldown",
		});
	});

	it("bounds pre-renewal retries and never carries renewal mode after an unclassified rejection", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			progressed: false,
			retryablePreRenewalFailure: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60_000 + 30_000 + 120_000 + 600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		mocks.refresh
			.mockRejectedValueOnce(new Error("unclassified"))
			.mockResolvedValue({ complete: true, errors: 0 });
		await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
		expect(mocks.refresh.mock.calls.at(-1)![0].automaticRenewal).toBeUndefined();
	});

	it("recovers after a 46-minute outage without restarting or manual retry", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		const started = Date.now();
		mocks.refresh.mockImplementation(async () =>
			Date.now() < started + 46 * 60_000
				? {
						complete: false,
						errors: 1,
						progressed: false,
						renewalDeferred: true,
						renewalDeadline: new Date(Date.now() + 30 * 60_000),
					}
				: { complete: true, errors: 0, progressed: true },
		);
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(46 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		for (const [input] of mocks.refresh.mock.calls.slice(1)) {
			expect(input).toMatchObject({
				resumeFailed: false,
				automaticRenewal: "provider-unavailable-cooldown",
			});
		}
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
	});

	it("cancels a pending provider recovery when the scheduler closes", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			progressed: false,
			renewalDeadline: new Date(Date.now() + 36 * 60_000),
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		await app.close();
		await vi.advanceTimersByTimeAsync(40 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("manual recovery cancels the old provider recovery deadline", async () => {
		const stored = instance("JELLYFIN");
		findInstances.mockResolvedValue([stored]);
		findRetryInstance.mockResolvedValue(stored);
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				progressed: false,
				renewalDeadline: new Date(Date.now() + 36 * 60_000),
			})
			.mockResolvedValue({ complete: true, errors: 0, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		const result = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"jellyfin_episode",
			{ userId: stored.userId, instanceId: stored.id },
		);
		expect(result.status).toBe("accepted");
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(31 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("replans once without an active run and retains the replan budget across successful pages", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				progressed: false,
				replanRequired: true,
			})
			.mockResolvedValueOnce({ complete: false, errors: 0, progressed: true })
			.mockResolvedValue({ complete: false, errors: 1, progressed: false, replanRequired: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0].resumeFailed).toBe(false);
		await vi.advanceTimersByTimeAsync(JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
	});

	it("does not retry a superseded attempt even if another active run exists", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			progressed: false,
			superseded: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(findFailedRun).not.toHaveBeenCalled();
	});

	it("cancels a pending catalog replan during shutdown", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			progressed: false,
			replanRequired: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(vi.getTimerCount()).toBe(2);
		await app.close();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("bounds transient identity-unavailable retries for an otherwise running durable run", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 1 });
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("retries initial unit claim contention after two seconds and keeps persistent contention bounded", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		mocks.refresh.mockResolvedValue({
			complete: false,
			upserted: 0,
			errors: 1,
			progressed: false,
			retryableClaimContention: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60_000);
		for (const [index, delay] of [2_000, 10_000, 10_000].entries()) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(mocks.refresh).toHaveBeenCalledTimes(index + 1);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.refresh).toHaveBeenCalledTimes(index + 2);
		}
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("restores the first unit claim contention delay after durable progress", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		const refusal = {
			complete: false,
			upserted: 0,
			errors: 1,
			progressed: false,
			retryableClaimContention: true,
		};
		mocks.refresh
			.mockResolvedValueOnce(refusal)
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 0, progressed: true })
			.mockResolvedValueOnce(refusal)
			.mockResolvedValue({ complete: true, upserted: 1, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(
			6 * 60_000 + 2_000 + JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
		);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("waits 30 seconds after release and 10 seconds for each remaining unit claim contention retry", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
		const retryableFailure = { complete: false, upserted: 0, errors: 1, progressed: false };
		mocks.refresh
			.mockResolvedValueOnce(retryableFailure)
			.mockResolvedValue({ ...retryableFailure, retryableClaimContention: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(9_999);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		expect(findFailedRun).toHaveBeenCalledTimes(4);
		for (const [index, [context]] of mocks.refresh.mock.calls.entries()) {
			expect(context).toMatchObject({
				resumeFailed: index === 0,
				automaticRenewal: "provider-unavailable-cooldown",
			});
		}
	});

	it("uses the persisted deadline when the run is failed after unit claim contention", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun
			.mockImplementationOnce(async () => ({
				state: "failed",
				nextAttemptAt: new Date(Date.now() + 45_000),
			}))
			.mockResolvedValue({ state: "failed", nextAttemptAt: null });
		mocks.refresh.mockResolvedValue({
			complete: false,
			upserted: 0,
			errors: 1,
			progressed: false,
			retryableClaimContention: true,
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60_000 + 44_999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("bounds missing parent retries after a persisted failed-run deadline expires", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		const initial = 6 * 60_000;
		findFailedRun.mockResolvedValue({
			state: "failed",
			nextAttemptAt: new Date(Date.now() + initial - 1),
		});
		mocks.refresh.mockResolvedValue({
			complete: false,
			upserted: 0,
			errors: 1,
			progressed: false,
			failureCategory: "parent-status-missing",
		});
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(initial);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(2);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(29_997);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		for (const [index, delay] of [120_000, 600_000].entries()) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(mocks.refresh).toHaveBeenCalledTimes(index + 2);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.refresh).toHaveBeenCalledTimes(index + 3);
		}
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("honors a future failed-run deadline and recovers when the parent returns", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		const initial = 6 * 60_000;
		findFailedRun.mockResolvedValue({
			state: "failed",
			nextAttemptAt: new Date(Date.now() + initial + 45_000),
		});
		const missingParent = {
			complete: false,
			upserted: 0,
			errors: 1,
			progressed: false,
			failureCategory: "parent-status-missing",
		};
		mocks.refresh
			.mockResolvedValueOnce(missingParent)
			.mockResolvedValueOnce(missingParent)
			.mockResolvedValueOnce({ complete: true, errors: 0, upserted: 16, progressed: false });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(initial + 44_999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
	});

	it.each(["absent", "exhausted"] as const)(
		"does not restart missing-parent work with a %s durable retry",
		async (state) => {
			findInstances.mockResolvedValue([instance("JELLYFIN")]);
			findFailedRun.mockResolvedValue(
				state === "absent" ? null : { state: "failed", nextAttemptAt: null },
			);
			mocks.refresh.mockResolvedValue({
				complete: false,
				upserted: 0,
				errors: 1,
				progressed: false,
				failureCategory: "parent-status-missing",
			});
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();

			await vi.advanceTimersByTimeAsync(6 * 60_000 + 750_000);
			expect(mocks.refresh).toHaveBeenCalledOnce();
		},
	);

	it.each(["missing", "exhausted", "due", "future", "running"] as const)(
		"bounds proven outer refusal recovery against a %s durable run",
		async (state) => {
			findInstances.mockResolvedValue([instance("JELLYFIN")]);
			const initial = 6 * 60_000;
			const deadline = new Date(Date.now() + initial + (state === "future" ? 45_000 : -1));
			findFailedRun.mockResolvedValue(
				state === "missing"
					? null
					: {
							state: state === "running" ? "running" : "failed",
							nextAttemptAt: state === "exhausted" || state === "running" ? null : deadline,
						},
			);
			mocks.refresh.mockResolvedValue({
				complete: false,
				upserted: 0,
				errors: 1,
				progressed: false,
				retryableOuterAttemptContention: true,
			});
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();

			await vi.advanceTimersByTimeAsync(initial + 1);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			const delays =
				state === "running"
					? [2_000, 10_000, 10_000]
					: [...(state === "future" ? [45_000] : []), 30_000, 120_000, 600_000];
			for (const [index, delay] of delays.entries()) {
				await vi.advanceTimersByTimeAsync(delay - (index === 0 ? 2 : 1));
				expect(mocks.refresh).toHaveBeenCalledTimes(index + 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(mocks.refresh).toHaveBeenCalledTimes(index + 2);
			}
			await vi.advanceTimersByTimeAsync(600_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(1 + delays.length);
		},
	);

	it.each(["running", "missing", "unreadable", "busy", "closed", "lost-again"] as const)(
		"keeps finalization bound when the continuation state is %s and never starts another chain",
		async (outcome) => {
			const stored = instance("JELLYFIN");
			findInstances.mockResolvedValue([stored]);
			findRetryInstance.mockResolvedValue(stored);
			if (outcome === "unreadable" || outcome === "lost-again")
				findFailedRun.mockRejectedValueOnce(new Error("active run unavailable"));
			else if (outcome !== "missing")
				findFailedRun.mockResolvedValue({ state: "running", nextAttemptAt: null });
			const binding = {
				runId: "staged-run",
				instanceId: stored.id,
				userId: stored.userId,
				attemptedAt: Date.now(),
				resultMarker: "in_progress:11111111-1111-4111-8111-111111111111",
			};
			const unresolved = {
				complete: false,
				progressed: false,
				errors: 1,
				upserted: 0,
				retryableDependencyFailure: true,
			};
			mocks.refresh.mockImplementation(async (context) => {
				context.onPublicationEntry(binding);
				if (outcome === "lost-again" && context.publicationRetry)
					throw new Error("second reply unavailable");
				return unresolved;
			});
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();
			await vi.advanceTimersByTimeAsync(360_000);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			expect(findFailedRun).toHaveBeenCalledOnce();
			if (outcome === "closed") await app.close();
			if (outcome === "busy")
				vi.spyOn(cleanupGate, "withIndependentCleanupOperationGuard").mockRejectedValueOnce(
					mocks.contention,
				);
			await vi.advanceTimersByTimeAsync(29_999);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			if (outcome === "busy") {
				expect(mocks.refresh).toHaveBeenCalledOnce();
				await vi.advanceTimersByTimeAsync(30_000);
			}
			if (outcome !== "closed" && outcome !== "missing") {
				expect(mocks.refresh).toHaveBeenCalledTimes(2);
				expect(mocks.refresh.mock.lastCall?.[0]).toMatchObject({
					expectedCompletedRunId: "staged-run",
					publicationRetry: binding,
					resumeFailed: false,
				});
			}
			await vi.advanceTimersByTimeAsync(900_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(
				outcome === "closed" || outcome === "missing" ? 1 : 2,
			);
			expect(findFailedRun).toHaveBeenCalledOnce();
		},
	);

	it.each(["recovered", "still refused", "finalizer deferred", "replay reserved", "busy"] as const)(
		"bounds delayed publication recovery when the claim is %s",
		async (outcome) => {
			findInstances.mockResolvedValue([instance("JELLYFIN")]);
			findFailedRun.mockResolvedValue({
				id: "staged-run",
				state: "running",
				nextAttemptAt: null,
				totalUnits: 16,
				completedUnits: 16,
			});
			const refusal = {
				complete: false,
				upserted: 0,
				errors: 1,
				progressed: false,
				retryableOuterAttemptContention: true,
			};
			mocks.refresh
				.mockResolvedValueOnce(refusal)
				.mockResolvedValueOnce(refusal)
				.mockResolvedValueOnce(refusal)
				.mockResolvedValueOnce(refusal);
			if (outcome === "finalizer deferred") {
				mocks.refresh.mockResolvedValueOnce({
					complete: false,
					upserted: 0,
					errors: 1,
					progressed: false,
					retryableDependencyFailure: true,
				});
			}
			if (outcome === "replay reserved")
				mocks.refresh.mockResolvedValueOnce({
					complete: false,
					upserted: 0,
					errors: 0,
					progressed: true,
				});
			mocks.refresh.mockResolvedValue(
				outcome === "still refused" ? refusal : { complete: true, upserted: 24, errors: 0 },
			);
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();

			await vi.advanceTimersByTimeAsync(6 * 60_000 + 22_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(4);
			if (outcome === "busy") {
				findRetryInstance.mockResolvedValue(instance("JELLYFIN"));
				vi.spyOn(cleanupGate, "withIndependentCleanupOperationGuard").mockRejectedValueOnce(
					mocks.contention,
				);
				await vi.advanceTimersByTimeAsync(30_000);
				expect(mocks.refresh).toHaveBeenCalledTimes(4);
			}
			await vi.advanceTimersByTimeAsync(29_999);
			expect(mocks.refresh).toHaveBeenCalledTimes(4);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.refresh).toHaveBeenCalledTimes(5);
			expect(mocks.refresh.mock.lastCall?.[0]).toMatchObject({
				resumeFailed: false,
				automaticRenewal: "provider-unavailable-cooldown",
				expectedCompletedRunId: "staged-run",
			});
			if (outcome === "replay reserved") {
				await vi.advanceTimersByTimeAsync(999);
				expect(mocks.refresh).toHaveBeenCalledTimes(5);
				await vi.advanceTimersByTimeAsync(1);
				expect(mocks.refresh).toHaveBeenCalledTimes(6);
				expect(mocks.refresh.mock.lastCall?.[0]).not.toHaveProperty("expectedCompletedRunId");
				return;
			}
			await vi.advanceTimersByTimeAsync(600_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(
				outcome === "still refused" ? 7 : outcome === "finalizer deferred" ? 6 : 5,
			);
			for (const [context] of mocks.refresh.mock.calls.slice(4)) {
				expect(context).toMatchObject({ expectedCompletedRunId: "staged-run" });
			}
		},
	);

	it("retains automatic renewal when the deadline read fails after an outer refusal", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockRejectedValue(new Error("deadline read unavailable"));
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				upserted: 0,
				errors: 1,
				retryableOuterAttemptContention: true,
			})
			.mockResolvedValue({ complete: true, upserted: 0, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60_000 + 29_999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0]).toMatchObject({
			resumeFailed: false,
			automaticRenewal: "provider-unavailable-cooldown",
		});
	});

	it("retains automatic renewal when the deadline read fails after a unit-claim refusal", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockRejectedValueOnce(new Error("deadline read unavailable"));
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				upserted: 0,
				errors: 1,
				retryableClaimContention: true,
			})
			.mockResolvedValue({ complete: true, upserted: 1, errors: 0 });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60_000 + 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0]).toMatchObject({
			resumeFailed: false,
			automaticRenewal: "provider-unavailable-cooldown",
		});
	});

	it("reads the durable retry deadline when the ordinary connection is unavailable", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		findFailedRun.mockRejectedValue(new Error("ordinary read unavailable"));
		mocks.refresh
			.mockResolvedValueOnce({ complete: false, upserted: 0, errors: 1, progressed: false })
			.mockResolvedValue({ complete: true, upserted: 0, errors: 0, progressed: false });
		const read = vi.spyOn(runtimeClient, "withIsolatedRuntimePrismaReadClient").mockImplementation(
			async (prisma, operation) =>
				await operation({
					...prisma,
					providerObservationRun: {
						findFirst: async () => ({
							state: "failed",
							nextAttemptAt: new Date(Date.now() + 45_000),
						}),
					},
				} as typeof prisma),
		);
		try {
			await app.register(jellyfinEpisodeCacheSchedulerPlugin);
			await app.ready();
			await vi.advanceTimersByTimeAsync(6 * 60_000 + 44_999);
			expect(mocks.refresh).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
			expect(findFailedRun).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
		}
	});

	it("bounds a continuation-state query failure without an unhandled rejection", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 1 });
		findFailedRun.mockRejectedValue(new Error("private database diagnostic"));
		const errorSpy = vi.spyOn(app.log, "error");
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();

		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(errorSpy).toHaveBeenCalledWith(
			{ category: "episode-continuation-state-failed" },
			"Jellyfin episode cache continuation state unavailable",
		);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
	});

	it("cancels every pending continuation during shutdown", async () => {
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);

		await app.close();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("drains an in-flight typed cancellation on close without failure or a new retry", async () => {
		findInstances.mockResolvedValue([instance("JELLYFIN")]);
		let active = false;
		mocks.refresh.mockImplementation(
			async ({ signal }: { signal: AbortSignal }) =>
				await new Promise((_resolve, reject) => {
					active = true;
					signal.addEventListener(
						"abort",
						() => {
							active = false;
							reject(new ProviderIdentityGuardError("PUBLICATION_CANCELLED", "cancelled"));
						},
						{ once: true },
					);
				}),
		);
		const info = vi.spyOn(app.log, "info");
		const error = vi.spyOn(app.log, "error");
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(active).toBe(true);
		expect(mocks.refresh).toHaveBeenCalledOnce();

		await app.close();
		expect(active).toBe(false);
		expect(error).not.toHaveBeenCalled();
		expect(info).toHaveBeenCalledWith(
			{ instanceId: "instance-1", category: "refresh-cancelled" },
			"Jellyfin episode cache refresh cancelled during shutdown",
		);
		await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("cancels a pending one-second progress continuation during shutdown", async () => {
		mocks.refresh.mockResolvedValue({ complete: false, upserted: 0, errors: 0, progressed: true });
		await app.register(jellyfinEpisodeCacheSchedulerPlugin);
		await app.ready();
		await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);

		await app.close();
		await vi.advanceTimersByTimeAsync(JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});
});
