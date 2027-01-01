import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
	assertRestoreRuntimeOperation,
	requireRestoreRuntimeDestination,
} from "../backup/restore-runtime-admission.js";
import type { ServiceInstance } from "../prisma.js";
import { huntSonarrBlockingClaims, normalizeHuntSonarrTarget } from "./hunt-dispatch-target.js";
import type { HuntResult } from "./hunt-executor.js";
import { type ParsedFilters, parseFilters, passesFilters } from "./hunt-filters.js";
import {
	advanceModeCursor,
	blockingMovieClaims,
	canEnterSonarrMissingTransport,
	type MovieTarget,
	markSonarrMissingOffer,
	modeCursorKey,
	offerMarkedSonarrMissingEpisode,
	renewSonarrMissingBudget,
	reserveSonarrMissingOffer,
	reserveSonarrMissingRead,
	retireAbandonedSonarrPreparation,
	SonarrMissingOfferBudgetExhausted,
	type SonarrRunAuthority,
} from "./hunt-sonarr-admission.js";
import { prepareSonarrMissingAllowance } from "./hunt-sonarr-enrollment.js";
import {
	type AdditionalHunt,
	isScheduledSonarrMissingDue,
	readSonarrMissingDispatchContext,
} from "./hunt-sonarr-witness.js";
import {
	readRadarrHuntNomination,
	readRadarrVersion,
	readRadarrWanted,
} from "./radarr-hunt-selection.js";
import { readBoundedHuntSonarrResponse } from "./sonarr-episode-search-receipt.js";
import { readSeasonAllowance, validHuntPolicy } from "./sonarr-missing-run.js";
import {
	isSupportedSonarrMissingVersion,
	type SupportedSonarrMissingVersion,
	sonarrMissingApi,
} from "./sonarr-missing-version.js";
import { readSonarrSeasonInventory } from "./sonarr-season-inventory.js";

const id = z.number().int().positive().max(2147483647);
const pageSize = 500;
const cutoffPage = z.object({
	page: id,
	pageSize: z.literal(pageSize),
	totalRecords: z.number().int().nonnegative().max(2147483647),
	records: z
		.array(
			z.object({
				id,
				seriesId: id,
				seasonNumber: z.number().int().nonnegative(),
				episodeNumber: z.number().int().nonnegative(),
				episodeFileId: id,
				airDateUtc: z.iso.datetime({ offset: true }).nullish(),
				monitored: z.literal(true),
				hasFile: z.literal(true),
				qualityCutoffNotMet: z.literal(true).optional(),
				episodeFile: z
					.object({
						id,
						seriesId: id,
						seasonNumber: z.number().int().nonnegative(),
						qualityCutoffNotMet: z.literal(true),
					})
					.nullish(),
			}),
		)
		.max(pageSize),
});
const sonarrStatus = z.object({ appName: z.literal("Sonarr"), version: z.string() });
type Episode = z.infer<typeof cutoffPage>["records"][number];
type Read = (path: string, remaining: number) => Promise<Response>;
type Target = MovieTarget | { episodeId: number; seriesId: number; seasonNumber: number };
type Selection = { target: Target; revalidate: () => Promise<boolean> };

async function bounded(read: Read, path: string, deadline: number, limit: number) {
	const response = await read(path, deadline - performance.now());
	const size: { bytes?: number } = {};
	const body = await readBoundedHuntSonarrResponse(response, 200, deadline, limit, size);
	if (body == null || !size.bytes) throw new Error("Incomplete Hunting response");
	return { status: response.status, bytes: size.bytes, body };
}

// A shrinking catalog can strand a cursor beyond the new last page. An
// exact empty out-of-range page can rewind that hint, never nominate an item.
const exhaustedPage = z.object({
	page: id,
	pageSize: z.literal(pageSize),
	totalRecords: z.number().int().nonnegative().max(2147483647),
	records: z.array(z.never()).length(0),
});
function exhausted(body: unknown, page: number) {
	const empty = exhaustedPage.safeParse(body);
	return (
		page > 1 &&
		empty.success &&
		empty.data.page === page &&
		empty.data.totalRecords <= (page - 1) * pageSize
	);
}

function episodePage(body: unknown, page: number) {
	const data = cutoffPage.parse(body);
	const ids = new Set<number>();
	const positions = new Set<string>();
	if (
		data.page !== page ||
		data.records.length !== Math.min(pageSize, data.totalRecords - (page - 1) * pageSize)
	)
		throw new Error("Incomplete cutoff page");
	for (const row of data.records) {
		const key = [row.seriesId, row.seasonNumber, row.episodeNumber].join("/");
		const file = row.episodeFile;
		if (
			ids.has(row.id) ||
			positions.has(key) ||
			(file &&
				(file.id !== row.episodeFileId ||
					file.seriesId !== row.seriesId ||
					file.seasonNumber !== row.seasonNumber))
		)
			throw new Error("Ambiguous cutoff identity");
		ids.add(row.id);
		positions.add(key);
	}
	return data;
}

