import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPrismaClient } from "../../lib/__tests__/test-prisma.js";
import { ArrClientFactory } from "../../lib/arr/client-factory.js";
import { Encryptor } from "../../lib/auth/encryption.js";
import {
	assertRestoreRuntimeOperation,
	type RestoreRuntime,
} from "../../lib/backup/restore-runtime-admission.js";
import {
	loadRuntimeSchemaRegistry,
	prepareRuntimeSchemaExecution,
} from "../../lib/backup/runtime-schema-registry.js";
import {
	markSonarrMissingOffer,
	offerMarkedSonarrMissingEpisode,
	reserveSonarrMissingOffer,
	retireAbandonedSonarrPreparation,
} from "../../lib/hunting/hunt-sonarr-admission.js";
import { readSonarrMissingDispatchWitness } from "../../lib/hunting/hunt-sonarr-witness.js";
import { registerHuntingRoutes } from "../hunting.js";
import {
	createInjectAuthenticated,
	registerTestErrorHandler,
	setupAuthInjection,
} from "./test-helpers.js";

const trigger = vi.hoisted(() => vi.fn(() => ({ queued: true })));
vi.mock("../../lib/hunting/scheduler.js", () => ({
	getHuntingScheduler: () => ({ triggerManualHunt: trigger }),
}));
vi.mock("../../lib/backup/restore-runtime-admission.js", async (original) => ({
	...(await original<typeof import("../../lib/backup/restore-runtime-admission.js")>()),
	assertRestoreRuntimeOperation: vi.fn(),
	assertRestoreRuntimeTicket: vi.fn(),
	requireRestoreRuntimeDestination: async () => "hunting-destination",
}));

const registry = loadRuntimeSchemaRegistry("sqlite");
function signal() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const fixtureInstance = "sonarr";
const runtime = {
	runIndependentOperation: (action: () => Promise<unknown>) => action(),
} as RestoreRuntime;

