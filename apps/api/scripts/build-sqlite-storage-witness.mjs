#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// This runs only in the Linux build stage, after TypeScript bundling. The
// resulting N-API addon is copied into each immutable provider package.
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
	process.stderr.write("Linux storage witness build prerequisites are unavailable.\n");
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
	process.stderr.write("Linux storage witness build failed.\n");
	process.exit(1);
}
