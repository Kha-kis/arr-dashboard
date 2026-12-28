import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SqliteSchemaFixture } from "../../__tests__/sqlite-schema-fixture.js";
import { createTestPrismaClient } from "../../__tests__/test-prisma.js";
import { executeLabelSyncRule } from "../execute-rule.js";
import {
	JellyfinMutationRepository,
	recoverLabelSyncMutationAttempts,
} from "../jellyfin-mutation-repository.js";
import { prepareRestoredLabelSyncMutationAttempt } from "../jellyfin-mutation-restore.js";
import { registerLabelSyncMutationAdmission } from "../mutation-admission.js";
import { triggerLabelSyncForItem } from "../trigger-for-item.js";

const sqlite = new SqliteSchemaFixture();
const cleanup: Array<() => Promise<void>> = [];
beforeAll(() => sqlite.initialize(), 60_000);
afterEach(async () => {
	for (const done of cleanup.splice(0).reverse()) await done();
});
afterAll(() => sqlite.dispose());
const rule = {
	id: "rule",
	userId: "owner",
	sourceService: "sonarr",
	sourceTagName: "source",
	sourceInstanceId: "from",
	destService: "sonarr",
	destInstanceId: "to",
	destTagName: "sync",
};
async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "label-library-"));
	const path = join(root, "fixture.db");
	sqlite.copyTo(path);
	cleanup.push(async () => {
		rmSync(root, { force: true, recursive: true });
	});
	const connect = () => {
		const db = createTestPrismaClient(path);
		const unregister = registerLabelSyncMutationAdmission(db, { isOpen: () => true });
		cleanup.push(async () => {
			unregister();
			await db.$disconnect();
		});
		return db;
	};
	const db = connect();
	await db.user.create({ data: { id: "owner", username: "test" } });
	for (const id of ["from", "to", "other"])
		await db.serviceInstance.create({
			data: {
				id,
				userId: "owner",
				label: id,
				service: "SONARR",
				baseUrl: `https://${id}.invalid`,
				encryptedApiKey: "fake",
				encryptionIv: "fake",
			},
		});
	await db.labelSyncRule.create({ data: { ...rule, name: "Test" } });
	await db.restoreRuntimeControl.create({
		data: { id: 1, phase: "running", destinationInstallationId: "installation" },
	});
	const full = { id: 70, tmdbId: 42, title: "One", tags: [] as number[] };
	const create = vi.fn(async () => ({ id: 8, label: "sync" }));
	const update = vi.fn(async (_n: number, item: typeof full) => {
		full.tags = item.tags;
		return full;
	});
	const gate = vi.fn(async () => true);
	const byId = vi.fn(async () => ({ ...full }));
	const list = vi.fn(async () => [{ id: 8, label: "sync" }]);
	const source = { id: 60, tmdbId: 42, title: "One", tags: [4] };
	const sources = [source];
	const destinations = [full];
	const factory = {
		create: ({ id }: { id: string }) =>
			id === "from"
				? {
						tag: { getAll: async () => [{ id: 4, label: "source" }] },
						series: { getAll: async () => sources },
					}
				: {
						tag: { getAll: list, create },
						series: { getAll: async () => destinations, getById: byId, update },
					},
	};
	const deps = {
		arrClientFactory: factory as never,
		encryptor: {} as never,
		log: {
			child() {
				return this;
			},
			warn() {},
			error() {},
			debug() {},
			info() {},
		} as never,
	};
	const trigger = () =>
		triggerLabelSyncForItem({
			...deps,
			prisma: db,
			userId: "owner",
			arrItemId: 60,
			sourceService: "SONARR",
			sourceInstanceId: "from",
			tagName: "source",
			itemType: "series",
			tmdbId: 42,
			eligible: gate,
		});
	const scheduled = (prisma = db, destRule = rule) =>
		executeLabelSyncRule({ ...deps, prisma, rule: destRule });
	return {
		db,
		connect,
		trigger,
		scheduled,
		gate,
		byId,
		list,
		create,
		update,
		full,
		source,
		sources,
		destinations,
	};
}