describe("Hunting policy-to-wire ordering", () => {
	let directory: string;
	let app: ReturnType<typeof Fastify>;
	let prisma: ReturnType<typeof createTestPrismaClient>;
	let factory: ArrClientFactory;
	let server: ReturnType<typeof createServer>;
	let posts: unknown[];
	let overlapObserved: boolean;
	let overlapFailure: "reset" | "unavailable" | undefined;
	let active: { body: object; status?: number };
	let dropCommand: boolean;
	let onCommand: (() => Promise<void>) | undefined;
	const patch = (payload: object) =>
		createInjectAuthenticated(app)("PATCH", "/api/hunting/configs/sonarr", { body: payload });
	const post = (payload?: unknown) =>
		createInjectAuthenticated(app)("POST", "/api/hunting/trigger/sonarr", { body: payload });
	const claim = () => prisma.huntDispatchClaim.findFirstOrThrow();
	const ledger = () => prisma.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } });
	const resetAt = () => BigInt(Date.now() + 30 * 60_000);

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "hunting-policy-order-"));
		const file = join(directory, "fixture.db");
		const sqlite = new Database(file);
		try {
			await prepareRuntimeSchemaExecution(registry, { provider: "sqlite", tables: [] }).execute(
				async (sql) => {
					sqlite.exec(sql);
				},
			);
		} finally {
			sqlite.close();
		}
		prisma = createTestPrismaClient(file);
		posts = [];
		overlapObserved = false;
		overlapFailure = undefined;
		dropCommand = false;
		onCommand = undefined;
		active = { body: { page: 1, pageSize: 1, totalRecords: 0, records: [] } };
		vi.mocked(assertRestoreRuntimeOperation).mockReset().mockResolvedValue(undefined);
		trigger.mockClear();
		server = createServer(async (req, res) => {
			const url = new URL(req.url!, "http://localhost");
			const json = (status: number, body: object) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			if (url.pathname === "/api/v3/queue" && url.searchParams.get("pageSize") === "1") {
				json(active.status ?? 200, active.body);
			} else if (url.pathname === "/api/v3/queue") {
				overlapObserved = true;
				if (overlapFailure === "reset") res.destroy();
				else if (overlapFailure === "unavailable") json(503, { error: "unavailable" });
				else json(200, { page: 1, pageSize: 512, totalRecords: 0, records: [] });
			} else if (req.method === "POST" && url.pathname === "/api/v3/command") {
				let body = "";
				for await (const chunk of req) body += String(chunk);
				const parsed = JSON.parse(body);
				posts.push(parsed);
				await onCommand?.();
				if (dropCommand) res.destroy();
				else
					json(201, {
						id: 91,
						name: "SeasonSearch",
						status: "queued",
						queued: new Date().toISOString(),
						body: parsed,
					});
			} else {
				json(404, {});
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Synthetic listener unavailable");
		const encryptor = new Encryptor("48".repeat(32));
		const key = encryptor.encrypt("synthetic-hunt-key");
		factory = new ArrClientFactory(encryptor);
		await prisma.user.create({ data: { id: "owner", username: "synthetic-owner" } });
		await prisma.serviceInstance.create({
			data: {
				id: fixtureInstance,
				userId: "owner",
				service: "SONARR",
				label: "Synthetic Sonarr",
				enabled: true,
				baseUrl: `http://127.0.0.1:${address.port}`,
				encryptedApiKey: key.value,
				encryptionIv: key.iv,
			},
		});
		await prisma.huntConfig.create({
			data: {
				instanceId: fixtureInstance,
				huntMissingEnabled: true,
				monitoredOnly: true,
				hourlyApiCap: 60,
				queueThreshold: 4,
			},
		});
		const witness = await readSonarrMissingDispatchWitness(prisma, "owner", fixtureInstance);
		if (!witness) throw new Error("Missing synthetic authority witness");
		await prisma.huntDispatchControl.create({
			data: {
				id: 1,
				protocolVersion: 2,
				state: "ACTIVE",
				incarnation: "hunting-destination",
				authorityEpoch: 1n,
				boundInstanceId: fixtureInstance,
				boundConnectionWitness: witness.connectionWitness,
				budgetResetAtMs: resetAt(),
			},
		});
		app = Fastify({ logger: false });
		app.decorate("prisma", prisma);
		app.decorate("encryptor", encryptor);
		app.decorate("restoreRuntime", runtime);
		app.decorate("huntingSchedulerEnabled", true);
		setupAuthInjection(app, { id: "owner" });
		registerTestErrorHandler(app);
		await app.register(registerHuntingRoutes, { prefix: "/api" });
	});

	afterEach(async () => {
		await app?.close();
		if (server?.listening) {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
		await prisma?.$disconnect();
		await rm(directory, { recursive: true, force: true });
	});

	async function reserve(origin: "manual" | "scheduled" = "manual") {
		const witness = await readSonarrMissingDispatchWitness(prisma, "owner", fixtureInstance);
		if (!witness) throw new Error("Missing synthetic policy");
		return await reserveSonarrMissingOffer(prisma, {
			ownerId: "owner",
			instanceId: fixtureInstance,
			origin,
			incarnation: "hunting-destination",
			authorityEpoch: 1n,
			operationDeadline: performance.now() + 8000,
			connectionWitness: witness.connectionWitness,
			policyWitness: witness.policyWitness,
			target: { seriesId: 12, seasonNumber: 1, episodeIds: [13, 14, 15] },
		});
	}

	async function mark(origin: "manual" | "scheduled" = "manual") {
		return await markSonarrMissingOffer(prisma, await reserve(origin), runtime);
	}

	function offer(marker: Awaited<ReturnType<typeof mark>>) {
		return offerMarkedSonarrMissingEpisode(
			prisma,
			marker,
			factory,
			runtime,
			"existing",
			async () => true,
		);
	}

	it.each([
		["stricter filter", { excludeTags: "[7]" }, "manual"],
		["lower cap", { hourlyApiCap: 10 }, "manual"],
		["scheduled disable", { huntMissingEnabled: false }, "scheduled"],
	] as const)(
		"orders a real settings PATCH for %s before provider entry",
		async (_name, changes, origin) => {
			const marker = await mark(origin);
			const boundary = signal();
			const point = signal();
			let paused = false;
			vi.mocked(assertRestoreRuntimeOperation).mockImplementation(async () => {
				if (!overlapObserved || paused) return;
				paused = true;
				point.resolve();
				await boundary.promise;
			});
			const pending = offer(marker);
			try {
				await Promise.race([
					point.promise,
					pending.then(() => {
						throw new Error("Did not reach the final Restore assertion");
					}),
				]);
				expect((await patch(changes)).statusCode).toBe(200);
			} finally {
				boundary.resolve();
			}
			const outcome = await pending;
			expect(posts).toHaveLength(0);
			expect(outcome).toMatchObject({ kind: "not-offered" });
			expect((await claim()).phase).toBe("PROVEN_NOT_OFFERED");
			expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
		},
	);

	it("settles a known unsent preparation when a real settings save wins before mark", async () => {
		const old = await reserve();
		expect((await claim()).phase).toBe("PREPARED");
		expect((await patch({ excludeTags: "[7]" })).statusCode).toBe(200);
		await expect(markSonarrMissingOffer(prisma, old, runtime)).rejects.toThrow("policy changed");
		expect(posts).toEqual([]);
		expect(await claim()).toMatchObject({
			operationId: old.operationId,
			phase: "PROVEN_NOT_OFFERED",
			providerCommandId: null,
		});
		expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });

		expect(await offer(await mark())).toMatchObject({ kind: "acknowledged" });
		expect(posts).toEqual([{ name: "SeasonSearch", seriesId: 12, seasonNumber: 1 }]);
		expect(await ledger()).toMatchObject({ reservedReads: 4, reservedOffers: 2 });
	});

	it.each(["retire-first", "mark-first"] as const)(
		"fences competing ownership of an abandoned preparation under native SQLite (%s)",
		async (order) => {
			const old = await reserve();
			const reservedAtMs = BigInt(Date.now() - 90_000);
			await prisma.huntDispatchClaim.update({
				where: { operationId: old.operationId },
				data: { reservedAtMs },
			});
			const witness = await readSonarrMissingDispatchWitness(prisma, "owner", fixtureInstance);
			if (!witness) throw new Error("Missing synthetic policy");
			const recover = () =>
				retireAbandonedSonarrPreparation(
					prisma,
					runtime,
					{
						...witness,
						ownerId: "owner",
						instanceId: fixtureInstance,
						incarnation: "hunting-destination",
						authorityEpoch: 1n,
						origin: "manual",
						operationDeadline: performance.now() + 8000,
					},
					{ operationId: old.operationId, instanceId: fixtureInstance, reservedAtMs },
				);

			if (order === "retire-first") {
				await expect(recover()).resolves.toBe(true);
				await expect(markSonarrMissingOffer(prisma, old, runtime)).rejects.toThrow(
					"reservation changed",
				);
				expect(posts).toEqual([]);
				expect(await claim()).toMatchObject({
					phase: "PROVEN_NOT_OFFERED",
					providerCommandId: null,
				});
				expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
				expect(await offer(await mark())).toMatchObject({ kind: "acknowledged" });
			} else {
				const owned = await markSonarrMissingOffer(prisma, old, runtime);
				await expect(recover()).resolves.toBe(false);
				expect(posts).toEqual([]);
				expect(await claim()).toMatchObject({ phase: "DISPATCH_MARKED" });
				expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
				expect(await offer(owned)).toMatchObject({ kind: "acknowledged" });
			}
			expect(posts).toEqual([{ name: "SeasonSearch", seriesId: 12, seasonNumber: 1 }]);
		},
	);

	it("enters the unchanged real transport once", async () => {
		expect(await offer(await mark())).toMatchObject({ kind: "acknowledged" });
		expect(posts).toEqual([{ name: "SeasonSearch", seriesId: 12, seasonNumber: 1 }]);
		expect((await claim()).phase).toBe("ACKNOWLEDGED");
	});

	it.each(["reset", "unavailable"] as const)(
		"retires owned known-no-send after overlap %s",
		async (outcome) => {
			overlapFailure = outcome;
			const marker = await mark();
			expect(await offer(marker)).toMatchObject({ kind: "not-offered" });
			expect(await offer(marker)).toMatchObject({ kind: "held" });
			expect(posts).toHaveLength(0);
			expect((await claim()).phase).toBe("PROVEN_NOT_OFFERED");
			expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
		},
	);

	it.each([
		[
			"contradictory",
			{ body: { page: 1, pageSize: 1, totalRecords: 3, records: [] } },
			"active-unverifiable",
			0,
		],
		["bare count", { body: { totalRecords: 0 } }, "active-unverifiable", 0],
		[
			"coherent",
			{ body: { page: 1, pageSize: 1, totalRecords: 3, records: [{ id: 27, episode: null }] } },
			undefined,
			1,
		],
		[
			"equal",
			{ body: { page: 1, pageSize: 1, totalRecords: 4, records: [{ id: 27, episode: null }] } },
			"at-limit",
			0,
		],
		["unavailable", { body: {}, status: 503 }, "active-unverifiable", 0],
	] as const)("validates active Sonarr count for %s", async (_case, response, reason, count) => {
		active = response;
		const outcome = await offer(await mark());
		expect(posts).toHaveLength(count);
		if (reason)
			expect(outcome).toMatchObject({ kind: "not-offered", queueEvidence: { kind: reason } });
		else expect(outcome).toMatchObject({ kind: "acknowledged" });
	});

	it("retires unchanged binding across allowance rollover without altering the counters", async () => {
		const marker = await mark();
		const previous = await ledger();
		await prisma.huntDispatchControl.update({
			where: { id: 1 },
			data: { budgetResetAtMs: previous.budgetResetAtMs! + 3600000n },
		});
		expect(await offer(marker)).toMatchObject({ kind: "not-offered" });
		expect((await claim()).phase).toBe("PROVEN_NOT_OFFERED");
		expect(posts).toHaveLength(0);
		expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
	});

	it("preserves the mark after a lost POST reply and leaves the settings route usable", async () => {
		dropCommand = true;
		const entered = signal();
		const reply = signal();
		onCommand = async () => {
			entered.resolve();
			await reply.promise;
		};
		const marker = await mark();
		const pending = offer(marker);
		try {
			await Promise.race([
				entered.promise,
				pending.then(() => {
					throw new Error("Command did not enter");
				}),
			]);
			expect((await patch({ huntMissingEnabled: false })).statusCode).toBe(200);
		} finally {
			reply.resolve();
		}
		expect(await pending).toMatchObject({ kind: "unknown" });
		expect(await offer(marker)).toMatchObject({ kind: "held" });
		expect(posts).toHaveLength(1);
		expect((await claim()).phase).toBe("DISPATCH_MARKED");
	});

	it.each(["connection", "epoch", "ticket", "marker"] as const)(
		"cannot retire or send after losing the %s",
		async (loss) => {
			const marker = await mark();
			if (loss === "connection") {
				await prisma.serviceInstance.update({
					where: { id: fixtureInstance },
					data: { connectionGeneration: { increment: 1 } },
				});
			} else if (loss === "epoch") {
				await prisma.huntDispatchControl.update({
					where: { id: 1 },
					data: { authorityEpoch: { increment: 1n } },
				});
			} else if (loss === "ticket") {
				vi.mocked(assertRestoreRuntimeOperation).mockRejectedValue(new Error("Ticket lost"));
			}
			const actual = loss === "marker" ? { ...marker } : marker;
			expect(await offer(actual)).toMatchObject({ kind: "held" });
			expect(posts).toHaveLength(0);
			expect((await claim()).phase).toBe("DISPATCH_MARKED");
			expect(await ledger()).toMatchObject({ reservedReads: 2, reservedOffers: 1 });
		},
	);

	it.each([{ type: "typo" }, { type: null }, { type: 42 }, ["missing"]])(
		"refuses malformed supplied manual mode %j before enrollment or queueing",
		async (payload) => {
			const before = await ledger();
			expect((await post(payload)).statusCode).toBe(400);
			expect(trigger).not.toHaveBeenCalled();
			expect(await ledger()).toEqual(before);
			expect(posts).toHaveLength(0);
		},
	);

	it.each([{ type: "typo" }, { type: null }, { type: 42 }, ["missing"]])(
		"does not create first-use authority for malformed supplied mode %j",
		async (payload) => {
			await prisma.huntDispatchControl.delete({ where: { id: 1 } });
			trigger.mockClear();
			expect((await post(payload)).statusCode).toBe(400);
			expect(await prisma.huntDispatchControl.findUnique({ where: { id: 1 } })).toBeNull();
			expect(trigger).not.toHaveBeenCalled();
			expect(posts).toHaveLength(0);
		},
	);

	it("admits omitted/valid Missing and scoped Upgrade under the same allowance", async () => {
		expect((await post()).statusCode).toBe(200);
		expect((await post({ type: "missing" })).statusCode).toBe(200);
		expect((await post({ type: "upgrade" })).statusCode).toBe(200);
		const binding = expect.objectContaining({
			userId: "owner",
			service: "SONARR",
			configId: expect.any(String),
			connectionGeneration: 0,
		});
		expect(trigger.mock.calls).toEqual([
			[fixtureInstance, "missing", "SONARR", binding],
			[fixtureInstance, "missing", "SONARR", binding],
			[fixtureInstance, "upgrade", "SONARR", binding],
		]);
	});
});
