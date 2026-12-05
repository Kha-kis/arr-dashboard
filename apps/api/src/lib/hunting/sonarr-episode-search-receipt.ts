import { z } from "zod";

const sonarrId = z.number().int().positive().max(2147483647);
const commandStatus = z.enum([
	"queued",
	"started",
	"completed",
	"failed",
	"aborted",
	"cancelled",
	"orphaned",
]);
const episodeSearchReceipt = z.object({
	id: sonarrId,
	name: z.literal("EpisodeSearch"),
	status: commandStatus,
	body: z.object({
		name: z.literal("EpisodeSearch"),
		episodeIds: z.tuple([sonarrId]),
	}),
});

/**
 * Classify a bounded, decoded Sonarr response. A matching 201 can point to a
 * previously queued equivalent command. It does not prove a new command or a
 * successful search. Any other result stays unknown for dispatch purposes.
 */
export function readSonarrEpisodeSearchReceipt(
	status: number,
	body: unknown,
	expectedEpisodeId: number,
) {
	if (status !== 201) return { kind: "unknown" } as const;
	const parsed = episodeSearchReceipt.safeParse(body);
	if (!parsed.success || parsed.data.body.episodeIds[0] !== expectedEpisodeId) {
		return { kind: "unknown" } as const;
	}
	return {
		kind: "acknowledged",
		commandId: parsed.data.id,
		providerStatus: parsed.data.status,
	} as const;
}

const seasonSearchReceipt = z.object({
	id: sonarrId,
	name: z.literal("SeasonSearch"),
	status: commandStatus,
	body: z.object({
		name: z.literal("SeasonSearch"),
		seriesId: sonarrId,
		seasonNumber: sonarrId,
	}),
});

/** A matching receipt acknowledges this scope, without proving a new command or an effect. */
export function readSonarrSeasonSearchReceipt(
	status: number,
	body: unknown,
	seriesId: number,
	seasonNumber: number,
) {
	if (status !== 201) return { kind: "unknown" } as const;
	const parsed = seasonSearchReceipt.safeParse(body);
	if (
		!parsed.success ||
		parsed.data.body.seriesId !== seriesId ||
		parsed.data.body.seasonNumber !== seasonNumber
	) {
		return { kind: "unknown" } as const;
	}
	return {
		kind: "acknowledged",
		commandId: parsed.data.id,
		providerStatus: parsed.data.status,
	} as const;
}

const MAX_RECEIPT_BYTES = 16 * 1024;

export async function readBoundedHuntSonarrResponse(
	response: Response,
	status: number,
	deadline: number,
	maxBytes: number,
): Promise<unknown> {
	if (response.status !== status || !response.body) {
		void response.body?.cancel().catch(() => {});
		return null;
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let text = "";
	let finished = false;
	try {
		while (performance.now() < deadline) {
			const { done, value } = await reader.read();
			if (done) {
				finished = true;
				break;
			}
			bytes += value.byteLength;
			if (bytes > maxBytes) return null;
			text += decoder.decode(value, { stream: true });
		}
		if (!finished || performance.now() >= deadline) return null;
		return JSON.parse(text + decoder.decode());
	} catch {
		return null;
	} finally {
		if (!finished) void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/** Decode only a bounded matching response from the caller's command request. */
export async function readSonarrEpisodeSearchResponse(
	response: Response,
	expectedEpisodeId: number,
	deadline: number,
) {
	const body = await readBoundedHuntSonarrResponse(response, 201, deadline, MAX_RECEIPT_BYTES);
	return readSonarrEpisodeSearchReceipt(response.status, body, expectedEpisodeId);
}

export async function readSonarrSeasonSearchResponse(
	response: Response,
	seriesId: number,
	seasonNumber: number,
	deadline: number,
) {
	const body = await readBoundedHuntSonarrResponse(response, 201, deadline, MAX_RECEIPT_BYTES);
	return readSonarrSeasonSearchReceipt(response.status, body, seriesId, seasonNumber);
}
