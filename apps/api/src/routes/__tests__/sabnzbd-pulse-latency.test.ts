import { once } from "node:events";
import { createServer } from "node:http";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { createInjectAuthenticated, setupAuthInjection } from "./test-helpers.js";

vi.mock("../../lib/pulse/collectors.js", async () => {
	const { collectSabnzbdSignals } = await import("../../lib/pulse/sabnzbd-collector.js");
	async function collectCacheStaleness() {
		return [
			{
				id: "cache-jellyfin-unavailable-inst-jellyfin-jellyfin_episode",
				severity: "warning" as const,
				category: "health" as const,
				title: "Jellyfin: Jellyfin episodes cache evidence is unavailable",
				detail: "Cache evidence is unavailable.",
				actionUrl: "/settings",
				actionLabel: "Check settings",
				source: "jellyfin",
				timestamp: new Date().toISOString(),
			},
		];
	}
	async function collectSchedulerHealth() {
		return [
			{
				id: "new-device-history-paused",
				severity: "warning" as const,
				category: "operations" as const,
				title: "New-device alerts are paused",
				detail: "The 30-day session history could not verify whether a device is new.",
				actionUrl: "/pulse#new-device-history-paused",
				actionLabel: "View in Pulse",
				source: "system",
				timestamp: new Date().toISOString(),
			},
		];
	}
	return {
		pulseCollectors: [collectCacheStaleness, collectSchedulerHealth, collectSabnzbdSignals],
	};
});

import { invalidatePulseCache, registerPulseRoutes } from "../pulse.js";

it("bounds stalled SABnzbd instances while preserving other Pulse evidence and recovering on the next read", async () => {
	const arrivals: Array<{ instance: string; at: number }> = [];
	let recover = false;
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const instance = url.pathname.split("/")[1] ?? "";
		arrivals.push({ instance, at: performance.now() });
		if (!recover && (instance === "instance0" || instance === "instance1")) return;
		const body =
			url.searchParams.get("mode") === "warnings" ? { warnings: [] } : { history: { slots: [] } };
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify(body));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Expected an owned loopback listener");

	const app = Fastify({ logger: false });
	const userId = "synthetic-owner";
	try {
		setupAuthInjection(app, { id: userId, username: "admin" });
		app.decorate("schedulerRegistry", { list: () => [] } as never);
		const instances = Array.from({ length: 3 }, (_, index) => ({
			id: `sab-${index}`,
			userId,
			service: "SABNZBD",
			label: `Owned fixture ${index}`,
			baseUrl: `http://127.0.0.1:${address.port}/instance${index}`,
			encryptedApiKey: "synthetic",
			encryptionIv: "synthetic",
			enabled: true,
		}));
		const findMany = vi.fn(
			({ where }: { where: { userId?: string; enabled?: boolean; service?: string } }) => {
				if (where.userId !== userId || where.enabled !== true)
					throw new Error("Missing owner predicate");
				if (where.service === "SABNZBD") return Promise.resolve(instances);
				return Promise.resolve([]);
			},
		);
		app.decorate("prisma", { serviceInstance: { findMany } } as never);
		app.decorate("encryptor", { decrypt: () => "synthetic-ephemeral" } as never);
		await app.register(registerPulseRoutes);
		await app.ready();

		invalidatePulseCache(userId);
		const readPulse = createInjectAuthenticated(app);
		const firstStarted = performance.now();
		const firstResponse = await readPulse("GET", "/pulse?attentionOnly=true");
		const firstElapsed = Math.round(performance.now() - firstStarted);
		expect(firstResponse.statusCode).toBe(200);
		expect(findMany).toHaveBeenCalledWith({ where: { userId, service: "SABNZBD", enabled: true } });
		const first = firstResponse.json();
		expect(first.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "cache-jellyfin-unavailable-inst-jellyfin-jellyfin_episode",
					severity: "warning",
				}),
				expect.objectContaining({ id: "new-device-history-paused", severity: "warning" }),
				expect.objectContaining({ id: "sabnzbd-offline-sab-0", severity: "critical" }),
				expect.objectContaining({ id: "sabnzbd-offline-sab-1", severity: "critical" }),
			]),
		);
		expect(first.items.some((item: { id: string }) => item.id === "sabnzbd-offline-sab-2")).toBe(
			false,
		);
		expect(first.summary).toMatchObject({ warning: 2, critical: 2, info: 0 });

		const firstProvider = arrivals.find((item) => item.instance === "instance0")!;
		const secondProvider = arrivals.find((item) => item.instance === "instance1")!;
		const thirdProvider = arrivals.find((item) => item.instance === "instance2")!;
		expect(secondProvider.at - firstProvider.at).toBeLessThan(1_000);
		expect(thirdProvider.at - firstProvider.at).toBeGreaterThan(7_500);
		expect(firstElapsed).toBeGreaterThan(7_500);
		expect(firstElapsed).toBeLessThan(12_000);

		recover = true;
		invalidatePulseCache(userId);
		const recovery = await readPulse("GET", "/pulse?attentionOnly=true");
		expect(recovery.statusCode).toBe(200);
		const recovered = recovery.json();
		expect(recovered.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "cache-jellyfin-unavailable-inst-jellyfin-jellyfin_episode",
					severity: "warning",
				}),
				expect.objectContaining({ id: "new-device-history-paused", severity: "warning" }),
			]),
		);
		expect(
			recovered.items.some(
				(item: { id: string }) =>
					item.id.startsWith("sabnzbd-offline-") || item.id.startsWith("sabnzbd-unavailable-"),
			),
		).toBe(false);
		expect(recovered.summary).toMatchObject({ warning: 2, critical: 0, info: 0 });
		expect(JSON.stringify(recovered)).not.toContain("synthetic-ephemeral");
	} finally {
		await app.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 30_000);

