const SEARCH_PAUSE =
	"Hunting searches are paused in this release. Use your provider directly to start a search.";

export function getHuntingSearchPauseReason(
	service?: string,
	mode?: "missing" | "upgrade",
): string | null {
	if (
		(service === undefined && mode === undefined) ||
		(service === "SONARR" && mode === "missing")
	) {
		return null;
	}
	return SEARCH_PAUSE;
}
