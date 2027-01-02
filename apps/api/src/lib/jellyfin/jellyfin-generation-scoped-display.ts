import type { ProviderObservationStatus } from "@arr/shared";
import { Prisma, type PrismaClient } from "../prisma.js";
import { evaluateProviderCoverageReceipt } from "../provider-observation/coverage-receipt.js";
import { projectProviderObservationStatus } from "../provider-observation/status-projection.js";
import {
	decodeJellyfinEpisodeCatalogProvenance,
	isJellyfinEpisodeCatalogCompatible,
	type JellyfinEpisodeCatalogProvenance,
	jellyfinEpisodeCatalogGenerationKey,
	jellyfinEpisodeCatalogScopesFromReceipt,
} from "./jellyfin-episode-catalog-provenance.js";
import { fingerprintJellyfinEpisodeParentDependency } from "./jellyfin-episode-parent-dependency.js";
import {
	type JellyfinEpisodeObservation,
	type JellyfinEpisodeRow,
	type JellyfinLibraryObservation,
	materializeOwnedJellyfinLibraryDisplayInTransaction,
	type TransactionReader,
	validateOwnedJellyfinLibraryDisplaySnapshot,
} from "./jellyfin-evidence-repository.js";
import {
	decodeJellyfinEpisodeGenerationMetadata,
	fingerprintJellyfinEpisodeRows,
	fingerprintJellyfinLibraryGenerationMetadata,
	hasJellyfinEpisodeParentReceipt,
	type JellyfinEpisodeGenerationMetadataV4,
	type JellyfinLibraryRowFingerprintInput,
} from "./jellyfin-generation-metadata.js";
import {
	readLegacyMappedEvidence,
	supportsMappedReceipt,
	verifyLegacyMappedEvidence,
} from "./jellyfin-legacy-mapped-progress.js";
import {
	decodeJellyfinMappedProgressReceipt,
	jellyfinMappedProgressMatchesPositiveRows,
	MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES,
	MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH,
} from "./jellyfin-mapped-progress-receipt.js";
import { retainCurrentJellyfinMappedSeriesBindings } from "./jellyfin-mapped-series-progress.js";

const MAX_SCOPED_SHOWS = 200;
const MAX_SCOPED_EPISODE_ROWS = 100_000;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

// The map keys prove receipt coverage. Values carry only coordinates omitted
// from the existing positive-only rows, never episode metadata.
export const jellyfinSeriesProgressProof = Symbol("jellyfin-series-progress-proof");
export const jellyfinMappedSeriesProgressProof = Symbol("jellyfin-mapped-series-progress-proof");
export const jellyfinLastKnownSeriesProgress = Symbol("jellyfin-last-known-series-progress");
export const jellyfinSeriesWithoutCatalogMatch = Symbol("jellyfin-series-without-catalog-match");
type EpisodeCoordinate = Pick<JellyfinEpisodeRow, "seasonNumber" | "episodeNumber" | "watched">;
export type JellyfinSeriesProgressProof = {
	[jellyfinLastKnownSeriesProgress]?: {
		observedAt: string;
		coordinatesByShow: ReadonlyMap<number, readonly EpisodeCoordinate[]>;
	};
	[jellyfinSeriesProgressProof]?: ReadonlyMap<number, readonly EpisodeCoordinate[]>;
	[jellyfinSeriesWithoutCatalogMatch]?: ReadonlySet<number>;
	[jellyfinMappedSeriesProgressProof]?: {
		observedAt: string;
		coordinatesByShow: ReadonlyMap<number, readonly EpisodeCoordinate[]>;
	};
};
type ScopedEpisodeDisplay = JellyfinEpisodeObservation & JellyfinSeriesProgressProof;

type Input = {
	prisma: PrismaClient;
	userId: string;
	instanceId: string;
	showTmdbIds?: readonly number[];
	includeSeriesProgressProof?: boolean;
	includeLastKnownSeriesProgress?: boolean;
	now?: Date;
	maxAgeMs?: number;
};

const episodeRowSelection = {
	id: true,
	instanceId: true,
	showTmdbId: true,
	seasonNumber: true,
	episodeNumber: true,
	jellyfinId: true,
	title: true,
	watched: true,
	watchedByUsers: true,
	lastWatchedAt: true,
	connectionGeneration: true,
	identityGeneration: true,
} as const;

