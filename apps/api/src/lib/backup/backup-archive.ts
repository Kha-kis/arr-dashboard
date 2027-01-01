import crypto from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { MAX_STORED_RESTORE_ENVELOPE_BYTES } from "./backup-restore-input.js";
import { isCompleteBackupEnvelope } from "./backup-restore-preparation.js";

export class ArchiveChangedError extends Error {}

const CHUNK = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const publishedName =
	/^(arr-dashboard-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-run-(-?\d+)-([A-Za-z0-9_-]{43})-([A-Za-z0-9_-]{43})\.json$/;

// Keep the occurrence and its evidence in the same exclusive write. A sidecar
// saved after publication would leave a second crash window. The unkeyed hash
// works across password changes. Only the installation can acknowledge a run.
function publicationName(stem: string, due: Date, digest: string, key: string) {
	const name = `${stem}-run-${due.getTime()}-${digest}`;
	const mac = crypto
		.createHmac("sha256", key)
		.update(`arr-scheduled-backup-v1\0${name}`)
		.digest("base64url");
	return `${name}-${mac}.json`;
}

export function scheduledFilename(stem: string, due: Date, contents: string, key: string) {
	return publicationName(
		stem,
		due,
		crypto.createHash("sha256").update(contents).digest("base64url"),
		key,
	);
}

export function scheduledOccurrence(filename: string) {
	return publishedName.exec(filename)?.[2];
}

export function isPublishedRun(filename: string, due: Date, key: string) {
	const match = publishedName.exec(filename);
	if (!match || match[2] !== String(due.getTime())) return false;
	if (publicationName(match[1]!, due, match[3]!, key) !== filename)
		throw new Error("Cannot verify scheduled backup publication");
	return true;
}

export function sameArchive(a: BigIntStats, b: BigIntStats) {
	return (
		b.isFile() &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.birthtimeNs === b.birthtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.mtimeNs === b.mtimeNs &&
		a.size === b.size
	);
}

// ARR writes an unescaped base64 string for cipherText. For a large file,
// retain the header and tail only. Remove whole base64 quartets strictly
// inside that string and validate all omitted bytes, including their count.
// This bounds memory even during repeated retention scans.
async function inspect(
	handle: fs.FileHandle,
	size: number,
	digest: string | undefined,
	download: boolean,
) {
	const output = download ? Buffer.allocUnsafe(size) : undefined;
	const hash = digest ? crypto.createHash("sha256") : undefined;
	const scratch = Buffer.allocUnsafe(Math.min(CHUNK, size));
	async function read(offset: number, length: number) {
		const block = scratch.subarray(0, length);
		let n = 0;
		while (n < length) {
			const { bytesRead } = await handle.read(block, n, length - n, offset + n);
			if (!bytesRead) throw new ArchiveChangedError("Backup changed during read");
			n += bytesRead;
		}
		if (output) block.copy(output, offset);
		hash?.update(block);
		return block;
	}
	const first = Buffer.from(await read(0, scratch.length));
	const omitted = Math.max(0, 4 * Math.ceil((size - 2 * CHUNK) / 4));
	let offset = first.length;
	while (offset < first.length + omitted) {
		const block = await read(offset, Math.min(CHUNK, first.length + omitted - offset));
		if (/[^A-Za-z0-9+/]/.test(block.toString("latin1"))) return null;
		offset += block.length;
	}
	const tail = await read(offset, size - offset);
	if (hash && hash.digest("base64url") !== digest) return null;
	if (omitted && !/"cipherText"\s*:\s*"[A-Za-z0-9+/]+$/.test(first.toString("latin1"))) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(decoder.decode(Buffer.concat([first, tail])));
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof TypeError) return null;
		throw error;
	}
	return isCompleteBackupEnvelope(parsed, omitted) ? { bytes: output } : null;
}

/** A stable fragment is ineligible. An uncertain read must abort pruning. */
export async function readCompleteArchive(
	file: string,
	identity: BigIntStats,
	purpose: "inspect" | "download" | "publish" = "inspect",
) {
	if (
		!identity.isFile() ||
		identity.size <= 0n ||
		identity.size > BigInt(MAX_STORED_RESTORE_ENVELOPE_BYTES)
	)
		return null;
	const name = path.basename(file);
	const digest = publishedName.exec(name)?.[3];
	if (!digest && name.startsWith("arr-dashboard-backup-") && name.includes("-run-")) return null;
	const publishing = purpose === "publish";
	const access = publishing ? constants.O_RDWR : constants.O_RDONLY;
	const handle = await fs.open(
		file,
		access | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	);
	try {
		if (!sameArchive(identity, await handle.stat({ bigint: true })))
			throw new ArchiveChangedError("Backup changed before read");
		const result = await inspect(handle, Number(identity.size), digest, purpose === "download");
		if (publishing && result) {
			// A lost write reply may have been a flush failure. Confirm the
			// exact open file and its directory entries before any pruning.
			if (process.platform !== "win32" && (identity.mode & 0o777n) !== 0o600n)
				throw new Error("Unexpected scheduled backup permissions");
			await handle.sync();
			await syncArchiveDirectories(path.dirname(file));
		}
		if (
			!sameArchive(identity, await handle.stat({ bigint: true })) ||
			!sameArchive(identity, await fs.lstat(file, { bigint: true }))
		)
			throw new ArchiveChangedError("Backup changed during read");
		return result;
	} finally {
		await handle.close();
	}
}

// The scheduled directory and backups/ may both be new on the first run.
// Node cannot open directories for fsync on Windows.
async function syncArchiveDirectories(directory: string) {
	if (process.platform === "win32") return;
	const root = path.dirname(directory);
	for (const dir of [directory, root, path.dirname(root)]) {
		const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	}
}
