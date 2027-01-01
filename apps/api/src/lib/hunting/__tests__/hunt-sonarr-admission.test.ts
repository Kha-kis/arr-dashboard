import { describe, expect, it, vi } from "vitest";
import {
	assertRestoreRuntimeOperation,
	type RestoreRuntime,
} from "../../backup/restore-runtime-admission.js";
import type { HuntDispatchCursor, PrismaClient } from "../../prisma.js";
import {
	advanceSonarrMissingCursor,
	type HuntAdmissionDatabase,
	markSonarrMissingOffer as markOffer,
	offerMarkedSonarrMissingEpisode,
	readSonarrMissingCursor,
	renewSonarrMissingBudget,
	reserveSonarrMissingOffer,
	retireAbandonedSonarrPreparation,
	SonarrMissingOfferBudgetExhausted,
	type SonarrOfferRequest,
} from "../hunt-sonarr-admission.js";
import {
	readSonarrMissingConnection,
	readSonarrMissingDispatchContext,
} from "../hunt-sonarr-witness.js";

vi.mock("../../backup/restore-runtime-admission.js", () => ({
	assertRestoreRuntimeOperation: vi.fn().mockResolvedValue(undefined),
	assertRestoreRuntimeTicket: vi.fn(),
}));

const anchoredResetAt = BigInt(Date.now()) + 1_800_000n;

const runtime = {
	runIndependentOperation: async <T>(operation: () => T | Promise<T>) => await operation(),
} as RestoreRuntime;

const markSonarrMissingOffer = (
	db: HuntAdmissionDatabase,
	reservation: Parameters<typeof markOffer>[1],
	ticket = runtime,
) => markOffer(db, reservation, ticket);

vi.mock(import("../hunt-sonarr-witness.js"), async (actual) => ({
	...(await actual()),
	readSonarrMissingDispatchContext: vi.fn(),
	readSonarrMissingConnection: vi.fn(),
}));

function activeQueue(totalRecords: number) {
	return Response.json({
		page: 1,
		pageSize: 1,
		totalRecords,
		records: totalRecords ? [{ id: 25 }] : [],
	});
}

function request(): SonarrOfferRequest {
	return {
		incarnation: "destination",
		authorityEpoch: 4n,
		ownerId: "owner",
		instanceId: "sonarr",
		origin: "manual",
		connectionWitness: "connection",
		policyWitness: "policy",
		target: { seriesId: 1, seasonNumber: 0, episodeId: 47 },
		operationDeadline: performance.now() + 8000,
	};
}

function fixture(input?: {
	prior?: object;
	budgetUsed?: number;
	rejectCommit?: boolean;
	scheduledMissingEnabled?: boolean;
	queueThreshold?: number;
}) {
	const updateControl = vi.fn().mockResolvedValue({ count: 1 });
	const control = vi.fn().mockResolvedValue({
		budgetResetAtMs: anchoredResetAt,
		reservedReads: input?.budgetUsed ?? 1,
		reservedOffers: 0,
	});
	const existingClaim = vi.fn().mockResolvedValue(input?.prior ?? null);
	const create = vi
		.fn()
		.mockImplementation(({ data }) => Promise.resolve({ operationId: data.operationId }));
	const mark = vi.fn().mockResolvedValue({ count: 1 });
	const cursor = {
		findUnique: vi.fn(),
		create: vi.fn(),
		updateMany: vi.fn().mockResolvedValue({ count: 1 }),
	};
	const tx = {
		huntDispatchCursor: cursor,
		huntDispatchControl: { updateMany: updateControl, findUnique: control },
		huntDispatchClaim: { findFirst: existingClaim, create, updateMany: mark },
	};
	const transaction = vi.fn(async (action: (client: unknown) => Promise<unknown>) => {
		const result = await action(tx);
		if (input?.rejectCommit) throw new Error("lost settlement acknowledgment");
		return result;
	});
	const db = { $transaction: transaction } as unknown as HuntAdmissionDatabase;
	const instance = {
		id: "sonarr",
		userId: "owner",
		service: "SONARR" as const,
		enabled: true,
		connectionGeneration: 1,
		baseUrl: "http://127.0.0.1:8989",
		encryptedApiKey: "encrypted",
		encryptionIv: "iv",
		encryptedHttpAuthCredentials: null,
		httpAuthEncryptionIv: null,
	};
	vi.mocked(readSonarrMissingConnection).mockReset().mockResolvedValue({
		instance,
		connectionWitness: "connection",
	});
	vi.mocked(readSonarrMissingDispatchContext)
		.mockClear()
		.mockResolvedValue({
			instance,
			policy: {
				id: "config",
				huntMissingEnabled: input?.scheduledMissingEnabled ?? true,
				missingBatchSize: 5,
				huntUpgradesEnabled: false,
				upgradeBatchSize: 3,
				upgradeIntervalMins: 120,
				upgradeSearchAll: false,
				missingIntervalMins: 60,
				hourlyApiCap: 20,
				queueThreshold: input?.queueThreshold ?? 25,
				filterLogic: "AND",
				monitoredOnly: true,
				includeTags: null,
				excludeTags: null,
				includeQualityProfiles: null,
				excludeQualityProfiles: null,
				includeStatuses: null,
				yearMin: null,
				yearMax: null,
				ageThresholdDays: null,
				preferSeasonPacks: false,
				researchAfterDays: 0,
			},
			lastMissingHunt: null,
			lastUpgradeHunt: null,
			queueThreshold: input?.queueThreshold ?? 25,
			witnesses: {
				connectionWitness: "connection",
				policyWitness: "policy",
				hourlyApiCap: 20,
				scheduledMissingEnabled: input?.scheduledMissingEnabled ?? true,
				researchAfterDays: 0,
			},
		});
	return { db, tx, updateControl, control, existingClaim, create, mark, transaction, cursor };
}

