// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Docker sets these values outside Turborepo.
// Send just the stopped synthetic database to an independent reader over
// stdout after rejecting any outstanding journal, WAL or extra data link.
import assert from "node:assert/strict";
import { createReadStream, existsSync, lstatSync, realpathSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { pipeline } from "node:stream/promises";

const file = "/config/prod.db";
assert.equal(process.env.CAPACITY_FIXTURE, "isolated");
assert(
	Object.values(networkInterfaces())
		.flat()
		.every((n) => n.internal),
);
assert.equal(realpathSync(file), file);
const before = lstatSync(file);
assert(
	before.isFile() &&
		before.nlink === 1 &&
		before.uid === 911 &&
		before.size > 0 &&
		before.size < 256 * 1024 ** 2,
);
for (const suffix of ["-wal", "-journal"]) {
	const sidecar = file + suffix;
	if (existsSync(sidecar)) assert.equal(lstatSync(sidecar).size, 0);
}
await pipeline(createReadStream(file), process.stdout);
const after = lstatSync(file);
for (const field of ["dev", "ino", "size", "mtimeMs", "ctimeMs"])
	assert.equal(before[field], after[field]);
