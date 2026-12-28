import type { CacheHealthResponse } from "@arr/shared";
import type { QueryClient, QueryFilters, QueryFunctionContext } from "@tanstack/react-query";
import type { LibrarySyncStatusResponse } from "../../lib/api-client/library";
import { libraryCleanupKeys, libraryKeys, pulseKeys } from "../../lib/query-keys";

// Service edits can change membership and identity. Even a first fetch without
// any cached data must be cancelled, otherwise invalidateQueries reuses it.
export function resetLibrarySources(client: QueryClient) {
	for (const queryKey of [libraryKeys.all, libraryCleanupKeys.fieldOptions, pulseKeys.all]) {
		void client.resetQueries({ queryKey });
	}
}

// invalidateQueries reuses an in-flight first request. Cancel that request
// first, retaining the last completed snapshot for a mounted observer.
function refresh(client: QueryClient, filters: QueryFilters) {
	void client.cancelQueries(filters);
	void client.invalidateQueries(filters);
}

export async function readLibraryStatus(
	{ client, queryKey, signal }: QueryFunctionContext,
	read: () => Promise<LibrarySyncStatusResponse>,
) {
	const before = client.getQueryData<LibrarySyncStatusResponse>(queryKey);
	const next = await read();
	if (signal.aborted || !before) return next;
	type Source = LibrarySyncStatusResponse["instances"][number];
	const prior = new Map(before.instances.map((instance) => [instance.instanceId, instance]));
	const lost: Source[] = [];
	const published: Source[] = [];
	const changed: Source[] = [];
	for (const instance of next.instances) {
		const { instanceId, service, syncStatus: status } = instance;
		const old = prior.get(instanceId);
		prior.delete(instanceId);
		if (old && old.service !== service) {
			// Reassignment invalidates both the former and the new service filter.
			lost.push(old, instance);
			continue;
		}
		if (old?.syncStatus.lastFullSync && !status.lastFullSync) {
			lost.push(old);
			continue;
		}
		if (!old || old.syncStatus.lastFullSync !== status.lastFullSync) published.push(instance);
		if (
			!old ||
			old.syncStatus.lastFullSync !== status.lastFullSync ||
			old.syncStatus.itemCount !== status.itemCount ||
			old.syncStatus.lastError !== status.lastError ||
			old.syncStatus.syncInProgress !== status.syncInProgress
		)
			changed.push(instance);
	}
	lost.push(...prior.values());
	if (lost.length || changed.length) {
		const matches = (params: unknown, sources: Source[]) => {
			if (params === libraryKeys.filtering[1]) return sources.length > 0;
			if (!params || typeof params !== "object") return false;
			const filter = params as { instanceId?: string; service?: string };
			return sources.some(
				(source) =>
					(!filter.service || source.service.toLowerCase() === filter.service.toLowerCase()) &&
					(!filter.instanceId || source.instanceId === filter.instanceId),
			);
		};
		// Authority loss wins for overlapping views. Other active pages keep
		// their last publication while fetching the replacement.
		if (lost.length)
			void client.resetQueries({
				queryKey: libraryKeys.all,
				predicate: ({ queryKey: [, params] }) => matches(params, lost),
			});
		if (published.length)
			client.removeQueries({
				queryKey: libraryKeys.all,
				type: "inactive",
				predicate: (q) =>
					q.getObserversCount() === 0 &&
					!matches(q.queryKey[1], lost) &&
					matches(q.queryKey[1], published),
			});
		if (changed.length)
			refresh(client, {
				queryKey: libraryKeys.all,
				predicate: ({ queryKey: [, params] }) => !matches(params, lost) && matches(params, changed),
			});
		if (published.length || lost.length)
			void client.resetQueries({ queryKey: libraryCleanupKeys.fieldOptions });
		refresh(client, { queryKey: pulseKeys.all });
	}
	return next;
}

// A refresh POST acknowledges work. The read after publication is what
// invalidates browser choices, including partial or lost evidence.
export async function readCacheHealth(
	{ client, queryKey, signal }: QueryFunctionContext,
	read: () => Promise<CacheHealthResponse>,
) {
	const before = client.getQueryData<CacheHealthResponse>(queryKey);
	const next = await read();
	if (!signal.aborted && before && healthVersion(before) !== healthVersion(next)) {
		void client.resetQueries({ queryKey: libraryCleanupKeys.fieldOptions });
		refresh(client, { queryKey: pulseKeys.all });
	}
	return next;
}
function healthVersion(status: CacheHealthResponse) {
	return JSON.stringify(
		status.items
			.map((item) => [
				item.instanceId,
				item.cacheType,
				item.lastRefreshedAt,
				item.lastResult,
				item.itemCount,
				item.isStale,
				item.evidence?.authority,
			])
			.sort(),
	);
}
