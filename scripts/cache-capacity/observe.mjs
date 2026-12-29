import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { COOLDOWNS_MIN } from "./fixture.mjs";

export function when(value) {
	assert(typeof value === "string" || Number.isSafeInteger(value));
	const t = new Date(value).getTime();
	assert(Number.isFinite(t));
	return t;
}

// Only the paired first-window measurement records per-request numbers.
export function requestSample(profile, mark, duration, rows, pages) {
	assert(["idle", "normal", "stress", "locked"].includes(profile));
	const head = mark.headers - mark.start;
	assert(Number.isFinite(duration) && head >= 0 && head <= duration);
	return {
		profile,
		startMs: mark.startMs,
		headUs: Math.round(head * 1000),
		totalUs: Math.round(duration * 1000),
		rows,
		pages,
	};
}

export function p95(values) {
	assert(values.length && values.every((v) => Number.isFinite(v) && v >= 0));
	return +[...values].sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1].toFixed(2);
}

export function activity(rows) {
	const ids = new Set();
	let prev = 0;
	for (const row of rows) {
		assert(typeof row.id === "string" && row.id.length > 0 && !ids.has(row.id));
		ids.add(row.id);
		assert.equal(row.status, "completed");
		assert.equal(Number(row.isDryRun), 1);
		assert(!row.hasDataError);
		assert.equal(row.itemsCleaned, 0);
		assert.equal(row.itemsSkipped, 0);
		assert.equal(row.itemsWarned, 0);
		const start = when(row.startedAt);
		const end = when(row.completedAt);
		assert(start > prev && end >= start);
		prev = end;
	}
	return digest(rows.map((r) => [r.id, r.instanceId, when(r.startedAt), when(r.completedAt)]));
}

