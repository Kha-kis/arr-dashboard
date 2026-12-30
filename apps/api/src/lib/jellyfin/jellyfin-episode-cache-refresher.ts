/** Publishes a complete per-instance Jellyfin/Emby episode snapshot atomically. */

import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { Encryptor } from "../auth/encryption.js";
import { RestoreRuntimeAdmissionError } from "../backup/restore-runtime-admission.js";
import {
	isRetryableSqlitePublicationStartRefusal,
	withIsolatedRuntimePrismaReadClient,
} from "../backup/restore-runtime-client.js";
import { Prisma, type PrismaClient, type ServiceInstance } from "../prisma.js";
import { evaluateProviderCoverageReceipt } from "../provider-observation/coverage-receipt.js";
import type { AutomaticObservationRenewalMode } from "../provider-observation/observation-run-repository.js";
import {
	canSettleAutomaticObservationRenewalDeferred,
	claimJellyfinObservationBatch,
	claimObservationUnit,
	createOrLoadObservationRun,
	failObservationUnit,
	failOwnedJellyfinObservationBatch,
	failOwnedObservationUnit,
	getAutomaticObservationRenewalDeadline,
	hasExhaustedObservationRunRetries,
	releaseCancelledObservationUnitClaim,
	releaseJoinedObservationUnitClaim,
	renewExhaustedObservationRun,
} from "../provider-observation/observation-run-repository.js";
import type {
	ObservationRunProgress,
	ObservationUnitClaim,
} from "../provider-observation/observation-run-types.js";
import {
	claimProviderCacheRefreshAttempt,
	finishProviderCacheRefreshAttemptFailure,
	type ProviderCacheRefreshAttempt,
} from "../services/provider-cache-status.js";
import {
	createProviderPublicationAuthority,
	type OwnedProviderPublicationSnapshot,
	ProviderIdentityGuardError,
	type ProviderPublicationAuthority,
	sameProviderPublicationAuthority,
	withGuardedProviderCollection,
	withGuardedProviderPublication,
} from "../services/provider-identity-guard.js";
import { UpstreamValidationError } from "../validation/parse-upstream.js";
import {
	type FinalizerLoopDiagnostics,
	finalizerLoopDiagnosticsFrom,
} from "./finalizer-loop-observation.js";
import {
	createOwnedJellyfinPublicationSnapshot,
	JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS,
	type JellyfinPublicationContext,
} from "./jellyfin-cache-refresher.js";
import { JellyfinClient, type JellyfinEpisodeCollectedPage } from "./jellyfin-client.js";
import { invalidateJellyfinEpisodeAttempt } from "./jellyfin-episode-attempt-recovery.js";
import {
	buildJellyfinEpisodeCatalogProvenance,
	decodeJellyfinEpisodeCatalogProvenance,
	JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX,
	type JellyfinEpisodeCatalogProvenance,
	jellyfinEpisodeCatalogGenerationKey,
	jellyfinEpisodeCatalogScopesFromReceipt,
} from "./jellyfin-episode-catalog-provenance.js";
import {
	type FinalizerTransportFailureDiagnostics,
	finalizerTransportDiagnosticsFrom,
	type JellyfinEpisodeFinalizationWorkerPayload,
	type JellyfinEpisodeFinalizerFailureCode,
	type JellyfinEpisodeFinalizerFailureStage,
	type NativeWatchStageFailureDiagnostics,
	runJellyfinEpisodeFinalizerWorker,
	sanitizeNativeWatchStageFailureDiagnostics,
} from "./jellyfin-episode-finalizer-worker-transport.js";
import type { JellyfinEpisodePageWorkerInput } from "./jellyfin-episode-page-worker-protocol.js";
import {
	JellyfinEpisodePageWorkerError,
	runJellyfinEpisodePageWorker,
} from "./jellyfin-episode-page-worker-transport.js";
import {
	fingerprintJellyfinEpisodeParentDependency,
	JELLYFIN_EPISODE_PARENT_KEY_PREFIX,
	jellyfinEpisodeParentGenerationKey,
} from "./jellyfin-episode-parent-dependency.js";
import {
	buildJellyfinEpisodeScopePlan,
	claimJellyfinEpisodeReplayPage,
	finalizeJellyfinEpisodeRun,
	hasActiveJellyfinEpisodeReplay,
	type InlineEpisodeProposal,
	invalidateJellyfinEpisodeRun,
	JELLYFIN_EPISODE_NEW_RUN_PAGE_SIZE,
	JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS,
	type JellyfinEpisodeFinalizationTiming,
	type JellyfinEpisodePageRejectionReason,
	type JellyfinEpisodePageSize,
	type JellyfinEpisodeScope,
	jellyfinEpisodePageSizeFromPayload,
	readCompletedJellyfinEpisodePublication,
	stageJellyfinEpisodePage,
	stageJellyfinEpisodeReplayPage,
	validateJellyfinEpisodeSavedV2Plan,
	validateJellyfinEpisodeSavedV3Plan,
} from "./jellyfin-episode-refresh-repository.js";
import {
	decodeJellyfinLibraryGenerationMetadata,
	fingerprintJellyfinLibraryGenerationMetadata,
	hasJellyfinEpisodeParentReceipt,
	type JellyfinLibraryRowFingerprintInput,
} from "./jellyfin-generation-metadata.js";
import {
	type NativeWatchPreparationTiming,
	sanitizeNativeWatchPreparationTiming,
} from "./jellyfin-native-watch-preparation-timing.js";
import { cleanupPublishedJellyfinEpisodeArtifacts } from "./jellyfin-native-watch-repository.js";

export { JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS };

export type JellyfinEpisodeRefreshResult = {
	upserted: number;
	errors: number;
	complete: boolean;
	progressed: boolean;
	errorMessages?: string[];
	failureCategory?: JellyfinEpisodeReportedFailure;
	completedAt?: Date;
	superseded?: boolean;
	/** The owned run was settled but complete coverage needs fresh discovery. */
	replanRequired?: true;
	/** Automatic renewal stopped; only a validated future deadline may schedule recovery. */
	renewalDeferred?: true;
	renewalDeadline?: Date;
	retryablePreRenewalFailure?: true;
	retryableDependencyFailure?: true;
	/** A scheduled Jellyfin unit claim hit SQLite contention before returning a claim. */
	retryableClaimContention?: true;
	retryableOuterAttemptContention?: true;
	/** A valid current parent library refresh owns admission temporarily. */
	parentRefreshPending?: true;
};

/** Kept in the scheduler closure only. Never return the opaque claim in a refresh result. */
export type JellyfinEpisodePublicationRetry = Readonly<{
	userId: string;
	instanceId: string;
	connectionGeneration: number;
	identityGeneration: number;
	runId: string;
	authorityKey: string;
	activeSlotKey: string | null;
	parentGenerationId: string | null;
	targetDigest: string;
	totalUnits: number;
	totalWork: number;
	attemptedAt: number;
	resultMarker: string;
}>;

