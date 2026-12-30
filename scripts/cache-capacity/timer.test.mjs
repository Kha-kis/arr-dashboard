import assert from "node:assert/strict";
import { test } from "node:test";
import { publication, tinyPlex, tree } from "./timer.mjs";

test("require the same four roles and the actual parent chain below tini", () => {
	const row = (pid, parent, name, ...args) => ({ pid, parent, name, args, birth: pid * 3 });
	const original = [
		row(1, 0, "tini", "/sbin/tini", "--", "/app/start.sh"),
		row(7, 1, "sh", "/bin/sh", "/app/start.sh"),
		row(8, 7, "node", "node", "/app/api/providers/sqlite/dist/launcher.js"),
		row(9, 8, "node", "node", "--enable-source-maps", "/app/api/providers/sqlite/dist/index.js"),
		row(10, 7, "next-server (v1"),
	];
	const state = tree(original);
	assert.equal(state.api.pid, 9);
	for (const i of [1, 2, 3, 4]) {
		assert.throws(() => tree(original.filter((_, j) => i !== j)));
		assert.throws(() => tree([...original, original[i]]));
		const rows = structuredClone(original);
		rows[i].birth++;
		assert.notDeepEqual(tree(rows), state);
		rows[i].parent = 77;
		assert.throws(() => tree(rows));
	}
	const copy = structuredClone(original);
	copy[3].pid = 10;
	assert.throws(() => tree(copy));
});

test("the fixture counts only the intended episode calls and does not seed a ready parent", () => {
	const { stub, calls } = tinyPlex();
	const page = (p) => stub.plex(new URL(p, "http://127.0.0.1")).MediaContainer;
	assert.equal(calls.leaves, 0);
	assert.equal(page("/library/sections/1/all?includeLabels=1").Metadata[0].type, "show");
	assert.equal(calls.parentPages, 1);
	assert.equal(calls.leaves, 0);
	assert.equal(calls.nativeEpisodePages, 0);
	assert.equal(page("/library/sections/1/all?type=4").Metadata[0].ratingKey, "10001");
	assert.equal(calls.nativeEpisodePages, 1);
	assert.equal(calls.leaves, 0);
	assert.equal(calls.parentPages, 1);
	assert.equal(calls.first, 0);
	const path = "/library/metadata/1/allLeaves";
	const episode = page(path).Metadata[0];
	assert.equal(episode.ratingKey, "10001");
	assert.equal(episode.viewCount, 1);
	assert.equal(calls.leaves, 1);
	const at = calls.first;
	assert(at > 0);
	assert.equal(page(path + "?X-Plex-Container-Start=1").size, 0);
	assert.equal(calls.leaves, 2);
	assert.equal(calls.nativeEpisodePages, 1);
	assert.equal(at, calls.first);
	assert.throws(() => page(path + "?X-Plex-Container-Start=2"));
});

test("only a complete observation with the expected positive-only watch row qualifies", () => {
	const rows = [
		{ generationId: "new", itemCount: 1, lastAttemptResult: "partial", lastResult: "success" },
		{ generationId: "current", lastAttemptResult: "success" },
		{
			id: "child",
			showTmdbId: 42,
			seasonNumber: 1,
			episodeNumber: 1,
			ratingKey: "10001",
			watched: 1,
			watchCount: 1,
		},
		{
			id: "run",
			state: "complete",
			completedAt: 42,
			parentGenerationId: "current",
			activeSlotKey: null,
			totalUnits: 1,
			completedUnits: 1,
		},
	];
	function check(data) {
		let i = 0;
		const db = {
			prepare(sql) {
				assert(sql.includes("instanceId=?"));
				return {
					all(id) {
						assert.equal(id, "provider");
						return data[i++];
					},
				};
			},
		};
		return publication(db, "provider");
	}
	const original = rows.map((r) => [r]);
	assert.match(check(original), /^[0-9a-f]{64}$/);
	for (const i of [0, 1, 2, 3]) {
		const absent = structuredClone(original);
		absent[i] = [];
		assert.throws(() => check(absent));
		absent[i] = [rows[i], rows[i]];
		assert.throws(() => check(absent));
	}
	for (const [i, delta] of [
		[0, { lastResult: "error" }],
		[0, { itemCount: 0 }],
		[1, { generationId: "changed" }],
		[2, { watched: 0 }],
		[2, { watchCount: 2 }],
		[3, { completedUnits: 0 }],
		[3, { activeSlotKey: "busy" }],
		[3, { state: "open" }],
	]) {
		const changed = structuredClone(original);
		Object.assign(changed[i][0], delta);
		assert.throws(() => check(changed));
	}
});
