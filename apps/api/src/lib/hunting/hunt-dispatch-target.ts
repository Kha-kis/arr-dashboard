import type { Prisma } from "../prisma.js";
import { MAX_RESEARCH_AFTER_DAYS } from "./constants.js";

type SonarrTarget =
	| Readonly<{ kind: "series"; seriesId: number }>
	| Readonly<{ kind: "season"; seriesId: number; seasonNumber: number }>
	| Readonly<{ kind: "episode"; seriesId: number; seasonNumber: number; episodeId: number }>;

type NormalizedTarget = Readonly<{
	target: "SERIES" | "SEASON" | "EPISODE";
	seriesId: number;
	seasonNumber: number;
	episodeId: number;
}>;

function numberInProviderRange(value: number, minimum: number): number {
	if (!Number.isInteger(value) || value < minimum || value > 2147483647) {
		throw new Error("Invalid Sonarr Hunting target");
	}
	return value;
}

export function normalizeHuntSonarrTarget(input: SonarrTarget): NormalizedTarget {
	const seriesId = numberInProviderRange(input.seriesId, 1);
	if (input.kind === "series")
		return { target: "SERIES", seriesId, seasonNumber: -1, episodeId: -1 };

	const seasonNumber = numberInProviderRange(input.seasonNumber, 0);
	if (input.kind === "season") return { target: "SEASON", seriesId, seasonNumber, episodeId: -1 };

	return {
		target: "EPISODE",
		seriesId,
		seasonNumber,
		episodeId: numberInProviderRange(input.episodeId, 1),
	};
}

/**
 * Candidate overlap query for the owner-serialized ledger. Local connection
 * aliases, owner IDs and epochs cannot split this conservative Sonarr domain.
 */
export function huntSonarrOverlap(input: NormalizedTarget): Prisma.HuntDispatchClaimWhereInput {
	const { target, seriesId, seasonNumber, episodeId } = input;
	if (target === "SERIES") return { provider: "SONARR", seriesId };
	if (target === "SEASON") {
		return {
			provider: "SONARR",
			seriesId,
			OR: [{ target: "SERIES" }, { target: { in: ["SEASON", "EPISODE"] }, seasonNumber }],
		};
	}

	return {
		provider: "SONARR",
		OR: [
			{ target: "SERIES", seriesId },
			{ target: "SEASON", seriesId, seasonNumber },
			// An already offered episode remains the same target if regrouped.
			{ target: "EPISODE", episodeId },
		],
	};
}

/** Unknown and incomplete receipts always block. Zero days prevents re-search entirely. */
export function huntSonarrBlockingClaims(
	input: NormalizedTarget,
	nowMs: bigint,
	researchAfterDays: number,
	seasonMembers?: readonly number[],
): Prisma.HuntDispatchClaimWhereInput {
	if (
		nowMs < 0n ||
		!Number.isInteger(researchAfterDays) ||
		researchAfterDays < 0 ||
		researchAfterDays > MAX_RESEARCH_AFTER_DAYS
	) {
		throw new Error("Invalid Hunting claim cooldown");
	}

	const unresolved = {
		phase: { in: ["PREPARED", "DISPATCH_MARKED"] },
	} satisfies Prisma.HuntDispatchClaimWhereInput;
	const acknowledged: Prisma.HuntDispatchClaimWhereInput = { phase: "ACKNOWLEDGED" };
	if (researchAfterDays > 0) {
		const cutoff = nowMs - BigInt(researchAfterDays) * 86400000n;
		acknowledged.OR = [
			{ providerCommandId: null },
			{ providerCommandId: { lte: 0 } },
			{ acknowledgedAtMs: null },
			{ acknowledgedAtMs: { lte: 0n } },
			{ acknowledgedAtMs: { gte: cutoff } },
		];
	}
	const scope = huntSonarrOverlap(input);
	const overlap: Prisma.HuntDispatchClaimWhereInput =
		input.target === "SEASON" && seasonMembers
			? {
					OR: [
						scope,
						{ provider: "SONARR", target: "EPISODE", episodeId: { in: [...seasonMembers] } },
					],
				}
			: scope;
	const scoped = { AND: [overlap, { OR: [unresolved, acknowledged] }] };
	if (input.target !== "SEASON") return scoped;
	// Sonarr may replace episode rows as metadata moves between seasons. An
	// unsettled earlier command leaves no durable membership proof for siblings.
	return {
		OR: [{ provider: "SONARR", seriesId: input.seriesId, ...unresolved }, scoped],
	};
}
