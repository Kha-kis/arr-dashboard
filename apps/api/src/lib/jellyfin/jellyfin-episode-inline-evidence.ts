import { createEvidenceFingerprintArrayAccumulator } from "../evidence-fingerprint.js";
import { Prisma } from "../prisma.js";
import {
	createJellyfinDisplayCheckpoint,
	sortJellyfinDisplayRows,
} from "./jellyfin-display-work.js";
import type { JellyfinEpisodeRow } from "./jellyfin-evidence-repository.js";
import { projectJellyfinEpisodeRow } from "./jellyfin-generation-metadata.js";
import {
	canUsePostgresPublication,
	createPostgresEpisodeProjector,
} from "./jellyfin-publication-postgres.js";

const MAX_EPISODES = 300_000;
const MAX_BYTES = 128 * 1024 * 1024;
const PAGE_SIZE = 500;
// PostgreSQL JSON escapes quotes, backslashes and five controls with one
// extra byte. Other ASCII controls become six-byte Unicode escapes.
const SHORT_ESCAPES = '"\\\b\t\n\f\r';
const LONG_ESCAPES = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1))
	.filter((c) => !SHORT_ESCAPES.includes(c))
	.join("");
export class InlineEpisodeLimitError extends Error {}

type InlineEpisodeScope = Parameters<typeof createPostgresEpisodeProjector>[0];

/** Charge the same compact JSON as the reader, including the stored UUID,
 * commas and brackets. Never materialize the whole publication as a string. */
export async function fitsInlineEpisodeReadBudget(
	scope: InlineEpisodeScope,
	rows: readonly Omit<JellyfinEpisodeRow, "id" | keyof InlineEpisodeScope>[],
	checkpoint: () => Promise<void> | undefined,
) {
	if (rows.length > MAX_EPISODES) return false;
	const project = createPostgresEpisodeProjector(scope);
	const uuid = "00000000-0000-0000-0000-000000000000";
	let remaining = MAX_BYTES - rows.length - Math.ceil(rows.length / PAGE_SIZE);
	for (const row of rows) {
		remaining -= Buffer.byteLength(JSON.stringify(project(row, uuid)));
		if (remaining < 0) return false;
		const pause = checkpoint();
		if (pause) await pause;
	}
	return true;
}

type Cursor = Pick<JellyfinEpisodeRow, "showTmdbId" | "seasonNumber" | "episodeNumber">;
function compareCoordinate(a: Cursor, b: Cursor) {
	return (
		a.showTmdbId - b.showTmdbId ||
		a.seasonNumber - b.seasonNumber ||
		a.episodeNumber - b.episodeNumber
	);
}

/**
 * Read the entire PostgreSQL inline publication, including display-only
 * positives. Completeness of the upstream inventory is a separate check. The unique
 * per-instance integer coordinate index is also the canonical fingerprint
 * order. Never paginate mutable inline rows outside the caller's transaction.
 */
