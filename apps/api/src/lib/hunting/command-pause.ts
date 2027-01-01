const SEARCH_PAUSE =
	"Hunting searches are paused in this release. Use your provider directly to start a search.";

export function getHuntingSearchPauseReason(
	service?: string,
	mode?: "missing" | "upgrade",
): string | null {
	if (
		(service === undefined && mode === undefined) ||
		((service === "SONARR" || service === "RADARR") && (mode === "missing" || mode === "upgrade"))
	) {
		return null;
	}
	return SEARCH_PAUSE;
}
