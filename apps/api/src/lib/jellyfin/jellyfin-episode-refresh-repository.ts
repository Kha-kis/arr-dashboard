import { createHash, randomUUID } from "node:crypto";
import {
	withIsolatedRuntimePrismaReadTransaction,
	withIsolatedRuntimePrismaTransaction,
} from "../backup/restore-runtime-client.js";
import {
	type JellyfinEpisodeObservationExclusion,
	type JellyfinEpisodeObservationStage,
	Prisma,
	type PrismaClient,
	type ProviderObservationUnit,
} from "../prisma.js";
import { readOutstandingObservationFailure } from "../provider-observation/observation-run-repository.js";
import type {
	ObservationRunUnitSeed,
	ObservationUnitClaim,
} from "../provider-observation/observation-run-types.js";
import {
	buildObservationActiveSlotKey,
	buildObservationAuthorityKey,
} from "../provider-observation/observation-run-types.js";
import type { ProviderCacheRefreshAttempt } from "../services/provider-cache-status.js";
import {
	type ProviderPublicationAuthority,
	withCurrentProviderPublicationAuthority,
} from "../services/provider-identity-guard.js";
import { withSqliteTransactionWriteIntent } from "../sqlite-transaction-intent.js";
import { JELLYFIN_CACHE_PUBLICATION_CHUNK_SIZE } from "./jellyfin-cache-refresher.js";
import type { JellyfinEpisodeCollectedPage } from "./jellyfin-client.js";
import { sortJellyfinDisplayRows } from "./jellyfin-display-work.js";
import {
	buildJellyfinEpisodeCatalogProvenance,
	decodeJellyfinEpisodeCatalogProvenance,
	isJellyfinEpisodeCatalogCompatible,
	JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX,
	type JellyfinEpisodeCatalogProvenance,
	jellyfinEpisodeCatalogGenerationKey,
	jellyfinEpisodeCatalogScopesFromReceipt,
} from "./jellyfin-episode-catalog-provenance.js";
import type { JellyfinEpisodeEvidenceConflict } from "./jellyfin-episode-finalizer-worker-transport.js";
import {
	fitsInlineEpisodeReadBudget,
	inlineEpisodeReaderFor,
} from "./jellyfin-episode-inline-evidence.js";
import {
	fingerprintJellyfinEpisodeParentDependency,
	JELLYFIN_EPISODE_PARENT_KEY_PREFIX,
	jellyfinEpisodeParentGenerationKey,
} from "./jellyfin-episode-parent-dependency.js";
import {
	hasPlausibleJellyfinEpisodePageCount,
	JELLYFIN_EPISODE_MAX_SCOPE_ROWS,
	JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
	type JellyfinEpisodePageSize,
	jellyfinEpisodePageSizeFromPayload,
} from "./jellyfin-episode-refresh-policy.js";
import {
	decodeJellyfinEpisodeReplayState,
	type JellyfinEpisodeReplayState,
	parseJellyfinEpisodeScope as parseScope,
} from "./jellyfin-episode-replay-state.js";
import { JELLYFIN_EVIDENCE_MAX_ROWS } from "./jellyfin-evidence-repository.js";
import {
	decodeJellyfinEpisodeGenerationMetadata,
	decodeJellyfinLibraryGenerationMetadata,
	encodeJellyfinEpisodeGenerationMetadata,
	fingerprintJellyfinEpisodeRows,
	fingerprintJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryRows,
	hasAuthoritativeJellyfinLibraryReceipt,
	hasJellyfinEpisodeParentReceipt,
	type JellyfinLibraryRowFingerprintInput,
} from "./jellyfin-generation-metadata.js";
import {
	deriveJellyfinMappedSeriesProgress,
	type JellyfinMappedSeriesScope,
	type JellyfinSeriesProgressCoordinate,
	retainCurrentJellyfinMappedSeriesBindings,
} from "./jellyfin-mapped-series-progress.js";
import {
	parseNativeWatchScopeDiagnostics,
	serializeNativeWatchScopeDiagnostics,
} from "./jellyfin-native-watch-diagnostics.js";
import {
	deriveNativeWatchCandidates,
	deriveNativeWatchCandidatesCooperatively,
	emptyNativeWatchProjectionDiagnostics,
	fingerprintNativeWatchScope,
	type NativeWatchProjectionDiagnostics,
	type NativeWatchScopedProjectionDiagnostics,
	type NativeWatchStageRow,
} from "./jellyfin-native-watch-projection.js";
import {
	type NativeWatchPublicationInput,
	type NativeWatchScopeReceipt,
	publishNativeWatchGeneration,
	publishPreparedNativeWatchGeneration,
} from "./jellyfin-native-watch-repository.js";
import {
	canUsePostgresPublication,
	createPostgresPublicationCheckpoint,
	fingerprintOrderedPostgresEpisodes,
	hasPostgresPassEquality,
	writePostgresEpisodes,
} from "./jellyfin-publication-postgres.js";

export interface JellyfinEpisodeScope {
	userId: string;
	userName: string;
	libraryId: string;
}

export interface JellyfinEpisodeParentProvenance {
	parentLibraryGenerationId: string;
	parentLibraryMetadataFingerprint: string;
	parentLibraryDependencyFingerprint?: string;
}

export interface JellyfinEpisodePlanProvenance extends JellyfinEpisodeParentProvenance {
	catalogProvenance?: JellyfinEpisodeCatalogProvenance;
}

export {
	hasPlausibleJellyfinEpisodePageCount,
	JELLYFIN_EPISODE_NEW_RUN_PAGE_SIZE,
	type JellyfinEpisodePageSize,
	jellyfinEpisodePageSizeFromPayload,
} from "./jellyfin-episode-refresh-policy.js";
export const MAX_JELLYFIN_FINALIZER_STAGE_ROWS = 600_000;
const JELLYFIN_FINALIZER_STAGE_READ_PAGE_SIZE = 1_000;
const JELLYFIN_EPISODE_STAGE_INSERT_ROWS = 500;
const JELLYFIN_EPISODE_REPLAY_RUN_BUDGET_MS = 30 * 60_000;
const JELLYFIN_EPISODE_REPLAY_LEASE_MS = 2 * 60_000;
const JELLYFIN_EPISODE_REPLAY_PASSES = ["collect-replay", "verify-replay"];
export type JellyfinEpisodeFinalizerGuardReason =
	| "input-binding"
	| "service-identity"
	| "run-authority"
	| "run-completeness"
	| "replay-state"
	| "catalog-authority"
	| "scope-plan"
	| "page-coverage"
	| "parent-snapshot"
	| "stage-capacity"
	| "staged-evidence"
	| "source-identity-conflict"
	| "scope-user-binding"
	| "attempt-binding"
	| "parent-publication"
	| "parent-age"
	| "prepared-generation"
	| "preparation-lease"
	| "settlement-authority"
	| "settlement-run-state";

function reportFinalizerGuardRefusal(
	report: ((reason: JellyfinEpisodeFinalizerGuardReason) => void) | undefined,
	reason: JellyfinEpisodeFinalizerGuardReason,
) {
	try {
		report?.(reason);
	} catch {
		// Optional diagnostics must not affect a guarded publication decision.
	}
}

const STAGE_INSERT_DRIVER_CODES = new Map([
	["DatabaseNotReachable", "P1001"],
	["SocketTimeout", "P1008"],
	["ConnectionClosed", "P1017"],
	["UniqueConstraintViolation", "P2002"],
	["TransactionWriteConflict", "P2034"],
]);

// Uses the existing run-scoped staging sidecar and its cleanup lifecycle.
function parseRepeatedEpisode(reason: string) {
	const match = /^repeated-episode:([1-9][0-9]*):(agrees|conflicts)$/.exec(reason);
	if (!match) return null;
	const count = Number(match[1]);
	return Number.isSafeInteger(count) && count <= JELLYFIN_EPISODE_MAX_SCOPE_ROWS
		? { count, conflicts: match[2] === "conflicts" }
		: null;
}

export type JellyfinEpisodePageRejectionReason =
	| "invalid-scope-or-phase"
	| "total-count-decreased"
	| "invalid-page-envelope-or-row"
	| "uncounted-empty-before-bound"
	| "run-unavailable"
	| "catalog-authority-mismatch"
	| "instance-authority-mismatch"
	| "attempt-authority-unavailable"
	| "claim-mismatch"
	| "cursor-accounting-mismatch"
	| "source-coordinate-conflict";

export type JellyfinEpisodePageRejectionReporter = (
	reason: JellyfinEpisodePageRejectionReason,
) => void;

function validParentProvenance(value: unknown): value is JellyfinEpisodeParentProvenance {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<JellyfinEpisodeParentProvenance>;
	return (
		typeof candidate.parentLibraryGenerationId === "string" &&
		candidate.parentLibraryGenerationId.trim() !== "" &&
		candidate.parentLibraryGenerationId.length <= 256 &&
		typeof candidate.parentLibraryMetadataFingerprint === "string" &&
		/^[a-f0-9]{64}$/.test(candidate.parentLibraryMetadataFingerprint) &&
		(candidate.parentLibraryDependencyFingerprint === undefined ||
			(typeof candidate.parentLibraryDependencyFingerprint === "string" &&
				/^[a-f0-9]{64}$/.test(candidate.parentLibraryDependencyFingerprint)))
	);
}

function parseParentProvenance(payload: string | null): JellyfinEpisodeParentProvenance | null {
	try {
		const value: unknown = payload === null ? null : JSON.parse(payload);
		return validParentProvenance(value)
			? {
					parentLibraryGenerationId: value.parentLibraryGenerationId,
					parentLibraryMetadataFingerprint: value.parentLibraryMetadataFingerprint,
					...(value.parentLibraryDependencyFingerprint
						? { parentLibraryDependencyFingerprint: value.parentLibraryDependencyFingerprint }
						: {}),
				}
			: null;
	} catch {
		return null;
	}
}

export const JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function finalizationUnitFingerprint(units: readonly ProviderObservationUnit[]): string {
	return digest(
		[...units]
			.sort((left, right) => left.ordinal - right.ordinal)
			.map((unit) => [
				unit.id,
				unit.ordinal,
				unit.scopeKey,
				unit.scopeDigest,
				unit.scopePayload,
				unit.phase,
				unit.expectedTargets,
				unit.expectedRawCount,
				unit.cursor,
				unit.observedRawCount,
				unit.state,
				unit.claimToken,
				unit.jellyfinReplayState,
			]),
	);
}

function settledJellyfinReplaySelection(units: readonly ProviderObservationUnit[]) {
	const selected = new Map<
		string,
		{ partnerId: string; count: number; pages: number; completedMs: number }
	>();
	for (const verify of units) {
		if (verify.jellyfinReplayState == null) continue;
		const replay = decodeJellyfinEpisodeReplayState(verify.jellyfinReplayState);
		if (
			verify.phase !== "verify" ||
			!replay ||
			(replay.state !== "original" && replay.state !== "selected")
		)
			return null;
		const collect = units.find((candidate) => candidate.id === replay.collectUnitId);
		if (collect?.phase !== "collect") return null;
		const originalScope = parseScope(collect.scopePayload);
		const verifiedScope = parseScope(verify.scopePayload);
		if (
			!originalScope ||
			!verifiedScope ||
			originalScope.userId !== verifiedScope.userId ||
			originalScope.libraryId !== verifiedScope.libraryId
		)
			return null;
		if (replay.state === "original") continue;
		const pageSize = jellyfinEpisodePageSizeFromPayload(verify.scopePayload);
		if (
			pageSize === null ||
			jellyfinEpisodePageSizeFromPayload(collect.scopePayload) !== pageSize ||
			!hasPlausibleJellyfinEpisodePageCount(replay.rawCount, replay.collectPages, pageSize) ||
			!hasPlausibleJellyfinEpisodePageCount(replay.rawCount, replay.verifyPages, pageSize) ||
			selected.has(collect.id)
		)
			return null;
		selected.set(collect.id, {
			partnerId: verify.id,
			count: replay.rawCount,
			pages: replay.collectPages,
			completedMs: replay.completedMs,
		});
		selected.set(verify.id, {
			partnerId: collect.id,
			count: replay.rawCount,
			pages: replay.verifyPages,
			completedMs: replay.completedMs,
		});
	}
	return selected;
}

function canonicalScopes(scopes: readonly JellyfinEpisodeScope[]) {
	const normalized = scopes.map((scope) => {
		if (
			typeof scope.userId !== "string" ||
			scope.userId.trim() === "" ||
			typeof scope.libraryId !== "string" ||
			scope.libraryId.trim() === ""
		) {
			throw new Error("Jellyfin episode scope is invalid");
		}
		return { userId: scope.userId, libraryId: scope.libraryId };
	});
	normalized.sort(
		(left, right) =>
			left.userId.localeCompare(right.userId) || left.libraryId.localeCompare(right.libraryId),
	);
	if (
		new Set(normalized.map((scope) => `${scope.userId}\u0000${scope.libraryId}`)).size !==
		normalized.length
	) {
		throw new Error("Jellyfin episode scope is ambiguous");
	}
	return normalized;
}

export type JellyfinEpisodeFinalizationTiming = {
	authorityMs: number;
	stageLoadMs: number;
	computeMs: number;
	episodeWriteMs: number;
	nativeProjectionMs: number;
	nativeWatchWriteMs: number;
	totalMs: number;
	stageRows: number;
	nativeCandidates: number;
	nativeWatchDiagnostics?: NativeWatchProjectionDiagnostics;
};

/** Captured before the first replacement write, even if the commit reply is lost. */
export type InlineEpisodeProposal = {
	identityFingerprint: string;
	successAt: number;
	receiptFingerprint: string;
	generationId: string;
	metadata: string;
	watchCount: number;
	scopeCount: number;
};

function inlineReceiptFingerprint(receipts: NativeWatchPublicationInput["receipts"]) {
	return digest(
		receipts
			.map((row) =>
				JSON.stringify([
					row.userKeyDigest,
					row.libraryId,
					row.expectedRawCount,
					row.observedRawCount,
					row.exact,
					row.contentFingerprint,
				]),
			)
			.sort(),
	);
}

export interface FinalizeJellyfinEpisodeRunInput {
	/** Supplied only by the application on the guarded inline path. */
	databaseUrl?: string;
	checkCancellation?: () => void;
	onInlineProposal?: (proposal: InlineEpisodeProposal) => void;
	/** Discovery releases the claim lock. Reprove a delayed wake before any publication or invalidation. */
	canResumePublication?: (tx: Prisma.TransactionClient) => Promise<boolean>;
	prisma: PrismaClient;
	/** Existing provider-authority transaction; omitted for direct repository callers. */
	transaction?: Prisma.TransactionClient;
	/** Ordinary refresh entry points can defer publication for one bounded replay. */
	allowScopeReplay?: true;
	userId: string;
	instance: { id: string };
	runId: string;
	scopes?: readonly JellyfinEpisodeScope[];
	attempt?: ProviderCacheRefreshAttempt;
	now?: Date;
	/** Numeric diagnostics only; a reporting failure cannot alter publication. */
	recordTiming?: (timing: JellyfinEpisodeFinalizationTiming, rawTotalMs: number) => void;
	/** Test-only fault injection; production callers never provide these hooks. */
	testHooks?: {
		beforePublish?: (tx: Prisma.TransactionClient) => void | Promise<void>;
		afterPublish?: (tx: Prisma.TransactionClient) => void | Promise<void>;
		commitClock?: () => Date;
	};
}

type PreparedEpisodeRow = {
	showTmdbId: number;
	seasonNumber: number;
	episodeNumber: number;
	jellyfinId: string;
	title: string;
	watched: boolean;
	watchedByUsers: string;
	lastWatchedAt: Date | null;
};

type PreparedRunAuthority = {
	instanceId: string;
	userId: string;
	runId: string;
	authorityKey: string;
	parentGenerationId: string | null;
	targetDigest: string;
	completedUnits: number;
	completedWork: number;
	totalUnits: number;
	totalWork: number;
	connectionGeneration: number;
	identityGeneration: number;
};

export type PreparedJellyfinEpisodeRun =
	| { kind: "not-published"; guardReason?: JellyfinEpisodeFinalizerGuardReason }
	| { kind: "replay-pending" }
	| {
			kind: "invalid";
			authority: PreparedRunAuthority;
			unitFingerprint: string;
			guardReason: JellyfinEpisodeFinalizerGuardReason;
			evidenceConflict?: JellyfinEpisodeEvidenceConflict;
	  }
	| {
			kind: "replay-rejected";
			authority: PreparedRunAuthority;
			unitFingerprint: string;
			verifyUnitId: string;
	  }
	| {
			kind: "ready";
			replayEligible?: true;
			authority: PreparedRunAuthority;
			observedAt: Date;
			cacheGenerationId: string;
			publishedRows: readonly PreparedEpisodeRow[];
			coveredShowTmdbIds: readonly number[] | null;
			mappedSeriesProgress?: ReadonlyMap<number, readonly JellyfinSeriesProgressCoordinate[]>;
			contentFingerprint: string;
			/** Set only after the invisible generation has passed exact readback. */
			episodePreparationToken?: string;
			generationMetadata: string;
			nativePublication: NativeWatchPublicationInput | null;
			attempt: ProviderCacheRefreshAttempt;
			scopesFingerprint: string;
			unitFingerprint: string;
			priorCacheGenerationId: string | null;
			parentStatus: {
				generationId: string;
				generationMetadata: string | null;
				lastRefreshedAt: Date;
				itemCount: number;
			};
			statusId: string;
	  };

/**
 * Scope payloads contain opaque IDs and, for V2, the original parent provenance.
 * Provenance does not change the structural plan identity: resuming a compatible
 * run retains its saved provenance instead of inheriting newer watch authority.
 * Verify units carry zero work so the generic coordinator retains the scope count.
 */