describe("Sonarr Missing admission", () => {
	it("takes the exact parent first, reserves once and marks one known reservation once", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, request());
		expect(f.updateControl.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(readSonarrMissingDispatchContext).mock.invocationCallOrder[0]!,
		);
		expect(f.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ phase: "PREPARED", episodeId: 47, seasonNumber: 0 }),
			}),
		);
		const marked = await markSonarrMissingOffer(f.db, r);
		expect(marked).toEqual({ operationId: r.operationId });
		expect(marked).not.toBe(r);
		await expect(markSonarrMissingOffer(f.db, r)).rejects.toThrow();
		expect(f.mark).toHaveBeenCalledOnce();
	});

	it("refuses overlap and exhausted allowance before reserving a claim", async () => {
		const overlap = fixture({ prior: { operationId: "unknown-old-offer" } });
		await expect(reserveSonarrMissingOffer(overlap.db, request())).rejects.toThrow();
		expect(overlap.create).not.toHaveBeenCalled();
		const exhausted = fixture({ budgetUsed: 19 });
		await expect(reserveSonarrMissingOffer(exhausted.db, request())).rejects.toThrow();
		expect(exhausted.create).not.toHaveBeenCalled();
	});

	it("cannot mark a fabricated reservation or obtain one on an uncertain preparation", async () => {
		const f = fixture({ rejectCommit: true });
		await expect(reserveSonarrMissingOffer(f.db, request())).rejects.toThrow("lost settlement");
		// @ts-expect-error Deliberately exercise the runtime check for a fabricated reservation.
		await expect(markSonarrMissingOffer(f.db, { operationId: "not-issued" })).rejects.toThrow();
		expect(f.mark).not.toHaveBeenCalled();
	});

	it("retires its exact PREPARED reservation after a known mark-acquisition failure", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, request());
		f.transaction.mockRejectedValueOnce(new Error("mark transaction did not open"));
		await expect(markSonarrMissingOffer(f.db, r, runtime)).rejects.toThrow("did not open");
		expect(f.mark).toHaveBeenCalledExactlyOnceWith({
			where: expect.objectContaining({
				operationId: r.operationId,
				phase: "PREPARED",
				markedAtMs: null,
				ownerId: "owner",
				connectionWitness: "connection",
				policyWitness: "policy",
			}),
			data: { phase: "PROVEN_NOT_OFFERED" },
		});
		expect(f.updateControl.mock.calls.filter(([input]) => input.data.reservedReads)).toHaveLength(
			1,
		);
		await expect(markSonarrMissingOffer(f.db, r, runtime)).rejects.toThrow(
			"reservation unavailable",
		);
	});

	it("keeps a mark held when its commit acknowledgment is lost", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, request());
		f.transaction.mockImplementationOnce(async (action) => {
			await action(f.tx);
			throw new Error("mark commit response lost");
		});
		await expect(markSonarrMissingOffer(f.db, r, runtime)).rejects.toThrow("response lost");
		expect(f.mark).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				data: expect.objectContaining({ phase: "DISPATCH_MARKED" }),
			}),
		);
	});

	it("retires an acknowledged mark that arrives after its send deadline without offering", async () => {
		const f = fixture();
		const clock = vi.spyOn(performance, "now").mockReturnValue(10);
		try {
			const r = await reserveSonarrMissingOffer(f.db, { ...request(), operationDeadline: 100 });
			f.transaction.mockImplementationOnce(async (action) => {
				const value = await action(f.tx);
				clock.mockReturnValue(101);
				return value;
			});
			await expect(markSonarrMissingOffer(f.db, r, runtime)).rejects.toThrow("deadline");
			expect(f.mark).toHaveBeenLastCalledWith({
				where: expect.objectContaining({ operationId: r.operationId, phase: "DISPATCH_MARKED" }),
				data: { phase: "PROVEN_NOT_OFFERED" },
			});
		} finally {
			clock.mockRestore();
		}
	});

	it("withholds mark on a different database and expired anchored allowance", async () => {
		const initial = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
		try {
			const original = fixture();
			const unrelated = fixture();
			const reservation = await reserveSonarrMissingOffer(original.db, request());
			await expect(markSonarrMissingOffer(unrelated.db, reservation)).rejects.toThrow(
				"Hunting reservation unavailable",
			);
			expect(unrelated.transaction).not.toHaveBeenCalled();
			clock.mockReturnValue(initial + 3600000);
			await expect(markSonarrMissingOffer(original.db, reservation)).rejects.toThrow(
				"Hunting allowance period changed",
			);
			expect(original.mark).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					where: expect.objectContaining({
						operationId: reservation.operationId,
						phase: "PREPARED",
					}),
					data: { phase: "PROVEN_NOT_OFFERED" },
				}),
			);
		} finally {
			clock.mockRestore();
		}
	});

	it("checks the scheduled toggle without disabling a valid manual request", async () => {
		const f = fixture({ scheduledMissingEnabled: false });
		await expect(
			reserveSonarrMissingOffer(f.db, { ...request(), origin: "scheduled" }),
		).rejects.toThrow("Hunting connection or policy changed");
		expect(f.create).not.toHaveBeenCalled();
		await expect(reserveSonarrMissingOffer(f.db, request())).resolves.toHaveProperty("operationId");
	});

	it("rechecks a recently completed scheduled Missing run under the same policy", async () => {
		const f = fixture();
		const current = await readSonarrMissingDispatchContext(f.tx as never, "owner", "sonarr");
		if (!current) throw new Error("Missing fixture context");
		vi.mocked(readSonarrMissingDispatchContext).mockResolvedValue({
			...current,
			lastMissingHunt: new Date(Date.now() - 30 * 60_000),
		});
		await expect(
			reserveSonarrMissingOffer(f.db, { ...request(), origin: "scheduled" }),
		).rejects.toThrow("policy changed");
		expect(f.create).not.toHaveBeenCalled();
		await expect(reserveSonarrMissingOffer(f.db, request())).resolves.toHaveProperty("operationId");
	});

	it("withholds expired input before attempting any database transaction", async () => {
		const f = fixture();
		const r = { ...request(), operationDeadline: performance.now() - 1 };
		await expect(reserveSonarrMissingOffer(f.db, r)).rejects.toThrow("deadline");
		expect(f.transaction).not.toHaveBeenCalled();
	});
});

