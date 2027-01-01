import type { HuntDispatchControl } from "../prisma.js";

// Row 1 remains both the original binding and the common ordering lock. New
// rows are append-only. A slot number never identifies the upstream server.
export function validHuntControlLayout(
	rows: readonly Pick<
		HuntDispatchControl,
		| "id"
		| "protocolVersion"
		| "boundInstanceId"
		| "boundConnectionWitness"
		| "incarnation"
		| "lastRestoreId"
	>[],
) {
	const first = rows[0];
	if (!first) return true;
	if (rows.length === 1 && first.protocolVersion !== 4)
		return first.id === 1 && (first.protocolVersion === 1 || first.protocolVersion === 2);
	// Singleton readers only inspect row 1. A peer is safe only if the root
	// itself also fences those readers, including their in-flight reservations.
	const seen = new Set<string>();
	for (const [index, row] of rows.entries()) {
		if (
			row.id !== index + 1 ||
			(first.protocolVersion !== 3 && first.protocolVersion !== 4) ||
			row.protocolVersion !== first.protocolVersion ||
			row.incarnation !== first.incarnation ||
			row.lastRestoreId !== first.lastRestoreId ||
			!row.boundInstanceId ||
			!row.boundConnectionWitness ||
			seen.has(row.boundInstanceId)
		)
			return false;
		seen.add(row.boundInstanceId);
	}
	return true;
}
