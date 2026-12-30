import type { DeploymentPreview } from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncognitoProvider, useIncognitoMode } from "../../../../contexts/IncognitoContext";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import { BulkDeploymentModal } from "../bulk-deployment-modal";

let client: QueryClient;
const instances = ["a", "b", "blocked", "excluded"].map((id) => ({
	instanceId: id,
	instanceLabel: `Instance ${id}`,
	instanceType: "RADARR",
}));
function response(body: unknown) {
	return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}
function preview(instanceId: string): DeploymentPreview {
	return {
		templateId: "template-a",
		templateName: "Bulk template",
		instanceId,
		instanceLabel: `Instance ${instanceId}`,
		instanceServiceType: "RADARR",
		executionToken:
			instanceId === "a"
				? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
				: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		summary: {
			totalItems: 1,
			newCustomFormats: 1,
			updatedCustomFormats: 0,
			deletedCustomFormats: 0,
			skippedCustomFormats: 0,
			totalConflicts: 0,
			unresolvedConflicts: 0,
			unmatchedCustomFormats: 0,
			orphanedCustomFormats: 0,
		},
		customFormats: [
			{
				trashId: "cf-a",
				name: "Format A",
				action: "create",
				defaultScore: 100,
				scoreOverride: 100,
				templateData: { name: "Format A", specifications: [] },
				hasConflicts: false,
				conflicts: [],
			},
		],
		unmatchedCustomFormats: [],
		orphanedCustomFormats: [],
		namingChanges: [],
		canDeploy: instanceId !== "blocked",
		requiresConflictResolution: false,
		instanceReachable: instanceId !== "blocked",
		warnings: [],
	};
}
afterEach(async () => {
	cleanup();
	await client?.cancelQueries();
	client?.clear();
	vi.unstubAllGlobals();
	localStorage.clear();
});

// Template Stats rebuilds the instance array when privacy changes, including
// when a different tab changes the preference.
function Parent({
	onClose,
	onDeploySuccess,
}: {
	onClose: () => void;
	onDeploySuccess: () => void;
}) {
	const [incognito] = useIncognitoMode();
	return (
		<BulkDeploymentModal
			open
			templateId="template-a"
			instances={instances.map((i) => ({ ...i }))}
			templateName={incognito ? "Masked" : "Bulk template"}
			onClose={onClose}
			onDeploySuccess={onDeploySuccess}
		/>
	);
}
describe("bulk deployment rendered transport", () => {
	it.each(["each", "all", "changed"])(
		"submits only selected tokens with %s strategies through a privacy change, preserving mixed outcomes without duplicate submission",
		async (mode) => {
			let releasePreview!: (r: Response) => void, releaseExecute!: (r: Response) => void;
			const heldPreview = new Promise<Response>((resolve) => {
				releasePreview = resolve;
			});
			const heldExecute = new Promise<Response>((resolve) => {
				releaseExecute = resolve;
			});
			const executions: RequestInit[] = [];
			const previewIds: string[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init: RequestInit) => {
					if (url === "/api/trash-guides/deployment/preview") {
						const { instanceId } = JSON.parse(String(init.body));
						previewIds.push(instanceId);
						return instanceId === "b" && previewIds.filter((id) => id === "b").length === 1
							? heldPreview
							: response({ success: true, data: preview(instanceId) });
					}
					if (url === "/api/trash-guides/deployment/execute-bulk") {
						executions.push(init);
						return heldExecute;
					}
					throw new Error(`Unexpected request ${url}`);
				}),
			);
			const onClose = vi.fn(),
				onDeploySuccess = vi.fn();
			client = new QueryClient({
				defaultOptions: {
					queries: { retry: false, gcTime: Infinity },
					mutations: { retry: false },
				},
			});
			render(
				<QueryClientProvider client={client}>
					<ColorThemeProvider>
						<IncognitoProvider>
							<Parent onClose={onClose} onDeploySuccess={onDeploySuccess} />
						</IncognitoProvider>
					</ColorThemeProvider>
				</QueryClientProvider>,
			);
			const outcome = {
				success: false,
				result: {
					templateId: "template-a",
					templateName: "Bulk template",
					totalInstances: 2,
					successfulInstances: 0,
					failedInstances: 1,
					uncertainInstances: 1,
					results: [
						{
							instanceId: "a",
							instanceLabel: "Instance a",
							success: false,
							status: "FAILED",
							customFormatsCreated: 0,
							customFormatsUpdated: 0,
							customFormatsSkipped: 0,
							errors: ["Rejected format"],
							details: { created: [], updated: [], failed: ["cf-a"] },
						},
						{
							instanceId: "b",
							instanceLabel: "Instance b",
							success: false,
							status: "UNCERTAIN",
							customFormatsCreated: 0,
							customFormatsUpdated: 0,
							customFormatsSkipped: 0,
							errors: ["Reconcile upstream state"],
							details: { created: [], updated: [], failed: ["cf-a"] },
						},
					],
				},
			};
			try {
				await waitFor(() => expect(previewIds).toHaveLength(4));
				expect(screen.getByRole("button", { name: "Loading Previews..." })).toBeDisabled();
				expect(executions).toEqual([]);
				await act(async () => {
					releasePreview(response({ success: true, data: preview("b") }));
					await heldPreview;
				});
				await waitFor(() =>
					expect(screen.getByRole("button", { name: "Deploy to 3 Instances" })).toBeEnabled(),
				);
				const excluded = screen.getByText("Instance excluded").parentElement!;
				fireEvent.click(within(excluded).getByRole("checkbox"));
				if (mode !== "all") {
					fireEvent.keyDown(
						within(screen.getByText("Instance a").parentElement!).getByRole("button", {
							name: "Notify",
						}),
						{ key: "ArrowDown" },
					);
					fireEvent.click(await screen.findByRole("menuitem", { name: "Manual" }));
				}
				if (mode === "each") {
					fireEvent.keyDown(
						within(screen.getByText("Instance b").parentElement!).getByRole("button", {
							name: "Notify",
						}),
						{ key: "ArrowDown" },
					);
					fireEvent.click(await screen.findByRole("menuitem", { name: "Auto-sync" }));
				} else {
					fireEvent.click(
						screen.getByTitle(mode === "changed" ? "Set all to Auto-sync" : "Set all to Manual"),
					);
				}
				act(() => {
					window.dispatchEvent(
						new StorageEvent("storage", { key: "arr-dashboard-incognito-mode", newValue: "true" }),
					);
				});
				expect(screen.getByText("Instance 4")).toBeInTheDocument();
				expect(
					within(screen.getByText("Instance 4").parentElement!).getByRole("checkbox"),
				).not.toBeChecked();
				fireEvent.click(screen.getByRole("button", { name: "Deploy to 2 Instances" }));
				await waitFor(() => expect(executions).toHaveLength(1));
				expect(executions[0]).toMatchObject({ method: "POST", credentials: "include" });
				expect(JSON.parse(String(executions[0]?.body))).toEqual({
					templateId: "template-a",
					instanceIds: ["a", "b"],
					executionTokens: {
						a: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
						b: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					},
					instanceSyncStrategies: {
						a: mode === "changed" ? "auto" : "manual",
						b: mode === "all" ? "manual" : "auto",
					},
				});
				expect(screen.getByRole("button", { name: /Deploying to 2 Instances/ })).toBeDisabled();
				fireEvent.click(screen.getByRole("button", { name: /Deploying to 2 Instances/ }));
				expect(executions).toHaveLength(1);
				await act(async () => {
					releaseExecute(response(outcome));
					await heldExecute;
				});
				await screen.findByText("Deployment Partially Failed");
				expect(screen.getByText("Deployment Result Uncertain")).toBeVisible();
				expect(screen.getByRole("button", { name: /Deploy/ })).toBeDisabled();
				fireEvent.click(screen.getByRole("button", { name: /Deploy/ }));
				expect(executions).toHaveLength(1);
				expect(onDeploySuccess).not.toHaveBeenCalled();
				expect(onClose).not.toHaveBeenCalled();
			} finally {
				await act(async () => {
					releasePreview(response({ success: true, data: preview("b") }));
					releaseExecute(response(outcome));
					await Promise.all([heldPreview, heldExecute]);
				});
			}
		},
	);
});

