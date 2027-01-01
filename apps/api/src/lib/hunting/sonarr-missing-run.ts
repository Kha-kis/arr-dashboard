import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ArrClientFactory, RawArrRequestFailureObservation } from "../arr/client-factory.js";
import {
	assertRestoreRuntimeOperation,
	requireRestoreRuntimeDestination,
} from "../backup/restore-runtime-admission.js";
import type { ServiceInstance } from "../prisma.js";
import { huntQuietWindowEndMs, nextAnchoredHuntResetAtMs } from "./hunt-anchored-window.js";
import { huntSonarrBlockingClaims, normalizeHuntSonarrTarget } from "./hunt-dispatch-target.js";
import type { HuntResult } from "./hunt-executor.js";
import { parseFilters } from "./hunt-filters.js";
import {
	advanceSonarrMissingCursor,
	canEnterSonarrMissingTransport,
	markSonarrMissingOffer,
	type OverlapObservation,
	offerMarkedSonarrMissingEpisode,
	readSonarrMissingCursor,
	renewSonarrMissingBudget,
	reserveSonarrMissingOffer,
	reserveSonarrMissingRead,
	retireAbandonedSonarrPreparation,
	SonarrMissingOfferBudgetExhausted,
	type SonarrRunAuthority,
} from "./hunt-sonarr-admission.js";
import {
	distinctSonarrEnrollment,
	hasUncertainClaims,
	prepareSonarrMissingAllowance,
	readSonarrControls,
	SONARR_INITIAL_SELECTION_HOLD,
	UNCERTAIN_PROMOTION_HOLD,
} from "./hunt-sonarr-enrollment.js";
import {
	type AdditionalHunt,
	isScheduledSonarrMissingDue,
	readSonarrMissingDispatchContext,
} from "./hunt-sonarr-witness.js";
import {
	type SonarrMissingTarget,
	selectSonarrMissingTargets,
} from "./sonarr-missing-selection.js";
import type { SupportedSonarrMissingVersion } from "./sonarr-missing-version.js";
import { readSonarrSeasonInventory } from "./sonarr-season-inventory.js";
import {
	readBoundedSonarrMissingSelection,
	readFreshMonitoredMissingScope,
	type ScopedWantedReadObservation,
	type SonarrMissingSelectionObservation,
} from "./wanted-coverage.js";

const RUN_BUDGET_MS = 15_000;
const MAX_CANDIDATE_CHECKS = 4;
// Preserve the conservative pre-status admission floor. Sonarr 4 consumes four
// fewer reads by reusing its broad discovery pair instead of a v5 series filter.
// Version, two discovery pages, two series reads and two scoped Wanted pages.
// Then two five-read inventory witnesses, one fresh Wanted page, two queue
// observations and one offer. Larger scopes can require additional pages.
const MINIMUM_SEASON_ALLOWANCE = 7 + 5 + 1 + 5 + 2 + 1;
const positiveIds = z.array(z.number().int().positive());
const seriesStatuses = z.array(z.enum(["upcoming", "continuing", "ended"]));
const year = z.number().int().min(1900).max(2100).nullable();
const numericFilters = z
	.object({
		yearMin: year,
		yearMax: year,
		ageThresholdDays: z.number().int().min(0).max(365).nullable(),
	})
	.refine(({ yearMin, yearMax }) => yearMin === null || yearMax === null || yearMin <= yearMax);

function validFilterList(raw: string | null, schema: z.ZodType): boolean {
	if (raw === null) return true;
	try {
		return schema.safeParse(JSON.parse(raw)).success;
	} catch {
		return false;
	}
}

export function validHuntPolicy(policy: Parameters<typeof parseFilters>[0], radarr: boolean) {
	return (
		(policy.filterLogic === "AND" || policy.filterLogic === "OR") &&
		numericFilters.safeParse(policy).success &&
		validFilterList(policy.includeTags, positiveIds) &&
		validFilterList(policy.excludeTags, positiveIds) &&
		validFilterList(policy.includeQualityProfiles, positiveIds) &&
		validFilterList(policy.excludeQualityProfiles, positiveIds) &&
		validFilterList(
			policy.includeStatuses,
			radarr ? z.array(z.enum(["tba", "announced", "inCinemas", "released"])) : seriesStatuses,
		)
	);
}

const allowanceHeldMessage = "Waiting for verified local Hunting authority.";

