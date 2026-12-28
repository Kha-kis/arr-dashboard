/**
 * Destination writer for Sonarr / Radarr instances.
 *
 * Get-or-create the destination tag, fetch matching items by tmdbId, then
 * merge the tag id into each item's `tags` array via `series.update` /
 * `movie.update`.
 */

import { ArrError } from "arr-sdk";
import type { ArrClient } from "../../arr/client-factory.js";
import { acquireArrItemWriteLock } from "../../arr/item-write-lock.js";
import type { ServiceType } from "../../prisma.js";
import { guardedLabelWrite, pendingLabelObservations } from "../guarded-label-write.js";
import { arrTagTarget } from "../label-target-fence.js";
import type {
	DestWriteResult,
	DestWriter,
	DestWriterOpts,
	MatchCandidate,
} from "../strategy-types.js";

interface ArrWriterConfig {
	prismaService: Extract<ServiceType, "SONARR" | "RADARR">;
	mediaType: "series" | "movie";
	itemsAccessor: "series" | "movie";
}

const SONARR: ArrWriterConfig = {
	prismaService: "SONARR",
	mediaType: "series",
	itemsAccessor: "series",
};

const RADARR: ArrWriterConfig = {
	prismaService: "RADARR",
	mediaType: "movie",
	itemsAccessor: "movie",
};

export const sonarrDestWriter: DestWriter = createWriter(SONARR);
export const radarrDestWriter: DestWriter = createWriter(RADARR);

function createWriter(config: ArrWriterConfig): DestWriter {
	return {
		prismaService: config.prismaService,
		async applyLabels(opts: DestWriterOpts): Promise<DestWriteResult> {
			const { destInstance, candidates, arrClientFactory, log } = opts;

			// Skip candidates whose mediaType doesn't match this writer — a
			// Plex-source rule can yield mixed series + movie matches; we only
			// apply to the ones this *arr instance handles.
			const relevant = candidates.filter((c) => c.mediaType === config.mediaType);
			if (relevant.length === 0) {
				return { matchesFound: 0, labelsApplied: 0, failures: 0 };
			}

			let arrClient: ArrClient;
			try {
				arrClient = arrClientFactory.create({
					id: destInstance.id,
					baseUrl: destInstance.baseUrl,
					encryptedApiKey: destInstance.encryptedApiKey,
					encryptionIv: destInstance.encryptionIv,
					encryptedHttpAuthCredentials: destInstance.encryptedHttpAuthCredentials,
					httpAuthEncryptionIv: destInstance.httpAuthEncryptionIv,
					service: destInstance.service,
					label: destInstance.label,
				});
			} catch (err) {
				log.warn({ err }, "Failed to initialize destination *arr client");
				return { matchesFound: 0, labelsApplied: 0, failures: relevant.length };
			}

			let arrItems: Array<{ id: number; tmdbId?: number | null; tags?: number[] | null }>;
			try {
				// biome-ignore lint/suspicious/noExplicitAny: SDK union typing requires runtime accessor
				const resource = (arrClient as any)[config.itemsAccessor];
				arrItems = (await resource.getAll()) as typeof arrItems;
			} catch (err) {
				log.warn({ err }, "Failed to fetch destination *arr items");
				return { matchesFound: 0, labelsApplied: 0, failures: relevant.length };
			}

			const wantTmdbIds = new Set(relevant.map((c: MatchCandidate) => c.tmdbId));
			const matched = arrItems.filter(
				(item) => typeof item.tmdbId === "number" && wantTmdbIds.has(item.tmdbId),
			);

			if (!matched.length) return { matchesFound: 0, labelsApplied: 0, failures: 0 };
			let tagId: number;
			let confirm: Awaited<ReturnType<typeof pendingLabelObservations>>;
			try {
				confirm = await pendingLabelObservations(opts);
				tagId = await ensureTag(arrClient, opts, config.mediaType, matched[0]!.tmdbId!, confirm);
			} catch {
				log.warn({ category: "label-destination-tag" }, "Unable to confirm destination tag");
				return { matchesFound: matched.length, labelsApplied: 0, failures: matched.length };
			}

			let labelsApplied = 0;
			let failures = 0;
			for (const item of matched) {
				let releaseTarget: (() => void) | undefined;
				try {
					releaseTarget = await acquireArrItemWriteLock(destInstance, item.id);
					// biome-ignore lint/suspicious/noExplicitAny: SDK union typing requires runtime accessor
					const resource = (arrClient as any)[config.itemsAccessor];
					// Radarr/Sonarr PUT endpoints require the full resource —
					// validators reject partial bodies with errors like
					// "'Quality Profile Id' must be greater than '0'". Fetch the
					// current item so the update preserves every field the *arr
					// expects.
					let fullItem = await resource.getById(item.id);
					if (
						!fullItem ||
						fullItem.id !== item.id ||
						fullItem.tmdbId !== item.tmdbId ||
						!Array.isArray(fullItem.tags) ||
						!fullItem.tags.every(
							(tag: unknown) => typeof tag === "number" && Number.isInteger(tag) && tag > 0,
						)
					) {
						throw new Error("Current *arr item identity or tag evidence is inconsistent");
					}
					let existingTags: number[] = fullItem.tags;
					const target = {
						mediaType: config.mediaType,
						tmdbId: item.tmdbId!,
						targetItemId: String(item.id),
						libraryId: config.itemsAccessor,
					};
					const observe = async () => {
						const latest = await resource.getById(item.id);
						return (
							latest?.id === item.id &&
							latest.tmdbId === item.tmdbId &&
							Array.isArray(latest.tags) &&
							latest.tags.includes(tagId) &&
							(await readTag(arrClient, opts.rule.destTagName))?.id === tagId
						);
					};
					if (existingTags.includes(tagId)) {
						if ((await readTag(arrClient, opts.rule.destTagName))?.id !== tagId)
							throw new Error("Tag mapping changed");
						await confirm(target, observe);
						labelsApplied++; // idempotent — observed on the current resource
						continue;
					}
					await guardedLabelWrite(
						opts,
						target,
						() =>
							resource.update(item.id, {
								...fullItem,
								id: item.id,
								tags: [...existingTags, tagId],
							}),
						observe,
						async () => {
							const fresh = await resource.getById(item.id);
							if (
								!fresh ||
								fresh.id !== item.id ||
								fresh.tmdbId !== item.tmdbId ||
								!Array.isArray(fresh.tags) ||
								fresh.tags.some(
									(id: unknown) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0,
								) ||
								fresh.tags.includes(tagId) ||
								(await readTag(arrClient, opts.rule.destTagName))?.id !== tagId
							)
								return false;
							fullItem = fresh;
							existingTags = fresh.tags;
							return true;
						},
					);
					labelsApplied++;
				} catch (err) {
					const reason = err instanceof ArrError ? err.message : String(err);
					log.warn(
						{ err: reason, itemId: item.id, tmdbId: item.tmdbId },
						"Failed to update *arr item tags",
					);
					failures++;
				} finally {
					releaseTarget?.();
				}
			}

			return { matchesFound: matched.length, labelsApplied, failures };
		},
	};
}

