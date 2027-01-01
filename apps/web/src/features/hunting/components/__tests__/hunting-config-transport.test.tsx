import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from "../../../../components/ui/toast";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { huntingKeys } from "../../../../lib/query-keys";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import type { HuntConfigWithInstance } from "../../lib/hunting-types";
import { HuntingConfig } from "../hunting-config";

type Request = { url: string; method: string; body: unknown };
const json = (body: unknown, status = 200) =>
	new Response(status === 204 ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
let requests: Request[];
let alerts: string[];
let clients: QueryClient[];
let gates: Array<{ promise: Promise<void>; release: () => void }>;
let active: Set<Promise<Response>>;
let respond: (request: Request) => Promise<Response>;
const receipts: unknown[] = [];
const writes = () => requests.filter((request) => request.method !== "GET");
function hold() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	const gate = { promise, release };
	gates.push(gate);
	return gate;
}
beforeEach(() => {
	localStorage.clear();
	requests = [];
	alerts = [];
	clients = [];
	gates = [];
	active = new Set();
	respond = async (request) => {
		throw new Error(`Unexpected synthetic request ${request.method} ${request.url}`);
	};
	vi.stubGlobal(
		"alert",
		vi.fn((message: unknown) => {
			alerts.push(String(message));
		}),
	);
	vi.stubGlobal(
		"confirm",
		vi.fn(() => false),
	);
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string, options?: RequestInit) => {
			const request = {
				url,
				method: options?.method ?? "GET",
				body: options?.body ? JSON.parse(String(options.body)) : null,
			};
			requests.push(request);
			const task = respond(request);
			active.add(task);
			void task.then(
				() => active.delete(task),
				() => active.delete(task),
			);
			return task;
		}),
	);
});
async function settled() {
	await waitFor(() =>
		expect(
			clients
				.flatMap((client) => client.getMutationCache().getAll())
				.some((mutation) => mutation.state.status === "pending"),
		).toBe(false),
	);
}
afterEach(async () => {
	try {
		gates.forEach((gate) => {
			gate.release();
		});
		await act(async () => {
			await Promise.allSettled([...active]);
		});
		await settled();
		receipts.push({
			test: expect.getState().currentTestName,
			requests,
			alerts,
			heldWorkJoined: active.size === 0,
		});
	} finally {
		toast.dismiss();
		cleanup();
		clients.forEach((client) => {
			client.clear();
		});
		vi.unstubAllGlobals();
	}
});
afterAll(() => {
	if (process.env.V4_EVIDENCE_ROOT)
		writeFileSync(
			join(process.env.V4_EVIDENCE_ROOT, "hunting-config-requests.json"),
			JSON.stringify(receipts, null, 2),
		);
});
function show(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	clients.push(client);
	return {
		client,
		...render(
			<QueryClientProvider client={client}>
				<ColorThemeProvider>
					<IncognitoProvider>
						{ui}
						<Toaster />
					</IncognitoProvider>
				</ColorThemeProvider>
			</QueryClientProvider>,
		),
	};
}

