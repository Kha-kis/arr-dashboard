import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createInjectAuthenticated,
	setupAuthInjection,
} from "../../../routes/__tests__/test-helpers.js";
import { registerHuntingRoutes } from "../../../routes/hunting.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { ArrClientFactory } from "../../arr/client-factory.js";
import { Encryptor } from "../../auth/encryption.js";
import {
	loadRuntimeSchemaRegistry,
	prepareRuntimeSchemaExecution,
} from "../../backup/runtime-schema-registry.js";
import { passthroughTickWrapper } from "../../scheduler-registry/scheduler-registry.js";
import {
	assertSearchGrabConnectionMutation,
	withSearchGrabConnectionTransaction,
} from "../../search/grab-connection-guard.js";
import { executeHuntWithSdk } from "../hunt-executor.js";
import { writeHuntRestoreHold } from "../hunt-restore-hold.js";
import { markSonarrMissingOffer, reserveSonarrMissingOffer } from "../hunt-sonarr-admission.js";
import { readSonarrMissingDispatchWitness } from "../hunt-sonarr-witness.js";
import { getHuntingScheduler } from "../scheduler.js";
import { getSonarrMissingAvailability } from "../sonarr-missing-run.js";

vi.mock("../../backup/restore-runtime-admission.js", async (original) => ({
	...(await original<typeof import("../../backup/restore-runtime-admission.js")>()),
	assertRestoreRuntimeOperation: vi.fn(),
	assertRestoreRuntimeTicket: vi.fn(),
	requireRestoreRuntimeDestination: async () => "installation",
}));

const hour = 3_600_000;
const scheduler = getHuntingScheduler();
const registry = loadRuntimeSchemaRegistry("sqlite");
const owner = "user-1";
const encryptor = new Encryptor("37".repeat(32));

type Provider = "RADARR" | "SONARR";
type Mode = "missing" | "upgrade";
type Scenario = { service: Provider; mode: Mode; version: string };
const cases: Scenario[] = [
	{ service: "RADARR", mode: "missing", version: "6.4.4.10685" },
	{ service: "RADARR", mode: "upgrade", version: "7.1.2.11103" },
	{ service: "RADARR", mode: "upgrade", version: "7.2.0.11156" },
	{ service: "RADARR", mode: "missing", version: "7.2.1.12345" },
	{ service: "SONARR", mode: "upgrade", version: "4.0.20.3014" },
	{ service: "SONARR", mode: "upgrade", version: "5.0.0.3250" },
	{ service: "SONARR", mode: "upgrade", version: "5.0.0.3333" },
	{ service: "SONARR", mode: "upgrade", version: "5.0.0.3190" },
];
const released = "2022-01-01T00:00:00Z";
const episode = {
	id: 73,
	seriesId: 7,
	seasonNumber: 2,
	episodeNumber: 1,
	airDateUtc: released,
	monitored: true,
	hasFile: true,
	episodeFileId: 207,
};
const episodeFile = { id: 207, seriesId: 7, seasonNumber: 2, qualityCutoffNotMet: true };
const series = {
	id: 7,
	monitored: true,
	tags: [],
	qualityProfileId: 1,
	status: "ended",
	year: 2022,
	seriesType: "standard",
	seasons: [
		{
			seasonNumber: 2,
			monitored: true,
			statistics: { episodeCount: 1, totalEpisodeCount: 1, episodeFileCount: 1 },
		},
	],
};
const movie = {
	id: 13,
	tmdbId: 1013,
	monitored: true,
	isAvailable: true,
	minimumAvailability: "released",
	status: "released",
	year: 2022,
	qualityProfileId: 4,
	tags: [],
	releaseDate: released,
};
const movieFile = { id: 212, qualityCutoffNotMet: true };
const page = (records: unknown[], pageSize = 500) => ({
	page: 1,
	pageSize,
	records,
	totalRecords: records.length,
});

