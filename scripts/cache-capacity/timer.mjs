// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: The disposable package supplies the fixture guard.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createProvider, finishProviders, PLEX_PORT, providerFixture } from "./fixture.mjs";

const file = "/config/prod.db";
const dll = "/app/api/providers/sqlite/dist/";
const one = (rows) => {
	assert.equal(rows.length, 1);
	return rows[0];
};
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// The same start times and process IDs must survive the refusal and recovery.
export function tree(entries) {
	const pick = (fn) => {
		const { pid, birth, parent } = one(entries.filter(fn));
		assert([pid, parent, birth].every(Number.isSafeInteger) && pid > 0 && parent > 0 && birth > 0);
		return { pid, birth, parent };
	};
	const supervisor = pick((p) => p.args.includes("/app/start.sh") && p.parent === 1);
	const web = pick((p) => p.name.startsWith("next-server"));
	const launcher = pick((p) => p.args.includes(dll + "launcher.js"));
	const api = pick((p) => p.args.includes(dll + "index.js"));
	assert.equal(new Set([supervisor.pid, web.pid, launcher.pid, api.pid]).size, 4);
	assert.equal(web.parent, supervisor.pid);
	assert.equal(launcher.parent, supervisor.pid);
	assert.equal(api.parent, launcher.pid);
	return { supervisor, launcher, web, api };
}

function sample() {
	const entries = [];
	for (const p of readdirSync("/proc").filter((x) => /^[1-9][0-9]*$/.test(x))) {
		const read = (n) => readFileSync("/proc/" + p + "/" + n, "utf8");
		try {
			const name = read("comm").trim();
			const args = read("cmdline").split("\0");
			const info = read("stat");
			const fields = info.slice(info.lastIndexOf(") ") + 2).split(" ");
			assert.equal(Number(info.slice(0, info.indexOf(" "))), Number(p));
			if (fields[0] !== "Z" && fields[0] !== "X")
				entries.push({
					pid: Number(p),
					name,
					args,
					parent: Number(fields[1]),
					birth: Number(fields[19]),
				});
		} catch (e) {
			if (!["ENOENT", "ESRCH"].includes(e.code)) throw e;
		}
	}
	return tree(entries);
}

export function tinyPlex() {
	const stub = providerFixture();
	const show = {
		ratingKey: "1",
		title: "Series",
		type: "show",
		guid: "plex://show/1",
		Guid: [{ id: "tmdb://42" }, { id: "tvdb://17" }],
		addedAt: 1700000000,
		year: 2001,
		viewCount: 0,
		Label: [],
		Collection: [],
	};
	const episode = {
		ratingKey: "10001",
		grandparentRatingKey: "1",
		type: "episode",
		title: "Only episode",
		parentIndex: 1,
		index: 1,
		viewCount: 1,
	};
	const calls = { first: 0, leaves: 0, parentPages: 0, nativeEpisodePages: 0 };
	const page = (url, item) => {
		const start = Number(url.searchParams.get("X-Plex-Container-Start") ?? 0);
		assert(start === 0 || start === 1);
		return {
			MediaContainer: {
				offset: start,
				totalSize: 1,
				size: 1 - start,
				Metadata: start ? [] : [item],
			},
		};
	};
	const normal = stub.plex;
	stub.plex = (url) => {
		if (url.pathname === "/library/sections/1/all") {
			if (url.searchParams.get("type") === "4") calls.nativeEpisodePages++;
			else if (url.searchParams.has("includeLabels")) calls.parentPages++;
			return page(url, url.searchParams.get("type") === "4" ? episode : show);
		}
		if (url.pathname === "/library/metadata/1") return page(url, show);
		if (url.pathname === "/library/metadata/1/allLeaves") {
			calls.first ||= Date.now();
			calls.leaves++;
			return page(url, episode);
		}
		return normal(url);
	};
	return { stub, calls };
}

function proveBusy(path, DatabaseSync) {
	const peer = new DatabaseSync(path, { readOnly: true });
	try {
		peer.exec("PRAGMA busy_timeout=0");
		assert.throws(
			() => peer.prepare("SELECT COUNT(*) FROM RestoreRuntimeControl").get(),
			(e) => e.errcode === 5,
		);
	} finally {
		peer.close();
	}
}

