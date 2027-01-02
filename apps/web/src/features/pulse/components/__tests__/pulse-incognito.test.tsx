import type { PulseItem, PulseResponse } from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IncognitoProvider, useIncognitoMode } from "../../../../contexts/IncognitoContext";
import { NeedsAttentionPanel } from "../../../dashboard/components/needs-attention-panel";
import { PulseClient } from "../pulse-client";

const useFeed = vi.hoisted(() => vi.fn());
const retry = vi.hoisted(() => vi.fn());
vi.mock("../../../../hooks/api/usePulse", () => ({
	usePulseQuery: useFeed,
	usePulseActionMutation: () => ({ mutate: retry, isPending: false }),
}));
vi.mock("../../../../hooks/useThemeGradient", () => ({
	useThemeGradient: () => ({ gradient: { from: "#6366f1", to: "#8b5cf6" } }),
}));

const preference = "arr-dashboard-incognito-mode";
afterEach(() => {
	localStorage.removeItem(preference);
	retry.mockClear();
});

function SwitchPrivacy() {
	const [hidden, setHidden] = useIncognitoMode();
	return (
		<button type="button" onClick={() => setHidden(!hidden)}>
			Toggle privacy
		</button>
	);
}

it("shows all Plex coverage counts without expanding unrelated details or exposing a private name", () => {
	const item: PulseItem = {
		id: "cache-partial-a",
		source: "plex",
		severity: "info",
		category: "health",
		timestamp: new Date().toISOString(),
		title: "North Vault: Plex cache has informational coverage gaps",
		detail:
			"Library inventory complete. Mapped 31 of 32 library items. Viewer history incomplete. History rows with key gaps: 1 recovered, 7 unresolved.",
	};
	const items = [
		item,
		{ ...item, id: "cache-partial-b", source: "jellyfin", title: "Other", detail: "Other cache" },
		{ ...item, id: "scheduler-health-c", title: "Unrelated", detail: "Other Plex detail" },
	];
	useFeed.mockReturnValue({
		data: { items, summary: { info: 3, warning: 0, critical: 0 }, generatedAt: item.timestamp },
		dataUpdatedAt: Date.now(),
		isLoading: false,
		isError: false,
	});
	localStorage.setItem(preference, "false");
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<IncognitoProvider>
				<SwitchPrivacy />
				<PulseClient />
			</IncognitoProvider>
		</QueryClientProvider>,
	);
	expect(screen.getByText(item.title)).toBeVisible();
	expect(screen.getByText(/7 unresolved/)).not.toHaveClass("sm:line-clamp-2");
	expect(screen.getByText("Other cache")).toHaveClass("sm:line-clamp-2");
	expect(screen.getByText("Other Plex detail")).toHaveClass("sm:line-clamp-2");
	fireEvent.click(screen.getByRole("button", { name: "Toggle privacy" }));
	expect(screen.queryByText(/North Vault/)).not.toBeInTheDocument();
	expect(screen.getByText(/7 unresolved/)).toBeVisible();
});

it.each([
	["Pulse", PulseClient],
	["Needs Attention", NeedsAttentionPanel],
] as const)(
	"masks both parts of a queue failure in %s without changing the target",
	(_name, Surface) => {
		const item: PulseItem = {
			id: "queue-failed-a-7",
			severity: "warning",
			category: "operations",
			source: "sonarr",
			timestamp: new Date().toISOString(),
			title: "North Vault: Copper Harbor (failed)",
			detail: "Blocked import of Copper Harbor, path /downloads/North Vault",
			actionUrl: "/dashboard",
			actionLabel: "View in queue",
		};
		const data: PulseResponse = {
			items: [item],
			summary: { info: 0, warning: 1, critical: 0 },
			generatedAt: item.timestamp,
		};
		useFeed.mockReturnValue({
			data,
			dataUpdatedAt: Date.now(),
			isLoading: false,
			isError: false,
			isFetching: false,
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		localStorage.setItem(preference, "false");
		const { container } = render(
			<QueryClientProvider client={client}>
				<IncognitoProvider>
					<SwitchPrivacy />
					<Surface />
				</IncognitoProvider>
			</QueryClientProvider>,
		);
		const toggle = screen.getByRole("button", { name: "Toggle privacy" });
		expect(screen.getByText(item.title)).toBeInTheDocument();
		expect(screen.getByText(item.detail!)).toBeInTheDocument();
		fireEvent.click(toggle);
		expect(container.innerHTML).not.toMatch(/Copper Harbor|North Vault|\/downloads/);
		expect(screen.getByText(/\(failed\)/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "View in queue" })).toHaveAttribute(
			"href",
			"/dashboard",
		);
		fireEvent.click(toggle);
		expect(screen.getByText(item.title)).toBeInTheDocument();
		expect(screen.getByText(item.detail!)).toBeInTheDocument();
	},
);

it.each([
	["Pulse", PulseClient],
	["Needs Attention", NeedsAttentionPanel],
] as const)(
	"requires a visible queue target in %s even if two masked titles collide and refresh reorders them",
	(_name, Surface) => {
		const clock = new Date().toISOString();
		const rows = ["AB", "BA"].map(
			(value, index): PulseItem => ({
				id: `queue-failed-a-${index + 1}`,
				severity: "warning",
				category: "operations",
				source: "sonarr",
				timestamp: clock,
				title: `North Vault: ${value} (failed)`,
				detail: `Failed to download ${value} from North Vault`,
				actionLabel: "View in queue",
				actionUrl: "/dashboard",
				action: {
					kind: "queue.retry",
					label: "Retry",
					destructive: false,
					target: { instanceId: "a", queueItemId: String(index + 1), service: "sonarr" },
				},
			}),
		);
		const feed = (items: PulseItem[]) =>
			useFeed.mockReturnValue({
				data: { items, summary: { warning: 2, info: 0, critical: 0 }, generatedAt: clock },
				dataUpdatedAt: Date.now(),
				isLoading: false,
				isFetching: false,
				isError: false,
			});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = () => (
			<QueryClientProvider client={client}>
				<IncognitoProvider>
					<SwitchPrivacy />
					<Surface />
				</IncognitoProvider>
			</QueryClientProvider>
		);
		localStorage.setItem(preference, "true");
		feed(rows);
		const { rerender } = render(view());
		for (const ordered of [rows, [...rows].reverse()]) {
			feed(ordered);
			rerender(view());
			const titles = screen.getAllByText(/\.iso \(failed\)$/);
			expect(titles).toHaveLength(2);
			expect(titles[0]!.textContent).toBe(titles[1]!.textContent);
			const retries = screen.getAllByRole("button", { name: /retry/i });
			expect(retries).toHaveLength(2);
			for (const button of retries) {
				expect(button).toBeDisabled();
				fireEvent.click(button);
			}
			expect(retry).not.toHaveBeenCalled();
		}
		fireEvent.click(screen.getByRole("button", { name: "Toggle privacy" }));
		const title = screen.getByText(rows[1]!.title);
		const buttons = screen.getAllByRole("button", { name: "Retry" });
		const row = title.closest("[data-pulse-item-id],li");
		expect(row).toContainElement(buttons[0]!);
		fireEvent.click(buttons[0]!);
		expect(retry).toHaveBeenCalledExactlyOnceWith({
			signalId: rows[1]!.id,
			action: rows[1]!.action,
		});
	},
);