export function digest(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function schedule(runs) {
	const late = [];
	const waits = [];
	let next = 0;
	for (const [i, row] of runs.entries()) {
		const start = when(row.createdAt);
		const end = when(row.updatedAt);
		assert(start >= next && end >= start);
		if (next) late.push(start - next);
		waits.push(end - start);
		assert.equal(row.activeSlotKey, null);
		assert.equal(row.leaseUntil, null);
		assert.equal(row.claimToken, null);
		if (i < 6) {
			assert.equal(row.state, "incomplete");
			assert.equal(row.lastFailureCategory, "coverage-incomplete");
			next = when(row.nextAttemptAt);
			assert.equal(next - end, COOLDOWNS_MIN[i] * 60000);
		} else {
			assert.equal(i, 6);
			assert.equal(row.state, "published");
		}
	}
	return { late, waits, latestDue: next };
}

export function inspect(db) {
	const all = (q, ...args) => db.prepare(q).all(...args);
	const scalar = (q, ...args) => Object.values(db.prepare(q).get(...args))[0];
	const count = (suffix) => scalar("SELECT count(*) FROM provider_native_inventory_" + suffix);
	db.exec("BEGIN");
	try {
		const runs = all(
			"SELECT id,state,activeSlotKey,leaseUntil,claimToken,lastFailureCategory,createdAt,updatedAt,nextAttemptAt FROM provider_native_inventory_runs ORDER BY createdAt,id",
		);
		const heads = all(
			"SELECT domain, generationId, publishedPassId, itemCount,lastAttemptResult, contentDigest, scopeDigest, observedAt FROM provider_native_inventory_snapshots ORDER BY domain",
		);
		const state = {
			runs,
			heads,
			seen: count("seen_items"),
			staged: count("stage_items"),
			receipts: count("page_receipts"),
			passes: count("passes"),
			legacy: count("items"),
			pages: scalar("PRAGMA page_count"),
			free: scalar("PRAGMA freelist_count"),
			history: all(
				"SELECT id, instanceId, startedAt, completedAt, status, isDryRun, itemsCleaned,itemsSkipped,itemsWarned FROM queue_cleaner_logs ORDER BY startedAt,id",
			),
		};
		assert.equal(state.legacy, 0);
		if (!runs.some((r) => r.state === "published")) {
			assert.equal(heads.length, 0);
		} else {
			assert.deepEqual(
				heads.map((h) => [h.domain, h.itemCount, h.lastAttemptResult]),
				[
					["episode", 11500, "success"],
					["library", 500, "success"],
				],
			);
			assert(heads[0].generationId && heads[0].publishedPassId);
			assert.equal(heads[0].generationId, heads[1].generationId);
			assert.equal(heads[0].publishedPassId, heads[1].publishedPassId);
		}
		return state;
	} finally {
		db.exec("ROLLBACK");
	}
}

function verifyPass(db, id) {
	for (const [domain, n, base] of [
		["library", 500, 1],
		["episode", 11500, 10001],
	]) {
		const receipts = db
			.prepare(
				"SELECT startIndex,rowCount,rawCount,isLast FROM provider_native_inventory_page_receipts WHERE passId=? AND domain=? ORDER BY startIndex",
			)
			.all(id, domain);
		assert.equal(receipts.length, n / 500);
		for (const [i, r] of receipts.entries()) {
			assert.equal(r.startIndex, i * 500);
			assert.equal(r.rowCount, 500);
			assert.equal(r.rawCount, 500);
			assert.equal(r.isLast, Number(i === n / 500 - 1));
		}
		const seen = db
			.prepare(
				"SELECT nativeId FROM provider_native_inventory_seen_items WHERE passId=? AND domain=? ORDER BY CAST(nativeId AS INTEGER)",
			)
			.all(id, domain);
		const items = db
			.prepare(
				"SELECT nativeId,title,parentNativeId FROM provider_native_inventory_stage_items WHERE passId=? AND domain=? ORDER BY CAST(nativeId AS INTEGER)",
			)
			.all(id, domain);
		assert.equal(seen.length, n);
		assert.equal(items.length, n);
		for (let i = 0; i < n; i++) {
			assert.equal(seen[i].nativeId, String(base + i));
			assert.equal(items[i].nativeId, seen[i].nativeId);
			assert.equal(items[i].title, (domain === "episode" ? "Episode " : "Show ") + i);
			assert.equal(
				items[i].parentNativeId,
				domain === "episode" ? String(1 + Math.floor(i / 23)) : null,
			);
		}
	}
}

// This runs after a stop, then again on the other side of startup. It must
// identify the same retained actions and snapshot, not just count rows.
export function verify(db, finished, journal, plexId, sonarrId) {
	assert(plexId && sonarrId && plexId !== sonarrId);
	assert([3, 7].includes(finished));
	const s = inspect(db);
	assert.deepEqual(
		db
			.prepare("PRAGMA integrity_check")
			.all()
			.map((r) => r.integrity_check),
		["ok"],
	);
	assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
	assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, journal);
	assert.equal(s.runs.length, finished);
	const timing = schedule(s.runs);
	assert.equal(s.history.length, Math.min(finished, 6));
	const hash = activity(s.history);
	const [config, ...others] = db
		.prepare(
			"SELECT instanceId,enabled,dryRunMode,lastRunAt,lastRunItemsCleaned,lastRunItemsSkipped FROM queue_cleaner_configs",
		)
		.all();
	assert.equal(others.length, 0);
	assert(config && !config.enabled && config.dryRunMode === 1);
	assert(s.history.every((row) => row.instanceId === config.instanceId));
	assert.equal(when(config.lastRunAt), when(s.history.at(-1).completedAt));
	assert.equal(config.lastRunItemsCleaned, 0);
	assert.equal(config.lastRunItemsSkipped, 0);
	const stable = finished === 7;
	assert.deepEqual(
		[s.seen, s.staged, s.receipts, s.passes],
		stable ? [24000, 24000, 48, 2] : [0, 0, 0, 0],
	);
	if (stable) {
		const passes = db
			.prepare(
				"SELECT id, ordinal, state, runId,libraryItemCount,episodeItemCount FROM provider_native_inventory_passes ORDER BY ordinal",
			)
			.all();
		assert.equal(s.heads[0].publishedPassId, passes[1].id);
		for (const [i, p] of passes.entries()) {
			assert.equal(p.ordinal, i + 1);
			assert.equal(p.state, "complete");
			assert.equal(p.runId, s.runs[6].id);
			assert.equal(p.libraryItemCount, 500);
			assert.equal(p.episodeItemCount, 11500);
			verifyPass(db, p.id);
		}
	}
	return {
		finished,
		providers: digest([plexId, sonarrId]),
		activity: hash,
		inventory: digest([s.runs, s.heads]),
		timing,
		history: s.history.length,
		staged: s.staged,
		heads: s.heads.length,
	};
}

