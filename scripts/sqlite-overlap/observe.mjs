// The runner sends a generated login on stdin. Keep all responses inside the container.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { env } from "node:process";
import { setTimeout as wait } from "node:timers/promises";

export const jobs = ["backup", "library-cleanup", "trash-sync", "queue-cleaner", "hunting"];
const sum = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const file = "/config/prod.db";
const logPath = "/api/queue-cleaner/logs";
const at = Date.parse;

export function snapshot(rows) {
	return jobs.map((id) => {
		const found = rows.filter((row) => row.id === id);
		assert.equal(found.length, 1);
		const j = found[0];
		assert(
			j.state === "idle" &&
				j.disabled === false &&
				j.totalFailures === 0 &&
				j.lastFailureAt === null,
		);
		assert(Number.isSafeInteger(j.totalRuns) && j.totalRuns >= 1);
		const start = at(j.lastStartedAt);
		const end = at(j.lastFinishedAt);
		assert(end >= start && end === at(j.lastSuccessAt) && j.lastDurationMs === end - start);
		return { id, runs: j.totalRuns, start, end };
	});
}

export function compare(before, after, held) {
	assert(before.length === jobs.length && after.length === jobs.length);
	return jobs.map((id, i) => {
		const a = before[i],
			b = after[i];
		assert(a.id === id && b.id === id && b.runs === a.runs + 1);
		assert(a.end < held.start && b.start >= held.start && b.start < held.end);
		assert(b.end >= b.start && b.end < held.end + 20000);
		return [b.start - held.start, b.end - b.start];
	});
}

export function verifyWriter(peer) {
	assert.throws(
		() => peer.exec("BEGIN IMMEDIATE"),
		(err) => err.errcode === 5,
	);
}

function history(data) {
	assert(data.totalCount === 1 && data.logs.length === 1);
	const [row] = data.logs;
	assert(row.id === "uncertain" && row.status === "error" && row.message.includes("interrupted"));
	assert(row.itemsCleaned === 0 && !row.isDryRun && !!row.completedAt);
	return sum(row);
}

export async function observe() {
	const [phase, mode, revision] = process.argv.slice(1);
	assert(["open", "timed", "cold"].includes(phase) && ["wal", "delete"].includes(mode));
	assert(process.getuid() > 0 && process.platform === "linux" && process.arch === "x64");
	assert(env.SQLITE_JOURNAL_MODE === mode && env.DATABASE_URL === `file:${file}`);
	assert(env.ARR_BIND_TEST === "yes" && /^[0-9a-f]{40}$/.test(revision));
	assert(
		Object.values(networkInterfaces())
			.flat()
			.every((n) => n.internal),
	);
	const mounts = readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.filter((x) => x.split(" ")[4] === "/config");
	assert(mounts.length === 1 && mounts[0].includes(" - ext4 "));
	assert.equal(statfsSync("/config").type, 0xef53);
	assert(realpathSync(file) === file && statSync(file).uid === process.getuid());
	const { DatabaseSync } = await import("node:sqlite");
	const password = readFileSync(0, "utf8");
	assert(/^Test-[a-f0-9]{32}!$/.test(password));
	const owner = { username: "probe-owner", password };
	let cookie = "";
	const call = async (path, body) => {
		const res = await fetch(`http://127.0.0.1:3001${path}`, {
			method: body ? "POST" : "GET",
			redirect: "error",
			signal: AbortSignal.timeout(15000),
			headers: {
				accept: "application/json",
				...(cookie ? { cookie } : {}),
				...(body ? { "content-type": "application/json" } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		if (path === "/auth/login") {
			cookie = res.headers
				.getSetCookie()
				.map((x) => x.split(";")[0])
				.join("; ");
			assert(cookie);
		}
		return { code: res.status, data: await res.json() };
	};
	const ok = async (path, body) => {
		const { code, data } = await call(path, body);
		assert(code === 200 || (code === 201 && path === "/auth/register"));
		return data;
	};
	const check = async () => {
		const health = await ok("/health");
		assert(health.status === "ok" && health.commit === revision);
	};
	const all = async () => (await ok("/api/system/jobs")).data.jobs;
	await check();
	if (phase === "open") await ok("/auth/register", owner);
	await ok("/auth/login", owner);
	if (phase === "open") {
		assert.equal((await ok("/api/services")).services.length, 0);
		return { phase };
	}
	const earlier = history(await ok(logPath));
	const start = await all();
	assert(
		jobs.every((id) => start.some((j) => j.id === id && j.totalFailures === 0 && !j.disabled)),
	);
	// Use an ordinary first minute as a timing reference. Do not move or trigger app timers.
	await wait(69000);
	const first = await all();
	const normal = snapshot(first);
	for (const row of normal) {
		const previous = start.find((j) => j.id === row.id);
		assert(row.runs > previous.totalRuns);
	}
	const report = { phase, history: earlier, normal: normal.map((j) => [j.runs, j.end - j.start]) };
	if (phase === "timed") {
		const db = new DatabaseSync(file);
		try {
			// A retention slice can be completing at the planned acquisition time.
			// Only the actual lock interval counts toward the overlap.
			db.exec("PRAGMA busy_timeout=200");
			assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, mode);
			const expected = Math.min(...normal.map((j) => j.start)) + 60000;
			assert(expected > Date.now() + 1000 && expected < Date.now() + 61000);
			await wait(expected - Date.now() - 260);
			db.exec("BEGIN EXCLUSIVE");
			const held = { start: Date.now(), end: 0 };
			let probe;
			try {
				assert.equal(
					db.prepare("UPDATE User SET username=username WHERE username='probe-owner'").run()
						.changes,
					1,
				);
				const peer = new DatabaseSync(file);
				try {
					peer.exec("PRAGMA busy_timeout=0");
					verifyWriter(peer);
				} finally {
					peer.close();
				}
				await wait(480);
				const sent = Date.now();
				probe = call(logPath)
					.then(({ code, data }) => ({
						code,
						sent,
						elapsed: Date.now() - sent,
						same: code === 200 && history(data) === earlier,
					}))
					.catch(() => ({ code: 0, sent, elapsed: Date.now() - sent, same: false }));
				await wait(Math.max(1, held.start + 1450 - Date.now()));
			} finally {
				db.exec("ROLLBACK");
				held.end = Date.now();
			}
			const fg = await probe;
			report.hold = held.end - held.start;
			report.foreground = [fg.code, fg.sent - held.start, fg.elapsed, fg.same];
			assert(
				fg.sent >= held.start && fg.sent < held.end && report.hold >= 1400 && report.hold <= 2100,
			);
			await wait(12000);
			const later = await all();
			report.tick = compare(normal, snapshot(later), held);
			const retained = (rows) => rows.find((j) => j.id === "native-inventory-retention");
			const retention = retained(later);
			assert(retained(first).totalRuns > 0);
			report.retention = [retained(first).totalRuns, retention.totalRuns, retention.totalFailures];
		} finally {
			db.close();
		}
	}
	const now = Date.now();
	assert.equal(history(await ok(logPath)), earlier);
	report.readMs = Date.now() - now;
	await check();
	return report;
}
