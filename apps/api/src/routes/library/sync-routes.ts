/**
 * Library Sync Routes
 *
 * Provides endpoints for managing library cache synchronization:
 * - Get sync status for all instances
 * - Trigger manual sync for an instance
 * - Update polling settings
 */

import { LIBRARY_SERVICES_UPPER } from "@arr/shared";
import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import { requireInstance } from "../../lib/arr/instance-helpers.js";
import { withIsolatedRuntimePrismaReadClient } from "../../lib/backup/restore-runtime-client.js";
import { ConflictError } from "../../lib/errors.js";
import { getLibrarySyncScheduler } from "../../lib/library-sync/index.js";
import { validateRequest } from "../../lib/utils/validate.js";

// ============================================================================
// Validation Schemas
// ============================================================================

const instanceIdParamSchema = z.object({
	instanceId: z.string(),
});

const updateSyncSettingsSchema = z.object({
	pollingEnabled: z.boolean().optional(),
	pollingIntervalMins: z.number().int().min(5).max(1440).optional(), // 5 mins to 24 hours
});

// ============================================================================
// Routes
// ============================================================================

export const registerSyncRoutes: FastifyPluginCallback = (app, _opts, done) => {
	/**
	 * GET /library/sync/status
	 * Get sync status for all user's instances
	 */
	app.get("/library/sync/status", async (request, _reply) => {
		const userId = request.currentUser!.id;

		const instances = await withIsolatedRuntimePrismaReadClient(app.prisma, (prisma) =>
			prisma.serviceInstance.findMany({
				where: {
					userId,
					enabled: true,
					service: { in: [...LIBRARY_SERVICES_UPPER] },
				},
				include: {
					librarySyncStatus: true,
				},
				orderBy: { label: "asc" },
			}),
		);

		const scheduler = getLibrarySyncScheduler();

		const statuses = instances.map((instance) => {
			const status = instance.librarySyncStatus;
			const syncInProgress = scheduler.isInstanceSyncing(instance.id);
			return {
				instanceId: instance.id,
				instanceName: instance.label,
				service: instance.service.toLowerCase(),
				syncStatus: status
					? {
							lastFullSync: status.lastFullSync?.toISOString() ?? null,
							lastSyncDurationMs: status.lastSyncDurationMs,
							syncInProgress,
							lastError:
								status.syncInProgress && !syncInProgress
									? "Previous library sync was interrupted; cached data is last known."
									: status.lastError,
							itemCount: status.itemCount,
							pollingEnabled: status.pollingEnabled,
							pollingIntervalMins: status.pollingIntervalMins,
						}
					: {
							lastFullSync: null,
							lastSyncDurationMs: null,
							syncInProgress,
							lastError: null,
							itemCount: 0,
							pollingEnabled: true,
							pollingIntervalMins: 15,
						},
			};
		});

		return { instances: statuses };
	});

	/**
	 * POST /library/sync/:instanceId
	 * Trigger a manual sync for a specific instance
	 */
	app.post("/library/sync/:instanceId", async (request, reply) => {
		const params = validateRequest(instanceIdParamSchema, request.params);
		const userId = request.currentUser!.id;

		const instance = await requireInstance(app, userId, params.instanceId);

		if (!(LIBRARY_SERVICES_UPPER as readonly string[]).includes(instance.service)) {
			return reply
				.status(400)
				.send({ error: "Only Sonarr, Radarr, Lidarr, and Readarr instances can be synced" });
		}

		const scheduler = getLibrarySyncScheduler();

		// Check if already syncing
		if (scheduler.isInstanceSyncing(params.instanceId)) {
			return reply.status(409).send({ error: "Sync already in progress" });
		}

		// Trigger sync in background
		scheduler.triggerSync(params.instanceId).catch((err) => {
			request.log.error({ err, instanceId: params.instanceId }, "Manual sync failed");
		});

		return {
			success: true,
			message: "Sync started",
			instanceId: params.instanceId,
		};
	});

	/**
	 * PATCH /library/sync/:instanceId
	 * Update sync settings for an instance
	 */
	app.patch("/library/sync/:instanceId", async (request, _reply) => {
		const params = validateRequest(instanceIdParamSchema, request.params);
		const body = validateRequest(updateSyncSettingsSchema, request.body ?? {});
		const userId = request.currentUser!.id;

		await requireInstance(app, userId, params.instanceId);

		// A settings edit must not take ownership of a running scan.
		const current = await app.prisma.librarySyncStatus.upsert({
			where: { instanceId: params.instanceId },
			create: {
				instanceId: params.instanceId,
				pollingEnabled: body.pollingEnabled ?? true,
				pollingIntervalMins: body.pollingIntervalMins ?? 15,
			},
			update: {},
		});
		const settings = {
			pollingEnabled: body.pollingEnabled ?? current.pollingEnabled,
			pollingIntervalMins: body.pollingIntervalMins ?? current.pollingIntervalMins,
		};
		if (
			settings.pollingEnabled !== current.pollingEnabled ||
			settings.pollingIntervalMins !== current.pollingIntervalMins
		) {
			const result = await app.prisma.librarySyncStatus.updateMany({
				where: {
					instanceId: params.instanceId,
					id: current.id,
					updatedAt: current.updatedAt,
					syncInProgress: current.syncInProgress,
					pollingEnabled: current.pollingEnabled,
					pollingIntervalMins: current.pollingIntervalMins,
				},
				data: { ...settings, ...(current.syncInProgress ? { updatedAt: current.updatedAt } : {}) },
			});
			if (result.count !== 1)
				throw new ConflictError("Library sync changed. Refresh the settings and try again.");
		}

		return {
			success: true,
			settings,
		};
	});

	done();
};
