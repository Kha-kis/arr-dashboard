/**
 * Grab detection for hunt executor.
 *
 * After triggering search commands on *arr instances, these functions
 * detect which items were actually grabbed (downloaded) by checking
 * the instance's history API first, falling back to queue scanning.
 */

import type { LidarrClient } from "arr-sdk/lidarr";
import type { RadarrClient } from "arr-sdk/radarr";
import type { ReadarrClient } from "arr-sdk/readarr";
import type { SonarrClient } from "arr-sdk/sonarr";
import { delay } from "../utils/delay.js";
import { GRAB_CHECK_DELAY_MS } from "./constants.js";
import type { HuntLogger } from "./hunt-filters.js";
import type { ApiCallCounter } from "./pagination-helpers.js";

export interface GrabbedItem {
	title: string;
	quality?: string;
	indexer?: string;
	size?: number;
}

export interface GrabDetectionResult {
	items: GrabbedItem[];
	/** True when both history and queue detection failed — itemsGrabbed count is unreliable */
	failed: boolean;
}

interface SonarrRadarrGrabDetectionResult extends GrabDetectionResult {
	source: "history" | "queue" | "unavailable";
	observedCount: number;
}

/**
 * Detect grabbed items from history using SDK.
 * Checks the instance's history for "grabbed" events that occurred after
 * search commands were triggered, matching by movie/series/episode IDs.
 *
 * Falls back to queue-based detection on failure.
 */
export async function detectGrabbedItemsFromHistoryWithSdk(
	client: SonarrClient | RadarrClient,
	searchStartTime: Date,
	searchedMovieIds: number[],
	searchedSeriesIds: number[],
	searchedEpisodeIds: number[],
	counter: ApiCallCounter,
	logger: HuntLogger,
): Promise<SonarrRadarrGrabDetectionResult> {
	try {
		await delay(GRAB_CHECK_DELAY_MS);

		counter.count++;
		// Server-side filter by `eventType=grabbed` (primary). Originally broken
		// in arr-sdk 0.6.0 — Radarr/Sonarr's .NET model binder rejects the
		// string "grabbed" because it binds eventType as `int[]`, not the enum
		// from OpenAPI (issue #472). Fixed upstream in arr-sdk 0.7.0 which now
		// translates string event types to numeric .NET enum values inside the
		// SDK before forwarding.
		const history = await client.history.get({
			pageSize: 100,
			sortKey: "date",
			sortDirection: "descending",
			eventType: "grabbed",
		});

		const grabbedItems: GrabbedItem[] = [];
		const observedIds = new Set<number>();
		const observedAt = Date.now();

		for (const record of history.records ?? []) {
			// Defensive guard (belt-and-suspenders with the server-side filter
			// above). arr-sdk's `encodeEventType` returns `undefined` on
			// unknown enum keys and `buildQueryParams` strips undefined values
			// — so a future typo, SDK regression, or upstream rename of the
			// enum key would silently bypass the server filter, returning
			// imports/deletes that share IDs with searched items. Without this
			// guard, those would be over-counted as grabs with no warning.
			if (record.eventType !== "grabbed") continue;
			const eventDate = new Date(record.date ?? "");
			if (eventDate < searchStartTime) continue;

			const recordAny = record as Record<string, unknown>;
			const isMatchingMovie =
				recordAny.movieId && searchedMovieIds.includes(recordAny.movieId as number);
			const isMatchingSeries =
				recordAny.seriesId && searchedSeriesIds.includes(recordAny.seriesId as number);
			const isMatchingEpisode =
				recordAny.episodeId && searchedEpisodeIds.includes(recordAny.episodeId as number);

			if (isMatchingMovie || isMatchingSeries || isMatchingEpisode) {
				const id = record.id;
				if (
					typeof id === "number" &&
					Number.isSafeInteger(id) &&
					id > 0 &&
					Number.isFinite(eventDate.getTime()) &&
					eventDate.getTime() <= observedAt
				) {
					observedIds.add(id);
				}
				const dataObj = (recordAny.data ?? {}) as Record<string, unknown>;

				let size: number | undefined;
				const sizeValue = dataObj.size ?? recordAny.size;
				if (typeof sizeValue === "number") {
					size = sizeValue;
				} else if (typeof sizeValue === "string") {
					const parsed = Number.parseInt(sizeValue, 10);
					if (!Number.isNaN(parsed)) {
						size = parsed;
					}
				}

				const qualityObj = recordAny.quality as Record<string, unknown> | undefined;
				const qualityName =
					((qualityObj?.quality as Record<string, unknown>)?.name as string | undefined) ??
					(qualityObj?.name as string | undefined);

				const indexer = (dataObj.indexer ?? recordAny.indexer) as string | undefined;
				const title = (recordAny.sourceTitle ??
					dataObj.releaseTitle ??
					dataObj.title ??
					"Unknown") as string;

				grabbedItems.push({
					title,
					quality: qualityName,
					indexer,
					size,
				});
			}
		}

		return {
			items: grabbedItems,
			failed: false,
			source: Array.isArray(history.records) ? "history" : "unavailable",
			observedCount: observedIds.size,
		};
	} catch (error) {
		logger.warn(
			{ err: error },
			"History-based grab detection failed, falling back to queue detection",
		);
		return detectGrabbedItemsFromQueueWithSdk(
			client,
			searchedMovieIds,
			searchedSeriesIds,
			searchedEpisodeIds,
			counter,
			logger,
		);
	}
}