const baseConfig: HuntConfigWithInstance = {
	id: "config-b",
	instanceId: "source-b",
	instanceName: "Synthetic B",
	service: "radarr",
	huntMissingEnabled: true,
	huntUpgradesEnabled: true,
	missingBatchSize: 5,
	missingIntervalMins: 60,
	upgradeBatchSize: 3,
	upgradeIntervalMins: 120,
	hourlyApiCap: 100,
	queueThreshold: 10,
	filterLogic: "AND",
	monitoredOnly: true,
	includeTags: null,
	excludeTags: null,
	includeQualityProfiles: null,
	excludeQualityProfiles: null,
	includeStatuses: null,
	yearMin: null,
	yearMax: null,
	ageThresholdDays: null,
	preferSeasonPacks: false,
	upgradeSearchAll: false,
	researchAfterDays: 7,
	lastMissingHunt: null,
	lastUpgradeHunt: null,
	apiCallsThisHour: 0,
	apiCallsResetAt: null,
	createdAt: "2026-10-25T12:00:00Z",
	updatedAt: "2026-10-25T12:00:00Z",
};
let configs: HuntConfigWithInstance[];
let refused: boolean;
let running: boolean;
let gate: ReturnType<typeof hold> | null;
beforeEach(() => {
	configs = [];
	refused = false;
	running = true;
	gate = null;
	respond = async (request) => {
		const { url, method } = request;
		if (method === "GET" && url === "/api/hunting/status")
			return json({ schedulerRunning: running, instances: [], recentActivityCount: 0 });
		if (method === "GET" && url === "/api/hunting/configs")
			return json({
				configs,
				instances: [
					{ id: "source-a", label: "Synthetic A", service: "radarr" },
					{ id: "source-b", label: "Synthetic B", service: "radarr" },
				],
			});
		if (method === "GET" && url === "/api/hunting/filter-options/source-b")
			return json({ service: "radarr", tags: [], qualityProfiles: [], statuses: [] });
		if (gate) await gate.promise;
		if (refused) return json({ error: "Synthetic mutation refused" }, 503);
		if (method === "POST" && url === "/api/hunting/configs") {
			configs = [structuredClone(baseConfig)];
			return json(configs[0], 201);
		}
		if (method === "PATCH" && url === "/api/hunting/configs/source-b") {
			configs = [{ ...configs[0]!, ...(request.body as object) }];
			return json(configs[0]);
		}
		if (method === "POST" && url === "/api/hunting/scheduler/toggle") {
			running = !running;
			return json({ running });
		}
		if (method === "DELETE" && url === "/api/hunting/history/source-b")
			return json({ message: "Synthetic history reset", deleted: 4, huntType: "all" });
		throw new Error(`Unexpected request ${method} ${url}`);
	};
});
describe("H1 maintained Hunting config transport", () => {
	it.each(["radarr", "sonarr"] as const)(
		"shows a separate cutoff hold for %s with Missing available",
		async (service) => {
			const config = { ...baseConfig, service, upgradeSearchAll: true };
			const status = {
				...config,
				upgradeHoldReason: "Awaiting a verified window",
				nextUpgradeEligibleAt: "2099-01-01T00:00:00Z",
			};
			const previous = respond;
			respond = async (r) => {
				if (r.method === "GET" && r.url === "/api/hunting/status")
					return json({ schedulerRunning: true, instances: [status], recentActivityCount: 0 });
				if (r.method === "GET" && r.url === "/api/hunting/configs")
					return json({
						configs: [config],
						instances: [{ id: config.instanceId, label: config.instanceName, service }],
					});
				return previous(r);
			};
			show(<HuntingConfig />);
			expect(await screen.findByText("Awaiting a verified window")).toBeVisible();
			expect(screen.getByText(/below the quality cutoff/)).toHaveTextContent(
				service === "radarr" ? "one movie" : "one episode",
			);
			expect(screen.getByText(/Turn this off and save/)).toBeVisible();
			if (service === "radarr")
				expect(screen.getByText(/one available, monitored movie/)).toBeVisible();
			expect(screen.queryByText("Items Per Hunt")).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Run Missing Hunt" })).toBeEnabled();
			const button = screen.getByRole("button", { name: "Run Upgrade Hunt" });
			expect(button).toBeDisabled();
			fireEvent.click(button);
			expect(writes()).toEqual([]);
		},
	);
	it.each(["active", "held", "paused", "global", "absent"])(
		"shows the guarded Sonarr search scope only with applicable status (%s)",
		async (state) => {
			const config = { ...baseConfig, service: "sonarr" as const };
			const status = {
				...config,
				upgradePauseReason: "Upgrade is paused",
				missingPauseReason: state === "paused" ? "Missing is paused" : undefined,
				missingHoldReason: state === "held" ? "Waiting for allowance" : undefined,
				nextMissingEligibleAt: state === "held" ? "2099-01-01T00:00:00Z" : undefined,
			};
			const previous = respond;
			respond = async (request) => {
				if (request.method === "GET" && request.url === "/api/hunting/status")
					return json({
						schedulerRunning: true,
						instances: state === "absent" ? [] : [status],
						searchPauseReason: state === "global" ? "Hunting is paused" : undefined,
						recentActivityCount: 0,
					});
				if (request.method === "GET" && request.url === "/api/hunting/configs")
					return json({
						configs: [config],
						instances: [{ id: config.instanceId, label: config.instanceName, service: "sonarr" }],
					});
				return previous(request);
			};
			const { client } = show(<HuntingConfig />);
			const manual = await screen.findByRole("button", { name: "Run Missing Hunt" });
			await waitFor(() => expect(client.getQueryState(huntingKeys.status)?.status).toBe("success"));
			if (state === "active" || state === "held") {
				const help = screen.getByText(/one verified missing episode/i);
				expect(help).toBeVisible();
				expect(help).toHaveTextContent(/at most one search per hunt/i);
				expect(help).toHaveTextContent(/standard seasons.*whole/i);
				expect(help).toHaveTextContent(/anime.*partly filed/i);
				expect(screen.queryByText("Prefer Season Packs")).not.toBeInTheDocument();
				// Only the separate Upgrade section retains its batch control.
				expect(screen.getAllByText("Items Per Hunt")).toHaveLength(1);
			} else {
				expect(screen.queryByText(/one verified missing episode/i)).not.toBeInTheDocument();
				expect(screen.getByText("Prefer Season Packs")).toBeVisible();
				expect(screen.getAllByText("Items Per Hunt")).toHaveLength(2);
			}
			if (state === "active") expect(manual).toBeEnabled();
			if (state === "held" || state === "paused" || state === "global") {
				expect(manual).toBeDisabled();
				fireEvent.click(manual);
			}
			if (state !== "absent")
				expect(screen.getByRole("button", { name: "Run Upgrade Hunt" })).toBeDisabled();
			expect(writes()).toEqual([]);
		},
	);

	it("explains that zero disables only the numeric limit and preserves Sonarr overlap checks", async () => {
		configs = [structuredClone(baseConfig)];
		show(<HuntingConfig />);
		expect(
			await screen.findByText(
				"Pause when the active queue reaches this count. Set 0 to disable the count limit. ARR still checks queued and awaiting-import work.",
			),
		).toBeVisible();

		const threshold = screen.getByLabelText("Queue Threshold");
		fireEvent.change(threshold, { target: { value: "0" } });
		fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
		await screen.findByText("Settings saved");
		expect(writes()).toEqual([
			expect.objectContaining({
				url: "/api/hunting/configs/source-b",
				method: "PATCH",
				body: expect.objectContaining({ queueThreshold: 0 }),
			}),
		]);
	});

	it("disables Save when pristine or reverted and follows a fresh config while pristine", async () => {
		configs = [structuredClone(baseConfig)];
		const { client } = show(<HuntingConfig />);
		const save = await screen.findByRole("button", { name: "Save Changes" });
		const batch = screen.getAllByRole("spinbutton")[0]!;
		expect(save).toBeDisabled();
		fireEvent.click(save);
		expect(writes()).toHaveLength(0);

		fireEvent.change(batch, { target: { value: "7" } });
		expect(save).toBeEnabled();
		fireEvent.change(batch, { target: { value: "5" } });
		expect(save).toBeDisabled();
		expect(writes()).toHaveLength(0);

		configs = [{ ...baseConfig, missingBatchSize: 6 }];
		await act(async () => {
			await client.refetchQueries({ queryKey: huntingKeys.configs });
		});
		await waitFor(() => expect(batch).toHaveValue(6));
		expect(save).toBeDisabled();
		expect(writes()).toHaveLength(0);
	});
	it("keeps a newer edit made while a save is pending", async () => {
		configs = [structuredClone(baseConfig)];
		show(<HuntingConfig />);
		const save = await screen.findByRole("button", { name: "Save Changes" });
		const batch = screen.getAllByRole("spinbutton")[0]!;
		fireEvent.change(batch, { target: { value: "7" } });
		gate = hold();
		fireEvent.click(save);
		await waitFor(() => expect(writes()).toHaveLength(1));
		expect(save).toBeDisabled();
		fireEvent.change(batch, { target: { value: "5" } });
		await act(async () => {
			gate!.release();
		});
		gate = null;
		await screen.findByText("Settings saved");
		await settled();

		expect(configs[0]?.missingBatchSize).toBe(7);
		expect(batch).toHaveValue(5);
		expect(save).toBeEnabled();
		expect(writes()).toHaveLength(1);
	});
	it("settles Save after the config refresh while an unrelated status read is still held", async () => {
		configs = [structuredClone(baseConfig)];
		const previous = respond;
		const statusRead = hold();
		let holdStatus = false;
		let statusReadPending = false;
		respond = async (request) => {
			if (holdStatus && request.method === "GET" && request.url === "/api/hunting/status") {
				statusReadPending = true;
				await statusRead.promise;
				statusReadPending = false;
			}
			const response = await previous(request);
			if (request.method === "PATCH" && response.ok) holdStatus = true;
			return response;
		};

		show(<HuntingConfig />);
		fireEvent.change((await screen.findAllByRole("spinbutton"))[0]!, {
			target: { value: "7" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
		await waitFor(() => expect(statusReadPending).toBe(true));
		await screen.findByText("Settings saved");
		expect(statusReadPending).toBe(true);
		expect(screen.getByRole("button", { name: "Save Changes" })).toBeDisabled();
		expect(writes()).toHaveLength(1);
	});
	it("keeps a confirmed save through a failed refresh without repeating the PATCH", async () => {
		configs = [structuredClone(baseConfig)];
		const previous = respond;
		let refreshRefused = false;
		respond = async (request) => {
			if (refreshRefused && request.method === "GET" && request.url === "/api/hunting/configs") {
				return json({ error: "Synthetic refresh refused" }, 503);
			}
			const response = await previous(request);
			if (request.method === "PATCH" && response.ok) refreshRefused = true;
			return response;
		};

		const { client } = show(<HuntingConfig />);
		fireEvent.change((await screen.findAllByRole("spinbutton"))[0]!, {
			target: { value: "7" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
		await screen.findByText("Failed to load configuration");
		await screen.findByText("Settings saved");
		expect(configs[0]?.missingBatchSize).toBe(7);
		expect(writes()).toHaveLength(1);

		refreshRefused = false;
		await act(async () => {
			await client.refetchQueries({ queryKey: huntingKeys.configs });
		});
		expect(await screen.findByRole("button", { name: "Save Changes" })).toBeDisabled();
		expect(screen.getAllByRole("spinbutton")[0]).toHaveValue(7);
		expect(writes()).toHaveLength(1);
	});
	it("explains the scoped history reset without lifting the search pause", async () => {
		configs = [structuredClone(baseConfig)];
		const previous = respond;
		respond = (request) =>
			request.method === "GET" && request.url === "/api/hunting/status"
				? Promise.resolve(
						json({
							schedulerRunning: false,
							searchPauseReason: "Hunting searches are paused",
							instances: [],
							recentActivityCount: 0,
						}),
					)
				: previous(request);
		show(<HuntingConfig />);
		await screen.findByText("Hunting searches are paused");
		const manual = screen.getByRole("button", { name: "Run Missing Hunt" });
		expect(manual).toBeDisabled();

		fireEvent.click(screen.getByRole("button", { name: "Reset History" }));
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByText(/clears the search history for this instance/i)).toBeVisible();
		expect(within(dialog).getByText(/Hunting searches will remain paused/i)).toBeVisible();
		expect(within(dialog).queryByText(/page 1/i)).toBeNull();
		fireEvent.click(within(dialog).getByRole("button", { name: "Reset History" }));

		await screen.findByText("Removed 4 search history entries for this instance.");
		expect(manual).toBeDisabled();
		expect(writes()).toEqual([
			{ url: "/api/hunting/history/source-b", method: "DELETE", body: null },
		]);
	});

	it("enables only selected B, retains refused draft, explicitly saves complete settings and reads them back", async () => {
		const view = show(<HuntingConfig />);
		const configure = (await screen.findAllByRole("button", { name: "Configure" }))[1]!;
		gate = hold();
		fireEvent.click(configure);
		await waitFor(() => expect(writes()).toHaveLength(1));
		expect(configure).toBeDisabled();
		fireEvent.click(configure);
		expect(writes()).toEqual([
			{ url: "/api/hunting/configs", method: "POST", body: { instanceId: "source-b" } },
		]);
		await act(async () => {
			gate!.release();
		});
		gate = null;
		const save = await screen.findByRole("button", { name: "Save Changes" });
		const batch = screen.getAllByRole("spinbutton")[0]!;
		expect(save).toBeDisabled();
		fireEvent.change(batch, { target: { value: "7" } });
		expect(save).toBeEnabled();
		refused = true;
		fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
		await screen.findByText("Synthetic mutation refused");
		await settled();
		expect(batch).toHaveValue(7);
		expect(save).toBeEnabled();
		expect(writes()).toHaveLength(2);
		await act(async () => {
			await view.client.refetchQueries({ queryKey: huntingKeys.configs });
		});
		expect(batch).toHaveValue(7);
		expect(save).toBeEnabled();
		refused = false;
		fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
		await screen.findByText("Settings saved");
		await settled();
		await waitFor(() => expect(save).toBeDisabled());
		expect(writes()[2]).toEqual({
			url: "/api/hunting/configs/source-b",
			method: "PATCH",
			body: {
				huntMissingEnabled: true,
				huntUpgradesEnabled: true,
				missingBatchSize: 7,
				missingIntervalMins: 60,
				upgradeBatchSize: 3,
				upgradeIntervalMins: 120,
				hourlyApiCap: 100,
				queueThreshold: 10,
				researchAfterDays: 7,
				filterLogic: "AND",
				monitoredOnly: true,
				includeTags: null,
				excludeTags: null,
				includeQualityProfiles: null,
				excludeQualityProfiles: null,
				includeStatuses: null,
				yearMin: null,
				yearMax: null,
				ageThresholdDays: null,
				preferSeasonPacks: false,
				upgradeSearchAll: false,
			},
		});
		view.unmount();
		show(<HuntingConfig />);
		expect(await screen.findByRole("button", { name: "Save Changes" })).toBeDisabled();
		expect(screen.getAllByRole("spinbutton")[0]).toHaveValue(7);
		expect(
			requests.filter((r) => r.method === "GET" && r.url === "/api/hunting/configs").length,
		).toBeGreaterThan(2);
	});
	it("toggles with current status GET and resets only B history after confirmation, not cancellation", async () => {
		configs = [structuredClone(baseConfig)];
		show(<HuntingConfig />);
		fireEvent.click(await screen.findByRole("button", { name: "Stop Automation" }));
		await screen.findByText("Automation stopped");
		await screen.findByRole("button", { name: "Start Automation" });
		expect(writes()).toEqual([{ url: "/api/hunting/scheduler/toggle", method: "POST", body: {} }]);
		fireEvent.click(screen.getByRole("button", { name: "Reset History" }));
		fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
		expect(writes()).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Reset History" }));
		fireEvent.click(
			within(screen.getByRole("dialog")).getByRole("button", { name: "Reset History" }),
		);
		await screen.findByText("Search history cleared");
		await settled();
		expect(writes()[1]).toEqual({
			url: "/api/hunting/history/source-b",
			method: "DELETE",
			body: null,
		});
		expect(
			requests.filter((r) => r.url === "/api/hunting/configs" && r.method === "GET").length,
		).toBeGreaterThan(1);
	});
});