async function episodeWitness(
	read: Read,
	deadline: number,
	version: SupportedSonarrMissingVersion,
	row: Episode,
	filters: ParsedFilters,
) {
	const inventory = await readSonarrSeasonInventory(
		read,
		row.seriesId,
		deadline,
		version,
		row.episodeFileId,
	);
	const season = inventory.find((candidate) => candidate.seasonNumber === row.seasonNumber);
	const episode = season?.episodes.find((candidate) => candidate.id === row.id);
	if (
		!season?.series.monitored ||
		!season.monitored ||
		!episode?.monitored ||
		!episode.hasFile ||
		!episode.belowCutoff ||
		!row.episodeNumber ||
		!episode.airDateUtc ||
		episode.episodeNumber !== row.episodeNumber ||
		episode.airDateUtc !== row.airDateUtc ||
		Date.parse(episode.airDateUtc) > Date.now() ||
		episode.episodeFileId !== row.episodeFileId ||
		season.statistics.episodeFileCount !==
			season.episodes.filter((member) => member.hasFile).length ||
		!passesFilters(
			{ ...season.series, tags: [...season.series.tags], releaseDate: episode.airDateUtc },
			filters,
		)
	)
		return;
	return season.witness;
}

type Progress = (count: number, total: number) => Promise<void>;
// A page is a discovery hint for one exact item, never permission for a
// season, a series, an entire library or even another item on that page.
async function nominate(
	scope: AdditionalHunt,
	read: Read,
	deadline: number,
	filters: ParsedFilters,
	page: number,
	offset: number,
	advance: Progress,
): Promise<Selection | undefined> {
	const status = () => bounded(read, "/api/v3/system/status", deadline, 64 * 1024);
	const first = await status();
	const common = `?page=${page}&pageSize=500&sortKey=`;
	const order = ".sortTitle&sortDirection=ascending&monitored=true";
	if (scope.provider === "RADARR") {
		const version = readRadarrVersion(first.body);
		if (!version) return;
		const kind = scope.mode === "missing" ? "missing" : "cutoff";
		const wanted = async () =>
			({
				...(await bounded(
					read,
					`/api/v3/wanted/${kind}${common}movieMetadata${order}`,
					deadline,
					4 * 1024 * 1024,
				)),
				kind,
			}) as const;
		const before = await wanted();
		if (exhausted(before.body, page)) {
			await advance(0, 0);
			return;
		}
		const observed = readRadarrWanted(before, kind, page);
		if (!observed) return;
		await advance(observed.rows.length, observed.total);
		const row = observed.rows[offset];
		if (!row) return;
		const movie = () => bounded(read, `/api/v3/movie/${row.id}`, deadline, 256 * 1024);
		const detail = await movie();
		const check = (second: typeof first, after: typeof before, current: typeof detail) =>
			readRadarrHuntNomination({
				mode: scope.mode,
				nowMs: Date.now(),
				movieId: row.id,
				page,
				filters,
				versionReads: [first, second],
				wantedReads: [before, after],
				movieReads: [detail, current],
			});
		const target = check(await status(), await wanted(), await movie());
		if (target.kind !== "observed") return;
		return {
			target,
			revalidate: async () =>
				check(await status(), await wanted(), await movie()).kind === "observed",
		};
	}
	const { version } = sonarrStatus.parse(first.body);
	if (!isSupportedSonarrMissingVersion(version)) return;
	const path = `/api/${sonarrMissingApi(version)}/wanted/cutoff${common}series${order}`;
	const load = async () => (await bounded(read, path, deadline, 4 * 1024 * 1024)).body;
	const wanted = async () => episodePage(await load(), page);
	const firstPage = await load();
	if (exhausted(firstPage, page)) {
		await advance(0, 0);
		return;
	}
	const before = episodePage(firstPage, page);
	if (JSON.stringify(before) !== JSON.stringify(await wanted())) return;
	await advance(before.records.length, before.totalRecords);
	// Undated rows still count for page identity and cursor progress.
	const row = before.records[offset];
	if (
		!row?.airDateUtc ||
		before.records.filter((member) => member.episodeFileId === row.episodeFileId).length !== 1
	)
		return;
	const witness = await episodeWitness(read, deadline, version, row, filters);
	if (!witness) return;
	return {
		target: { episodeId: row.id, seriesId: row.seriesId, seasonNumber: row.seasonNumber },
		revalidate: async () =>
			JSON.stringify(before) === JSON.stringify(await wanted()) &&
			witness === (await episodeWitness(read, deadline, version, row, filters)),
	};
}

