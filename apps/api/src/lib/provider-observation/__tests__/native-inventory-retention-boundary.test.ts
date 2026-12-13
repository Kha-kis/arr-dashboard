import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../prisma.js";
import { pruneNativeInventoryRetentionSlice } from "../native-inventory-retention.js";
import {
	nativeInventoryRetentionDiagnosticsFrom,
	nativeInventoryRetentionFailureCode,
	rememberNativeInventoryRetentionBoundary,
} from "../native-inventory-retention-diagnostics.js";
import { parseNativeInventoryRetentionWorkerResult } from "../native-inventory-retention-worker-transport.js";

const input = {
	databaseUrl: "file:/synthetic/boundary.db",
	cutoff: new Date("2026-10-01T00:00:00Z"),
	rowLimit: 500,
	scanLimit: 10,
	cursor: null,
};
const boundary = {
	operation: "transaction-start",
	transactionEntered: false,
	nativeCode: "SQLITE_BUSY",
	retryObserved: false,
};

describe("bounded retention failure boundary", () => {
	it("preserves a direct SQLite cause when the first read fails before a writer", async () => {
		const error = new Error("synthetic-private-query", {
			cause: { originalCode: "SQLITE_BUSY", message: "synthetic-private-driver" },
		});
		const findMany = vi.fn().mockRejectedValue(error);
		const transaction = vi.fn();
		const prisma = {
			providerNativeInventoryRun: { findMany },
			$transaction: transaction,
		} as unknown as PrismaClient;

		await expect(pruneNativeInventoryRetentionSlice(prisma, input.cutoff)).rejects.toBe(error);
		expect(findMany).toHaveBeenCalledOnce();
		expect(transaction).not.toHaveBeenCalled();
		const message = {
			status: "failed",
			failurePhase: "retention",
			failureCode: nativeInventoryRetentionFailureCode(error),
			retentionBoundary: nativeInventoryRetentionDiagnosticsFrom(error).retentionBoundary,
		};
		expect(parseNativeInventoryRetentionWorkerResult(structuredClone(message), input)).toEqual({
			status: "failed",
			failurePhase: "retention",
			failureCode: "unknown",
			retentionBoundary: { ...boundary, operation: "candidate-enumeration" },
		});
	});

	it("keeps nested codes authoritative and reads only bounded own data from direct causes", () => {
		const getter = vi.fn(() => "SQLITE_LOCKED");
		const direct = { originalCode: "SQLITE_BUSY_SNAPSHOT" };
		const project = (error: object) => {
			rememberNativeInventoryRetentionBoundary(error, "candidate-enumeration", false);
			return nativeInventoryRetentionDiagnosticsFrom(error).retentionBoundary?.nativeCode;
		};
		expect(project({ cause: direct })).toBe("SQLITE_BUSY_SNAPSHOT");
		expect(project({ cause: { originalCode: "SQLITE_LOCKED" } })).toBe("SQLITE_LOCKED");
		const meta = { driverAdapterError: { cause: { originalCode: "SQLITE_BUSY" } } };
		expect(project({ meta, cause: direct })).toBe("SQLITE_BUSY");
		expect(project({ cause: { originalCode: "synthetic-private" } })).toBe("unknown");
		expect(project(Object.create({ cause: direct }))).toBe("unknown");
		expect(project({ cause: Object.create(direct) })).toBe("unknown");
		expect(project(Object.defineProperty({}, "cause", { get: getter }))).toBe("unknown");
		expect(project({ cause: Object.defineProperty({}, "originalCode", { get: getter }) })).toBe(
			"unknown",
		);
		expect(getter).not.toHaveBeenCalled();
	});

	it.each([
		{ selectionFails: true, operation: "candidate-enumeration" },
		{ selectionFails: false, operation: "candidate-metadata-read" },
	])(
		"reports $operation when a read fails before entering the writer",
		async ({ selectionFails, operation }) => {
			const error = Object.assign(new Error("synthetic-private-query"), {
				code: "P1008",
				meta: { driverAdapterError: { cause: { originalCode: "SQLITE_BUSY" } } },
			});
			const candidate = {
				id: "synthetic-run",
				instanceId: "synthetic-instance",
				state: "incomplete",
				workKey: "paired",
				connectionGeneration: 1,
				identityGeneration: 1,
				createdAt: input.cutoff,
				updatedAt: input.cutoff,
				nextAttemptAt: null,
				lastFailureCategory: null,
				instance: {
					userId: "synthetic-owner",
					service: "PLEX",
					connectionGeneration: 1,
					identityGeneration: 1,
				},
			};
			const findCandidates = vi.fn().mockResolvedValue([candidate]);
			if (selectionFails) findCandidates.mockRejectedValueOnce(error);
			const readMetadata = vi.fn().mockRejectedValue(error);
			const transaction = vi.fn();
			const prisma = {
				providerNativeInventoryRun: { findMany: findCandidates },
				providerNativeInventorySnapshot: { findFirst: readMetadata },
				$transaction: transaction,
			} as unknown as PrismaClient;

			await expect(pruneNativeInventoryRetentionSlice(prisma, input.cutoff)).rejects.toBe(error);
			expect(findCandidates).toHaveBeenCalledOnce();
			expect(readMetadata).toHaveBeenCalledTimes(selectionFails ? 0 : 1);
			expect(transaction).not.toHaveBeenCalled();
			const projected = nativeInventoryRetentionDiagnosticsFrom(error);
			const failureCode = nativeInventoryRetentionFailureCode(error);
			expect(
				parseNativeInventoryRetentionWorkerResult(
					{
						status: "failed",
						failurePhase: "retention",
						failureCode,
						retentionBoundary: projected.retentionBoundary,
					},
					input,
				),
			).toEqual({
				status: "failed",
				failurePhase: "retention",
				failureCode: "P1008",
				retentionBoundary: {
					operation,
					transactionEntered: false,
					nativeCode: "SQLITE_BUSY",
					retryObserved: false,
				},
			});
		},
	);

	it("retains observed retry state and bounded elapsed time across worker transport", () => {
		const error = { code: "P1008" };
		rememberNativeInventoryRetentionBoundary(error, "transaction-start", false, true);
		expect(nativeInventoryRetentionDiagnosticsFrom(error)).toEqual({
			failurePhase: "unknown",
			failureCode: "unknown",
			retentionBoundary: {
				operation: "transaction-start",
				transactionEntered: false,
				nativeCode: "unknown",
				retryObserved: true,
			},
		});
		const transported = parseNativeInventoryRetentionWorkerResult(
			{
				status: "failed",
				failurePhase: "runtime-admission",
				failureCode: "P1008",
				elapsedMs: 1_200,
				outcome: "failed",
			},
			input,
		);
		expect(transported).toMatchObject({
			status: "failed",
			failurePhase: "runtime-admission",
			failureCode: "P1008",
			elapsedMs: 1_200,
		});
	});

	// Break caught: returning the WeakMap's stored object lets a caller poison
	// later evidence with a private value that escaped the closed projector.
	it("retains bounded local evidence when a caller mutates an earlier projection", () => {
		const error = {
			code: "P1008",
			meta: { driverAdapterError: { cause: { originalCode: "SQLITE_BUSY" } } },
		};
		rememberNativeInventoryRetentionBoundary(error, "transaction-start", false);
		const first = nativeInventoryRetentionDiagnosticsFrom(error);
		expect(first.retentionBoundary).toEqual(boundary);
		Reflect.set(first.retentionBoundary!, "operation", "synthetic-private-query");
		expect(nativeInventoryRetentionDiagnosticsFrom(error)).toEqual({
			failurePhase: "unknown",
			failureCode: "unknown",
			retentionBoundary: boundary,
		});
	});

	it("does not read native error getters when recording local failure evidence", () => {
		let reads = 0;
		const error = Object.defineProperty({}, "meta", {
			get() {
				reads++;
				throw new Error("synthetic-private");
			},
		});
		rememberNativeInventoryRetentionBoundary(error, "run-recheck", true);
		expect(nativeInventoryRetentionDiagnosticsFrom(error)).toEqual({
			failurePhase: "unknown",
			failureCode: "unknown",
			retentionBoundary: {
				operation: "run-recheck",
				transactionEntered: true,
				retryObserved: false,
				nativeCode: "unknown",
			},
		});
		expect(reads).toBe(0);
	});

	// Break caught: a worker failure loses the evidence needed to distinguish
	// unentered admission from an entered query, encouraging unsafe retries.
	it("retains bounded evidence in diagnostic projection without copying private values", () => {
		expect(
			nativeInventoryRetentionDiagnosticsFrom({
				failurePhase: "retention",
				failureCode: "P1008",
				retentionBoundary: boundary,
				message: "synthetic-private-message",
				cause: { query: "synthetic-private-query" },
			}),
		).toEqual({ failurePhase: "retention", failureCode: "P1008", retentionBoundary: boundary });
	});

	it("retains bounded evidence through the strict failed worker result parser", () => {
		expect(
			parseNativeInventoryRetentionWorkerResult(
				{
					status: "failed",
					failurePhase: "retention",
					failureCode: "P1008",
					retentionBoundary: boundary,
				},
				input,
			),
		).toEqual({
			status: "failed",
			failurePhase: "retention",
			failureCode: "P1008",
			retentionBoundary: boundary,
		});
	});

	it.each([
		{ ...boundary, operation: "synthetic-private-query" },
		{ ...boundary, transactionEntered: "false" },
		{ ...boundary, nativeCode: "synthetic-private-code" },
		{ ...boundary, identifier: "synthetic-private-identifier" },
	])("rejects malformed boundary evidence without weakening the old failure shape", (value) => {
		expect(nativeInventoryRetentionDiagnosticsFrom({ retentionBoundary: value })).toEqual({
			failurePhase: "unknown",
			failureCode: "unknown",
		});
		expect(
			parseNativeInventoryRetentionWorkerResult(
				{
					status: "failed",
					failurePhase: "retention",
					failureCode: "P1008",
					retentionBoundary: value,
				},
				input,
			),
		).toBeNull();
		expect(
			parseNativeInventoryRetentionWorkerResult(
				{ status: "failed", failurePhase: "retention", failureCode: "P1008" },
				input,
			),
		).toEqual({ status: "failed", failurePhase: "retention", failureCode: "P1008" });
	});

	it("does not read boundary getters or inherited evidence", () => {
		let reads = 0;
		const hostile = Object.defineProperty({}, "operation", {
			get() {
				reads++;
				throw new Error("private");
			},
		});
		for (const value of [hostile, Object.create(boundary)]) {
			expect(nativeInventoryRetentionDiagnosticsFrom({ retentionBoundary: value })).toEqual({
				failurePhase: "unknown",
				failureCode: "unknown",
			});
		}
		expect(reads).toBe(0);
	});
});
