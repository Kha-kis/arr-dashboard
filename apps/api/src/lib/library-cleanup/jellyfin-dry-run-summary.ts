import {
	jellyfinOnDeckParamsSchema,
	jellyfinUserRatingParamsSchema,
	jellyfinWatchedByParamsSchema,
} from "@arr/shared";
import { createArrServiceFingerprint } from "../arr/service-fingerprint.js";
import type { JellyfinDryRunObservation } from "../jellyfin/jellyfin-evidence-repository.js";
import type { LibraryCleanupRule, ServiceInstance } from "../prisma.js";
import { safeJsonParse } from "../utils/json.js";
import { passesCleanupRuleFilters } from "./rule-evaluators.js";
import type { CacheItemForEval } from "./types.js";

// These are positive observations, never eligibility, negative evidence or
// linked account identities. Do not return a row, ID or rule result to the
// selector. A protected item can still contribute to either count.
export function jellyfinDryRunSummary(
	rules: readonly LibraryCleanupRule[],
	instances: readonly ServiceInstance[],
) {
	const viewers: Array<{ rule: LibraryCleanupRule; names: string[] }> = [],
		favorites: LibraryCleanupRule[] = [],
		deck: LibraryCleanupRule[] = [];
	for (const rule of rules) {
		if (
			!rule.enabled ||
			rule.operator !== null ||
			rule.conditions !== null ||
			rule.targetScope !== "series"
		)
			continue;
		if (rule.ruleType === "jellyfin_on_deck") {
			const params = jellyfinOnDeckParamsSchema.safeParse(safeJsonParse(rule.parameters));
			if (params.success && params.data.isDeck) deck.push(rule);
		} else if (rule.ruleType === "jellyfin_watched_by") {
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
	if (!viewers.length && !favorites.length && !deck.length) return;
	const sources = new Map<string, string>();
	for (const instance of instances) {
		if (!instance.enabled || (instance.service !== "RADARR" && instance.service !== "SONARR"))
			continue;
		try {
			sources.set(instance.id, createArrServiceFingerprint(instance));
		} catch {
			// A malformed or missing origin cannot corroborate a cached title.
		}
	}
	const seen = new Set<string>();
	const deckByTitle = new Set<string>();
	const favoritesByTitle = new Set<string>();
	const viewersByTitle = new Set<string>();
	return {
		observe(
			item: CacheItemForEval,
			service: string,
			facts: {
				onDeck: ReadonlyMap<string, boolean>;
				observations?: ReadonlyMap<string, JellyfinDryRunObservation>;
			},
		) {
			if (
				!(
					(item.itemType === "movie" && service === "RADARR") ||
					(item.itemType === "series" && service === "SONARR")
				)
			)
				return;
			const data = safeJsonParse(item.data) as {
				id?: unknown;
				instanceId?: unknown;
				service?: unknown;
				type?: unknown;
				_arrDashboardSource?: { serviceFingerprint?: unknown };
				remoteIds?: { tmdbId?: unknown };
			} | null;
			const id = data?.remoteIds?.tmdbId;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return;
			const key = `${item.itemType}:${id}`;
			const fact = facts.observations?.get(key);
			const onDeck = deck.length > 0 && facts.onDeck.get(key) === true;
			if (!fact && !onDeck) return;
			// Count collisions before checking a source or filtering the rule.
			// A repointed or excluded ARR copy still makes attribution ambiguous.
			if (seen.has(key)) {
				deckByTitle.delete(key);
				favoritesByTitle.delete(key);
				viewersByTitle.delete(key);
				return;
			}
			seen.add(key);
			const fingerprint = sources.get(item.instanceId);
			if (
				!fingerprint ||
				data?.id !== item.arrItemId ||
				data.instanceId !== item.instanceId ||
				data.type !== item.itemType ||
				data.service !== service.toLowerCase() ||
				data._arrDashboardSource?.serviceFingerprint !== fingerprint
			)
				return;
			if (onDeck && deck.some((rule) => passesCleanupRuleFilters(item, rule, service)))
				deckByTitle.add(key);
			if (!fact) return;
			if (fact.favorite && favorites.some((rule) => passesCleanupRuleFilters(item, rule, service)))
				favoritesByTitle.add(key);
			if (
				viewers.some(
					({ rule, names }) =>
						names.some((name) => fact.observedViewerNames.has(name)) &&
						passesCleanupRuleFilters(item, rule, service),
				)
			)
				viewersByTitle.add(key);
		},
		message() {
			const viewerCount = viewersByTitle.size,
				favoriteCount = favoritesByTitle.size;
			const matches = [];
			if (deckByTitle.size) matches.push(`${deckByTitle.size} on Continue Watching`);
			if (viewerCount) matches.push(`${viewerCount} with a matching viewer`);
			if (favoriteCount) matches.push(`${favoriteCount} with a confirmed favorite`);
			if (matches.length)
				return `Jellyfin dry-run evidence for library entries includes ${matches.join(" and ")}. Watch data is incomplete. These observations alone cannot select items for cleanup.`;
		},
	};
}