export function buildJellyfinEpisodeScopePlan(
	scopes: readonly JellyfinEpisodeScope[],
	parentProvenance?: JellyfinEpisodePlanProvenance,
	pageSize: JellyfinEpisodePageSize = 1_000,
): {
	targetDigest: string;
	targetCount: number;
	units: readonly ObservationRunUnitSeed[];
} {
	if (parentProvenance !== undefined && !validParentProvenance(parentProvenance)) {
		throw new Error("Jellyfin episode parent provenance is invalid");
	}
	if (pageSize !== 1_000 && pageSize !== 2_000) {
		throw new Error("Jellyfin episode page size is invalid");
	}
	const pageSizePayload = pageSize === 2_000 ? { pageSize } : {};
	const provenance =
		parentProvenance === undefined
			? {}
			: {
					parentLibraryGenerationId: parentProvenance.parentLibraryGenerationId,
					parentLibraryMetadataFingerprint: parentProvenance.parentLibraryMetadataFingerprint,
					...(parentProvenance.parentLibraryDependencyFingerprint
						? {
								parentLibraryDependencyFingerprint:
									parentProvenance.parentLibraryDependencyFingerprint,
							}
						: {}),
				};
	const catalog = parentProvenance?.catalogProvenance;
	const catalogGenerationKey = catalog ? jellyfinEpisodeCatalogGenerationKey(catalog) : null;
	if (catalog && !catalogGenerationKey) throw new Error("Jellyfin episode catalog is invalid");
	const catalogReference = catalogGenerationKey ? { catalogGenerationKey } : {};
	const canonical = canonicalScopes(scopes);
	const collect = canonical.map(
		(scope, ordinal): ObservationRunUnitSeed => ({
			ordinal,
			scopeKey: `collect:${scope.userId}:${scope.libraryId}`,
			scopeDigest: digest(["jellyfin-episode", "collect", scope.userId, scope.libraryId]),
			scopePayload: JSON.stringify({
				...scope,
				...provenance,
				...pageSizePayload,
				...(catalog ? (ordinal === 0 ? { catalogProvenance: catalog } : catalogReference) : {}),
			}),
			phase: "collect",
			expectedTargets: 1,
		}),
	);
	const verify = canonical.map(
		(scope, index): ObservationRunUnitSeed => ({
			ordinal: canonical.length + index,
			scopeKey: `verify:${scope.userId}:${scope.libraryId}`,
			scopeDigest: digest(["jellyfin-episode", "verify", scope.userId, scope.libraryId]),
			scopePayload: JSON.stringify({
				...scope,
				...provenance,
				...pageSizePayload,
				...catalogReference,
			}),
			phase: "verify",
			expectedTargets: 0,
		}),
	);
	return {
		targetDigest: digest(canonical),
		targetCount: canonical.length,
		units: [...collect, ...verify],
	};
}

type JellyfinEpisodeSavedPlanRun = {
	provider: string;
	cacheType: string;
	instanceId: string;
	parentGenerationId: string | null;
	authorityKey: string;
	totalUnits: number;
	targetDigest: string;
	targetCount: number;
	connectionGeneration: number;
	identityGeneration: number;
	state: string;
	activeSlotKey: string | null;
};

type JellyfinEpisodeSavedPlanUnit = {
	ordinal: number;
	scopeKey: string;
	scopeDigest: string;
	scopePayload: string | null;
	phase: string;
	expectedTargets: number;
	state: string;
};

/**
 * Reconstructs only a bounded, structurally exact V2 plan from durable rows.
 * The returned names are deliberately empty: names are display data and must
 * be rediscovered inside the final guarded publication phase.
 */
export function validateJellyfinEpisodeSavedV2Plan(input: {
	run: JellyfinEpisodeSavedPlanRun;
	units: readonly JellyfinEpisodeSavedPlanUnit[];
	instanceId: string;
	parentGenerationId: string;
	connectionGeneration: number;
	identityGeneration: number;
}): {
	plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
	scopes: JellyfinEpisodeScope[];
} | null {
	return validateJellyfinEpisodeSavedPlan(input, 2);
}

export function validateJellyfinEpisodeSavedV3Plan(input: {
	run: JellyfinEpisodeSavedPlanRun;
	units: readonly JellyfinEpisodeSavedPlanUnit[];
	instanceId: string;
	parentGenerationId: string;
	connectionGeneration: number;
	identityGeneration: number;
}): {
	plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
	scopes: JellyfinEpisodeScope[];
} | null {
	return validateJellyfinEpisodeSavedPlan(input, 3);
}

function validateJellyfinEpisodeSavedPlan(
	input: {
		run: JellyfinEpisodeSavedPlanRun;
		units: readonly JellyfinEpisodeSavedPlanUnit[];
		instanceId: string;
		parentGenerationId: string;
		connectionGeneration: number;
		identityGeneration: number;
	},
	expectedVersion: 2 | 3,
): {
	plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
	scopes: JellyfinEpisodeScope[];
} | null {
	try {
		const { run, units } = input;
		if (
			run.provider !== "jellyfin_episode" ||
			run.cacheType !== "jellyfin_episode" ||
			run.instanceId !== input.instanceId ||
			run.parentGenerationId !== input.parentGenerationId ||
			run.connectionGeneration !== input.connectionGeneration ||
			run.identityGeneration !== input.identityGeneration ||
			!(
				run.state === "running" ||
				(expectedVersion === 3 &&
					run.state === "failed" &&
					units.some((unit) => unit.state === "failed") &&
					!units.some((unit) => unit.state === "running"))
			) ||
			run.activeSlotKey === null ||
			run.targetCount <= 0 ||
			!Number.isSafeInteger(run.targetCount) ||
			typeof run.parentGenerationId !== "string" ||
			!(expectedVersion === 2
				? run.parentGenerationId.startsWith(JELLYFIN_EPISODE_PARENT_KEY_PREFIX)
				: run.parentGenerationId.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX)) ||
			!/^[a-f0-9]{64}$/.test(
				run.parentGenerationId.slice(
					expectedVersion === 2
						? JELLYFIN_EPISODE_PARENT_KEY_PREFIX.length
						: JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX.length,
				),
			) ||
			units.length === 0 ||
			units.length > 20_000 ||
			units.length !== run.totalUnits ||
			units.length !== run.targetCount * 2
		)
			return null;
		const authority = {
			provider: "jellyfin_episode" as const,
			cacheType: "jellyfin_episode" as const,
			instanceId: run.instanceId,
			parentGenerationId: run.parentGenerationId,
			targetDigest: run.targetDigest,
			connectionGeneration: run.connectionGeneration,
			identityGeneration: run.identityGeneration,
		};
		if (
			run.authorityKey !== buildObservationAuthorityKey(authority) ||
			run.activeSlotKey !== buildObservationActiveSlotKey(authority)
		)
			return null;
		const scopesByKey = new Map<string, JellyfinEpisodeScope>();
		const ordinals = new Set<number>();
		const pageSize = jellyfinEpisodePageSizeFromPayload(units[0]?.scopePayload ?? null);
		if (pageSize === null) return null;
		let provenance: JellyfinEpisodeParentProvenance | undefined;
		let catalogProvenance: JellyfinEpisodeCatalogProvenance | undefined;
		for (const unit of units) {
			if (
				!Number.isSafeInteger(unit.ordinal) ||
				unit.ordinal < 0 ||
				unit.ordinal >= units.length ||
				ordinals.has(unit.ordinal) ||
				(unit.phase !== "collect" && unit.phase !== "verify") ||
				unit.expectedTargets !== (unit.phase === "collect" ? 1 : 0) ||
				!["pending", "running", "complete", "failed"].includes(unit.state) ||
				typeof unit.scopePayload !== "string"
			)
				return null;
			ordinals.add(unit.ordinal);
			const payload = JSON.parse(unit.scopePayload);
			if (
				typeof payload !== "object" ||
				payload === null ||
				typeof (payload as { userId?: unknown }).userId !== "string" ||
				typeof (payload as { libraryId?: unknown }).libraryId !== "string"
			)
				return null;
			const scope = {
				userId: (payload as { userId: string }).userId,
				userName: "",
				libraryId: (payload as { libraryId: string }).libraryId,
			};
			if (scope.userId.trim() === "" || scope.libraryId.trim() === "") return null;
			const payloadKeys = Object.keys(payload as object)
				.sort()
				.join("\0");
			const expectedPayloadKeys =
				expectedVersion === 3
					? `${unit.ordinal === 0 ? "catalogProvenance" : "catalogGenerationKey"}\0libraryId\0${pageSize === 2_000 ? "pageSize\0" : ""}parentLibraryDependencyFingerprint\0parentLibraryGenerationId\0parentLibraryMetadataFingerprint\0userId`
					: `libraryId\0${pageSize === 2_000 ? "pageSize\0" : ""}parentLibraryGenerationId\0parentLibraryMetadataFingerprint\0userId`;
			if (
				payloadKeys !== expectedPayloadKeys ||
				jellyfinEpisodePageSizeFromPayload(unit.scopePayload) !== pageSize
			)
				return null;
			const unitProvenance = parseParentProvenance(unit.scopePayload);
			if (!unitProvenance) return null;
			const unitCatalog =
				expectedVersion === 3 && unit.ordinal === 0
					? decodeJellyfinEpisodeCatalogProvenance(
							(payload as Record<string, unknown>).catalogProvenance,
						)
					: null;
			if (expectedVersion === 3) {
				if (unit.ordinal === 0 && !unitCatalog) return null;
				if (
					unit.ordinal !== 0 &&
					(payload as Record<string, unknown>).catalogGenerationKey !== run.parentGenerationId
				)
					return null;
			}
			if (
				expectedVersion === 3 &&
				unitCatalog &&
				jellyfinEpisodeCatalogGenerationKey(unitCatalog) !== run.parentGenerationId
			)
				return null;
			if (
				provenance &&
				(provenance.parentLibraryGenerationId !== unitProvenance.parentLibraryGenerationId ||
					provenance.parentLibraryMetadataFingerprint !==
						unitProvenance.parentLibraryMetadataFingerprint)
			)
				return null;
			provenance = unitProvenance;
			if (unitCatalog) {
				if (catalogProvenance && JSON.stringify(catalogProvenance) !== JSON.stringify(unitCatalog))
					return null;
				catalogProvenance = unitCatalog;
			}
			const scopeKey = JSON.stringify([scope.userId, scope.libraryId]);
			if (unit.phase === "collect") {
				if (scopesByKey.has(scopeKey)) return null;
				scopesByKey.set(scopeKey, scope);
			}
		}
		if (
			!provenance ||
			scopesByKey.size !== run.targetCount ||
			(expectedVersion === 3 && !catalogProvenance)
		)
			return null;
		const scopes = [...scopesByKey.values()];
		const plan = buildJellyfinEpisodeScopePlan(
			scopes,
			{
				...provenance,
				...(catalogProvenance ? { catalogProvenance } : {}),
			},
			pageSize,
		);
		if (plan.targetDigest !== run.targetDigest || plan.units.length !== units.length) return null;
		for (const unit of units) {
			const expected = plan.units[unit.ordinal];
			if (
				!expected ||
				unit.scopeKey !== expected.scopeKey ||
				unit.scopeDigest !== expected.scopeDigest ||
				unit.scopePayload !== (expected.scopePayload ?? null) ||
				unit.phase !== expected.phase ||
				unit.expectedTargets !== expected.expectedTargets
			)
				return null;
		}
		return { plan, scopes };
	} catch {
		return null;
	}
}

function scopeDigest(phase: "collect" | "verify", scope: { userId: string; libraryId: string }) {
	return digest(["jellyfin-episode", phase, scope.userId, scope.libraryId]);
}

function pageRejectionReason(
	page: JellyfinEpisodeCollectedPage,
	cursor: number,
	expected: number | null,
	pageSize: JellyfinEpisodePageSize,
	allowTotalDrift = false,
): JellyfinEpisodePageRejectionReason | null {
	const uncounted = page.totalRecordCount === null;
	if (
		!Number.isSafeInteger(page.startIndex) ||
		page.startIndex !== cursor ||
		(uncounted
			? page.countMode !== "uncounted" ||
				!allowTotalDrift ||
				!Number.isSafeInteger(expected) ||
				expected === null ||
				expected > JELLYFIN_EPISODE_MAX_SCOPE_ROWS ||
				cursor <= 0 ||
				cursor + pageSize >= expected
			: page.countMode !== undefined ||
				!Number.isSafeInteger(page.totalRecordCount) ||
				page.totalRecordCount < 0 ||
				page.totalRecordCount > JELLYFIN_EPISODE_MAX_SCOPE_ROWS ||
				(expected !== null && !allowTotalDrift && page.totalRecordCount !== expected))
	)
		return "invalid-page-envelope-or-row";
	// A saved counted bound is a continuation limit, never a new observation.
	const bound = uncounted ? expected! : page.totalRecordCount!;
	if (page.items.length > pageSize) return "invalid-page-envelope-or-row";
	if (page.items.length === 0 && cursor < bound)
		return uncounted ? "uncounted-empty-before-bound" : "invalid-page-envelope-or-row";
	if (cursor + page.items.length > bound) return "invalid-page-envelope-or-row";
	const ids = new Set<string>();
	for (const item of page.items) {
		if (
			item.type !== "Episode" ||
			typeof item.id !== "string" ||
			!item.id.trim() ||
			ids.has(item.id)
		)
			return "invalid-page-envelope-or-row";
		ids.add(item.id);
		if (item.excludedReason !== undefined) {
			if (!allowTotalDrift || item.excludedReason !== "missing-episode-metadata")
				return "invalid-page-envelope-or-row";
			continue;
		}
		if (
			item.type !== "Episode" ||
			typeof item.id !== "string" ||
			item.id.length === 0 ||
			typeof item.seriesId !== "string" ||
			item.seriesId.length === 0 ||
			!Number.isSafeInteger(item.seasonNumber) ||
			(item.seasonNumber as number) < 0 ||
			!Number.isSafeInteger(item.episodeNumber) ||
			(item.episodeNumber as number) < 0 ||
			(item.playCount !== undefined &&
				item.playCount !== null &&
				(!Number.isSafeInteger(item.playCount) || item.playCount < 0)) ||
			typeof item.played !== "boolean" ||
			(item.lastPlayedDate !== null &&
				(typeof item.lastPlayedDate !== "string" ||
					!Number.isFinite(Date.parse(item.lastPlayedDate))))
		)
			return "invalid-page-envelope-or-row";
	}
	return null;
}

function reportPageRejection(
	onRejected: JellyfinEpisodePageRejectionReporter | undefined,
	reason: JellyfinEpisodePageRejectionReason,
): false {
	try {
		onRejected?.(reason);
	} catch {
		// Diagnostics must never change the durable page result.
	}
	return false;
}

async function insertJellyfinEpisodeStageRows(
	tx: Prisma.TransactionClient,
	rows: Prisma.JellyfinEpisodeObservationStageCreateManyInput[],
): Promise<void> {
	if (!rows.length) return;
	if (rows.length < JELLYFIN_EPISODE_STAGE_INSERT_ROWS) {
		await tx.jellyfinEpisodeObservationStage.createMany({ data: rows });
		return;
	}
	// Keep the whole page atomic. These batches stay below both bind limits.
	for (let start = 0; start < rows.length; start += JELLYFIN_EPISODE_STAGE_INSERT_ROWS) {
		const chunk = rows.slice(start, start + JELLYFIN_EPISODE_STAGE_INSERT_ROWS);
		const values = chunk.map(
			(row) => Prisma.sql`(
				${randomUUID()}, ${row.runId}, ${row.unitId}, ${row.userKeyDigest}, ${row.pass},
				${row.jellyfinId}, ${row.seriesId}, ${row.seasonNumber}, ${row.episodeNumber},
				${row.title}, ${row.played}, ${row.playCount ?? null},
				${row.lastPlayedAt ?? null}, ${row.userName}
			)`,
		);
		let inserted: number;
		try {
			inserted = await tx.$executeRaw(Prisma.sql`
				INSERT INTO "jellyfin_episode_observation_stage" (
					"id", "runId", "unitId", "userKeyDigest", "pass", "jellyfinId", "seriesId",
					"seasonNumber", "episodeNumber", "title", "played", "playCount", "lastPlayedAt", "userName"
				) VALUES ${Prisma.join(values)}
			`);
		} catch (error) {
			if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2010")
				throw error;
			// Raw Prisma statements wrap these driver kinds in P2010. Retain
			// the model-operation categories used by the existing stage retry
			// and claim settlement, without making arbitrary raw errors retryable.
			const adapter = error.meta?.driverAdapterError;
			const cause = adapter && typeof adapter === "object" ? Reflect.get(adapter, "cause") : null;
			const kind = cause && typeof cause === "object" ? Reflect.get(cause, "kind") : null;
			const code = typeof kind === "string" ? STAGE_INSERT_DRIVER_CODES.get(kind) : undefined;
			if (!code) throw error;
			throw new Prisma.PrismaClientKnownRequestError("Jellyfin episode stage insert failed", {
				code,
				clientVersion: error.clientVersion,
				meta: error.meta,
			});
		}
		if (inserted !== chunk.length)
			throw new Error("Jellyfin episode page stage insert was incomplete");
	}
}

/**
 * The only durable continuation transition. Provider data has already been
 * decoded before this transaction begins; this transaction re-proves the
 * exact claim and releases it back to pending after a non-final page.
 */
