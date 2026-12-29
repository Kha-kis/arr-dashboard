import type { FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { BackupScheduler } from "../lib/backup/backup-scheduler.js";
import { runSchedulerInit } from "../lib/scheduler-registry/init-helpers.js";
import { JOB_ID } from "../lib/scheduler-registry/job-definitions.js";
import { resolveSecretsPath } from "../lib/utils/secrets-path.js";
import { periodicCheck } from "./scheduler-registry.js";

declare module "fastify" {
	interface FastifyInstance {
		backupScheduler: BackupScheduler;
	}
}

const backupSchedulerPlugin = fastifyPlugin(
	async (app: FastifyInstance) => {
		const trackTick = periodicCheck(app, JOB_ID.backup, (fn) =>
			app.notificationService.runProducer(fn),
		);
		// Use onReady hook to ensure config and Prisma are fully initialized before creating scheduler
		app.addHook("onReady", async () => {
			await runSchedulerInit(
				{ registry: app.schedulerRegistry, log: app.log },
				JOB_ID.backup,
				"backup",
				async () => {
					if (app.secretsSynchronized === false) {
						const reason =
							"Active environment secrets could not be synchronized to the secrets file";
						app.schedulerRegistry.markDisabled(JOB_ID.backup, reason);
						app.log.warn({ jobId: JOB_ID.backup, reason }, "Backup scheduler disabled");
						return;
					}

					app.log.info("Initializing backup scheduler");

					// Determine secrets path based on DATABASE_URL from app config (canonical source)
					const databaseUrl = app.config.DATABASE_URL || "file:./dev.db";
					const secretsPath = resolveSecretsPath(databaseUrl);

					// Create and register backup scheduler (Prisma and config are guaranteed to be ready)
					const scheduler = new BackupScheduler(
						app.prisma,
						app.log,
						secretsPath,
						(payload) => app.notificationService.notify(payload),
						{
							// The producer owns the sole shared lease so createBackup can upgrade it.
							trackTick,
							secretsSynchronized: app.secretsSynchronized,
							encryptor: app.encryptor,
						},
					);
					app.decorate("backupScheduler", scheduler);

					// Start scheduler
					scheduler.start();
					app.log.info("Backup scheduler started successfully");
				},
			);
		});

		app.addHook("preClose", async () => {
			app.backupScheduler?.closeAdmission();
		});

		app.addHook("onClose", async () => {
			if (app.backupScheduler) {
				app.log.info("Stopping backup scheduler");
				await app.backupScheduler.shutdown();
			}
		});
	},
	{
		name: "backup-scheduler",
		dependencies: ["prisma", "scheduler-registry"],
		decorators: { fastify: ["notificationService"] },
	},
);

export default backupSchedulerPlugin;
