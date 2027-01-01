import { describe, expect, it } from "vitest";
import { envSchema } from "./env.js";

describe("Sonarr recovery startup approval", () => {
	it("only passes a versioned, bounded approval value to the application", () => {
		const approval = `v1.1800000000000.${"a".repeat(64)}`;
		for (const value of [undefined, "", "true", "1", `${approval} `, `${approval}x`]) {
			expect(
				envSchema.parse({ HUNT_SONARR_RECOVERY_APPROVAL: value }).HUNT_SONARR_RECOVERY_APPROVAL,
			).toBeUndefined();
		}
		expect(
			envSchema.parse({ HUNT_SONARR_RECOVERY_APPROVAL: approval }).HUNT_SONARR_RECOVERY_APPROVAL,
		).toBe(approval);
	});
});

describe("SQLite journal-mode configuration", () => {
	it("preserves the existing database mode unless an operator opts in", () => {
		expect(envSchema.parse({ NODE_ENV: "test" }).SQLITE_JOURNAL_MODE).toBe("preserve");
		expect(
			envSchema.parse({ NODE_ENV: "test", SQLITE_JOURNAL_MODE: "wal" }).SQLITE_JOURNAL_MODE,
		).toBe("wal");
	});

	it("rejects unsupported modes instead of silently ignoring them", () => {
		expect(envSchema.safeParse({ NODE_ENV: "test", SQLITE_JOURNAL_MODE: "unsafe" }).success).toBe(
			false,
		);
	});
});
