import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { afterEach, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../contexts/IncognitoContext";
import { useLogoutMutation } from "../../../hooks/api/useAuth";
import { authKeys } from "../../../lib/query-keys";
import { ColorThemeProvider } from "../../../providers/color-theme-provider";
import { Dialog } from "../../ui/dialog";
import { Toaster, toast } from "../../ui/toast";
import { TopBar } from "../topbar";

const { clientReplace, navigateToSignedOutPage } = vi.hoisted(() => ({
	clientReplace: vi.fn(),
	navigateToSignedOutPage: vi.fn(),
}));
vi.mock("next/navigation", () => ({
	usePathname: () => "/dashboard",
	useRouter: () => ({ replace: clientReplace }),
}));
vi.mock("../../../lib/auth-navigation", () => ({ navigateToSignedOutPage }));

let client: QueryClient;
afterEach(() => {
	toast.dismiss();
	cleanup();
	client?.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	onlineManager.setOnline(true);
});

it("shares one sign-out request between simultaneous controls in the same document", async () => {
	client = new QueryClient();
	let settle: (response: Response) => void = () => {};
	const pending = new Promise<Response>((resolve) => {
		settle = resolve;
	});
	const fetch = vi.fn(async () => (await pending).clone());
	vi.stubGlobal("fetch", fetch);
	const { result } = renderHook(() => [useLogoutMutation(), useLogoutMutation()] as const, {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	let requests: Promise<unknown>[] = [];
	try {
		act(() => {
			requests = result.current.map((control) => control.mutateAsync());
		});
		await waitFor(() => {
			expect(result.current.every((control) => control.isPending)).toBe(true);
		});
	} finally {
		await act(async () => {
			settle(
				new Response(JSON.stringify({ code: "SESSION_REVOCATION_UNCONFIRMED" }), {
					status: 503,
					headers: { "content-type": "application/json" },
				}),
			);
			await Promise.all(requests);
		});
	}
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(navigateToSignedOutPage).toHaveBeenCalledExactlyOnceWith("revocation-unconfirmed");
});

it.each(["confirmed", "generic", "transport", "unconfirmed"] as const)(
	"preserves the outcome of a %s logout",
	async (kind) => {
		localStorage.clear();
		client = new QueryClient({
			defaultOptions: {
				queries: { retry: false, gcTime: 0 },
				mutations: { retry: 2, retryDelay: 0 },
			},
		});
		const user = { id: "synthetic-owner", username: "Synthetic owner" };
		client.setQueryData(authKeys.currentUser, user);
		client.setQueryDefaults(["synthetic-protected"], { gcTime: Number.POSITIVE_INFINITY });
		client.setQueryData(["synthetic-protected"], "cached private data");
		let resolveOldUser = (_user: typeof user) => {};
		let oldUserRead: Promise<unknown> | undefined;
		if (kind === "unconfirmed") {
			oldUserRead = client
				.fetchQuery({
					queryKey: authKeys.currentUser,
					queryFn: () =>
						new Promise<typeof user>((resolve) => {
							resolveOldUser = resolve;
						}),
				})
				.catch(() => {});
		}
		let acknowledge: (response: Response) => void = () => {};
		const pending = new Promise<Response>((resolve) => {
			acknowledge = resolve;
		});
		let requests = 0;
		let deliberateSecondAttempt = false;
		const fetch = vi.fn(async (path: string, options: RequestInit) => {
			expect(path).toBe("/auth/logout");
			expect(options.method).toBe("POST");
			requests++;
			if (deliberateSecondAttempt) return pending;
			if (kind === "confirmed") return new Response(null, { status: 204 });
			if (kind === "transport") throw new TypeError("Synthetic transport failure");
			const body =
				kind === "unconfirmed"
					? {
							error: "Session revocation could not be confirmed",
							code: "SESSION_REVOCATION_UNCONFIRMED",
						}
					: { error: "Synthetic logout unavailable" };
			return new Response(JSON.stringify(body), {
				status: 503,
				headers: { "content-type": "application/json" },
			});
		});
		vi.stubGlobal("fetch", fetch);
		vi.stubGlobal(
			"matchMedia",
			vi.fn(() => ({
				matches: true,
				addListener() {},
				removeListener() {},
				addEventListener() {},
				removeEventListener() {},
			})),
		);
		navigateToSignedOutPage.mockImplementation(() => {
			expect(client.getQueryData(authKeys.currentUser)).toBeNull();
		});
		render(
			<QueryClientProvider client={client}>
				<ThemeProvider forcedTheme="dark">
					<ColorThemeProvider>
						<IncognitoProvider>
							<Dialog>
								<TopBar />
							</Dialog>
							<Toaster />
						</IncognitoProvider>
					</ColorThemeProvider>
				</ThemeProvider>
			</QueryClientProvider>,
		);

		if (kind === "transport") onlineManager.setOnline(false);
		fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
		if (kind === "unconfirmed") {
			await waitFor(() =>
				expect(navigateToSignedOutPage).toHaveBeenCalledExactlyOnceWith("revocation-unconfirmed"),
			);
			await screen.findByRole("link", { name: "Sign in" });
			await act(async () => {
				resolveOldUser(user);
				await oldUserRead;
			});
			expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
			expect(client.getQueryData(authKeys.currentUser)).toBeNull();
			expect(client.getQueryData(["synthetic-protected"])).toBeUndefined();
			expect(requests).toBe(1);
			expect(clientReplace).not.toHaveBeenCalled();
			return;
		}

		if (kind === "confirmed") {
			await waitFor(() =>
				expect(navigateToSignedOutPage).toHaveBeenCalledExactlyOnceWith("confirmed"),
			);
			await screen.findByRole("link", { name: "Sign in" });
			expect(requests).toBe(1);
			expect(client.getQueryData(authKeys.currentUser)).toBeNull();
			expect(client.getQueryData(["synthetic-protected"])).toBeUndefined();
			return;
		}
		await screen.findByText("Sign out could not be confirmed. Please try again.");
		expect(screen.queryByText("Synthetic logout unavailable")).not.toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled());
		expect(requests).toBe(1);
		expect(client.getQueryData(authKeys.currentUser)).toEqual(user);
		expect(navigateToSignedOutPage).not.toHaveBeenCalled();
		expect(clientReplace).not.toHaveBeenCalled();
		await act(async () => onlineManager.setOnline(true));
		expect(requests).toBe(1);

		deliberateSecondAttempt = true;
		fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Signing out..." })).toBeDisabled(),
		);
		expect(requests).toBe(2);
		expect(navigateToSignedOutPage).not.toHaveBeenCalled();
		// The retry can receive a 204 without any context from the first request.
		await act(async () => acknowledge(new Response(null, { status: 204 })));
		await waitFor(() =>
			expect(navigateToSignedOutPage).toHaveBeenCalledExactlyOnceWith("revocation-unconfirmed"),
		);
		expect(client.getQueryData(authKeys.currentUser)).toBeNull();
		expect(clientReplace).not.toHaveBeenCalled();
		expect(requests).toBe(2);
	},
);