it.each(["tag", "item"])("rechecks eligibility after the last %s read", async (which) => {
	const f = await fixture();
	if (which === "tag")
		f.list.mockImplementationOnce(async () => {
			f.gate.mockResolvedValue(false);
			return [];
		});
	else
		f.byId.mockImplementationOnce(async () => {
			f.gate.mockResolvedValue(false);
			return f.full;
		});
	await f.trigger();
	expect(f.create).not.toHaveBeenCalled();
	expect(f.update).not.toHaveBeenCalled();
});
it.each(["tag", "item"])(
	"a lost %s response blocks a scheduled send after restart and Restore",
	async (which) => {
		const f = await fixture();
		if (which === "tag") {
			f.list.mockResolvedValue([]);
			f.create.mockRejectedValueOnce(new Error("lost"));
		} else f.update.mockRejectedValueOnce(new Error("lost"));
		await f.trigger();
		const calls = which === "tag" ? f.create : f.update;
		expect(calls).toHaveBeenCalledTimes(1);
		await f.db.$disconnect();
		const cold = f.connect();
		await recoverLabelSyncMutationAttempts(cold);
		await f.scheduled(cold);
		expect(calls).toHaveBeenCalledTimes(1);
		const rows = await cold.labelSyncMutationAttempt.findMany();
		expect(rows).toHaveLength(1);
		const held = prepareRestoredLabelSyncMutationAttempt(rows[0]);
		expect(held.status).toBe("restored-held");
		const restored = await fixture();
		if (which === "tag") restored.list.mockResolvedValue([]);
		await restored.db.labelSyncMutationAttempt.create({ data: held });
		await restored.scheduled();
		expect(restored.update).not.toHaveBeenCalled();
		expect(restored.create).not.toHaveBeenCalled();
	},
);
it("records an observed success and keeps a distinct destination eligible", async () => {
	const f = await fixture();
	f.update.mockRejectedValueOnce(new Error("lost response"));
	await f.trigger();
	const next = { ...rule, id: "other-rule", destInstanceId: "other" };
	await f.db.labelSyncRule.create({ data: { ...next, name: "Other" } });
	expect((await f.scheduled(f.db, next)).status).toBe("success");
	expect(f.update).toHaveBeenCalledTimes(2);
	expect(
		(await f.db.labelSyncMutationAttempt.findMany({ orderBy: { ruleId: "asc" } })).map(
			(a) => a.status,
		),
	).toEqual(["verified", "unknown"]);
});

it.each(["tag", "item"])(
	"reconciles a lost %s reply only from a fresh positive, never by repeating the write",
	async (which) => {
		const f = await fixture();
		if (which === "tag") {
			f.list.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
			f.create.mockImplementationOnce(async () => {
				throw new Error("lost after creation");
			});
		} else {
			f.update.mockImplementationOnce(async (_id, next) => {
				f.full.tags = next.tags;
				throw new Error("lost after update");
			});
		}
		await f.trigger();
		const prior = await f.db.labelSyncMutationAttempt.findFirstOrThrow();
		expect(prior).toMatchObject({ status: "unknown", sendAttemptCount: 1 });
		await f.db.$disconnect();
		const cold = f.connect();
		await recoverLabelSyncMutationAttempts(cold);
		await f.scheduled(cold);
		expect(
			await cold.labelSyncMutationAttempt.findUnique({ where: { id: prior.id } }),
		).toMatchObject({
			status: "verified",
			activeOperationKey: null,
			claimToken: null,
			sendAttemptCount: 1,
			reconcileAttemptCount: 1,
		});
		expect(f.create).toHaveBeenCalledTimes(which === "tag" ? 1 : 0);
		expect(f.update).toHaveBeenCalledTimes(1);
	},
);
it.each(["deleted", "changed-id", "changed-tmdb", "absent-tags", "unsafe-tag", "duplicate-tag"])(
	"does not create a service-wide tag from a stale list entry (%s)",
	async (problem) => {
		const f = await fixture();
		f.list.mockResolvedValue([]);
		if (problem === "deleted") f.byId.mockRejectedValue(new Error("Gone"));
		else
			f.byId.mockResolvedValue({
				...f.full,
				id: problem === "changed-id" ? 71 : f.full.id,
				tmdbId: problem === "changed-tmdb" ? 43 : f.full.tmdbId,
				tags:
					problem === "absent-tags"
						? null
						: problem === "duplicate-tag"
							? [1, 1]
							: problem === "unsafe-tag"
								? [Number.MAX_SAFE_INTEGER + 1]
								: [],
			} as typeof f.full);
		const result = await f.trigger();
		expect(f.create).not.toHaveBeenCalled();
		expect(f.update).not.toHaveBeenCalled();
		expect(result.totals.labelsApplied).toBe(0);
		expect(result.totals.failures).toBeGreaterThan(0);
		expect(f.byId).toHaveBeenCalled();
		expect(
			await f.db.labelSyncMutationAttempt.count({ where: { sendAttemptCount: { gt: 0 } } }),
		).toBe(0);
	},
);
it.each([
	{ firstStale: true, existing: false },
	{ firstStale: false, existing: false },
	{ firstStale: true, existing: true },
])(
	"preserves each independent current match when another one is stale ($firstStale, $existing)",
	async ({ firstStale, existing }) => {
		const f = await fixture();
		f.sources.push({ ...f.source, id: 61, tmdbId: 43 });
		const other = { ...f.full, id: 71, tmdbId: 43, title: "Two" };
		f.destinations.push(other);
		if (!firstStale) f.destinations.reverse();
		f.byId.mockImplementation(async (...args: unknown[]) => {
			if (args[0] === f.full.id) throw new Error("Gone");
			if (args[0] !== other.id) throw new Error("Unexpected item");
			return { ...other };
		});
		f.update.mockImplementation(async (id, item) => {
			if (id !== other.id) throw new Error("Wrong item");
			other.tags = item.tags;
			return other;
		});
		if (!existing) {
			f.list.mockResolvedValue([]);
			f.create.mockImplementationOnce(async () => {
				f.list.mockResolvedValue([{ id: 8, label: "sync" }]);
				return { id: 8, label: "sync" };
			});
		}
		const result = await f.scheduled();
		expect(f.create).toHaveBeenCalledTimes(existing ? 0 : 1);
		expect(f.update).toHaveBeenCalledTimes(1);
		expect(f.update).toHaveBeenCalledWith(other.id, expect.objectContaining({ tags: [8] }));
		expect(result.totals).toMatchObject({ labelsApplied: 1, failures: 1 });
		const sent = await f.db.labelSyncMutationAttempt.findMany({
			where: { sendAttemptCount: { gt: 0 } },
		});
		expect(sent).toHaveLength(existing ? 1 : 2);
		expect(sent.every((row) => row.status === "verified" && row.tmdbId === other.tmdbId)).toBe(
			true,
		);
	},
);

