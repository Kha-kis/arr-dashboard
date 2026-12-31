import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSonarrMissingAvailability } from "../sonarr-missing-run.js";

vi.mock("../../backup/restore-runtime-admission.js", () => ({
	assertRestoreRuntimeOperation: vi.fn(),
	requireRestoreRuntimeDestination: vi.fn(async () => "destination"),
}));
vi.mock("../hunt-sonarr-witness.js", () => ({
	readSonarrMissingDispatchContext: vi.fn(async () => ({
		witnesses: { connectionWitness: "connection", hourlyApiCap },
	})),
}));

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const instance = { id: "sonarr", userId: "owner" };
let hourlyApiCap = 25;

function configure(reservedReads: number, budgetResetAtMs = BigInt(NOW + HOUR)) {
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	return {
		prisma: {
			huntDispatchControl: {
				findMany: vi.fn(async () => [
					{
						id: 1,
						authorityEpoch: 1n,
						protocolVersion: 2,
						incarnation: "destination",
						boundInstanceId: "sonarr",
						boundConnectionWitness: "connection",
						state: "ACTIVE",
						budgetResetAtMs,
						lastRestoreId: null,
						reservedReads,
						reservedOffers: 0,
					},
				]),
			},
		},
		restoreRuntime: { runIndependentOperation: (fn: () => unknown) => fn() },
	} as unknown as FastifyInstance;
}

describe("Sonarr Missing allowance shown at the application entry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		hourlyApiCap = 25;
	});

	it("holds before queueing when the active allowance has less than the one-season minimum", async () => {
		await expect(getSonarrMissingAvailability(configure(5), instance, false)).resolves.toEqual({
			used: 5,
			reason: expect.stringContaining("remaining"),
			nextEligibleAt: new Date(NOW + HOUR).toISOString(),
		});
	});

	it("reports that a reset cannot help an inherently too-small configured allowance", async () => {
		hourlyApiCap = 20;
		await expect(getSonarrMissingAvailability(configure(0), instance, false)).resolves.toEqual({
			used: 0,
			reason: expect.stringContaining("configured"),
		});
	});

	it("admits the exact minimum, and uses the old anchor after an expired window", async () => {
		await expect(getSonarrMissingAvailability(configure(4), instance, false)).resolves.toEqual({
			used: 4,
		});
		await expect(
			getSonarrMissingAvailability(configure(25, BigInt(NOW - 29 * 60_000)), instance, false),
		).resolves.toEqual({ used: 0 });
	});

	it("withholds an active reset further ahead than a valid anchored window", async () => {
		await expect(
			getSonarrMissingAvailability(configure(0, BigInt(NOW + HOUR + 1)), instance, false),
		).resolves.toEqual({ used: null, reason: expect.stringContaining("authority") });
	});
});
