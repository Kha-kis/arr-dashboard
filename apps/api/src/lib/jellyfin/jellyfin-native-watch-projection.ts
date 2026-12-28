import { createEvidenceFingerprintArrayAccumulator } from "../evidence-fingerprint.js";
import { sortJellyfinDisplayRows } from "./jellyfin-display-work.js";

export type NativeWatchStageRow = {
	userKeyDigest: string;
	libraryId: string;
	jellyfinId: string;
	seriesId: string;
	seasonNumber: number;
	episodeNumber: number;
	played: boolean;
	playCount: number | null;
	lastPlayedAt: Date | null;
};

export type NativeWatchCandidate = NativeWatchStageRow;

export type NativeWatchProjectionDiagnostics = {
	invalidCollectRows: number;
	invalidVerifyRows: number;
	conflictedCoordinates: number;
	duplicateCollectCoordinates: number;
	missingVerifyCoordinates: number;
	duplicateVerifyCoordinates: number;
	changedObservationCoordinates: number;
	verifyOnlyCoordinates: number;
};

export type NativeWatchScopedProjectionDiagnostics = {
	userKeyDigest: string;
	libraryId: string;
	diagnostics: NativeWatchProjectionDiagnostics;
	verifyOnlyConflictedCoordinates: number;
};

export function emptyNativeWatchProjectionDiagnostics(): NativeWatchProjectionDiagnostics {
	return {
		invalidCollectRows: 0,
		invalidVerifyRows: 0,
		conflictedCoordinates: 0,
		duplicateCollectCoordinates: 0,
		missingVerifyCoordinates: 0,
		duplicateVerifyCoordinates: 0,
		changedObservationCoordinates: 0,
		verifyOnlyCoordinates: 0,
	};
}

function validNativeWatchRow(row: NativeWatchStageRow): boolean {
	return (
		[row.userKeyDigest, row.libraryId, row.jellyfinId, row.seriesId].every(
			(value) => value.trim() !== "" && !value.includes("\0"),
		) &&
		Number.isSafeInteger(row.seasonNumber) &&
		row.seasonNumber >= 0 &&
		Number.isSafeInteger(row.episodeNumber) &&
		row.episodeNumber >= 0 &&
		typeof row.played === "boolean" &&
		(row.playCount === null || (Number.isSafeInteger(row.playCount) && row.playCount >= 0)) &&
		(row.lastPlayedAt === null ||
			(row.lastPlayedAt instanceof Date && Number.isFinite(row.lastPlayedAt.getTime())))
	);
}

function coordinateKey(row: NativeWatchStageRow): string {
	return `${row.userKeyDigest}\0${row.libraryId}\0${row.jellyfinId}`;
}

function nativeIdentityKey(row: NativeWatchStageRow): string {
	return `${row.seriesId}\0${row.seasonNumber}\0${row.episodeNumber}`;
}

function sameObservation(left: NativeWatchStageRow, right: NativeWatchStageRow): boolean {
	return (
		nativeIdentityKey(left) === nativeIdentityKey(right) &&
		left.played === right.played &&
		left.playCount === right.playCount &&
		left.lastPlayedAt?.getTime() === right.lastPlayedAt?.getTime()
	);
}

type Checkpoint = () => Promise<void> | undefined;

