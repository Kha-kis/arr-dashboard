// Cutoff diagnostics have a separate, narrower contract.
export const STOCK_SONARR_V5_VERSION = "5.0.0.3041";

export type SupportedSonarrMissingVersion = `4.0.${number}.${number}` | `5.0.0.${number}`;

export function sonarrMissingApi(version: SupportedSonarrMissingVersion) {
	return version.startsWith("4.") ? "v3" : "v5";
}

// Admit known API families to discovery only. The repeated Wanted reads,
// repeated season inventory and complete queue proof still gate every offer.
export function isSupportedSonarrMissingVersion(
	version: string,
): version is SupportedSonarrMissingVersion {
	const stable = /^4\.0\.(0|[1-9]\d{0,9})\.([1-9]\d{0,9})$/.exec(version);
	if (stable) return Number(stable[1]) <= 2_147_483_647 && Number(stable[2]) <= 2_147_483_647;
	const match = /^5\.0\.0\.([1-9]\d{3,9})$/.exec(version);
	if (!match) return false;
	const build = Number(match[1]);
	return build >= 3041 && build <= 2_147_483_647;
}