describe("no-send recovery isolation", () => {
	it("retires only the expired PREPARED row for the current runtime authority", async () => {
		const f = fixture();
		const abandoned = {
			operationId: "older-prepared",
			instanceId: "sonarr",
			reservedAtMs: BigInt(Date.now()) - 90_000n,
		};
		await expect(
			retireAbandonedSonarrPreparation(f.db, runtime, request(), abandoned),
		).resolves.toBe(true);
		expect(f.mark).toHaveBeenCalledExactlyOnceWith({
			where: {
				...abandoned,
				phase: "PREPARED",
				incarnation: "destination",
				authorityEpoch: 4n,
				provider: "SONARR",
				ownerId: "owner",
				instanceId: "sonarr",
				connectionWitness: "connection",
				markedAtMs: null,
				acknowledgedAtMs: null,
				providerCommandId: null,
				providerStatus: null,
			},
			data: { phase: "PROVEN_NOT_OFFERED" },
		});
		expect(f.updateControl.mock.calls.every(([input]) => !input.data.reservedReads)).toBe(true);
	});

	it("does not retire a live preparation or one that lost a competing mark or Restore ticket", async () => {
		const f = fixture();
		const current = {
			operationId: "current-prepared",
			instanceId: "sonarr",
			reservedAtMs: BigInt(Date.now()),
		};
		await expect(retireAbandonedSonarrPreparation(f.db, runtime, request(), current)).resolves.toBe(
			false,
		);
		expect(f.transaction).not.toHaveBeenCalled();
		const prior = { ...current, reservedAtMs: current.reservedAtMs - 90_000n };
		f.mark.mockResolvedValueOnce({ count: 0 });
		await expect(retireAbandonedSonarrPreparation(f.db, runtime, request(), prior)).resolves.toBe(
			false,
		);
		vi.mocked(assertRestoreRuntimeOperation).mockRejectedValueOnce(
			new Error("Restore ticket lost"),
		);
		await expect(retireAbandonedSonarrPreparation(f.db, runtime, request(), prior)).resolves.toBe(
			false,
		);
		expect(f.mark).toHaveBeenCalledOnce();
	});

	it("retires a positively owned mark even when a final pre-send read reaches the send deadline", async () => {
		const f = fixture();
		const now = vi.spyOn(performance, "now").mockReturnValue(10);
		try {
			const r = await reserveSonarrMissingOffer(f.db, {
				...request(),
				target: { seriesId: 5, seasonNumber: 2, episodeIds: [521] },
				operationDeadline: 100,
			});
			const marker = await markSonarrMissingOffer(f.db, r);
			const rawRequest = vi.fn();
			const result = await offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"independent",
				async () => {
					now.mockReturnValue(101);
					return false;
				},
			);
			expect(result).toEqual({
				kind: "not-offered",
				scopeEvidence: "unverifiable",
				resetAtMs: undefined,
			});
			expect(rawRequest).not.toHaveBeenCalled();
			expect(f.mark).toHaveBeenLastCalledWith(
				expect.objectContaining({
					where: expect.objectContaining({ operationId: r.operationId, phase: "DISPATCH_MARKED" }),
					data: { phase: "PROVEN_NOT_OFFERED" },
				}),
			);
		} finally {
			now.mockRestore();
		}
	});
});

const matching = {
	id: 51,
	name: "EpisodeSearch",
	status: "failed",
	body: { name: "EpisodeSearch", episodeIds: [47] },
};

function completeQueue() {
	return Response.json({ page: 1, pageSize: 512, totalRecords: 0, records: [] });
}

// These controls isolate admission and settlement after membership passes.
// The service tests use the actual inventory and Wanted revalidation.
function offerConfirmedEpisode(
	db: HuntAdmissionDatabase,
	marker: Parameters<typeof offerMarkedSonarrMissingEpisode>[1],
	rawRequest: Parameters<typeof offerMarkedSonarrMissingEpisode>[2]["rawRequest"],
) {
	return offerMarkedSonarrMissingEpisode(
		db,
		marker,
		{ rawRequest },
		runtime,
		"independent",
		async () => true,
	);
}

function offer(
	db: HuntAdmissionDatabase,
	marker: Parameters<typeof offerMarkedSonarrMissingEpisode>[1],
	status: number,
	body: unknown,
) {
	const rawRequest = vi
		.fn()
		.mockResolvedValueOnce(activeQueue(0))
		.mockResolvedValueOnce(completeQueue())
		.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
	return offerConfirmedEpisode(db, marker, rawRequest);
}

describe("Sonarr Missing acknowledgment settlement", () => {
	it("settles the exact committed marker once with its observed provider status", async () => {
		const f = fixture();
		const reserved = await reserveSonarrMissingOffer(f.db, request());
		const marked = await markSonarrMissingOffer(f.db, reserved);

		expect(await offer(f.db, marked, 201, matching)).toEqual({
			kind: "acknowledged",
			commandId: 51,
			providerStatus: "failed",
		});
		expect(f.mark).toHaveBeenLastCalledWith({
			where: expect.objectContaining({
				operationId: reserved.operationId,
				phase: "DISPATCH_MARKED",
				authorityEpoch: 4n,
				episodeId: 47,
				markedAtMs: expect.any(BigInt),
				acknowledgedAtMs: null,
				providerCommandId: null,
				providerStatus: null,
			}),
			data: expect.objectContaining({
				phase: "ACKNOWLEDGED",
				providerCommandId: 51,
				providerStatus: "failed",
				acknowledgedAtMs: expect.any(BigInt),
			}),
		});
		expect(await offer(f.db, marked, 201, matching)).toEqual({
			kind: "held",
		});
		expect(f.mark).toHaveBeenCalledTimes(2);
	});

	it("leaves a mismatched receipt held and cannot reuse its marker", async () => {
		const f = fixture();
		const marked = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const wrong = { ...matching, body: { ...matching.body, episodeIds: [48] } };
		expect(await offer(f.db, marked, 201, wrong)).toEqual({ kind: "unknown" });
		expect(await offer(f.db, marked, 201, matching)).toEqual({
			kind: "held",
		});
		expect(f.mark).toHaveBeenCalledTimes(1);
	});

	it("does not trust a copy of the marker or a different database", async () => {
		const f = fixture();
		const marked = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const other = fixture();
		expect(await offer(other.db, marked, 201, matching)).toEqual({
			kind: "held",
		});
		expect(await offer(f.db, { ...marked }, 201, matching)).toEqual({
			kind: "held",
		});
		expect(other.transaction).not.toHaveBeenCalled();
		expect(f.mark).toHaveBeenCalledTimes(1);
		expect(await offer(f.db, marked, 201, matching)).toMatchObject({
			kind: "acknowledged",
		});
	});

	it("withholds a receipt when the transaction outcome is uncertain", async () => {
		const f = fixture();
		const marked = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		f.transaction.mockImplementation(async (action) => {
			const before = f.mark.mock.calls.length;
			const result = await action(f.tx);
			if (
				f.mark.mock.calls.slice(before).some(([change]) => change.data.phase === "ACKNOWLEDGED")
			) {
				throw new Error("lost settlement acknowledgment");
			}
			return result;
		});
		expect(await offer(f.db, marked, 201, matching)).toEqual({
			kind: "unknown",
		});
		expect(await offer(f.db, marked, 201, matching)).toEqual({
			kind: "held",
		});
		expect(f.mark).toHaveBeenCalledTimes(2);
	});

	it("joins the entered POST if the ordering transaction's result is lost", async () => {
		const f = fixture();
		const marker = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		let postStarted = false;
		f.transaction.mockImplementation(async (action) => {
			const before = postStarted;
			const result = await action(f.tx);
			if (!before && postStarted) throw new Error("Lost ordered-entry commit result");
			return result;
		});
		let release!: (response: Response) => void;
		const queued = new Promise<Response>((resolve) => {
			release = resolve;
		});
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(completeQueue())
			.mockImplementationOnce(() => {
				postStarted = true;
				return queued;
			});
		let done = false;
		const finished = offerConfirmedEpisode(f.db, marker, rawRequest).then((outcome) => {
			done = true;
			return outcome;
		});
		await expect.poll(() => rawRequest.mock.calls.length).toBe(3);
		expect(done).toBe(false);
		expect(rawRequest.mock.calls[2]?.[2]).toMatchObject({ method: "POST" });
		release(Response.json(matching, { status: 201 }));
		expect(await finished).toEqual({ kind: "unknown" });
		expect(f.mark).toHaveBeenCalledOnce();
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "held",
		});
	});

	it("withholds a positive result when the database confirms after the deadline", async () => {
		const f = fixture();
		const start = performance.now();
		const deadline = start + 8000;
		const clock = vi.spyOn(performance, "now").mockReturnValue(start);
		try {
			const marked = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, { ...request(), operationDeadline: deadline }),
			);
			f.transaction.mockImplementation(async (action) => {
				const before = f.mark.mock.calls.length;
				const committed = await action(f.tx);
				if (
					f.mark.mock.calls.slice(before).some(([change]) => change.data.phase === "ACKNOWLEDGED")
				) {
					clock.mockReturnValue(deadline);
				}
				return committed;
			});
			expect(await offer(f.db, marked, 201, matching)).toEqual({
				kind: "unknown",
			});
			expect(await offer(f.db, marked, 201, matching)).toEqual({
				kind: "held",
			});
			expect(f.mark).toHaveBeenCalledTimes(2);
		} finally {
			clock.mockRestore();
		}
	});

	it("leaves a receipt held after the epoch loses authority", async () => {
		const f = fixture();
		const marked = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(completeQueue())
			.mockImplementationOnce(() => {
				// The first entered POST loses the epoch before the receipt transaction opens.
				f.updateControl.mockResolvedValueOnce({ count: 0 });
				return Promise.resolve(Response.json(matching, { status: 201 }));
			});
		expect(await offerConfirmedEpisode(f.db, marked, rawRequest)).toEqual({
			kind: "unknown",
		});
		expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual([
			"GET",
			"GET",
			"POST",
		]);
		expect(f.mark).toHaveBeenCalledTimes(1);
	});
});