it("rechecks the exact creation witness after its claim and before sending", async () => {
	const f = await fixture();
	f.list.mockResolvedValue([]);
	f.byId.mockResolvedValueOnce(f.full).mockResolvedValueOnce({ ...f.full, tmdbId: 43 });
	await f.scheduled();
	expect(f.create).not.toHaveBeenCalled();
	expect(f.update).not.toHaveBeenCalled();
	const attempts = await f.db.labelSyncMutationAttempt.findMany();
	expect(attempts).toHaveLength(1);
	expect(attempts[0]).toMatchObject({ sendAttemptCount: 0, status: "blocked", tmdbId: 42 });
});

it("does not apply a tag id claimed by two distinct names", async () => {
	const f = await fixture();
	f.list.mockResolvedValue([
		{ id: 8, label: "sync" },
		{ id: 8, label: "different" },
	]);
	await f.trigger();
	expect(f.update).not.toHaveBeenCalled();
	expect(f.create).not.toHaveBeenCalled();
});
it("does not verify an unknown destination effect against a changed service generation", async () => {
	const f = await fixture();
	f.update.mockRejectedValueOnce(new Error("lost"));
	await f.trigger();
	await f.db.serviceInstance.update({
		where: { id: "to" },
		data: { connectionGeneration: { increment: 1 } },
	});
	f.full.tags = [8];
	await f.scheduled();
	expect(await f.db.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
		status: "unknown",
		reconcileAttemptCount: 0,
	});
	expect(f.update).toHaveBeenCalledTimes(1);
});

