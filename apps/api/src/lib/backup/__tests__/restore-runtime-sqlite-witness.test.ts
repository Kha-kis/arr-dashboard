import { beforeEach, describe, expect, it, vi } from "vitest";
import { getApiStartupDiagnostic } from "../../lifecycle/api-startup-diagnostics.js";

const { loadAddon } = vi.hoisted(() => ({ loadAddon: vi.fn() }));
vi.mock("node:module", () => ({ createRequire: () => loadAddon }));

describe("required SQLite storage witness addon", () => {
	beforeEach(() => {
		vi.resetModules();
		loadAddon.mockReset();
	});

	it.each(["missing", "incompatible", "invalid exports"])(
		"reports a bounded startup category when the addon is %s",
		async (reason) => {
			if (reason === "invalid exports") loadAddon.mockReturnValue({ inspect: null });
			else
				loadAddon.mockImplementation(() => {
					throw new Error("private native load detail");
				});
			const { inspectSqliteNativeWitness } = await import("../restore-runtime-sqlite-witness.js");

			let failure: unknown;
			try {
				inspectSqliteNativeWitness("/disposable");
			} catch (error) {
				failure = error;
			}
			expect(failure).toMatchObject({
				name: "SqliteStorageWitnessUnavailableError",
				category: "sqlite-storage-witness-unavailable",
				message: "Database schema startup is unavailable.",
			});
			expect(getApiStartupDiagnostic("schema", failure)).toMatchObject({
				errorCategory: "sqlite-storage-witness-unavailable",
				code: null,
			});
		},
	);

	it("retains the native refusal when the loaded addon cannot produce evidence", async () => {
		const refusal = new Error("Storage identity evidence is unavailable.");
		loadAddon.mockReturnValue({
			inspect: () => {
				throw refusal;
			},
		});
		const { inspectSqliteNativeWitness } = await import("../restore-runtime-sqlite-witness.js");
		expect(() => inspectSqliteNativeWitness("/disposable")).toThrow(refusal);
	});
});