describe("Sonarr Missing pre-wire checks", () => {
	it("honors a disabled queue limit while requiring a verified observation", async () => {
		const f = fixture({ queueThreshold: 0 });
		const marker = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(50))
			.mockResolvedValueOnce(completeQueue())
			.mockResolvedValueOnce(Response.json(matching, { status: 201 }));
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toMatchObject({
			kind: "acknowledged",
		});
		expect(rawRequest).toHaveBeenCalledTimes(3);
	});

	it("retires the unsent claim when a disabled queue limit still has an unverified count", async () => {
		const f = fixture({ queueThreshold: 0 });
		const marker = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi.fn().mockResolvedValueOnce(Response.json({ totalRecords: "0" }));
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "not-offered",
			queueEvidence: { kind: "active-unverifiable" },
		});
		expect(rawRequest).toHaveBeenCalledOnce();
	});

	it("withholds settled authority drift before transport or queue gate", async () => {
		const f = fixture();
		const mark = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi.fn();
		f.control.mockResolvedValueOnce(null);
		f.updateControl.mockResolvedValueOnce({ count: 0 });

		expect(await offerConfirmedEpisode(f.db, mark, rawRequest)).toEqual({
			kind: "held",
		});
		expect(f.control).toHaveBeenLastCalledWith({
			where: expect.objectContaining({
				incarnation: "destination",
				authorityEpoch: 4n,
				protocolVersion: 2,
				state: "ACTIVE",
				budgetResetAtMs: expect.any(BigInt),
			}),
			select: { id: true },
		});
		expect(rawRequest).not.toHaveBeenCalled();
		expect(f.mark).toHaveBeenCalledOnce();
	});

	it("withholds when the queue observation expires and cannot reuse its mark", async () => {
		const f = fixture();
		const start = performance.now();
		const operationDeadline = start + 8000;
		const clock = vi.spyOn(performance, "now").mockReturnValue(start);
		try {
			const mark = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, { ...request(), operationDeadline }),
			);
			const rawRequest = vi.fn().mockImplementationOnce(async () => {
				clock.mockReturnValue(start + 1000);
				return activeQueue(0);
			});
			const result = await offerConfirmedEpisode(f.db, mark, rawRequest);
			expect(result).toEqual({
				kind: "not-offered",
				queueEvidence: { kind: "active-unverifiable" },
			});
			clock.mockReturnValue(start);
			expect(await offerConfirmedEpisode(f.db, mark, rawRequest)).toEqual({
				kind: "held",
			});
			expect(rawRequest).toHaveBeenCalledOnce();
			expect(rawRequest.mock.calls[0]?.[2]).toMatchObject({ method: "GET", redirect: "error" });
		} finally {
			clock.mockRestore();
		}
	});

	it("leaves an oversized response unknown without attempting to settle it", async () => {
		const f = fixture();
		const mark = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);

		expect(await offer(f.db, mark, 201, { ...matching, message: "0".repeat(16 * 1024) })).toEqual({
			kind: "unknown",
		});
		expect(f.mark).toHaveBeenCalledOnce();
	});
});

