import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { registerRestoreBootstrapPlugin } from "../../lib/backup/restore-runtime-bootstrap.js";
import labelSyncMutationRecoveryPlugin from "../../plugins/label-sync-mutation-recovery.js";

/** Use the actual startup recovery hook for these route-only applications.
 * The caller still owns the isolated runtime and its native client's lifetime. */
export function registerNativeLabelSyncRecovery(
	app: FastifyInstance,
	prisma: FastifyInstance["prisma"],
) {
	app.register(
		fp(
			async (instance) => {
				instance.decorate("prisma", prisma);
			},
			{ name: "prisma" },
		),
	);
	registerRestoreBootstrapPlugin(app, labelSyncMutationRecoveryPlugin);
}
