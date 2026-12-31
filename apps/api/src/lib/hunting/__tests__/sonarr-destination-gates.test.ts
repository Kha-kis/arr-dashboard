import { mkdtemp, rm } from "node:fs/promises";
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
import { writeHuntRestoreHold } from "../hunt-restore-hold.js";
import {
	markSonarrMissingOffer,
	reserveSonarrMissingOffer,
	reserveSonarrMissingRead,
} from "../hunt-sonarr-admission.js";
import {
	readSonarrMissingConnection,
	readSonarrMissingDispatchWitness,
} from "../hunt-sonarr-witness.js";
import { getHuntingScheduler } from "../scheduler.js";
import { executeScopedSonarrMissing, getSonarrMissingAvailability } from "../sonarr-missing-run.js";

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

describe("Sonarr Missing destination authority", () => {
	let directory: string;
	let db: ReturnType<typeof createTestPrismaClient>;
	let app: FastifyInstance;
	let request: ReturnType<typeof createInjectAuthenticated>;
	let posts: string[];
	let reads: string[];
	let emptyWanted: boolean;
	let loseReply: boolean;
	let collide: boolean;
	let seriesType: "standard" | "anime";
	let version: string;
	let statusReads: number;
	let changeVersionAt: number | undefined;
	let malformed: "wanted" | "inventory" | "receipt" | undefined;
	let queue: unknown[];
	let commands: unknown[];
	let emptySchema: Database.Database;
	// The scheduler intentionally retains its in-process manual cooldown
	// across shutdowns. Give each independent fixture its own time window.
	let start = Date.UTC(2026, 11, 31);

	async function save(id: string, url = `https://${id}.invalid`, token = id) {
		const key = encryptor.encrypt(`synthetic-${token}`);
		return db.serviceInstance.create({
			data: {
				id,
				userId: owner,
				service: "SONARR",
				label: id,
				enabled: true,
				baseUrl: url,
				encryptedApiKey: key.value,
				encryptionIv: key.iv,
				huntConfig: { create: { huntMissingEnabled: true, monitoredOnly: true, hourlyApiCap: 60 } },
			},
		});
	}

	// Only transport and the outer Restore runtime are synthetic. Admission,
	// accounting, command markers and their transactions use the real client.
	async function rawRequest(
		instance: { id: string },
		path: string,
		options: { method: string; body?: unknown },
	) {
		const { pathname, searchParams } = new URL(path, "https://fixture.invalid");
		const seriesId = instance.id === "tv" || collide ? 1 : 2;
		const episode = {
			id: seriesId * 10,
			seriesId,
			seasonNumber: 1,
			episodeNumber: 1,
			airDateUtc: "2020-01-01T00:00:00Z",
			monitored: true,
			hasFile: false,
		};
		if (options.method === "POST") {
			posts.push(instance.id);
			commands.push({ path, body: options.body });
			if (loseReply) throw new Error("synthetic lost acknowledgement");
			if (malformed === "receipt") return Response.json({ id: 41 }, { status: 201 });
			return Response.json(
				{ id: 40 + seriesId, name: "SeasonSearch", status: "queued", body: options.body },
				{ status: 201 },
			);
		}
		reads.push(instance.id);
		switch (pathname) {
			case "/api/v3/system/status":
				statusReads++;
				return Response.json({
					appName: "Sonarr",
					version: statusReads === changeVersionAt ? "5.0.0.3119" : version,
				});
			case "/api/v5/wanted/missing":
				if (emptyWanted)
					return Response.json({ page: 1, pageSize: 500, totalRecords: 0, records: [] });
				if (malformed === "wanted")
					return Response.json({ page: 1, pageSize: 500, totalRecords: 2, records: [episode] });
				return Response.json({ page: 1, pageSize: 500, totalRecords: 1, records: [episode] });
			case `/api/v5/series/${seriesId}`:
				return Response.json({
					id: seriesId,
					monitored: true,
					tags: [],
					qualityProfileId: 1,
					status: "ended",
					year: 2020,
					seriesType,
					seasons: [
						{
							seasonNumber: 1,
							monitored: true,
							statistics: { episodeCount: 1, totalEpisodeCount: 1 },
						},
					],
				});
			case "/api/v5/episode":
				if (malformed === "inventory") return Response.json([{ ...episode, hasFile: "false" }]);
				return Response.json([episode]);
			case "/api/v3/queue": {
				const pageSize = Number(searchParams.get("pageSize"));
				const records = pageSize === 512 ? queue : [];
				return Response.json({ page: 1, pageSize, totalRecords: records.length, records });
			}
			default:
				throw new Error("unexpected synthetic request");
		}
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
		directory = await mkdtemp(join(tmpdir(), "hunt-destinations-"));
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
		posts = [];
		reads = [];
		emptyWanted = false;
		loseReply = false;
		collide = false;
		seriesType = "standard";
		version = "5.0.0.3190";
		statusReads = 0;
		changeVersionAt = undefined;
		malformed = undefined;
		commands = [];
		queue = [];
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

	const trigger = (id: string) =>
		request("POST", `/api/hunting/trigger/${id}`, { body: { type: "missing" } });
	const getControls = () => db.huntDispatchControl.findMany({ orderBy: { id: "asc" } });
	const prepare = (id: string) => getSonarrMissingAvailability(app, { id, userId: owner }, true);

	async function enrollBoth(savedCount = 2) {
		await save("tv");
		await save("anime");
		const status = await request("GET", "/api/hunting/status");
		expect(status.statusCode).toBe(200);
		expect(status.json().instances).toHaveLength(savedCount);
		expect(await getControls()).toEqual([]);
		for (const id of ["tv", "anime"]) {
			const response = await trigger(id);
			expect(response.statusCode).toBe(429);
			expect(response.json()).toMatchObject({
				queued: false,
				message: expect.stringContaining("quiet window"),
			});
		}
		expect((await getControls()).map((row) => [row.boundInstanceId, row.state])).toEqual([
			["tv", "HELD"],
			["anime", "HELD"],
		]);
		expect(reads).toEqual([]);
		vi.advanceTimersByTime(hour + 1);
	}

	it.each(["5.0.0.3041", "5.0.0.3119", "5.0.0.3190", "5.0.0.3250", "5.0.0.9876"])(
		"charges a manual TV and a scheduled Anime-labelled standard season separately on %s",
		async (reported) => {
			version = reported;
			await enrollBoth();
			expect((await trigger("tv")).json()).toMatchObject({ queued: true });
			await scheduler.shutdown();
			expect(posts).toEqual(["tv"]);
			await scheduler.initialize(app);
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
			expect(posts).toEqual(["tv", "anime"]);
			expect(commands).toEqual(
				[1, 2].map((seriesId) => ({
					path: "/api/v3/command",
					body: { name: "SeasonSearch", seriesId, seasonNumber: 1 },
				})),
			);
			for (const id of posts) expect(reads.filter((read) => read === id)).toHaveLength(20);
			expect(
				(await getControls()).map((row) => [
					row.boundInstanceId,
					row.reservedReads,
					row.reservedOffers,
				]),
			).toEqual([
				["tv", 20, 1],
				["anime", 20, 1],
			]);
			const status = await request("GET", "/api/hunting/status");
			expect(
				status.json().instances.map((row: { apiCallsThisHour: number }) => row.apiCallsThisHour),
			).toEqual([21, 21]);
			expect(await db.huntDispatchClaim.count({ where: { phase: "ACKNOWLEDGED" } })).toBe(2);
			expect(
				await db.huntDispatchCursor.findMany({
					orderBy: { instanceId: "asc" },
					where: { scope: "SERIES" },
					select: { instanceId: true, seriesId: true },
				}),
			).toEqual([
				{ instanceId: "anime", seriesId: 2 },
				{ instanceId: "tv", seriesId: 1 },
			]);
		},
	);

	it.each([
		["https://TV.invalid/", "other"],
		["https://proxy.invalid", "tv"],
	])("withholds an ambiguous saved alias (%s)", async (url, token) => {
		await save("tv");
		await save("other", url, token);
		for (const id of ["tv", "other"]) expect((await trigger(id)).statusCode).toBe(429);
		expect(await getControls()).toEqual([]);
		expect(reads).toEqual([]);
	});

	it("fences an entered singleton reader atomically with the first peer", async () => {
		await save("tv");
		await prepare("tv");
		vi.advanceTimersByTime(hour + 1);
		expect(await prepare("tv")).toEqual({ used: 0 });
		const [root] = await getControls();
		const witness = await readSonarrMissingDispatchWitness(db, owner, "tv");
		if (!witness || !root?.budgetResetAtMs) throw new Error("Missing singleton authority");
		const entered = {
			incarnation: root.incarnation,
			authorityEpoch: root.authorityEpoch,
			ownerId: owner,
			instanceId: "tv",
			origin: "manual" as const,
			connectionWitness: witness.connectionWitness,
			policyWitness: witness.policyWitness,
			operationDeadline: performance.now() + 15_000,
		};
		await reserveSonarrMissingRead(db, entered, root.budgetResetAtMs);
		const [spent] = await getControls();
		expect(spent).toEqual({ ...root, reservedReads: 1 });
		await save("anime");
		expect(await prepare("anime")).toMatchObject({
			reason: expect.stringContaining("quiet window"),
		});
		const promoted = await getControls();
		expect(promoted.map((row) => row.protocolVersion)).toEqual([3, 3]);
		expect(promoted[0]).toEqual({ ...spent, protocolVersion: 3 });
		await expect(reserveSonarrMissingRead(db, entered, root.budgetResetAtMs)).rejects.toThrow(
			"Hunting local authority unavailable",
		);
		expect(await getControls()).toEqual(promoted);
		expect(await prepare("tv")).toEqual({ used: 1 });
		await save("third");
		expect(await prepare("third")).toMatchObject({
			reason: expect.stringContaining("quiet window"),
		});
		const expanded = await getControls();
		expect(expanded.slice(0, 2)).toEqual(promoted);
		expect(expanded[2]).toMatchObject({ id: 3, protocolVersion: 3, state: "HELD" });
		expect(posts).toEqual([]);
	});

	async function reservePreparation(instanceId: string) {
		await db.restoreRuntimeControl.create({
			data: {
				id: 1,
				phase: "running",
				runtimeEpoch: "fixture",
				destinationInstallationId: "installation",
			},
		});
		await enrollBoth();
		for (const id of ["tv", "anime"]) expect(await prepare(id)).toEqual({ used: 0 });

		const expected = await db.serviceInstance.findUniqueOrThrow({ where: { id: instanceId } });
		const witness = await readSonarrMissingDispatchWitness(db, owner, instanceId);
		const peer = (await getControls()).find((row) => row.boundInstanceId === instanceId);
		if (!witness || !peer) throw new Error("Missing peer authority");
		const authority = {
			controlId: peer.id,
			incarnation: peer.incarnation,
			authorityEpoch: peer.authorityEpoch,
			ownerId: owner,
			instanceId,
			origin: "manual" as const,
			connectionWitness: witness.connectionWitness,
			policyWitness: witness.policyWitness,
			operationDeadline: performance.now() + 15_000,
		};
		const seriesId = instanceId === "anime" ? 2 : 1;
		const reservation = await reserveSonarrMissingOffer(db, {
			...authority,
			target: { seriesId, seasonNumber: 1, episodeIds: [seriesId * 10] },
		});

		return { expected, reservation };
	}

	it.each(["anime", "tv"])(
		"rechecks the original %s preparation when its series vanishes and a peer can run",
		async (instanceId) => {
			const { reservation } = await reservePreparation(instanceId);
			const original = await db.huntDispatchClaim.findFirstOrThrow();
			const peer = instanceId === "anime" ? "tv" : "anime";
			// The peer's current epoch cannot authorize retirement of the original claim.
			await db.huntDispatchControl.updateMany({
				where: { boundInstanceId: peer },
				data: { authorityEpoch: { increment: 1n } },
			});
			const run = (id: string) => executeScopedSonarrMissing(app, { id, userId: owner }, "manual");
			// Age only the wall clock. The original worker must still lose the
			// PREPARED transition even while its monotonic deadline is open.
			vi.setSystemTime(Date.now() + 60_000);
			expect((await run(peer)).message).toContain("remain held");
			expect(posts).toEqual([]);
			expect(await db.huntDispatchClaim.findMany()).toEqual([original]);
			vi.advanceTimersByTime(1);
			emptyWanted = true;
			expect((await run(instanceId)).message).toContain("No Sonarr Missing series");
			emptyWanted = false;
			const charged = (await getControls()).find((row) => row.boundInstanceId === instanceId);
			expect(charged).toMatchObject({ reservedReads: 5, reservedOffers: 1 });
			expect(posts).toEqual([]);
			await run(peer);
			expect(posts).toEqual([peer]);
			expect((await getControls()).find((row) => row.boundInstanceId === peer)).toMatchObject({
				authorityEpoch: original.authorityEpoch + 1n,
				reservedReads: 32,
				reservedOffers: 1,
			});
			await expect(markSonarrMissingOffer(db, reservation, app.restoreRuntime)).rejects.toThrow(
				"reservation changed",
			);
			expect((await getControls()).find((row) => row.boundInstanceId === instanceId)).toEqual(
				charged,
			);
			expect(await db.huntDispatchClaim.findMany({ where: { instanceId } })).toEqual([
				{ ...original, phase: "PROVEN_NOT_OFFERED" },
			]);
			expect(await db.huntDispatchClaim.findMany({ where: { instanceId: peer } })).toMatchObject([
				{ phase: "ACKNOWLEDGED" },
			]);
		},
	);

	it.each([
		"deleted",
		"retargeted",
		"epoch",
		"incarnation",
		"partial receipt",
		"marked",
		"owner",
		"inactive",
		"disabled",
		"Restore",
	] as const)("does not borrow authority to clear a peer's %s preparation", async (state) => {
		const instanceId = "anime";
		const { reservation } = await reservePreparation(instanceId);
		const where = { operationId: reservation.operationId };
		if (state === "deleted") await db.serviceInstance.delete({ where: { id: instanceId } });
		if (state === "retargeted")
			await db.serviceInstance.update({
				where: { id: instanceId },
				data: { baseUrl: "https://replacement.invalid" },
			});
		if (state === "epoch")
			await db.huntDispatchClaim.update({ where, data: { authorityEpoch: { increment: 1n } } });
		if (state === "incarnation")
			await db.huntDispatchClaim.update({ where, data: { incarnation: "other" } });
		if (state === "partial receipt")
			await db.huntDispatchClaim.update({ where, data: { providerCommandId: 42 } });
		if (state === "marked") await markSonarrMissingOffer(db, reservation, app.restoreRuntime);
		if (state === "owner") await db.huntDispatchClaim.update({ where, data: { ownerId: "other" } });
		if (state === "disabled")
			await db.serviceInstance.update({ where: { id: instanceId }, data: { enabled: false } });
		if (state === "inactive")
			await db.huntDispatchControl.update({ where: { id: 2 }, data: { state: "HELD" } });
		if (state === "Restore")
			await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "restore"));
		const before = await db.huntDispatchClaim.findMany();
		const charged = (await getControls())[1];
		vi.advanceTimersByTime(60_001);
		const peer = await executeScopedSonarrMissing(app, { id: "tv", userId: owner }, "manual");
		if (state !== "Restore") expect(peer.message).toContain("remain held");
		else expect(reads).toEqual([]);
		expect(posts).toEqual([]);
		expect(await db.huntDispatchClaim.findMany()).toEqual(before);
		expect((await getControls())[1]).toEqual(charged);
	});

	it.each(["delete", "retarget", "marked", "partial receipt", "Restore", "mixed"] as const)(
		"settles only an abandoned preparation on a connection move (%s)",
		async (action) => {
			const instanceId = "anime";
			const { expected, reservation } = await reservePreparation(instanceId);
			if (action === "marked") await markSonarrMissingOffer(db, reservation, app.restoreRuntime);
			if (action === "Restore")
				await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "restore"));
			if (action === "partial receipt")
				await db.huntDispatchClaim.update({
					where: { operationId: reservation.operationId },
					data: { providerCommandId: 42 },
				});
			const claim = await db.huntDispatchClaim.findFirstOrThrow();
			if (action === "mixed")
				await db.huntDispatchClaim.create({
					data: {
						...claim,
						operationId: "different-epoch",
						authorityEpoch: claim.authorityEpoch + 1n,
					},
				});
			const originalClaims = await db.huntDispatchClaim.findMany({
				orderBy: { operationId: "asc" },
			});
			const charged = (await getControls())[1];
			expect(charged).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
			const move = (rollback = false) =>
				withSearchGrabConnectionTransaction(db, async (tx) => {
					const where = { id: instanceId };
					const changes = { baseUrl: "https://replacement.invalid" };
					const deleting = action === "delete";
					await assertSearchGrabConnectionMutation(tx, {
						userId: owner,
						expected,
						...(deleting ? { deleting } : { changes }),
					});
					if (deleting) await tx.serviceInstance.delete({ where });
					else await tx.serviceInstance.update({ where, data: changes });
					if (rollback) throw new Error("rollback connection change");
				});
			await expect(move()).rejects.toThrow("unconfirmed Hunting submission");
			// No future nomination can be assumed. The connection edit itself
			// must safely settle a stale preparation or leave both records intact.
			vi.advanceTimersByTime(60_001);
			if (action !== "delete" && action !== "retarget") {
				await expect(move()).rejects.toThrow("unconfirmed Hunting submission");
				expect(await db.huntDispatchClaim.findMany({ orderBy: { operationId: "asc" } })).toEqual(
					originalClaims,
				);
				expect(await db.serviceInstance.findUnique({ where: { id: instanceId } })).toEqual(
					expected,
				);
				expect(posts).toEqual([]);
				return;
			}
			await expect(move(true)).rejects.toThrow("rollback connection change");
			expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
			expect(await db.serviceInstance.findUnique({ where: { id: instanceId } })).toEqual(expected);
			await move();
			const after = await db.serviceInstance.findUnique({ where: { id: instanceId } });
			expect(after?.baseUrl ?? null).toBe(
				action === "delete" ? null : "https://replacement.invalid",
			);
			await expect(markSonarrMissingOffer(db, reservation, app.restoreRuntime)).rejects.toThrow();
			expect(await db.huntDispatchClaim.findMany()).toEqual([
				{ ...claim, phase: "PROVEN_NOT_OFFERED" },
			]);
			expect((await getControls())[1]).toEqual(charged);
			await executeScopedSonarrMissing(app, { id: "tv", userId: owner }, "manual");
			expect(posts).toEqual(["tv"]);
		},
	);

	it("keeps prior spend and binding intact and fences every row on logical Restore", async () => {
		await save("tv");
		const witness = await readSonarrMissingConnection(db, owner, "tv");
		const original = await db.huntDispatchControl.create({
			data: {
				id: 1,
				protocolVersion: 2,
				state: "ACTIVE",
				authorityEpoch: 7n,
				incarnation: "installation",
				boundInstanceId: "tv",
				boundConnectionWitness: witness?.connectionWitness,
				budgetResetAtMs: BigInt(Date.now() + hour),
				reservedReads: 14,
				reservedOffers: 1,
			},
		});
		await save("second");
		expect(await prepare("second")).toMatchObject({
			reason: expect.stringContaining("quiet window"),
		});
		expect((await getControls())[0]).toEqual({ ...original, protocolVersion: 3 });
		expect(await prepare("tv")).toEqual({ used: 15 });
		const before = await getControls();
		await expect(
			db.$transaction((tx) => writeHuntRestoreHold(tx, "wrong", "restore")),
		).rejects.toThrow("Hunting Restore");
		await expect(
			db.$transaction(async (tx) => {
				await writeHuntRestoreHold(tx, "installation", "restore");
				throw new Error("rollback before publication");
			}),
		).rejects.toThrow("rollback before publication");
		expect(await getControls()).toEqual(before);
		await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "restore"));
		expect(
			(await getControls()).map((row) => [row.state, row.lastRestoreId, row.authorityEpoch]),
		).toEqual([
			["HELD", "restore", 8n],
			["HELD", "restore", 2n],
		]);
		await save("third");
		vi.advanceTimersByTime(2 * hour);
		for (const id of ["tv", "second", "third"]) expect((await prepare(id)).used).toBeNull();
		expect(await getControls()).toHaveLength(2);
		expect(reads).toEqual([]);
	});

	it("charges only the winning offer when two active destinations select colliding targets concurrently", async () => {
		await enrollBoth();
		collide = true;
		for (const id of ["anime", "tv"]) expect(await prepare(id)).toEqual({ used: 0 });
		await Promise.all(
			["tv", "anime"].map((id) => executeScopedSonarrMissing(app, { id, userId: owner }, "manual")),
		);
		expect(new Set(reads)).toEqual(new Set(["tv", "anime"]));
		expect(posts).toHaveLength(1);
		expect(await db.huntDispatchClaim.findMany()).toMatchObject([
			{ instanceId: posts[0], phase: "ACKNOWLEDGED" },
		]);
		for (const row of await getControls())
			expect(row.reservedOffers).toBe(row.boundInstanceId === posts[0] ? 1 : 0);
	});

	it("keeps an exhausted incumbent from borrowing a secondary allowance", async () => {
		await enrollBoth();
		expect(await prepare("tv")).toEqual({ used: 0 });
		await db.huntDispatchControl.update({ where: { id: 1 }, data: { reservedReads: 60 } });
		const incumbent = (await getControls())[0];
		expect((await trigger("tv")).statusCode).toBe(429);
		expect(reads).toEqual([]);
		await executeScopedSonarrMissing(app, { id: "anime", userId: owner }, "manual");
		expect(posts).toEqual(["anime"]);
		expect(await getControls()).toEqual([
			incumbent,
			expect.objectContaining({ boundInstanceId: "anime", reservedReads: 20, reservedOffers: 1 }),
		]);
	});

	it("withholds a secondary offer on an unknown queue identity and preserves its neighbor's allowance", async () => {
		await enrollBoth();
		expect(await prepare("tv")).toEqual({ used: 0 });
		queue = [{ id: 1, downloadId: "unknown" }];
		const result = await executeScopedSonarrMissing(app, { id: "anime", userId: owner }, "manual");
		expect(result.message).toContain("complete Sonarr queue");
		expect(reads).toEqual(Array(20).fill("anime"));
		expect(posts).toEqual([]);
		expect(await db.huntDispatchClaim.findMany()).toMatchObject([
			{ instanceId: "anime", phase: "PROVEN_NOT_OFFERED" },
		]);
		expect(await prepare("tv")).toEqual({ used: 0 });
	});

	it("admits a compatible single connection past discovery", async () => {
		await save("tv");
		await prepare("tv");
		vi.advanceTimersByTime(hour + 1);
		await executeScopedSonarrMissing(app, { id: "tv", userId: owner }, "manual");
		expect(reads).toHaveLength(20);
		expect(posts).toEqual(["tv"]);
	});

	it.each([2, 3])(
		"withholds the offer when the reported build changes at status read %i",
		async (at) => {
			await enrollBoth();
			changeVersionAt = at;
			await executeScopedSonarrMissing(app, { id: "tv", userId: owner }, "manual");
			expect(statusReads).toBe(at);
			expect(posts).toEqual([]);
			expect(
				await db.huntDispatchClaim.count({ where: { phase: { not: "PROVEN_NOT_OFFERED" } } }),
			).toBe(0);
		},
	);

	it.each(["wanted", "inventory"] as const)(
		"rejects an incomplete or malformed %s on a new build",
		async (stage) => {
			await enrollBoth();
			version = "5.0.0.9876";
			malformed = stage;
			await executeScopedSonarrMissing(app, { id: "tv", userId: owner }, "manual");
			expect(reads.length).toBeGreaterThan(1);
			expect(posts).toEqual([]);
			expect(await db.huntDispatchClaim.count()).toBe(0);
		},
	);

	it("retains a claim for an unrecognized successful command response", async () => {
		await enrollBoth();
		version = "5.0.0.3250";
		malformed = "receipt";
		const tv = { id: "tv", userId: owner };
		expect((await executeScopedSonarrMissing(app, tv, "manual")).commandOutcomeUnknown).toBe(true);
		malformed = undefined;
		await executeScopedSonarrMissing(app, tv, "manual");
		expect(posts).toEqual(["tv"]);
		expect(await db.huntDispatchClaim.findMany()).toMatchObject([{ phase: "DISPATCH_MARKED" }]);
	});

	it("keeps actual anime titles outside the standard season command", async () => {
		await enrollBoth();
		seriesType = "anime";
		await executeScopedSonarrMissing(app, { id: "anime", userId: owner }, "manual");
		expect(reads.length).toBeGreaterThan(1);
		expect(posts).toEqual([]);
		expect(await db.huntDispatchClaim.count()).toBe(0);
	});

	it.each([
		["tv", "anime", 0],
		["anime", "tv", 30],
	] as const)(
		"never expires the %s acknowledgment using %s's shorter cooldown",
		async (first, second, days) => {
			await enrollBoth();
			collide = true;
			for (const [id, researchAfterDays] of [
				[first, days],
				[second, 1],
			] as const) {
				await db.huntConfig.update({ where: { instanceId: id }, data: { researchAfterDays } });
				expect((await prepare(id)).used).toBe(0);
			}
			await executeScopedSonarrMissing(app, { id: first, userId: owner }, "manual");
			const claim = await db.huntDispatchClaim.findFirstOrThrow();
			expect(claim.phase).toBe("ACKNOWLEDGED");
			await db.$disconnect();
			db = createTestPrismaClient(join(directory, "fixture.db"));
			app.prisma = db;
			vi.advanceTimersByTime(48 * hour);
			await executeScopedSonarrMissing(app, { id: second, userId: owner }, "manual");
			expect(reads).toContain(second);
			expect(posts).toEqual([first]);
			expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
		},
	);

	it.each([
		["tv", "anime", 0, "season"],
		["anime", "tv", 30, "series"],
		["tv", "anime", 30, "episode"],
	] as const)(
		"keeps %s legacy history from expiring under %s's policy (%i days, %s)",
		async (first, second, days, mediaType) => {
			await enrollBoth();
			collide = true;
			const config = await db.huntConfig.update({
				where: { instanceId: first },
				data: { researchAfterDays: days },
			});
			await db.huntConfig.update({ where: { instanceId: second }, data: { researchAfterDays: 1 } });
			const history = await db.huntSearchHistory.create({
				data: {
					configId: config.id,
					mediaType,
					mediaId: mediaType === "episode" ? 10 : 1,
					seasonNumber: mediaType === "season" ? 1 : null,
					title: "Synthetic",
					huntType: "missing",
					searchedAt: new Date(Date.now() - 48 * hour),
				},
			});
			const held = await executeScopedSonarrMissing(app, { id: second, userId: owner }, "manual");
			expect(posts).toEqual([]);
			expect(held.message).toContain("search history");
			expect(await db.huntDispatchClaim.count()).toBe(0);
			expect((await getControls()).every((row) => row.reservedOffers === 0)).toBe(true);
			expect(await db.huntSearchHistory.findMany()).toEqual([history]);
		},
	);

	it("keeps own-history expiry and an unrelated peer's season eligible", async () => {
		await enrollBoth();
		const config = await db.huntConfig.update({
			where: { instanceId: "tv" },
			data: { researchAfterDays: 1 },
		});
		await db.huntSearchHistory.create({
			data: {
				configId: config.id,
				mediaType: "season",
				mediaId: 1,
				seasonNumber: 1,
				title: "Synthetic",
				huntType: "missing",
				searchedAt: new Date(Date.now() - 48 * hour),
			},
		});
		for (const id of ["anime", "tv"])
			await executeScopedSonarrMissing(app, { id, userId: owner }, "manual");
		expect(posts).toEqual(["anime", "tv"]);
	});

	it("allows the original binding to search again after its own cooldown", async () => {
		await enrollBoth();
		await db.huntConfig.update({ where: { instanceId: "tv" }, data: { researchAfterDays: 1 } });
		const tv = { id: "tv", userId: owner };
		await executeScopedSonarrMissing(app, tv, "manual");
		vi.advanceTimersByTime(48 * hour);
		await executeScopedSonarrMissing(app, tv, "manual");
		expect(posts).toEqual(["tv", "tv"]);
		expect(await db.huntDispatchClaim.count({ where: { phase: "ACKNOWLEDGED" } })).toBe(2);
	});

	it("permits independent enabled destinations alongside an unrelated disabled record", async () => {
		await save("disabled");
		await db.serviceInstance.update({ where: { id: "disabled" }, data: { enabled: false } });
		await enrollBoth(3);
		for (const id of ["tv", "anime"]) expect(await prepare(id)).toEqual({ used: 0 });
		expect((await prepare("disabled")).used).toBeNull();
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
	});

	it("checks disabled peers for matching credentials without enabling them", async () => {
		await save("tv");
		await save("disabled", "https://proxy.invalid", "tv");
		await db.serviceInstance.update({ where: { id: "disabled" }, data: { enabled: false } });
		expect(await prepare("tv")).toMatchObject({
			used: null,
			reason: expect.stringContaining("separate saved"),
		});
		expect(await getControls()).toEqual([]);
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
	});

	it("keeps a changed secondary binding held without redirecting it or resetting spend", async () => {
		await enrollBoth();
		expect(await prepare("tv")).toEqual({ used: 0 });
		expect(await prepare("anime")).toEqual({ used: 0 });
		const controls = await getControls();
		await db.serviceInstance.update({
			where: { id: "anime" },
			data: { baseUrl: "https://changed.invalid", connectionGeneration: { increment: 1 } },
		});
		expect(await prepare("anime")).toMatchObject({
			used: null,
			reason: expect.stringContaining("retarget"),
		});
		expect(await getControls()).toEqual(controls);
		expect(await prepare("tv")).toEqual({ used: 0 });
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
	});

	it("rejects any new enrollment under a dangling binding or foreign owner", async () => {
		await save("tv");
		await prepare("tv");
		vi.advanceTimersByTime(hour + 1);
		expect(await prepare("tv")).toEqual({ used: 0 });
		const before = await getControls();
		await db.user.create({ data: { id: "other-user", username: "other-synthetic" } });
		await save("second");
		await db.serviceInstance.update({ where: { id: "second" }, data: { userId: "other-user" } });
		expect(
			(await getSonarrMissingAvailability(app, { id: "second", userId: "other-user" }, true)).used,
		).toBeNull();
		await db.serviceInstance.delete({ where: { id: "tv" } });
		expect(
			(await getSonarrMissingAvailability(app, { id: "second", userId: "other-user" }, true)).used,
		).toBeNull();
		expect(await getControls()).toEqual(before);
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
	});

	it("keeps Radarr and Upgrade triggers paused without allocating Sonarr authority", async () => {
		await save("tv");
		await save("movies");
		await db.serviceInstance.update({ where: { id: "movies" }, data: { service: "RADARR" } });
		for (const [id, type] of [
			["tv", "upgrade"],
			["movies", "missing"],
			["movies", "upgrade"],
		]) {
			const response = await request("POST", `/api/hunting/trigger/${id}`, { body: { type } });
			expect(response.statusCode).toBe(503);
			expect(response.json()).toMatchObject({ queued: false });
		}
		expect(await getControls()).toEqual([]);
		expect(reads).toEqual([]);
		expect(posts).toEqual([]);
	});

	it.each([true, false])(
		"holds a peer after lost acknowledgement and client restart (matching numeric IDs: %s)",
		async (sameIds) => {
			await enrollBoth();
			collide = sameIds;
			loseReply = true;
			const tv = { id: "tv", userId: owner };
			const anime = { id: "anime", userId: owner };
			expect((await prepare("anime")).used).toBe(0);
			const lost = await executeScopedSonarrMissing(app, tv, "manual");
			expect(lost.commandOutcomeUnknown).toBe(true);
			const claim = await db.huntDispatchClaim.findFirstOrThrow();
			expect(claim.phase).toBe("DISPATCH_MARKED");
			await db.$disconnect();
			db = createTestPrismaClient(join(directory, "fixture.db"));
			app.prisma = db;
			loseReply = false;
			vi.resetModules();
			const restarted = await import("../sonarr-missing-run.js");
			for (const instance of [anime, tv]) {
				const before = reads.length;
				await restarted.executeScopedSonarrMissing(app, instance, "manual");
				expect(reads.length).toBeGreaterThan(before);
			}
			await save("replacement");
			expect(
				await restarted.getSonarrMissingAvailability(
					app,
					{ id: "replacement", userId: owner },
					true,
				),
			).toMatchObject({ used: null, reason: expect.stringContaining("Uncertain") });
			expect(await getControls()).toHaveLength(2);
			expect(posts).toEqual(["tv"]);
			expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
			const before = await getControls();
			await db.$transaction((tx) => writeHuntRestoreHold(tx, "installation", "restore"));
			expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
			expect(await getControls()).toEqual(
				before.map((row) => ({
					...row,
					state: "HELD",
					lastRestoreId: "restore",
					authorityEpoch: row.authorityEpoch + 1n,
				})),
			);
		},
	);
});
