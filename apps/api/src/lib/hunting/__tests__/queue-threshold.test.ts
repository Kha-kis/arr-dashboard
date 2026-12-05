/**
 * Tests for legacy SDK queue checks and the scoped Sonarr Missing final queue witness.
 *
 * Regression coverage for issue #438:
 *  - Sonarr hunts were being skipped because the queue threshold counted ALL
 *    queue records (stuck/failed/completed-waiting items). The fix filters to
 *    "active" statuses only.
 *
 * The legacy SDK distinguishes two stop paths:
 *  - threshold-exceeded â†’ status "skipped" (operator's queue is busy, healthy throttle).
 *  - check-failed (connectivity, malformed response) â†’ status "error" (actionable).
 * Scoped Missing only retires the mark when this attempt can prove it never sent.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { executeHuntWithSdk } from "../hunt-executor.js";
import {
	type HuntWitnessClient,
	readSonarrMissingDispatchWitness,
} from "../hunt-sonarr-witness.js";

const ACTIVE_STATUSES = ["queued", "downloading", "paused", "delay"];
const LEGACY_HUNT_TYPES = ["missing", "upgrade"] as const;

function legacyHuntTypes(service: string) {
	return service === "SONARR" ? (["upgrade"] as const) : LEGACY_HUNT_TYPES;
}

/**
 * Build an empty JSON-array Response for the streaming-fetch path
 * (lib/arr/library-stream.ts). The hunt-executor uses factory.rawRequest
 * to stream the bulk-list endpoint, so these tests need a Response that
 * parses to zero items. This is the moral equivalent of mocking
 * `client.series.getAll()` to resolve `[]`.
 */
function emptyStreamResponse(): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("[]"));
				controller.close();
			},
		}),
	);
}

function makeMockApp(client: unknown): Partial<FastifyInstance> {
	const log = {
		child: vi.fn().mockReturnValue({
			info: vi.fn(),
			debug: vi.fn(),
			error: vi.fn(),
			warn: vi.fn(),
		}),
		info: vi.fn(),
		debug: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
	};
	return {
		log: log as unknown as FastifyInstance["log"],
		arrClientFactory: {
			create: vi.fn().mockReturnValue(client),
			// rawRequest is hit by the streaming bulk-fetch path. Default to an
			// empty array so the queue-threshold tests don't need to wire
			// per-test streaming bodies â€” they care about queue gating, not
			// what the catalog contains.
			rawRequest: vi.fn().mockImplementation(async () => emptyStreamResponse()),
		} as unknown as FastifyInstance["arrClientFactory"],
		prisma: {
			huntSearchHistory: {
				findMany: vi.fn().mockResolvedValue([]),
				deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
				create: vi.fn().mockResolvedValue({}),
				createMany: vi.fn().mockResolvedValue({ count: 0 }),
			},
		} as unknown as FastifyInstance["prisma"],
	};
}

const sonarrInstance = {
	id: "instance-1",
	service: "SONARR",
	label: "Test Sonarr",
};

const readarrInstance = {
	id: "instance-2",
	service: "READARR",
	label: "Test Readarr",
};

const baseConfig = {
	id: "config-1",
	queueThreshold: 25,
	missingBatchSize: 10,
	upgradeBatchSize: 10,
	researchAfterDays: 7,
	preferSeasonPacks: false,
	upgradeSearchAll: false,
};

const callExecute = (
	app: Partial<FastifyInstance>,
	type: "missing" | "upgrade",
	overrides: Partial<typeof baseConfig> = {},
	instance: typeof sonarrInstance = sonarrInstance,
) =>
	executeHuntWithSdk(
		app as FastifyInstance,
		instance as unknown as Parameters<typeof executeHuntWithSdk>[1],
		{ ...baseConfig, ...overrides } as unknown as Parameters<typeof executeHuntWithSdk>[2],
		type,
	);

