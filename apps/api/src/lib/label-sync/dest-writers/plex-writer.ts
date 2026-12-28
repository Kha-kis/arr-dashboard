/**
 * Destination writer for Plex instances.
 *
 * Resolves match candidates against PlexCache (keyed on tmdbId) to find each
 * Plex item's `ratingKey`, then calls the Plex metadata-tags endpoint to
 * apply the destination label.
 */

import { PlexAuthorityService } from "../../plex/plex-authority-service.js";
import { guardedLabelWrite, pendingLabelObservations } from "../guarded-label-write.js";
import { plexProviderLogSink } from "../plex-provider-log-sink.js";
import type { DestWriteResult, DestWriter, DestWriterOpts } from "../strategy-types.js";

export const plexDestWriter: DestWriter = {
	prismaService: "PLEX",
	async applyLabels(opts: DestWriterOpts): Promise<DestWriteResult> {
		const { rule, candidates, prisma, encryptor } = opts;

		if (candidates.length === 0) {
			return { matchesFound: 0, labelsApplied: 0, failures: 0 };
		}
		const mediaTypesByTmdbId = new Map<number, Set<"movie" | "series">>();
		for (const candidate of candidates) {
			const mediaTypes = mediaTypesByTmdbId.get(candidate.tmdbId) ?? new Set();
			mediaTypes.add(candidate.mediaType);
			mediaTypesByTmdbId.set(candidate.tmdbId, mediaTypes);
		}
		const unambiguousCandidates = candidates.filter(
			(candidate) => mediaTypesByTmdbId.get(candidate.tmdbId)?.size === 1,
		);
		const ambiguousCandidateCount = candidates.length - unambiguousCandidates.length;
		if (unambiguousCandidates.length === 0) {
			return { matchesFound: 0, labelsApplied: 0, failures: ambiguousCandidateCount };
		}
		const targets = unambiguousCandidates.map((candidate) => ({
			tmdbId: candidate.tmdbId,
			mediaType: candidate.mediaType,
		}));
		const authority = new PlexAuthorityService({
			prisma,
			encryptor,
			log: plexProviderLogSink,
			onReadFailure: () => opts.delivery?.readFailed(),
		});
		let evidence: Awaited<ReturnType<PlexAuthorityService["readInstanceSelected"]>>;
		try {
			evidence = await authority.readInstanceSelected({
				userId: rule.userId,
				instanceId: rule.destInstanceId,
				selection: { kind: "targets", targets },
				domains: ["membership"],
			});
		} catch {
			opts.delivery?.readFailed();
			return { matchesFound: 0, labelsApplied: 0, failures: candidates.length };
		}
		if (
			!evidence.available ||
			evidence.evidence.publicationLevel !== "authoritative" ||
			evidence.evidence.completeness !== "complete" ||
			evidence.evidence.reasonCodes.length > 0
		) {
			return { matchesFound: 0, labelsApplied: 0, failures: candidates.length };
		}

		const targetKeys = new Set(targets.map((target) => `${target.mediaType}:${target.tmdbId}`));
		const matched = evidence.rows.filter((row) => targetKeys.has(`${row.mediaType}:${row.tmdbId}`));

		let labelsApplied = 0;
		let failures = ambiguousCandidateCount;
		let confirm: Awaited<ReturnType<typeof pendingLabelObservations>> | undefined;
		const attemptedRatingKeys = new Set<string>();
		for (const row of matched) {
			if (row.mediaType !== "movie" && row.mediaType !== "series") {
				failures++;
				continue;
			}
			const ratingKey = resolveParitySafeCachedRatingKey(row);
			if (!ratingKey) {
				failures++;
				continue;
			}
			if (attemptedRatingKeys.has(ratingKey)) continue;
			attemptedRatingKeys.add(ratingKey);
			let mutation: Awaited<ReturnType<PlexAuthorityService["mutateMetadataTag"]>>;
			try {
				mutation = await authority.mutateMetadataTag({
					userId: rule.userId,
					instanceId: rule.destInstanceId,
					target: { tmdbId: row.tmdbId, mediaType: row.mediaType },
					expectedRatingKey: ratingKey,
					writeLabel: async (send, observe) => {
						const target = {
							mediaType: row.mediaType as "movie" | "series",
							tmdbId: row.tmdbId,
							targetItemId: ratingKey,
							libraryId: "metadata",
						};
						let present: boolean;
						try {
							present = await observe();
						} catch (error) {
							opts.delivery?.readFailed();
							throw error;
						}
						if (present) {
							confirm ??= await pendingLabelObservations(opts);
							await confirm(target, observe);
							return;
						}
						await guardedLabelWrite(opts, target, send, observe, async () => !(await observe()));
					},
					type: "label",
					action: "add",
					name: rule.destTagName,
				});
			} catch {
				failures++;
				continue;
			}
			if (!mutation.ok) {
				failures++;
				continue;
			}
			labelsApplied++;
		}

		return { matchesFound: matched.length, labelsApplied, failures };
	},
};

function resolveParitySafeCachedRatingKey(row: {
	ratingKey: string | null;
	thumb: string | null;
}): string | undefined {
	const explicitRatingKey = row.ratingKey?.trim();
	if (!explicitRatingKey || !row.thumb) return undefined;
	const legacyRatingKey = row.thumb.match(/\/library\/metadata\/(\d+)/)?.[1];
	return legacyRatingKey === explicitRatingKey ? explicitRatingKey : undefined;
}
