import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from "../../../../components/ui/toast";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { huntingKeys } from "../../../../lib/query-keys";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import type { HuntConfigWithInstance, InstanceHuntStatus } from "../../lib/hunting-types";
import { HuntingClient } from "../hunting-client";
import { HuntingConfig } from "../hunting-config";
import { HuntingOverview } from "../hunting-overview";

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
			join(process.env.V4_EVIDENCE_ROOT, "hunting-manual-requests.json"),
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

let responseMode: "success" | "cooldown" | "refused";
let gate: ReturnType<typeof hold> | null;
let searchPauseReason: string | undefined;
let statusInstances: InstanceHuntStatus[];
beforeEach(() => {
	responseMode = "success";
	gate = null;
	searchPauseReason = undefined;
	statusInstances = [];
	respond = async ({ url, method }) => {
		if (method === "GET" && url === "/api/hunting/configs")
			return json({
				configs: [baseConfig],
				instances: [
					{ id: "source-a", label: "Synthetic A", service: "radarr" },
					{ id: "source-b", label: "Synthetic B", service: "radarr" },
				],
			});
		if (method === "GET" && url === "/api/hunting/status")
			return json({
				schedulerRunning: !searchPauseReason,
				searchPauseReason,
				instances: statusInstances,
				recentActivityCount: 0,
			});
		if (method === "GET" && url === "/api/hunting/filter-options/source-b")
			return json({ service: "radarr", tags: [], qualityProfiles: [], statuses: [] });
		if (method === "POST" && url === "/api/hunting/trigger/source-b") {
			if (gate) await gate.promise;
			if (responseMode === "cooldown") return json({ error: "Synthetic cooldown active" }, 429);
			if (responseMode === "refused") return json({ error: "Synthetic hunt refused" }, 503);
			return json({ queued: true, message: "Synthetic hunt queued" }, 202);
		}
		throw new Error(`Unexpected request ${method} ${url}`);
	};
});
describe("H2 maintained Hunting manual transport", () => {
	it("counts only runnable instances when a single Hunt mode is available", () => {
		const sonarr: InstanceHuntStatus = {
			instanceId: "bound-sonarr",
			instanceName: "Bound Sonarr",
			service: "sonarr",
			huntMissingEnabled: true,
			huntUpgradesEnabled: true,
			lastMissingHunt: null,
			lastUpgradeHunt: null,
			searchesToday: 0,
			itemsFoundToday: 0,
			apiCallsThisHour: 11,
			hourlyApiCap: 100,
			upgradePauseReason: "Upgrade is paused.",
		};
		const instances: InstanceHuntStatus[] = [
			sonarr,
			{
				...sonarr,
				instanceId: "both",
				instanceName: "Both enabled",
				upgradePauseReason: undefined,
				upgradeHoldReason: "Upgrade only held",
			},
			{
				...sonarr,
				instanceId: "only",
				instanceName: "Only upgrade",
				huntMissingEnabled: false,
				upgradePauseReason: undefined,
				upgradeHoldReason: "Check saved settings",
			},
			{
				...sonarr,
				instanceId: "alias",
				instanceName: "Held alias",
				missingHoldReason: "Bound elsewhere",
			},
			{ ...sonarr, instanceId: "upgrade", instanceName: "Upgrade only", huntMissingEnabled: false },
			{
				...sonarr,
				instanceId: "legacy",
				instanceName: "Legacy Radarr",
				service: "radarr",
				missingPauseReason: "Missing is paused.",
			},
		];
		show(
			<HuntingOverview
				onRefresh={vi.fn()}
				status={{ schedulerRunning: true, recentActivityCount: 0, instances }}
			/>,
		);
		expect(screen.getAllByText("Active")).toHaveLength(2);
		expect(screen.getAllByText("Paused")).toHaveLength(2);
		expect(screen.getAllByText("Held")).toHaveLength(2);
		expect(screen.getByText("Check saved settings")).toBeVisible();
		expect(screen.getByText("Bound elsewhere")).toBeVisible();
		expect(screen.getByText("Active Instances").parentElement).toHaveTextContent("2");
		expect(writes()).toEqual([]);
	});

	it("shows a durable hold after the operator tries Missing and keeps Upgrade paused", async () => {
		const next = new Date(Date.now() + 3600_000).toISOString();
		const reason = "Sonarr enrollment quiet window is not complete";
		const instance: InstanceHuntStatus = {
			instanceId: "source-b",
			instanceName: "Synthetic B",
			service: "sonarr",
			huntMissingEnabled: true,
			huntUpgradesEnabled: true,
			lastMissingHunt: null,
			lastUpgradeHunt: null,
			searchesToday: 0,
			itemsFoundToday: 0,
			apiCallsThisHour: null,
			hourlyApiCap: 100,
			upgradePauseReason: "Upgrade is paused.",
		};
		statusInstances = [instance];
		const normalResponse = respond;
		respond = async (request) => {
			if (request.method === "GET" && request.url === "/api/hunting/configs") {
				return json({
					configs: [{ ...baseConfig, service: "sonarr" }],
					instances: [{ id: "source-b", label: "Synthetic B", service: "sonarr" }],
				});
			}
			if (request.method === "POST" && request.url === "/api/hunting/trigger/source-b") {
				statusInstances = [{ ...instance, missingHoldReason: reason, nextMissingEligibleAt: next }];
				return json({ queued: false, message: reason, nextEligibleAt: next }, 429);
			}
			return normalResponse(request);
		};
		const { container } = show(<HuntingConfig />);
		const missing = await screen.findByRole("button", { name: "Run Missing Hunt" });
		const upgrade = screen.getByRole("button", { name: "Run Upgrade Hunt" });
		expect(upgrade).toBeDisabled();
		expect(missing).toBeEnabled();
		expect(screen.getByText(/only complete wanted standard seasons/i)).toBeVisible();
		expect(screen.queryByText("Prefer Season Packs")).not.toBeInTheDocument();
		fireEvent.click(missing);
		await waitFor(() => expect(container.querySelector(`time[datetime="${next}"]`)).toBeVisible());
		expect(missing).toBeDisabled();
		expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
		fireEvent.click(missing);
		fireEvent.click(upgrade);
		expect(writes()).toEqual([
			{ url: "/api/hunting/trigger/source-b", method: "POST", body: { type: "missing" } },
		]);
	});
	it("explains the server pause and keeps the saved settings and controls in place", async () => {
		searchPauseReason = "Hunting searches are paused in this release.";
		show(<HuntingConfig />);
		await screen.findByText(searchPauseReason);
		const controls = [
			screen.getByRole("button", { name: "Start Automation" }),
			screen.getByRole("button", { name: "Run Missing Hunt" }),
			screen.getByRole("button", { name: "Run Upgrade Hunt" }),
		];
		for (const control of controls) {
			expect(control).toBeDisabled();
			fireEvent.click(control);
		}
		expect(screen.getByText("Synthetic B")).toBeInTheDocument();
		expect(writes()).toEqual([]);
	});
	it.each([
		{ label: "Run Missing Hunt", type: "missing" },
		{ label: "Run Upgrade Hunt", type: "upgrade" },
	] as const)(
		"selects B $type, blocks held duplicate and reports admission not completion",
		async ({ label, type }) => {
			show(<HuntingConfig />);
			const run = await screen.findByRole("button", { name: label });
			gate = hold();
			fireEvent.click(run);
			await waitFor(() => expect(writes()).toHaveLength(1));
			await waitFor(() => expect(run).toBeDisabled());
			fireEvent.click(run);
			expect(writes()).toEqual([
				{ url: "/api/hunting/trigger/source-b", method: "POST", body: { type } },
			]);
			await act(async () => {
				gate!.release();
			});
			await screen.findByText("Synthetic hunt queued");
			await settled();
			expect(screen.queryByText("Synthetic hunt completed")).not.toBeInTheDocument();
			expect(run).toBeEnabled();
			expect(writes()).toHaveLength(1);
		},
	);
	it.each(["cooldown", "refused"] as const)(
		"keeps %s actionable without replay and later explicit missing hunt can succeed",
		async (mode) => {
			responseMode = mode;
			show(<HuntingConfig />);
			fireEvent.click(await screen.findByRole("button", { name: "Run Missing Hunt" }));
			await screen.findByText(
				mode === "cooldown" ? "Synthetic cooldown active" : "Failed to trigger missing hunt",
			);
			await settled();
			expect(writes()).toEqual([
				{ url: "/api/hunting/trigger/source-b", method: "POST", body: { type: "missing" } },
			]);
			responseMode = "success";
			fireEvent.click(screen.getByRole("button", { name: "Run Missing Hunt" }));
			await screen.findByText("Synthetic hunt queued");
			await settled();
			expect(writes()).toEqual([
				{ url: "/api/hunting/trigger/source-b", method: "POST", body: { type: "missing" } },
				{ url: "/api/hunting/trigger/source-b", method: "POST", body: { type: "missing" } },
			]);
		},
	);
});

