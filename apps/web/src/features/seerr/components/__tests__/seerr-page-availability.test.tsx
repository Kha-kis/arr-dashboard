import type {
	SeerrDiscoverResponse,
	SeerrPageResult,
	SeerrRequest,
	ServiceInstanceSummary,
} from "@arr/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { seerrKeys } from "../../../../lib/query-keys";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import { DiscoverClient } from "../../../discover/components/discover-client";
import { RequestsClient } from "../requests-client";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));

const connection: ServiceInstanceSummary = {
	id: "owned-seerr",
	service: "seerr",
	label: "Synthetic owned Seerr",
	baseUrl: "https://seerr.invalid",
	externalUrl: null,
	enabled: true,
	isDefault: true,
	hasApiKey: true,
	hasHttpAuth: false,
	storageGroupId: null,
	hasLocalFilesystemAccess: false,
	pathPrefix: null,
	identity: {
		status: "unverified",
		kind: null,
		fingerprint: null,
		verifiedAt: null,
		lastCheckedAt: null,
	},
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	tags: [],
};
const secondConnection = {
	...connection,
	id: "owned-second-seerr",
	label: "Synthetic second Seerr",
	isDefault: false,
};
const requests: SeerrPageResult<SeerrRequest> = {
	pageInfo: { pages: 1, pageSize: 50, results: 1, page: 1 },
	results: [
		{
			id: 41,
			status: 1,
			type: "movie",
			is4k: false,
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			media: {
				id: 51,
				tmdbId: 61,
				mediaType: "movie",
				status: 2,
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
				title: "Synthetic pending movie",
			},
			requestedBy: {
				id: 71,
				displayName: "Synthetic requester",
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
				permissions: 0,
				requestCount: 1,
				userType: 1,
			},
			seasons: [],
		},
	],
};
const discovery: SeerrDiscoverResponse = {
	page: 1,
	totalPages: 1,
	totalResults: 1,
	results: [{ id: 81, mediaType: "movie", title: "Synthetic discover movie", genreIds: [] }],
};
const counts = {
	total: 1,
	movie: 1,
	tv: 0,
	pending: 1,
	approved: 0,
	declined: 0,
	processing: 0,
	available: 0,
};
const status = {
	version: "1.0.0",
	commitTag: "synthetic",
	updateAvailable: false,
	commitsBehind: 0,
};
const privateDiagnostic = "private-provider-detail https://private.invalid synthetic-secret";
const unavailableMessage = "Unable to verify Seerr connections. Retry to check again.";
const cachedMessage =
	"Seerr connections could not be verified. Showing last-known connections; availability may have changed.";
let clients: QueryClient[] = [];
let serviceRead: () => Promise<Response>;
let countRead: (url: string) => Promise<Response>;
let reads: { url: string; method: string; body: unknown }[];
let unexpected: string[];

function response(data: unknown, statusCode = 200) {
	return new Response(JSON.stringify(data), {
		status: statusCode,
		headers: { "content-type": "application/json" },
	});
}

function deferConnectionRead() {
	let resolve!: (value: Response) => void;
	const pending = new Promise<Response>((done) => {
		resolve = done;
	});
	serviceRead = () => pending;
	return resolve;
}

beforeEach(() => {
	localStorage.clear();
	reads = [];
	unexpected = [];
	serviceRead = async () => response({ services: [] });
	countRead = async () => response(counts);
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		reads.push({ url, method, body: init?.body });
		if (method !== "GET" || init?.body !== undefined) {
			unexpected.push(`${method} ${url}`);
			return response({ error: "Unexpected mutation" }, 500);
		}
		if (url === "/api/services") return serviceRead();
		for (const instance of [connection, secondConnection]) {
			if (url === `/api/seerr/requests/${instance.id}/count`) return countRead(url);
			if (url === `/api/seerr/status/${instance.id}`) return response(status);
			if (url === `/api/seerr/status/${instance.id}/health`) return response({ status: "healthy" });
			if (url === `/api/seerr/requests/${instance.id}?filter=pending&sort=added&take=50`) {
				return response(requests);
			}
		}
		if (url === "/api/seerr/discover/owned-seerr/genres/movie") return response([]);
		if (
			[
				"/api/seerr/discover/owned-seerr/trending?page=1",
				"/api/seerr/discover/owned-seerr/movies?page=1",
				"/api/seerr/discover/owned-seerr/movies/upcoming?page=1",
			].includes(url)
		)
			return response(discovery);
		unexpected.push(`${method} ${url}`);
		return response({ error: "Unexpected synthetic request" }, 500);
	});
});