/** Runs inside the existing provider authority lock, BEFORE claim creation or takeover. */
async function canResumeJellyfinEpisodePublication(
	tx: Prisma.TransactionClient,
	authority: ProviderPublicationAuthority,
	retry: JellyfinEpisodePublicationRetry,
): Promise<boolean> {
	if (
		authority.id !== retry.instanceId ||
		authority.userId !== retry.userId ||
		authority.connectionGeneration !== retry.connectionGeneration ||
		authority.identityGeneration !== retry.identityGeneration ||
		!retry.runId ||
		!retry.activeSlotKey ||
		!retry.authorityKey ||
		!retry.parentGenerationId ||
		!retry.targetDigest ||
		!(retry.totalUnits > 0) ||
		!Number.isFinite(retry.attemptedAt) ||
		!JELLYFIN_REFRESH_MARKER.test(retry.resultMarker)
	)
		return false;
	const run = await tx.providerObservationRun.findFirst({
		where: {
			id: retry.runId,
			instanceId: authority.id,
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
			state: "running",
			completedAt: null,
			activeSlotKey: retry.activeSlotKey,
			authorityKey: retry.authorityKey,
			parentGenerationId: retry.parentGenerationId,
			targetDigest: retry.targetDigest,
			totalUnits: retry.totalUnits,
			completedUnits: retry.totalUnits,
			totalWork: retry.totalWork,
			completedWork: retry.totalWork,
			units: { some: {}, every: { state: "complete", claimToken: null } },
		},
		select: { id: true },
	});
	if (!run) return false;
	// Startup reconciliation may update the status without the instance lock.
	// At READ COMMITTED keep this row stable through the claim's own status read.
	// Missing rows must never fall through to claim creation.
	if (/^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL ?? "")) {
		const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "cache_refresh_status"
			WHERE "instanceId" = ${authority.id} AND "cacheType" = 'jellyfin_episode' FOR UPDATE`;
		if (locked.length !== 1) return false;
	}
	const status = await tx.cacheRefreshStatus.findUnique({
		where: { instanceId_cacheType: { instanceId: authority.id, cacheType: "jellyfin_episode" } },
		select: {
			connectionGeneration: true,
			identityGeneration: true,
			lastAttemptAt: true,
			lastAttemptResult: true,
			lastAttemptErrorMessage: true,
		},
	});
	return (
		status?.connectionGeneration === authority.connectionGeneration &&
		status.identityGeneration === authority.identityGeneration &&
		status.lastAttemptAt?.getTime() === retry.attemptedAt &&
		status.lastAttemptResult === retry.resultMarker &&
		status.lastAttemptErrorMessage === null
	);
}

export type JellyfinEpisodePublicationContext = {
	signal?: AbortSignal;
	prisma: PrismaClient;
	/** The configured database URL; supplied by production composition for SQLite worker routing. */
	databaseUrl?: string;
	encryptor: Pick<Encryptor, "decrypt">;
	instance: ServiceInstance;
	log: FastifyBaseLogger;
	cleanupRunClaimToken?: string;
	resumeFailed?: boolean;
	automaticRenewal?: AutomaticObservationRenewalMode;
	/** A delayed publication retry may resume only this fully staged run. */
	expectedCompletedRunId?: string;
	publicationRetry?: JellyfinEpisodePublicationRetry;
	onPublicationEntry?: (retry: JellyfinEpisodePublicationRetry) => void;
	now?: Date;
};

/**
 * Production composition seam for the durable page runner.  Claims, guarded
 * publication, staging, recovery compatibility, and finalization stay inside
 * the runner; this supplies discovery and the physically joined page read.
 */
export type JellyfinEpisodeWorkItemRunnerDependencies = {
	createClient: (input: {
		signal?: AbortSignal;
		baseUrl: string;
		apiKey: string;
		log: FastifyBaseLogger;
		httpAuthHeaders?: Record<string, string>;
	}) => JellyfinClient;
	readPage: (
		input: JellyfinEpisodePageWorkerInput,
		client: JellyfinClient,
		signal?: AbortSignal,
	) => Promise<JellyfinEpisodeCollectedPage>;
};

const defaultJellyfinEpisodeWorkItemRunnerDependencies: JellyfinEpisodeWorkItemRunnerDependencies =
	{
		createClient: ({ baseUrl, apiKey, log, httpAuthHeaders, signal }) =>
			new JellyfinClient(baseUrl, apiKey, log, undefined, httpAuthHeaders, undefined, signal),
		readPage: (input, _client, signal) => runJellyfinEpisodePageWorker(input, { signal }),
	};

type JellyfinEpisodeWorkProgress = ObservationRunProgress & {
	/** Durable page advancement or a replay transition ready for continuation. */
	progressed: boolean;
	publishedItemCount?: number;
	failureCategory?: JellyfinEpisodeReportedFailure;
	retryableDependencyFailure?: true;
	retryableClaimContention?: true;
	retryableOuterAttemptContention?: true;
	replanRequired?: true;
	superseded?: true;
	renewalDeferred?: true;
	renewalDeadline?: Date;
	retryablePreRenewalFailure?: true;
	parentRefreshPending?: true;
};

type EpisodeFailure = Parameters<typeof failObservationUnit>[1];
type EpisodeFailures = readonly [EpisodeFailure, EpisodeFailure?];

type EpisodeClaimState = {
	authority?: ProviderPublicationAuthority;
	attempt?: ProviderCacheRefreshAttempt;
	claim?: ObservationUnitClaim;
	batch?: readonly ObservationUnitClaim[];
	failure?: EpisodeFailure;
};

type PendingEpisodeFailure = {
	authorityFingerprint: string;
	authorityKey: string;
	attempt: ProviderCacheRefreshAttempt;
	failures: EpisodeFailures;
	progressed: boolean;
	batch?: readonly ObservationUnitClaim[];
};

type PendingEpisodeRelease = {
	authorityFingerprint: string;
	attempt: ProviderCacheRefreshAttempt;
	claims: readonly ObservationUnitClaim[];
};

function episodeAuthorityFingerprint(authority: ProviderPublicationAuthority): string {
	return createHash("sha256").update(JSON.stringify(authority)).digest("hex");
}

type JellyfinEpisodePageFailureCategory =
	| "episode-page-coverage"
	| "episode-page-envelope-schema"
	| "episode-page-limit"
	| "episode-stage-conflict"
	| "episode-stage-timeout"
	| "episode-stage-contention"
	| "episode-stage-unavailable"
	| "episode-row-invariant"
	| "episode-row-schema"
	| "identity-unavailable"
	| "provider-response-unavailable"
	| "provider-timeout";

export type JellyfinEpisodePrePageFailureCategory =
	| "parent-admission-failed"
	| "current-authority-failed"
	| "client-preparation-failed"
	| "scope-discovery-failed"
	| "scope-discovery-timeout"
	| "scope-inventory-incomplete"
	| "scope-response-schema"
	| "scope-plan-failed"
	| "run-admission-failed";

type JellyfinEpisodeParentRefusal =
	| "parent-status-missing"
	| "parent-publication-unavailable"
	| "parent-status-invalid-or-stale"
	| "parent-generation-incompatible"
	| "parent-coverage-incompatible"
	| "parent-rows-incompatible"
	| "parent-read-failed";

type ScopePlanRefusal =
	| "scope-saved-plan-invalid"
	| "scope-missing-from-parent"
	| "scope-missing-from-discovery"
	| "scope-set-changed"
	| "scope-no-targets"
	| "scope-plan-invalid";

class EpisodeViewerInventoryError extends Error {}

type JellyfinEpisodeReportedFailure =
	| "scope-viewer-invalid"
	| ScopePlanRefusal
	| JellyfinEpisodeParentRefusal
	| JellyfinEpisodePrePageFailureCategory
	| "episode-work-failed";

export function logJellyfinEpisodePrePageFailure(
	log: Pick<FastifyBaseLogger, "warn">,
	category: JellyfinEpisodePrePageFailureCategory,
	reasonCode?: JellyfinEpisodeParentRefusal | ScopePlanRefusal | "scope-viewer-invalid",
): void {
	if (typeof log.warn !== "function") return;
	log.warn(
		{ category, ...(reasonCode ? { reasonCode } : {}) },
		"Jellyfin episode refresh pre-page dependency unavailable",
	);
}

/** Closed operational categories; never expose upstream errors or values. */
export function classifyJellyfinEpisodeScopeFailure(
	error: unknown,
): JellyfinEpisodePrePageFailureCategory {
	if (error instanceof UpstreamValidationError) return "scope-response-schema";
	if (!(error instanceof Error)) return "scope-discovery-failed";
	if (error.name === "TimeoutError") return "scope-discovery-timeout";
	if (error.message === "Jellyfin library inventory was not returned completely")
		return "scope-inventory-incomplete";
	if (
		error.message === "Jellyfin API returned invalid JSON" ||
		error.message === "Jellyfin API returned an unexpected response type"
	)
		return "scope-response-schema";
	return "scope-discovery-failed";
}

function classifyJellyfinEpisodeStageFailure(error: unknown): JellyfinEpisodePageFailureCategory {
	if (error instanceof Prisma.PrismaClientKnownRequestError) {
		switch (error.code) {
			case "P2002":
				return "episode-stage-conflict";
			case "P2028":
				return "episode-stage-timeout";
			case "P2034":
				return "episode-stage-contention";
		}
	}
	return "episode-stage-unavailable";
}

function stageFailureDiagnostics(error: unknown) {
	if (error instanceof JellyfinEpisodePageWorkerError)
		return {
			errorCategory: error.category,
			databaseCode: null,
			sqliteCode: null,
			...(error.operation ? { operation: error.operation } : {}),
			...(error.providerRead
				? {
						providerFailureKind: error.providerRead.kind,
						httpStatus: error.providerRead.httpStatus,
					}
				: {}),
		} as const;
	if (error instanceof RestoreRuntimeAdmissionError)
		return { errorCategory: "runtime-admission", databaseCode: null, sqliteCode: null } as const;
	if (!(error instanceof Prisma.PrismaClientKnownRequestError))
		return { errorCategory: "other", databaseCode: null, sqliteCode: null } as const;
	const databaseCode = [
		"P1001",
		"P1002",
		"P1008",
		"P1017",
		"P2002",
		"P2024",
		"P2028",
		"P2034",
	].includes(error.code)
		? error.code
		: "other";
	const adapter = error.meta?.driverAdapterError;
	const cause = adapter && typeof adapter === "object" ? Reflect.get(adapter, "cause") : null;
	const originalCode =
		cause && typeof cause === "object" ? Reflect.get(cause, "originalCode") : null;
	const sqliteCode =
		originalCode === null || originalCode === undefined
			? null
			: ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"].includes(originalCode)
				? originalCode
				: "other";
	return { errorCategory: "prisma-known", databaseCode, sqliteCode } as const;
}

const INLINE_PRISMA_CODES = new Set([
	"P1001",
	"P1002",
	"P1008",
	"P1017",
	"P2002",
	"P2010",
	"P2024",
	"P2028",
	"P2034",
	"P2039",
]);
const INLINE_SQL_STATES = new Set(["23505", "40001", "40P01", "55P03", "57014"]);

function inlinePublicationDiagnostics(error: unknown) {
	// Never invoke adapter getters or serialize an exception, SQL text or parameters.
	function field(value: unknown, key: string): unknown {
		if (typeof value !== "object" || value === null) return undefined;
		try {
			return Object.getOwnPropertyDescriptor(value, key)?.value;
		} catch {
			return undefined;
		}
	}
	if (error instanceof RestoreRuntimeAdmissionError) return { errorCategory: "runtime-admission" };
	if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return { errorCategory: "other" };

	const code = field(error, "code");
	if (typeof code !== "string" || !INLINE_PRISMA_CODES.has(code))
		return { errorCategory: "prisma-known" };
	// Both model operations and raw SQL can carry an adapter SQLSTATE.
	const meta = field(error, "meta");
	const cause = field(field(meta, "driverAdapterError"), "cause");
	const sqlState =
		field(cause, "originalCode") ?? (code === "P2010" ? field(meta, "code") : undefined);
	return {
		errorCategory: "prisma-known",
		databaseCode: code,
		...(typeof sqlState === "string" && INLINE_SQL_STATES.has(sqlState) && { sqlState }),
	};
}

function isJellyfinEpisodeSqliteBusyTimeout(error: unknown): boolean {
	try {
		const { databaseCode, sqliteCode } = stageFailureDiagnostics(error);
		return databaseCode === "P1008" && sqliteCode === "SQLITE_BUSY";
	} catch {
		// Unreadable adapter diagnostics cannot change the original failure.
		return false;
	}
}

function classifyJellyfinEpisodePageFailure(error: unknown): JellyfinEpisodePageFailureCategory {
	// The worker intentionally replaces exception text. Retain only the
	// verified page failure category, never the provider payload.
	if (error instanceof JellyfinEpisodePageWorkerError && error.category === "provider-response") {
		const kind = error.providerRead?.kind;
		switch (kind) {
			case "episode-page-envelope-schema":
			case "episode-row-schema":
			case "episode-row-invariant":
			case "episode-page-coverage":
			case "episode-page-limit":
				return kind;
		}
	}
	if (error instanceof UpstreamValidationError) {
		return error.issues.some((issue) => issue.startsWith("Items.") || issue.startsWith("Items["))
			? "episode-row-schema"
			: "episode-page-envelope-schema";
	}
	if (error instanceof ProviderIdentityGuardError && error.code === "IDENTITY_UNAVAILABLE") {
		return "identity-unavailable";
	}
	if (!(error instanceof Error)) return "provider-response-unavailable";
	if (error.name === "TimeoutError") return "provider-timeout";
	if (error.message === "Jellyfin episode page rows are inconsistent") {
		return "episode-row-invariant";
	}
	if (error.message === "Jellyfin episode page coverage is inconsistent") {
		return "episode-page-coverage";
	}
	if (error.message === "Jellyfin episode page exceeds the safe 100000-row limit") {
		return "episode-page-limit";
	}
	return "provider-response-unavailable";
}

export async function refreshJellyfinEpisodeCache(
	context: JellyfinPublicationContext,
): Promise<JellyfinEpisodeRefreshResult> {
	void context;
	// Legacy callers do not hold the encryptor required to re-read the current
	// owned connection. They cannot safely resume a durable episode run.
	return {
		upserted: 0,
		errors: 1,
		complete: false,
		progressed: false,
		errorMessages: ["provider-unavailable"],
	};
}

export async function refreshOwnedJellyfinEpisodeCache(
	context: JellyfinEpisodePublicationContext,
): Promise<JellyfinEpisodeRefreshResult> {
	const progress = await runNextJellyfinEpisodeWorkItem(context);
	const complete = progress.state === "complete" && !progress.replanRequired;
	const errors =
		progress.retryableDependencyFailure ||
		progress.retryableClaimContention ||
		progress.retryableOuterAttemptContention ||
		progress.replanRequired ||
		progress.state === "failed" ||
		progress.state === "invalidated"
			? 1
			: 0;
	const failureCategory =
		errors && !progress.superseded
			? (progress.failureCategory ?? "episode-work-failed")
			: undefined;
	return {
		upserted: progress.publishedItemCount ?? 0,
		errors,
		complete,
		progressed: progress.progressed,
		errorMessages: failureCategory ? [failureCategory] : [],
		...(failureCategory ? { failureCategory } : {}),
		...(progress.replanRequired ? { replanRequired: true as const } : {}),
		...(progress.superseded ? { superseded: true } : {}),
		...(progress.renewalDeferred ? { renewalDeferred: true as const } : {}),
		...(progress.renewalDeadline ? { renewalDeadline: progress.renewalDeadline } : {}),
		...(progress.retryablePreRenewalFailure ? { retryablePreRenewalFailure: true as const } : {}),
		...(progress.retryableDependencyFailure ? { retryableDependencyFailure: true as const } : {}),
		...(progress.retryableClaimContention ? { retryableClaimContention: true as const } : {}),
		...(progress.retryableOuterAttemptContention
			? { retryableOuterAttemptContention: true as const }
			: {}),
		...(progress.parentRefreshPending ? { parentRefreshPending: true as const } : {}),
		...(complete ? { completedAt: context.now ?? new Date() } : {}),
	};
}

function emptyEpisodeProgress(): JellyfinEpisodeWorkProgress {
	return {
		state: "failed",
		completedUnits: 0,
		totalUnits: 0,
		completedWork: 0,
		totalWork: 0,
		reasonCode: "no-publication",
		progressed: false,
	};
}

function parentRefreshPendingProgress(): JellyfinEpisodeWorkProgress {
	return {
		...emptyEpisodeProgress(),
		state: "running",
		parentRefreshPending: true,
	};
}

async function runProgress(
	prisma: PrismaClient,
	runId: string,
): Promise<JellyfinEpisodeWorkProgress> {
	const run = await prisma.providerObservationRun.findUnique({ where: { id: runId } });
	if (!run) return emptyEpisodeProgress();
	return {
		state: run.state as ObservationRunProgress["state"],
		completedUnits: run.completedUnits,
		totalUnits: run.totalUnits,
		completedWork: run.completedWork,
		progressed: false,
		totalWork: run.totalWork,
		...(run.lastReasonCode
			? { reasonCode: run.lastReasonCode as ObservationRunProgress["reasonCode"] }
			: {}),
	};
}

function claimScope(payload: string | null) {
	try {
		const value: unknown = JSON.parse(payload ?? "");
		return typeof value === "object" &&
			value !== null &&
			typeof (value as { userId?: unknown }).userId === "string" &&
			typeof (value as { libraryId?: unknown }).libraryId === "string"
			? (value as { userId: string; libraryId: string })
			: null;
	} catch {
		return null;
	}
}

/** Builds the scheduler-facing durable runner from production dependencies. */
export function createJellyfinEpisodeWorkItemRunner(
	deps: JellyfinEpisodeWorkItemRunnerDependencies = defaultJellyfinEpisodeWorkItemRunnerDependencies,
) {
	// One small intent per failed instance, scoped to this client's lifetime.
	// No page/catalog payload, plaintext connection, timer or admitted operation
	// survives a call. A replacement client uses normal startup recovery instead.
	const pendingFailures = new WeakMap<PrismaClient, Map<string, PendingEpisodeFailure>>();
	const pendingReleases = new WeakMap<PrismaClient, Map<string, PendingEpisodeRelease>>();
	function queuePendingRelease(
		context: JellyfinEpisodePublicationContext,
		authority: ProviderPublicationAuthority,
		attempt: ProviderCacheRefreshAttempt,
		claims: readonly ObservationUnitClaim[],
	): PendingEpisodeRelease {
		const pending = {
			authorityFingerprint: episodeAuthorityFingerprint(authority),
			attempt: { ...attempt, attemptedAt: new Date(attempt.attemptedAt) },
			claims: claims.map((claim) => ({ ...claim, scopePayload: null })),
		};
		let releases = pendingReleases.get(context.prisma);
		if (!releases) {
			releases = new Map();
			pendingReleases.set(context.prisma, releases);
		}
		releases.set(authority.id, pending);
		return pending;
	}

	function forgetPendingRelease(
		context: JellyfinEpisodePublicationContext,
		pending: PendingEpisodeRelease,
	): void {
		const releases = pendingReleases.get(context.prisma);
		// A late completion must not retire a newer obligation for this instance.
		if (releases?.get(context.instance.id) !== pending) return;
		releases.delete(context.instance.id);
		if (releases.size === 0) pendingReleases.delete(context.prisma);
	}
	async function settlePendingRelease(
		context: JellyfinEpisodePublicationContext,
		pending: PendingEpisodeRelease,
	): Promise<JellyfinEpisodeWorkProgress> {
		checkEpisodeCancellation(context.signal);
		const authority = createProviderPublicationAuthority(context.instance);
		const logOutcome = (
			outcome: "released" | "deferred" | "superseded" | "not-released" | "transient-unavailable",
		) => {
			try {
				context.log.info(
					{ category: "jellyfin-episode-claim-release", outcome },
					"Jellyfin episode joined claim release",
				);
			} catch {
				// Diagnostics cannot change the release obligation or its fences.
			}
		};
		if (episodeAuthorityFingerprint(authority) !== pending.authorityFingerprint) {
			forgetPendingRelease(context, pending);
			logOutcome("superseded");
			return { ...emptyEpisodeProgress(), superseded: true };
		}
		let released = false;
		for (const claim of pending.claims) {
			try {
				const result = await releaseJoinedObservationUnitClaim(context.prisma, {
					claim,
					authority,
					attempt: pending.attempt,
					// Reacquire current cleanup permission rather than retaining an old token.
					cleanupRunClaimToken: context.cleanupRunClaimToken,
				});
				if (result === "deferred") {
					logOutcome("deferred");
					return { ...emptyEpisodeProgress(), state: "running", retryableDependencyFailure: true };
				}
				released ||= result;
			} catch (error) {
				if (!isTransientEpisodeDatabaseFailure(error)) throw error;
				logOutcome("transient-unavailable");
				return { ...emptyEpisodeProgress(), state: "running", retryableDependencyFailure: true };
			}
		}
		forgetPendingRelease(context, pending);
		logOutcome(released ? "released" : "not-released");
		return released
			? {
					...(await runProgress(context.prisma, pending.claims[0]!.runId)),
					retryableDependencyFailure: true,
					progressed: false,
				}
			: {
					...emptyEpisodeProgress(),
					// False also covers a committed stage with a lost acknowledgement.
					// Let the bounded scheduler revalidate the actual authority/cursor.
					state: "running",
					retryableDependencyFailure: true,
				};
	}
	function queuePendingFailure(
		context: JellyfinEpisodePublicationContext,
		authority: ProviderPublicationAuthority,
		authorityKey: string,
		attempt: ProviderCacheRefreshAttempt,
		[first, second]: EpisodeFailures,
		batch?: readonly ObservationUnitClaim[],
		progressed = false,
	): PendingEpisodeFailure {
		const exact = (failure: EpisodeFailure): EpisodeFailure => {
			const { runId, unitId, claimToken } = failure.claim;
			return { ...failure, claim: { runId, unitId, claimToken }, now: new Date(failure.now) };
		};
		let failures = pendingFailures.get(context.prisma);
		if (!failures) {
			failures = new Map();
			pendingFailures.set(context.prisma, failures);
		}
		const pending: PendingEpisodeFailure = {
			authorityFingerprint: episodeAuthorityFingerprint(authority),
			authorityKey,
			attempt: { ...attempt, attemptedAt: new Date(attempt.attemptedAt) },
			failures: second ? [exact(first), exact(second)] : [exact(first)],
			progressed,
			batch: batch?.map((claim) => ({ ...claim, scopePayload: null })),
		};
		failures.set(authority.id, pending);
		return pending;
	}

	function forgetPending(
		context: JellyfinEpisodePublicationContext,
		pending: PendingEpisodeFailure,
	): void {
		const failures = pendingFailures.get(context.prisma);
		if (failures?.get(context.instance.id) !== pending) return;
		failures.delete(context.instance.id);
		if (failures.size === 0) pendingFailures.delete(context.prisma);
	}
	async function settlePendingFailure(
		context: JellyfinEpisodePublicationContext,
		pending: PendingEpisodeFailure,
	): Promise<JellyfinEpisodeWorkProgress> {
		checkEpisodeCancellation(context.signal);
		const authority = createProviderPublicationAuthority(context.instance);
		if (episodeAuthorityFingerprint(authority) !== pending.authorityFingerprint) {
			forgetPending(context, pending);
			return { ...emptyEpisodeProgress(), superseded: true };
		}
		const [first, second] = pending.failures;
		const owned = {
			authority,
			authorityKey: pending.authorityKey,
			attempt: pending.attempt,
			now: context.now,
			cleanupRunClaimToken: context.cleanupRunClaimToken,
		};
		const result = await retryJellyfinEpisodeFailureSettlement(context, () =>
			second
				? failOwnedJellyfinObservationBatch(context.prisma, { ...owned, failures: [first, second] })
				: failOwnedObservationUnit(context.prisma, { ...owned, failure: first }),
		);
		if (result.status === "unavailable") {
			const progressed = pending.progressed;
			// Report committed work once, even if the failure write is deferred.
			// Repeated refusals still spend the scheduler's bounded retry budget.
			pending.progressed = false;
			return {
				...emptyEpisodeProgress(),
				state: "running",
				retryableDependencyFailure: true,
				progressed,
			};
		}
		forgetPending(context, pending);
		if (result.status === "superseded" && pending.batch) {
			return await settlePendingRelease(
				context,
				queuePendingRelease(context, authority, pending.attempt, pending.batch),
			);
		}
		return result.status === "recorded"
			? {
					...result.progress,
					progressed: pending.progressed,
					...(result.renewalDeadline ? { renewalDeadline: result.renewalDeadline } : {}),
				}
			: { ...emptyEpisodeProgress(), superseded: true };
	}
	async function runNextJellyfinEpisodeWorkItemCore(
		context: JellyfinEpisodePublicationContext,
		markAdmissionStarted: () => void,
		preRenewal: { settle: () => Promise<boolean> },
		cancellation: EpisodeClaimState,
	): Promise<JellyfinEpisodeWorkProgress> {
		checkEpisodeCancellation(context.signal);
		const workItemStartedAt = performance.now();
		async function observeWorkStage<T>(
			stage:
				| "outer-attempt-claim"
				| "current-authority-read"
				| "unit-claim"
				| "guarded-read"
				| "provider-read"
				| "collection-fence"
				| "page-stage"
				| "run-progress",
			operation: () => Promise<T>,
		): Promise<T> {
			const startedAt = performance.now();
			const record = (state: "entered" | "succeeded" | "failed", failure?: unknown) => {
				try {
					let diagnostics: ReturnType<typeof stageFailureDiagnostics> | undefined;
					if (state === "failed") {
						try {
							diagnostics = stageFailureDiagnostics(failure);
						} catch {
							diagnostics = { errorCategory: "other", databaseCode: null, sqliteCode: null };
						}
					}
					context.log.info(
						{
							category: "jellyfin-episode-work-stage",
							stage,
							state,
							elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
							...diagnostics,
						},
						"Jellyfin episode work stage",
					);
				} catch {
					// Diagnostics never replace an operation's result or release its claim.
				}
			};
			record("entered");
			let state: "succeeded" | "failed" = "failed";
			let failure: unknown;
			try {
				const value = await operation();
				state = "succeeded";
				return value;
			} catch (error) {
				failure = error;
				throw error;
			} finally {
				record(state, failure);
			}
		}
		async function readStagedProgress(runId: string, acknowledged: boolean) {
			const read = () =>
				observeWorkStage("run-progress", async () => {
					let progress: JellyfinEpisodeWorkProgress;
					try {
						progress = await withIsolatedRuntimePrismaReadClient(
							context.prisma,
							(reader) => runProgress(reader, runId),
							{ maxWait: 5_000, signal: context.signal },
						);
					} catch (error) {
						checkEpisodeCancellation(context.signal);
						throw error;
					}
					checkEpisodeCancellation(context.signal);
					return progress;
				});
			try {
				return await read();
			} catch (error) {
				// Only repeat the guarded read after acknowledged staging.
				if (
					!acknowledged ||
					!(
						error instanceof RestoreRuntimeAdmissionError ||
						isJellyfinEpisodeSqliteBusyTimeout(error)
					)
				) {
					throw error;
				}
				checkEpisodeCancellation(context.signal);
				return await read();
			}
		}
		const now = context.now ?? new Date();
		const guardOptions = {
			signal: context.signal,
			cleanupRunClaimToken: context.cleanupRunClaimToken,
			now: () => now,
			timeout: JELLYFIN_CACHE_PUBLICATION_TRANSACTION_TIMEOUT_MS,
		};
		let authority: ProviderPublicationAuthority;
		try {
			authority = createProviderPublicationAuthority(context.instance);
		} catch {
			logJellyfinEpisodePrePageFailure(context.log, "current-authority-failed");
			return emptyEpisodeProgress();
		}
		cancellation.authority = authority;
		// A parent library refresh keeps the last published generation intact while
		// it owns the provider status marker. Check that dependency before claiming
		// an episode attempt so waiting does not create a failure or consume a retry.
		try {
			if (await hasCurrentJellyfinLibraryRefreshPending(context.prisma, context.instance, now)) {
				const currentForParentAdmission = await context.prisma.serviceInstance.findFirst({
					where: {
						id: context.instance.id,
						userId: context.instance.userId,
						service: { in: ["JELLYFIN", "EMBY"] },
						enabled: true,
					},
				});
				if (
					currentForParentAdmission &&
					sameProviderPublicationAuthority(
						createProviderPublicationAuthority(currentForParentAdmission),
						authority,
					)
				) {
					return parentRefreshPendingProgress();
				}
			}
		} catch {
			// Preserve the existing admission path when this advisory early check is
			// unavailable; it still performs the authoritative parent read below.
		}
		const retry = context.publicationRetry;
		const expectedRunId = retry?.runId ?? context.expectedCompletedRunId;
		if (retry && (!expectedRunId || expectedRunId !== context.expectedCompletedRunId))
			return { ...emptyEpisodeProgress(), superseded: true };
		let outer: Awaited<ReturnType<typeof claimProviderCacheRefreshAttempt>>;
		try {
			outer = await observeWorkStage("outer-attempt-claim", () =>
				claimProviderCacheRefreshAttempt(
					context.prisma,
					"jellyfin_episode",
					authority,
					guardOptions,
					retry
						? (tx) => canResumeJellyfinEpisodePublication(tx, authority, retry)
						: expectedRunId
							? async (tx) => {
									const run = await tx.providerObservationRun.findFirst({
										where: {
											id: expectedRunId,
											instanceId: authority.id,
											provider: "jellyfin_episode",
											cacheType: "jellyfin_episode",
											connectionGeneration: authority.connectionGeneration,
											identityGeneration: authority.identityGeneration,
											state: "running",
											activeSlotKey: { not: null },
											totalUnits: { gt: 0 },
										},
										select: { totalUnits: true, completedUnits: true },
									});
									return run !== null && run.completedUnits === run.totalUnits;
								}
							: undefined,
				),
			);
		} catch (error) {
			if (
				context.automaticRenewal === "provider-unavailable-cooldown" &&
				context.cleanupRunClaimToken === undefined &&
				authority.service === "JELLYFIN" &&
				isRetryableSqlitePublicationStartRefusal(error)
			) {
				checkEpisodeCancellation(context.signal);
				// No attempt is adopted here. The scheduler must read durable
				// state, and the next slice must re-enter the original claim.
				return {
					...emptyEpisodeProgress(),
					state: "running",
					retryableOuterAttemptContention: true,
				};
			}
			if (isTransientEpisodeDatabaseFailure(error)) throw error;
			logJellyfinEpisodePrePageFailure(context.log, "current-authority-failed");
			return emptyEpisodeProgress();
		}
		if (outer.status === "superseded") {
			return expectedRunId
				? { ...emptyEpisodeProgress(), superseded: true }
				: emptyEpisodeProgress();
		}
		if (
			retry &&
			(outer.status !== "already-running" ||
				outer.attempt.attemptedAt.getTime() !== retry.attemptedAt ||
				outer.attempt.resultMarker !== retry.resultMarker)
		)
			return { ...emptyEpisodeProgress(), superseded: true };
		const attempt = outer.attempt;
		cancellation.attempt = attempt;
		const canFinishAttempt = outer.status === "acquired";
		preRenewal.settle = async () =>
			canFinishAttempt &&
			(await finishProviderCacheRefreshAttemptFailure(
				context.prisma,
				"jellyfin_episode",
				"collection-deferred",
				authority,
				attempt,
				context.log,
				guardOptions,
			)) === "recorded";
		const retryPreRenewal = async (): Promise<JellyfinEpisodeWorkProgress> => ({
			...emptyEpisodeProgress(),
			...((await preRenewal.settle()) && context.automaticRenewal
				? { retryablePreRenewalFailure: true as const }
				: {}),
		});
		const failAttempt = async (
			reasonCode: "coverage-incomplete" | "provider-unavailable",
			runId?: string,
			ownsBoundAttempt = false,
		) => {
			if (runId) await invalidateJellyfinEpisodeRun(context.prisma, runId, now);
			if (canFinishAttempt || ownsBoundAttempt) {
				await finishProviderCacheRefreshAttemptFailure(
					context.prisma,
					"jellyfin_episode",
					reasonCode,
					authority,
					attempt,
					context.log,
					guardOptions,
				);
			}
			return emptyEpisodeProgress();
		};
		const deferForParentRefresh = async (): Promise<JellyfinEpisodeWorkProgress> => {
			if (canFinishAttempt) {
				await finishProviderCacheRefreshAttemptFailure(
					context.prisma,
					"jellyfin_episode",
					"collection-deferred",
					authority,
					attempt,
					context.log,
					guardOptions,
				);
			}
			return parentRefreshPendingProgress();
		};
		// The ordinary SQLite connection may still be reserved by unrelated work.
		// Recheck the owned row on a guarded read lane, then release it before
		// loading the catalog or asking the provider for data.
		const current = await observeWorkStage("current-authority-read", () =>
			withIsolatedRuntimePrismaReadClient(
				context.prisma,
				(reader) =>
					reader.serviceInstance.findFirst({
						where: {
							id: context.instance.id,
							userId: context.instance.userId,
							service: { in: ["JELLYFIN", "EMBY"] },
							enabled: true,
						},
					}),
				{ maxWait: 5_000, signal: context.signal },
			),
		).catch((error: unknown) => {
			checkEpisodeCancellation(context.signal);
			throw error;
		});
		checkEpisodeCancellation(context.signal);
		if (
			!current ||
			!sameProviderPublicationAuthority(createProviderPublicationAuthority(current), authority)
		) {
			logJellyfinEpisodePrePageFailure(context.log, "current-authority-failed");
			return {
				...(await failAttempt("coverage-incomplete")),
				failureCategory: "current-authority-failed",
			};
		}
		const candidateV2State = await hasActiveJellyfinEpisodeV2Candidate(
			context.prisma,
			current.id,
			authority,
		);
		if (candidateV2State === null) {
			logJellyfinEpisodePrePageFailure(context.log, "run-admission-failed");
			return await retryPreRenewal();
		}
		let parentRefusal: JellyfinEpisodeParentRefusal | undefined;
		const parent = await readAuthoritativeLibraryParent(
			context.prisma,
			current as unknown as OwnedProviderPublicationSnapshot,
			now,
			candidateV2State !== false,
			context.automaticRenewal !== undefined,
			(reason) => {
				parentRefusal = reason;
			},
		);
		if (isParentRefreshPending(parent)) return await deferForParentRefresh();
		if (!parent) {
			logJellyfinEpisodePrePageFailure(context.log, "parent-admission-failed", parentRefusal);
			return {
				...(await failAttempt("coverage-incomplete")),
				failureCategory: parentRefusal ?? "parent-admission-failed",
			};
		}
		const catalogGenerationKey =
			candidateV2State === "v2"
				? null
				: parent.catalogProvenance
					? jellyfinEpisodeCatalogGenerationKey(parent.catalogProvenance)
					: null;
		const episodeParentGenerationId = catalogGenerationKey ?? parent.parentGenerationId;
		let snapshot: OwnedProviderPublicationSnapshot;
		let client: JellyfinClient;
		try {
			snapshot = createOwnedJellyfinPublicationSnapshot(
				context.encryptor,
				current as unknown as ServiceInstance,
			);
			client = deps.createClient({
				signal: context.signal,
				baseUrl: snapshot.baseUrl,
				apiKey: snapshot.apiKey,
				log: context.log,
				httpAuthHeaders: snapshot.httpAuthHeaders,
			});
		} catch {
			logJellyfinEpisodePrePageFailure(context.log, "client-preparation-failed");
			return {
				...(await failAttempt("provider-unavailable")),
				failureCategory: "client-preparation-failed",
			};
		}
		const activeRunBeforeDiscovery = await findActiveJellyfinEpisodeRun(
			context.prisma,
			current.id,
			episodeParentGenerationId,
			authority,
		);
		const discoverScopes = async () =>
			await withGuardedProviderCollection(
				context.prisma,
				snapshot,
				context.log,
				async () => {
					const discovered: Array<{ userId: string; userName: string; libraryId: string }> = [];
					const viewers = await client.getUsers();
					if (current.service === "JELLYFIN") {
						// Match the parent collector before reading any per-viewer views.
						// A repeated viewer with disjoint results can have unique pairs.
						const seen = new Set<string>();
						for (const { id } of viewers) {
							if (typeof id !== "string" || !id.trim() || seen.has(id))
								throw new EpisodeViewerInventoryError();
							seen.add(id);
						}
					}
					for (const user of viewers) {
						const libraries =
							current.service === "JELLYFIN"
								? await client.getLibraries(user.id, { watchLibrariesOnly: true })
								: await client.getLibraries(user.id);
						for (const library of libraries) {
							discovered.push({
								userId: user.id,
								userName: user.name,
								libraryId: library.id,
							});
						}
					}
					return discovered;
				},
				guardOptions,
			);
		const savedPlan = await findSavedJellyfinEpisodeV2Plan(
			context.prisma,
			current.id,
			episodeParentGenerationId,
			authority,
			parent.parentGenerationId,
			parent.catalogProvenance,
		);
		if (savedPlan?.kind === "unavailable") {
			logJellyfinEpisodePrePageFailure(context.log, "run-admission-failed");
			return await retryPreRenewal();
		}
		// The outer claim protects the cache marker, but the run may have
		// settled or changed while the parent catalog and saved plan were read.
		if (
			expectedRunId &&
			(savedPlan?.kind !== "valid" ||
				savedPlan.run.id !== expectedRunId ||
				(retry &&
					(savedPlan.run.authorityKey !== retry.authorityKey ||
						savedPlan.run.activeSlotKey !== retry.activeSlotKey ||
						savedPlan.run.parentGenerationId !== retry.parentGenerationId ||
						savedPlan.run.targetDigest !== retry.targetDigest ||
						savedPlan.run.totalUnits !== retry.totalUnits ||
						savedPlan.run.totalWork !== retry.totalWork)) ||
				savedPlan.run.state !== "running" ||
				savedPlan.run.completedUnits !== savedPlan.run.totalUnits)
		) {
			await preRenewal.settle();
			return { ...emptyEpisodeProgress(), superseded: true };
		}
		if (savedPlan?.kind === "invalid") {
			markAdmissionStarted();
			logJellyfinEpisodePrePageFailure(
				context.log,
				"scope-plan-failed",
				"scope-saved-plan-invalid",
			);
			const settlement = await invalidateJellyfinEpisodeAttempt({
				prisma: context.prisma,
				authority,
				attempt,
				runId: savedPlan.run.id,
				now,
				cleanupRunClaimToken: context.cleanupRunClaimToken,
			});
			return {
				...emptyEpisodeProgress(),
				...(settlement === "recorded"
					? { replanRequired: true, failureCategory: "scope-saved-plan-invalid" }
					: { superseded: true }),
			};
		}
		const activeEpisodeParentGenerationId =
			savedPlan?.kind === "valid" ? savedPlan.run.parentGenerationId : episodeParentGenerationId;
		const activeCatalog =
			savedPlan?.kind === "valid" ? savedPlan.catalogProvenance : parent.catalogProvenance;
		let scopes: Array<{ userId: string; userName: string; libraryId: string }>;
		let plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
		let run: Awaited<ReturnType<typeof createOrLoadObservationRun>>;
		if (savedPlan?.kind === "valid") {
			plan = savedPlan.plan;
			scopes = savedPlan.scopes;
			run = savedPlan.run;
			const automaticV3Recovery =
				context.automaticRenewal === "provider-unavailable-cooldown" &&
				run.state === "failed" &&
				run.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX);
			if (
				automaticV3Recovery &&
				run.nextAttemptAt === null &&
				(await hasExhaustedObservationRunRetries(context.prisma, {
					runId: run.id,
					authorityKey: run.authorityKey,
				}))
			) {
				if (!canFinishAttempt) {
					return { ...(await runProgress(context.prisma, run.id)), renewalDeferred: true };
				}
				markAdmissionStarted();
				const renewed = await renewExhaustedObservationRun(context.prisma, {
					mode: "provider-unavailable-cooldown",
					runId: run.id,
					instanceId: current.id,
					userId: current.userId,
					authorityKey: run.authorityKey,
					parentGenerationId: run.parentGenerationId!,
					targetDigest: plan.targetDigest,
					connectionGeneration: authority.connectionGeneration,
					identityGeneration: authority.identityGeneration,
					now,
				});
				if (renewed === "deferred") {
					const renewalDeadline = await getAutomaticObservationRenewalDeadline(context.prisma, {
						runId: run.id,
						instanceId: current.id,
						userId: current.userId,
						authorityKey: run.authorityKey,
						parentGenerationId: run.parentGenerationId!,
						targetDigest: plan.targetDigest,
						connectionGeneration: authority.connectionGeneration,
						identityGeneration: authority.identityGeneration,
						now,
					});
					const settlement = await finishProviderCacheRefreshAttemptFailure(
						context.prisma,
						"jellyfin_episode",
						"collection-deferred",
						authority,
						attempt,
						context.log,
						guardOptions,
						async (tx) =>
							await canSettleAutomaticObservationRenewalDeferred(tx, {
								runId: run.id,
								instanceId: current.id,
								authorityKey: run.authorityKey,
								parentGenerationId: run.parentGenerationId!,
								targetDigest: plan.targetDigest,
								connectionGeneration: authority.connectionGeneration,
								identityGeneration: authority.identityGeneration,
								now,
							}),
					);
					return {
						...(await runProgress(context.prisma, run.id)),
						progressed: false,
						renewalDeferred: true,
						...(settlement === "recorded" &&
						renewalDeadline &&
						renewalDeadline.getTime() > now.getTime()
							? { renewalDeadline }
							: {}),
					};
				}
				run = await context.prisma.providerObservationRun.findUniqueOrThrow({
					where: { id: run.id },
				});
			}
			// Automatic refresh must preserve a retryable V3 run's persisted deadline.
			// Explicit Retry may reset a failed epoch using the saved catalog authority.
			markAdmissionStarted();
			if (context.resumeFailed && run.state === "failed" && !automaticV3Recovery) {
				try {
					run = await createOrLoadObservationRun(context.prisma, {
						authority: {
							provider: "jellyfin_episode",
							cacheType: "jellyfin_episode",
							instanceId: current.id,
							parentGenerationId: run.parentGenerationId,
							targetDigest: plan.targetDigest,
							connectionGeneration: authority.connectionGeneration,
							identityGeneration: authority.identityGeneration,
						},
						units: plan.units,
						resumeFailed: true,
					});
				} catch {
					logJellyfinEpisodePrePageFailure(context.log, "run-admission-failed");
					return await failAttempt("provider-unavailable");
				}
			}
		} else {
			markAdmissionStarted();
			// A disappearing candidate cannot turn last-good continuation authority
			// into permission to create a new plan.
			if (parent.temporaryUnavailable) return await failAttempt("provider-unavailable");
			try {
				scopes = await discoverScopes();
			} catch (error) {
				if (isEpisodeCancellation(error)) throw error;
				if (error instanceof EpisodeViewerInventoryError) {
					logJellyfinEpisodePrePageFailure(
						context.log,
						"scope-discovery-failed",
						"scope-viewer-invalid",
					);
					return {
						...(await failAttempt("coverage-incomplete")),
						failureCategory: "scope-viewer-invalid",
					};
				}
				logJellyfinEpisodePrePageFailure(context.log, classifyJellyfinEpisodeScopeFailure(error));
				if (isIdentityUnavailable(error) && activeRunBeforeDiscovery) {
					return {
						...(await runProgress(context.prisma, activeRunBeforeDiscovery.id)),
						retryableDependencyFailure: true,
						progressed: false,
					};
				}
				return await failAttempt(
					isTerminalIdentityAuthorityFailure(error)
						? "coverage-incomplete"
						: "provider-unavailable",
					isTerminalIdentityAuthorityFailure(error)
						? (activeRunBeforeDiscovery?.id ?? undefined)
						: undefined,
				);
			}
			const refusePlan = async (failureCategory: ScopePlanRefusal) => {
				logJellyfinEpisodePrePageFailure(context.log, "scope-plan-failed", failureCategory);
				return { ...(await failAttempt("coverage-incomplete")), failureCategory };
			};
			if (scopes.length === 0) return await refusePlan("scope-no-targets");
			if (current.service === "JELLYFIN" && parent.catalogProvenance) {
				const mismatch = catalogScopeMismatch(parent.catalogProvenance, scopes);
				if (mismatch) return await refusePlan(mismatch);
			}
			try {
				plan = buildJellyfinEpisodeScopePlan(
					scopes,
					{
						parentLibraryGenerationId: parent.generationId,
						parentLibraryMetadataFingerprint: parent.metadataFingerprint,
						...(parent.catalogProvenance && parent.parentDependencyFingerprint
							? { parentLibraryDependencyFingerprint: parent.parentDependencyFingerprint }
							: {}),
						...(parent.catalogProvenance ? { catalogProvenance: parent.catalogProvenance } : {}),
					},
					current.service === "JELLYFIN" ? JELLYFIN_EPISODE_NEW_RUN_PAGE_SIZE : 1_000,
				);
			} catch {
				return await refusePlan("scope-plan-invalid");
			}
			if (plan.targetCount === 0) return await refusePlan("scope-no-targets");
			try {
				run = await createOrLoadObservationRun(context.prisma, {
					authority: {
						provider: "jellyfin_episode",
						cacheType: "jellyfin_episode",
						instanceId: current.id,
						parentGenerationId: episodeParentGenerationId,
						targetDigest: plan.targetDigest,
						connectionGeneration: authority.connectionGeneration,
						identityGeneration: authority.identityGeneration,
					},
					units: plan.units,
					resumeFailed: context.resumeFailed,
				});
			} catch {
				logJellyfinEpisodePrePageFailure(context.log, "run-admission-failed");
				return await failAttempt("coverage-incomplete");
			}
		}
		const runOwnsAttempt =
			run.instanceId === current.id &&
			run.provider === "jellyfin_episode" &&
			run.cacheType === "jellyfin_episode" &&
			run.parentGenerationId === activeEpisodeParentGenerationId &&
			run.targetDigest === plan.targetDigest &&
			run.connectionGeneration === authority.connectionGeneration &&
			run.identityGeneration === authority.identityGeneration;
		const automaticRenewalDeadline = async () => {
			if (!runOwnsAttempt) return null;
			return await getAutomaticObservationRenewalDeadline(context.prisma, {
				runId: run.id,
				instanceId: current.id,
				userId: current.userId,
				authorityKey: run.authorityKey,
				parentGenerationId: run.parentGenerationId!,
				targetDigest: plan.targetDigest,
				connectionGeneration: authority.connectionGeneration,
				identityGeneration: authority.identityGeneration,
				now: context.now ?? new Date(),
			});
		};
		const finishAttemptIfExhausted = async () =>
			await finishProviderCacheRefreshAttemptFailure(
				context.prisma,
				"jellyfin_episode",
				"provider-unavailable",
				authority,
				attempt,
				context.log,
				guardOptions,
				async (tx) =>
					await hasExhaustedObservationRunRetries(tx, {
						runId: run.id,
						authorityKey: run.authorityKey,
					}),
			);
		const finishAttemptIfRetryDeferred = async () => {
			if (!runOwnsAttempt) return null;
			return await finishProviderCacheRefreshAttemptFailure(
				context.prisma,
				"jellyfin_episode",
				"collection-deferred",
				authority,
				attempt,
				context.log,
				guardOptions,
				async (tx) =>
					(await tx.providerObservationRun.count({
						where: {
							id: run.id,
							instanceId: current.id,
							provider: "jellyfin_episode",
							cacheType: "jellyfin_episode",
							authorityKey: run.authorityKey,
							activeSlotKey: { not: null },
							parentGenerationId: run.parentGenerationId,
							targetDigest: plan.targetDigest,
							connectionGeneration: authority.connectionGeneration,
							identityGeneration: authority.identityGeneration,
							state: "failed",
							nextAttemptAt: { not: null },
							units: { none: { state: "running" } },
						},
					})) === 1,
			);
		};
		let claims: ObservationUnitClaim[];
		try {
			claims = await observeWorkStage("unit-claim", async () => {
				if (expectedRunId) return [];
				const input = { runId: run.id, now };
				if (activeCatalog && runOwnsAttempt && authority.service === "JELLYFIN")
					return await claimJellyfinObservationBatch(context.prisma, input);
				const single = await claimObservationUnit(context.prisma, input);
				return single ? [single] : [];
			});
		} catch (error) {
			if (
				context.automaticRenewal !== "provider-unavailable-cooldown" ||
				authority.service !== "JELLYFIN" ||
				!runOwnsAttempt ||
				run.state !== "running" ||
				(!isJellyfinEpisodeSqliteBusyTimeout(error) &&
					!isRetryableSqlitePublicationStartRefusal(error))
			)
				throw error;
			checkEpisodeCancellation(context.signal);
			return { ...emptyEpisodeProgress(), state: "running", retryableClaimContention: true };
		}
		const [claim, peer] = claims;
		if (peer) cancellation.batch = claims;
		else if (claim) cancellation.claim = claim;
		checkEpisodeCancellation(context.signal);
		if (!claim) {
			const progress = await runProgress(context.prisma, run.id);
			if (
				expectedRunId &&
				(progress.state !== "running" ||
					progress.totalUnits <= 0 ||
					progress.completedUnits !== progress.totalUnits)
			) {
				await preRenewal.settle();
				return { ...emptyEpisodeProgress(), superseded: true };
			}
			if (progress.completedUnits !== progress.totalUnits) {
				const deferred = progress.state === "failed" ? await finishAttemptIfRetryDeferred() : null;
				const settlement =
					runOwnsAttempt && progress.state === "failed" && deferred !== "recorded"
						? await finishAttemptIfExhausted()
						: null;
				const renewalDeadline = settlement === "recorded" ? await automaticRenewalDeadline() : null;
				return {
					...progress,
					progressed: false,
					...(renewalDeadline ? { renewalDeadline } : {}),
				};
			}
			if (parent.temporaryUnavailable) {
				return { ...progress, retryableDependencyFailure: true, progressed: false };
			}
			const replayInput =
				activeCatalog &&
				activeEpisodeParentGenerationId &&
				runOwnsAttempt &&
				authority.service === "JELLYFIN"
					? {
							prisma: context.prisma,
							authority,
							attempt,
							runId: run.id,
							catalogKey: activeEpisodeParentGenerationId,
							scopes,
							cleanupRunClaimToken: context.cleanupRunClaimToken,
						}
					: undefined;
			if (replayInput) {
				try {
					if (await hasActiveJellyfinEpisodeReplay(replayInput)) {
						if (expectedRunId) return { ...progress, progressed: true };
						const outcome = await claimJellyfinEpisodeReplayPage(replayInput, context.now);
						if (outcome.kind === "fallback") return { ...progress, progressed: true };
						if (outcome.kind === "busy") return { ...progress, progressed: false };
						if (outcome.kind !== "claimed") {
							return { ...progress, retryableDependencyFailure: true, progressed: false };
						}
						const { claim } = outcome;
						let page: JellyfinEpisodeCollectedPage | null = null;
						try {
							page = await withGuardedProviderCollection(
								context.prisma,
								snapshot,
								context.log,
								async () =>
									await deps.readPage(
										{
											baseUrl: snapshot.baseUrl,
											apiKey: snapshot.apiKey,
											httpAuthHeaders: snapshot.httpAuthHeaders,
											userId: claim.scope.userId,
											libraryId: claim.scope.libraryId,
											startIndex: claim.cursor,
											limit: claim.pageSize,
										},
										client,
										context.signal,
									),
								guardOptions,
							);
						} catch (error) {
							if (isEpisodeCancellation(error) || isTerminalIdentityAuthorityFailure(error))
								throw error;
						}
						checkEpisodeCancellation(context.signal);
						const staged = await retryJellyfinEpisodePageStaging(context, () =>
							stageJellyfinEpisodeReplayPage(replayInput, claim, page, context.now),
						);
						return { ...progress, progressed: staged !== "stale" };
					}
				} catch (error) {
					if (isEpisodeCancellation(error)) throw error;
					// Leave the exact replay claim and original attempt intact on an
					// uncertain read or write. The next invocation checks durable state.
					return { ...progress, retryableDependencyFailure: true, progressed: false };
				}
			}
			const failFinalization = async (
				invalidateRun: boolean,
			): Promise<JellyfinEpisodeWorkProgress> => {
				// This wake may publish the unchanged work, never invalidate it or settle a successor.
				if (retry) return { ...emptyEpisodeProgress(), superseded: true };
				if (!replayInput)
					return await failAttempt(
						"coverage-incomplete",
						invalidateRun ? run.id : undefined,
						runOwnsAttempt,
					);
				let deferredForReplay = false;
				const canSettle = async (tx: Prisma.TransactionClient) => {
					deferredForReplay = await hasActiveJellyfinEpisodeReplay(replayInput, tx);
					return !deferredForReplay;
				};
				if (invalidateRun) {
					const settlement = await invalidateJellyfinEpisodeAttempt({
						...replayInput,
						now,
						canInvalidate: canSettle,
					});
					if (!deferredForReplay && settlement === "superseded") {
						return { ...emptyEpisodeProgress(), superseded: true };
					}
				} else
					await finishProviderCacheRefreshAttemptFailure(
						context.prisma,
						"jellyfin_episode",
						"coverage-incomplete",
						authority,
						attempt,
						context.log,
						guardOptions,
						canSettle,
					);
				return deferredForReplay ? { ...progress, progressed: true } : emptyEpisodeProgress();
			};
			let inlineProposal: InlineEpisodeProposal | undefined;
			let inlinePublicationConfirmed = false;
			const reconcileFinalization = async (
				inlineV3?: true,
			): Promise<JellyfinEpisodeWorkProgress | null> => {
				try {
					// A winner for the same run and millisecond could be another claimant.
					const publishedItemCount =
						inlineV3 && !inlineProposal
							? null
							: await readCompletedJellyfinEpisodePublication(context.prisma, {
									userId: current.userId,
									instanceId: current.id,
									runId: run.id,
									attempt,
									...(inlineV3 && { inlineV3, proposal: inlineProposal }),
								});
					if (publishedItemCount !== null) {
						// The separate progress read can fail after proof. Keep this only for diagnostics.
						if (inlineV3) inlinePublicationConfirmed = true;
						return {
							...(await runProgress(context.prisma, run.id)),
							publishedItemCount,
							progressed: false,
						};
					}
					if (replayInput && (await hasActiveJellyfinEpisodeReplay(replayInput)))
						return { ...progress, progressed: true };
				} catch {
					// An unavailable readback cannot discard resumable stages.
				}
				return null;
			};
			const allowScopeReplay = replayInput && !expectedRunId ? (true as const) : undefined;
			const admissionStartedAt = performance.now();
			const logAdmission = (outcome: string) => {
				try {
					context.log.info(
						{
							category: "jellyfin-episode-finalizer-admission-timing",
							outcome,
							durationMs: Math.max(0, Math.round(performance.now() - admissionStartedAt)),
						},
						"Jellyfin episode finalizer admission timing",
					);
				} catch {
					// Timing diagnostics cannot change retry or publication authority.
				}
			};
			let finalScopes: Array<{ userId: string; userName: string; libraryId: string }>;
			try {
				finalScopes = await discoverScopes();
			} catch (error) {
				if (isEpisodeCancellation(error)) throw error;
				logAdmission("scope-unavailable");
				if (error instanceof EpisodeViewerInventoryError) {
					// A repeated or missing viewer ID invalidates this staged plan.
					// Do not wait for the same completed scopes to become eligible.
					logJellyfinEpisodePrePageFailure(
						context.log,
						"scope-discovery-failed",
						"scope-viewer-invalid",
					);
					const settled = await failFinalization(true);
					return !settled.superseded &&
						(settled.state === "failed" || settled.state === "invalidated")
						? { ...settled, failureCategory: "scope-viewer-invalid" }
						: settled;
				}
				logJellyfinEpisodePrePageFailure(context.log, classifyJellyfinEpisodeScopeFailure(error));
				if (isIdentityUnavailable(error)) {
					return { ...progress, retryableDependencyFailure: true, progressed: false };
				}
				if (isTerminalIdentityAuthorityFailure(error)) {
					return await failFinalization(true);
				}
				return { ...progress, retryableDependencyFailure: true, progressed: false };
			}
			if (retry && (!activeCatalog || catalogScopeMismatch(activeCatalog, finalScopes))) {
				return { ...emptyEpisodeProgress(), superseded: true };
			}
			// Discovery can be slow. Re-read the parent before entering a finalizer
			// that intentionally invalidates stale authority inside its transaction.
			const finalNow = context.now ?? new Date();
			const finalParent = await readAuthoritativeLibraryParent(context.prisma, snapshot, finalNow);
			if (isParentRefreshPending(finalParent)) {
				logAdmission("parent-wait");
				return await deferForParentRefresh();
			}
			if (!finalParent) {
				const lastGood =
					savedPlan?.kind === "valid"
						? await readAuthoritativeLibraryParent(context.prisma, snapshot, finalNow, true)
						: null;
				if (isParentRefreshPending(lastGood)) {
					logAdmission("parent-wait");
					return await deferForParentRefresh();
				}
				if (
					lastGood?.temporaryUnavailable &&
					(activeCatalog
						? catalogProvenanceIsCompatible(activeCatalog, lastGood.catalogProvenance)
						: lastGood.parentGenerationId === activeEpisodeParentGenerationId)
				) {
					logAdmission("parent-unavailable");
					return { ...progress, retryableDependencyFailure: true, progressed: false };
				}
				logAdmission("parent-invalid");
				return await failFinalization(true);
			}
			const finalCatalogCompatible = activeCatalog
				? catalogProvenanceIsCompatible(activeCatalog, finalParent.catalogProvenance)
				: finalParent.parentGenerationId === activeEpisodeParentGenerationId;
			if (!finalCatalogCompatible) {
				logAdmission("parent-changed");
				return await failFinalization(true);
			}
			logAdmission("admitted");
			if (replayInput) {
				context.onPublicationEntry?.({
					userId: authority.userId,
					instanceId: authority.id,
					connectionGeneration: authority.connectionGeneration,
					identityGeneration: authority.identityGeneration,
					runId: run.id,
					authorityKey: run.authorityKey,
					activeSlotKey: run.activeSlotKey,
					parentGenerationId: run.parentGenerationId,
					targetDigest: run.targetDigest,
					totalUnits: run.totalUnits,
					totalWork: run.totalWork,
					attemptedAt: attempt.attemptedAt.getTime(),
					resultMarker: attempt.resultMarker,
				});
			}
			let workerWaitMs: number | undefined;
			const workerUnavailable = async (
				reasonCode:
					| "transport-failed"
					| "transaction-expired"
					| "database-contention"
					| "unknown" = "unknown",
				phase?: "connection" | "publication",
				durationMs?: number,
				stage?: JellyfinEpisodeFinalizerFailureStage,
				code?: JellyfinEpisodeFinalizerFailureCode,
				nativeWatchDiagnostics?: NativeWatchStageFailureDiagnostics,
				loopObservation?: FinalizerLoopDiagnostics,
				transportDiagnostics?: FinalizerTransportFailureDiagnostics,
			): Promise<JellyfinEpisodeWorkProgress> => {
				try {
					context.log.warn(
						{
							category: "jellyfin-episode-finalizer-worker-unavailable",
							reasonCode,
							...finalizerTransportDiagnosticsFrom(transportDiagnostics),
							...(phase ? { phase } : {}),
							...(stage ? { stage } : {}),
							...(code ? { code } : {}),
							...sanitizeNativeWatchStageFailureDiagnostics(stage, nativeWatchDiagnostics),
							loopObservation: finalizerLoopDiagnosticsFrom({ loopObservation }),
							...(durationMs === undefined ? {} : { durationMs }),
							...(workerWaitMs === undefined ? {} : { workerWaitMs }),
						},
						"Jellyfin episode finalizer worker unavailable",
					);
				} catch {
					// Diagnostic logging cannot invalidate resumable staged evidence.
				}
				// A transport refusal cannot distinguish a committed fallback from no
				// commit. Keep the V3 attempt for the next durable-state inspection.
				if (replayInput && (reasonCode === "transport-failed" || stage === "read-completed"))
					return { ...progress, retryableDependencyFailure: true, progressed: false };
				if (canFinishAttempt || runOwnsAttempt) {
					try {
						if (replayInput && (await hasActiveJellyfinEpisodeReplay(replayInput)))
							return { ...progress, progressed: true };
						await finishProviderCacheRefreshAttemptFailure(
							context.prisma,
							"jellyfin_episode",
							"provider-unavailable",
							authority,
							attempt,
							context.log,
							guardOptions,
							async (tx) =>
								!(replayInput && (await hasActiveJellyfinEpisodeReplay(replayInput, tx))) &&
								(await tx.jellyfinEpisodePreparation.count({
									where: {
										runId: run.id,
										instanceId: current.id,
										generationId: run.id,
										state: { in: ["preparing", "verified"] },
										leaseExpiresAt: { gt: new Date() },
									},
								})) === 0,
						);
					} catch {
						// A failed attempt-status write cannot discard resumable stages.
					}
				}
				return { ...progress, retryableDependencyFailure: true, progressed: false };
			};
			let postgresStartedAt: number | undefined;
			try {
				const timingRef: { current?: JellyfinEpisodeFinalizationTiming; rawTotalMs?: number } = {};
				let finalizationCallDurationMs: number;
				let outerOverheadMs: number | undefined;
				let cleanupMs: number;
				let cleanupFailed = false;
				let nativeWatchPreparationTiming: NativeWatchPreparationTiming | undefined;
				let finalized: {
					published: boolean;
					itemCount: number;
					replayReserved?: true;
					replayFallback?: true;
					replayPending?: true;
				};
				const postgres = /^postgres(ql)?:\/\//i.test(context.databaseUrl ?? "");
				if (context.databaseUrl && !postgres) {
					if (snapshot.service !== "JELLYFIN" && snapshot.service !== "EMBY") {
						return await failFinalization(true);
					}
					let workerResult: Awaited<ReturnType<typeof runJellyfinEpisodeFinalizerWorker>>;
					const workerWaitStartedAt = performance.now();
					try {
						workerResult = await runJellyfinEpisodeFinalizerWorker(
							{
								databaseUrl: context.databaseUrl,
								userId: current.userId,
								instance: snapshot as JellyfinEpisodeFinalizationWorkerPayload["instance"],
								runId: run.id,
								scopes: finalScopes,
								attempt,
								now: finalNow,
								...(allowScopeReplay && { allowScopeReplay }),
								...(retry && { recoveryOnly: true as const }),
								...(context.cleanupRunClaimToken
									? { cleanupRunClaimToken: context.cleanupRunClaimToken }
									: {}),
							},
							{ signal: context.signal },
						);
					} catch (error) {
						workerWaitMs = Math.max(0, Math.round(performance.now() - workerWaitStartedAt));
						if (retry) {
							checkEpisodeCancellation(context.signal);
							return { ...emptyEpisodeProgress(), superseded: true };
						}
						const reconciled = await reconcileFinalization();
						if (reconciled) return reconciled;
						checkEpisodeCancellation(context.signal);
						return await workerUnavailable(
							"transport-failed",
							undefined,
							undefined,
							undefined,
							undefined,
							undefined,
							finalizerLoopDiagnosticsFrom(error),
							finalizerTransportDiagnosticsFrom(error),
						);
					}
					workerWaitMs = Math.max(0, Math.round(performance.now() - workerWaitStartedAt));
					if (workerResult.status === "cancelled")
						throw new ProviderIdentityGuardError(
							"PUBLICATION_CANCELLED",
							"Episode publication cancelled.",
						);
					if (retry && workerResult.status !== "published")
						return { ...emptyEpisodeProgress(), superseded: true };
					if (
						workerResult.status === "replay-reserved" ||
						workerResult.status === "replay-fallback" ||
						workerResult.status === "replay-pending"
					)
						return { ...progress, progressed: true };
					if (workerResult.status === "identity-unavailable") {
						return { ...progress, retryableDependencyFailure: true, progressed: false };
					}
					if (workerResult.status !== "published") {
						if (workerResult.status === "not-published") {
							try {
								context.log.warn(
									{
										category: "jellyfin-episode-finalizer-not-published",
										reason: workerResult.reason ?? "unknown",
										...(workerResult.guardReason ? { guardReason: workerResult.guardReason } : {}),
										...(workerResult.evidenceConflict
											? { evidenceConflict: workerResult.evidenceConflict }
											: {}),
										workerWaitMs,
									},
									"Jellyfin episode finalizer did not publish",
								);
							} catch {
								// Diagnostics cannot change publication or retry authority.
							}
							if (workerResult.reason === "lease-busy" || workerResult.reason === "lease-lost")
								return { ...progress, retryableDependencyFailure: true, progressed: false };
							return await failFinalization(false);
						}
						if (workerResult.status === "failed")
							return await workerUnavailable(
								workerResult.failureCategory,
								workerResult.failurePhase,
								workerResult.failureElapsedMs,
								workerResult.failureStage,
								workerResult.failureCode,
								workerResult,
								finalizerLoopDiagnosticsFrom(workerResult),
							);
						return await failFinalization(true);
					}
					finalized = { published: true, itemCount: workerResult.itemCount };
					try {
						nativeWatchPreparationTiming = sanitizeNativeWatchPreparationTiming(
							Object.getOwnPropertyDescriptor(workerResult, "nativeWatchPreparationTiming")?.value,
						);
					} catch {
						// Injected or malformed optional diagnostics cannot change publication.
					}
					if (workerResult.timing) timingRef.current = workerResult.timing;
					finalizationCallDurationMs = workerResult.finalizationCallMs;
					outerOverheadMs = workerResult.outerOverheadMs;
					cleanupMs = workerResult.cleanupMs;
					cleanupFailed = workerResult.cleanupFailed;
				} else {
					const finalizationStartedAt = performance.now();
					if (postgres) postgresStartedAt = finalizationStartedAt;
					finalized = await withGuardedProviderPublication(
						context.prisma,
						snapshot,
						context.log,
						async () => undefined,
						async (tx) =>
							await finalizeJellyfinEpisodeRun({
								prisma: context.prisma,
								transaction: tx,
								databaseUrl: context.databaseUrl,
								checkCancellation: () => checkEpisodeCancellation(context.signal),
								...(retry && {
									canResumePublication: (locked) =>
										canResumeJellyfinEpisodePublication(locked, authority, retry),
								}),
								onInlineProposal: (proposal) => {
									inlineProposal = proposal;
								},
								userId: current.userId,
								instance: current,
								runId: run.id,
								scopes: finalScopes,
								attempt,
								now: finalNow,
								allowScopeReplay,
								recordTiming: (timing, rawTotalMs) => {
									timingRef.current = timing;
									timingRef.rawTotalMs = rawTotalMs;
								},
							}),
						{ ...guardOptions, now: () => finalNow },
					);
					// A later cleanup or progress-read error is not a publication exception.
					postgresStartedAt = undefined;
					finalizationCallDurationMs = performance.now() - finalizationStartedAt;
					if (finalized.replayReserved || finalized.replayFallback || finalized.replayPending)
						return { ...progress, progressed: true };
					if (!finalized.published) return await failFinalization(false);
					const cleanupStartedAt = performance.now();
					try {
						await cleanupPublishedJellyfinEpisodeArtifacts(context.prisma, current.id, run.id, {
							dbProvider: context.databaseUrl
								? /^postgres(ql)?:\/\//i.test(context.databaseUrl)
									? "postgresql"
									: "sqlite"
								: undefined,
						});
					} catch {
						cleanupFailed = true;
					}
					cleanupMs = Math.max(0, Math.round(performance.now() - cleanupStartedAt));
				}
				if (!finalized.published) return await failFinalization(true);
				if (cleanupFailed) {
					context.log.warn(
						{ category: "jellyfin-episode-post-publication-cleanup-failed" },
						"Jellyfin episode post-publication cleanup deferred",
					);
				}
				try {
					if (timingRef.current && typeof context.log.info === "function") {
						context.log.info(
							{
								category: "jellyfin-episode-finalization-timing",
								...timingRef.current,
								...(nativeWatchPreparationTiming ? { nativeWatchPreparationTiming } : {}),
								finalizationCallMs: Math.max(0, Math.round(finalizationCallDurationMs)),
								...(workerWaitMs === undefined ? {} : { workerWaitMs }),
								outerOverheadMs: Math.max(
									0,
									Math.round(
										outerOverheadMs ?? finalizationCallDurationMs - (timingRef.rawTotalMs ?? 0),
									),
								),
								cleanupMs,
							},
							"Jellyfin episode finalization timing",
						);
					}
				} catch {
					// Diagnostics cannot change the committed publication result.
				}
				return {
					...(await runProgress(context.prisma, run.id)),
					publishedItemCount: finalized.itemCount,
					progressed: false,
				};
			} catch (error) {
				if (isEpisodeCancellation(error)) throw error;
				if (isIdentityUnavailable(error)) {
					return { ...progress, retryableDependencyFailure: true, progressed: false };
				}
				// Measure only the guarded call. A rejected reply doesn't establish rollback.
				const durationMs =
					postgresStartedAt === undefined
						? undefined
						: Math.max(0, Math.round(performance.now() - postgresStartedAt));
				const reconciled = replayInput ? await reconcileFinalization(true) : null;
				if (durationMs !== undefined) {
					try {
						context.log.warn(
							{
								category: "jellyfin-episode-inline-publication-exception",
								configuredProvider: "postgresql",
								durationMs,
								outcome: inlinePublicationConfirmed
									? "published"
									: reconciled?.progressed
										? "replay-active"
										: "unconfirmed",
								...inlinePublicationDiagnostics(error),
							},
							"Jellyfin episode inline publication raised an exception",
						);
					} catch {
						// Diagnostics must never change reconciliation or settle a second attempt.
					}
				}
				if (replayInput) {
					return reconciled ?? { ...progress, retryableDependencyFailure: true, progressed: false };
				}
				return await failFinalization(true);
			}
		}
		type PageWork = {
			claim: ObservationUnitClaim;
			scope: JellyfinEpisodeScope;
			pageSize: JellyfinEpisodePageSize;
			requestedUncounted: boolean;
			pageRejection?: JellyfinEpisodePageRejectionReason;
			providerReadMs: number;
			guardMs: number;
			stageMs: number;
			itemCount: number;
			outcome: "progressed" | "rejected" | "failed";
			stageCompletedAt: number | null;
			guardStartedAt: number;
		};
		function pageWork(claim: ObservationUnitClaim): PageWork | null {
			const persisted = claimScope(claim.scopePayload);
			const pageSize = jellyfinEpisodePageSizeFromPayload(claim.scopePayload);
			const scope = persisted
				? scopes.find(
						(candidate) =>
							candidate.userId === persisted.userId && candidate.libraryId === persisted.libraryId,
					)
				: undefined;
			if (!scope || pageSize === null) return null;
			return {
				claim,
				scope,
				pageSize,
				// Use the counter read with the claim. Staging independently
				// authenticates the current claim and provider authority.
				requestedUncounted:
					Boolean(activeCatalog) &&
					runOwnsAttempt &&
					claim.cursor > 0 &&
					claim.expectedRawCount !== null &&
					claim.cursor + pageSize < claim.expectedRawCount &&
					claim.attemptCount === 0,
				providerReadMs: 0,
				guardMs: 0,
				stageMs: 0,
				itemCount: 0,
				outcome: "failed",
				stageCompletedAt: null,
				guardStartedAt: performance.now(),
			};
		}

		async function collectPage(work: PageWork) {
			const { claim, scope, pageSize } = work;
			try {
				const page = await observeWorkStage("guarded-read", async () => {
					const collectedPage = await withGuardedProviderCollection(
						context.prisma,
						snapshot,
						context.log,
						async () => {
							const readStartedAt = performance.now();
							try {
								return await observeWorkStage(
									"provider-read",
									async () =>
										await deps.readPage(
											{
												baseUrl: snapshot.baseUrl,
												apiKey: snapshot.apiKey,
												httpAuthHeaders: snapshot.httpAuthHeaders,
												userId: scope.userId,
												libraryId: scope.libraryId,
												startIndex: claim.cursor,
												limit: pageSize,
												...(work.requestedUncounted ? { uncounted: true as const } : {}),
											},
											client,
											context.signal,
										),
								);
							} finally {
								work.providerReadMs = performance.now() - readStartedAt;
							}
						},
						guardOptions,
					);
					// Completed collection admission grants no durable publication;
					// the separately fenced page-stage below owns persistent writes.
					return await observeWorkStage("collection-fence", async () => collectedPage);
				});
				work.itemCount = page.items.length;
				return page;
			} finally {
				work.guardMs = performance.now() - work.guardStartedAt;
			}
		}
		async function stagePage(work: PageWork, page: JellyfinEpisodeCollectedPage, owned = false) {
			const { claim, scope } = work;
			const stageStartedAt = performance.now();
			try {
				const progressed = await observeWorkStage(
					"page-stage",
					async () =>
						await retryJellyfinEpisodePageStaging(context, () =>
							stageJellyfinEpisodePage(
								context.prisma,
								claim,
								scope,
								page,
								now,
								(reason: JellyfinEpisodePageRejectionReason) => {
									work.pageRejection = reason;
									if (typeof context.log.warn !== "function") return;
									context.log.warn(
										{ category: "episode-page-rejected", reason },
										"Jellyfin episode page unavailable",
									);
								},
								owned
									? { authority, attempt, cleanupRunClaimToken: context.cleanupRunClaimToken }
									: undefined,
							),
						),
				);
				work.outcome = progressed ? "progressed" : "rejected";
				return progressed;
			} finally {
				work.stageCompletedAt = performance.now();
				work.stageMs = work.stageCompletedAt - stageStartedAt;
			}
		}
		function logPageTiming(work: PageWork) {
			try {
				if (typeof context.log.info === "function") {
					const finishedAt = performance.now();
					const elapsed = (duration: number) => Math.max(0, Math.round(duration));
					context.log.info(
						{
							category: "jellyfin-episode-page-timing",
							phase: work.claim.phase === "verify" ? "verify" : "collect",
							outcome: work.outcome,
							itemCount: work.itemCount,
							prePageMs: elapsed(work.guardStartedAt - workItemStartedAt),
							guardMs: elapsed(work.guardMs),
							providerReadMs: elapsed(work.providerReadMs),
							stageMs: elapsed(work.stageMs),
							postStageMs:
								work.stageCompletedAt === null ? 0 : elapsed(finishedAt - work.stageCompletedAt),
							totalMs: elapsed(finishedAt - workItemStartedAt),
						},
						"Jellyfin episode page timing",
					);
				}
			} catch {
				// Diagnostics must never replace a durable page result or its original failure.
			}
		}

		const work = pageWork(claim);
		if (peer) {
			const peerWork = pageWork(peer);
			const releaseBatch = async () =>
				await settlePendingRelease(
					context,
					queuePendingRelease(context, authority, attempt, claims),
				);
			if (!work || !peerWork) return await releaseBatch();
			const pages = [work, peerWork] as const;
			try {
				// Both reads must exit before either token is staged, failed, or released.
				const reads = await Promise.allSettled(pages.map(collectPage));
				checkEpisodeCancellation(context.signal);
				for (const result of reads) {
					if (result.status !== "rejected") continue;
					if (isEpisodeCancellation(result.reason)) throw result.reason;
					if (isTerminalIdentityAuthorityFailure(result.reason)) return await releaseBatch();
				}
				const failures: EpisodeFailure[] = [];
				const uncertain: ObservationUnitClaim[] = [];
				let progressed = false;
				for (const [index, result] of reads.entries()) {
					const page = pages[index]!;
					checkEpisodeCancellation(context.signal);
					if (result.status === "rejected") {
						if (isTransientEpisodeDatabaseFailure(result.reason)) uncertain.push(page.claim);
						else failures.push({ claim: page.claim, reasonCode: "provider-unavailable", now });
						continue;
					}
					try {
						if (await stagePage(page, result.value, true)) {
							progressed = true;
							continue;
						}
					} catch (error) {
						if (isEpisodeCancellation(error)) throw error;
						if (
							isRetryableSqlitePublicationStartRefusal(error) ||
							isTransientEpisodeDatabaseFailure(error)
						)
							uncertain.push(page.claim);
						else failures.push({ claim: page.claim, reasonCode: "provider-unavailable", now });
						continue;
					}
					if (
						page.pageRejection === "attempt-authority-unavailable" ||
						page.pageRejection === "run-unavailable" ||
						page.pageRejection === "claim-mismatch" ||
						page.pageRejection === "instance-authority-mismatch" ||
						page.pageRejection === "catalog-authority-mismatch"
					)
						return await releaseBatch();
					failures.push({
						claim: page.claim,
						reasonCode: "coverage-incomplete",
						now,
						resetProgress: !(
							page.requestedUncounted && page.pageRejection === "uncounted-empty-before-bound"
						),
					});
				}
				checkEpisodeCancellation(context.signal);
				const [firstFailure, secondFailure] = failures;
				const pendingFailure = firstFailure
					? queuePendingFailure(
							context,
							authority,
							claim.authorityKey,
							attempt,
							[firstFailure, secondFailure],
							claims,
							progressed,
						)
					: undefined;
				if (uncertain.length) {
					const pendingRelease = queuePendingRelease(context, authority, attempt, uncertain);
					const release = await settlePendingRelease(context, pendingRelease);
					// A deterministic failure can close the shared attempt only after
					// each uncertain write is reconciled or its exact claim released.
					if (!pendingFailure || pendingReleases.get(context.prisma)?.has(authority.id))
						return { ...release, progressed };
				}
				if (pendingFailure) return await settlePendingFailure(context, pendingFailure);
				if (pages.every((page) => page.outcome === "progressed")) cancellation.batch = undefined;
				const progress = await readStagedProgress(run.id, progressed);
				return { ...progress, progressed };
			} finally {
				for (const page of pages) logPageTiming(page);
			}
		}
		if (!work) return await failAttempt("coverage-incomplete", run.id, runOwnsAttempt);
		let stagingPage = false;
		let settlingRejectedPage = false;
		try {
			const page = await collectPage(work);
			checkEpisodeCancellation(context.signal);
			stagingPage = true;
			const progressed = await stagePage(work, page);
			if (progressed) cancellation.claim = undefined;
			checkEpisodeCancellation(context.signal);
			if (!progressed) {
				work.outcome = "rejected";
				settlingRejectedPage = true;
				cancellation.failure = {
					claim,
					reasonCode: "coverage-incomplete",
					now,
					// Only this new empty unknown-page condition requests a
					// counted retry at the conserved cursor. Other rejection
					// classes retain their existing reset/settlement behavior.
					resetProgress: !(
						work.requestedUncounted && work.pageRejection === "uncounted-empty-before-bound"
					),
				};
				const failed = await settleJellyfinEpisodeUnitFailure(context, cancellation.failure);
				cancellation.failure = undefined;
				if (failed && runOwnsAttempt) await finishAttemptIfExhausted();
				return { ...(await runProgress(context.prisma, run.id)), progressed: false };
			}
			const progress = await readStagedProgress(run.id, true);
			if (progress.state === "failed" && runOwnsAttempt) {
				const deferred = await finishAttemptIfRetryDeferred();
				const settled = deferred !== "recorded" && (await finishAttemptIfExhausted());
				const renewalDeadline = settled === "recorded" ? await automaticRenewalDeadline() : null;
				return { ...progress, progressed, ...(renewalDeadline ? { renewalDeadline } : {}) };
			}
			return { ...progress, progressed };
		} catch (error) {
			// A failed rejection settlement must not lose resetProgress or be
			// reclassified as a provider failure by this same page-level catch.
			// Acknowledged writes already consumed their claim. Summary or
			// attempt read errors escape without starting failure settlement.
			if (settlingRejectedPage || work.outcome === "progressed") throw error;
			if (isEpisodeCancellation(error)) throw error;
			checkEpisodeCancellation(context.signal);
			if (isTerminalIdentityAuthorityFailure(error)) {
				return await failAttempt("coverage-incomplete", run.id, runOwnsAttempt);
			}
			try {
				if (typeof context.log.warn === "function") {
					context.log.warn(
						{
							category: stagingPage
								? classifyJellyfinEpisodeStageFailure(error)
								: classifyJellyfinEpisodePageFailure(error),
						},
						"Jellyfin episode page unavailable",
					);
				}
				if (stagingPage && work.outcome === "failed" && typeof context.log.info === "function") {
					context.log.info(
						{ category: "jellyfin-episode-stage-failure", ...stageFailureDiagnostics(error) },
						"Jellyfin episode staging failure category",
					);
				}
			} catch {
				// Diagnostics cannot prevent fenced settlement or replace its database error.
			}
			if (
				stagingPage &&
				(isRetryableSqlitePublicationStartRefusal(error) ||
					isJellyfinEpisodeStageBusy(error) ||
					(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028"))
			) {
				// Local contention/transaction expiry after a joined read is not a
				// provider outage. Do not immediately replay an ambiguous timeout:
				// release only this still-owned claim, preserving its durable cursor.
				// A committed stage already cleared the token and cannot be released.
				// The next bounded scheduler attempt revalidates the actual cursor.
				const pending = queuePendingRelease(context, authority, attempt, [claim]);
				return await settlePendingRelease(context, pending);
			}
			cancellation.failure = {
				claim,
				reasonCode: "provider-unavailable",
				now,
			};
			const failed = await settleJellyfinEpisodeUnitFailure(context, cancellation.failure);
			cancellation.failure = undefined;
			const deferred = failed ? await finishAttemptIfRetryDeferred() : null;
			const settlement =
				failed && runOwnsAttempt && deferred !== "recorded"
					? await finishAttemptIfExhausted()
					: null;
			const progress = await runProgress(context.prisma, run.id);
			const renewalDeadline = settlement === "recorded" ? await automaticRenewalDeadline() : null;
			return {
				...progress,
				progressed: false,
				...(renewalDeadline ? { renewalDeadline } : {}),
			};
		} finally {
			logPageTiming(work);
		}
	}
	return async (
		context: JellyfinEpisodePublicationContext,
	): Promise<JellyfinEpisodeWorkProgress> => {
		let admissionStarted = false;
		const preRenewal = { settle: async () => true };
		const cancellation: EpisodeClaimState = {};
		try {
			const pendingRelease = pendingReleases.get(context.prisma)?.get(context.instance.id);
			const pendingFailure = pendingFailures.get(context.prisma)?.get(context.instance.id);
			// A publication-only retry must not settle page work queued by a
			// later generation. Leave those obligations to ordinary admission.
			if (
				(context.expectedCompletedRunId || context.publicationRetry) &&
				(pendingRelease || pendingFailure)
			)
				return { ...emptyEpisodeProgress(), superseded: true };
			if (pendingRelease) {
				const release = await settlePendingRelease(context, pendingRelease);
				const failure = pendingFailures.get(context.prisma)?.get(context.instance.id);
				if (failure && !pendingReleases.get(context.prisma)?.has(context.instance.id))
					return await settlePendingFailure(context, failure);
				return release;
			}
			if (pendingFailure) return await settlePendingFailure(context, pendingFailure);
			return await runNextJellyfinEpisodeWorkItemCore(
				context,
				() => {
					admissionStarted = true;
				},
				preRenewal,
				cancellation,
			);
		} catch (error) {
			const cancelled = isEpisodeCancellation(error);
			if (cancellation.batch && cancellation.authority && cancellation.attempt) {
				const { batch, authority, attempt } = cancellation;
				const releases = pendingReleases.get(context.prisma);
				const failures = pendingFailures.get(context.prisma);
				if (cancelled || (!releases?.has(authority.id) && !failures?.has(authority.id))) {
					const pendingFailure = failures?.get(authority.id);
					if (cancelled && pendingFailure?.attempt.resultMarker === attempt.resultMarker)
						forgetPending(context, pendingFailure);
					const pending = queuePendingRelease(context, authority, attempt, batch);
					// Both provider reads have joined. Release without the cancelled
					// signal, keeping the pending obligation if the database refuses it.
					await settlePendingRelease({ ...context, signal: undefined }, pending).catch(() => {});
				}
				throw error;
			}
			if (cancelled) {
				if (cancellation.claim && cancellation.authority && cancellation.attempt)
					await releaseCancelledObservationUnitClaim(context.prisma, {
						claim: cancellation.claim,
						authority: cancellation.authority,
						attempt: cancellation.attempt,
						cleanupRunClaimToken: context.cleanupRunClaimToken,
					});
				throw error;
			}
			if (
				cancellation.failure &&
				cancellation.authority &&
				cancellation.attempt &&
				cancellation.claim
			) {
				queuePendingFailure(
					context,
					cancellation.authority,
					cancellation.claim.authorityKey,
					cancellation.attempt,
					[cancellation.failure],
				);
			}
			if (
				context.automaticRenewal &&
				!admissionStarted &&
				isTransientEpisodeDatabaseFailure(error)
			) {
				logJellyfinEpisodePrePageFailure(context.log, "run-admission-failed");
				const settled = await preRenewal.settle().catch(() => false);
				return {
					...emptyEpisodeProgress(),
					...(settled ? { retryablePreRenewalFailure: true as const } : {}),
				};
			}
			throw error;
		}
	};
}

async function settleJellyfinEpisodeUnitFailure(
	context: Pick<JellyfinEpisodePublicationContext, "prisma" | "signal">,
	input: Parameters<typeof failObservationUnit>[1],
): Promise<boolean> {
	return await retryJellyfinEpisodeFailureSettlement(
		context,
		async () => await failObservationUnit(context.prisma, input),
	);
}

async function retryJellyfinEpisodePageStaging<T>(
	context: Pick<JellyfinEpisodePublicationContext, "signal" | "log">,
	operation: () => Promise<T>,
): Promise<T> {
	// Retry the identical page after a known BUSY rollback or a settled,
	// unentered SQLite start. The claim and identity fences run again.
	for (let attempt = 0; ; attempt++) {
		checkEpisodeCancellation(context.signal);
		try {
			return await operation();
		} catch (error) {
			const diagnostics = stageFailureDiagnostics(error);
			if (
				attempt >= 2 ||
				(!isJellyfinEpisodeStageBusy(error) && !isRetryableSqlitePublicationStartRefusal(error))
			)
				throw error;
			try {
				context.log.info(
					{ category: "jellyfin-episode-stage-retry", attempt: attempt + 1, ...diagnostics },
					"Retrying an atomic Jellyfin episode stage after database contention",
				);
			} catch {
				// Diagnostics cannot alter retry, cancellation or publication authority.
			}
		}
	}
}

function isJellyfinEpisodeStageBusy(error: unknown): boolean {
	const diagnostics = stageFailureDiagnostics(error);
	return (
		diagnostics.databaseCode === "P1008" &&
		["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(diagnostics.sqliteCode ?? "")
	);
}

async function retryJellyfinEpisodeFailureSettlement<T>(
	context: Pick<JellyfinEpisodePublicationContext, "prisma" | "signal">,
	operation: () => Promise<T>,
): Promise<T> {
	// The provider worker has joined before either caller reaches settlement.
	// Retry only the rolled-back transaction with the same claim and failure
	// semantics; never repeat provider work or release another worker's lease.
	for (let attempt = 0; ; attempt++) {
		checkEpisodeCancellation(context.signal);
		try {
			return await operation();
		} catch (error) {
			if (attempt >= 2 || !isTransientEpisodeDatabaseFailure(error)) throw error;
		}
	}
}

function isTransientEpisodeDatabaseFailure(error: unknown): boolean {
	return (
		error instanceof Prisma.PrismaClientKnownRequestError &&
		["P1001", "P1002", "P1008", "P1017", "P2024", "P2028", "P2034"].includes(error.code)
	);
}

/** Scheduler-compatible production runner composed from the default dependencies. */
export const runNextJellyfinEpisodeWorkItem = createJellyfinEpisodeWorkItemRunner();

function isTerminalIdentityAuthorityFailure(error: unknown): boolean {
	return (
		error instanceof ProviderIdentityGuardError &&
		error.code !== "IDENTITY_UNAVAILABLE" &&
		error.code !== "PUBLICATION_CANCELLED"
	);
}

function isEpisodeCancellation(error: unknown): boolean {
	return error instanceof ProviderIdentityGuardError && error.code === "PUBLICATION_CANCELLED";
}

function checkEpisodeCancellation(signal?: AbortSignal): void {
	if (signal?.aborted)
		throw new ProviderIdentityGuardError("PUBLICATION_CANCELLED", "Episode publication cancelled.");
}

function isIdentityUnavailable(error: unknown): boolean {
	return error instanceof ProviderIdentityGuardError && error.code === "IDENTITY_UNAVAILABLE";
}

async function findActiveJellyfinEpisodeRun(
	prisma: PrismaClient,
	instanceId: string,
	parentGenerationId: string,
	authority: ProviderPublicationAuthority,
): Promise<{ id: string } | null> {
	try {
		return await prisma.providerObservationRun.findFirst({
			where: {
				instanceId,
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				OR: [
					{ parentGenerationId },
					{ parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_KEY_PREFIX } },
					{ parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX } },
				],
				connectionGeneration: authority.connectionGeneration,
				identityGeneration: authority.identityGeneration,
				state: { in: ["running", "failed"] },
				activeSlotKey: { not: null },
			},
			select: { id: true },
		});
	} catch {
		return null;
	}
}

async function hasActiveJellyfinEpisodeV2Candidate(
	prisma: PrismaClient,
	instanceId: string,
	authority: ProviderPublicationAuthority,
): Promise<"v2" | "v3" | false | null> {
	try {
		const candidate = await prisma.providerObservationRun.findFirst({
			where: {
				instanceId,
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				state: { in: ["running", "failed"] },
				activeSlotKey: { not: null },
				connectionGeneration: authority.connectionGeneration,
				identityGeneration: authority.identityGeneration,
				OR: [
					{
						state: "running",
						parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_KEY_PREFIX },
					},
					{ parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX } },
				],
			},
			select: { id: true, parentGenerationId: true },
		});
		if (candidate?.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX))
			return "v3";
		if (candidate?.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_KEY_PREFIX)) return "v2";
		return false;
	} catch {
		return null;
	}
}

async function findSavedJellyfinEpisodeV2Plan(
	prisma: PrismaClient,
	instanceId: string,
	parentGenerationId: string,
	authority: ProviderPublicationAuthority,
	legacyParentGenerationId?: string,
	currentCatalog?: JellyfinEpisodeCatalogProvenance,
): Promise<
	| {
			kind: "valid";
			catalogProvenance?: JellyfinEpisodeCatalogProvenance;
			run: Awaited<ReturnType<typeof createOrLoadObservationRun>>;
			plan: ReturnType<typeof buildJellyfinEpisodeScopePlan>;
			scopes: Array<{ userId: string; userName: string; libraryId: string }>;
	  }
	| { kind: "invalid"; run: { id: string } }
	| { kind: "unavailable" }
	| null
> {
	try {
		const candidate = await prisma.providerObservationRun.findFirst({
			where: {
				instanceId,
				provider: "jellyfin_episode",
				cacheType: "jellyfin_episode",
				state: { in: ["running", "failed"] },
				activeSlotKey: { not: null },
				connectionGeneration: authority.connectionGeneration,
				identityGeneration: authority.identityGeneration,
				OR: [
					{
						state: "running",
						parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_KEY_PREFIX },
					},
					{ parentGenerationId: { startsWith: JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX } },
				],
			},
			include: { units: { take: 20_001, orderBy: { ordinal: "asc" } } },
		});
		if (!candidate) return null;
		if (!Array.isArray(candidate.units)) return { kind: "invalid", run: { id: candidate.id } };
		const validate = candidate.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX)
			? validateJellyfinEpisodeSavedV3Plan
			: validateJellyfinEpisodeSavedV2Plan;
		const validated = validate({
			run: candidate,
			units: candidate.units,
			instanceId,
			parentGenerationId: candidate.parentGenerationId?.startsWith(
				JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX,
			)
				? candidate.parentGenerationId
				: (legacyParentGenerationId ?? parentGenerationId),
			connectionGeneration: authority.connectionGeneration,
			identityGeneration: authority.identityGeneration,
		});
		if (
			!validated ||
			(authority.service === "JELLYFIN" &&
				currentCatalog &&
				catalogScopeMismatch(currentCatalog, validated.scopes) !== null)
		) {
			return { kind: "invalid", run: { id: candidate.id } };
		}
		let catalogProvenance: JellyfinEpisodeCatalogProvenance | undefined;
		if (candidate.parentGenerationId?.startsWith(JELLYFIN_EPISODE_PARENT_V3_KEY_PREFIX)) {
			catalogProvenance =
				decodeJellyfinEpisodeCatalogProvenance(
					JSON.parse(candidate.units[0]!.scopePayload!).catalogProvenance,
				) ?? undefined;
			if (!catalogProvenance || !catalogProvenanceIsCompatible(catalogProvenance, currentCatalog)) {
				return { kind: "invalid", run: { id: candidate.id } };
			}
		}
		return {
			kind: "valid",
			run: candidate,
			...validated,
			...(catalogProvenance ? { catalogProvenance } : {}),
		};
	} catch {
		return { kind: "unavailable" };
	}
}

/** Every planned Jellyfin scope needs its own parent inventory proof. */
function catalogScopeMismatch(
	catalog: JellyfinEpisodeCatalogProvenance,
	scopes: ReadonlyArray<{ userId: string; libraryId: string }>,
): ScopePlanRefusal | null {
	const remaining = new Set(
		catalog.scopes.map(({ userId, libraryId }) => JSON.stringify([userId, libraryId])),
	);
	let extra = false;
	for (const { userId, libraryId } of scopes) {
		if (!remaining.delete(JSON.stringify([userId, libraryId]))) extra = true;
	}
	if (extra) return remaining.size ? "scope-set-changed" : "scope-missing-from-parent";
	return remaining.size ? "scope-missing-from-discovery" : null;
}

/** Both catalogs have passed strict decoding and current-parent integrity checks. */
function catalogProvenanceIsCompatible(
	original: JellyfinEpisodeCatalogProvenance,
	current: JellyfinEpisodeCatalogProvenance | undefined,
): boolean {
	if (!current || JSON.stringify(original.scopes) !== JSON.stringify(current.scopes)) return false;
	const bindings = new Set(current.bindings.map((binding) => JSON.stringify(binding)));
	return original.bindings.every((binding) => bindings.has(JSON.stringify(binding)));
}

type LibraryParent = {
	generationId: string;
	parentGenerationId: string;
	metadataFingerprint: string;
	parentDependencyFingerprint: string;
	catalogProvenance?: JellyfinEpisodeCatalogProvenance;
	temporaryUnavailable?: true;
};
type LibraryParentRead = LibraryParent | { parentRefreshPending: true };

function isParentRefreshPending(
	value: LibraryParentRead | null,
): value is { parentRefreshPending: true } {
	return value !== null && "parentRefreshPending" in value && value.parentRefreshPending === true;
}

const JELLYFIN_REFRESH_MARKER =
	/^in_progress:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isCurrentJellyfinLibraryRefreshStatus(
	status: {
		lastAttemptAt: Date | null;
		lastAttemptResult: string | null;
		connectionGeneration: number | null;
		identityGeneration: number | null;
	},
	authority: Pick<OwnedProviderPublicationSnapshot, "connectionGeneration" | "identityGeneration">,
	now: Date,
): boolean {
	return (
		status.lastAttemptAt instanceof Date &&
		Number.isFinite(status.lastAttemptAt.getTime()) &&
		status.lastAttemptAt.getTime() <= now.getTime() &&
		typeof status.lastAttemptResult === "string" &&
		JELLYFIN_REFRESH_MARKER.test(status.lastAttemptResult) &&
		status.connectionGeneration === authority.connectionGeneration &&
		status.identityGeneration === authority.identityGeneration
	);
}

async function hasCurrentJellyfinLibraryRefreshPending(
	prisma: Pick<PrismaClient, "cacheRefreshStatus">,
	authority: Pick<
		OwnedProviderPublicationSnapshot,
		"id" | "connectionGeneration" | "identityGeneration"
	>,
	now: Date,
): Promise<boolean> {
	const status = await prisma.cacheRefreshStatus.findUnique({
		where: { instanceId_cacheType: { instanceId: authority.id, cacheType: "jellyfin" } },
		select: {
			lastAttemptAt: true,
			lastAttemptResult: true,
			connectionGeneration: true,
			identityGeneration: true,
		},
	});
	return status ? isCurrentJellyfinLibraryRefreshStatus(status, authority, now) : false;
}

async function readAuthoritativeLibraryParent(
	prisma: Pick<PrismaClient, "cacheRefreshStatus" | "jellyfinCache">,
	authority: Pick<
		OwnedProviderPublicationSnapshot,
		"id" | "service" | "connectionGeneration" | "identityGeneration"
	>,
	now = new Date(),
	allowCompatibleLastGoodForV2 = false,
	throwTransientAdmissionFailure = false,
	onRefusal?: (reason: JellyfinEpisodeParentRefusal) => void,
): Promise<LibraryParentRead | null> {
	const refuse = (reason: JellyfinEpisodeParentRefusal): null => {
		onRefusal?.(reason);
		return null;
	};
	try {
		const [status, rawRows] = await Promise.all([
			prisma.cacheRefreshStatus.findUnique({
				where: { instanceId_cacheType: { instanceId: authority.id, cacheType: "jellyfin" } },
				select: {
					lastResult: true,
					itemCount: true,
					generationId: true,
					generationMetadata: true,
					lastRefreshedAt: true,
					lastAttemptAt: true,
					lastAttemptResult: true,
					lastAttemptErrorMessage: true,
					connectionGeneration: true,
					identityGeneration: true,
				},
			}),
			prisma.jellyfinCache.findMany({
				where: { instanceId: authority.id },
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
			}),
		]);
		if (!status) return refuse("parent-status-missing");
		if (isCurrentJellyfinLibraryRefreshStatus(status, authority, now)) {
			return { parentRefreshPending: true };
		}
		const compatibleTemporaryFailure =
			allowCompatibleLastGoodForV2 &&
			status.lastResult === "success" &&
			status.lastAttemptResult === "error" &&
			status.lastAttemptErrorMessage === "provider-unavailable" &&
			status.lastAttemptAt instanceof Date &&
			status.lastRefreshedAt instanceof Date &&
			status.lastAttemptAt > status.lastRefreshedAt &&
			status.lastAttemptAt <= now;
		if (
			status.lastResult !== "success" ||
			(status.lastAttemptResult !== "success" && !compatibleTemporaryFailure)
		) {
			return refuse("parent-publication-unavailable");
		}
		if (
			!(status.lastRefreshedAt instanceof Date) ||
			!(status.lastAttemptAt instanceof Date) ||
			!Number.isFinite(status.lastRefreshedAt.getTime()) ||
			!Number.isFinite(status.lastAttemptAt.getTime()) ||
			(status.lastAttemptAt > status.lastRefreshedAt && !compatibleTemporaryFailure) ||
			status.lastRefreshedAt > now ||
			status.lastAttemptAt > now ||
			now.getTime() - status.lastRefreshedAt.getTime() >
				JELLYFIN_EPISODE_PARENT_MUTATION_AUTHORITY_MAX_AGE_MS
		) {
			return refuse("parent-status-invalid-or-stale");
		}
		if (
			typeof status.generationId !== "string" ||
			status.generationId.trim() === "" ||
			typeof status.generationMetadata !== "string" ||
			status.connectionGeneration !== authority.connectionGeneration ||
			status.identityGeneration !== authority.identityGeneration ||
			!Number.isSafeInteger(status.itemCount) ||
			status.itemCount < 0
		) {
			return refuse("parent-generation-incompatible");
		}
		const decoded = decodeJellyfinLibraryGenerationMetadata(status.generationMetadata);
		const coverage = decoded.ok
			? evaluateProviderCoverageReceipt(decoded.metadata.coverageReceipt)
			: null;
		if (
			!decoded.ok ||
			!coverage?.valid ||
			!hasJellyfinEpisodeParentReceipt(decoded.metadata.coverageReceipt) ||
			coverage.provider !== (authority.service === "EMBY" ? "emby" : "jellyfin") ||
			coverage.publishedCanonicalEntities !== rawRows.length ||
			decoded.metadata.provider !== (authority.service === "EMBY" ? "emby" : "jellyfin") ||
			decoded.metadata.connectionGeneration !== authority.connectionGeneration ||
			decoded.metadata.identityGeneration !== authority.identityGeneration ||
			decoded.metadata.itemCount !== rawRows.length ||
			status.itemCount !== rawRows.length
		) {
			return refuse("parent-coverage-incompatible");
		}
		const rows = rawRows.map((row): JellyfinLibraryRowFingerprintInput | null => {
			const mediaType =
				row.mediaType === "movie" ? "movie" : row.mediaType === "series" ? "series" : null;
			if (
				!mediaType ||
				row.instanceId !== authority.id ||
				row.connectionGeneration !== authority.connectionGeneration ||
				row.identityGeneration !== authority.identityGeneration ||
				!Number.isSafeInteger(row.tmdbId) ||
				row.tmdbId <= 0 ||
				typeof row.libraryId !== "string" ||
				typeof row.libraryName !== "string" ||
				typeof row.title !== "string" ||
				!Number.isSafeInteger(row.watchCount) ||
				row.watchCount < 0 ||
				typeof row.watchedByUsers !== "string" ||
				typeof row.onDeck !== "boolean" ||
				(row.userRating !== null && typeof row.userRating !== "number") ||
				typeof row.collections !== "string" ||
				(row.lastWatchedAt !== null && !Number.isFinite(row.lastWatchedAt.getTime())) ||
				(row.addedAt !== null && !Number.isFinite(row.addedAt.getTime()))
			) {
				return null;
			}
			return {
				id: row.id,
				instanceId: row.instanceId,
				connectionGeneration: row.connectionGeneration,
				identityGeneration: row.identityGeneration,
				tmdbId: row.tmdbId,
				mediaType,
				libraryId: row.libraryId,
				libraryName: row.libraryName,
				title: row.title,
				jellyfinId: row.jellyfinId,
				lastWatchedAt: row.lastWatchedAt,
				watchCount: row.watchCount,
				watchedByUsers: row.watchedByUsers,
				onDeck: row.onDeck,
				userRating: row.userRating,
				collections: row.collections,
				addedAt: row.addedAt,
				thumb: row.thumb,
			};
		});
		if (rows.some((row) => row === null)) return refuse("parent-rows-incompatible");
		const semanticRows = rows.filter(
			(row): row is JellyfinLibraryRowFingerprintInput => row !== null,
		);
		const dependencyFingerprint = fingerprintJellyfinEpisodeParentDependency(
			authority.id,
			decoded.metadata,
			semanticRows,
		);
		if (!dependencyFingerprint) return refuse("parent-rows-incompatible");
		const catalogScopes = jellyfinEpisodeCatalogScopesFromReceipt(decoded.metadata.coverageReceipt);
		const catalogProvenance = catalogScopes
			? buildJellyfinEpisodeCatalogProvenance(semanticRows, catalogScopes)
			: null;
		return {
			generationId: status.generationId,
			parentGenerationId: jellyfinEpisodeParentGenerationKey(dependencyFingerprint),
			metadataFingerprint: fingerprintJellyfinLibraryGenerationMetadata(decoded.metadata),
			parentDependencyFingerprint: dependencyFingerprint,
			...(catalogProvenance ? { catalogProvenance } : {}),
			...(compatibleTemporaryFailure ? { temporaryUnavailable: true as const } : {}),
		};
	} catch (error) {
		if (throwTransientAdmissionFailure && isTransientEpisodeDatabaseFailure(error)) throw error;
		return refuse("parent-read-failed");
	}
}
