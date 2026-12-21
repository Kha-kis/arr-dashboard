import { createRequire } from "node:module";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeSchemaStartupError } from "./runtime-schema-startup.js";

type NativeWitness = Readonly<{
	filesystemType: bigint;
	device: bigint;
	inode: bigint;
	lineage: string;
	/** Btrfs directories only, full filesystem UUID and subvolume ID. */
	btrfsIdentity?: string;
	handle: string;
	mountId: number;
}>;

export class SqliteStorageWitnessUnavailableError extends RuntimeSchemaStartupError {
	constructor() {
		super("sqlite-storage-witness-unavailable");
		this.name = "SqliteStorageWitnessUnavailableError";
	}
}

let inspect: ((path: string) => NativeWitness) | undefined;

/** Read only kernel metadata, using an O_PATH descriptor that holds no SQLite file locks. */
export function inspectSqliteNativeWitness(path: string): NativeWitness {
	if (!inspect) {
		const relative =
			basename(import.meta.dirname) === "backup"
				? "../../../dist/sqlite-storage-witness.node"
				: "./sqlite-storage-witness.node";
		let nativeInspect: unknown;
		try {
			nativeInspect = createRequire(import.meta.url)(
				fileURLToPath(new URL(relative, import.meta.url)),
			)?.inspect;
		} catch {
			// Keep loader paths and platform-specific error details outside startup diagnostics.
			throw new SqliteStorageWitnessUnavailableError();
		}
		if (typeof nativeInspect !== "function") throw new SqliteStorageWitnessUnavailableError();
		inspect = nativeInspect as (path: string) => NativeWitness;
	}
	return inspect(path);
}