export function publication(db, id) {
	const all = (sql) => db.prepare(sql).all(id);
	const status = one(
		all(
			"SELECT generationId, itemCount, lastAttemptResult, lastResult FROM cache_refresh_status WHERE instanceId=? AND cacheType='plex_episode'",
		),
	);
	assert(
		status.generationId &&
			status.lastResult === "success" &&
			status.lastAttemptResult === "partial" &&
			status.itemCount === 1,
	);
	const parent = one(
		all(
			"SELECT generationId, lastAttemptResult FROM cache_refresh_status WHERE instanceId=? AND cacheType='plex'",
		),
	);
	assert(parent.generationId && parent.lastAttemptResult === "success");
	const row = one(
		all(
			"SELECT id, showTmdbId, seasonNumber, episodeNumber, ratingKey, watched, watchCount FROM plex_episode_cache WHERE instanceId=?",
		),
	);
	assert(
		row.id &&
			row.showTmdbId === 42 &&
			row.seasonNumber === 1 &&
			row.episodeNumber === 1 &&
			row.ratingKey === "10001" &&
			row.watched === 1 &&
			row.watchCount === 1,
	);
	const run = one(
		all(
			"SELECT id,state,completedAt,parentGenerationId,activeSlotKey,totalUnits,completedUnits FROM provider_observation_runs WHERE instanceId=? AND cacheType='plex_episode'",
		),
	);
	assert(
		run.id &&
			run.state === "complete" &&
			run.completedAt &&
			run.activeSlotKey === null &&
			run.parentGenerationId === parent.generationId &&
			run.completedUnits === 1 &&
			run.totalUnits === 1,
	);
	return digest([status, parent, row, run]);
}

