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

import { assertRestoreRuntimeOperation } from "../../backup/restore-runtime-admission.js";
import { executeHuntWithSdk, executeLegacyHunt } from "../hunt-executor.js";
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
	(instance.service === "SONARR" && type === "missing" ? executeHuntWithSdk : executeLegacyHunt)(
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
	Response.json({ page: 1, pageSize: 512, totalRecords: records.length, records });
function queueEpisode(id: number, seriesId: number, seasonNumber: number, episodeId: number) {
	return {
		id,
		seriesId,
		seasonNumber,
		episodeId,
		status: "downloading",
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
		overlapQueue?: () => Response | Promise<Response>;
		status?: () => Response | Promise<Response>;
		command?: () => Response | Promise<Response>;
		denyReadAfter?: number;
		denyOverlapEntry?: boolean;
		denyRetirement?: boolean;
		mixed?: boolean;
		warn?: () => void;
		wanted?: (observation: number) => object | Response;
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
			findMany: vi.fn(async () => [{ ...control }]),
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
					if (data.reservedReads?.increment && control.reservedReads === options.denyReadAfter) {
						throw new Error("private-admission-error");
					}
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
					if (
						where.phase !== phase ||
						(options.denyRetirement && data.phase === "PROVEN_NOT_OFFERED")
					) {
						return { count: 0 };
					}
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
	let denyNextTransaction = false;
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
				if (options.command) return await options.command();
				return Response.json(
					{ id: 52, name: "SeasonSearch", status: "queued", body: offeredCommand },
					{ status: 201 },
				);
			}
			if (request.method === "GET") {
				switch (url.pathname) {
					case "/api/v3/system/status":
						return await (options.status?.() ??
							Response.json({ appName: "Sonarr", version: "5.0.0.3041" }));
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
									statistics: {
										episodeCount: options.mixed ? 2 : 1,
										totalEpisodeCount: options.mixed ? 2 : 1,
									},
								},
							],
						});
					case "/api/v5/episode": {
						const episodes = scopedWanted(options.mixed ? [47, 48] : [47]).records;
						return Response.json(episodes.map((row) => ({ ...row, monitored: row.id === 47 })));
					}
					case wantedPath:
						if (url.searchParams.has("seriesIds")) {
							const body = options.wanted?.(++wantedReads) ?? scopedWanted();
							return body instanceof Response ? body : Response.json(body);
						}
						return Response.json(options.discovery?.(++discoveryReads) ?? scopedWanted());
					case queuePath: {
						if (!url.searchParams.has("status"))
							return options.overlapQueue?.() ?? overlapQueueResponse();
						const response = await queue(url.searchParams);
						denyNextTransaction = options.denyOverlapEntry === true;
						return response;
					}
				}
			}
			throw new Error(`Unexpected synthetic request: ${request.method} ${url.pathname}`);
		},
	);
	const app = makeMockApp(undefined);
	const warn = vi.fn(options.warn);
	const restoreRuntime = {
		runIndependentOperation: async <T>(work: () => Promise<T>) => await work(),
	};
	const prisma = {
		...db,
		$transaction: async (work: (tx: typeof db) => Promise<unknown>) => {
			if (denyNextTransaction) {
				denyNextTransaction = false;
				throw new Error("private-queue-ordering-error");
			}
			return await work(db);
		},
	};
	return {
		calls,
		claimTransitions,
		queue,
		warn,
		spend: () => [control.reservedReads, control.reservedOffers],
		cursorWrites: () => db.huntDispatchCursor.create.mock.calls,
		policy: () => structuredClone(policy),
		wire: () => calls.map(({ method, path }) => `${method} ${path}`),
		run: () =>
			callExecute(
				{
					...app,
					log: { ...app.log, warn } as FastifyInstance["log"],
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

	it.each([undefined, "unknown"])(
		"withholds tracked work without a classified status (%s)",
		async (status) => {
			const f = await makeScopedSonarr({
				overlapQueue: () => overlapQueueResponse([{ ...queueEpisode(101, 2, 1, 101), status }]),
			});
			expect((await f.run()).message).toContain("complete Sonarr queue");
			expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath, queuePath]));
		},
	);

	it("counts all four active statuses and sends once when only the excluded entries exceed the threshold", async () => {
		const providerStatuses = [
			...ACTIVE_STATUSES,
			...Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? "failed" : "completed")),
		];
		const f = await makeScopedSonarr({
			queue: (query) => {
				const filters = query.getAll("status");
				return queueResponse(
					filters.length
						? providerStatuses.filter((status) => filters.includes(status)).length
						: providerStatuses.length,
				);
			},
			overlapQueue: () =>
				overlapQueueResponse(
					providerStatuses.map((status, index) => ({
						...queueEpisode(100 + index, 2, 1, 100 + index),
						status,
						...(status === "delay" ? { downloadId: undefined } : {}),
					})),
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

describe("sanitized Sonarr Missing refusal evidence", () => {
	const reportMessage = "Sonarr Missing proof unavailable";
	const scopeEvent = (reason: string, rawRequestInvoked: boolean) => ({
		category: "sonarr-missing-refusal",
		stage: "status",
		reason,
		rawRequestInvoked,
	});
	const overlapEvent = (reason: string) => ({
		category: "sonarr-missing-refusal",
		stage: "overlap-queue",
		reason,
		rawRequestInvoked: true,
		providerVersion: "5.0.0.3041",
	});
	afterEach(() => vi.restoreAllMocks());

	it.each([
		"read-admission",
		"runtime",
		"local-deadline",
		"local-entry-gate",
		"request-rejected",
		"http-status",
	] as const)("distinguishes first status failure at %s", async (reason) => {
		const f = await makeScopedSonarr({
			denyReadAfter: reason === "read-admission" ? 0 : undefined,
			status: () => {
				if (reason === "request-rejected") throw new Error("private-request-setup-error");
				return new Response("private-response", { status: 503 });
			},
		});
		const rawRequestInvoked = reason === "request-rejected" || reason === "http-status";
		if (reason === "runtime") {
			vi.mocked(assertRestoreRuntimeOperation).mockRejectedValueOnce(
				new Error("private-runtime-error"),
			);
		}
		if (reason === "local-deadline") {
			vi.mocked(assertRestoreRuntimeOperation).mockImplementationOnce(async () => {
				vi.spyOn(performance, "now").mockReturnValue(performance.now() + 16_000);
			});
		}
		if (reason === "local-entry-gate") {
			vi.mocked(assertRestoreRuntimeOperation).mockImplementationOnce(async () => {
				vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
			});
		}
		const policy = f.policy();
		expect(await f.run()).toMatchObject({
			message: unavailableScope,
			status: "partial",
			apiCallsMade: Number(rawRequestInvoked),
		});
		expect(f.wire()).toEqual(rawRequestInvoked ? [reads(discoveryReads)[0]] : []);
		expect(f.spend()).toEqual([reason === "read-admission" ? 0 : 1, 0]);
		expect(f.claimTransitions).toEqual([]);
		expect(f.policy()).toEqual(policy);
		expect(f.warn.mock.calls).toEqual([[scopeEvent(reason, rawRequestInvoked), reportMessage]]);
	});

	it.each([
		["http-status", () => new Response("private-response", { status: 503 })],
		["request-rejected", () => Promise.reject(new Error("private-overlap-error"))],
		["invalid-body", () => new Response("private malformed JSON")],
		["row-limit", () => Response.json({ page: 1, pageSize: 512, totalRecords: 513, records: [] })],
		[
			"incomplete-page",
			() => Response.json({ page: 1, pageSize: 512, totalRecords: 1, records: [] }),
		],
		["byte-limit", () => new Response("Ã¸".repeat(384 * 1024 + 1))],
		["invalid-identity", () => overlapQueueResponse([{ id: 9, title: "private-title" }])],
		[
			"deadline",
			() => {
				vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1_001);
				return overlapQueueResponse();
			},
		],
	] as const)(
		"reports overlap failure as %s while retiring exactly once",
		async (reason, queue) => {
			const f = await makeScopedSonarr({ queueThreshold: 0, overlapQueue: queue });
			const policy = f.policy();
			expect(await f.run()).toMatchObject({
				message:
					"The complete Sonarr queue could not be verified. The season search was not offered.",
				status: "partial",
				apiCallsMade: 20,
			});
			expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath, queuePath]));
			expect(f.spend()).toEqual([20, 1]);
			expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
			expect(f.policy()).toEqual(policy);
			expect(f.warn.mock.calls).toEqual([[overlapEvent(reason), reportMessage]]);
		},
	);

	it("records a final queue ordering failure before overlap transport entry", async () => {
		const f = await makeScopedSonarr({ denyOverlapEntry: true });
		expect(await f.run()).toMatchObject({
			message:
				"The complete Sonarr queue could not be verified. The season search was not offered.",
			status: "partial",
			apiCallsMade: 19,
		});
		expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath]));
		expect(f.spend()).toEqual([20, 1]);
		expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
		expect(f.warn.mock.calls).toEqual([
			[
				{
					...overlapEvent("queue-ordering"),
					rawRequestInvoked: false,
				},
				reportMessage,
			],
		]);
	});

	it("contains a throwing logger after a proved no-send", async () => {
		const f = await makeScopedSonarr({
			overlapQueue: () => overlapQueueResponse([{ id: 9 }]),
			warn: () => {
				throw new Error("private-log-failure");
			},
		});
		expect(await f.run()).toMatchObject({
			message:
				"The complete Sonarr queue could not be verified. The season search was not offered.",
			status: "partial",
			apiCallsMade: 20,
		});
		expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath, queuePath]));
		expect(f.spend()).toEqual([20, 1]);
		expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
		expect(f.warn.mock.calls).toEqual([[overlapEvent("invalid-identity"), reportMessage]]);
	});

	it("keeps the queue refusal when retirement cannot be proved", async () => {
		const f = await makeScopedSonarr({
			denyRetirement: true,
			overlapQueue: () => overlapQueueResponse([{ id: 9 }]),
		});
		expect(await f.run()).toMatchObject({
			message: "The final Sonarr queue could not be verified. Sonarr Missing offer remains held.",
			status: "partial",
			apiCallsMade: 20,
		});
		expect(f.wire()).toEqual(reads([...fullPreflightReads, queuePath, queuePath]));
		expect(f.spend()).toEqual([20, 1]);
		expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED"]);
		expect(f.warn.mock.calls).toEqual([[overlapEvent("invalid-identity"), reportMessage]]);
	});

	it.each(["5.0.0.3119", "5.0.0.3190"])(
		"records a verified %s when discovery fails",
		async (version) => {
			const f = await makeScopedSonarr({
				status: () => Response.json({ appName: "Sonarr", version }),
				discovery: () => ({}),
			});
			expect(await f.run()).toMatchObject({ message: unavailableScope, status: "partial" });
			expect(f.wire()).toEqual(reads(discoveryReads.slice(0, 2)));
			expect(f.spend()).toEqual([2, 0]);
			expect(f.claimTransitions).toEqual([]);
			expect(f.warn.mock.calls).toEqual([
				[
					{
						category: "sonarr-missing-refusal",
						stage: "discovery",
						reason: "read-unavailable",
						providerVersion: version,
					},
					reportMessage,
				],
			]);
		},
	);

	it.each([
		{
			name: "malformed fifth response",
			fixture: { wanted: () => ({ unrelated: "synthetic-private-data" }) },
			scopedWanted: {
				pass: "initial",
				page: 1,
				reason: "page-envelope",
				rawRequestInvoked: true,
				httpStatus: 200,
			},
		},
		{
			name: "valid fifth response with refusal before call six",
			fixture: { denyReadAfter: 5 },
			scopedWanted: {
				pass: "confirmation",
				page: 1,
				reason: "read-admission",
				rawRequestInvoked: false,
			},
		},
	])("distinguishes $name at exactly five calls", async ({ fixture, scopedWanted }) => {
		const input = {
			status: () => Response.json({ appName: "Sonarr", version: "5.0.0.3119" }),
			...fixture,
		};
		const f = await makeScopedSonarr(input);
		const throwing = await makeScopedSonarr({
			...input,
			warn: () => {
				throw new Error("synthetic diagnostic write failure");
			},
		});
		for (const run of [f, throwing]) {
			const policy = run.policy();
			expect(await run.run()).toMatchObject({
				message: unavailableScope,
				status: "partial",
				apiCallsMade: 5,
				itemsSearched: 0,
				itemsGrabbed: 0,
			});
			expect(run.wire()).toEqual(reads([...scopeStartReads, wantedPath]));
			expect(Object.fromEntries(run.calls[4]?.query ?? [])).toEqual({
				seriesIds: "1",
				page: "1",
				pageSize: "500",
				sortKey: "airDateUtc",
				sortDirection: "descending",
				monitored: "true",
			});
			expect(run.spend()).toEqual([5, 0]);
			expect(run.claimTransitions).toEqual([]);
			expect(run.cursorWrites()).toEqual([
				[
					{
						data: expect.objectContaining({
							scope: "CATALOG",
							seriesId: 0,
							afterId: 1,
							throughId: 0,
						}),
					},
				],
			]);
			expect(run.policy()).toEqual(policy);
		}
		expect(f.warn.mock.calls).toEqual([
			[
				{
					category: "sonarr-missing-refusal",
					stage: "scoped-series",
					reason: "read-unavailable",
					providerVersion: "5.0.0.3119",
					scopedWanted,
				},
				reportMessage,
			],
		]);
		expect(throwing.warn.mock.calls).toEqual(f.warn.mock.calls);
	});

	it.each([
		{
			name: "HTTP refusal",
			wanted: () => new Response("synthetic private body", { status: 503 }),
			evidence: { reason: "http-status", httpStatus: 503 },
		},
		{
			name: "invalid JSON",
			wanted: () => new Response("synthetic invalid JSON"),
			evidence: { reason: "decode", httpStatus: 200 },
		},
		{
			name: "body over the byte cap",
			wanted: () => new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
			evidence: { reason: "byte-limit", httpStatus: 200 },
		},
		{
			name: "row outside the selected series",
			wanted: () => {
				const body = scopedWanted();
				return { ...body, records: [{ ...body.records[0], seriesId: 2 }] };
			},
			evidence: { reason: "row-evidence", httpStatus: 200, pageSize: 500, totalRecords: 1 },
		},
	])("classifies scoped $name with a fixed event", async ({ wanted, evidence }) => {
		const f = await makeScopedSonarr({ wanted });
		expect(await f.run()).toMatchObject({
			message: unavailableScope,
			status: "partial",
			apiCallsMade: 5,
		});
		expect(f.wire()).toEqual(reads([...scopeStartReads, wantedPath]));
		expect(f.spend()).toEqual([5, 0]);
		expect(f.claimTransitions).toEqual([]);
		expect(f.warn.mock.calls).toEqual([
			[
				{
					category: "sonarr-missing-refusal",
					stage: "scoped-series",
					reason: "read-unavailable",
					providerVersion: "5.0.0.3041",
					scopedWanted: { pass: "initial", page: 1, rawRequestInvoked: true, ...evidence },
				},
				reportMessage,
			],
		]);
	});

	it("keeps mixed and overlapping seasons withheld and acknowledges a selected season", async () => {
		const mixed = await makeScopedSonarr({ mixed: true });
		expect(await mixed.run()).toMatchObject({
			message: expect.stringContaining("No finished, wholly wanted standard Sonarr season"),
		});
		expect(mixed.wire()).toEqual(reads([...fullScopeReads, ...inventoryReads]));
		expect(mixed.spend()).toEqual([12, 0]);
		expect(mixed.claimTransitions).toEqual([]);
		expect(mixed.warn).not.toHaveBeenCalled();

		const overlap = await makeScopedSonarr({
			overlapQueue: () => overlapQueueResponse([queueEpisode(91, 1, 1, 47)]),
		});
		expect(await overlap.run()).toMatchObject({
			message: "Sonarr already has conflicting queue or import work for this season.",
		});
		expect(overlap.wire()).toEqual(reads([...fullPreflightReads, queuePath, queuePath]));
		expect(overlap.spend()).toEqual([20, 1]);
		expect(overlap.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "PROVEN_NOT_OFFERED"]);
		expect(overlap.warn).not.toHaveBeenCalled();

		const selected = await makeScopedSonarr();
		expect(await selected.run()).toMatchObject({
			message: expect.stringContaining(acknowledgedOffer),
		});
		expect(selected.wire()).toEqual([
			...reads([...fullPreflightReads, queuePath, queuePath]),
			`POST ${commandPath}`,
		]);
		expect(selected.spend()).toEqual([20, 1]);
		expect(selected.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED", "ACKNOWLEDGED"]);
		expect(selected.warn).not.toHaveBeenCalled();
	});

	it("keeps an uncertain provider command held", async () => {
		const f = await makeScopedSonarr({
			command: () => Promise.reject(new Error("private-lost-reply")),
		});
		expect(await f.run()).toMatchObject({
			status: "error",
			apiCallsMade: 21,
			commandOutcomeUnknown: true,
		});
		expect(f.wire()).toEqual([
			...reads([...fullPreflightReads, queuePath, queuePath]),
			`POST ${commandPath}`,
		]);
		expect(f.spend()).toEqual([20, 1]);
		expect(f.claimTransitions).toEqual(["PREPARED", "DISPATCH_MARKED"]);
		expect(f.warn).not.toHaveBeenCalled();
	});
});

// Exercise command admission only inside the isolated test.
vi.mock("../../backup/restore-runtime-admission.js", () => ({
	assertRestoreRuntimeOperation: vi.fn().mockResolvedValue(undefined),
	assertRestoreRuntimeTicket: vi.fn(),
	requireRestoreRuntimeDestination: vi.fn().mockResolvedValue("fixture-installation"),
}));

// Exercise the existing execution behavior with the release pause lifted.
vi.mock("../command-pause.js", () => ({ getHuntingSearchPauseReason: () => null }));
