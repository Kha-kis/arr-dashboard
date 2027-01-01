import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createArrServiceFingerprint } from "../../arr/service-fingerprint.js";
import type { PrismaClient, ServiceInstance } from "../../prisma.js";
import { prepareSonarrMissingAllowance } from "../hunt-sonarr-enrollment.js";

const HOUR = 60 * 60 * 1000;
function savedConnection(instanceId: string, userId = "owner"): ServiceInstance {
	return {
		id: instanceId,
		userId,
		service: "SONARR",
		enabled: true,
		connectionGeneration: 0,
		baseUrl: `http://${instanceId}.invalid:8989`,
		encryptedApiKey: `key-${instanceId}`,
		encryptionIv: `iv-${instanceId}`,
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
	} as ServiceInstance;
}

const binding = (label: string) => {
	const instanceId = `sonarr-${label}`;
	const connection = savedConnection(instanceId);
	return {
		destination: `destination-${label}`,
		ownerId: "owner",
		instanceId,
		connectionWitness: createHash("sha256")
			.update(
				JSON.stringify([createArrServiceFingerprint(connection), connection.connectionGeneration]),
			)
			.digest("hex"),
	};
};

type Control = {
	id: number;
	protocolVersion: number;
	incarnation: string;
	state: "HELD" | "ACTIVE";
	authorityEpoch: bigint;
	boundInstanceId: string | null;
	boundConnectionWitness: string | null;
	lastRestoreId: string | null;
	budgetResetAtMs: bigint | null;
	reservedReads: number;
	reservedOffers: number;
};

function fixture(
	initial: Control | null = null,
	claims: readonly { operationId: string; phase?: string }[] = [],
	connectionIds: readonly string[] = initial?.boundInstanceId ? [initial.boundInstanceId] : [],
	connectionRows: readonly ServiceInstance[] = connectionIds.map((id) => savedConnection(id)),
) {
	let row = initial ? { ...initial } : null;
	const lock = vi.fn();
	const findControls = vi.fn().mockImplementation(async () => (row ? [{ ...row }] : []));
	const create = vi.fn().mockImplementation(async ({ data }: { data: Control }) => {
		if (row) throw new Error("unique control already exists");
		row = { ...data };
		return { id: 1 };
	});
	type Mutation = Omit<Partial<Control>, "authorityEpoch"> & {
		authorityEpoch?: bigint | { increment: bigint };
	};
	const updateMany = vi
		.fn()
		.mockImplementation(async ({ where, data }: { where: Partial<Control>; data: Mutation }) => {
			if (
				where.id === 1 &&
				data.authorityEpoch &&
				typeof data.authorityEpoch === "object" &&
				data.authorityEpoch.increment === 0n
			) {
				lock({ where });
				return { count: row?.id === 1 ? 1 : 0 };
			}
			if (
				!row ||
				Object.entries(where).some(([key, value]) => row?.[key as keyof Control] !== value)
			)
				return { count: 0 };
			const next = { ...data } as Partial<Control>;
			if (data.authorityEpoch && typeof data.authorityEpoch === "object") {
				next.authorityEpoch = row.authorityEpoch + data.authorityEpoch.increment;
			}
			row = { ...row, ...next } as Control;
			return { count: 1 };
		});
	const findClaims = vi
		.fn()
		.mockImplementation(async ({ where }: { where?: { phase?: { in: string[] } } } = {}) =>
			claims.filter(
				(claim) => !where?.phase || (claim.phase && where.phase.in.includes(claim.phase)),
			),
		);
	const findConnections = vi.fn(async () => connectionIds.map((id) => ({ id })));
	const lockConnection = vi.fn(async ({ values }: { values: readonly unknown[] }) => {
		const [id, userId] = values;
		return connectionRows.some((connection) => connection.id === id && connection.userId === userId)
			? 1
			: 0;
	});
	const findConnectionByOwner = vi.fn(
		async ({ where }: { where: { id: string; userId: string; service: "SONARR" } }) =>
			connectionRows.find(
				(connection) =>
					connection.id === where.id &&
					connection.userId === where.userId &&
					connection.service === where.service,
			) ?? null,
	);
	const tx = {
		$executeRaw: lockConnection,
		serviceInstance: { findMany: findConnections, findUnique: findConnectionByOwner },
		huntDispatchControl: { updateMany, findMany: findControls, create },
		huntDispatchClaim: { findMany: findClaims },
		huntMovieDispatchClaim: { findMany: vi.fn().mockResolvedValue([]) },
	};
	const db = {
		$transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
	} as unknown as PrismaClient;
	return {
		db,
		lock,
		findControls,
		create,
		updateMany,
		findClaims,
		findConnections,
		lockConnection,
		findConnectionByOwner,
		get row() {
			return row;
		},
	};
}

