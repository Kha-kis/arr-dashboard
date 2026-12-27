import type { HistorySourceV2 } from "@arr/shared";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const incognitoState = vi.hoisted(() => ({ enabled: false }));

import { HistorySourceStatus } from "../history-source-status";

vi.mock("../../../../lib/incognito", () => ({
	getLinuxInstanceName: () => "Masked instance",
	useIncognitoMode: () => [incognitoState.enabled],
}));

const source: HistorySourceV2 = {
	instanceId: "instance-1",
	instanceName: "Private Host",
	service: "sonarr",
	providerStatus: {
		availability: "last-known",
		evidence: "positive-only",
		observedAt: "2026-09-01T00:00:00.000Z",
		ageSeconds: 1,
		latestAttempt: "successful",
		reasonCodes: ["positive-only"],
	},
	retainedObservationCount: 2,
};

describe("HistorySourceStatus", () => {
	beforeEach(() => {
		incognitoState.enabled = false;
	});
	it("keeps older publications distinct from a reported zero", () => {
		render(<HistorySourceStatus source={source} />);
		expect(screen.getByRole("status")).toHaveTextContent("last-known");
		expect(screen.getByRole("status")).toHaveTextContent("2 retained");
		expect(screen.getByRole("status")).toHaveTextContent("Provider total unavailable");
		expect(screen.queryByText(/reason|revision|cursor|epoch/i)).not.toBeInTheDocument();
	});

	it("distinguishes the last reported total from locally retained rows", () => {
		render(<HistorySourceStatus source={{ ...source, providerTotal: 94_484 }} />);
		expect(screen.getByRole("status")).toHaveTextContent("2 retained");
		expect(screen.getByRole("status")).toHaveTextContent(
			`${(94_484).toLocaleString()} last reported by provider`,
		);
	});

	it("shows a reported zero even if previous rows are retained", () => {
		render(
			<HistorySourceStatus
				source={{
					...source,
					providerTotal: 0,
					providerStatus: { ...source.providerStatus, availability: "partial" },
				}}
			/>,
		);
		expect(screen.getByRole("status")).toHaveTextContent("0 reported by provider");
		expect(screen.getByRole("status")).toHaveTextContent("2 retained");
	});

	it("masks the instance label in incognito mode", () => {
		incognitoState.enabled = true;
		render(<HistorySourceStatus source={{ ...source, providerTotal: null }} />);
		expect(screen.getByRole("status")).toHaveTextContent("Masked instance");
		expect(screen.getByRole("status")).toHaveTextContent("Provider total unavailable");
		expect(screen.getByRole("status")).not.toHaveTextContent("Private Host");
	});
});
