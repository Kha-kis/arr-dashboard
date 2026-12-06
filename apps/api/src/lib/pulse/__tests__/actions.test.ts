/**
 * Dispatcher unit tests — per-kind behavior.
 *
 * The dispatcher is a pure function over a Zod-validated PulseAction and a
 * FastifyInstance. These tests stub the four external collaborators
 * (scheduler getters, require*Client helpers, refresh functions) so the
 * dispatcher's branching + error semantics can be asserted in isolation.
 */

import type { PulseAction } from "@arr/shared";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlexClient } from "../../plex/plex-client.js";
import { collectPlexNativeInventory } from "../../plex/plex-native-inventory.js";

// -----------------------------------------------------------------------------
// Module mocks — declared before the dispatcher import so vi can hoist them.
// -----------------------------------------------------------------------------

const huntingScheduler = {
	isRunning: vi.fn<() => boolean>(),
	start: vi.fn(),
	stop: vi.fn(),
};
const queueCleanerScheduler = {
	isRunning: vi.fn<() => boolean>(),
	start: vi.fn(),
	stop: vi.fn(),
};

vi.mock("../../hunting/scheduler.js", () => ({
	getHuntingScheduler: () => huntingScheduler,
}));
vi.mock("../../queue-cleaner/scheduler.js", () => ({
	getQueueCleanerScheduler: () => queueCleanerScheduler,
}));

const refreshOwnedPlexCache = vi.fn();
const plexInstance = {
	id: "inst-plex-1",
	userId: "user-1",
	service: "PLEX" as const,
	label: "Primary Plex",
	baseUrl: "https://plex.invalid",
	apiKey: "decrypted-token",
	httpAuthHeaders: {},
	enabled: true,
	encryptedApiKey: "encrypted-token",
	encryptionIv: "token-iv",
	encryptedHttpAuthCredentials: null,
	httpAuthEncryptionIv: null,
	expectedIdentity: "plex-a",
	identityStatus: "VERIFIED" as const,
	connectionGeneration: 7,
	identityGeneration: 3,
};
const refreshOwnedTautulliCache = vi.fn();
const refreshOwnedJellyfinCache = vi.fn();
const singleflightJellyfin = vi.fn();
const runNextPlexEpisodeWorkItem = vi.fn();
const runNextJellyfinEpisodeWorkItem = vi.fn();
const episodeRefreshSchedulerRetry = vi.fn();
const libraryRefreshRecovery = { admit: vi.fn(), arm: vi.fn() };
vi.mock("../../plex/plex-refresh-orchestration.js", () => ({
	refreshOwnedPlexCacheWithAttempt: (...args: unknown[]) => refreshOwnedPlexCache(...args),
	runNextPlexEpisodeWorkItem: (...args: unknown[]) => runNextPlexEpisodeWorkItem(...args),
}));
vi.mock("../../tautulli/tautulli-cache-refresher.js", () => ({
	refreshOwnedTautulliCacheWithAttempt: (...args: unknown[]) => refreshOwnedTautulliCache(...args),
}));
vi.mock("../../jellyfin/jellyfin-cache-refresher.js", () => ({
	refreshOwnedJellyfinCacheWithAttempt: (...args: unknown[]) => refreshOwnedJellyfinCache(...args),
}));
vi.mock("../../jellyfin/jellyfin-episode-cache-refresher.js", () => ({
	runNextJellyfinEpisodeWorkItem: (...args: unknown[]) => runNextJellyfinEpisodeWorkItem(...args),
}));
vi.mock("../../jellyfin/jellyfin-cache-singleflight.js", () => ({
	runJellyfinCacheRefreshSingleFlightWithAttempt: (...args: unknown[]) =>
		singleflightJellyfin(...args),
}));
const claimProviderCacheRefreshAttempt = vi.fn();
const startProviderCacheRefreshInBackground = vi.fn();
vi.mock("../../services/provider-cache-status.js", () => ({
	claimProviderCacheRefreshAttempt: (...args: unknown[]) =>
		claimProviderCacheRefreshAttempt(...args),
}));
vi.mock("../../provider-observation/background-cache-refresh.js", () => ({
	startProviderCacheRefreshInBackground: (...args: unknown[]) =>
		startProviderCacheRefreshInBackground(...args),
}));

