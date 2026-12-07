import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from "../../../../components/ui/toast";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import type { QueueCleanerConfigWithInstance } from "../../lib/queue-cleaner-types";
import { QueueCleanerClient } from "../queue-cleaner-client";

type Request = { url: string; method: string; body: unknown };
function fixture(instanceId: string): QueueCleanerConfigWithInstance {
	return {
		id: `config-${instanceId}`,
		instanceId,
		instanceName: "Synthetic duplicate",
		service: "radarr",
		enabled: true,
		intervalMins: 30,
		stalledEnabled: false,
		stalledThresholdMins: 60,
		failedEnabled: true,
		slowEnabled: false,
		slowSpeedThreshold: 100,
		slowGracePeriodMins: 30,
		errorPatternsEnabled: false,
		errorPatterns: null,
		fileExtensionAllowlistEnabled: false,
		allowedFileExtensions: null,
		strikeSystemEnabled: false,
		maxStrikes: 3,
		strikeDecayHours: 24,
		quiAwareMode: true,
		lastSeedProtection: true,
		seedingTimeoutEnabled: false,
		seedingTimeoutHours: 72,
		estimatedCompletionEnabled: false,
		estimatedCompletionMultiplier: 2,
		importPendingEnabled: false,
		importPendingThresholdMins: 60,
		importBlockCleanupLevel: "safe",
		importBlockPatternMode: "defaults",
		importBlockPatterns: null,
		autoImportEnabled: false,
		autoImportMaxAttempts: 2,
		autoImportCooldownMins: 30,
		autoImportSafeOnly: true,
		autoImportCustomPatterns: null,
		autoImportNeverPatterns: null,
		skipFutureEpisodes: true,
		whitelistEnabled: false,
		whitelistPatterns: null,
		removeFromClient: false,
		addToBlocklist: false,
		searchAfterRemoval: false,
		changeCategoryEnabled: false,
		dryRunMode: false,
		maxRemovalsPerRun: 10,
		minQueueAgeMins: 5,
		lastRunAt: null,
		lastRunItemsCleaned: 0,
		lastRunItemsSkipped: 0,
		createdAt: "2026-10-25T12:00:00Z",
		updatedAt: "2026-10-25T12:00:00Z",
	};
}
const instances = ["source-a", "source-b"].map((id) => ({
	id,
	label: "Synthetic duplicate",
	service: "radarr",
}));
const json = (body: unknown, status = 200) =>
	new Response(status === 204 ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
let configs: QueueCleanerConfigWithInstance[];
let requests: Request[];
let clients: QueryClient[];
let gate: ReturnType<typeof deferred> | null;
let configReadGate: ReturnType<typeof deferred> | null;
let saveAckGate: ReturnType<typeof deferred> | null;
let saveRefused: boolean;
let schedulerRefused: boolean;
let schedulerRunning: boolean;
let active: Set<Promise<Response>>;
const receipts: unknown[] = [];
function deferred() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}
const writes = () => requests.filter((request) => request.method !== "GET");
beforeEach(() => {
	localStorage.clear();
	configs = [fixture("source-a"), fixture("source-b")];
	requests = [];
	clients = [];
	active = new Set();
	gate = null;
	configReadGate = null;
	saveAckGate = null;
	saveRefused = false;
	schedulerRefused = false;
	schedulerRunning = true;
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string, options?: RequestInit) => {
			const request = {
				url,
				method: options?.method ?? "GET",
				body: options?.body ? JSON.parse(String(options.body)) : null,
			};
			requests.push(request);
			const task = (async () => {
				if (request.method !== "GET" && gate) await gate.promise;
				if (url === "/api/queue-cleaner/status")
					return json({
						schedulerRunning,
						schedulerHealthy: true,
						schedulerLastError: null,
						instances: instances.map((instance) => ({
							instanceId: instance.id,
							instanceName: instance.label,
							service: instance.service,
							enabled: true,
							dryRunMode: false,
							lastRunAt: null,
							lastRunItemsCleaned: 0,
							lastRunItemsSkipped: 0,
							cleanedToday: 0,
							skippedToday: 0,
							hasConfig: configs.some((config) => config.instanceId === instance.id),
						})),
					});
				if (url === "/api/queue-cleaner/configs" && request.method === "GET") {
					if (configReadGate) await configReadGate.promise;
					return json({ configs, instances });
				}
				if (url === "/api/queue-cleaner/configs" && request.method === "POST") {
					const instanceId = (request.body as { instanceId: string }).instanceId;
					const created = fixture(instanceId);
					configs.push(created);
					return json(created, 201);
				}
				if (url === "/api/queue-cleaner/configs/source-b" && request.method === "PATCH") {
					if (saveRefused) return json({ error: "Synthetic save refused" }, 503);
					const current = configs.find((config) => config.instanceId === "source-b");
					if (!current) return json({ error: "Unknown synthetic instance" }, 404);
					const updated = {
						...current,
						...(request.body as object),
						updatedAt: "2026-10-25T12:01:00Z",
					};
					configs = configs.map((config) => (config.instanceId === "source-b" ? updated : config));
					if (saveAckGate) await saveAckGate.promise;
					return json(updated);
				}
				if (url === "/api/queue-cleaner/configs/source-b" && request.method === "DELETE") {
					configs = configs.filter((config) => config.instanceId !== "source-b");
					return json(null, 204);
				}
				if (url === "/api/queue-cleaner/scheduler/toggle") {
					if (!schedulerRefused) schedulerRunning = false;
					return json(
						schedulerRefused
							? { error: "Synthetic private scheduler details" }
							: { running: false },
						schedulerRefused ? 503 : 200,
					);
				}
				throw new Error(`Unexpected synthetic request ${request.method} ${url}`);
			})();
			active.add(task);
			void task.then(
				() => active.delete(task),
				() => active.delete(task),
			);
			return task;
		}),
	);
});
afterEach(async () => {
	gate?.release();
	configReadGate?.release();
	saveAckGate?.release();
	await act(async () => {
		await Promise.allSettled([...active]);
	});
	await waitFor(() =>
		expect(
			clients
				.flatMap((client) => client.getMutationCache().getAll())
				.some((mutation) => mutation.state.status === "pending"),
		).toBe(false),
	);
	receipts.push({
		test: expect.getState().currentTestName,
		requests,
		heldWorkJoined: active.size === 0,
	});
	toast.dismiss();
	cleanup();
	clients.forEach((client) => {
		client.clear();
	});
	vi.unstubAllGlobals();
});
afterAll(() => {
	if (process.env.V4_EVIDENCE_ROOT)
		writeFileSync(
			join(process.env.V4_EVIDENCE_ROOT, "queue-cleaner-config-requests.json"),
			JSON.stringify(receipts, null, 2),
		);
});
async function show() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	clients.push(client);
	const view = render(
		<QueryClientProvider client={client}>
			<ColorThemeProvider>
				<IncognitoProvider>
					<QueueCleanerClient />
					<Toaster />
				</IncognitoProvider>
			</ColorThemeProvider>
		</QueryClientProvider>,
	);
	fireEvent.click(await screen.findByRole("button", { name: "Configuration" }));
	return { client, ...view };
}
function cards() {
	return screen
		.getAllByRole("heading", { name: "Synthetic duplicate", level: 4 })
		.map((heading) => heading.closest('[class~="group/config"]'))
		.filter((card): card is HTMLElement => card instanceof HTMLElement);
}
const interval = (card: HTMLElement) =>
	card.querySelector('input[id="config-input-check-interval"]') as HTMLInputElement;
