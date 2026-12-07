import {
	MAX_PATTERN_COUNT,
	MAX_PATTERN_ITEM_LENGTH,
	MAX_PATTERN_JSON_LENGTH,
	parseAutoImportPatterns as parseCustomPatterns,
	parseQueueCleanerWhitelist as parseWhitelist,
} from "@arr/shared";
import type { QueueCleanerConfig } from "../prisma.js";

export {
	MAX_PATTERN_COUNT,
	MAX_PATTERN_ITEM_LENGTH,
	MAX_PATTERN_JSON_LENGTH,
	parseCustomPatterns,
	parseWhitelist,
};

type PatternSettings = Pick<
	QueueCleanerConfig,
	| "whitelistEnabled"
	| "whitelistPatterns"
	| "autoImportEnabled"
	| "autoImportCustomPatterns"
	| "autoImportNeverPatterns"
>;

export function readProtectivePatterns(config: PatternSettings) {
	const whitelistPatterns = parseWhitelist(
		config.whitelistEnabled ? config.whitelistPatterns : null,
	);
	if (!whitelistPatterns)
		return {
			ok: false,
			error: "Whitelist configuration is invalid. Please fix whitelist patterns in settings.",
		} as const;
	const safe = parseCustomPatterns(
		config.autoImportEnabled ? config.autoImportCustomPatterns : null,
	);
	const never = parseCustomPatterns(
		config.autoImportEnabled ? config.autoImportNeverPatterns : null,
	);
	if (!safe || !never)
		return {
			ok: false,
			error:
				"Custom auto-import patterns are invalid. Please fix the Safe and Never lists in settings.",
		} as const;
	return { ok: true, whitelistPatterns, safe, never } as const;
}

export type ValidProtectivePatterns = Extract<
	ReturnType<typeof readProtectivePatterns>,
	{ ok: true }
>;
