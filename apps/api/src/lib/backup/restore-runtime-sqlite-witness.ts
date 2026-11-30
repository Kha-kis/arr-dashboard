import { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

type NativeWitness = Readonly<{
	filesystemType: bigint;
	device: bigint;
	inode: bigint;
	lineage: string;
	handle: string;
	mountId: number;
}>;

let inspect: ((path: string) => NativeWitness) | undefined;

/** Read only kernel metadata, using an O_PATH descriptor that holds no SQLite file locks. */
export function inspectSqliteNativeWitness(path: string): NativeWitness {
	if (!inspect) {
		const relative =
			basename(import.meta.dirname) === "backup"
				? "../../../dist/sqlite-storage-witness.node"
				: "./sqlite-storage-witness.node";
		const addon = createRequire(import.meta.url)(fileURLToPath(new URL(relative, import.meta.url)));
		inspect = addon.inspect as (path: string) => NativeWitness;
	}
	return inspect(path);
}
