import { evidenceFingerprint } from "../evidence-fingerprint.js";
import {
	type JellyfinNativeWatchRow,
	type JellyfinNativeWatchScopeReceipt,
	Prisma,
} from "../prisma.js";
import {
	createJellyfinDisplayCheckpoint,
	sortJellyfinDisplayRows,
} from "./jellyfin-display-work.js";
import type { JellyfinEpisodeCatalogProvenance } from "./jellyfin-episode-catalog-provenance.js";
import {
	deriveJellyfinMappedSeriesProgress,
	type JellyfinSeriesProgressCoordinate,
} from "./jellyfin-mapped-series-progress.js";
import {
	fingerprintNativeWatchScope,
	type NativeWatchCandidate,
} from "./jellyfin-native-watch-projection.js";

/**
 * V1 saved only coordinates and flags. For a multi-library negative we need
 * the original IDs, including evidence from *other* viewers. An incomplete
 * projection may have dropped a conflicting play. Never use that absence as
 * proof. Read at most one bounded set of scopes and rows per generation, in
 * the same owned snapshot as the display receipts.
 */
export async function readLegacyMappedEvidence(
	tx: Prisma.TransactionClient,
	input: {
		instance: { id: string; connectionGeneration: number; identityGeneration: number };
		userId: string;
		runId: string;
		observedAt: Date;
		expectedScopeCount: number | null;
		catalog: JellyfinEpisodeCatalogProvenance;
		receipts: readonly { showTmdbId: number; payload: string }[];
		budget: { rows: number; started: boolean };
	},
) {
	// Skip the compatibility read for current receipts. This is a query hint
	// only. A decoded V1 negative still needs evidence below.
	const requested = new Set(
		input.receipts
			.filter(({ payload }) => payload.startsWith("[1,") && payload.includes(",0]"))
			.map((r) => r.showTmdbId),
	);
	const { instance, catalog, expectedScopeCount } = input;
	if (!requested.size || !expectedScopeCount || expectedScopeCount !== catalog.scopes.length)
		return null;
	if (expectedScopeCount === 1) return { kind: "single-library" } as const;
	const scope = Prisma.sql`"instanceId"=${instance.id} AND "runId"=${input.runId}
		AND EXISTS (SELECT 1 FROM "ServiceInstance" s WHERE s."id"=${instance.id}
			AND s."userId"=${input.userId} AND s."enabled"=true)`;
	const current = (
		row: Pick<JellyfinNativeWatchRow, "observedAt" | "identityGeneration" | "connectionGeneration">,
	) =>
		row.observedAt.getTime() === input.observedAt.getTime() &&
		row.identityGeneration === instance.identityGeneration &&
		row.connectionGeneration === instance.connectionGeneration;
	input.budget.started = true;
	const receipts = await tx.$queryRaw<
		Pick<
			JellyfinNativeWatchScopeReceipt,
			| "userKeyDigest"
			| "libraryId"
			| "exact"
			| "expectedRawCount"
			| "observedRawCount"
			| "contentFingerprint"
			| "observedAt"
			| "identityGeneration"
			| "connectionGeneration"
		>[]
	>(Prisma.sql`
		WITH page AS (
			SELECT "userKeyDigest","libraryId","exact","expectedRawCount","observedRawCount",
				"contentFingerprint","observedAt","identityGeneration","connectionGeneration"
			FROM "jellyfin_native_watch_scope_receipts" WHERE ${scope}
			LIMIT ${expectedScopeCount + 1}
		)
		SELECT * FROM page WHERE (SELECT SUM(OCTET_LENGTH("userKeyDigest")+
			OCTET_LENGTH("libraryId")+OCTET_LENGTH("contentFingerprint")) FROM page) <= ${4 * 1024 * 1024}
	`);
	if (!receipts.every(current)) return null;
	if (receipts.length !== expectedScopeCount) return null;
	const expected = new Set(
		catalog.scopes.map(({ userId, libraryId }) =>
			scopeKey(evidenceFingerprint(["jellyfin-user", userId]), libraryId),
		),
	);
	if (!receipts.every((r) => expected.delete(scopeKey(r.userKeyDigest, r.libraryId)))) return null;
	if (receipts.every((r) => r.libraryId === receipts[0]!.libraryId))
		return { kind: "single-library" } as const;
	let count = 0;
	for (const r of receipts) {
		if (
			r.exact !== true ||
			!Number.isSafeInteger(r.observedRawCount) ||
			r.observedRawCount !== r.expectedRawCount ||
			r.observedRawCount < 0
		)
			return null;
		count += r.observedRawCount;
		if (count > input.budget.rows) return null;
	}
	// Reserve from the shared current/previous budget before fetching. Use
	// the native unique index, bound variable-width text inside the DB and
	// require the exact last page (including a probe for surplus rows).
	input.budget.rows -= count;
	const rows: NativeWatchCandidate[] = [];
	const pageSize = 2048;
	const checkpoint = createJellyfinDisplayCheckpoint();
	while (rows.length < count) {
		const last = rows.at(-1);
		const seek: Prisma.Sql = last
			? Prisma.sql`AND ("userKeyDigest","libraryId","jellyfinId") > (${last.userKeyDigest},${last.libraryId},${last.jellyfinId})`
			: Prisma.empty;
		const remaining = count - rows.length;
		const page = await tx.$queryRaw<
			(NativeWatchCandidate &
				Pick<
					JellyfinNativeWatchRow,
					"observedAt" | "identityGeneration" | "connectionGeneration"
				>)[]
		>(Prisma.sql`
			WITH page AS (
				SELECT "userKeyDigest","libraryId","jellyfinId","seriesId","seasonNumber","episodeNumber",
					"played","playCount","lastPlayedAt","observedAt","identityGeneration","connectionGeneration"
				FROM "jellyfin_native_watch_rows" WHERE ${scope} ${seek}
				ORDER BY "userKeyDigest","libraryId","jellyfinId"
				LIMIT ${remaining <= pageSize ? remaining + 1 : pageSize}
			)
			SELECT * FROM page WHERE (SELECT SUM(OCTET_LENGTH("userKeyDigest")+OCTET_LENGTH("libraryId")
				+ OCTET_LENGTH("jellyfinId")+OCTET_LENGTH("seriesId")) FROM page) <= ${1024 * 1024}
			ORDER BY "userKeyDigest","libraryId","jellyfinId"
		`);
		if (page.length !== Math.min(remaining, pageSize) || !page.every(current)) return null;
		rows.push(...page);
		const pause = checkpoint();
		if (pause) await pause;
	}
	return {
		kind: "multi-library" as const,
		receipts,
		rows,
		bindings: catalog.bindings.filter((b) => requested.has(b.tmdbId)),
	};
}