describe("dormant queue resampling and no-send retirement", () => {
	it("charges both fresh reads again when a complete under-limit sample expires during authority validation", async () => {
		const f = fixture();
		const start = performance.now();
		const clock = vi.spyOn(performance, "now").mockReturnValue(start);
		try {
			const marker = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, request()),
			);
			const counter = { id: 1 };
			f.control
				.mockResolvedValueOnce(counter)
				.mockResolvedValueOnce(counter)
				.mockResolvedValueOnce(counter)
				.mockImplementationOnce(async () => {
					clock.mockReturnValue(start + 1000);
					return { id: 1 };
				});
			const rawRequest = vi
				.fn()
				.mockResolvedValueOnce(activeQueue(2))
				.mockResolvedValueOnce(completeQueue())
				.mockResolvedValueOnce(activeQueue(1))
				.mockResolvedValueOnce(completeQueue())
				.mockResolvedValueOnce(Response.json(matching, { status: 201 }));
			expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toMatchObject({
				kind: "acknowledged",
			});
			expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual([
				"GET",
				"GET",
				"GET",
				"GET",
				"POST",
			]);
			expect(
				f.updateControl.mock.calls.filter(([args]) => args.data.reservedReads?.increment === 2),
			).toHaveLength(2);
		} finally {
			clock.mockRestore();
		}
	});

	it("does not resample a known threshold refusal and retires only the exact marked no-send", async () => {
		const f = fixture();
		const marker = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi.fn().mockResolvedValueOnce(activeQueue(25));
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "not-offered",
			queueEvidence: { kind: "at-limit", count: 25, threshold: 25 },
		});
		expect(rawRequest).toHaveBeenCalledOnce();
		expect(rawRequest.mock.calls[0]![2]).toMatchObject({ method: "GET" });
		expect(f.mark).toHaveBeenLastCalledWith({
			where: expect.objectContaining({
				operationId: marker.operationId,
				incarnation: "destination",
				authorityEpoch: 4n,
				phase: "DISPATCH_MARKED",
				markedAtMs: expect.any(BigInt),
				acknowledgedAtMs: null,
				providerCommandId: null,
				providerStatus: null,
			}),
			data: { phase: "PROVEN_NOT_OFFERED" },
		});
		expect(f.updateControl.mock.calls.filter(([args]) => args.data.reservedOffers)).toHaveLength(1);
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "held",
		});
		expect(rawRequest).toHaveBeenCalledOnce();
	});

	it("stops at two charged observations if authority validation exhausts both freshness windows", async () => {
		const f = fixture();
		const start = performance.now();
		const clock = vi.spyOn(performance, "now").mockReturnValue(start);
		try {
			const marker = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, request()),
			);
			f.control
				.mockResolvedValueOnce({ id: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockImplementationOnce(async () => {
					clock.mockReturnValue(start + 1001);
					return { id: 1 };
				})
				.mockResolvedValueOnce({ reservedReads: 3, reservedOffers: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockImplementationOnce(async () => {
					clock.mockReturnValue(start + 2002);
					return { id: 1 };
				});
			const rawRequest = vi
				.fn()
				.mockResolvedValueOnce(activeQueue(0))
				.mockResolvedValueOnce(completeQueue())
				.mockResolvedValueOnce(activeQueue(0))
				.mockResolvedValueOnce(completeQueue());
			expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
				kind: "not-offered",
			});
			expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual([
				"GET",
				"GET",
				"GET",
				"GET",
			]);
			expect(f.mark).toHaveBeenLastCalledWith(
				expect.objectContaining({
					data: { phase: "PROVEN_NOT_OFFERED" },
				}),
			);
		} finally {
			clock.mockRestore();
		}
	});

	it("retires the unsent mark when the single reread fails decoding", async () => {
		const f = fixture();
		const start = performance.now();
		const clock = vi.spyOn(performance, "now").mockReturnValue(start);
		try {
			const marker = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, request()),
			);
			f.control
				.mockResolvedValueOnce({ id: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockResolvedValueOnce({ id: 1 })
				.mockImplementationOnce(async () => {
					clock.mockReturnValue(start + 1000);
					return { id: 1 };
				});
			const rawRequest = vi
				.fn()
				.mockResolvedValueOnce(activeQueue(0))
				.mockResolvedValueOnce(completeQueue())
				.mockResolvedValueOnce(new Response("{bogus", { status: 200 }));
			expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
				kind: "not-offered",
				queueEvidence: { kind: "active-unverifiable" },
			});
			expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual([
				"GET",
				"GET",
				"GET",
			]);
			expect(f.mark).toHaveBeenLastCalledWith(
				expect.objectContaining({ data: { phase: "PROVEN_NOT_OFFERED" } }),
			);
		} finally {
			clock.mockRestore();
		}
	});

	it.each(["row-drift", "lost-retirement-commit"] as const)(
		"withholds rather than certifying no-send on %s",
		async (outcome) => {
			const f = fixture();
			const marker = await markSonarrMissingOffer(
				f.db,
				await reserveSonarrMissingOffer(f.db, request()),
			);
			if (outcome === "row-drift") f.mark.mockResolvedValueOnce({ count: 0 });
			else {
				f.transaction.mockImplementation(async (action) => {
					const before = f.mark.mock.calls.length;
					const result = await action(f.tx);
					if (
						f.mark.mock.calls
							.slice(before)
							.some(([change]) => change.data.phase === "PROVEN_NOT_OFFERED")
					) {
						throw new Error("lost retirement commit acknowledgment");
					}
					return result;
				});
			}
			const rawRequest = vi.fn().mockResolvedValueOnce(activeQueue(25));
			expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
				kind: "held",
				queueEvidence: { kind: "at-limit", count: 25, threshold: 25 },
			});
			expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
				kind: "held",
			});
			expect(rawRequest).toHaveBeenCalledOnce();
			expect(f.mark).toHaveBeenCalledTimes(2);
		},
	);

	it("joins cancellation of an issued queue body when its ordering commit is lost", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, {
			...request(),
			target: { seriesId: 5, seasonNumber: 2, episodeIds: [521] },
		});
		const marker = await markSonarrMissingOffer(f.db, r);
		let finishCancel!: () => void;
		const cancel = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishCancel = resolve;
				}),
		);
		const rawRequest = vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel })));
		f.transaction.mockImplementation(async (action) => {
			const previouslyIssued = rawRequest.mock.calls.length;
			const result = await action(f.tx);
			if (rawRequest.mock.calls.length > previouslyIssued)
				throw new Error("Lost queue ordering commit");
			return result;
		});
		let settled = false;
		const run = offerConfirmedEpisode(f.db, marker, rawRequest).then((result) => {
			settled = true;
			return result;
		});
		await expect.poll(() => cancel.mock.calls.length).toBe(1);
		expect(settled).toBe(false);
		finishCancel();
		await expect(run).resolves.toMatchObject({ kind: "not-offered" });
		expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual(["GET"]);
	});

	it("does not retire or refresh after crossing the POST boundary with no reply", async () => {
		const f = fixture();
		const marker = await markSonarrMissingOffer(
			f.db,
			await reserveSonarrMissingOffer(f.db, request()),
		);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(completeQueue())
			.mockRejectedValueOnce(new Error("lost response"));
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "unknown",
		});
		expect(rawRequest.mock.calls.map(([, , options]) => options.method)).toEqual([
			"GET",
			"GET",
			"POST",
		]);
		expect(f.mark).toHaveBeenCalledOnce();
		expect(await offerConfirmedEpisode(f.db, marker, rawRequest)).toEqual({
			kind: "held",
		});
		expect(rawRequest).toHaveBeenCalledTimes(3);
	});
});

const catalogSnapshot: HuntDispatchCursor = {
	instanceId: "sonarr",
	scope: "CATALOG",
	seriesId: 0,
	incarnation: "destination",
	authorityEpoch: 4n,
	connectionWitness: "connection",
	policyWitness: "policy",
	afterId: 1,
	throughId: -100,
};

