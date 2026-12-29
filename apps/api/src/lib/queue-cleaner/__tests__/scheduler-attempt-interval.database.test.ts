import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import {
	loadRuntimeSchemaRegistry,
	prepareRuntimeSchemaExecution,
} from "../../backup/runtime-schema-registry.js";
import { SCHEDULER_TICK_MS } from "../constants.js";
import { getQueueCleanerScheduler } from "../scheduler.js";

const executor = vi.hoisted(() => vi.fn());
vi.mock("../cleaner-executor.js", () => ({
	executeQueueCleaner: executor,
	executeEnhancedPreview: vi.fn(),
}));

const prisma = createTestPrismaClient();
const scheduler = getQueueCleanerScheduler();
const app = { prisma } as unknown as FastifyInstance;
const selectors = scheduler as unknown as {
	tick(current: () => boolean): Promise<void>;
	processScheduledCleans(): Promise<void>;
	runClean(instanceId: string): Promise<void>;
};
const minute = 60_000;

beforeAll(async () => {
	const registry = loadRuntimeSchemaRegistry("sqlite");
	const plan = prepareRuntimeSchemaExecution(registry, { provider: "sqlite", tables: [] });
	await plan.execute(async (sql) => {
		await prisma.$executeRawUnsafe(sql);
	});
	await prisma.user.create({ data: { id: "owner", username: "owner" } });
});
afterEach(async () => {
	await scheduler.shutdown();
	vi.restoreAllMocks();
	executor.mockReset();
	vi.useRealTimers();
	await prisma.serviceInstance.deleteMany({ where: { userId: "owner" } });
});
afterAll(async () => prisma.$disconnect());

async function fixture(id: string, dryRunMode = false) {
	await prisma.serviceInstance.create({
		data: {
			id,
			userId: "owner",
			service: "SONARR",
			label: id,
			baseUrl: "https://fixture.invalid",
			encryptedApiKey: "fixture",
			encryptionIv: "fixture",
		},
	});
	await prisma.queueCleanerConfig.create({
		data: {
			instanceId: id,
			enabled: true,
			intervalMins: 30,
			dryRunMode,
			lastRunAt: new Date(Date.now() - 60 * minute),
		},
	});
}

it.each(["running", "error"])(
	"respects a live %s Activity after loss of result persistence, including after restart",
	async (status) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = new Date("2026-12-18T18:05:01.386Z");
		vi.setSystemTime(start);
		const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
		await scheduler.initialize(app);
		await fixture("unconfirmed");
		await fixture("peer");
		const log = await prisma.queueCleanerLog.create({
			data: {
				instanceId: "unconfirmed",
				status,
				isDryRun: false,
				startedAt: start,
				...(status === "error" ? { durationMs: 5700, completedAt: new Date(+start + 5700) } : {}),
			},
		});
		vi.setSystemTime(+start + minute);
		await selectors.processScheduledCleans();
		expect(clean.mock.calls.map(([id]) => id)).toEqual(["peer"]);
		expect(await prisma.queueCleanerLog.findUnique({ where: { id: log.id } })).toEqual(log);
		await scheduler.shutdown();
		await scheduler.initialize(app);
		clean.mockClear();
		vi.setSystemTime(+start + 30 * minute - 1);
		await selectors.processScheduledCleans();
		expect(clean.mock.calls.map(([id]) => id)).toEqual(["peer"]);
		expect(
			await prisma.queueCleanerConfig.findUniqueOrThrow({ where: { instanceId: "unconfirmed" } }),
		).toMatchObject({ lastRunAt: new Date(+start - 60 * minute) });
		const interrupted = await prisma.queueCleanerLog.findUniqueOrThrow({ where: { id: log.id } });
		expect(interrupted.status).toBe("error");
		clean.mockClear();
		vi.setSystemTime(+start + 30 * minute);
		await selectors.processScheduledCleans();
		expect(clean.mock.calls.map(([id]) => id).sort()).toEqual(["peer", "unconfirmed"]);
	},
);

it("keeps explicit previews and ordinary scheduled work independent of unconfirmed live checks", async () => {
	const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
	await scheduler.initialize(app);
	for (const id of ["dry-log", "dry-config", "skipped", "due", "not-due"])
		await fixture(id, id === "dry-config");
	await prisma.queueCleanerLog.createMany({
		data: [
			{ instanceId: "dry-log", status: "error", isDryRun: true },
			{ instanceId: "dry-config", status: "error", isDryRun: false },
			{ instanceId: "skipped", status: "skipped", isDryRun: false },
		],
	});
	await prisma.queueCleanerConfig.update({
		where: { instanceId: "not-due" },
		data: { lastRunAt: new Date() },
	});
	await selectors.processScheduledCleans();
	expect(clean.mock.calls.map(([id]) => id).sort()).toEqual([
		"dry-config",
		"dry-log",
		"due",
		"skipped",
	]);
});

