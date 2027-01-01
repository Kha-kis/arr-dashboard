/**
 * Backup Service
 *
 * Manages encrypted database backups with password-based encryption.
 * Uses PBKDF2 for key derivation and AES-256-GCM for encryption.
 *
 * Features:
 * - Manual, scheduled, and auto-update backups
 * - Password-based encryption with configurable password
 * - Fail-closed restore containment until crash-safe recovery is available
 * - Size limits to prevent memory exhaustion
 *
 * Implementation is decomposed into focused modules:
 * - backup-crypto.ts: PBKDF2 + AES-256-GCM encrypt/decrypt
 * - backup-validation.ts: Type guards and structural validation
 * - backup-file-utils.ts: File system operations (secrets, directories)
 * - backup-database.ts: Prisma export/restore operations
 */

import crypto from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
	BackupData,
	BackupFileInfo,
	BackupFileInfoInternal,
	BackupPasswordStatus,
} from "@arr/shared";
import { MAX_RESTORE_PASSWORD_LENGTH } from "@arr/shared";
import type { PrismaClient } from "../../lib/prisma.js";
import type { Encryptor } from "../auth/encryption.js";
import { withCleanupMaintenanceGuard } from "../library-cleanup/cleanup-maintenance-gate.js";
import { loggers } from "../logger.js";
import {
	ArchiveChangedError,
	isPublishedRun,
	readCompleteArchive,
	sameArchive,
	scheduledFilename,
	scheduledOccurrence,
} from "./backup-archive.js";
import { encryptBackupData } from "./backup-crypto.js";
import { exportDatabase } from "./backup-database.js";
import {
	ensureBackupsDirectory,
	generateBackupId,
	parseTimestampFromFilename,
	readSecrets,
} from "./backup-file-utils.js";
import {
	MAX_STORED_RESTORE_ENVELOPE_BYTES,
	readStoredRestoreEnvelope,
} from "./backup-restore-input.js";
import {
	MAX_RESTORE_PAYLOAD_BYTES,
	type PreparedRestoreData,
	prepareRestoreData,
	type RestoreDestinationContext,
	RestorePreparationError,
} from "./backup-restore-preparation.js";
import { backupVersionFor } from "./backup-validation.js";

const log = loggers.backup;

// Size limits for backup operations
// These limits help prevent out-of-memory errors during JSON stringification and encryption
const RECOMMENDED_MAX_BACKUP_SIZE_MB = 100; // 100 MB recommended limit for backup data
const WARNING_BACKUP_SIZE_MB = 50; // Log warning when backup exceeds this size

type BackupType = "manual" | "scheduled" | "update";
type ScannedBackup = BackupFileInfoInternal & { identity?: BigIntStats };
type ScheduledDeletion = { retentionCount: number; selected: BackupFileInfo };

/** An incomplete scan cannot establish absence or authorize a deletion. */
class BackupScanError extends Error {
	constructor() {
		super("Backup storage is unavailable");
	}
}

async function scheduledFile(path: string): Promise<BigIntStats> {
	const stats = await fs.lstat(path, { bigint: true });
	if (!stats.isFile() || stats.ino === 0n || stats.nlink !== 1n) throw new BackupScanError();
	return stats;
}

async function verifyBackupDirectory(
	directory: string,
	before: BigIntStats | undefined,
	forMutation: boolean,
) {
	if (!before) {
		if (await fs.lstat(directory).catch(absentIfMissing)) throw new BackupScanError();
		return;
	}
	const after = await fs.stat(directory, { bigint: true });
	if (
		!after.isDirectory() ||
		before.dev !== after.dev ||
		before.ino !== after.ino ||
		(forMutation && (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs))
	) {
		throw new BackupScanError();
	}
}

function newestFirst(a: BackupFileInfo, b: BackupFileInfo) {
	return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
}

/** Use the same stable ordering for initial selection and each fresh deletion decision. */
export function scheduledRetentionPlan(backups: readonly BackupFileInfo[], retentionCount: number) {
	// Restored settings can exceed the upper limit on settings updates.
	if (!Number.isInteger(retentionCount) || retentionCount < 1) {
		throw new Error("Invalid scheduled backup retention count");
	}
	if (new Set(backups.map((backup) => backup.id)).size !== backups.length) {
		throw new BackupScanError();
	}
	const scheduled = backups.filter((backup) => backup.type === "scheduled").sort(newestFirst);
	// Two publications for a single due time cannot stand in for two weeks.
	const occurrences = new Set<string>();
	for (const backup of scheduled) {
		const occurrence = scheduledOccurrence(backup.filename);
		if (!occurrence) continue;
		if (occurrences.has(occurrence)) throw new BackupScanError();
		occurrences.add(occurrence);
	}
	return { totalScheduled: scheduled.length, toDelete: scheduled.slice(retentionCount) };
}

