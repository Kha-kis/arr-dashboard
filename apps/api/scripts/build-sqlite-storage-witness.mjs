#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Linux source entrypoints prepare the addon before launch. Packaged builds
// copy the same N-API addon into each immutable provider package.
if (process.platform !== "linux") process.exit(0);

const includeCandidates = [
	process.env.NODE_INCLUDE_DIR,
	"/usr/include/node",
	"/usr/local/include/node",
	join(dirname(process.execPath), "../include/node"),
].filter(Boolean);
const includeDirectory = includeCandidates
	.map((candidate) => resolve(candidate))
	.find((candidate) => existsSync(join(candidate, "node_api.h")));
const source = join(apiRoot, "native/sqlite-storage-witness.c");
const output = join(apiRoot, "dist/sqlite-storage-witness.node");

if (!includeDirectory || !existsSync(source)) {
	process.stderr.write(
		"SQLite storage witness build prerequisites are unavailable. Install a C compiler and Node.js headers. See docs/DEVELOPMENT.md.\n",
	);
	process.exit(1);
}

mkdirSync(dirname(output), { recursive: true });
const result = spawnSync(
	process.env.CC || "cc",
	[
		"-std=c11",
		"-O2",
		"-fPIC",
		"-fvisibility=hidden",
		"-Wall",
		"-Wextra",
		"-Werror",
		"-shared",
		`-I${includeDirectory}`,
		source,
		"-o",
		output,
	],
	{ cwd: apiRoot, stdio: "inherit" },
);
if (result.error || result.status !== 0) {
	process.stderr.write(
		"SQLite storage witness build failed. Check the C compiler and Node.js headers. See docs/DEVELOPMENT.md.\n",
	);
	process.exit(1);
}