describe("dormant Sonarr Missing catalog position", () => {
	it.each([
		{ authorityEpoch: 3n },
		{ incarnation: "other" },
		{ connectionWitness: "other" },
		{ policyWitness: "other" },
		{ afterId: -1 },
		{ throughId: 100 },
		{ afterId: 4_294_969 },
		{ throughId: -2_147_483_648 },
	])("ignores invalid or stale scheduling hints (%o)", async (changed) => {
		const f = fixture();
		const previous = { ...catalogSnapshot, ...changed };
		f.cursor.findUnique.mockResolvedValue(previous);
		const reader = { huntDispatchCursor: f.cursor } as unknown as Pick<
			PrismaClient,
			"huntDispatchCursor"
		>;
		await expect(readSonarrMissingCursor(reader, request())).resolves.toEqual({
			previous,
			position: undefined,
		});
		f.cursor.findUnique.mockResolvedValue(catalogSnapshot);
		await expect(readSonarrMissingCursor(reader, request())).resolves.toEqual({
			previous: catalogSnapshot,
			position: { after: 1, through: -100 },
		});
	});

	it("compares the exact prior row after locking the parent and leaves claims untouched", async () => {
		const f = fixture();
		const authority = { ...request(), budgetResetAtMs: anchoredResetAt };
		await advanceSonarrMissingCursor(f.db, authority, catalogSnapshot, {
			after: 2,
			through: 0,
		});
		expect(f.cursor.updateMany).toHaveBeenCalledWith({
			where: catalogSnapshot,
			data: expect.objectContaining({ afterId: 2, throughId: 0 }),
		});
		expect(f.updateControl.mock.invocationCallOrder[0]).toBeLessThan(
			f.cursor.updateMany.mock.invocationCallOrder[0]!,
		);
		expect(f.create).not.toHaveBeenCalled();
		expect(f.mark).not.toHaveBeenCalled();
	});

	it("uses a separate series key for episode position", async () => {
		const f = fixture();
		const authority = { ...request(), budgetResetAtMs: anchoredResetAt };
		await advanceSonarrMissingCursor(f.db, authority, null, { after: 47, through: 100 }, 1);
		expect(f.cursor.create).toHaveBeenCalledWith({
			data: expect.objectContaining({ scope: "SERIES", seriesId: 1, afterId: 47, throughId: 100 }),
		});
		await expect(
			advanceSonarrMissingCursor(
				f.db,
				authority,
				catalogSnapshot,
				{
					after: 48,
					through: 100,
				},
				1,
			),
		).rejects.toThrow("Invalid Sonarr Missing cursor snapshot");
		expect(f.transaction).toHaveBeenCalledOnce();
	});

	it("does not replace a changed row or retry an uncertain commit", async () => {
		const authority = { ...request(), budgetResetAtMs: anchoredResetAt };
		const stale = fixture();
		stale.cursor.updateMany.mockResolvedValue({ count: 0 });
		await expect(
			advanceSonarrMissingCursor(stale.db, authority, catalogSnapshot, {
				after: 2,
				through: 0,
			}),
		).rejects.toThrow("cursor changed");
		expect(stale.cursor.create).not.toHaveBeenCalled();
		expect(stale.transaction).toHaveBeenCalledTimes(1);
		const uncertain = fixture({ rejectCommit: true });
		await expect(
			advanceSonarrMissingCursor(uncertain.db, authority, null, {
				after: 2,
				through: 0,
			}),
		).rejects.toThrow("lost settlement acknowledgment");
		expect(uncertain.cursor.create).toHaveBeenCalledOnce();
		expect(uncertain.transaction).toHaveBeenCalledTimes(1);
		expect(uncertain.create).not.toHaveBeenCalled();
	});
});

describe("dormant Sonarr Missing budget rollover", () => {
	it("advances an older window exactly once under the active parent", async () => {
		const budgetResetAtMs = anchoredResetAt;
		const f = fixture();
		const previous = {
			budgetResetAtMs: budgetResetAtMs - 3_600_000n,
			reservedReads: 11,
			reservedOffers: 2,
		};
		f.control.mockResolvedValueOnce(previous);
		await renewSonarrMissingBudget(f.db, { ...request(), budgetResetAtMs });
		expect(f.updateControl).toHaveBeenLastCalledWith({
			where: expect.objectContaining({ ...previous, state: "ACTIVE", authorityEpoch: 4n }),
			data: { budgetResetAtMs: budgetResetAtMs, reservedReads: 0, reservedOffers: 0 },
		});
		expect(f.create).not.toHaveBeenCalled();
		expect(f.mark).not.toHaveBeenCalled();
		expect(f.cursor.updateMany).not.toHaveBeenCalled();
	});

	it.each([0, 1, 2])(
		"conserves a current window and refuses invalid or future windows (%s)",
		async (scenario) => {
			const budgetResetAtMs = anchoredResetAt;
			const f = fixture();
			f.control.mockResolvedValueOnce({
				budgetResetAtMs: scenario === 1 ? BigInt(Date.now()) + 7_200_000n : budgetResetAtMs,
				reservedReads: scenario === 2 ? -1 : 4,
				reservedOffers: 1,
			});
			const result = renewSonarrMissingBudget(f.db, { ...request(), budgetResetAtMs });
			if (scenario === 0)
				await expect(result).resolves.toMatchObject({
					budgetResetAtMs,
					reservedReads: 4,
					reservedOffers: 1,
				});
			else await expect(result).rejects.toThrow("period unavailable");
			expect(f.updateControl).toHaveBeenCalledTimes(1);
		},
	);

	it("uses the clock observed under lock after long downtime", async () => {
		const t = 1_800_000_000_000n;
		const clock = vi.spyOn(Date, "now").mockReturnValue(Number(t + 7n));
		try {
			const f = fixture();
			f.control.mockResolvedValueOnce({
				budgetResetAtMs: t - 7_200_000n,
				reservedReads: 11,
				reservedOffers: 2,
			});
			const renewed = await renewSonarrMissingBudget(f.db, {
				...request(),
				budgetResetAtMs: t + 3_600_000n,
			});
			expect(renewed).toMatchObject({
				budgetResetAtMs: t + 3_600_007n,
				reservedReads: 0,
				reservedOffers: 0,
			});
			expect(f.updateControl).toHaveBeenLastCalledWith(
				expect.objectContaining({
					data: { budgetResetAtMs: t + 3_600_007n, reservedReads: 0, reservedOffers: 0 },
				}),
			);
		} finally {
			clock.mockRestore();
		}
	});

	it("does not create a fresh allowance from a legacy row without an anchored timestamp", async () => {
		const f = fixture();
		f.control.mockResolvedValueOnce({
			budgetResetAtMs: null,
			reservedReads: 11,
			reservedOffers: 2,
		});
		await expect(
			renewSonarrMissingBudget(f.db, {
				...request(),
				budgetResetAtMs: anchoredResetAt,
			}),
		).rejects.toThrow("period unavailable");
		expect(f.updateControl).toHaveBeenCalledTimes(1);
	});

	it("cannot reserve an offer without both final queue reads", async () => {
		const short = fixture({ budgetUsed: 18 });
		await expect(reserveSonarrMissingOffer(short.db, request())).rejects.toThrow(
			SonarrMissingOfferBudgetExhausted,
		);
		expect(short.create).not.toHaveBeenCalled();

		const enough = fixture({ budgetUsed: 17 });
		await reserveSonarrMissingOffer(enough.db, request());
		expect(enough.updateControl).toHaveBeenLastCalledWith(
			expect.objectContaining({
				data: { reservedReads: { increment: 2 }, reservedOffers: { increment: 1 } },
			}),
		);
	});
});