// Inspect only this due occurrence. Unrelated unreadable archives must
// prevent pruning, but must not suppress a new scheduled backup.
async function inspectOccurrence(directory: string, due: Date, key: string) {
	const root = path.dirname(directory);
	const rootBefore = await fs.stat(root, { bigint: true });
	const before = await fs.stat(directory, { bigint: true });
	const names = async () =>
		(await fs.readdir(directory)).filter((name) => isPublishedRun(name, due, key));
	const candidates = new Map<string, BigIntStats>();
	let published: { info: BackupFileInfo; identity: BigIntStats } | undefined;
	for (const filename of await names()) {
		const file = path.join(directory, filename);
		const identity = await scheduledFile(file);
		candidates.set(filename, identity);
		if (!(await readCompleteArchive(file, identity, "publish"))) continue;
		if (published) throw new BackupScanError();
		published = {
			identity,
			info: {
				id: generateBackupId(file),
				type: "scheduled",
				filename,
				size: Number(identity.size),
				timestamp: parseTimestampFromFilename(filename, due),
			},
		};
	}

	async function verify() {
		const current = await names();
		if (current.length !== candidates.size || current.some((name) => !candidates.has(name)))
			throw new BackupScanError();
		for (const [name, identity] of candidates)
			if (!sameArchive(identity, await scheduledFile(path.join(directory, name))))
				throw new BackupScanError();
		await verifyBackupDirectory(directory, before, true);
		await verifyBackupDirectory(root, rootBefore, true);
	}
	await verify();
	if (!published && candidates.size >= 2) {
		throw new Error(
			"Scheduled backup and retry were incomplete. Check storage and reschedule backups.",
		);
	}
	return { published, verify };
}

function absentIfMissing(error: unknown): undefined {
	if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
	throw error;
}

type CreateBackupOptions = {
	/** Persisted due time, stable across scheduler restarts. */
	scheduledFor?: Date;
	includeTrashBackups?: boolean;
	excludeOperationalHistory?: boolean;
	historyRetentionLimit?: number;
};

type StoredBackupPassword =
	| { state: "absent" }
	| { state: "valid"; password: string }
	| { state: "invalid" };

/** A stored password exists but cannot be used with the active encryption key. */
export class BackupPasswordConfigurationError extends Error {
	readonly code = "INVALID_DATABASE_PASSWORD";

	constructor() {
		super(
			"The stored backup password is invalid. Reset it in Settings > Backup or set the BACKUP_PASSWORD environment variable.",
		);
		this.name = "BackupPasswordConfigurationError";
	}
}

/**
 * Estimate the byte size of a backup payload by sampling rows per table.
 *
 * The previous estimator used a flat `recordCount × 1KB` assumption, which
 * silently underestimated tables with JSON blobs (huntLog, trashSyncHistory,
 * templateDeploymentHistory, trashBackup) by 10–100× and never tripped its
 * own warn/fail thresholds even when peak heap was near the container limit.
 *
 * Samples up to 3 evenly-spaced rows per table (first / middle / last) and
 * uses the **max** stringified size as the per-row estimate. Single-row
 * sampling fails badly when row[0] is sparse (e.g., a `huntLog` whose
 * `details` JSON is null) but later rows carry full payloads. Rows that
 * stringify to non-strings (`undefined`) are skipped — we never throw.
 */
export function estimateBackupBytes(data: Record<string, unknown>): number {
	let total = 0;
	for (const value of Object.values(data)) {
		if (!Array.isArray(value) || value.length === 0) continue;

		const sampleIndices =
			value.length === 1
				? [0]
				: value.length === 2
					? [0, 1]
					: [0, Math.floor(value.length / 2), value.length - 1];

		let maxSampleBytes = 0;
		for (const idx of sampleIndices) {
			const row = value[idx];
			if (row === null || row === undefined) continue;
			const json = JSON.stringify(row);
			// `JSON.stringify` returns `undefined` for `undefined` and certain
			// non-serializable values. Skip those rather than throwing.
			if (typeof json !== "string") continue;
			if (json.length > maxSampleBytes) maxSampleBytes = json.length;
		}

		total += maxSampleBytes * value.length;
	}
	return total;
}

/**
 * Service for creating and restoring encrypted database backups.
 * Supports manual, scheduled, and auto-update backup types.
 */
export class BackupService {
	// The scheduler and HTTP handlers create distinct services for the same store.
	private static deletionTail: Promise<void> = Promise.resolve();
	// Bind evidence to the selected row, never to a reusable path ID or a public field.
	private readonly scheduledFiles = new WeakMap<BackupFileInfo, BigIntStats>();
	private backupsDir: string;
	// In-memory cache to reduce file system contention for dev password
	private devPasswordCache: string | null = null;
	private devPasswordPromise: Promise<string> | null = null;

