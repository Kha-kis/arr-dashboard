import { randomUUID } from "node:crypto";
import { setImmediate as turn } from "node:timers/promises";
import { createEvidenceFingerprintArrayAccumulator } from "../evidence-fingerprint.js";
import {
	type JellyfinEpisodeCache,
	type JellyfinEpisodeObservationStage,
	type JellyfinNativeWatchRow,
	Prisma,
} from "../prisma.js";
import { sortJellyfinDisplayRows } from "./jellyfin-display-work.js";
import {
	type JellyfinEpisodeRowFingerprintInput,
	projectJellyfinEpisodeRow,
} from "./jellyfin-generation-metadata.js";

const MAX_ROWS = 1_000;
const MAX_BYTES = 1_048_576;
type Tx = Prisma.TransactionClient;
type Provenance = Pick<
	JellyfinNativeWatchRow,
	"instanceId" | "identityGeneration" | "connectionGeneration"
>;
type Episode = Omit<JellyfinEpisodeCache, "id" | keyof Provenance>;
type WatchScope = Provenance & Pick<JellyfinNativeWatchRow, "runId" | "observedAt">;
type Watch = Omit<JellyfinNativeWatchRow, "id" | keyof WatchScope>;

/** The inline worker is also used without a configured URL. A missing driver
 * hint (including a future change in Prisma) always retains the portable path. */
export function canUsePostgresPublication(
	client: object,
	configured: string | undefined,
	environment: string | undefined,
): boolean {
	if (!configured || configured !== environment || !/^postgres(ql)?:\/\//i.test(configured))
		return false;
	try {
		return (
			!!new URL(configured).hostname && Reflect.get(client, "_activeProvider") === "postgresql"
		);
	} catch {
		return false;
	}
}

/** Yield inside the existing transaction. No timer races, detached work or new deadline. */
export function createPostgresPublicationCheckpoint(checkCancellation?: () => void) {
	// Each foreground admission needs multiple round trips on this same loop.
	let deadline = performance.now() + 1;
	let work = 0;
	return (force = false) => {
		if (!force && (++work % 128 !== 0 || performance.now() < deadline)) return;
		checkCancellation?.();
		return turn().then(() => {
			checkCancellation?.();
			deadline = performance.now() + 1;
		});
	};
}
type Checkpoint = ReturnType<typeof createPostgresPublicationCheckpoint>;
type Observation = Pick<
	JellyfinEpisodeObservationStage,
	| "userKeyDigest"
	| "jellyfinId"
	| "seriesId"
	| "seasonNumber"
	| "episodeNumber"
	| "played"
	| "playCount"
	| "lastPlayedAt"
>;

// Stage keyset order is not the V3 JSON locale order. Encode once per row,
// retain duplicates, and sort stably even for byte-distinct locale ties.
async function orderedObservations(rows: readonly Observation[], checkpoint: Checkpoint) {
	const encoded: string[] = [];
	let ordered = true;
	for (const row of rows) {
		const value = JSON.stringify([
			row.userKeyDigest,
			row.jellyfinId,
			row.seriesId,
			row.seasonNumber,
			row.episodeNumber,
			row.played,
			row.playCount,
			row.lastPlayedAt?.toISOString() ?? null,
		]);
		if (ordered && encoded.length && encoded[encoded.length - 1]!.localeCompare(value) > 0)
			ordered = false;
		encoded.push(value);
		const pause = checkpoint();
		if (pause) await pause;
	}
	return ordered
		? encoded
		: sortJellyfinDisplayRows(encoded, (a, b) => a.localeCompare(b), checkpoint);
}

export async function hasPostgresPassEquality(
	collect: readonly Observation[],
	verify: readonly Observation[],
	checkpoint: Checkpoint,
) {
	if (collect.length !== verify.length) return false;
	const a = await orderedObservations(collect, checkpoint);
	const b = await orderedObservations(verify, checkpoint);
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
		const pause = checkpoint();
		if (pause) await pause;
	}
	return true;
}

/** Only the unique, sorted aggregate can omit the portable fingerprint tie-breaker. */
export async function fingerprintOrderedPostgresEpisodes(
	rows: readonly JellyfinEpisodeRowFingerprintInput[],
	checkpoint: Checkpoint,
) {
	const content = createEvidenceFingerprintArrayAccumulator();
	let previous: JellyfinEpisodeRowFingerprintInput | undefined;
	for (const row of rows) {
		integer(row.showTmdbId);
		integer(row.seasonNumber);
		integer(row.episodeNumber);
		if (
			previous &&
			(row.showTmdbId - previous.showTmdbId ||
				row.seasonNumber - previous.seasonNumber ||
				row.episodeNumber - previous.episodeNumber) <= 0
		)
			throw new Error("Expected strictly ordered Jellyfin episodes");
		content.append(projectJellyfinEpisodeRow(row));
		previous = row;
		const pause = checkpoint();
		if (pause) await pause;
	}
	return content.digest();
}

function integer(value: number) {
	if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647)
		throw new Error("Invalid publication integer");
	return value;
}
function flag(value: boolean) {
	if (typeof value !== "boolean") throw new Error("Invalid publication flag");
	return value;
}
function timestamp(value: Date) {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
		throw new Error("Invalid publication timestamp");
	return value;
}

