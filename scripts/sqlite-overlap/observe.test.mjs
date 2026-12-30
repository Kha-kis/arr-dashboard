import { strict as assert } from "node:assert";
import { test } from "node:test";
import { compare, jobs, snapshot, verifyWriter } from "./observe.mjs";

const epoch = Date.parse("2026-12-29T00:00:00Z");
const iso = (ms) => new Date(epoch + ms).toISOString();
const rows = (i = 0) =>
	jobs.map((id, j) => ({
		id,
		state: "idle",
		disabled: false,
		lastFailureAt: null,
		totalFailures: 0,
		lastStartedAt: iso(60000 * i + j * 42),
		lastSuccessAt: iso(60000 * i + j * 42 + (i ? 5211 : 30)),
		lastFinishedAt: iso(60000 * i + j * 42 + (i ? 5211 : 30)),
		lastDurationMs: i ? 5211 : 30,
		totalRuns: 1 + i,
	}));
const hold = { start: epoch + 59730, end: epoch + 61180 };

test("only SQLITE_BUSY on a second writer proves contention", () => {
	const busy = (errcode) => ({
		exec: () => {
			throw Object.assign(new Error(), { errcode });
		},
	});
	verifyWriter(busy(5));
	assert.throws(() => verifyWriter(busy(1)));
	assert.throws(() => verifyWriter(busy(6)));
	assert.throws(() => verifyWriter({ exec() {} }));
});

test("binds each successful check to the locked minute and records its own duration", () => {
	assert.deepEqual(
		compare(snapshot(rows()), snapshot(rows(1).reverse()), hold),
		jobs.map((_, i) => [270 + i * 42, 5211]),
	);
});
test("rejects omitted and repeated records, stale success, failures and unproved starts", () => {
	const earlier = snapshot(rows());
	for (const change of [
		{ id: "other" },
		{ id: jobs[3] },
		{ state: "running" },
		{ disabled: true },
		{ lastFailureAt: iso(0) },
		{ totalFailures: 1 },
		{ lastStartedAt: null },
		{ lastSuccessAt: iso(0) },
		{ lastDurationMs: 0 },
		{ totalRuns: -1 },
	]) {
		const items = rows(1);
		Object.assign(items[0], change);
		assert.throws(() => snapshot(items));
	}
	for (const change of [
		{ runs: 1 },
		{ runs: 3 },
		{ start: hold.end },
		{ start: hold.start - 1 },
		{ end: hold.end + 20000 },
		{ end: hold.start + 1 },
	]) {
		const items = snapshot(rows(1));
		Object.assign(items[1], change);
		assert.throws(() => compare(earlier, items, hold));
	}
});