	/**
	 * Create a new BackupService instance
	 * @param prisma - Prisma client for database operations
	 * @param secretsPath - Path to the secrets file (backups stored alongside)
	 * @param encryptor - Optional encryptor for decrypting API keys
	 */
	constructor(
		private prisma: PrismaClient,
		private secretsPath: string,
		private encryptor?: Encryptor,
		private secretsSynchronized = true,
	) {
		// Set backups directory next to the database file
		const dataDir = path.dirname(secretsPath);
		this.backupsDir = path.join(dataDir, "backups");
	}

	/**
	 * Get the backup password from database (preferred), environment, or auto-generate in dev
	 * Priority order:
	 * 1. Database setting (encryptedPassword in BackupSettings)
	 * 2. BACKUP_PASSWORD environment variable
	 * 3. Auto-generated password in development mode only
	 */
	private async getBackupPassword(): Promise<string> {
		// 1. Check database for encrypted password (if encryptor available)
		const storedPassword = await this.getStoredBackupPassword();
		if (storedPassword.state === "valid") {
			return storedPassword.password;
		}

		// 2. If explicitly set via environment, use it
		const envPassword = process.env.BACKUP_PASSWORD;
		if (envPassword) {
			return envPassword;
		}

		if (storedPassword.state === "invalid") {
			throw new BackupPasswordConfigurationError();
		}

		// 3. In production, fail closed - do not allow backups without explicit password
		const isProduction = process.env.NODE_ENV === "production";
		if (isProduction) {
			throw new Error(
				"Backup password not configured. Set a backup password in Settings > Backup or set the BACKUP_PASSWORD environment variable.",
			);
		}

		// 4. In development, generate and persist a secure random password
		return this.getOrGenerateDevBackupPassword();
	}

	private async getStoredBackupPassword(): Promise<StoredBackupPassword> {
		if (!this.encryptor) {
			return { state: "absent" };
		}

		const settings = await this.prisma.backupSettings.findUnique({
			where: { id: 1 },
			select: { encryptedPassword: true, passwordIv: true },
		});

		const hasStoredPassword = settings?.encryptedPassword != null || settings?.passwordIv != null;
		if (!hasStoredPassword) {
			return { state: "absent" };
		}

		if (!settings?.encryptedPassword || !settings.passwordIv) {
			log.warn("Stored backup password is incomplete and needs to be reset");
			return { state: "invalid" };
		}

		try {
			return {
				state: "valid",
				password: this.encryptor.decrypt({
					value: settings.encryptedPassword,
					iv: settings.passwordIv,
				}),
			};
		} catch {
			log.warn("Stored backup password cannot be decrypted and needs to be reset");
			return { state: "invalid" };
		}
	}

	/**
	 * Get or generate a development backup password
	 * Uses in-memory cache to reduce file system contention
	 * Deduplicates concurrent generation attempts by sharing the same Promise
	 */
	private async getOrGenerateDevBackupPassword(): Promise<string> {
		// Return cached value if available
		if (this.devPasswordCache) {
			return this.devPasswordCache;
		}

		// If already generating, await the same promise
		if (this.devPasswordPromise) {
			return this.devPasswordPromise;
		}

		// Start generation
		this.devPasswordPromise = this._generateDevBackupPassword();
		try {
			this.devPasswordCache = await this.devPasswordPromise;
			return this.devPasswordCache;
		} finally {
			this.devPasswordPromise = null;
		}
	}

	/**
	 * Generate a development backup password and persist to secrets.json
	 * Generates a cryptographically strong random password and persists it to secrets.json
	 * Uses async file operations to avoid blocking the event loop
	 */
	private async _generateDevBackupPassword(): Promise<string> {
		try {
			// Try to read existing secrets file
			const secretsContent = await fs.readFile(this.secretsPath, "utf-8");
			const secrets = JSON.parse(secretsContent);

			// If backup password already exists, return it
			if (secrets.backupPassword && typeof secrets.backupPassword === "string") {
				return secrets.backupPassword;
			}

			// Generate new password and merge with existing secrets
			const newPassword = crypto.randomBytes(32).toString("base64");

			// Guard against race condition: Check again before writing in case another process wrote a password
			let recheckContent: string | null = null;
			try {
				recheckContent = await fs.readFile(this.secretsPath, "utf-8");
				const recheckSecrets = JSON.parse(recheckContent);
				if (recheckSecrets.backupPassword && typeof recheckSecrets.backupPassword === "string") {
					return recheckSecrets.backupPassword;
				}
			} catch (error) {
				// Only proceed if file is missing or invalid JSON; re-throw other errors
				if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
					// File disappeared, proceed with write
				} else if (error instanceof SyntaxError && recheckContent) {
					// Invalid JSON - try to salvage backupPassword before overwriting
					log.warn(
						{ file: "secrets.json" },
						"secrets.json has invalid JSON, attempting to salvage backupPassword",
					);
					// Use the already-read recheckContent instead of re-reading the file
					const backupPasswordMatch = recheckContent.match(/"backupPassword"\s*:\s*"([^"]+)"/);
					if (backupPasswordMatch?.[1]) {
						log.warn(
							{ file: "secrets.json" },
							"Found existing backupPassword in invalid JSON, preserving it",
						);
						return backupPasswordMatch[1];
					}
					log.warn(
						{ file: "secrets.json" },
						"Could not salvage backupPassword, existing backups may become inaccessible",
					);
					// Proceed with write
				} else {
					// Unexpected error (e.g., EACCES permission denied), re-throw
					throw error;
				}
			}

