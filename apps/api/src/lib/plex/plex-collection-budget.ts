import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { PlexReadContext, PlexReadPhase } from "./plex-client.js";

function passStats() {
	const history = () => ({ pages: 0, rows: 0, keyGaps: 0, duplicates: 0, cappedPages: 0 });
	return {
		requests: {} as Partial<Record<PlexReadPhase, number>>,
		read: history(),
		verify: history(),
		durationMs: 0,
	};
}

const CANONICAL_COLLECTION_BUDGET_MS = 10 * 60 * 1000;

export class PlexCollectionDeadlineError extends Error {
	constructor() {
		super("Plex canonical collection deadline exceeded");
	}
}

/**
 * Bounds collection only, never a publication transaction. If a dependency
 * ignores cancellation, its late result has no path back to the publisher.
 */
export async function collectWithinPlexBudget<T>(
	log: FastifyBaseLogger,
	collect: (context: PlexReadContext) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) throw new Error("Plex canonical collection cancelled.");
	const controller = new AbortController();
	const collectionId = randomUUID();
	const startedAt = performance.now();
	let lastRead: PlexReadPhase | "not-started" = "not-started";
	let requests = 0;
	const preliminary = passStats(),
		terminal = passStats();
	let active = preliminary;
	let began = startedAt;
	const timeoutError = new PlexCollectionDeadlineError();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			// Reject first so an abort-aware collector cannot turn expiry into a
			// partial success by swallowing the transport cancellation.
			reject(timeoutError);
			controller.abort(timeoutError);
		}, CANONICAL_COLLECTION_BUDGET_MS);
		timer.unref?.();
	});
	try {
		const result = await Promise.race([
			deadline,
			collect({
				collectionId,
				signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
				beginTerminalCollection: () => {
					const now = performance.now();
					preliminary.durationMs = Math.round(now - began);
					began = now;
					active = terminal;
				},
				historyStats: (verification) => (verification ? active.verify : active.read),
				onRequest: (phase) => {
					active.requests[phase] = (active.requests[phase] ?? 0) + 1;
					lastRead = phase;
					requests++;
				},
			}),
		]);
		if (signal?.aborted) throw new Error("Plex canonical collection cancelled.");
		controller.signal.throwIfAborted();
		return result;
	} finally {
		clearTimeout(timer);
		active.durationMs = Math.round(performance.now() - began);
		log.info(
			{
				category: "plex-canonical-collection",
				collectionId,
				lastPass: active === terminal ? "terminal" : "preliminary",
				outcome: signal?.aborted
					? "cancelled"
					: controller.signal.aborted
						? "deadline-exceeded"
						: "settled",
				lastRead,
				requests,
				// Snapshot at settlement. A slow, cancelled transport may still
				// resolve, but cannot change the recorded budget or publish data.
				passes: structuredClone({ preliminary, terminal }),
				durationMs: Math.round(performance.now() - startedAt),
			},
			"Plex canonical collection settled",
		);
	}
}
