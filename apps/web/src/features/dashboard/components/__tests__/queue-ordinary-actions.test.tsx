import "@testing-library/jest-dom/vitest";
import type { MultiInstanceQueueResponse, QueueItem } from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { authKeys, QUEUE_QUERY_KEY } from "../../../../lib/query-keys";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import { useQueueGrouping } from "../../hooks/use-queue-grouping";
import { useDashboardQueue } from "../../hooks/useDashboardQueue";
import { DashboardClient } from "../dashboard-client";
import { QueueTable } from "../queue-table";

// Only unrelated framework/widgets/account-service/statistics data are replaced.
// The queue query, action hook/client, grouping/selection, cards, menus and actual
// Dashboard error Alert remain maintained implementations.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../../../../hooks/api/useDashboard", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../hooks/api/useDashboard")>()),
	useDashboardStatisticsQuery: () => ({}),
}));
vi.mock("../../hooks/useDashboardData", async () => {
	const { useMultiInstanceQueueQuery } = await import("../../../../hooks/api/useDashboard");
	return {
		useDashboardData: () => {
			const query = useMultiInstanceQueueQuery();
			return {
				currentUser: { id: "owner", username: "Synthetic" },
				services: [],
				enabledServices: [],
				servicesRefetch: () => {},
				groupedByService: {},
				queueAggregated: query.data?.aggregated ?? [],
				queueInstances: query.data?.instances ?? [],
				totalQueueItems: query.data?.totalCount ?? 0,
				queueLoading: query.isLoading,
				queueRefetch: query.refetch,
				instanceOptions: [],
				statusOptions: [],
				isLoading: query.isLoading,
			};
		},
	};
});
vi.mock("../needs-attention-panel", () => ({ NeedsAttentionPanel: () => null }));
vi.mock("../on-deck-widget", () => ({ OnDeckWidget: () => null }));
vi.mock("../recently-added-widget", () => ({ RecentlyAddedWidget: () => null }));
vi.mock("../seerr-requests-widget", () => ({ SeerrRequestsWidget: () => null }));
vi.mock("../watch-history-section", () => ({ WatchHistorySection: () => null }));
const row = (instanceId: string, id = 11, extra = {}): QueueItem => ({
	instanceId,
	id,
	instanceName: "Synthetic",
	title: `Synthetic ${instanceId} ${id}`,
	service: "radarr",
	actions: { canRetry: true, canRemove: true },
	...extra,
});
const queue = (rows: QueueItem[]): MultiInstanceQueueResponse => ({
	instances: rows.map((value) => ({
		instanceId: value.instanceId,
		instanceName: value.instanceName,
		service: value.service,
		data: [value],
	})),
	aggregated: rows,
	totalCount: rows.length,
});
function Controls({ rows }: { rows: QueueItem[] }) {
	const actions = useDashboardQueue(),
		summaryRows = useQueueGrouping(rows);
	return (
		<QueueTable
			items={rows}
			summaryRows={summaryRows}
			pending={actions.queueActionsPending}
			onRetry={actions.handleQueueRetry}
			onRemove={actions.handleQueueRemove}
			onChangeCategory={actions.handleQueueChangeCategory}
		/>
	);
}
const clients: QueryClient[] = [];
function mount(rows: QueueItem[], dashboard = false) {
	const client = new QueryClient({
		defaultOptions: {
			mutations: { retry: false, gcTime: Infinity },
			queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
		},
	});
	clients.push(client);
	client.setQueryData(authKeys.currentUser, { id: "owner", username: "Synthetic" });
	client.setQueryData(QUEUE_QUERY_KEY, queue(rows));
	render(
		<QueryClientProvider client={client}>
			<ColorThemeProvider>
				<IncognitoProvider>
					{dashboard ? <DashboardClient /> : <Controls rows={rows} />}
				</IncognitoProvider>
			</ColorThemeProvider>
		</QueryClientProvider>,
	);
	return client;
}
function selectRemoval(label: string, trigger = screen.getByRole("button", { name: "Remove" })) {
	fireEvent.keyDown(trigger, { key: "ArrowDown", code: "ArrowDown" });
	fireEvent.click(screen.getByText(label, { exact: true }));
}
afterEach(() => {
	cleanup();
	for (const client of clients.splice(0)) client.clear();
	vi.unstubAllGlobals();
	sessionStorage.clear();
	localStorage.clear();
});
it("shows signed scores on individual release cards and leaves a group header unscored", () => {
	mount([
		row("radarr", 1, { customFormatScore: 0 }),
		row("radarr", 2),
		row("sonarr", 3, {
			service: "sonarr",
			series: { id: 12, title: "Synthetic series" },
			seriesId: 12,
			customFormatScore: -4,
		}),
		row("sonarr", 4, { service: "sonarr", seriesId: 12, customFormatScore: 25 }),
	]);
	expect(screen.getByText("Provider-reported Custom Format Score: 0")).toBeInTheDocument();
	expect(screen.getAllByText(/Custom Format Score:/)).toHaveLength(1);
	fireEvent.click(screen.getByRole("button", { name: /Synthetic series/ }));
	expect(screen.getByText("Provider-reported Custom Format Score: -4")).toBeInTheDocument();
	expect(screen.getByText("Provider-reported Custom Format Score: 25")).toBeInTheDocument();
	expect(screen.getAllByText(/Custom Format Score:/)).toHaveLength(3);
});

