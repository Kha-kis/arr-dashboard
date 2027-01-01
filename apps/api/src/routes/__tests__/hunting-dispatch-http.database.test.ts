import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ArrClientFactory } from "../../lib/arr/client-factory.js";
import { Encryptor } from "../../lib/auth/encryption.js";
import { openRestoreRuntime } from "../../lib/backup/restore-runtime-admission.js";
import { createRuntimePrismaClient } from "../../lib/backup/restore-runtime-client.js";
import { synchronizeRuntimeSchema } from "../../lib/backup/runtime-schema-startup.js";
import * as huntingPause from "../../lib/hunting/command-pause.js";
import {
	MIN_INSTANCE_COOLDOWN_MINS,
	MIN_MANUAL_HUNT_COOLDOWN_MINS,
} from "../../lib/hunting/constants.js";
import { readSonarrMissingDispatchWitness } from "../../lib/hunting/hunt-sonarr-witness.js";
import { getHuntingScheduler } from "../../lib/hunting/scheduler.js";
import { executeScopedSonarrMissing } from "../../lib/hunting/sonarr-missing-run.js";
import { JOB_ID } from "../../lib/scheduler-registry/job-definitions.js";
import schedulerRegistryPlugin from "../../plugins/scheduler-registry.js";
import { registerHuntingRoutes } from "../hunting.js";
import {
	createInjectAuthenticated,
	registerTestErrorHandler,
	setupAuthInjection,
} from "./test-helpers.js";

type Event = {
	instance: string;
	method: string;
	path: string;
	query: Record<string, string>;
	body: unknown;
	responseBody?: unknown;
	queueQuery?: [string, string][];
};
type SonarrScenario = Readonly<{
	parent: Record<string, unknown>;
	episodes: readonly Record<string, unknown>[];
	wanted: readonly Record<string, unknown>[];
	activeQueueCount: number;
	overlapQueueRows: readonly Record<string, unknown>[];
	dropCommandResponse?: boolean;
	onRequest?: (event: Event) => Promise<void>;
}>;
function orderedQuery(query: URLSearchParams) {
	return [...query].sort(
		([leftKey, leftValue], [rightKey, rightValue]) =>
			leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue),
	);
}

const activeQueueQuery = orderedQuery(
	new URLSearchParams(
		"page=1&pageSize=1&status=queued&status=downloading&status=paused&status=delay",
	),
);
const overlapQueueQuery = orderedQuery(
	new URLSearchParams("page=1&pageSize=512&includeUnknownSeriesItems=true&includeEpisode=true"),
);

function expectQueueExchange(
	wire: Event[],
	activeRows: readonly Record<string, unknown>[],
	overlapRows: readonly Record<string, unknown>[],
) {
	expect(
		wire
			.filter((event) => event.path === "/api/v3/queue")
			.map((event) => ({
				instance: event.instance,
				method: event.method,
				query: event.queueQuery,
				response: event.responseBody,
			})),
	).toEqual([
		{
			instance: "sonarr",
			method: "GET",
			query: activeQueueQuery,
			response: { page: 1, pageSize: 1, totalRecords: activeRows.length, records: activeRows },
		},
		{
			instance: "sonarr",
			method: "GET",
			query: overlapQueueQuery,
			response: { page: 1, pageSize: 512, totalRecords: overlapRows.length, records: overlapRows },
		},
	]);
}

const branches = [
	{
		service: "SONARR",
		id: "sonarr",
		version: "v3",
		parentPath: "series",
		parent: {
			id: 12,
			title: "Synthetic series",
			monitored: true,
			tags: [],
			qualityProfileId: 1,
			status: "ended",
			seriesType: "standard",
			seasons: [
				{
					seasonNumber: 1,
					monitored: true,
					statistics: {
						episodeCount: 3,
						totalEpisodeCount: 3,
						monitoredEpisodeCount: 3,
						episodeFileCount: 0,
					},
				},
			],
			year: 2020,
			statistics: { episodeFileCount: 0 },
		},
		wanted: {
			id: 13,
			seriesId: 12,
			title: "Synthetic episode",
			seasonNumber: 1,
			episodeNumber: 1,
			monitored: true,
			hasFile: false,
			airDateUtc: "2020-01-01T00:00:00Z",
		},
		command: { name: "SeasonSearch", seriesId: 12, seasonNumber: 1 },
	},
	{
		service: "RADARR",
		id: "radarr",
		version: "v3",
		parentPath: "movie",
		parent: {
			id: 12,
			title: "Synthetic movie",
			year: 2020,
			monitored: true,
			hasFile: false,
			tags: [],
			qualityProfileId: 1,
			status: "released",
			digitalRelease: "2020-01-01T00:00:00Z",
		},
		wanted: {
			id: 12,
			title: "Synthetic movie",
			year: 2020,
			monitored: true,
			hasFile: false,
			tags: [],
			qualityProfileId: 1,
			status: "released",
			digitalRelease: "2020-01-01T00:00:00Z",
		},
		command: { name: "MoviesSearch", movieIds: [12] },
		mediaType: "movie",
		mediaId: 12,
	},
	{
		service: "LIDARR",
		id: "lidarr",
		version: "v1",
		parentPath: "artist",
		parent: {
			id: 12,
			artistName: "Synthetic artist",
			monitored: true,
			tags: [],
			qualityProfileId: 1,
			status: "continuing",
		},
		wanted: {
			id: 13,
			artistId: 12,
			title: "Synthetic album",
			monitored: true,
			releaseDate: "2020-01-01T00:00:00Z",
			statistics: { trackFileCount: 0 },
		},
		command: { name: "AlbumSearch", albumIds: [13] },
		mediaType: "album",
		mediaId: 13,
	},
	{
		service: "READARR",
		id: "readarr",
		version: "v1",
		parentPath: "author",
		parent: {
			id: 12,
			authorName: "Synthetic author",
			monitored: true,
			tags: [],
			qualityProfileId: 1,
			status: "continuing",
		},
		wanted: {
			id: 13,
			authorId: 12,
			title: "Synthetic book",
			monitored: true,
			releaseDate: "2020-01-01T00:00:00Z",
			statistics: { bookFileCount: 0 },
		},
		command: { name: "BookSearch", bookIds: [13] },
		mediaType: "book",
		mediaId: 13,
	},
] as const;