type SonarrMissingAvailability = {
	used: number | null;
	reason?: string;
	nextEligibleAt?: string;
};

export function readSeasonAllowance(
	row: { budgetResetAtMs: bigint; reservedReads: number; reservedOffers: number },
	hourlyApiCap: number,
	nowMs: bigint,
	scope?: AdditionalHunt,
): SonarrMissingAvailability {
	const charged = row.reservedReads + row.reservedOffers;
	if (
		row.budgetResetAtMs > huntQuietWindowEndMs(nowMs) ||
		!Number.isSafeInteger(charged) ||
		!Number.isSafeInteger(row.reservedReads) ||
		!Number.isSafeInteger(row.reservedOffers) ||
		row.reservedReads < 0 ||
		row.reservedOffers < 0
	) {
		return { used: null, reason: allowanceHeldMessage };
	}
	const resetAtMs = nextAnchoredHuntResetAtMs(row.budgetResetAtMs, nowMs);
	const used = resetAtMs === row.budgetResetAtMs ? charged : 0;
	// Radarr checks status, Wanted and detail three times. Episode Upgrade
	// checks status, three pages and two five-read inventories. Both also
	// charge two queue observations and one command.
	const minimum =
		scope?.provider === "RADARR" ? 3 * 3 + 3 : scope ? 1 + 3 + 2 * 5 + 3 : MINIMUM_SEASON_ALLOWANCE;
	if (hourlyApiCap < minimum) {
		return {
			used,
			reason: scope
				? "The configured Hunting allowance cannot cover a verified search."
				: "The configured Hunting allowance cannot cover one verified Sonarr season search.",
		};
	}
	if (hourlyApiCap - used < minimum || resetAtMs === nowMs) {
		return {
			used,
			reason: scope
				? "The remaining shared Hunting allowance cannot cover a verified search."
				: "The remaining shared Hunting allowance cannot cover one verified Sonarr season search.",
			nextEligibleAt: new Date(Number(resetAtMs)).toISOString(),
		};
	}
	return { used };
}

export async function getSonarrMissingAvailability(
	app: FastifyInstance,
	instance: Pick<ServiceInstance, "id" | "userId">,
	prepare: boolean,
	scope?: AdditionalHunt,
): Promise<SonarrMissingAvailability> {
	try {
		return await app.restoreRuntime.runIndependentOperation(async () => {
			const context = await readSonarrMissingDispatchContext(
				app.prisma,
				instance.userId,
				instance.id,
				scope,
			);
			if (!context)
				return {
					used: null,
					reason: scope
						? "Verify the enabled connection and monitored-only policy."
						: allowanceHeldMessage,
				};
			if (scope && !validHuntPolicy(context.policy, scope.provider === "RADARR"))
				return { used: null, reason: "Check the saved Hunting filters." };
			if (scope?.mode === "upgrade" && context.policy.upgradeSearchAll)
				return {
					used: null,
					reason: "Turn off Include all monitored items. Upgrades require current cutoff evidence.",
				};
			const destination = await requireRestoreRuntimeDestination(app.restoreRuntime);
			const { connectionWitness, hourlyApiCap } = context.witnesses;
			const binding = {
				scope,
				encryptor: app.encryptor,
				destination,
				ownerId: instance.userId,
				instanceId: instance.id,
				connectionWitness,
			};
			if (prepare) {
				const result = await prepareSonarrMissingAllowance(app.prisma, binding);
				if (result.kind === "held") {
					return { used: null, reason: result.reason, nextEligibleAt: result.nextEligibleAt };
				}
			}
			const ledger = await readSonarrControls(app.prisma, binding);
			if ("reason" in ledger) return { used: null, reason: ledger.reason };
			const local = ledger.row;
			if (local?.state !== "ACTIVE" || local.protocolVersion === 1) {
				if (!(await distinctSonarrEnrollment(app.prisma, binding, ledger.rows))) {
					return { used: null, reason: SONARR_INITIAL_SELECTION_HOLD };
				}
			}
			if (!local || local.protocolVersion === 1 || !local.budgetResetAtMs) {
				return { used: null, reason: allowanceHeldMessage };
			}
			const nowMs = BigInt(Date.now());
			if (local.state !== "ACTIVE") {
				return {
					used: null,
					reason: "Waiting for a verified Hunting quiet window.",
					nextEligibleAt:
						local.budgetResetAtMs > nowMs
							? new Date(Number(local.budgetResetAtMs)).toISOString()
							: undefined,
				};
			}
			// Only the new modes need promotion. Enrollment rechecks both
			// ledgers under the installation lock before it can promote.
			if (scope && local.protocolVersion !== 4 && (await hasUncertainClaims(app.prisma)))
				return { used: null, reason: UNCERTAIN_PROMOTION_HOLD };
			return readSeasonAllowance(
				{ ...local, budgetResetAtMs: local.budgetResetAtMs },
				hourlyApiCap,
				nowMs,
				scope,
			);
		});
	} catch {
		return { used: null, reason: allowanceHeldMessage };
	}
}