it("keeps exclusions by ID on refresh, leaves new targets unchecked and resets only for a new dialog", async () => {
	client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
	const seen: string[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		seen.push(url);
		const { templateId, instanceId } = JSON.parse(String(init.body));
		return response({ success: true, data: { ...preview(instanceId), templateId } });
	});
	const view = (ids: string[], open = true, templateId = "template-a") => (
		<QueryClientProvider client={client}>
			<ColorThemeProvider>
				<IncognitoProvider>
					<BulkDeploymentModal
						open={open}
						templateId={templateId}
						instances={ids.map((id) => ({
							instanceId: id,
							instanceLabel: `Vault ${id}`,
							instanceType: "RADARR",
						}))}
						onClose={vi.fn()}
					/>
				</IncognitoProvider>
			</ColorThemeProvider>
		</QueryClientProvider>
	);
	const checkbox = (id: string) =>
		within(screen.getByText(`Vault ${id}`).parentElement!).getByRole("checkbox");
	const { rerender } = render(view(["a", "b"]));
	await screen.findByRole("button", { name: "Deploy to 2 Instances" });
	fireEvent.click(checkbox("b"));
	rerender(view(["b", "c", "a"]));
	expect(checkbox("b")).not.toBeChecked();
	expect(checkbox("c")).not.toBeChecked();
	expect(checkbox("a")).toBeChecked();
	rerender(view(["b", "c", "a"], false));
	expect(screen.queryByRole("dialog")).toBeNull();
	rerender(view(["a", "b"]));
	expect(checkbox("b")).toBeChecked();
	fireEvent.click(checkbox("b"));
	rerender(view(["b", "a"], true, "template-b"));
	expect(checkbox("b")).toBeChecked();
	await screen.findByRole("button", { name: "Deploy to 2 Instances" });
	expect(new Set(seen)).toEqual(new Set(["/api/trash-guides/deployment/preview"]));
});
