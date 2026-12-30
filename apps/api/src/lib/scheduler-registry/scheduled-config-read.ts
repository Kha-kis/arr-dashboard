import { setTimeout as delay } from "node:timers/promises";
import { isSqliteReadAdmissionBusy } from "../backup/restore-runtime-client.js";
import type { PrismaClient } from "../prisma.js";
import { RetiredConfigReadError } from "./scheduler-registry.js";

type ConfigSelection<T> = ({ value: T } | { error: unknown }) & { reselected: boolean };

// Check both outcomes at the caller, after the last await. Queue Cleaner
// retires pending reads on stop. Backup drains its accepted initial check.
export function selectedConfig<T>(
	selection: ConfigSelection<T>,
	signal: AbortSignal,
	onStop: "retire" | "drain-initial",
): T {
	if (signal.aborted && (onStop === "retire" || selection.reselected)) {
		throw new RetiredConfigReadError();
	}
	if ("error" in selection) throw selection.error;
	return selection.value;
}

// A DELETE writer can arrive after scheduler admission and outlast the
// client's 100 ms proof window. Keep the existing ticket and cleanup lease.
// Only the three SELECTs below can be issued again, never the calling job.
async function selectConfig<T>(
	read: () => Promise<T>,
	signal: AbortSignal,
): Promise<ConfigSelection<T>> {
	try {
		return { value: await read(), reselected: false };
	} catch (error) {
		if (!isSqliteReadAdmissionBusy(error)) return { error, reselected: false };
	}
	if (signal.aborted) throw new RetiredConfigReadError();
	try {
		// Wait once for a short commit, well inside the one-minute tick.
		await delay(1_500, undefined, { signal });
	} catch (error) {
		if (signal.aborted) throw new RetiredConfigReadError();
		throw error;
	}
	if (signal.aborted) throw new RetiredConfigReadError();
	try {
		return { value: await read(), reselected: true };
	} catch (error) {
		return { error, reselected: true };
	}
}

export function selectStrikeDecayConfigs(prisma: PrismaClient, signal: AbortSignal) {
	return selectConfig(
		() =>
			prisma.queueCleanerConfig.findMany({
				where: { strikeSystemEnabled: true },
				select: { instanceId: true, strikeDecayHours: true },
			}),
		signal,
	);
}

export function selectEnabledCleanerConfigs(prisma: PrismaClient, signal: AbortSignal) {
	return selectConfig(
		() =>
			prisma.queueCleanerConfig.findMany({
				where: { enabled: true },
				include: { instance: true },
			}),
		signal,
	);
}

export function selectBackupSettings(prisma: PrismaClient, signal: AbortSignal) {
	return selectConfig(() => prisma.backupSettings.findUnique({ where: { id: 1 } }), signal);
}