afterEach(() => {
	cleanup();
	for (const client of clients) client.clear();
	clients = [];
	vi.unstubAllGlobals();
	expect(unexpected).toEqual([]);
});

function mount(
	Page: typeof RequestsClient | typeof DiscoverClient,
	cached?: ServiceInstanceSummary[],
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: {
				retry: false,
				retryDelay: 0,
				gcTime: 0,
				staleTime: Infinity,
				refetchOnWindowFocus: false,
			},
			mutations: { retry: false },
		},
	});
	clients.push(client);
	if (cached) client.setQueryData(["services"], cached);
	if (cached?.length) {
		client.setQueryData(
			seerrKeys.requests(connection.id, {
				instanceId: connection.id,
				filter: "pending",
				sort: "added",
				take: 50,
			}),
			requests,
		);
		client.setQueryData(seerrKeys.requestCount(connection.id), counts);
		client.setQueryData(seerrKeys.status(connection.id), status);
		for (const key of [
			seerrKeys.discover.trending(connection.id),
			seerrKeys.discover.movies(connection.id),
			seerrKeys.discover.moviesUpcoming(connection.id),
		])
			client.setQueryData(key, { pages: [discovery], pageParams: [1] });
		client.setQueryData(seerrKeys.discover.genres(connection.id, "movie"), []);
	}
	const view = render(
		<QueryClientProvider client={client}>
			<ColorThemeProvider>
				<IncognitoProvider>
					<Page />
				</IncognitoProvider>
			</ColorThemeProvider>
		</QueryClientProvider>,
	);
	return { client, ...view };
}

function expectNoSetupOrDiagnostics() {
	expect(screen.queryByText("No Seerr Instances")).not.toBeInTheDocument();
	expect(screen.queryByText("Connect Seerr to Discover Content")).not.toBeInTheDocument();
	expect(screen.queryByText("Go to Settings")).not.toBeInTheDocument();
	expect(document.body.textContent).not.toContain(privateDiagnostic);
}

async function expectConnectionFailure(client: QueryClient) {
	await waitFor(() => expect(client.getQueryState(["services"])?.status).toBe("error"));
	expect(reads.filter(({ url }) => url === "/api/services")).toHaveLength(4);
}