describe("marked Sonarr season dispatch", () => {
	const season = { seriesId: 5, seasonNumber: 2, episodeIds: [521, 522, 523] };
	const queued = (id: number, episodeId: number, seasonNumber: number, downloadId: string) => ({
		id,
		seriesId: 5,
		episodeId,
		seasonNumber,
		status: "downloading",
		downloadId,
		episode: { id: episodeId, seriesId: 5, seasonNumber },
	});
	const page = (records: object[], totalRecords = records.length) =>
		Response.json({ page: 1, pageSize: 512, totalRecords, records });
	const response = {
		id: 13,
		name: "SeasonSearch",
		status: "queued",
		body: { name: "SeasonSearch", seriesId: 5, seasonNumber: 2 },
	};

	it("reserves the entire season, revalidates before queue and sends one season command", async () => {
		const f = fixture();
		const revalidate = vi.fn().mockResolvedValue(true);
		const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		expect(f.create).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					target: "SEASON",
					seriesId: 5,
					seasonNumber: 2,
					episodeId: -1,
				}),
			}),
		);
		const marker = await markSonarrMissingOffer(f.db, reservation);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(1))
			.mockResolvedValueOnce(page([queued(1001, 501, 1, "distinct-series-season")]))
			.mockResolvedValueOnce(Response.json(response, { status: 201 }));
		expect(
			await offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"independent",
				revalidate,
			),
		).toMatchObject({ kind: "acknowledged", commandId: 13 });
		expect(revalidate).toHaveBeenCalledOnce();
		expect(revalidate.mock.invocationCallOrder[0]).toBeLessThan(
			rawRequest.mock.invocationCallOrder[0]!,
		);
		expect(rawRequest).toHaveBeenCalledTimes(3);
		expect(rawRequest.mock.calls[2]?.[2]).toMatchObject({
			method: "POST",
			body: { name: "SeasonSearch", seriesId: 5, seasonNumber: 2 },
		});
	});

	it.each([140, 401])(
		"admits an individually verified season with %i unrelated queue rows at threshold zero",
		async (totalRecords) => {
			const f = fixture({ queueThreshold: 0 });
			const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
			const marker = await markSonarrMissingOffer(f.db, reservation);
			const records = Array.from({ length: totalRecords }, (_, index) => ({
				...queued(1000 + index, 6000 + index, 1, `unrelated-${index}`),
				title: "x".repeat(1500),
			}));
			const rawRequest = vi.fn(
				async (_instance: unknown, path: string, options?: { method?: string }) => {
					if (options?.method === "POST") return Response.json(response, { status: 201 });
					const query = new URL(path, "http://localhost").searchParams;
					const pageSize = Number(query.get("pageSize"));
					if (pageSize === 1) return activeQueue(totalRecords);
					return Response.json({
						page: 1,
						pageSize,
						totalRecords,
						records: records.slice(0, pageSize),
					});
				},
			);

			await expect(
				offerMarkedSonarrMissingEpisode(
					f.db,
					marker,
					{ rawRequest },
					runtime,
					"existing",
					async () => true,
				),
			).resolves.toMatchObject({ kind: "acknowledged", commandId: 13 });
			expect(f.updateControl).toHaveBeenCalledWith(
				expect.objectContaining({
					data: { reservedReads: { increment: 2 }, reservedOffers: { increment: 1 } },
				}),
			);
			expect(rawRequest.mock.calls.map(([, , options]) => options?.method)).toEqual([
				"GET",
				"GET",
				"POST",
			]);
			expect(rawRequest.mock.calls[1]?.[1]).toContain("pageSize=512");
		},
	);

	it.each([
		["active byte cap", 1],
		["overlap byte cap", 2],
		["overlap row cap", 2],
	] as const)(
		"withholds an otherwise eligible season beyond the %s",
		async (boundary, requestCount) => {
			const f = fixture({ queueThreshold: 0 });
			const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
			const marker = await markSonarrMissingOffer(f.db, reservation);
			const rawRequest = vi.fn();
			if (boundary === "active byte cap") {
				rawRequest.mockResolvedValueOnce(
					Response.json({
						page: 1,
						pageSize: 1,
						totalRecords: 0,
						records: [],
						padding: "é".repeat(128 * 1024),
					}),
				);
			} else {
				rawRequest.mockResolvedValueOnce(activeQueue(0));
				if (boundary === "overlap byte cap") {
					rawRequest.mockResolvedValueOnce(
						Response.json({
							page: 1,
							pageSize: 512,
							totalRecords: 0,
							records: [],
							padding: "é".repeat(384 * 1024),
						}),
					);
				} else {
					const records = Array.from({ length: 512 }, (_, index) =>
						queued(1000 + index, 6000 + index, 1, `unrelated-${index}`),
					);
					rawRequest.mockResolvedValueOnce(page(records, 513));
				}
			}
			await expect(
				offerMarkedSonarrMissingEpisode(
					f.db,
					marker,
					{ rawRequest },
					runtime,
					"existing",
					async () => true,
				),
			).resolves.toMatchObject({ kind: "not-offered" });
			expect(rawRequest).toHaveBeenCalledTimes(requestCount);
			expect(rawRequest.mock.calls.every(([, , options]) => options.method === "GET")).toBe(true);
			expect(f.mark).toHaveBeenLastCalledWith(
				expect.objectContaining({ data: { phase: "PROVEN_NOT_OFFERED" } }),
			);
		},
	);

	it("refuses conflicting scopes for the same episode across distinct downloads", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, r);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(page([queued(1, 501, 1, "d1"), queued(2, 501, 4, "d2")]))
			.mockResolvedValueOnce(Response.json(response, { status: 201 }));
		const outcome = await offerMarkedSonarrMissingEpisode(
			f.db,
			marker,
			{ rawRequest },
			runtime,
			"independent",
			async () => true,
		);
		expect(outcome).toEqual({
			kind: "not-offered",
			queueEvidence: {
				kind: "unverifiable",
				overlap: { reason: "ambiguous-identity", rawRequestInvoked: true },
			},
		});
		expect(rawRequest.mock.calls.map((call) => call[2]?.method)).toEqual(["GET", "GET"]);
		expect(f.mark).toHaveBeenLastCalledWith(
			expect.objectContaining({
				data: { phase: "PROVEN_NOT_OFFERED" },
			}),
		);
	});

	it("allows distinct downloads reporting the same episode and consistent scope", async () => {
		const f = fixture();
		const r = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, r);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(page([queued(1, 501, 1, "d1"), queued(2, 501, 1, "d2")]))
			.mockResolvedValueOnce(Response.json(response, { status: 201 }));
		await expect(
			offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"independent",
				async () => true,
			),
		).resolves.toMatchObject({ kind: "acknowledged" });
		expect(rawRequest.mock.calls.map((call) => call[2]?.method)).toEqual(["GET", "GET", "POST"]);
	});

	it.each(["first", "overlap"] as const)(
		"refuses a %s queue GET after peer renewal and wall-clock rollback",
		async (stage) => {
			const clock = vi.spyOn(Date, "now").mockReturnValue(Number(anchoredResetAt - 100n));
			const admissionCheck = vi.mocked(assertRestoreRuntimeOperation);
			try {
				const f = fixture();
				const r = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
				const marker = await markSonarrMissingOffer(f.db, r);
				let checks = 0;
				let retiredWindow = false;
				admissionCheck.mockImplementation(async () => {
					if (++checks === (stage === "first" ? 2 : 3)) {
						clock.mockReturnValue(Number(anchoredResetAt + 1n));
						retiredWindow = true;
						clock.mockReturnValue(Number(anchoredResetAt - 100n));
					}
				});
				f.control.mockImplementation(async ({ where }) => {
					if (retiredWindow && where.budgetResetAtMs === anchoredResetAt) return null;
					return {
						budgetResetAtMs: retiredWindow ? anchoredResetAt + 3_600_000n : anchoredResetAt,
						reservedReads: retiredWindow ? 0 : 3,
						reservedOffers: retiredWindow ? 0 : 1,
					};
				});
				const rawRequest = vi
					.fn()
					.mockResolvedValueOnce(activeQueue(0))
					.mockResolvedValueOnce(page([]));
				await expect(
					offerMarkedSonarrMissingEpisode(
						f.db,
						marker,
						{ rawRequest },
						runtime,
						"independent",
						async () => true,
					),
				).resolves.toMatchObject({ kind: "not-offered" });
				expect(retiredWindow).toBe(true);
				expect(rawRequest.mock.calls.map((call) => call[2]?.method)).toEqual(
					stage === "first" ? [] : ["GET"],
				);
			} finally {
				clock.mockRestore();
				admissionCheck.mockReset().mockResolvedValue(undefined);
			}
		},
	);

	it("retires a known unsent season without falling back to an episode when membership changed", async () => {
		const f = fixture();
		const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, reservation);
		const rawRequest = vi.fn();
		expect(
			await offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"existing",
				async () => false,
			),
		).toMatchObject({ kind: "not-offered" });
		expect(rawRequest).not.toHaveBeenCalled();
		expect(f.mark).toHaveBeenLastCalledWith(
			expect.objectContaining({ data: { phase: "PROVEN_NOT_OFFERED" } }),
		);
	});

	it("retires a known unsent season when a final membership read failed", async () => {
		const f = fixture();
		const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, reservation);
		const rawRequest = vi.fn();
		expect(
			await offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"existing",
				async () => {
					throw new Error("changed Wanted scope");
				},
			),
		).toMatchObject({ kind: "not-offered" });
		expect(rawRequest).not.toHaveBeenCalled();
		expect(f.mark).toHaveBeenLastCalledWith(
			expect.objectContaining({ data: { phase: "PROVEN_NOT_OFFERED" } }),
		);
	});

	it("keeps a season held when the unverifiable active queue cannot be followed by known retirement", async () => {
		const f = fixture();
		const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, reservation);
		f.mark.mockRejectedValueOnce(new Error("Synthetic retirement acknowledgment lost"));
		const rawRequest = vi.fn().mockResolvedValueOnce(Response.json({ totalRecords: null }));
		const offer = () =>
			offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"existing",
				async () => true,
			);
		await expect(offer()).resolves.toEqual({
			kind: "held",
			queueEvidence: { kind: "active-unverifiable" },
		});
		await expect(offer()).resolves.toEqual({ kind: "held" });
		expect(rawRequest).toHaveBeenCalledOnce();
		expect(rawRequest.mock.calls[0]?.[2]).toMatchObject({ method: "GET" });
		expect(
			f.mark.mock.calls.filter(([arg]) => arg.data.phase === "PROVEN_NOT_OFFERED"),
		).toHaveLength(1);
	});

	it.each([
		[
			"completed-but-not-imported overlap",
			[{ ...queued(1001, 522, 2, "awaiting-import"), status: "completed" }],
			1,
			"scope-conflict",
		],
		[
			"cross-season bundle",
			[queued(1001, 501, 1, "bundle"), queued(1002, 541, 4, "bundle")],
			2,
			"unverifiable",
		],
		[
			"duplicate rows",
			[queued(1001, 501, 1, "one"), queued(1001, 501, 1, "one")],
			2,
			"unverifiable",
		],
		[
			"duplicate pending queue id",
			[
				{ ...queued(1001, 501, 1, ""), downloadId: null, status: "delay" },
				{ ...queued(1001, 541, 4, ""), downloadId: null, status: "downloadClientUnavailable" },
			],
			2,
			"unverifiable",
		],
		[
			"contradictory pending state",
			[{ ...queued(1001, 501, 1, "tracked"), status: "delay" }],
			1,
			"unverifiable",
		],
		[
			"same episode in conflicting pending and matched scopes",
			[
				{ ...queued(1001, 501, 1, ""), downloadId: null, status: "delay" },
				queued(1002, 501, 4, "matched"),
			],
			2,
			"unverifiable",
		],
		["incomplete result", [queued(1001, 501, 1, "one")], 2, "unverifiable"],
		["unknown season", [{ seriesId: 5, episodeId: 501 }], 1, "unverifiable"],
	] as const)("withholds on %s despite spare capacity", async (_name, rows, total, reason) => {
		const f = fixture({ queueThreshold: 10 });
		const reservation = await reserveSonarrMissingOffer(f.db, { ...request(), target: season });
		const marker = await markSonarrMissingOffer(f.db, reservation);
		const rawRequest = vi
			.fn()
			.mockResolvedValueOnce(activeQueue(0))
			.mockResolvedValueOnce(page([...rows], total));
		expect(
			await offerMarkedSonarrMissingEpisode(
				f.db,
				marker,
				{ rawRequest },
				runtime,
				"existing",
				async () => true,
			),
		).toMatchObject({ kind: "not-offered", queueEvidence: { kind: reason } });
		expect(rawRequest).toHaveBeenCalledTimes(2);
		expect(rawRequest.mock.calls[0]?.[1]).toContain("status=queued");
		expect(rawRequest.mock.calls[1]?.[1]).not.toContain("status=");
	});
});
