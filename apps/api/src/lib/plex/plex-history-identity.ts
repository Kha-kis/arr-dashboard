import { createHash } from "node:crypto";
import type {
	PlexAccount,
	PlexClient,
	PlexHistoryItem,
	PlexTargetMetadata,
} from "./plex-client.js";
import type { PlexGenerationMetadataV6 } from "./plex-generation-metadata.js";

// This unit is present only on a settled observation by the reconciled reader.
// Older V6 receipts remain readable but cannot opt into new Auto-Tag effects.
export const CURRENT_VIEWERS_UNIT = "plex:current-viewers:v1";
export function playbackCoverage(metadata: PlexGenerationMetadataV6) {
	const units = metadata.coverageReceipt.domains.find(
		(d) => d.domain === "watch-attribution",
	)?.units;
	if (
		units?.length !== 2 ||
		units[0]?.scopeKey !== "plex:watch-attribution" ||
		units[1]?.scopeKey !== CURRENT_VIEWERS_UNIT
	)
		return;
	for (const unit of units) {
		if (
			unit.fatalCount !== 0 ||
			unit.expectedRawCount !== unit.rawObserved ||
			unit.pagesAttempted !== 1 ||
			unit.pagesCompleted !== 1 ||
			unit.canonicalEntities !== unit.sourceBindings ||
			unit.acceptedSkips.some((skip) => skip.reason !== "missing-supported-mapping") ||
			unit.sourceBindings + unit.acceptedSkips.reduce((n, s) => n + s.count, 0) !== unit.rawObserved
		)
			return;
	}
	return units[1];
}

export function validPlayTime(seconds: number) {
	return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8_640_000_000_000;
}

// Viewer rules compare names case-insensitively. Do not choose an account
// by response order, or merge different users who have indistinguishable names.
export function indexPlexAccounts(accounts: readonly PlexAccount[]) {
	const ids = new Set<number>();
	const ambiguous = new Set<number>();
	const names = new Map<string, number>();
	for (const { id, name } of accounts) {
		const key = name.trim().toLowerCase();
		if (!Number.isSafeInteger(id) || id <= 0 || !key || name !== name.trim() || ids.has(id))
			ambiguous.add(id);
		ids.add(id);
		const previous = names.get(key);
		if (previous !== undefined) {
			ambiguous.add(previous);
			ambiguous.add(id);
		}
		names.set(key, id);
	}
	return new Map(accounts.filter((a) => !ambiguous.has(a.id)).map((a) => [a.id, a.name]));
}

function externalIdentifiers(item: PlexTargetMetadata) {
	return JSON.stringify(item.Guid.map((guid) => guid.id).sort());
}

function eventBinding(item: PlexHistoryItem) {
	return [
		item.historyKey,
		item.ratingKey,
		item.ratingKeyFallback === true,
		item.ratingKeyConflict === true,
		item.parentRatingKey ?? null,
		item.grandparentRatingKey ?? null,
		item.grandparentKeyFallback === true,
		item.grandparentKeyDerived === true,
		item.grandparentKeyHint ?? null,
		item.grandparentKeyConflict === true,
		item.type,
		item.viewedAt,
		item.accountID,
		item.librarySectionID ?? null,
	];
}

/** Ephemeral comparison only. Never log or persist event or account IDs.
 * Equal per-title totals do not prove that the same events support them. */
export function historyBindingsDigest(
	history: readonly PlexHistoryItem[],
	parents?: ReadonlyMap<string, PlexTargetMetadata | null>,
	accounts?: ReadonlyMap<number, string>,
) {
	const sorted = history
		.map((entry) => {
			const proof = entry.type === "episode" ? parents?.get(entry.ratingKey) : undefined;
			const binding = eventBinding(entry);
			if (accounts) binding.push(accounts.get(entry.accountID) ?? null);
			if (proof)
				binding.push(
					proof.guid,
					externalIdentifiers(proof),
					proof.parentRatingKey,
					proof.grandparentRatingKey,
					proof.librarySectionID,
				);
			else if (proof === null) binding.push(null);
			return JSON.stringify(binding);
		})
		.sort();
	const digest = createHash("sha256");
	for (const row of sorted) digest.update(row).update("\n");
	return digest.digest("hex");
}

