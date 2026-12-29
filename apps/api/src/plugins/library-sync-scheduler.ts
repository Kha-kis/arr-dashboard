/**
 * Library Sync Scheduler Plugin
 *
 * Registers the library sync scheduler with Fastify.
 * Starts background polling to keep library cache synchronized.
 */

import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { getLibrarySyncScheduler } from "../lib/library-sync/index.js";
import { runSchedulerInit } from "../lib/scheduler-registry/init-helpers.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import type { TickWrapper } from "../lib/scheduler-registry/scheduler-registry.js";
import { periodicCheck } from "./scheduler-registry.js";

declare module "fastify" {
	interface FastifyInstance {
		librarySyncScheduler: ReturnType<typeof getLibrarySyncScheduler>;
	}
}

const librarySyncSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const withProducer: TickWrapper = (fn) => app.notificationService.runProducer(fn);
		const trackTick = periodicCheck(app, JOB_ID.librarySync, withProducer);
		// Use onReady hook to ensure Prisma and arrClientFactory are available
		app.addHook("onReady", async () => {
			await runSchedulerInit(
				{ registry: app.schedulerRegistry, log: app.log },
				JOB_ID.librarySync,
				"library sync",
				async () => {
					app.log.info("Initializing library sync scheduler");

					const scheduler = getLibrarySyncScheduler();
					scheduler.setTrackTick(trackTick);
					scheduler.setTrackProducer(withProducer);
					app.decorate("librarySyncScheduler", scheduler);

					// Start the scheduler
					scheduler.start(app);
					app.log.info("Library sync scheduler started successfully");
				},
			);
		});

		app.addHook("preClose", async () => {
			app.librarySyncScheduler?.closeAdmission();
		});

		// Retain accepted lookups and their child syncs before infrastructure closes.
		app.addHook("onClose", async () => {
			if (app.librarySyncScheduler) {
				app.log.info("Stopping library sync scheduler");
				await app.librarySyncScheduler.shutdown();
			}
		});
	},
	{
		name: "library-sync-scheduler",
		dependencies: ["prisma", "arr-client", "scheduler-registry"],
		decorators: { fastify: ["notificationService"] },
	},
);

export default librarySyncSchedulerPlugin;