async function run() {
	let stage = "isolation",
		bad = false;
	const [arm, arch, rev] = process.argv.slice(2);
	const emit = (event, detail = {}) =>
		process.stdout.write(JSON.stringify({ event, stage, at: Date.now(), ...detail }) + "\n");
	const providers = [];
	let reader, writer;
	try {
		assert(["control", "contended"].includes(arm) && /^[a-f0-9]{40}$/.test(rev));
		assert.equal(process.platform, "linux");
		assert.equal(process.arch, { amd64: "x64", arm64: "arm64" }[arch]);
		assert.equal(process.getuid(), 911);
		assert.equal(process.env.DATABASE_URL, "file:" + file);
		assert.equal(process.env.CAPACITY_FIXTURE, "isolated");
		assert.equal(process.env.SQLITE_JOURNAL_MODE, "delete");
		assert(
			Object.values(networkInterfaces())
				.flat()
				.every((n) => n.internal),
		);
		assert.equal(statfsSync("/config").type, 0xef53);
		assert.equal(realpathSync(file), file);
		assert.equal(statSync(file).uid, 911);
		const { key, password } = JSON.parse(readFileSync(0, "utf8"));
		assert(/^[a-f0-9]{32}$/.test(key) && /^Test-[a-f0-9]{32}!$/.test(password));
		// The hosted controls run without opening a database. Only the packaged Node needs SQLite.
		const { DatabaseSync } = await import("node:sqlite");
		const initial = sample();
		const started = Date.now();
		let cookie = "";
		const api = async (path, body, allowed = [200]) => {
			const r = await fetch("http://127.0.0.1:3001" + path, {
				method: body ? "POST" : "GET",
				redirect: "error",
				signal: AbortSignal.timeout(12000),
				headers: {
					accept: "application/json",
					...(cookie ? { cookie } : {}),
					...(body ? { "content-type": "application/json" } : {}),
				},
				...(body ? { body: JSON.stringify(body) } : {}),
			});
			if (!allowed.includes(r.status)) {
				emit("http", { code: r.status });
				throw new Error("HTTP status");
			}
			if (path === "/auth/login") {
				cookie = r.headers
					.getSetCookie()
					.map((x) => x.split(";")[0])
					.join("; ");
				assert(cookie);
			}
			return r.json();
		};
		const health = async () => {
			assert.equal((await api("/live")).status, "ok");
			const ready = await api("/health");
			assert.equal(ready.status, "ok");
			assert.equal(ready.commit, rev);
			assert.deepEqual(sample(), initial);
		};
		const { stub, calls } = tinyPlex();
		const fail = () => {
			bad = true;
		};
		const provider = createProvider({
			kind: "plex",
			fixture: stub,
			secret: key,
			onPage: fail,
			onQueue: fail,
			onInterrupt: fail,
			onError: fail,
		});
		await new Promise((resolve, reject) =>
			provider.once("error", reject).listen(PLEX_PORT, "127.0.0.1", resolve),
		);
		providers.push(provider);
		reader = new DatabaseSync(file, { readOnly: true });
		reader.exec("PRAGMA busy_timeout=1000");
		assert.equal(reader.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
		assert.equal(reader.prepare("SELECT COUNT(*) n FROM RestoreRuntimeControl").get().n, 1);
		stage = "ready";
		await health();
		const account = { username: "probe-owner", password };
		await api("/auth/register", account, [200, 201]);
		await api("/auth/login", account);
		assert.equal((await api("/api/services")).services.length, 0);
		emit("ready", { initial });
		// Let the one-time 30 s Plex startup round finish with no configured instances.
		await delay(Math.max(0, started + 40000 - Date.now()));
		stage = "arrange";
		const baseUrl = "http://127.0.0.1:" + PLEX_PORT;
		const service = (
			await api(
				"/api/services",
				{ service: "plex", label: "Timer fixture", apiKey: key, baseUrl, enabled: true },
				[201],
			)
		).service;
		const id = service.id;
		assert(service.enabled && service.baseUrl === baseUrl && /^[A-Za-z0-9_-]{5,100}$/.test(id));
		const read = (cache) =>
			reader
				.prepare(
					"SELECT lastAttemptAt,lastAttemptResult,generationId FROM cache_refresh_status WHERE cacheType=? AND instanceId=?",
				)
				.get(cache, id);
		const ep = () => read("plex_episode");
		const until = async (deadline, predicate) => {
			while (Date.now() < deadline) {
				assert(!bad && stub.stats.denied === 0);
				const value = predicate();
				if (value) return value;
				await delay(125);
			}
			throw new Error("deadline");
		};
		assert(!ep()?.generationId && !read("plex")?.generationId);
		stage = "arm";
		const posted = Date.now();
		const reply = await api("/api/pulse/timer-check/action", {
			kind: "cache.refresh",
			target: { instanceId: id, cacheType: "plex_episode" },
			label: "Refresh now",
			destructive: false,
		});
		assert.equal(reply.status, "ok");
		const missing = await until(posted + 8500, () => {
			const row = ep();
			return row?.lastAttemptResult === "error" && row.lastAttemptAt && !row.generationId
				? row
				: null;
		});
		const observed = Date.now();
		assert(!calls.leaves && !read("plex")?.generationId);
		stage = "parent";
		assert.equal((await api("/api/plex/cache/" + id + "/refresh", {}, [202])).status, "accepted");
		await until(posted + 24500, () => {
			const row = read("plex");
			return row?.generationId && row.lastAttemptResult === "success";
		});
		assert(calls.parentPages > 0);
		await health();
		await delay(Math.max(0, posted + 27800 - Date.now()));
		assert.deepEqual(ep(), missing);
		assert.equal(calls.leaves, 0);
		stage = "window";
		let acquired = 0,
			released = 0;
		if (arm === "contended") {
			writer = new DatabaseSync(file);
			writer.exec("PRAGMA busy_timeout=1000");
			writer.exec("BEGIN EXCLUSIVE");
			try {
				acquired = Date.now();
				assert(acquired < posted + 29500);
				proveBusy(file, DatabaseSync);
				await delay(Math.max(0, observed + 32300 - Date.now()));
				proveBusy(file, DatabaseSync);
				assert.equal(calls.leaves, 0);
				assert.deepEqual(sample(), initial);
				released = Date.now();
			} finally {
				writer.exec("ROLLBACK");
				writer.close();
				writer = null;
			}
			assert.deepEqual(ep(), missing);
		} else await delay(Math.max(0, observed + 32300 - Date.now()));
		emit("window", { posted, observed, acquired, released });
		stage = "survival";
		await health();
		stage = "publication";
		await until(started + 246000, () => ep()?.lastAttemptResult === "partial");
		assert(calls.first >= posted + (arm === "contended" ? 59000 : 29000));
		assert(calls.first <= observed + (arm === "contended" ? 80000 : 50000));
		const seal = publication(reader, id);
		await delay(2500);
		await health();
		assert.equal(publication(reader, id), seal);
		await finishProviders(providers, stub.stats);
		assert(!bad && !stub.stats.denied && calls.leaves === 1);
		emit("result", {
			arm,
			arch,
			first: calls.first,
			allLeavesRequests: calls.leaves,
			nativeEpisodePages: calls.nativeEpisodePages,
			seal,
			final: sample(),
			denied: stub.stats.denied,
		});
	} catch (e) {
		const loc = String(e.stack).match(/timer\.mjs:(\d+):/);
		emit("failed", { line: Number(loc?.[1] || 0) });
		process.exitCode = 1;
	} finally {
		for (const p of providers) {
			p.closeAllConnections();
			p.close();
		}
		writer?.close();
		reader?.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
