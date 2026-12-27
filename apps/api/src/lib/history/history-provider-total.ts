import { HISTORY_SOURCE_MAX_COUNT, type HistoryService } from "@arr/shared";

type Publication = {
	ownerId: string;
	instanceId: string;
	service: HistoryService;
	connectionGeneration: number;
	publicationRevision: number;
	observedAt: string;
};
export type HistoryTotalSnapshot = Publication & { total: number | null };

// The scheduler and route share one application client. Keep display-only
// hints out of the durable receipt and out of independently refreshable caches.
const totals = new WeakMap<object, Map<string, HistoryTotalSnapshot>>();

export function rememberHistoryTotal(client: object, snapshot: HistoryTotalSnapshot): void {
	let entries = totals.get(client);
	if (!entries) {
		entries = new Map();
		totals.set(client, entries);
	}
	entries.delete(snapshot.instanceId);
	if (snapshot.total === null) return;
	entries.set(snapshot.instanceId, snapshot);
	if (entries.size > HISTORY_SOURCE_MAX_COUNT) {
		const oldest = entries.keys().next();
		if (!oldest.done) entries.delete(oldest.value);
	}
}

export function readHistoryTotal(client: unknown, publication: Publication): number | null {
	if (!client || typeof client !== "object") return null;
	const saved = totals.get(client)?.get(publication.instanceId);
	if (
		!saved ||
		saved.ownerId !== publication.ownerId ||
		saved.service !== publication.service ||
		saved.connectionGeneration !== publication.connectionGeneration ||
		saved.publicationRevision !== publication.publicationRevision ||
		saved.observedAt !== publication.observedAt
	)
		return null;
	return saved.total;
}