describe("destination-local Sonarr allowance enrollment", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("returns an exact active allowance without renewing or resetting its counters", async () => {
		const identity = binding("active");
		const now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		vi.spyOn(performance, "now").mockReturnValue(100);
		const current: Control = {
			id: 1,
			protocolVersion: 2,
			incarnation: identity.destination,
			state: "ACTIVE",
			authorityEpoch: 7n,
			boundInstanceId: identity.instanceId,
			boundConnectionWitness: identity.connectionWitness,
			lastRestoreId: null,
			budgetResetAtMs: BigInt(now + HOUR),
			reservedReads: 8,
			reservedOffers: 2,
		};
		const f = fixture(current);

		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result).toEqual({
			kind: "active",
			incarnation: identity.destination,
			authorityEpoch: 7n,
			budgetResetAtMs: BigInt(now + HOUR),
			reservedReads: 8,
			reservedOffers: 2,
		});
		expect(f.lock).toHaveBeenCalledBefore(f.findControls);
		expect(f.updateMany).toHaveBeenCalledTimes(1); // parent lock only
		expect(f.findClaims).not.toHaveBeenCalled();
		expect(f.findConnections).not.toHaveBeenCalled();
	});

	it("holds simultaneous first use when two saved connections cannot be distinguished", async () => {
		const first = binding("first");
		const second = { ...binding("second"), destination: first.destination };
		const f = fixture(null, [], [first.instanceId, second.instanceId]);
		const results = await Promise.all([
			prepareSonarrMissingAllowance(f.db, first),
			prepareSonarrMissingAllowance(f.db, second),
		]);
		expect(results).toEqual([
			{ kind: "held", reason: expect.stringContaining("separate saved connections") },
			{ kind: "held", reason: expect.stringContaining("separate saved connections") },
		]);
		expect(f.create).not.toHaveBeenCalled();
		expect(f.row).toBeNull();
	});

	it("holds activation if a second connection cannot be verified during the quiet window", async () => {
		const first = binding("quiet-with-alias");
		const saved = [first.instanceId];
		const f = fixture(null, [], saved);
		const now = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(now);
		const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
		await prepareSonarrMissingAllowance(f.db, first);
		const previouslyHeld = f.row;
		saved.push("alias");
		wall.mockReturnValue(now + 2 * HOUR);
		monotonic.mockReturnValue(100 + 2 * HOUR);
		await expect(prepareSonarrMissingAllowance(f.db, first)).resolves.toMatchObject({
			kind: "held",
			reason: expect.stringContaining("separate saved connections"),
		});
		expect(f.row).toEqual({
			...previouslyHeld,
			authorityEpoch: 2n,
			budgetResetAtMs: BigInt(now + 3 * HOUR),
		});
		expect(f.create).toHaveBeenCalledTimes(1);
	});

	it("restarts the quiet period after observed connection ambiguity clears", async () => {
		const first = binding("rearmed-after-ambiguity");
		const saved = [first.instanceId];
		const f = fixture(null, [], saved);
		const now = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(now);
		const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
		await prepareSonarrMissingAllowance(f.db, first);
		saved.push("alias");
		wall.mockReturnValue(now + HOUR / 2);
		monotonic.mockReturnValue(100 + HOUR / 2);
		await expect(
			prepareSonarrMissingAllowance(f.db, { ...first, instanceId: "alias" }),
		).resolves.toMatchObject({ kind: "held" });
		saved.pop();
		wall.mockReturnValue(now + HOUR);
		monotonic.mockReturnValue(100 + HOUR);
		await expect(prepareSonarrMissingAllowance(f.db, first)).resolves.toMatchObject({
			kind: "held",
		});
		expect(f.row?.budgetResetAtMs).toBe(BigInt(now + 2 * HOUR));
		wall.mockReturnValue(now + 2 * HOUR);
		monotonic.mockReturnValue(100 + 2 * HOUR);
		await expect(prepareSonarrMissingAllowance(f.db, first)).resolves.toMatchObject({
			kind: "active",
		});
	});

	it("keeps one exact spender when another saved connection is presented to the same destination", async () => {
		const primary = binding("active");
		const now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		const current: Control = {
			id: 1,
			protocolVersion: 2,
			incarnation: primary.destination,
			state: "ACTIVE",
			authorityEpoch: 7n,
			boundInstanceId: primary.instanceId,
			boundConnectionWitness: primary.connectionWitness,
			lastRestoreId: null,
			budgetResetAtMs: BigInt(now + HOUR),
			reservedReads: 8,
			reservedOffers: 2,
		};
		const f = fixture(current, [], [primary.instanceId, "another-saved-connection"]);
		for (const alternative of [
			{ ...primary, instanceId: "another-saved-connection" },
			{ ...primary, connectionWitness: "changed-credentials" },
		]) {
			await expect(prepareSonarrMissingAllowance(f.db, alternative)).resolves.toMatchObject({
				kind: "held",
			});
		}
		await expect(prepareSonarrMissingAllowance(f.db, primary)).resolves.toMatchObject({
			kind: "active",
			reservedReads: 8,
			reservedOffers: 2,
		});
		expect(f.row).toEqual(current);
		expect(f.create).not.toHaveBeenCalled();
		expect(f.updateMany).toHaveBeenCalledTimes(3); // Only the existing singleton lock.
	});

	it("creates a destination-bound held bootstrap and never issues a fresh allowance immediately", async () => {
		const identity = binding("fresh");
		const now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		vi.spyOn(performance, "now").mockReturnValue(100);
		const f = fixture(null, [], [identity.instanceId]);

		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result.kind).toBe("held");
		expect(f.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					id: 1,
					protocolVersion: 2,
					incarnation: identity.destination,
					state: "HELD",
					authorityEpoch: 1n,
					boundInstanceId: identity.instanceId,
					boundConnectionWitness: identity.connectionWitness,
					lastRestoreId: null,
					budgetResetAtMs: BigInt(now + HOUR),
					reservedReads: 0,
					reservedOffers: 0,
				}),
			}),
		);
		expect(f.findClaims).toHaveBeenCalledOnce();
	});

	it("revalidates the owner-scoped current connection witness before first enrollment", async () => {
		const identity = binding("stale-witness");
		const changed = savedConnection(identity.instanceId);
		changed.baseUrl = "http://retargeted.invalid:8989";
		const f = fixture(null, [], [identity.instanceId], [changed]);

		await expect(prepareSonarrMissingAllowance(f.db, identity)).resolves.toMatchObject({
			kind: "held",
			reason: expect.stringContaining("connection changed"),
		});
		expect(f.lockConnection).toHaveBeenCalledBefore(f.findConnectionByOwner);
		expect(f.findConnectionByOwner).toHaveBeenCalledWith({
			where: { id: identity.instanceId, userId: identity.ownerId, service: "SONARR" },
			select: expect.any(Object),
		});
		expect(f.create).not.toHaveBeenCalled();
		expect(f.row).toBeNull();
	});

	it("does not enroll a same-named connection owned by another user", async () => {
		const identity = { ...binding("foreign-owner"), ownerId: "foreign-owner" };
		const f = fixture(
			null,
			[],
			[identity.instanceId],
			[savedConnection(identity.instanceId, "owner")],
		);

		await expect(prepareSonarrMissingAllowance(f.db, identity)).resolves.toMatchObject({
			kind: "held",
			reason: expect.stringContaining("connection is unavailable"),
		});
		expect(f.create).not.toHaveBeenCalled();
		expect(f.row).toBeNull();
	});

	it("does not let an early or wall-clock jump complete the quiet window", async () => {
		const identity = binding("clock");
		const start = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(start);
		const mono = vi.spyOn(performance, "now").mockReturnValue(100);
		const f = fixture(null, [], [identity.instanceId]);
		await prepareSonarrMissingAllowance(f.db, identity);

		wall.mockReturnValue(start + HOUR + 10_000); // wall clock alone cannot prove quiet elapsed
		mono.mockReturnValue(100 + HOUR - 1);
		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result.kind).toBe("held");
		expect(f.row?.state).toBe("HELD");
	});

	it("activates only after both wall and monotonic quiet evidence, then starts a fresh anchored window", async () => {
		const identity = binding("quiet");
		const start = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(start);
		const mono = vi.spyOn(performance, "now").mockReturnValue(100);
		const f = fixture(null, [], [identity.instanceId]);
		expect((await prepareSonarrMissingAllowance(f.db, identity)).kind).toBe("held");

		wall.mockReturnValue(start + HOUR);
		mono.mockReturnValue(100 + HOUR);
		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result).toEqual({
			kind: "active",
			incarnation: identity.destination,
			authorityEpoch: 2n,
			budgetResetAtMs: BigInt(start + 2 * HOUR),
			reservedReads: 0,
			reservedOffers: 0,
		});
		expect(f.row).toMatchObject({
			state: "ACTIVE",
			protocolVersion: 2,
			reservedReads: 0,
			reservedOffers: 0,
		});
	});

	it("holds a restored destination even after the process-local quiet window elapses", async () => {
		const identity = binding("restore");
		const start = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(start);
		const mono = vi.spyOn(performance, "now").mockReturnValue(100);
		const restored: Control = {
			id: 1,
			protocolVersion: 2,
			incarnation: identity.destination,
			state: "HELD",
			authorityEpoch: 4n,
			boundInstanceId: identity.instanceId,
			boundConnectionWitness: identity.connectionWitness,
			lastRestoreId: "restore-1",
			budgetResetAtMs: BigInt(start + HOUR),
			reservedReads: 3,
			reservedOffers: 1,
		};
		const f = fixture(restored);
		wall.mockReturnValue(start + 2 * HOUR);
		mono.mockReturnValue(100 + 2 * HOUR);

		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result).toEqual({
			kind: "held",
			reason: "Hunting is held after Restore and requires recovery review.",
		});
		expect(f.row).toEqual(restored);
		expect(f.findClaims).not.toHaveBeenCalled();
	});

	it("migrates matching legacy spend into HELD and preserves it until the verified quiet window", async () => {
		const identity = binding("legacy");
		const start = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(start);
		const mono = vi.spyOn(performance, "now").mockReturnValue(100);
		const legacy: Control = {
			id: 1,
			protocolVersion: 1,
			incarnation: identity.destination,
			state: "ACTIVE",
			authorityEpoch: 9n,
			boundInstanceId: identity.instanceId,
			boundConnectionWitness: identity.connectionWitness,
			lastRestoreId: null,
			budgetResetAtMs: null,
			reservedReads: 11,
			reservedOffers: 2,
		};
		const f = fixture(legacy);

		const first = await prepareSonarrMissingAllowance(f.db, identity);
		expect(first.kind).toBe("held");
		expect(f.row).toMatchObject({
			protocolVersion: 2,
			state: "HELD",
			authorityEpoch: 10n,
			reservedReads: 11,
			reservedOffers: 2,
		});

		wall.mockReturnValue(start + HOUR);
		mono.mockReturnValue(100 + HOUR);
		const second = await prepareSonarrMissingAllowance(f.db, identity);
		expect(second).toMatchObject({
			kind: "active",
			authorityEpoch: 11n,
			reservedReads: 0,
			reservedOffers: 0,
		});
	});

	it("refuses fresh enrollment when orphaned claim evidence exists", async () => {
		const identity = binding("claim");
		const f = fixture(null, [{ operationId: "uncertain-old-attempt" }], [identity.instanceId]);
		const result = await prepareSonarrMissingAllowance(f.db, identity);
		expect(result).toEqual({
			kind: "held",
			reason: "Historical Hunting claims prevent fresh enrollment",
		});
		expect(f.create).not.toHaveBeenCalled();
	});

	it("preserves settled legacy claims and spend until the verified new allowance", async () => {
		const identity = binding("legacy-settled");
		const start = 1_800_000_000_000;
		const wall = vi.spyOn(Date, "now").mockReturnValue(start);
		const mono = vi.spyOn(performance, "now").mockReturnValue(100);
		const legacy: Control = {
			id: 1,
			protocolVersion: 1,
			incarnation: identity.destination,
			state: "HELD",
			authorityEpoch: 9n,
			boundInstanceId: identity.instanceId,
			boundConnectionWitness: identity.connectionWitness,
			lastRestoreId: null,
			budgetResetAtMs: null,
			reservedReads: 6,
			reservedOffers: 1,
		};
		const f = fixture(legacy, [{ operationId: "settled", phase: "ACKNOWLEDGED" }]);

		await prepareSonarrMissingAllowance(f.db, identity);
		expect(f.row).toMatchObject({ state: "HELD", reservedReads: 6, reservedOffers: 1 });
		expect(f.findClaims).toHaveBeenCalledWith(
			expect.objectContaining({ where: { phase: { in: ["PREPARED", "DISPATCH_MARKED"] } } }),
		);

		wall.mockReturnValue(start + HOUR);
		mono.mockReturnValue(100 + HOUR);
		const result = await prepareSonarrMissingAllowance(f.db, identity);
		expect(result).toMatchObject({ kind: "active", reservedReads: 0, reservedOffers: 0 });
		expect(f.findClaims).toHaveBeenLastCalledWith(
			expect.objectContaining({ where: { phase: { in: ["PREPARED", "DISPATCH_MARKED"] } } }),
		);
	});

	it("keeps an uncertain legacy claim held without resetting counters or deleting the claim", async () => {
		const identity = binding("legacy-uncertain");
		const legacy: Control = {
			id: 1,
			protocolVersion: 1,
			incarnation: identity.destination,
			state: "ACTIVE",
			authorityEpoch: 9n,
			boundInstanceId: identity.instanceId,
			boundConnectionWitness: identity.connectionWitness,
			lastRestoreId: null,
			budgetResetAtMs: null,
			reservedReads: 7,
			reservedOffers: 3,
		};
		const f = fixture(legacy, [{ operationId: "unknown-send", phase: "DISPATCH_MARKED" }]);

		const result = await prepareSonarrMissingAllowance(f.db, identity);

		expect(result.kind).toBe("held");
		expect(f.row).toEqual(legacy);
		expect(f.updateMany).toHaveBeenCalledTimes(1); // no-op parent lock only
	});

	it("restarts the quiet window when a persisted held bootstrap has no process-local witness", async () => {
		const identity = binding("restart");
		const start = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(start);
		vi.spyOn(performance, "now").mockReturnValue(100);
		const f = fixture(null, [], [identity.instanceId]);
		await prepareSonarrMissingAllowance(f.db, identity);

		await vi.resetModules();
		const restarted = await import("../hunt-sonarr-enrollment.js");
		const wall = vi.spyOn(Date, "now").mockReturnValue(start + 10 * 60 * 1000);
		const mono = vi.spyOn(performance, "now").mockReturnValue(5);
		const firstAfterRestart = await restarted.prepareSonarrMissingAllowance(f.db, identity);
		expect(firstAfterRestart.kind).toBe("held");
		const persistedEnd = f.row?.budgetResetAtMs;
		expect(persistedEnd).toBe(BigInt(start + 70 * 60 * 1000));

		wall.mockReturnValue(start + 70 * 60 * 1000);
		mono.mockReturnValue(5 + HOUR);
		const afterQuiet = await restarted.prepareSonarrMissingAllowance(f.db, identity);
		expect(afterQuiet.kind).toBe("active");
	});
});
