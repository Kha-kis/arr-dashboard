/**
 * Auto-Import Feature Tests
 *
 * Tests for the auto-import eligibility checker and related functions.
 * Run with: npx vitest run auto-import.test.ts
 */

import { describe, expect, it } from "vitest";
import { evaluateAutoImportEligibility as evaluateCurrentAutoImportEligibility } from "./auto-import-policy.js";
import { AUTO_IMPORT_NEVER_KEYWORDS, AUTO_IMPORT_SAFE_KEYWORDS } from "./constants.js";

const currentPolicyConfig = (overrides: Record<string, unknown> = {}) =>
	({
		id: "config-1",
		autoImportEnabled: true,
		autoImportMaxAttempts: 3,
		autoImportCooldownMins: 0,
		autoImportSafeOnly: true,
		autoImportCustomPatterns: null,
		autoImportNeverPatterns: null,
		...overrides,
	}) as never;

// Helper to simulate the eligibility check logic
function evaluateAutoImportEligibility(
	statusTexts: string[],
	config: {
		autoImportEnabled: boolean;
		autoImportMaxAttempts: number;
		autoImportCooldownMins: number;
		autoImportSafeOnly: boolean;
	},
	existingStrike: {
		importAttempts: number;
		lastImportAttempt: Date | null;
	} | null,
	now: Date,
): { eligible: boolean; reason: string } {
	// Check master toggle
	if (!config.autoImportEnabled) {
		return { eligible: false, reason: "Auto-import disabled" };
	}

	// Check max attempts
	const attempts = existingStrike?.importAttempts ?? 0;
	if (attempts >= config.autoImportMaxAttempts) {
		return {
			eligible: false,
			reason: `Max attempts reached (${attempts}/${config.autoImportMaxAttempts})`,
		};
	}

	// Check cooldown period
	if (existingStrike?.lastImportAttempt) {
		const cooldownMs = config.autoImportCooldownMins * 60 * 1000;
		const timeSinceLastAttempt = now.getTime() - existingStrike.lastImportAttempt.getTime();
		if (timeSinceLastAttempt < cooldownMs) {
			const remainingMins = Math.ceil((cooldownMs - timeSinceLastAttempt) / 60000);
			return { eligible: false, reason: `Cooldown active (${remainingMins}m remaining)` };
		}
	}

	// Check for patterns that should NEVER be auto-imported
	const allText = statusTexts.join(" ").toLowerCase();
	for (const keyword of AUTO_IMPORT_NEVER_KEYWORDS) {
		if (allText.includes(keyword)) {
			return { eligible: false, reason: `Cannot auto-import: ${keyword}` };
		}
	}

	// If "safe only" mode, check for safe patterns
	if (config.autoImportSafeOnly) {
		let safeMatch = false;
		for (const keyword of AUTO_IMPORT_SAFE_KEYWORDS) {
			if (allText.includes(keyword)) {
				safeMatch = true;
				break;
			}
		}
		if (!safeMatch) {
			return { eligible: false, reason: "No safe pattern matched (safeOnly mode)" };
		}
	}

	return { eligible: true, reason: "Eligible for auto-import" };
}

