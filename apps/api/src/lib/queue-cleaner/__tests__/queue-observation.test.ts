import { once } from "node:events";
import { createServer } from "node:http";
import { NotFoundError, RadarrClient, ReadarrClient, SonarrClient } from "arr-sdk";
import { expect, it, vi } from "vitest";
import { queueDownloadKey } from "../import-receipt.js";
import {
	buildQueueSnapshot,
	QueueObservationError,
	readCompleteQueue,
	readCurrentQueueItem,
	readSonarrSourceQueue,
	resolveArrSourceFromSnapshot,
	usesListQueueObservation,
} from "../queue-observation.js";

it.each([
	{ service: "SONARR", Client: SonarrClient, media: { seriesId: 101 }, includeUnknown: null },
	{ service: "RADARR", Client: RadarrClient, media: { movieId: 101 }, includeUnknown: "true" },
])(
	"finds an exact $service target on a witnessed later page using the installed SDK",
	async ({ service, Client, media, includeUnknown }) => {
		const requests: string[] = [];
		const includeUnknownRequests: Array<string | null> = [];
		let targetReads = 0;
		const target = { id: 88, downloadId: "target-download", ...media, protocol: "usenet" };
		const currentTarget = { ...target, title: "Current title" };
		const server = createServer((request, response) => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			response.setHeader("content-type", "application/json");
			if (request.method !== "GET" || url.pathname !== "/api/v3/queue") {
				requests.push(url.pathname);
				response.statusCode = 404;
				response.end("{}");
				return;
			}

			const page = Number(url.searchParams.get("page"));
			requests.push(String(page));
			includeUnknownRequests.push(url.searchParams.get("includeUnknownMovieItems"));
			const record =
				page === 1
					? { ...target, id: 1, downloadId: "other-download" }
					: ++targetReads === 1
						? target
						: currentTarget;
			response.end(
				JSON.stringify({
					page,
					pageSize: 1,
					totalRecords: 2,
					records: [record],
				}),
			);
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (typeof address !== "object" || address === null) throw new Error("Missing fixture port");
			const baseUrl = `http://127.0.0.1:${address.port}`;
			const client = new Client({ baseUrl, apiKey: "synthetic-test-key" });

			// Test the provider route directly. The SDK can implement getById with a list read.
			await expect(client.get(`/api/v3/queue/${target.id}`)).rejects.toBeInstanceOf(NotFoundError);
			const singleRead = vi.spyOn(client.queue, "getById");
			await expect(readCurrentQueueItem(client, service, target.id)).resolves.toEqual(
				currentTarget,
			);
			expect(singleRead).not.toHaveBeenCalled();
			expect(requests).toEqual(["/api/v3/queue/88", "1", "2", "1", "2"]);
			expect(includeUnknownRequests).toEqual(Array(4).fill(includeUnknown));
		} finally {
			server.close();
			server.closeAllConnections();
			await once(server, "close");
		}
	},
);

it.each([
	{ lastPage: [{ id: 2, downloadId: "changed-other" }], error: /changed between observations/ },
	{ lastPage: [], error: /truncated or inconsistent/ },
])("withholds a found target when a later queue page is $error", async ({ lastPage, error }) => {
	const client = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const target = { id: 1, downloadId: "target" };
	const other = { id: 2, downloadId: "other" };
	const page = (number: number, records: Array<typeof target>) => ({
		page: number,
		pageSize: 1,
		totalRecords: 2,
		records,
	});
	const read = vi
		.spyOn(client.queue, "get")
		.mockResolvedValueOnce(page(1, [target]))
		.mockResolvedValueOnce(page(2, [other]))
		.mockResolvedValueOnce(page(1, [target]))
		.mockResolvedValueOnce(page(2, lastPage));

	await expect(readCurrentQueueItem(client, "SONARR", target.id)).rejects.toThrow(error);

	expect(read.mock.calls.map(([options]) => options?.page)).toEqual([1, 2, 1, 2]);
});

it("accepts reordered pass-1/pass-2 pages when IDs and fingerprints match and sorts by id", async () => {
	const client = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const first = { id: 10, downloadId: "dl-a", seriesId: 1, protocol: "usenet" as const };
	const second = { id: 20, downloadId: "dl-b", seriesId: 2, protocol: "usenet" as const };
	const page = (number: number, records: Array<typeof first>) => ({
		page: number,
		pageSize: 1,
		totalRecords: 2,
		records,
	});
	const read = vi
		.spyOn(client.queue, "get")
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [second]))
		.mockResolvedValueOnce(page(1, [second]))
		.mockResolvedValueOnce(page(2, [first]));

	const result = await readCompleteQueue(client, "SONARR");
	expect(result.map((item) => item.id)).toEqual([10, 20]);
	expect(read.mock.calls.map(([options]) => options?.page)).toEqual([1, 2, 1, 2]);
});

type SonarrQueueFixture = {
	id: number;
	downloadId: string;
	seriesId: number;
	protocol: "usenet";
	series: { id: number; tags: number[]; qualityProfileId: number };
};