async function readPreviousMappedProgress(
	tx: Prisma.TransactionClient,
	input: {
		userId: string;
		instance: { id: string; connectionGeneration: number; identityGeneration: number };
		activeGenerationId: string;
		previousRunId: string;
		observedAt: Date;
		showIds: readonly number[];
		bytesRemaining: number;
		rowsRemaining: number;
	},
) {
	const { instance, previousRunId, observedAt } = input;
	const run = await tx.providerObservationRun.findFirst({
		where: {
			id: previousRunId,
			instanceId: instance.id,
			state: "complete",
			activeSlotKey: null,
			provider: "jellyfin_episode",
			cacheType: "jellyfin_episode",
			connectionGeneration: instance.connectionGeneration,
			identityGeneration: instance.identityGeneration,
			instance: { userId: input.userId, enabled: true },
		},
		select: {
			parentGenerationId: true,
			units: { where: { ordinal: 0, phase: "collect" }, select: { scopePayload: true }, take: 1 },
		},
	});
	const preparation = await tx.jellyfinEpisodePreparation.findFirst({
		where: {
			runId: previousRunId,
			instanceId: instance.id,
			generationId: previousRunId,
			state: "published",
			observedAt,
			instance: { userId: input.userId, enabled: true },
		},
		select: { runId: true },
	});
	const payload = run?.units[0]?.scopePayload;
	if (!run || !preparation || !payload || payload.length > MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH)
		return null;
	let catalog: JellyfinEpisodeCatalogProvenance | null;
	try {
		catalog = decodeJellyfinEpisodeCatalogProvenance(JSON.parse(payload)?.catalogProvenance);
	} catch {
		return null;
	}
	if (!catalog || jellyfinEpisodeCatalogGenerationKey(catalog) !== run.parentGenerationId)
		return null;

	const receipts = await tx.$queryRaw<
		Array<{
			showTmdbId: number;
			rowCount: number;
			contentFingerprint: string;
			payload: string;
		}>
	>(Prisma.sql`
		WITH bounded AS (
			SELECT r."id",
				SUM(OCTET_LENGTH(r."mappedProgressJson")) OVER (ORDER BY r."showTmdbId") AS bytes
			FROM "jellyfin_episode_generation_show_receipts" r
			WHERE r."instanceId" = ${instance.id} AND r."generationId" = ${previousRunId}
				AND r."showTmdbId" IN (${Prisma.join(input.showIds)})
				AND OCTET_LENGTH(r."mappedProgressJson") <= ${input.bytesRemaining}
				AND EXISTS (SELECT 1 FROM "ServiceInstance" s WHERE s."id" = r."instanceId"
					AND s."userId" = ${input.userId} AND s."enabled" = true)
				AND NOT EXISTS (SELECT 1 FROM "jellyfin_episode_generation_show_receipts" current
					WHERE current."instanceId" = r."instanceId"
					AND current."generationId" = ${input.activeGenerationId}
					AND current."showTmdbId" = r."showTmdbId"
					AND current."mappedProgressJson" IS NOT NULL)
		)
		SELECT r."showTmdbId", r."rowCount", r."contentFingerprint", r."mappedProgressJson" AS payload
		FROM bounded b JOIN "jellyfin_episode_generation_show_receipts" r ON r."id" = b."id"
		WHERE b.bytes <= ${input.bytesRemaining}
	`);
	const proofs = new Map<
		number,
		NonNullable<ReturnType<typeof decodeJellyfinMappedProgressReceipt>>
	>();
	let rowsRemaining = input.rowsRemaining;
	for (const receipt of receipts) {
		if (receipt.rowCount < 0 || receipt.rowCount > rowsRemaining) continue;
		const rows = await tx.jellyfinEpisodeGenerationRow.findMany({
			where: {
				instanceId: instance.id,
				generationId: previousRunId,
				showTmdbId: receipt.showTmdbId,
				instance: { userId: input.userId, enabled: true },
			},
			select: episodeRowSelection,
			take: receipt.rowCount + 1,
		});
		rowsRemaining -= rows.length;
		if (
			rows.length !== receipt.rowCount ||
			rows.some(
				(row) =>
					row.connectionGeneration !== instance.connectionGeneration ||
					row.identityGeneration !== instance.identityGeneration ||
					!row.jellyfinId.trim(),
			) ||
			fingerprintJellyfinEpisodeRows(rows) !== receipt.contentFingerprint
		)
			continue;
		const proof = decodeJellyfinMappedProgressReceipt(
			{
				instanceId: instance.id,
				generationId: previousRunId,
				showTmdbId: receipt.showTmdbId,
				connectionGeneration: instance.connectionGeneration,
				identityGeneration: instance.identityGeneration,
				observedAt,
				contentFingerprint: receipt.contentFingerprint,
			},
			receipt.payload,
		);
		if (
			proof?.coordinates.length &&
			jellyfinMappedProgressMatchesPositiveRows(proof.coordinates, rows)
		) {
			proofs.set(receipt.showTmdbId, proof);
		}
	}
	return {
		catalog,
		observedAt: observedAt.toISOString(),
		proofs,
		receipts: receipts.filter((r) => proofs.has(r.showTmdbId)),
	};
}

