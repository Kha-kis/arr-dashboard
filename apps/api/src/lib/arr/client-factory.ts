/**
 * ARR SDK Client Factory
 *
 * Provides type-safe, request-scoped client creation for Sonarr, Radarr, and Prowlarr.
 * Follows security best practices:
 * - Decrypts API keys on-demand (not cached)
 * - Clients are garbage collected after request completes
 * - Centralized error logging without exposing secrets
 */

import {
	ArrError,
	type ClientConfig,
	LidarrClient,
	NetworkError,
	NotFoundError,
	ProwlarrClient,
	RadarrClient,
	ReadarrClient,
	SonarrClient,
	TimeoutError,
	UnauthorizedError,
	ValidationError,
} from "arr-sdk";
import type { ServiceInstance, ServiceType } from "../../lib/prisma.js";
import type { Encryptor } from "../auth/encryption.js";
import { getStoredHttpAuthHeaders } from "../services/http-auth.js";

export function buildArrRawRequestUrl(baseUrl: string, path: string): string {
	return baseUrl.replace(/\/$/, "") + path;
}

// Re-export error types for convenience
export { ArrError, NetworkError, NotFoundError, TimeoutError, UnauthorizedError, ValidationError };

// ============================================================================
// Types
// ============================================================================

/**
 * Union type of all ARR SDK clients
 */
export type ArrClient = SonarrClient | RadarrClient | ProwlarrClient | LidarrClient | ReadarrClient;

/**
 * Clients that have a download queue (excludes Prowlarr, which is an indexer)
 */
export type QueueCapableClient = SonarrClient | RadarrClient | LidarrClient | ReadarrClient;

/**
 * Map service type to its corresponding SDK client type
 */
export type ClientForService<T extends ServiceType> = T extends "SONARR"
	? SonarrClient
	: T extends "RADARR"
		? RadarrClient
		: T extends "PROWLARR"
			? ProwlarrClient
			: T extends "LIDARR"
				? LidarrClient
				: T extends "READARR"
					? ReadarrClient
					: T extends "SEERR"
						? never // Seerr uses SeerrClient (separate class), not the ARR SDK
						: T extends "TAUTULLI"
							? never // Tautulli uses TautulliClient (query-param auth)
							: T extends "PLEX"
								? never // Plex uses PlexClient (X-Plex-Token header auth)
								: never;

/**
 * Options for client creation
 */
export interface ClientFactoryOptions {
	/** Request timeout in milliseconds (default: 30000) */
	timeout?: number;
	/** Optional callback for error logging */
	onError?: (error: ArrError, instance: ServiceInstance) => void;
	/** Optional callback before each request */
	onRequest?: (config: { url: URL; method: string }) => void;
}

/**
 * Instance data required for client creation
 * Can be a full ServiceInstance or minimal required fields
 */
export interface ClientInstanceData {
	id: string;
	baseUrl: string;
	encryptedApiKey: string;
	encryptionIv: string;
	encryptedHttpAuthCredentials?: string | null;
	httpAuthEncryptionIv?: string | null;
	service: ServiceType;
	label?: string;
}

/** Optional coarse observation for a caller that handles a raw request failure. */
export type RawArrRequestFailureObservation = {
	reason?: "request-setup" | "transport" | "transport-timeout";
};

// ============================================================================
// Factory Implementation
// ============================================================================

/**
 * Factory for creating ARR SDK clients with encrypted API key handling.
 *
 * This factory is stateless and creates fresh clients on each call.
 * Clients are request-scoped and should be garbage collected after use.
 *
 * @example
 * ```typescript
 * // In Fastify plugin
 * app.decorate('arrClientFactory', new ArrClientFactory(app.encryptor));
 *
 * // In route handler
 * const client = app.arrClientFactory.createSonarrClient(instance);
 * const series = await client.series.getAll();
 * ```
 */
export class ArrClientFactory {
	private readonly encryptor: Encryptor;
	private readonly defaultTimeout: number;
	private readonly credentialIdentityCache = new Map<string, string>();
	private static readonly credentialIdentityCacheLimit = 1024;

	constructor(encryptor: Encryptor, defaultTimeout = 30_000) {
		this.encryptor = encryptor;
		this.defaultTimeout = defaultTimeout;
	}