it.each([
	{
		label: "downloadId",
		mutate: (item: SonarrQueueFixture): SonarrQueueFixture => ({
			...item,
			downloadId: "dl-mutated",
		}),
		sonarrOptions: undefined,
	},
	{
		label: "Sonarr parent tag policy evidence",
		mutate: (item: SonarrQueueFixture): SonarrQueueFixture => ({
			...item,
			series: { id: 2, tags: [99], qualityProfileId: 1 },
		}),
		sonarrOptions: { includeUnknownSeriesItems: true, includeSeries: true },
	},
])("rejects reordered pass-2 pages when $label changes", async ({ mutate, sonarrOptions }) => {
	const client = new SonarrClient({
		baseUrl: "http://127.0.0.1:1",
		apiKey: "synthetic-test-key",
	});
	const first: SonarrQueueFixture = {
		id: 10,
		downloadId: "dl-a",
		seriesId: 1,
		protocol: "usenet",
		series: { id: 1, tags: [], qualityProfileId: 1 },
	};
	const second: SonarrQueueFixture = {
		id: 20,
		downloadId: "dl-b",
		seriesId: 2,
		protocol: "usenet",
		series: { id: 2, tags: [], qualityProfileId: 1 },
	};
	const page = (number: number, records: SonarrQueueFixture[]) => ({
		page: number,
		pageSize: 1,
		totalRecords: 2,
		records,
	});
	const read = vi
		.spyOn(client.queue, "get")
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [second]))
		.mockResolvedValueOnce(page(1, [mutate(second)]))
		.mockResolvedValueOnce(page(2, [first]));

	const error = await readCompleteQueue(client, "SONARR", sonarrOptions).catch(
		(err: unknown) => err,
	);
	expect(error).toBeInstanceOf(QueueObservationError);
	expect((error as QueueObservationError).category).toBe("queue-changed");
	expect((error as Error).message).toMatch(/changed between observations/);
	expect(read.mock.calls.map(([options]) => options?.page)).toEqual([1, 2, 1, 2]);
});

it("rejects pass-2 ID replacement in readWitnessedQueue even when totalRecords matches", async () => {
	const client = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const first = { id: 10, downloadId: "dl-a", seriesId: 1, protocol: "usenet" as const };
	const second = { id: 20, downloadId: "dl-b", seriesId: 2, protocol: "usenet" as const };
	const replaced = { id: 30, downloadId: "dl-c", seriesId: 3, protocol: "usenet" as const };
	const page = (number: number, records: Array<typeof first>) => ({
		page: number,
		pageSize: 1,
		totalRecords: 2,
		records,
	});
	const read = vi
		.spyOn(client.queue, "get")
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [second]))
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [replaced]));

	const error = await readCompleteQueue(client, "SONARR").catch((err: unknown) => err);
	expect(error).toBeInstanceOf(QueueObservationError);
	expect((error as QueueObservationError).category).toBe("queue-changed");
	expect((error as Error).message).toMatch(/changed between observations/);
	expect(read.mock.calls.map(([options]) => options?.page)).toEqual([1, 2, 1, 2]);
});

it("rejects duplicate IDs across pass-2 pages inside visitQueuePass", async () => {
	const client = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const first = { id: 10, downloadId: "dl-a", seriesId: 1, protocol: "usenet" as const };
	const second = { id: 20, downloadId: "dl-b", seriesId: 2, protocol: "usenet" as const };
	const page = (number: number, records: Array<typeof first>) => ({
		page: number,
		pageSize: 1,
		totalRecords: 2,
		records,
	});
	vi.spyOn(client.queue, "get")
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [second]))
		.mockResolvedValueOnce(page(1, [first]))
		.mockResolvedValueOnce(page(2, [first]));

	const error = await readCompleteQueue(client, "SONARR").catch((err: unknown) => err);
	expect(error).toBeInstanceOf(QueueObservationError);
	expect((error as QueueObservationError).category).toBe("pagination-invalid");
	expect((error as Error).message).toMatch(/pages overlap/);
});

it("rejects pass-2 strict-subset shrink even when every pass-2 item matches pass 1", async () => {
	const client = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const first = { id: 10, downloadId: "dl-a", seriesId: 1, protocol: "usenet" as const };
	const second = { id: 20, downloadId: "dl-b", seriesId: 2, protocol: "usenet" as const };
	vi.spyOn(client.queue, "get")
		.mockResolvedValueOnce({ page: 1, pageSize: 2, totalRecords: 2, records: [first, second] })
		.mockResolvedValueOnce({ page: 1, pageSize: 2, totalRecords: 1, records: [first] });

	const error = await readCompleteQueue(client, "SONARR").catch((err: unknown) => err);
	expect(error).toBeInstanceOf(QueueObservationError);
	expect((error as QueueObservationError).category).toBe("queue-changed");
});

