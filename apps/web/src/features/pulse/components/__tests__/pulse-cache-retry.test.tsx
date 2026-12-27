import type { PulseItem, PulseResponse } from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { POLLING_FAST, POLLING_REALTIME } from "../../../../lib/polling-intervals";
import { pulseKeys } from "../../../../lib/query-keys";
import { NeedsAttentionPanel } from "../../../dashboard/components/needs-attention-panel";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const post = vi.fn<() => Response | Promise<Response>>();
const get = vi.fn<() => Response | Promise<Response>>();

function feed(items: PulseItem[]): PulseResponse {
	return {
		items,
		summary: { info: 0, warning: items.length, critical: 0 },
		generatedAt: new Date().toISOString(),
	};
}

function renderWarning(cacheType: "jellyfin" | "jellyfin_episode") {
	const item: PulseItem = {
		id: `cache-jellyfin-error-media-${cacheType}`,
		category: "health",
		source: "jellyfin",
		severity: "warning",
		timestamp: new Date().toISOString(),
		title: "Media cache refresh failed",
		detail: "Cache refresh did not complete.",
		actionUrl: "/settings",
		action: {
			kind: "cache.refresh",
			target: { instanceId: "media", cacheType },
			label: "Retry refresh",
			destructive: false,
		},
	};
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const warning = feed([item]);
	client.setQueryData(pulseKeys.attention(), warning);
	get.mockImplementation(() => Response.json(warning));
	render(
		<QueryClientProvider client={client}>
			<IncognitoProvider>
				<NeedsAttentionPanel />
			</IncognitoProvider>
		</QueryClientProvider>,
	);
	return item;
}

beforeEach(() => {
	vi.useFakeTimers();
	post.mockImplementation(() => Response.json({ status: "ok" }));
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, options: RequestInit) => {
			if (options.method === "POST") return post();
			if (options.method === "GET" && url === "/api/pulse?attentionOnly=true") return get();
			throw new Error("Unexpected request");
		}),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

async function clickRetry() {
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
		await vi.advanceTimersByTimeAsync(1);
	});
}

it.each(["jellyfin", "jellyfin_episode"] as const)(
	"acknowledges %s once and rechecks a warning that outlived the accepted request",
	async (cacheType) => {
		const item = renderWarning(cacheType);
		await clickRetry();
		expect(fetch).toHaveBeenCalledWith(
			`/api/pulse/${item.id}/action`,
			expect.objectContaining({ method: "POST", body: JSON.stringify(item.action) }),
		);
		expect(screen.getByText(item.title)).toBeVisible();
		const accepted = screen.getByRole("button", { name: "Refresh requested" });
		expect(accepted).toBeDisabled();
		fireEvent.click(accepted);
		expect(get).toHaveBeenCalledTimes(1);

		get.mockImplementation(() => Response.json(feed([])));
		await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST + 1));
		expect(screen.getByText("No actionable items right now")).toBeVisible();
		expect(get).toHaveBeenCalledTimes(2);
		expect(post).toHaveBeenCalledTimes(1);
	},
);

it("waits for the POST to confirm the refresh before acknowledging it or reading status", async () => {
	renderWarning("jellyfin");
	const receipt = Promise.withResolvers<Response>();
	post.mockReturnValueOnce(receipt.promise);
	await clickRetry();
	expect(post).toHaveBeenCalledTimes(1);
	expect(screen.getByRole("button", { name: "Retry refresh" })).toBeDisabled();
	expect(screen.queryByText("Refresh requested")).toBeNull();
	expect(toast.success).not.toHaveBeenCalled();
	expect(get).not.toHaveBeenCalled();

	await act(async () => {
		receipt.resolve(Response.json({ status: "ok" }));
		await vi.advanceTimersByTimeAsync(1);
	});
	expect(screen.getByRole("button", { name: "Refresh requested" })).toBeDisabled();
	expect(toast.success).toHaveBeenCalledTimes(1);
	expect(get).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledTimes(1);
});

it("waits five seconds after a slow first read before rechecking a stale warning", async () => {
	const item = renderWarning("jellyfin_episode");
	const first = Promise.withResolvers<Response>();
	get.mockReturnValueOnce(first.promise);
	await clickRetry();
	expect(screen.getByRole("button", { name: "Refresh requested" })).toBeDisabled();
	await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST + 2_000));
	expect(get).toHaveBeenCalledTimes(1);
	expect(screen.getByRole("button", { name: "Refresh requested" })).toBeDisabled();

	get.mockImplementation(() => Response.json(feed([])));
	await act(async () => {
		first.resolve(Response.json(feed([item])));
		await vi.advanceTimersByTimeAsync(0);
	});
	expect(get).toHaveBeenCalledTimes(1);
	await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST - 1));
	expect(get).toHaveBeenCalledTimes(1);
	await act(() => vi.advanceTimersByTimeAsync(1));
	expect(get).toHaveBeenCalledTimes(2);
	await act(() => vi.advanceTimersByTimeAsync(1));
	expect(screen.getByText("No actionable items right now")).toBeVisible();
	expect(post).toHaveBeenCalledTimes(1);
});

it("returns control on a stalled status read and ignores its late completion", async () => {
	const item = renderWarning("jellyfin");
	get.mockImplementationOnce(
		() =>
			new Promise<Response>((resolve) => {
				setTimeout(() => resolve(Response.json(feed([item]))), POLLING_REALTIME + 2_000);
			}),
	);
	await clickRetry();
	await act(() => vi.advanceTimersByTimeAsync(POLLING_REALTIME + 1));
	expect(screen.getByText(item.title)).toBeVisible();
	expect(screen.getByRole("button", { name: "Retry refresh" })).toBeEnabled();
	await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST + 2_010));
	expect(get).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledTimes(1);
});

it("keeps the warning and returns control after one follow-up when a refresh still fails", async () => {
	renderWarning("jellyfin_episode");
	await clickRetry();
	expect(get).toHaveBeenCalledTimes(1);
	await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST * 3));
	expect(screen.getByRole("button", { name: "Retry refresh" })).toBeEnabled();
	expect(get).toHaveBeenCalledTimes(2);
	expect(post).toHaveBeenCalledTimes(1);
});

it.each([
	["rejected request", () => Response.json({ message: "Unavailable" }, { status: 409 })],
	["empty response", () => new Response(null, { status: 204 })],
	["HTML response", () => new Response("<p>Not a receipt</p>")],
	["unconfirmed response", () => Response.json({ status: "unknown" })],
	["unexpected status", () => Response.json({ status: "ok" }, { status: 202 })],
] as const)(
	"keeps Retry available without reporting acceptance or replaying (%s)",
	async (_, response) => {
		renderWarning("jellyfin");
		post.mockImplementationOnce(response);
		await clickRetry();
		expect(screen.queryByText("Refresh requested")).toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST * 2));
		expect(screen.getByRole("button", { name: "Retry refresh" })).toBeEnabled();
		expect(get).not.toHaveBeenCalled();
		expect(post).toHaveBeenCalledTimes(1);
	},
);

it("skips the follow-up when the first read already cleared the warning", async () => {
	renderWarning("jellyfin");
	get.mockImplementation(() => Response.json(feed([])));
	await clickRetry();
	await act(() => vi.advanceTimersByTimeAsync(POLLING_FAST * 2));
	expect(screen.getByText("No actionable items right now")).toBeVisible();
	expect(get).toHaveBeenCalledTimes(1);
	expect(post).toHaveBeenCalledTimes(1);
});
