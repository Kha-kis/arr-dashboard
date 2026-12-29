import Fastify, { type FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cleanupGate from "../../lib/library-cleanup/cleanup-maintenance-gate.js";

const mocks = vi.hoisted(() => ({
	contention: new Error("synthetic refused proof"),
	refresh: vi.fn(),
	observation: vi.fn(),
	refusalAttempt: vi.fn(),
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

vi.mock("../../lib/plex/plex-refresh-orchestration.js", () => ({
	refreshOwnedPlexEpisodeCache: mocks.refresh,
	plexEpisodeAttemptForPublicationRefusal: mocks.refusalAttempt,
}));
vi.mock("../../lib/plex/plex-persisted-observation-repository.js", () => ({
	getPublishedEpisodeGenerationObservation: mocks.observation,
}));

import { RestoreRuntimeAdmissionError } from "../../lib/backup/restore-runtime-admission.js";
import { SqliteRestoreRuntimeOwnershipError } from "../../lib/backup/restore-runtime-sqlite.js";
import { Prisma } from "../../lib/prisma.js";
import { dispatchPulseAction } from "../../lib/pulse/actions.js";
import type { FastifyWithEpisodeRefreshScheduler } from "../../lib/services/episode-refresh-scheduler-bridge.js";
import scheduler, { plexEpisodeRefreshResultStatus } from "../plex-episode-cache-scheduler.js";

let app: FastifyInstance;
let serializedLogs: string[];
let serviceInstanceFindFirst: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	vi.useFakeTimers();
	serializedLogs = [];
	serviceInstanceFindFirst = vi.fn();
	mocks.refresh.mockReset().mockResolvedValue({
		complete: false,
		errors: 0,
		upserted: 0,
		refreshedShows: 0,
		capacityDegraded: false,
	});
	mocks.observation.mockReset().mockResolvedValue({ available: true });
	mocks.refusalAttempt.mockReset().mockReturnValue(undefined);
	app = Fastify({
		logger: { level: "info", stream: { write: (record) => serializedLogs.push(record) } },
	});
	await app.register(
		fastifyPlugin(
			async (server) => {
				server.decorate("prisma", {
					serviceInstance: {
						findFirst: serviceInstanceFindFirst,
						findMany: vi.fn().mockResolvedValue([
							{ id: "a", label: "A" },
							{ id: "b", label: "B" },
						]),
					},
					providerObservationRun: { findFirst: vi.fn().mockResolvedValue(null) },
					cacheRefreshStatus: { findMany: vi.fn().mockResolvedValue([]) },
				} as never);
			},
			{ name: "prisma" },
		),
	);
	await app.register(
		fastifyPlugin(
			async (server) => {
				server.decorate("encryptor", {} as never);
			},
			{ name: "security" },
		),
	);
	await app.register(
		fastifyPlugin(
			async (server) => {
				server.decorate("notificationService", {
					runProducer: async (run: () => Promise<unknown>) => await run(),
					notify: vi.fn().mockResolvedValue(undefined),
				} as never);
			},
			{ name: "notification-service" },
		),
	);
	await app.register(
		fastifyPlugin(
			async (server) => {
				server.decorate("schedulerRegistry", {
					track: vi.fn(async (_id: string, run: () => Promise<unknown>) => await run()),
				} as never);
			},
			{ name: "scheduler-registry" },
		),
	);
	await app.register(scheduler);
});

afterEach(async () => {
	await app.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("plexEpisodeRefreshResultStatus", () => {
	it("reports mixed authoritative success and attribution errors as partial", () => {
		expect(
			plexEpisodeRefreshResultStatus({
				errors: 1,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			}),
		).toBe("partial");
	});

	it("reserves error for runs with no persisted refresh", () => {
		expect(
			plexEpisodeRefreshResultStatus({
				errors: 1,
				upserted: 0,
				refreshedShows: 1,
				capacityDegraded: false,
			}),
		).toBe("error");
	});

	it("keeps capacity degradation partial and complete runs successful", () => {
		expect(
			plexEpisodeRefreshResultStatus({
				errors: 0,
				upserted: 10,
				refreshedShows: 2,
				capacityDegraded: true,
			}),
		).toBe("partial");
		expect(
			plexEpisodeRefreshResultStatus({
				errors: 0,
				upserted: 10,
				refreshedShows: 2,
				capacityDegraded: false,
			}),
		).toBe("success");
	});
});

describe("Plex episode scheduler continuations", () => {
	function manual(stored: { userId: string; id: string }) {
		return (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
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

	async function pendingPage() {
		const stored = { id: "a", label: "A", userId: "user-1", service: "PLEX", enabled: true };
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([stored]);
		serviceInstanceFindFirst.mockResolvedValue(stored);
		const attempt = { attemptedAt: new Date(), resultMarker: "in_progress:owned" };
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 0,
				continuationAttempt: attempt,
				retryCategory: "parent-refresh-in-progress",
			})
			.mockResolvedValue({ complete: true, errors: 0 });
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		return {
			stored,
			attempt,
			delay: 30_000,
			guard: vi.spyOn(cleanupGate, "withIndependentCleanupOperationGuard"),
		};
	}

	it("defers detached admission after contention without losing the Plex attempt", async () => {
		const { guard, attempt } = await pendingPage();
		guard.mockRejectedValueOnce(mocks.contention);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(guard).toHaveBeenCalledOnce();
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(guard).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]?.[1]).toBe(attempt);
		expect(mocks.refresh.mock.calls[1]?.[0].resumeFailed).toBe(false);
	});

	it("coalesces manual and scheduled work during proof while a sibling can proceed", async () => {
		const { guard, delay, stored } = await pendingPage();
		const sibling = { ...stored, id: "sibling" };
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			stored,
			sibling,
		]);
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
	});

	it("joins a pending proof on close and fences callback entry", async () => {
		const { guard, delay, stored } = await pendingPage();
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
	});

	it("revalidates delayed ownership without consuming a replacement owner retry", async () => {
		const { guard, delay, stored } = await pendingPage();
		const replacement = { ...stored, userId: "replacement" };
		guard
			.mockRejectedValueOnce(mocks.contention)
			.mockRejectedValueOnce(mocks.contention)
			.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError());
		await vi.advanceTimersByTimeAsync(delay + 89_999);
		expect(guard).toHaveBeenCalledTimes(3);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(await manual(stored)).toEqual({ status: "accepted" });
		serviceInstanceFindFirst.mockResolvedValue(replacement);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		const next = await manual(replacement);
		expect(next.status).toBe("accepted");
		if (next.status === "accepted") await next.backgroundTask;
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.lastCall?.[0].instance).toBe(replacement);
		expect(mocks.refresh.mock.lastCall?.[1]).toBeUndefined();
	});

	it.each([
		new RestoreRuntimeAdmissionError(),
		Object.assign(new Error("secret refusal"), {
			name: "RestoreRuntimeContentionError",
			statusCode: 503,
			code: "SQLITE_BUSY",
		}),
		new Error("secret rejection"),
	])(
		"contains a permanent or unknown rejection (%s) without retry or raw diagnostics",
		async (error) => {
			const { guard, delay } = await pendingPage();
			guard.mockRejectedValueOnce(error);
			await vi.advanceTimersByTimeAsync(delay + 120_000);
			expect(guard).toHaveBeenCalledOnce();
			expect(mocks.refresh).toHaveBeenCalledOnce();
			expect(serializedLogs.join("")).toContain("plex-episode-cache-timer-failed");
			expect(serializedLogs.join("")).not.toContain("secret");
			expect(serializedLogs.join("")).not.toContain("plex-episode-cache-admission-deferred");
		},
	);

	it.each([
		mocks.contention,
		new cleanupGate.CleanupMaintenanceConflictError(),
		new Error("uncertain"),
	])("never arms a proposed page if release rejects (%s)", async (error) => {
		const { guard, stored, delay } = await pendingPage();
		const release = hold();
		guard.mockImplementationOnce(async (run) => {
			await run();
			await release.wait;
			throw error;
		});
		mocks.refresh.mockResolvedValueOnce({ complete: false, errors: 0 });
		try {
			await vi.advanceTimersByTimeAsync(delay + 30_000);
			expect(await manual(stored)).toEqual({ status: "accepted" });
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		} finally {
			release.release();
		}
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(serializedLogs.join("")).toContain("plex-episode-cache-timer-failed");
	});

	it("preserves the original due time across a slow successful release", async () => {
		const { guard, delay } = await pendingPage();
		const release = hold();
		guard.mockImplementationOnce(async (run) => {
			const result = await run();
			await release.wait;
			return result;
		});
		mocks.refresh.mockResolvedValueOnce({ complete: false, errors: 0 });
		try {
			await vi.advanceTimersByTimeAsync(delay + 40_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		} finally {
			release.release();
		}
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
	});

	it("preserves a longer dependency delay and remaining retries through repeated refusal", async () => {
		const { guard, delay, attempt } = await pendingPage();
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			retryCategory: "identity-unavailable",
			continuationAttempt: attempt,
		});
		await vi.advanceTimersByTimeAsync(delay + 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		guard
			.mockRejectedValueOnce(new cleanupGate.CleanupMaintenanceConflictError())
			.mockRejectedValueOnce(mocks.contention);
		await vi.advanceTimersByTimeAsync(3 * 120_000 - 1);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		expect(mocks.refresh.mock.lastCall?.[1]).toBe(attempt);
		await vi.advanceTimersByTimeAsync(2 * 600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(5);
	});

	it("leaves the manual task rejection observable and does not defer its refusal", async () => {
		const { guard, delay, stored } = await pendingPage();
		await vi.advanceTimersByTimeAsync(delay);
		guard.mockImplementationOnce(async (run) => run()).mockRejectedValueOnce(mocks.contention);
		const result = await manual(stored);
		if (result.status !== "accepted") throw new Error("Expected accepted retry");
		await expect(result.backgroundTask).rejects.toBe(mocks.contention);
		await vi.advanceTimersByTimeAsync(90_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("discards a pending refusal and stale callbacks when shutdown starts", async () => {
		const timers = vi.spyOn(globalThis, "setTimeout");
		const { guard, delay } = await pendingPage();
		const old = timers.mock.calls.find(([, ms]) => ms === delay)?.[0] as () => void;
		guard.mockRejectedValueOnce(mocks.contention);
		await vi.advanceTimersByTimeAsync(delay);
		const retry = timers.mock.calls.at(-1)?.[0] as () => void;
		expect(old).not.toBe(retry);
		old();
		await app.close();
		retry();
		await vi.advanceTimersByTimeAsync(delay);
		expect(guard).toHaveBeenCalledOnce();
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("keeps the maintenance wake even when debug logging throws", async () => {
		const { guard, delay } = await pendingPage();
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
		const { guard, delay } = await pendingPage();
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
					category: "plex-episode-cache-admission-deferred",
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

	it("carries the locally owned outer attempt after a publication refusal on the first unit", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate.mockResolvedValue([{ id: "a", label: "A" }]);
		const refusal = new RestoreRuntimeAdmissionError();
		const owned = { attemptedAt: new Date(), resultMarker: "in_progress:local" };
		mocks.refusalAttempt.mockImplementation((error) => (error === refusal ? owned : undefined));
		mocks.refresh.mockRejectedValueOnce(refusal);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]?.[1]).toBe(owned);
	});

	it("keeps the exact outer attempt for the regular round when exception retries are exhausted", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate.mockResolvedValue([{ id: "a", label: "A" }]);
		const refusal = new RestoreRuntimeAdmissionError();
		const owned = { attemptedAt: new Date(), resultMarker: "in_progress:local" };
		mocks.refusalAttempt.mockImplementation((error) => (error === refusal ? owned : undefined));
		for (let retry = 0; retry < 3; retry++)
			mocks.refresh.mockRejectedValueOnce(new Error("synthetic retry"));
		mocks.refresh.mockRejectedValueOnce(refusal);
		await app.ready();

		const elapsedRetries = 30_000 + 120_000 + 600_000;
		await vi.advanceTimersByTimeAsync(5 * 60_000 + elapsedRetries);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - elapsedRetries - 1);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1);
		expect(mocks.refresh.mock.calls[4]?.[1]).toBe(owned);
	});

	it("retries startup enumeration before starting provider work and preserves resume intent", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate
			.mockRejectedValueOnce(new Error("Synthetic enumeration contention"))
			.mockResolvedValue([{ id: "a", label: "A" }]);
		mocks.refresh.mockResolvedValue({
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 1,
			capacityDegraded: false,
		});
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(mocks.refresh).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(enumerate).toHaveBeenCalledTimes(2);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(mocks.refresh.mock.calls[0]![0].resumeFailed).toBe(true);
	});

	it("exhausts bounded round enumeration retries without starting provider work", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate.mockRejectedValue(new Error("Synthetic enumeration contention"));
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		for (const delay of [30_000, 2 * 60_000, 10 * 60_000]) await vi.advanceTimersByTimeAsync(delay);
		expect(enumerate).toHaveBeenCalledTimes(4);
		expect(mocks.refresh).not.toHaveBeenCalled();
		expect(
			serializedLogs
				.map((line) => JSON.parse(line))
				.filter((record) => record.category === "plex-episode-cache-round-retry-exhausted"),
		).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(enumerate).toHaveBeenCalledTimes(4);
	});

	it("cancels a pending round enumeration retry during shutdown", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate.mockRejectedValue(new Error("Synthetic enumeration contention"));
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await app.close();
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(enumerate).toHaveBeenCalledOnce();
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("does not replay a round after enumeration and provider work have completed", async () => {
		const enumerate = app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>;
		enumerate.mockResolvedValue([{ id: "a", label: "A" }]);
		mocks.refresh.mockResolvedValue({
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 1,
			capacityDegraded: false,
		});
		(app.prisma.cacheRefreshStatus.findMany as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error("Synthetic stale-status read failure"),
		);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(enumerate).toHaveBeenCalledOnce();
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it.each([
		[new RestoreRuntimeAdmissionError(), "runtime-admission", "unknown"],
		[new SqliteRestoreRuntimeOwnershipError(), "sqlite-ownership", "unknown"],
		[
			new Prisma.PrismaClientKnownRequestError("private-prisma-message", {
				code: "P2002",
				clientVersion: "synthetic",
			}),
			"prisma-known-request",
			"P2002",
		],
		[
			new Prisma.PrismaClientUnknownRequestError("private-prisma-message", {
				clientVersion: "synthetic",
			}),
			"prisma-unknown-request",
			"unknown",
		],
		[
			new Prisma.PrismaClientValidationError("private-prisma-message", {
				clientVersion: "synthetic",
			}),
			"prisma-validation",
			"unknown",
		],
		[
			new Prisma.PrismaClientInitializationError("private-prisma-message", "synthetic", "P1001"),
			"prisma-initialization",
			"P1001",
		],
		[Object.assign(new Error(), { code: "SQLITE_BUSY" }), "other", "SQLITE_BUSY"],
		[Object.assign(new Error(), { code: "P2028" }), "other", "P2028"],
		[
			Object.assign(new Error(), { name: "private-name", code: "private-code" }),
			"other",
			"unknown",
		],
		[null, "other", "unknown"],
		["private-thrown-value", "other", "unknown"],
	] as const)(
		"projects only fixed exception kind/code through failure and exhaustion (case %#)",
		async (error, errorKind, errorCode) => {
			(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
				{ id: "a", label: "A" },
			]);
			const privateValue = "private-exception-diagnostic-sentinel";
			if (error instanceof Error)
				Object.assign(error, { message: privateValue, privateField: privateValue });
			mocks.refresh.mockRejectedValue(error);
			await app.ready();
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			const records = serializedLogs.map((line) => JSON.parse(line));
			const failures = records.filter(
				(record) => record.category === "plex-episode-cache-refresh-failed",
			);
			const exhausted = records.filter(
				(record) => record.category === "plex-episode-cache-refresh-retry-exhausted",
			);
			expect(failures).toHaveLength(3);
			expect(exhausted).toHaveLength(1);
			for (const record of [...failures, ...exhausted])
				expect(record).toMatchObject({ errorKind, errorCode });
			expect(mocks.refresh).toHaveBeenCalledTimes(4);
			for (const secret of [privateValue, "private-name", "private-code", "private-thrown-value"])
				expect(serializedLogs.join("\n")).not.toContain(secret);
		},
	);

	it.each(["accessor", "proxy", "inherited"] as const)(
		"does not evaluate or expose untrusted diagnostic properties: %s",
		async (mode) => {
			(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
				{ id: "a", label: "A" },
			]);
			const secret = "private-diagnostic-property-sentinel";
			let nameReads = 0;
			const error =
				mode === "accessor"
					? Object.defineProperties(
							{},
							{
								name: {
									get() {
										nameReads++;
										throw new Error(secret);
									},
								},
								code: {
									get() {
										throw new Error(secret);
									},
								},
								toJSON: {
									get() {
										throw new Error(secret);
									},
								},
							},
						)
					: mode === "proxy"
						? new Proxy(
								{},
								{
									get() {
										throw new Error(secret);
									},
									getOwnPropertyDescriptor() {
										throw new Error(secret);
									},
								},
							)
						: Object.create({ name: "RestoreRuntimeAdmissionError", code: "P2002" });
			mocks.refresh.mockRejectedValueOnce(error);
			await app.ready();
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			const failure = serializedLogs
				.map((line) => JSON.parse(line))
				.find((record) => record.category === "plex-episode-cache-refresh-failed");
			expect(failure).toMatchObject({ errorKind: "other", errorCode: "unknown" });
			expect(nameReads).toBe(0);
			expect(serializedLogs.join("\n")).not.toContain(secret);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		},
	);

	it.each([
		["parent-refresh-unavailable", 1, "parent-refresh-unavailable"],
		["parent-refresh-in-progress", 0, "parent-refresh-in-progress"],
		["identity-unavailable", 1, "identity-unavailable"],
		["do-not-log-service", 1, "no-publication"],
	] as const)(
		"reports a safe reason for an episode outcome %s without provider data",
		async (retryCategory, errors, expectedReason) => {
			(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
				{ id: "private-instance", label: "private-label" },
			]);
			mocks.refresh.mockImplementationOnce(async (input) => {
				if (input.diagnostics) input.diagnostics.stage = "failure-recording";
				return {
					complete: false,
					errors,
					retryCategory,
					errorMessages: ["do-not-log-error"],
					refreshedShows: 0,
					upserted: 0,
				};
			});
			await app.ready();
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			const records = serializedLogs
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.category === "plex-episode-cache-refresh-completed");
			expect(records).toMatchObject([
				{ errors, complete: false, reason: expectedReason, runnerStage: "failure-recording" },
			]);
			expect(JSON.stringify(records)).not.toMatch(/do-not-log|private-instance|private-label/);
			expect(mocks.refresh).toHaveBeenCalledOnce();
		},
	);

	it("uses fresh stage diagnostics for every exception retry", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh
			.mockImplementationOnce(async (input) => {
				if (input.diagnostics) input.diagnostics.stage = "unit-claim";
				throw new Error("private-first-attempt");
			})
			.mockRejectedValueOnce(new Error("private-second-attempt"));
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		const failures = serializedLogs
			.map((line) => JSON.parse(line))
			.filter((record) => record.category === "plex-episode-cache-refresh-failed");
		expect(failures.map((record) => record.runnerStage)).toEqual(["unit-claim", "not-started"]);
		expect(serializedLogs.join("\n")).not.toContain("private-first-attempt");
		expect(serializedLogs.join("\n")).not.toContain("private-second-attempt");
	});
	it("keeps a hostile native-cause getter private and preserves retry handling", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const canary = "private-native-cause-getter";
		const error = Object.assign(new Error(canary), {
			code: "P1008",
			meta: {
				get driverAdapterError() {
					throw new Error(canary);
				},
			},
		});
		mocks.refresh.mockRejectedValueOnce(error);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		const failure = serializedLogs
			.map((line) => JSON.parse(line))
			.find((record) => record.category === "plex-episode-cache-refresh-failed");
		expect(failure).toMatchObject({ runnerStage: "not-started", errorCategory: "unknown" });
		expect(serializedLogs.join("\n")).not.toContain(canary);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});
	it.each([
		["P1008", undefined, "database-timeout"],
		["P2010", undefined, "database-query-error"],
		["P1008", { originalCode: "SQLITE_BUSY", kind: "SocketTimeout" }, "database-busy"],
		["P2010", { originalCode: "SQLITE_BUSY", kind: "SocketTimeout" }, "database-busy"],
	] as const)(
		"logs bounded %s diagnostics without raw native data (case %#)",
		async (code, cause, expected) => {
			(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
				{ id: "a", label: "A" },
			]);
			const privateValue = "private-provider-secret-sentinel";
			const error = Object.assign(new Error(privateValue), {
				code,
				meta: {
					modelName: privateValue,
					driverAdapterError: {
						cause: cause ? { ...cause, originalMessage: privateValue } : undefined,
					},
				},
			});
			mocks.refresh.mockImplementationOnce(async (input) => {
				if (input.diagnostics) input.diagnostics.stage = "unit-claim";
				throw error;
			});
			await app.ready();
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			const records = serializedLogs.map((line) => JSON.parse(line));
			const failure = records.find(
				(record) => record.category === "plex-episode-cache-refresh-failed",
			);
			expect(failure).toMatchObject({
				phase: "runner",
				runnerStage: "unit-claim",
				errorCategory: expected,
			});
			expect(serializedLogs.join("\n")).not.toContain(privateValue);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(2);
		},
	);

	it("re-admits an unexpected runner failure and completes the instance", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh
			.mockRejectedValueOnce(new Error("runner temporarily failed"))
			.mockResolvedValueOnce({
				complete: true,
				errors: 0,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]?.[0].resumeFailed).toBe(false);
		expect(serializedLogs.join("\n")).toContain('"phase":"runner"');
		expect(serializedLogs.join("\n")).toContain('"errorCategory":"unknown"');
	});

	it("stops unexpected exception retries after the bounded budget", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockRejectedValue(new Error("private runner failure"));

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);

		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		const records = serializedLogs.join("\n");
		expect(records).toContain("plex-episode-cache-refresh-retry-exhausted");
		expect(records).not.toContain("private runner failure");
		expect(
			serializedLogs
				.map((line) => JSON.parse(line))
				.find((record) => record.category === "plex-episode-cache-refresh-retry-exhausted"),
		).toMatchObject({ runnerStage: "not-started", errorCategory: "unknown" });
	});

	it("starts a fresh exception streak after durable progress on the same attempt", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const attemptedAt = new Date("2026-09-15T12:00:00.000Z");
		const resultMarker = "in_progress:exact-attempt";
		const refusal = new RestoreRuntimeAdmissionError();
		mocks.refusalAttempt.mockImplementation((error) =>
			error === refusal ? { attemptedAt: new Date(attemptedAt), resultMarker } : undefined,
		);
		for (const refreshedShows of [50, 400, 450, 500]) {
			mocks.refresh
				.mockResolvedValueOnce({
					complete: false,
					errors: 0,
					upserted: 0,
					refreshedShows,
					progressRunId: "run-a",
					capacityDegraded: false,
					continuationAttempt: { attemptedAt: new Date(attemptedAt), resultMarker },
				})
				.mockRejectedValueOnce(refusal);
		}
		mocks.refresh.mockResolvedValueOnce({
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 500,
			capacityDegraded: false,
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		for (let call = 2; call <= 9; call++) {
			await vi.advanceTimersByTimeAsync(30_000);
			expect(mocks.refresh).toHaveBeenCalledTimes(call);
			expect(mocks.refresh.mock.calls[call - 1]?.[1]).toEqual({ attemptedAt, resultMarker });
		}
		expect(serializedLogs.join("\n")).not.toContain("plex-episode-cache-refresh-retry-exhausted");
	});

	const priorAttempt = {
		attemptedAt: new Date("2026-09-15T12:00:00.000Z"),
		resultMarker: "in_progress:exact-attempt",
	};
	it.each([
		["unchanged progress", { refreshedShows: 50 }],
		[
			"a different timestamp",
			{
				continuationAttempt: { ...priorAttempt, attemptedAt: new Date("2026-09-15T13:00:00.000Z") },
			},
		],
		[
			"a different marker",
			{ continuationAttempt: { ...priorAttempt, resultMarker: "in_progress:other" } },
		],
		["a replacement observation run", { progressRunId: "run-b" }],
		["a dependency wait", { retryCategory: "parent-refresh-in-progress" }],
		["a failed page", { errors: 1 }],
	] as const)("preserves the exception budget after %s", async (_, page) => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const findRun = app.prisma.providerObservationRun.findFirst as ReturnType<typeof vi.fn>;
		findRun.mockImplementationOnce(async () => ({ nextAttemptAt: new Date(Date.now() + 30_000) }));
		const progress = {
			complete: false,
			errors: 0,
			upserted: 0,
			refreshedShows: 50,
			progressRunId: "run-a",
			capacityDegraded: false,
			continuationAttempt: priorAttempt,
		};
		const refusal = new RestoreRuntimeAdmissionError();
		mocks.refresh
			.mockResolvedValueOnce(progress)
			.mockRejectedValueOnce(refusal)
			.mockResolvedValueOnce({ ...progress, refreshedShows: 100, ...page })
			.mockRejectedValue(refusal);

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000 + 3 * 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1 + 10 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(6);
		expect(serializedLogs.join("\n")).toContain("plex-episode-cache-refresh-retry-exhausted");
	});

	it("uses the replacement run's own durable progress baseline", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const refusal = new RestoreRuntimeAdmissionError();
		const progress = (progressRunId: string, refreshedShows: number) => ({
			complete: false,
			errors: 0,
			upserted: 0,
			refreshedShows,
			progressRunId,
			capacityDegraded: false,
			continuationAttempt: priorAttempt,
		});
		mocks.refresh
			.mockResolvedValueOnce(progress("run-a", 500))
			.mockRejectedValueOnce(refusal)
			.mockResolvedValueOnce(progress("run-b", 50))
			.mockRejectedValueOnce(refusal)
			.mockResolvedValueOnce(progress("run-b", 100))
			.mockRejectedValueOnce(refusal)
			.mockResolvedValueOnce(progress("run-b", 150));

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000 + 3 * 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(2 * 60_000 - 1);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(1 + 2 * 30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(7);
		expect(mocks.refresh.mock.calls[6]?.[1]).toEqual(priorAttempt);
	});

	it("retains the exact continuation attempt across an exception retry", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const continuationAttempt = {
			attemptedAt: new Date("2026-09-15T12:00:00.000Z"),
			resultMarker: "in_progress:exact-attempt",
		};
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 0,
				upserted: 0,
				refreshedShows: 0,
				capacityDegraded: false,
				continuationAttempt,
				retryCategory: "parent-refresh-in-progress",
			})
			.mockRejectedValueOnce(new Error("temporary runner failure"))
			.mockResolvedValueOnce({
				complete: true,
				errors: 0,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh.mock.calls[1]?.[1]).toBe(continuationAttempt);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh.mock.calls[2]?.[1]).toBe(continuationAttempt);
	});

	it("carries the exception budget through dependency continuations", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh
			.mockRejectedValueOnce(new Error("first failure"))
			.mockResolvedValueOnce({
				complete: false,
				errors: 1,
				upserted: 0,
				refreshedShows: 0,
				capacityDegraded: false,
				retryCategory: "parent-refresh-unavailable",
			})
			.mockRejectedValue(new Error("later failure"));

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);

		expect(mocks.refresh).toHaveBeenCalledTimes(5);
	});

	it("carries the exception budget when the first durable count establishes a baseline", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const refusal = new RestoreRuntimeAdmissionError();
		const continuationAttempt = {
			attemptedAt: new Date("2026-09-15T12:00:00.000Z"),
			resultMarker: "in_progress:exact-attempt",
		};
		mocks.refusalAttempt.mockImplementation((error) =>
			error === refusal ? continuationAttempt : undefined,
		);
		mocks.refresh
			.mockRejectedValueOnce(refusal)
			.mockResolvedValueOnce({
				complete: false,
				errors: 0,
				upserted: 0,
				refreshedShows: 50,
				capacityDegraded: false,
				continuationAttempt,
			})
			.mockRejectedValue(new Error("later failure"));

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);

		expect(mocks.refresh).toHaveBeenCalledTimes(5);
		expect(serializedLogs.join("\n")).toContain("plex-episode-cache-refresh-retry-exhausted");
	});

	it("suppresses duplicate manual admissions while an exception retry is pending", async () => {
		const instance = {
			id: "a",
			userId: "user-1",
			service: "PLEX" as const,
			enabled: true,
			label: "A",
		};
		serviceInstanceFindFirst.mockResolvedValue(instance);
		mocks.refresh
			.mockRejectedValueOnce(new Error("temporary runner failure"))
			.mockResolvedValueOnce({
				complete: true,
				errors: 0,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			});
		await app.ready();

		const first = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{ userId: instance.userId, instanceId: instance.id },
		);
		if (first.status !== "accepted") throw new Error("Synthetic refresh was not admitted");
		await first.backgroundTask;
		const [duplicateA, duplicateB] = await Promise.all([
			(app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry("plex_episode", {
				userId: instance.userId,
				instanceId: instance.id,
			}),
			(app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry("plex_episode", {
				userId: instance.userId,
				instanceId: instance.id,
			}),
		]);
		expect(duplicateA).toEqual({ status: "accepted" });
		expect(duplicateB).toEqual({ status: "accepted" });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("starts a fresh exception budget for a manual retry after exhaustion", async () => {
		const instance = {
			id: "a",
			userId: "user-1",
			service: "PLEX" as const,
			enabled: true,
			label: "A",
		};
		serviceInstanceFindFirst.mockResolvedValue(instance);
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
		mocks.refresh.mockRejectedValue(new Error("always unavailable"));
		await app.ready();

		await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{
				userId: instance.userId,
				instanceId: instance.id,
			},
		);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);

		const fresh = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{ userId: instance.userId, instanceId: instance.id },
		);
		expect(fresh.status).toBe("accepted");
		expect(mocks.refresh).toHaveBeenCalledTimes(5);
	});

	it("cancels a pending exception retry during shutdown", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockRejectedValue(new Error("temporary runner failure"));
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		const closing = app.close();
		await closing;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("keeps exception retry budgets independent between instances", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
			{ id: "b", label: "B" },
		]);
		mocks.refresh.mockImplementation(async ({ instance }: { instance: { id: string } }) => {
			if (instance.id === "a") throw new Error("instance A failure");
			return {
				complete: true,
				errors: 0,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			};
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		await vi.advanceTimersByTimeAsync(10 * 60_000);

		const callsFor = (id: string) =>
			mocks.refresh.mock.calls.filter(([input]) => input.instance.id === id).length;
		expect(callsFor("a")).toBe(4);
		expect(callsFor("b")).toBe(1);
	});

	it("routes Pulse Retry through the full continuation chain and suppresses duplicates", async () => {
		const instance = {
			id: "a",
			userId: "user-1",
			service: "PLEX" as const,
			enabled: true,
			label: "A",
		};
		serviceInstanceFindFirst.mockResolvedValue(instance);
		await app.ready();
		const action = {
			kind: "cache.refresh" as const,
			target: { instanceId: instance.id, cacheType: "plex_episode" as const },
			label: "Retry refresh",
			destructive: false as const,
		};
		mocks.refresh
			.mockResolvedValueOnce({
				complete: false,
				errors: 0,
				upserted: 0,
				refreshedShows: 0,
				capacityDegraded: false,
			})
			.mockResolvedValueOnce({
				complete: true,
				errors: 0,
				upserted: 1,
				refreshedShows: 1,
				capacityDegraded: false,
			});

		const [firstRetry, duplicateRetry] = await Promise.all([
			dispatchPulseAction(app, "user-1", action, app.log),
			dispatchPulseAction(app, "user-1", action, app.log),
		]);
		expect(firstRetry.backgroundTask).toBeInstanceOf(Promise);
		expect(duplicateRetry.backgroundTask).toBeUndefined();
		await firstRetry.backgroundTask;
		expect(mocks.refresh).toHaveBeenCalledOnce();
		expect(mocks.refresh.mock.calls[0]![0].resumeFailed).toBe(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls[1]![0].resumeFailed).toBe(false);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it("rejects a Retry whose owner lookup settles after shutdown begins", async () => {
		let resolveLookup!: (value: unknown) => void;
		serviceInstanceFindFirst.mockReturnValue(
			new Promise((resolve) => {
				resolveLookup = resolve;
			}),
		);
		await app.ready();
		const retry = (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{ userId: "user-1", instanceId: "a" },
		);
		const closing = app.close();
		await vi.advanceTimersByTimeAsync(0);
		resolveLookup({ id: "a", userId: "user-1", service: "PLEX", enabled: true });
		expect(await retry).toEqual({ status: "unavailable" });
		await closing;
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("does not overlap a scheduled tick with an admitted manual page", async () => {
		const stored = { id: "a", userId: "user-1", service: "PLEX" as const, enabled: true };
		serviceInstanceFindFirst.mockResolvedValue(stored);
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([stored]);
		let finish!: (value: unknown) => void;
		mocks.refresh.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await app.ready();
		const retry = (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{ userId: stored.userId, instanceId: stored.id },
		);
		await retry;
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
		finish({ complete: true, errors: 0, upserted: 1, refreshedShows: 1, capacityDegraded: false });
		await app.close();
	});

	it.each(["wrong owner", "disabled instance"])("fails closed for %s", async () => {
		serviceInstanceFindFirst.mockResolvedValue(null);
		await app.ready();
		const result = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{
				userId: "user-1",
				instanceId: "a",
			},
		);
		expect(result).toEqual({ status: "ineligible" });
		expect(mocks.refresh).not.toHaveBeenCalled();
	});

	it("does not accept a manual Retry after scheduler shutdown", async () => {
		serviceInstanceFindFirst.mockResolvedValue({
			id: "a",
			userId: "user-1",
			service: "PLEX",
			enabled: true,
		});
		await app.ready();
		await app.close();
		const result = await (app as FastifyWithEpisodeRefreshScheduler).episodeRefreshScheduler.retry(
			"plex_episode",
			{
				userId: "user-1",
				instanceId: "a",
			},
		);
		expect(result).toEqual({ status: "unavailable" });
	});

	it("drains an admitted manual page before scheduler close completes", async () => {
		const stored = { id: "a", userId: "user-1", service: "PLEX" as const, enabled: true };
		serviceInstanceFindFirst.mockResolvedValue(stored);
		let finish!: (value: unknown) => void;
		mocks.refresh.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await app.ready();
		const admission = await (
			app as FastifyWithEpisodeRefreshScheduler
		).episodeRefreshScheduler.retry("plex_episode", {
			userId: stored.userId,
			instanceId: stored.id,
		});
		if (admission.status !== "accepted") throw new Error("Expected accepted retry");
		expect(admission.backgroundTask).toBeInstanceOf(Promise);
		const closing = app.close();
		await vi.advanceTimersByTimeAsync(0);
		let closed = false;
		void closing.then(() => {
			closed = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(closed).toBe(false);
		finish({ complete: true, errors: 0, upserted: 1, refreshedShows: 1, capacityDegraded: false });
		await closing;
		expect(closed).toBe(true);
	});

	it("does not schedule a dependency retry after shutdown during an in-flight request", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		let finish!: (result: unknown) => void;
		mocks.refresh.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		const closing = app.close();
		await Promise.resolve();
		finish({
			complete: false,
			errors: 1,
			upserted: 0,
			retryCategory: "parent-refresh-unavailable",
		});
		await closing;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledOnce();
	});

	it("resumes failed work only at startup and preserves exhaustion on recurring ticks", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 1,
			capacityDegraded: false,
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);

		expect(mocks.refresh.mock.calls.map(([input]) => input.resumeFailed)).toEqual([true, false]);
	});

	it("starts independent instances together and continues unfinished work after 30 seconds", async () => {
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		expect(mocks.refresh.mock.calls.map(([input]) => input.resumeFailed)).toEqual([true, true]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		expect(mocks.refresh.mock.calls.slice(2).map(([input]) => input.resumeFailed)).toEqual([
			false,
			false,
		]);
	});

	it("honors persisted 30-second, 2-minute, and 10-minute retry deadlines then stops exhausted work", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const delays = [30_000, 120_000, 600_000];
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
		});
		(app.prisma.providerObservationRun.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
			async () => {
				const delay = delays.shift();
				return delay === undefined ? null : { nextAttemptAt: new Date(Date.now() + delay) };
			},
		);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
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

	it("retries parent-refresh-unavailable three times with bounded backoff", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
			retryCategory: "parent-refresh-unavailable",
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(4);
		expect(mocks.refresh.mock.calls.map(([input]) => input.resumeFailed)).toEqual([
			true,
			false,
			false,
			false,
		]);
	});

	it("continues a valid parent-refresh wait beyond bounded backoff and resumes automatically", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		const continuationAttempt = {
			attemptedAt: new Date("2026-09-15T12:00:00.000Z"),
			resultMarker: "in_progress:parent-wait-test",
		};
		const pending = {
			complete: false,
			errors: 0,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
			retryCategory: "parent-refresh-in-progress" as const,
			continuationAttempt,
		};
		const complete = {
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 1,
			capacityDegraded: false,
		};
		mocks.refresh.mockImplementation(async () =>
			mocks.refresh.mock.calls.length < 25 ? pending : complete,
		);

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		expect(mocks.refresh.mock.calls[0]?.[1]).toBeUndefined();
		for (let retry = 0; retry < 24; retry += 1) {
			await vi.advanceTimersByTimeAsync(30_000);
		}
		expect(mocks.refresh).toHaveBeenCalledTimes(25);
		expect(mocks.refresh.mock.calls[1]?.[1]).toEqual(continuationAttempt);
		expect(mocks.refresh.mock.calls.at(-1)?.[0].resumeFailed).toBe(false);
	});

	it("retries temporary live identity unavailability three times with bounded backoff", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
			retryCategory: "identity-unavailable",
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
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

	it("does not retry an ordinary unavailable parent without an active run", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 1,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30 * 60_000);

		expect(mocks.refresh).toHaveBeenCalledTimes(1);
	});

	it("does not continue a superseded finalization owned by another attempt", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "a", label: "A" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: false,
			errors: 0,
			upserted: 0,
			refreshedShows: 0,
			capacityDegraded: false,
			superseded: true,
		});

		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await vi.advanceTimersByTimeAsync(30 * 60_000);

		expect(mocks.refresh).toHaveBeenCalledTimes(1);
	});

	it("serializes only aggregate completion fields and never provider identifiers or errors", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "instance-secret-42", label: "Private Plex Library" },
		]);
		mocks.refresh.mockResolvedValue({
			complete: true,
			errors: 0,
			upserted: 1,
			refreshedShows: 1,
			capacityDegraded: false,
			errorMessages: ["https://token.example/private-title?token=private-token private-section-id"],
		});
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);

		const records = serializedLogs.join("\n");
		expect(records).toContain("plex-episode-cache-refresh-completed");
		for (const privateValue of [
			"instance-secret-42",
			"Private Plex Library",
			"https://token.example/private-title?token=private-token",
			"private-token",
			"private-section-id",
		]) {
			expect(records).not.toContain(privateValue);
		}
	});

	it("serializes scheduler failures without provider canaries", async () => {
		const canaries = [
			"https://private.invalid/Private-Title?token=secret",
			"Private Plex Label",
			"private-instance-id",
			"private-section-id",
		];
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: canaries[2], label: canaries[1] },
		]);
		mocks.refresh.mockRejectedValue(new Error(canaries.join(" ")));
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);

		const records = serializedLogs.join("\n");
		expect(records).toContain("plex-episode-cache-refresh-failed");
		for (const canary of canaries) expect(records).not.toContain(canary);
	});

	it("treats a hostile error-code getter as an unknown safe category", async () => {
		(app.prisma.serviceInstance.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: "private-instance-id", label: "Private Plex Label" },
		]);
		const canary = "private-error-code";
		const hostileError = Object.defineProperty({}, "code", {
			get() {
				throw new Error(canary);
			},
		});
		mocks.refresh.mockRejectedValue(hostileError);
		await app.ready();
		await vi.advanceTimersByTimeAsync(5 * 60_000);

		const records = serializedLogs.join("\n");
		expect(records).toContain('"errorCategory":"unknown"');
		expect(records).not.toContain(canary);
	});
});
