import { LIBRARY_SERVICES_UPPER } from "@arr/shared";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { toServiceLabel } from "../lib/arr/client-helpers.js";
import { requireInstance } from "../lib/arr/instance-helpers.js";
import { loggers } from "../lib/logger.js";
import {
	MAX_AUTO_IMPORT_ATTEMPTS,
	MAX_AUTO_IMPORT_COOLDOWN_MINS,
	MAX_ESTIMATED_MULTIPLIER,
	MAX_IMPORT_PENDING_MINS,
	MAX_INTERVAL_MINS,
	MAX_MAX_REMOVALS,
	MAX_MAX_STRIKES,
	MAX_QUEUE_AGE_MINS,
	MAX_SEEDING_TIMEOUT_HOURS,
	MAX_SLOW_GRACE_PERIOD_MINS,
	MAX_SLOW_SPEED_THRESHOLD,
	MAX_STALLED_THRESHOLD_MINS,
	MAX_STRIKE_DECAY_HOURS,
	MIN_AUTO_IMPORT_ATTEMPTS,
	MIN_AUTO_IMPORT_COOLDOWN_MINS,
	MIN_ESTIMATED_MULTIPLIER,
	MIN_IMPORT_PENDING_MINS,
	MIN_INTERVAL_MINS,
	MIN_MAX_REMOVALS,
	MIN_MAX_STRIKES,
	MIN_QUEUE_AGE_MINS,
	MIN_SEEDING_TIMEOUT_HOURS,
	MIN_SLOW_GRACE_PERIOD_MINS,
	MIN_SLOW_SPEED_THRESHOLD,
	MIN_STALLED_THRESHOLD_MINS,
	MIN_STRIKE_DECAY_HOURS,
} from "../lib/queue-cleaner/constants.js";
import {
	MAX_PATTERN_COUNT,
	MAX_PATTERN_ITEM_LENGTH,
	MAX_PATTERN_JSON_LENGTH,
	parseCustomPatterns,
	parseWhitelist,
	readProtectivePatterns,
} from "../lib/queue-cleaner/pattern-settings.js";
import {
	isUnsafeRetainedTorrentPolicy,
	RETAINED_TORRENT_BLOCKLIST_ERROR,
} from "../lib/queue-cleaner/retained-torrent-policy.js";
import { getQueueCleanerScheduler } from "../lib/queue-cleaner/scheduler.js";
import { parseAllowedFileExtensions } from "../lib/queue-cleaner/torrent-file-policy.js";
import { getErrorMessage } from "../lib/utils/error-message.js";
import { parsePaginationQuery } from "../lib/utils/pagination.js";
import { validateRequest } from "../lib/utils/validate.js";

const log = loggers.queueCleaner;

// Rate limiting for resource-intensive operations
const PREVIEW_RATE_LIMIT = { max: 10, timeWindow: "1 minute" };
const MANUAL_CLEAN_RATE_LIMIT = { max: 5, timeWindow: "1 minute" };
// Statistics is expensive (aggregates all logs), stricter limit
const STATISTICS_RATE_LIMIT = { max: 20, timeWindow: "1 minute" };
// Read endpoints for logs and strikes - more lenient but still protected
const READ_RATE_LIMIT = { max: 60, timeWindow: "1 minute" };
// Write operations (config updates, clearing strikes) - moderate limit
const WRITE_RATE_LIMIT = { max: 30, timeWindow: "1 minute" };

const instanceIdParams = z.object({ instanceId: z.string().min(1) });

/**
 * Validate JSON pattern string for safe limits.
 * Returns error message on failure, undefined on success.
 */
function validatePatternJson(json: string | null | undefined): string | undefined {
	if (!json) return undefined;
	if (json.length > MAX_PATTERN_JSON_LENGTH) {
		return `Pattern JSON exceeds ${MAX_PATTERN_JSON_LENGTH} characters`;
	}
	try {
		const arr = JSON.parse(json);
		if (!Array.isArray(arr)) {
			return "Patterns must be a JSON array";
		}
		if (arr.length > MAX_PATTERN_COUNT) {
			return `Too many patterns (max ${MAX_PATTERN_COUNT})`;
		}
		for (const item of arr) {
			if (typeof item === "string" && item.length > MAX_PATTERN_ITEM_LENGTH) {
				return `Pattern exceeds ${MAX_PATTERN_ITEM_LENGTH} characters`;
			}
			// For whitelist patterns (objects with type/pattern)
			if (typeof item === "object" && item !== null) {
				if (typeof item.pattern === "string" && item.pattern.length > MAX_PATTERN_ITEM_LENGTH) {
					return `Pattern exceeds ${MAX_PATTERN_ITEM_LENGTH} characters`;
				}
			}
		}
		return undefined;
	} catch {
		return "Invalid JSON format";
	}
}

