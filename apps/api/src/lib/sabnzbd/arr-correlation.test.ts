import { describe, expect, it, vi } from "vitest";
import { correlateSabQueue } from "./arr-correlation.js";

const instance = {
	id: "sonarr-1",
	label: "TV library",
	service: "SONARR" as const,
	baseUrl: "http://sonarr",
	encryptedApiKey: "encrypted",
	encryptionIv: "iv",
};
const job = { nzoId: "opaque-queue-id" };
const config = {
	id: 4,
	name: "SAB local",
	implementation: "SABnzbd",
	fields: [
		{ name: "host", value: "sab.local" },
		{ name: "port", value: 8080 },
		{ name: "useSsl", value: false },
		{ name: "urlBase", value: "" },
		{ name: "apiKey", value: "must-not-escape" },
	],
};

function factory(downloadClients: unknown, queue: unknown) {
	const createSonarrClient = vi.fn(() => ({
		downloadClient: { getAll: vi.fn().mockResolvedValue(downloadClients) },
		queue: { get: vi.fn().mockResolvedValue(queue) },
	}));
	return { createSonarrClient, createRadarrClient: vi.fn() };
}

describe("SABnzbd exact ARR correlation", () => {
	it("requires an exact endpoint, unique configured client name, opaque ID, and typed media identity", async () => {
		const clients = factory([config], {
			totalRecords: 1,
			records: [
				{
					downloadClient: "SAB local",
					downloadId: "opaque-queue-id",
					seriesId: 12,
					seriesTitle: "Synthetic Series",
				},
			],
		});
		const result = await correlateSabQueue(clients, "http://sab.local:8080", [job], [instance]);
		expect(clients.createSonarrClient).toHaveBeenCalledWith(instance, { timeout: 4000 });
		expect(result.get(job.nzoId)).toEqual({
			service: "sonarr",
			title: "Synthetic Series",
			instanceLabel: "TV library",
		});
		expect(JSON.stringify([...result])).not.toContain("must-not-escape");
	});

	it.each([
		{ service: "SONARR" as const, media: "series", flag: { includeSeries: true } },
		{ service: "RADARR" as const, media: "movie", flag: { includeMovie: true } },
	])(
		"reads the embedded $media title from a real-shape $service queue response",
		async ({ service, media, flag }) => {
			const get = vi.fn().mockImplementation(async (params) => ({
				totalRecords: 1,
				records: [
					{
						downloadClient: config.name,
						downloadId: job.nzoId,
						title: "Fixture.Release.Name",
						[media + "Id"]: 1,
						...(params["include" + (media === "series" ? "Series" : "Movie")]
							? { [media]: { title: "Synthetic Library Title" } }
							: {}),
					},
				],
			}));
			const createClient = vi.fn(() => ({
				downloadClient: { getAll: async () => [{ ...config, implementation: "Sabnzbd" }] },
				queue: { get },
			}));
			const result = await correlateSabQueue(
				{ createSonarrClient: createClient, createRadarrClient: createClient },
				"http://sab.local:8080",
				[job],
				[{ ...instance, service }],
			);

			expect(get).toHaveBeenCalledWith({ pageSize: 100, ...flag });
			expect(result.get(job.nzoId)).toEqual({
				service: service === "SONARR" ? "sonarr" : "radarr",
				title: "Synthetic Library Title",
				instanceLabel: instance.label,
			});
		},
	);

	it("does not substitute an ARR release name for missing library title evidence", async () => {
		const clients = factory([{ ...config, implementation: "Sabnzbd" }], {
			totalRecords: 1,
			records: [
				{
					downloadClient: config.name,
					downloadId: job.nzoId,
					seriesId: 12,
					title: "Fixture.Release.Name",
				},
			],
		});
		expect(await correlateSabQueue(clients, "http://sab.local:8080", [job], [instance])).toEqual(
			new Map(),
		);
	});

	it("leaves endpoint aliases, duplicate configurations, and missing media identity unresolved", async () => {
		const clients = factory([config, { ...config, id: 5 }], {
			totalRecords: 1,
			records: [{ downloadClient: "SAB local", downloadId: "opaque-queue-id", seriesId: 12 }],
		});
		const result = await correlateSabQueue(
			clients,
			"http://sab-alias.local:8080",
			[job],
			[instance],
		);
		expect(result.size).toBe(0);
	});

	it.each(["truncated", "unavailable", "malformed"] as const)(
		"withholds a title when a %s ARR source can hide a duplicate",
		async (failure) => {
			const queueRecord = {
				downloadClient: config.name,
				downloadId: job.nzoId,
				seriesId: 12,
				series: { title: "Synthetic Series" },
			};
			const createSonarrClient = vi.fn((service: { id: string }) => ({
				downloadClient: {
					getAll: async () =>
						failure === "malformed" && service.id !== instance.id ? [null] : [config],
				},
				queue: {
					get: async () => {
						if (service.id === instance.id) return { records: [queueRecord], totalRecords: 1 };
						if (failure === "unavailable") throw new Error("Unavailable source");
						return { records: [], totalRecords: 101 };
					},
				},
			}));
			const matches = await correlateSabQueue(
				{ createSonarrClient, createRadarrClient: vi.fn() },
				"http://sab.local:8080",
				[job],
				[instance, { ...instance, id: "sonarr-2" }],
			);
			expect(matches.size).toBe(0);
		},
	);

	it("ignores a same-ID row from a configured download client on a different endpoint", async () => {
		const unrelated = {
			...config,
			fields: config.fields.map((field) =>
				field.name === "host" ? { ...field, value: "other-sab.local" } : field,
			),
		};
		const clients = factory([unrelated], {
			totalRecords: 1,
			records: [
				{ downloadClient: config.name, downloadId: job.nzoId, seriesId: 12, seriesTitle: "Other" },
			],
		});
		expect(await correlateSabQueue(clients, "http://sab.local:8080", [job], [instance])).toEqual(
			new Map(),
		);
	});

	it("does not associate when the exact identity appears more than once", async () => {
		const clients = factory([config], {
			totalRecords: 2,
			records: [
				{
					downloadClient: "SAB local",
					downloadId: "opaque-queue-id",
					seriesId: 12,
					seriesTitle: "One",
				},
				{
					downloadClient: "SAB local",
					downloadId: "opaque-queue-id",
					seriesId: 13,
					seriesTitle: "Two",
				},
			],
		});
		const result = await correlateSabQueue(clients, "http://sab.local:8080", [job], [instance]);
		expect(result.size).toBe(0);
	});
});