describe("guarded Hunting modes", () => {
	let directory: string;
	let db: ReturnType<typeof createTestPrismaClient>;
	let app: FastifyInstance;
	let request: ReturnType<typeof createInjectAuthenticated>;
	let emptySchema: Database.Database;
	let start = Date.UTC(2027, 0, 1);
	let scenario: Scenario;
	let reads: string[];
	let posts: { id: string; body: unknown }[];
	let observe: (path: string, body: unknown, n: number) => unknown;
	let onRead: (path: string, n: number) => Promise<void>;
	let lost: boolean;
	let movieId: number;
	let tmdbId: number;
	async function save(id = "primary", service = scenario.service, token = id) {
		const key = encryptor.encrypt(token);
		return db.serviceInstance.create({
			data: {
				id,
				userId: owner,
				label: id,
				service,
				enabled: true,
				baseUrl: `https://${id}.invalid`,
				encryptedApiKey: key.value,
				encryptionIv: key.iv,
				huntConfig: {
					create: {
						huntMissingEnabled: scenario.mode === "missing",
						huntUpgradesEnabled: scenario.mode === "upgrade",
						hourlyApiCap: 100,
					},
				},
			},
		});
	}
	async function rawRequest(
		instance: { id: string },
		path: string,
		options: { method: string; body?: unknown; redirect?: string },
	) {
		if (options.redirect !== "error") throw new Error("redirect not refused");
		if (options.method === "POST") {
			posts.push({ id: instance.id, body: options.body });
			if (lost || path !== "/api/v3/command") throw new Error("lost");
			return Response.json(
				observe(
					path,
					{
						id: 456,
						name: (options.body as { name: string }).name,
						body: options.body,
						status: "queued",
					},
					1,
				),
				{ status: 201 },
			);
		}
		if (options.method !== "GET") throw new Error("unexpected verb");
		reads.push(path);
		const n = reads.filter((p) => p === path).length;
		const { service, mode, version } = scenario;
		const radarr = service === "RADARR";
		const api = radarr || version.startsWith("4.") ? "v3" : "v5";
		const kind = mode === "missing" ? "missing" : "cutoff";
		const item = {
			...movie,
			id: movieId,
			tmdbId,
			hasFile: mode === "upgrade",
			movieFileId: mode === "upgrade" ? 212 : 0,
		};
		const wanted =
			"/api/" +
			api +
			"/wanted/" +
			kind +
			"?page=1&pageSize=500&sortKey=" +
			(radarr ? "movieMetadata" : "series") +
			".sortTitle&sortDirection=ascending&monitored=true";
		let body: unknown;
		switch (path) {
			case "/api/v3/system/status":
				body = { appName: radarr ? "Radarr" : "Sonarr", version };
				break;
			case wanted.replace("?page=1&", "?page=2&"):
				body = { ...page([]), page: 2 };
				break;
			case wanted:
				body = page([radarr ? item : episode]);
				break;
			case `/api/v3/movie/${movieId}`:
				body = { ...item, ...(item.hasFile ? { movieFile } : {}) };
				break;
			case `/api/${api}/series/7`:
				body = series;
				break;
			case "/api/v3/episode?seriesId=7&includeEpisodeFile=true":
			case "/api/v5/episode?seriesId=7&includeSubresources=episodeFile":
				body = [{ ...episode, episodeFile }];
				break;
			case "/api/v3/queue?page=1&pageSize=1&status=queued&status=downloading&status=paused&status=delay":
				body = page([], 1);
				break;
			case "/api/v3/queue?page=1&pageSize=512&" +
				(radarr
					? "includeUnknownMovieItems=true&includeMovie=true"
					: "includeUnknownSeriesItems=true&includeEpisode=true"):
				body = page([], 512);
				break;
			default:
				throw new Error(`unexpected path ${path}`);
		}
		await onRead(path, n);
		return Response.json(observe(path, body, n));
	}
	beforeAll(async () => {
		emptySchema = new Database(":memory:");
		await prepareRuntimeSchemaExecution(registry, { provider: "sqlite", tables: [] }).execute(
			async (sql) => {
				emptySchema.exec(sql);
			},
		);
	});
	afterAll(() => {
		emptySchema.close();
	});

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "hunt-modes-"));
		const file = join(directory, "fixture.db");
		await emptySchema.backup(file);
		db = createTestPrismaClient(file);
		await db.user.create({ data: { id: owner, username: "synthetic" } });
		app = Fastify();
		setupAuthInjection(app);
		app.decorate("prisma", db);
		app.decorate("encryptor", encryptor);
		app.decorate("huntingSchedulerEnabled", true);
		app.decorate("restoreRuntime", {
			runIndependentOperation: (fn: () => unknown) => fn(),
		} as unknown as FastifyInstance["restoreRuntime"]);
		app.decorate("arrClientFactory", {
			rawRequest,
		} as unknown as FastifyInstance["arrClientFactory"]);
		await app.register(registerHuntingRoutes, { prefix: "/api" });
		await app.ready();
		request = createInjectAuthenticated(app);
		await scheduler.initialize(app);
		scenario = cases[1]!;
		movieId = 13;
		tmdbId = 1013;
		posts = [];
		reads = [];
		lost = false;
		observe = (_path, body) => body;
		onRead = async () => {};
		start += 72 * hour;
		vi.useFakeTimers({
			now: start,
			toFake: ["Date", "performance", "setInterval", "clearInterval"],
		});
	});

	afterEach(async () => {
		await scheduler.shutdown();
		scheduler.setTrackTick(passthroughTickWrapper);
		vi.useRealTimers();
		await app?.close();
		await db?.$disconnect();
		await rm(directory, { recursive: true, force: true });
	});

	async function runDueTick() {
		let pending: Promise<unknown> | undefined;
		scheduler.setTrackTick((task) => {
			const tick = task();
			pending = tick;
			return tick;
		});
		scheduler.start(app);
		vi.advanceTimersByTime(60_000);
		expect(pending).toBeDefined();
		await pending;
	}

	const trigger = (id = "primary", type = scenario.mode) =>
		request("POST", `/api/hunting/trigger/${id}`, { body: { type } });
	async function enroll(id = "primary") {
		const instance = await save(id);
		expect((await trigger(id)).statusCode).toBe(429);
		vi.advanceTimersByTime(hour + 1);
		return instance;
	}
	async function run(
		id = "primary",
		mode = scenario.mode,
		origin: "manual" | "scheduled" = "manual",
	) {
		const instance = await db.serviceInstance.findUniqueOrThrow({ where: { id } });
		const config = await db.huntConfig.findUniqueOrThrow({ where: { instanceId: id } });
		return executeHuntWithSdk(app, instance, config, mode, origin);
	}
	it.each(cases)(
		"admits one $service $mode $version and settles only its receipt",
		async (input) => {
			scenario = input;
			await enroll();
			const result = await run();
			const isMovie = scenario.service === "RADARR";
			expect(posts).toEqual([
				{
					id: "primary",
					body: isMovie
						? { name: "MoviesSearch", movieIds: [13] }
						: { name: "EpisodeSearch", episodeIds: [73] },
				},
			]);
			expect(result).toMatchObject({
				status: "partial",
				itemsGrabbed: 0,
				itemsSearched: 0,
				apiCallsMade: reads.length + 1,
				message: expect.stringMatching(/acknowledged/),
			});
			const claims = isMovie
				? await db.huntMovieDispatchClaim.findMany()
				: await db.huntDispatchClaim.findMany();
			expect(claims).toMatchObject([
				{
					instanceId: "primary",
					phase: "ACKNOWLEDGED",
					providerCommandId: 456,
					...(isMovie
						? {
								movieId: 13,
								tmdbId: 1013,
								movieFileId: scenario.mode === "upgrade" ? 212 : 0,
								mode: scenario.mode.toUpperCase(),
							}
						: { target: "EPISODE", episodeId: 73 }),
				},
			]);
			expect(await db.huntDispatchControl.findMany()).toMatchObject([
				{ protocolVersion: 4, reservedReads: reads.length, reservedOffers: 1 },
			]);
			expect(await db.huntModeCursor.count()).toBe(1);
			expect(reads.filter((p) => p.includes("/wanted/")).length).toBeGreaterThanOrEqual(2);
			expect(
				reads.filter((p) => p.includes(isMovie ? "/movie/" : "/episode?")).length,
			).toBeGreaterThanOrEqual(2);
			await run();
			expect(posts).toHaveLength(1);
		},
	);

	it.each([cases[0]!, cases[2]!, cases[4]!, cases[5]!])(
		"joins actual manual and scheduled $service $mode accounting on $version",
		async (input) => {
			scenario = input;
			await enroll();
			await db.huntConfig.update({
				where: { instanceId: "primary" },
				data: { apiCallsThisHour: 100, apiCallsResetAt: new Date(1) },
			});
			await runDueTick();
			expect(posts).toHaveLength(1);
			const row = await db.huntConfig.findUniqueOrThrow({ where: { instanceId: "primary" } });
			expect(row.apiCallsThisHour).toBe(100);
			expect(row.apiCallsResetAt).toEqual(new Date(1));
			expect(
				scenario.mode === "upgrade" ? row.lastUpgradeHunt : row.lastMissingHunt,
			).toBeInstanceOf(Date);
			expect(scenario.mode === "upgrade" ? row.lastMissingHunt : row.lastUpgradeHunt).toBeNull();
			expect(await db.huntLog.findMany()).toMatchObject([
				{
					status: "partial",
					huntType: scenario.mode,
					itemsFound: 0,
					itemsSearched: 0,
					message: expect.stringMatching(/acknowledged/),
				},
			]);
			const before = reads.length;
			expect((await run("primary", scenario.mode, "scheduled")).status).toBe("skipped");
			expect(reads).toHaveLength(before);
			expect((await trigger()).statusCode).toBe(429);
			vi.setSystemTime(Date.now() + 10 * 60000);
			expect((await trigger()).statusCode).toBe(200);
			await scheduler.shutdown();
			expect(reads.length).toBeGreaterThan(before);
			expect(posts).toHaveLength(1);
			expect((await db.huntLog.findMany()).length).toBe(2);
		},
	);
	it.each([cases[0]!, cases[1]!, cases[5]!])(
		"refuses unknown $service family for $mode after one charged GET",
		async (input) => {
			scenario = { ...input, version: "8.0.0.99" };
			await enroll();
			await run();
			expect(reads).toEqual(["/api/v3/system/status"]);
			expect(posts).toEqual([]);
		},
	);
	it.each([
		"date",
		"unavailable",
		"wrong movie",
		"file",
		"cutoff",
		"absent cutoff",
		"deleted",
		"changed status",
		"version",
		"wanted drift",
		"duplicate",
		"short",
		"queue overlap",
		"pending",
		"threshold",
		"partial queue",
		"foreign queue",
		"clock",
		"deadline",
		"settings",
		"disabled",
		"not due",
		"retarget",
		"all",
		"filter",
	] as const)("withholds a movie search on %s", async (state) => {
		await enroll();
		if (state === "filter" || state === "all")
			await db.huntConfig.update({
				where: { instanceId: "primary" },
				data: state === "filter" ? { includeTags: "[9]" } : { upgradeSearchAll: true },
			});
		observe = (path, body, n) => {
			if (path.endsWith("/status") && n === 3 && state === "version")
				return { appName: "Radarr", version: "7.1.3.11107" };
			if (path.includes("/movie/") && n === 3) {
				const item = body as object;
				switch (state) {
					case "date":
						return { ...item, releaseDate: null };
					case "unavailable":
						return { ...item, isAvailable: false };
					case "wrong movie":
						return { ...item, tmdbId: 1014 };
					case "file":
						return { ...item, movieFile: { ...movieFile, id: 213 }, movieFileId: 213 };
					case "cutoff":
						return { ...item, movieFile: { ...movieFile, qualityCutoffNotMet: false } };
					case "absent cutoff":
						return { ...item, movieFile: { id: 212 } };
					case "deleted":
						return { ...item, status: "deleted" };
					case "changed status":
						return { ...item, year: 2021 };
				}
			}
			if (path.includes("/wanted/") && n === 3) {
				const row = { ...movie, hasFile: true, movieFileId: 212 };
				if (state === "wanted drift") return page([{ ...row, tmdbId: 1014 }]);
				if (state === "duplicate") return page([row, row]);
				if (state === "short") return { ...page([row]), totalRecords: 2 };
			}
			if (path.includes("pageSize=512")) {
				const pending = {
					id: 234,
					movieId: 13,
					movie: { id: 13, tmdbId: 1013 },
					status: "downloadClientUnavailable",
				};
				if (state === "pending") return page([pending], 512);
				if (state === "queue overlap")
					return page([{ ...pending, status: "downloading", downloadId: "fixture" }], 512);
				if (state === "foreign queue") return page([{ ...pending, movie: { id: 73 } }], 512);
				if (state === "partial queue") return { ...page([], 512), totalRecords: 1 };
				if (state === "threshold")
					return page(
						Array.from({ length: 25 }, (_, i) => ({
							id: 100 + i,
							status: "delay",
							movieId: 200 + i,
							movie: { id: 200 + i },
						})),
						512,
					);
			}
			return body;
		};
		onRead = async (path) => {
			if (!path.includes("pageSize=512")) return;
			if (state === "settings" || state === "not due")
				await db.huntConfig.update({
					where: { instanceId: "primary" },
					data: state === "settings" ? { queueThreshold: 2 } : { lastUpgradeHunt: new Date() },
				});
			if (state === "disabled" || state === "retarget")
				await db.serviceInstance.update({
					where: { id: "primary" },
					data:
						state === "disabled" ? { enabled: false } : { connectionGeneration: { increment: 1 } },
				});
			if (state === "clock") vi.setSystemTime(Date.now() - 1);
			if (state === "deadline") vi.advanceTimersByTime(15001);
		};
		await run("primary", "upgrade", "scheduled");
		expect(posts).toEqual([]);
		if (["filter", "all"].includes(state)) expect(await db.huntMovieDispatchClaim.count()).toBe(0);
		else {
			const claim = await db.huntMovieDispatchClaim.findFirstOrThrow();
			expect(claim.phase).toBe(
				state === "retarget" || state === "disabled" ? "DISPATCH_MARKED" : "PROVEN_NOT_OFFERED",
			);
			expect((await db.huntDispatchControl.findFirstOrThrow()).reservedOffers).toBe(1);
		}
	});
	it.each([cases[1]!, cases[5]!])(
		"holds conflicting $service file ownership on the cutoff page",
		async (input) => {
			scenario = input;
			await enroll();
			observe = (path, body) => {
				if (!path.includes("/wanted/cutoff")) return body;
				const first = (body as { records: object[] }).records[0]!;
				return page([
					first,
					scenario.service === "RADARR"
						? { ...first, id: 14, tmdbId: 1014 }
						: { ...first, id: 74, seriesId: 8 },
				]);
			};
			await run();
			expect(posts).toEqual([]);
			expect((await db.huntDispatchControl.findFirstOrThrow()).reservedOffers).toBe(0);
		},
	);
	it.each([
		"missing evidence",
		"contradictory cutoff",
		"special sharing the file",
		"unknown tags",
		"false cutoff",
		"wrong file",
		"wrong series",
		"unmonitored",
		"changed season",
		"repeated episode",
		"future",
		"changed file",
		"overlap",
		"bad version",
	] as const)("does not upgrade an episode with %s", async (state) => {
		scenario = cases[5]!;
		await enroll();
		observe = (path, body, n) => {
			if (path.endsWith("/series/7") && n > 2) {
				if (state === "unknown tags") return { ...series, tags: null };
				if (state === "special sharing the file")
					return {
						...series,
						seasons: [...series.seasons, { ...series.seasons[0], seasonNumber: 0 }],
					};
			}
			if (path.includes("/episode?") && n > 2) {
				const row = { ...episode, episodeFile };
				switch (state) {
					case "contradictory cutoff":
						return [{ ...row, qualityCutoffNotMet: false }];
					case "special sharing the file":
						return [
							row,
							{ ...row, id: 74, seasonNumber: 0, episodeFile: { ...episodeFile, seasonNumber: 0 } },
						];
					case "missing evidence":
						return [episode];
					case "false cutoff":
						return [{ ...row, episodeFile: { ...episodeFile, qualityCutoffNotMet: false } }];
					case "wrong file":
						return [{ ...row, episodeFile: { ...episodeFile, id: 1 } }];
					case "wrong series":
						return [{ ...row, episodeFile: { ...episodeFile, seriesId: 8 } }];
					case "unmonitored":
						return [{ ...row, monitored: false }];
					case "changed season":
						return [{ ...row, seasonNumber: 3 }];
					case "repeated episode":
						return [row, row];
					case "future":
						return [{ ...row, airDateUtc: "2099-01-01T00:00:00Z" }];
					case "changed file":
						return [{ ...row, episodeFileId: 208, episodeFile: { ...episodeFile, id: 208 } }];
				}
			}
			if (state === "bad version" && n === 3 && path.endsWith("/status"))
				return { appName: "Sonarr", version: "5.0.1.1234" };
			if (state === "overlap" && path.includes("pageSize=512"))
				return page(
					[{ id: 2, status: "delay", episodeId: 73, seriesId: 7, seasonNumber: 2, episode }],
					512,
				);
			return body;
		};
		await run();
		expect(posts).toEqual([]);
		expect(await db.huntDispatchClaim.findMany()).toMatchObject([{ phase: "PROVEN_NOT_OFFERED" }]);
	});
	it.each(["lost", "wrong scope", "wrong command", "wrong status"] as const)(
		"retains %s after SQLite reopen, mode change, retarget and Restore",
		async (state) => {
			const expected = await enroll();
			lost = state === "lost";
			observe = (path, body) => {
				if (!path.endsWith("command")) return body;
				if (state === "wrong scope")
					return { ...(body as object), body: { name: "MoviesSearch", movieIds: [12] } };
				if (state === "wrong command") return { ...(body as object), name: "MovieSearch" };
				return { ...(body as object), status: "maybe" };
			};
			expect(await run()).toMatchObject({ status: "error", commandOutcomeUnknown: true });
			const claim = await db.huntMovieDispatchClaim.findFirstOrThrow();
			expect(claim.phase).toBe("DISPATCH_MARKED");
			await db.$disconnect();
			db = createTestPrismaClient(join(directory, "fixture.db"));
			app.prisma = db;
			lost = false;
			scenario = cases[0]!;
			vi.advanceTimersByTime(48 * hour);
			await run();
			expect(await db.huntModeCursor.count()).toBe(2);
			for (const options of [
				{ changes: { enabled: false } },
				{ changes: { baseUrl: "https://other.invalid" } },
				{ deleting: true },
			]) {
				await expect(
					withSearchGrabConnectionTransaction(db, (tx) =>
						assertSearchGrabConnectionMutation(tx, { userId: owner, expected, ...options }),
					),
				).rejects.toThrow(/unconfirmed Hunting/);
			}
			const snapshot = await db.huntDispatchControl.findMany();
			await expect(
				db.$transaction(async (tx) => {
					await writeHuntRestoreHold(tx, "installation", "rollback");
					throw new Error("rollback");
				}),
			).rejects.toThrow("rollback");
			expect(await db.huntDispatchControl.findMany()).toEqual(snapshot);
			await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "committed"));
			expect((await trigger()).statusCode).toBe(429);
			expect(await db.huntDispatchControl.findMany()).toMatchObject([
				{ state: "HELD", lastRestoreId: "committed" },
			]);
			expect(await db.huntMovieDispatchClaim.findMany()).toEqual([claim]);
			expect(posts).toHaveLength(1);
		},
	);
	it("preserves a lost Upgrade across reopen and refuses overlapping Missing offers", async () => {
		scenario = cases[5]!;
		await enroll();
		lost = true;
		expect(await run()).toMatchObject({ commandOutcomeUnknown: true });
		const claim = await db.huntDispatchClaim.findFirstOrThrow();
		expect(claim.phase).toBe("DISPATCH_MARKED");
		await db.$disconnect();
		db = createTestPrismaClient(join(directory, "fixture.db"));
		app.prisma = db;
		lost = false;
		vi.advanceTimersByTime(48 * hour);
		await run();
		await db.huntConfig.update({
			where: { instanceId: "primary" },
			data: { huntMissingEnabled: true, huntUpgradesEnabled: false },
		});
		const witness = await readSonarrMissingDispatchWitness(db, owner, "primary");
		const slot = await db.huntDispatchControl.findFirstOrThrow();
		if (!witness) throw new Error("Missing authority");
		for (const members of [{ episodeId: 73 }, { episodeIds: [73, 74] }]) {
			await expect(
				reserveSonarrMissingOffer(db, {
					...witness,
					target: { seriesId: 7, seasonNumber: 2, ...members },
					controlId: slot.id,
					protocolVersion: 4,
					instanceId: "primary",
					ownerId: owner,
					origin: "manual",
					incarnation: slot.incarnation,
					authorityEpoch: slot.authorityEpoch,
					operationDeadline: performance.now() + 15000,
				}),
			).rejects.toThrow("Hunting search already held");
		}
		expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
		expect(posts).toHaveLength(1);
	});
	it("charges both modes to one allowance and retains distinct positions", async () => {
		await enroll();
		await db.huntConfig.update({ where: { instanceId: "primary" }, data: { hourlyApiCap: 24 } });
		await run();
		expect(posts).toHaveLength(1);
		scenario = cases[0]!;
		await run();
		expect(posts).toHaveLength(1);
		expect(await db.huntModeCursor.count()).toBe(2);
		const control = await db.huntDispatchControl.findFirstOrThrow();
		expect(control.reservedOffers).toBe(1);
		expect(control.reservedReads).toBe(reads.length);
		expect((await trigger()).statusCode).toBe(429);
		expect((await request("GET", "/api/hunting/status")).json().instances[0]).toMatchObject({
			apiCallsThisHour: control.reservedReads + 1,
			missingHoldReason: expect.any(String),
			upgradeHoldReason: expect.any(String),
		});
	});
	it("persists a single winner across two ordinary contenders", async () => {
		await enroll();
		await Promise.all([run(), run("primary", "upgrade", "scheduled")]);
		expect(posts).toHaveLength(1);
		expect(await db.huntMovieDispatchClaim.count()).toBe(1);
	});
	it.each(["label", "key", "foreign"] as const)(
		"keeps an alias or foreign enrollment held (%s)",
		async (state) => {
			const saved = await save();
			await save("peer", "RADARR", state === "key" ? "primary" : "peer");
			if (state === "label")
				await db.serviceInstance.update({
					where: { id: "peer" },
					data: { baseUrl: `${saved.baseUrl}/` },
				});
			if (state === "foreign") {
				await db.user.create({ data: { id: "other", username: "other" } });
				await db.serviceInstance.update({ where: { id: "peer" }, data: { userId: "other" } });
			}
			await run();
			expect(await db.huntDispatchControl.count()).toBe(0);
			expect(reads).toEqual([]);
			expect(posts).toEqual([]);
		},
	);
	it.each([cases[0]!, cases[2]!, cases[4]!, cases[5]!])(
		"joins the ordinary $service $mode route and exact loopback wire on $version",
		async (input) => {
			scenario = input;
			const verbs: string[] = [];
			const server = createServer(async (req, res) => {
				try {
					if (!req.url || !req.method || req.headers["x-api-key"] !== "primary")
						throw new Error("Wrong saved identity");
					verbs.push(req.method);
					let data = "";
					for await (const part of req) data += part;
					const response = await rawRequest({ id: "primary" }, req.url, {
						method: req.method,
						body: data ? JSON.parse(data) : undefined,
						redirect: "error",
					});
					res.writeHead(response.status, { "content-type": "application/json" });
					res.end(await response.text());
				} catch {
					res.writeHead(500);
					res.end();
				}
			});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			try {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("Missing loopback address");
				await save();
				await db.serviceInstance.update({
					where: { id: "primary" },
					data: { baseUrl: `http://127.0.0.1:${address.port}` },
				});
				app.arrClientFactory = new ArrClientFactory(encryptor);
				expect((await trigger()).statusCode).toBe(429);
				vi.advanceTimersByTime(hour + 1);
				expect((await trigger()).json()).toMatchObject({ queued: true });
				await scheduler.shutdown();
				const radarr = input.service === "RADARR";
				expect(posts).toEqual([
					{
						id: "primary",
						body: radarr
							? { name: "MoviesSearch", movieIds: [13] }
							: { name: "EpisodeSearch", episodeIds: [73] },
					},
				]);
				expect(verbs).toEqual([...Array(radarr ? 11 : 16).fill("GET"), "POST"]);
				const claims = radarr
					? await db.huntMovieDispatchClaim.findMany()
					: await db.huntDispatchClaim.findMany();
				expect(claims).toMatchObject([{ phase: "ACKNOWLEDGED", providerCommandId: 456 }]);
			} finally {
				server.closeAllConnections();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	);
	it("only retires an expired exact movie preparation on connection change and fences its old marker", async () => {
		const expected = await enroll();
		await db.restoreRuntimeControl.create({
			data: {
				id: 1,
				phase: "running",
				runtimeEpoch: "fixture",
				destinationInstallationId: "installation",
			},
		});
		const scope = { provider: "RADARR", mode: "upgrade" } as const;
		const witness = await readSonarrMissingDispatchWitness(db, owner, "primary", scope);
		expect(
			(await getSonarrMissingAvailability(app, { id: "primary", userId: owner }, true, scope)).used,
		).toBe(0);
		const slot = await db.huntDispatchControl.findFirstOrThrow();
		if (!witness || !slot.budgetResetAtMs) throw new Error("Missing authority");
		const pending = await reserveSonarrMissingOffer(db, {
			...witness,
			scope,
			target: { movieId: 13, tmdbId: 1013, movieFileId: 212 },
			controlId: slot.id,
			protocolVersion: 4,
			instanceId: "primary",
			ownerId: owner,
			origin: "manual",
			incarnation: slot.incarnation,
			authorityEpoch: slot.authorityEpoch,
			operationDeadline: performance.now() + 15000,
		});
		const edit = () =>
			withSearchGrabConnectionTransaction(db, (tx) =>
				assertSearchGrabConnectionMutation(tx, { userId: owner, expected, deleting: true }),
			);
		await expect(edit()).rejects.toThrow(/unconfirmed Hunting/);
		vi.setSystemTime(Date.now() + 61000);
		await edit();
		await expect(markSonarrMissingOffer(db, pending, app.restoreRuntime)).rejects.toThrow();
		expect(await db.huntMovieDispatchClaim.findMany()).toMatchObject([
			{ phase: "PROVEN_NOT_OFFERED" },
		]);
		expect((await db.huntDispatchControl.findFirstOrThrow()).reservedOffers).toBe(1);
		expect(posts).toEqual([]);
	});
	it.each(["same movie", "same TMDb", "unrelated", "uncertain"] as const)(
		"keeps separate Radarr budgets and shared peer exclusion for %s",
		async (state) => {
			await save();
			await save("peer");
			for (const name of ["primary", "peer"]) expect((await trigger(name)).statusCode).toBe(429);
			vi.advanceTimersByTime(hour + 1);
			const scope = { provider: "RADARR", mode: "upgrade" } as const;
			for (const id of ["primary", "peer"])
				expect(
					(await getSonarrMissingAvailability(app, { id, userId: owner }, true, scope)).used,
				).toBe(0);
			lost = state === "uncertain";
			await run();
			lost = false;
			movieId = state === "same movie" ? 13 : 14;
			tmdbId = state === "same TMDb" ? 1013 : 1014;
			await run("peer");
			expect(posts.map((p) => p.id)).toEqual(
				state === "unrelated" ? ["primary", "peer"] : ["primary"],
			);
			const slots = await db.huntDispatchControl.findMany({ orderBy: { id: "asc" } });
			expect(slots.map((s) => s.reservedOffers)).toEqual([1, state === "unrelated" ? 1 : 0]);
			expect(slots.map((s) => s.reservedReads)).toEqual([11, state === "unrelated" ? 11 : 6]);
		},
	);

	it.each([cases[0]!, cases[1]!, cases[5]!])(
		"rewinds a shrunken $service $mode catalog without switching targets",
		async (input) => {
			scenario = input;
			await enroll();
			observe = (path, body) => (path.includes("/wanted/") ? page([]) : body);
			await run();
			expect(posts).toEqual([]);
			await db.huntModeCursor.updateMany({ data: { afterId: 2, throughId: 13 } });
			observe = (_path, body) => body;
			await run();
			expect(posts).toEqual([]);
			expect(reads.at(-1)).toContain("?page=2&");
			expect(await db.huntModeCursor.findMany()).toMatchObject([{ afterId: 1, throughId: 0 }]);
			await run();
			expect(posts).toHaveLength(1);
		},
	);
	const cutoffNeighbor = { ...episode, id: 72, seriesId: 6, episodeFileId: 206, airDateUtc: null };
	it.each([null, undefined])(
		"skips an episode with airDateUtc %s and advances to the eligible neighbor",
		async (airDateUtc) => {
			scenario = cases[5]!;
			await enroll();
			observe = (path, body) =>
				path.includes("/wanted/cutoff") ? page([{ ...cutoffNeighbor, airDateUtc }, episode]) : body;
			await run();
			expect(reads).toEqual([
				"/api/v3/system/status",
				expect.stringContaining("/wanted/cutoff"),
				expect.stringContaining("/wanted/cutoff"),
			]);
			expect(posts).toEqual([]);
			expect(await db.huntDispatchClaim.count()).toBe(0);
			expect(await db.huntModeCursor.findMany()).toMatchObject([{ afterId: 1, throughId: 1 }]);
			await run();
			expect(posts).toEqual([{ id: "primary", body: { name: "EpisodeSearch", episodeIds: [73] } }]);
			expect(await db.huntDispatchClaim.findMany()).toMatchObject([
				{ episodeId: 73, phase: "ACKNOWLEDGED" },
			]);
		},
	);

	it.each([
		["invalid date", { airDateUtc: "not-a-date" }],
		["invalid identity", { id: 0 }],
		["duplicate id", { id: episode.id }],
		["duplicate position", { seriesId: episode.seriesId }],
	] as const)(
		"refuses a cutoff neighbor with %s before moving the cursor",
		async (_label, change) => {
			scenario = cases[5]!;
			await enroll();
			observe = (path, body) =>
				path.includes("/wanted/cutoff") ? page([episode, { ...cutoffNeighbor, ...change }]) : body;
			await run();
			expect(posts).toEqual([]);
			expect(await db.huntModeCursor.count()).toBe(0);
			expect(await db.huntDispatchClaim.count()).toBe(0);
		},
	);

	it("withholds a dated nominee when an undated neighbor changes at final verification", async () => {
		scenario = cases[5]!;
		await enroll();
		observe = (path, body, n) =>
			path.includes("/wanted/cutoff")
				? page([episode, n === 3 ? { ...cutoffNeighbor, id: 71 } : cutoffNeighbor])
				: body;
		await run();
		expect(posts).toEqual([]);
		expect(await db.huntDispatchClaim.findMany()).toMatchObject([
			{ episodeId: 73, phase: "PROVEN_NOT_OFFERED" },
		]);
	});

	it("moves past an ineligible neighbor and permits only unrelated pending work", async () => {
		await enroll();
		observe = (path, body) => {
			if (path.includes("/wanted/")) {
				const row = { ...movie, hasFile: true, movieFileId: 212 };
				return page([{ ...row, id: 12, tmdbId: 1012, movieFileId: 211, releaseDate: null }, row]);
			}
			if (path.includes("pageSize=512"))
				return page(
					[{ id: 76, movieId: 12, movie: { id: 12, tmdbId: 1012 }, status: "delay" }],
					512,
				);
			return body;
		};
		await run();
		expect(posts).toEqual([]);
		expect(await db.huntModeCursor.findMany()).toMatchObject([{ afterId: 1, throughId: 1 }]);
		await run();
		expect(posts).toEqual([{ id: "primary", body: { name: "MoviesSearch", movieIds: [13] } }]);
	});
	it.each([cases[0]!, cases[5]!])(
		"admits the exact minimum $service budget and never spends beyond it",
		async (input) => {
			scenario = input;
			await enroll();
			const cap = input.service === "SONARR" ? 17 : 12;
			await db.huntConfig.update({
				where: { instanceId: "primary" },
				data: { hourlyApiCap: cap - 1 },
			});
			expect((await trigger()).statusCode).toBe(429);
			expect(reads).toEqual([]);
			await db.huntConfig.update({ where: { instanceId: "primary" }, data: { hourlyApiCap: cap } });
			await run();
			expect(posts).toHaveLength(1);
			await run();
			expect(reads).toHaveLength(cap - 1);
			expect((await trigger()).statusCode).toBe(429);
			expect(await db.huntDispatchControl.findMany()).toMatchObject([
				{ reservedOffers: 1, reservedReads: cap - 1 },
			]);
		},
	);
	it.each(["other owner", "replacement", "generation", "service"])(
		"will not transfer a queued manual hunt to a changed connection (%s)",
		async (change) => {
			const row = await enroll();
			const config = await db.huntConfig.findUniqueOrThrow({ where: { instanceId: row.id } });
			expect(
				scheduler.triggerManualHunt(row.id, "upgrade", row.service, {
					userId: change === "other owner" ? "someone" : owner,
					configId: change === "replacement" ? "before" : config.id,
					connectionGeneration: change === "generation" ? 9 : row.connectionGeneration,
					service: change === "service" ? "SONARR" : row.service,
				}).queued,
			).toBe(true);
			await scheduler.shutdown();
			expect(await db.huntLog.count()).toBe(0);
			expect(reads).toEqual([]);
			expect(posts).toEqual([]);
		},
	);
	it("orders an Upgrade alongside a separate Radarr allowance and holds both under Restore", async () => {
		await save();
		await save("tv", "SONARR");
		await trigger();
		await trigger("tv");
		vi.advanceTimersByTime(hour + 1);
		await run();
		scenario = cases[5]!;
		await run("tv");
		expect(posts.map((p) => p.id)).toEqual(["primary", "tv"]);
		const slots = await db.huntDispatchControl.findMany({ orderBy: { id: "asc" } });
		expect(slots.map((s) => [s.protocolVersion, s.reservedReads, s.reservedOffers])).toEqual([
			[4, 11, 1],
			[4, 16, 1],
		]);
		await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "restored"));
		expect(await db.huntDispatchControl.findMany()).toMatchObject(
			slots.map(() => ({ state: "HELD", lastRestoreId: "restored" })),
		);
		await run("tv");
		scenario = cases[0]!;
		await run();
		expect(posts).toHaveLength(2);
	});

	it("does not starve a funded episode Upgrade behind a held Missing hunt", async () => {
		scenario = cases[5]!;
		const id = "both-tv";
		await enroll(id);
		await db.huntConfig.update({
			where: { instanceId: id },
			data: { huntMissingEnabled: true, hourlyApiCap: 17 },
		});
		await runDueTick();
		expect(await db.huntLog.findMany()).toMatchObject([{ huntType: "missing", status: "skipped" }]);
		expect(reads).toEqual([]);
		await runDueTick();
		expect(posts).toEqual([]);
		expect(reads).toEqual([]);
		await runDueTick();
		expect(posts).toEqual([{ id, body: { name: "EpisodeSearch", episodeIds: [73] } }]);
		expect(await db.huntConfig.findUnique({ where: { instanceId: id } })).toMatchObject({
			lastMissingHunt: null,
			lastUpgradeHunt: expect.any(Date),
		});
	});
	it("holds a different due movie on the same connection until the shared cooldown elapses", async () => {
		scenario = cases[0]!;
		const id = "both-movies";
		await enroll(id);
		await db.huntConfig.update({ where: { instanceId: id }, data: { huntUpgradesEnabled: true } });
		await runDueTick();
		expect(posts).toEqual([{ id, body: { name: "MoviesSearch", movieIds: [13] } }]);
		scenario = { ...scenario, mode: "upgrade" };
		movieId = 14;
		tmdbId = 1014;
		await runDueTick();
		expect(posts).toHaveLength(1);
		await runDueTick();
		expect(posts.map((p) => p.body)).toEqual([
			{ name: "MoviesSearch", movieIds: [13] },
			{ name: "MoviesSearch", movieIds: [14] },
		]);
		expect(await db.huntDispatchControl.findMany()).toMatchObject([
			{ reservedReads: 22, reservedOffers: 2 },
		]);
	});

	it("invalidates a Missing quiet witness on alias observation during protocol promotion", async () => {
		scenario = cases[5]!;
		await save();
		expect((await trigger("primary", "missing")).statusCode).toBe(429);
		const original = await db.huntDispatchControl.findFirstOrThrow();
		vi.advanceTimersByTime(hour / 2);
		await save("alias", "SONARR", "primary");
		expect((await trigger("alias", "upgrade")).statusCode).toBe(429);
		await db.serviceInstance.delete({ where: { id: "alias" } });
		vi.advanceTimersByTime(hour / 2 + 1);
		const again = await getSonarrMissingAvailability(app, { id: "primary", userId: owner }, true);
		expect(again.used).toBeNull();
		expect(await db.huntDispatchControl.findFirst()).toMatchObject({
			protocolVersion: 2,
			state: "HELD",
			authorityEpoch: original.authorityEpoch + 1n,
		});
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
		vi.advanceTimersByTime(hour + 1);
		expect(await getSonarrMissingAvailability(app, { id: "primary", userId: owner }, true)).toEqual(
			{ used: 0 },
		);
	});
	it("does not reset a held Sonarr enrollment for a Radarr alias", async () => {
		await save("tv", "SONARR");
		await trigger("tv", "upgrade");
		const before = await db.huntDispatchControl.findMany();
		vi.advanceTimersByTime(hour / 2);
		await save();
		await save("alias", "RADARR", "primary");
		expect((await trigger("alias")).statusCode).toBe(429);
		expect(await db.huntDispatchControl.findMany()).toEqual(before);
		vi.advanceTimersByTime(hour / 2 + 1);
		expect(await getSonarrMissingAvailability(app, { id: "tv", userId: owner }, true)).toEqual({
			used: 0,
		});
	});
});
