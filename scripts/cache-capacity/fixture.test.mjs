import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { COOLDOWNS_MIN, createProvider, finishProviders, providerFixture } from "./fixture.mjs";
import { activity, jobSample, manualEvidence, p95, schedule } from "./observe.mjs";

function catalog(fixture) {
	return fixture.plex(new URL("http://127.0.0.1/library/sections")).MediaContainer.Directory[0];
}
function request(at) {
	const q = new URL("http://127.0.0.1/library/sections/1/all");
	q.searchParams.set(at ? "type" : "includeGuids", at ? "4" : "1");
	q.searchParams.set("X-Plex-Container-Start", String(Math.max(at - 1, 0) * 500));
	q.searchParams.set("X-Plex-Container-Size", "500");
	return q;
}

test("six final-page changes, one restart, two independently complete identical passes", () => {
	let f = providerFixture();
	const stable = [];
	for (let pass = 0; pass < 8; pass++) {
		const before = catalog(f);
		const seen = new Set();
		for (let part = 0; part < 24; part++) {
			assert.deepEqual(catalog(f), before);
			const body = f.plex(request(part)).MediaContainer;
			assert.equal(body.Metadata.length, 500);
			assert.equal(body.totalSize, part ? 11500 : 500);
			for (const item of body.Metadata) {
				assert(!seen.has(item.ratingKey));
				if (part) assert(seen.has(item.grandparentRatingKey));
				seen.add(item.ratingKey);
			}
		}
		assert.equal(seen.size, 12000);
		if (pass < 6) assert.notDeepEqual(catalog(f), before);
		else stable.push(catalog(f));
		if (pass === 2) {
			const held = catalog(f);
			f = providerFixture(3);
			assert.deepEqual(catalog(f), held);
		}
	}
	assert.equal(f.stats.pages, 120);
	assert.equal(f.stats.changes, 3);
	assert.deepEqual(stable[0], stable[1]);
	assert.throws(() => f.plex(request(1)));
});

