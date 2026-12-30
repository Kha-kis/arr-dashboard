// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Docker sets these values outside Turborepo.
// Run only inside a disposable package. No published port or upstream route.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
	createProvider,
	finishProviders,
	PLEX_PORT,
	providerFixture,
	SONARR_PORT,
} from "./fixture.mjs";
import {
	activity,
	inspect,
	inventorySample,
	manualEvidence,
	p95,
	requestSample,
	schedule,
	verify,
	when,
} from "./observe.mjs";

import { holdTrial, sameTurnTrial, schedulerTimes } from "./timing.mjs";

const [journal, phase, arch] = process.argv.slice(2);
const file = "/config/prod.db";
const started = Date.now();
const emit = (event, data = {}) =>
	process.stdout.write(JSON.stringify({ event, elapsed: Date.now() - started, ...data }) + "\n");
const first = phase === "first";
const check = phase === "check";
const target = first ? 3 : 7;
const limit = (first ? 35 : 208) * 60000;
const previous = first ? 0 : check ? 7 : 3;
const input = JSON.parse(readFileSync(0, "utf8"));
const { password, key } = input;
const fixture = providerFixture(Math.min(previous, 6));
let stopError = null;
let stage = "isolation";
let cookie = "";
let sonarrId, plexId;
let reader, locker, release;
const locks = [];
let pending = null;
let capture = null,
	manualResult = null;
const providers = [];
const latency = { idle: [], normal: [], stress: [], locked: [] };
const checkpoint = [];
const completed = [];
let largestWal = 0,
	oldest = 0,
	reads = 0,
	busyReads = 0,
	manual = 0;
let peakPages = 0;
const jobs = {};
const observer = { jobs };
async function observeInventory(terminal) {
	const requestMs = Date.now() - started;
	const response = await api("/api/system/jobs");
	emit("jobs", inventorySample(observer, response, requestMs, Date.now() - started, terminal));
	emit("timing", schedulerTimes(response));
}

