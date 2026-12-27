import { HISTORY_SOURCE_MAX_COUNT } from "@arr/shared";
import { describe, expect, it } from "vitest";
import {
	type HistoryTotalSnapshot,
	readHistoryTotal,
	rememberHistoryTotal,
} from "../history-provider-total.js";

const publication: HistoryTotalSnapshot = {
	ownerId: "owner",
	instanceId: "instance",
	service: "sonarr",
	connectionGeneration: 1,
	publicationRevision: 4,
	observedAt: "2026-09-01T12:00:00.000Z",
	total: 94_484,
};

describe("History provider totals", () => {
	it("only exposes a count for the same application, owner, source and publication", () => {
		const client = {};
		rememberHistoryTotal(client, publication);
		expect(readHistoryTotal(client, publication)).toBe(94_484);
		expect(readHistoryTotal({}, publication)).toBeNull();
		for (const different of [
			{ ownerId: "other" },
			{ instanceId: "other" },
			{ service: "radarr" },
			{ connectionGeneration: 2 },
			{ publicationRevision: 5 },
			{ observedAt: "2026-09-01T12:00:01.000Z" },
		] as const) {
			expect(readHistoryTotal(client, { ...publication, ...different })).toBeNull();
		}
	});

	it("evicts the oldest publication and clears a missing count without losing zero", () => {
		const client = {};
		rememberHistoryTotal(client, publication);
		for (let i = 0; i < HISTORY_SOURCE_MAX_COUNT; i++) {
			rememberHistoryTotal(client, { ...publication, instanceId: String(i), total: 0 });
		}
		expect(readHistoryTotal(client, publication)).toBeNull();
		const next = { ...publication, instanceId: "0" };
		expect(readHistoryTotal(client, next)).toBe(0);
		rememberHistoryTotal(client, { ...next, total: null });
		expect(readHistoryTotal(client, next)).toBeNull();
	});
});
