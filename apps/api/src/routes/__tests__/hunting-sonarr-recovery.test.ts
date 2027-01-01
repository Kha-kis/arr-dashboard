import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerProtectedRoutes } from "../../bootstrap/protected-routes.js";
import { envSchema } from "../../config/env.js";
import { createTestPrismaClient } from "../../lib/__tests__/test-prisma.js";
import { ArrClientFactory } from "../../lib/arr/client-factory.js";
import { Encryptor } from "../../lib/auth/encryption.js";
import { requireRestoreRuntimeDestination } from "../../lib/backup/restore-runtime-admission.js";
import {
	loadRuntimeSchemaRegistry,
	prepareRuntimeSchemaExecution,
} from "../../lib/backup/runtime-schema-registry.js";
import { huntSonarrBlockingClaims } from "../../lib/hunting/hunt-dispatch-target.js";
import { writeHuntRestoreHold } from "../../lib/hunting/hunt-restore-hold.js";
import { reserveSonarrMissingRead } from "../../lib/hunting/hunt-sonarr-admission.js";
import { readSonarrMissingDispatchWitness } from "../../lib/hunting/hunt-sonarr-witness.js";
import { getHuntingScheduler } from "../../lib/hunting/scheduler.js";
import { getSonarrMissingAvailability } from "../../lib/hunting/sonarr-missing-run.js";
import {
	createInjectAuthenticated,
	registerTestErrorHandler,
	setupAuthInjection,
} from "./test-helpers.js";

// Keep the actual authenticated group guard and isolate unrelated route groups.
vi.mock("../route-manifest.js", async () => ({
	PROTECTED_ROUTE_GROUPS: [
		{ prefix: "/api", register: (await import("../hunting.js")).registerHuntingRoutes },
	],
}));

vi.mock("../../lib/backup/restore-runtime-admission.js", async (original) => ({
	...(await original<typeof import("../../lib/backup/restore-runtime-admission.js")>()),
	requireRestoreRuntimeDestination: vi.fn(),
	assertRestoreRuntimeOperation: vi.fn(),
	assertRestoreRuntimeTicket: vi.fn(),
}));

const owner = "user-1";
const hour = 3_600_000;
const encryptor = new Encryptor("31".repeat(32));
const endpoint = "/api/hunting/sonarr-recovery/";
const schema = new Database(":memory:");