type FirstStatusFailure =
	| "read-admission"
	| "runtime"
	| "local-deadline"
	| "local-entry-gate"
	| "request-rejected"
	| "http-status"
	| "response-unusable";

type SonarrMissingRefusal =
	| { stage: "status"; reason: FirstStatusFailure; rawRequestInvoked: boolean }
	| {
			stage: "discovery" | "scoped-series";
			reason: "read-unavailable";
			providerVersion?: SupportedSonarrMissingVersion;
			scopedWanted?: ScopedWantedReadObservation;
	  }
	| (OverlapObservation & {
			stage: "overlap-queue";
			providerVersion?: SupportedSonarrMissingVersion;
	  });

function logSonarrMissingRefusal(app: FastifyInstance, evidence: SonarrMissingRefusal) {
	try {
		app.log.warn(
			{ category: "sonarr-missing-refusal", ...evidence },
			"Sonarr Missing proof unavailable",
		);
	} catch {
		// A diagnostic must not change the refusal or its settlement.
	}
}

/** Offer at most one Missing command against the repeated, current inventory. */
export async function executeScopedSonarrMissing(
	app: FastifyInstance,
	instance: Pick<ServiceInstance, "id" | "userId">,
	origin: SonarrRunAuthority["origin"],
): Promise<HuntResult> {
	const { arrClientFactory, prisma, restoreRuntime } = app;
	const started = performance.now();
	const deadline = started + RUN_BUDGET_MS;
	let calls = 0;
	const result = (message: string, status: HuntResult["status"] = "partial"): HuntResult => ({
		itemsSearched: 0,
		itemsGrabbed: 0,
		searchedItems: [],
		grabbedItems: [],
		message,
		status,
		apiCallsMade: calls,
	});
	const rawRequest: ArrClientFactory["rawRequest"] = (...args) => {
		calls++;
		return arrClientFactory.rawRequest(...args);
	};

	try {
		return await restoreRuntime.runIndependentOperation(async () => {
			const context = await readSonarrMissingDispatchContext(prisma, instance.userId, instance.id);
			if (!context) return result("Sonarr Missing authority or monitored-only policy unavailable.");
			const { policy, witnesses, lastMissingHunt } = context;
			if (
				origin === "scheduled" &&
				(!witnesses.scheduledMissingEnabled ||
					!isScheduledSonarrMissingDue(lastMissingHunt, policy.missingIntervalMins))
			) {
				return result("Sonarr Missing is no longer due under the current settings.", "skipped");
			}
			if (!validHuntPolicy(policy, false)) {
				return result("Sonarr Missing policy could not be verified.");
			}
			const destination = await requireRestoreRuntimeDestination(restoreRuntime);
			const current = await prepareSonarrMissingAllowance(prisma, {
				encryptor: app.encryptor,
				destination,
				ownerId: instance.userId,
				instanceId: instance.id,
				connectionWitness: witnesses.connectionWitness,
			});
			if (current.kind === "held") {
				return { ...result(current.reason, "skipped"), nextEligibleAt: current.nextEligibleAt };
			}
			const observedAtMonotonic = performance.now();
			const observedAtMs = BigInt(Date.now());
			const baseAuthority = {
				controlId: current.controlId,
				protocolVersion: current.protocolVersion,
				incarnation: current.incarnation,
				authorityEpoch: current.authorityEpoch,
				ownerId: instance.userId,
				instanceId: instance.id,
				origin,
				connectionWitness: witnesses.connectionWitness,
				policyWitness: witnesses.policyWitness,
				operationDeadline: deadline,
			} satisfies SonarrRunAuthority;
			let allowance = { ...current, observedAtMs, observedAtMonotonic };
			let availability = readSeasonAllowance(allowance, witnesses.hourlyApiCap, observedAtMs);
			if (!availability.reason && current.budgetResetAtMs < observedAtMs) {
				await assertRestoreRuntimeOperation(restoreRuntime);
				allowance = { ...current, ...(await renewSonarrMissingBudget(prisma, baseAuthority)) };
				availability = readSeasonAllowance(
					allowance,
					witnesses.hourlyApiCap,
					allowance.observedAtMs,
				);
			}
			if (availability.reason) {
				return {
					...result(availability.reason, "skipped"),
					nextEligibleAt: availability.nextEligibleAt,
				};
			}
			const { budgetResetAtMs } = allowance;
			// Commit-time latency consumes the originally observed window.
			const entryDeadline = Math.min(
				deadline,
				allowance.observedAtMonotonic + Number(budgetResetAtMs - allowance.observedAtMs),
			);
			const authority = { ...baseAuthority, budgetResetAtMs, entryDeadline };
			const discovery = await readSonarrMissingCursor(prisma, authority);
			const scopeObservation: SonarrMissingSelectionObservation = {};
			let firstReadReason: FirstStatusFailure = "local-deadline";
			const readProvider = async (
				path: string,
				remaining: number,
				observation?: ScopedWantedReadObservation,
			) => {
				const firstRead = calls === 0;
				const readDeadline = Math.min(entryDeadline, performance.now() + remaining);
				if (firstRead) firstReadReason = "read-admission";
				if (observation) observation.reason = "read-admission";
				const read = await reserveSonarrMissingRead(
					prisma,
					{ ...authority, operationDeadline: readDeadline },
					budgetResetAtMs,
				);
				if (firstRead) firstReadReason = "runtime";
				if (observation) observation.reason = "runtime";
				await assertRestoreRuntimeOperation(restoreRuntime);
				if (firstRead) firstReadReason = "local-deadline";
				if (observation) observation.reason = "local-deadline";
				const timeout = Math.floor(readDeadline - performance.now());
				if (timeout < 1) throw new Error("Sonarr Missing scope deadline elapsed");
				if (!canEnterSonarrMissingTransport(authority, budgetResetAtMs)) {
					if (firstRead) firstReadReason = "local-entry-gate";
					if (observation) observation.reason = "local-entry-gate";
					throw new Error("Sonarr Missing scope deadline elapsed");
				}
				if (firstRead) firstReadReason = "request-rejected";
				if (observation) {
					observation.reason = "request-rejected";
					observation.rawRequestInvoked = true;
				}
				const failureObservation: RawArrRequestFailureObservation | undefined = observation
					? {}
					: undefined;
				try {
					const response = await rawRequest(read.instance, path, {
						method: "GET",
						redirect: "error",
						timeout,
						...(failureObservation ? { failureObservation } : {}),
					});
					if (firstRead) firstReadReason = response.ok ? "response-unusable" : "http-status";
					return response;
				} catch (error) {
					if (observation && failureObservation?.reason) {
						observation.reason = failureObservation.reason;
					}
					throw error;
				}
			};
			const coverage = await readBoundedSonarrMissingSelection(
				readProvider,
				entryDeadline,
				discovery.position,
				scopeObservation,
			);
			// A discovery hint can advance past an unavailable scope or oversized page.
			// It certifies no inventory coverage and never replaces a claim.
			if ("cursor" in coverage) {
				await assertRestoreRuntimeOperation(restoreRuntime);
				await advanceSonarrMissingCursor(prisma, authority, discovery.previous, coverage.cursor);
			}
			if (coverage.status !== "scoped") {
				switch (coverage.reason) {
					case "unsupported-version":
						return result(
							"Sonarr Missing requires Sonarr 4.0 or a compatible Sonarr 5.0.0 build (3041 or later). This provider version is unsupported.",
						);
					case "discovery-empty":
						return result("No Sonarr Missing series was nominated by the observed Wanted page.");
					case "discovery-page-too-large":
						return result(
							"Sonarr Missing discovery page exceeded the read limit. The next run can try another page.",
						);
					case "provider-unavailable":
						logSonarrMissingRefusal(app, {
							stage: "status",
							reason: firstReadReason,
							rawRequestInvoked: calls > 0,
						});
						return result("Sonarr Missing scope could not be confirmed.");
					case "discovery-unavailable":
					case "scope-unavailable":
						logSonarrMissingRefusal(app, {
							stage: coverage.reason === "discovery-unavailable" ? "discovery" : "scoped-series",
							reason: "read-unavailable",
							...scopeObservation,
						});
						return result("Sonarr Missing scope could not be confirmed.");
				}
			}
			const inventory = await readSonarrSeasonInventory(
				readProvider,
				coverage.seriesId,
				entryDeadline,
				coverage.providerVersion,
			);
			const filters = parseFilters(policy, "sonarr", app.log);
			const targets = inventory.flatMap((candidate) =>
				selectSonarrMissingTargets(candidate, coverage.scope.episodes, filters),
			);
			if (targets.length === 0) {
				return result(
					"No finished, wholly wanted standard Sonarr season or eligible single episode could be verified.",
				);
			}
			targets.sort((first, second) => first.position - second.position);
			const series = await readSonarrMissingCursor(prisma, authority, coverage.seriesId);
			const position = series.position;
			const continuation = position
				? targets.findIndex(
						(option) => option.position > position.after && option.position <= position.through,
					)
				: -1;
			// Prefer whole seasons on first selection. After that, rotate all
			// candidates together, including on wrap. Reapplying the preference
			// would let four held seasons consume every inspection indefinitely.
			let ordered = targets;
			if (!position) {
				ordered = [
					...targets.filter((target) => target.episodeId === undefined),
					...targets.filter((target) => target.episodeId !== undefined),
				];
			} else if (continuation > 0) {
				ordered = [...targets.slice(continuation), ...targets.slice(0, continuation)];
			}
			let lastInspected: SonarrMissingTarget | undefined;
			let target: SonarrMissingTarget | undefined;
			for (const option of ordered.slice(0, MAX_CANDIDATE_CHECKS)) {
				if (!canEnterSonarrMissingTransport(authority, budgetResetAtMs)) {
					throw new Error("Sonarr Missing candidate deadline elapsed");
				}
				lastInspected = option;
				const { candidate, episodeId } = option;
				const huntTarget = normalizeHuntSonarrTarget({
					...(episodeId === undefined
						? { kind: "season" as const }
						: { kind: "episode" as const, episodeId }),
					seriesId: coverage.seriesId,
					seasonNumber: candidate.seasonNumber,
				});
				const claim = await prisma.huntDispatchClaim.findFirst({
					where: huntSonarrBlockingClaims(
						huntTarget,
						BigInt(Date.now()),
						witnesses.researchAfterDays,
						authority,
						candidate.episodeIds,
					),
					select: { operationId: true, instanceId: true, phase: true, reservedAtMs: true },
				});
				if (
					claim &&
					(claim.phase !== "PREPARED" ||
						!(await retireAbandonedSonarrPreparation(prisma, restoreRuntime, authority, claim)))
				) {
					continue;
				}

				// Legacy history has no connection witness. Only the recording config
				// can expire its own row. Absence can never clear a durable claim.
				const cutoff = new Date();
				cutoff.setDate(cutoff.getDate() - witnesses.researchAfterDays);
				const recent = await prisma.huntSearchHistory.findFirst({
					where: {
						config: { instance: { userId: instance.userId, service: "SONARR" } },
						AND:
							witnesses.researchAfterDays > 0
								? { OR: [{ configId: { not: policy.id } }, { searchedAt: { gte: cutoff } }] }
								: {},
						OR: [
							{
								mediaType: "episode",
								mediaId: { in: episodeId === undefined ? [...candidate.episodeIds] : [episodeId] },
							},
							{ mediaType: "series", mediaId: coverage.seriesId },
							{
								mediaType: "season",
								mediaId: coverage.seriesId,
								// Legacy season history also lacks original member IDs.
								...(episodeId === undefined ? { seasonNumber: candidate.seasonNumber } : {}),
							},
						],
					},
					select: { id: true },
				});
				if (!recent) {
					target = option;
					break;
				}
			}

			if (lastInspected) {
				const after = lastInspected.position;
				const through =
					position && after > position.after && after <= position.through
						? position.through
						: (targets.at(-1)?.position ?? after);
				await assertRestoreRuntimeOperation(restoreRuntime);
				await advanceSonarrMissingCursor(
					prisma,
					authority,
					series.previous,
					{ after, through },
					coverage.seriesId,
				);
			}
			if (!target)
				return result("Verified Sonarr targets remain held by prior claims or search history.");

			const {
				candidate: { seasonNumber, episodeIds, witness },
				episodeId,
			} = target;
			const unit = episodeId === undefined ? "season" : "episode";
			const reservation = await reserveSonarrMissingOffer(prisma, {
				...authority,
				target: {
					seriesId: coverage.seriesId,
					seasonNumber,
					...(episodeId === undefined ? { episodeIds } : { episodeId }),
				},
			});
			const marker = await markSonarrMissingOffer(prisma, reservation, restoreRuntime);
			const offer = await offerMarkedSonarrMissingEpisode(
				prisma,
				marker,
				{ rawRequest },
				restoreRuntime,
				"existing",
				async () => {
					const wanted = await readFreshMonitoredMissingScope(
						readProvider,
						coverage.seriesId,
						entryDeadline,
						"broadPage" in coverage ? coverage.broadPage : undefined,
					);
					const current = await readSonarrSeasonInventory(
						readProvider,
						coverage.seriesId,
						entryDeadline,
						coverage.providerVersion,
					);
					return current.some(
						(candidate) =>
							candidate.seasonNumber === seasonNumber &&
							candidate.witness === witness &&
							selectSonarrMissingTargets(candidate, wanted, filters).some(
								(current) => current.episodeId === episodeId,
							),
					);
				},
			);
			const queueEvidence = "queueEvidence" in offer ? offer.queueEvidence : undefined;
			if (queueEvidence?.kind === "unverifiable" && queueEvidence.overlap) {
				const { reason, rawRequestInvoked } = queueEvidence.overlap;
				logSonarrMissingRefusal(app, {
					stage: "overlap-queue",
					reason,
					rawRequestInvoked,
					...scopeObservation,
				});
			}
			const busyQueue =
				queueEvidence?.kind === "at-limit"
					? `The final Sonarr active queue was at or above the limit (${queueEvidence.count} active, limit ${queueEvidence.threshold}). `
					: "";
			switch (offer.kind) {
				case "acknowledged":
					return result(
						`Sonarr acknowledged the ${unit} search for ${episodeId === undefined ? `${episodeIds.length} verified episodes` : "one verified episode"}. The response may refer to an existing command. Search completion, grabs, and imports are unconfirmed.`,
					);
				case "not-offered":
					if (queueEvidence?.kind === "active-unverifiable") {
						return result(
							`The final Sonarr active queue count could not be verified. The ${unit} search was withheld.`,
						);
					}
					if ("scopeEvidence" in offer) {
						return {
							...result("The Sonarr season membership or Wanted scope could not be reverified."),
							nextEligibleAt:
								offer.resetAtMs === undefined
									? undefined
									: new Date(Number(offer.resetAtMs)).toISOString(),
						};
					}
					if (queueEvidence?.kind === "scope-conflict") {
						return result(`Sonarr already has conflicting queue or import work for this ${unit}.`);
					}
					if (queueEvidence?.kind === "unverifiable") {
						return result(
							`The complete Sonarr queue could not be verified. The ${unit} search was not offered.`,
						);
					}
					return result(`${busyQueue}Sonarr Missing ${unit} command was not offered.`);
				case "held":
					if (busyQueue)
						return result(`${busyQueue}ARR could not confirm that it cleared the hold.`);
					if (
						queueEvidence?.kind === "active-unverifiable" ||
						queueEvidence?.kind === "unverifiable"
					) {
						return result(
							"The final Sonarr queue could not be verified. Sonarr Missing offer remains held.",
						);
					}
					return result("Sonarr Missing offer remains held.");
				case "unknown":
					return {
						...result(
							"Sonarr Missing command outcome is unknown. The claim remains held.",
							"error",
						),
						commandOutcomeUnknown: true,
					};
			}
		});
	} catch (error) {
		if (error instanceof SonarrMissingOfferBudgetExhausted) {
			return {
				...result("Sonarr Missing allowance cannot cover the remaining work."),
				nextEligibleAt:
					error.resetAtMs === undefined
						? undefined
						: new Date(Number(error.resetAtMs)).toISOString(),
			};
		}
		return result("Sonarr Missing scope or offer could not be admitted.", "error");
	}
}
