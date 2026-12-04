/**
 * Queue Cleaner Feature Constants (Frontend)
 *
 * Re-exports shared constants from @arr/shared plus
 * frontend-specific constants for UI configuration.
 */

import { POLLING_ACTIVE, POLLING_FAST, POLLING_STANDARD } from "../../../lib/polling-intervals";
import { SEMANTIC_COLORS } from "../../../lib/theme-gradients";

// Re-export all shared constants and types
export {
	// Types
	type CleanerRule,
	// Schemas (for validation if needed)
	cleanerRuleSchema,
	DEFAULT_AUTO_IMPORT_ATTEMPTS,
	DEFAULT_AUTO_IMPORT_COOLDOWN_MINS,
	DEFAULT_ESTIMATED_MULTIPLIER,
	// Constants - Defaults
	DEFAULT_IMPORT_BLOCK_CLEANUP_LEVEL,
	DEFAULT_IMPORT_BLOCK_PATTERN_MODE,
	DEFAULT_IMPORT_PENDING_MINS,
	DEFAULT_INTERVAL_MINS,
	DEFAULT_MAX_REMOVALS,
	DEFAULT_MAX_STRIKES,
	DEFAULT_QUEUE_AGE_MINS,
	DEFAULT_SEEDING_TIMEOUT_HOURS,
	DEFAULT_SLOW_GRACE_PERIOD_MINS,
	DEFAULT_SLOW_SPEED_THRESHOLD,
	DEFAULT_STALLED_THRESHOLD_MINS,
	DEFAULT_STRIKE_DECAY_HOURS,
	type ImportBlockCleanupLevel,
	type ImportBlockPatternMode,
	importBlockCleanupLevelSchema,
	importBlockPatternModeSchema,
	MAX_AUTO_IMPORT_ATTEMPTS,
	MAX_AUTO_IMPORT_COOLDOWN_MINS,
	MAX_ESTIMATED_MULTIPLIER,
	MAX_IMPORT_PENDING_MINS,
	MAX_INTERVAL_MINS,
	MAX_MAX_REMOVALS,
	MAX_MAX_STRIKES,
	MAX_QUEUE_AGE_MINS,
	MAX_SEEDING_TIMEOUT_HOURS,
	MAX_SLOW_GRACE_PERIOD_MINS,
	MAX_SLOW_SPEED_THRESHOLD,
	MAX_STALLED_THRESHOLD_MINS,
	MAX_STRIKE_DECAY_HOURS,
	// Constants - Auto-Import
	MIN_AUTO_IMPORT_ATTEMPTS,
	MIN_AUTO_IMPORT_COOLDOWN_MINS,
	// Constants - Estimated
	MIN_ESTIMATED_MULTIPLIER,
	// Constants - Import Pending
	MIN_IMPORT_PENDING_MINS,
	// Constants - Intervals
	MIN_INTERVAL_MINS,
	// Constants - Safety
	MIN_MAX_REMOVALS,
	// Constants - Strikes
	MIN_MAX_STRIKES,
	MIN_QUEUE_AGE_MINS,
	// Constants - Seeding
	MIN_SEEDING_TIMEOUT_HOURS,
	MIN_SLOW_GRACE_PERIOD_MINS,
	// Constants - Slow
	MIN_SLOW_SPEED_THRESHOLD,
	// Constants - Stalled
	MIN_STALLED_THRESHOLD_MINS,
	MIN_STRIKE_DECAY_HOURS,
	type PreviewRule,
	type PreviewStatusRule,
	previewRuleSchema,
	previewStatusRuleSchema,
	type WhitelistPattern,
	type WhitelistType,
	whitelistPatternSchema,
	whitelistTypeSchema,
} from "@arr/shared";

// ============================================================================
// Frontend-Only Constants
// ============================================================================

/**
 * Status patterns that are SAFE for auto-import.
 * These patterns indicate the item is ready and likely to import successfully.
 *
 * Common scenarios:
 * - Radarr: "Found matching movie via grab history, but release was matched to movie by ID"
 * - Sonarr: "Found matching series via grab history, but release was matched to series by ID"
 * - General: Items waiting for user confirmation but file is correctly identified
 */
export const AUTO_IMPORT_SAFE_PATTERNS = [
	// Direct import requests
	"waiting for import",
	"import pending",
	"manual import required",
	"manual import",
	"waiting for manual",
	// ID-matched items (file correctly identified via grab history)
	"matched to series by id",
	"matched to movie by id",
	"matched to artist by id",
	"matched to album by id",
	"matched to book by id",
	// Grab history match (indicates proper tracking)
	"via grab history",
] as const;

/**
 * Status patterns that should NEVER be auto-imported.
 * These will always fail or cause problems if imported.
 */