export async function readCompleteInlineEpisodes(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	instanceId: string,
	userId: string,
	expected: number,
	mutation: boolean,
) {
	if (!Number.isSafeInteger(expected) || expected < 0 || expected > MAX_EPISODES)
		throw new InlineEpisodeLimitError();
	// On a newly populated table PostgreSQL can estimate a whole remaining
	// suffix at fewer than 500 rows, sorting that suffix again for every
	// LIMIT. Read only integer coordinates once and retain at most 600 page
	// ends. Both bounds then constrain each full projection even before ANALYZE.
	const [index] = await tx.$queryRaw<Array<{ found: number; ends: Cursor[] | null }>>(Prisma.sql`
 WITH coordinates AS (
 SELECT "showTmdbId","seasonNumber","episodeNumber",
 row_number() OVER (ORDER BY "showTmdbId","seasonNumber","episodeNumber") AS ordinal
 FROM "jellyfin_episode_cache"
 WHERE "instanceId"=${instanceId}
 AND EXISTS (SELECT 1 FROM "ServiceInstance" WHERE "id"=${instanceId} AND "userId"=${userId})
 ORDER BY "showTmdbId","seasonNumber","episodeNumber" LIMIT ${expected + 1}
 )
 SELECT count(*)::int AS found, json_agg(coordinates ORDER BY ordinal)
 FILTER (WHERE ordinal % ${PAGE_SIZE}=0 OR ordinal=${expected}) AS ends
 FROM coordinates`);
	const ends = index?.ends ?? [];
	if (
		index?.found !== expected ||
		!Array.isArray(ends) ||
		ends.length !== Math.ceil(expected / PAGE_SIZE)
	)
		throw new Error("Unexpected inline generation size");
	const rows: JellyfinEpisodeRow[] = [];
	const content = createEvidenceFingerprintArrayAccumulator();
	const checkpoint = createJellyfinDisplayCheckpoint();
	let remaining = MAX_BYTES;
	let last: Cursor | undefined;
	for (const end of ends) {
		const seek: Prisma.Sql = last
			? Prisma.sql`AND ("showTmdbId","seasonNumber","episodeNumber") > (${last.showTmdbId},${last.seasonNumber},${last.episodeNumber})`
			: Prisma.empty;
		// A long run of one show can share the leading index key across
		// hundreds of pages. Expose the common prefix to the index scan.
		const prefix: Prisma.Sql =
			last && last.showTmdbId === end.showTmdbId
				? Prisma.sql`AND "showTmdbId"=${end.showTmdbId} AND "seasonNumber" BETWEEN ${last.seasonNumber} AND ${end.seasonNumber}`
				: Prisma.empty;
		// Avoid per-cell driver conversion. Charge the exact encoded page, including
		// escaping, before decoding it. A refused page cannot be mistaken for EOF.
		const [result] = await tx.$queryRaw<Array<{ payload: string | null }>>(Prisma.sql`
 WITH page AS MATERIALIZED (
 SELECT "id","instanceId","showTmdbId","seasonNumber","episodeNumber","jellyfinId","title","watched","watchedByUsers",
 to_char("lastWatchedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastWatchedAt",
 "connectionGeneration","identityGeneration"
 FROM "jellyfin_episode_cache"
 WHERE "instanceId"=${instanceId}
 AND EXISTS (SELECT 1 FROM "ServiceInstance" WHERE "id"=${instanceId} AND "userId"=${userId})
 ${prefix} ${seek}
 AND ("showTmdbId","seasonNumber","episodeNumber") <= (${end.showTmdbId},${end.seasonNumber},${end.episodeNumber})
 ORDER BY "showTmdbId","seasonNumber","episodeNumber"
 LIMIT ${PAGE_SIZE}
 ), cost AS (
 SELECT COALESCE(sum(octet_length("id")::bigint + octet_length("instanceId") + octet_length("jellyfinId")
                    + octet_length("title") + octet_length("watchedByUsers")),0) AS raw, count(*) AS n FROM page
 )
 SELECT CASE
 WHEN raw > ${remaining} THEN NULL
 -- 512 bytes bounds the fixed keys, numeric fields, time, punctuation and
 -- flags per row. Usually even worst-case escaping fits. Near the limit
 -- charge the exact strings without building the escaped page first.
 WHEN 6 * raw + 512 * n + 2 > ${remaining} AND (
   SELECT COALESCE(sum(octet_length(row_to_json(fixed)::text) + 1
     + octet_length(chars)::bigint * 7
     - octet_length(translate(chars, ${SHORT_ESCAPES}, ''))
     - octet_length(translate(chars, ${LONG_ESCAPES}, ''))::bigint * 5) + 1, 2)
   FROM page p CROSS JOIN LATERAL (SELECT '' AS "id",'' AS "instanceId",p."showTmdbId",
     p."seasonNumber",p."episodeNumber",'' AS "jellyfinId",'' AS "title",p."watched",
     '' AS "watchedByUsers",p."lastWatchedAt",p."connectionGeneration",p."identityGeneration") fixed
   CROSS JOIN LATERAL (SELECT p."id" || p."instanceId" || p."jellyfinId" || p."title" || p."watchedByUsers" AS chars) strings
 ) > ${remaining} THEN NULL
 ELSE (SELECT '[' || COALESCE(string_agg(row_to_json(page)::text, ',' ORDER BY "showTmdbId","seasonNumber","episodeNumber"),'') || ']' FROM page)
 END AS payload FROM cost`);
		if (result?.payload === null) throw new InlineEpisodeLimitError();
		if (typeof result?.payload !== "string") throw new Error("Missing inline page");
		remaining -= Buffer.byteLength(result.payload);
		if (remaining < 0) throw new InlineEpisodeLimitError();
		const page = JSON.parse(result.payload) as JellyfinEpisodeRow[];
		if (!Array.isArray(page) || page.length !== Math.min(PAGE_SIZE, expected - rows.length))
			throw new Error("Invalid inline page");
		for (const row of page) {
			if (
				row.instanceId !== instanceId ||
				typeof row.id !== "string" ||
				!row.id.trim() ||
				(last && compareCoordinate(last, row) >= 0)
			)
				throw new Error("Inconsistent inline coordinates");
			if (row.lastWatchedAt !== null) {
				const date = new Date(row.lastWatchedAt);
				if (date.toISOString() !== String(row.lastWatchedAt))
					throw new Error("Invalid inline time");
				row.lastWatchedAt = date;
			}
			content.append(projectJellyfinEpisodeRow(row));
			rows.push(row);
			last = row;
		}
		if (!last || compareCoordinate(last, end) !== 0)
			throw new Error("Unexpected inline page boundary");
	}
	if (rows.length !== expected) throw new Error("Incomplete inline generation");
	// Preserve the existing ID-inclusive authority order independently of the
	// database collation. Sort references only. No second projected inventory.
	const ordered = await sortJellyfinDisplayRows(
		rows,
		(a, b) => a.id.localeCompare(b.id),
		checkpoint,
	);
	const authority = mutation ? createEvidenceFingerprintArrayAccumulator() : null;
	let previous: string | undefined;
	for (const row of ordered) {
		if (previous !== undefined && previous.localeCompare(row.id) >= 0)
			throw new Error("Ambiguous inline identity");
		previous = row.id;
		authority?.append(row);
		const pause = checkpoint();
		if (pause) await pause;
	}
	return {
		rows: ordered,
		contentFingerprint: content.digest(),
		rowFingerprint: authority?.digest(),
	};
}

/** Preserve access to the owned query on narrowed transaction readers. */
export function inlineEpisodeReaderFor(tx: object) {
	const url = process.env.DATABASE_URL;
	if (
		!canUsePostgresPublication(tx, url, url) ||
		!("$queryRaw" in tx) ||
		typeof tx.$queryRaw !== "function"
	)
		return undefined;
	return (instanceId: string, userId: string, expected: number, mutation: boolean) =>
		readCompleteInlineEpisodes(
			tx as Pick<Prisma.TransactionClient, "$queryRaw">,
			instanceId,
			userId,
			expected,
			mutation,
		);
}