describe("owner-confirmed Sonarr Hunting recovery", () => {
	let directory: string;
	let db: ReturnType<typeof createTestPrismaClient>;
	let app: FastifyInstance;
	let request: ReturnType<typeof createInjectAuthenticated>;
	let destination: string;
	let tag: string;
	let status: unknown;
	let tags: () => Promise<Response>;
	const raw = vi.fn(async (_instance: { id: string }, path: string, _options: unknown) => {
		if (path === "/api/v3/system/status") return Response.json(status);
		if (path === "/api/v3/tag") return tags();
		throw new Error("Unexpected provider request");
	});
	const control = () => db.huntDispatchControl.findUniqueOrThrow({ where: { id: 1 } });
	const prepare = (id: string) => getSonarrMissingAvailability(app, { id, userId: owner }, true);
	const start = (id = "tv") => request("POST", endpoint + id, { body: { action: "challenge" } });
	const confirm = (challengeId: string, id = "tv") =>
		request("POST", endpoint + id, {
			body: { action: "confirm", challengeId, confirm: "re-enroll-sonarr" },
		});
	async function challenge(id = "tv") {
		const response = await start(id);
		expect(response.statusCode).toBe(200);
		expect(response.headers["cache-control"]).toContain("no-store");
		const body = response.json();
		expect(body.tag).toMatch(/^arr-hunt-[0-9a-f]{32}$/);
		expect(body.challengeId).toMatch(/^[0-9a-f]{32}$/);
		tag = body.tag;
		return body.challengeId as string;
	}
	async function save(id: string) {
		const key = encryptor.encrypt("synthetic-key");
		return db.serviceInstance.create({
			data: {
				id,
				userId: owner,
				service: "SONARR",
				label: id,
				enabled: true,
				baseUrl: "https://new.invalid",
				encryptedApiKey: key.value,
				encryptionIv: key.iv,
				huntConfig: { create: {} },
			},
		});
	}
	const move = () =>
		db.serviceInstance.update({
			where: { id: "tv" },
			data: { baseUrl: "https://moved.invalid", connectionGeneration: { increment: 1 } },
		});
	async function recreate() {
		await db.serviceInstance.delete({ where: { id: "tv" } });
		await save("new");
	}
	async function settled() {
		const row = await control();
		const now = BigInt(Date.now());
		const claim = await db.huntDispatchClaim.create({
			data: {
				operationId: randomUUID(),
				ownerId: owner,
				instanceId: "tv",
				provider: "SONARR",
				incarnation: destination,
				authorityEpoch: row.authorityEpoch,
				connectionWitness: row.boundConnectionWitness!,
				policyWitness: "b".repeat(64),
				target: "EPISODE",
				seriesId: 7,
				seasonNumber: 2,
				episodeId: 8,
				phase: "ACKNOWLEDGED",
				reservedAtMs: now,
				markedAtMs: now,
				acknowledgedAtMs: now,
				providerCommandId: 79,
				providerStatus: "queued",
			},
		});
		await db.huntDispatchControl.update({
			where: { id: 1 },
			data: { reservedReads: 12, reservedOffers: 1 },
		});
		return claim;
	}
	beforeAll(async () => {
		await prepareRuntimeSchemaExecution(loadRuntimeSchemaRegistry("sqlite"), {
			provider: "sqlite",
			tables: [],
		}).execute(async (sql) => {
			schema.exec(sql);
		});
	});
	afterAll(() => schema.close());
	beforeEach(async () => {
		destination = randomUUID();
		vi.mocked(requireRestoreRuntimeDestination).mockResolvedValue(destination);
		raw.mockClear();
		status = { appName: "Sonarr", version: "5.0.0.3190" };
		tag = "";
		tags = async () =>
			Response.json([
				{ id: 1, label: "regular" },
				{ id: 2, label: tag },
			]);
		directory = await mkdtemp(join(tmpdir(), "hunt-recovery-"));
		const file = join(directory, "test.db");
		await schema.backup(file);
		db = createTestPrismaClient(file);
		await db.user.create({ data: { id: owner, username: "synthetic" } });
		vi.useFakeTimers({ toFake: ["Date", "performance"] });
		await boot();
		await save("tv");
		expect((await prepare("tv")).reason).toContain("quiet window");
		vi.advanceTimersByTime(hour + 1);
		expect(await prepare("tv")).toEqual({ used: 0 });
	});
	async function boot(approval?: string, userId = owner) {
		app = Fastify();
		app.decorate(
			"config",
			envSchema.parse({ NODE_ENV: "test", HUNT_SONARR_RECOVERY_APPROVAL: approval }),
		);
		setupAuthInjection(app, { id: userId, username: "admin" });
		registerTestErrorHandler(app);
		app.decorate("prisma", db);
		app.decorate("encryptor", encryptor);
		app.decorate("huntingSchedulerEnabled", true);
		app.decorate("restoreRuntime", {
			runIndependentOperation: (fn: () => unknown) => fn(),
		} as unknown as FastifyInstance["restoreRuntime"]);
		app.decorate("arrClientFactory", {
			rawRequest: raw,
		} as unknown as FastifyInstance["arrClientFactory"]);
		registerProtectedRoutes(app);
		await app.ready();
		request = createInjectAuthenticated(app);
	}
	async function restart(approval?: string, userId = owner) {
		await app.close();
		await db.$disconnect();
		db = createTestPrismaClient(join(directory, "test.db"));
		await boot(approval, userId);
	}
	afterEach(async () => {
		vi.useRealTimers();
		await app.close();
		await db.$disconnect();
		await rm(directory, { recursive: true, force: true });
	});

	async function approvalRequest() {
		const result = await start("new");
		expect(result.statusCode).toBe(409);
		expect(result.headers["cache-control"]).toContain("no-store");
		expect(result.json()).not.toHaveProperty("tag");
		expect(result.json()).not.toHaveProperty("challengeId");
		const { deploymentApproval, approvalExpiresAt } = result.json();
		expect(deploymentApproval).toMatch(/^v1\.\d{13}\.[0-9a-f]{64}$/);
		expect(approvalExpiresAt).toBe(new Date(Date.now() + 15 * 60_000).toISOString());
		return deploymentApproval as string;
	}

	it("requires a scoped startup approval and independent live proof after a read-only legacy attempt", async () => {
		const original = await readSonarrMissingDispatchWitness(db, owner, "tv");
		const initial = await control();
		await reserveSonarrMissingRead(
			db,
			{
				incarnation: destination,
				authorityEpoch: initial.authorityEpoch,
				instanceId: "tv",
				ownerId: owner,
				connectionWitness: original!.connectionWitness,
				policyWitness: original!.policyWitness,
				origin: "manual",
				operationDeadline: performance.now() + 15000,
			},
			initial.budgetResetAtMs!,
		);
		const before = await control();
		expect(before).toMatchObject({ reservedReads: 1, reservedOffers: 0 });
		await recreate();
		const grant = await approvalRequest();
		expect(await control()).toEqual(before);
		expect(
			(
				await request("POST", `${endpoint}new`, {
					body: { action: "challenge", deploymentApproval: grant },
				})
			).statusCode,
		).toBe(400);
		app.config.HUNT_SONARR_RECOVERY_APPROVAL = grant;
		expect((await start("new")).statusCode).toBe(409);
		expect(raw).not.toHaveBeenCalled();
		await restart(grant);
		const ticket = await challenge("new");
		expect(await control()).toEqual(before);
		expect(raw).not.toHaveBeenCalled();
		const result = await Promise.all([confirm(ticket, "new"), confirm(ticket, "new")]);
		expect(result.map((r) => r.statusCode).sort()).toEqual([200, 409]);
		expect(result.find((r) => r.statusCode === 200)?.json()).toEqual({
			state: "HELD",
			queued: false,
			nextEligibleAt: new Date(Date.now() + hour).toISOString(),
		});
		const held = await control();
		const current = await readSonarrMissingDispatchWitness(db, owner, "new");
		expect(held).toEqual({
			...before,
			state: "HELD",
			authorityEpoch: before.authorityEpoch + 1n,
			protocolVersion: 4,
			boundInstanceId: "new",
			boundConnectionWitness: current!.connectionWitness,
			budgetResetAtMs: BigInt(Date.now() + hour),
		});
		expect(await db.huntDispatchClaim.count()).toBe(0);
		expect(await db.huntMovieDispatchClaim.count()).toBe(0);
		expect(raw.mock.calls.map(([, path]) => path)).toEqual([
			"/api/v3/system/status",
			"/api/v3/tag",
		]);
		expect(JSON.stringify(raw.mock.calls)).not.toContain(grant);
		await restart(grant);
		expect((await start("new")).statusCode).toBe(409);
		expect((await confirm(ticket, "new")).statusCode).toBe(409);
		expect((await prepare("new")).used).toBeNull();
		expect(await control()).toEqual(held);
		expect(raw).toHaveBeenCalledTimes(2);
	});

	it.each(["tampered", "too old", "future", "withdrawn", "monotonic expiry"] as const)(
		"withholds a %s deployment approval before any read",
		async (mode) => {
			await recreate();
			let approval = await approvalRequest();
			if (mode === "tampered")
				approval = approval.slice(0, -1) + (approval.endsWith("0") ? "1" : "0");
			if (mode === "too old") vi.advanceTimersByTime(900_000);
			if (mode === "future") vi.setSystemTime(Date.now() - 1);
			await restart(mode === "withdrawn" ? undefined : approval);
			if (mode === "monotonic expiry") {
				const wall = Date.now();
				vi.advanceTimersByTime(900_000);
				vi.setSystemTime(wall);
			}
			if (mode === "future") vi.advanceTimersByTime(1);
			const result = await start("new");
			expect(result.statusCode).toBe(409);
			expect(result.json()).not.toHaveProperty("tag");
			expect(raw).not.toHaveBeenCalled();
		},
	);

	it.each([
		"account",
		"saved URL",
		"policy",
		"old binding",
		"epoch",
		"read count",
		"installation",
	] as const)("requires a new startup approval after a change to the %s", async (mode) => {
		await recreate();
		const approval = await approvalRequest();
		if (mode === "account") {
			await db.user.update({ where: { id: owner }, data: { id: "replacement" } });
		}
		if (mode === "saved URL")
			await db.serviceInstance.update({
				where: { id: "new" },
				data: { baseUrl: "https://different.invalid" },
			});
		if (mode === "policy") {
			const config = await db.huntConfig.findUniqueOrThrow({ where: { instanceId: "new" } });
			await db.huntConfig.update({
				where: { instanceId: "new" },
				data: { hourlyApiCap: 150, updatedAt: config.updatedAt },
			});
		}
		if (mode === "old binding")
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { boundConnectionWitness: "f".repeat(64) },
			});
		if (mode === "epoch")
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { authorityEpoch: { increment: 1n } },
			});
		if (mode === "read count")
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { reservedReads: 1 },
			});
		if (mode === "installation") {
			const replacement = randomUUID();
			vi.mocked(requireRestoreRuntimeDestination).mockResolvedValue(replacement);
			await db.huntDispatchControl.update({ where: { id: 1 }, data: { incarnation: replacement } });
		}
		const before = await control();
		await restart(approval, mode === "account" ? "replacement" : owner);
		const result = await start("new");
		expect(result.statusCode).toBe(409);
		expect(result.json().error).toContain("Deployment approval");
		expect(result.json()).not.toHaveProperty("tag");
		expect(raw).not.toHaveBeenCalled();
		expect(await control()).toEqual(before);
	});

	it.each([
		"locked",
		"password change",
		"spent offer",
		"older receipt",
		"other cursor",
		"mixed cursor",
		"Restore",
		"alias",
	] as const)("does not propose fresh host approval for %s", async (mode) => {
		if (mode === "older receipt") {
			await settled();
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { authorityEpoch: { increment: 1n }, reservedOffers: 0 },
			});
		}
		await recreate();
		if (mode === "alias") await save("peer");
		if (mode === "locked")
			await db.user.update({
				where: { id: owner },
				data: { lockedUntil: new Date(Date.now() + hour) },
			});
		if (mode === "password change")
			await db.user.update({ where: { id: owner }, data: { mustChangePassword: true } });
		if (mode === "spent offer")
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { reservedReads: 3, reservedOffers: 1 },
			});
		if (mode === "Restore")
			await db.$transaction((tx) => writeHuntRestoreHold(tx, destination, "restored"));
		if (mode === "other cursor" || mode === "mixed cursor") {
			const cursor = {
				instanceId: "other",
				incarnation: destination,
				authorityEpoch: 1n,
				connectionWitness: "e".repeat(64),
				policyWitness: "b".repeat(64),
				scope: "CATALOG" as const,
				afterId: 1,
				throughId: 2,
			};
			if (mode === "other cursor")
				await db.huntDispatchCursor.create({ data: { ...cursor, seriesId: 0 } });
			else
				await db.huntModeCursor.create({
					data: { ...cursor, provider: "RADARR", ownerId: owner, mode: "MISSING", scopeId: 0 },
				});
		}
		const before = await control();
		const result = await start("new");
		expect(result.statusCode).toBe(409);
		expect(result.json()).not.toHaveProperty("deploymentApproval");
		expect(result.json()).not.toHaveProperty("tag");
		expect(raw).not.toHaveBeenCalled();
		expect(await control()).toEqual(before);
	});

	it.each(["expiry", "lost proof", "missing tag", "new claim", "account lock", "Restore"] as const)(
		"blocks %s after deployment approval and preserves the intervening evidence",
		async (mode) => {
			await recreate();
			const approval = await approvalRequest();
			await restart(approval);
			if (mode === "expiry") vi.advanceTimersByTime(899_999);
			const ticket = await challenge("new");
			if (mode === "lost proof") await restart(approval);
			let before = await control();
			tags = async () => {
				if (mode === "expiry") vi.advanceTimersByTime(1);
				if (mode === "new claim") await settled();
				if (mode === "account lock")
					await db.user.update({
						where: { id: owner },
						data: { lockedUntil: new Date(Date.now() + hour) },
					});
				if (mode === "Restore")
					await db.$transaction((tx) => writeHuntRestoreHold(tx, destination, "restore"));
				before = await control();
				return Response.json(mode === "missing tag" ? [] : [{ id: 1, label: tag }]);
			};
			expect((await confirm(ticket, "new")).statusCode).toBe(409);
			expect((await confirm(ticket, "new")).statusCode).toBe(409);
			expect(raw).toHaveBeenCalledTimes(mode === "lost proof" ? 0 : 2);
			expect(await db.huntDispatchClaim.count()).toBe(mode === "new claim" ? 1 : 0);
			expect(await control()).toEqual(before);
		},
	);

	it("keeps the healthy binding active but withholds a URL change and a recreated ID before any read", async () => {
		const before = await control();
		await db.serviceInstance.update({ where: { id: "tv" }, data: { label: "renamed" } });
		expect(await prepare("tv")).toEqual({ used: 0 });
		await move();
		expect((await prepare("tv")).reason).toContain("retarget");
		await recreate();
		expect((await prepare("new")).reason).toContain("different saved connection");
		expect(await control()).toEqual(before);
		expect(raw).not.toHaveBeenCalled();
	});

	it.each(["moved", "recreated"])(
		"re-enrolls the %s connection only into a fresh quiet window, retaining spend and history",
		async (kind) => {
			const original = await readSonarrMissingDispatchWitness(db, owner, "tv");
			const claim = await settled();
			const before = await control();
			const id = kind === "moved" ? "tv" : "new";
			if (kind === "moved") await move();
			else await recreate();
			const saved = await db.serviceInstance.findUniqueOrThrow({ where: { id } });
			const config = await db.huntConfig.findUniqueOrThrow({ where: { instanceId: id } });
			const current = await readSonarrMissingDispatchWitness(db, owner, id);
			const ticket = await challenge(id);
			expect(raw).not.toHaveBeenCalled();
			expect(await control()).toEqual(before);
			vi.advanceTimersByTime(30_000);
			const result = await confirm(ticket, id);
			expect(result.statusCode).toBe(200);
			expect(result.json()).toEqual({
				state: "HELD",
				queued: false,
				nextEligibleAt: new Date(Date.now() + hour).toISOString(),
			});
			expect(
				raw.mock.calls.map(([instance, path, options]) => [instance.id, path, options]),
			).toEqual(
				["/api/v3/system/status", "/api/v3/tag"].map((path) => [
					id,
					path,
					expect.objectContaining({
						method: "GET",
						redirect: "error",
						headers: { "Cache-Control": "no-cache, no-store" },
					}),
				]),
			);
			expect(JSON.stringify(raw.mock.calls)).not.toContain(tag);
			const held = await control();
			expect(held).toEqual({
				...before,
				protocolVersion: 4,
				state: "HELD",
				authorityEpoch: before.authorityEpoch + 1n,
				boundInstanceId: id,
				boundConnectionWitness: current!.connectionWitness,
				budgetResetAtMs: BigInt(Date.now() + hour),
			});
			expect(await db.huntDispatchClaim.findMany()).toEqual([claim]);
			expect(await db.serviceInstance.findUnique({ where: { id } })).toEqual(saved);
			expect(await db.huntConfig.findUnique({ where: { instanceId: id } })).toEqual(config);
			expect((await confirm(ticket, id)).statusCode).toBe(409);
			expect(
				(await request("POST", `/api/hunting/trigger/${id}`, { body: { type: "missing" } })).json(),
			).toMatchObject({ queued: false });
			await expect(
				reserveSonarrMissingRead(
					db,
					{
						incarnation: destination,
						authorityEpoch: before.authorityEpoch,
						ownerId: owner,
						instanceId: "tv",
						origin: "manual",
						operationDeadline: performance.now() + 15000,
						connectionWitness: original!.connectionWitness,
						policyWitness: original!.policyWitness,
					},
					before.budgetResetAtMs!,
				),
			).rejects.toThrow("authority unavailable");
			vi.advanceTimersByTime(hour - 1);
			expect((await prepare(id)).used).toBeNull();
			expect(await control()).toEqual(held);
			vi.advanceTimersByTime(1);
			expect(await prepare(id)).toEqual({ used: 0 });
			expect((await control()).authorityEpoch).toBe(before.authorityEpoch + 2n);
			expect(
				await db.huntDispatchClaim.findFirst({
					where: huntSonarrBlockingClaims(claim, BigInt(Date.now() + 72 * hour), 1, {
						ownerId: owner,
						instanceId: id,
						incarnation: destination,
						connectionWitness: current!.connectionWitness,
					}),
				}),
			).toEqual(claim);
			expect(raw).toHaveBeenCalledTimes(2);
		},
	);
	it("supports the documented configuration and manual entry after a move without activating on status", async () => {
		await move();
		await db.huntConfig.delete({ where: { instanceId: "tv" } });
		expect((await start()).statusCode).toBe(409);
		const configured = await request("POST", "/api/hunting/configs", {
			body: { instanceId: "tv" },
		});
		expect(configured.statusCode).toBe(201);
		expect(configured.json()).toMatchObject({
			huntMissingEnabled: false,
			huntUpgradesEnabled: false,
		});
		const manual = vi.spyOn(getHuntingScheduler(), "triggerManualHunt").mockReturnValue({
			queued: false,
			message: "Synthetic scheduler boundary",
		});
		try {
			const trigger = () =>
				request("POST", "/api/hunting/trigger/tv", { body: { type: "missing" } });
			const response = await confirm(await challenge());
			expect(response.statusCode).toBe(200);
			expect(manual).not.toHaveBeenCalled();
			const held = await control();
			expect((await trigger()).statusCode).toBe(429);
			expect(manual).not.toHaveBeenCalled();
			vi.advanceTimersByTime(hour);
			const readOnly = await request("GET", "/api/hunting/status");
			expect(readOnly.statusCode).toBe(200);
			expect(readOnly.json().instances[0]).toMatchObject({
				instanceId: "tv",
				missingHoldReason: expect.stringContaining("quiet window"),
				upgradeHoldReason: expect.stringContaining("quiet window"),
			});
			expect(await control()).toEqual(held);
			expect((await trigger()).json()).toEqual({
				message: "Synthetic scheduler boundary",
				queued: false,
			});
			expect(manual).toHaveBeenCalledTimes(1);
			expect(await control()).toMatchObject({ state: "ACTIVE", protocolVersion: 4 });
			expect(raw).toHaveBeenCalledTimes(2);
		} finally {
			manual.mockRestore();
		}
	});

	it("rejects an unusable saved credential even if the transport double returns the tag", async () => {
		const key = encryptor.encrypt("  ");
		await db.serviceInstance.update({
			where: { id: "tv" },
			data: {
				connectionGeneration: 1,
				encryptedApiKey: key.value,
				encryptionIv: key.iv,
			},
		});
		const before = await control();
		expect((await confirm(await challenge())).statusCode).toBe(409);
		expect(await control()).toEqual(before);
		expect(raw).toHaveBeenCalledTimes(2);
	});

	it("fences a restarted singleton writer even if it reads the newly active binding", async () => {
		await move();
		const ticket = await challenge();
		expect((await confirm(ticket)).statusCode).toBe(200);
		vi.advanceTimersByTime(hour);
		expect(await prepare("tv")).toEqual({ used: 0 });
		const active = await control();
		const current = await readSonarrMissingDispatchWitness(db, owner, "tv");
		const singleton = {
			incarnation: destination,
			authorityEpoch: active.authorityEpoch,
			ownerId: owner,
			instanceId: "tv",
			origin: "manual" as const,
			operationDeadline: performance.now() + 15000,
			connectionWitness: current!.connectionWitness,
			policyWitness: current!.policyWitness,
		};
		await expect(reserveSonarrMissingRead(db, singleton, active.budgetResetAtMs!)).rejects.toThrow(
			"authority unavailable",
		);
		expect(await control()).toEqual(active);
		await reserveSonarrMissingRead(
			db,
			{ ...singleton, controlId: 1, protocolVersion: 4 },
			active.budgetResetAtMs!,
		);
		expect(await control()).toEqual({ ...active, reservedReads: 1 });
		expect(raw).toHaveBeenCalledTimes(2);
	});

	it.each(["contradictory prior epoch", "impossible spend"])(
		"preserves the hold for %s despite a current owner receipt",
		async (kind) => {
			const claim = await settled();
			if (kind === "contradictory prior epoch") {
				expect(claim.authorityEpoch).toBeGreaterThan(1n);
				await db.huntDispatchClaim.create({
					data: {
						...claim,
						operationId: randomUUID(),
						authorityEpoch: claim.authorityEpoch - 1n,
						connectionWitness: "c".repeat(64),
					},
				});
			} else {
				await db.huntDispatchControl.update({ where: { id: 1 }, data: { reservedReads: 0 } });
			}
			await recreate();
			const before = await control();
			expect((await start("new")).statusCode).toBe(409);
			expect(await control()).toEqual(before);
			expect(raw).not.toHaveBeenCalled();
		},
	);

	it("rejects unauthenticated requests, extra target fields and missing explicit confirmation", async () => {
		await move();
		const url = `${endpoint}tv`;
		expect(
			(await app.inject({ method: "POST", url, payload: { action: "challenge" } })).statusCode,
		).toBe(401);
		expect(
			(await request("POST", url, { body: { action: "challenge", ownerId: owner } })).statusCode,
		).toBe(400);
		const challengeId = await challenge();
		expect(
			(await request("POST", url, { body: { action: "confirm", challengeId } })).statusCode,
		).toBe(400);
		expect((await confirm(challengeId, "wrong")).statusCode).toBe(409);
		expect((await confirm(challengeId)).statusCode).toBe(409);
		expect(raw).not.toHaveBeenCalled();
	});

	it("retires superseded and expired challenges without a provider request", async () => {
		await move();
		const first = await challenge();
		const second = await challenge();
		expect(first).not.toBe(second);
		expect((await confirm(first)).statusCode).toBe(409);
		vi.advanceTimersByTime(300_000);
		expect((await confirm(second)).statusCode).toBe(409);
		expect(raw).not.toHaveBeenCalled();
	});

	it("serializes racing confirmations and consumes a proof exactly once", async () => {
		await move();
		const ticket = await challenge();
		const result = await Promise.all([confirm(ticket), confirm(ticket)]);
		expect(result.map((r) => r.statusCode).sort()).toEqual([200, 409]);
		expect(raw).toHaveBeenCalledTimes(2);
		expect((await start()).statusCode).toBe(409);
	});

	it.each([
		"intact",
		"disabled",
		"orphan",
		"alias",
		"multiple users",
		"foreign",
		"movie slot",
		"multiple slots",
		"Restore",
		"destination",
		"schedule",
		"exhausted",
		"no reset",
		"untracked spend",
	] as const)("withholds %s before issuing a proof", async (kind) => {
		if (kind !== "intact") await move();
		if (kind === "disabled")
			await db.serviceInstance.update({ where: { id: "tv" }, data: { enabled: false } });
		if (kind === "orphan") await recreate();
		if (kind === "alias") {
			await save("alias");
			await db.serviceInstance.update({ where: { id: "alias" }, data: { enabled: false } });
		}
		if (kind === "multiple users" || kind === "foreign") {
			await db.user.create({ data: { id: "other", username: "other" } });
			if (kind === "foreign")
				await db.serviceInstance.update({ where: { id: "tv" }, data: { userId: "other" } });
		}
		if (kind === "movie slot")
			await db.huntDispatchControl.update({ where: { id: 1 }, data: { protocolVersion: 4 } });
		if (kind === "multiple slots")
			await db.huntDispatchControl.create({ data: { ...(await control()), id: 2 } });
		if (kind === "Restore")
			await db.$transaction((tx) => writeHuntRestoreHold(tx, destination, "restore"));
		if (kind === "destination")
			vi.mocked(requireRestoreRuntimeDestination).mockResolvedValue("other-installation");
		if (kind === "schedule")
			await db.huntConfig.update({
				where: { instanceId: "tv" },
				data: { huntUpgradesEnabled: true },
			});
		if (kind === "exhausted")
			await db.huntDispatchControl.update({
				where: { id: 1 },
				data: { authorityEpoch: 9223372036854775805n },
			});
		if (kind === "no reset")
			await db.huntDispatchControl.update({ where: { id: 1 }, data: { budgetResetAtMs: null } });
		if (kind === "untracked spend")
			await db.huntDispatchControl.update({ where: { id: 1 }, data: { reservedOffers: 1 } });
		const before = await db.huntDispatchControl.findMany();
		const result = await start(kind === "orphan" ? "new" : "tv");
		expect(result.statusCode).toBe(409);
		expect(result.json()).not.toHaveProperty("tag");
		expect(await db.huntDispatchControl.findMany()).toEqual(before);
		expect(raw).not.toHaveBeenCalled();
	});

	it.each([
		[
			"PREPARED",
			{
				phase: "PREPARED",
				markedAtMs: null,
				acknowledgedAtMs: null,
				providerCommandId: null,
				providerStatus: null,
			},
		],
		[
			"DISPATCH_MARKED",
			{
				phase: "DISPATCH_MARKED",
				acknowledgedAtMs: null,
				providerCommandId: null,
				providerStatus: null,
			},
		],
		["false retirement", { phase: "PROVEN_NOT_OFFERED" }],
		["wrong owner", { ownerId: "other" }],
		["wrong installation", { incarnation: "other" }],
		["future epoch", { authorityEpoch: 8n }],
		["wrong witness", { connectionWitness: "e".repeat(64) }],
		["missing receipt", { providerCommandId: null }],
		["malformed scope", { episodeId: 0 }],
		["invalid time", { acknowledgedAtMs: 1n }],
		["wrong provider", { provider: "RADARR" }],
	] as const)("never clears a %s claim", async (_, data) => {
		const claim = await settled();
		const prior = await db.huntDispatchClaim.update({
			where: { operationId: claim.operationId },
			data,
		});
		await recreate();
		const before = await control();
		expect((await start("new")).statusCode).toBe(409);
		expect(await control()).toEqual(before);
		expect(await db.huntDispatchClaim.findMany()).toEqual([prior]);
		expect(raw).not.toHaveBeenCalled();
	});

	it.each([
		"missing",
		"echo",
		"duplicate",
		"invalid ID",
		"duplicate ID",
		"padded",
		"oversize",
		"redirect",
		"failure",
		"wrong product",
		"unknown version",
	] as const)(
		"refuses %s target evidence without disclosing provider data or permitting replay",
		async (kind) => {
			await move();
			const before = await control();
			const ticket = await challenge();
			if (kind === "wrong product") status = { appName: "Radarr", version: "5.0.0.3190" };
			if (kind === "unknown version") status = { appName: "Sonarr", version: "5.0.0.1" };
			tags = async () => {
				if (kind === "failure") throw new Error("sensitive-provider-detail");
				if (kind === "redirect") return new Response(null, { status: 302 });
				const label =
					kind === "padded"
						? `${tag} `
						: kind === "oversize"
							? "x".repeat(262144)
							: kind === "echo"
								? ticket
								: tag;
				if (kind === "missing") return Response.json([]);
				const rows = [{ id: kind === "invalid ID" ? 0 : 1, label }];
				if (kind === "duplicate ID") rows.push({ id: 1, label: "other" });
				if (kind === "duplicate") rows.push({ id: 2, label });
				return Response.json(rows);
			};
			const result = await confirm(ticket);
			expect(result.statusCode).toBe(409);
			expect(result.body).not.toMatch(
				/sensitive-provider-detail|\.invalid|arr-hunt-|synthetic-key/,
			);
			expect((await confirm(ticket)).statusCode).toBe(409);
			expect(raw).toHaveBeenCalledTimes(
				["wrong product", "unknown version"].includes(kind) ? 1 : 2,
			);
			expect(await control()).toEqual(before);
		},
	);

	it.each([
		"edit",
		"claim",
		"new alias",
		"movie claim",
		"Restore",
		"epoch",
		"spend",
		"expiry",
		"lost runtime",
		"settings",
	] as const)(
		"rechecks %s during the tag read and preserves the intervening state",
		async (kind) => {
			await move();
			const ticket = await challenge();
			let atRead = await control();
			tags = async () => {
				if (kind === "edit") await move();
				if (kind === "claim") await settled();
				if (kind === "new alias") await save("peer");
				if (kind === "movie claim")
					await db.huntMovieDispatchClaim.create({
						data: {
							operationId: randomUUID(),
							incarnation: destination,
							authorityEpoch: 1n,
							ownerId: owner,
							instanceId: "movie",
							provider: "RADARR",
							mode: "MISSING",
							connectionWitness: "d".repeat(64),
							policyWitness: "e".repeat(64),
							movieId: 1,
							tmdbId: 2,
							movieFileId: 0,
							phase: "DISPATCH_MARKED",
							reservedAtMs: 1n,
							markedAtMs: 2n,
						},
					});
				if (kind === "Restore")
					await db.$transaction((tx) => writeHuntRestoreHold(tx, destination, "other"));
				if (kind === "epoch")
					await db.huntDispatchControl.update({
						where: { id: 1 },
						data: { authorityEpoch: { increment: 1n } },
					});
				if (kind === "spend")
					await db.huntDispatchControl.update({
						where: { id: 1 },
						data: { reservedReads: { increment: 1 } },
					});
				if (kind === "expiry") vi.advanceTimersByTime(300_000);
				if (kind === "lost runtime")
					vi.mocked(requireRestoreRuntimeDestination).mockResolvedValue("replacement");
				if (kind === "settings")
					await db.huntConfig.update({
						where: { instanceId: "tv" },
						data: { huntMissingEnabled: true },
					});
				atRead = await control();
				return Response.json([{ id: 1, label: tag }]);
			};
			expect((await confirm(ticket)).statusCode).toBe(409);
			expect(raw).toHaveBeenCalledTimes(2);
			expect(await control()).toEqual(atRead);
			expect(await db.huntMovieDispatchClaim.count()).toBe(kind === "movie claim" ? 1 : 0);
			expect(await db.huntDispatchClaim.count()).toBe(kind === "claim" ? 1 : 0);
		},
	);

	it("uses the saved base path and credentials for two uncached GETs without revealing the challenge", async () => {
		const wire: string[] = [];
		const server = createServer((req, res) => {
			if (
				req.headers["x-api-key"] !== "synthetic-key" ||
				req.headers["cache-control"] !== "no-cache, no-store" ||
				JSON.stringify(req.headers).includes(tag)
			) {
				res.writeHead(400).end();
				return;
			}
			wire.push(`${req.method} ${req.url}`);
			res.setHeader("Content-Type", "application/json");
			res.end(
				JSON.stringify(
					req.url === "/series/api/v3/system/status"
						? { appName: "Sonarr", version: "5.0.0.3190" }
						: [{ id: 19, label: tag }],
				),
			);
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing loopback address");
			await db.serviceInstance.update({
				where: { id: "tv" },
				data: {
					baseUrl: `http://127.0.0.1:${address.port}/series/`,
					connectionGeneration: 2,
				},
			});
			app.arrClientFactory = new ArrClientFactory(encryptor);
			const ticket = await challenge();
			expect((await confirm(ticket)).statusCode).toBe(200);
			expect(wire).toEqual(["GET /series/api/v3/system/status", "GET /series/api/v3/tag"]);
			expect((await control()).state).toBe("HELD");
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});

	it("does not trust a tag read on an intervening change even when the URL matches again", async () => {
		await move();
		const before = await control();
		const ticket = await challenge();
		raw.mockImplementationOnce(async () => {
			await db.serviceInstance.update({
				where: { id: "tv" },
				data: { connectionGeneration: { increment: 2 } },
			});
			return Response.json(status);
		});
		expect((await confirm(ticket)).statusCode).toBe(409);
		expect(raw).toHaveBeenCalledTimes(1);
		expect(await control()).toEqual(before);
	});

	it("retains an exact no-send receipt on recreation, including when the period rolled over", async () => {
		const claim = await settled();
		const retired = await db.huntDispatchClaim.update({
			where: { operationId: claim.operationId },
			data: {
				phase: "PROVEN_NOT_OFFERED",
				providerCommandId: null,
				acknowledgedAtMs: null,
				providerStatus: null,
			},
		});
		await db.huntDispatchControl.update({
			where: { id: 1 },
			data: { reservedOffers: 0, reservedReads: 1 },
		});
		await recreate();
		const ticket = await challenge("new");
		expect((await confirm(ticket, "new")).statusCode).toBe(200);
		expect(await db.huntDispatchClaim.findMany()).toEqual([retired]);
		expect(await control()).toMatchObject({ state: "HELD", reservedOffers: 0, reservedReads: 1 });
	});

	it("does not overlook unresolved work beyond the first page of receipts", async () => {
		const claim = await settled();
		const rows = Array.from({ length: 256 }, (_, i) => ({
			...claim,
			operationId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		}));
		await db.huntDispatchClaim.createMany({ data: rows });
		await db.huntDispatchClaim.update({
			where: { operationId: claim.operationId },
			data: {
				operationId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
				phase: "DISPATCH_MARKED",
				providerCommandId: null,
				acknowledgedAtMs: null,
				providerStatus: null,
			},
		});
		await move();
		expect((await start()).statusCode).toBe(409);
		expect(raw).not.toHaveBeenCalled();
		expect(await db.huntDispatchClaim.count()).toBe(257);
	});

	it("rolls back a failed final update and consumes the proof", async () => {
		await move();
		const before = await control();
		const ticket = await challenge();
		await db.$executeRaw`CREATE TRIGGER fail_recovery AFTER UPDATE OF "boundConnectionWitness" ON "HuntDispatchControl"
      BEGIN SELECT RAISE(ABORT,'private fixture detail'); END`;
		const reply = await confirm(ticket);
		expect(reply.statusCode).toBe(409);
		expect(reply.body).not.toContain("private fixture");
		expect((await confirm(ticket)).statusCode).toBe(409);
		expect(await control()).toEqual(before);
		expect(raw).toHaveBeenCalledTimes(2);
	});

	it("preserves a later boundary and requires a full new monotonic hour", async () => {
		await move();
		const now = Date.now();
		const until = BigInt(now + hour * 2);
		await db.huntDispatchControl.update({ where: { id: 1 }, data: { budgetResetAtMs: until } });
		const ticket = await challenge();
		expect((await confirm(ticket)).statusCode).toBe(200);
		expect((await control()).budgetResetAtMs).toBe(until);
		vi.setSystemTime(now + hour * 2);
		expect((await prepare("tv")).used).toBeNull();
		vi.advanceTimersByTime(hour);
		expect(await prepare("tv")).toEqual({ used: 0 });
	});
});
