import { once } from "node:events";
import { createServer } from "node:http";
import type { FastifyInstance } from "fastify";
import pino from "pino";
import { expect, it } from "vitest";
import { fetchManualImportCandidatesWithSdk } from "../../../routes/manual-import-utils.js";
import { Encryptor } from "../../auth/encryption.js";
import { fetchInfoHashFromArrHistory } from "../../library-sync/infohash-backfill.js";
import type { ServiceInstance } from "../../prisma.js";
import { ArrClientFactory } from "../client-factory.js";
import { streamLibraryItems } from "../library-stream.js";

// Two Sonarr roots and a Radarr root share the same label and item ID.
it("keeps history and streamed inventory scoped to each configured API root", async () => {
	const received: string[] = [];
	const a = "a".repeat(40),
		b = "b".repeat(40),
		c = "c".repeat(40);
	const replies: Record<string, unknown> = {
		"/tv/api/v3/series": [{ id: 7, title: "TV" }],
		"/anime/api/v3/series": [{ id: 7, title: "Anime" }],
		"/anime/api/v3/history/series?seriesId=7": [{ downloadId: c }],
		"/films/api/v3/movie": [{ id: 7, title: "Film" }],
		"/tv/api/v3/history/series?seriesId=7": [{ downloadId: a }],
		"/films/api/v3/history/movie?movieId=7": [{ downloadId: b }],
	};
	const server = createServer((req, res) => {
		const path = req.url ?? "";
		const key = `${path.split("/")[1]}-key`;
		if (req.method !== "GET" || req.headers["x-api-key"] !== key || !Object.hasOwn(replies, path)) {
			received.push("unexpected");
			res.writeHead(400).end();
			return;
		}
		received.push(path);
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(replies[path]));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing loopback port");
		const root = `http://127.0.0.1:${address.port}`;
		const encryptor = new Encryptor("a".repeat(64));
		const factory = new ArrClientFactory(encryptor);
		const app = { arrClientFactory: factory } as FastifyInstance;
		const log = pino({ level: "silent" });
		for (const [itemType, service, id, title, hash] of [
			["series", "SONARR", "tv", "TV", a],
			["movie", "RADARR", "films", "Film", b],
			["series", "SONARR", "anime", "Anime", c],
		] as const) {
			const apiKey = encryptor.encrypt(`${id}-key`);
			const arrInstance = {
				id,
				label: "Media",
				service,
				baseUrl: `${root}/${id}/`,
				encryptedApiKey: apiKey.value,
				encryptionIv: apiKey.iv,
			} as ServiceInstance;
			const items = [];
			for await (const item of streamLibraryItems(factory, arrInstance, log)) items.push(item);
			expect(items).toEqual([{ id: 7, title }]);
			await expect(
				fetchInfoHashFromArrHistory({ app, arrInstance, itemType, arrItemId: 7 }),
			).resolves.toBe(hash);
		}
		expect(received.sort()).toEqual(Object.keys(replies).sort());
	} finally {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	}
});

it.each([
	["SONARR", "sonarr", "v3", false],
	["RADARR", "radarr", "v3", undefined],
	["LIDARR", "lidarr", "v1", false],
	["READARR", "readarr", "v1", undefined],
] as const)(
	"uses one scoped %s manual import preview through the SDK resource",
	async (service, name, version, filterExistingFiles) => {
		const requests: unknown[] = [];
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://localhost");
			requests.push({
				method: req.method,
				path: url.pathname,
				query: [...url.searchParams].sort(),
				key: req.headers["x-api-key"],
			});
			res.writeHead(200, { "content-type": "application/json" }).end("[]");
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing loopback port");
			const encryptor = new Encryptor("b".repeat(64));
			const factory = new ArrClientFactory(encryptor);
			const key = `${name}-key`;
			const encrypted = encryptor.encrypt(key);
			const client = factory.create({
				id: name,
				label: "Media",
				service,
				baseUrl: `http://127.0.0.1:${address.port}/services/${name}/`,
				encryptedApiKey: encrypted.value,
				encryptionIv: encrypted.iv,
			});
			expect(typeof client.manualImport.get).toBe("function");
			const downloadId = "a+b & c";
			await expect(
				fetchManualImportCandidatesWithSdk(client, name, {
					downloadId,
					filterExistingFiles,
				}),
			).resolves.toEqual([]);
			expect(requests).toEqual([
				{
					method: "GET",
					path: `/services/${name}/api/${version}/manualimport`,
					query: [
						["downloadId", downloadId],
						["filterExistingFiles", String(filterExistingFiles ?? true)],
					],
					key,
				},
			]);
		} finally {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		}
	},
);