it("classifies item-identity-invalid, queue-limit-exceeded, source-identity-unavailable, and Readarr ID mismatch", async () => {
	const sonarr = new SonarrClient({ baseUrl: "http://127.0.0.1:1", apiKey: "synthetic-test-key" });
	const getSpy = vi.spyOn(sonarr.queue, "get");

	getSpy.mockResolvedValueOnce({
		page: 1,
		pageSize: 1000,
		totalRecords: 100_001,
		records: [],
	});
	const limitErr = await readCompleteQueue(sonarr, "SONARR").catch((err: unknown) => err);
	expect(limitErr).toBeInstanceOf(QueueObservationError);
	expect((limitErr as QueueObservationError).category).toBe("queue-limit-exceeded");

	getSpy.mockResolvedValueOnce({
		page: 1,
		pageSize: 1,
		totalRecords: 1,
		records: [{ id: 0, downloadId: "dl-zero", protocol: "usenet" as const }],
	});
	const idErr = await readCompleteQueue(sonarr, "SONARR").catch((err: unknown) => err);
	expect(idErr).toBeInstanceOf(QueueObservationError);
	expect((idErr as QueueObservationError).category).toBe("item-identity-invalid");

	const sourceErr = await readSonarrSourceQueue(sonarr, 10, null, {
		includeUnknownSeriesItems: false,
	}).catch((err: unknown) => err);
	expect(sourceErr).toBeInstanceOf(QueueObservationError);
	expect((sourceErr as QueueObservationError).category).toBe("source-identity-unavailable");

	const readarr = new ReadarrClient({
		baseUrl: "http://127.0.0.1:1",
		apiKey: "synthetic-test-key",
	});
	vi.spyOn(readarr.queue, "getById").mockResolvedValue({
		id: 99,
		downloadId: "dl-other",
	} as never);
	const readarrErr = await readCurrentQueueItem(readarr, "READARR", 10).catch(
		(err: unknown) => err,
	);
	expect(readarrErr).toBeInstanceOf(QueueObservationError);
	expect((readarrErr as QueueObservationError).category).toBe("queue-changed");
});

it("indexes queue snapshots, sorts shared-download siblings, and rejects duplicate or invalid IDs", () => {
	const sharedRow = { id: 30, downloadId: "A".repeat(40), protocol: "torrent" as const };
	const otherRow = { id: 20, downloadId: "b".repeat(40), protocol: "torrent" as const };
	const sharedKey = queueDownloadKey(sharedRow);
	const otherKey = queueDownloadKey(otherRow);
	const snapshot = buildQueueSnapshot([
		sharedRow,
		{ id: 10, downloadId: "a".repeat(40), protocol: "torrent" as const },
		otherRow,
	]);

	expect(snapshot.byId.get(20)?.id).toBe(20);
	const resolved = resolveArrSourceFromSnapshot(snapshot, "SONARR", 30, sharedKey);
	expect(resolved?.target.id).toBe(30);
	expect(resolved?.siblings.map((item) => item.id)).toEqual([10, 30]);
	// Mutating the returned array must not corrupt the cached snapshot.
	resolved?.siblings.pop();
	expect(
		resolveArrSourceFromSnapshot(snapshot, "SONARR", 30, sharedKey)?.siblings.map(
			(item) => item.id,
		),
	).toEqual([10, 30]);

	// Missing target or drifted downloadKey returns undefined.
	expect(resolveArrSourceFromSnapshot(snapshot, "SONARR", 99, sharedKey)).toBeUndefined();
	expect(resolveArrSourceFromSnapshot(snapshot, "SONARR", 30, otherKey)).toBeUndefined();

	// Invalid targetId or missing downloadKey fails closed with source-identity-unavailable.
	for (const [badId, badKey] of [
		[30, null],
		[0, sharedKey],
	] as const) {
		try {
			resolveArrSourceFromSnapshot(snapshot, "RADARR", badId, badKey);
			expect.unreachable("expected source-identity-unavailable error");
		} catch (err) {
			expect(err).toBeInstanceOf(QueueObservationError);
			expect((err as QueueObservationError).category).toBe("source-identity-unavailable");
		}
	}

	// Duplicate IDs fail closed with pagination-invalid; non-positive IDs fail with item-identity-invalid.
	try {
		buildQueueSnapshot([
			{ id: 10, downloadId: "dl-a", protocol: "usenet" },
			{ id: 10, downloadId: "dl-b", protocol: "usenet" },
		]);
		expect.unreachable("expected duplicate ID error");
	} catch (err) {
		expect(err).toBeInstanceOf(QueueObservationError);
		expect((err as QueueObservationError).category).toBe("pagination-invalid");
	}
	try {
		buildQueueSnapshot([{ id: 0, downloadId: "dl-a", protocol: "usenet" }]);
		expect.unreachable("expected invalid ID error");
	} catch (err) {
		expect(err).toBeInstanceOf(QueueObservationError);
		expect((err as QueueObservationError).category).toBe("item-identity-invalid");
	}

	expect(usesListQueueObservation("SONARR")).toBe(true);
	expect(usesListQueueObservation("RADARR")).toBe(true);
	expect(usesListQueueObservation("LIDARR")).toBe(true);
	expect(usesListQueueObservation("READARR")).toBe(false);
	expect(
		usesListQueueObservation("READARR", { includeAuthor: true, includeUnknownAuthorItems: true }),
	).toBe(true);
});