export async function stageJellyfinEpisodePage(
	prisma: PrismaClient,
	claim: ObservationUnitClaim,
	scope: JellyfinEpisodeScope,
	page: JellyfinEpisodeCollectedPage,
	now = new Date(),
	onRejected?: JellyfinEpisodePageRejectionReporter,
	ownership?: {
		authority: ProviderPublicationAuthority;
		attempt: ProviderCacheRefreshAttempt;
		cleanupRunClaimToken?: string;
	},
): Promise<boolean> {
	const persistedScope = parseScope(claim.scopePayload);
	let catalogKey: string | null = null;
	try {
		const payload = JSON.parse(claim.scopePayload ?? "{}") as Record<string, unknown>;
		const catalog = decodeJellyfinEpisodeCatalogProvenance(payload.catalogProvenance);
		catalogKey = catalog
			? jellyfinEpisodeCatalogGenerationKey(catalog)
			: typeof payload.catalogGenerationKey === "string" &&
					/^jellyfin-episode-parent-v3:[a-f0-9]{64}$/.test(payload.catalogGenerationKey)
				? payload.catalogGenerationKey
				: null;
	} catch {
		catalogKey = null;
	}
	const allowV3TotalDrift = catalogKey !== null;
	const pageSize = jellyfinEpisodePageSizeFromPayload(claim.scopePayload);
	if (
		!persistedScope ||
		pageSize === null ||
		persistedScope.userId !== scope.userId ||
		persistedScope.libraryId !== scope.libraryId ||
		(claim.phase !== "collect" && claim.phase !== "verify")
	)
		return reportPageRejection(onRejected, "invalid-scope-or-phase");
	const pageReason = pageRejectionReason(
		page,
		claim.cursor,
		claim.expectedRawCount,
		pageSize,
		allowV3TotalDrift,
	);
	if (pageReason) return reportPageRejection(onRejected, pageReason);
	const userKeyDigest = digest(["jellyfin-user", scope.userId]);
	const stage = async (tx: Prisma.TransactionClient) => {
		const run = await tx.providerObservationRun.findFirst({
			where: {
				id: claim.runId,
				...(ownership && {
					instanceId: ownership.authority.id,
					connectionGeneration: ownership.authority.connectionGeneration,
					identityGeneration: ownership.authority.identityGeneration,
				}),
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				state: "running",
				activeSlotKey: { not: null },
				authorityKey: claim.authorityKey,
			},
			include: { instance: true },
		});
		if (!run) return reportPageRejection(onRejected, "run-unavailable");
		if (catalogKey !== null && catalogKey !== run.parentGenerationId)
			return reportPageRejection(onRejected, "catalog-authority-mismatch");
		if (
			!run.instance.enabled ||
			(run.instance.service !== "JELLYFIN" && run.instance.service !== "EMBY") ||
			run.instance.connectionGeneration !== run.connectionGeneration ||
			run.instance.identityGeneration !== run.identityGeneration
		)
			return reportPageRejection(onRejected, "instance-authority-mismatch");
		const unit = await tx.providerObservationUnit.findFirst({
			where: {
				id: claim.unitId,
				runId: run.id,
				state: "running",
				claimToken: claim.claimToken,
				phase: claim.phase,
				scopeKey: claim.scopeKey,
			},
		});
		if (
			!unit ||
			unit.cursor !== claim.cursor ||
			unit.expectedRawCount !== claim.expectedRawCount ||
			unit.observedRawCount !== claim.observedRawCount ||
			(page.totalRecordCount === null && unit.attemptCount !== 0) ||
			unit.scopePayload !== claim.scopePayload ||
			unit.scopeDigest !== scopeDigest(claim.phase, persistedScope)
		)
			return reportPageRejection(onRejected, "claim-mismatch");
		const nextCursor = page.startIndex + page.items.length;
		const observedRawCount = unit.observedRawCount + page.items.length;
		const expectedRawCount = page.totalRecordCount ?? unit.expectedRawCount;
		if (
			expectedRawCount === null ||
			nextCursor !== observedRawCount ||
			nextCursor > expectedRawCount
		)
			return reportPageRejection(onRejected, "cursor-accounting-mismatch");
		if (page.items.length) {
			const admittedItems = page.items.filter((item) => item.excludedReason === undefined);
			const excludedItems = page.items.filter((item) => item.excludedReason !== undefined);
			let newItems = admittedItems;
			if (allowV3TotalDrift) {
				// Offset shifts may repeat an identity; retain its first observation only
				// when the same scan unit still proves the exact source coordinate.
				const existing = await tx.jellyfinEpisodeObservationStage.findMany({
					where: {
						runId: run.id,
						pass: claim.phase,
						userKeyDigest,
						jellyfinId: { in: page.items.map((item) => item.id) },
					},
					select: {
						unitId: true,
						jellyfinId: true,
						seriesId: true,
						seasonNumber: true,
						episodeNumber: true,
						played: true,
					},
				});
				const existingByItemId = new Map(existing.map((row) => [row.jellyfinId, row]));
				for (const item of admittedItems) {
					const prior = existingByItemId.get(item.id);
					if (!prior) continue;
					if (
						prior.unitId !== unit.id ||
						prior.seriesId !== item.seriesId ||
						prior.seasonNumber !== item.seasonNumber ||
						prior.episodeNumber !== item.episodeNumber
					)
						return reportPageRejection(onRejected, "source-coordinate-conflict");
				}
				newItems = admittedItems.filter((item) => !existingByItemId.has(item.id));
				const priorExclusions = await tx.jellyfinEpisodeObservationExclusion.findMany({
					where: {
						runId: run.id,
						pass: claim.phase,
						userKeyDigest,
						jellyfinId: { in: page.items.map((item) => item.id) },
					},
				});
				if (
					priorExclusions.some(
						(row) =>
							row.unitId !== unit.id ||
							(row.reason !== "missing-episode-metadata" && !parseRepeatedEpisode(row.reason)),
					)
				)
					return reportPageRejection(onRejected, "source-coordinate-conflict");
				const priorById = new Map(priorExclusions.map((row) => [row.jellyfinId, row]));
				const sidecars: Array<{ jellyfinId: string; reason: string }> = [];
				for (const item of excludedItems) {
					if (priorById.get(item.id)?.reason !== "missing-episode-metadata")
						sidecars.push({ jellyfinId: item.id, reason: "missing-episode-metadata" });
				}
				for (const item of admittedItems) {
					const staged = existingByItemId.get(item.id);
					const prior = priorById.get(item.id);
					if (!staged || prior?.reason === "missing-episode-metadata") continue;
					const repeated = prior && parseRepeatedEpisode(prior.reason);
					const conflicts = repeated?.conflicts || staged.played !== item.played;
					sidecars.push({
						jellyfinId: item.id,
						reason: `repeated-episode:${(repeated?.count ?? 0) + 1}:${conflicts ? "conflicts" : "agrees"}`,
					});
				}
				const newSidecars = sidecars.filter(({ jellyfinId }) => !priorById.has(jellyfinId));
				if (newSidecars.length)
					await tx.jellyfinEpisodeObservationExclusion.createMany({
						data: newSidecars.map((row) => ({
							...row,
							runId: run.id,
							unitId: unit.id,
							pass: claim.phase,
							userKeyDigest,
						})),
					});
				for (const { jellyfinId, reason } of sidecars) {
					const prior = priorById.get(jellyfinId);
					if (prior)
						await tx.jellyfinEpisodeObservationExclusion.update({
							where: { id: prior.id },
							data: { reason },
						});
				}
			}
			await insertJellyfinEpisodeStageRows(
				tx,
				newItems.map((item) => ({
					runId: run.id,
					unitId: unit.id,
					userKeyDigest,
					pass: claim.phase,
					jellyfinId: item.id,
					seriesId: item.seriesId!,
					seasonNumber: item.seasonNumber!,
					episodeNumber: item.episodeNumber!,
					title: item.name,
					played: item.played,
					playCount: item.playCount ?? null,
					lastPlayedAt: item.lastPlayedDate ? new Date(item.lastPlayedDate) : null,
					// The legacy schema requires this field. It is not evidence.
					userName: "",
				})),
			);
		}
		const complete = page.totalRecordCount !== null && nextCursor === expectedRawCount;
		const updated = await tx.providerObservationUnit.updateMany({
			where: { id: unit.id, runId: run.id, state: "running", claimToken: claim.claimToken },
			data: complete
				? {
						state: "complete",
						claimToken: null,
						lastReasonCode: null,
						cursor: nextCursor,
						expectedRawCount,
						observedRawCount,
						completedPages: { increment: 1 },
						nextAttemptAt: null,
						completedAt: now,
					}
				: {
						state: "pending",
						claimToken: null,
						lastReasonCode: null,
						cursor: nextCursor,
						expectedRawCount,
						observedRawCount,
						completedPages: { increment: 1 },
						nextAttemptAt: new Date(
							now.getTime() + JELLYFIN_EPISODE_SUCCESSFUL_PROGRESS_CONTINUATION_DELAY_MS,
						),
					},
		});
		if (updated.count !== 1) throw new Error("Jellyfin episode page claim was superseded");
		const remainingFailure =
			catalogKey && unit.attemptCount > 0
				? await readOutstandingObservationFailure(tx, run.id)
				: null;
		if (!complete && !remainingFailure) return true;
		const advanced = await tx.providerObservationRun.updateMany({
			where: { id: run.id, state: "running", activeSlotKey: { not: null } },
			data: {
				...remainingFailure,
				...(complete && {
					completedUnits: { increment: 1 },
					completedWork: { increment: unit.expectedTargets },
				}),
			},
		});
		if (advanced.count !== 1) throw new Error("Jellyfin episode run was superseded");
		return true;
	};
	if (!ownership)
		return await withSqliteTransactionWriteIntent(() =>
			withIsolatedRuntimePrismaTransaction(prisma, stage),
		);
	const { authority, attempt, cleanupRunClaimToken } = ownership;
	if (
		authority.service !== "JELLYFIN" ||
		catalogKey === null ||
		!attempt.resultMarker.startsWith("in_progress:")
	)
		return reportPageRejection(onRejected, "attempt-authority-unavailable");
	const result = await withCurrentProviderPublicationAuthority(
		prisma,
		authority,
		async (tx) => {
			const currentAttempt = await tx.cacheRefreshStatus.findFirst({
				where: {
					instanceId: authority.id,
					cacheType: "jellyfin_episode",
					connectionGeneration: authority.connectionGeneration,
					identityGeneration: authority.identityGeneration,
					lastAttemptAt: attempt.attemptedAt,
					lastAttemptResult: attempt.resultMarker,
				},
				select: { id: true },
			});
			if (!currentAttempt) return reportPageRejection(onRejected, "attempt-authority-unavailable");
			return await stage(tx);
		},
		{ cleanupRunClaimToken },
	);
	return result.matched
		? result.value
		: reportPageRejection(onRejected, "attempt-authority-unavailable");
}

/**
 * Discards only this run's unpublished evidence and releases its active slot.
 * It deliberately never touches the published episode cache or its generation.
 */
export async function invalidateJellyfinEpisodeRun(
	prisma: PrismaClient,
	runId: string,
	now = new Date(),
): Promise<boolean> {
	return await prisma.$transaction(async (tx) => {
		const run = await tx.providerObservationRun.findFirst({
			where: {
				id: runId,
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				state: { in: ["running", "failed"] },
				activeSlotKey: { not: null },
			},
			select: { id: true },
		});
		if (!run) return false;
		await tx.jellyfinEpisodeObservationExclusion.deleteMany({ where: { runId } });
		await tx.jellyfinEpisodeObservationStage.deleteMany({ where: { runId } });
		await tx.providerObservationUnit.updateMany({
			where: { runId, state: { not: "invalidated" } },
			data: { state: "invalidated", claimToken: null, nextAttemptAt: null },
		});
		const invalidated = await tx.providerObservationRun.updateMany({
			where: { id: runId, state: { in: ["running", "failed"] }, activeSlotKey: { not: null } },
			data: { state: "invalidated", activeSlotKey: null, nextAttemptAt: null, completedAt: now },
		});
		return invalidated.count === 1;
	});
}

