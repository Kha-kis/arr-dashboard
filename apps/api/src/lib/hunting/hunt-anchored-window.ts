const HOUR_MS = 60n * 60n * 1000n;
const MAX_DATE_MS = 8_640_000_000_000_000n;

function assertTimestampMs(value: bigint, name: string): void {
	if (typeof value !== "bigint" || value < 0n || value > MAX_DATE_MS) {
		throw new RangeError(`${name} must be a non-negative JavaScript Date timestamp`);
	}
}

function checkedAddHour(timestampMs: bigint, name: string): bigint {
	const result = timestampMs + HOUR_MS;
	assertTimestampMs(result, name);
	return result;
}

/**
 * Return the next reset while preserving the scheduler's anchored hourly cadence.
 * An unexpired boundary is retained; an expired one advances from its old
 * boundary when that still leaves a future reset, otherwise it starts a new
 * hour from the current time.
 */
export function nextAnchoredHuntResetAtMs(resetAtMs: bigint, nowMs: bigint): bigint {
	assertTimestampMs(resetAtMs, "resetAtMs");
	assertTimestampMs(nowMs, "nowMs");

	// The scheduler queries `apiCallsResetAt < now`; equality is not expired.
	if (resetAtMs >= nowMs) return resetAtMs;

	const anchoredNextReset = checkedAddHour(resetAtMs, "next reset timestamp");
	if (anchoredNextReset > nowMs) return anchoredNextReset;

	return checkedAddHour(nowMs, "next reset timestamp");
}

/** Return the end of a conservative one-hour quiet window after `nowMs`. */
export function huntQuietWindowEndMs(nowMs: bigint): bigint {
	assertTimestampMs(nowMs, "nowMs");
	return checkedAddHour(nowMs, "quiet-window end timestamp");
}
