/**
 * Streaming library fetcher for the ARR services.
 *
 * Background (issue #427):
 * The SDK's `client.series.getAll()` / `movie.getAll()` / `artist.getAll()` /
 * `author.getAll()` calls `response.json()` under the hood, which buffers the
 * ENTIRE response body in memory and then parses it into a JS array in one
 * allocation. For a 1.5M-track Lidarr library (~50k artist objects with
 * embedded statistics) this is a 200-500 MB heap spike before any of the
 * library-sync pop-drain logic (PR #443) can release memory.
 *
 * This helper bypasses the SDK for that one heavy fetch. It streams the
 * response body through @streamparser/json, yielding individual items as
 * they parse. Peak memory is bounded by:
 *   - The streaming parser's internal buffer (~tens of KB)
 *   - One in-flight HTTP chunk (~32 KB from undici)
 *   - The caller's current batch
 *
 * Everything else (cutoff-unmet, tag lookups, individual item operations)
 * keeps using the SDK — those endpoints are paginated or small enough that
 * the buffer-then-parse pattern is fine.
 */

import { JSONParser, TokenType } from "@streamparser/json";
import { radarrV3, sonarrV3 } from "arr-sdk/protocol";
import type { FastifyBaseLogger } from "fastify";

import type { ServiceInstance } from "../../lib/prisma.js";
import { getErrorMessage } from "../utils/error-message.js";
import type { ArrClientFactory, ClientInstanceData } from "./client-factory.js";

/**
 * The bulk-list endpoint per ARR service. These are the same endpoints the
 * SDK's `getAll()` calls hit — we just consume them via a streaming parser
 * instead of `response.json()`.
 */
const BULK_LIST_PATH: Record<string, string> = {
	SONARR: sonarrV3.series(),
	RADARR: radarrV3.movies(),
	LIDARR: "/api/v1/artist",
	READARR: "/api/v1/author",
};

// Allow plenty of headroom for huge libraries — Lidarr with 1.5M tracks can
// take a few minutes end-to-end. The streaming nature means we yield work to
// the caller continuously, so this is just an upper bound on total wall time.
const STREAM_TIMEOUT_MS = 10 * 60_000; // 10 minutes

export interface StreamLibraryOptions {
	/** Override the timeout (mostly for tests). */
	timeoutMs?: number;
	/**
	 * Override the endpoint path. Defaults to the service's bulk-list endpoint
	 * (e.g. `/api/v3/series` for SONARR). Useful for fetching album / book
	 * lists from Lidarr/Readarr where the default bulk endpoint targets the
	 * parent resource (artist / author).
	 */
	path?: string;
}

/**
 * Stream items from an ARR service's JSON-array endpoint.
 *
 * Default path is the service's bulk-list endpoint (series/movie/artist/
 * author). Pass `options.path` to stream a different top-level-array
 * endpoint on the same instance — e.g. `/api/v1/album` against a Lidarr
 * instance.
 *
 * @throws if the response is not OK (HTTP 4xx/5xx) or if the parser hits
 *         malformed JSON. Caller is responsible for transaction handling and
 *         partial-progress semantics.
 */