/** Zod schema for pattern validation with specific error messages */
const patternJsonSchema = z
	.string()
	.nullable()
	.optional()
	.superRefine((val, ctx) => {
		const error = validatePatternJson(val);
		if (error) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: error,
			});
		}
	});

const whitelistJsonSchema = z
	.string()
	.refine((value) => parseWhitelist(value) !== null, {
		message:
			"Whitelist patterns must be a bounded array of supported rules with nonblank pattern text",
	})
	.nullable()
	.optional();

const customImportJsonSchema = z
	.string()
	.transform((value, ctx) => {
		const patterns = parseCustomPatterns(value);
		if (patterns === null) {
			ctx.addIssue({
				code: "custom",
				message: "Custom import patterns must be a bounded array of nonblank strings",
			});
			return z.NEVER;
		}
		return JSON.stringify(patterns);
	})
	.pipe(z.string().max(MAX_PATTERN_JSON_LENGTH))
	.nullable()
	.optional();

const allowedFileExtensionsSchema = z
	.string()
	.nullable()
	.optional()
	.superRefine((value, ctx) => {
		const result = parseAllowedFileExtensions(value);
		if (!result.ok) {
			ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.error });
		}
	});

/**
 * Result of parseJsonSafe - includes data and optional parse error.
 */
interface ParseResult {
	data: unknown[] | null;
	parseError?: string;
}

/**
 * Parse a JSON string, returning data and any parse error for user visibility.
 */
function parseJsonSafe(
	json: string | null,
	context: { recordId: string; field: string },
): ParseResult {
	if (!json) return { data: null };
	try {
		return { data: JSON.parse(json) as unknown[] };
	} catch (error) {
		const message = getErrorMessage(error, "Unknown parse error");
		log.warn(
			{ recordId: context.recordId, field: context.field, err: error },
			"Failed to parse JSON field in log record",
		);
		return { data: null, parseError: message };
	}
}

