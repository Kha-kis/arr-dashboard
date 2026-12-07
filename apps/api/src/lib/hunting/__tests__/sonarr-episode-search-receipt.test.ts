import { describe, expect, it } from "vitest";
import {
	readSonarrEpisodeSearchReceipt,
	readSonarrSeasonSearchReceipt,
} from "../sonarr-episode-search-receipt.js";

const receipt = {
	id: 51,
	name: "EpisodeSearch",
	status: "queued",
	body: { name: "EpisodeSearch", episodeIds: [47] },
};

describe("Sonarr single-episode search acknowledgment", () => {
	it("records a matching acknowledgement without inferring creation or completion", () => {
		expect(readSonarrEpisodeSearchReceipt(201, receipt, 47)).toEqual({
			kind: "acknowledged",
			commandId: 51,
			providerStatus: "queued",
		});
		expect(readSonarrEpisodeSearchReceipt(201, { ...receipt, status: "failed" }, 47)).toEqual({
			kind: "acknowledged",
			commandId: 51,
			providerStatus: "failed",
		});
	});

	it.each([200, 202, 307, 400, 401, 500])(
		"keeps status %i outside known acknowledgment",
		(status) => {
			expect(readSonarrEpisodeSearchReceipt(status, receipt, 47)).toEqual({ kind: "unknown" });
		},
	);

	it.each([
		{ id: 0 },
		{ id: "51" },
		{ name: "SeasonSearch" },
		{ status: "unexpected" },
		{ body: { name: "EpisodeSearch", episodeIds: [48] } },
		{ body: { name: "EpisodeSearch", episodeIds: [47, 48] } },
		{ body: { name: "SeasonSearch", episodeIds: [47] } },
		{ body: null },
	])("keeps a mismatched or incomplete receipt unknown: %o", (change) => {
		expect(readSonarrEpisodeSearchReceipt(201, { ...receipt, ...change }, 47)).toEqual({
			kind: "unknown",
		});
	});
});

describe("Sonarr season search acknowledgment", () => {
	const season = {
		id: 13,
		name: "SeasonSearch",
		status: "queued",
		body: { name: "SeasonSearch", seriesId: 5, seasonNumber: 1, trigger: "manual" },
	};

	it("recognizes the pinned receipt without inferring a new command, grab or import", () => {
		expect(readSonarrSeasonSearchReceipt(201, season, 5, 1)).toEqual({
			kind: "acknowledged",
			commandId: 13,
			providerStatus: "queued",
		});
	});

	it.each([
		{ body: { ...season.body, seriesId: 6 } },
		{ body: { ...season.body, seasonNumber: 2 } },
		{ body: { ...season.body, name: "EpisodeSearch" } },
		{ ...receipt },
	])("keeps a different scope or command unknown: %o", (change) => {
		expect(readSonarrSeasonSearchReceipt(201, { ...season, ...change }, 5, 1)).toEqual({
			kind: "unknown",
		});
	});
});
