import type { QueueCleanerConfig, QueueCleanerStrike } from "../prisma.js";
import { AUTO_IMPORT_NEVER_KEYWORDS, AUTO_IMPORT_SAFE_KEYWORDS } from "./constants.js";
import { readProtectivePatterns } from "./pattern-settings.js";
import { matchesKeywords } from "./queue-item-utils.js";

/**
 * Evaluate if an item is eligible for auto-import.
 *
 * @param statusTexts - Status messages from the queue item
 * @param config - Queue cleaner config with auto-import settings
 * @param existingStrike - Existing strike record (if any) with import attempt tracking
 * @param now - Current timestamp
 * @returns Eligibility status and reason
 */
export function evaluateAutoImportEligibility(
	statusTexts: string[],
	config: QueueCleanerConfig,
	existingStrike: QueueCleanerStrike | null,
	now: Date,
	patterns = readProtectivePatterns(config),
): { eligible: boolean; reason: string } {
	if (!config.autoImportEnabled) {
		return { eligible: false, reason: "Auto-import disabled" };
	}

	const maxAttempts = config.autoImportMaxAttempts;
	const attempts = existingStrike?.importAttempts ?? 0;
	if (attempts >= maxAttempts) {
		return { eligible: false, reason: `Max attempts reached (${attempts}/${maxAttempts})` };
	}

	const cooldownMins = config.autoImportCooldownMins;
	if (existingStrike?.lastImportAttempt) {
		const cooldownMs = cooldownMins * 60 * 1000;
		const timeSinceLastAttempt = now.getTime() - existingStrike.lastImportAttempt.getTime();
		if (timeSinceLastAttempt < cooldownMs) {
			const remainingMins = Math.ceil((cooldownMs - timeSinceLastAttempt) / 60000);
			return { eligible: false, reason: `Cooldown active (${remainingMins}m remaining)` };
		}
	}

	const neverMatch = matchesKeywords(statusTexts, AUTO_IMPORT_NEVER_KEYWORDS);
	if (neverMatch) {
		return { eligible: false, reason: `Cannot auto-import: ${neverMatch}` };
	}

	if (!patterns.ok) return { eligible: false, reason: patterns.error };
	const customNeverMatch = matchesKeywords(statusTexts, patterns.never);
	if (customNeverMatch) {
		return { eligible: false, reason: `Blocked by custom pattern: ${customNeverMatch}` };
	}

	if (
		config.autoImportSafeOnly &&
		!matchesKeywords(statusTexts, AUTO_IMPORT_SAFE_KEYWORDS) &&
		!matchesKeywords(statusTexts, patterns.safe)
	) {
		return { eligible: false, reason: "No safe pattern matched (safeOnly mode)" };
	}

	return { eligible: true, reason: "Eligible for auto-import" };
}