function unavailable(
	reason: "identity-unverified" | "receipt-invalid" | "rows-inconsistent",
): ProviderObservationStatus {
	return {
		availability: "unavailable",
		evidence: "unknown",
		observedAt: null,
		ageSeconds: null,
		latestAttempt: "idle",
		reasonCodes: [reason],
	};
}

function attemptFromStatus(status: {
	lastAttemptAt: Date | null;
	lastAttemptResult: string | null;
}) {
	if (!status.lastAttemptAt) return null;
	if (status.lastAttemptResult === "success")
		return { state: "successful" as const, attemptedAt: status.lastAttemptAt };
	if (status.lastAttemptResult === "error")
		return { state: "failed" as const, attemptedAt: status.lastAttemptAt };
	if (status.lastAttemptResult?.startsWith("in_progress:"))
		return { state: "running" as const, attemptedAt: status.lastAttemptAt };
	return null;
}

/** Null means this instance does not have a V4 publication; unavailable is explicit otherwise. */
export async function readOwnedGenerationScopedEpisodeDisplay(
	input: Input,
): Promise<ScopedEpisodeDisplay | null> {
	return (await readGenerationScopedDisplay(input)).episodes;
}

export async function readOwnedGenerationScopedLibraryAndEpisodeDisplay(
	input: Input & { showTmdbIds: readonly number[] },
) {
	// Match the independent library reader's snapshot isolation and lease timeout.
	return readGenerationScopedDisplay(input, { isolationLevel: "Serializable", timeout: 10_000 });
}

