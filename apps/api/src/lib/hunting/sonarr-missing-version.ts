// Keep Wanted discovery and authoritative season inventory on the same version boundary.
export const STOCK_SONARR_V5_VERSION = "5.0.0.3041";
export const SUPPORTED_SONARR_MISSING_VERSIONS = [STOCK_SONARR_V5_VERSION, "5.0.0.3119"] as const;

export type SupportedSonarrMissingVersion = (typeof SUPPORTED_SONARR_MISSING_VERSIONS)[number];

export function isSupportedSonarrMissingVersion(
	version: string,
): version is SupportedSonarrMissingVersion {
	return SUPPORTED_SONARR_MISSING_VERSIONS.some((supported) => version === supported);
}
