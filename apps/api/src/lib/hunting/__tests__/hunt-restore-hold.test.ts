import { describe, expect, it, vi } from "vitest";
import {
	assertNoHuntRestoreAuthority,
	type HuntRestoreTransaction,
	writeHuntRestoreHold,
} from "../hunt-restore-hold.js";

const destination = "synthetic-destination";
const restoreId = "synthetic-restore";
const active = {
	id: 1,
	protocolVersion: 1,
	incarnation: destination,
	state: "ACTIVE",
	authorityEpoch: 4n,
	boundInstanceId: "previous-sonarr",
	boundConnectionWitness: "previous-connection",
	lastRestoreId: null,
} as const;

function fixture(rows: readonly unknown[] = [active], retainedClaims = 0, updated = 1) {
	const findMany = vi.fn().mockResolvedValue(rows);
	const create = vi.fn().mockResolvedValue({ id: 1 });
	const updateMany = vi.fn().mockResolvedValue({ count: updated });
	const findClaim = vi.fn().mockResolvedValue(retainedClaims ? [{ operationId: "uncertain" }] : []);
	const findMovieClaim = vi.fn().mockResolvedValue([]);
	const tx = {
		huntDispatchControl: { findMany, create, updateMany },
		huntDispatchClaim: { findMany: findClaim },
		huntMovieDispatchClaim: { findMany: findMovieClaim },
	} as unknown as HuntRestoreTransaction;
	return { tx, findMany, create, updateMany, findClaim, findMovieClaim };
}

describe("destination-local Hunting hold in replacement", () => {
	it("enrolls an empty destination in the held state without granting command authority", async () => {
		const f = fixture([]);
		await writeHuntRestoreHold(f.tx, destination, restoreId);
		expect(f.create).toHaveBeenCalledWith({
			data: {
				id: 1,
				protocolVersion: 1,
				incarnation: destination,
				state: "HELD",
				authorityEpoch: 1n,
				lastRestoreId: restoreId,
			},
			select: { id: true },
		});
		expect(f.updateMany).not.toHaveBeenCalled();
	});

	it("updates exactly the witnessed local control and leaves claims and allowance intact", async () => {
		const f = fixture();
		await writeHuntRestoreHold(f.tx, destination, restoreId);
		expect(f.updateMany).toHaveBeenCalledWith({
			where: active,
			data: { state: "HELD", authorityEpoch: { increment: 1n }, lastRestoreId: restoreId },
		});
		expect(f.findClaim).not.toHaveBeenCalled();
		expect(f.create).not.toHaveBeenCalled();
	});

	it("leaves the anchored version-2 allowance and pending claims destination-local", async () => {
		const row = { ...active, protocolVersion: 2, budgetResetAtMs: 1_800_000n };
		const f = fixture([row], 1);
		await writeHuntRestoreHold(f.tx, destination, restoreId);
		expect(f.updateMany).toHaveBeenCalledWith({
			where: row,
			data: { state: "HELD", authorityEpoch: { increment: 1n }, lastRestoreId: restoreId },
		});
		expect(f.findClaim).not.toHaveBeenCalled();
	});

	it.each(["marked", "unreadable"])(
		"fails closed without a control when the movie ledger is %s",
		async (state) => {
			const f = fixture([]);
			if (state === "marked") f.findMovieClaim.mockResolvedValue([{ operationId: "movie" }]);
			else f.findMovieClaim.mockRejectedValue(new Error("unavailable"));
			await expect(writeHuntRestoreHold(f.tx, destination, restoreId)).rejects.toThrow();
			await expect(assertNoHuntRestoreAuthority(f.tx)).rejects.toThrow();
			expect(f.findMovieClaim).toHaveBeenCalledWith({ select: { operationId: true }, take: 1 });
			expect(f.create).not.toHaveBeenCalled();
			expect(f.updateMany).not.toHaveBeenCalled();
		},
	);

	it("refuses to create a new control when its claim ledger already has evidence", async () => {
		const f = fixture([], 1);
		await expect(writeHuntRestoreHold(f.tx, destination, restoreId)).rejects.toThrow();
		expect(f.create).not.toHaveBeenCalled();
	});

	it.each([
		{ id: 3 },
		{ protocolVersion: 2 },
		{ boundInstanceId: active.boundInstanceId },
		{ boundConnectionWitness: null },
		{ lastRestoreId: "different-restore" },
		{ incarnation: "different-installation" },
	])("rejects a malformed secondary allowance before fencing any row: %o", async (change) => {
		const root = { ...active, protocolVersion: 3, budgetResetAtMs: 1_800_000n };
		const secondary = {
			...root,
			id: 2,
			protocolVersion: 3,
			boundInstanceId: "second",
			boundConnectionWitness: "second-connection",
			...change,
		};
		const f = fixture([root, secondary]);
		await expect(writeHuntRestoreHold(f.tx, destination, restoreId)).rejects.toThrow();
		expect(f.updateMany).not.toHaveBeenCalled();
	});

	it.each([
		[{ ...active, incarnation: "other-destination" }],
		[{ ...active, protocolVersion: 2 }],
		[{ ...active, protocolVersion: 3, budgetResetAtMs: 1_800_000n }],
		[
			{ ...active, protocolVersion: 2, budgetResetAtMs: 1_800_000n },
			{
				...active,
				id: 2,
				protocolVersion: 3,
				boundInstanceId: "peer",
				budgetResetAtMs: 1_800_000n,
			},
		],
		[{ ...active, authorityEpoch: -1n }],
		[{ ...active, boundConnectionWitness: null }],
		[{ ...active, lastRestoreId: restoreId }],
		[active, { ...active, id: 2 }],
	])("refuses contradictory or ambiguous authority: %o", async (...rows) => {
		const f = fixture(rows);
		await expect(writeHuntRestoreHold(f.tx, destination, restoreId)).rejects.toThrow();
		expect(f.updateMany).not.toHaveBeenCalled();
	});

	it("refuses an update that missed its exact witnessed control", async () => {
		const f = fixture([active], 0, 0);
		await expect(writeHuntRestoreHold(f.tx, destination, restoreId)).rejects.toThrow();
		expect(f.updateMany).toHaveBeenCalledOnce();
	});
});

describe("replacement outside admitted Restore", () => {
	it("permits the internal no-authority path on an empty destination", async () => {
		const f = fixture([]);
		await expect(assertNoHuntRestoreAuthority(f.tx)).resolves.toBeUndefined();
		expect(f.findClaim).toHaveBeenCalledOnce();
		expect(f.create).not.toHaveBeenCalled();
	});

	it("refuses unadmitted replacement with a present control row or claim", async () => {
		const control = fixture();
		await expect(assertNoHuntRestoreAuthority(control.tx)).rejects.toThrow();
		expect(control.findClaim).not.toHaveBeenCalled();
		await expect(assertNoHuntRestoreAuthority(fixture([], 1).tx)).rejects.toThrow();
	});
});