async function readGenerationScopedDisplay(
	input: Input,
	transactionOptions?: { isolationLevel: "Serializable"; timeout: number },
): Promise<{
	// Undefined means the scoped episode path did not read a parent.
	library: JellyfinLibraryObservation | null | undefined;
	episodes: ScopedEpisodeDisplay | null;
}> {
	const now = input.now ?? new Date();
	const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
	const requested = [...new Set(input.showTmdbIds ?? [])];
	if (
		!Number.isFinite(now.getTime()) ||
		!Number.isFinite(maxAgeMs) ||
		maxAgeMs < 0 ||
		maxAgeMs > 7 * DEFAULT_MAX_AGE_MS ||
		requested.length > MAX_SCOPED_SHOWS ||
		requested.some((id) => !Number.isSafeInteger(id) || id <= 0)
	)
		throw new Error("Invalid Jellyfin episode display scope");
	// Limit optional evidence across both generations and the whole read,
	// including an expiry between the last query and transaction completion.
	const legacyBudget = { rows: MAX_SCOPED_EPISODE_ROWS, started: false };
	async function readSnapshot(tx: Prisma.TransactionClient) {
		const instance = await tx.serviceInstance.findFirst({
			where: { id: input.instanceId, userId: input.userId, service: { in: ["JELLYFIN", "EMBY"] } },
			select: {
				id: true,
				service: true,
				enabled: true,
				expectedIdentity: true,
				identityStatus: true,
				connectionGeneration: true,
				identityGeneration: true,
			},
		});
		if (!instance || (instance.service !== "JELLYFIN" && instance.service !== "EMBY")) return null;
		const service = instance.service as "JELLYFIN" | "EMBY";
		const status = await tx.cacheRefreshStatus.findUnique({
			where: {
				instanceId_cacheType: { instanceId: instance.id, cacheType: "jellyfin_episode" },
			},
		});
		if (!status?.generationMetadata) return null;
		const decoded = decodeJellyfinEpisodeGenerationMetadata(status.generationMetadata);
		if (!decoded.ok || decoded.metadata.version !== 4) return null;
		const metadata = decoded.metadata as JellyfinEpisodeGenerationMetadataV4;
		const fail = (
			reason: "identity-unverified" | "receipt-invalid" | "rows-inconsistent",
		): JellyfinEpisodeObservation => ({
			available: false,
			instanceId: instance.id,
			service,
			cacheType: "jellyfin_episode",
			generationId: status.generationId,
			publishedAt: status.lastRefreshedAt,
			metadata: null,
			rows: [],
			providerStatus: unavailable(reason),
			mutationAvailable: false,
			authority: null,
		});
		if (
			!instance.enabled ||
			instance.identityStatus !== "VERIFIED" ||
			!instance.expectedIdentity?.trim()
		)
			return fail("identity-unverified");
		if (
			status.lastResult !== "success" ||
			!status.lastRefreshedAt ||
			status.lastRefreshedAt.getTime() > now.getTime() ||
			status.generationId?.trim() === "" ||
			!status.generationId ||
			status.itemCount !== metadata.itemCount ||
			status.connectionGeneration !== instance.connectionGeneration ||
			status.identityGeneration !== instance.identityGeneration ||
			metadata.connectionGeneration !== instance.connectionGeneration ||
			metadata.identityGeneration !== instance.identityGeneration ||
			metadata.provider !== (instance.service === "EMBY" ? "emby" : "jellyfin") ||
			metadata.coverageReceipt.observedAt !== status.lastRefreshedAt.toISOString()
		)
			return fail("receipt-invalid");
		const evaluation = evaluateProviderCoverageReceipt(metadata.coverageReceipt);
		if (!evaluation.valid || evaluation.publishedCanonicalEntities !== status.itemCount)
			return fail("receipt-invalid");
		const preparation = await tx.jellyfinEpisodePreparation.findUnique({
			where: { runId: status.generationId },
		});
		const pointer = await tx.jellyfinNativeWatchPublication.findUnique({
			where: { instanceId: instance.id },
			select: {
				activeRunId: true,
				activeCacheGenerationId: true,
				activeObservedAt: true,
				activeExpectedScopeCount: true,
				previousRunId: true,
				previousObservedAt: true,
				previousExpectedScopeCount: true,
				connectionGeneration: true,
				identityGeneration: true,
			},
		});
		if (
			preparation?.instanceId !== instance.id ||
			preparation.generationId !== status.generationId ||
			preparation.state !== "published" ||
			preparation.expectedRowCount !== status.itemCount ||
			preparation.contentFingerprint !== metadata.contentFingerprint ||
			preparation.observedAt?.getTime() !== status.lastRefreshedAt.getTime() ||
			(metadata.sourceVersion === 3 &&
				(pointer?.activeRunId !== status.generationId ||
					pointer.activeCacheGenerationId !== status.generationId ||
					pointer.activeObservedAt.getTime() !== status.lastRefreshedAt.getTime() ||
					pointer.connectionGeneration !== instance.connectionGeneration ||
					pointer.identityGeneration !== instance.identityGeneration))
		)
			return fail("rows-inconsistent");
		const originalCatalogIds =
			metadata.sourceVersion === 3 && metadata.publicationLevel === "positive-only"
				? new Set(metadata.catalogProvenance?.bindings.map((binding) => binding.tmdbId) ?? [])
				: null;
		const eligible = requested.filter((id) => !originalCatalogIds || originalCatalogIds.has(id));
		const readMappedProgress =
			input.includeSeriesProgressProof &&
			service === "JELLYFIN" &&
			originalCatalogIds !== null &&
			now.getTime() - status.lastRefreshedAt.getTime() <= maxAgeMs;
		const receipts = eligible.length
			? await tx.jellyfinEpisodeGenerationShowReceipt.findMany({
					where: {
						instanceId: instance.id,
						generationId: status.generationId,
						showTmdbId: { in: eligible },
						instance: { userId: input.userId, enabled: true },
					},
					select: {
						instanceId: true,
						generationId: true,
						showTmdbId: true,
						rowCount: true,
						contentFingerprint: true,
					},
					take: eligible.length,
				})
			: [];
		const receiptsByShow = new Map<number, (typeof receipts)[number]>();
		for (const receipt of receipts) {
			if (
				receipt.instanceId !== instance.id ||
				receipt.generationId !== status.generationId ||
				!eligible.includes(receipt.showTmdbId) ||
				receiptsByShow.has(receipt.showTmdbId)
			)
				return fail("rows-inconsistent");
			receiptsByShow.set(receipt.showTmdbId, receipt);
		}
		// Apply both limits before transferring proof text to the driver. Oversized
		// values do not consume the budget for other requested shows.
		const payloads =
			readMappedProgress && receipts.length > 0
				? await tx.$queryRaw<Array<{ showTmdbId: number; payload: string }>>(Prisma.sql`
				WITH bounded AS (
					SELECT r."id", r."showTmdbId",
						SUM(OCTET_LENGTH(r."mappedProgressJson")) OVER (
							ORDER BY r."showTmdbId" ROWS UNBOUNDED PRECEDING
						) AS proof_bytes
					FROM "jellyfin_episode_generation_show_receipts" r
					WHERE r."instanceId" = ${instance.id} AND r."generationId" = ${status.generationId}
						AND r."showTmdbId" IN (${Prisma.join(receipts.map(({ showTmdbId }) => showTmdbId))})
						AND OCTET_LENGTH(r."mappedProgressJson") <= ${MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH}
						AND EXISTS (
							SELECT 1 FROM "ServiceInstance" s
							WHERE s."id" = r."instanceId" AND s."userId" = ${input.userId} AND s."enabled" = true
						)
				)
				SELECT b."showTmdbId", r."mappedProgressJson" AS payload
				FROM bounded b JOIN "jellyfin_episode_generation_show_receipts" r ON r."id" = b."id"
				WHERE b.proof_bytes <= ${MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH}
			`)
				: [];
		const mappedPayloads = new Map(
			payloads.map(({ showTmdbId, payload }) => [showTmdbId, payload]),
		);
		const rowReceipts = receipts.filter(
			({ showTmdbId, rowCount }) =>
				!originalCatalogIds || rowCount !== 0 || Boolean(mappedPayloads.get(showTmdbId)),
		);
		const expectedRows = rowReceipts.reduce((total, { rowCount }) => total + rowCount, 0);
		let batchedRowsByShow: Map<number, JellyfinEpisodeRow[]> | undefined;
		if (
			rowReceipts.length > 1 &&
			expectedRows <= MAX_SCOPED_EPISODE_ROWS &&
			rowReceipts.every(({ rowCount }) => Number.isSafeInteger(rowCount) && rowCount >= 0)
		) {
			const take = expectedRows + 1;
			const batch = await tx.jellyfinEpisodeGenerationRow.findMany({
				where: {
					instanceId: instance.id,
					generationId: status.generationId,
					showTmdbId: { in: rowReceipts.map(({ showTmdbId }) => showTmdbId) },
					instance: { userId: input.userId, enabled: true },
				},
				select: episodeRowSelection,
				take,
			});
			// A full batch can hide rows for other shows. In that case re-read
			// each show independently in this snapshot to retain valid scopes.
			if (batch.length < take) {
				batchedRowsByShow = new Map();
				for (const row of batch) {
					const showRows = batchedRowsByShow.get(row.showTmdbId);
					if (showRows) showRows.push(row);
					else batchedRowsByShow.set(row.showTmdbId, [row]);
				}
			}
		}
		const rows: JellyfinEpisodeRow[] = [];
		const receiptedShows: number[] = [];
		const mappedReceipts: Array<{
			showTmdbId: number;
			contentFingerprint: string;
			payload: string;
			rows: readonly JellyfinEpisodeRow[];
		}> = [];
		let incompleteRequestedScope = false;
		for (const showTmdbId of requested) {
			if (originalCatalogIds && !originalCatalogIds.has(showTmdbId)) {
				incompleteRequestedScope = true;
				continue;
			}
			const receipt = receiptsByShow.get(showTmdbId);
			if (!receipt) {
				incompleteRequestedScope = true;
				continue;
			}
			const payload = mappedPayloads.get(showTmdbId);
			// A proof-only receipt does not establish canonical episode coverage.
			// Only an admitted payload needs its empty canonical rows checked.
			if (originalCatalogIds && receipt.rowCount === 0) {
				incompleteRequestedScope = true;
				if (!payload) continue;
			}
			const showRows = batchedRowsByShow
				? (batchedRowsByShow.get(showTmdbId) ?? [])
				: await tx.jellyfinEpisodeGenerationRow.findMany({
						where: { instanceId: instance.id, generationId: status.generationId, showTmdbId },
						select: episodeRowSelection,
						take: MAX_SCOPED_EPISODE_ROWS + 1,
					});
			batchedRowsByShow?.delete(showTmdbId);
			if (
				showRows.length !== receipt.rowCount ||
				showRows.length + rows.length > MAX_SCOPED_EPISODE_ROWS ||
				showRows.some(
					(row) =>
						row.instanceId !== instance.id ||
						row.showTmdbId !== showTmdbId ||
						row.connectionGeneration !== instance.connectionGeneration ||
						row.identityGeneration !== instance.identityGeneration ||
						!row.jellyfinId.trim(),
				) ||
				fingerprintJellyfinEpisodeRows(showRows) !== receipt.contentFingerprint
			) {
				incompleteRequestedScope = true;
				continue;
			}
			rows.push(...showRows);
			if (input.includeSeriesProgressProof) receiptedShows.push(showTmdbId);
			if (payload) {
				mappedReceipts.push({
					showTmdbId,
					contentFingerprint: receipt.contentFingerprint,
					payload,
					rows: showRows,
				});
			}
		}

		const previousTime = pointer?.previousObservedAt;
		const previousId = pointer?.previousRunId;
		const previousShows =
			input.includeLastKnownSeriesProgress && readMappedProgress
				? eligible
						.filter((id) => {
							const receipt = receiptsByShow.get(id);
							return !receipt || receipt.rowCount === 0 || receiptedShows.includes(id);
						})
						.filter((id) => !mappedPayloads.has(id))
				: [];
		const bytesRemaining =
			MAX_JELLYFIN_MAPPED_PROGRESS_JSON_LENGTH -
			payloads.reduce((size, { payload }) => size + Buffer.byteLength(payload), 0);
		const previousMapped =
			previousId &&
			previousTime &&
			previousTime < status.lastRefreshedAt &&
			now.getTime() - previousTime.getTime() <= maxAgeMs &&
			previousShows.length &&
			bytesRemaining > 0
				? await readPreviousMappedProgress(tx, {
						userId: input.userId,
						instance,
						activeGenerationId: status.generationId,
						previousRunId: previousId,
						observedAt: previousTime,
						showIds: previousShows,
						bytesRemaining,
						rowsRemaining: MAX_SCOPED_EPISODE_ROWS - rows.length,
					})
				: null;
		const parentSnapshot = await materializeOwnedJellyfinLibraryDisplayInTransaction(
			tx as unknown as TransactionReader,
			{ userId: input.userId, instanceId: instance.id, now, maxAgeMs },
		);
		let legacy = null;
		let previousLegacy = null;
		if (!legacyBudget.started && pointer && metadata.catalogProvenance && readMappedProgress) {
			legacy = await readLegacyMappedEvidence(tx, {
				instance,
				userId: input.userId,
				runId: status.generationId,
				observedAt: status.lastRefreshedAt,
				catalog: metadata.catalogProvenance,
				expectedScopeCount: pointer.activeExpectedScopeCount,
				receipts: mappedReceipts,
				budget: legacyBudget,
			});
			if (previousMapped && previousId && previousTime) {
				previousLegacy = await readLegacyMappedEvidence(tx, {
					instance,
					userId: input.userId,
					runId: previousId,
					observedAt: previousTime,
					catalog: previousMapped.catalog,
					expectedScopeCount: pointer.previousExpectedScopeCount,
					receipts: previousMapped.receipts,
					budget: legacyBudget,
				});
			}
		}
		return {
			instance,
			service,
			status: { ...status, generationId: status.generationId },
			metadata,
			evaluation,
			fail,
			parentSnapshot,
			originalCatalogIds,
			readMappedProgress,
			rows,
			receiptedShows,
			mappedReceipts,
			legacy,
			previousLegacy,
			previousMapped,
			incompleteRequestedScope,
		};
	}
	const snapshot = await input.prisma
		.$transaction(readSnapshot, transactionOptions)
		.catch((error: unknown) => {
			if (!legacyBudget.started) throw error;
			// Discard the failed transaction. Recheck ownership, parent and publication
			// in one fresh read without the optional V1 evidence or any prior rows.
			return input.prisma.$transaction(readSnapshot, transactionOptions);
		});
	if (!snapshot || "available" in snapshot) return { library: undefined, episodes: snapshot };
	const {
		instance,
		service,
		status,
		metadata,
		evaluation,
		fail,
		parentSnapshot,
		originalCatalogIds,
		readMappedProgress,
		rows,
		receiptedShows,
		mappedReceipts,
		legacy,
		previousLegacy,
		previousMapped,
		incompleteRequestedScope,
	} = snapshot;
	// Parent row validation and canonical hashing must not occupy the outer lease,
	// including health reads which request no episode rows.
	const validatedParent = await validateOwnedJellyfinLibraryDisplaySnapshot(parentSnapshot);
	const parent =
		validatedParent?.cacheType === "jellyfin" &&
		validatedParent.instanceId === instance.id &&
		validatedParent.service === service
			? validatedParent
			: null;
	if (
		!parent?.available ||
		!parent.metadata ||
		!parent.generationId ||
		!parent.publishedAt ||
		!hasJellyfinEpisodeParentReceipt(parent.metadata.coverageReceipt)
	)
		return { library: parent, episodes: fail("rows-inconsistent") };
	const exactParent =
		metadata.parentLibraryGenerationId === parent.generationId &&
		metadata.parentLibraryMetadataFingerprint ===
			fingerprintJellyfinLibraryGenerationMetadata(parent.metadata);
	const currentScopes = jellyfinEpisodeCatalogScopesFromReceipt(parent.metadata.coverageReceipt);
	const catalogCompatible =
		originalCatalogIds !== null &&
		metadata.catalogProvenance !== undefined &&
		currentScopes !== null &&
		isJellyfinEpisodeCatalogCompatible(
			metadata.catalogProvenance,
			parent.rows as JellyfinLibraryRowFingerprintInput[],
			currentScopes,
		);
	if (
		metadata.sourceVersion === 3 && metadata.publicationLevel === "positive-only"
			? !catalogCompatible
			: metadata.parentLibraryDependencyFingerprint !==
				fingerprintJellyfinEpisodeParentDependency(
					instance.id,
					parent.metadata,
					parent.rows as JellyfinLibraryRowFingerprintInput[],
				)
	)
		return { library: parent, episodes: fail("rows-inconsistent") };
	const parentFresh =
		(parent.providerStatus.availability === "current" ||
			parent.providerStatus.availability === "partial") &&
		now.getTime() - parent.publishedAt.getTime() <= maxAgeMs;
	const parentCurrent = exactParent && parentFresh;

	let providerStatus = projectProviderObservationStatus({
		identity: "current",
		publication: { observedAt: status.lastRefreshedAt, evaluation },
		latestAttempt: attemptFromStatus(status),
		now,
		maxAgeMs,
	});
	if (!parentCurrent && providerStatus.availability !== "unavailable") {
		providerStatus = {
			...providerStatus,
			availability: "last-known",
			reasonCodes: [...new Set([...providerStatus.reasonCodes, "publication-superseded" as const])],
		};
	}
	const seriesProgressProof =
		providerStatus.availability === "current" &&
		providerStatus.evidence === "complete" &&
		receiptedShows.length > 0
			? new Map<number, EpisodeCoordinate[]>(receiptedShows.map((showTmdbId) => [showTmdbId, []]))
			: undefined;
	if (incompleteRequestedScope && providerStatus.availability !== "unavailable") {
		providerStatus = {
			...providerStatus,
			availability: "partial",
			evidence: "positive-only",
			reasonCodes: [...new Set([...providerStatus.reasonCodes, "coverage-incomplete" as const])],
		};
	}
	const visibleRows =
		providerStatus.evidence === "complete"
			? rows
			: rows.filter(({ showTmdbId, seasonNumber, episodeNumber, watched }) => {
					if (watched) return true;
					seriesProgressProof?.get(showTmdbId)?.push({ seasonNumber, episodeNumber, watched });
					return false;
				});
	let withoutCatalogMatch: Set<number> | undefined;
	if (
		readMappedProgress &&
		parentFresh &&
		catalogCompatible &&
		providerStatus.availability !== "unavailable"
	) {
		withoutCatalogMatch = new Set(requested.filter((id) => !originalCatalogIds?.has(id)));
		if (withoutCatalogMatch.size > 0) {
			for (const row of parent.rows) {
				if (row.mediaType === "series" && row.tmdbId !== null) {
					withoutCatalogMatch.delete(row.tmdbId);
				}
			}
		}
	}
	const currentBindings =
		mappedReceipts.length || previousMapped?.proofs.size
			? parent.rows.flatMap((row) =>
					row.mediaType === "series" && row.jellyfinId
						? [{ libraryId: row.libraryId, seriesId: row.jellyfinId, tmdbId: row.tmdbId }]
						: [],
				)
			: [];

	const coordinatesByShow = new Map<number, readonly EpisodeCoordinate[]>();
	if (
		mappedReceipts.length > 0 &&
		parentFresh &&
		catalogCompatible &&
		metadata.catalogProvenance &&
		providerStatus.availability !== "unavailable"
	) {
		const eligibleMappedIds = new Set(
			retainCurrentJellyfinMappedSeriesBindings(
				metadata.catalogProvenance.bindings,
				currentBindings,
			).map(({ tmdbId }) => tmdbId),
		);
		const legacyProof = await verifyLegacyMappedEvidence(legacy);
		let remainingCoordinates = MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES;
		for (const receipt of mappedReceipts) {
			if (!eligibleMappedIds.has(receipt.showTmdbId)) continue;
			const proof = decodeJellyfinMappedProgressReceipt(
				{
					instanceId: instance.id,
					generationId: status.generationId,
					showTmdbId: receipt.showTmdbId,
					connectionGeneration: instance.connectionGeneration,
					identityGeneration: instance.identityGeneration,
					observedAt: status.lastRefreshedAt,
					contentFingerprint: receipt.contentFingerprint,
				},
				receipt.payload,
			);
			if (
				!proof ||
				proof.coordinates.length > remainingCoordinates ||
				!jellyfinMappedProgressMatchesPositiveRows(proof.coordinates, receipt.rows) ||
				!supportsMappedReceipt(legacyProof, receipt.showTmdbId, proof)
			)
				continue;
			remainingCoordinates -= proof.coordinates.length;
			coordinatesByShow.set(receipt.showTmdbId, proof.coordinates);
		}
	}
	const previousCoordinates = new Map<number, readonly EpisodeCoordinate[]>();
	if (
		previousMapped?.proofs.size &&
		parentFresh &&
		catalogCompatible &&
		currentScopes &&
		providerStatus.availability !== "unavailable" &&
		isJellyfinEpisodeCatalogCompatible(
			previousMapped.catalog,
			parent.rows as JellyfinLibraryRowFingerprintInput[],
			currentScopes,
		)
	) {
		let remaining =
			MAX_JELLYFIN_MAPPED_PROGRESS_COORDINATES -
			[...coordinatesByShow.values()].reduce((total, coordinates) => total + coordinates.length, 0);
		const eligiblePreviousIds = new Set(
			retainCurrentJellyfinMappedSeriesBindings(
				previousMapped.catalog.bindings,
				currentBindings,
			).map(({ tmdbId }) => tmdbId),
		);
		const previousProof = await verifyLegacyMappedEvidence(previousLegacy);
		for (const [id, proof] of previousMapped.proofs) {
			const { coordinates } = proof;
			if (
				!eligiblePreviousIds.has(id) ||
				coordinatesByShow.has(id) ||
				coordinates.length > remaining ||
				!supportsMappedReceipt(previousProof, id, proof)
			)
				continue;
			previousCoordinates.set(id, coordinates);
			remaining -= coordinates.length;
		}
	}

	return {
		library: parent,
		episodes: {
			available: providerStatus.availability !== "unavailable",
			instanceId: instance.id,
			service,
			cacheType: "jellyfin_episode",
			generationId: status.generationId,
			publishedAt: status.lastRefreshedAt,
			metadata,
			rows: visibleRows,
			providerStatus,
			...(seriesProgressProof && { [jellyfinSeriesProgressProof]: seriesProgressProof }),
			...(withoutCatalogMatch?.size && {
				[jellyfinSeriesWithoutCatalogMatch]: withoutCatalogMatch,
			}),
			...(previousCoordinates.size &&
				previousMapped && {
					[jellyfinLastKnownSeriesProgress]: {
						observedAt: previousMapped.observedAt,
						coordinatesByShow: previousCoordinates,
					},
				}),
			...(coordinatesByShow.size && {
				[jellyfinMappedSeriesProgressProof]: {
					observedAt: status.lastRefreshedAt.toISOString(),
					coordinatesByShow,
				},
			}),
			mutationAvailable: false,
			authority: null,
		},
	};
}
