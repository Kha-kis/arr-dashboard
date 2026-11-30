import { createHash } from "node:crypto";
import { z } from "zod";

/** Scope availability is pinned to the provider release exercised in the owned lab. */
const VERIFIED_VERSION = "5.0.0.3041";
const PAGE_SIZE = 500;
const MAX_PAGES = 6;
const MAX_CATALOG_SIZE = 4096;
const MAX_READS = 3 + 2 * MAX_PAGES;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const DEADLINE_MS = 8000;

const providerId = z.number().int().positive().max(2147483647);
const versionSchema = z.object({ appName: z.literal("Sonarr"), version: z.string() });
const catalogSchema = z.array(z.object({ id: providerId })).max(MAX_CATALOG_SIZE);
const wantedSchema = z.object({
	page: z.number().int().positive(),
	pageSize: z.number().int().positive().max(PAGE_SIZE),
	totalRecords: z
		.number()
		.int()
		.nonnegative()
		.max(PAGE_SIZE * MAX_PAGES),
	records: z.array(z.object({ id: providerId, seriesId: providerId })).max(PAGE_SIZE),
});

export type WantedCoverageBookmark = Readonly<{ witness: string; after: number }>;

type Scope = {
	catalogSeries: number;
	seriesId: number;
	bookmark: WantedCoverageBookmark;
	bookmarkReset: boolean;
	wrapped: boolean;
};
type UnavailableReason =
	| "provider-unavailable"
	| "unsupported-version"
	| "catalog-unavailable"
	| "catalog-empty"
	| "scope-unavailable"
	| "connection-changed";
export type WantedCoverage =
	| ({ status: "scoped"; globalCoverage: "incomplete"; observedEpisodes: number } & Scope)
	| {
			status: "unavailable";
			globalCoverage: "incomplete";
			reason: UnavailableReason;
			bookmark: null;
	  }
	| ({ status: "unavailable"; globalCoverage: "incomplete"; reason: "scope-unavailable" } & Scope);

export function wantedCoverageUnavailable(reason: UnavailableReason): WantedCoverage {
	return { status: "unavailable", globalCoverage: "incomplete", reason, bookmark: null };
}

type ReadResponse = (path: string, remainingMs: number) => Promise<Response>;

function makeBoundedReader(read: ReadResponse) {
	const deadline = performance.now() + DEADLINE_MS;
	let reads = 0;
	let bytes = 0;
	const remaining = () => Math.floor(deadline - performance.now());
	return async (path: string): Promise<unknown> => {
		if (reads === MAX_READS || remaining() <= 0) throw new Error("Diagnostic read limit");
		reads++;
		const response = await read(path, Math.max(1, remaining()));
		if (!response.ok || !response.body) {
			void response.body?.cancel().catch(() => {});
			throw new Error("Diagnostic response unavailable");
		}
		const reader = response.body.getReader();
		const decoder = new TextDecoder("utf-8", { fatal: true });
		const chunks: string[] = [];
		let responseBytes = 0;
		let finished = false;
		try {
			while (remaining() > 0) {
				// The fetcher's remaining budget also bounds the response stream.
				const result = await reader.read();
				if (result.done) {
					finished = true;
					break;
				}
				responseBytes += result.value.byteLength;
				bytes += result.value.byteLength;
				if (responseBytes > MAX_RESPONSE_BYTES || bytes > MAX_TOTAL_BYTES) {
					throw new Error("Diagnostic byte limit");
				}
				chunks.push(decoder.decode(result.value, { stream: true }));
			}
			if (!finished || remaining() <= 0) throw new Error("Diagnostic time limit");
			chunks.push(decoder.decode());
			return JSON.parse(chunks.join(""));
		} finally {
			if (!finished) void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	};
}

type ReadJson = ReturnType<typeof makeBoundedReader>;

async function readCatalog(read: ReadJson): Promise<number[]> {
	const catalog = catalogSchema.parse(await read("/api/v5/series"));
	const ids = new Set(catalog.map(({ id }) => id));
	if (ids.size !== catalog.length) throw new Error("Duplicate series identity");
	return [...ids].sort((a, b) => a - b);
}

async function readScope(
	read: ReadJson,
	mode: "missing" | "cutoff",
	seriesId: number,
): Promise<Set<number>> {
	let total: number | undefined;
	let pageSize: number | undefined;
	const seen = new Set<number>();
	for (let page = 1; page <= MAX_PAGES; page++) {
		const query = new URLSearchParams({
			seriesIds: String(seriesId),
			page: String(page),
			pageSize: String(PAGE_SIZE),
			sortKey: "airDateUtc",
			sortDirection: "descending",
			monitored: "true",
		});
		const result = wantedSchema.parse(await read("/api/v5/wanted/" + mode + "?" + query));
		total ??= result.totalRecords;
		pageSize ??= result.pageSize;
		const expectedPageCount = Math.min(pageSize, total - seen.size);
		if (
			result.page !== page ||
			result.totalRecords !== total ||
			result.pageSize !== pageSize ||
			result.records.length !== expectedPageCount
		)
			throw new Error("Incomplete scoped inventory");
		for (const record of result.records) {
			if (record.seriesId !== seriesId || seen.has(record.id)) {
				throw new Error("Unproven scoped identity");
			}
			seen.add(record.id);
		}
		if (seen.size === total) return seen;
	}
	throw new Error("Scoped page limit");
}

/** Observe one scope only. This never provides a complete hunt inventory or command permission. */
export async function observeWantedCoverage(
	fetch: ReadResponse,
	connectionWitness: string,
	mode: "missing" | "cutoff",
	bookmark?: WantedCoverageBookmark,
): Promise<WantedCoverage> {
	const read = makeBoundedReader(fetch);
	try {
		const version = versionSchema.parse(await read("/api/v3/system/status"));
		if (version.version !== VERIFIED_VERSION)
			return wantedCoverageUnavailable("unsupported-version");
	} catch {
		return wantedCoverageUnavailable("provider-unavailable");
	}

	let series: number[];
	try {
		series = await readCatalog(read);
		const confirmed = await readCatalog(read);
		if (series.length !== confirmed.length || series.some((id, i) => id !== confirmed[i])) {
			return wantedCoverageUnavailable("catalog-unavailable");
		}
	} catch {
		return wantedCoverageUnavailable("catalog-unavailable");
	}
	if (series.length === 0) return wantedCoverageUnavailable("catalog-empty");

	const witness = createHash("sha256")
		.update(JSON.stringify([connectionWitness, mode, series]))
		.digest("hex");
	const previous =
		bookmark?.witness === witness && series.includes(bookmark.after) ? bookmark.after : undefined;
	const next = previous === undefined ? series[0] : series.find((id) => id > previous);
	const seriesId = next ?? series[0]!;
	const scope = {
		catalogSeries: series.length,
		seriesId,
		bookmark: { witness, after: seriesId },
		bookmarkReset: bookmark !== undefined && previous === undefined,
		wrapped: next === undefined,
	};
	try {
		const first = await readScope(read, mode, seriesId);
		const confirmed = await readScope(read, mode, seriesId);
		if (first.size !== confirmed.size || [...first].some((id) => !confirmed.has(id))) {
			throw new Error("Scoped membership changed");
		}
		return {
			...scope,
			status: "scoped",
			globalCoverage: "incomplete",
			observedEpisodes: first.size,
		};
	} catch {
		return {
			...scope,
			status: "unavailable",
			globalCoverage: "incomplete",
			reason: "scope-unavailable",
		};
	}
}
