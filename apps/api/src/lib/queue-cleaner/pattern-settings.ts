import { whitelistPatternSchema } from "@arr/shared";
import { z } from "zod";
import type { QueueCleanerConfig } from "../prisma.js";

export const MAX_PATTERN_JSON_LENGTH = 10_000;
export const MAX_PATTERN_COUNT = 50;
export const MAX_PATTERN_ITEM_LENGTH = 200;

const patternText = z.string().max(MAX_PATTERN_ITEM_LENGTH).trim().min(1);
// A stored UI key is display metadata. Only the rule type and pattern affect matching.
const whitelist = z
	.array(whitelistPatternSchema.omit({ id: true }).extend({ pattern: patternText }))
	.max(MAX_PATTERN_COUNT);
const custom = z
	.array(patternText.toLowerCase().max(MAX_PATTERN_ITEM_LENGTH))
	.max(MAX_PATTERN_COUNT);

function parseList<T>(value: string | null, schema: z.ZodType<T[]>): T[] | null {
	if (value === null) return [];
	if (typeof value !== "string" || value.length > MAX_PATTERN_JSON_LENGTH) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function parseWhitelist(value: string | null) {
	return parseList(value, whitelist);
}

export function parseCustomPatterns(value: string | null) {
	return parseList(value, custom);
}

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