it.each(["unknown", "restored-held"])(
	"prevents an alternate URL for a durable %s write after restart",
	async (state) => {
		const f = await fixture();
		f.update.mockRejectedValueOnce(new Error("lost"));
		await f.trigger();
		const original = await f.db.labelSyncMutationAttempt.findFirstOrThrow();
		expect(original.status).toBe("unknown");
		const second = state === "unknown" ? f : await fixture();
		if (state === "restored-held")
			await second.db.labelSyncMutationAttempt.create({
				data: prepareRestoredLabelSyncMutationAttempt(original),
			});
		await second.db.serviceInstance.update({
			where: { id: "other" },
			data: { baseUrl: "HTTPS://TO.invalid:443/" },
		});
		const alias = { ...rule, id: "alias", destInstanceId: "other" };
		await second.db.labelSyncRule.create({ data: { ...alias, name: "alias" } });
		await second.db.$disconnect();
		const cold = second.connect();
		await recoverLabelSyncMutationAttempts(cold);
		await second.scheduled(cold, alias);
		expect(second.update).toHaveBeenCalledTimes(state === "unknown" ? 1 : 0);
		expect(await cold.labelSyncMutationAttempt.count()).toBe(1);
	},
);
it("confirms creation of a global tag after a different item is selected", async () => {
	const f = await fixture();
	f.list.mockResolvedValue([]);
	f.create.mockImplementationOnce(async () => {
		f.list.mockResolvedValue([{ id: 8, label: "sync" }]);
		throw new Error("lost");
	});
	await f.trigger();
	const first = await f.db.labelSyncMutationAttempt.findFirstOrThrow();
	expect(first.status).toBe("unknown");
	f.source.tmdbId = 43;
	f.full.tmdbId = 43;
	f.full.id++;
	await f.scheduled();
	expect(f.create).toHaveBeenCalledTimes(1);
	expect(await f.db.labelSyncMutationAttempt.findUnique({ where: { id: first.id } })).toMatchObject(
		{ status: "verified", claimToken: null },
	);
});
it.each([false, true])(
	"does not apply or report a renamed tag id (present %s)",
	async (present) => {
		const f = await fixture();
		if (present) f.full.tags = [8];
		f.byId.mockImplementationOnce(async () => {
			f.list.mockResolvedValue([
				{ id: 8, label: "other" },
				{ id: 9, label: "sync" },
			]);
			return { ...f.full };
		});
		const result = await f.trigger();
		expect(f.update).not.toHaveBeenCalled();
		expect(result.totals.labelsApplied).toBe(0);
		expect(result.totals.failures).toBeGreaterThan(0);
	},
);
it("retires a proven refusal immediately before transport without claiming the effect was sent", async () => {
	const f = await fixture();
	const original = JellyfinMutationRepository.prototype.markSending;
	const spy = vi
		.spyOn(JellyfinMutationRepository.prototype, "markSending")
		.mockImplementationOnce(async function (this: JellyfinMutationRepository, input) {
			const result = await original.call(this, input);
			f.gate.mockResolvedValue(false);
			return result;
		});
	try {
		await f.trigger();
	} finally {
		spy.mockRestore();
	}
	expect(f.update).not.toHaveBeenCalled();
	expect(await f.db.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
		status: "blocked",
		activeOperationKey: null,
		sendAttemptCount: 0,
		requestStartedAt: null,
	});
});
it.each(["tag", "item"])(
	"does not use stale %s absence after another caller finishes",
	async (which) => {
		const f = await fixture();
		if (which === "tag") f.list.mockResolvedValue([]);
		const original = JellyfinMutationRepository.prototype.claim;
		const spy = vi
			.spyOn(JellyfinMutationRepository.prototype, "claim")
			.mockImplementationOnce(async function (this: JellyfinMutationRepository, input) {
				f.list.mockResolvedValue([{ id: 8, label: "sync" }]);
				f.full.tags = [8];
				return original.call(this, input);
			});
		try {
			await f.trigger();
		} finally {
			spy.mockRestore();
		}
		expect(f.create).not.toHaveBeenCalled();
		expect(f.update).not.toHaveBeenCalled();
		expect(
			await f.db.labelSyncMutationAttempt.count({
				where: { status: { in: ["unknown", "sending", "claimed"] } },
			}),
		).toBe(0);
	},
);

it("refuses scheduled evidence from a source repointed after the last snapshot", async () => {
	const f = await fixture();
	const original = JellyfinMutationRepository.prototype.markSending;
	const spy = vi
		.spyOn(JellyfinMutationRepository.prototype, "markSending")
		.mockImplementationOnce(async function (this: JellyfinMutationRepository, input) {
			const result = await original.call(this, input);
			await f.db.serviceInstance.update({
				where: { id: "from" },
				data: { baseUrl: "https://replaced.invalid", connectionGeneration: { increment: 1 } },
			});
			return result;
		});
	try {
		await f.scheduled();
	} finally {
		spy.mockRestore();
	}
	expect(f.update).not.toHaveBeenCalled();
	expect(await f.db.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
		status: "blocked",
		sendAttemptCount: 0,
	});
});