async function heldByHistory(
	app: FastifyInstance,
	authority: SonarrRunAuthority & { scope: AdditionalHunt },
	target: Target,
	days: number,
	configId: string,
) {
	const { prisma } = app;
	const now = BigInt(Date.now());
	const select = { operationId: true, instanceId: true, phase: true, reservedAtMs: true } as const;
	const movie = "movieId" in target;
	const claim = movie
		? await prisma.huntMovieDispatchClaim.findFirst({
				where: blockingMovieClaims(target, authority, days, now),
				select,
			})
		: await prisma.huntDispatchClaim.findFirst({
				where: huntSonarrBlockingClaims(
					normalizeHuntSonarrTarget({ kind: "episode", ...target }),
					now,
					days,
					authority,
				),
				select,
			});
	if (
		claim &&
		(claim.phase !== "PREPARED" ||
			!(await retireAbandonedSonarrPreparation(prisma, app.restoreRuntime, authority, claim)))
	)
		return true;
	const cutoff = new Date(Number(now) - days * 86400000);
	return !!(await prisma.huntSearchHistory.findFirst({
		where: {
			config: { instance: { userId: authority.ownerId, service: authority.scope.provider } },
			AND:
				days > 0 ? { OR: [{ configId: { not: configId } }, { searchedAt: { gte: cutoff } }] } : {},
			OR: movie
				? [{ mediaType: "movie", mediaId: target.movieId }]
				: [
						{ mediaType: "episode", mediaId: target.episodeId },
						{ mediaType: { in: ["series", "season"] }, mediaId: target.seriesId },
					],
		},
		select: { id: true },
	}));
}

/** One movie or cutoff episode, sharing the destination allowance and
 * non-replay protocol with Sonarr Missing. No SDK bulk fallback. */