			const updatedSecrets = { ...secrets, backupPassword: newPassword };

			// Write atomically with restrictive permissions
			const tempPath = `${this.secretsPath}.tmp`;
			await fs.writeFile(tempPath, JSON.stringify(updatedSecrets, null, 2), {
				encoding: "utf-8",
				mode: 0o600,
			});
			await fs.rename(tempPath, this.secretsPath);
			await fs.chmod(this.secretsPath, 0o600);

			return newPassword;
		} catch (error) {
			// If secrets file doesn't exist, create it with just the backup password
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
				const newPassword = crypto.randomBytes(32).toString("base64");
				const secrets = { backupPassword: newPassword };

				try {
					// Ensure directory exists
					const dir = path.dirname(this.secretsPath);
					await fs.mkdir(dir, { recursive: true });

					// Write with restrictive permissions and 'wx' flag to fail if file exists (race guard)
					await fs.writeFile(this.secretsPath, JSON.stringify(secrets, null, 2), {
						encoding: "utf-8",
						mode: 0o600,
						flag: "wx",
					});
					await fs.chmod(this.secretsPath, 0o600);

					return newPassword;
				} catch (writeError) {
					// If write failed because file now exists (race condition), read and return existing password
					if (
						writeError &&
						typeof writeError === "object" &&
						"code" in writeError &&
						writeError.code === "EEXIST"
					) {
						try {
							const existingContent = await fs.readFile(this.secretsPath, "utf-8");
							const existingSecrets = JSON.parse(existingContent);
							if (
								existingSecrets.backupPassword &&
								typeof existingSecrets.backupPassword === "string"
							) {
								return existingSecrets.backupPassword;
							}
						} catch (readError) {
							// Only fall through to original error if read failed due to expected reasons
							// Re-throw if it's an unexpected error (e.g., permission denied)
							if (
								readError &&
								typeof readError === "object" &&
								"code" in readError &&
								readError.code === "ENOENT"
							) {
								// File was deleted between EEXIST and read, fall through to original error
							} else if (readError instanceof SyntaxError) {
								// File exists but has invalid JSON, fall through to original error
							} else {
								// Unexpected error (e.g., EACCES), re-throw
								throw readError;
							}
						}
					}
					throw new Error(`Failed to create secrets file: ${writeError}`);
				}
			}

			throw new Error(`Failed to read/write secrets file: ${error}`);
		}
	}

	/**
	 * Create a backup and save it to filesystem (encrypted)
	 *
	 * @param appVersion - Application version string
	 * @param type - Backup type (manual, scheduled, update)
	 * @param options.includeTrashBackups - Include recent TRaSH ARR config snapshots (can be large).
	 *   Snapshots required by nonterminal rollback/undeploy coordination are always included.
	 * @param options.excludeOperationalHistory - Skip hunt history and terminal TRaSH history.
	 *   Nonterminal rollback/undeploy coordination is always preserved. Defaults to true for
	 *   non-manual backups (scheduled + update), false for manual.
	 * @param options.historyRetentionLimit - When operational history IS included, cap each
	 *   table to last N rows (default 1000).
	 */
	async createBackup(
		appVersion: string,
		type: BackupType = "manual",
		options: CreateBackupOptions = {},
	): Promise<BackupFileInfo> {
		return withCleanupMaintenanceGuard(() => this.createBackupExclusive(appVersion, type, options));
	}

	private async createBackupExclusive(
		appVersion: string,
		type: BackupType,
		options: CreateBackupOptions,
	): Promise<BackupFileInfo> {
		if (!this.secretsSynchronized) {
			throw new Error(
				"Backups are unavailable because active environment secrets could not be synchronized to the secrets file",
			);
		}

		// 1. Ensure backups directory exists
		await ensureBackupsDirectory(this.backupsDir);

		const due = type === "scheduled" ? options.scheduledFor : undefined;
		const typeDir = path.join(this.backupsDir, type);
		if (due) await fs.mkdir(typeDir, { recursive: true });
		const scheduledSecrets = due ? await readSecrets(this.secretsPath) : undefined;
		const attempt =
			due && scheduledSecrets
				? await inspectOccurrence(typeDir, due, scheduledSecrets.encryptionKey)
				: undefined;
		if (attempt?.published) {
			const { info, identity } = attempt.published;
			this.scheduledFiles.set(info, identity);
			return info;
		}

		// 2. Export all database data. Non-manual backups (scheduled + update) skip
		// disposable operational history by default, while exportDatabase always
		// retains nonterminal rollback/undeploy coordination and its snapshots.
		// Manual backups preserve full history unless the caller explicitly opts in.
		const excludeOperationalHistory = options.excludeOperationalHistory ?? type !== "manual";

		const data = await exportDatabase(this.prisma, {
			includeTrashBackups: options.includeTrashBackups,
			excludeOperationalHistory,
			historyRetentionLimit: options.historyRetentionLimit,
		});

		// Operator visibility: distinguish discarded audit rows from coordination
		// state that remains resumable after restore.
		if (excludeOperationalHistory) {
			log.info(
				{
					backupType: type,
					skippedTables: ["huntLog", "huntSearchHistory"],
					preservedTables: [
						"trashSyncHistory",
						"templateDeploymentHistory",
						"trashBackup",
						"libraryCleanupApproval",
						"libraryCleanupMediaServerScan",
					],
				},
				"Backup excluded disposable operational history while preserving nonterminal safety coordination evidence",
			);
		}

		// 3. Use the same installation secrets for the receipt and export.
		const secrets = scheduledSecrets ?? (await readSecrets(this.secretsPath));

		// 4. Estimate backup size by sampling rows per table and multiplying by row count.
		// The previous estimator used a flat 1KB-per-record assumption, which silently
		// underestimated tables with JSON blobs (huntLog, trashSyncHistory, etc.) by 10–100×
		// and never fired even when actual peak heap was near the container limit.
		const estimatedBytes = estimateBackupBytes(data);
		const estimatedSizeMB = estimatedBytes / (1024 * 1024);

		if (estimatedSizeMB > RECOMMENDED_MAX_BACKUP_SIZE_MB) {
			const message = `Backup size estimate (${estimatedSizeMB.toFixed(2)} MB) exceeds recommended limit (${RECOMMENDED_MAX_BACKUP_SIZE_MB} MB). This may cause memory issues or timeouts. Consider implementing backup streaming or pruning old data.`;
			log.error(
				{ estimatedSizeMB, limitMB: RECOMMENDED_MAX_BACKUP_SIZE_MB },
				"Backup size estimate exceeds recommended limit",
			);
			throw new Error(message);
		}
		if (estimatedSizeMB > WARNING_BACKUP_SIZE_MB) {
			log.warn(
				{ estimatedSizeMB, warningThresholdMB: WARNING_BACKUP_SIZE_MB },
				"Backup size estimate is large, consider monitoring memory usage",
			);
		}

		// 5+6+7. Build the backup object, JSON-stringify, encrypt, and let the whole
		// `backup` go out of scope as soon as possible. Block-scoping `backup` lets V8
		// reclaim the row data + JSON string before we allocate the base64 cipherText
		// — roughly halves peak heap during encryption. Capture `timestamp` first so
		// it survives the scope exit for filename generation downstream.
		const password = await this.getBackupPassword();
		const timestamp = new Date().toISOString();
		let encryptedEnvelope: Awaited<ReturnType<typeof encryptBackupData>>;
		{
			const backup: BackupData = {
				version: backupVersionFor(data),
				appVersion,
				timestamp,
				data,
				secrets,
			};
			const backupJson = JSON.stringify(backup);
			// The estimate can miss an unsampled row or multi-byte UTF-8.
			if (Buffer.byteLength(backupJson, "utf8") > MAX_RESTORE_PAYLOAD_BYTES)
				throw new Error("Backup exceeds the Restore size limit");
			encryptedEnvelope = await encryptBackupData(backupJson, password);
			// Both `backup` and `backupJson` go out of scope here, eligible for GC
			// before the envelope JSON allocation below.
		}

		// 8. Convert encrypted envelope to JSON (compact — pretty-printing would
		// add ~33% to peak heap during stringification).
		const envelopeJson = JSON.stringify(encryptedEnvelope);

		// 9. Generate filename from the captured timestamp.
		const filenameStem = `arr-dashboard-backup-${timestamp.replace(/[:.]/g, "-")}`;
		const filename = due
			? scheduledFilename(filenameStem, due, envelopeJson, secrets.encryptionKey)
			: `${filenameStem}.json`;

		// 10. Determine backup path (organized by type)
		if (!due) await fs.mkdir(typeDir, { recursive: true });
		let backupPath = path.join(typeDir, filename);

		// 11. Save encrypted backup to file with restrictive permissions (owner read/write only)
		// Use 'wx' flag to fail if file already exists (prevents accidental overwrite)
		// Retry with random suffix on timestamp collision to improve resilience
		await attempt?.verify();
		let collision = 0;
		let finalPath = backupPath;
		while (collision < 5) {
			try {
				if (due) {
					// A restrictive umask may clear owner access. Set permissions
					// on the exclusive handle before any bytes can be published.
					const handle = await fs.open(finalPath, "wx", 0o600);
					try {
						await handle.chmod(0o600);
						await fs.writeFile(handle, envelopeJson, "utf8");
						await handle.sync();
					} finally {
						await handle.close();
					}
				} else {
					await fs.writeFile(finalPath, envelopeJson, {
						encoding: "utf-8",
						mode: 0o600,
						flag: "wx",
					});
				}
				break; // Success
			} catch (error) {
				// If file exists and we have retries left, add random suffix and retry
				if (
					error &&
					typeof error === "object" &&
					"code" in error &&
					!due &&
					error.code === "EEXIST" &&
					collision < 4
				) {
					const suffix = crypto.randomBytes(4).toString("hex");
					finalPath = path.join(typeDir, `${filenameStem}-${suffix}.json`);
					collision++;
				} else {
					// Re-throw on other errors or if retries exhausted
					throw error;
				}
			}
		}
		backupPath = finalPath; // Update backupPath for subsequent operations

		// Fallback: explicitly set permissions to ensure they're enforced
		// This handles cases where the file system doesn't support mode during creation
		if (!due) await fs.chmod(backupPath, 0o600);

		// 12. Get file stats
		const stats = await fs.stat(backupPath);
		const identity = due ? await scheduledFile(backupPath) : undefined;
		if (identity && !(await readCompleteArchive(backupPath, identity, "publish"))) {
			throw new Error("Scheduled backup is incomplete");
		}

		// 13. Create backup info (excluding internal path from public response)
		const backupInfo: BackupFileInfo = {
			id: generateBackupId(backupPath),
			filename: path.basename(backupPath),
			type,
			timestamp,
			size: stats.size,
		};

		if (identity) this.scheduledFiles.set(backupInfo, identity);
		return backupInfo;
	}

	/** Never acknowledge a publication that disappeared during cleanup. */
	async verifyScheduledPublication(backup: BackupFileInfo) {
		const before = this.scheduledFiles.get(backup);
		const file = path.join(this.backupsDir, "scheduled", backup.filename);
		if (!before || !sameArchive(before, await scheduledFile(file))) throw new BackupScanError();
	}

	/**
	 * List all backups from filesystem
	 * Returns public BackupFileInfo without internal path
	 */
	async listBackups(purpose: "read" | "retention" = "read"): Promise<BackupFileInfo[]> {
		const internalBackups = await this.listBackupsInternal(purpose);

		return internalBackups.map(({ path, identity, ...publicInfo }) => {
			if (identity) this.scheduledFiles.set(publicInfo, identity);
			return publicInfo;
		});
	}

	/**
	 * List all backups with internal path information (server-side only)
	 */
	private async listBackupsInternal(
		purpose: "read" | "retention" | "delete",
		verifyPruneMembership = false,
		download?: { id: string; bytes?: Buffer },
	): Promise<ScannedBackup[]> {
		const backups: ScannedBackup[] = [];
		const types: BackupType[] = ["manual", "scheduled", "update"];
		const directories = new Map<string, BigIntStats>();
		const scheduledFiles = new Map<string, BigIntStats>();
		const absentDirectories: string[] = [];
		let scheduledDirectory: { path: string; names: Set<string> } | undefined;

		try {
			await ensureBackupsDirectory(this.backupsDir);
			const rootStats = await fs.stat(this.backupsDir, { bigint: true });
			directories.set(this.backupsDir, rootStats);
			for (const type of types) {
				const typeDir = path.join(this.backupsDir, type);
				const entry = await fs.lstat(typeDir, { bigint: true }).catch(absentIfMissing);
				if (!entry) {
					// An optional type may never have been written.
					if (verifyPruneMembership) absentDirectories.push(typeDir);
					continue;
				}
				// Match the writer's directory resolution. A dangling alias is not an absent type.
				const before = entry.isSymbolicLink() ? await fs.stat(typeDir, { bigint: true }) : entry;
				if (!before.isDirectory()) throw new BackupScanError();
				if (purpose !== "read") {
					// Two names for one directory cannot establish scheduled-only ownership.
					for (const other of directories.values()) {
						if (other.dev === before.dev && other.ino === before.ino) throw new BackupScanError();
					}
				}
				directories.set(typeDir, before);

				const files = await fs.readdir(typeDir);
				if (verifyPruneMembership && type === "scheduled") {
					const names = new Set(files);
					if (names.size !== files.length) throw new BackupScanError();
					scheduledDirectory = { path: typeDir, names };
				}

				for (const filename of files) {
					if (!filename.endsWith(".json")) continue;

					const backupPath = path.join(typeDir, filename);
					const identity =
						purpose === "retention" && type === "scheduled"
							? await scheduledFile(backupPath)
							: undefined;
					// Only regular archives qualify. Keep number-valued mtime rounding for
					// legacy names, where fractional milliseconds can change retention order.
					const stats = await fs.lstat(backupPath).catch(absentIfMissing);
					if (!stats?.isFile()) {
						if (purpose === "read") continue;
						throw new BackupScanError();
					}

					// Recheck even an excluded fragment before pruning. It may
					// become complete without changing its parent directory.
					if (identity) scheduledFiles.set(backupPath, identity);
					const id = generateBackupId(backupPath);
					if (download && download.id !== id) continue;
					try {
						const before = identity ?? (await fs.lstat(backupPath, { bigint: true }));
						const complete = await readCompleteArchive(
							backupPath,
							before,
							download ? "download" : "inspect",
						);
						if (!complete) continue;
						if (download && complete.bytes) {
							if (download.bytes) throw new BackupScanError();
							download.bytes = complete.bytes;
						}
					} catch (error) {
						if (purpose !== "read") throw error;
						if (!(error instanceof ArchiveChangedError)) absentIfMissing(error);
						continue;
					}

					// Parse timestamp from filename instead of decrypting the file
					const timestamp = parseTimestampFromFilename(filename, stats.mtime);

					backups.push({
						id,
						filename,
						type,
						timestamp,
						size: stats.size,
						path: backupPath,
						identity,
					});
				}
			}

			// Validate even a parent whose last entry disappeared. For mutation,
			// also refuse a directory changed after an earlier entry was inspected.
			for (const [directory, before] of directories) {
				await verifyBackupDirectory(directory, before, purpose !== "read");
			}

			// Confirm names before checking metadata that controls fallback rank.
			if (scheduledDirectory) {
				const files = await fs.readdir(scheduledDirectory.path);
				const actual = new Set(files);
				if (actual.size !== files.length || actual.size !== scheduledDirectory.names.size) {
					throw new BackupScanError();
				}
				for (const name of actual) {
					if (!scheduledDirectory.names.has(name)) throw new BackupScanError();
				}
			}

			backups.sort(newestFirst);
			// A fallback timestamp can change the cutoff without touching the parent.
			for (const [file, identity] of scheduledFiles) {
				if (!sameArchive(identity, await scheduledFile(file))) throw new BackupScanError();
			}
			// Recheck every directory that established scheduled-only ownership.
			if (scheduledDirectory) {
				const checks = await Promise.allSettled([
					...[...directories]
						.filter(([directory]) => directory !== this.backupsDir)
						.map(([directory, before]) => verifyBackupDirectory(directory, before, true)),
					...absentDirectories.map((directory) =>
						verifyBackupDirectory(directory, undefined, true),
					),
				]);
				if (checks.some((check) => check.status === "rejected")) throw new BackupScanError();
				// Check the root after the type checks have settled.
				await verifyBackupDirectory(this.backupsDir, rootStats, true);
			}
		} catch {
			// Filesystem errors can include private absolute paths.
			throw new BackupScanError();
		}

		return backups;
	}

	/**
	 * Get a specific backup by ID (public info without path)
	 */
	async getBackupById(id: string): Promise<BackupFileInfo | null> {
		const backups = await this.listBackups();
		return backups.find((b) => b.id === id) || null;
	}

	/**
	 * Get a specific backup by ID with internal path (server-side only)
	 */
	async getBackupByIdInternal(id: string): Promise<BackupFileInfoInternal | null> {
		const backups = await this.listBackupsInternal("read");
		return backups.find((b) => b.id === id) || null;
	}

	/** Send the exact bytes checked during discovery. Never reopen the path. */
	async getBackupDownload(id: string) {
		const download: { id: string; bytes?: Buffer } = { id };
		const backups = await this.listBackupsInternal("read", false, download);
		const backup = backups.find((entry) => entry.id === id);
		return backup && download.bytes ? { filename: backup.filename, bytes: download.bytes } : null;
	}

	/**
	 * Delete a backup by ID
	 */
	deleteBackup(id: string, retention?: ScheduledDeletion): Promise<void> {
		const deletion = BackupService.deletionTail.then(() => this.deleteBackupNow(id, retention));
		// Release the next caller on either outcome. The original caller still receives the error.
		BackupService.deletionTail = deletion.catch(() => undefined);
		return deletion;
	}

	private async deleteBackupNow(id: string, retention?: ScheduledDeletion): Promise<void> {
		const backups = await this.listBackupsInternal(retention ? "retention" : "delete", !!retention);
		const [backup, duplicate] = backups.filter((entry) => entry.id === id);
		if (duplicate) throw new BackupScanError();
		if (!backup) {
			throw new Error(`Backup with ID ${id} not found`);
		}

		// A complete scan may now place the selected ID among the newest N.
		// Authorize only that original target using the scan that supplies its path.
		if (retention !== undefined) {
			const { toDelete } = scheduledRetentionPlan(backups, retention.retentionCount);
			if (!toDelete.includes(backup)) {
				throw new Error("Backup is no longer eligible for scheduled deletion");
			}
			const original = this.scheduledFiles.get(retention.selected);
			if (
				retention.selected.id !== id ||
				!original ||
				!backup.identity ||
				!sameArchive(original, backup.identity)
			) {
				throw new BackupScanError();
			}
		}

		await fs.unlink(backup.path);
	}

	/**
	 * Check if a backup password is configured (either in database or env var)
	 * Returns the source of the password configuration for UI display
	 */
	async getPasswordStatus(): Promise<BackupPasswordStatus> {
		const storedPassword = await this.getStoredBackupPassword();
		if (storedPassword.state === "valid") {
			return { configured: true, source: "database" };
		}

		// Check environment variable
		if (process.env.BACKUP_PASSWORD) {
			return { configured: true, source: "environment" };
		}

		if (storedPassword.state === "invalid") {
			return {
				configured: false,
				source: "database",
				reason: "invalid_database_password",
			};
		}

		return { configured: false, source: "none" };
	}

	/**
	 * Set the backup password in the database (encrypted)
	 * This takes precedence over the BACKUP_PASSWORD environment variable
	 */
	async setPassword(password: string): Promise<void> {
		if (!this.encryptor) {
			throw new Error("Encryptor not available - cannot store encrypted password");
		}

		if (!password || password.length < 8) {
			throw new Error("Password must be at least 8 characters");
		}

		// Encrypt the password
		const { value, iv } = this.encryptor.encrypt(password);

		// Upsert into backup settings
		await this.prisma.backupSettings.upsert({
			where: { id: 1 },
			create: {
				id: 1,
				encryptedPassword: value,
				passwordIv: iv,
			},
			update: {
				encryptedPassword: value,
				passwordIv: iv,
			},
		});
	}

	/**
	 * Remove the backup password from the database
	 * The system will fall back to BACKUP_PASSWORD env var if set
	 */
	async removePassword(): Promise<void> {
		await this.prisma.backupSettings.updateMany({
			where: { id: 1 },
			data: {
				encryptedPassword: null,
				passwordIv: null,
			},
		});
	}

	/** Read-only preparation. This does not acquire authority to replace a database. */
	async prepareBackupRestore(
		envelopeJson: string,
		passwordOverride: string | undefined,
		destination: RestoreDestinationContext,
	): Promise<PreparedRestoreData> {
		if (!this.secretsSynchronized || destination.stableForRestart !== true)
			throw new RestorePreparationError("destination-unavailable");
		let envelope: unknown;
		try {
			if (
				typeof envelopeJson !== "string" ||
				Buffer.byteLength(envelopeJson, "utf8") > MAX_STORED_RESTORE_ENVELOPE_BYTES
			)
				throw new Error();
			envelope = JSON.parse(envelopeJson);
		} catch {
			throw new RestorePreparationError("invalid-envelope");
		}
		// The parsed envelope now owns the ciphertext. Do not retain the entire
		// encrypted-file text while decrypting and parsing its plaintext.
		envelopeJson = "";
		const password = await this.getRestorePassword(passwordOverride);
		const preparation = prepareRestoreData({ envelope, password, destination });
		envelope = undefined;
		const prepared = await preparation;
		// Legacy inspection can represent missing safety coverage; public Restore cannot
		// reserve maintenance or publish by treating omitted held state as an empty set.
		if (prepared.safetyCoverage !== "complete" || prepared.publicationBlockers.length !== 0)
			throw new RestorePreparationError("invalid-backup");
		return prepared;
	}

	/** Resolve/read the actual stored file, never a prior list entry or supplied path. */
	async prepareBackupRestoreFromFile(
		id: string,
		passwordOverride: string | undefined,
		destination: RestoreDestinationContext,
	): Promise<PreparedRestoreData> {
		if (!this.secretsSynchronized || destination.stableForRestart !== true)
			throw new RestorePreparationError("destination-unavailable");
		let envelope = await readStoredRestoreEnvelope(
			["manual", "scheduled", "update"].map((type) => path.join(this.backupsDir, type)),
			id,
		);
		const preparation = this.prepareBackupRestore(envelope, passwordOverride, destination);
		envelope = "";
		return preparation;
	}

	private async getRestorePassword(override: string | undefined): Promise<string> {
		if (override !== undefined) {
			if (
				typeof override !== "string" ||
				override.length === 0 ||
				override.length > MAX_RESTORE_PASSWORD_LENGTH
			)
				throw new RestorePreparationError("authentication-failed");
			return override;
		}
		const stored = await this.getStoredBackupPassword();
		if (stored.state === "valid") return stored.password;
		if (process.env.BACKUP_PASSWORD) return process.env.BACKUP_PASSWORD;
		if (stored.state === "invalid") throw new BackupPasswordConfigurationError();
		// Never call the creation path's development password generator here.
		throw new RestorePreparationError("authentication-failed");
	}
}