// Project before encoding. Keep only this packet and never retry an issued statement.
async function packets<Input, Row>(
	rows: readonly Input[],
	project: (row: Input) => Row,
	insert: (payload: string) => Promise<number>,
	oversized: (row: Row) => Promise<{ count: number }>,
) {
	const parts: string[] = [];
	let bytes = 2;
	const flush = async () => {
		if (!parts.length) return;
		const inserted = await insert(`[${parts.join(",")}]`);
		if (inserted !== parts.length) throw new Error("Incomplete PostgreSQL publication");
		parts.length = 0;
		bytes = 2;
	};
	for (const item of rows) {
		const row = project(item);
		const json = JSON.stringify(row);
		const size = Buffer.byteLength(json);
		if (parts.length === MAX_ROWS || bytes + size + (parts.length ? 1 : 0) > MAX_BYTES)
			await flush();
		if (size + 2 > MAX_BYTES) {
			if ((await oversized(row)).count !== 1) throw new Error("Incomplete PostgreSQL publication");
			continue;
		}
		bytes += size + (parts.length ? 1 : 0);
		parts.push(json);
	}
	await flush();
}

function generation(scope: Provenance) {
	return {
		instanceId: scope.instanceId,
		connectionGeneration: integer(scope.connectionGeneration),
		identityGeneration: integer(scope.identityGeneration),
	};
}

export function createPostgresEpisodeProjector(scope: Provenance) {
	const provenance = generation(scope);
	return (row: Episode, id: string) => ({
		id,
		...provenance,
		showTmdbId: integer(row.showTmdbId),
		seasonNumber: integer(row.seasonNumber),
		episodeNumber: integer(row.episodeNumber),
		jellyfinId: row.jellyfinId,
		title: row.title,
		watched: flag(row.watched),
		watchedByUsers: row.watchedByUsers,
		lastWatchedAt: row.lastWatchedAt === null ? null : timestamp(row.lastWatchedAt),
	});
}

export async function writePostgresEpisodes(tx: Tx, scope: Provenance, rows: readonly Episode[]) {
	const project = createPostgresEpisodeProjector(scope);
	await packets(
		rows,
		(row) => project(row, randomUUID()),
		(payload) =>
			tx.$executeRaw(Prisma.sql`
 INSERT INTO "jellyfin_episode_cache" ("id","instanceId","showTmdbId","seasonNumber","episodeNumber","jellyfinId","title","watched","watchedByUsers","lastWatchedAt","connectionGeneration","identityGeneration")
 SELECT "id","instanceId","showTmdbId","seasonNumber","episodeNumber","jellyfinId","title","watched","watchedByUsers","lastWatchedAt" AT TIME ZONE 'UTC',"connectionGeneration","identityGeneration"
 FROM json_to_recordset(${payload}::json) AS e("id" text,"instanceId" text,"showTmdbId" integer,"seasonNumber" integer,"episodeNumber" integer,"jellyfinId" text,"title" text,"watched" boolean,"watchedByUsers" text,"lastWatchedAt" timestamptz,"connectionGeneration" integer,"identityGeneration" integer)`),
		(row) => tx.jellyfinEpisodeCache.createMany({ data: [row] }),
	);
}

export async function writePostgresWatches(tx: Tx, scope: WatchScope, rows: readonly Watch[]) {
	const provenance = generation(scope);
	await packets(
		rows,
		(row) => ({
			id: randomUUID(),
			...provenance,
			runId: scope.runId,
			userKeyDigest: row.userKeyDigest,
			libraryId: row.libraryId,
			jellyfinId: row.jellyfinId,
			seriesId: row.seriesId,
			seasonNumber: integer(row.seasonNumber),
			episodeNumber: integer(row.episodeNumber),
			played: flag(row.played),
			playCount: row.playCount === null ? null : integer(row.playCount),
			lastPlayedAt: row.lastPlayedAt === null ? null : timestamp(row.lastPlayedAt),
			observedAt: timestamp(scope.observedAt),
		}),
		(payload) =>
			tx.$executeRaw(Prisma.sql`
 INSERT INTO "jellyfin_native_watch_rows" ("id","instanceId","runId","userKeyDigest","libraryId","jellyfinId","seriesId","seasonNumber","episodeNumber","played","playCount","lastPlayedAt","observedAt","connectionGeneration","identityGeneration")
 SELECT "id","instanceId","runId","userKeyDigest","libraryId","jellyfinId","seriesId","seasonNumber","episodeNumber","played","playCount","lastPlayedAt" AT TIME ZONE 'UTC',"observedAt" AT TIME ZONE 'UTC',"connectionGeneration","identityGeneration"
 FROM json_to_recordset(${payload}::json) AS w("id" text,"instanceId" text,"runId" text,"userKeyDigest" text,"libraryId" text,"jellyfinId" text,"seriesId" text,"seasonNumber" integer,"episodeNumber" integer,"played" boolean,"playCount" integer,"lastPlayedAt" timestamptz,"observedAt" timestamptz,"connectionGeneration" integer,"identityGeneration" integer)`),
		(row) => tx.jellyfinNativeWatchRow.createMany({ data: [row] }),
	);
}