// Both schedules use one global conflict set. A late invalid row in another
// scope must be seen before any candidate is admitted.
function createProjection() {
	const diagnostics = emptyNativeWatchProjectionDiagnostics();
	const scopes = new Map<string, NativeWatchScopedProjectionDiagnostics>();
	const scopeFor = (row: NativeWatchStageRow) => {
		const key = JSON.stringify([row.userKeyDigest, row.libraryId]);
		let scope = scopes.get(key);
		if (!scope) {
			scope = {
				userKeyDigest: row.userKeyDigest,
				libraryId: row.libraryId,
				diagnostics: emptyNativeWatchProjectionDiagnostics(),
				verifyOnlyConflictedCoordinates: 0,
			};
			scopes.set(key, scope);
		}
		return scope;
	};
	const increment = (row: NativeWatchStageRow, field: keyof NativeWatchProjectionDiagnostics) => {
		diagnostics[field]++;
		scopeFor(row).diagnostics[field]++;
	};
	const sourceIdentityById = new Map<string, string>();
	const conflictedIds = new Set<string>();
	const bucket = (pass: "collect" | "verify") => {
		// Keep the first row for identity diagnostics, but never retain a separate
		// array per coordinate. Any second row makes that coordinate ambiguous.
		const byKey = new Map<string, NativeWatchStageRow>();
		const duplicates = new Set<string>();
		const observe = (row: NativeWatchStageRow) => {
			scopeFor(row);
			if (!validNativeWatchRow(row)) {
				increment(row, pass === "collect" ? "invalidCollectRows" : "invalidVerifyRows");
				conflictedIds.add(row.jellyfinId);
				return;
			}
			const identity = nativeIdentityKey(row);
			const prior = sourceIdentityById.get(row.jellyfinId);
			if (prior !== undefined && prior !== identity) conflictedIds.add(row.jellyfinId);
			sourceIdentityById.set(row.jellyfinId, identity);
			const key = coordinateKey(row);
			if (byKey.has(key)) duplicates.add(key);
			else byKey.set(key, row);
		};
		return { byKey, duplicates, observe };
	};
	const collected = bucket("collect");
	const verified = bucket("verify");
	const candidates: NativeWatchCandidate[] = [];
	const match = (key: string, row: NativeWatchStageRow) => {
		const verifyRow = verified.byKey.get(key);
		if (conflictedIds.has(row.jellyfinId)) increment(row, "conflictedCoordinates");
		else if (collected.duplicates.has(key)) increment(row, "duplicateCollectCoordinates");
		else if (!verifyRow) increment(row, "missingVerifyCoordinates");
		else if (verified.duplicates.has(key)) increment(row, "duplicateVerifyCoordinates");
		else if (!sameObservation(row, verifyRow)) increment(row, "changedObservationCoordinates");
		else candidates.push(row);
	};
	const checkVerifyOnly = (key: string, row: NativeWatchStageRow) => {
		if (collected.byKey.has(key)) return;
		increment(row, "verifyOnlyCoordinates");
		if (conflictedIds.has(row.jellyfinId)) scopeFor(row).verifyOnlyConflictedCoordinates++;
	};
	const report = (
		reportDiagnostics?: (diagnostics: NativeWatchProjectionDiagnostics) => void,
		reportScopeDiagnostics?: (scopes: readonly NativeWatchScopedProjectionDiagnostics[]) => void,
	) => {
		try {
			reportDiagnostics?.(diagnostics);
		} catch {
			// Numeric-only diagnostics cannot interrupt an otherwise valid projection.
		}
		try {
			reportScopeDiagnostics?.([...scopes.values()]);
		} catch {
			// Scope diagnostics are independent of aggregate reporting and candidates.
		}
	};
	return { collected, verified, match, checkVerifyOnly, report, candidates };
}

function compareCandidates(left: NativeWatchCandidate, right: NativeWatchCandidate) {
	const a = coordinateKey(left);
	const b = coordinateKey(right);
	return a < b ? -1 : a > b ? 1 : 0;
}

export function deriveNativeWatchCandidates(
	collect: readonly NativeWatchStageRow[],
	verify: readonly NativeWatchStageRow[],
	reportDiagnostics?: (diagnostics: NativeWatchProjectionDiagnostics) => void,
	reportScopeDiagnostics?: (scopes: readonly NativeWatchScopedProjectionDiagnostics[]) => void,
): NativeWatchCandidate[] {
	const projection = createProjection();
	for (const row of collect) projection.collected.observe(row);
	for (const row of verify) projection.verified.observe(row);
	for (const [key, row] of projection.collected.byKey) projection.match(key, row);
	for (const [key, row] of projection.verified.byKey) projection.checkVerifyOnly(key, row);
	projection.report(reportDiagnostics, reportScopeDiagnostics);
	return projection.candidates.sort(compareCandidates);
}

export async function deriveNativeWatchCandidatesCooperatively(
	collect: readonly NativeWatchStageRow[],
	verify: readonly NativeWatchStageRow[],
	checkpoint: Checkpoint,
	reportDiagnostics?: (diagnostics: NativeWatchProjectionDiagnostics) => void,
	reportScopeDiagnostics?: (scopes: readonly NativeWatchScopedProjectionDiagnostics[]) => void,
): Promise<NativeWatchCandidate[]> {
	const projection = createProjection();
	for (const row of collect) {
		projection.collected.observe(row);
		const pause = checkpoint();
		if (pause) await pause;
	}
	for (const row of verify) {
		projection.verified.observe(row);
		const pause = checkpoint();
		if (pause) await pause;
	}
	// Matching only removes keys from the insertion sequence. Verify the
	// complete sequence before skipping a sort, regardless of DB collation.
	let ordered = true;
	let previous: string | undefined;
	for (const [key, row] of projection.collected.byKey) {
		if (previous !== undefined && previous > key) ordered = false;
		previous = key;
		projection.match(key, row);
		const pause = checkpoint();
		if (pause) await pause;
	}
	for (const [key, row] of projection.verified.byKey) {
		projection.checkVerifyOnly(key, row);
		const pause = checkpoint();
		if (pause) await pause;
	}
	const candidates = ordered
		? projection.candidates
		: await sortJellyfinDisplayRows(projection.candidates, compareCandidates, checkpoint);
	projection.report(reportDiagnostics, reportScopeDiagnostics);
	return candidates;
}

/** The receipt is the ordered JSON array of primitive tuples. */
export async function fingerprintNativeWatchScope(
	rows: readonly NativeWatchCandidate[],
	checkpoint: Checkpoint,
) {
	const hash = createEvidenceFingerprintArrayAccumulator();
	for (const row of rows) {
		hash.append([
			row.jellyfinId,
			row.seriesId,
			row.seasonNumber,
			row.episodeNumber,
			row.played,
			row.playCount,
			row.lastPlayedAt?.toISOString() ?? null,
		]);
		const pause = checkpoint();
		if (pause) await pause;
	}
	return hash.digest();
}
