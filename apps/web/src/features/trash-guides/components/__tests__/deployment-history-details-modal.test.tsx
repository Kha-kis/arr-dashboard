import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { DeploymentHistoryTable } from "../deployment-history-table";
import { DeploymentHistoryDetailsModal } from "../deployment-history-details-modal";

const { mockUseDeploymentHistoryDetail, histories, undeploy } = vi.hoisted(() => ({
	histories: vi.fn(),
	undeploy: vi.fn(),
	mockUseDeploymentHistoryDetail: vi.fn(),
}));

vi.mock("../../../../hooks/api/useDeploymentHistory", () => ({
	useDeploymentHistoryDetail: mockUseDeploymentHistoryDetail,
	useDeploymentHistory: histories,
	useUndeployDeployment: () => ({ mutate: undeploy }),
	useDeleteDeploymentHistory: () => ({ mutate: vi.fn() }),
}));

vi.mock("../../../../hooks/useThemeGradient", () => ({
	useThemeGradient: () => ({
		gradient: { from: "#6366f1", to: "#8b5cf6" },
	}),
}));

type AppliedConfig = {
	name: string;
	action: string;
	type?: string;
};

function deploymentDetail(appliedConfigs: AppliedConfig[]) {
	return {
		success: true,
		data: {
			id: "history-1",
			instanceId: "instance-1",
			templateId: "template-1",
			userId: "user-1",
			deployedAt: "2026-08-10T12:00:00.000Z",
			deployedBy: "user-1",
			duration: 5,
			status: "SUCCESS",
			appliedCFs: 1,
			failedCFs: 0,
			totalCFs: 1,
			conflictsCount: 0,
			appliedConfigs,
			failedConfigs: [],
			conflictResolutions: null,
			errors: null,
			warnings: null,
			backupId: null,
			canRollback: false,
			rolledBack: false,
			rolledBackAt: null,
			rolledBackBy: null,
			deploymentNotes: null,
			templateSnapshot: null,
		},
	};
}

function renderModal(appliedConfigs: AppliedConfig[]) {
	mockUseDeploymentHistoryDetail.mockReturnValue({
		data: deploymentDetail(appliedConfigs),
		isLoading: false,
		error: null,
	});

	render(
		<IncognitoProvider>
			<DeploymentHistoryDetailsModal historyId="history-1" onClose={vi.fn()} />
		</IncognitoProvider>,
	);
}

describe("DeploymentHistoryDetailsModal", () => {
	it.each([true, false])(
		"protects the installer, labels and unstructured details with privacy %s",
		(hidden) => {
			localStorage.setItem("arr-dashboard-incognito-mode", String(hidden));
			const current = deploymentDetail([{ name: "Applied private-id", action: "created" }]);
			mockUseDeploymentHistoryDetail.mockReturnValue({
				data: {
					...current,
					data: {
						...current.data,
						deployedBy: "Owner private-id",
						instance: { label: "Origin private-id", service: "radarr" },
						template: {
							name: "Template private-id",
							serviceType: "radarr",
							description: "Notes private-id",
						},
						errors: "Bad server private-id",
						warnings: "Missing upstream private-id",
						failedConfigs: [{ name: "Failed private-id", error: "Bad request private-id" }],
					},
				},
				isLoading: false,
				error: null,
			});
			try {
				render(
					<IncognitoProvider>
						<DeploymentHistoryDetailsModal historyId="history-1" onClose={vi.fn()} />
					</IncognitoProvider>,
				);
				expect(screen.getByText("SUCCESS")).toBeInTheDocument();
				if (hidden) expect(document.body.textContent).not.toContain("private-id");
				else
					for (const field of [
						"Applied",
						"Failed",
						"Owner",
						"Origin",
						"Template",
						"Notes",
						"Bad server",
						"Missing upstream",
						"Bad request",
					])
						expect(document.body.textContent).toContain(`${field} private-id`);
			} finally {
				localStorage.removeItem("arr-dashboard-incognito-mode");
			}
		},
	);

	it("renders typed applied resources in separately counted sections", () => {
		renderModal([
			{ name: "Movie CF", action: "created", type: "custom_format" },
			{ name: "HD-1080p", action: "updated", type: "quality_profile" },
			{ name: "Naming configuration", action: "updated", type: "naming" },
		]);

		const customFormats = screen.getByRole("heading", {
			name: "Applied Custom Formats (1)",
		}).parentElement;
		const qualityProfiles = screen.getByRole("heading", {
			name: "Applied Quality Profiles (1)",
		}).parentElement;
		const namingConfigurations = screen.getByRole("heading", {
			name: "Applied Naming Configurations (1)",
		}).parentElement;

		expect(customFormats).not.toBeNull();
		expect(qualityProfiles).not.toBeNull();
		expect(namingConfigurations).not.toBeNull();
		expect(within(customFormats!).getByText("Movie CF")).toBeInTheDocument();
		expect(within(qualityProfiles!).getByText("HD-1080p")).toBeInTheDocument();
		expect(within(namingConfigurations!).getByText("Naming configuration")).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Applied Custom Formats (3)" })).toBeNull();
	});

	it("keeps legacy untyped entries as custom formats without mislabeling unknown typed entries", () => {
		renderModal([
			{ name: "Legacy CF", action: "created" },
			{ name: "Future resource", action: "updated", type: "metadata" },
		]);

		const customFormats = screen.getByRole("heading", {
			name: "Applied Custom Formats (1)",
		}).parentElement;
		const otherConfigs = screen.getByRole("heading", {
			name: "Applied Configurations (1)",
		}).parentElement;

		expect(customFormats).not.toBeNull();
		expect(otherConfigs).not.toBeNull();
		expect(within(customFormats!).getByText("Legacy CF")).toBeInTheDocument();
		expect(within(otherConfigs!).getByText("Future resource")).toBeInTheDocument();
	});
});

it("keeps the masked deployment number from the row through the actual undeploy request", async () => {
	localStorage.setItem("arr-dashboard-incognito-mode", "true");
	try {
		const rows = ["North Vault", "South Vault"].map((label, index) => ({
			...deploymentDetail([]).data,
			id: `history-${index + 1}`,
			instance: { label, service: "RADARR" },
			instanceId: `instance-${index + 1}`,
			template: { name: "Vault Film", serviceType: "RADARR" },
		}));
		histories.mockReturnValue({
			data: { data: { history: rows, pagination: { hasMore: false, total: 2 } } },
		});
		mockUseDeploymentHistoryDetail.mockImplementation((id: string) => ({
			data: { data: rows.find((r) => r.id === id) },
		}));
		render(
			<IncognitoProvider>
				<DeploymentHistoryTable />
			</IncognitoProvider>,
		);
		expect(document.body.innerHTML).not.toContain("Vault");
		const row = screen.getByText("Deployment 2").closest("tr")!;
		fireEvent.click(within(row).getByRole("button", { name: "Details" }));
		const panel = await screen.findByRole("dialog");
		expect(within(panel).getByText("Deployment 2")).toBeInTheDocument();
		expect(panel.innerHTML).not.toContain("Vault");
		fireEvent.click(within(panel).getByRole("button", { name: "Undeploy" }));
		expect(undeploy).toHaveBeenCalledExactlyOnceWith(
			"history-2",
			expect.objectContaining({ onSuccess: expect.any(Function) }),
		);
	} finally {
		localStorage.removeItem("arr-dashboard-incognito-mode");
	}
});