describe.each([
	{
		name: "Requests",
		Page: RequestsClient,
		setup: "No Seerr Instances",
		content: "Synthetic pending movie",
	},
	{
		name: "Discover",
		Page: DiscoverClient,
		setup: "Connect Seerr to Discover Content",
		content: "Synthetic discover movie",
	},
])("$name connection availability", ({ Page, setup, content }) => {
	it("keeps the initial read loading instead of showing unavailable or setup", async () => {
		const resolve = deferConnectionRead();
		const { client, container } = mount(Page);
		await waitFor(() => expect(reads).toHaveLength(1));
		expect(client.getQueryState(["services"])?.fetchStatus).toBe("fetching");
		expect(container.querySelector(".animate-pulse")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expectNoSetupOrDiagnostics();
		await act(async () => resolve(response({ services: [] })));
		expect(await screen.findByText(setup)).toBeInTheDocument();
	});

	it("shows generic unavailable and Retry after a failed uncached connection read", async () => {
		serviceRead = async () => response({ error: privateDiagnostic }, 503);
		const { client } = mount(Page);
		await expectConnectionFailure(client);
		expect(await screen.findByRole("alert")).toHaveTextContent(unavailableMessage);
		expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
		expectNoSetupOrDiagnostics();
	});

	it("does not treat cached empty connections as a confirmed empty result after failure", async () => {
		serviceRead = async () => response({ error: privateDiagnostic }, 503);
		const { client } = mount(Page, []);
		await expectConnectionFailure(client);
		expect(await screen.findByRole("alert")).toHaveTextContent(unavailableMessage);
		expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
		expectNoSetupOrDiagnostics();
	});

	it("recovers an uncached failure through a disabled pending GET-only Retry", async () => {
		serviceRead = async () => response({ error: privateDiagnostic }, 503);
		const { client } = mount(Page);
		await expectConnectionFailure(client);
		const retry = await screen.findByRole("button", { name: "Retry" });
		const resolve = deferConnectionRead();
		const previousReads = reads.length;
		fireEvent.click(retry);
		await waitFor(() => expect(reads).toHaveLength(previousReads + 1));
		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveAttribute("aria-busy", "true");
		expect(screen.getByRole("alert")).toHaveTextContent(unavailableMessage);
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(reads.slice(previousReads)).toEqual([
			{ url: "/api/services", method: "GET", body: undefined },
		]);
		expectNoSetupOrDiagnostics();
		await act(async () => resolve(response({ services: [connection] })));
		await waitFor(() => expect(screen.getAllByText(content).length).toBeGreaterThan(0));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		expectNoSetupOrDiagnostics();
	});

	it.each([
		{ cache: "uncached", cached: undefined },
		{ cache: "cached empty", cached: [] as ServiceInstanceSummary[] },
	])("clears $cache failure after Retry confirms an empty configuration", async ({ cached }) => {
		serviceRead = async () => response({ error: privateDiagnostic }, 503);
		const { client } = mount(Page, cached);
		await expectConnectionFailure(client);
		const retry = await screen.findByRole("button", { name: "Retry" });
		const resolve = deferConnectionRead();
		fireEvent.click(retry);
		await waitFor(() => expect(reads).toHaveLength(5));
		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveAttribute("aria-busy", "true");
		expect(screen.getByRole("alert")).toHaveTextContent(unavailableMessage);
		expectNoSetupOrDiagnostics();
		expect(reads[4]).toEqual({ url: "/api/services", method: "GET", body: undefined });
		await act(async () => resolve(response({ services: [] })));
		expect(await screen.findByText(setup)).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it("keeps populated cached content during a background read and warns after failure until GET-only recovery", async () => {
		const resolveFailure = deferConnectionRead();
		const { client } = mount(Page, [connection]);
		await waitFor(() => expect(reads).toHaveLength(1));
		const cachedElement = screen.getAllByText(content)[0]!;
		expect(cachedElement).toBeInTheDocument();
		expectNoSetupOrDiagnostics();
		serviceRead = async () => response({ error: privateDiagnostic }, 503);
		await act(async () => resolveFailure(response({ error: privateDiagnostic }, 503)));
		await expectConnectionFailure(client);
		expect(await screen.findByRole("alert")).toHaveTextContent(cachedMessage);
		expect(cachedElement).toBeInTheDocument();
		expectNoSetupOrDiagnostics();
		const resolveSuccess = deferConnectionRead();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(reads).toHaveLength(5));
		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveAttribute("aria-busy", "true");
		expect(screen.getByRole("alert")).toHaveTextContent(cachedMessage);
		expect(cachedElement).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(reads).toHaveLength(5);
		expect(
			reads.every(
				({ url, method, body }) =>
					url === "/api/services" && method === "GET" && body === undefined,
			),
		).toBe(true);
		await act(async () => resolveSuccess(response({ services: [connection] })));
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
		expect(cachedElement).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
		expectNoSetupOrDiagnostics();
	});

	it("shows setup only after success confirms no enabled Seerr connections", async () => {
		serviceRead = async () =>
			response({
				services: [
					{ ...connection, enabled: false },
					{ ...connection, id: "owned-sonarr", service: "sonarr" },
				],
			});
		mount(Page);
		expect(await screen.findByText(setup)).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(reads).toEqual([{ url: "/api/services", method: "GET", body: undefined }]);
	});

	it("renders populated configured content after a successful nonempty read", async () => {
		serviceRead = async () => response({ services: [connection] });
		mount(Page);
		await waitFor(() => expect(screen.getAllByText(content).length).toBeGreaterThan(0));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expectNoSetupOrDiagnostics();
		expect(reads.every(({ method, body }) => method === "GET" && body === undefined)).toBe(true);
	});
});

it("holds one Requests count refresh, restores the control after refusal and allows retry", async () => {
	serviceRead = async () => response({ services: [connection] });
	const { client } = mount(RequestsClient, [connection]);
	const refresh = await screen.findByRole("button", { name: /^Refresh$/ });
	const target = "/api/seerr/requests/owned-seerr/count";
	const countReads = () => reads.filter(({ url }) => url === target);
	await waitFor(() => expect(client.isFetching()).toBe(0));

	let releaseCount!: () => void;
	const held = new Promise<void>((resolve) => {
		releaseCount = resolve;
	});
	countRead = async () => {
		await held;
		return response({ error: privateDiagnostic }, 503);
	};
	try {
		const before = countReads().length;
		act(() => {
			fireEvent.click(refresh);
			fireEvent.click(refresh);
		});
		expect(countReads().slice(before)).toEqual([{ url: target, method: "GET", body: undefined }]);
		expect(refresh).toHaveAccessibleName("Refreshing…");
		expect(refresh).toHaveAttribute("aria-busy", "true");
		expect(refresh).toHaveAttribute("aria-disabled", "true");
		expect(refresh.querySelector(".animate-spin")).not.toBeNull();

		await act(async () => releaseCount());
		expect(await screen.findByText("Seerr Instance Unreachable")).toBeInTheDocument();
		expect(refresh).toHaveAccessibleName("Refresh");
		expect(refresh).not.toHaveAttribute("aria-disabled", "true");

		countRead = async () => response(counts);
		fireEvent.click(refresh);
		await waitFor(() =>
			expect(screen.queryByText("Seerr Instance Unreachable")).not.toBeInTheDocument(),
		);
		expect(countReads()).toHaveLength(before + 2);
	} finally {
		await act(async () => releaseCount());
	}
});

it("keeps the Requests badge refresh pending only for the selected instance", async () => {
	serviceRead = async () => response({ services: [connection, secondConnection] });
	const { client } = mount(RequestsClient, [connection, secondConnection]);
	const refresh = await screen.findByRole("button", { name: /^Refresh$/ });
	const selector = screen.getByRole("option", { name: secondConnection.label }).closest("select")!;
	const firstTarget = "/api/seerr/requests/owned-seerr/count";
	const secondTarget = "/api/seerr/requests/owned-second-seerr/count";
	const countReads = (url: string) => reads.filter((read) => read.url === url);
	await waitFor(() => expect(client.isFetching()).toBe(0));

	let releaseFirst!: () => void;
	let releaseSecond!: () => void;
	const firstPending = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const secondPending = new Promise<void>((resolve) => {
		releaseSecond = resolve;
	});
	let holdSecond = false;
	countRead = async (url) => {
		if (url === firstTarget) await firstPending;
		if (url === secondTarget && holdSecond) await secondPending;
		return response(counts);
	};

	try {
		fireEvent.click(refresh);
		expect(refresh).toHaveAccessibleName("Refreshing…");
		const firstCount = countReads(firstTarget).length;

		fireEvent.change(selector, { target: { value: secondConnection.id } });
		await waitFor(() =>
			expect(client.getQueryState(seerrKeys.requestCount(secondConnection.id))?.fetchStatus).toBe(
				"idle",
			),
		);
		expect(refresh).toHaveAccessibleName("Refresh");
		const secondCount = countReads(secondTarget).length;
		holdSecond = true;
		fireEvent.click(refresh);
		expect(refresh).toHaveAccessibleName("Refreshing…");
		expect(countReads(secondTarget)).toHaveLength(secondCount + 1);

		fireEvent.change(selector, { target: { value: connection.id } });
		expect(refresh).toHaveAccessibleName("Refreshing…");
		fireEvent.click(refresh);
		expect(countReads(firstTarget)).toHaveLength(firstCount);
		await act(async () => releaseFirst());
		await waitFor(() => expect(refresh).toHaveAccessibleName("Refresh"));

		fireEvent.change(selector, { target: { value: secondConnection.id } });
		expect(refresh).toHaveAccessibleName("Refreshing…");
		await act(async () => releaseSecond());
		await waitFor(() => expect(refresh).toHaveAccessibleName("Refresh"));
	} finally {
		await act(async () => {
			releaseFirst();
			releaseSecond();
		});
	}
});