async function readTag(client: ArrClient, label: string) {
	const tags = (await client.tag.getAll()) as Array<{ id: number; label: string }>;
	const ids = new Set<number>();
	const names = new Set<string>();
	for (const tag of tags) {
		if (
			!Number.isSafeInteger(tag.id) ||
			tag.id <= 0 ||
			typeof tag.label !== "string" ||
			!tag.label.trim() ||
			ids.has(tag.id) ||
			names.has(tag.label.trim().toLowerCase())
		)
			throw new Error("Ambiguous destination tag");
		ids.add(tag.id);
		names.add(tag.label.trim().toLowerCase());
	}
	const found = tags.find((t) => t.label === label);
	if (!found && names.has(label.trim().toLowerCase())) throw new Error("Unconfirmed tag spelling");
	return found;
}
async function ensureTag(
	client: ArrClient,
	opts: DestWriterOpts,
	mediaType: "series" | "movie",
	tmdbId: number,
	confirm: Awaited<ReturnType<typeof pendingLabelObservations>>,
): Promise<number> {
	const label = opts.rule.destTagName;
	const read = () => readTag(client, label);
	const target = {
		mediaType,
		tmdbId,
		libraryId: "tags",
		targetItemId: arrTagTarget(label),
	};
	const release = await acquireArrItemWriteLock(opts.destInstance, target.targetItemId);
	try {
		const existing = await read();
		if (existing) {
			await confirm(target, async () => (await read())?.id === existing.id);
			return existing.id;
		}
		const created = await guardedLabelWrite(
			opts,
			target,
			async () => {
				// biome-ignore lint/suspicious/noExplicitAny: SDK Tag union typing requires the cast
				return (await (client.tag as any).create({ label })) as { id: number; label: string };
			},
			async (value) =>
				value.label === label &&
				Number.isSafeInteger(value.id) &&
				value.id > 0 &&
				(await read())?.id === value.id,
			async () => !(await read()),
		);
		return created.id;
	} finally {
		release();
	}
}
