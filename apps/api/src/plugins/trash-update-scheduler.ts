/**
 * TRaSH Guides Update Scheduler Plugin
 *
 * Fastify plugin that initializes and manages the TRaSH Guides update scheduler.
 */

import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { runSchedulerInit } from "../lib/scheduler-registry/init-helpers.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import type { TickWrapper } from "../lib/scheduler-registry/scheduler-registry.js";
import { createCacheManager } from "../lib/trash-guides/cache-manager.js";
import { createTrashFetcher } from "../lib/trash-guides/github-fetcher.js";
import { getGlobalRepoConfig } from "../lib/trash-guides/repo-config.js";
import { createTemplateUpdater } from "../lib/trash-guides/template-updater.js";
import {
	createUpdateScheduler,
	type UpdateScheduler,
} from "../lib/trash-guides/update-scheduler.js";
import { createVersionTracker } from "../lib/trash-guides/version-tracker.js";
import { periodicCheck } from "./scheduler-registry.js";

declare module "fastify" {
	interface FastifyInstance {
		trashUpdateScheduler: UpdateScheduler;
	}
}

const trashUpdateSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const withProducer: TickWrapper = (fn) => app.notificationService.runProducer(fn);
		const trackTick = periodicCheck(app, JOB_ID.trashUpdate, withProducer);
		// Use onReady hook to ensure config and Prisma are fully initialized
		app.addHook("onReady", async () => {
			await runSchedulerInit(
				{ registry: app.schedulerRegistry, log: app.log },
				JOB_ID.trashUpdate,
				"TRaSH Guides update",
				async () => {
					app.log.info("Initializing TRaSH Guides update scheduler");

					// Get configuration from environment or use defaults
					const DEFAULT_INTERVAL_HOURS = 12;
					const parsedInterval = Number.parseInt(
						process.env.TRASH_UPDATE_CHECK_INTERVAL_HOURS || "",
						10,
					);
					const intervalHours =
						Number.isFinite(parsedInterval) && parsedInterval > 0
							? Math.floor(parsedInterval)
							: DEFAULT_INTERVAL_HOURS;

					const config = {
						enabled: process.env.TRASH_UPDATE_SCHEDULER_ENABLED !== "false", // Enabled by default
						intervalHours,
					};

					// Build initial services from the current repo config.
					// The resolver is also passed to the scheduler so it re-reads config on each tick,
					// automatically picking up custom repo changes without requiring a restart.
					const repoConfigResolver = () => getGlobalRepoConfig(app.prisma);
					const repoConfig = await repoConfigResolver();
					app.log.info(
						{
							repoOwner: repoConfig.owner,
							repoName: repoConfig.name,
							repoBranch: repoConfig.branch,
						},
						"Scheduler using repository configuration",
					);
					const versionTracker = createVersionTracker(repoConfig);
					const cacheManager = createCacheManager(app.prisma);
					const githubFetcher = createTrashFetcher({ repoConfig, logger: app.log });
					const templateUpdater = createTemplateUpdater(
						app.prisma,
						versionTracker,
						cacheManager,
						githubFetcher,
						app.deploymentExecutor,
					);

					// Create and register scheduler
					const scheduler = createUpdateScheduler(
						config,
						templateUpdater,
						versionTracker,
						app.prisma,
						app.log,
						app.arrClientFactory,
						{
							repoConfigResolver,
							deploymentExecutor: app.deploymentExecutor,
							notifyFn: (payload, options) => app.notificationService.notify(payload, options),
							trackTick,
							trackProducer: withProducer,
						},
					);

					app.decorate("trashUpdateScheduler", scheduler);
				},
			);
		});

		// Automatic checks may wait on external dependencies. Start only after
		// native activation and listen, so their tracked lifetime cannot hold
		// bootstrap admission closed. Existing shutdown still joins accepted work.
		app.addHook("onListen", async () => {
			await app.restoreRuntime.runIndependentOperation(() => {
				app.trashUpdateScheduler?.start();
			});
		});

		app.addHook("preClose", async () => {
			app.trashUpdateScheduler?.closeAdmission();
		});

		// Drain accepted checks before notification and database dependencies close.
		app.addHook("onClose", async () => {
			if (app.trashUpdateScheduler) {
				app.log.info("Stopping TRaSH Guides update scheduler");
				await app.trashUpdateScheduler.shutdown();
			}
		});
	},
	{
		name: "trash-update-scheduler",
		dependencies: ["prisma", "deployment-executor", "scheduler-registry"],
		decorators: { fastify: ["notificationService"] },
	},
);

export default trashUpdateSchedulerPlugin;