describe("Auto-Import Eligibility", () => {
	const now = new Date("2024-01-15T12:00:00Z");

	const defaultConfig = {
		autoImportEnabled: true,
		autoImportMaxAttempts: 2,
		autoImportCooldownMins: 30,
		autoImportSafeOnly: true,
	};

	describe("Master Toggle", () => {
		it("should reject when auto-import is disabled", () => {
			const result = evaluateAutoImportEligibility(
				["waiting for import"],
				{ ...defaultConfig, autoImportEnabled: false },
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toBe("Auto-import disabled");
		});
	});

	describe("Max Attempts", () => {
		it("should reject when max attempts reached", () => {
			const result = evaluateAutoImportEligibility(
				["waiting for import"],
				defaultConfig,
				{ importAttempts: 2, lastImportAttempt: null },
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("Max attempts reached");
		});

		it("should allow when attempts are below max", () => {
			const result = evaluateAutoImportEligibility(
				["waiting for import"],
				defaultConfig,
				{ importAttempts: 1, lastImportAttempt: null },
				now,
			);
			expect(result.eligible).toBe(true);
		});
	});

	describe("Cooldown Period", () => {
		it("should reject when cooldown is active", () => {
			const lastAttempt = new Date(now.getTime() - 10 * 60 * 1000); // 10 mins ago
			const result = evaluateAutoImportEligibility(
				["waiting for import"],
				defaultConfig,
				{ importAttempts: 1, lastImportAttempt: lastAttempt },
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("Cooldown active");
		});

		it("should allow when cooldown has expired", () => {
			const lastAttempt = new Date(now.getTime() - 60 * 60 * 1000); // 60 mins ago
			const result = evaluateAutoImportEligibility(
				["waiting for import"],
				defaultConfig,
				{ importAttempts: 1, lastImportAttempt: lastAttempt },
				now,
			);
			expect(result.eligible).toBe(true);
		});
	});

	describe("Never Keywords", () => {
		it("should reject items with 'no video files' status", () => {
			const result = evaluateAutoImportEligibility(
				["No video files found in download"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("no video files");
		});

		it("should reject items with 'quality not wanted' status", () => {
			const result = evaluateAutoImportEligibility(
				["Quality not wanted"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("quality not wanted");
		});

		it("should reject items with 'password protected' status", () => {
			const result = evaluateAutoImportEligibility(
				["Archive is password protected"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("password protected");
		});
	});

	describe("Safe Patterns (safeOnly mode)", () => {
		it("should allow 'waiting for import' status", () => {
			const result = evaluateAutoImportEligibility(
				["Waiting for import"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(true);
		});

		it("should allow 'manual import required' status", () => {
			const result = evaluateAutoImportEligibility(
				["Manual import required"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(true);
		});

		it("should reject unknown status in safeOnly mode", () => {
			const result = evaluateAutoImportEligibility(
				["Some unknown status message"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("No safe pattern matched");
		});

		it("should allow unknown status when safeOnly is disabled", () => {
			const result = evaluateAutoImportEligibility(
				["Some unknown status message"],
				{ ...defaultConfig, autoImportSafeOnly: false },
				null,
				now,
			);
			expect(result.eligible).toBe(true);
		});
	});

	describe("Combined Scenarios", () => {
		it("should reject when both safe and never patterns match (never wins)", () => {
			const result = evaluateAutoImportEligibility(
				["Waiting for import - no video files"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(false);
			expect(result.reason).toContain("no video files");
		});

		it("should allow first-time import with safe pattern", () => {
			const result = evaluateAutoImportEligibility(
				["Import pending - waiting for manual import"],
				defaultConfig,
				null,
				now,
			);
			expect(result.eligible).toBe(true);
		});
	});
});

describe("Keyword Arrays", () => {
	it("should have safe keywords defined", () => {
		expect(AUTO_IMPORT_SAFE_KEYWORDS.length).toBeGreaterThan(0);
		expect(AUTO_IMPORT_SAFE_KEYWORDS).toContain("waiting for import");
		expect(AUTO_IMPORT_SAFE_KEYWORDS).toContain("manual import");
	});

	it("should have never keywords defined", () => {
		expect(AUTO_IMPORT_NEVER_KEYWORDS.length).toBeGreaterThan(0);
		expect(AUTO_IMPORT_NEVER_KEYWORDS).toContain("no video files");
		expect(AUTO_IMPORT_NEVER_KEYWORDS).toContain("quality not wanted");
		expect(AUTO_IMPORT_NEVER_KEYWORDS).toContain("password protected");
	});
});

describe("Custom auto-import patterns", () => {
	const now = new Date("2026-12-03T12:00:00Z");

	it.each([
		["SAMPLE FILE detected", false, "Cannot auto-import: SAMPLE FILE detected"],
		[
			"Awaiting Fixture Refusal review",
			false,
			"Blocked by custom pattern: Awaiting Fixture Refusal review",
		],
		["Sample queued for review", true, "Eligible for auto-import"],
		["fixture.*refusal", true, "Eligible for auto-import"],
		["fixture-random-refusal", false, "No safe pattern matched (safeOnly mode)"],
	] as const)("keeps literal matching and Never precedence for %s", (status, eligible, reason) => {
		const config = currentPolicyConfig({
			autoImportCustomPatterns:
				'["sample file","awaiting fixture refusal review","sample","fixture.*refusal"]',
			autoImportNeverPatterns: '["  FIXTURE REFUSAL  "]',
		});

		expect(evaluateCurrentAutoImportEligibility([status], config, null, now)).toEqual({
			eligible,
			reason,
		});
	});

	it("normalizes custom safe and never values using the real policy", () => {
		const safeConfig = currentPolicyConfig({
			autoImportCustomPatterns: '["  awaiting review  "]',
		});

		expect(
			evaluateCurrentAutoImportEligibility(["Awaiting review"], safeConfig, null, now),
		).toMatchObject({ eligible: true });
		expect(
			evaluateCurrentAutoImportEligibility(
				["Waiting for import: malformed release"],
				currentPolicyConfig({ autoImportNeverPatterns: '["  MALFORMED RELEASE  "]' }),
				null,
				now,
			),
		).toMatchObject({ eligible: false });
	});

	it.each([
		{ field: "autoImportCustomPatterns", value: '[""]' },
		{ field: "autoImportCustomPatterns", value: '["   "]' },
		{ field: "autoImportNeverPatterns", value: '[""]' },
		{ field: "autoImportNeverPatterns", value: '["   "]' },
		{ field: "autoImportCustomPatterns", value: '["usable", 4]' },
		{ field: "autoImportNeverPatterns", value: '{"never":true}' },
		{ field: "autoImportCustomPatterns", value: "not-json" },
	])("fails closed for malformed persisted $field", ({ field, value }) => {
		const status =
			field === "autoImportCustomPatterns" ? "An unrelated provider status" : "Waiting for import";
		const result = evaluateCurrentAutoImportEligibility(
			[status],
			currentPolicyConfig({ [field]: value }),
			null,
			now,
		);

		expect(result.eligible).toBe(false);
	});

	it("treats null and an empty array as explicit clears", () => {
		for (const value of [null, "[]"]) {
			const result = evaluateCurrentAutoImportEligibility(
				["An unrelated provider status"],
				currentPolicyConfig({
					autoImportSafeOnly: false,
					autoImportCustomPatterns: value,
					autoImportNeverPatterns: value,
				}),
				null,
				now,
			);

			expect(result.eligible).toBe(true);
		}
	});
});