	/**
	 * Return an installation-keyed identity for the plaintext credentials.
	 * Separately encrypted copies of the same credentials produce the same
	 * identity, while no API key or HTTP password is exposed or persisted.
	 */
	createConnectionCredentialIdentity(instance: ClientInstanceData): string {
		const cacheKey = JSON.stringify([
			instance.encryptedApiKey,
			instance.encryptionIv,
			instance.encryptedHttpAuthCredentials ?? null,
			instance.httpAuthEncryptionIv ?? null,
		]);
		const cachedIdentity = this.credentialIdentityCache.get(cacheKey);
		if (cachedIdentity !== undefined) {
			this.credentialIdentityCache.delete(cacheKey);
			this.credentialIdentityCache.set(cacheKey, cachedIdentity);
			return cachedIdentity;
		}
		const apiKey = this.encryptor.decrypt({
			value: instance.encryptedApiKey,
			iv: instance.encryptionIv,
		});
		const httpAuthHeaders = getStoredHttpAuthHeaders(this.encryptor, instance);
		const identity = this.encryptor.fingerprint(
			JSON.stringify({ apiKey, authorization: httpAuthHeaders.Authorization ?? null }),
		);
		this.credentialIdentityCache.set(cacheKey, identity);
		if (this.credentialIdentityCache.size > ArrClientFactory.credentialIdentityCacheLimit) {
			const oldestKey = this.credentialIdentityCache.keys().next().value;
			if (oldestKey !== undefined) this.credentialIdentityCache.delete(oldestKey);
		}
		return identity;
	}

	/**
	 * Create a type-safe client for the given service instance.
	 * Automatically returns the correct client type based on service type.
	 */
	create<T extends ServiceType>(
		instance: ClientInstanceData & { service: T },
		options?: ClientFactoryOptions,
	): ClientForService<T> {
		const config = this.buildConfig(instance, options);

		switch (instance.service) {
			case "SONARR":
				return new SonarrClient(config) as ClientForService<T>;
			case "RADARR":
				return new RadarrClient(config) as ClientForService<T>;
			case "PROWLARR":
				return new ProwlarrClient(config) as ClientForService<T>;
			case "LIDARR":
				return new LidarrClient(config) as ClientForService<T>;
			case "READARR":
				return new ReadarrClient(config) as ClientForService<T>;
			case "SEERR":
				throw new Error(
					"Seerr uses SeerrClient — use createSeerrClient() from lib/seerr/seerr-client",
				);
			case "TAUTULLI":
				throw new Error(
					"Tautulli uses TautulliClient — use createTautulliClient() from lib/tautulli/tautulli-client",
				);
			case "PLEX":
				throw new Error("Plex uses PlexClient — use createPlexClient() from lib/plex/plex-client");
			default:
				throw new Error(`Unknown service type: ${String(instance.service)}`);
		}
	}

	/**
	 * Create a Sonarr client (explicit typing)
	 */
	createSonarrClient(instance: ClientInstanceData, options?: ClientFactoryOptions): SonarrClient {
		if (instance.service !== "SONARR") {
			throw new Error(`Expected SONARR instance, got ${instance.service}`);
		}
		return new SonarrClient(this.buildConfig(instance, options));
	}

	/**
	 * Create a Radarr client (explicit typing)
	 */
	createRadarrClient(instance: ClientInstanceData, options?: ClientFactoryOptions): RadarrClient {
		if (instance.service !== "RADARR") {
			throw new Error(`Expected RADARR instance, got ${instance.service}`);
		}
		return new RadarrClient(this.buildConfig(instance, options));
	}

	/**
	 * Create a Prowlarr client (explicit typing)
	 */
	createProwlarrClient(
		instance: ClientInstanceData,
		options?: ClientFactoryOptions,
	): ProwlarrClient {
		if (instance.service !== "PROWLARR") {
			throw new Error(`Expected PROWLARR instance, got ${instance.service}`);
		}
		return new ProwlarrClient(this.buildConfig(instance, options));
	}

	/**
	 * Create a Lidarr client (explicit typing)
	 */
	createLidarrClient(instance: ClientInstanceData, options?: ClientFactoryOptions): LidarrClient {
		if (instance.service !== "LIDARR") {
			throw new Error(`Expected LIDARR instance, got ${instance.service}`);
		}
		return new LidarrClient(this.buildConfig(instance, options));
	}

	/**
	 * Create a Readarr client (explicit typing)
	 */
	createReadarrClient(instance: ClientInstanceData, options?: ClientFactoryOptions): ReadarrClient {
		if (instance.service !== "READARR") {
			throw new Error(`Expected READARR instance, got ${instance.service}`);
		}
		return new ReadarrClient(this.buildConfig(instance, options));
	}

