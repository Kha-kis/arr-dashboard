import type { CacheHealthResponse } from "@arr/shared";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { libraryCleanupKeys, libraryKeys, plexKeys, pulseKeys } from "../../../lib/query-keys";
import { readCacheHealth, readLibraryStatus } from "../library-publications";

function report(time: string, busy = false) {
	return {
		instances: [
			{
				service: "sonarr",
				instanceId: "a",
				instanceName: "A",
				syncStatus: {
					lastFullSync: time,
					syncInProgress: busy,
					itemCount: 6,
					lastError: null,
					lastSyncDurationMs: 6,
					pollingEnabled: true,
					pollingIntervalMins: 5,
				},
			},
		],
	};
}
const pageA = libraryKeys.list({ instanceId: "a" });
const pageB = libraryKeys.list({ instanceId: "b" });
const options = libraryCleanupKeys.fieldOptions;
it("observes a later publication without a timer or a visible busy interval", async () => {
	const client = new QueryClient();
	for (const key of [pageA, pageB, libraryKeys.list({}), options, pulseKeys.all])
		client.setQueryData(key, "before");
	const queryKey = libraryKeys.syncStatus;
	client.setQueryData(queryKey, report("2026-12-01T00:00:00Z"));
	const read = vi
		.fn()
		.mockResolvedValueOnce(report("2026-12-01T00:00:00Z"))
		.mockResolvedValueOnce(report("2026-12-02T00:00:00Z"));
	const refresh = () =>
		client.fetchQuery({ queryKey, queryFn: (context) => readLibraryStatus(context, read) });
	await refresh();
	expect(client.getQueryData(pageA)).toEqual("before");
	expect(client.getQueryData(options)).toEqual("before");
	await refresh();
	expect(client.getQueryData(pageA)).toBeUndefined();
	expect(client.getQueryData(pageB)).toEqual("before");
	expect(client.getQueryData(libraryKeys.list({}))).toBeUndefined();
	expect(client.getQueryData(options)).toBeUndefined();
	expect(client.getQueryState(pulseKeys.all)?.isInvalidated).toBe(true);
	expect(read).toHaveBeenCalledTimes(2);
	client.clear();
});
it("drops field options when a refreshed provider loses authority", async () => {
	const client = new QueryClient();
	const queryKey = plexKeys.cacheHealth();
	const prior: CacheHealthResponse = {
		items: [
			{
				instanceId: "plex",
				instanceName: "example",
				cacheType: "plex",
				lastRefreshedAt: "2026-12-01T00:00:00Z",
				lastResult: "success",
				itemCount: 123,
				lastErrorMessage: null,
				isStale: false,
			},
		],
	};
	client.setQueryData(queryKey, prior);
	client.setQueryData(options, ["A", "B"]);
	const updated: CacheHealthResponse = { items: [{ ...prior.items[0]!, lastResult: "partial" }] };
	await client.fetchQuery({
		queryKey,
		queryFn: (ctx) => readCacheHealth(ctx, async () => updated),
	});
	expect(client.getQueryData(options)).toBeUndefined();
	client.clear();
});
it("does not invalidate the replacement owner's data when a cancelled query resolves", async () => {
	const client = new QueryClient();
	const queryKey = libraryKeys.syncStatus;
	client.setQueryData(queryKey, report("2026-12-01T00:00:00Z"));
	let resolve!: () => void;
	const waiting = new Promise<void>((done) => {
		resolve = done;
	});
	const old = client
		.fetchQuery({
			queryKey,
			queryFn: (ctx) =>
				readLibraryStatus(ctx, async () => {
					await waiting;
					return report("2026-12-02T00:00:00Z");
				}),
		})
		.catch(() => undefined);
	client.clear();
	client.setQueryData(options, ["new owner"]);
	resolve();
	await old;
	expect(client.getQueryData(options)).toEqual(["new owner"]);
	client.clear();
});

