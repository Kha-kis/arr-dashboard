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
	isSoleSavedSonarrConnection,
	prepareSonarrMissingAllowance,
	SONARR_INITIAL_SELECTION_HOLD,
	sonarrBindingHold,
} from "./hunt-sonarr-enrollment.js";
import {
	isScheduledSonarrMissingDue,
	readSonarrMissingDispatchContext,
} from "./hunt-sonarr-witness.js";
import { isWhollyWantedSonarrSeason } from "./sonarr-missing-selection.js";
import {
	SUPPORTED_SONARR_MISSING_VERSIONS,
	type SupportedSonarrMissingVersion,
} from "./sonarr-missing-version.js";
import {
	readSonarrSeasonInventory,
	type SonarrSeasonCandidate,
} from "./sonarr-season-inventory.js";
import {
	readBoundedSonarrMissingSelection,
	readFreshMonitoredMissingScope,
	type ScopedWantedReadObservation,
	type SonarrMissingSelectionObservation,
} from "./wanted-coverage.js";

type EligibleSeason = Readonly<{ candidate: SonarrSeasonCandidate; position: number }>;

const RUN_BUDGET_MS = 15_000;
const MAX_CANDIDATE_CHECKS = 4;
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

const allowanceHeldMessage = "Sonarr Missing is waiting for verified local Hunting authority.";

type SonarrMissingAvailability = {
	used: number | null;
	reason?: string;
	nextEligibleAt?: string;
};

function readSeasonAllowance(
	row: { budgetResetAtMs: bigint; reservedReads: number; reservedOffers: number },
	hourlyApiCap: number,
	nowMs: bigint,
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
	if (hourlyApiCap < MINIMUM_SEASON_ALLOWANCE) {
		return {
			used,
			reason: "The configured Hunting allowance cannot cover one verified Sonarr season search.",
		};
	}
	if (hourlyApiCap - used < MINIMUM_SEASON_ALLOWANCE || resetAtMs === nowMs) {
		return {
			used,
			reason:
				"The remaining shared Hunting allowance cannot cover one verified Sonarr season search.",
			nextEligibleAt: new Date(Number(resetAtMs)).toISOString(),
		};
	}
	return { used };
}