it("uses the scheduler's persisted start when an entered clean fails and no result advances the clock", async () => {
	await scheduler.initialize(app);
	await fixture("entered");
	executor.mockRejectedValue(new Error("synthetic executor failure"));
	await selectors.processScheduledCleans();
	expect(executor).toHaveBeenCalledTimes(1);
	const row = await prisma.queueCleanerLog.findFirstOrThrow({ where: { instanceId: "entered" } });
	expect(row).toMatchObject({ status: "error", isDryRun: false, startedAt: expect.any(Date) });
	await selectors.processScheduledCleans();
	expect(executor).toHaveBeenCalledTimes(1);
	expect(await prisma.queueCleanerLog.findMany({ where: { instanceId: "entered" } })).toEqual([
		row,
	]);
});

it("treats an ambiguous non-dry error conservatively for scheduling without blocking explicit manual work", async () => {
	await scheduler.initialize(app);
	await fixture("uncertain");
	await prisma.queueCleanerLog.create({
		data: { instanceId: "uncertain", status: "error", isDryRun: false, completedAt: new Date() },
	});
	const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
	await selectors.processScheduledCleans();
	expect(clean).not.toHaveBeenCalled();
	expect(await scheduler.triggerManualClean("uncertain")).toMatchObject({ triggered: true });
	expect(clean).toHaveBeenCalledWith("uncertain");
});

it("withholds the affected clean on a failed Activity read, reports the tick failure and releases ownership", async () => {
	await scheduler.initialize(app);
	await fixture("first");
	await fixture("second");
	const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
	const read = vi
		.spyOn(prisma.queueCleanerLog, "findMany")
		.mockRejectedValueOnce(new Error("private database detail"));
	await expect(selectors.processScheduledCleans()).rejects.toThrow(
		/^Queue Cleaner scheduled Activity check failed$/,
	);
	const blocked = read.mock.calls[0]?.[0]?.where?.instanceId;
	expect(["first", "second"]).toContain(blocked);
	expect(clean.mock.calls.map(([id]) => id)).toEqual([blocked === "first" ? "second" : "first"]);
	clean.mockClear();
	await selectors.processScheduledCleans();
	expect(clean.mock.calls.map(([id]) => id).sort()).toEqual(["first", "second"]);
});

it("keeps the instance reserved through the read and drops a stale tick after stop and restart", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	await scheduler.initialize(app);
	await fixture("delayed");
	const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
	let resume!: () => void;
	const gate = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let signal!: () => void;
	const reading = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const read = vi.spyOn(prisma.queueCleanerLog, "findMany").mockImplementationOnce(() => {
		signal();
		return gate.then(() => []) as ReturnType<typeof prisma.queueCleanerLog.findMany>;
	});
	scheduler.start(app);
	const tick = vi.spyOn(selectors, "processScheduledCleans");
	vi.advanceTimersByTime(SCHEDULER_TICK_MS);
	try {
		await reading;
		await selectors.processScheduledCleans();
		expect(read).toHaveBeenCalledTimes(1);
		expect(await scheduler.triggerManualClean("delayed")).toMatchObject({ triggered: false });
		scheduler.stop();
		scheduler.start(app);
	} finally {
		resume();
		await tick.mock.results[0]?.value;
	}
	expect(clean).not.toHaveBeenCalled();
	await selectors.processScheduledCleans();
	expect(clean).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
	"keeps the timer's generation across strike decay (restart %s)",
	async (restart) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		await scheduler.initialize(app);
		await fixture("after-decay");
		const tick = vi.spyOn(selectors, "tick");
		const clean = vi.spyOn(selectors, "runClean").mockResolvedValue(undefined);
		const read = vi.spyOn(prisma.queueCleanerConfig, "findMany").mockImplementationOnce(() => {
			scheduler.stop();
			if (restart) scheduler.start(app);
			return Promise.resolve([]) as ReturnType<typeof prisma.queueCleanerConfig.findMany>;
		});
		scheduler.start(app);
		vi.advanceTimersByTime(SCHEDULER_TICK_MS);
		expect(tick).toHaveBeenCalledTimes(1);
		await tick.mock.results[0]?.value;
		expect(read.mock.calls[0]?.[0]?.where).toEqual({ strikeSystemEnabled: true });
		expect(clean).not.toHaveBeenCalled();
	},
);

it.each([
	["dry run switched to live", { dryRunMode: false }],
	["interval increased", { intervalMins: 120 }],
	["scheduler disabled", { enabled: false }],
	["instance owner changed", { instance: { userId: "other-owner" } }],
	["config replaced", { id: "replacement" }],
	["another result recorded", { lastRunAt: new Date() }],
] as const)("drops a stale selection before creating Activity when %s", async (_, change) => {
	await scheduler.initialize(app);
	await fixture("changed", "dryRunMode" in change);
	const row = await prisma.queueCleanerConfig.findUniqueOrThrow({
		where: { instanceId: "changed" },
		include: { instance: true },
	});
	const fresh = vi
		.spyOn(prisma.queueCleanerConfig, "findUnique")
		.mockResolvedValueOnce({ ...row, ...change });
	const create = vi
		.spyOn(prisma.queueCleanerLog, "create")
		.mockRejectedValue(new Error("unexpected clean"));
	await selectors.processScheduledCleans();
	expect(fresh).toHaveBeenCalledTimes(1);
	expect(create).not.toHaveBeenCalled();
});