const configUpdateSchema = z.object({
	// Master toggle
	enabled: z.boolean().optional(),

	// Check frequency
	intervalMins: z.number().int().min(MIN_INTERVAL_MINS).max(MAX_INTERVAL_MINS).optional(),

	// Stalled rule
	stalledEnabled: z.boolean().optional(),
	stalledThresholdMins: z
		.number()
		.int()
		.min(MIN_STALLED_THRESHOLD_MINS)
		.max(MAX_STALLED_THRESHOLD_MINS)
		.optional(),

	// Failed rule
	failedEnabled: z.boolean().optional(),

	// Slow rule
	slowEnabled: z.boolean().optional(),
	slowSpeedThreshold: z
		.number()
		.int()
		.min(MIN_SLOW_SPEED_THRESHOLD)
		.max(MAX_SLOW_SPEED_THRESHOLD)
		.optional(),
	slowGracePeriodMins: z
		.number()
		.int()
		.min(MIN_SLOW_GRACE_PERIOD_MINS)
		.max(MAX_SLOW_GRACE_PERIOD_MINS)
		.optional(),

	// Error patterns rule
	errorPatternsEnabled: z.boolean().optional(),
	errorPatterns: patternJsonSchema,

	// Torrent payload file-extension allowlist (requires qui)
	fileExtensionAllowlistEnabled: z.boolean().optional(),
	allowedFileExtensions: allowedFileExtensionsSchema,

	// Removal options
	removeFromClient: z.boolean().optional(),
	addToBlocklist: z.boolean().optional(),
	searchAfterRemoval: z.boolean().optional(),

	// qui-aware mode (Phase 2.3) — skip strikes when qui has paused/erred the torrent
	quiAwareMode: z.boolean().optional(),

	// Last-seed protection (Phase 2.4) — skip strikes when *arr library still
	// references the torrent (default on). Fail-closed on lookup error.
	lastSeedProtection: z.boolean().optional(),

	// Safety settings
	dryRunMode: z.boolean().optional(),
	maxRemovalsPerRun: z.number().int().min(MIN_MAX_REMOVALS).max(MAX_MAX_REMOVALS).optional(),
	minQueueAgeMins: z.number().int().min(MIN_QUEUE_AGE_MINS).max(MAX_QUEUE_AGE_MINS).optional(),

	// Strike system
	strikeSystemEnabled: z.boolean().optional(),
	maxStrikes: z.number().int().min(MIN_MAX_STRIKES).max(MAX_MAX_STRIKES).optional(),
	strikeDecayHours: z
		.number()
		.int()
		.min(MIN_STRIKE_DECAY_HOURS)
		.max(MAX_STRIKE_DECAY_HOURS)
		.optional(),

	// Seeding timeout
	seedingTimeoutEnabled: z.boolean().optional(),
	seedingTimeoutHours: z
		.number()
		.int()
		.min(MIN_SEEDING_TIMEOUT_HOURS)
		.max(MAX_SEEDING_TIMEOUT_HOURS)
		.optional(),

	// Estimated completion
	estimatedCompletionEnabled: z.boolean().optional(),
	estimatedCompletionMultiplier: z
		.number()
		.min(MIN_ESTIMATED_MULTIPLIER)
		.max(MAX_ESTIMATED_MULTIPLIER)
		.optional(),

	// Import pending/blocked rule
	importPendingEnabled: z.boolean().optional(),
	importPendingThresholdMins: z
		.number()
		.int()
		.min(MIN_IMPORT_PENDING_MINS)
		.max(MAX_IMPORT_PENDING_MINS)
		.optional(),

	// Import block cleanup level
	importBlockCleanupLevel: z.enum(["safe", "moderate", "aggressive"]).optional(),

	// Import block pattern mode
	importBlockPatternMode: z.enum(["defaults", "include", "exclude"]).optional(),

	// Custom import block patterns (JSON array of strings)
	importBlockPatterns: patternJsonSchema,

	// Auto-import settings (try importing before removing)
	autoImportEnabled: z.boolean().optional(),
	autoImportMaxAttempts: z
		.number()
		.int()
		.min(MIN_AUTO_IMPORT_ATTEMPTS)
		.max(MAX_AUTO_IMPORT_ATTEMPTS)
		.optional(),
	autoImportCooldownMins: z
		.number()
		.int()
		.min(MIN_AUTO_IMPORT_COOLDOWN_MINS)
		.max(MAX_AUTO_IMPORT_COOLDOWN_MINS)
		.optional(),
	autoImportSafeOnly: z.boolean().optional(),
	autoImportCustomPatterns: customImportJsonSchema,
	autoImportNeverPatterns: customImportJsonSchema,

	// Skip future episodes (Sonarr only)
	skipFutureEpisodes: z.boolean().optional(),

	// Whitelist
	whitelistEnabled: z.boolean().optional(),
	whitelistPatterns: whitelistJsonSchema,

	// Change category (torrent-only option)
	// Instead of deleting, move torrent to a different category in the client
	// The actual category name is configured in Sonarr/Radarr's download client settings
	changeCategoryEnabled: z.boolean().optional(),

	// Tag pre-filter
	tagFilterEnabled: z.boolean().optional(),
	includeTags: z.string().nullable().optional(), // JSON array of tag IDs
	excludeTags: z.string().nullable().optional(),

	// Quality profile pre-filter
	profileFilterEnabled: z.boolean().optional(),
	includeProfiles: z.string().nullable().optional(), // JSON array of profile IDs
	excludeProfiles: z.string().nullable().optional(),
});

const configCreateSchema = z.object({
	instanceId: z.string().min(1),
});

