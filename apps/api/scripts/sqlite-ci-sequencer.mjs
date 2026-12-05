import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { BaseSequencer } from "vitest/node";

// The 200 longest files and the median positive duration come from the
// landed-main CI attempt at https://github.com/Kha-kis/arr-dashboard/actions/runs/47381797416/attempts/1.
// Timings guide placement only. Vitest supplies the file inventory every run.
const defaultDurationMs = 104;

export async function loadSqliteDurations(
	file = new URL("sqlite-ci-durations.json", import.meta.url),
) {
	let contents;
	try {
		contents = await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return new Map();
		throw error;
	}
	const durations = JSON.parse(contents);
	if (!durations || typeof durations !== "object" || Array.isArray(durations))
		throw new Error("Invalid SQLite CI timing seed.");
	const entries = Object.entries(durations);
	for (const [name, milliseconds] of entries) {
		if (!name || !Number.isSafeInteger(milliseconds) || milliseconds <= 0)
			throw new Error(`Invalid SQLite CI duration for ${name}.`);
	}
	return new Map(entries);
}

export function partitionSqliteTests(files, durations, count) {
	if (!Number.isSafeInteger(count) || count < 1 || files.length < count)
		throw new Error("Cannot produce nonempty SQLite CI shards.");
	const remaining = new Set(files);
	if (remaining.size !== files.length) throw new Error("Duplicate file in SQLite CI discovery.");

	const ordered = files.map((name) => ({ name, weight: durations.get(name) ?? defaultDurationMs }));
	ordered.sort((a, b) => b.weight - a.weight || (a.name < b.name ? -1 : 1));
	const shards = Array.from({ length: count }, () => ({ files: [], weight: 0 }));
	for (const { name, weight } of ordered) {
		const lightest = shards.reduce((best, shard) => {
			if (shard.weight !== best.weight) return shard.weight < best.weight ? shard : best;
			return shard.files.length < best.files.length ? shard : best;
		});
		lightest.files.push(name);
		lightest.weight += weight;
	}

	const plan = shards.map((shard) => shard.files);
	for (const shard of plan) {
		if (shard.length === 0) throw new Error("Empty SQLite CI shard.");
		for (const name of shard) {
			if (!remaining.delete(name)) throw new Error(`Invalid SQLite CI shard member: ${name}.`);
		}
	}
	if (remaining.size) throw new Error("SQLite CI shards do not cover discovery.");
	return plan;
}

export default class SqliteCiSequencer extends BaseSequencer {
	async shard(specs) {
		const { root, shard } = this.ctx.config;
		const files = specs.map(({ moduleId }) => {
			const file = relative(root, moduleId).split(sep).join("/");
			if (!file || file === ".." || file.startsWith("../") || isAbsolute(file))
				throw new Error(`SQLite CI discovered a file outside the API root: ${moduleId}.`);
			return file;
		});
		const plan = partitionSqliteTests(files, await loadSqliteDurations(), shard.count);
		const assigned = plan[shard.index - 1];
		if (!assigned) throw new Error("Invalid SQLite CI shard index.");
		const expected = new Set(assigned);
		const selected = specs.filter((_, index) => expected.has(files[index]));
		const digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
		process.stdout.write(
			`SQLite CI shard ${shard.index}/${shard.count}: ${selected.length}/${files.length} files; plan sha256 ${digest}\n`,
		);
		return selected;
	}
}
