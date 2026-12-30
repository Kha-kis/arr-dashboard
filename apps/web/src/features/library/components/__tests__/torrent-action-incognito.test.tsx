import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { IncognitoProvider, useIncognitoMode } from "../../../../contexts/IncognitoContext";
import { ApiError } from "../../../../lib/api-client/base";
import type { SeriesTorrentCopy } from "../../../../lib/api-client/qui";
import { ColorThemeProvider } from "../../../../providers/color-theme-provider";
import { ActionsSection } from "../torrent-drawer/actions-section";

const { mutate, success, failure, dismiss } = vi.hoisted(() => ({
	mutate: vi.fn(),
	success: vi.fn(),
	failure: vi.fn(),
	dismiss: vi.fn(),
}));
vi.mock("../../../../hooks/api/useQui", () => ({ useQuiTorrentAction: () => ({ mutate }) }));
vi.mock("../../../../hooks/api/useServicesQuery", () => ({
	useServicesQuery: () => ({ data: [] }),
}));
vi.mock("../../../../components/ui/toast", () => ({ toast: { success, error: failure, dismiss } }));

const preference = "arr-dashboard-incognito-mode";
afterEach(() => {
	localStorage.removeItem(preference);
	vi.clearAllMocks();
});
function Notice({ notice }: { notice?: ReactNode }) {
	const [privateMode, setPrivate] = useIncognitoMode();
	return (
		<>
			<button type="button" onClick={() => setPrivate(!privateMode)}>
				Privacy
			</button>
			{notice}
		</>
	);
}
const identity = {
	quiInstanceId: "qui-1",
	qbitInstanceId: 0,
	hash: `${"d0e123456789".repeat(3)}1111`,
};
function syntheticCopy(name: string | null, infoHash = identity.hash): SeriesTorrentCopy {
	return {
		quiInstanceId: identity.quiInstanceId,
		qbitInstanceId: identity.qbitInstanceId,
		infoHash,
		name,
		progress: 1,
		category: null,
		state: "seeding",
		role: "library",
		tracker: null,
		trackerHostnames: [],
		trackers: [],
		trackerHealth: null,
		peerSources: { dht: false, pex: false, lsd: false },
		ratio: null,
		savePath: null,
		tags: [],
		addedOn: null,
		seedingTime: null,
		torrentSizeBytes: null,
		numSeeds: null,
		numLeechs: null,
		dlSpeedBps: null,
		upSpeedBps: null,
		instanceName: null,
		quiUnreachable: false,
	};
}
it.each(["success", "error", "unnamed", "502", "503"])(
	"uses current privacy mode for a late %s toast and preserves the torrent target",
	(outcome) => {
		localStorage.setItem(preference, "false");
		const copy = syntheticCopy(outcome === "unnamed" ? null : "Copper Harbor");
		const view = (notice?: ReactNode) => (
			<ColorThemeProvider>
				<IncognitoProvider>
					<ActionsSection copy={copy} canAct />
					<Notice notice={notice} />
				</IncognitoProvider>
			</ColorThemeProvider>
		);
		const { rerender, container } = render(view());
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		expect(mutate.mock.calls[0]?.[0]).toEqual({ ...identity, action: "pause", payload: {} });
		const response = mutate.mock.calls[0]?.[1];
		fireEvent.click(screen.getByRole("button", { name: "Privacy" }));
		const isError = outcome === "error" || outcome === "502" || outcome === "503";
		success.mockReturnValue("specific-notice");
		if (isError)
			response.onError(
				new ApiError(
					"Copper Harbor: qUI did not confirm the outcome",
					outcome === "error" ? 400 : Number(outcome),
				),
			);
		else response.onSuccess();
		const [message, options] = (isError ? failure : success).mock.calls[0]!;
		const notice = (
			<>
				{message}
				{options?.action?.label ?? options?.action}
			</>
		);
		rerender(view(notice));
		expect(container.innerHTML).not.toMatch(/Copper Harbor|d0e123456789/);
		expect(container.textContent).toContain(isError ? "Check My Actions" : "Paused");
		expect(container.textContent).not.toMatch(/failed|Undo/i);
		fireEvent.click(screen.getByRole("button", { name: "Privacy" }));
		expect(container.textContent).toContain(copy.name ?? identity.hash.slice(0, 12));
		if (!isError) {
			const undo = screen.getByRole("button", { name: "Undo" });
			fireEvent.click(undo);
			fireEvent.click(undo);
			expect(dismiss).toHaveBeenCalledExactlyOnceWith("specific-notice");
			expect(mutate.mock.calls[1]?.[0]).toEqual({ ...identity, action: "resume", payload: {} });
		}
		expect(mutate).toHaveBeenCalledTimes(isError ? 1 : 2);
	},
);

it("withholds both ambiguous Undo actions and resumes only the revealed target", () => {
	localStorage.setItem(preference, "true");
	const a = syntheticCopy("Secret AB");
	const b = syntheticCopy("Secret BA", "b".repeat(40));
	const view = (notices?: ReactNode) => (
		<ColorThemeProvider>
			<IncognitoProvider>
				<ActionsSection copy={a} canAct />
				<ActionsSection copy={b} canAct />
				<Notice notice={notices} />
			</IncognitoProvider>
		</ColorThemeProvider>
	);
	const { rerender, container } = render(view());
	for (const btn of screen.getAllByRole("button", { name: "Pause" })) fireEvent.click(btn);
	success.mockReturnValueOnce("first").mockReturnValueOnce("second");
	for (const [, options] of mutate.mock.calls) options.onSuccess();
	expect(success).toHaveBeenCalledTimes(2);
	rerender(
		view(
			success.mock.calls.map(([message, options], i) => (
				<div key={i === 0 ? "first" : "second"}>
					{message}
					{options.action}
				</div>
			)),
		),
	);
	expect(container.innerHTML).not.toMatch(/Secret|Undo/);
	const masked = screen.getAllByText(/Paused: /);
	expect(masked).toHaveLength(2);
	expect(masked[1]?.textContent).toEqual(masked[0]?.textContent);
	fireEvent.click(screen.getByRole("button", { name: "Privacy" }));
	expect(screen.getByText("Paused: Secret BA")).toBeInTheDocument();
	const undo = screen.getAllByRole("button", { name: "Undo" })[1]!;
	fireEvent.click(undo);
	fireEvent.click(undo);
	expect(dismiss).toHaveBeenCalledExactlyOnceWith("second");
	expect(mutate).toHaveBeenCalledTimes(3);
	expect(mutate.mock.calls[2]?.[0]).toEqual({
		...identity,
		hash: b.infoHash,
		action: "resume",
		payload: {},
	});
});