test("only authenticated reads, no upstream writes, single canonical interruption", async () => {
	const fixture = providerFixture();
	const secret = "fixture-only-imaginary-key";
	const errors = [];
	for (const kind of ["plex", "sonarr"]) {
		const server = createProvider({
			fixture,
			secret,
			kind,
			onPage: () => {},
			onQueue: () => {},
			onInterrupt: () => {},
			onError: (e) => errors.push(e),
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		try {
			const root = "http://127.0.0.1:" + server.address().port;
			const url = root + (kind === "plex" ? "/identity" : "/api/v3/queue?pageSize=100");
			const headers = { [kind === "plex" ? "x-plex-token" : "x-api-key"]: secret };
			assert.equal((await fetch(url)).status, 403);
			for (const method of ["PUT", "POST", "DELETE"])
				assert.equal((await fetch(url, { method, headers })).status, 403);
			const body = await (await fetch(url, { headers })).json();
			if (kind === "plex") {
				assert.equal(body.MediaContainer.machineIdentifier, "capacity-local-plex");
				const canonical = root + "/library/sections/1/all?includeLabels=1";
				fixture.interrupt = true;
				assert.equal((await fetch(canonical, { headers })).status, 503);
				assert.equal((await fetch(canonical, { headers })).status, 200);
				assert.equal(fixture.stats.pages, 0);
			} else {
				assert.deepEqual(body, { page: 1, pageSize: 100, totalRecords: 0, records: [] });
			}
		} finally {
			server.closeAllConnections();
			server.close();
		}
	}
	assert.deepEqual(errors, []);
	assert.equal(fixture.stats.denied, 8);
	assert.equal(fixture.stats.interruptions, 1);
});

test("refuse early admission, unresolved owners, incomplete publication and changed Activity", () => {
	let time = 1700000000000;
	const runs = [];
	for (const minutes of [...COOLDOWNS_MIN, 0]) {
		runs.push({
			state: minutes ? "incomplete" : "published",
			activeSlotKey: null,
			leaseUntil: null,
			claimToken: null,
			createdAt: time,
			updatedAt: time + 10,
			nextAttemptAt: time + 10 + minutes * 60000,
			lastFailureCategory: "coverage-incomplete",
		});
		time += 10 + minutes * 60000;
	}
	assert.equal(schedule(runs).late.length, 6);
	for (const bad of [
		{ state: "published" },
		{ leaseUntil: 1 },
		{ lastFailureCategory: null },
		{ claimToken: "old" },
		{ activeSlotKey: "pending" },
		{ createdAt: runs[1].createdAt - 1 },
		{ nextAttemptAt: runs[1].nextAttemptAt + 1 },
	]) {
		const changed = structuredClone(runs);
		Object.assign(changed[1], bad);
		assert.throws(() => schedule(changed));
	}
	const row = {
		id: "first",
		instanceId: "one",
		startedAt: 10,
		completedAt: 20,
		itemsCleaned: 0,
		itemsSkipped: 0,
		itemsWarned: 0,
		isDryRun: true,
		status: "completed",
	};
	const later = { ...row, id: "second", startedAt: 30, completedAt: 40 };
	assert.equal(activity([row, later]), activity([row, { ...later, isDryRun: 1 }]));
	assert.notEqual(activity([row]), activity([{ ...row, id: "other" }]));
	for (const rows of [
		[row, row],
		[later, row],
		[{ ...row, isDryRun: false }],
		[{ ...row, hasDataError: true }],
		[{ ...row, status: "running" }],
		[{ ...row, completedAt: 9 }],
		[{ ...row, itemsCleaned: 1 }],
	]) {
		assert.throws(() => activity(rows));
	}
	assert.equal(p95(Array.from({ length: 100 }, (_, i) => 100 - i)), 95);
	assert.throws(() => p95([]));
});

test("observer separates measured starts from idle opportunities and drops free-form output", () => {
	const registry = {};
	const job = {
		id: "native-inventory",
		lastStartedAt: null,
		totalRuns: 0,
		totalFailures: 0,
		disabled: false,
		lastError: "private",
	};
	const other = { ...job, id: "native-inventory-retention" };
	const snapshot = (...jobs) => ({ success: true, data: { jobs, count: jobs.length } });
	jobSample(registry, snapshot(job, other, { ...job, id: "unknown" }));
	assert.equal(registry[job.id].first, null);
	assert.equal(Object.keys(registry).length, 2);
	const tick = { ...job, lastStartedAt: 100, totalRuns: 1 };
	jobSample(registry, snapshot(tick, other));
	jobSample(
		registry,
		snapshot({ ...tick, lastStartedAt: 250, totalRuns: 2, totalFailures: 1 }, other),
	);
	assert.deepEqual(registry[job.id], {
		first: 100,
		last: 250,
		runs: 2,
		failures: 1,
		disabled: false,
	});
	assert(!JSON.stringify(registry).includes("private"));
	for (const input of [
		snapshot(other),
		snapshot(tick, tick, other),
		snapshot(job, other),
		snapshot({ ...tick, totalRuns: -1 }, other),
	]) {
		assert.throws(() => jobSample(structuredClone(registry), input));
	}
});

test("identical native re-reads do not advance the cursor or apply the same drift twice", () => {
	const f = providerFixture();
	const before = catalog(f);
	const first = f.plex(request(0));
	assert.deepEqual(f.plex(request(0)), first);
	for (let i = 1; i < 23; i++) f.plex(request(i));
	assert.throws(() => f.plex(request(21)));
	const last = f.plex(request(23));
	for (let i = 0; i < 3; i++) assert.deepEqual(f.plex(request(23)), last);
	assert.throws(() => f.plex(request(23)));
	assert.equal(catalog(f).scannedAt, before.scannedAt + 1);
	assert.deepEqual([f.stats.pages, f.stats.repeats, f.stats.changes], [24, 4, 1]);
	f.plex(request(0));
	assert.throws(() => f.plex(request(23)));
});

test("last restart closes both providers before accepting zero denied writes", async () => {
	const fixture = providerFixture();
	const secret = "test-service-key-for-restart";
	const providers = [];
	try {
		for (const kind of ["plex", "sonarr"]) {
			const server = createProvider({ kind, fixture, secret });
			server.listen(0, "127.0.0.1");
			providers.push(server);
			await once(server, "listening");
		}
		const res = await fetch("http://127.0.0.1:" + providers[1].address().port + "/api/v3/command", {
			method: "POST",
			headers: { "x-api-key": secret },
		});
		assert.equal(res.status, 403);
		const active = [...providers];
		await assert.rejects(finishProviders(providers, fixture.stats), assert.AssertionError);
		assert(active.every((s) => !s.listening));
	} finally {
		for (const s of providers) s.close();
	}
});

test("a 202 and an interrupted read need a fresh, settled claim with a consistent saved head", () => {
	const before = {
		id: "id",
		generationId: "prior",
		lastAttemptAt: 1,
		lastAttemptResult: "success",
	};
	const observed = {
		...before,
		lastAttemptAt: 3,
		lastAttemptResult: "in_progress:11111111-1111-4111-8111-111111111111",
	};
	const after = { ...observed, lastAttemptResult: "error" };
	assert.deepEqual(manualEvidence(before, observed, after, 2), {
		result: "error",
		hadGeneration: true,
		changed: false,
	});
	for (const bad of [
		observed,
		undefined,
		{ ...after, id: "wrong" },
		{ ...after, lastAttemptAt: 4 },
		{ ...after, generationId: null },
		{ ...after, lastAttemptResult: "success", generationId: "later", lastAttemptAt: 15 },
		{ ...after, lastAttemptResult: "partial", lastAttemptAt: 1 },
		{ ...after, lastAttemptResult: "partial" },
		{ ...after, lastAttemptResult: "success" },
	]) {
		assert.throws(() => manualEvidence(before, observed, bad, 2));
	}
	assert.throws(() => manualEvidence(observed, observed, after, 2));
	assert.throws(() => manualEvidence(before, observed, after, 4));
});