const sampledJobs = new Set([
	"plex-cache",
	"native-inventory",
	"native-inventory-retention",
	"qui-torrent-state-sync",
	"jellyfin-cache",
	"library-sync",
	"session-snapshot",
	"tautulli-cache",
	"plex-episode-cache",
	"jellyfin-episode-cache",
	"queue-cleaner",
]);

// The registry describes ticks, including ticks without eligible services.
// Retain only bounded numeric observations, never provider messages.
export function jobSample(samples, response) {
	assert.equal(response.success, true);
	const { jobs, count } = response.data;
	assert(Array.isArray(jobs) && jobs.length === count);
	const found = new Set();
	for (const { id, lastStartedAt, totalRuns, totalFailures, disabled } of jobs) {
		if (!sampledJobs.has(id)) continue;
		assert(!found.has(id));
		found.add(id);
		assert(Number.isSafeInteger(totalRuns) && totalRuns >= 0);
		assert(Number.isSafeInteger(totalFailures) && totalFailures >= 0);
		assert.equal(typeof disabled, "boolean");
		const last = lastStartedAt === null ? null : when(lastStartedAt);
		const prior = samples[id];
		if (prior) {
			assert(totalRuns >= prior.runs && totalFailures >= prior.failures);
			if (prior.last !== null) assert(last !== null && last >= prior.last);
		}
		samples[id] = {
			first: prior?.first ?? last,
			last,
			runs: totalRuns,
			failures: totalFailures,
			disabled,
		};
	}
	assert(found.has("native-inventory") && found.has("native-inventory-retention"));
}

export function manualEvidence(before, observed, after, since) {
	assert(observed && after && /^in_progress:[0-9a-f-]{36}$/.test(observed.lastAttemptResult));
	assert(!before?.lastAttemptResult?.startsWith("in_progress:"));
	assert(when(observed.lastAttemptAt) >= since);
	if (before?.lastAttemptAt) assert(when(observed.lastAttemptAt) > when(before.lastAttemptAt));
	assert.equal(observed.id, after.id);
	if (before) assert.equal(before.id, observed.id);
	assert.equal(before?.generationId ?? null, observed.generationId);
	// The injected 503 must terminate this particular attempt. A later
	// successful publication or a stale partial is not its receipt.
	assert.equal(after.lastAttemptResult, "error");
	assert.equal(when(after.lastAttemptAt), when(observed.lastAttemptAt));
	assert.equal(observed.generationId, after.generationId);
	return { result: "error", hadGeneration: Boolean(observed.generationId), changed: false };
}

// Keep one small record per existing poll, including zero-progress polls.
// A run can finish between the server snapshot and receipt of its response.
// Bound a new failure by the previous request start and this response end.
export function inventorySample(observer, response, requestMs, observedMs, terminal) {
	observer.jobs ??= {};
	const samples = observer.jobs;
	const priorRequestMs = observer.requestMs ?? null;
	assert(Number.isSafeInteger(requestMs) && requestMs >= (observer.observedMs ?? 0));
	assert(Number.isSafeInteger(observedMs) && observedMs >= requestMs);
	assert.equal(typeof terminal, "boolean");
	jobSample(samples, response);
	const inventory = samples["native-inventory"];
	const retention = samples["native-inventory-retention"];
	assert(inventory.failures <= inventory.runs && retention.failures <= retention.runs);
	observer.requestMs = requestMs;
	observer.observedMs = observedMs;
	return { priorRequestMs, requestMs, observedMs, terminal, inventory, retention };
}
