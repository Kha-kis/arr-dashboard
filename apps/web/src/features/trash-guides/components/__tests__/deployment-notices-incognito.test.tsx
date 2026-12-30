import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { IncognitoProvider, useIncognitoMode } from "../../../../contexts/IncognitoContext";
import {
	useUpdateSyncStrategy,
	useBulkUpdateSyncStrategy,
	useUnlinkTemplateFromInstance,
} from "../../../../hooks/api/useDeploymentPreview";
import {
	useCreateSyncSchedule,
	useDeleteSyncSchedule,
	useUpdateSyncSchedule,
} from "../../../../hooks/api/useSyncSchedules";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
function wrapper({ children }: { children: ReactNode }) {
	return (
		<QueryClientProvider client={client}>
			<IncognitoProvider>{children}</IncognitoProvider>
		</QueryClientProvider>
	);
}
function VisibleNotice({ content }: { content: ReactNode }) {
	const [hidden, setHidden] = useIncognitoMode();
	return (
		<>
			<button type="button" onClick={() => setHidden(!hidden)}>
				Privacy
			</button>
			{content}
		</>
	);
}
const target = { templateId: "plan-1", instanceId: "second" };
function useCommands() {
	const unlink = useUnlinkTemplateFromInstance(),
		single = useUpdateSyncStrategy(),
		bulk = useBulkUpdateSyncStrategy();
	const create = useCreateSyncSchedule(),
		update = useUpdateSyncSchedule(),
		remove = useDeleteSyncSchedule();
	return {
		unlink: () => unlink.mutate(target),
		single: () => single.mutate({ ...target, syncStrategy: "manual" }),
		bulk: () => bulk.mutate({ templateId: target.templateId, syncStrategy: "manual" }),
		create: () => create.mutate({ ...target, frequency: "DAILY" }),
		update: () => update.mutate({ id: "link", payload: { frequency: "WEEKLY" } }),
		remove: () => remove.mutate("link"),
	};
}
afterEach(() => {
	cleanup();
	client.clear();
	localStorage.clear();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});
it.each(["unlink", "single", "bulk", "create", "update", "remove", "success"] as const)(
	"keeps the %s deployment notice private through toggles without replaying the request",
	async (op) => {
		const success = op === "success";
		const message = "Vault Template unlinked from North Vault";
		const fetcher = vi.fn(
			async () =>
				new Response(JSON.stringify({ message, success, data: target }), {
					status: success ? 200 : 400,
					headers: { "Content-Type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", fetcher);
		const { result } = renderHook(useCommands, { wrapper });
		act(() => result.current[op === "success" ? "unlink" : op]());
		const notify = success ? toast.success : toast.error;
		await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(toast.error.mock.calls.length + toast.success.mock.calls.length).toBe(1);
		const [body, options] = notify.mock.calls[0]!;
		localStorage.setItem("arr-dashboard-incognito-mode", "true");
		const { container } = render(
			<VisibleNotice
				content={
					<>
						{body}
						{options?.description}
					</>
				}
			/>,
			{ wrapper },
		);
		expect(container.innerHTML).not.toContain("Vault");
		expect(container.textContent).toMatch(success ? /Template unlinked/ : /Failed/);
		const toggle = screen.getByRole("button", { name: "Privacy" });
		fireEvent.click(toggle);
		expect(container.textContent).toContain(message);
		fireEvent.click(toggle);
		expect(container.innerHTML).not.toContain("Vault");
		expect(fetcher).toHaveBeenCalledTimes(1);
		if (success)
			expect(fetcher).toHaveBeenCalledWith(
				"/api/trash-guides/deployment/unlink",
				expect.objectContaining({ method: "DELETE", body: JSON.stringify(target) }),
			);
	},
);
