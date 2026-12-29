import type { PlexEvidenceSummary } from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../lib/api-client/base";
import { fetchOnDeck, fetchRecentlyAdded } from "../../../lib/api-client/plex";
import { POLLING_STANDARD } from "../../../lib/polling-intervals";
import { useOnDeck, useRecentlyAdded } from "../usePlex";

vi.mock("../../../lib/api-client/plex");

const collecting: PlexEvidenceSummary = {
	publicationLevel: "unavailable",
	completeness: "unknown",
	attemptState: "in_progress",
	reasonCodes: ["unpublished_generation"],
};
const partial: PlexEvidenceSummary = {
	publicationLevel: "positive-only",
	completeness: "partial",
	attemptState: "partial",
	reasonCodes: ["latest_attempt_partial"],
};
const unavailable = (evidence: PlexEvidenceSummary) =>
	new ApiError("Plex cache evidence is unavailable", 503, { evidence });

function dashboard() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook(
		(enabled: boolean) => ({
			deck: useOnDeck(enabled),
			recent: useRecentlyAdded(20, enabled),
		}),
		{ wrapper, initialProps: true },
	);
}

async function advance(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

describe("Plex Dashboard collection", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		vi.resetAllMocks();
	});

	it("reads both widgets again after an unpopulated first collection and stops at publication", async () => {
		vi.mocked(fetchOnDeck)
			.mockRejectedValueOnce(unavailable(collecting))
			.mockResolvedValue({ items: [], evidence: partial });
		vi.mocked(fetchRecentlyAdded)
			.mockRejectedValueOnce(unavailable(collecting))
			.mockRejectedValueOnce(unavailable(collecting))
			.mockResolvedValue({ items: [], evidence: partial });
		const { result } = dashboard();
		await advance(POLLING_STANDARD - 1);
		expect(result.current.deck.isError).toBe(true);
		expect(fetchOnDeck).toHaveBeenCalledTimes(1);
		expect(fetchRecentlyAdded).toHaveBeenCalledTimes(1);
		await advance(2);
		expect(result.current.deck.data?.evidence).toEqual(partial);
		expect(result.current.recent.isError).toBe(true);
		await advance(POLLING_STANDARD);
		expect(result.current.recent.data?.evidence).toEqual(partial);
		await advance(2 * POLLING_STANDARD);
		expect(fetchOnDeck).toHaveBeenCalledTimes(2);
		expect(fetchRecentlyAdded).toHaveBeenCalledTimes(3);
		expect(fetchRecentlyAdded).toHaveBeenLastCalledWith(20);
	});

	it("checks a retained in-progress result, but a newer failure ends polling", async () => {
		const retained = {
			items: [],
			evidence: {
				...partial,
				attemptState: "in_progress" as const,
				availability: "last-known" as const,
			},
		};
		vi.mocked(fetchOnDeck).mockResolvedValueOnce(retained).mockRejectedValue(new Error("offline"));
		vi.mocked(fetchRecentlyAdded)
			.mockResolvedValueOnce(retained)
			.mockRejectedValue(
				unavailable({
					...collecting,
					attemptState: "error",
					reasonCodes: ["latest_attempt_failed"],
				}),
			);
		const { result } = dashboard();
		await advance(3 * POLLING_STANDARD);
		expect(result.current.deck.isRefetchError).toBe(true);
		expect(result.current.recent.isRefetchError).toBe(true);
		expect(result.current.deck.data).toEqual(retained);
		expect(fetchOnDeck).toHaveBeenCalledTimes(2);
		expect(fetchRecentlyAdded).toHaveBeenCalledTimes(2);
	});

	it("does not keep checking unrelated errors or older responses without evidence", async () => {
		vi.mocked(fetchOnDeck).mockRejectedValue(
			new ApiError("unauthorized", 401, { evidence: collecting }),
		);
		vi.mocked(fetchRecentlyAdded).mockResolvedValue({ items: [] });
		dashboard();
		await advance(3 * POLLING_STANDARD);
		expect(fetchOnDeck).toHaveBeenCalledTimes(1);
		expect(fetchRecentlyAdded).toHaveBeenCalledTimes(1);
	});

	it.each(["disabled", "unmounted"])("stops when the widgets are %s", async (mode) => {
		vi.mocked(fetchOnDeck).mockRejectedValue(unavailable(collecting));
		vi.mocked(fetchRecentlyAdded).mockRejectedValue(unavailable(collecting));
		const { rerender, unmount } = dashboard();
		await advance(100);
		if (mode === "disabled") rerender(false);
		else unmount();
		await advance(3 * POLLING_STANDARD);
		expect(fetchOnDeck).toHaveBeenCalledTimes(1);
		expect(fetchRecentlyAdded).toHaveBeenCalledTimes(1);
	});
});
