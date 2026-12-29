import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { CleanupScheduler } from "../lib/library-cleanup/cleanup-scheduler.js";
import {
	buildFreshCompleteFileIdIndex,
	getAllHashesForFileIdComplete,
} from "../lib/library-sync/infohash-backfill-by-inode.js";
import { createQuiClient } from "../lib/qui/client-factory.js";
import { runSchedulerInit } from "../lib/scheduler-registry/init-helpers.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import { periodicCheck } from "./scheduler-registry.js";

declare module "fastify" {
	interface FastifyInstance {
		cleanupScheduler: CleanupScheduler;
	}
}

const libraryCleanupSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const trackTick = periodicCheck(app, JOB_ID.libraryCleanup, (fn) =>
			app.notificationService.runProducer(fn),
		);
		app.addHook("onReady", async () => {
			await runSchedulerInit(
				{ registry: app.schedulerRegistry, log: app.log },
				JOB_ID.libraryCleanup,
				"library cleanup",
				async () => {
					app.log.info("Initializing library cleanup scheduler");

					const scheduler = new CleanupScheduler(
						app.prisma,
						app.arrClientFactory,
						app.encryptor,
						app.log,
						(payload, userId) =>
							app.notificationService.notify(payload, userId ? { userId } : undefined),
						{
							trackTick,
							quiClientFactory: (instance) => createQuiClient(app, instance),
							quiFileHashIndexFactory: async (instance) => {
								const client = createQuiClient(app, instance);
								const index = await buildFreshCompleteFileIdIndex(client, instance, app.log);
								return {
									resolve: (path) => getAllHashesForFileIdComplete(path, index),
								};
							},
						},
					);
					app.decorate("cleanupScheduler", scheduler);

					scheduler.start();
					app.log.info("Library cleanup scheduler started successfully");
				},
			);
		});

		app.addHook("preClose", async () => {
			app.cleanupScheduler?.closeAdmission();
		});

		app.addHook("onClose", async () => {
			if (app.cleanupScheduler) {
				app.log.info("Stopping library cleanup scheduler");
				await app.cleanupScheduler.shutdown();
			}
		});
	},
	{
		name: "library-cleanup-scheduler",
		dependencies: ["prisma", "arr-client", "scheduler-registry"],
		decorators: { fastify: ["notificationService"] },
	},
);

export default libraryCleanupSchedulerPlugin;
