import { z } from "zod";
import { whitelistPatternSchema } from "./queue-cleaner";

/**
 * Status patterns that are SAFE for auto-import.
 * These patterns indicate the item is ready and likely to import successfully.
 *
 * Verified scenarios from real queue data:
 * - Sonarr: "Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible."
 * - Sonarr: "Series title mismatch; automatic import is not possible."
 * - Lidarr: "Artist name mismatch, automatic import is not possible."
 * - General: Items waiting for user confirmation but file is correctly identified
 */
export const AUTO_IMPORT_SAFE_KEYWORDS: readonly string[] = [
	// Direct import requests
	"waiting for import",
	"import pending",
	"manual import required",
	"manual import",
	"waiting for manual",
	// ID-matched items (file correctly identified via grab history)
	"matched to series by id", // Sonarr (verified)
	"matched to movie by id", // Radarr
	"matched to artist by id", // Lidarr
	"matched to album by id", // Lidarr
	"matched to author by id", // Readarr
	"matched to book by id", // Readarr
	// Grab history match (indicates proper tracking)
	"via grab history",
	// Title/name mismatch - automatic import fails but manual import via API works
	// (verified: Sonarr "Series title mismatch", Lidarr "Artist name mismatch")
	"title mismatch", // Sonarr
	"name mismatch", // Lidarr
];

/**
 * Status patterns that should NEVER be auto-imported.
 * These will always fail or cause problems if imported.
 */
export const AUTO_IMPORT_NEVER_KEYWORDS: readonly string[] = [
	// Content doesn't exist or is unusable (service-specific file type messages)
	"no video files", // Sonarr / Radarr
	"no audio files", // Lidarr
	"no book files", // Readarr
	"no files found",
	"no files",
	"sample only",
	"sample file",
	"bad nfo",
	// Extraction/unpacking issues - can't import until resolved
	"password protected",
	"unpack required",
	"rar required",
	"unpacking failed",
	"extraction failed",
	// Quality rejection - ARR explicitly doesn't want this content
	"quality not wanted",
	"not an upgrade",
	"cutoff already met",
	"not wanted in",
	// Custom Format rejection (verified: "Not a Custom Format upgrade... do not improve on Existing")
	"not a custom format upgrade",
	"do not improve on existing",
	// Already exists - import would fail anyway
	"already exists",
	"already in library",
	"already imported",
	"duplicate",
	// Lidarr-specific: album not recognized (auto-import would fail)
	"couldn't find similar album",
	"match is not close enough",
	// Path issues
	"path does not exist",
	"file not found",
];

export const MAX_PATTERN_JSON_LENGTH = 10_000;
export const MAX_PATTERN_COUNT = 50;
export const MAX_PATTERN_ITEM_LENGTH = 200;

const patternText = z.string().max(MAX_PATTERN_ITEM_LENGTH).trim().min(1);
// A stored UI key is display metadata. Only the rule type and pattern affect matching.
const whitelistPatterns = z
	.array(whitelistPatternSchema.omit({ id: true }).extend({ pattern: patternText }))
	.max(MAX_PATTERN_COUNT);

const customAutoImportPatterns = z
	.array(patternText.toLowerCase().max(MAX_PATTERN_ITEM_LENGTH))
	.max(MAX_PATTERN_COUNT);

function parsePatternList<T>(value: string | null, schema: z.ZodType<T[]>): T[] | null {
	if (value === null) return [];
	if (typeof value !== "string" || value.length > MAX_PATTERN_JSON_LENGTH) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function parseQueueCleanerWhitelist(value: string | null) {
	return parsePatternList(value, whitelistPatterns);
}

export function parseAutoImportPatterns(value: string | null) {
	return parsePatternList(value, customAutoImportPatterns);
}

/** Find the first literal substring pattern in a case-insensitive status text. */
export function findQueueCleanerStatusPattern(text: string, patterns: readonly string[]) {
	const lower = text.toLowerCase();
	return patterns.find((pattern) => lower.includes(pattern));
}
