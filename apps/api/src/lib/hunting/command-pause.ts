/**
 * Temporary release policy. Keep the pause outside settings and backups so
 * startup, configuration changes and older restores cannot re-enable searches.
 */
export function getHuntingSearchPauseReason(): string | null {
	return "Hunting searches are paused in this release. Use your provider directly to start a search.";
}