const findOwnedEnabledTautulliInstance = vi.fn();
vi.mock("../../tautulli/tautulli-cache-authority.js", () => ({
	findOwnedEnabledTautulliInstance: (...args: unknown[]) =>
		findOwnedEnabledTautulliInstance(...args),
}));

import { dispatchPulseAction } from "../actions.js";

// -----------------------------------------------------------------------------
// Harness
// -----------------------------------------------------------------------------

const fakeLogInfo = vi.fn();
const fakeLogWarn = vi.fn();
const fakeLogError = vi.fn();
const fakeLog = {
	info: fakeLogInfo,
	warn: fakeLogWarn,
	error: fakeLogError,
	debug: vi.fn(),
	trace: vi.fn(),
	fatal: vi.fn(),
	child: vi.fn(() => fakeLog),
} as unknown as FastifyBaseLogger;

const markEnabled = vi.fn();
const cacheStatusUpsert = vi.fn();
const tautulliInstance = { service: "TAUTULLI" as const, connectionGeneration: 11 };

const fakeApp = {
	huntingSchedulerEnabled: true,
	log: fakeLog,
	prisma: {
		serviceInstance: {
			findFirst: vi.fn().mockResolvedValue(plexInstance),
		},
		$transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
			callback({
				$queryRawUnsafe: vi.fn().mockResolvedValue([]),
				libraryCleanupConfig: {
					upsert: vi.fn().mockResolvedValue({ id: "cleanup-user-1" }),
					findUnique: vi.fn().mockResolvedValue({ id: "cleanup-user-1", runClaimToken: null }),
				},
				serviceInstance: {
					findFirst: vi.fn().mockResolvedValue({ id: "inst-plex-1" }),
					findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
						where.id === "inst-plex-1"
							? { ...plexInstance, enabled: true }
							: { ...tautulliInstance, enabled: true },
					),
				},
				cacheRefreshStatus: {
					findUnique: vi.fn().mockResolvedValue(null),
					upsert: (...args: unknown[]) => cacheStatusUpsert(...args),
				},
			}),
		cacheRefreshStatus: {
			upsert: (...args: unknown[]) => cacheStatusUpsert(...args),
		},
	},
	schedulerRegistry: {
		markEnabled: (jobId: string) => markEnabled(jobId),
	},
	encryptor: { decrypt: vi.fn() },
	episodeRefreshScheduler: {
		retry: (...args: unknown[]) => episodeRefreshSchedulerRetry(...args),
	},
	libraryRefreshRecovery,
} as unknown as FastifyInstance;

beforeEach(() => {
	(fakeApp as any).huntingSchedulerEnabled = true;
	huntingScheduler.isRunning.mockReset();
	huntingScheduler.start.mockReset();
	queueCleanerScheduler.isRunning.mockReset();
	queueCleanerScheduler.start.mockReset();
	refreshOwnedPlexCache.mockReset();
	runNextPlexEpisodeWorkItem.mockReset();
	refreshOwnedTautulliCache.mockReset();
	refreshOwnedJellyfinCache.mockReset();
	runNextJellyfinEpisodeWorkItem.mockReset();
	episodeRefreshSchedulerRetry.mockReset().mockResolvedValue({ status: "accepted" });
	singleflightJellyfin.mockReset();
	claimProviderCacheRefreshAttempt.mockReset().mockResolvedValue({
		status: "acquired",
		attempt: {
			attemptedAt: new Date("2026-09-05T00:00:00.000Z"),
			resultMarker: "in_progress:123e4567-e89b-42d3-a456-426614174000",
		},
	});
	startProviderCacheRefreshInBackground
		.mockReset()
		.mockImplementation(
			async (options: {
				claim: () => Promise<unknown>;
				produce: (attempt: unknown) => Promise<unknown>;
			}) => {
				const claim = await options.claim();
				if (typeof claim !== "object" || claim === null || !("status" in claim)) {
					throw new Error("invalid claim");
				}
				if (claim.status === "already-running") {
					return { accepted: true, backgroundTask: Promise.resolve() };
				}
				if (claim.status !== "acquired" || !("attempt" in claim)) {
					throw new Error("unexpected claim");
				}
				return {
					accepted: true,
					backgroundTask: Promise.resolve()
						.then(() => options.produce(claim.attempt))
						.catch(() => undefined),
				};
			},
		);
	findOwnedEnabledTautulliInstance.mockReset();
	markEnabled.mockReset();
	cacheStatusUpsert.mockReset();
	cacheStatusUpsert.mockResolvedValue({});
	libraryRefreshRecovery.admit.mockReset();
	libraryRefreshRecovery.arm.mockReset();
	fakeLogInfo.mockReset();
	fakeLogWarn.mockReset();
	fakeLogError.mockReset();
});