it.each(["tag", "item"])(
	"settles a restored %s only after a fresh positive read, without a replay",
	async (which) => {
		const from = await fixture();
		if (which === "tag") {
			from.list.mockResolvedValue([]);
			from.create.mockRejectedValueOnce(new Error("lost"));
		} else from.update.mockRejectedValueOnce(new Error("lost"));
		await from.trigger();
		const original = await from.db.labelSyncMutationAttempt.findFirstOrThrow();
		const held = prepareRestoredLabelSyncMutationAttempt(original);
		const restored = await fixture();
		if (which === "tag") restored.list.mockResolvedValue([]);
		await restored.db.labelSyncMutationAttempt.create({ data: held });
		const record = () =>
			restored.db.labelSyncMutationAttempt.findUniqueOrThrow({ where: { id: original.id } });
		await restored.scheduled();
		expect(await record()).toMatchObject({
			status: "restored-held",
			activeOperationKey: original.activeOperationKey,
		});
		restored.list.mockResolvedValue([{ id: 8, label: "sync" }]);
		restored.full.tags = [8];
		await restored.scheduled();
		await restored.scheduled();
		expect(await record()).toMatchObject({
			status: "reconciled",
			reasonCode: "desired_state_observed",
			activeOperationKey: null,
			reconcileAttemptCount: held.reconcileAttemptCount + 1,
			restoreEvidence: held.restoreEvidence,
		});
		expect(restored.update).not.toHaveBeenCalled();
		expect(restored.create).not.toHaveBeenCalled();
	},
);

it.each([
	{ connectionGeneration: { increment: 1 } },
	{ baseUrl: "https://replacement.invalid" },
	{ expectedIdentity: "another-server" },
])("does not release a restored hold after a connection is replaced %j", async (change) => {
	const f = await fixture();
	f.update.mockRejectedValueOnce(new Error("lost"));
	await f.trigger();
	const original = await f.db.labelSyncMutationAttempt.findFirstOrThrow();
	const restored = await fixture();
	await restored.db.labelSyncMutationAttempt.create({
		data: prepareRestoredLabelSyncMutationAttempt(original),
	});
	await restored.db.serviceInstance.update({
		where: { id: "to" },
		data: change,
	});
	restored.full.tags = [8];
	await restored.scheduled();
	expect(await restored.db.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
		status: "restored-held",
		activeOperationKey: original.activeOperationKey,
	});
	expect(restored.update).not.toHaveBeenCalled();
});

it.each(["tag", "item"])(
	"recovers an interrupted %s claim before final verification",
	async (which) => {
		const f = await fixture();
		if (which === "tag") f.list.mockResolvedValue([]);
		const mark = JellyfinMutationRepository.prototype.markSending;
		const spy = vi
			.spyOn(JellyfinMutationRepository.prototype, "markSending")
			.mockImplementationOnce(async function (this: JellyfinMutationRepository, input) {
				await mark.call(this, input);
				throw new Error("departed during final read");
			});
		try {
			await f.trigger();
		} finally {
			spy.mockRestore();
		}
		expect(f.update).not.toHaveBeenCalled();
		expect(f.create).not.toHaveBeenCalled();
		await f.db.$disconnect();
		const cold = f.connect();
		expect(await recoverLabelSyncMutationAttempts(cold)).toBe(1);
		expect(await recoverLabelSyncMutationAttempts(cold)).toBe(0);
		expect(await cold.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
			status: "failed",
			reasonCode: "startup_before_send",
			sendAttemptCount: 0,
			requestStartedAt: null,
			activeOperationKey: null,
		});
		await f.scheduled(cold);
		expect(which === "tag" ? f.create : f.update).toHaveBeenCalledOnce();
	},
);

it("rechecks the source if it is repointed during the native authorization commit", async () => {
	const f = await fixture();
	const original = JellyfinMutationRepository.prototype.bindNativeSend;
	const spy = vi
		.spyOn(JellyfinMutationRepository.prototype, "bindNativeSend")
		.mockImplementationOnce(async function (this: JellyfinMutationRepository, ...args) {
			const bound = await original.apply(this, args);
			expect(bound).toBe(true);
			await f.db.serviceInstance.update({
				where: { id: "from" },
				data: { baseUrl: "https://another.invalid", connectionGeneration: { increment: 1 } },
			});
			return bound;
		});
	try {
		await f.scheduled();
		expect(spy).toHaveBeenCalledOnce();
	} finally {
		spy.mockRestore();
	}
	expect(f.update).not.toHaveBeenCalled();
	expect(await f.db.labelSyncMutationAttempt.findFirstOrThrow()).toMatchObject({
		status: "blocked",
		sendAttemptCount: 0,
		requestStartedAt: null,
		activeOperationKey: null,
	});
});
