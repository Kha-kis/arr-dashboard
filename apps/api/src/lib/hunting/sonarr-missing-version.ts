// Cutoff diagnostics have a separate, narrower contract.
export const STOCK_SONARR_V5_VERSION = "5.0.0.3041";

export type SupportedSonarrMissingVersion = `5.0.0.${number}`;

// Admit only the current API family to discovery. The scoped Wanted reads,
// repeated season inventory and complete queue proof still gate every offer.
export function isSupportedSonarrMissingVersion(
	version: string,
): version is SupportedSonarrMissingVersion {
	const match = /^5\.0\.0\.([1-9]\d{3,9})$/.exec(version);
	if (!match) return false;
	const build = Number(match[1]);
	return build >= 3041 && build <= 2_147_483_647;
}