export async function getSonarrMissingAvailability(
	app: FastifyInstance,
	instance: Pick<ServiceInstance, "id" | "userId">,
	prepare: boolean,
): Promise<SonarrMissingAvailability> {
	try {
		return await app.restoreRuntime.runIndependentOperation(async () => {
			const context = await readSonarrMissingDispatchContext(
				app.prisma,
				instance.userId,
				instance.id,
			);
			if (!context) return { used: null, reason: allowanceHeldMessage };
			const destination = await requireRestoreRuntimeDestination(app.restoreRuntime);
			const { connectionWitness, hourlyApiCap } = context.witnesses;
			const binding = {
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
			const local = await app.prisma.huntDispatchControl.findUnique({
				where: { id: 1 },
				select: {
					protocolVersion: true,
					incarnation: true,
					boundInstanceId: true,
					boundConnectionWitness: true,
					state: true,
					budgetResetAtMs: true,
					lastRestoreId: true,
					reservedReads: true,
					reservedOffers: true,
				},
			});
			if (local) {
				const bindingHold = sonarrBindingHold(local, binding);
				if (bindingHold) return { used: null, reason: bindingHold };
			}
			if (local?.state !== "ACTIVE" || local.protocolVersion !== 2) {
				if (!(await isSoleSavedSonarrConnection(app.prisma, instance.id))) {
					return { used: null, reason: SONARR_INITIAL_SELECTION_HOLD };
				}
			}
			if (local?.protocolVersion !== 2 || !local.budgetResetAtMs) {
				return { used: null, reason: allowanceHeldMessage };
			}
			const nowMs = BigInt(Date.now());
			if (local.state !== "ACTIVE") {
				return {
					used: null,
					reason: "Sonarr Missing is waiting for a verified quiet window.",
					nextEligibleAt:
						local.budgetResetAtMs > nowMs
							? new Date(Number(local.budgetResetAtMs)).toISOString()
							: undefined,
				};
			}
			return readSeasonAllowance(
				{ ...local, budgetResetAtMs: local.budgetResetAtMs },
				hourlyApiCap,
				nowMs,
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

/** Ordinary Missing path for one finished, wholly wanted standard Sonarr season. */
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
			if (
				(policy.filterLogic !== "AND" && policy.filterLogic !== "OR") ||
				!numericFilters.safeParse(policy).success ||
				!validFilterList(policy.includeTags, positiveIds) ||
				!validFilterList(policy.excludeTags, positiveIds) ||
				!validFilterList(policy.includeQualityProfiles, positiveIds) ||
				!validFilterList(policy.excludeQualityProfiles, positiveIds) ||
				!validFilterList(policy.includeStatuses, seriesStatuses)
			) {
				return result("Sonarr Missing policy could not be verified.");
			}
			const destination = await requireRestoreRuntimeDestination(restoreRuntime);
			const current = await prepareSonarrMissingAllowance(prisma, {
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
							`Sonarr Missing supports Sonarr ${SUPPORTED_SONARR_MISSING_VERSIONS.join(" or ")} only. This provider version is unsupported.`,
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
			);
			const filters = parseFilters(policy, "sonarr", app.log);
			const seasons: EligibleSeason[] = [];
			for (const candidate of inventory) {
				const position = candidate.episodeIds[0];
				if (
					position !== undefined &&
					isWhollyWantedSonarrSeason(candidate, coverage.scope.episodes, filters)
				) {
					seasons.push({ candidate, position });
				}
			}
			if (seasons.length === 0) {
				return result(
					"No finished, wholly wanted standard Sonarr season could be verified. Mixed, partly filed or uncertain seasons stay protected.",
				);
			}
			seasons.sort((first, second) => first.position - second.position);
			const series = await readSonarrMissingCursor(prisma, authority, coverage.seriesId);
			const position = series.position;
			const continuation = position
				? seasons.findIndex(
						(season) => season.position > position.after && season.position <= position.through,
					)
				: -1;
			const ordered =
				continuation > 0
					? [...seasons.slice(continuation), ...seasons.slice(0, continuation)]
					: seasons;
			let lastInspected: EligibleSeason | undefined;
			let target: SonarrSeasonCandidate | undefined;
			for (const season of ordered.slice(0, MAX_CANDIDATE_CHECKS)) {
				if (!canEnterSonarrMissingTransport(authority, budgetResetAtMs)) {
					throw new Error("Sonarr Missing candidate deadline elapsed");
				}
				lastInspected = season;
				const candidate = season.candidate;
				const huntTarget = normalizeHuntSonarrTarget({
					kind: "season",
					seriesId: coverage.seriesId,
					seasonNumber: candidate.seasonNumber,
				});
				const claim = await prisma.huntDispatchClaim.findFirst({
					where: huntSonarrBlockingClaims(
						huntTarget,
						BigInt(Date.now()),
						witnesses.researchAfterDays,
						candidate.episodeIds,
					),
					select: { operationId: true, phase: true, reservedAtMs: true },
				});
				if (
					claim &&
					(claim.phase !== "PREPARED" ||
						!(await retireAbandonedSonarrPreparation(prisma, restoreRuntime, authority, claim)))
				) {
					continue;
				}

				// Legacy history may withhold a scope. Its absence cannot clear a durable claim.
				const cutoff = new Date();
				cutoff.setDate(cutoff.getDate() - witnesses.researchAfterDays);
				const recent = await prisma.huntSearchHistory.findFirst({
					where: {
						configId: policy.id,
						...(witnesses.researchAfterDays > 0 ? { searchedAt: { gte: cutoff } } : {}),
						OR: [
							{ mediaType: "episode", mediaId: { in: [...candidate.episodeIds] } },
							{ mediaType: "series", mediaId: coverage.seriesId },
							{
								mediaType: "season",
								mediaId: coverage.seriesId,
								seasonNumber: candidate.seasonNumber,
							},
						],
					},
					select: { id: true },
				});
				if (!recent) {
					target = candidate;
					break;
				}
			}

			if (lastInspected) {
				const after = lastInspected.position;
				const through =
					position && after > position.after && after <= position.through
						? position.through
						: (seasons.at(-1)?.position ?? after);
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
				return result("Verified Sonarr seasons remain held by prior claims or search history.");

			const { seasonNumber, episodeIds, witness } = target;
			const reservation = await reserveSonarrMissingOffer(prisma, {
				...authority,
				target: { seriesId: coverage.seriesId, seasonNumber, episodeIds },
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
					);
					const current = await readSonarrSeasonInventory(
						readProvider,
						coverage.seriesId,
						entryDeadline,
					);
					return current.some(
						(candidate) =>
							candidate.seasonNumber === seasonNumber &&
							candidate.witness === witness &&
							isWhollyWantedSonarrSeason(candidate, wanted, filters),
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
						`Sonarr acknowledged the season search for ${episodeIds.length} verified episodes. The response may refer to an existing command. Search completion, grabs, and imports are unconfirmed.`,
					);
				case "not-offered":
					if (queueEvidence?.kind === "active-unverifiable") {
						return result(
							"The final Sonarr active queue count could not be verified. The season search was withheld.",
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
						return result("Sonarr already has conflicting queue or import work for this season.");
					}
					if (queueEvidence?.kind === "unverifiable") {
						return result(
							"The complete Sonarr queue could not be verified. The season search was not offered.",
						);
					}
					return result(`${busyQueue}Sonarr Missing season command was not offered.`);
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