it.each(["busy", "failed", "published"])(
	"retains open details during %s while blocking late responses",
	async (phase) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		const time = "2026-12-01T00:00:00Z";
		const queryKey = libraryKeys.syncStatus;
		client.setQueryData(queryKey, report(time));
		let late!: (s: string) => void;
		const old = new Promise<string>((resolve) => {
			late = resolve;
		});
		let finish!: (s: string) => void;
		const fresh = new Promise<string>((resolve) => {
			finish = resolve;
		});
		const read = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh);
		client.setQueryData(pageA, "album open");
		client.setQueryData(pageB, "other");
		client.setQueryData(options, "labels");
		const observer = new QueryObserver(client, { queryKey: pageA, queryFn: read });
		const values: unknown[] = [];
		const unsubscribe = observer.subscribe((r) => values.push(r.data));
		const running = observer.refetch();
		const next = report(phase === "published" ? "2026-12-01T00:05:00Z" : time, phase === "busy");
		if (phase === "failed")
			Object.assign(next.instances[0]!.syncStatus, { lastError: "interrupted" });
		await client.fetchQuery({
			queryKey,
			staleTime: 0,
			queryFn: (context) => readLibraryStatus(context, async () => next),
		});
		expect(client.getQueryData(pageA)).toEqual("album open");
		expect(client.getQueryData(pageB)).toEqual("other");
		expect(client.getQueryData(options)).toEqual(phase === "published" ? undefined : "labels");
		expect(read).toHaveBeenCalledTimes(2);
		finish("latest");
		await vi.waitFor(() => expect(client.getQueryData(pageA)).toBe("latest"));
		late("superseded");
		await running;
		expect(values).not.toContain(undefined);
		expect(values).not.toContain("superseded");
		unsubscribe();
		client.clear();
	},
);

it("cancels a first Pulse response that predates the observed publication", async () => {
	const client = new QueryClient();
	const key = libraryKeys.syncStatus;
	client.setQueryData(key, report("2026-12-01T00:00:00Z"));
	let late!: (val: string) => void;
	const earlier = new Promise<string>((resolve) => {
		late = resolve;
	});
	const read = vi.fn().mockReturnValueOnce(earlier).mockResolvedValueOnce("published");
	const observer = new QueryObserver(client, { queryKey: pulseKeys.attention(), queryFn: read });
	const unsubscribe = observer.subscribe(() => {});
	await client.fetchQuery({
		queryKey: key,
		queryFn: (c) => readLibraryStatus(c, async () => report("2026-12-02T00:00:00Z")),
	});
	late("earlier");
	await vi.waitFor(() => expect(client.getQueryData(pulseKeys.attention())).toBe("published"));
	expect(read).toHaveBeenCalledTimes(2);
	unsubscribe();
	client.clear();
});

it.each(["removed", "reclassified"])(
	"resets a %s old source without blanking the other publishing page",
	async (mode) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		const queryKey = libraryKeys.syncStatus;
		const time = "2026-12-01T00:00:00Z";
		const a = report(time).instances[0]!;
		const b = { ...a, instanceId: "b", instanceName: "B" };
		const oldPage = libraryKeys.list({ instanceId: "a", service: "sonarr" });
		const other = libraryKeys.list({ instanceId: "b", service: "sonarr" });
		const newPage = libraryKeys.list({ instanceId: "a", service: "radarr" });
		for (const page of [oldPage, other, newPage]) client.setQueryData(page, "existing");
		client.setQueryData(queryKey, { instances: [a, b] });
		const responses: unknown[] = [];
		const observer = new QueryObserver(client, { queryKey: other, queryFn: async () => "updated" });
		const stop = observer.subscribe((r) => responses.push(r.data));
		const next = {
			instances: [
				...(mode === "removed" ? [] : [{ ...a, service: "radarr" }]),
				{ ...b, syncStatus: { ...b.syncStatus, lastFullSync: "2026-12-02T00:00:00Z" } },
			],
		};
		try {
			await client.fetchQuery({
				queryKey,
				staleTime: 0,
				queryFn: (context) => readLibraryStatus(context, vi.fn().mockResolvedValue(next)),
			});
			expect(client.getQueryData(oldPage)).toBeUndefined();
			expect(client.getQueryData(newPage)).toBe(mode === "removed" ? "existing" : undefined);
			await vi.waitFor(() => expect(client.getQueryData(other)).toBe("updated"));
			expect(responses).not.toContain(undefined);
		} finally {
			stop();
			client.clear();
		}
	},
);
