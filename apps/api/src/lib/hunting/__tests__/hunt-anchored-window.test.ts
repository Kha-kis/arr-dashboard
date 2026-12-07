import { describe, expect, it } from "vitest";
import { huntQuietWindowEndMs, nextAnchoredHuntResetAtMs } from "../hunt-anchored-window.js";

const HOUR_MS = 60n * 60n * 1000n;
const MAX_DATE_MS = 8_640_000_000_000_000n;

describe("anchored Hunting budget windows", () => {
	it("retains the existing reset boundary before and exactly at expiry", () => {
		const resetAt = 1_700_000_000_000n;

		expect(nextAnchoredHuntResetAtMs(resetAt, resetAt - 1n)).toBe(resetAt);
		expect(nextAnchoredHuntResetAtMs(resetAt, resetAt)).toBe(resetAt);
	});

	it("advances from the prior boundary after expiry instead of drifting from now", () => {
		const resetAt = 1_700_000_000_000n;
		const now = resetAt + 29n * 60n * 1000n;

		expect(nextAnchoredHuntResetAtMs(resetAt, now)).toBe(resetAt + HOUR_MS);
		expect(nextAnchoredHuntResetAtMs(resetAt, now)).not.toBe(now + HOUR_MS);
	});

	it("retains the old cadence when its next boundary is still strictly future", () => {
		const resetAt = 1_700_000_000_000n;

		expect(nextAnchoredHuntResetAtMs(resetAt, resetAt + 1n)).toBe(resetAt + HOUR_MS);
		expect(nextAnchoredHuntResetAtMs(resetAt, resetAt + HOUR_MS - 1n)).toBe(resetAt + HOUR_MS);
	});

	it("starts a fresh hour when the old next boundary is no longer future", () => {
		const resetAt = 1_700_000_000_000n;
		const atNextBoundary = resetAt + HOUR_MS;
		const afterLongDowntime = resetAt + 5n * HOUR_MS;

		expect(nextAnchoredHuntResetAtMs(resetAt, atNextBoundary)).toBe(atNextBoundary + HOUR_MS);
		expect(nextAnchoredHuntResetAtMs(resetAt, afterLongDowntime)).toBe(afterLongDowntime + HOUR_MS);
	});

	it("rejects negative, unsafe, and out-of-Date-range timestamps", () => {
		for (const invalid of [-1n, MAX_DATE_MS + 1n]) {
			expect(() => nextAnchoredHuntResetAtMs(invalid, 0n)).toThrow(RangeError);
			expect(() => nextAnchoredHuntResetAtMs(0n, invalid)).toThrow(RangeError);
			expect(() => huntQuietWindowEndMs(invalid)).toThrow(RangeError);
		}
	});

	it("rejects a computed boundary outside the supported Date range", () => {
		expect(() => nextAnchoredHuntResetAtMs(0n, MAX_DATE_MS)).toThrow(RangeError);
		expect(() => huntQuietWindowEndMs(MAX_DATE_MS)).toThrow(RangeError);
	});

	it("sets the conservative quiet window to one full hour after now", () => {
		const now = 1_700_000_000_000n;

		expect(huntQuietWindowEndMs(now)).toBe(now + HOUR_MS);
	});
});