// Real singleton scheduler/executor/SQL/encryption/factory/installed SDK and HTTP.
// Synthetic provider replies use loopback HTTP. Clock changes are limited to
// independent cooldown and due-schedule controls.
describe("Hunting native installed-SDK dispatch", () => {
	const app = Fastify({ logger: false }),
		encryptor = new Encryptor("48".repeat(32)),
		scheduler = getHuntingScheduler();
	let runtime: Awaited<ReturnType<typeof openRestoreRuntime>>,
		native: ReturnType<typeof createRuntimePrismaClient>;
	let directory: string, database: string, baseUrl: string;
	const run = <T>(fn: () => Promise<T>) => runtime.runOperation(fn);
	const request = (method: string, url: string, body?: unknown) =>
		run(() => createInjectAuthenticated(app)(method, url, { body }));
	const events: Event[] = [],
		errors: string[] = [],
		tasks = new Set<Promise<void>>(),
		observations: unknown[] = [];
	let sonarrScenario: SonarrScenario | null = null;
	const server = createServer((req, res) => {
		const task = (async () => {
			const url = new URL(req.url!, "http://synthetic.invalid"),
				match = /^\/(sonarr|radarr|lidarr|readarr|refused)\/api\/(v1|v3|v5)\/(.+)$/.exec(
					url.pathname,
				);
			assert(match, `Unexpected path ${url.pathname}`);
			assert.equal(
				req.headers["x-api-key"],
				match[1] === "refused" ? "synthetic-refused-key" : "synthetic-hunt-key",
			);
			let raw = "";
			for await (const chunk of req) {
				raw += String(chunk);
				assert(raw.length < 8192);
			}
			const event: Event = {
				instance: match[1]!,
				method: req.method!,
				path: `/api/${match[2]}/${match[3]}`,
				query: Object.fromEntries(url.searchParams),
				body: raw ? JSON.parse(raw) : null,
			};
			events.push(event);
			await sonarrScenario?.onRequest?.(event);
			const branch = branches.find((b) => b.id === event.instance) ?? branches[1];
			assert(match[2] === branch.version || (event.instance === "sonarr" && match[2] === "v5"));
			const send = (body: unknown, status = 200) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if (event.instance === "sonarr" && event.method === "GET") {
				const sonarr = branches[0];
				const episodes = [13, 14, 15].map((id, i) => ({
					...sonarr.wanted,
					id,
					episodeNumber: i + 1,
				}));
				switch (match[3]) {
					case "system/status":
						send({ appName: "Sonarr", version: "5.0.0.3041" });
						return;
					case `series/${sonarrScenario?.parent.id ?? 12}`:
						send(sonarrScenario?.parent ?? sonarr.parent);
						return;
					case "episode":
						assert.equal(event.query.seriesId, String(sonarrScenario?.parent.id ?? 12));
						send(sonarrScenario?.episodes ?? episodes);
						return;
					case "wanted/missing":
						{
							const records = sonarrScenario?.wanted ?? episodes;
							send({
								page: Number(event.query.page ?? 1),
								pageSize: Number(event.query.pageSize),
								totalRecords: sonarrScenario ? records.length : 3,
								records,
							});
						}
						return;
					case "queue":
						{
							assert.equal(event.path, "/api/v3/queue");
							const queueQuery = orderedQuery(url.searchParams);
							event.queueQuery = queueQuery;
							const overlap = isDeepStrictEqual(queueQuery, overlapQueueQuery);
							if (!overlap) assert.deepEqual(queueQuery, activeQueueQuery);
							const records = overlap
								? (sonarrScenario?.overlapQueueRows ?? [])
								: sonarrScenario?.activeQueueCount
									? [{ id: 81, episode: null }]
									: [];
							const body = {
								page: 1,
								pageSize: Number(event.query.pageSize),
								totalRecords: overlap ? records.length : (sonarrScenario?.activeQueueCount ?? 0),
								records,
							};
							event.responseBody = body;
							send(body);
						}
						return;
				}
			}
			if ((event.instance === "radarr" || event.instance === "refused") && event.method === "GET") {
				const movie = {
					...branches[1].wanted,
					tmdbId: 1012,
					minimumAvailability: "released",
					isAvailable: true,
					movieFileId: 0,
					releaseDate: "2020-01-01T00:00:00Z",
				};
				switch (match[3]) {
					case "system/status":
						if (event.instance === "refused")
							send({ message: "Synthetic status read refused" }, 422);
						else send({ appName: "Radarr", version: "6.4.4.10685" });
						return;
					case "movie/12":
						send(movie);
						return;
					case "wanted/missing":
						assert.deepEqual(event.query, {
							page: "1",
							pageSize: "500",
							sortKey: "movieMetadata.sortTitle",
							sortDirection: "ascending",
							monitored: "true",
						});
						send({ page: 1, pageSize: 500, totalRecords: 1, records: [movie] });
						return;
					case "queue": {
						const query = orderedQuery(url.searchParams);
						if (!isDeepStrictEqual(query, activeQueueQuery))
							assert.deepEqual(
								query,
								orderedQuery(
									new URLSearchParams(
										"page=1&pageSize=512&includeUnknownMovieItems=true&includeMovie=true",
									),
								),
							);
						send({ page: 1, pageSize: Number(event.query.pageSize), totalRecords: 0, records: [] });
						return;
					}
					default:
						throw new Error("Unexpected guarded movie read");
				}
			}
			if (event.method === "GET" && match[3] === "queue") {
				send({ page: 1, pageSize: 1, totalRecords: 0, records: [] });
				return;
			}
			if (event.method === "GET" && match[3] === branch.parentPath) {
				send([branch.parent]);
				return;
			}
			if (event.method === "GET" && match[3] === "wanted/missing") {
				send({ page: 1, pageSize: 1000, totalRecords: 1, records: [branch.wanted] });
				return;
			}
			if (event.method === "GET" && match[3] === "history") {
				send({ page: 1, pageSize: 100, totalRecords: 0, records: [] });
				return;
			}
			if (event.method === "POST" && match[3] === "command") {
				if (event.instance === "sonarr" && sonarrScenario?.dropCommandResponse) {
					res.destroy();
					return;
				}
				send(
					{
						id: 51,
						name: branch.command.name,
						status: "queued",
						queued: new Date().toISOString(),
						body: event.body,
					},
					201,
				);
				return;
			}
			throw new Error(`Unexpected request ${event.method} ${event.path}`);
		})().catch((error: unknown) => {
			errors.push(String(error));
			res.destroy();
		});
		tasks.add(task);
		void task.finally(() => tasks.delete(task));
	});
	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "hunting-sdk-"));
		database = join(directory, "fixture.db");
		new Database(database).close();
		await synchronizeRuntimeSchema(`file:${database}`);
		runtime = await openRestoreRuntime({ databaseUrl: `file:${database}` });
		await runtime.bindDestination("synthetic-hunting-sdk");
		await runtime.activate();
		native = createRuntimePrismaClient(runtime);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert(address && typeof address !== "string");
		baseUrl = `http://127.0.0.1:${address.port}`;
		app.decorate("prisma", native.prisma);
		app.decorate("restoreRuntime", runtime);
		app.decorate("encryptor", encryptor);
		app.decorate("arrClientFactory", new ArrClientFactory(encryptor));
		app.decorate("huntingSchedulerEnabled", true);
		setupAuthInjection(app, { id: "owner" });
		registerTestErrorHandler(app);
		await app.register(schedulerRegistryPlugin);
		await app.register(registerHuntingRoutes, { prefix: "/api" });
		await app.ready();
		await run(async () => {
			await native.prisma.user.create({ data: { id: "owner", username: "synthetic-owner" } });
			for (const branch of [...branches, { ...branches[1], id: "refused" }]) {
				const key = encryptor.encrypt(
					branch.id === "refused" ? "synthetic-refused-key" : "synthetic-hunt-key",
				);
				await native.prisma.serviceInstance.create({
					data: {
						id: branch.id,
						userId: "owner",
						service: branch.service,
						label: `Synthetic ${branch.id}`,
						baseUrl: `${baseUrl}/${branch.id}`,
						encryptedApiKey: key.value,
						encryptionIv: key.iv,
					},
				});
				await native.prisma.huntConfig.create({
					data: {
						instanceId: branch.id,
						missingBatchSize: 1,
						queueThreshold: 25,
						monitoredOnly: true,
					},
				});
			}
		});
		await run(async () => {
			// Bound active slots keep this wire test independent of quiet enrollment.
			for (const [index, id] of ["sonarr", "radarr", "refused"].entries()) {
				const witness = await readSonarrMissingDispatchWitness(
					native.prisma,
					"owner",
					id,
					id === "sonarr" ? undefined : { provider: "RADARR", mode: "missing" },
				);
				assert(witness);
				await native.prisma.huntDispatchControl.create({
					data: {
						id: index + 1,
						protocolVersion: 4,
						incarnation: "synthetic-hunting-sdk",
						state: "ACTIVE",
						authorityEpoch: 1n,
						boundInstanceId: id,
						boundConnectionWitness: witness.connectionWitness,
						budgetResetAtMs: BigInt(Date.now()) + 30n * 60_000n,
					},
				});
			}
			await scheduler.initialize(app);
		});
		scheduler.setTrackTick((work) => app.schedulerRegistry.track(JOB_ID.hunting, work));
	});
	afterEach(() => {
		expect(errors).toEqual([]);
		vi.restoreAllMocks();
		sonarrScenario = null;
	});
	afterAll(async () => {
		await scheduler.shutdown();
		await app.close();
		server.closeAllConnections();
		await Promise.all([...tasks]);
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		expect(server.listening).toBe(false);
		expect(tasks.size).toBe(0);
		await native?.close();
		await runtime?.close();
		const checks = [];
		for (const file of [
			database,
			`${database}.arr-restore-runtime/owner.sqlite3`,
			`${database}.arr-restore-runtime/operations.sqlite3`,
		]) {
			if (!existsSync(file)) continue;
			const db = new Database(file, { readonly: true, fileMustExist: true });
			try {
				const quick = db.pragma("quick_check"),
					foreign = db.pragma("foreign_key_check");
				expect(quick).toEqual([{ quick_check: "ok" }]);
				expect(foreign).toEqual([]);
				checks.push({ file, quick, foreign });
			} finally {
				db.close();
				expect(db.open).toBe(false);
			}
		}
		if (process.env.ARR_AUTOMATION_EVIDENCE_DIR)
			await writeFile(
				join(process.env.ARR_AUTOMATION_EVIDENCE_DIR, "hunting-dispatch-closure.json"),
				JSON.stringify({
					schedulerStopped: !scheduler.isRunning(),
					serverClosed: true,
					pendingHttpTasks: tasks.size,
					errors,
					observations,
					checks,
				}),
			);
		await rm(directory, { recursive: true, force: true });
	});
	it.each(branches)(
		"dispatches $service through the actual scheduler and installed SDK and records terminal state",
		// Each real hunt waits ten seconds before observing provider grab history.
		{ timeout: 30_000 },
		async (branch) => {
			if (branch.service !== "SONARR" && branch.service !== "RADARR") {
				// These legacy provider-path controls intentionally exercise behavior
				// behind the release pause. Sonarr and Radarr use real policy.
				vi.spyOn(huntingPause, "getHuntingSearchPauseReason").mockReturnValue(null);
			}
			const start = events.length,
				started = Date.now();
			const trigger = await request("POST", `/api/hunting/trigger/${branch.id}`, {
				type: "missing",
			});
			expect(trigger.statusCode).toBe(200);
			expect(trigger.json()).toMatchObject({ queued: true });
			const duplicate = await request("POST", `/api/hunting/trigger/${branch.id}`, {
				type: "missing",
			});
			expect(duplicate.statusCode).toBe(429);
			expect(duplicate.json()).toMatchObject({ queued: false });
			await expect
				.poll(
					async () =>
						(
							await run(() =>
								native.prisma.huntLog.findFirst({
									where: { instanceId: branch.id },
									orderBy: { startedAt: "desc" },
								}),
							)
						)?.status,
					{ timeout: 20000 },
				)
				.toBe("partial");
			await expect
				.poll(
					async () =>
						(
							await run(() =>
								native.prisma.huntConfig.findUnique({ where: { instanceId: branch.id } }),
							)
						)?.lastMissingHunt,
					{ timeout: 3000 },
				)
				.not.toBeNull();
			const wire = events.slice(start);
			expect(wire.every((e) => e.instance === branch.id)).toBe(true);
			expect(wire.filter((e) => e.method === "POST")).toEqual([
				{
					instance: branch.id,
					method: "POST",
					path: `/api/${branch.version}/command`,
					query: {},
					body: branch.command,
				},
			]);
			if (branch.service === "SONARR") {
				const reads = wire.filter((e) => e.method === "GET").length;
				expect(wire.filter((e) => e.path === "/api/v5/episode")).toHaveLength(4);
				expect(wire.filter((e) => e.path === "/api/v3/queue")).toHaveLength(2);
				const control = await run(() =>
					native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } }),
				);
				expect(control.reservedReads).toBe(reads);
				expect(control.reservedOffers).toBe(1);
				const claims = await run(() => native.prisma.huntDispatchClaim.findMany());
				expect(claims).toMatchObject([
					{
						target: "SEASON",
						seriesId: 12,
						seasonNumber: 1,
						episodeId: -1,
						phase: "ACKNOWLEDGED",
						providerCommandId: 51,
					},
				]);
				const logs = (await request("GET", "/api/hunting/logs?instanceId=sonarr")).json();
				expect(logs.logs).toMatchObject([{ itemsSearched: 0, itemsGrabbed: 0, status: "partial" }]);
				expect(logs.logs[0].message).toContain("3 verified episodes");
				expect(
					await run(() =>
						native.prisma.huntSearchHistory.count({
							where: { config: { instanceId: "sonarr" } },
						}),
					),
				).toBe(0);
				const status = (await request("GET", "/api/hunting/status")).json();
				expect(status.instances).toContainEqual(
					expect.objectContaining({
						instanceId: "sonarr",
						apiCallsThisHour: reads + 1,
					}),
				);
				observations.push({ service: branch.service, elapsedMs: Date.now() - started, wire });
				return;
			}
			if (branch.service === "RADARR") {
				expect(wire.map((e) => e.path)).toEqual([
					...Array(3)
						.fill(["/api/v3/system/status", "/api/v3/wanted/missing", "/api/v3/movie/12"])
						.flat(),
					"/api/v3/queue",
					"/api/v3/queue",
					"/api/v3/command",
				]);
				const control = await run(() =>
					native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 2 } }),
				);
				expect(control).toMatchObject({
					boundInstanceId: "radarr",
					reservedReads: 11,
					reservedOffers: 1,
				});
				expect(await run(() => native.prisma.huntMovieDispatchClaim.findMany())).toMatchObject([
					{
						instanceId: "radarr",
						mode: "MISSING",
						phase: "ACKNOWLEDGED",
						movieId: 12,
						tmdbId: 1012,
						movieFileId: 0,
						providerCommandId: 51,
					},
				]);
				const logs = (await request("GET", "/api/hunting/logs?instanceId=radarr")).json();
				expect(logs.logs).toMatchObject([
					{
						status: "partial",
						itemsSearched: 0,
						itemsGrabbed: 0,
						message: expect.stringContaining("acknowledged"),
					},
				]);
				expect(
					await run(() =>
						native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "radarr" } } }),
					),
				).toBe(0);
				observations.push({ service: branch.service, elapsedMs: Date.now() - started, wire });
				return;
			}
			expect(wire.some((e) => e.path === `/api/${branch.version}/wanted/missing`)).toBe(true);
			expect(wire.some((e) => e.path === `/api/${branch.version}/history`)).toBe(true);
			const logs = await request("GET", `/api/hunting/logs?instanceId=${branch.id}`);
			expect(logs.json()).toMatchObject({
				totalCount: 1,
				logs: [
					{
						instanceId: branch.id,
						huntType: "missing",
						status: "partial",
						itemsSearched: 0,
						itemsGrabbed: 0,
					},
				],
			});
			const config = (await request("GET", "/api/hunting/configs"))
				.json()
				.configs.find((c: { instanceId: string }) => c.instanceId === branch.id);
			expect(config.apiCallsThisHour).toBeGreaterThanOrEqual(4);
			expect(config.lastMissingHunt).not.toBeNull();
			// Keep legacy suppression evidence distinct from verified search or grab activity.
			expect(
				await run(() =>
					native.prisma.huntSearchHistory.findMany({
						where: { config: { instanceId: branch.id } },
					}),
				),
			).toMatchObject([
				{
					mediaType: branch.mediaType,
					mediaId: branch.mediaId,
					huntType: "missing",
					searchCount: 1,
				},
			]);
			observations.push({ service: branch.service, elapsedMs: Date.now() - started, wire });
		},
	);
	it("offers one complete S2 while the same series has only a distinct S1 queue row", async () => {
		const makeEpisode = (
			id: number,
			seasonNumber: number,
			episodeNumber: number,
			hasFile: boolean,
		) => ({
			id,
			seriesId: 12,
			title: `Synthetic S${seasonNumber}E${episodeNumber}`,
			seasonNumber,
			episodeNumber,
			monitored: true,
			hasFile,
			airDateUtc: "2020-01-01T00:00:00Z",
		});
		sonarrScenario = {
			parent: {
				...branches[0].parent,
				id: 12,
				status: "ended",
				seasons: [
					{
						seasonNumber: 1,
						monitored: true,
						statistics: {
							episodeCount: 1,
							totalEpisodeCount: 1,
							monitoredEpisodeCount: 1,
							episodeFileCount: 1,
						},
					},
					{
						seasonNumber: 2,
						monitored: true,
						statistics: {
							episodeCount: 2,
							totalEpisodeCount: 2,
							monitoredEpisodeCount: 2,
							episodeFileCount: 0,
						},
					},
				],
			},
			episodes: [
				makeEpisode(13, 1, 1, true),
				makeEpisode(21, 2, 1, false),
				makeEpisode(22, 2, 2, false),
			],
			wanted: [makeEpisode(21, 2, 1, false), makeEpisode(22, 2, 2, false)],
			activeQueueCount: 1,
			overlapQueueRows: [
				{
					id: 81,
					seriesId: 12,
					episodeId: 13,
					seasonNumber: 1,
					status: "downloading",
					downloadId: "synthetic-s1-download",
					episode: { id: 13, seriesId: 12, seasonNumber: 1 },
				},
			],
		};
		await run(() =>
			native.prisma.huntConfig.update({
				where: { instanceId: "sonarr" },
				data: { hourlyApiCap: 100 },
			}),
		);
		await run(async () => {
			const control = await native.prisma.huntDispatchControl.update({
				where: { id: 1 },
				data: { reservedReads: 0, reservedOffers: 0 },
			});
			const scope = {
				provider: "SONARR",
				target: "SEASON",
				seriesId: 12,
				seasonNumber: 1,
			} as const;
			if (await native.prisma.huntDispatchClaim.findFirst({ where: scope })) return;
			// A focused run does not execute the earlier case that acknowledges S1.
			const witness = await readSonarrMissingDispatchWitness(native.prisma, "owner", "sonarr");
			assert(witness);
			const now = BigInt(Date.now());
			await native.prisma.huntDispatchClaim.create({
				data: {
					...scope,
					operationId: "synthetic-acknowledged-s1",
					incarnation: control.incarnation,
					authorityEpoch: control.authorityEpoch,
					ownerId: "owner",
					instanceId: "sonarr",
					connectionWitness: witness.connectionWitness,
					policyWitness: witness.policyWitness,
					episodeId: -1,
					phase: "ACKNOWLEDGED",
					reservedAtMs: now,
					markedAtMs: now,
					acknowledgedAtMs: now,
					providerCommandId: 50,
					providerStatus: "queued",
				},
			});
		});
		const start = events.length;
		const previousLogs = await run(() =>
			native.prisma.huntLog.findMany({ where: { instanceId: "sonarr" }, select: { id: true } }),
		);
		const currentLog = () =>
			run(() =>
				native.prisma.huntLog.findFirst({
					where: { instanceId: "sonarr", id: { notIn: previousLogs.map(({ id }) => id) } },
					orderBy: { startedAt: "desc" },
				}),
			);
		const wire: Event[] = [];
		const resumedAt = new Date(Date.now() + 6 * 60_000);
		vi.useFakeTimers({ now: resumedAt, toFake: ["Date"] });
		try {
			const trigger = await request("POST", "/api/hunting/trigger/sonarr", { type: "missing" });
			expect(trigger.statusCode).toBe(200);
			await expect
				.poll(async () => (await currentLog())?.status, { timeout: 20_000 })
				.toBe("partial");
			const completedAt = (await currentLog())?.completedAt;
			assert(completedAt);
			await expect
				.poll(
					async () =>
						(
							await run(() =>
								native.prisma.huntConfig.findUniqueOrThrow({
									where: { instanceId: "sonarr" },
								}),
							)
						).lastMissingHunt?.getTime() ?? 0,
				)
				.toBeGreaterThanOrEqual(Math.max(resumedAt.getTime(), completedAt.getTime()));
		} finally {
			vi.useRealTimers();
			wire.push(...events.slice(start));
			observations.push({ case: "s2-with-distinct-s1-queue", wire });
		}
		expectQueueExchange(
			wire,
			[{ id: 81, episode: null }],
			[
				expect.objectContaining({
					id: 81,
					seriesId: 12,
					seasonNumber: 1,
					episodeId: 13,
					episode: { id: 13, seriesId: 12, seasonNumber: 1 },
				}),
			],
		);
		expect(
			wire.filter((event) => event.method === "POST").map(({ path, body }) => ({ path, body })),
		).toEqual([
			{ path: "/api/v3/command", body: { name: "SeasonSearch", seriesId: 12, seasonNumber: 2 } },
		]);
		const claims = await run(() =>
			native.prisma.huntDispatchClaim.findMany({
				where: { seriesId: 12 },
				select: { target: true, seasonNumber: true, phase: true, providerCommandId: true },
			}),
		);
		observations.push({ case: "s2-with-distinct-s1-settlement", claims });
		expect(claims).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ target: "SEASON", seasonNumber: 1, phase: "ACKNOWLEDGED" }),
				expect.objectContaining({
					target: "SEASON",
					seasonNumber: 2,
					phase: "ACKNOWLEDGED",
					providerCommandId: 51,
				}),
			]),
		);
		expect(claims.filter((claim) => claim.seasonNumber === 2)).toHaveLength(1);
	});

	it("withholds a separate S2 attempt when its completed import is still in the queue", async () => {
		const seriesId = 42;
		const episode = {
			id: 422,
			seriesId,
			title: "Synthetic completed-import S2E1",
			seasonNumber: 2,
			episodeNumber: 1,
			monitored: true,
			hasFile: false,
			airDateUtc: "2020-01-01T00:00:00Z",
		};
		sonarrScenario = {
			parent: {
				...branches[0].parent,
				id: seriesId,
				status: "ended",
				seasons: [
					{
						seasonNumber: 2,
						monitored: true,
						statistics: {
							episodeCount: 1,
							totalEpisodeCount: 1,
							monitoredEpisodeCount: 1,
							episodeFileCount: 0,
						},
					},
				],
			},
			episodes: [episode],
			wanted: [episode],
			activeQueueCount: 0,
			overlapQueueRows: [
				{
					id: 92,
					seriesId,
					episodeId: episode.id,
					seasonNumber: 2,
					downloadId: "synthetic-completed-import",
					status: "completed",
					trackedDownloadState: "importPending",
					episode: { id: episode.id, seriesId, seasonNumber: 2 },
				},
			],
		};
		const start = events.length;
		const result = await run(() =>
			executeScopedSonarrMissing(app, { id: "sonarr", userId: "owner" }, "manual"),
		);
		const wire = events.slice(start);
		const claim = await run(() =>
			native.prisma.huntDispatchClaim.findFirst({
				where: { seriesId, seasonNumber: 2 },
				select: { phase: true, providerCommandId: true },
			}),
		);
		observations.push({
			case: "completed-s2-import-withheld",
			result: result.message,
			wire,
			claim,
		});
		expectQueueExchange(
			wire,
			[],
			[
				expect.objectContaining({
					id: 92,
					seriesId,
					seasonNumber: 2,
					episodeId: episode.id,
					status: "completed",
					trackedDownloadState: "importPending",
					episode: { id: episode.id, seriesId, seasonNumber: 2 },
				}),
			],
		);
		expect(result.message).toContain("conflicting queue or import work");
		expect(wire.filter((event) => event.method === "POST")).toEqual([]);
		expect(claim).toMatchObject({ phase: "PROVEN_NOT_OFFERED", providerCommandId: null });

		// Isolate the independent, destination-local hold from the queue protection.
		sonarrScenario = { ...sonarrScenario, activeQueueCount: 0, overlapQueueRows: [] };
		await run(async () => {
			const retired = await native.prisma.huntDispatchClaim.findFirstOrThrow({
				where: { seriesId, seasonNumber: 2 },
			});
			await native.prisma.huntDispatchClaim.create({
				data: {
					...retired,
					operationId: "synthetic-uncertain-season-1",
					seasonNumber: 1,
					phase: "DISPATCH_MARKED",
				},
			});
		});
		const siblingStart = events.length;
		const siblingResult = await executeScopedSonarrMissing(
			app,
			{ id: "sonarr", userId: "owner" },
			"manual",
		);
		const siblingWire = events.slice(siblingStart);
		expect(siblingResult.message).toContain("prior claims");
		expect(siblingWire.some((event) => event.path === "/api/v3/queue")).toBe(false);
		expect(siblingWire.some((event) => event.method === "POST")).toBe(false);
		expect(
			await run(() =>
				native.prisma.huntDispatchClaim.findUniqueOrThrow({
					where: { operationId: "synthetic-uncertain-season-1" },
				}),
			),
		).toMatchObject({ phase: "DISPATCH_MARKED", seasonNumber: 1 });
		observations.push({
			case: "unsettled-s1-holds-s2",
			result: siblingResult.message,
			wire: siblingWire,
		});
	});

	it("does not offer a second season command after the first HTTP reply is lost", async () => {
		const seriesId = 43;
		const episodes = [431, 432, 433].map((id, index) => ({
			...branches[0].wanted,
			id,
			seriesId,
			episodeNumber: index + 1,
		}));
		sonarrScenario = {
			parent: { ...branches[0].parent, id: seriesId },
			episodes,
			wanted: episodes,
			activeQueueCount: 0,
			overlapQueueRows: [],
			dropCommandResponse: true,
		};
		await run(() =>
			native.prisma.huntConfig.update({
				where: { instanceId: "sonarr" },
				data: { hourlyApiCap: 160 },
			}),
		);
		const start = events.length;
		const instance = { id: "sonarr", userId: "owner" };
		const lost = await executeScopedSonarrMissing(app, instance, "manual");
		expect(lost).toMatchObject({ commandOutcomeUnknown: true, itemsSearched: 0, itemsGrabbed: 0 });
		expect(
			await run(() => native.prisma.huntDispatchClaim.findFirstOrThrow({ where: { seriesId } })),
		).toMatchObject({ phase: "DISPATCH_MARKED", providerCommandId: null });
		const repeat = await executeScopedSonarrMissing(app, instance, "manual");
		expect(repeat.message).toContain("prior claims");
		const wire = events.slice(start);
		expect(wire.filter((event) => event.method === "POST").map((event) => event.body)).toEqual([
			{ name: "SeasonSearch", seriesId, seasonNumber: 1 },
		]);
		expect(
			await run(() =>
				native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "sonarr" } } }),
			),
		).toBe(0);
		observations.push({ case: "lost-season-reply-not-replayed", wire });
	});

	it("refuses a manual Sonarr run at the local cap without charging or dispatching", async () => {
		const start = events.length;
		await run(async () => {
			const config = await native.prisma.huntConfig.findUniqueOrThrow({
				where: { instanceId: "sonarr" },
			});
			await native.prisma.huntDispatchControl.update({
				where: { id: 1 },
				data: { reservedReads: config.hourlyApiCap - 2, reservedOffers: 1 },
			});
		});
		const dispatchControlBefore = await run(() =>
			native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } }),
		);
		const historyBefore = await run(() =>
			native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "sonarr" } } }),
		);
		const result = await request("POST", "/api/hunting/trigger/sonarr", { type: "missing" });
		expect(result.statusCode).toBe(429);
		expect(result.json()).toMatchObject({ queued: false, nextEligibleAt: expect.any(String) });
		expect(events).toHaveLength(start);
		expect(
			await run(() => native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } })),
		).toEqual(dispatchControlBefore);
		expect(
			await run(() =>
				native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "sonarr" } } }),
			),
		).toBe(historyBefore);
	});

	it("scheduled Sonarr entry refuses the exhausted durable allowance without provider work", async () => {
		const realNow = Date.now();
		vi.useFakeTimers({
			now: new Date(realNow + 2 * 60 * 60 * 1000),
			toFake: ["Date", "setInterval", "clearInterval"],
		});
		const startedEvents = events.length;
		try {
			const now = Date.now();
			const previousLogs = await run(() =>
				native.prisma.huntLog.findMany({ where: { instanceId: "sonarr" }, select: { id: true } }),
			);
			await run(async () => {
				await native.prisma.huntConfig.update({
					where: { instanceId: "sonarr" },
					data: {
						hourlyApiCap: 100,
						huntMissingEnabled: true,
						huntUpgradesEnabled: false,
						missingIntervalMins: 1,
						lastMissingHunt: new Date(0),
						apiCallsResetAt: new Date(now + 30 * 60 * 1000),
					},
				});
				await native.prisma.huntDispatchControl.update({
					where: { id: 1 },
					data: {
						budgetResetAtMs: BigInt(now + 30 * 60 * 1000),
						reservedReads: 100,
						reservedOffers: 0,
					},
				});
			});
			const dispatchControlBefore = await run(() =>
				native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } }),
			);
			const historyBefore = await run(() =>
				native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "sonarr" } } }),
			);
			scheduler.start(app);
			await vi.advanceTimersByTimeAsync(60_000);
			const readScheduledLog = () =>
				run(() =>
					native.prisma.huntLog.findFirst({
						where: { instanceId: "sonarr", id: { notIn: previousLogs.map(({ id }) => id) } },
						orderBy: { startedAt: "desc" },
					}),
				);
			await expect.poll(async () => (await readScheduledLog())?.status).toBe("skipped");
			await scheduler.shutdown();
			const log = await readScheduledLog();
			expect(log).toMatchObject({ status: "skipped", itemsSearched: 0, itemsFound: 0 });
			expect(log?.message).toContain("remaining shared Hunting allowance");
			expect(events).toHaveLength(startedEvents);
			expect(
				await run(() => native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } })),
			).toEqual(dispatchControlBefore);
			expect(
				await run(() =>
					native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "sonarr" } } }),
				),
			).toBe(historyBefore);
		} finally {
			await scheduler.shutdown();
			vi.useRealTimers();
			await run(() => scheduler.initialize(app));
		}
	});

	it("holds an extra due Sonarr schedule while the allowance is funded for the incumbent", async () => {
		const extraInstanceId = "sonarr-scheduled-extra";
		const realNow = Date.now();
		vi.useFakeTimers({
			now: new Date(realNow + 2 * 60 * 60 * 1000),
			toFake: ["Date", "setInterval", "clearInterval"],
		});
		const startedEvents = events.length;
		let extraCreated = false;
		try {
			const now = Date.now();
			await run(async () => {
				const key = encryptor.encrypt("another-synthetic-hunt-key");
				await native.prisma.serviceInstance.create({
					data: {
						id: extraInstanceId,
						userId: "owner",
						service: "SONARR",
						label: "Extra synthetic Sonarr",
						enabled: true,
						baseUrl: `${baseUrl}/sonarr`,
						encryptedApiKey: key.value,
						encryptionIv: key.iv,
					},
				});
				extraCreated = true;
				await native.prisma.huntConfig.create({
					data: {
						instanceId: extraInstanceId,
						huntMissingEnabled: true,
						huntUpgradesEnabled: false,
						missingIntervalMins: 1,
						lastMissingHunt: new Date(0),
						hourlyApiCap: 100,
						apiCallsResetAt: new Date(now + 30 * 60 * 1000),
					},
				});
				await native.prisma.huntConfig.update({
					where: { instanceId: "sonarr" },
					data: {
						huntMissingEnabled: false,
						huntUpgradesEnabled: false,
						missingIntervalMins: 1,
						lastMissingHunt: new Date(0),
						apiCallsResetAt: new Date(now + 30 * 60 * 1000),
					},
				});
				await native.prisma.huntDispatchControl.update({
					where: { id: 1 },
					data: {
						budgetResetAtMs: BigInt(now + 30 * 60 * 1000),
						reservedReads: 11,
						reservedOffers: 0,
					},
				});
			});
			const priorLogs = await run(() =>
				native.prisma.huntLog.findMany({
					where: { instanceId: { in: ["sonarr", extraInstanceId] } },
					select: { id: true },
				}),
			);
			const dispatchControlBefore = await run(() =>
				native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } }),
			);
			const incumbentConfig = await run(() =>
				native.prisma.huntConfig.findUniqueOrThrow({ where: { instanceId: "sonarr" } }),
			);
			expect(dispatchControlBefore).toMatchObject({
				state: "ACTIVE",
				boundInstanceId: "sonarr",
				reservedReads: 11,
				reservedOffers: 0,
			});
			expect(incumbentConfig.hourlyApiCap - 11).toBeGreaterThan(7);
			const historyBefore = await run(() =>
				native.prisma.huntSearchHistory.count({
					where: { config: { instanceId: { in: ["sonarr", extraInstanceId] } } },
				}),
			);
			scheduler.start(app);
			await vi.advanceTimersByTimeAsync(60_000);
			const newLogs = () =>
				run(() =>
					native.prisma.huntLog.findMany({
						where: {
							instanceId: { in: ["sonarr", extraInstanceId] },
							id: { notIn: priorLogs.map(({ id }) => id) },
						},
					}),
				);
			await expect.poll(async () => (await newLogs()).length).toBe(1);
			await expect.poll(async () => (await newLogs())[0]?.status).toBe("skipped");
			const logs = await newLogs();
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatchObject({
				instanceId: extraInstanceId,
				status: "skipped",
				itemsSearched: 0,
				itemsFound: 0,
				message: "Hunting is bound to a different saved connection.",
			});
			expect(events).toHaveLength(startedEvents);
			expect(
				await run(() => native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } })),
			).toEqual(dispatchControlBefore);
			expect(
				await run(() =>
					native.prisma.huntSearchHistory.count({
						where: { config: { instanceId: { in: ["sonarr", extraInstanceId] } } },
					}),
				),
			).toBe(historyBefore);
		} finally {
			await scheduler.shutdown();
			vi.useRealTimers();
			await run(() => scheduler.initialize(app));
			if (extraCreated) {
				await run(async () => {
					await native.prisma.huntConfig.deleteMany({ where: { instanceId: extraInstanceId } });
					await native.prisma.serviceInstance.deleteMany({ where: { id: extraInstanceId } });
				});
			}
		}
	});
	it.each([
		{ scenario: "same endpoint with a different key", separate: false, mode: "manual" },
		{ scenario: "same endpoint with a different key", separate: false, mode: "scheduled" },
		{ scenario: "a genuinely separate loopback server", separate: true, mode: "manual" },
		{ scenario: "a genuinely separate loopback server", separate: true, mode: "scheduled" },
	])(
		"keeps the established Sonarr binding usable with $scenario during $mode Hunting",
		{ timeout: 30_000 },
		async ({ scenario, separate, mode }) => {
			const secondId = "sonarr-second";
			const secondRequests: string[] = [];
			const secondServer = createServer((req, res) => {
				secondRequests.push(`${req.method} ${req.url}`);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ appName: "Sonarr", version: "5.0.0.3041" }));
			});
			let secondUrl = `${baseUrl}/sonarr`;
			const previous = await run(() =>
				native.prisma.huntLog.findFirst({
					where: { instanceId: "sonarr", completedAt: { not: null } },
					select: { completedAt: true },
					orderBy: { completedAt: "desc" },
				}),
			);
			// These cases share the registered scheduler and durable history. Move
			// past earlier hunts without bypassing their actual cooldown checks.
			const cooldownMs =
				Math.max(MIN_INSTANCE_COOLDOWN_MINS, MIN_MANUAL_HUNT_COOLDOWN_MINS) * 60_000;
			vi.useFakeTimers({
				now: Math.max(Date.now(), (previous?.completedAt?.getTime() ?? 0) + cooldownMs),
				toFake: ["Date", "setInterval", "clearInterval"],
			});
			try {
				if (separate) {
					await new Promise<void>((resolve) => secondServer.listen(0, "127.0.0.1", resolve));
					const address = secondServer.address();
					assert(address && typeof address !== "string");
					secondUrl = `http://127.0.0.1:${address.port}`;
				}
				const baselineReads = 11;
				const resetAt = BigInt(Date.now() + 30 * 60_000);
				await run(async () => {
					await native.prisma.huntDispatchControl.update({
						where: { id: 1 },
						data: {
							budgetResetAtMs: resetAt,
							reservedReads: baselineReads,
							reservedOffers: 0,
						},
					});
					await native.prisma.huntConfig.update({
						where: { instanceId: "sonarr" },
						data: {
							huntMissingEnabled: true,
							huntUpgradesEnabled: false,
							missingIntervalMins: 1,
							lastMissingHunt: new Date(0),
							apiCallsResetAt: new Date(Date.now() + 30 * 60_000),
						},
					});
				});
				const seriesId = (separate ? 920 : 910) + (mode === "scheduled" ? 1 : 0);
				const episodeIds = [1, 2, 3].map((offset) => seriesId * 10 + offset);
				const episodes = episodeIds.map((id, index) => ({
					...branches[0].wanted,
					id,
					seriesId,
					episodeNumber: index + 1,
				}));
				let aliasSaved = false;
				const saveSecondConnection = async () =>
					run(async () => {
						const key = encryptor.encrypt("another-synthetic-hunt-key");
						await native.prisma.serviceInstance.create({
							data: {
								id: secondId,
								userId: "owner",
								service: "SONARR",
								label: "Synthetic second Sonarr",
								enabled: true,
								baseUrl: secondUrl,
								encryptedApiKey: key.value,
								encryptionIv: key.iv,
							},
						});
						await native.prisma.huntConfig.create({ data: { instanceId: secondId } });
					});
				sonarrScenario = {
					parent: {
						...branches[0].parent,
						id: seriesId,
						status: "ended",
						seasons: [
							{
								seasonNumber: 1,
								monitored: true,
								statistics: {
									episodeCount: episodeIds.length,
									totalEpisodeCount: episodeIds.length,
									monitoredEpisodeCount: episodeIds.length,
									episodeFileCount: 0,
								},
							},
						],
					},
					episodes,
					wanted: episodes,
					activeQueueCount: 0,
					overlapQueueRows: [],
					onRequest: async (event) => {
						if (aliasSaved || event.path !== "/api/v5/episode") return;
						await saveSecondConnection();
						aliasSaved = true;
					},
				};

				const priorLogs = await run(() => native.prisma.huntLog.findMany({ select: { id: true } }));
				const initialStatus = (await request("GET", "/api/hunting/status")).json();
				expect(initialStatus.instances).toContainEqual(
					expect.objectContaining({ instanceId: "sonarr", apiCallsThisHour: baselineReads }),
				);
				const start = events.length;
				if (mode === "manual") {
					const trigger = await request("POST", "/api/hunting/trigger/sonarr", { type: "missing" });
					expect(trigger.statusCode, trigger.body).toBe(200);
					expect(trigger.json()).toMatchObject({ queued: true });
				} else {
					scheduler.start(app);
					await vi.advanceTimersByTimeAsync(60_000);
				}
				const currentLog = () =>
					run(() =>
						native.prisma.huntLog.findFirst({
							where: { instanceId: "sonarr", id: { notIn: priorLogs.map(({ id }) => id) } },
							orderBy: { startedAt: "desc" },
						}),
					);
				await expect
					.poll(async () => (await currentLog())?.status, { timeout: 20_000 })
					.toBe("partial");
				expect(aliasSaved).toBe(true);
				expect(await currentLog()).toMatchObject({
					status: "partial",
					itemsSearched: 0,
					itemsFound: 0,
				});

				const wire = events.slice(start);
				expect(wire.every((event) => event.instance === "sonarr")).toBe(true);
				expect(wire.filter((event) => event.method === "POST")).toHaveLength(1);
				expect(wire.find((event) => event.method === "POST")?.body).toEqual({
					name: "SeasonSearch",
					seriesId,
					seasonNumber: 1,
				});
				const afterStatus = (await request("GET", "/api/hunting/status")).json();
				const incumbent = afterStatus.instances.find(
					(item: { instanceId: string }) => item.instanceId === "sonarr",
				);
				expect(incumbent).toMatchObject({
					instanceId: "sonarr",
					apiCallsThisHour: expect.any(Number),
				});
				expect(incumbent.missingHoldReason).toBeUndefined();
				expect(incumbent.apiCallsThisHour).toBeGreaterThan(baselineReads);
				expect(afterStatus.instances).toContainEqual(
					expect.objectContaining({
						instanceId: secondId,
						apiCallsThisHour: null,
						missingHoldReason: expect.any(String),
					}),
				);

				const beforeDenied = events.length;
				const denied = await request("POST", `/api/hunting/trigger/${secondId}`, {
					type: "missing",
				});
				expect(denied.statusCode).toBe(429);
				expect(denied.json()).toMatchObject({ queued: false });
				expect(events).toHaveLength(beforeDenied);
				expect(secondRequests).toEqual([]);
				const control = await run(() =>
					native.prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } }),
				);
				expect(control.reservedOffers).toBe(1);
				expect(Number(control.reservedReads) + control.reservedOffers).toBe(
					incumbent.apiCallsThisHour,
				);
				expect(control.budgetResetAtMs).toBe(resetAt);
				observations.push({
					case: scenario,
					incumbentRemainedBound: true,
					aliasSavedDuringRun: aliasSaved,
					initialReads: baselineReads,
					incumbentReads: incumbent.apiCallsThisHour,
					aliasProviderRequests: secondRequests.length,
					wire,
				});
			} finally {
				await scheduler.shutdown();
				vi.useRealTimers();
				await run(() => scheduler.initialize(app));
				await run(() => native.prisma.serviceInstance.deleteMany({ where: { id: secondId } }));
				if (secondServer.listening) {
					await new Promise<void>((resolve) => secondServer.close(() => resolve()));
				}
			}
		},
	);

	it("records a refused provider read as error with no command or searched history", async () => {
		const start = events.length;
		expect(
			(await request("POST", "/api/hunting/trigger/refused", { type: "missing" })).statusCode,
		).toBe(200);
		await expect
			.poll(
				async () =>
					(await run(() => native.prisma.huntLog.findFirst({ where: { instanceId: "refused" } })))
						?.status,
				{ timeout: 5000 },
			)
			.toBe("error");
		const wire = events.slice(start);
		expect(wire.map((e) => ({ method: e.method, path: e.path }))).toEqual([
			{ method: "GET", path: "/api/v3/system/status" },
		]);
		expect(
			await run(() =>
				native.prisma.huntSearchHistory.count({ where: { config: { instanceId: "refused" } } }),
			),
		).toBe(0);
		expect((await request("GET", "/api/hunting/logs?instanceId=refused")).json()).toMatchObject({
			totalCount: 1,
			logs: [{ status: "error", itemsSearched: 0, itemsGrabbed: 0 }],
		});
		observations.push({ service: "RADARR", refused: true, wire });
	});
});