const limit = (card: HTMLElement) =>
	card.querySelector('input[id="config-input-max-removals-per-run"]') as HTMLInputElement;

describe("maintained Queue Cleaner configuration action recovery", () => {
	it("shows effective built-ins and warns only when a Never pattern blocks the Safe phrase", async () => {
		configs = [
			{
				...fixture("source-b"),
				importPendingEnabled: true,
				autoImportEnabled: true,
				autoImportCustomPatterns: '["sample file"]',
				autoImportNeverPatterns: '["  FIXTURE REFUSAL  "]',
			},
		];
		const view = await show();
		const openSafePatterns = async () => {
			const button = await screen.findByRole("button", { name: /^Safe Patterns/ });
			fireEvent.click(button);
			return within(button.parentElement!);
		};
		const safe = await openSafePatterns();
		const neverButton = screen.getByRole("button", { name: /^Never Import/ });
		fireEvent.click(neverButton);
		const never = within(neverButton.parentElement!);
		for (const phrase of ["matched to author by id", "title mismatch", "name mismatch"]) {
			expect.soft(safe.queryByText(phrase, { exact: true })).toBeVisible();
		}
		for (const phrase of [
			"no audio files",
			"no book files",
			"bad nfo",
			"not a custom format upgrade",
			"do not improve on existing",
			"already imported",
			"couldn't find similar album",
			"match is not close enough",
		]) {
			expect.soft(never.queryByText(phrase, { exact: true })).toBeVisible();
		}

		const warning = () => screen.getByRole("status", { name: "Safe pattern conflicts" });
		expect(warning()).toHaveTextContent(/Safe pattern “sample file”.*Never pattern “sample file”/);
		expect(warning()).toHaveTextContent(/Manual Import in the ARR app/);
		const input = safe.getByPlaceholderText("Add custom pattern...");
		const addSafePattern = (value: string) => {
			fireEvent.change(input, { target: { value } });
			fireEvent.keyDown(input, { key: "Enter" });
		};
		addSafePattern(" Awaiting FIXTURE REFUSAL review ");
		addSafePattern("sample");
		addSafePattern("fixture.*refusal");
		expect(warning()).toHaveTextContent(
			/Safe pattern “awaiting fixture refusal review”.*Never pattern “fixture refusal”/,
		);
		expect(warning()).not.toHaveTextContent("Safe pattern “sample”");
		expect(warning()).not.toHaveTextContent("Safe pattern “fixture.*refusal”");
		fireEvent.click(screen.getByRole("button", { name: "Reset" }));
		expect(warning()).not.toHaveTextContent("awaiting fixture refusal review");
		addSafePattern(" Awaiting FIXTURE REFUSAL review ");
		addSafePattern("sample");
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(writes()).toHaveLength(1);
		expect(writes()[0]!.body).toHaveProperty(
			"autoImportCustomPatterns",
			'["sample file","awaiting fixture refusal review","sample"]',
		);
		expect(writes()[0]!.body).not.toHaveProperty("autoImportNeverPatterns");

		view.unmount();
		await show();
		await openSafePatterns();
		expect(warning()).toHaveTextContent(/Safe pattern “sample file”.*Never pattern “sample file”/);
		expect(warning()).toHaveTextContent(
			/Safe pattern “awaiting fixture refusal review”.*Never pattern “fixture refusal”/,
		);
		expect(warning()).not.toHaveTextContent("Safe pattern “sample”");
	});

	it("loads separate auto-import lists from saved settings and preserves them through reset and save", async () => {
		configs = [
			{
				...fixture("source-b"),
				importPendingEnabled: true,
				autoImportEnabled: true,
				autoImportCustomPatterns: '["sample file"]',
				autoImportNeverPatterns: '["blocked fixture"]',
			},
		];
		const view = await show();
		async function openPatternLists() {
			const safe = await screen.findByRole("button", { name: /^Safe Patterns/ });
			const never = screen.getByRole("button", { name: /^Never Import/ });
			fireEvent.click(safe);
			fireEvent.click(never);
			return { safe: within(safe.parentElement!), never: within(never.parentElement!) };
		}

		const lists = await openPatternLists();
		expect.soft(lists.safe.queryByText("sample file")).toBeInTheDocument();
		expect.soft(lists.never.queryByText("blocked fixture")).toBeInTheDocument();
		const input = lists.safe.getByPlaceholderText("Add custom pattern...");
		const addSafePattern = () => {
			fireEvent.change(input, { target: { value: " extra fixture " } });
			fireEvent.keyDown(input, { key: "Enter" });
		};
		addSafePattern();
		expect(lists.safe.getByText("extra fixture")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Reset" }));
		expect(lists.safe.queryByText("extra fixture")).not.toBeInTheDocument();
		expect.soft(lists.safe.queryByText("sample file")).toBeInTheDocument();
		expect.soft(lists.never.queryByText("blocked fixture")).toBeInTheDocument();
		expect(writes()).toHaveLength(0);

		// A second operator updates the untouched list after this form loaded.
		configs[0]!.autoImportNeverPatterns = '["newer blocked fixture"]';
		addSafePattern();
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(writes()).toEqual([
			{
				method: "PATCH",
				url: "/api/queue-cleaner/configs/source-b",
				body: expect.objectContaining({
					autoImportCustomPatterns: '["sample file","extra fixture"]',
				}),
			},
		]);
		expect(writes()[0]!.body).not.toHaveProperty("autoImportNeverPatterns");

		view.unmount();
		await show();
		const reloaded = await openPatternLists();
		expect(reloaded.safe.getByText("sample file")).toBeInTheDocument();
		expect(reloaded.safe.getByText("extra fixture")).toBeInTheDocument();
		expect(reloaded.never.getByText("newer blocked fixture")).toBeInTheDocument();
	});

	it.each([
		{
			section: /^Safe Patterns/,
			edited: "autoImportCustomPatterns",
			untouched: "autoImportNeverPatterns",
			initial: "sample file",
		},
		{
			section: /^Never Import/,
			edited: "autoImportNeverPatterns",
			untouched: "autoImportCustomPatterns",
			initial: "blocked fixture",
		},
	] as const)(
		"preserves a refetched $untouched when only $edited changes",
		async ({ section, edited, untouched, initial }) => {
			const original = {
				...fixture("source-b"),
				importPendingEnabled: true,
				autoImportEnabled: true,
				autoImportCustomPatterns: '["sample file"]',
				autoImportNeverPatterns: '["blocked fixture"]',
			};
			configs = [original];
			await show();
			await screen.findByRole("heading", { name: original.instanceName, level: 4 });

			configs = [
				{ ...original, instanceName: "Refetched fixture", [untouched]: '["newer fixture"]' },
			];
			fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
			await screen.findByRole("heading", { name: "Refetched fixture", level: 4 });

			const button = screen.getByRole("button", { name: section });
			fireEvent.click(button);
			const input = within(button.parentElement!).getByRole("textbox");
			fireEvent.change(input, { target: { value: "local addition" } });
			fireEvent.keyDown(input, { key: "Enter" });
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await screen.findByText(/Config updated for/);

			const patches = writes().filter(({ method }) => method === "PATCH");
			expect(patches).toHaveLength(1);
			expect(patches[0]!.url).toBe("/api/queue-cleaner/configs/source-b");
			expect(patches[0]!.body).toHaveProperty(edited, JSON.stringify([initial, "local addition"]));
			expect(patches[0]!.body).not.toHaveProperty(untouched);
			expect(configs[0]![untouched]).toBe('["newer fixture"]');
		},
	);

	it("resets to the acknowledged save during its pending refresh and adopts later same-key data", async () => {
		configs = [
			{
				...fixture("source-b"),
				// Match the PATCH fixture so the later GET updates the mounted card.
				updatedAt: "2026-10-25T12:01:00Z",
				importPendingEnabled: true,
				autoImportEnabled: true,
				autoImportCustomPatterns: '["original"]',
				autoImportNeverPatterns: '["untouched"]',
			},
		];
		await show();
		const addSafe = async (value: string) => {
			const toggle = await screen.findByRole("button", { name: /^Safe Patterns/ });
			const list = within(toggle.parentElement!);
			if (!list.queryByPlaceholderText("Add custom pattern...")) fireEvent.click(toggle);
			const input = list.getByPlaceholderText("Add custom pattern...");
			fireEvent.change(input, { target: { value } });
			fireEvent.keyDown(input, { key: "Enter" });
		};
		const save = () => screen.getByRole("button", { name: "Save" });
		const reset = () => screen.getByRole("button", { name: "Reset" });
		await addSafe("first save");
		configReadGate = deferred();
		fireEvent.click(save());
		await screen.findByText(/Config updated for/);
		await waitFor(() =>
			expect(
				requests.filter((r) => r.url === "/api/queue-cleaner/configs" && r.method === "GET"),
			).toHaveLength(2),
		);
		expect(reset()).toBeDisabled();
		await addSafe("discard this");
		fireEvent.click(reset());
		expect.soft(screen.queryByText("first save")).toBeInTheDocument();
		expect(screen.queryByText("discard this")).not.toBeInTheDocument();
		await addSafe("second save");
		fireEvent.click(save());
		await waitFor(() => expect(writes()).toHaveLength(2));
		expect(writes()[1]!.body).toHaveProperty(
			"autoImportCustomPatterns",
			'["original","first save","second save"]',
		);
		expect(writes()[1]!.body).not.toHaveProperty("autoImportNeverPatterns");
		expect(configs[0]!.autoImportCustomPatterns).toBe('["original","first save","second save"]');

		await waitFor(() => expect(save()).toBeDisabled());
		await addSafe("discard again");
		configs = [
			{
				...configs[0]!,
				instanceName: "Latest response",
				autoImportCustomPatterns: '["remote entry"]',
			},
		];
		configReadGate.release();
		await screen.findByRole("heading", { name: "Latest response", level: 4 });
		expect(screen.getByText("discard again")).toBeInTheDocument();
		fireEvent.click(reset());
		expect(screen.getByText("remote entry")).toBeInTheDocument();
		expect(screen.queryByText("discard again")).not.toBeInTheDocument();
		expect(writes()).toHaveLength(2);
	});

	it.each(["2026-10-25T12:01:00Z", "2026-10-25T12:02:00Z"])(
		"retains an intervening GET at %s when a save acknowledgment arrives late",
		async (updatedAt) => {
			configs = [
				{
					...fixture("source-b"),
					importPendingEnabled: true,
					autoImportEnabled: true,
					autoImportCustomPatterns: '["original"]',
					updatedAt: "2026-10-25T12:01:00Z",
				},
			];
			await show();
			await waitFor(() => expect(cards()).toHaveLength(1));
			fireEvent.click(screen.getByRole("button", { name: /^Never Import/ }));
			const neverInput = screen.getByPlaceholderText("Add pattern to block...");
			fireEvent.change(neverInput, { target: { value: "saved block" } });
			fireEvent.keyDown(neverInput, { key: "Enter" });
			saveAckGate = deferred();
			fireEvent.click(screen.getByRole("button", { name: "Save" }));
			await waitFor(() => expect(configs[0]!.autoImportNeverPatterns).toBe('["saved block"]'));
			const sameTimestamp = updatedAt === configs[0]!.updatedAt;
			configs = [
				{
					...configs[0]!,
					instanceName: "Newer revision",
					updatedAt,
					autoImportCustomPatterns: '["newer value"]',
					autoImportNeverPatterns: sameTimestamp ? null : '["newer block"]',
				},
			];
			fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
			const heading = await screen.findByRole("heading", { name: "Newer revision", level: 4 });
			const card = heading.closest<HTMLElement>('[class~="group/config"]')!;
			configReadGate = deferred();
			saveAckGate.release();
			await screen.findByText(/Config updated for/);
			await waitFor(() =>
				expect(
					requests.filter((r) => r.url === "/api/queue-cleaner/configs" && r.method === "GET"),
				).toHaveLength(3),
			);
			fireEvent.change(interval(card), { target: { value: "20" } });
			fireEvent.click(within(card).getByRole("button", { name: "Reset" }));
			fireEvent.click(within(card).getByRole("button", { name: /^Safe Patterns/ }));
			expect(within(card).getByText("newer value")).toBeInTheDocument();
			expect(within(card).queryByText("original")).not.toBeInTheDocument();
			if (!within(card).queryByPlaceholderText("Add pattern to block...")) {
				fireEvent.click(within(card).getByRole("button", { name: /^Never Import/ }));
			}
			expect(
				within(card).getByText(sameTimestamp ? "saved block" : "newer block"),
			).toBeInTheDocument();
		},
	);

	it.each([12, "12"])("keeps the whitelist input focused while editing rule ID %j", async (id) => {
		const rules = [
			{ id: 12, type: "tracker", pattern: "numeric" },
			{ id: "12", type: "tracker", pattern: "string" },
		];
		configs = [
			{ ...fixture("source-b"), whitelistEnabled: true, whitelistPatterns: JSON.stringify(rules) },
		];
		await show();
		const initial = typeof id === "number" ? "numeric" : "string";
		const input = await screen.findByDisplayValue(initial);
		input.focus();
		for (const value of [`${initial}a`, `${initial}ab`]) {
			fireEvent.change(input, { target: { value } });
			expect(screen.getByDisplayValue(value)).toBe(input);
			expect(input).toHaveFocus();
		}
		expect(writes()).toHaveLength(0);
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(JSON.parse(configs[0]!.whitelistPatterns!)).toEqual(
			rules.map((rule) => (rule.id === id ? { ...rule, pattern: `${initial}ab` } : rule)),
		);
	});

	it("saves an unrelated edit without rewriting a disabled legacy whitelist", async () => {
		configs = [
			{ ...fixture("source-b"), whitelistEnabled: false, whitelistPatterns: '["legacy"]' },
		];
		await show();
		await waitFor(() => expect(cards()).toHaveLength(1));
		const card = cards()[0]!;
		fireEvent.change(interval(card), { target: { value: "17" } });
		fireEvent.click(within(card).getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(writes()[0]!.body).not.toHaveProperty("whitelistPatterns");
		expect(configs[0]!.whitelistPatterns).toBe('["legacy"]');
	});

	it("preserves an unreadable whitelist through an unrelated save until explicitly replaced", async () => {
		const saved = '{"legacy":true}';
		configs = [{ ...fixture("source-b"), whitelistEnabled: true, whitelistPatterns: saved }];
		await show();
		await screen.findByText(/The saved whitelist could not be read/);
		const card = cards()[0]!;
		fireEvent.change(interval(card), { target: { value: "17" } });
		fireEvent.click(within(card).getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(writes()[0]!.body).not.toHaveProperty("whitelistPatterns");
		expect(configs[0]!.whitelistPatterns).toBe(saved);
		fireEvent.click(screen.getByRole("button", { name: "Replace whitelist" }));
		fireEvent.change(screen.getByPlaceholderText("Enter pattern..."), {
			target: { value: "protected" },
		});
		expect(writes()).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(writes()).toHaveLength(2));
		expect(JSON.parse(configs[0]!.whitelistPatterns!)).toMatchObject([
			{ type: "tracker", pattern: "protected" },
		]);
	});

	it("clears the last never-import entry without resubmitting a malformed saved safe list", async () => {
		configs = [
			{
				...fixture("source-b"),
				importPendingEnabled: true,
				autoImportEnabled: true,
				autoImportCustomPatterns: '[{"pattern":"legacy object"}]',
				autoImportNeverPatterns: '["blocked fixture"]',
			},
		];
		await show();
		fireEvent.click(await screen.findByRole("button", { name: /^Safe Patterns/ }));
		expect(screen.getByText(/This saved list could not be read/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /^Never Import/ }));
		fireEvent.click(within(screen.getByText("blocked fixture")).getByRole("button"));
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText(/Config updated for/);
		expect(writes()).toHaveLength(1);
		expect(writes()[0]!.body).toHaveProperty("autoImportNeverPatterns", null);
		expect(writes()[0]!.body).not.toHaveProperty("autoImportCustomPatterns");
		expect(configs[0]!.autoImportCustomPatterns).toBe('[{"pattern":"legacy object"}]');
	});

	// Catches wrong same-named source creation and duplicate held create submissions.
	it("M1 creates only the chosen unconfigured source and reads the returned config without a duplicate", async () => {
		configs = [fixture("source-a")];
		await show();
		const button = await screen.findByRole("button", { name: "Configure" });
		gate = deferred();
		fireEvent.click(button);
		await waitFor(() => expect(writes()).toHaveLength(1));
		await waitFor(() => expect(button).toBeDisabled());
		fireEvent.click(button);
		expect(writes()).toEqual([
			{ url: "/api/queue-cleaner/configs", method: "POST", body: { instanceId: "source-b" } },
		]);
		await act(async () => {
			gate!.release();
		});
		await waitFor(() => expect(cards()).toHaveLength(2));
		expect(configs.find((config) => config.instanceId === "source-a")).toEqual(fixture("source-a"));
		expect(writes()).toHaveLength(1);
	});

	it("M1 refused save preserves chosen-source draft; explicit save/readback and confirmed delete affect only it", async () => {
		await show();
		await waitFor(() => expect(cards()).toHaveLength(2));
		let card = cards()[1]!;
		fireEvent.change(interval(card), { target: { value: "17" } });
		fireEvent.change(limit(card), { target: { value: "3" } });
		fireEvent.click(within(card).getAllByRole("switch")[1]!);
		gate = deferred();
		saveRefused = true;
		const save = within(card).getByRole("button", { name: "Save" });
		fireEvent.click(save);
		await waitFor(() => expect(writes()).toHaveLength(1));
		await waitFor(() => expect(save).toBeDisabled());
		fireEvent.click(save);
		expect(writes()).toHaveLength(1);
		expect(writes()[0]).toMatchObject({
			url: "/api/queue-cleaner/configs/source-b",
			method: "PATCH",
			body: {
				intervalMins: 17,
				maxRemovalsPerRun: 3,
				dryRunMode: true,
				removeFromClient: false,
				lastSeedProtection: true,
			},
		});
		await act(async () => {
			gate!.release();
		});
		await screen.findByText("Synthetic save refused");
		expect(interval(card)).toHaveValue(17);
		expect(limit(card)).toHaveValue(3);
		await waitFor(() => expect(save).toBeEnabled());
		saveRefused = false;
		gate = null;
		fireEvent.click(save);
		await screen.findByText(/Config updated for/);
		await waitFor(() => {
			card = cards()[1]!;
			expect(within(card).getByRole("button", { name: "Save" })).toBeDisabled();
		});
		expect(interval(card)).toHaveValue(17);
		fireEvent.click(within(card).getByRole("button", { name: "Delete" }));
		expect(writes()).toHaveLength(2);
		fireEvent.click(within(card).getByRole("button", { name: "Confirm Delete?" }));
		await screen.findByRole("button", { name: "Configure" });
		expect(writes().map(({ url, method }) => ({ url, method }))).toEqual([
			{ url: "/api/queue-cleaner/configs/source-b", method: "PATCH" },
			{ url: "/api/queue-cleaner/configs/source-b", method: "PATCH" },
			{ url: "/api/queue-cleaner/configs/source-b", method: "DELETE" },
		]);
		expect(configs).toEqual([fixture("source-a")]);
	});

	it("M2 held scheduler toggle reports the actual response; later refusal stays generic without hidden replay", async () => {
		await show();
		const button = await screen.findByRole("button", { name: "Toggle" });
		gate = deferred();
		fireEvent.click(button);
		await waitFor(() => expect(writes()).toHaveLength(1));
		await waitFor(() => expect(button).toBeDisabled());
		fireEvent.click(button);
		expect(writes()).toHaveLength(1);
		await act(async () => {
			gate!.release();
		});
		await screen.findByText("Scheduler stopped");
		await waitFor(() => expect(screen.getByRole("button", { name: "Toggle" })).toBeEnabled());
		gate = null;
		schedulerRefused = true;
		fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
		await screen.findByText("Failed to toggle scheduler");
		expect(screen.queryByText("Synthetic private scheduler details")).not.toBeInTheDocument();
		expect(writes()).toEqual([
			{ url: "/api/queue-cleaner/scheduler/toggle", method: "POST", body: {} },
			{ url: "/api/queue-cleaner/scheduler/toggle", method: "POST", body: {} },
		]);
		expect(configs).toEqual([fixture("source-a"), fixture("source-b")]);
	});
});
