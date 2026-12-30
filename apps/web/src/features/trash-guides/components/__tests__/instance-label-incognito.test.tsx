import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IncognitoProvider } from "../../../../contexts/IncognitoContext";
import { TemplateInstanceSelector } from "../template-instance-selector";

afterEach(() => localStorage.removeItem("arr-dashboard-incognito-mode"));

it.each([true, false])(
	"displays distinct deploy choices and sends the original selection with privacy %s",
	(hidden) => {
		localStorage.setItem("arr-dashboard-incognito-mode", String(hidden));
		const select = vi.fn();
		const { container } = render(
			<IncognitoProvider>
				<TemplateInstanceSelector
					templateName="Template"
					matchingInstances={[
						{ id: "a", label: "North Vault", service: "sonarr" },
						{ id: "b", label: "South Vault", service: "sonarr" },
					]}
					themeGradient={{ from: "#123456", to: "#333333", glow: "#123456" }}
					onSelectInstance={select}
					onBulkDeploy={vi.fn()}
					onClose={vi.fn()}
				/>
			</IncognitoProvider>,
		);
		const choices = screen.getAllByRole("button", { name: /sonarr/i });
		expect(choices).toHaveLength(2);
		expect(choices[0]?.textContent).not.toBe(choices[1]?.textContent);
		if (hidden) expect(container.innerHTML).not.toContain("Vault");
		else expect(choices[1]).toHaveTextContent("South Vault");
		fireEvent.click(choices[1]!);
		expect(select).toHaveBeenCalledExactlyOnceWith("b", "South Vault", 1);
	},
);
