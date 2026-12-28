// Read-only synthetic services for the single-container capacity comparison.
import assert from "node:assert/strict";
import { createServer } from "node:http";

export const PLEX_PORT = 39167;
export const SONARR_PORT = 39168;
export const COOLDOWNS_MIN = [5, 10, 20, 40, 60, 60];
const identity = { machineIdentifier: "capacity-local-plex", version: "1.43.0.0" };
const envelope = (fields) => ({ MediaContainer: fields });
const page = (rows, offset = 0, totalSize = rows.length) =>
	envelope({ offset, size: rows.length, totalSize, Metadata: rows });
const show = (at) => ({
	ratingKey: String(at + 1),
	title: "Show " + at,
	type: "show",
	guid: "plex://show/" + (at + 1),
	Guid: [{ id: "tvdb://" + (at + 1) }],
	addedAt: 1700000000,
	year: 2001,
	viewCount: 0,
	Label: [],
	Collection: [],
});
const episode = (at) => ({
	ratingKey: String(10001 + at),
	grandparentRatingKey: String(1 + Math.floor(at / 23)),
	type: "episode",
	title: "Episode " + at,
	parentIndex: 1,
	index: 1 + (at % 23),
});

function bounded(params, name, max, fallback) {
	const raw = params.get(name);
	if (raw === null) return fallback;
	assert.match(raw, /^(0|[1-9]\d{0,5})$/);
	const n = Number(raw);
	assert(n <= max);
	return n;
}

// A change is visible only AFTER the final native page. A worker cannot
// detect it by inspecting just the page sizes, IDs or titles.
export function providerFixture(finished = 0) {
	assert(Number.isInteger(finished) && finished >= 0 && finished <= 6);
	let epoch = 1700000000 + finished;
	let drift = finished;
	let nextPage = 0;
	let lastNativeUrl = null;
	let duplicates = 0;
	const stats = {
		pages: 0,
		repeats: 0,
		changes: 0,
		passes: 0,
		queue: 0,
		identities: 0,
		sections: 0,
		unsupportedReads: 0,
		denied: 0,
		interruptions: 0,
	};
	function plex(url) {
		const { pathname: path, searchParams: q } = url;
		if (path === "/identity" || path === "/") {
			stats.identities++;
			return envelope(identity);
		}
		if (path === "/activities") return envelope({ size: 0, Activity: [] });
		if (path === "/accounts") return envelope({ size: 1, Account: [{ id: 1, name: "Synthetic" }] });
		if (path === "/library/sections") {
			stats.sections++;
			return envelope({
				size: 1,
				totalSize: 1,
				offset: 0,
				Directory: [
					{
						key: "1",
						uuid: "capacity-shows",
						type: "show",
						title: "Shows",
						agent: "tv.plex.agents.series",
						refreshing: false,
						scannedAt: epoch,
						updatedAt: epoch,
					},
				],
			});
		}
		if (path === "/library/sections/1/all") {
			const episodes = q.get("type") === "4";
			const count = episodes ? 11500 : 500;
			const start = bounded(q, "X-Plex-Container-Start", count, 0);
			const take = bounded(q, "X-Plex-Container-Size", 500, 200);
			assert(take > 0);
			const rows = Array.from({ length: Math.min(take, count - start) }, (_, i) =>
				(episodes ? episode : show)(start + i),
			);
			if (take === 500 && (episodes || !q.has("includeLabels"))) {
				assert.equal(rows.length, 500);
				// A worker may have fetched a page and yielded before its durable
				// commit. Only the identical last request can repeat in this pass.
				if (url.href === lastNativeUrl) {
					assert(++duplicates <= 3);
					stats.repeats++;
					return page(rows, start, count);
				}
				assert.equal(episodes, nextPage > 0);
				assert.equal(start, Math.max(0, nextPage - 1) * 500);
				lastNativeUrl = url.href;
				duplicates = 0;
				stats.pages++;
				nextPage++;
				if (nextPage === 24) {
					nextPage = 0;
					stats.passes++;
					if (drift < 6) {
						drift++;
						epoch++;
						stats.changes++;
					}
				}
			}
			return page(rows, start, count);
		}
		if (/^\/library\/metadata\/\d+(,\d+)*$/.test(path)) {
			const ids = path.split("/").at(-1).split(",");
			assert(ids.length <= 500);
			return page(
				ids.map((id) => {
					assert(+id > 0 && +id <= 500);
					return show(+id - 1);
				}),
			);
		}
		if (
			[
				"/status/sessions",
				"/status/sessions/history/all",
				"/library/onDeck",
				"/library/all",
			].includes(path) ||
			/^\/library\/metadata\/\d+\/allLeaves$/.test(path)
		)
			return page([]);
		return undefined;
	}
	function sonarr(url) {
		const { pathname: path, searchParams: q } = url;
		switch (path) {
			case "/api/v3/system/status":
				return {
					appName: "Sonarr",
					instanceName: "Synthetic",
					version: "4.0.16.2944",
					isLinux: true,
				};
			case "/api/v3/queue":
				stats.queue++;
				return {
					page: 1,
					pageSize: bounded(q, "pageSize", 1000, 100),
					totalRecords: 0,
					records: [],
				};
			case "/api/v3/series":
			case "/api/v3/tag":
			case "/api/v3/qualityprofile":
			case "/api/v3/rootfolder":
			case "/api/v3/calendar":
			case "/api/v3/command":
			case "/api/v3/health":
			case "/api/v3/episode":
			case "/api/v3/indexer":
				return [];
			case "/api/v3/history":
			case "/api/v3/wanted/missing":
			case "/api/v3/wanted/cutoff":
				return {
					page: 1,
					pageSize: bounded(q, "pageSize", 1000, 100),
					totalRecords: 0,
					records: [],
				};
			default:
				return undefined;
		}
	}
	return { stats, plex, sonarr };
}

export function createProvider({ kind, fixture, secret, onPage, onQueue, onInterrupt, onError }) {
	assert(["plex", "sonarr"].includes(kind) && secret.length >= 24);
	return createServer(async (req, res) => {
		try {
			const header = kind === "plex" ? "x-plex-token" : "x-api-key";
			if (
				req.method !== "GET" ||
				req.headers[header] !== secret ||
				!req.url?.startsWith("/") ||
				req.url.startsWith("//")
			) {
				fixture.stats.denied++;
				res.writeHead(403).end();
				return;
			}
			const url = new URL(req.url, "http://127.0.0.1");
			if (
				kind === "plex" &&
				fixture.interrupt &&
				url.pathname === "/library/sections/1/all" &&
				url.searchParams.has("includeLabels")
			) {
				onInterrupt();
				fixture.interrupt = false;
				fixture.stats.interruptions++;
				res.writeHead(503).end();
				return;
			}
			const before = fixture.stats.pages;
			const data = fixture[kind](url);
			if (data === undefined) {
				fixture.stats.unsupportedReads++;
				res.writeHead(404).end();
				return;
			}
			if (fixture.stats.pages !== before) await onPage(fixture.stats.pages);
			if (kind === "sonarr" && url.pathname === "/api/v3/queue") await onQueue();
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
		} catch (error) {
			onError(error);
			res.writeHead(500).end();
		}
	});
}

// Stop accepting requests before checking for attempted writes, including
// in the final read-only lifetime. The caller separately checks server errors.
export async function finishProviders(providers, stats) {
	await Promise.all(
		providers.splice(0).map(
			(server) =>
				new Promise((resolve, reject) => {
					server.close((error) => (error ? reject(error) : resolve()));
				}),
		),
	);
	assert.equal(stats.denied, 0);
}