export function isPlexMediaKey(key: string) {
	return /^[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key));
}

// Do this before crediting any row. A later observation can contradict an
// earlier one, including a parent recovered from a separate metadata read.
export function conflictingEpisodeBindings(
	history: readonly PlexHistoryItem[],
	titleKeys: ReadonlySet<string>,
	parents?: ReadonlyMap<string, PlexTargetMetadata | null>,
) {
	const bindings = new Map<
		string,
		{ role: string; parent?: string; show?: string; section?: string }
	>();
	const conflicts = new Set<string>();
	function record(
		key: string | undefined,
		role: string,
		parent?: string,
		show?: string,
		section?: string,
	) {
		if (!key?.trim()) return;
		if (role !== "title" && titleKeys.has(key)) conflicts.add(key);
		const previous = bindings.get(key);
		if (!previous) {
			bindings.set(key, { role, parent, show, section });
			return;
		}
		if (
			role !== previous.role ||
			(parent && previous.parent && previous.parent !== parent) ||
			(show && previous.show && previous.show !== show) ||
			(section && previous.section && previous.section !== section)
		)
			conflicts.add(key);
		if (parent) previous.parent = parent;
		if (show) previous.show = show;
		if (section) previous.section = section;
	}
	const observe = (
		item: Pick<
			PlexHistoryItem,
			"ratingKey" | "parentRatingKey" | "grandparentRatingKey" | "librarySectionID"
		>,
	) => {
		record(
			item.ratingKey,
			"episode",
			item.parentRatingKey,
			item.grandparentRatingKey,
			item.librarySectionID,
		);
		record(
			item.parentRatingKey,
			"season",
			undefined,
			item.grandparentRatingKey,
			item.librarySectionID,
		);
		record(item.grandparentRatingKey, "title", undefined, undefined, item.librarySectionID);
	};
	for (const item of history) {
		if (item.type === "episode") {
			observe(item);
			if (item.grandparentKeyHint)
				observe({ ...item, grandparentRatingKey: item.grandparentKeyHint });
		} else if (item.type === "movie")
			record(item.ratingKey, "title", undefined, undefined, item.librarySectionID);
	}
	if (parents)
		for (const [key, meta] of parents) {
			if (meta) observe(meta);
			else conflicts.add(key);
		}
	// The season or show may be present only in metadata or another
	// event. Propagate contradictions through the joined ancestry before
	// crediting a play, without inferring any new positive bindings.
	for (const [key, binding] of bindings) {
		if (binding.role === "episode" && !conflicts.has(key) && binding.parent) {
			record(binding.parent, "season", undefined, binding.show, binding.section);
		}
	}
	for (const [key, binding] of bindings) {
		if (binding.role === "season" && binding.show && conflicts.has(binding.show))
			conflicts.add(key);
	}
	for (const [key, binding] of bindings) {
		if (
			binding.role === "episode" &&
			((binding.show && conflicts.has(binding.show)) ||
				(binding.parent && conflicts.has(binding.parent)))
		)
			conflicts.add(key);
	}
	return (item: PlexHistoryItem) =>
		conflicts.has(item.ratingKey) ||
		!!(item.parentRatingKey && conflicts.has(item.parentRatingKey)) ||
		!!(item.grandparentRatingKey && conflicts.has(item.grandparentRatingKey)) ||
		!!(item.grandparentKeyHint && conflicts.has(item.grandparentKeyHint));
}

/** A history event ID is never a media ID. Look up only a direct episode ID
 * in a supported section, with an independent account and event identity. */