describe("maintained ordinary queue UI controls", () => {
	it.each(["single", "group", "selection"])(
		"Q6 %s retry selects only eligible exact targets and blocks duplicate pending clicks",
		async (mode) => {
			const first = row("first"),
				second = row(mode === "selection" ? "second" : "first", mode === "selection" ? 11 : 12, {
					actions: { canRetry: false, canRemove: true },
					...(mode === "group" ? { downloadId: "synthetic-shared" } : {}),
				});
			if (mode === "group") first.downloadId = "synthetic-shared";
			const rows = mode === "single" ? [first] : [first, second],
				requests: unknown[] = [];
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const running = new Set<Promise<Response>>();
			vi.stubGlobal("fetch", async (_url: string, options?: RequestInit) => {
				const response = (async () => {
					requests.push(JSON.parse(String(options?.body)));
					await held;
					return new Response(null, { status: 204 });
				})();
				running.add(response);
				try {
					return await response;
				} finally {
					running.delete(response);
				}
			});
			mount(rows);
			try {
				if (mode === "selection")
					for (const checkbox of screen.getAllByRole("checkbox")) fireEvent.click(checkbox);
				const button = screen.getAllByRole("button", { name: "Retry" })[0]!;
				fireEvent.click(button);
				await waitFor(() => expect(requests).toHaveLength(1));
				await waitFor(() => expect(button).toBeDisabled());
				fireEvent.click(button);
				expect(requests).toEqual([
					{
						instanceId: "first",
						service: "radarr",
						itemId: 11,
						action: "retry",
						removeFromClient: true,
						blocklist: false,
						changeCategory: false,
						search: false,
					},
				]);
				expect(
					screen.getAllByRole("checkbox").every((value) => (value as HTMLInputElement).disabled),
				).toBe(true);
				for (const value of screen.getAllByRole("button", { name: "Remove" }))
					expect(value).toBeDisabled();
			} finally {
				await act(async () => {
					release();
					await Promise.allSettled([...running]);
				});
				await waitFor(() =>
					expect(screen.getAllByRole("button", { name: "Retry" })[0]).not.toBeDisabled(),
				);
				expect(running.size).toBe(0);
			}
		},
	);
	it.each([
		["Remove (keep in download client)", false, false],
		["Remove & delete from download client", true, false],
		["Blocklist release", false, true],
		["Blocklist & delete download", true, true],
	] as const)(
		"Q6 removal menu forwards literal flags: %s",
		async (label, removeFromClient, blocklist) => {
			const requests: unknown[] = [];
			vi.stubGlobal("fetch", async (_url: string, options?: RequestInit) => {
				requests.push(JSON.parse(String(options?.body)));
				return new Response(null, { status: 204 });
			});
			mount([row("first")]);
			selectRemoval(label);
			await waitFor(() => expect(requests).toHaveLength(1));
			await waitFor(() =>
				expect(screen.getByRole("button", { name: "Remove" })).not.toBeDisabled(),
			);
			expect(requests).toEqual([
				{
					instanceId: "first",
					service: "radarr",
					itemId: 11,
					action: "delete",
					removeFromClient,
					blocklist,
					changeCategory: false,
					search: false,
				},
			]);
		},
	);
	it.each(["row", "selected-toolbar"])(
		"Q2 actual Dashboard %s refusal shows its existing Alert/row, releases pending and permits explicit remaining-target retry",
		async (mode) => {
			const selected = row("first"),
				posts: unknown[] = [];
			let accepted = false,
				reads = 0;
			vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
				if (url === "/auth/me") return Response.json({ id: "owner", username: "Synthetic" });
				if (!options?.body) {
					reads++;
					return Response.json(queue(accepted ? [] : [selected]));
				}
				posts.push(JSON.parse(String(options.body)));
				return accepted
					? new Response(null, { status: 204 })
					: Response.json({ message: "Synthetic removal refused" }, { status: 500 });
			});
			mount([selected], true);
			fireEvent.click(screen.getByRole("tab", { name: "Active Queue" }));
			if (mode === "selected-toolbar") fireEvent.click(screen.getByRole("checkbox"));
			selectRemoval(
				"Remove (keep in download client)",
				screen.getAllByRole("button", { name: "Remove" })[0],
			);
			// This is intentionally the real negative UI click. Any discarded async
			// rejection is application evidence retained by the isolated Vitest run.
			await waitFor(() =>
				expect(screen.getByRole("alert")).toHaveTextContent("Synthetic removal refused"),
			);
			await waitFor(() => expect(screen.getByText(selected.title!)).toBeInTheDocument());
			await waitFor(() => expect(reads).toBeGreaterThan(0));
			for (const trigger of screen.getAllByRole("button", { name: "Remove" }))
				expect(trigger).not.toBeDisabled();
			accepted = true;
			if (
				mode === "selected-toolbar" &&
				!(screen.getByRole("checkbox") as HTMLInputElement).checked
			)
				fireEvent.click(screen.getByRole("checkbox"));
			selectRemoval(
				"Remove (keep in download client)",
				screen.getAllByRole("button", { name: "Remove" })[0],
			);
			await waitFor(() => expect(posts).toHaveLength(2));
			await waitFor(() => expect(screen.queryByText(selected.title!)).not.toBeInTheDocument());
			expect(posts).toEqual(
				Array.from({ length: 2 }, () => ({
					instanceId: "first",
					service: "radarr",
					itemId: 11,
					action: "delete",
					removeFromClient: false,
					blocklist: false,
					changeCategory: false,
					search: false,
				})),
			);
		},
	);
});