const queueCleanerRoute: FastifyPluginCallback = (app, _opts, done) => {
	// Note: Scheduler is initialized by queue-cleaner-scheduler plugin
	// We access it via getQueueCleanerScheduler() singleton

	// Check if queue cleaner feature is available
	app.addHook("preHandler", async (_request, reply) => {
		if (!app.queueCleanerEnabled) {
			return reply.status(503).send({
				error: "Queue cleaner feature is unavailable due to initialization error",
				details: app.queueCleanerInitError ?? "Check server logs for details",
			});
		}
	});

	// Get queue cleaner status overview
	app.get("/queue-cleaner/status", async (request, reply) => {
		const userId = request.currentUser!.id;

		const instances = await app.prisma.serviceInstance.findMany({
			where: {
				userId,
				service: { in: [...LIBRARY_SERVICES_UPPER] },
			},
			include: {
				queueCleanerConfig: true,
			},
		});

		// Get today's stats
		const today = new Date();
		today.setHours(0, 0, 0, 0);

		const logsToday = await app.prisma.queueCleanerLog.groupBy({
			by: ["instanceId"],
			where: {
				instance: { userId },
				startedAt: { gte: today },
			},
			_sum: {
				itemsCleaned: true,
				itemsSkipped: true,
			},
		});

		const logsMap = new Map(logsToday.map((l) => [l.instanceId, l._sum]));

		const scheduler = getQueueCleanerScheduler();
		const health = scheduler.getHealth();

		const instanceStatuses = instances.map((inst) => {
			const config = inst.queueCleanerConfig;
			const todayStats = logsMap.get(inst.id);

			return {
				instanceId: inst.id,
				instanceName: inst.label,
				service: toServiceLabel(inst.service),
				enabled: config?.enabled ?? false,
				dryRunMode: config?.dryRunMode ?? true,
				lastRunAt: config?.lastRunAt?.toISOString() ?? null,
				lastRunItemsCleaned: config?.lastRunItemsCleaned ?? 0,
				lastRunItemsSkipped: config?.lastRunItemsSkipped ?? 0,
				cleanedToday: todayStats?.itemsCleaned ?? 0,
				skippedToday: todayStats?.itemsSkipped ?? 0,
				hasConfig: !!config,
			};
		});

		return reply.send({
			schedulerRunning: health.running,
			schedulerHealthy: health.healthy,
			schedulerLastError: health.lastError,
			schedulerWarnings: health.warnings,
			instances: instanceStatuses,
		});
	});

	// Get all configs
	app.get("/queue-cleaner/configs", async (request, reply) => {
		const userId = request.currentUser!.id;

		const instances = await app.prisma.serviceInstance.findMany({
			where: {
				userId,
				service: { in: [...LIBRARY_SERVICES_UPPER] },
			},
			include: {
				queueCleanerConfig: true,
			},
			orderBy: { label: "asc" },
		});

		const configs = instances.map((inst) => {
			if (!inst.queueCleanerConfig) return null;

			return {
				...inst.queueCleanerConfig,
				instanceName: inst.label,
				service: toServiceLabel(inst.service),
				lastRunAt: inst.queueCleanerConfig.lastRunAt?.toISOString() ?? null,
				createdAt: inst.queueCleanerConfig.createdAt.toISOString(),
				updatedAt: inst.queueCleanerConfig.updatedAt.toISOString(),
			};
		});

		const instanceSummaries = instances.map((inst) => ({
			id: inst.id,
			label: inst.label,
			service: toServiceLabel(inst.service),
		}));

		return reply.send({ configs, instances: instanceSummaries });
	});

	// Create config for an instance
	app.post("/queue-cleaner/configs", async (request, reply) => {
		const { instanceId } = validateRequest(configCreateSchema, request.body);
		const userId = request.currentUser!.id;

		const instance = await requireInstance(app, userId, instanceId);

		// Check if config already exists
		const existing = await app.prisma.queueCleanerConfig.findUnique({
			where: { instanceId },
		});

		if (existing) {
			return reply
				.status(409)
				.send({ error: "Queue cleaner config already exists for this instance" });
		}

		const config = await app.prisma.queueCleanerConfig.create({
			data: { instanceId },
			include: { instance: true },
		});

		request.log.info({ instanceId, instanceLabel: instance.label }, "Queue cleaner config created");

		return reply.status(201).send({
			...config,
			instanceName: config.instance.label,
			service: toServiceLabel(config.instance.service),
			lastRunAt: config.lastRunAt?.toISOString() ?? null,
			createdAt: config.createdAt.toISOString(),
			updatedAt: config.updatedAt.toISOString(),
		});
	});

	// Update config
	app.patch("/queue-cleaner/configs/:instanceId", async (request, reply) => {
		const { instanceId } = validateRequest(instanceIdParams, request.params);
		const data = validateRequest(configUpdateSchema, request.body);
		const userId = request.currentUser!.id;

		const instance = await requireInstance(app, userId, instanceId, { queueCleanerConfig: true });

		if (!instance.queueCleanerConfig) {
			return reply.status(404).send({ error: "Queue cleaner config not found for this instance" });
		}

		const stored = instance.queueCleanerConfig;
		if (
			(data.whitelistEnabled && !stored.whitelistEnabled) ||
			(data.autoImportEnabled && !stored.autoImportEnabled) ||
			(data.enabled && !stored.enabled) ||
			(data.dryRunMode === false && stored.dryRunMode)
		) {
			const patterns = readProtectivePatterns({ ...stored, ...data });
			if (!patterns.ok) return reply.status(400).send({ error: patterns.error });
		}

		const effectiveRetainedTorrentPolicy = {
			removeFromClient: data.removeFromClient ?? instance.queueCleanerConfig.removeFromClient,
			addToBlocklist: data.addToBlocklist ?? instance.queueCleanerConfig.addToBlocklist,
			changeCategoryEnabled:
				data.changeCategoryEnabled ?? instance.queueCleanerConfig.changeCategoryEnabled,
		};
		if (isUnsafeRetainedTorrentPolicy(effectiveRetainedTorrentPolicy)) {
			return reply.status(400).send({ error: RETAINED_TORRENT_BLOCKLIST_ERROR });
		}

		const filePolicyEnabled =
			data.fileExtensionAllowlistEnabled ??
			instance.queueCleanerConfig.fileExtensionAllowlistEnabled;
		let canonicalAllowedFileExtensions: string | null | undefined;
		if (data.allowedFileExtensions !== undefined || filePolicyEnabled) {
			const effectiveAllowedFileExtensions =
				data.allowedFileExtensions !== undefined
					? data.allowedFileExtensions
					: instance.queueCleanerConfig.allowedFileExtensions;
			const parsedExtensions = parseAllowedFileExtensions(effectiveAllowedFileExtensions);
			if (!parsedExtensions.ok) {
				return reply.status(400).send({ error: parsedExtensions.error });
			}
			if (filePolicyEnabled && parsedExtensions.extensions.length === 0) {
				return reply.status(400).send({
					error: "Add at least one allowed file extension before enabling the file allowlist",
				});
			}
			canonicalAllowedFileExtensions = parsedExtensions.serialized;
		}

		const updateData = {
			...data,
			...(canonicalAllowedFileExtensions !== undefined
				? { allowedFileExtensions: canonicalAllowedFileExtensions }
				: {}),
		};

		const config = await app.prisma.queueCleanerConfig.update({
			where: { instanceId },
			data: updateData,
			include: { instance: true },
		});

		request.log.info({ instanceId }, "Queue cleaner config updated");

		return reply.send({
			...config,
			instanceName: config.instance.label,
			service: toServiceLabel(config.instance.service),
			lastRunAt: config.lastRunAt?.toISOString() ?? null,
			createdAt: config.createdAt.toISOString(),
			updatedAt: config.updatedAt.toISOString(),
		});
	});

	// Delete config
	app.delete("/queue-cleaner/configs/:instanceId", async (request, reply) => {
		const { instanceId } = validateRequest(instanceIdParams, request.params);
		const userId = request.currentUser!.id;

		const instance = await requireInstance(app, userId, instanceId, { queueCleanerConfig: true });

		if (!instance.queueCleanerConfig) {
			return reply.status(404).send({ error: "Queue cleaner config not found for this instance" });
		}

		await app.prisma.queueCleanerConfig.delete({
			where: { instanceId },
		});

		request.log.info({ instanceId }, "Queue cleaner config deleted");

		return reply.send({ message: "Queue cleaner config deleted" });
	});

	// Get logs (paginated)
	app.get(
		"/queue-cleaner/logs",
		{ config: { rateLimit: READ_RATE_LIMIT } },
		async (request, reply) => {
			const userId = request.currentUser!.id;
			const query = request.query as {
				status?: string;
				instanceId?: string;
				page?: string;
				pageSize?: string;
			};

			const { pageSize, skip } = parsePaginationQuery(query);

			const where: Record<string, unknown> = {
				instance: { userId },
			};

			if (query.status && query.status !== "all") {
				where.status = query.status;
			}
			if (query.instanceId && query.instanceId !== "all") {
				where.instanceId = query.instanceId;
			}

			const [logs, totalCount] = await Promise.all([
				app.prisma.queueCleanerLog.findMany({
					where,
					include: { instance: true },
					orderBy: { startedAt: "desc" },
					skip,
					take: pageSize,
				}),
				app.prisma.queueCleanerLog.count({ where }),
			]);

			let logsWithParseErrors = 0;
			const formattedLogs = logs.map((logEntry) => {
				const cleanedResult = parseJsonSafe(logEntry.cleanedItems, {
					recordId: logEntry.id,
					field: "cleanedItems",
				});
				const skippedResult = parseJsonSafe(logEntry.skippedItems, {
					recordId: logEntry.id,
					field: "skippedItems",
				});
				const warnedResult = parseJsonSafe(logEntry.warnedItems, {
					recordId: logEntry.id,
					field: "warnedItems",
				});

				// Track logs with parse errors for data quality indicator
				if (cleanedResult.parseError || skippedResult.parseError || warnedResult.parseError) {
					logsWithParseErrors++;
				}

				return {
					id: logEntry.id,
					instanceId: logEntry.instanceId,
					instanceName: logEntry.instance.label,
					service: toServiceLabel(logEntry.instance.service),
					itemsCleaned: logEntry.itemsCleaned,
					itemsSkipped: logEntry.itemsSkipped,
					itemsWarned: logEntry.itemsWarned,
					isDryRun: logEntry.isDryRun,
					cleanedItems: cleanedResult.data,
					skippedItems: skippedResult.data,
					warnedItems: warnedResult.data,
					// Include parse error flag so UI can indicate data may be incomplete
					hasDataError: !!(
						cleanedResult.parseError ||
						skippedResult.parseError ||
						warnedResult.parseError
					),
					status: logEntry.status as "running" | "completed" | "partial" | "skipped" | "error",
					message: logEntry.message,
					durationMs: logEntry.durationMs,
					startedAt: logEntry.startedAt.toISOString(),
					completedAt: logEntry.completedAt?.toISOString() ?? null,
				};
			});

			return reply.send({
				logs: formattedLogs,
				totalCount,
				// Data quality indicator for Issue 5
				dataQuality:
					logsWithParseErrors > 0
						? {
								warning: `${logsWithParseErrors} log(s) have corrupted data - item details may be incomplete`,
							}
						: undefined,
			});
		},
	);

	// Manual clean trigger
	app.post(
		"/queue-cleaner/trigger/:instanceId",
		{ config: { rateLimit: MANUAL_CLEAN_RATE_LIMIT } },
		async (request, reply) => {
			const { instanceId } = validateRequest(instanceIdParams, request.params);
			const userId = request.currentUser!.id;

			const instance = await requireInstance(app, userId, instanceId, { queueCleanerConfig: true });

			if (!instance.queueCleanerConfig) {
				return reply
					.status(404)
					.send({ error: "Queue cleaner config not found for this instance" });
			}

			const scheduler = getQueueCleanerScheduler();
			const result = await scheduler.triggerManualClean(instanceId);

			if (result.triggered) {
				request.log.info(
					{ instanceId, instanceLabel: instance.label },
					"Manual queue clean triggered",
				);
			}

			if (!result.triggered) {
				// Use the standard API error format
				return reply.status(429).send({
					error: result.message,
				});
			}

			return reply.send({
				message: `Queue clean started for ${instance.label}`,
				triggered: true,
			});
		},
	);

	// Dry-run preview (legacy endpoint - returns basic CleanerResult)
	app.post(
		"/queue-cleaner/dry-run/:instanceId",
		{ config: { rateLimit: PREVIEW_RATE_LIMIT } },
		async (request, reply) => {
			const { instanceId } = validateRequest(instanceIdParams, request.params);
			const userId = request.currentUser!.id;

			const instance = await requireInstance(app, userId, instanceId, { queueCleanerConfig: true });

			if (!instance.queueCleanerConfig) {
				return reply
					.status(404)
					.send({ error: "Queue cleaner config not found for this instance" });
			}

			const scheduler = getQueueCleanerScheduler();
			const result = await scheduler.triggerDryRun(instanceId);

			return reply.send(result);
		},
	);

	// Enhanced preview (returns rich data for preview modal)
	app.post(
		"/queue-cleaner/preview/:instanceId",
		{ config: { rateLimit: PREVIEW_RATE_LIMIT } },
		async (request, reply) => {
			const { instanceId } = validateRequest(instanceIdParams, request.params);
			const userId = request.currentUser!.id;

			const instance = await requireInstance(app, userId, instanceId, { queueCleanerConfig: true });

			if (!instance.queueCleanerConfig) {
				return reply
					.status(404)
					.send({ error: "Queue cleaner config not found for this instance" });
			}

			const scheduler = getQueueCleanerScheduler();
			const result = await scheduler.triggerEnhancedPreview(instanceId);

			return reply.send(result);
		},
	);

	// Get strikes for an instance
	app.get(
		"/queue-cleaner/strikes/:instanceId",
		{ config: { rateLimit: READ_RATE_LIMIT } },
		async (request, reply) => {
			const { instanceId } = validateRequest(instanceIdParams, request.params);
			const userId = request.currentUser!.id;

			await requireInstance(app, userId, instanceId);

			const strikes = await app.prisma.queueCleanerStrike.findMany({
				where: { instanceId },
				orderBy: { lastStrikeAt: "desc" },
			});

			const formattedStrikes = strikes.map((s) => ({
				id: s.id,
				instanceId: s.instanceId,
				downloadId: s.downloadId,
				downloadTitle: s.downloadTitle,
				strikeCount: s.strikeCount,
				lastRule: s.lastRule,
				lastReason: s.lastReason,
				firstStrikeAt: s.firstStrikeAt.toISOString(),
				lastStrikeAt: s.lastStrikeAt.toISOString(),
			}));

			return reply.send({ strikes: formattedStrikes });
		},
	);

	// Clear all strikes for an instance
	app.delete(
		"/queue-cleaner/strikes/:instanceId",
		{ config: { rateLimit: WRITE_RATE_LIMIT } },
		async (request, reply) => {
			const { instanceId } = validateRequest(instanceIdParams, request.params);
			const userId = request.currentUser!.id;

			const instance = await requireInstance(app, userId, instanceId);

			const result = await app.prisma.queueCleanerStrike.deleteMany({
				where: { instanceId },
			});

			request.log.info({ instanceId, deletedCount: result.count }, "Queue cleaner strikes cleared");

			return reply.send({
				success: true,
				deletedCount: result.count,
				message: `Cleared ${result.count} strike(s) for ${instance.label}`,
			});
		},
	);

	// Statistics endpoint
	app.get(
		"/queue-cleaner/statistics",
		{ config: { rateLimit: STATISTICS_RATE_LIMIT } },
		async (request, reply) => {
			const userId = request.currentUser!.id;

			// Get logs for user instances (bounded to last 90 days for performance)
			const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
			const allLogs = await app.prisma.queueCleanerLog.findMany({
				where: {
					instance: { userId },
					startedAt: { gte: ninetyDaysAgo },
				},
				include: { instance: true },
				orderBy: { startedAt: "desc" },
			});

			// Get user's instances for the breakdown
			const instances = await app.prisma.serviceInstance.findMany({
				where: {
					userId,
					service: { in: [...LIBRARY_SERVICES_UPPER] },
				},
				include: { queueCleanerConfig: true },
			});

			// Calculate date boundaries
			const now = new Date();
			const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
			const sevenDaysAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);

			// Filter logs for different time periods
			const logsLast7Days = allLogs.filter((l) => l.startedAt >= sevenDaysAgo);

			// Calculate daily stats (last 7 days)
			const dailyMap = new Map<
				string,
				{ itemsCleaned: number; itemsWarned: number; runsCompleted: number }
			>();
			for (let i = 0; i < 7; i++) {
				const date = new Date(today.getTime() - i * 24 * 60 * 60 * 1000);
				const dateKey = date.toISOString().split("T")[0]!;
				dailyMap.set(dateKey, { itemsCleaned: 0, itemsWarned: 0, runsCompleted: 0 });
			}

			for (const logEntry of logsLast7Days) {
				const dateKey = logEntry.startedAt.toISOString().split("T")[0]!;
				const existing = dailyMap.get(dateKey);
				if (existing) {
					existing.itemsCleaned += logEntry.itemsCleaned;
					existing.itemsWarned += logEntry.itemsWarned;
					if (logEntry.status === "completed" || logEntry.status === "partial") {
						existing.runsCompleted += 1;
					}
				}
			}

			const daily = Array.from(dailyMap.entries())
				.map(([period, stats]) => ({ period, ...stats }))
				.sort((a, b) => a.period.localeCompare(b.period));

			// Calculate weekly stats (last 4 weeks)
			const weeklyMap = new Map<
				string,
				{ itemsCleaned: number; itemsWarned: number; runsCompleted: number }
			>();
			for (let i = 0; i < 4; i++) {
				const weekKey = `Week ${4 - i}`;
				weeklyMap.set(weekKey, { itemsCleaned: 0, itemsWarned: 0, runsCompleted: 0 });
			}

			// Compare local dates on a fixed-length calendar axis so time of day and
			// daylight-saving changes cannot shift a run into another week.
			const calendarDate = (date: Date) =>
				Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
			const todayDate = calendarDate(today);
			const weekMs = 7 * 24 * 60 * 60 * 1000;
			for (const logEntry of allLogs) {
				const weekIndex = Math.floor((todayDate - calendarDate(logEntry.startedAt)) / weekMs);
				if (weekIndex >= 0 && weekIndex < 4) {
					const weekKey = `Week ${4 - weekIndex}`;
					const existing = weeklyMap.get(weekKey);
					if (existing) {
						existing.itemsCleaned += logEntry.itemsCleaned;
						existing.itemsWarned += logEntry.itemsWarned;
						if (logEntry.status === "completed" || logEntry.status === "partial") {
							existing.runsCompleted += 1;
						}
					}
				}
			}

			const weekly = Array.from(weeklyMap.entries())
				.map(([period, stats]) => ({ period, ...stats }))
				.sort((a, b) => a.period.localeCompare(b.period));

			// Calculate totals
			const completedLogs = allLogs.filter(
				(l) => l.status === "completed" || l.status === "partial",
			);
			const errorLogs = allLogs.filter((l) => l.status === "error");
			const logsWithDuration = allLogs.filter((l) => l.durationMs !== null);

			const totals = {
				itemsCleaned: allLogs.reduce((sum, l) => sum + l.itemsCleaned, 0),
				itemsSkipped: allLogs.reduce((sum, l) => sum + l.itemsSkipped, 0),
				itemsWarned: allLogs.reduce((sum, l) => sum + l.itemsWarned, 0),
				totalRuns: allLogs.length,
				completedRuns: completedLogs.length,
				errorRuns: errorLogs.length,
				averageDurationMs:
					logsWithDuration.length > 0
						? Math.round(
								logsWithDuration.reduce((sum, l) => sum + (l.durationMs ?? 0), 0) /
									logsWithDuration.length,
							)
						: 0,
				successRate:
					allLogs.length > 0 ? Math.round((completedLogs.length / allLogs.length) * 100) : 100,
			};

			// Calculate rule breakdown from cleanedItems JSON
			// Track skipped entries for data quality indicator (Issue 4)
			const ruleBreakdown: Record<string, number> = {};
			let skippedLogEntries = 0;
			for (const logEntry of allLogs) {
				if (logEntry.cleanedItems) {
					try {
						const items = JSON.parse(logEntry.cleanedItems) as Array<{ rule?: string }>;
						for (const item of items) {
							if (item.rule) {
								ruleBreakdown[item.rule] = (ruleBreakdown[item.rule] ?? 0) + 1;
							}
						}
					} catch (error) {
						skippedLogEntries++;
						log.warn(
							{ logId: logEntry.id, instanceId: logEntry.instanceId, err: error },
							"Malformed cleanedItems JSON in log entry - statistics may be incomplete",
						);
					}
				}
			}

			// Calculate per-instance breakdown
			const instanceBreakdown = instances.map((inst) => {
				const instanceLogs = allLogs.filter((l) => l.instanceId === inst.id);
				return {
					instanceId: inst.id,
					instanceName: inst.label,
					service: toServiceLabel(inst.service),
					itemsCleaned: instanceLogs.reduce((sum, l) => sum + l.itemsCleaned, 0),
					totalRuns: instanceLogs.length,
					lastRunAt: inst.queueCleanerConfig?.lastRunAt?.toISOString() ?? null,
				};
			});

			// Recent activity (last 10 runs)
			const recentActivity = allLogs.slice(0, 10).map((logEntry) => ({
				id: logEntry.id,
				instanceName: logEntry.instance.label,
				service: toServiceLabel(logEntry.instance.service),
				itemsCleaned: logEntry.itemsCleaned,
				itemsSkipped: logEntry.itemsSkipped,
				status: logEntry.status,
				isDryRun: logEntry.isDryRun,
				startedAt: logEntry.startedAt.toISOString(),
			}));

			return reply.send({
				daily,
				weekly,
				totals,
				ruleBreakdown,
				instanceBreakdown,
				recentActivity,
				// Data quality indicator for Issue 4
				dataQuality:
					skippedLogEntries > 0
						? {
								warning: `${skippedLogEntries} log entries had corrupted data and were excluded from rule breakdown statistics`,
							}
						: undefined,
			});
		},
	);

	// Toggle scheduler
	// Note: Auth is handled by preHandler hook - no need to check here
	app.post("/queue-cleaner/scheduler/toggle", async (request, reply) => {
		const scheduler = getQueueCleanerScheduler();
		const wasRunning = scheduler.isRunning();

		if (wasRunning) {
			scheduler.stop();
		} else {
			scheduler.start(app);
		}

		request.log.info({ running: !wasRunning }, "Queue cleaner scheduler toggled");

		return reply.send({ running: !wasRunning });
	});

	done();
};

export const registerQueueCleanerRoutes = queueCleanerRoute;