function canVerify(entry: PlexHistoryItem) {
	return (
		entry.type === "episode" &&
		!entry.ratingKeyConflict &&
		!entry.grandparentKeyConflict &&
		(!entry.grandparentRatingKey?.trim() || entry.grandparentKeyFallback === true) &&
		!!entry.historyKey?.trim() &&
		!!entry.librarySectionID &&
		validPlayTime(entry.viewedAt) &&
		isPlexMediaKey(entry.ratingKey)
	);
}

function agrees(left: PlexTargetMetadata, right: PlexTargetMetadata | undefined) {
	return (
		left.type === "episode" &&
		right?.type === "episode" &&
		!!left.guid &&
		left.guid === right.guid &&
		externalIdentifiers(left) === externalIdentifiers(right) &&
		left.librarySectionID === right.librarySectionID &&
		isPlexMediaKey(left.parentRatingKey ?? "") &&
		left.parentRatingKey === right.parentRatingKey &&
		isPlexMediaKey(left.grandparentRatingKey ?? "") &&
		left.grandparentRatingKey === right.grandparentRatingKey &&
		left.grandparentRatingKey !== left.parentRatingKey &&
		left.ratingKey !== left.grandparentRatingKey &&
		left.ratingKey !== left.parentRatingKey
	);
}

/**
 * Bound optional enrichment within the canonical collection deadline. Read
 * each distinct episode twice, never once per play. An omitted or unreachable
 * item does not prove deletion. A conflicting observation bars path fallback.
 */
export async function verifyHistoryEpisodeParents(
	client: Pick<PlexClient, "getTargetMetadataBatch">,
	history: readonly PlexHistoryItem[],
	showSections: ReadonlySet<string>,
	accounts: ReadonlyMap<number, string>,
	titleKeys: ReadonlySet<string>,
	signal?: AbortSignal,
) {
	const parents = new Map<string, PlexTargetMetadata | null>();
	const candidates = new Set<string>();
	for (const entry of history) {
		if (
			canVerify(entry) &&
			entry.librarySectionID &&
			showSections.has(entry.librarySectionID) &&
			accounts.get(entry.accountID) &&
			!titleKeys.has(entry.ratingKey)
		)
			candidates.add(entry.ratingKey);
	}
	if (!candidates.size || typeof client.getTargetMetadataBatch !== "function") return parents;
	const keys = [...candidates];
	const budget = AbortSignal.timeout(30_000);
	const deadline = signal ? AbortSignal.any([budget, signal]) : budget;
	for (let offset = 0; offset < keys.length; offset += 100) {
		signal?.throwIfAborted();
		if (budget.aborted) break;
		const batch = keys.slice(offset, offset + 100);
		try {
			const first = await client.getTargetMetadataBatch(batch, deadline);
			if (!first.length) continue;
			for (const item of first) parents.set(item.ratingKey, null);
			deadline.throwIfAborted();
			const second = await client.getTargetMetadataBatch(
				first.map((item) => item.ratingKey),
				deadline,
			);
			deadline.throwIfAborted();
			const byId = new Map(second.map((item) => [item.ratingKey, item]));
			for (const item of first) {
				if (agrees(item, byId.get(item.ratingKey))) parents.set(item.ratingKey, item);
			}
		} catch {
			signal?.throwIfAborted();
			break;
		}
	}
	return parents;
}

/** undefined means unconfirmed, null means contradictory. Never share one
 * play's corroboration with a different account, section or season. */
export function verifiedHistoryParent(
	entry: PlexHistoryItem,
	parents: ReadonlyMap<string, PlexTargetMetadata | null>,
) {
	if (!canVerify(entry)) return undefined;
	const parent = parents.get(entry.ratingKey);
	if (!parent) return parent;
	if (
		entry.librarySectionID !== parent.librarySectionID ||
		(entry.grandparentKeyHint && entry.grandparentKeyHint !== parent.grandparentRatingKey) ||
		(entry.parentRatingKey?.trim() && entry.parentRatingKey !== parent.parentRatingKey) ||
		(entry.grandparentRatingKey?.trim() &&
			entry.grandparentRatingKey !== parent.grandparentRatingKey)
	)
		return null;
	return parent.grandparentRatingKey;
}