describe("Activity Queue field choices", () => {
	it("keeps field choices on individual release cards with no requests", async () => {
		const fetch = vi.fn(async () => new Response(null, { status: 500 }));
		vi.stubGlobal("fetch", fetch);
		mount([
			row("radarr", 1, { customFormatScore: 0, protocol: "torrent", sizeleft: 0 }),
			row("sonarr", 2, {
				service: "sonarr",
				seriesId: 42,
				series: { id: 42, title: "Field choices series" },
				protocol: "usenet",
				sizeleft: 1024,
				customFormatScore: -4,
			}),
			row("sonarr", 3, {
				service: "sonarr",
				seriesId: 42,
				protocol: "usenet",
				sizeleft: 2048,
				customFormatScore: 25,
			}),
		]);
		expect(screen.getByText("Provider-reported Custom Format Score: 0")).toBeInTheDocument();
		expect(screen.queryByText("Protocol: usenet")).not.toBeInTheDocument();
		const group = screen.getByRole("button", { name: /Field choices series/ });
		const [selection] = screen.getAllByRole("checkbox");
		if (!selection) throw new Error("Queue selection checkbox is missing");
		fireEvent.click(selection);
		expect(screen.getByText("1 item selected")).toBeInTheDocument();
		const fields = screen.getByRole("button", { name: "Queue fields" });
		fireEvent.keyDown(fields, { key: "ArrowDown", code: "ArrowDown" });
		fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Protocol" }));
		fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Remaining size" }));
		expect(screen.queryByText("Protocol: usenet")).not.toBeInTheDocument();
		expect(screen.getAllByText("Protocol: torrent")).toHaveLength(1);
		expect(screen.getByText("Remaining: 0 B")).toBeInTheDocument();
		fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape", code: "Escape" });
		await waitFor(() => expect(fields).toHaveFocus());
		expect(screen.getByText("1 item selected")).toBeInTheDocument();
		fireEvent.click(group);
		expect(screen.getAllByText("Protocol: torrent")).toHaveLength(1);
		expect(screen.getAllByText("Protocol: usenet")).toHaveLength(2);
		expect(screen.getByText("Remaining: 1.0 KB")).toBeInTheDocument();
		expect(screen.getByText("Remaining: 2.0 KB")).toBeInTheDocument();
		expect(screen.getByText("Provider-reported Custom Format Score: -4")).toBeInTheDocument();
		expect(screen.getByText("Provider-reported Custom Format Score: 25")).toBeInTheDocument();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("remembers hidden score after a remount and resets the original defaults", () => {
		const rows = [row("radarr", 1, { customFormatScore: 0 })];
		mount(rows);
		const opener = screen.getByRole("button", { name: "Queue fields" });
		fireEvent.keyDown(opener, { key: "ArrowDown", code: "ArrowDown" });
		fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Custom Format Score" }));
		expect(screen.queryByText("Provider-reported Custom Format Score: 0")).not.toBeInTheDocument();
		cleanup();
		mount(rows);
		expect(screen.queryByText("Provider-reported Custom Format Score: 0")).not.toBeInTheDocument();
		fireEvent.keyDown(screen.getByRole("button", { name: "Queue fields" }), {
			key: "ArrowDown",
			code: "ArrowDown",
		});
		fireEvent.click(screen.getByRole("menuitem", { name: "Reset defaults" }));
		expect(screen.getByText("Provider-reported Custom Format Score: 0")).toBeInTheDocument();
	});

	it("keeps an intentionally empty choice and recovers from malformed or unavailable storage", () => {
		const key = "arr-activity-queue-fields";
		const scoreLabel = "Provider-reported Custom Format Score: 0";
		const rows = [row("radarr", 1, { customFormatScore: 0 })];
		localStorage.setItem(key, "[]");
		mount(rows);
		expect(screen.queryByText(scoreLabel)).not.toBeInTheDocument();
		cleanup();

		localStorage.setItem(key, JSON.stringify(["unexpected field"]));
		mount(rows);
		expect(screen.getByText(scoreLabel)).toBeInTheDocument();
		cleanup();

		const getter = Storage.prototype.getItem;
		const setter = Storage.prototype.setItem;
		const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
			this: Storage,
			name,
		) {
			if (name === key) throw new DOMException("Unavailable", "SecurityError");
			return getter.call(this, name);
		});
		const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
			this: Storage,
			name,
			value,
		) {
			if (name === key) throw new DOMException("Unavailable", "SecurityError");
			setter.call(this, name, value);
		});
		try {
			mount(rows);
			expect(screen.getByText(scoreLabel)).toBeInTheDocument();
			fireEvent.keyDown(screen.getByRole("button", { name: "Queue fields" }), {
				key: "ArrowDown",
				code: "ArrowDown",
			});
			fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Custom Format Score" }));
			expect(screen.queryByText(scoreLabel)).not.toBeInTheDocument();
		} finally {
			read.mockRestore();
			write.mockRestore();
		}
	});
});