afterEach(() => {
	vi.clearAllMocks();
});

// -----------------------------------------------------------------------------
// scheduler.enable
// -----------------------------------------------------------------------------

describe("dispatchPulseAction — scheduler.enable", () => {
	const huntAction: PulseAction = {
		kind: "scheduler.enable",
		target: { jobId: "hunting" },
		label: "Enable scheduler",
		destructive: false,
	};
	const cleanerAction: PulseAction = {
		...huntAction,
		target: { jobId: "queue-cleaner" },
	};

	it("starts the hunt scheduler when it is not running", async () => {
		huntingScheduler.isRunning.mockReturnValue(false);

		const result = await dispatchPulseAction(fakeApp, "user-1", huntAction, fakeLog);

		expect(result).toEqual({ status: "ok" });
		expect(huntingScheduler.start).toHaveBeenCalledWith(fakeApp);
		expect(queueCleanerScheduler.start).not.toHaveBeenCalled();
		// Write-through: collectSchedulerHealth reads from the registry, not
		// from the scheduler class — so markEnabled must fire for the row
		// to actually drop on the next poll.
		expect(markEnabled).toHaveBeenCalledWith("hunting");
	});

	it("does not claim Hunting was enabled after plugin initialization failed", async () => {
		(fakeApp as any).huntingSchedulerEnabled = false;

		await expect(dispatchPulseAction(fakeApp, "user-1", huntAction, fakeLog)).rejects.toMatchObject(
			{
				name: "ConflictError",
				statusCode: 409,
				message: "Hunting scheduler is not initialized",
			},
		);

		expect(huntingScheduler.isRunning).not.toHaveBeenCalled();
		expect(huntingScheduler.start).not.toHaveBeenCalled();
		expect(markEnabled).not.toHaveBeenCalled();
	});

	it("starts the queue-cleaner scheduler when it is not running", async () => {
		queueCleanerScheduler.isRunning.mockReturnValue(false);

		const result = await dispatchPulseAction(fakeApp, "user-1", cleanerAction, fakeLog);

		expect(result).toEqual({ status: "ok" });
		expect(queueCleanerScheduler.start).toHaveBeenCalledWith(fakeApp);
		expect(huntingScheduler.start).not.toHaveBeenCalled();
		expect(markEnabled).toHaveBeenCalledWith("queue-cleaner");
	});

	it("does NOT call markEnabled when the dispatcher short-circuits on already-running (409)", async () => {
		// Protects against a regression where a 409 inadvertently still wrote
		// to the registry — which would reset disabledReason audit data we
		// may want to preserve in future.
		huntingScheduler.isRunning.mockReturnValue(true);

		await expect(dispatchPulseAction(fakeApp, "user-1", huntAction, fakeLog)).rejects.toMatchObject(
			{ statusCode: 409 },
		);

		expect(markEnabled).not.toHaveBeenCalled();
	});

	it("throws ConflictError (statusCode 409) when the hunt scheduler is already running", async () => {
		huntingScheduler.isRunning.mockReturnValue(true);

		await expect(dispatchPulseAction(fakeApp, "user-1", huntAction, fakeLog)).rejects.toMatchObject(
			{
				name: "ConflictError",
				statusCode: 409,
				message: expect.stringContaining("hunting"),
			},
		);

		expect(huntingScheduler.start).not.toHaveBeenCalled();
	});

	it("throws ConflictError when the queue-cleaner is already running", async () => {
		queueCleanerScheduler.isRunning.mockReturnValue(true);

		await expect(
			dispatchPulseAction(fakeApp, "user-1", cleanerAction, fakeLog),
		).rejects.toMatchObject({
			statusCode: 409,
			message: expect.stringContaining("queue-cleaner"),
		});
	});
});