/**
 * Detect grabbed items from queue using SDK (fallback).
 * Note: Returns empty array on failure since the hunt searches were still triggered,
 * we just couldn't verify what was grabbed. The hunt result will still be accurate
 * for itemsSearched, just not for itemsGrabbed.
 */
export async function detectGrabbedItemsFromQueueWithSdk(
	client: SonarrClient | RadarrClient,
	searchedMovieIds: number[],
	searchedSeriesIds: number[],
	searchedEpisodeIds: number[],
	counter: ApiCallCounter,
	logger: HuntLogger,
): Promise<SonarrRadarrGrabDetectionResult> {
	try {
		counter.count++;
		const queue = await client.queue.get({ pageSize: 1000 });
		const grabbedItems: GrabbedItem[] = [];

		for (const item of queue.records ?? []) {
			const itemAny = item as Record<string, unknown>;
			const isMatchingMovie =
				itemAny.movieId && searchedMovieIds.includes(itemAny.movieId as number);
			const isMatchingSeries =
				itemAny.seriesId && searchedSeriesIds.includes(itemAny.seriesId as number);
			const isMatchingEpisode =
				itemAny.episodeId && searchedEpisodeIds.includes(itemAny.episodeId as number);

			if (isMatchingMovie || isMatchingSeries || isMatchingEpisode) {
				const qualityObj = itemAny.quality as Record<string, unknown> | undefined;
				grabbedItems.push({
					title: itemAny.title as string,
					quality: (qualityObj?.quality as Record<string, unknown>)?.name as string | undefined,
					indexer: itemAny.indexer as string | undefined,
					size: itemAny.size as number | undefined,
				});
			}
		}

		return {
			items: grabbedItems,
			failed: false,
			source: Array.isArray(queue.records) ? "queue" : "unavailable",
			observedCount: grabbedItems.length,
		};
	} catch (error) {
		// Both history and queue detection failed - log as error since this is unexpected
		logger.error(
			{ err: error },
			"Grab detection failed completely (both history and queue methods) - grabbed items count will be inaccurate",
		);
		return { items: [], failed: true, source: "unavailable", observedCount: 0 };
	}
}

export type AlbumOrBookGrabObservation =
	| { source: "history" | "queue"; observedCount: number }
	| { source: "unavailable" };

type AlbumOrBookProvider =
	| { provider: "Lidarr"; client: LidarrClient }
	| { provider: "Readarr"; client: ReadarrClient };

function providerTargetId(
	record: { albumId?: number | null; bookId?: number | null },
	idField: "albumId" | "bookId",
): number | null | undefined {
	return record[idField];
}

/** Inspect one page for the offered targets. A matching row does not establish attribution. */
export async function observeAlbumOrBookGrabs(
	source: AlbumOrBookProvider,
	searchStartTime: Date,
	offeredIds: number[],
	counter: ApiCallCounter,
	logger: HuntLogger,
): Promise<AlbumOrBookGrabObservation> {
	const { provider, client } = source;
	const idField = provider === "Lidarr" ? "albumId" : "bookId";
	try {
		await delay(GRAB_CHECK_DELAY_MS);
		counter.count++;
		const history = await client.history.get({
			pageSize: 100,
			sortKey: "date",
			sortDirection: "descending",
			eventType: "grabbed", // SDK encodes the numeric provider filter (issue #472).
		});
		if (!Array.isArray(history.records)) return { source: "unavailable" };

		const observed = new Set<number>();
		const latest = Date.now();
		for (const record of history.records.slice(0, 100)) {
			if (
				record?.eventType !== "grabbed" ||
				!offeredIds.includes(providerTargetId(record, idField) ?? -1)
			)
				continue;
			const date = Date.parse(record.date ?? "");
			if (
				date >= searchStartTime.getTime() &&
				date <= latest &&
				typeof record.id === "number" &&
				Number.isSafeInteger(record.id) &&
				record.id > 0
			) {
				observed.add(record.id);
			}
		}
		return { source: "history", observedCount: observed.size };
	} catch (error) {
		logger.warn({ err: error }, `${provider} history unavailable, inspecting the queue`);
		return observeAlbumOrBookQueue(source, idField, offeredIds, counter, logger);
	}
}

async function observeAlbumOrBookQueue(
	{ provider, client }: AlbumOrBookProvider,
	idField: "albumId" | "bookId",
	offeredIds: number[],
	counter: ApiCallCounter,
	logger: HuntLogger,
): Promise<AlbumOrBookGrabObservation> {
	try {
		counter.count++;
		const queue = await client.queue.get({ pageSize: 1000 });
		if (!Array.isArray(queue.records)) return { source: "unavailable" };

		const observed = new Set<number>();
		for (const item of queue.records.slice(0, 1000)) {
			if (
				item &&
				offeredIds.includes(providerTargetId(item, idField) ?? -1) &&
				typeof item.id === "number" &&
				Number.isSafeInteger(item.id) &&
				item.id > 0
			) {
				observed.add(item.id);
			}
		}
		return { source: "queue", observedCount: observed.size };
	} catch (error) {
		logger.error({ err: error }, `${provider} history and queue observations unavailable`);
		return { source: "unavailable" };
	}
}
