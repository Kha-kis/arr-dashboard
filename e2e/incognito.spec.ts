import { expect, type Page, test } from "@playwright/test";

// Prove the fixture reaches the actual page before testing absence. A passing
// negative assertion on an empty panel would hide a broken route or mock.
const title = "Copper Harbor Demo Release";
const instance = "North Vault Fixture";
const privateText = /Copper Harbor|North Vault|internal-folder/;
const clock = "2026-06-11T00:00:00.000Z";

async function seed(page: Page) {
	await page.route("**/api/services", (route) =>
		route.fulfill({
			json: {
				services: [
					{
						id: "demo-sonarr",
						service: "sonarr",
						label: instance,
						baseUrl: "http://sonarr.invalid:8989",
						enabled: true,
						hasApiKey: true,
						isDefault: false,
						tags: [],
						createdAt: clock,
						updatedAt: clock,
					},
				],
			},
		}),
	);
	await page.route("**/api/qui/library-seeding-summary", (route) => route.fulfill({ json: {} }));
	await page.route("**/api/library/sync/status", (route) =>
		route.fulfill({ json: { instances: [] } }),
	);
	await page.route(/\/api\/library(?:\?.*)?$/, (route) =>
		route.fulfill({
			json: {
				items: [
					{
						id: 7,
						instanceId: "demo-sonarr",
						instanceName: instance,
						service: "sonarr",
						type: "series",
						title,
						sortTitle: title.toLowerCase(),
						year: 2024,
						monitored: true,
						hasFile: true,
						status: "continuing",
						path: "/data/media/show-7",
					},
				],
				pagination: { page: 1, limit: 50, totalItems: 1, totalPages: 1 },
				appliedFilters: {},
			},
		}),
	);
	await page.route(/\/api\/pulse(?:\?.*)?$/, (route) =>
		route.fulfill({
			json: {
				items: ["warning", "critical", "info"].map((severity, index) => ({
					id: `queue-failed-demo-sonarr-${index + 7}`,
					severity,
					category: "operations",
					source: "sonarr",
					title: `${instance}: Copper Harbor… (failed)`,
					detail: `/internal-folder/${title}`,
					actionUrl: "/dashboard",
					actionLabel: "View in queue",
					timestamp: clock,
				})),
				summary: { info: 1, critical: 1, warning: 1 },
				generatedAt: clock,
			},
		}),
	);
}

for (const route of ["/library", "/pulse"]) {
	test(`incognito hides private content on ${route} through reload`, async ({ page }) => {
		await seed(page);
		if (route === "/pulse") await page.setViewportSize({ width: 320, height: 810 });
		await page.goto(route);
		const shell = page.getByRole("banner");
		const main = page.getByRole("main");
		const hidden = shell.getByTitle("Show real data");
		const visible = shell.getByTitle("Hide sensitive data");
		await expect(hidden.or(visible)).toBeVisible();
		if (await hidden.isVisible()) await hidden.click();
		await expect(visible).toBeVisible();
		await expect(main.getByText(title, { exact: false }).first()).toBeVisible();
		await expect(
			main.getByText(instance, { exact: false }).filter({ visible: true }).first(),
		).toBeVisible();
		if (route === "/pulse") {
			await expect(main.getByText("3 signals across your stack")).toBeVisible();
			const heading = main.getByRole("heading", { name: "System Pulse", exact: true });
			await expect(heading).toBeVisible();
			await expect
				.poll(() =>
					heading.evaluate(
						(el) =>
							el.getBoundingClientRect().height /
							Number.parseFloat(getComputedStyle(el).lineHeight),
					),
				)
				.toBeLessThan(1.1);
		}
		await visible.click();
		const alias = route === "/pulse" ? /[.]iso \(failed\)$/i : /[.]iso$/i;
		for (const step of ["toggle", "reload"]) {
			if (step === "reload") await page.reload();
			await expect(hidden).toBeVisible();
			await expect(main.getByText(alias).first()).toBeVisible();
			if (route === "/pulse") {
				const links = main.getByRole("link", { name: "View in queue" });
				// The informational group is collapsed after navigation.
				await expect(links).toHaveCount(2);
				await main.getByRole("button", { name: /^Info\s*1$/ }).click();
				await expect(links).toHaveCount(3);
				for (const link of await links.all())
					await expect(link).toHaveAttribute("href", "/dashboard");
			}
			expect(await main.innerHTML()).not.toMatch(privateText);
		}
		await hidden.click();
		await expect(main.getByText(title, { exact: false }).first()).toBeVisible();
	});
}