export async function* streamLibraryItems(
	factory: ArrClientFactory,
	instance: ClientInstanceData & Pick<ServiceInstance, "service" | "label">,
	log: FastifyBaseLogger,
	options?: StreamLibraryOptions,
): AsyncGenerator<Record<string, unknown>, void, undefined> {
	const path = options?.path ?? BULK_LIST_PATH[instance.service];
	if (!path) {
		throw new Error(`streamLibraryItems: unsupported service ${instance.service}`);
	}

	const startedAt = Date.now();
	const response = await factory.rawRequest(instance, path, {
		method: "GET",
		timeout: options?.timeoutMs ?? STREAM_TIMEOUT_MS,
	});
	const headerWaitMs = Math.max(0, Date.now() - startedAt);

	// A proxy can return a valid sub-array with a partial status or range.
	// It must not authorize deleting every item outside that slice.
	if (response.status !== 200 || response.headers.has("content-range")) {
		await response.body?.cancel().catch(() => {});
		if (!response.ok) throw new Error(`streamLibraryItems: HTTP ${response.status} from ${path}`);
		throw new Error(`streamLibraryItems: partial inventory from ${path}`);
	}

	if (!response.body) {
		throw new Error(`streamLibraryItems: empty response body from ${path}`);
	}

	// `$.*` selects every direct child of the root. For the ARR bulk-list
	// endpoints (top-level JSON arrays), that means each array element.
	// `keepStack: false` lets the parser discard processed elements instead of
	// retaining them for ancestor queries — our memory win.
	const parser = new JSONParser({ paths: ["$.*"], keepStack: false });
	const queue: Array<Record<string, unknown>> = [];
	let parserError: Error | null = null;
	let itemCount = 0;
	let rootTokenSeen = false;

	// ARR bulk-list responses are top-level arrays. Check the first tokenizer
	// token to reject other roots without buffering the response, including an
	// empty object that would otherwise look like an empty inventory.
	parser.onToken = ({ token }) => {
		if (rootTokenSeen) return;
		rootTokenSeen = true;
		if (token !== TokenType.LEFT_BRACKET) {
			parserError = new Error("streamLibraryItems: expected a top-level JSON array");
		}
	};

	parser.onValue = ({ value }) => {
		// Every direct array member must be a record. Skipping a malformed
		// member could make a partial inventory look complete to the cache
		// pruner. Fail collection before publishing any staged rows.
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			queue.push(value as Record<string, unknown>);
			itemCount++;
			return;
		}
		parserError = new Error("streamLibraryItems: expected an object in the top-level JSON array");
	};
	parser.onError = (err) => {
		parserError = err;
	};

	const reader = response.body.getReader();
	const consumeStartedAt = Date.now();
	try {
		while (true) {
			if (parserError) throw parserError;
			const { done, value } = await reader.read();
			if (done) break;
			parser.write(value);
			// Check for parser error BEFORE draining the queue. parser.write can
			// set parserError synchronously mid-chunk after the parser has
			// already emitted some valid items earlier in the same chunk —
			// yielding those items first would let a partial-corruption stream
			// produce DB writes for items that came from a stream we're about
			// to reject. Surface the error first; let the caller decide what
			// to do with the partial items (typically: discard the in-flight
			// transaction).
			if (parserError) throw parserError;
			while (queue.length > 0) {
				const item = queue.shift();
				if (item) yield item;
			}
		}
		// Flush the parser — but only if it hasn't already auto-ended after a
		// complete top-level value. @streamparser/json with the default
		// `separator: undefined` auto-ends at `]`/`}`. Calling end() again on
		// an already-ended tokenizer throws "ended in the middle of a token".
		// We still call end() when not auto-ended so that a truncated stream
		// (network disconnect mid-JSON) surfaces a clear error.
		if (!parser.isEnded) {
			parser.end();
		}
		if (parserError) throw parserError;
		if (!rootTokenSeen) throw new Error("streamLibraryItems: missing inventory document");
		while (queue.length > 0) {
			const item = queue.shift();
			if (item) yield item;
		}
		try {
			log.info(
				{
					category: "arr-library-stream-timing",
					service: instance.service.toLowerCase(),
					headerWaitMs,
					consumeMs: Math.max(0, Date.now() - consumeStartedAt),
					itemCount,
				},
				"ARR library stream timing",
			);
		} catch {
			// Timing diagnostics cannot change a successful provider read.
		}

		log.debug(
			{
				instanceId: instance.id,
				service: instance.service,
				itemCount,
				durationMs: Date.now() - startedAt,
			},
			"Streamed library items from ARR endpoint",
		);
	} catch (err) {
		log.warn(
			{
				err,
				message: getErrorMessage(err),
				instanceId: instance.id,
				service: instance.service,
				itemsBeforeError: itemCount,
			},
			"Stream of ARR library items failed",
		);
		throw err;
	} finally {
		// Cancel reads if the consumer aborted (e.g., transaction failure
		// upstream). releaseLock() alone doesn't cancel the underlying body
		// stream; cancel() does — important so we don't leak an open
		// connection to the *arr instance.
		try {
			reader.releaseLock();
		} catch {
			// ignore — reader may already be released if done was hit
		}
		response.body.cancel().catch(() => {
			// Ignore — body may already be drained/closed.
		});
	}
}