function scopeKey(user: string, library: string) {
	return JSON.stringify([user, library]);
}

type LegacyEvidence = Awaited<ReturnType<typeof readLegacyMappedEvidence>>;

export async function verifyLegacyMappedEvidence(evidence: LegacyEvidence) {
	if (!evidence || evidence.kind === "single-library") return evidence?.kind ?? null;
	// Sorting, fingerprints and re-derivation happen after releasing the snapshot.
	const checkpoint = createJellyfinDisplayCheckpoint();
	const groups = new Map<string, NativeWatchCandidate[]>();
	for (const row of evidence.rows) {
		if (
			typeof row.played !== "boolean" ||
			(row.lastPlayedAt !== null &&
				(!(row.lastPlayedAt instanceof Date) || !Number.isFinite(row.lastPlayedAt.getTime())))
		)
			return null;
		const key = scopeKey(row.userKeyDigest, row.libraryId);
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
		const pause = checkpoint();
		if (pause) await pause;
	}
	const scopes = [];
	for (const receipt of evidence.receipts) {
		const { userKeyDigest, libraryId } = receipt;
		const key = scopeKey(userKeyDigest, libraryId);
		const group = groups.get(key) ?? [];
		groups.delete(key);
		if (group.length !== receipt.observedRawCount) return null;
		const rows = await sortJellyfinDisplayRows(
			group,
			(a, b) => (a.jellyfinId < b.jellyfinId ? -1 : a.jellyfinId > b.jellyfinId ? 1 : 0),
			checkpoint,
		);
		if ((await fingerprintNativeWatchScope(rows, checkpoint)) !== receipt.contentFingerprint)
			return null;
		// Exact scopes retained one agreeing native observation per item for both passes.
		scopes.push({ userKeyDigest, libraryId, complete: true, collect: rows, verify: rows });
	}
	if (groups.size) return null;
	return deriveJellyfinMappedSeriesProgress({ bindings: evidence.bindings, scopes });
}

export function supportsMappedReceipt(
	proof: Awaited<ReturnType<typeof verifyLegacyMappedEvidence>>,
	showTmdbId: number,
	receipt: { version: 1 | 2; coordinates: readonly JellyfinSeriesProgressCoordinate[] },
) {
	if (
		receipt.version === 2 ||
		proof === "single-library" ||
		receipt.coordinates.every((row) => row.watched)
	)
		return true;
	const expected = proof?.get(showTmdbId);
	return (
		expected?.length === receipt.coordinates.length &&
		expected.every((row, i) => {
			const saved = receipt.coordinates[i]!;
			return (
				row.seasonNumber === saved.seasonNumber &&
				row.episodeNumber === saved.episodeNumber &&
				row.watched === saved.watched
			);
		})
	);
}