function guard() {
	assert(["first", "second", "check"].includes(phase));
	if (input.simultaneous !== undefined)
		assert(input.simultaneous === true && input.paired === true);
	if (input.paired !== undefined)
		assert(input.paired === true && first && arch === "amd64" && journal === "wal");
	assert(["wal", "delete"].includes(journal) && process.env.SQLITE_JOURNAL_MODE === journal);
	assert.equal(process.platform, "linux");
	assert.equal(process.getuid(), 911);
	assert(["amd64", "arm64"].includes(arch));
	assert.equal(process.arch, arch === "amd64" ? "x64" : "arm64");
	assert.equal(process.env.DATABASE_URL, "file:" + file);
	assert.equal(process.env.CAPACITY_FIXTURE, "isolated");
	assert(
		Object.values(networkInterfaces())
			.flat()
			.every((n) => n.internal),
	);
	assert(/^[a-f0-9]{32}$/.test(key));
	assert(/^Test-[a-f0-9]{32}!$/.test(password));
	assert.equal(realpathSync(file), file);
	assert.equal(statSync(file).uid, 911);
	assert.equal(statfsSync("/config").type, 0xef53);
}
async function api(path, body, expected = [200], mark) {
	const method = body ? "POST" : "GET";
	const r = await fetch("http://127.0.0.1:3001" + path, {
		method,
		redirect: "error",
		signal: AbortSignal.timeout(14000),
		headers: {
			accept: "application/json",
			...(mark?.ordinal !== undefined ? { "x-capacity-ordinal": String(mark.ordinal) } : {}),
			...(cookie ? { cookie } : {}),
			...(body ? { "content-type": "application/json" } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
	if (mark) mark.headers = performance.now();
	if (mark?.ordinal !== undefined) mark.status = r.status;
	if (!expected.includes(r.status)) {
		// Joined pairs emit both outcomes together after the release is settled.
		if (mark?.ordinal === undefined)
			emit("http-failure", { method, status: r.status, operation: path.split("/")[2] ?? "health" });
		throw new Error("response");
	}
	if (path === "/auth/login") {
		cookie = r.headers
			.getSetCookie()
			.map((x) => x.split(";")[0])
			.join("; ");
		assert(cookie);
	}
	return r.json();
}

async function pairedCooldown() {
	const before = verify(reader, target, journal, plexId, sonarrId);
	assert.equal(before.history, 3);
	const get = (mark) => api("/api/queue-cleaner/logs?pageSize=25", undefined, undefined, mark);
	const peer = new DatabaseSync(file);
	try {
		peer.exec("PRAGMA busy_timeout=0");
		// At most two new GETs every three seconds under the normal route limit.
		// Keep the controlled series within this run's real cooldown and deadline.
		const trial = input.simultaneous ? sameTurnTrial : holdTrial;
		for (let i = 0; i < (input.simultaneous ? 120 : 96); i++) {
			await delay(3000);
			if (stopError) throw stopError;
			assert(Date.now() + 20000 < Math.min(started + limit, before.timing.latestDue));
			emit(
				"trial",
				await trial(i, locker, peer, get, before.activity, (pair) => emit("pair-failure", pair)),
			);
		}
	} finally {
		peer.close();
	}
	assert.deepEqual(verify(reader, target, journal, plexId, sonarrId), before);
}

async function foreground(profile) {
	const mark = input.paired ? { startMs: Date.now() - started } : undefined;
	const t = performance.now();
	if (mark) mark.start = t;
	const r = await api("/api/queue-cleaner/logs?pageSize=25", undefined, undefined, mark);
	assert(Array.isArray(r.logs) && r.logs.length === r.totalCount);
	const duration = performance.now() - t;
	latency[profile].push(duration);
	if (mark)
		emit("request", requestSample(profile, mark, duration, r.logs.length, fixture.stats.pages));
	return r;
}
function view() {
	reads++;
	const bytes = statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
	largestWal = Math.max(largestWal, bytes);
	const state = inspect(reader);
	peakPages = Math.max(peakPages, state.pages);
	return state;
}
async function visible(dbRows) {
	const result = await foreground("normal");
	const seen = activity(result.logs.toReversed());
	assert.equal(seen, activity(dbRows));
	return seen;
}
function measureLock() {
	if (!pending || pending.acquired) return;
	assert(!release);
	const [entry, ...other] = reader
		.prepare("SELECT id,instanceId,startedAt FROM queue_cleaner_logs WHERE status='running'")
		.all();
	if (!entry) return;
	assert.equal(other.length, 0);
	assert.equal(entry.instanceId, sonarrId);
	assert(when(entry.startedAt) >= pending.start);
	pending.activityId = entry.id;
	pending.queueRequest = fixture.stats.queue;
	const mark = performance.now();
	locker.exec("BEGIN IMMEDIATE");
	const held = performance.now();
	const attempt = pending;
	attempt.acquired = true;
	attempt.heldAt = Date.now();
	attempt.externalWriterWaitMs = +(held - mark).toFixed(2);
	// No writes. A second independent writer should see this exact overlap.
	try {
		const peer = new DatabaseSync(file);
		try {
			peer.exec("PRAGMA busy_timeout=0");
			assert.throws(
				() => peer.exec("BEGIN IMMEDIATE"),
				(e) => e.errcode === 5,
			);
		} finally {
			peer.close();
		}
		attempt.busy = true;
	} finally {
		// Launch before returning the queue response. The request is timed
		// independently of the release so a slow GET cannot extend the lock.
		const begin = performance.now();
		const request = foreground("locked").then(({ logs }) => {
			attempt.requestMs = +(performance.now() - begin).toFixed(2);
			assert(logs.some((row) => row.id === entry.id));
		});
		const rollback = delay(275).then(() => {
			locker.exec("ROLLBACK");
			attempt.heldMs = +(performance.now() - held).toFixed(2);
			attempt.released = Date.now();
		});
		release = Promise.all([rollback, request])
			.then(() => {
				release = null;
			})
			.catch((e) => {
				stopError = e;
			});
	}
}
async function page(n) {
	// Once per abandoned run. Queue Cleaner runs against an empty queue
	// with all scheduling disabled for that instance. It records real Activity.
	if (n % 24 !== 10 || fixture.stats.changes >= 3) return;
	assert(!pending && !check);
	const run = previous + locks.length + 1;
	assert(run <= 6);
	pending = { run, start: Date.now(), acquired: false };
	locks.push(pending);
	const path = "/api/queue-cleaner/trigger/" + sonarrId;
	const result = await api(path, {});
	assert.equal(result.triggered, true);
}
async function startMocks() {
	for (const [kind, port] of [
		["sonarr", SONARR_PORT],
		["plex", PLEX_PORT],
	]) {
		const server = createProvider({
			kind,
			secret: key,
			fixture,
			onPage: page,
			onQueue: measureLock,
			onInterrupt: () => {
				assert(!capture);
				capture = statusRow();
				assert(capture?.lastAttemptResult?.startsWith("in_progress:"));
			},
			onError: (e) => {
				stopError = e;
			},
		});
		await new Promise((resolve, reject) =>
			server.once("error", reject).listen(port, "127.0.0.1", resolve),
		);
		providers.push(server);
	}
}
async function prepare() {
	stage = "configuration";
	const account = { username: "capacity-owner", password };
	if (first) await api("/auth/register", account, [200, 201]);
	await api("/auth/login", account);
	const services = (await api("/api/services")).services;
	assert.equal(services.length, first ? 0 : 2);
	async function service(kind, port) {
		const baseUrl = "http://127.0.0.1:" + port;
		const saved = first
			? (
					await api(
						"/api/services",
						{ service: kind, label: "Capacity " + kind, baseUrl, apiKey: key, enabled: true },
						[201],
					)
				).service
			: services.find((s) => s.baseUrl === baseUrl);
		assert(saved?.enabled && saved.id && saved.baseUrl === baseUrl);
		return saved.id;
	}
	sonarrId = await service("sonarr", SONARR_PORT);
	if (first) {
		const config = await api("/api/queue-cleaner/configs", { instanceId: sonarrId }, [201]);
		assert(config.dryRunMode && !config.enabled);
		assert.equal((await foreground("idle")).totalCount, 0);
	}
	plexId = await service("plex", PLEX_PORT);
	assert.equal(reader.prepare("PRAGMA journal_mode").get().journal_mode, journal);
	if (!first) {
		stage = "restart";
		const snapshot = verify(reader, previous, journal, plexId, sonarrId);
		assert.deepEqual(snapshot, input.expected);
		await visible(view().history);
		emit("restart", snapshot);
	}
}
function statusRow() {
	return reader
		.prepare(
			"SELECT id,lastAttemptAt,lastAttemptResult,generationId FROM cache_refresh_status WHERE instanceId=? AND cacheType='plex'",
		)
		.get(plexId);
}
async function manualRefresh() {
	const before = statusRow();
	const start = Date.now();
	fixture.interrupt = true;
	const response = await api("/api/plex/cache/" + plexId + "/refresh", {}, [202]);
	assert.equal(response.status, "accepted");
	manual++;
	while (Date.now() - start < 90000) {
		if (stopError) throw stopError;
		const current = statusRow();
		if (capture && current && !current.lastAttemptResult.startsWith("in_progress:")) {
			manualResult = manualEvidence(before, capture, current, start);
			return;
		}
		await delay(150);
	}
	throw new Error("manual disposition");
}
function checkActive(s, run) {
	if (run?.activeSlotKey) {
		const time = Date.now() - when(run.createdAt);
		oldest = Math.max(oldest, time);
		assert(time >= -1000 && time < 300000);
	}
	if (pending && s.history.length >= pending.run) {
		const row = s.history[pending.run - 1];
		if (row.status !== "running") {
			assert(pending.acquired && pending.released && pending.busy);
			assert.equal(row.id, pending.activityId);
			assert.equal(row.instanceId, sonarrId);
			if (release) return;
			assert(Number.isFinite(pending.requestMs));
			// completedAt is stamped before the product starts the result
			// transaction. The observation bounds persistence, not worker wait.
			const stamp = when(row.completedAt);
			pending.stampInHold = stamp >= pending.heldAt && stamp <= pending.released;
			assert(pending.stampInHold);
			pending.stampToObservedMs = Date.now() - stamp;
			assert(pending.stampToObservedMs >= 0);
			delete pending.activityId;
			assert.equal(row.status, "completed");
			assert.equal(Number(row.isDryRun), 1);
			pending.toCompletionStampMs = when(row.completedAt) - pending.start;
			pending.toReadMs = Date.now() - pending.start;
			assert(pending.toReadMs < 20000);
			pending = null;
		}
	}
	if (pending) assert(Date.now() - pending.start < 20000);
}
function passiveCheckpoint() {
	const begin = performance.now();
	const v = locker.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
	const elapsed = +(performance.now() - begin).toFixed(2);
	checkpoint.push({ elapsed, busy: v.busy, frames: v.log, done: v.checkpointed });
	assert.equal(v.busy, 0);
}
async function loop() {
	let lastReport = 0,
		lastRequest = 0,
		lastJobs = 0,
		prior = null;
	let milestone = previous;
	let activeRows = 0;
	let priorFree = null,
		priorPages = null;
	let cleared = previous;
	let repeated = 0;
	let lastBusy = 0;
	let nextWake = 0;
	while (Date.now() - started < limit) {
		if (stopError) throw stopError;
		let s;
		try {
			s = view();
		} catch (e) {
			if (e.errcode !== 5) throw e;
			busyReads++;
			if (!lastBusy) lastBusy = Date.now();
			assert(Date.now() - lastBusy < 10000);
			await delay(450);
			continue;
		}
		if (lastBusy) {
			emit("read-recovered", { ms: Date.now() - lastBusy });
			lastBusy = 0;
		}
		const run = s.runs.at(-1);
		const count = s.runs.length;
		assert(count >= milestone && count <= target && count <= cleared + 1);
		checkActive(s, run);
		const signature = [count, run?.state, Math.floor(s.staged / 10000), s.history.length].join("/");
		if (signature !== prior || Date.now() - lastReport >= 240000) {
			emit("progress", {
				count,
				state: run?.state,
				staged: s.staged,
				seen: s.seen,
				receipts: s.receipts,
				heads: s.heads.length,
				history: s.history.length,
				pages: s.pages,
				free: s.free,
				wire: fixture.stats.pages,
			});
			lastReport = Date.now();
			prior = signature;
		}
		// The actual scheduler yields after page 20 and wakes again for
		// the remaining four. Observe retained work across that gap.
		if (run?.activeSlotKey && run.state === "pending" && s.staged >= 10000) {
			assert.equal(s.staged, s.seen);
			assert.equal(s.receipts * 500, s.staged);
			assert(s.staged >= activeRows);
			activeRows = s.staged;
			if (
				priorFree !== null &&
				s.staged >= 10000 &&
				s.free < priorFree &&
				s.pages - priorPages < priorFree - s.free
			)
				repeated++;
		}
		if (count > milestone && !run.activeSlotKey) {
			assert(activeRows >= 10000);
			const timing = schedule(s.runs);
			assert(timing.late.every((n) => n >= 0 && n <= 120000));
			emit("settled", {
				count,
				late: timing.late.at(-1),
				age: timing.waits.at(-1),
				staged: s.staged,
				protected: activeRows,
			});
			completed.push({ count, held: activeRows, age: timing.waits.at(-1) });
			milestone = count;
			activeRows = 0;
			nextWake = timing.latestDue;
		}
		if (milestone > cleared && !pending) {
			const stable = milestone === 7;
			const drained = stable || s.staged + s.seen + s.receipts + s.passes === 0;
			const lag = Date.now() - when(run.updatedAt);
			assert(lag < 300000);
			if (drained) {
				assert.equal(s.history.length, Math.min(6, milestone));
				await visible(s.history);
				if (journal === "wal") passiveCheckpoint();
				emit("retention", {
					count: milestone,
					ms: lag,
					free: s.free,
					pages: s.pages,
					staged: s.staged,
				});
				priorFree = s.free;
				priorPages = s.pages;
				cleared = milestone;
				if (first && cleared === 1) {
					// A real manual refresh in the cooldown window cannot
					// bypass native admission. Interrupt one canonical read.
					stage = "manual";
					await manualRefresh();
					stage = "scheduling";
				}
				if (cleared === target) break;
			}
		}
		if (Date.now() - lastJobs >= 15000) {
			await observeInventory(false);
			lastJobs = Date.now();
		}
		const active = Boolean(run?.activeSlotKey || count > cleared || pending);
		if (Date.now() - lastRequest > (active ? 2500 : 15000)) {
			const profile = active ? "stress" : milestone === previous ? "idle" : "normal";
			await foreground(profile);
			assert.equal((await api("/health")).status, "ok");
			lastRequest = Date.now();
		}
		await delay(active || !nextWake || nextWake - Date.now() < 30000 ? 1200 : 8000);
	}
	assert.equal(cleared, target);
	assert(!pending && !release && !stopError);
	assert.equal(locks.length, 3);
	assert.equal(completed.length, target - previous);
	assert.equal(manual, first ? 1 : 0);
	assert.equal(fixture.stats.interruptions, first ? 1 : 0);
	assert.equal(fixture.stats.changes, 3);
	assert.equal(fixture.stats.pages, first ? 72 : 120);
	assert(repeated > 0);
	return repeated;
}

try {
	guard();
	stage = "readers";
	reader = new DatabaseSync(file, { readOnly: true });
	reader.exec("PRAGMA busy_timeout=750");
	locker = new DatabaseSync(file);
	locker.exec("PRAGMA busy_timeout=2000");
	await startMocks();
	await prepare();
	stage = "scheduling";
	const reuse = check ? 0 : await loop();
	stage = "final";
	await observeInventory(true);
	if (!check) {
		for (const id of ["native-inventory", "native-inventory-retention"]) {
			assert(!jobs[id].disabled && jobs[id].runs > 0 && jobs[id].failures === 0);
		}
	}
	const terminal = verify(reader, target, journal, plexId, sonarrId);
	await visible(view().history);
	assert.equal((await api("/health")).status, "ok");
	// Freeze the original workload before controlled reads. Authenticated GETs
	// may also update session timestamps. Never attribute them to a read-only path.
	const wire = input.paired ? { ...fixture.stats } : fixture.stats;
	if (input.paired) {
		stage = "cooldown";
		emit("window", { cutMs: Date.now() });
		await pairedCooldown();
		const requestMs = Date.now() - started;
		const after = await api("/api/system/jobs");
		const later = structuredClone(jobs);
		inventorySample({ jobs: later }, after, requestMs, Date.now() - started, true);
		for (const id of ["native-inventory", "native-inventory-retention"]) {
			assert(!later[id].disabled && later[id].failures === 0);
		}
		assert.equal((await api("/health")).status, "ok");
		emit("post", schedulerTimes(after));
	}
	await finishProviders(providers, fixture.stats);
	for (const name of [
		"pages",
		"repeats",
		"changes",
		"passes",
		"queue",
		"denied",
		"interruptions",
	]) {
		assert.equal(fixture.stats[name], wire[name]);
	}
	if (stopError) throw stopError;
	const samples = Object.entries(latency).map(([name, a]) => [
		name,
		a.length,
		a.length ? p95(a) : null,
	]);
	emit("result", {
		journal,
		phase,
		arch,
		terminal,
		jobs,
		requests: samples,
		reads,
		busyReads,
		oldest,
		peakPages,
		largestWal,
		reuse,
		manual,
		manualResult,
		checkpoint,
		locks,
		completed,
		wire,
	});
} catch (e) {
	const lines = String(e.stack)
		.split("\n")
		.filter((l) => l.includes("/capacity/"))
		.map((l) => l.match(/\.mjs:\d+:\d+/)?.[0])
		.filter(Boolean);
	emit("failure", { stage, code: e.code ?? "error", lines, wire: fixture.stats });
	process.exitCode = 1;
} finally {
	if (release) await release;
	for (const s of providers) {
		s.closeAllConnections();
		s.close();
	}
	locker?.close();
	reader?.close();
}
