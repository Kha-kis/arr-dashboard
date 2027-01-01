import type { PlexCacheCoverage, PlexCoverageLevel, ProviderObservationDomain } from "@arr/shared";
import type { PlexGenerationMetadataV6 } from "./plex-generation-metadata.js";
import { playbackCoverage } from "./plex-history-identity.js";
import type { loadUserGenerationObservations } from "./plex-persisted-observation-repository.js";

type Observation = Awaited<ReturnType<typeof loadUserGenerationObservations>>[number];
type Status = Extract<Observation, { available: true }>["generationStatus"] & { cacheType: string };

function mappingCounts(metadata: PlexGenerationMetadataV6) {
	const inventory = metadata.coverageReceipt.domains.find(
		(d) => d.domain === "library-inventory",
	)?.units;
	const mapping = metadata.coverageReceipt.domains.find((d) => d.domain === "mapping")?.units;
	if (
		inventory?.length !== metadata.sections.length ||
		mapping?.length !== metadata.sections.length
	)
		return;
	const items = new Map(inventory.map((u) => [u.scopeKey, u.sourceBindings]));
	const matches = new Map(mapping.map((u) => [u.scopeKey, u]));
	if (
		items.size !== inventory.length ||
		matches.size !== mapping.length ||
		new Set(metadata.sections.map((s) => s.key)).size !== metadata.sections.length
	)
		return;
	let libraryItems = 0;
	let mappedItems = 0;
	for (const { key } of metadata.sections) {
		const unit = matches.get(`section:${key}:mapping`);
		if (
			!unit ||
			items.get(`section:${key}:inventory`) !== unit.rawObserved ||
			unit.sourceBindings > unit.rawObserved
		)
			return;
		libraryItems += unit.rawObserved;
		mappedItems += unit.sourceBindings;
	}
	if (Number.isSafeInteger(libraryItems) && Number.isSafeInteger(mappedItems))
		return { libraryItems, mappedItems };
}

/** The collector records exactly one reason per unresolved history row. A
 * corroborated blank-key fallback also records a key gap but adds a binding. */
function historyKeyGaps(metadata: PlexGenerationMetadataV6) {
	const counts = new Map(metadata.partialReasons.map((r) => [r.code, r.count]));
	const gaps = counts.get("historyItemsWithoutUsableMediaKey");
	const units = metadata.coverageReceipt.domains.find(
		(d) => d.domain === "watch-attribution",
	)?.units;
	if (
		!gaps ||
		!units ||
		(units.length !== 1 && !playbackCoverage(metadata)) ||
		units[0]?.scopeKey !== "plex:watch-attribution"
	)
		return;
	const { rawObserved, sourceBindings } = units[0];
	const unresolved =
		rawObserved -
		sourceBindings -
		(counts.get("currentHistoryItemsWithoutMappedMetadata") ?? 0) -
		(counts.get("historyItemsWithUnknownAccounts") ?? 0);
	const recovered = gaps - unresolved;
	if (
		!Number.isSafeInteger(recovered) ||
		!Number.isSafeInteger(unresolved) ||
		recovered < 0 ||
		recovered > sourceBindings ||
		unresolved < 0
	)
		return;
	return { recovered, unresolved };
}

/** Present already verified observations only. Health and Pulse read their
 * status rows separately, so a changed publication or attempt must not inherit
 * the other read's coverage. This projection grants no mutation authority. */
export function projectPlexCacheCoverage(
	status: Status,
	entry: Observation,
): PlexCacheCoverage | undefined {
	if (
		status.cacheType !== "plex" ||
		!entry.available ||
		entry.metadata?.version !== 6 ||
		entry.evidence.availability !== "current"
	)
		return;
	const prior = entry.generationStatus;
	const { availability, domains } = entry.providerStatus;
	if (
		(availability !== "current" && availability !== "partial") ||
		!domains ||
		status.instanceId !== prior.instanceId ||
		!status.generationId ||
		status.generationId !== prior.generationId ||
		status.connectionGeneration !== prior.connectionGeneration ||
		status.identityGeneration !== prior.identityGeneration ||
		status.generationMetadata !== prior.generationMetadata ||
		status.itemCount !== prior.itemCount ||
		status.lastRefreshedAt.getTime() !== prior.lastRefreshedAt.getTime() ||
		status.lastResult !== "success" ||
		status.lastResult !== prior.lastResult ||
		status.lastErrorMessage !== prior.lastErrorMessage ||
		status.lastAttemptAt?.getTime() !== prior.lastAttemptAt?.getTime() ||
		status.lastAttemptResult !== prior.lastAttemptResult ||
		status.lastAttemptErrorMessage !== prior.lastAttemptErrorMessage
	)
		return;
	function level(domain: ProviderObservationDomain): PlexCoverageLevel {
		const fact = domains?.find((d) => d.domain === domain);
		if (fact?.availability !== "current") return "unknown";
		if (fact.evidence === "complete" && fact.valueSemantics === "exact") return "complete";
		return fact.evidence === "positive-only" && fact.valueSemantics === "lower-bound"
			? "positive-only"
			: "unknown";
	}
	const libraryInventory = level("library-inventory");
	const mapping = level("mapping");
	const watchAttribution = level("watch-attribution");
	const playback = playbackCoverage(entry.metadata);
	const gaps =
		(watchAttribution === "positive-only" || !!playback) && historyKeyGaps(entry.metadata);
	const unexplained = playback && playback.rawObserved - playback.sourceBindings;
	return {
		libraryInventory,
		mapping,
		watchCount: level("watch-count"),
		watchAttribution,
		onDeck: level("on-deck"),
		...(libraryInventory === "complete" && mapping !== "unknown"
			? mappingCounts(entry.metadata)
			: undefined),
		...(gaps ? { historyKeyGaps: gaps } : undefined),
		...(unexplained ? { itemsWithUnexplainedPlayback: unexplained } : undefined),
	};
}

export function describePlexCacheCoverage(coverage: PlexCacheCoverage) {
	const parts = [
		coverage.libraryInventory === "complete"
			? "Library inventory complete."
			: "Library inventory incomplete.",
	];
	if (coverage.mappedItems !== undefined && coverage.libraryItems !== undefined)
		parts.push(`Mapped ${coverage.mappedItems} of ${coverage.libraryItems} library items.`);
	else if (coverage.mapping !== "complete") parts.push("Some library items could not be mapped.");
	parts.push(
		coverage.watchCount === "complete"
			? "Play counts complete for mapped items."
			: "Exact play counts unavailable for some items.",
	);
	if (coverage.watchAttribution !== "complete") parts.push("Viewer history incomplete.");
	if (coverage.itemsWithUnexplainedPlayback)
		parts.push(
			`History does not explain all plays on ${coverage.itemsWithUnexplainedPlayback} items.`,
		);
	if (coverage.historyKeyGaps) {
		const { recovered, unresolved } = coverage.historyKeyGaps;
		parts.push(`History rows with key gaps: ${recovered} recovered, ${unresolved} unresolved.`);
	}
	if (coverage.onDeck !== "complete") parts.push("On Deck coverage incomplete.");
	return parts.join(" ");
}