// -----------------------------------------------------------------------------
// cache.refresh
// -----------------------------------------------------------------------------

describe("dispatchPulseAction — cache.refresh", () => {
	const plexAction: PulseAction = {
		kind: "cache.refresh",
		target: { instanceId: "inst-plex-1", cacheType: "plex" },
		label: "Refresh now",
		destructive: false,
	};

	it("keeps authenticated user bindings out of Plex background collection diagnostics", async () => {
		const lines: string[] = [];
		const root = pino(
			{ base: null, timestamp: false },
			{ write: (line: string) => lines.push(line) },
		);
		const app = { ...fakeApp, log: root } as FastifyInstance;
		refreshOwnedPlexCache.mockImplementation(async ({ log }) =>
			collectPlexNativeInventory(
				{
					getActivities: async () => [{ type: "library.update.item.metadata" }],
					getLibrarySettlementSections: async () => [],
				} as unknown as PlexClient,
				log,
			),
		);
		const result = await dispatchPulseAction(
			app,
			"user-1",
			plexAction,
			root.child({ userId: "private-user-canary" }),
		);
		await result.backgroundTask;
		const diagnostics = lines
			.map((line) => JSON.parse(line))
			.filter((event) => event.category === "plex-native-collection-rejected");
		expect(diagnostics).toEqual([
			expect.objectContaining({
				stage: "start-probe",
				reason: "plex_metadata_refresh_in_progress",
			}),
		]);
		expect(JSON.stringify(diagnostics)).not.toContain("private-user-canary");
	});
	const tautulliAction: PulseAction = {
		...plexAction,
		target: { instanceId: "inst-tautulli-1", cacheType: "tautulli" },
	};
	const plexEpisodeAction = {
		kind: "cache.refresh",
		target: { instanceId: "inst-plex-1", cacheType: "plex_episode" },
		label: "Retry refresh",
		destructive: false,
	} as unknown as PulseAction;
	const jellyfinEpisodeAction = {
		kind: "cache.refresh",
		target: { instanceId: "inst-plex-1", cacheType: "jellyfin_episode" },
		label: "Retry refresh",
		destructive: false,
	} as unknown as PulseAction;

	it("hands Plex episode Retry to the app-scoped scheduler continuation chain", async () => {
		const result = await dispatchPulseAction(fakeApp, "user-1", plexEpisodeAction, fakeLog);
		expect(episodeRefreshSchedulerRetry).toHaveBeenCalledWith("plex_episode", {
			instanceId: plexInstance.id,
			userId: "user-1",
		});
		expect(result.backgroundTask).toBeUndefined();
		expect(runNextPlexEpisodeWorkItem).not.toHaveBeenCalled();
		expect(refreshOwnedPlexCache).not.toHaveBeenCalled();
	});

	it("hands Jellyfin episode Retry to the app-scoped scheduler continuation chain", async () => {
		const jellyfinInstance = { ...plexInstance, service: "JELLYFIN" as const };
		const findFirst = fakeApp.prisma.serviceInstance.findFirst as unknown as ReturnType<
			typeof vi.fn
		>;
		findFirst.mockResolvedValueOnce(jellyfinInstance);
		const result = await dispatchPulseAction(fakeApp, "user-1", jellyfinEpisodeAction, fakeLog);
		expect(episodeRefreshSchedulerRetry).toHaveBeenCalledWith("jellyfin_episode", {
			instanceId: jellyfinInstance.id,
			userId: "user-1",
		});
		expect(result.backgroundTask).toBeUndefined();
		expect(runNextJellyfinEpisodeWorkItem).not.toHaveBeenCalled();
		expect(refreshOwnedJellyfinCache).not.toHaveBeenCalled();
	});

	it("fails closed when the provider scheduler is unavailable", async () => {
		episodeRefreshSchedulerRetry.mockResolvedValue({ status: "unavailable" });
		await expect(
			dispatchPulseAction(fakeApp, "user-1", plexEpisodeAction, fakeLog),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(runNextPlexEpisodeWorkItem).not.toHaveBeenCalled();
	});

	it("fails closed when the scheduler loses ownership or enabled state", async () => {
		episodeRefreshSchedulerRetry.mockResolvedValue({ status: "ineligible" });
		await expect(
			dispatchPulseAction(fakeApp, "user-1", plexEpisodeAction, fakeLog),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(runNextPlexEpisodeWorkItem).not.toHaveBeenCalled();
	});

	it("refreshes the Plex cache through the pre-decryption authority boundary", async () => {
		refreshOwnedPlexCache.mockResolvedValue({
			upserted: 42,
			errors: 0,
			errorMessages: [],
			complete: true,
			completedAt: new Date(),
		});

		const result = await dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog);

		// Dispatch returns immediately with `status: "ok"` — the refresh runs
		// in the background to avoid blowing through the HTTP proxy timeout
		// on large libraries. `detail` is no longer populated because we
		// don't yet know the upsert count at return time.
		expect(result.status).toBe("ok");
		expect(result.detail).toBeUndefined();
		expect(startProviderCacheRefreshInBackground.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				recovery: expect.objectContaining({
					provider: "plex",
					userId: "user-1",
					instanceId: plexInstance.id,
					handoff: libraryRefreshRecovery,
				}),
			}),
		);
		expect(findOwnedEnabledTautulliInstance).not.toHaveBeenCalled();

		// Await the background task so the rest of the assertions see the
		// post-refresh state. In production the route handler does NOT await
		// this; the HTTP client has already received 200.
		await result.backgroundTask;

		expect(refreshOwnedPlexCache).toHaveBeenCalledWith(
			{
				prisma: fakeApp.prisma,
				encryptor: fakeApp.encryptor,
				instance: plexInstance,
				log: fakeLog,
				nativeInventoryMode: "force",
			},
			expect.objectContaining({ resultMarker: expect.stringMatching(/^in_progress:/) }),
		);
		// The refresher transaction is the sole successful-generation publisher.
		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("refreshes Tautulli through the attempt-owning credential boundary", async () => {
		findOwnedEnabledTautulliInstance.mockResolvedValue(tautulliInstance);
		refreshOwnedTautulliCache.mockResolvedValue({
			upserted: 7,
			errors: 0,
			complete: true,
			completedAt: new Date(),
		});

		const result = await dispatchPulseAction(fakeApp, "user-1", tautulliAction, fakeLog);

		expect(result.status).toBe("ok");
		expect(result.detail).toBeUndefined();
		expect(findOwnedEnabledTautulliInstance).toHaveBeenCalledWith(fakeApp.prisma, {
			userId: "user-1",
			instanceId: "inst-tautulli-1",
		});

		// Wait for the fire-and-forget background refresh + write-through
		// before asserting they ran.
		await result.backgroundTask;

		expect(refreshOwnedTautulliCache).toHaveBeenCalledWith(
			{
				prisma: fakeApp.prisma,
				encryptor: fakeApp.encryptor,
				instance: tautulliInstance,
				log: fakeLog,
			},
			expect.objectContaining({ resultMarker: expect.stringMatching(/^in_progress:/) }),
		);
		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("does not put the private instance identifier in cache-refresh logs", async () => {
		const privateInstanceId = "private-instance-id-should-not-be-logged";
		const findFirst = fakeApp.prisma.serviceInstance.findFirst as unknown as ReturnType<
			typeof vi.fn
		>;
		findFirst.mockResolvedValueOnce({
			...plexInstance,
			id: privateInstanceId,
		});
		const action: PulseAction = {
			...plexAction,
			target: { instanceId: privateInstanceId, cacheType: "plex" },
		};

		const result = await dispatchPulseAction(fakeApp, "user-1", action, fakeLog);
		await result.backgroundTask;

		expect(JSON.stringify(fakeLogInfo.mock.calls)).not.toContain(privateInstanceId);
	});

	it("leaves incomplete Plex attempt recording to the authority boundary", async () => {
		refreshOwnedPlexCache.mockResolvedValue({
			upserted: 42,
			errors: 0,
			errorMessages: [],
			complete: false,
		});

		const result = await dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog);
		await result.backgroundTask;

		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("does not record a superseded Plex refresh as a failure", async () => {
		refreshOwnedPlexCache.mockResolvedValue({
			upserted: 0,
			errors: 0,
			errorMessages: [],
			complete: false,
			superseded: true,
		});

		const result = await dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog);
		await result.backgroundTask;

		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("returns 200 immediately even when the refresher is slow — fire-and-forget contract", async () => {
		// Regression guard for the Next.js proxy timeout issue. If this
		// test times out or returns after the refresher resolves, someone
		// has re-introduced the `await refreshPlexCache(...)` in the main
		// code path.
		let resolveRefresh: (v: unknown) => void = () => {};
		const pendingRefresh = new Promise((r) => {
			resolveRefresh = r;
		});
		refreshOwnedPlexCache.mockReturnValue(pendingRefresh);

		const dispatchStart = Date.now();
		const result = await dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog);
		const dispatchElapsed = Date.now() - dispatchStart;

		// Must return well under the proxy's 30s timeout — we target < 100ms
		// even on loaded CI boxes. In practice dispatch returns in <10ms
		// because the only `await` is requirePlexClient (stubbed).
		expect(dispatchElapsed).toBeLessThan(100);
		expect(result.status).toBe("ok");
		// The refresher has NOT completed yet — upsert should not have fired.
		expect(cacheStatusUpsert).not.toHaveBeenCalled();

		// Let the slow refresh complete, then the background task should
		// run the write-through.
		resolveRefresh({
			upserted: 999,
			errors: 0,
			errorMessages: [],
			complete: true,
			completedAt: new Date(),
		});
		await result.backgroundTask;

		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("does not race the sealed refresher's attempt lifecycle when its background promise rejects", async () => {
		// If the refresher throws mid-refresh, lastRefreshedAt must stay
		// unchanged so the staleness collector re-emits the row on the next
		// poll. Writing on failure would tell operators "it's fresh" when
		// it isn't — trust regression.
		refreshOwnedPlexCache.mockRejectedValue(new Error("upstream Plex timeout"));

		const result = await dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog);
		expect(result.status).toBe("ok");

		// The sealed refresher owns its durable attempt marker. The dispatcher
		// only logs a rejected promise and must not overwrite a newer attempt.
		await result.backgroundTask;

		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("does NOT call cacheRefreshStatus.upsert when the refresher rejects before completing", async () => {
		// Regression guard: a thrown ownership error (404) should short-circuit
		// before any write-through. Writing status on a failed refresh would
		// advance lastRefreshedAt dishonestly.
		vi.mocked(fakeApp.prisma.serviceInstance.findFirst).mockResolvedValueOnce(null);

		await expect(dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog)).rejects.toMatchObject(
			{ statusCode: 404 },
		);

		expect(cacheStatusUpsert).not.toHaveBeenCalled();
	});

	it("propagates InstanceNotFoundError before dispatching the Plex refresh", async () => {
		vi.mocked(fakeApp.prisma.serviceInstance.findFirst).mockResolvedValueOnce(null);

		await expect(dispatchPulseAction(fakeApp, "user-1", plexAction, fakeLog)).rejects.toMatchObject(
			{
				name: "InstanceNotFoundError",
				statusCode: 404,
			},
		);
		expect(refreshOwnedPlexCache).not.toHaveBeenCalled();
	});

	it("propagates InstanceNotFoundError for a missing owned Tautulli instance", async () => {
		findOwnedEnabledTautulliInstance.mockResolvedValue(null);

		await expect(
			dispatchPulseAction(fakeApp, "user-1", tautulliAction, fakeLog),
		).rejects.toMatchObject({
			statusCode: 404,
		});
		expect(refreshOwnedTautulliCache).not.toHaveBeenCalled();
	});
});

// -----------------------------------------------------------------------------
// queue.retry
// -----------------------------------------------------------------------------

// These tests exercise the dispatcher through a stubbed `prisma.serviceInstance`
// + a stubbed `arrClientFactory` that hands back a queue-bearing client whose
// `queue.delete` we can observe. Mirrors the stubbing pattern used elsewhere in
// this file.

// We need to re-mock client-helpers to make the isSonarrClient guard return
// true for our stub. vi.mock is hoisted to the top of the file, but we can
// inject guards via a partial stub later. Simpler: inject a literal instance
// that satisfies `instanceof SonarrClient` by mocking arr-sdk's class check.
vi.mock("../../arr/client-helpers.js", () => ({
	isSonarrClient: (client: unknown): boolean =>
		typeof client === "object" &&
		client !== null &&
		(client as { __kind?: string }).__kind === "sonarr",
	isRadarrClient: (client: unknown): boolean =>
		typeof client === "object" &&
		client !== null &&
		(client as { __kind?: string }).__kind === "radarr",
	isLidarrClient: () => false,
	isReadarrClient: () => false,
}));

describe("dispatchPulseAction — queue.retry", () => {
	const retryAction: PulseAction = {
		kind: "queue.retry",
		target: {
			instanceId: "inst-sonarr-1",
			queueItemId: "42",
			service: "sonarr",
		},
		label: "Retry",
		destructive: false,
	};

	// Minimal fakeApp override: the global fakeApp doesn't include
	// `arrClientFactory` or `prisma.serviceInstance`. We build a tighter
	// fake per-test to avoid leaking state.
	function buildRetryApp(opts: {
		instance?: { id: string; service: string; enabled: boolean } | null;
		deleteImpl?: (id: number) => Promise<void>;
	}): FastifyInstance {
		const queueDelete = vi.fn(opts.deleteImpl ?? (async () => {}));
		const client = { __kind: "sonarr", queue: { delete: queueDelete } };
		return {
			prisma: {
				serviceInstance: {
					findFirst: vi.fn(async () => opts.instance ?? null),
				},
			},
			arrClientFactory: {
				create: () => client,
			},
			// Not used by queue.retry path but needs to exist since the
			// same app will flow through the top-level dispatcher.
			schedulerRegistry: { markEnabled: () => {} },
		} as unknown as FastifyInstance;
	}

	it("200s and calls queue.delete with retry options when the item exists", async () => {
		const deleteImpl = vi.fn(async () => {});
		const app = buildRetryApp({
			instance: { id: "inst-sonarr-1", service: "SONARR", enabled: true },
			deleteImpl,
		});

		const result = await dispatchPulseAction(app, "user-1", retryAction, fakeLog);

		expect(result).toEqual({ status: "ok" });
		// Exact options match the /dashboard/queue/action retry path — we must
		// not silently drift to a destructive variant (e.g. blocklist: true).
		expect(deleteImpl).toHaveBeenCalledWith(42, {
			removeFromClient: true,
			blocklist: false,
			changeCategory: false,
		});
	});

	it("throws InstanceNotFoundError (404) when the instance is missing or unowned", async () => {
		const app = buildRetryApp({ instance: null });

		await expect(dispatchPulseAction(app, "user-1", retryAction, fakeLog)).rejects.toMatchObject({
			name: "InstanceNotFoundError",
			statusCode: 404,
		});
	});

	it("throws AppValidationError (400) when the envelope's service mismatches the instance", async () => {
		const app = buildRetryApp({
			instance: { id: "inst-sonarr-1", service: "RADARR", enabled: true },
		});

		await expect(dispatchPulseAction(app, "user-1", retryAction, fakeLog)).rejects.toMatchObject({
			name: "AppValidationError",
			statusCode: 400,
		});
	});

	it("throws AppValidationError when queueItemId is not a valid queue id", async () => {
		const app = buildRetryApp({
			instance: { id: "inst-sonarr-1", service: "SONARR", enabled: true },
		});
		const badAction: PulseAction = {
			...retryAction,
			target: { ...retryAction.target, queueItemId: "not-a-number" },
		};

		await expect(dispatchPulseAction(app, "user-1", badAction, fakeLog)).rejects.toMatchObject({
			name: "AppValidationError",
		});
	});
});

// Exercise the existing execution behavior with the release pause lifted.
vi.mock("../../hunting/command-pause.js", () => ({ getHuntingSearchPauseReason: () => null }));
