import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { activity, when } from "./observe.mjs";

// Same position, direction and preceding condition counts in each four-block cycle.
// Null means a single request. Negative offsets launch the companion first.
const orders = [
	[null, -13, 13, 0],
	[-13, 0, null, 13],
	[0, 13, -13, null],
	[13, null, 0, -13],
];

export function condition(slot) {
	assert(Number.isInteger(slot) && slot >= 0 && slot < 96);
	return orders[Math.floor(slot / 4) % 4][slot % 4];
}

// No extra API call. Read the same snapshot used by the inventory assertions.
// The message shared by loss and contention cannot distinguish their causes.
export function schedulerTimes({ data }) {
	const rows = ["history-collection", "native-inventory", "native-inventory-retention"].map(
		(id) => {
			const matches = data.jobs.filter((job) => job.id === id);
			assert.equal(matches.length, 1);
			const job = matches[0];
			const stamp = (v) => (v === null ? null : when(v));
			return [
				job.totalRuns,
				job.totalFailures,
				stamp(job.lastStartedAt),
				stamp(job.lastFinishedAt),
				stamp(job.lastFailureAt),
				job.lastDurationMs,
				job.state === "running",
				job.lastError === "Restore runtime admission is unavailable.",
			];
		},
	);
	return { snapshot: when(data.capturedAt), rows };
}

// This phase starts after the paired first-window workload. It has its own
// denominator. The three in-flight locks and their p95 never include these GETs.
export async function holdTrial(slot, locker, peer, read, expected) {
	const offset = condition(slot);
	const launch = async (wait) => {
		if (wait) await delay(wait);
		const mark = { start: performance.now() };
		const result = await read(mark);
		const elapsed = performance.now() - mark.start;
		assert.equal(result.totalCount, 3);
		assert.equal(result.logs.length, 3);
		assert.equal(activity(result.logs.toReversed()), expected);
		const head = mark.headers - mark.start;
		assert(Number.isFinite(head) && head >= 0 && elapsed >= head);
		return [mark.start, Math.round(head * 1000), Math.round(elapsed * 1000)];
	};
	locker.exec("BEGIN IMMEDIATE");
	const start = performance.now();
	try {
		assert.throws(
			() => peer.exec("BEGIN IMMEDIATE"),
			(e) => e.errcode === 5,
		);
	} catch (error) {
		locker.exec("ROLLBACK");
		throw error;
	}
	// Arm release independently of slow replies, then join all requests even on failure.
	const release = delay(275).then(() => {
		const heldUs = Math.round((performance.now() - start) * 1000);
		locker.exec("ROLLBACK");
		return heldUs;
	});
	const settled = await Promise.allSettled([
		release,
		launch(offset < 0 ? -offset : 0),
		offset === null ? null : launch(Math.max(0, offset)),
	]);
	for (const outcome of settled) if (outcome.status === "rejected") throw outcome.reason;
	const [heldUs, primary, companion] = settled.map((v) => v.value);
	const sample = ([t, head, total]) => [Math.round((t - start) * 1000), head, total];
	return {
		slot,
		offset,
		heldUs,
		primary: sample(primary),
		companion: companion && sample(companion),
	};
}

// 30 matched four-slot blocks. Both GETs always start in the same turn.
// The control has the same dwell time but no test writer. Production timers
// continue normally and can start their own writes under either condition.
export async function sameTurnTrial(slot, locker, peer, read, expected, onFailure) {
	assert(Number.isSafeInteger(slot) && slot >= 0 && slot < 120);
	assert(locker.isTransaction === false && peer.isTransaction === false);
	const writer = slot % 4 === 0 || slot % 4 === 3;
	if (writer) locker.exec("BEGIN IMMEDIATE");
	const start = performance.now();
	// Wall clock is shared with the API. Bound exposure using the observed
	// edges around ROLLBACK, independently of the requested dwell time.
	const edges = [Date.now()];
	if (writer) {
		try {
			assert.throws(
				() => peer.exec("BEGIN IMMEDIATE"),
				(error) => error.errcode === 5,
			);
		} catch (error) {
			if (peer.isTransaction) peer.exec("ROLLBACK");
			locker.exec("ROLLBACK");
			throw error;
		}
	}
	const outcomes = [];
	const micros = (ms) => Math.round(ms * 1000);
	const launch = async (side) => {
		const ordinal = slot * 2 + side;
		const mark = { start: performance.now(), ordinal };
		let valid = false;
		try {
			const result = await read(mark);
			assert.equal(mark.status, 200);
			assert.equal(result.totalCount, 3);
			assert.equal(result.logs.length, 3);
			assert.equal(activity(result.logs.toReversed()), expected);
			assert(mark.start <= mark.headers && mark.headers <= performance.now());
			valid = true;
		} finally {
			const sample = [
				micros(mark.start - start),
				mark.headers === undefined ? -1 : micros(mark.headers - mark.start),
				micros(performance.now() - mark.start),
			];
			outcomes[side] = [ordinal, mark.status ?? 0, valid, ...sample];
		}
		return outcomes[side].slice(3);
	};
	const release = delay(275).then(() => {
		const period = Math.round((performance.now() - start) * 1000);
		edges.push(Date.now());
		if (writer) locker.exec("ROLLBACK");
		edges.push(Date.now());
		return period;
	});
	const results = await Promise.allSettled([release, launch(0), launch(1)]);
	const released =
		results[0].status === "fulfilled" && !locker.isTransaction && !peer.isTransaction;
	const failed = results.find((r) => r.status === "rejected");
	if (failed || !released) {
		onFailure?.({ slot, writer, released, outcomes });
		throw failed?.reason ?? new Error("pair settlement");
	}
	const [periodUs, primary, companion] = results.map((v) => v.value);
	return { slot, writer, periodUs, primary, companion, edges };
}