export async function executeGuardedHunt(
	app: FastifyInstance,
	instance: Pick<ServiceInstance, "id" | "userId">,
	scope: AdditionalHunt,
	origin: SonarrRunAuthority["origin"],
): Promise<HuntResult> {
	const { prisma, restoreRuntime } = app;
	const operationDeadline = performance.now() + 15000;
	const startedAt = Date.now();
	let calls = 0;
	let attempt = false;
	const result = (message: string, status: HuntResult["status"] = "partial"): HuntResult => ({
		itemsSearched: 0,
		itemsGrabbed: 0,
		searchedItems: [],
		grabbedItems: [],
		apiCallsMade: calls,
		status,
		message,
	});
	const uncertain = () => ({
		...result("Hunting command outcome is unknown. The claim remains held.", "error"),
		commandOutcomeUnknown: true,
	});
	try {
		return await restoreRuntime.runIndependentOperation(async () => {
			const context = await readSonarrMissingDispatchContext(
				prisma,
				instance.userId,
				instance.id,
				scope,
			);
			if (!context)
				return result("Verify the enabled connection and monitored-only policy.", "skipped");
			const { policy, witnesses } = context;
			const upgrade = scope.mode === "upgrade";
			if (
				origin === "scheduled" &&
				(!(upgrade ? policy.huntUpgradesEnabled : policy.huntMissingEnabled) ||
					!isScheduledSonarrMissingDue(
						upgrade ? context.lastUpgradeHunt : context.lastMissingHunt,
						upgrade ? policy.upgradeIntervalMins : policy.missingIntervalMins,
					))
			)
				return result("This hunt is no longer due.", "skipped");
			const radarr = scope.provider === "RADARR";
			if ((upgrade && policy.upgradeSearchAll) || !validHuntPolicy(policy, radarr))
				return result("Check the monitored filters and disable all-item upgrades.", "skipped");
			const filters = parseFilters(policy, radarr ? "radarr" : "sonarr", app.log);
			const destination = await requireRestoreRuntimeDestination(restoreRuntime);
			const binding = {
				ownerId: instance.userId,
				instanceId: instance.id,
				connectionWitness: witnesses.connectionWitness,
				scope,
			};
			const current = await prepareSonarrMissingAllowance(prisma, {
				...binding,
				destination,
				encryptor: app.encryptor,
			});
			if (current.kind === "held")
				return { ...result(current.reason, "skipped"), nextEligibleAt: current.nextEligibleAt };
			if (current.protocolVersion !== 4)
				return result("Hunting requires current local authority.", "skipped");
			const base = {
				...binding,
				origin,
				controlId: current.controlId,
				protocolVersion: current.protocolVersion,
				incarnation: current.incarnation,
				authorityEpoch: current.authorityEpoch,
				policyWitness: witnesses.policyWitness,
				operationDeadline,
			};
			const allowance = await renewSonarrMissingBudget(prisma, base);
			const availability = readSeasonAllowance(
				allowance,
				witnesses.hourlyApiCap,
				allowance.observedAtMs,
				scope,
			);
			if (availability.reason)
				return {
					...result(availability.reason, "skipped"),
					nextEligibleAt: availability.nextEligibleAt,
				};
			const { budgetResetAtMs } = allowance;
			const entryDeadline = Math.min(
				operationDeadline,
				allowance.observedAtMonotonic + Number(budgetResetAtMs - allowance.observedAtMs),
			);
			const authority = { ...base, budgetResetAtMs, entryDeadline, startedAt };
			const rawRequest: FastifyInstance["arrClientFactory"]["rawRequest"] = (
				saved,
				path,
				options,
			) => {
				if (options?.method === "POST") attempt = true;
				calls++;
				return app.arrClientFactory.rawRequest(saved, path, options);
			};
			const read: Read = async (path, remaining) => {
				const deadline = Math.min(entryDeadline, performance.now() + remaining);
				const allowed = await reserveSonarrMissingRead(
					prisma,
					{ ...authority, operationDeadline: deadline },
					budgetResetAtMs,
				);
				await assertRestoreRuntimeOperation(restoreRuntime);
				const timeout = Math.floor(deadline - performance.now());
				if (timeout < 1 || !canEnterSonarrMissingTransport(authority, budgetResetAtMs))
					throw new Error("Hunting read deadline");
				return rawRequest(allowed.instance, path, { method: "GET", redirect: "error", timeout });
			};
			const previous = await prisma.huntModeCursor.findUnique({
				where: { instanceId_provider_mode_scope_scopeId: modeCursorKey(instance.id, scope) },
			});
			const reusable =
				previous &&
				previous.ownerId === instance.userId &&
				previous.incarnation === authority.incarnation &&
				previous.authorityEpoch === authority.authorityEpoch &&
				previous.connectionWitness === authority.connectionWitness &&
				previous.policyWitness === authority.policyWitness &&
				previous.afterId > 0 &&
				previous.throughId >= 0 &&
				previous.throughId < pageSize;
			const page = reusable ? previous.afterId : 1;
			const offset = reusable ? previous.throughId : 0;
			const advance = async (count: number, total: number) => {
				const more = offset + 1 < count;
				await assertRestoreRuntimeOperation(restoreRuntime);
				await advanceModeCursor(
					prisma,
					authority,
					previous,
					more ? page : page * pageSize < total ? page + 1 : 1,
					more ? offset + 1 : 0,
				);
			};
			const selection = await nominate(scope, read, entryDeadline, filters, page, offset, advance);
			if (!selection)
				return result("No eligible target could be verified on the current Wanted page.");
			if (
				await heldByHistory(
					app,
					authority,
					selection.target,
					witnesses.researchAfterDays,
					policy.id,
				)
			)
				return result("Hunting withheld this target because of a previous claim or search.");
			const reservation = await reserveSonarrMissingOffer(prisma, {
				...authority,
				target: selection.target,
			});
			const marker = await markSonarrMissingOffer(prisma, reservation, restoreRuntime);
			const outcome = await offerMarkedSonarrMissingEpisode(
				prisma,
				marker,
				{ rawRequest },
				restoreRuntime,
				"existing",
				selection.revalidate,
			);
			if (outcome.kind === "unknown") return uncertain();
			if (outcome.kind === "acknowledged")
				return result(
					(radarr ? "Radarr" : "Sonarr") +
						" acknowledged the " +
						(radarr ? "movie" : "episode") +
						" search. Completion, grabs and imports are unconfirmed.",
				);
			if (outcome.kind === "held") return result("The Hunting claim remains held.");
			if ("queueEvidence" in outcome && outcome.queueEvidence)
				return result("The queue is busy, overlapping or unverifiable. No search was offered.");
			return result("The target or its authority could not be reverified. No search was offered.");
		});
	} catch (error) {
		if (attempt) return uncertain();
		if (error instanceof SonarrMissingOfferBudgetExhausted)
			return result("The shared allowance cannot cover the remaining checks.");
		return result("Hunting could not verify the current target or its authority.", "error");
	}
}