function canonicalStageRows(
	rows: readonly {
		userKeyDigest: string;
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
		played: boolean;
		playCount: number | null;
		lastPlayedAt: Date | null;
	}[],
	stableCoordinates = false,
) {
	return rows
		.map((row) => [
			row.userKeyDigest,
			row.jellyfinId,
			row.seriesId,
			row.seasonNumber,
			row.episodeNumber,
			...(stableCoordinates
				? []
				: [row.played, row.playCount, row.lastPlayedAt?.toISOString() ?? null]),
		])
		.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

async function hasV3StableCoordinateSuperset(
	collect: readonly {
		userKeyDigest: string;
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
	}[],
	verify: readonly {
		userKeyDigest: string;
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
	}[],
	checkpoint: ReturnType<typeof createPostgresPublicationCheckpoint> | undefined,
): Promise<boolean> {
	const byItem = new Map<string, string>();
	for (const row of verify) {
		const pause = checkpoint?.();
		if (pause) await pause;
		const itemKey = `${row.userKeyDigest}\u0000${row.jellyfinId}`;
		const coordinate = `${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
		const prior = byItem.get(itemKey);
		if (prior !== undefined && prior !== coordinate) return false;
		byItem.set(itemKey, coordinate);
	}
	const seenCollected = new Set<string>();
	for (const row of collect) {
		const pause = checkpoint?.();
		if (pause) await pause;
		const itemKey = `${row.userKeyDigest}\u0000${row.jellyfinId}`;
		const coordinate = `${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
		if (seenCollected.has(itemKey) || byItem.get(itemKey) !== coordinate) return false;
		seenCollected.add(itemKey);
	}
	return true;
}

function hasV3ExactPassEquality(
	collect: readonly {
		userKeyDigest: string;
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
		played: boolean;
		playCount: number | null;
		lastPlayedAt: Date | null;
	}[],
	verify: readonly {
		userKeyDigest: string;
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
		played: boolean;
		playCount: number | null;
		lastPlayedAt: Date | null;
	}[],
): boolean {
	return (
		collect.length === verify.length &&
		JSON.stringify(canonicalStageRows(collect)) === JSON.stringify(canonicalStageRows(verify))
	);
}

async function hasV3ExactNativeIdentityConsistency(
	rows: readonly {
		jellyfinId: string;
		seriesId: string;
		seasonNumber: number;
		episodeNumber: number;
	}[],
	checkpoint: ReturnType<typeof createPostgresPublicationCheckpoint> | undefined,
): Promise<boolean> {
	const coordinatesByItemId = new Map<string, string>();
	for (const row of rows) {
		const pause = checkpoint?.();
		if (pause) await pause;
		const coordinate = `${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
		const prior = coordinatesByItemId.get(row.jellyfinId);
		if (prior !== undefined && prior !== coordinate) return false;
		coordinatesByItemId.set(row.jellyfinId, coordinate);
	}
	return true;
}

/**
 * Finalization begins with a strict no-mutation gate. Publication is only
 * permitted after every completed scope has an identical collect/verify view;
 * callers layer current-parent and attempt reproof before the replacement step.
 */
async function evaluateJellyfinEpisodeRun(
	input: FinalizeJellyfinEpisodeRunInput,
	mode: "prepare" | "publish",
): Promise<PreparedJellyfinEpisodeRun | { published: boolean; itemCount: number }> {
	const now = input.now ?? new Date();
	let checkCancellation: (() => void) | undefined;
	const finalize = async (tx: Prisma.TransactionClient) => {
		if (input.canResumePublication && !(await input.canResumePublication(tx)))
			return { published: false, itemCount: 0 };
		const startedAt = performance.now();
		const instance = await tx.serviceInstance.findFirst({
			where: { id: input.instance.id, userId: input.userId, enabled: true },
		});
		const run = await tx.providerObservationRun.findFirst({
			where: {
				id: input.runId,
				instanceId: input.instance.id,
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				state: "running",
				activeSlotKey: { not: null },
			},
			include: { units: true },
		});
		// A caller that cannot prove both user ownership and the exact run must
		// never be allowed to invalidate another owner's unpublished work.
		if (!instance || !run)
			return mode === "prepare"
				? {
						kind: "not-published" as const,
						guardReason: !instance ? ("service-identity" as const) : ("run-authority" as const),
					}
				: { published: false, itemCount: 0 };
		const rejectionSnapshot = () => ({
			unitFingerprint: finalizationUnitFingerprint(run.units),
			authority: {
				instanceId: instance.id,
				userId: input.userId,
				runId: run.id,
				authorityKey: run.authorityKey,
				parentGenerationId: run.parentGenerationId,
				targetDigest: run.targetDigest,
				completedUnits: run.completedUnits,
				completedWork: run.completedWork,
				totalUnits: run.totalUnits,
				totalWork: run.totalWork,
				connectionGeneration: run.connectionGeneration,
				identityGeneration: run.identityGeneration,
			},
		});
		const invalidate = async (
			guardReason: JellyfinEpisodeFinalizerGuardReason,
			evidenceConflict?: JellyfinEpisodeEvidenceConflict,
		) => {
			// Only an ordinary refresh may revoke or replan durable evidence.
			if (input.canResumePublication) return { published: false, itemCount: 0 };
			if (mode === "prepare")
				return {
					kind: "invalid" as const,
					...rejectionSnapshot(),
					guardReason,
					...(evidenceConflict && { evidenceConflict }),
				};
			await tx.jellyfinEpisodeObservationExclusion.deleteMany({ where: { runId: input.runId } });
			await tx.jellyfinEpisodeObservationStage.deleteMany({ where: { runId: input.runId } });
			await tx.providerObservationUnit.updateMany({
				where: { runId: input.runId, state: { notIn: ["complete", "invalidated"] } },
				data: { state: "invalidated", claimToken: null, nextAttemptAt: null },
			});
			await tx.providerObservationRun.updateMany({
				where: { id: input.runId, state: { in: ["running", "failed"] } },
				data: { state: "invalidated", activeSlotKey: null, nextAttemptAt: null, completedAt: now },
			});
			return { published: false, itemCount: 0 };
		};
		const unavailableDependency = async (guardReason: JellyfinEpisodeFinalizerGuardReason) =>
			mode === "prepare"
				? { kind: "not-published" as const, guardReason }
				: await invalidate(guardReason);
		if (
			(instance.service !== "JELLYFIN" && instance.service !== "EMBY") ||
			instance.connectionGeneration !== run.connectionGeneration ||
			instance.identityGeneration !== run.identityGeneration ||
			run.completedUnits !== run.totalUnits ||
			run.completedWork !== run.totalWork ||
			run.units.length !== run.totalUnits ||
			run.units.some((unit) => unit.state !== "complete")
		)
			return await invalidate("run-completeness");
		if (!input.scopes || !input.attempt) return await invalidate("input-binding");

		const status = await tx.cacheRefreshStatus.findUnique({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" } },
		});
		if (
			!status ||
			status.lastAttemptAt?.getTime() !== input.attempt.attemptedAt.getTime() ||
			status.lastAttemptResult !== input.attempt.resultMarker
		)
			// Attempt settlement is intentionally separate from durable run authority.
			// A newer marker may own the same plan-bound run; a stale caller must not
			// invalidate its staged work, but cannot publish because its exact CAS lost.
			return mode === "prepare"
				? { kind: "not-published" as const, guardReason: "attempt-binding" as const }
				: { published: false, itemCount: 0 };
		const replaySelection = settledJellyfinReplaySelection(run.units);
		const active = replaySelection === null ? findActiveReplayUnit(run.units) : null;
		const activeScope = parseScope(active?.verify.scopePayload ?? null);
		if (
			replaySelection === null &&
			instance.service === "JELLYFIN" &&
			run.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX) &&
			active &&
			activeScope &&
			run.units.some(
				(unit) =>
					unit.id === active.replay.collectUnitId &&
					unit.phase === "collect" &&
					unit.scopeDigest === scopeDigest("collect", activeScope),
			)
		)
			return mode === "prepare"
				? { kind: "replay-pending" as const }
				: { published: false, itemCount: 0, replayPending: true as const };
		if (
			replaySelection === null ||
			(replaySelection.size > 0 &&
				!run.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX))
		)
			return mode === "prepare"
				? { kind: "not-published" as const, guardReason: "replay-state" as const }
				: { published: false, itemCount: 0 };
		const runParentGenerationId = run.parentGenerationId;
		if (typeof runParentGenerationId !== "string" || runParentGenerationId.trim() === "")
			return await invalidate("run-authority");
		const isV2Run = runParentGenerationId.startsWith(JELLYFIN_EPISODE_PARENT_KEY_PREFIX);
		const isV3Run = runParentGenerationId.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX);
		const postgresV3 =
			mode === "publish" &&
			isV3Run &&
			instance.service === "JELLYFIN" &&
			instance.identityStatus === "VERIFIED" &&
			!!instance.expectedIdentity?.trim() &&
			input.transaction !== undefined &&
			canUsePostgresPublication(tx, input.databaseUrl, process.env.DATABASE_URL);
		checkCancellation = postgresV3 ? input.checkCancellation : undefined;
		checkCancellation?.();
		const checkpoint = postgresV3
			? createPostgresPublicationCheckpoint(checkCancellation)
			: undefined;
		const rejectReplay = async (
			unitIds: readonly string[],
			evidenceConflict?: JellyfinEpisodeEvidenceConflict,
		) => {
			const selected = run.units
				.filter(
					(unit) =>
						unit.phase === "verify" &&
						(unitIds.includes(unit.id) ||
							unitIds.includes(replaySelection.get(unit.id)?.partnerId ?? "")),
				)
				.map((unit) => ({ unit, replay: replaySelection.get(unit.id) }))
				.filter(({ replay }) => replay !== undefined)
				.sort(
					(left, right) => (right.replay?.completedMs ?? 0) - (left.replay?.completedMs ?? 0),
				)[0];
			if (!selected)
				return await invalidate("replay-state", isV3Run ? evidenceConflict : undefined);
			const rejection = {
				kind: "replay-rejected" as const,
				...rejectionSnapshot(),
				verifyUnitId: selected.unit.id,
			};
			if (input.canResumePublication) return { published: false, itemCount: 0 };
			if (mode === "prepare") return rejection;
			const replayFallback = await settleJellyfinEpisodeFinalizationRejection(tx, input, rejection);
			return {
				published: false,
				itemCount: 0,
				...(replayFallback && { replayFallback: true as const }),
			};
		};

		const rootUnit = run.units.find((unit) => unit.ordinal === 0);
		const originalParent =
			isV2Run || isV3Run ? parseParentProvenance(rootUnit?.scopePayload ?? null) : null;
		const originalCatalog = isV3Run
			? decodeJellyfinEpisodeCatalogProvenance(
					(() => {
						try {
							return (JSON.parse(rootUnit?.scopePayload ?? "{}") as Record<string, unknown>)
								.catalogProvenance;
						} catch {
							return null;
						}
					})(),
				)
			: null;
		const pageSize = jellyfinEpisodePageSizeFromPayload(rootUnit?.scopePayload ?? null);
		if (
			pageSize === null ||
			((isV2Run || isV3Run) && (!originalParent || (isV3Run && !originalCatalog)))
		)
			return await invalidate("catalog-authority");
		let plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
		try {
			// Exact payload equality below proves every unit retains the same
			// original provenance as well as its expected scope and phase.
			plan = buildJellyfinEpisodeScopePlan(
				input.scopes,
				originalParent
					? {
							...originalParent,
							...(originalCatalog ? { catalogProvenance: originalCatalog } : {}),
						}
					: undefined,
				pageSize,
			);
		} catch {
			return await invalidate("scope-plan");
		}
		if (
			run.targetDigest !== plan.targetDigest ||
			run.targetCount !== plan.targetCount ||
			run.units.some((unit) => {
				const expected = plan.units[unit.ordinal];
				return (
					!expected ||
					unit.scopeKey !== expected.scopeKey ||
					unit.scopeDigest !== expected.scopeDigest ||
					unit.scopePayload !== (expected.scopePayload ?? null) ||
					unit.phase !== expected.phase ||
					unit.expectedTargets !== expected.expectedTargets ||
					unit.expectedRawCount === null ||
					unit.cursor !== unit.expectedRawCount ||
					unit.observedRawCount !== unit.expectedRawCount ||
					unit.claimToken !== null
				);
			})
		)
			return await invalidate("scope-plan");
		if (
			pageSize === 2_000 &&
			run.units.some(
				(unit) =>
					!hasPlausibleJellyfinEpisodePageCount(
						unit.observedRawCount,
						unit.completedPages,
						pageSize,
					),
			)
		)
			return await invalidate("page-coverage");
		const parentStatus = await tx.cacheRefreshStatus.findUnique({
			where: { instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin" } },
		});
		const parent = parentStatus
			? decodeJellyfinLibraryGenerationMetadata(parentStatus.generationMetadata)
			: { ok: false as const };
		if (
			!parentStatus ||
			!parent.ok ||
			parentStatus.lastResult !== "success" ||
			parentStatus.lastAttemptResult !== "success" ||
			!(parentStatus.lastRefreshedAt instanceof Date) ||
			!(parentStatus.lastAttemptAt instanceof Date) ||
			!Number.isFinite(parentStatus.lastRefreshedAt.getTime()) ||
			!Number.isFinite(parentStatus.lastAttemptAt.getTime()) ||
			!Number.isFinite(now.getTime()) ||
			parentStatus.lastRefreshedAt.getTime() > now.getTime() ||
			parentStatus.lastAttemptAt.getTime() !== parentStatus.lastRefreshedAt.getTime() ||
			now.getTime() - parentStatus.lastRefreshedAt.getTime() >
				JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS ||
			parent.metadata.coverageReceipt.observedAt !== parentStatus.lastRefreshedAt.toISOString() ||
			parentStatus.connectionGeneration !== run.connectionGeneration ||
			parentStatus.identityGeneration !== run.identityGeneration ||
			typeof parentStatus.generationId !== "string" ||
			parentStatus.generationId.trim() === "" ||
			parent.metadata.connectionGeneration !== run.connectionGeneration ||
			parent.metadata.identityGeneration !== run.identityGeneration ||
			!hasJellyfinEpisodeParentReceipt(parent.metadata.coverageReceipt)
		)
			return await unavailableDependency("parent-publication");
		const stageLoadStartedAt = performance.now();
		const evidenceUnits = run.units.map((unit) => {
			const replay = replaySelection.get(unit.id);
			return replay
				? {
						...unit,
						cursor: replay.count,
						observedRawCount: replay.count,
						expectedRawCount: replay.count,
						completedPages: replay.pages,
					}
				: unit;
		});
		const selectedIds = [...replaySelection.keys()];
		const ordinaryPass = Prisma.sql`"pass" NOT IN ('collect-replay', 'verify-replay')`;
		const selectedStageFilter =
			selectedIds.length > 0
				? Prisma.sql`(
				("unitId" NOT IN (${Prisma.join(selectedIds)}) AND ${ordinaryPass}) OR
				("unitId" IN (${Prisma.join(selectedIds)}) AND NOT (${ordinaryPass}))
			)`
				: ordinaryPass;
		const selectedExclusionFilter =
			selectedIds.length > 0
				? Prisma.sql`AND "unitId" NOT IN (${Prisma.join(selectedIds)})`
				: Prisma.empty;
		let expectedStageRows = 0;
		for (const unit of evidenceUnits) {
			expectedStageRows += unit.observedRawCount;
			if (expectedStageRows > MAX_JELLYFIN_FINALIZER_STAGE_ROWS)
				return await unavailableDependency("stage-capacity");
		}
		const stages: JellyfinEpisodeObservationStage[] = [];
		let stageCursor:
			| {
					runId: string;
					pass: string;
					userKeyDigest: string;
					jellyfinId: string;
			  }
			| undefined;
		for (;;) {
			const seek = stageCursor
				? Prisma.sql`AND ("pass", "userKeyDigest", "jellyfinId") > (${stageCursor.pass}, ${stageCursor.userKeyDigest}, ${stageCursor.jellyfinId})`
				: Prisma.empty;
			checkCancellation?.();
			const page = await tx.$queryRaw<JellyfinEpisodeObservationStage[]>(Prisma.sql`
				SELECT * FROM "jellyfin_episode_observation_stage"
				WHERE "runId" = ${run.id} AND ${selectedStageFilter} ${seek}
				ORDER BY "pass", "userKeyDigest", "jellyfinId"
				LIMIT ${JELLYFIN_FINALIZER_STAGE_READ_PAGE_SIZE}
			`);
			if (stages.length + page.length > MAX_JELLYFIN_FINALIZER_STAGE_ROWS)
				return await unavailableDependency("stage-capacity");
			for (const row of page) {
				const pass =
					row.pass === "collect-replay"
						? "collect"
						: row.pass === "verify-replay"
							? "verify"
							: row.pass;
				stages.push(pass === row.pass ? row : { ...row, pass });
			}
			if (page.length < JELLYFIN_FINALIZER_STAGE_READ_PAGE_SIZE) break;
			const last = page[page.length - 1]!;
			stageCursor = {
				runId: run.id,
				pass: last.pass,
				userKeyDigest: last.userKeyDigest,
				jellyfinId: last.jellyfinId,
			};
		}
		const collect = stages.filter((stage) => stage.pass === "collect");
		const verify = stages.filter((stage) => stage.pass === "verify");
		// The first unit can contain the whole catalog. Decode each saved scope
		// once and still compare its phase and digest against every staged row.
		const scopesByUnitId = new Map(
			evidenceUnits.map((unit) => {
				const scope = parseScope(unit.scopePayload);
				return [
					unit.id,
					scope && {
						userId: scope.userId,
						libraryId: scope.libraryId,
						phase: unit.phase,
						userKeyDigest: digest(["jellyfin-user", scope.userId]),
					},
				] as const;
			}),
		);
		const exclusions: JellyfinEpisodeObservationExclusion[] = [];
		let exclusionCursor:
			| {
					runId: string;
					pass: string;
					userKeyDigest: string;
					jellyfinId: string;
			  }
			| undefined;
		for (;;) {
			const seek = exclusionCursor
				? Prisma.sql`AND ("pass", "userKeyDigest", "jellyfinId") > (${exclusionCursor.pass}, ${exclusionCursor.userKeyDigest}, ${exclusionCursor.jellyfinId})`
				: Prisma.empty;
			const page = await tx.$queryRaw<JellyfinEpisodeObservationExclusion[]>(Prisma.sql`
				SELECT * FROM "jellyfin_episode_observation_exclusions"
				WHERE "runId" = ${run.id} ${selectedExclusionFilter} ${seek}
				ORDER BY "pass", "userKeyDigest", "jellyfinId"
				LIMIT ${JELLYFIN_FINALIZER_STAGE_READ_PAGE_SIZE}
			`);
			if (stages.length + exclusions.length + page.length > MAX_JELLYFIN_FINALIZER_STAGE_ROWS)
				return await unavailableDependency("stage-capacity");
			exclusions.push(...page);
			if (page.length < JELLYFIN_FINALIZER_STAGE_READ_PAGE_SIZE) break;
			const last = page[page.length - 1]!;
			exclusionCursor = {
				runId: run.id,
				pass: last.pass,
				userKeyDigest: last.userKeyDigest,
				jellyfinId: last.jellyfinId,
			};
		}
		const stageLoadedAt = performance.now();
		if (
			(!isV3Run && exclusions.length > 0) ||
			exclusions.some((row) => {
				const scope = scopesByUnitId.get(row.unitId);
				return (
					!scope ||
					row.pass !== scope.phase ||
					row.userKeyDigest !== scope.userKeyDigest ||
					!row.jellyfinId.trim() ||
					(row.reason !== "missing-episode-metadata" && !parseRepeatedEpisode(row.reason))
				);
			})
		)
			return await invalidate("staged-evidence");
		// An unavailable mapping in either pass/user cannot corroborate a positive
		// observation for that identity. Other independently verified IDs remain usable.
		const excludedIds = new Set<string>();
		const conflictingPlayIds = new Set<string>();
		const exclusionsByUnit = new Map<string, Set<string>>();
		const repeatsByUnit = new Map<
			string,
			Map<string, NonNullable<ReturnType<typeof parseRepeatedEpisode>>>
		>();
		for (const row of exclusions) {
			const repeated = parseRepeatedEpisode(row.reason);
			if (repeated) {
				// Both passes stage only the first copy. A conflicting repeat
				// proves at least one play even if that copy was unwatched.
				if (repeated.conflicts) conflictingPlayIds.add(row.jellyfinId);
				const repeats = repeatsByUnit.get(row.unitId) ?? new Map();
				repeats.set(row.jellyfinId, repeated);
				repeatsByUnit.set(row.unitId, repeats);
				continue;
			}
			excludedIds.add(row.jellyfinId);
			const ids = exclusionsByUnit.get(row.unitId) ?? new Set<string>();
			ids.add(row.jellyfinId);
			exclusionsByUnit.set(row.unitId, ids);
		}
		const stagesByUnit = new Map<string, typeof stages>();
		for (const stage of stages) {
			const pause = checkpoint?.();
			if (pause) await pause;
			const rows = stagesByUnit.get(stage.unitId) ?? [];
			rows.push(stage);
			stagesByUnit.set(stage.unitId, rows);
		}
		for (const unit of evidenceUnits) {
			const selected = replaySelection.get(unit.id);
			if (!selected || unit.phase !== "verify") continue;
			const verified = stagesByUnit.get(unit.id) ?? [];
			const collected = stagesByUnit.get(selected.partnerId) ?? [];
			if (
				collected.length !== selected.count ||
				verified.length !== selected.count ||
				!(checkpoint
					? await hasPostgresPassEquality(collected, verified, checkpoint)
					: hasV3ExactPassEquality(collected, verified))
			)
				return await rejectReplay([unit.id]);
		}
		// V3 publishes partial observations: raw page positions can exceed unique
		// staged identities after overlap. Neither count grants absence authority.
		// Count the same stage and exclusion keys once. Reuse the counts for
		// coverage and exactness, keeping raw stage and combined counts distinct.
		const stageCounts = new Map<string, { distinct: number; combined: number }>();
		for (const unit of evidenceUnits) {
			const rows = stagesByUnit.get(unit.id) ?? [];
			const ids = new Set<string>();
			for (const row of rows) {
				ids.add(row.jellyfinId);
				const pause = checkpoint?.();
				if (pause) await pause;
			}
			const distinct = ids.size;
			for (const id of exclusionsByUnit.get(unit.id) ?? []) {
				ids.add(id);
				const pause = checkpoint?.();
				if (pause) await pause;
			}
			stageCounts.set(unit.id, { distinct, combined: ids.size });
			if (
				isV3Run
					? ids.size > unit.observedRawCount || (unit.observedRawCount > 0 && ids.size === 0)
					: rows.length !== unit.observedRawCount
			)
				return await invalidate("staged-evidence");
		}
		for (const stage of stages) {
			const scope = scopesByUnitId.get(stage.unitId);
			if (!scope || stage.pass !== scope.phase || stage.userKeyDigest !== scope.userKeyDigest)
				return await invalidate("staged-evidence");
			const pause = checkpoint?.();
			if (pause) await pause;
		}
		const parentRows = await tx.jellyfinCache.findMany({
			where: {
				instanceId: instance.id,
			},
			select: {
				id: true,
				instanceId: true,
				tmdbId: true,
				mediaType: true,
				libraryId: true,
				libraryName: true,
				title: true,
				jellyfinId: true,
				lastWatchedAt: true,
				watchCount: true,
				watchedByUsers: true,
				onDeck: true,
				userRating: true,
				collections: true,
				addedAt: true,
				thumb: true,
				connectionGeneration: true,
				identityGeneration: true,
			},
		});
		if (
			parentRows.length !== parentStatus.itemCount ||
			parentRows.some(
				(row) =>
					row.connectionGeneration !== run.connectionGeneration ||
					row.identityGeneration !== run.identityGeneration ||
					(row.mediaType !== "movie" && row.mediaType !== "series"),
			) ||
			fingerprintJellyfinLibraryRows(
				parentRows.map((row) => ({
					...row,
					mediaType: row.mediaType as "movie" | "series",
				})),
			) !== parent.metadata.contentFingerprint
		)
			return await unavailableDependency("parent-snapshot");
		const parentDependencyFingerprint = fingerprintJellyfinEpisodeParentDependency(
			instance.id,
			parent.metadata,
			parentRows.map((row) => ({
				...row,
				mediaType: row.mediaType as "movie" | "series",
			})) as JellyfinLibraryRowFingerprintInput[],
		);
		if (!parentDependencyFingerprint) return await unavailableDependency("parent-snapshot");
		if (
			(isV2Run &&
				runParentGenerationId !==
					jellyfinEpisodeParentGenerationKey(parentDependencyFingerprint)) ||
			(isV3Run &&
				(!originalCatalog ||
					!isJellyfinEpisodeCatalogCompatible(
						originalCatalog,
						parentRows.map((row) => ({ ...row, mediaType: row.mediaType as "movie" | "series" })),
						jellyfinEpisodeCatalogScopesFromReceipt(parent.metadata.coverageReceipt) ?? [],
					) ||
					runParentGenerationId !== jellyfinEpisodeCatalogGenerationKey(originalCatalog))) ||
			(!isV2Run && !isV3Run && parentStatus.generationId !== runParentGenerationId)
		)
			return await unavailableDependency("parent-snapshot");
		const currentCatalog = isV3Run
			? (() => {
					const currentScopes = jellyfinEpisodeCatalogScopesFromReceipt(
						parent.metadata.coverageReceipt,
					);
					return currentScopes
						? buildJellyfinEpisodeCatalogProvenance(
								parentRows.map((row) => ({
									...row,
									mediaType: row.mediaType as "movie" | "series",
								})),
								currentScopes,
							)
						: null;
				})()
			: null;
		const exactCurrentV3Catalog =
			originalCatalog !== null &&
			currentCatalog !== null &&
			JSON.stringify(originalCatalog) === JSON.stringify(currentCatalog) &&
			(() => {
				try {
					const currentScopes = jellyfinEpisodeCatalogScopesFromReceipt(
						parent.metadata.coverageReceipt,
					);
					return (
						currentScopes !== null &&
						JSON.stringify(currentScopes) === JSON.stringify(originalCatalog.scopes)
					);
				} catch {
					return false;
				}
			})();
		// V3 cannot publish unwatched rows. Their omission or duplicate coordinates
		// must not turn unrelated, verified positive observations into an outage.
		// Retain every staged row for raw coverage accounting below.
		const positivePublicationCandidates = isV3Run
			? collect.filter((row) => row.played && !excludedIds.has(row.jellyfinId))
			: collect;
		const itemIds = new Map<string, string>();
		const coordinates = new Map<string, string>();
		const positiveItemByNativeCoordinate = new Map<string, string>();
		const ambiguousPositiveCoordinates = new Set<string>();
		const ambiguousPositiveSeriesIds = new Set<string>();
		const duplicateCoordinateUnitIds = new Set<string>();
		const sourceCoordinateByItemId = new Map<string, { coordinate: string; unitId: string }>();
		if (isV3Run) {
			const positiveItemIds = new Set(positivePublicationCandidates.map((row) => row.jellyfinId));
			const replayPositiveByItemId = new Map(
				positivePublicationCandidates
					.filter((row) => replaySelection.has(row.unitId))
					.map((row) => [row.jellyfinId, row.unitId]),
			);
			// A published item's identity must remain consistent across users and
			// passes, including conflicting observations whose watched flag is false.
			for (const row of stages) {
				const pause = checkpoint?.();
				if (pause) await pause;
				if (!positiveItemIds.has(row.jellyfinId)) continue;
				const coordinate = `${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
				const prior = sourceCoordinateByItemId.get(row.jellyfinId);
				if (prior && prior.coordinate !== coordinate)
					return await rejectReplay(
						[prior.unitId, row.unitId, replayPositiveByItemId.get(row.jellyfinId) ?? ""],
						"source-coordinate-conflict",
					);
				sourceCoordinateByItemId.set(row.jellyfinId, { coordinate, unitId: row.unitId });
			}
		}
		for (const row of positivePublicationCandidates) {
			const pause = checkpoint?.();
			if (pause) await pause;
			const key = `${row.userKeyDigest}\u0000${row.jellyfinId}`;
			const priorItemUnitId = itemIds.get(key);
			if (priorItemUnitId)
				return await rejectReplay([priorItemUnitId, row.unitId], "duplicate-publication-candidate");
			const nativeCoordinate = `${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
			if (isV3Run) {
				// Distinct watched editions collide across all users and libraries.
				// Repeated observations of the same ID by different users are safe.
				const priorId = positiveItemByNativeCoordinate.get(nativeCoordinate);
				if (priorId === undefined)
					positiveItemByNativeCoordinate.set(nativeCoordinate, row.jellyfinId);
				else if (priorId !== row.jellyfinId) ambiguousPositiveCoordinates.add(nativeCoordinate);
			} else {
				const coordinate = `${row.userKeyDigest}\u0000${nativeCoordinate}`;
				const priorCoordinateUnitId = coordinates.get(coordinate);
				if (priorCoordinateUnitId)
					return await rejectReplay(
						[priorCoordinateUnitId, row.unitId],
						"duplicate-publication-candidate",
					);
				coordinates.set(coordinate, row.unitId);
				const prior = sourceCoordinateByItemId.get(row.jellyfinId);
				if (prior && prior.coordinate !== nativeCoordinate)
					return await invalidate("source-identity-conflict");
				sourceCoordinateByItemId.set(row.jellyfinId, {
					coordinate: nativeCoordinate,
					unitId: row.unitId,
				});
			}
			itemIds.set(key, row.unitId);
		}
		if (checkpoint) await checkpoint(true);
		if (
			isV3Run
				? !(await hasV3StableCoordinateSuperset(positivePublicationCandidates, verify, checkpoint))
				: collect.length !== verify.length ||
					JSON.stringify(canonicalStageRows(collect, false)) !==
						JSON.stringify(canonicalStageRows(verify, false))
		)
			return await rejectReplay(selectedIds, "collect-verify-disagreement");
		const mapped = new Map<string, number | null>();
		const originalBindings = new Map<string, number>();
		for (const binding of originalCatalog?.bindings ?? []) {
			originalBindings.set(`${binding.libraryId}\u0000${binding.seriesId}`, binding.tmdbId);
		}
		for (const row of parentRows) {
			if (row.mediaType !== "series" || !row.jellyfinId) continue;
			const key = isV3Run ? `${row.libraryId}\u0000${row.jellyfinId}` : row.jellyfinId;
			if (isV3Run && !originalBindings.has(key)) continue;
			const existing = mapped.get(key);
			if (existing === undefined) mapped.set(key, row.tmdbId);
			else if (existing !== row.tmdbId) mapped.set(key, null);
		}
		const coverageByUnit = new Map<
			string,
			{ sourceBindings: number; canonicalEntities: number; missingMappings: number }
		>();
		for (const unit of evidenceUnits) {
			const canonicalCoordinates = new Set<string>();
			const { distinct, combined } = stageCounts.get(unit.id)!;
			let missingMappings = combined - distinct;
			let sourceBindings = 0;
			for (const row of stagesByUnit.get(unit.id) ?? []) {
				const pause = checkpoint?.();
				if (pause) await pause;
				const showTmdbId = mapped.get(
					isV3Run
						? `${scopesByUnitId.get(unit.id)?.libraryId ?? ""}\u0000${row.seriesId}`
						: row.seriesId,
				);
				if (excludedIds.has(row.jellyfinId) || showTmdbId === undefined || showTmdbId === null) {
					missingMappings += 1;
					continue;
				}
				sourceBindings += 1;
				canonicalCoordinates.add(
					`${showTmdbId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`,
				);
			}
			coverageByUnit.set(unit.id, {
				sourceBindings: isV3Run ? sourceBindings : unit.observedRawCount - missingMappings,
				canonicalEntities: canonicalCoordinates.size,
				missingMappings,
			});
		}
		const exactV3Identity =
			isV3Run &&
			instance.identityStatus === "VERIFIED" &&
			typeof instance.expectedIdentity === "string" &&
			instance.expectedIdentity.trim() !== "";
		let exactV3Mapping = true;
		const exactCanonicalCoordinates = new Set<string>();
		const canonicalByNativeId = new Map<string, string>();
		const nativeIdByCanonicalCoordinate = new Map<string, string>();
		if (exactV3Identity) {
			for (const row of collect) {
				const pause = checkpoint?.();
				if (pause) await pause;
				const showTmdbId = mapped.get(
					`${scopesByUnitId.get(row.unitId)?.libraryId ?? ""}\u0000${row.seriesId}`,
				);
				if (showTmdbId === undefined || showTmdbId === null) {
					exactV3Mapping = false;
					break;
				}
				const nativeCanonicalIdentity = `${showTmdbId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
				const priorCanonicalIdentity = canonicalByNativeId.get(row.jellyfinId);
				if (
					priorCanonicalIdentity !== undefined &&
					priorCanonicalIdentity !== nativeCanonicalIdentity
				) {
					exactV3Mapping = false;
					break;
				}
				canonicalByNativeId.set(row.jellyfinId, nativeCanonicalIdentity);
				const priorNativeId = nativeIdByCanonicalCoordinate.get(nativeCanonicalIdentity);
				if (priorNativeId !== undefined && priorNativeId !== row.jellyfinId) {
					exactV3Mapping = false;
					break;
				}
				nativeIdByCanonicalCoordinate.set(nativeCanonicalIdentity, row.jellyfinId);
				const coordinate = `${row.userKeyDigest}\u0000${showTmdbId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`;
				if (exactCanonicalCoordinates.has(coordinate)) {
					exactV3Mapping = false;
					break;
				}
				exactCanonicalCoordinates.add(coordinate);
			}
		}
		const exactV3Catalog =
			exactV3Identity &&
			hasAuthoritativeJellyfinLibraryReceipt(parent.metadata.coverageReceipt) &&
			typeof parentStatus.generationId === "string" &&
			parentStatus.generationId.trim() !== "" &&
			exactCurrentV3Catalog;
		const exactV3Cardinality =
			exactV3Catalog &&
			excludedIds.size === 0 &&
			evidenceUnits.every((unit) => {
				const unitStages = stagesByUnit.get(unit.id) ?? [];
				const distinct = stageCounts.get(unit.id)!.distinct;
				const scope = scopesByUnitId.get(unit.id);
				return (
					unit.expectedRawCount === unit.observedRawCount &&
					unitStages.length === unit.observedRawCount &&
					distinct === unit.observedRawCount &&
					!!scope &&
					unitStages.every((row) => row.userKeyDigest === scope.userKeyDigest)
				);
			});
		if (checkpoint) await checkpoint(true);
		const exactV3Passes =
			ambiguousPositiveCoordinates.size === 0 &&
			exactV3Cardinality &&
			exactV3Mapping &&
			(await hasV3ExactNativeIdentityConsistency([...collect, ...verify], checkpoint)) &&
			evidenceUnits.every(
				(unit) =>
					coverageByUnit.get(unit.id)?.missingMappings === 0 &&
					coverageByUnit.get(unit.id)?.sourceBindings === unit.observedRawCount,
			) &&
			(checkpoint
				? await hasPostgresPassEquality(collect, verify, checkpoint)
				: hasV3ExactPassEquality(collect, verify));
		const exactV3Publication = exactV3Passes;
		const publicationCandidates = exactV3Publication ? collect : positivePublicationCandidates;
		const userNames = new Map(
			input.scopes.map((scope) => [digest(["jellyfin-user", scope.userId]), scope.userName]),
		);
		const aggregates = new Map<
			string,
			{
				showTmdbId: number;
				seasonNumber: number;
				episodeNumber: number;
				jellyfinId: string;
				title: string;
				watched: boolean;
				names: Set<string>;
				lastWatchedAt: Date | null;
			}
		>();
		for (const row of publicationCandidates) {
			const pause = checkpoint?.();
			if (pause) await pause;
			if (
				!exactV3Publication &&
				isV3Run &&
				ambiguousPositiveCoordinates.size > 0 &&
				ambiguousPositiveCoordinates.has(
					`${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`,
				)
			) {
				// A collision in a different library still contradicts this series'
				// denominator, even if only an unplayed edition has a catalog binding.
				ambiguousPositiveSeriesIds.add(row.seriesId);
				// Collect every participant after discovering all collisions. A
				// selected replay may repeat the first ID rather than introduce it.
				duplicateCoordinateUnitIds.add(row.unitId);
				continue;
			}
			const showTmdbId = mapped.get(
				isV3Run
					? `${scopesByUnitId.get(row.unitId)?.libraryId ?? ""}\u0000${row.seriesId}`
					: row.seriesId,
			);
			// A conflicting or missing parent mapping leaves only that provider
			// coordinate unknown. It cannot erase exact, generation-bound rows
			// for other mapped series in the same current inventory.
			if (showTmdbId === undefined || showTmdbId === null) continue;
			const name = userNames.get(row.userKeyDigest);
			if (!name) return await invalidate("scope-user-binding");
			const key = `${showTmdbId}:${row.seasonNumber}:${row.episodeNumber}`;
			const aggregate = aggregates.get(key) ?? {
				showTmdbId,
				seasonNumber: row.seasonNumber,
				episodeNumber: row.episodeNumber,
				jellyfinId: row.jellyfinId,
				title: row.title,
				watched: false,
				names: new Set<string>(),
				lastWatchedAt: null,
			};
			if (row.jellyfinId.localeCompare(aggregate.jellyfinId) < 0) {
				aggregate.jellyfinId = row.jellyfinId;
				aggregate.title = row.title;
			} else if (
				row.jellyfinId === aggregate.jellyfinId &&
				row.title.localeCompare(aggregate.title) < 0
			) {
				aggregate.title = row.title;
			}
			aggregate.watched ||= row.played;
			if (row.played) aggregate.names.add(name);
			if (
				row.lastPlayedAt &&
				(!aggregate.lastWatchedAt || row.lastPlayedAt > aggregate.lastWatchedAt)
			)
				aggregate.lastWatchedAt = row.lastPlayedAt;
			aggregates.set(key, aggregate);
		}
		if (checkpoint) await checkpoint(true);
		const aggregateRows = [...aggregates.values()];
		type Aggregate = (typeof aggregateRows)[number];
		const compare = (a: Aggregate, b: Aggregate) =>
			a.showTmdbId - b.showTmdbId ||
			a.seasonNumber - b.seasonNumber ||
			a.episodeNumber - b.episodeNumber;
		const ordered = checkpoint
			? await sortJellyfinDisplayRows(aggregateRows, compare, checkpoint)
			: aggregateRows.sort(compare);
		const publishedRows: (Aggregate & { watchedByUsers: string })[] = [];
		const publishedCoordinates = new Set<string>();
		for (const row of ordered) {
			const pause = checkpoint?.();
			if (pause) await pause;
			if (!exactV3Publication && isV3Run && !row.watched) continue;
			publishedRows.push({ ...row, watchedByUsers: JSON.stringify([...row.names].sort()) });
			publishedCoordinates.add(`${row.showTmdbId}\0${row.seasonNumber}\0${row.episodeNumber}`);
		}
		if (ambiguousPositiveCoordinates.size > 0) {
			// Never replace a readable generation with a partial inline set that
			// exceeds both available readers. Prepared V4 has separate storage.
			const needsLargeReader =
				mode === "publish" && publishedRows.length > JELLYFIN_EVIDENCE_MAX_ROWS;
			const readable =
				!needsLargeReader ||
				(checkpoint &&
					inlineEpisodeReaderFor(tx) &&
					(await fitsInlineEpisodeReadBudget(
						{
							instanceId: instance.id,
							connectionGeneration: run.connectionGeneration,
							identityGeneration: run.identityGeneration,
						},
						publishedRows,
						checkpoint,
					)));
			if (publishedRows.length === 0 || !readable)
				return await rejectReplay(
					[...duplicateCoordinateUnitIds],
					"duplicate-publication-candidate",
				);
		}
		if (checkpoint) await checkpoint(true);
		const hasMissingMappings = [...coverageByUnit.values()].some(
			(coverage) => coverage.missingMappings > 0,
		);
		const coverageUnits = [];
		for (const unit of evidenceUnits) {
			const coverage = coverageByUnit.get(unit.id)!;
			const stageCount = stageCounts.get(unit.id)!.combined;
			const duplicateSourceObservations = isV3Run ? unit.observedRawCount - stageCount : 0;
			const pages =
				pageSize === 2_000 || replaySelection.has(unit.id)
					? unit.completedPages
					: Math.max(1, Math.ceil(unit.expectedRawCount! / pageSize));
			// Raw/source counts still describe the complete observed pass. V3's
			// canonical count describes only coordinates admitted to publication.
			const admittedCoordinates = new Set<string>();
			if (isV3Run)
				for (const row of stagesByUnit.get(unit.id) ?? []) {
					const pause = checkpoint?.();
					if (pause) await pause;
					if (
						excludedIds.has(row.jellyfinId) ||
						(ambiguousPositiveCoordinates.size > 0 &&
							ambiguousPositiveCoordinates.has(
								`${row.seriesId}\u0000${row.seasonNumber}\u0000${row.episodeNumber}`,
							))
					)
						continue;
					const tmdbId = mapped.get(
						`${scopesByUnitId.get(unit.id)?.libraryId ?? ""}\0${row.seriesId}`,
					);
					const coordinate = `${tmdbId}\0${row.seasonNumber}\0${row.episodeNumber}`;
					if (publishedCoordinates.has(coordinate)) admittedCoordinates.add(coordinate);
				}
			coverageUnits.push({
				scopeKey: unit.scopeKey,
				expectedRawCount: unit.expectedRawCount,
				pagesAttempted: pages,
				pagesCompleted: pages,
				rawObserved: unit.observedRawCount,
				sourceBindings: coverage.sourceBindings,
				canonicalEntities: isV3Run ? admittedCoordinates.size : coverage.canonicalEntities,
				acceptedSkips: [
					...(coverage.missingMappings > 0
						? [{ reason: "missing-supported-mapping" as const, count: coverage.missingMappings }]
						: []),
					...(duplicateSourceObservations > 0
						? [
								{
									reason: "duplicate-source-observation" as const,
									count: duplicateSourceObservations,
								},
							]
						: []),
				],
				fatalCount: 0,
			});
		}
		const positiveOnly = !exactV3Publication && (isV3Run || hasMissingMappings);
		const receipt = positiveOnly
			? {
					version: 2 as const,
					provider:
						instance.service === "EMBY" ? ("emby_episode" as const) : ("jellyfin_episode" as const),
					attemptStartedAt: input.attempt.attemptedAt.toISOString(),
					observedAt: now.toISOString(),
					evidence: "positive-only" as const,
					units: coverageUnits,
					publishedCanonicalEntities: publishedRows.length,
					domains: [
						{
							domain: "episode-inventory" as const,
							evidence: "positive-only" as const,
							valueSemantics: "lower-bound" as const,
							units: coverageUnits,
							publishedCanonicalEntities: publishedRows.length,
						},
					],
				}
			: {
					version: 1 as const,
					provider:
						instance.service === "EMBY" ? ("emby_episode" as const) : ("jellyfin_episode" as const),
					attemptStartedAt: input.attempt.attemptedAt.toISOString(),
					observedAt: now.toISOString(),
					evidence: "complete" as const,
					units: coverageUnits,
					publishedCanonicalEntities: publishedRows.length,
				};
		const contentFingerprint = checkpoint
			? await fingerprintOrderedPostgresEpisodes(publishedRows, checkpoint)
			: fingerprintJellyfinEpisodeRows(publishedRows);
		const metadata = encodeJellyfinEpisodeGenerationMetadata({
			version: mode === "prepare" ? 4 : exactV3Publication ? 2 : isV3Run ? 3 : isV2Run ? 2 : 1,
			...(mode === "prepare"
				? {
						storage: "generation-scoped" as const,
						sourceVersion: isV3Run ? 3 : isV2Run ? 2 : 1,
					}
				: {}),
			provider: instance.service === "EMBY" ? "emby" : "jellyfin",
			cacheType: "jellyfin_episode",
			publicationLevel: positiveOnly ? "positive-only" : "authoritative",
			completeness: positiveOnly ? "partial" : "complete",
			canonicalizationVersion: 1,
			itemCount: publishedRows.length,
			connectionGeneration: run.connectionGeneration,
			identityGeneration: run.identityGeneration,
			parentLibraryGenerationId: exactV3Publication
				? parentStatus.generationId!
				: (originalParent?.parentLibraryGenerationId ?? parentStatus.generationId),
			parentLibraryMetadataFingerprint: exactV3Publication
				? fingerprintJellyfinLibraryGenerationMetadata(parent.metadata)
				: (originalParent?.parentLibraryMetadataFingerprint ??
					fingerprintJellyfinLibraryGenerationMetadata(parent.metadata)),
			...(mode === "prepare" || isV2Run || isV3Run
				? {
						parentLibraryDependencyFingerprint: exactV3Publication
							? parentDependencyFingerprint
							: isV3Run
								? (originalParent?.parentLibraryDependencyFingerprint ??
									parentDependencyFingerprint)
								: parentDependencyFingerprint,
					}
				: {}),
			...(isV3Run && !exactV3Publication ? { catalogProvenance: originalCatalog } : {}),
			contentFingerprint,
			coverageReceipt: receipt,
		});
		if (checkpoint) await checkpoint(true);
		const nativeProjectionStartedAt = performance.now();
		const cacheGenerationId = mode === "prepare" ? run.id : crypto.randomUUID();
		let nativePublication: NativeWatchPublicationInput | null = null;
		let nativeWatchDiagnostics: NativeWatchProjectionDiagnostics | undefined;
		let scopedNativeWatchDiagnostics: readonly NativeWatchScopedProjectionDiagnostics[] = [];
		const mappedScopes: JellyfinMappedSeriesScope[] | null =
			mode === "prepare" && positiveOnly && instance.service === "JELLYFIN" ? [] : null;
		if (isV3Run && instance.identityStatus === "VERIFIED" && instance.expectedIdentity?.trim()) {
			const scopedRow = (row: JellyfinEpisodeObservationStage): NativeWatchStageRow => ({
				userKeyDigest: row.userKeyDigest,
				libraryId: scopesByUnitId.get(row.unitId)?.libraryId ?? "",
				jellyfinId: row.jellyfinId,
				seriesId: row.seriesId,
				seasonNumber: row.seasonNumber,
				episodeNumber: row.episodeNumber,
				played: row.played,
				playCount: row.playCount,
				lastPlayedAt: row.lastPlayedAt,
			});
			const scopePass = async (rows: typeof stages) => {
				const result: NativeWatchStageRow[] = [];
				for (const row of rows) {
					result.push(scopedRow(row));
					const pause = checkpoint?.();
					if (pause) await pause;
				}
				return result;
			};
			const report = (diagnostics: NativeWatchProjectionDiagnostics) => {
				nativeWatchDiagnostics = diagnostics;
			};
			const reportScopes = (scopes: readonly NativeWatchScopedProjectionDiagnostics[]) => {
				scopedNativeWatchDiagnostics = scopes;
			};
			const candidates = checkpoint
				? await deriveNativeWatchCandidatesCooperatively(
						await scopePass(collect),
						await scopePass(verify),
						checkpoint,
						report,
						reportScopes,
					)
				: deriveNativeWatchCandidates(
						collect.map(scopedRow),
						verify.map(scopedRow),
						report,
						reportScopes,
					);
			if (checkpoint) await checkpoint(true);
			const receipts: NativeWatchScopeReceipt[] = [];
			for (const scope of input.scopes) {
				const userKeyDigest = digest(["jellyfin-user", scope.userId]);
				const matchingUnits = evidenceUnits.filter((unit) => {
					const persisted = scopesByUnitId.get(unit.id);
					return persisted?.userId === scope.userId && persisted.libraryId === scope.libraryId;
				});
				const collectUnit = matchingUnits.find((unit) => unit.phase === "collect");
				const verifyUnit = matchingUnits.find((unit) => unit.phase === "verify");
				const collectRows = collectUnit ? (stagesByUnit.get(collectUnit.id) ?? []) : [];
				const verifyRows = verifyUnit ? (stagesByUnit.get(verifyUnit.id) ?? []) : [];
				const expectedCountsMatch =
					collectUnit !== undefined &&
					verifyUnit !== undefined &&
					collectUnit.expectedRawCount === verifyUnit.expectedRawCount;
				if (mappedScopes) {
					// A complete verification pass can identify the series omitted from
					// collection when the collected identities are a strict subset.
					const collectRepeats = collectUnit && repeatsByUnit.get(collectUnit.id);
					const collectDeficit = (collectUnit?.observedRawCount ?? 0) - collectRows.length;
					const repeatedRows = collectRepeats
						? collectRows.filter((row) => collectRepeats.has(row.jellyfinId))
						: [];
					const allowCollectSubset =
						collectUnit !== undefined &&
						verifyUnit !== undefined &&
						collectUnit.observedRawCount === verifyUnit.observedRawCount &&
						collectDeficit > 0 &&
						collectRepeats !== undefined &&
						collectRepeats.size === repeatedRows.length &&
						repeatedRows.reduce(
							(count, row) => count + collectRepeats.get(row.jellyfinId)!.count,
							0,
						) === collectDeficit &&
						verifyRows.length === verifyUnit.observedRawCount;
					mappedScopes.push({
						userKeyDigest,
						libraryId: scope.libraryId,
						complete:
							matchingUnits.length === 2 &&
							collectUnit !== undefined &&
							verifyUnit !== undefined &&
							(collectRows.length === collectUnit.observedRawCount || allowCollectSubset) &&
							verifyRows.length === verifyUnit.observedRawCount &&
							matchingUnits.every((unit) => !exclusionsByUnit.has(unit.id)) &&
							collectRows.every((row) => !excludedIds.has(row.jellyfinId)) &&
							verifyRows.every((row) => !excludedIds.has(row.jellyfinId)),
						allowCollectSubset,
						conflictingSeriesIds: repeatedRows
							.filter((row) => collectRepeats?.get(row.jellyfinId)?.conflicts)
							.map((row) => row.seriesId),
						collect: collectRows,
						verify: verifyRows,
					});
				}
				const scopeCandidates: NativeWatchStageRow[] = [];
				for (const row of candidates) {
					if (row.userKeyDigest === userKeyDigest && row.libraryId === scope.libraryId)
						scopeCandidates.push(row);
					const pause = checkpoint?.();
					if (pause) await pause;
				}
				const projection = scopedNativeWatchDiagnostics.find(
					(entry) => entry.userKeyDigest === userKeyDigest && entry.libraryId === scope.libraryId,
				);
				const diagnostics = projection?.diagnostics ?? emptyNativeWatchProjectionDiagnostics();
				// Verify-only conflicts disqualify balanced substitutions. Count deficits
				// keep their existing diagnostics and replay eligibility.
				const balancedFullPasses =
					matchingUnits.length === 2 &&
					expectedCountsMatch &&
					collectRows.length === verifyRows.length &&
					collectRows.length === collectUnit?.observedRawCount &&
					verifyRows.length === verifyUnit?.observedRawCount &&
					diagnostics.missingVerifyCoordinates > 0 &&
					diagnostics.missingVerifyCoordinates === diagnostics.verifyOnlyCoordinates;
				const exact =
					matchingUnits.length === 2 &&
					expectedCountsMatch &&
					collectRows.length === collectUnit?.observedRawCount &&
					verifyRows.length === verifyUnit?.observedRawCount &&
					collectRows.length === scopeCandidates.length &&
					verifyRows.length === scopeCandidates.length &&
					!matchingUnits.some((unit) => (exclusionsByUnit.get(unit.id)?.size ?? 0) > 0);
				receipts.push({
					userKeyDigest,
					libraryId: scope.libraryId,
					expectedRawCount: collectUnit?.observedRawCount ?? 0,
					observedRawCount: verifyUnit?.observedRawCount ?? 0,
					exact,
					diagnosticsJson: serializeNativeWatchScopeDiagnostics({
						version: 1,
						...diagnostics,
						conflictedCoordinates:
							diagnostics.conflictedCoordinates +
							(balancedFullPasses ? (projection?.verifyOnlyConflictedCoordinates ?? 0) : 0),
						collectUnits: matchingUnits.filter((unit) => unit.phase === "collect").length,
						verifyUnits: matchingUnits.filter((unit) => unit.phase === "verify").length,
						collectStageRows: collectRows.length,
						verifyStageRows: verifyRows.length,
						expectedCountsMatch,
						excludedRows: matchingUnits.reduce(
							(count, unit) => count + (exclusionsByUnit.get(unit.id)?.size ?? 0),
							0,
						),
					}),
					contentFingerprint: checkpoint
						? await fingerprintNativeWatchScope(scopeCandidates, checkpoint)
						: digest(
								scopeCandidates.map((row) => [
									row.jellyfinId,
									row.seriesId,
									row.seasonNumber,
									row.episodeNumber,
									row.played,
									row.playCount,
									row.lastPlayedAt?.toISOString() ?? null,
								]),
							),
				});
			}
			nativePublication = {
				instanceId: instance.id,
				runId: run.id,
				cacheGenerationId,
				connectionGeneration: run.connectionGeneration,
				identityGeneration: run.identityGeneration,
				observedAt: now,
				expectedScopeCount: input.scopes.length,
				candidates,
				receipts,
			};
		}
		const mappedSeriesProgress =
			mappedScopes?.length && originalCatalog && currentCatalog
				? deriveJellyfinMappedSeriesProgress({
						bindings: retainCurrentJellyfinMappedSeriesBindings(
							originalCatalog.bindings,
							currentCatalog.bindings,
						).filter(({ seriesId }) => !ambiguousPositiveSeriesIds.has(seriesId)),
						scopes: mappedScopes,
						conflictingPlayIds,
					})
				: undefined;
		const nativeProjectionFinishedAt = performance.now();
		const replayEligible =
			input.allowScopeReplay &&
			(await findJellyfinEpisodeReplayReservation(tx, run, input.scopes, nativePublication, now));
		if (mode === "prepare" || replayEligible) {
			const prepared: ReadyJellyfinEpisodeRun = {
				kind: "ready" as const,
				authority: {
					instanceId: instance.id,
					userId: input.userId,
					runId: run.id,
					authorityKey: run.authorityKey,
					parentGenerationId: run.parentGenerationId,
					targetDigest: run.targetDigest,
					completedUnits: run.completedUnits,
					completedWork: run.completedWork,
					totalUnits: run.totalUnits,
					totalWork: run.totalWork,
					connectionGeneration: run.connectionGeneration,
					identityGeneration: run.identityGeneration,
				},
				observedAt: now,
				cacheGenerationId,
				publishedRows,
				coveredShowTmdbIds: positiveOnly
					? null
					: [...new Set([...mapped.values()].filter((id): id is number => id !== null))].sort(
							(left, right) => left - right,
						),
				...(mappedSeriesProgress?.size && { mappedSeriesProgress }),
				contentFingerprint,
				generationMetadata: metadata,
				nativePublication,
				attempt: input.attempt,
				scopesFingerprint: digest(input.scopes),
				unitFingerprint: finalizationUnitFingerprint(run.units),
				priorCacheGenerationId: status.generationId,
				parentStatus: {
					generationId: parentStatus.generationId!,
					generationMetadata: parentStatus.generationMetadata,
					lastRefreshedAt: parentStatus.lastRefreshedAt!,
					itemCount: parentStatus.itemCount,
				},
				statusId: status.id,
			};
			if (mode === "prepare") {
				const preparedAt = performance.now();
				try {
					const ms = (duration: number) => Math.max(0, Math.round(duration));
					input.recordTiming?.(
						{
							authorityMs: ms(stageLoadStartedAt - startedAt),
							stageLoadMs: ms(stageLoadedAt - stageLoadStartedAt),
							computeMs: ms(preparedAt - stageLoadedAt),
							episodeWriteMs: 0,
							nativeProjectionMs: ms(nativeProjectionFinishedAt - nativeProjectionStartedAt),
							nativeWatchWriteMs: 0,
							totalMs: ms(preparedAt - startedAt),
							stageRows: stages.length,
							nativeCandidates: nativePublication?.candidates.length ?? 0,
							...(nativeWatchDiagnostics ? { nativeWatchDiagnostics } : {}),
						},
						preparedAt - startedAt,
					);
				} catch {
					// Diagnostics cannot replace otherwise valid prepared evidence.
				}
				return replayEligible ? { ...prepared, replayEligible: true as const } : prepared;
			}
			if (input.transaction && (await reserveJellyfinEpisodeScopeReplay(tx, input, prepared)))
				return { published: false, itemCount: 0, replayReserved: true as const };
		}
		const computeFinishedAt = performance.now();
		const verifiedInline = instance.service === "JELLYFIN" && nativePublication !== null;
		const postgres =
			verifiedInline &&
			input.transaction !== undefined &&
			canUsePostgresPublication(tx, input.databaseUrl, process.env.DATABASE_URL);
		if (postgresV3 && !postgres) throw new Error("PostgreSQL publication binding changed");
		checkCancellation?.();
		const recordObservation = postgres && exactV3Publication;
		if (verifiedInline && nativePublication)
			input.onInlineProposal?.({
				identityFingerprint: digest(instance.expectedIdentity),
				successAt: (recordObservation ? now : input.attempt.attemptedAt).getTime(),
				receiptFingerprint: inlineReceiptFingerprint(nativePublication.receipts),
				generationId: cacheGenerationId,
				metadata,
				watchCount: nativePublication.candidates.length,
				scopeCount: nativePublication.expectedScopeCount,
			});
		await input.testHooks?.beforePublish?.(tx);
		checkCancellation?.();
		await tx.jellyfinEpisodeCache.deleteMany({ where: { instanceId: instance.id } });
		if (postgres) {
			await writePostgresEpisodes(
				tx,
				{
					instanceId: instance.id,
					connectionGeneration: run.connectionGeneration,
					identityGeneration: run.identityGeneration,
				},
				publishedRows,
			);
		} else {
			for (
				let start = 0;
				start < publishedRows.length;
				start += JELLYFIN_CACHE_PUBLICATION_CHUNK_SIZE
			) {
				const chunk = publishedRows.slice(start, start + JELLYFIN_CACHE_PUBLICATION_CHUNK_SIZE);
				await tx.jellyfinEpisodeCache.createMany({
					data: chunk.map((row) => ({
						instanceId: instance.id,
						showTmdbId: row.showTmdbId,
						seasonNumber: row.seasonNumber,
						episodeNumber: row.episodeNumber,
						jellyfinId: row.jellyfinId,
						title: row.title,
						watched: row.watched,
						watchedByUsers: row.watchedByUsers,
						lastWatchedAt: row.lastWatchedAt,
						connectionGeneration: run.connectionGeneration,
						identityGeneration: run.identityGeneration,
					})),
				});
			}
		}
		const statusUpdated = await tx.cacheRefreshStatus.updateMany({
			where: {
				id: status.id,
				instanceId: instance.id,
				cacheType: "jellyfin_episode",
				lastAttemptAt: status.lastAttemptAt,
				lastAttemptResult: status.lastAttemptResult,
				connectionGeneration: run.connectionGeneration,
				identityGeneration: run.identityGeneration,
			},
			data: {
				// The claim still compares the original start and marker. A successful
				// generation reports the observation time, with its start in the receipt.
				...(recordObservation && { lastAttemptAt: now }),
				lastRefreshedAt: now,
				lastResult: "success",
				lastErrorMessage: null,
				itemCount: publishedRows.length,
				generationId: cacheGenerationId,
				generationMetadata: metadata,
				lastAttemptResult: "success",
				lastAttemptErrorMessage: null,
				connectionGeneration: run.connectionGeneration,
				identityGeneration: run.identityGeneration,
			},
		});
		if (statusUpdated.count !== 1) throw new Error("Jellyfin episode publication was superseded");
		await input.testHooks?.afterPublish?.(tx);
		checkCancellation?.();
		const completed = await tx.providerObservationRun.updateMany({
			where: {
				id: run.id,
				state: "running",
				activeSlotKey: { not: null },
				authorityKey: run.authorityKey,
				parentGenerationId: run.parentGenerationId,
				targetDigest: run.targetDigest,
				connectionGeneration: run.connectionGeneration,
				identityGeneration: run.identityGeneration,
				completedUnits: run.completedUnits,
				completedWork: run.completedWork,
			},
			data: { state: "complete", activeSlotKey: null, completedAt: now, nextAttemptAt: null },
		});
		if (completed.count !== 1) throw new Error("Jellyfin episode finalization was superseded");
		const episodeWrittenAt = performance.now();
		const nativeCandidates = nativePublication?.candidates.length ?? 0;
		let nativeWriteStartedAt: number | null = null;
		let nativeWriteFinishedAt: number | null = null;
		if (nativePublication) {
			nativeWriteStartedAt = performance.now();
			await publishNativeWatchGeneration(tx, nativePublication, postgres);
			nativeWriteFinishedAt = performance.now();
		}
		const nativeWatchWrittenAt = performance.now();
		try {
			const ms = (duration: number) => Math.max(0, Math.round(duration));
			input.recordTiming?.(
				{
					authorityMs: ms(stageLoadStartedAt - startedAt),
					stageLoadMs: ms(stageLoadedAt - stageLoadStartedAt),
					computeMs: ms(computeFinishedAt - stageLoadedAt),
					episodeWriteMs: ms(episodeWrittenAt - computeFinishedAt),
					nativeProjectionMs: ms(nativeProjectionFinishedAt - nativeProjectionStartedAt),
					nativeWatchWriteMs: ms(
						nativeWriteStartedAt === null || nativeWriteFinishedAt === null
							? 0
							: nativeWriteFinishedAt - nativeWriteStartedAt,
					),
					totalMs: ms(nativeWatchWrittenAt - startedAt),
					stageRows: stages.length,
					nativeCandidates,
					...(nativeWatchDiagnostics ? { nativeWatchDiagnostics } : {}),
				},
				nativeWatchWrittenAt - startedAt,
			);
		} catch {
			// A diagnostic sink must never replace an otherwise valid publication.
		}
		// These rows cease to be authoritative as soon as the cache and native-watch
		// pointers commit. Reclaim them in bounded post-commit batches so a large
		// provider inventory cannot hold SQLite's write lock through health checks.
		return {
			published: true,
			itemCount: publishedRows.length,
		};
	};
	if (mode === "prepare") return await finalize(input.prisma);
	if (input.transaction) {
		const result = await finalize(input.transaction);
		// Also roll back cancellation during the final chunks or a replay reservation.
		checkCancellation?.();
		return result;
	}
	return await input.prisma.$transaction(finalize);
}

export async function prepareJellyfinEpisodeRun(
	input: Omit<FinalizeJellyfinEpisodeRunInput, "transaction">,
): Promise<PreparedJellyfinEpisodeRun> {
	return (await evaluateJellyfinEpisodeRun(input, "prepare")) as PreparedJellyfinEpisodeRun;
}

/** A historical read recognizes the winning publication. Attributing a lost
 * inline reply to this writer additionally requires its unique proposal. */
export async function readCompletedJellyfinEpisodePublication(
	prisma: PrismaClient,
	input: {
		userId: string;
		instanceId: string;
		runId: string;
		attempt: ProviderCacheRefreshAttempt;
		inlineV3?: true;
		proposal?: InlineEpisodeProposal;
	},
): Promise<number | null> {
	if (!input.userId.trim() || !input.instanceId.trim() || !input.runId.trim()) return null;
	return await withIsolatedRuntimePrismaReadTransaction(
		prisma,
		async (tx) => {
			const instance = await tx.serviceInstance.findFirst({
				where: {
					id: input.instanceId,
					userId: input.userId,
					enabled: true,
					service: { in: ["JELLYFIN", "EMBY"] },
					identityStatus: "VERIFIED",
				},
				select: {
					service: true,
					expectedIdentity: true,
					connectionGeneration: true,
					identityGeneration: true,
				},
			});
			if (!instance?.expectedIdentity?.trim()) return null;
			const run = await tx.providerObservationRun.findFirst({
				where: {
					id: input.runId,
					instanceId: input.instanceId,
					provider: "jellyfin_episode",
					cacheType: "jellyfin_episode",
					state: "complete",
					connectionGeneration: instance.connectionGeneration,
					identityGeneration: instance.identityGeneration,
				},
				select: {
					id: true,
					activeSlotKey: true,
					targetCount: true,
					completedAt: true,
					totalUnits: true,
					completedUnits: true,
					totalWork: true,
					completedWork: true,
				},
			});
			if (!run) return null;
			const status = await tx.cacheRefreshStatus.findUnique({
				where: {
					instanceId_cacheType: {
						instanceId: input.instanceId,
						cacheType: "jellyfin_episode",
					},
				},
				select: {
					generationId: true,
					generationMetadata: true,
					lastResult: true,
					lastAttemptResult: true,
					lastAttemptAt: true,
					lastRefreshedAt: true,
					lastErrorMessage: true,
					lastAttemptErrorMessage: true,
					itemCount: true,
					connectionGeneration: true,
					identityGeneration: true,
				},
			});
			const pointer = await tx.jellyfinNativeWatchPublication.findUnique({
				where: { instanceId: input.instanceId },
				select: {
					activeRunId: true,
					activeCacheGenerationId: true,
					activeExpectedScopeCount: true,
					activeObservedAt: true,
					connectionGeneration: true,
					identityGeneration: true,
				},
			});
			const decoded = decodeJellyfinEpisodeGenerationMetadata(status?.generationMetadata);
			if (
				!status ||
				!decoded.ok ||
				status.lastResult !== "success" ||
				status.lastAttemptResult !== "success" ||
				status.connectionGeneration !== instance.connectionGeneration ||
				status.identityGeneration !== instance.identityGeneration
			)
				return null;
			const started = input.attempt.attemptedAt.getTime();
			if (input.inlineV3) {
				const metadata = decoded.metadata;
				const observed = status.lastRefreshedAt.getTime();
				const proposal = input.proposal;
				if (
					(metadata.version !== 2 && metadata.version !== 3) ||
					metadata.provider !== (instance.service === "JELLYFIN" ? "jellyfin" : "emby") ||
					!status.generationId?.trim() ||
					status.lastErrorMessage !== null ||
					status.lastAttemptErrorMessage !== null ||
					run.activeSlotKey !== null ||
					run.completedAt?.getTime() !== observed ||
					run.completedUnits !== run.totalUnits ||
					run.completedWork !== run.totalWork ||
					!Number.isFinite(started) ||
					!Number.isFinite(observed) ||
					started > observed ||
					metadata.coverageReceipt.attemptStartedAt !== input.attempt.attemptedAt.toISOString() ||
					metadata.coverageReceipt.observedAt !== status.lastRefreshedAt.toISOString() ||
					metadata.itemCount !== status.itemCount ||
					metadata.connectionGeneration !== instance.connectionGeneration ||
					metadata.identityGeneration !== instance.identityGeneration ||
					pointer?.activeRunId !== run.id ||
					pointer.activeCacheGenerationId !== status.generationId ||
					pointer.connectionGeneration !== instance.connectionGeneration ||
					pointer.identityGeneration !== instance.identityGeneration ||
					pointer.activeObservedAt.getTime() !== observed ||
					pointer.activeExpectedScopeCount * 2 !== run.totalUnits ||
					pointer.activeExpectedScopeCount !== run.targetCount ||
					run.totalWork !== run.targetCount ||
					metadata.coverageReceipt.units.length !== run.totalUnits ||
					(proposal &&
						(proposal.identityFingerprint !== digest(instance.expectedIdentity) ||
							proposal.successAt !== status.lastAttemptAt?.getTime() ||
							proposal.generationId !== status.generationId ||
							proposal.metadata !== status.generationMetadata ||
							proposal.scopeCount !== pointer.activeExpectedScopeCount))
				)
					return null;
				// Older successful statuses kept the start. Both shapes are bound above to
				// the same decoded receipt, completed run and active publication.
				const recorded = status.lastAttemptAt?.getTime();
				if (recorded !== observed && recorded !== started) return null;
				const scope = { instanceId: input.instanceId, runId: run.id };
				const published = {
					...scope,
					connectionGeneration: instance.connectionGeneration,
					identityGeneration: instance.identityGeneration,
					observedAt: status.lastRefreshedAt,
				};
				const receipts = await tx.jellyfinNativeWatchScopeReceipt.findMany({
					where: published,
					take: pointer.activeExpectedScopeCount + 1,
					select: {
						userKeyDigest: true,
						libraryId: true,
						expectedRawCount: true,
						observedRawCount: true,
						exact: true,
						contentFingerprint: true,
					},
				});
				if (
					receipts.length !== pointer.activeExpectedScopeCount ||
					(await tx.jellyfinNativeWatchScopeReceipt.count({ where: scope })) !== receipts.length ||
					(proposal && inlineReceiptFingerprint(receipts) !== proposal.receiptFingerprint) ||
					(await tx.jellyfinEpisodeCache.count({ where: { instanceId: input.instanceId } })) !==
						status.itemCount ||
					(await tx.jellyfinEpisodeCache.count({
						where: {
							instanceId: input.instanceId,
							connectionGeneration: instance.connectionGeneration,
							identityGeneration: instance.identityGeneration,
						},
					})) !== status.itemCount
				)
					return null;
				// Exact historical receipts also identify the number of native rows.
				// A partial generation must never infer missing rows as unwatched.
				const exact = receipts.every(
					(entry) => entry.exact && entry.expectedRawCount === entry.observedRawCount,
				);
				const expectedWatches = exact
					? receipts.reduce((n, entry) => n + entry.observedRawCount, 0)
					: proposal?.watchCount;
				if (
					expectedWatches !== undefined &&
					((proposal && expectedWatches !== proposal.watchCount) ||
						(await tx.jellyfinNativeWatchRow.count({ where: scope })) !== expectedWatches ||
						(await tx.jellyfinNativeWatchRow.count({ where: published })) !== expectedWatches)
				)
					return null;
				return status.itemCount;
			}
			if (status.lastAttemptAt?.getTime() !== started) return null;
			const preparation = await tx.jellyfinEpisodePreparation.findUnique({
				where: { runId: input.runId },
				select: {
					instanceId: true,
					generationId: true,
					state: true,
					expectedRowCount: true,
				},
			});
			return status.generationId === input.runId &&
				decoded.metadata.version === 4 &&
				(decoded.metadata.sourceVersion !== 3 ||
					(pointer?.activeRunId === input.runId &&
						pointer.activeCacheGenerationId === input.runId)) &&
				preparation?.instanceId === input.instanceId &&
				preparation.generationId === input.runId &&
				preparation.state === "published" &&
				preparation.expectedRowCount === status.itemCount
				? status.itemCount
				: null;
		},
		input.inlineV3 ? { isolationLevel: "Serializable" } : undefined,
	);
}

export async function finalizeJellyfinEpisodeRun(input: FinalizeJellyfinEpisodeRunInput): Promise<{
	published: boolean;
	itemCount: number;
	replayReserved?: true;
	replayFallback?: true;
	replayPending?: true;
}> {
	return (await evaluateJellyfinEpisodeRun(input, "publish")) as {
		published: boolean;
		itemCount: number;
		replayReserved?: true;
		replayFallback?: true;
		replayPending?: true;
	};
}

type ReadyJellyfinEpisodeRun = Extract<PreparedJellyfinEpisodeRun, { kind: "ready" }>;

async function readCurrentPreparedJellyfinEpisodeRun(
	tx: Prisma.TransactionClient,
	input: FinalizeJellyfinEpisodeRunInput,
	prepared: ReadyJellyfinEpisodeRun,
	now: Date,
	reportRefusal?: (reason: JellyfinEpisodeFinalizerGuardReason) => void,
) {
	const refuse = (reason: JellyfinEpisodeFinalizerGuardReason) => {
		reportFinalizerGuardRefusal(reportRefusal, reason);
		return null;
	};
	const authority = prepared.authority;
	if (
		input.userId !== authority.userId ||
		input.instance.id !== authority.instanceId ||
		input.runId !== authority.runId ||
		!input.scopes ||
		!input.attempt ||
		digest(input.scopes) !== prepared.scopesFingerprint ||
		input.attempt.attemptedAt.getTime() !== prepared.attempt.attemptedAt.getTime() ||
		input.attempt.resultMarker !== prepared.attempt.resultMarker ||
		!Number.isFinite(now.getTime())
	)
		return refuse("input-binding");
	const instance = await tx.serviceInstance.findFirst({
		where: {
			id: authority.instanceId,
			userId: authority.userId,
			enabled: true,
			service: { in: ["JELLYFIN", "EMBY"] },
			identityStatus: "VERIFIED",
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
		select: { expectedIdentity: true },
	});
	const run = await tx.providerObservationRun.findFirst({
		where: {
			id: authority.runId,
			instanceId: authority.instanceId,
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			state: "running",
			activeSlotKey: { not: null },
			authorityKey: authority.authorityKey,
			parentGenerationId: authority.parentGenerationId,
			targetDigest: authority.targetDigest,
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
		include: { units: true },
	});
	if (!instance?.expectedIdentity?.trim()) return refuse("service-identity");
	if (!run) return refuse("run-authority");
	if (
		run.completedUnits !== authority.completedUnits ||
		run.completedWork !== authority.completedWork ||
		run.totalUnits !== authority.totalUnits ||
		run.totalWork !== authority.totalWork ||
		run.completedUnits !== run.totalUnits ||
		run.completedWork !== run.totalWork ||
		run.units.length !== run.totalUnits ||
		run.units.some((unit) => unit.state !== "complete") ||
		settledJellyfinReplaySelection(run.units) === null ||
		finalizationUnitFingerprint(run.units) !== prepared.unitFingerprint
	)
		return refuse("run-completeness");
	const status = await tx.cacheRefreshStatus.findUnique({
		where: {
			instanceId_cacheType: { instanceId: authority.instanceId, cacheType: "jellyfin_episode" },
		},
	});
	if (
		!status ||
		status.id !== prepared.statusId ||
		status.lastAttemptAt?.getTime() !== prepared.attempt.attemptedAt.getTime() ||
		status.lastAttemptResult !== prepared.attempt.resultMarker ||
		status.generationId !== prepared.priorCacheGenerationId ||
		status.connectionGeneration !== authority.connectionGeneration ||
		status.identityGeneration !== authority.identityGeneration
	)
		return refuse("attempt-binding");
	const parentStatus = await tx.cacheRefreshStatus.findUnique({
		where: { instanceId_cacheType: { instanceId: authority.instanceId, cacheType: "jellyfin" } },
	});
	if (
		parentStatus?.lastResult !== "success" ||
		parentStatus.lastAttemptResult !== "success" ||
		parentStatus.generationId !== prepared.parentStatus.generationId ||
		parentStatus.generationMetadata !== prepared.parentStatus.generationMetadata ||
		parentStatus.lastRefreshedAt?.getTime() !== prepared.parentStatus.lastRefreshedAt.getTime() ||
		parentStatus.lastAttemptAt?.getTime() !== parentStatus.lastRefreshedAt?.getTime() ||
		parentStatus.itemCount !== prepared.parentStatus.itemCount ||
		parentStatus.connectionGeneration !== authority.connectionGeneration ||
		parentStatus.identityGeneration !== authority.identityGeneration
	)
		return refuse("parent-publication");
	if (
		now.getTime() - prepared.parentStatus.lastRefreshedAt.getTime() >
			JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS ||
		prepared.parentStatus.lastRefreshedAt.getTime() > now.getTime()
	)
		return refuse("parent-age");
	return { run, status };
}

function hasReplayablePaginationDrift(receipt: NativeWatchPublicationInput["receipts"][number]) {
	const diagnostics = parseNativeWatchScopeDiagnostics(receipt.diagnosticsJson);
	if (receipt.exact || diagnostics === null) return false;
	const cleanPasses =
		diagnostics.collectUnits === 1 &&
		diagnostics.verifyUnits === 1 &&
		diagnostics.invalidCollectRows === 0 &&
		diagnostics.invalidVerifyRows === 0 &&
		diagnostics.conflictedCoordinates === 0 &&
		diagnostics.changedObservationCoordinates === 0 &&
		diagnostics.excludedRows === 0 &&
		receipt.expectedRawCount <= JELLYFIN_EPISODE_MAX_SCOPE_ROWS &&
		receipt.observedRawCount <= JELLYFIN_EPISODE_MAX_SCOPE_ROWS &&
		diagnostics.collectStageRows <= receipt.expectedRawCount &&
		diagnostics.verifyStageRows <= receipt.observedRawCount;
	if (!cleanPasses) return false;
	if (
		!diagnostics.expectedCountsMatch ||
		diagnostics.collectStageRows < receipt.expectedRawCount ||
		diagnostics.verifyStageRows < receipt.observedRawCount
	)
		return true;
	// Two full passes can count the same number of items while observing
	// different coordinates. Only a clean substitution can request a replay.
	return (
		receipt.expectedRawCount === receipt.observedRawCount &&
		diagnostics.duplicateCollectCoordinates === 0 &&
		diagnostics.duplicateVerifyCoordinates === 0 &&
		diagnostics.missingVerifyCoordinates > 0 &&
		diagnostics.missingVerifyCoordinates === diagnostics.verifyOnlyCoordinates
	);
}

async function findJellyfinEpisodeReplayReservation(
	tx: Prisma.TransactionClient,
	run: {
		id: string;
		createdAt: Date;
		parentGenerationId: string | null;
		units: ProviderObservationUnit[];
	},
	scopes: readonly JellyfinEpisodeScope[],
	nativePublication: NativeWatchPublicationInput | null,
	now: Date,
) {
	if (!run.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX)) return null;
	const eligibleReceipts = nativePublication?.receipts.filter(hasReplayablePaginationDrift);
	if (!eligibleReceipts?.length) return null;

	const startedMs = run.createdAt.getTime();
	const deadlineMs = startedMs + JELLYFIN_EPISODE_REPLAY_RUN_BUDGET_MS;
	if (!Number.isSafeInteger(deadlineMs) || now.getTime() < startedMs || now.getTime() >= deadlineMs)
		return null;

	const unitsByScopeKey = new Map(run.units.map((unit) => [unit.scopeKey, unit]));
	for (const scope of scopes) {
		const collect = unitsByScopeKey.get(`collect:${scope.userId}:${scope.libraryId}`);
		const verify = unitsByScopeKey.get(`verify:${scope.userId}:${scope.libraryId}`);
		if (
			collect?.phase !== "collect" ||
			verify?.phase !== "verify" ||
			collect.scopeDigest !== scopeDigest("collect", scope) ||
			verify.scopeDigest !== scopeDigest("verify", scope) ||
			collect.jellyfinReplayState !== null ||
			verify.jellyfinReplayState !== null
		)
			continue;
		const userKeyDigest = digest(["jellyfin-user", scope.userId]);
		if (
			!eligibleReceipts.some(
				(receipt) =>
					receipt.userKeyDigest === userKeyDigest && receipt.libraryId === scope.libraryId,
			)
		)
			continue;
		// Deduplicated stage rows retain only the first watch flag. A repeat
		// sidecar can disqualify the scope even when both staged passes agree.
		const conflictingRepeat = await tx.jellyfinEpisodeObservationExclusion.findFirst({
			where: {
				runId: run.id,
				unitId: { in: [collect.id, verify.id] },
				reason: { startsWith: "repeated-episode:", endsWith: ":conflicts" },
			},
			select: { id: true },
		});
		if (conflictingRepeat) continue;
		const originalRows = run.units.reduce((sum, unit) => sum + unit.observedRawCount, 0);
		const replayRows = await tx.jellyfinEpisodeObservationStage.count({
			where: { runId: run.id, pass: { in: JELLYFIN_EPISODE_REPLAY_PASSES } },
		});
		const rowBudget = Math.min(
			2 * JELLYFIN_EPISODE_MAX_SCOPE_ROWS,
			MAX_JELLYFIN_FINALIZER_STAGE_ROWS - originalRows - replayRows,
		);
		if (rowBudget < 2) return null;
		const replay: JellyfinEpisodeReplayState = {
			version: 1,
			collectUnitId: collect.id,
			state: "collecting",
			rowBudget,
			deadlineMs,
			completedPages: 0,
			cursor: 0,
			expectedRawCount: null,
			collectRawCount: null,
			lease: null,
		};
		return { verify, replay };
	}
	return null;
}

/** Called inside the provider publication authority lock before staging a generation. */
export async function reserveJellyfinEpisodeScopeReplay(
	tx: Prisma.TransactionClient,
	input: FinalizeJellyfinEpisodeRunInput,
	prepared: ReadyJellyfinEpisodeRun,
): Promise<boolean> {
	if (!input.scopes) return false;
	const now = input.testHooks?.commitClock?.() ?? new Date();
	const current = await readCurrentPreparedJellyfinEpisodeRun(tx, input, prepared, now);
	if (!current) return false;
	const reservation = await findJellyfinEpisodeReplayReservation(
		tx,
		current.run,
		input.scopes,
		prepared.nativePublication,
		now,
	);
	if (!reservation) return false;
	const { verify, replay } = reservation;
	const reserved = await tx.providerObservationUnit.updateMany({
		where: {
			id: verify.id,
			runId: verify.runId,
			phase: "verify",
			state: "complete",
			jellyfinReplayState: null,
		},
		data: { jellyfinReplayState: JSON.stringify(replay), updatedAt: verify.updatedAt },
	});
	return reserved.count === 1;
}

type JellyfinEpisodeReplayInput = {
	prisma: PrismaClient;
	authority: ProviderPublicationAuthority;
	attempt: ProviderCacheRefreshAttempt;
	runId: string;
	catalogKey: string;
	scopes: readonly JellyfinEpisodeScope[];
	cleanupRunClaimToken?: string;
};

type JellyfinEpisodeReplayClaim = {
	token: string;
	verifyUnitId: string;
	phase: "collect" | "verify";
	scope: JellyfinEpisodeScope;
	pageSize: JellyfinEpisodePageSize;
	cursor: number;
	untilMs: number;
};

type ActiveJellyfinEpisodeReplay = Extract<
	JellyfinEpisodeReplayState,
	{ state: "collecting" | "verifying" }
>;

function findActiveReplayUnit(units: readonly ProviderObservationUnit[]) {
	let active: { verify: ProviderObservationUnit; replay: ActiveJellyfinEpisodeReplay } | null =
		null;
	for (const verify of units) {
		if (verify.jellyfinReplayState == null) continue;
		const replay = decodeJellyfinEpisodeReplayState(verify.jellyfinReplayState);
		if (!replay || verify.phase !== "verify" || verify.state !== "complete") return null;
		if (replay.state !== "collecting" && replay.state !== "verifying") continue;
		if (active) return null;
		active = { verify, replay };
	}
	return active;
}

async function currentJellyfinEpisodeReplay(
	tx: Prisma.TransactionClient,
	input: JellyfinEpisodeReplayInput,
) {
	const { authority, attempt } = input;
	const run = await tx.providerObservationRun.findFirst({
		where: {
			id: input.runId,
			instanceId: authority.id,
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			state: "running",
			activeSlotKey: { not: null },
			parentGenerationId: input.catalogKey,
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
		include: { units: { where: { jellyfinReplayState: { not: null } } } },
	});
	if (!run || run.completedUnits !== run.totalUnits || run.completedWork !== run.totalWork)
		return null;

	const active = findActiveReplayUnit(run.units);
	if (!active) return null;
	const { verify, replay } = active;
	const status = await tx.cacheRefreshStatus.findFirst({
		where: {
			instanceId: authority.id,
			cacheType: "jellyfin_episode",
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
			lastAttemptAt: attempt.attemptedAt,
			lastAttemptResult: attempt.resultMarker,
		},
		select: { id: true },
	});
	if (!status) return null;

	const scope = input.scopes.find(
		(candidate) => scopeDigest("verify", candidate) === verify.scopeDigest,
	);
	const verifyScope = parseScope(verify.scopePayload);
	if (!scope || verifyScope?.userId !== scope.userId || verifyScope.libraryId !== scope.libraryId)
		return null;
	const collect = await tx.providerObservationUnit.findFirst({
		where: {
			id: replay.collectUnitId,
			runId: run.id,
			phase: "collect",
			state: "complete",
			scopeDigest: scopeDigest("collect", scope),
			jellyfinReplayState: null,
		},
	});
	const collectScope = parseScope(collect?.scopePayload ?? null);
	const pageSize = jellyfinEpisodePageSizeFromPayload(verify.scopePayload);
	if (
		!collect ||
		collectScope?.userId !== scope.userId ||
		collectScope.libraryId !== scope.libraryId ||
		pageSize === null ||
		jellyfinEpisodePageSizeFromPayload(collect.scopePayload) !== pageSize
	)
		return null;
	return { verify, replay, scope, pageSize };
}

async function updateJellyfinEpisodeReplay(
	tx: Prisma.TransactionClient,
	verify: ProviderObservationUnit,
	replay: JellyfinEpisodeReplayState,
): Promise<void> {
	const updated = await tx.providerObservationUnit.updateMany({
		where: {
			id: verify.id,
			runId: verify.runId,
			phase: "verify",
			state: "complete",
			jellyfinReplayState: verify.jellyfinReplayState,
		},
		data: { jellyfinReplayState: JSON.stringify(replay), updatedAt: verify.updatedAt },
	});
	if (updated.count !== 1) throw new Error("Jellyfin episode replay was superseded");
}

function ownsJellyfinEpisodeReplay(input: JellyfinEpisodeReplayInput): boolean {
	return (
		input.authority.service === "JELLYFIN" &&
		input.catalogKey.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX) &&
		input.attempt.resultMarker.startsWith("in_progress:")
	);
}

function originalJellyfinReplay(
	replay: ActiveJellyfinEpisodeReplay,
	reason: Extract<JellyfinEpisodeReplayState, { state: "original" }>["reason"],
): JellyfinEpisodeReplayState {
	return { version: 1, collectUnitId: replay.collectUnitId, state: "original", reason };
}

/** A read probe avoids taking the publication write lock on ordinary, complete runs. */
export async function hasActiveJellyfinEpisodeReplay(
	input: JellyfinEpisodeReplayInput,
	transaction?: Prisma.TransactionClient,
): Promise<boolean> {
	if (!ownsJellyfinEpisodeReplay(input)) return false;
	if (transaction) return (await currentJellyfinEpisodeReplay(transaction, input)) !== null;
	return await withIsolatedRuntimePrismaReadTransaction(
		input.prisma,
		async (tx) => (await currentJellyfinEpisodeReplay(tx, input)) !== null,
	);
}

/** Establish the only token that may advance the current replay cursor. */
export async function claimJellyfinEpisodeReplayPage(
	input: JellyfinEpisodeReplayInput,
	clock?: Date,
): Promise<
	| { kind: "none" | "unavailable" | "fallback" }
	| { kind: "busy"; untilMs: number }
	| { kind: "claimed"; claim: JellyfinEpisodeReplayClaim }
> {
	if (!ownsJellyfinEpisodeReplay(input)) return { kind: "unavailable" };
	const result = await withCurrentProviderPublicationAuthority(
		input.prisma,
		input.authority,
		async (tx) => {
			const current = await currentJellyfinEpisodeReplay(tx, input);
			if (!current) return { kind: "none" } as const;
			const { verify, replay, scope, pageSize } = current;
			const nowMs = (clock ?? new Date()).getTime();
			if (!Number.isFinite(nowMs)) return { kind: "unavailable" } as const;
			if (nowMs >= replay.deadlineMs) {
				await updateJellyfinEpisodeReplay(tx, verify, originalJellyfinReplay(replay, "deadline"));
				return { kind: "fallback" } as const;
			}
			if (replay.lease && replay.lease.untilMs > nowMs)
				return { kind: "busy", untilMs: replay.lease.untilMs } as const;
			const token = randomUUID();
			const untilMs = Math.min(nowMs + JELLYFIN_EPISODE_REPLAY_LEASE_MS, replay.deadlineMs);
			await updateJellyfinEpisodeReplay(tx, verify, { ...replay, lease: { token, untilMs } });
			return {
				kind: "claimed",
				claim: {
					token,
					untilMs,
					verifyUnitId: verify.id,
					phase: replay.state === "collecting" ? "collect" : "verify",
					scope,
					pageSize,
					cursor: replay.cursor,
				},
			} as const;
		},
		{ cleanupRunClaimToken: input.cleanupRunClaimToken },
	);
	return result.matched ? result.value : { kind: "unavailable" };
}

function replayRowsMatch(
	before: Prisma.JellyfinEpisodeObservationStageCreateManyInput,
	after:
		| Pick<
				JellyfinEpisodeObservationStage,
				"seriesId" | "seasonNumber" | "episodeNumber" | "played" | "playCount" | "lastPlayedAt"
		  >
		| undefined,
): boolean {
	return (
		after !== undefined &&
		before.seriesId === after.seriesId &&
		before.seasonNumber === after.seasonNumber &&
		before.episodeNumber === after.episodeNumber &&
		before.played === after.played &&
		before.playCount === after.playCount &&
		(before.lastPlayedAt instanceof Date ? before.lastPlayedAt.getTime() : undefined) ===
			after.lastPlayedAt?.getTime()
	);
}

/** Finish a counted page or abandon this pair, atomically with the cursor update. */
export async function stageJellyfinEpisodeReplayPage(
	input: JellyfinEpisodeReplayInput,
	claim: JellyfinEpisodeReplayClaim,
	page: JellyfinEpisodeCollectedPage | null,
	clock?: Date,
): Promise<"advanced" | "selected" | "fallback" | "stale"> {
	if (!ownsJellyfinEpisodeReplay(input)) return "stale";
	const result = await withCurrentProviderPublicationAuthority(
		input.prisma,
		input.authority,
		async (tx) => {
			const current = await currentJellyfinEpisodeReplay(tx, input);
			if (!current) return "stale" as const;
			const { verify, replay, scope, pageSize } = current;
			const phase = replay.state === "collecting" ? "collect" : "verify";
			if (
				replay.lease?.token !== claim.token ||
				replay.cursor !== claim.cursor ||
				verify.id !== claim.verifyUnitId ||
				phase !== claim.phase
			)
				return "stale" as const;
			const nowMs = (clock ?? new Date()).getTime();
			if (!Number.isFinite(nowMs)) return "stale" as const;
			const fallback = async (reason: "deadline" | "transport" | "coverage") => {
				await updateJellyfinEpisodeReplay(tx, verify, originalJellyfinReplay(replay, reason));
				return "fallback" as const;
			};
			if (nowMs >= replay.deadlineMs) return await fallback("deadline");
			if (nowMs >= replay.lease.untilMs) return "stale" as const;
			if (!page) return await fallback("transport");
			if (
				page.totalRecordCount === null ||
				2 * page.totalRecordCount > replay.rowBudget ||
				(replay.state === "verifying" && page.totalRecordCount !== replay.collectRawCount) ||
				pageRejectionReason(page, replay.cursor, replay.expectedRawCount, pageSize) !== null
			)
				return await fallback("coverage");

			const items = page.items.filter((item) => item.excludedReason === undefined);
			if (items.length !== page.items.length) return await fallback("coverage");
			const userKeyDigest = digest(["jellyfin-user", scope.userId]);
			const pass = phase === "collect" ? "collect-replay" : "verify-replay";
			const unitId = phase === "collect" ? replay.collectUnitId : verify.id;
			const ids = items.map((item) => item.id);
			if (ids.length) {
				const byIdentity = { runId: input.runId, userKeyDigest, jellyfinId: { in: ids } };
				const known = await tx.jellyfinEpisodeObservationStage.findMany({
					where: {
						...byIdentity,
						pass: { in: ["collect", "verify", ...JELLYFIN_EPISODE_REPLAY_PASSES] },
					},
					select: {
						pass: true,
						unitId: true,
						jellyfinId: true,
						seriesId: true,
						seasonNumber: true,
						episodeNumber: true,
						played: true,
						playCount: true,
						lastPlayedAt: true,
					},
				});
				if (
					known.some((row) => {
						if (row.pass === pass) return true;
						if (row.pass === "collect" || row.pass === "collect-replay")
							return row.unitId !== replay.collectUnitId;
						return row.pass !== "verify" || row.unitId !== verify.id;
					}) ||
					(await tx.jellyfinEpisodeObservationExclusion.findFirst({
						where: {
							...byIdentity,
							pass: { in: ["collect", "verify"] },
							unitId: { notIn: [replay.collectUnitId, verify.id] },
						},
						select: { id: true },
					}))
				)
					return await fallback("coverage");
				const rows = items.map((item) => ({
					runId: input.runId,
					unitId,
					userKeyDigest,
					pass,
					jellyfinId: item.id,
					seriesId: item.seriesId!,
					seasonNumber: item.seasonNumber!,
					episodeNumber: item.episodeNumber!,
					title: item.name,
					played: item.played,
					playCount: item.playCount ?? null,
					lastPlayedAt: item.lastPlayedDate ? new Date(item.lastPlayedDate) : null,
					userName: "",
				}));
				if (phase === "verify") {
					const collectRows = new Map(
						known
							.filter((row) => row.pass === "collect-replay")
							.map((row) => [row.jellyfinId, row]),
					);
					if (rows.some((row) => !replayRowsMatch(row, collectRows.get(row.jellyfinId))))
						return await fallback("coverage");
				}
				await insertJellyfinEpisodeStageRows(tx, rows);
			}
			const cursor = replay.cursor + page.items.length;
			const total = page.totalRecordCount;
			if (cursor < total) {
				await updateJellyfinEpisodeReplay(tx, verify, {
					...replay,
					cursor,
					expectedRawCount: total,
					completedPages: replay.completedPages + 1,
					lease: null,
				});
				return "advanced" as const;
			}
			if (replay.state === "collecting") {
				await updateJellyfinEpisodeReplay(tx, verify, {
					...replay,
					state: "verifying",
					cursor: 0,
					expectedRawCount: null,
					collectRawCount: total,
					collectPages: replay.completedPages + 1,
					completedPages: 0,
					lease: null,
				});
				return "advanced" as const;
			}
			await updateJellyfinEpisodeReplay(tx, verify, {
				version: 1,
				collectUnitId: replay.collectUnitId,
				state: "selected",
				rawCount: total,
				collectPages: replay.collectPages,
				verifyPages: replay.completedPages + 1,
				completedMs: nowMs,
			});
			return "selected" as const;
		},
		{ cleanupRunClaimToken: input.cleanupRunClaimToken },
	);
	return result.matched ? result.value : "stale";
}

/** Only short, execution-time authority checks and visible publication run here. */
export async function commitPreparedJellyfinEpisodeRun(
	tx: Prisma.TransactionClient,
	input: FinalizeJellyfinEpisodeRunInput,
	prepared: ReadyJellyfinEpisodeRun,
	reportRefusal?: (reason: JellyfinEpisodeFinalizerGuardReason) => void,
): Promise<{ published: boolean; itemCount: number }> {
	const rejected = { published: false, itemCount: 0 };
	const refuse = (reason: JellyfinEpisodeFinalizerGuardReason) => {
		reportFinalizerGuardRefusal(reportRefusal, reason);
		return rejected;
	};
	const authority = prepared.authority;
	const now = input.testHooks?.commitClock?.() ?? new Date();
	const current = await readCurrentPreparedJellyfinEpisodeRun(
		tx,
		input,
		prepared,
		now,
		reportRefusal,
	);
	if (!current) return rejected;
	const { status } = current;
	if (
		authority.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX) &&
		!prepared.nativePublication
	)
		return refuse("prepared-generation");
	const decodedPreparedMetadata = decodeJellyfinEpisodeGenerationMetadata(
		prepared.generationMetadata,
	);
	if (
		!decodedPreparedMetadata.ok ||
		decodedPreparedMetadata.metadata.itemCount !== prepared.publishedRows.length ||
		decodedPreparedMetadata.metadata.contentFingerprint !== prepared.contentFingerprint ||
		decodedPreparedMetadata.metadata.connectionGeneration !== authority.connectionGeneration ||
		decodedPreparedMetadata.metadata.identityGeneration !== authority.identityGeneration ||
		decodedPreparedMetadata.metadata.coverageReceipt.observedAt !==
			prepared.observedAt.toISOString()
	)
		return refuse("prepared-generation");
	const preparation = prepared.episodePreparationToken
		? await tx.jellyfinEpisodePreparation.findFirst({
				where: {
					runId: authority.runId,
					instanceId: authority.instanceId,
					generationId: prepared.cacheGenerationId,
					token: prepared.episodePreparationToken,
					state: "verified",
					leaseExpiresAt: { gt: new Date() },
				},
			})
		: null;
	if (
		prepared.cacheGenerationId !== authority.runId ||
		!preparation ||
		preparation.expectedRowCount !== prepared.publishedRows.length ||
		preparation.expectedReceiptCount === null ||
		preparation.contentFingerprint !== prepared.contentFingerprint ||
		preparation.observedAt?.getTime() !== prepared.observedAt.getTime()
	)
		return refuse("preparation-lease");
	await input.testHooks?.beforePublish?.(tx);
	const statusUpdated = await tx.cacheRefreshStatus.updateMany({
		where: {
			id: status.id,
			instanceId: authority.instanceId,
			cacheType: "jellyfin_episode",
			lastAttemptAt: status.lastAttemptAt,
			lastAttemptResult: status.lastAttemptResult,
			generationId: prepared.priorCacheGenerationId,
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
		data: {
			lastRefreshedAt: prepared.observedAt,
			lastResult: "success",
			lastErrorMessage: null,
			itemCount: prepared.publishedRows.length,
			generationId: prepared.cacheGenerationId,
			generationMetadata: prepared.generationMetadata,
			lastAttemptResult: "success",
			lastAttemptErrorMessage: null,
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
	});
	if (statusUpdated.count !== 1) throw new Error("Prepared Jellyfin publication was superseded");
	await input.testHooks?.afterPublish?.(tx);
	const completed = await tx.providerObservationRun.updateMany({
		where: {
			id: authority.runId,
			state: "running",
			activeSlotKey: { not: null },
			authorityKey: authority.authorityKey,
			parentGenerationId: authority.parentGenerationId,
			targetDigest: authority.targetDigest,
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
			completedUnits: authority.completedUnits,
			completedWork: authority.completedWork,
		},
		data: {
			state: "complete",
			activeSlotKey: null,
			completedAt: prepared.observedAt,
			nextAttemptAt: null,
		},
	});
	if (completed.count !== 1) throw new Error("Prepared Jellyfin finalization was superseded");
	if (prepared.nativePublication) {
		const { candidates, receipts, ...native } = prepared.nativePublication;
		await publishPreparedNativeWatchGeneration(tx, {
			...native,
			userId: authority.userId,
			candidateCount: candidates.length,
			receiptCount: receipts.length,
		});
	}
	const sealed = await tx.jellyfinEpisodePreparation.updateMany({
		where: {
			runId: authority.runId,
			instanceId: authority.instanceId,
			generationId: prepared.cacheGenerationId,
			token: prepared.episodePreparationToken,
			state: "verified",
			leaseExpiresAt: { gt: new Date() },
		},
		data: { state: "published" },
	});
	if (sealed.count !== 1) throw new Error("Prepared Jellyfin generation lease was superseded");
	return { published: true, itemCount: prepared.publishedRows.length };
}

/** Quarantine proven-invalid evidence without deleting its large staging in the guard. */
export async function settleJellyfinEpisodeFinalizationRejection(
	tx: Prisma.TransactionClient,
	input: FinalizeJellyfinEpisodeRunInput,
	prepared: Extract<PreparedJellyfinEpisodeRun, { kind: "invalid" | "replay-rejected" }>,
	reportRefusal?: (reason: JellyfinEpisodeFinalizerGuardReason) => void,
): Promise<boolean> {
	const refuse = (reason: JellyfinEpisodeFinalizerGuardReason) => {
		reportFinalizerGuardRefusal(reportRefusal, reason);
		return false;
	};
	const authority = prepared.authority;
	if (
		input.userId !== authority.userId ||
		input.instance.id !== authority.instanceId ||
		input.runId !== authority.runId ||
		!input.attempt
	)
		return refuse("input-binding");
	const instance = await tx.serviceInstance.findFirst({
		where: {
			id: authority.instanceId,
			userId: authority.userId,
			enabled: true,
			service: { in: ["JELLYFIN", "EMBY"] },
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		},
		select: { id: true },
	});
	const status = await tx.cacheRefreshStatus.findUnique({
		where: {
			instanceId_cacheType: { instanceId: authority.instanceId, cacheType: "jellyfin_episode" },
		},
		select: { lastAttemptAt: true, lastAttemptResult: true },
	});
	if (!instance) return refuse("service-identity");
	if (
		status?.lastAttemptAt?.getTime() !== input.attempt.attemptedAt.getTime() ||
		status.lastAttemptResult !== input.attempt.resultMarker
	)
		return refuse("attempt-binding");
	const units = await tx.providerObservationUnit.findMany({ where: { runId: authority.runId } });
	if (finalizationUnitFingerprint(units) !== prepared.unitFingerprint)
		return refuse("run-completeness");
	const where = {
		id: authority.runId,
		instanceId: authority.instanceId,
		provider: "jellyfin_episode",
		cacheType: "jellyfin_episode",
		state: "running",
		activeSlotKey: { not: null },
		authorityKey: authority.authorityKey,
		parentGenerationId: authority.parentGenerationId,
		targetDigest: authority.targetDigest,
		completedUnits: authority.completedUnits,
		completedWork: authority.completedWork,
		connectionGeneration: authority.connectionGeneration,
		identityGeneration: authority.identityGeneration,
		totalUnits: authority.totalUnits,
		totalWork: authority.totalWork,
	} satisfies Prisma.ProviderObservationRunWhereInput;
	if (prepared.kind === "replay-rejected") {
		const verify = units.find((unit) => unit.id === prepared.verifyUnitId);
		const replay = decodeJellyfinEpisodeReplayState(verify?.jellyfinReplayState);
		if (verify?.phase !== "verify" || verify.state !== "complete" || replay?.state !== "selected")
			return refuse("settlement-run-state");
		const run = await tx.providerObservationRun.findFirst({ where, select: { id: true } });
		if (!run) return refuse("settlement-authority");
		await updateJellyfinEpisodeReplay(tx, verify, {
			version: 1,
			collectUnitId: replay.collectUnitId,
			state: "original",
			reason: "coverage",
		});
		return true;
	}
	const invalidated = await tx.providerObservationRun.updateMany({
		where,
		data: {
			state: "invalidated",
			activeSlotKey: null,
			completedAt: input.now ?? new Date(),
			nextAttemptAt: null,
		},
	});
	if (invalidated.count !== 1) return refuse("settlement-authority");
	await tx.providerObservationUnit.updateMany({
		where: { runId: authority.runId, state: { not: "invalidated" } },
		data: { state: "invalidated", claimToken: null, nextAttemptAt: null },
	});
	return true;
}