it("keeps an instance slot until a quick failure's sibling request settles", async () => {
	const activeByInstance = new Map<string, number>();
	const activeInstances = new Set<string>();
	const arrivals: Array<{ instance: string; at: number }> = [];
	let maximumActiveInstances = 0;
	let heldSiblingFinishedAt = 0;
	let recover = false;
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const instance = url.pathname.split("/")[1] ?? "";
		const mode = url.searchParams.get("mode");
		const at = performance.now();
		arrivals.push({ instance, at });
		activeByInstance.set(instance, (activeByInstance.get(instance) ?? 0) + 1);
		activeInstances.add(instance);
		maximumActiveInstances = Math.max(maximumActiveInstances, activeInstances.size);
		response.once("finish", () => {
			const remaining = (activeByInstance.get(instance) ?? 1) - 1;
			activeByInstance.set(instance, remaining);
			if (remaining === 0) activeInstances.delete(instance);
			if (instance === "instance0" && mode === "history") heldSiblingFinishedAt = performance.now();
		});

		if (!recover && instance === "instance0" && mode === "warnings") {
			response.writeHead(503, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: "private synthetic failure" }));
			return;
		}
		const sendSuccess = () => {
			const body = mode === "warnings" ? { warnings: [] } : { history: { slots: [] } };
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		};
		if (!recover && instance === "instance0" && mode === "history") {
			setTimeout(sendSuccess, 400);
			return;
		}
		setTimeout(sendSuccess, 10);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Expected an owned loopback listener");

	const app = Fastify({ logger: false });
	const userId = "synthetic-owner";
	try {
		setupAuthInjection(app, { id: userId, username: "admin" });
		app.decorate("schedulerRegistry", { list: () => [] } as never);
		const instances = Array.from({ length: 4 }, (_, index) => ({
			id: `sab-${index}`,
			userId,
			service: "SABNZBD",
			label: `Owned fixture ${index}`,
			baseUrl: `http://127.0.0.1:${address.port}/instance${index}`,
			encryptedApiKey: "synthetic",
			encryptionIv: "synthetic",
			enabled: true,
		}));
		app.decorate("prisma", {
			serviceInstance: {
				findMany: vi.fn().mockResolvedValue(instances),
			},
		} as never);
		app.decorate("encryptor", { decrypt: () => "synthetic-ephemeral" } as never);
		await app.register(registerPulseRoutes);
		await app.ready();
		invalidatePulseCache(userId);
		const readPulse = createInjectAuthenticated(app);

		const first = await readPulse("GET", "/pulse?attentionOnly=true");
		expect(first.statusCode).toBe(200);
		const firstItems = first.json().items;
		expect(firstItems).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "cache-jellyfin-unavailable-inst-jellyfin-jellyfin_episode",
				}),
				expect.objectContaining({ id: "new-device-history-paused" }),
			]),
		);
		expect(firstItems.filter((item: { source: string }) => item.source === "sabnzbd")).toEqual([
			expect.objectContaining({ id: "sabnzbd-offline-sab-0", severity: "critical" }),
		]);
		// This cap applies to a single collection; independent cold requests have
		// their own concurrency and are not serialized by this collector.
		expect(maximumActiveInstances).toBe(2);
		expect(heldSiblingFinishedAt).toBeGreaterThan(0);
		const thirdInstanceStartedAt = arrivals.find((arrival) => arrival.instance === "instance2")?.at;
		expect(thirdInstanceStartedAt).toBeGreaterThan(heldSiblingFinishedAt);

		recover = true;
		invalidatePulseCache(userId);
		const recovered = await readPulse("GET", "/pulse?attentionOnly=true");
		expect(recovered.statusCode).toBe(200);
		const recoveredItems = recovered.json().items;
		expect(recoveredItems).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "cache-jellyfin-unavailable-inst-jellyfin-jellyfin_episode",
				}),
				expect.objectContaining({ id: "new-device-history-paused" }),
			]),
		);
		expect(recoveredItems.filter((item: { source: string }) => item.source === "sabnzbd")).toEqual(
			[],
		);
		expect(maximumActiveInstances).toBe(2);
	} finally {
		await app.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10_000);