export const AUTO_IMPORT_NEVER_PATTERNS = [
	// Content doesn't exist or is unusable
	"no video files",
	"no files found",
	"no files",
	"sample only",
	"sample file",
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
	// Already exists - import would fail anyway
	"already exists",
	"already in library",
	"duplicate",
	// Path issues
	"path does not exist",
	"file not found",
] as const;

/**
 * Whitelist types with UI labels for dropdowns/selects
 */
export const WHITELIST_TYPES = [
	{ value: "tracker" as const, label: "Tracker/Indexer" },
	{ value: "tag" as const, label: "Tag" },
	{ value: "category" as const, label: "Category" },
	{ value: "title" as const, label: "Title" },
];

// === RULE VISUALIZATION COLORS ===

interface RuleColorStyle {
	bg: string;
	text: string;
	border: string;
}

/** Default color for unknown rules (slate gray) */
export const DEFAULT_RULE_COLOR: RuleColorStyle = {
	bg: "rgba(148, 163, 184, 0.1)",
	text: "#94a3b8",
	border: "rgba(148, 163, 184, 0.2)",
};

/** Categorical colors for distinguishing rule types in charts and badges */
export const RULE_COLORS: Record<string, RuleColorStyle> = {
	stalled: { bg: "rgba(245, 158, 11, 0.1)", text: "#f59e0b", border: "rgba(245, 158, 11, 0.2)" },
	failed: { bg: "rgba(239, 68, 68, 0.1)", text: "#ef4444", border: "rgba(239, 68, 68, 0.2)" },
	slow: { bg: "rgba(99, 102, 241, 0.1)", text: "#6366f1", border: "rgba(99, 102, 241, 0.2)" },
	error_pattern: {
		bg: "rgba(168, 85, 247, 0.1)",
		text: "#a855f7",
		border: "rgba(168, 85, 247, 0.2)",
	},
	seeding_timeout: {
		bg: "rgba(6, 182, 212, 0.1)",
		text: "#06b6d4",
		border: "rgba(6, 182, 212, 0.2)",
	},
	import_pending: {
		bg: "rgba(251, 146, 60, 0.1)",
		text: "#fb923c",
		border: "rgba(251, 146, 60, 0.2)",
	},
	import_blocked: {
		bg: "rgba(244, 63, 94, 0.1)",
		text: "#f43f5e",
		border: "rgba(244, 63, 94, 0.2)",
	},
	disallowed_file_extension: {
		bg: SEMANTIC_COLORS.error.bg,
		text: SEMANTIC_COLORS.error.text,
		border: SEMANTIC_COLORS.error.border,
	},
	file_policy_deferred: {
		bg: SEMANTIC_COLORS.warning.bg,
		text: SEMANTIC_COLORS.warning.text,
		border: SEMANTIC_COLORS.warning.border,
	},
	whitelisted: { bg: "rgba(34, 197, 94, 0.1)", text: "#22c55e", border: "rgba(34, 197, 94, 0.2)" },
	healthy: { bg: "rgba(34, 197, 94, 0.1)", text: "#22c55e", border: "rgba(34, 197, 94, 0.2)" },
	too_young: {
		bg: "rgba(148, 163, 184, 0.1)",
		text: "#94a3b8",
		border: "rgba(148, 163, 184, 0.2)",
	},
};

/** Human-readable labels for rule types */
export const RULE_LABELS: Record<string, string> = {
	stalled: "Stalled",
	failed: "Failed",
	slow: "Slow",
	error_pattern: "Error Pattern",
	seeding_timeout: "Seeding Timeout",
	import_pending: "Import Pending",
	import_blocked: "Import Blocked",
	disallowed_file_extension: "Disallowed File Type",
	file_policy_deferred: "File Check Deferred",
	future_episode: "Future Episode",
	source_retained: "Source Retained",
	whitelisted: "Whitelisted",
	healthy: "Healthy",
	too_young: "Too New",
};

// === TIMING CONSTANTS ===

/** Delay before refreshing status after triggering a manual clean (ms) */
export const POST_CLEAN_REFRESH_DELAY_MS = 2000;

// === REFRESH INTERVALS ===
// Re-exported from centralized polling constants for backward compatibility.
// See apps/web/src/lib/polling-intervals.ts for the canonical definitions.

/** Status refresh interval (30 seconds) */
export const STATUS_REFRESH_INTERVAL = POLLING_ACTIVE;

/** Logs refresh interval (60 seconds) */
export const LOGS_REFRESH_INTERVAL = POLLING_STANDARD;

/** Logs refresh interval when runs are active (5 seconds) */
export const LOGS_ACTIVE_REFRESH_INTERVAL = POLLING_FAST;