test("Requests keeps the selected server private and its controls on screen", async ({ page }) => {
	const apps = ["North Vault Fixture service for TV requests", "South Pier Requests"];
	await page.route("**/api/services", (route) =>
		route.fulfill({
			json: {
				services: apps.map((label, index) => ({
					id: `demo-${index}`,
					label,
					service: "seerr",
					enabled: true,
					hasApiKey: true,
					baseUrl: "http://seerr.invalid",
					isDefault: index === 0,
					tags: [],
					createdAt: clock,
					updatedAt: clock,
				})),
			},
		}),
	);
	await page.route(/\/api\/seerr\/status\/demo-\d$/, (route) =>
		route.fulfill({ json: { version: "3.1.2", updateAvailable: true, commitsBehind: 12 } }),
	);
	await page.route(/\/api\/seerr\/status\/demo-\d\/health$/, (route) =>
		route.fulfill({ json: { status: "error", error: "North Vault Fixture failed" } }),
	);
	await page.route(/\/api\/seerr\/requests\/demo-\d\/count$/, (route) =>
		route.fulfill({
			json: {
				total: 0,
				movie: 0,
				tv: 0,
				pending: 0,
				approved: 0,
				declined: 0,
				processing: 0,
				available: 0,
			},
		}),
	);
	await page.route(/\/api\/seerr\/requests\/demo-\d(?:\?.*)?$/, (route) =>
		route.fulfill({
			json: { pageInfo: { pages: 1, page: 1, results: 0, pageSize: 20 }, results: [] },
		}),
	);
	await page.goto("/requests");
	const bar = page.getByRole("banner");
	const reveal = bar.getByTitle("Show real data");
	const mask = bar.getByTitle("Hide sensitive data");
	await expect(reveal.or(mask)).toBeVisible();
	if (await reveal.isVisible()) await reveal.click();
	const header = page
		.getByRole("main")
		.locator("header")
		.filter({ has: page.getByRole("heading", { name: "Requests", exact: true }) });
	const selector = header.getByRole("combobox");
	await expect(selector).toHaveValue("demo-0");
	await expect(header.getByTitle("Error: North Vault Fixture failed")).toBeAttached();
	await expect(selector.locator("option")).toHaveText(apps);
	await mask.click();
	await expect(selector.locator("option")).toHaveText(["Instance 1", "Instance 2"]);
	await expect(header.getByTitle("Service unavailable")).toBeAttached();
	expect(await header.innerHTML()).not.toMatch(/South Pier|North Vault/);
	await selector.selectOption({ label: "Instance 2" });
	await expect(selector).toHaveValue("demo-1");
	await reveal.click();
	await expect(selector.locator("option:checked")).toHaveText(apps[1]!);
	await selector.selectOption("demo-0");
	const refresh = header.getByRole("button", { name: "Refresh", exact: true });
	for (const width of [320, 768]) {
		await page.setViewportSize({ width, height: 810 });
		for (const control of [selector, refresh]) {
			await expect(control).toBeVisible();
			await expect
				.poll(async () => {
					const rect = await control.boundingBox();
					return !!rect && rect.x >= 0 && rect.x + rect.width <= width + 1;
				})
				.toBe(true);
		}
	}
});