	/**
	 * Create any ARR client (when service type is dynamic).
	 * Throws for SEERR — use createSeerrClient() from lib/seerr/seerr-client instead.
	 */
	createAnyClient(instance: ClientInstanceData, options?: ClientFactoryOptions): ArrClient {
		return this.create(instance, options);
	}

	/**
	 * Call a raw API endpoint on an instance.
	 * Used for endpoints not wrapped by the SDK (e.g., quality definition reset).
	 */
	async rawRequest(
		instance: ClientInstanceData,
		path: string,
		options?: {
			method?: string;
			body?: unknown;
			timeout?: number;
			headers?: Record<string, string>;
			redirect?: "error" | "follow" | "manual";
			failureObservation?: RawArrRequestFailureObservation;
		},
	): Promise<Response> {
		const failure = options?.failureObservation;
		if (failure) failure.reason = "request-setup";
		const instanceLabel = instance.label ?? instance.id;
		let apiKey: string;
		try {
			apiKey = this.encryptor.decrypt({
				value: instance.encryptedApiKey,
				iv: instance.encryptionIv,
			});
		} catch (error) {
			throw new Error(
				`Failed to decrypt API key for ${instanceLabel}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const url = buildArrRawRequestUrl(instance.baseUrl, path);
		const headers: Record<string, string> = {
			...options?.headers,
			"X-Api-Key": apiKey,
			...getStoredHttpAuthHeaders(this.encryptor, instance),
		};
		let body: string | undefined;
		if (options?.body !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(options.body);
		}
		const timeout = options?.timeout ?? this.defaultTimeout;
		try {
			const request = {
				method: options?.method ?? "GET",
				headers,
				body,
				signal: AbortSignal.timeout(timeout),
				...(options?.redirect !== undefined ? { redirect: options.redirect } : {}),
			};
			if (failure) failure.reason = "transport";
			const response = await fetch(url, request);
			if (failure) delete failure.reason;
			return response;
		} catch (error) {
			if (error instanceof Error && error.name === "TimeoutError") {
				if (failure && failure.reason === "transport") failure.reason = "transport-timeout";
				throw new Error(`Request to ${instanceLabel} (${path}) timed out after ${timeout}ms`);
			}
			throw new Error(
				`Network request to ${instanceLabel} (${path}) failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Build client configuration with decrypted API key
	 */
	private buildConfig(instance: ClientInstanceData, options?: ClientFactoryOptions): ClientConfig {
		// Decrypt API key on-demand (not cached)
		const instanceLabel = instance.label ?? instance.id;
		let apiKey: string;
		try {
			apiKey = this.encryptor.decrypt({
				value: instance.encryptedApiKey,
				iv: instance.encryptionIv,
			});
		} catch (error) {
			throw new Error(
				`Failed to decrypt API key for ${instanceLabel}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		const config: ClientConfig = {
			baseUrl: instance.baseUrl.replace(/\/$/, ""),
			apiKey,
			timeout: options?.timeout ?? this.defaultTimeout,
			headers: getStoredHttpAuthHeaders(this.encryptor, instance),
		};

		// Add error callback if provided
		if (options?.onError) {
			config.onError = (error: Error) => {
				if (error instanceof ArrError) {
					options.onError?.(error, instance as ServiceInstance);
				}
			};
		}

		// Add request callback if provided
		if (options?.onRequest) {
			config.onRequest = options.onRequest;
		}

		return config;
	}
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Type guard to check if an error is an ARR SDK error
 */
export function isArrError(error: unknown): error is ArrError {
	return error instanceof ArrError;
}

/**
 * Type guard for not found errors (404)
 */
export function isNotFoundError(error: unknown): error is NotFoundError {
	return error instanceof NotFoundError;
}

/**
 * Convert ARR SDK error to HTTP status code
 */
export function arrErrorToHttpStatus(error: ArrError): number {
	if (error instanceof NotFoundError) return 404;
	if (error instanceof UnauthorizedError) return 401;
	if (error instanceof ValidationError) return 400;
	if (error instanceof TimeoutError) return 504;
	if (error instanceof NetworkError) return 502;
	return error.statusCode || 500;
}

/**
 * Create a standardized error response from ARR SDK error
 */
export function arrErrorToResponse(error: ArrError): {
	success: false;
	error: string;
	code: string;
	details?: unknown;
} {
	return {
		success: false,
		error: error.message,
		code: error.constructor.name,
		details: error instanceof ValidationError ? error.validationErrors : undefined,
	};
}
