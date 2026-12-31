import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeScopedSonarrMissing } from "../sonarr-missing-run.js";

const doubles = vi.hoisted(() => ({
	context: vi.fn(),
	prepareAllowance: vi.fn(),
	readCursor: vi.fn(),
	assertRestore: vi.fn(),
	requireDestination: vi.fn(),
}));

vi.mock("../hunt-sonarr-witness.js", () => ({
	readSonarrMissingDispatchContext: doubles.context,
}));
vi.mock("../hunt-sonarr-enrollment.js", () => ({
	prepareSonarrMissingAllowance: doubles.prepareAllowance,
}));
vi.mock("../hunt-sonarr-admission.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hunt-sonarr-admission.js")>();
	return { ...actual, readSonarrMissingCursor: doubles.readCursor };
});
vi.mock("../../backup/restore-runtime-admission.js", () => ({
	assertRestoreRuntimeOperation: doubles.assertRestore,
	requireRestoreRuntimeDestination: doubles.requireDestination,
}));
const now = Date.parse("2026-12-04T12:00:00Z");
const instance = {
	id: "synthetic-sonarr",
	userId: "synthetic-owner",
	service: "SONARR",
	enabled: true,
	connectionGeneration: 1,
	baseUrl: "http://127.0.0.1:8989",
	encryptedApiKey: "synthetic-encrypted-key",
	encryptionIv: "synthetic-iv",
	encryptedHttpAuthCredentials: null,
	httpAuthEncryptionIv: null,
};

describe("Sonarr version verification at the ordinary Missing runner", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it.each([
		...[
			"4.1.19.2979",
			"4.0.021.3014",
			"4.0.20.3014-rc",
			"4.0.20.0",
			"4.0.20.2147483648",
			"5.0.0.3040",
			"5.1.0.3250",
			"6.0.0.3250",
			"5.0.0",
			"5.0.0.03250",
			"5.0.0.3250-beta",
			"5.0.0.2147483648",
		].map((version) => ({
			name: `an unsupported build ${version}`,
			response: () => Response.json({ appName: "Sonarr", version }),
			message:
				"Sonarr Missing requires Sonarr 4.0 or a compatible Sonarr 5.0.0 build (3041 or later). This provider version is unsupported.",
			reads: 1,
		})),
		{
			name: "an incomplete status",
			response: () => Response.json({ appName: "Sonarr" }),
			message: "Sonarr Missing scope could not be confirmed.",
			reads: 1,
		},
		{
			name: "a valid 5.0.0.3041 status and unavailable discovery",
			response: () => Response.json({ appName: "Sonarr", version: "5.0.0.3041" }),
			message: "Sonarr Missing scope could not be confirmed.",
			reads: 2,
		},
		{
			name: "a valid 5.0.0.3119 status and unavailable discovery",
			response: () => Response.json({ appName: "Sonarr", version: "5.0.0.3119" }),
			message: "Sonarr Missing scope could not be confirmed.",
			reads: 2,
		},
		{
			name: "a valid 5.0.0.3190 status and unavailable discovery",
			response: () => Response.json({ appName: "Sonarr", version: "5.0.0.3190" }),
			message: "Sonarr Missing scope could not be confirmed.",
			reads: 2,
		},
		{
			name: "an unavailable status read",
			response: () => new Response(null, { status: 503 }),
			message: "Sonarr Missing scope could not be confirmed.",
			reads: 1,
		},
	])("bounds version handling after $name", async ({ response, message, reads }) => {
		vi.spyOn(Date, "now").mockReturnValue(now);
		const resetAt = BigInt(now + 30 * 60_000);
		const control = {
			id: 1,
			protocolVersion: 2,
			incarnation: "synthetic-incarnation",
			authorityEpoch: 3n,
			state: "ACTIVE",
			lastRestoreId: null,
			boundInstanceId: instance.id,
			boundConnectionWitness: "synthetic-connection",
			budgetResetAtMs: resetAt,
			reservedReads: 0,
			reservedOffers: 0,
		};
		const updateControl = vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
			const increment = (data.reservedReads as { increment?: number } | undefined)?.increment;
			if (increment) control.reservedReads += increment;
			return { count: 1 };
		});
		const findControl = vi.fn(async () => ({ ...control }));
		const prisma = {
			$transaction: async <T>(operation: (tx: unknown) => Promise<T>) => await operation(prisma),
			huntDispatchControl: { updateMany: updateControl, findUnique: findControl },
		} as unknown as FastifyInstance["prisma"];
		const policy = {
			id: "synthetic-config",
			huntMissingEnabled: true,
			missingBatchSize: 5,
			missingIntervalMins: 60,
			hourlyApiCap: 30,
			queueThreshold: 25,
			filterLogic: "AND",
			monitoredOnly: true,
			includeTags: null,
			excludeTags: null,
			includeQualityProfiles: null,
			excludeQualityProfiles: null,
			includeStatuses: null,
			yearMin: null,
			yearMax: null,
			ageThresholdDays: null,
			preferSeasonPacks: false,
			researchAfterDays: 7,
		};
		doubles.context.mockResolvedValue({
			instance,
			policy,
			witnesses: {
				connectionWitness: "synthetic-connection",
				policyWitness: "synthetic-policy",
				hourlyApiCap: 30,
				researchAfterDays: 7,
			},
		});
		doubles.requireDestination.mockResolvedValue("synthetic-destination");
		doubles.prepareAllowance.mockResolvedValue({
			kind: "active",
			incarnation: "synthetic-incarnation",
			authorityEpoch: 3n,
			budgetResetAtMs: resetAt,
			reservedReads: 0,
			reservedOffers: 0,
		});
		doubles.readCursor.mockResolvedValue({ previous: null, position: null });
		doubles.assertRestore.mockResolvedValue(undefined);

		const rawRequest = vi.fn(async (_instance, path: string, options: { method: string }) => {
			expect(options.method).toBe("GET");
			if (path === "/api/v3/system/status") return response();
			expect(path).toMatch(/^\/api\/v5\/wanted\/missing\?/);
			return new Response(null, { status: 503 });
		});
		const app = {
			prisma,
			restoreRuntime: {
				runIndependentOperation: async <T>(operation: () => T | Promise<T>) => await operation(),
			},
			arrClientFactory: { rawRequest },
			log: { warn: vi.fn() },
		} as unknown as FastifyInstance;

		const result = await executeScopedSonarrMissing(app, instance, "manual");

		expect(doubles.context).toHaveBeenCalledTimes(1 + reads);
		expect(doubles.prepareAllowance).toHaveBeenCalledOnce();
		if (reads === 1) expect(updateControl).toHaveBeenCalledTimes(2);
		expect(result).toMatchObject({
			status: "partial",
			apiCallsMade: reads,
			message,
		});
		expect(control.reservedReads).toBe(reads);
		expect(rawRequest).toHaveBeenCalledTimes(reads);
		expect(rawRequest.mock.calls[0]?.[1]).toBe("/api/v3/system/status");
		expect(rawRequest.mock.calls[0]?.[2]).toMatchObject({ method: "GET" });
		expect(rawRequest.mock.calls.some(([, path]) => path === "/api/v3/command")).toBe(false);
	});
});
