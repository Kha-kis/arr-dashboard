import { jellyfinUserRatingParamsSchema, jellyfinWatchedByParamsSchema } from "@arr/shared";
import type { JellyfinDryRunObservation } from "../jellyfin/jellyfin-evidence-repository.js";
import type { LibraryCleanupRule } from "../prisma.js";
import { safeJsonParse } from "../utils/json.js";
import { passesCleanupRuleFilters } from "./rule-evaluators.js";
import type { CacheItemForEval } from "./types.js";

// These are positive observations, never eligibility, negative evidence or
// linked account identities. Do not return a row, ID or rule result to the
// selector. A protected item can still contribute to either count.
export function jellyfinDryRunSummary(rules: readonly LibraryCleanupRule[]) {
	const viewers: Array<{ rule: LibraryCleanupRule; names: string[] }> = [],
		favorites: LibraryCleanupRule[] = [];
	for (const rule of rules) {
		if (
			!rule.enabled ||
			rule.operator !== null ||
			rule.conditions !== null ||
			rule.targetScope !== "series"
		)
			continue;
		if (rule.ruleType === "jellyfin_watched_by") {
			const params = jellyfinWatchedByParamsSchema.safeParse(safeJsonParse(rule.parameters));
			if (params.success && params.data.operator === "includes_any")
				viewers.push({ rule, names: params.data.userNames.map((name) => name.toLowerCase()) });
		} else if (rule.ruleType === "jellyfin_user_rating") {
			const params = jellyfinUserRatingParamsSchema.safeParse(safeJsonParse(rule.parameters));
			if (
				params.success &&
				params.data.operator === "greater_than" &&
				params.data.rating !== undefined &&
				params.data.rating < 10
			)
				favorites.push(rule);
		}
	}
	if (!viewers.length && !favorites.length) return;
	let viewerCount = 0,
		favoriteCount = 0;
	return {
		observe(
			item: CacheItemForEval,
			service: string,
			facts: ReadonlyMap<string, JellyfinDryRunObservation>,
		) {
			if (
				!(
					(item.itemType === "movie" && service === "RADARR") ||
					(item.itemType === "series" && service === "SONARR")
				)
			)
				return;
			const data = safeJsonParse(item.data) as { remoteIds?: { tmdbId?: unknown } } | null;
			const id = data?.remoteIds?.tmdbId;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
			const fact = facts.get(`${item.itemType}:${id}`);
			if (!fact) return;
			if (fact.favorite && favorites.some((rule) => passesCleanupRuleFilters(item, rule, service)))
				favoriteCount++;
			if (
				viewers.some(
					({ rule, names }) =>
						names.some((name) => fact.observedViewerNames.has(name)) &&
						passesCleanupRuleFilters(item, rule, service),
				)
			)
				viewerCount++;
		},
		message() {
			const matches = [];
			if (viewerCount) matches.push(`${viewerCount} with a matching viewer`);
			if (favoriteCount) matches.push(`${favoriteCount} with a confirmed favorite`);
			if (matches.length)
				return `Jellyfin dry-run evidence for library entries includes ${matches.join(" and ")}. Watch data is incomplete. These observations alone cannot select items for cleanup.`;
		},
	};
}