describe("legacy SDK queue threshold and Wanted coverage (issue #438)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["SONARR", "RADARR", "LIDARR", "READARR"])(
		"%s rejects omitted/null wanted total before legacy search",
		async (service) => {
			for (const totalRecords of [undefined, null]) {
				const wanted = vi.fn().mockResolvedValue({ records: [{ id: 1 }], totalRecords });
				const execute = vi.fn();
				const client = {
					queue: { get: vi.fn().mockResolvedValue({ totalRecords: 0 }) },
					wanted: { missing: wanted, cutoff: wanted, getMissing: wanted, getCutoffUnmet: wanted },
					command: { execute },
				};
				for (const type of legacyHuntTypes(service)) {
					const result = await callExecute(
						makeMockApp(client),
						type,
						{},
						{ ...sonarrInstance, service },
					);
					expect(result.status).toBe("error");
					expect(result.message).toMatch(/wanted inventory.*invalid/i);
					expect(wanted).toHaveBeenCalled();
					wanted.mockClear();
					expect(result.itemsSearched).toBe(0);
					expect(execute).not.toHaveBeenCalled();
				}
			}
		},
	);

	it.each(["SONARR", "RADARR", "LIDARR", "READARR"])(
		"%s reports incomplete legacy wanted coverage as error and submits no search",
		async (service) => {
			const wanted = vi.fn().mockImplementation(async () => ({
				records: Array.from({ length: 500 }, (_, id) => ({ id: id + 1 })),
				totalRecords: 10_001,
			}));
			const execute = vi.fn();
			const client = {
				queue: { get: vi.fn().mockResolvedValue({ totalRecords: 0 }) },
				wanted: { missing: wanted, cutoff: wanted, getMissing: wanted, getCutoffUnmet: wanted },
				command: { execute },
			};
			for (const type of legacyHuntTypes(service)) {
				const result = await callExecute(
					makeMockApp(client),
					type,
					{},
					{ ...sonarrInstance, service },
				);
				expect(result.status).toBe("error");
				expect(result.message).toMatch(/wanted inventory.*incomplete/i);
				expect(wanted).toHaveBeenCalled();
				wanted.mockClear();
				expect(result.itemsSearched).toBe(0);
				expect(execute).not.toHaveBeenCalled();
			}
		},
	);

	it("passes all four active statuses to the Sonarr Upgrade SDK queue filter", async () => {
		const queueGet = vi.fn().mockResolvedValue({ totalRecords: 5 });
		const cutoff = vi.fn().mockResolvedValue({ records: [], totalRecords: 0 });
		const app = makeMockApp({ queue: { get: queueGet }, wanted: { cutoff } });
		const result = await callExecute(app, "upgrade");
		expect(queueGet).toHaveBeenCalledExactlyOnceWith({ pageSize: 1, status: ACTIVE_STATUSES });
		expect(cutoff).toHaveBeenCalledOnce();
		expect(result.status).toBe("completed");
	});

	it("reaches Sonarr Upgrade Wanted when the active subset is below threshold", async () => {
		const queueGet = vi.fn((options: { status?: unknown }) =>
			Promise.resolve({ totalRecords: options.status ? 5 : 30 }),
		);
		const cutoff = vi.fn().mockResolvedValue({ records: [], totalRecords: 0 });
		const app = makeMockApp({ queue: { get: queueGet }, wanted: { cutoff } });
		const result = await callExecute(app, "upgrade");
		expect(result).toMatchObject({ status: "completed", message: "No upgradeable episodes found" });
		expect(app.arrClientFactory!.rawRequest).toHaveBeenCalledOnce();
		expect(cutoff).toHaveBeenCalledOnce();
	});

	it("skips Sonarr Upgrade with an active-queue message when it breaches the threshold", async () => {
		const queueGet = vi.fn().mockResolvedValue({ totalRecords: 30 });
		const cutoff = vi.fn();
		const execute = vi.fn();
		const app = makeMockApp({ queue: { get: queueGet }, wanted: { cutoff }, command: { execute } });
		const result = await callExecute(app, "upgrade");
		expect(result.status).toBe("skipped");
		expect(result.message).toMatch(/Active queue \(30\) exceeds threshold \(25\)/);
		expect(result.apiCallsMade).toBe(1);
		expect(queueGet).toHaveBeenCalledOnce();
		expect(app.arrClientFactory!.rawRequest).not.toHaveBeenCalled();
		expect(cutoff).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it("reaches Sonarr Upgrade Wanted without reading the queue when the threshold is disabled", async () => {
		const queueGet = vi.fn();
		const cutoff = vi.fn().mockResolvedValue({ records: [], totalRecords: 0 });
		const app = makeMockApp({ queue: { get: queueGet }, wanted: { cutoff } });
		const result = await callExecute(app, "upgrade", { queueThreshold: 0 });
		expect(queueGet).not.toHaveBeenCalled();
		expect(cutoff).toHaveBeenCalledOnce();
		expect(result).toMatchObject({ status: "completed", message: "No upgradeable episodes found" });
	});

	it.each([
		["unreachable", () => Promise.reject(new Error("ECONNREFUSED")), /Queue check failed/],
		["malformed", () => Promise.resolve({ records: [] }), /unexpected response shape/],
	])("reports a %s Sonarr Upgrade queue as an actionable error", async (_kind, queue, message) => {
		const queueGet = vi.fn(queue);
		const cutoff = vi.fn();
		const execute = vi.fn();
		const app = makeMockApp({ queue: { get: queueGet }, wanted: { cutoff }, command: { execute } });
		const result = await callExecute(app, "upgrade");
		expect(result.status).toBe("error");
		expect(result.message).toMatch(message);
		expect(result.apiCallsMade).toBe(1);
		expect(queueGet).toHaveBeenCalledOnce();
		expect(app.arrClientFactory!.rawRequest).not.toHaveBeenCalled();
		expect(cutoff).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it("Readarr does NOT receive the status filter (SDK enumerates fields and would drop it)", async () => {
		// Readarr's arr-sdk QueueResource.get only forwards a known set of fields
		// â€” `status` is not among them. Sending it would be a silent no-op, so
		// we suppress it here and use the unfiltered count, with the message
		// reflecting that ("Queue" not "Active queue"). Pre-fix behavior is
		// preserved on Readarr.
		const queueGet = vi.fn().mockResolvedValue({ totalRecords: 30 });
		const client = {
			queue: { get: queueGet },
			author: { getAll: vi.fn().mockResolvedValue([]) },
			wanted: { missing: vi.fn(), cutoff: vi.fn() },
		};
		const app = makeMockApp(client);

		const result = await callExecute(app, "missing", {}, readarrInstance);

		const callArgs = queueGet.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(callArgs).not.toHaveProperty("status");
		expect(callArgs.pageSize).toBe(1);
		expect(result.status).toBe("skipped");
		expect(result.message).toMatch(/^Queue \(30\) exceeds threshold \(25\)$/);
	});
});

const wantedPath = "/api/v5/wanted/missing";
const discoveryReads = ["/api/v3/system/status", wantedPath, wantedPath];
const scopeStartReads = [...discoveryReads, "/api/v5/series/1"];
const queuePath = "/api/v3/queue";
const commandPath = "/api/v3/command";
const fullScopeReads = [...scopeStartReads, wantedPath, wantedPath, "/api/v5/series/1"];
const inventoryReads = [
	"/api/v3/system/status",
	"/api/v5/series/1",
	"/api/v5/episode",
	"/api/v5/series/1",
	"/api/v5/episode",
];
const fullPreflightReads = [...fullScopeReads, ...inventoryReads, wantedPath, ...inventoryReads];
const reads = (paths: string[]) => paths.map((path) => `GET ${path}`);
const offeredCommand = { name: "SeasonSearch", seriesId: 1, seasonNumber: 1 };
const unavailableScope = "Sonarr Missing scope could not be confirmed.";
const acknowledgedOffer = "Sonarr acknowledged the season search for 1 verified episodes.";
const unverifiableQueue =
	"The final Sonarr active queue count could not be verified. The season search was withheld.";

type ScopedQueueResponse = (query: URLSearchParams) => Response | Promise<Response>;
const queueResponse = (totalRecords: number) =>
	Response.json({ page: 1, pageSize: 1, totalRecords, records: totalRecords ? [{ id: 25 }] : [] });
const overlapQueueResponse = (records: object[] = []) =>
	Response.json({ page: 1, pageSize: 100, totalRecords: records.length, records });
function queueEpisode(id: number, seriesId: number, seasonNumber: number, episodeId: number) {
	return {
		id,
		seriesId,
		seasonNumber,
		episodeId,
		downloadId: `synthetic-download-${id}`,
		episode: { id: episodeId, seriesId, seasonNumber },
	};
}

function scopedWanted(episodeIds = [47], totalRecords: unknown = episodeIds.length) {
	return {
		page: 1,
		pageSize: 500,
		totalRecords,
		records: episodeIds.map((id) => ({
			id,
			seriesId: 1,
			seasonNumber: 1,
			episodeNumber: id,
			airDateUtc: "2020-01-01T00:00:00Z",
			monitored: true,
			hasFile: false,
		})),
	};
}

async function makeScopedSonarr(
	options: {
		queueThreshold?: number;
		queue?: ScopedQueueResponse;
		overlapQueue?: () => Response;
		wanted?: (observation: number) => object;
		discovery?: (observation: number) => object;
	} = {},
) {
	const instance = {
		...sonarrInstance,
		userId: "synthetic-owner",
		enabled: true,
		connectionGeneration: 1,
		baseUrl: "http://127.0.0.1:1",
		encryptedApiKey: "synthetic-opaque-key",
		encryptionIv: "synthetic-opaque-iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
	};
	const policy = {
		...baseConfig,
		queueThreshold: options.queueThreshold ?? baseConfig.queueThreshold,
		monitoredOnly: true,
		huntMissingEnabled: true,
		missingIntervalMins: 60,
		hourlyApiCap: 30,
		filterLogic: "AND",
		includeTags: null,
		excludeTags: null,
		includeQualityProfiles: null,
		excludeQualityProfiles: null,
		includeStatuses: null,
		yearMin: null,
		yearMax: null,
		ageThresholdDays: null,
	};
	const lookup = {
		serviceInstance: { findUnique: vi.fn().mockResolvedValue(instance) },
		huntConfig: { findUnique: vi.fn().mockResolvedValue(policy) },
	};
	const witness = await readSonarrMissingDispatchWitness(
		lookup as unknown as HuntWitnessClient,
		instance.userId,
		instance.id,
	);
	if (!witness) throw new Error("Synthetic Sonarr authority fixture is invalid");
	const control = {
		id: 1,
		protocolVersion: 2,
		incarnation: "fixture-installation",
		state: "ACTIVE",
		authorityEpoch: 1n,
		budgetResetAtMs: BigInt(Date.now() + 30 * 60_000),
		boundInstanceId: instance.id,
		boundConnectionWitness: witness.connectionWitness,
		lastRestoreId: null,
		reservedReads: 0,
		reservedOffers: 0,
	};
	let phase: string | undefined;
	const claimTransitions: string[] = [];
	const rememberPhase = (next: string) => {
		phase = next;
		claimTransitions.push(next);
	};
	const db = {
		...lookup,
		huntDispatchControl: {
			findUnique: vi.fn(async ({ where }: { where: { boundConnectionWitness?: string } }) => {
				if (
					where.boundConnectionWitness !== undefined &&
					where.boundConnectionWitness !== control.boundConnectionWitness
				) {
					return null;
				}
				return { ...control };
			}),
			updateMany: vi.fn(
				async ({
					data,
				}: {
					data: { reservedReads?: { increment: number }; reservedOffers?: { increment: number } };
				}) => {
					control.reservedReads += data.reservedReads?.increment ?? 0;
					control.reservedOffers += data.reservedOffers?.increment ?? 0;
					return { count: 1 };
				},
			),
		},
		huntDispatchCursor: {
			findUnique: vi.fn().mockResolvedValue(null),
			create: vi.fn(),
		},
		huntDispatchClaim: {
			findFirst: vi.fn().mockResolvedValue(null),
			create: vi.fn(async ({ data }: { data: { phase: string } }) => rememberPhase(data.phase)),
			updateMany: vi.fn(
				async ({ where, data }: { where: { phase: string }; data: { phase: string } }) => {
					if (where.phase !== phase) return { count: 0 };
					rememberPhase(data.phase);
					return { count: 1 };
				},
			),
		},
		huntSearchHistory: { findFirst: vi.fn().mockResolvedValue(null) },
	};
	const queue = vi.fn<ScopedQueueResponse>(options.queue ?? (() => queueResponse(5)));
	const calls: {
		method: string;
		path: string;
		query: URLSearchParams;
		body: unknown;
		phase?: string;
	}[] = [];
	let wantedReads = 0;
	let discoveryReads = 0;
	const rawRequest = vi.fn(
		async (_instance, path: string, request: { method: string; body?: unknown }) => {
			const url = new URL(path, instance.baseUrl);
			calls.push({
				method: request.method,
				path: url.pathname,
				query: url.searchParams,
				body: request.body,
				phase,
			});
			if (request.method === "POST" && url.pathname === commandPath) {
				return Response.json(
					{ id: 52, name: "SeasonSearch", status: "queued", body: offeredCommand },
					{ status: 201 },
				);
			}
			if (request.method === "GET") {
				switch (url.pathname) {
					case "/api/v3/system/status":
						return Response.json({ appName: "Sonarr", version: "5.0.0.3041" });
					case "/api/v5/series/1":
						return Response.json({
							id: 1,
							monitored: true,
							tags: [],
							qualityProfileId: 1,
							status: "ended",
							year: 2020,
							seriesType: "standard",
							seasons: [
								{
									seasonNumber: 1,
									monitored: true,
									statistics: { episodeCount: 1, totalEpisodeCount: 1 },
								},
							],
						});
					case "/api/v5/episode":
						return Response.json(scopedWanted().records);
					case wantedPath:
						if (url.searchParams.has("seriesIds")) {
							return Response.json(options.wanted?.(++wantedReads) ?? scopedWanted());
						}
						return Response.json(options.discovery?.(++discoveryReads) ?? scopedWanted());
					case queuePath:
						return url.searchParams.has("status")
							? await queue(url.searchParams)
							: (options.overlapQueue?.() ?? overlapQueueResponse());
				}
			}
			throw new Error(`Unexpected synthetic request: ${request.method} ${url.pathname}`);
		},
	);
	const app = makeMockApp(undefined);
	const restoreRuntime = {
		runIndependentOperation: async <T>(work: () => Promise<T>) => await work(),
	};
	const prisma = { ...db, $transaction: (work: (tx: typeof db) => Promise<unknown>) => work(db) };
	return {
		calls,
		claimTransitions,
		queue,
		wire: () => calls.map(({ method, path }) => `${method} ${path}`),
		run: () =>
			callExecute(
				{
					...app,
					arrClientFactory: { rawRequest } as unknown as FastifyInstance["arrClientFactory"],
					prisma: prisma as unknown as FastifyInstance["prisma"],
					restoreRuntime: restoreRuntime as unknown as FastifyInstance["restoreRuntime"],
				},
				"missing",
				{},
				instance,
			),
	};
}

describe("scoped Sonarr Missing Wanted coverage and final queue witness", () => {
	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-04T07:20:00Z"));
	});
	afterEach(() => vi.restoreAllMocks());

	it.each(["omitted", "null"] as const)(
		"holds a scoped Wanted page when the total is %s",
		async (total) => {
			const f = await makeScopedSonarr({
				wanted: () =>
					total === "null"
						? scopedWanted([47], null)
						: { ...scopedWanted(), totalRecords: undefined },
			});
			const result = await f.run();
			expect(result).toMatchObject({
				status: "partial",
				message: unavailableScope,
				itemsSearched: 0,
				apiCallsMade: 5,
			});
			expect(f.wire()).toEqual(reads([...scopeStartReads, wantedPath]));
			expect(f.calls.at(-1)?.query.get("seriesIds")).toBe("1");
			expect(f.claimTransitions).toEqual([]);
		},
	);

	it.each([
		["an incomplete page", () => scopedWanted([47], 2), 1],
		["a total beyond the supported scope", () => scopedWanted([47], 10_001), 1],
		["same-total membership drift", (observation: number) => scopedWanted([46 + observation]), 2],
	] as const)("holds %s before the final queue or claim", async (_case, wanted, wantedCount) => {
		const f = await makeScopedSonarr({ wanted });
		const result = await f.run();
		expect(result).toMatchObject({
			status: "partial",
			message: unavailableScope,
			itemsSearched: 0,
		});
		expect(f.wire()).toEqual(
			reads([...scopeStartReads, ...Array.from({ length: wantedCount }, () => wantedPath)]),
		);
		expect(f.claimTransitions).toEqual([]);
	});

	it("distinguishes a witnessed empty Wanted page from unavailable coverage", async () => {
		const f = await makeScopedSonarr({ discovery: () => scopedWanted([]) });
		expect(await f.run()).toMatchObject({
			status: "partial",
			message: "No Sonarr Missing series was nominated by the observed Wanted page.",
			itemsSearched: 0,
			apiCallsMade: 3,
		});
		expect(f.wire()).toEqual(reads(discoveryReads));
		expect(f.claimTransitions).toEqual([]);
	});

	it("withholds a stale nomination when the witnessed scope no longer contains it", async () => {
		const f = await makeScopedSonarr({ wanted: () => scopedWanted([]) });
		expect(await f.run()).toMatchObject({
			status: "partial",
			message: unavailableScope,
			itemsSearched: 0,
			apiCallsMade: 7,
		});
		expect(f.wire()).toEqual(reads(fullScopeReads));
		expect(f.claimTransitions).toEqual([]);
	});

	it("counts all four active statuses and sends once when only the excluded entries exceed the threshold", async () => {
		const f = await makeScopedSonarr({
			queue: (query) => {
				const active = ["queued", "downloading", "paused", "delay"];
				const providerStatuses = [
					...active,
					...Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? "failed" : "completed")),
				];
				const filters = query.getAll("status");
				return queueResponse(
					filters.length
						? providerStatuses.filter((status) => filters.includes(status)).length
						: providerStatuses.length,
				);
			},
			overlapQueue: () =>
				overlapQueueResponse(
					Array.from({ length: 34 }, (_, index) => queueEpisode(100 + index, 2, 1, 100 + index)),
				),
		});
		const result = await f.run();
		expect(result).toMatchObject({
			status: "partial",
			message: expect.stringContaining(acknowledgedOffer),
			itemsSearched: 0,
			apiCallsMade: 21,
		});
		expect(f.wire()).toEqual([
			...reads([...fullPreflightReads, queuePath, queuePath]),
			`POST ${commandPath}`,
		]);
		const [queueRead, overlapRead, command] = f.calls.slice(-3);
		expect(queueRead).toMatchObject({ method: "GET", phase: "DISPATCH_MARKED" });
		expect(queueRead?.query.getAll("status")).toEqual(ACTIVE_STATUSES);
		expect(queueRead?.query.get("pageSize")).toBe("1");
		expect(overlapRead?.query.getAll("status")).toEqual([]);
		expect(overlapRead?.query.get("includeEpisode")).toBe("true");
		expect(command).toMatchObject({
			method: "POST",
			body: offeredCommand,
			phase: "DISPATCH_MARKED",
		});
		expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "ACKNOWLEDGED"]);
	});

	it.each([25, 30])(
		"proves no offer at active count %i with a positive threshold",
		async (totalRecords) => {
			const f = await makeScopedSonarr({ queue: () => queueResponse(totalRecords) });
			const result = await f.run();
			expect(result).toMatchObject({
				status: "partial",
				message: `The final Sonarr active queue was at or above the limit (${totalRecords} active, limit 25). Sonarr Missing season command was not offered.`,
				itemsSearched: 0,
				apiCallsMade: 19,
			});
			expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath]));
			expect(f.calls.at(-1)).toMatchObject({ method: "GET", phase: "DISPATCH_MARKED" });
			expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
		},
	);

	it.each([
		["unreachable", () => Promise.reject(new Error("ECONNREFUSED"))],
		["unavailable", () => Response.json({ totalRecords: 0 }, { status: 503 })],
		["missing total", () => Response.json({ records: [] })],
		["string total", () => Response.json({ totalRecords: "0" })],
		["negative total", () => Response.json({ totalRecords: -1 })],
	] as const)(
		"withholds and retires the known unsent offer when the final queue is %s",
		async (_case, queue) => {
			const f = await makeScopedSonarr({ queue });
			expect(await f.run()).toMatchObject({
				status: "partial",
				message: unverifiableQueue,
				itemsSearched: 0,
				apiCallsMade: 19,
			});
			expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath]));
			expect(f.calls.at(-1)).toMatchObject({ method: "GET", phase: "DISPATCH_MARKED" });
			expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
		},
	);

	it.each([true, false])(
		"threshold zero still needs a verifiable queue response (%s)",
		async (valid) => {
			const f = await makeScopedSonarr({
				queueThreshold: 0,
				queue: () => (valid ? queueResponse(1) : Response.json({})),
				overlapQueue: () => overlapQueueResponse([queueEpisode(91, 2, 1, 90)]),
			});
			const result = await f.run();
			expect(f.queue).toHaveBeenCalledOnce();
			expect(f.wire()).toEqual([
				...reads([...fullPreflightReads, queuePath]),
				...(valid ? [`GET ${queuePath}`, `POST ${commandPath}`] : []),
			]);
			expect(result).toMatchObject({
				status: "partial",
				message: valid ? expect.stringContaining(acknowledgedOffer) : unverifiableQueue,
				itemsSearched: 0,
			});
			expect(f.claimTransitions).toEqual([
				"PREPARED",
				"DISPATCH_MARKED",
				valid ? "ACKNOWLEDGED" : "PROVEN_NOT_OFFERED",
			]);
		},
	);
});

// Exercise command admission only inside the isolated test.
vi.mock("../../backup/restore-runtime-admission.js", () => ({
	assertRestoreRuntimeOperation: vi.fn().mockResolvedValue(undefined),
	assertRestoreRuntimeTicket: vi.fn(),
	requireRestoreRuntimeDestination: vi.fn().mockResolvedValue("fixture-installation"),
}));

// Exercise the existing execution behavior with the release pause lifted.
vi.mock("../command-pause.js", () => ({ getHuntingSearchPauseReason: () => null }));
