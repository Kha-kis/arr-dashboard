import type { Prisma } from "../prisma.js";
import { validHuntControlLayout } from "./hunt-control-layout.js";

export type HuntRestoreTransaction = Pick<
	Prisma.TransactionClient,
	"huntDispatchControl" | "huntDispatchClaim" | "huntMovieDispatchClaim"
>;

const controlSelection = {
	id: true,
	protocolVersion: true,
	incarnation: true,
	state: true,
	authorityEpoch: true,
	boundInstanceId: true,
	boundConnectionWitness: true,
	lastRestoreId: true,
	budgetResetAtMs: true,
} as const satisfies Prisma.HuntDispatchControlSelect;

const maximumEpoch = 9223372036854775807n;

function refuse(): never {
	throw new Error("Hunting Restore hold could not be recorded");
}

/** Runtime-less replacements may only proceed while Hunting has no local authority records. */
export async function assertNoHuntRestoreAuthority(tx: HuntRestoreTransaction): Promise<void> {
	const controls = await tx.huntDispatchControl.findMany({ select: { id: true }, take: 1 });
	if (controls.length > 0) refuse();
	await assertEmptyClaimLedgers(tx);
}

async function assertEmptyClaimLedgers(tx: HuntRestoreTransaction): Promise<void> {
	const query = { select: { operationId: true }, take: 1 } as const;
	if ((await tx.huntDispatchClaim.findMany(query)).length > 0) refuse();
	if ((await tx.huntMovieDispatchClaim.findMany(query)).length > 0) refuse();
}

/** Write within the admitted Restore replacement transaction, before its commit marker. */
export async function writeHuntRestoreHold(
	tx: HuntRestoreTransaction,
	destination: string,
	restoreId: string,
): Promise<void> {
	if (!destination || !restoreId) refuse();

	const rows = await tx.huntDispatchControl.findMany({
		select: controlSelection,
		orderBy: { id: "asc" },
	});
	const current = rows[0];
	if (!current) {
		await assertEmptyClaimLedgers(tx);
		const result = await tx.huntDispatchControl.create({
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
		if (result.id !== 1) refuse();
		return;
	}

	// Every allowance is installation-local. Validate the entire set before
	// fencing it in root-first order inside the replacement transaction.
	if (!validHuntControlLayout(rows)) refuse();
	for (const row of rows) {
		if (
			row.incarnation !== destination ||
			row.authorityEpoch < 0n ||
			row.authorityEpoch >= maximumEpoch ||
			row.lastRestoreId === restoreId ||
			(row.state === "ACTIVE" &&
				(!row.boundInstanceId ||
					!row.boundConnectionWitness ||
					(row.protocolVersion !== 1 &&
						(typeof row.budgetResetAtMs !== "bigint" || row.budgetResetAtMs <= 0n))))
		)
			refuse();
	}
	for (const row of rows) {
		const result = await tx.huntDispatchControl.updateMany({
			where: row,
			data: { state: "HELD", authorityEpoch: { increment: 1n }, lastRestoreId: restoreId },
		});
		if (result.count !== 1) refuse();
	}
}
