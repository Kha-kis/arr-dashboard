type Library = { service: "sonarr" | "radarr"; title: string; instanceLabel: string };
type ArrQueueRecord = Record<string, unknown>;
type ArrDownloadClient = Record<string, unknown>;
export type ArrService = {
	id: string;
	label: string;
	baseUrl: string;
	service: "SONARR" | "RADARR";
	encryptedApiKey: string;
	encryptionIv: string;
	encryptedHttpAuthCredentials?: string | null;
	httpAuthEncryptionIv?: string | null;
	[key: string]: unknown;
};
type ArrFactory = {
	createSonarrClient(
		instance: ArrService,
		options: { timeout: number },
	): {
		downloadClient: { getAll(): Promise<unknown> };
		queue: { get(options: Record<string, unknown>): Promise<unknown> };
	};
	createRadarrClient(
		instance: ArrService,
		options: { timeout: number },
	): {
		downloadClient: { getAll(): Promise<unknown> };
		queue: { get(options: Record<string, unknown>): Promise<unknown> };
	};
};

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function scalar(value: unknown): string {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
		? String(value).trim()
		: "";
}

function field(config: ArrDownloadClient, name: string): unknown {
	if (!Array.isArray(config.fields)) return undefined;
	const values = config.fields.filter((raw) => scalar(record(raw).name) === name);
	return values.length === 1 ? record(values[0]).value : undefined;
}

function canonicalEndpoint(value: string): string | null {
	try {
		const url = new URL(value);
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			return null;
		url.pathname = url.pathname.replace(/\/+$/, "") || "/";
		return `${url.origin}${url.pathname}`;
	} catch {
		return null;
	}
}

function configuredSabEndpoint(config: ArrDownloadClient): string | null {
	const host = scalar(field(config, "host"));
	const portText = scalar(field(config, "port"));
	const sslValue = field(config, "useSsl");
	const urlBaseValue = scalar(field(config, "urlBase"));
	const port = Number(portText);
	if (
		!host ||
		/[\s/@?#]/.test(host) ||
		!(sslValue === true || sslValue === false || sslValue === "true" || sslValue === "false") ||
		!/^\d+$/.test(portText) ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65535 ||
		/[?#]/.test(urlBaseValue)
	)
		return null;
	const protocol = sslValue === true || sslValue === "true" ? "https" : "http";
	const path = urlBaseValue ? `/${urlBaseValue.replace(/^\/+|\/+$/g, "")}` : "/";
	return canonicalEndpoint(`${protocol}://${host}:${port}${path}`);
}

function configuredClients(value: unknown): ArrDownloadClient[] | null {
	if (!Array.isArray(value) || value.length > 200) return null;
	const configs = value.map(record);
	if (
		configs.some(
			(config) =>
				typeof config.name !== "string" ||
				!config.name.trim() ||
				typeof config.implementation !== "string" ||
				!config.implementation.trim(),
		)
	)
		return null;
	return configs;
}

function queueRecords(value: unknown): ArrQueueRecord[] | null {
	const { records, totalRecords } = record(value);
	if (!Array.isArray(records) || records.length > 100 || totalRecords !== records.length)
		return null;
	if (records.some((row) => !row || typeof row !== "object" || Array.isArray(row))) return null;
	return records;
}

function positiveId(value: unknown): number | null {
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Correlate only when an exact SAB endpoint, unique configured client name,
 * opaque download ID, and typed Sonarr/Radarr media identity all agree.
 * Any ambiguity or partial provider result leaves the SAB row unassociated.
 */
export async function correlateSabQueue(
	factory: ArrFactory,
	sabBaseUrl: string,
	sabJobs: readonly { nzoId: string }[],
	arrInstances: readonly ArrService[],
): Promise<Map<string, Library>> {
	const associations = new Map<string, Library>();
	if (arrInstances.length > 10 || sabJobs.length > 100) return associations;
	const target = canonicalEndpoint(sabBaseUrl);
	if (!target) return associations;
	const allMatches = new Map<string, Library[]>();
	const verifiedScopes = await Promise.all(
		arrInstances.map(async (instance) => {
			try {
				const client =
					instance.service === "SONARR"
						? factory.createSonarrClient(instance, { timeout: 4_000 })
						: instance.service === "RADARR"
							? factory.createRadarrClient(instance, { timeout: 4_000 })
							: null;
				if (!client) return false;
				const configs = configuredClients(await client.downloadClient.getAll());
				if (!configs) return false;
				const names = new Set<string>();
				for (const config of configs) {
					if (scalar(config.implementation).toLowerCase() !== "sabnzbd") continue;
					const endpoint = configuredSabEndpoint(config);
					if (!endpoint) return false;
					if (endpoint === target) names.add(scalar(config.name));
				}
				if (!names.size) return true;
				const records = queueRecords(
					await client.queue.get(
						instance.service === "SONARR"
							? { pageSize: 100, includeSeries: true }
							: { pageSize: 100, includeMovie: true },
					),
				);
				if (!records) return false;
				for (const row of records) {
					const downloadId = scalar(row.downloadId);
					const clientName = scalar(row.downloadClient);
					if (!downloadId || !clientName || !names.has(clientName)) continue;
					if (configs.filter((config) => scalar(config.name) === clientName).length !== 1) {
						return false;
					}
					const rawTitle =
						instance.service === "SONARR"
							? scalar(row.seriesTitle ?? record(row.series).title)
							: scalar(row.movieTitle ?? record(row.movie).title);
					const title = rawTitle
						.replace(/https?:\/\/\S+/gi, "[URL]")
						.replace(/(?:[A-Za-z]:\\|\/)\S*/g, "[path]")
						.replace(/[\r\n\t]+/g, " ")
						.slice(0, 240);
					const mediaId = positiveId(instance.service === "SONARR" ? row.seriesId : row.movieId);
					if (!title || !mediaId) continue;
					const found = allMatches.get(downloadId) ?? [];
					found.push({
						service: instance.service === "SONARR" ? "sonarr" : "radarr",
						title,
						instanceLabel: instance.label.slice(0, 120),
					});
					allMatches.set(downloadId, found);
				}
				return true;
			} catch {
				return false;
			}
		}),
	);
	// An unread or truncated relevant scope can hide another match for the same download ID.
	if (!verifiedScopes.every(Boolean)) return associations;
	for (const job of sabJobs) {
		const matches = allMatches.get(job.nzoId);
		if (matches?.length === 1) associations.set(job.nzoId, matches[0]!);
	}
	return associations;
}