it("keeps a background Hunting status read independent of one explicit refresh and retry", async () => {
	const { client } = show(<HuntingClient />);
	const target = "/api/hunting/status";
	const statusReads = () => requests.filter(({ url }) => url === target);
	const refresh = await screen.findByRole("button", { name: /^Refresh$/ });
	await waitFor(() => expect(client.isFetching()).toBe(0));

	const background = hold();
	const send = respond;
	respond = async (request) => {
		if (request.url === target) await background.promise;
		return send(request);
	};
	act(() => {
		void client.refetchQueries({ queryKey: huntingKeys.status, exact: true });
	});
	await waitFor(() => expect(statusReads()).toHaveLength(2));
	expect(refresh).toHaveAccessibleName("Refresh");
	expect(refresh).not.toHaveAttribute("aria-busy", "true");

	// A deliberate click can join the in-flight background read without starting another.
	fireEvent.click(refresh);
	expect(refresh).toHaveAccessibleName("Refreshing…");
	expect(refresh).toHaveAttribute("aria-busy", "true");
	fireEvent.click(refresh);
	expect(statusReads()).toHaveLength(2);
	await act(async () => background.release());
	await waitFor(() => expect(refresh).toHaveAccessibleName("Refresh"));
	expect(statusReads()).toHaveLength(2);

	const held = hold();
	respond = async (request) => {
		if (request.url !== target) return send(request);
		await held.promise;
		return json({ error: "Synthetic status refusal" }, 503);
	};
	act(() => {
		fireEvent.click(refresh);
		fireEvent.click(refresh);
	});
	expect(statusReads().slice(2)).toEqual([{ url: target, method: "GET", body: null }]);
	expect(refresh).toHaveAccessibleName("Refreshing…");
	expect(refresh).toHaveAttribute("aria-busy", "true");
	expect(refresh).toHaveAttribute("aria-disabled", "true");
	expect(refresh.querySelector(".animate-spin")).not.toBeNull();

	await act(async () => held.release());
	expect(await screen.findByText("Unable to verify hunting status.")).toBeInTheDocument();
	respond = send;
	fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByRole("button", { name: /^Refresh$/ })).toBeInTheDocument();
	expect(statusReads()).toHaveLength(4);
	expect(writes()).toEqual([]);
});
