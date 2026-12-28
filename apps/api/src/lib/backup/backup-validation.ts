/**
 * Backup Validation
 *
 * Pure validation functions for backup data structures.
 * No side effects — only type checking and structural validation.
 */

import type { BackupData } from "@arr/shared";
import {
	LABEL_SYNC_MUTATION_TERMINAL_STATUSES,
	type LabelSyncMutationAttemptRecord,
	parseLabelSyncMutationAttempt,
} from "../label-sync/jellyfin-mutation-state.js";
import type { EncryptedBackupEnvelope } from "./backup-crypto.js";
import {
	NOTIFICATION_OUTBOX_PAYLOAD_FIELDS,
	validatePortableNotificationOutbox,
} from "./backup-notification-outbox.js";
import {
	PORTABLE_SAFETY_PAYLOAD_FIELDS,
	validatePortableSafetyState,
} from "./backup-portability.js";
import { GRAB_SAFETY_PAYLOAD_FIELDS, validatePortableGrabSafety } from "./backup-search-grab.js";

export const NOTIFICATION_OUTBOX_BACKUP_VERSION = "1.6";
export const BACKUP_VERSION = "1.7";

function requiresNativeLabelReader(row: unknown): boolean {
	if (!row || typeof row !== "object" || !("provider" in row)) return false;
	return row.provider === "sonarr" || row.provider === "radarr" || row.provider === "plex";
}

/** A completed attempt still needs a reader that understands its provider.
 * Keep older readers usable for installations without these records. */
export function backupVersionFor(data: Pick<BackupData["data"], "labelSyncMutationAttempts">) {
	return data.labelSyncMutationAttempts?.some(requiresNativeLabelReader)
		? BACKUP_VERSION
		: NOTIFICATION_OUTBOX_BACKUP_VERSION;
}

export const GRAB_SAFETY_BACKUP_VERSION = "1.5";
export const HELD_EVIDENCE_BACKUP_VERSION = "1.4";
export const SAFETY_BACKUP_VERSION = "1.3";
export const CONFIG_BACKUP_VERSION = "1.2";
export const LEGACY_BACKUP_VERSION = "1.0";
export const PRE_CONFIG_BACKUP_VERSION = "1.1";

const SUPPORTED_BACKUP_VERSIONS = new Set([
	LEGACY_BACKUP_VERSION,
	PRE_CONFIG_BACKUP_VERSION,
	CONFIG_BACKUP_VERSION,
	SAFETY_BACKUP_VERSION,
	HELD_EVIDENCE_BACKUP_VERSION,
	GRAB_SAFETY_BACKUP_VERSION,
	NOTIFICATION_OUTBOX_BACKUP_VERSION,
	BACKUP_VERSION,
]);

/** Completeness is an explicit historical contract, not just the current writer. */
export function hasCompleteSafetyCoverage(version: string): boolean {
	return (
		version === SAFETY_BACKUP_VERSION ||
		version === HELD_EVIDENCE_BACKUP_VERSION ||
		hasCompleteGrabCoverage(version)
	);
}

export function hasCompleteGrabCoverage(version: string): boolean {
	return version === GRAB_SAFETY_BACKUP_VERSION || hasCompleteNotificationOutboxCoverage(version);
}

export function hasCompleteNotificationOutboxCoverage(version: string): boolean {
	return version === NOTIFICATION_OUTBOX_BACKUP_VERSION || version === BACKUP_VERSION;
}

/** Durable configuration collections added to the v1.2 backup contract. */
export const DURABLE_CONFIG_PAYLOAD_FIELDS = [
	"backupSettings",
	"vapidKeys",
	"notificationChannel",
	"notificationSubscription",
	"notificationRule",
	"notificationAggregationConfig",
	"autoTagRule",
	"labelSyncRule",
	"queueCleanerConfig",
	"libraryCleanupConfig",
	"libraryCleanupRule",
	"librarySyncSettings",
	"namingConfig",
	"userCustomFormat",
	"namingDeployHistory",
	"libraryCleanupApproval",
	"libraryCleanupMediaServerScan",
] as const;

/** Every optional array emitted by exportDatabase and required by v1.2. */
export const COMPLETE_V1_2_PAYLOAD_FIELDS = [
	"oidcProviders",
	"systemSettings",
	"trashTemplates",
	"trashSettings",
	"trashSyncSchedules",
	"templateQualityProfileMappings",
	"instanceQualityProfileOverrides",
	"standaloneCFDeployments",
	"qualitySizeMappings",
	"trashSyncHistory",
	"templateDeploymentHistory",
	"trashBackups",
	"huntConfigs",
	"huntLogs",
	"huntSearchHistory",
	...DURABLE_CONFIG_PAYLOAD_FIELDS,
] as const;

/** Validate the additive mutation ledger without exposing any row contents. */
export function validateLabelSyncMutationAttempts(
	value: unknown,
	users: unknown,
	rules: unknown,
	instances: unknown,
): LabelSyncMutationAttemptRecord[] {
	if (!Array.isArray(value)) throw new Error("Invalid label sync mutation attempt backup records");
	const userIds = new Set(
		Array.isArray(users)
			? users
					.filter(isRecord)
					.map((row) => row.id)
					.filter((id): id is string => typeof id === "string" && id.length > 0)
			: [],
	);
	const rulesById = new Map<string, CoordinationRecord>();
	if (Array.isArray(rules)) {
		for (const row of rules) {
			if (
				!isRecord(row) ||
				typeof row.id !== "string" ||
				row.id.length === 0 ||
				rulesById.has(row.id)
			) {
				throw new Error("Invalid label sync mutation attempt backup references");
			}
			rulesById.set(row.id, row);
		}
	}
	const instancesById = new Map<string, CoordinationRecord>();
	if (Array.isArray(instances)) {
		for (const row of instances) {
			if (
				!isRecord(row) ||
				typeof row.id !== "string" ||
				row.id.length === 0 ||
				instancesById.has(row.id)
			) {
				throw new Error("Invalid label sync mutation attempt backup references");
			}
			instancesById.set(row.id, row);
		}
	}
	const activeKeys = new Set<string>();
	const attemptIds = new Set<string>();
	return value.map((row) => {
		let parsed: LabelSyncMutationAttemptRecord;
		try {
			parsed = parseLabelSyncMutationAttempt(row);
		} catch {
			throw new Error("Invalid label sync mutation attempt backup record");
		}
		if (attemptIds.has(parsed.id)) {
			throw new Error("Invalid label sync mutation attempt backup records");
		}
		attemptIds.add(parsed.id);
		const rule = rulesById.get(parsed.ruleId);
		const instance = instancesById.get(parsed.destinationInstanceId);
		// Terminal native evidence describes a past action. Keep both original
		// same-owner FKs even if the rule or the service type has changed.
		// Only an active attempt could still grant authority against a target.
		const historical =
			requiresNativeLabelReader(parsed) &&
			LABEL_SYNC_MUTATION_TERMINAL_STATUSES.some((status) => status === parsed.status);
		if (
			!userIds.has(parsed.userId) ||
			!rule ||
			!instance ||
			rule.userId !== parsed.userId ||
			instance.userId !== parsed.userId ||
			(!historical &&
				(rule.destInstanceId !== parsed.destinationInstanceId ||
					rule.destService !== parsed.provider ||
					instance.service !== parsed.provider.toUpperCase()))
		) {
			throw new Error("Invalid label sync mutation attempt backup references");
		}
		if (parsed.activeOperationKey !== null) {
			if (activeKeys.has(parsed.activeOperationKey)) {
				throw new Error("Invalid label sync mutation attempt backup active operation keys");
			}
			activeKeys.add(parsed.activeOperationKey);
		}
		return parsed;
	});
}

/** Explicit payload-to-Prisma mapping for relational legacy coverage checks. */
export const LEGACY_RELATIONAL_CONFIG_DELEGATES = [
	["trashTemplates", "trashTemplate"],
	["trashSettings", "trashSettings"],
	["trashSyncSchedules", "trashSyncSchedule"],
	["templateQualityProfileMappings", "templateQualityProfileMapping"],
	["instanceQualityProfileOverrides", "instanceQualityProfileOverride"],
	["standaloneCFDeployments", "standaloneCFDeployment"],
	["qualitySizeMappings", "qualitySizeMapping"],
	["huntConfigs", "huntConfig"],
	["notificationChannel", "notificationChannel"],
	["notificationSubscription", "notificationSubscription"],
	["notificationRule", "notificationRule"],
	["notificationAggregationConfig", "notificationAggregationConfig"],
	["autoTagRule", "autoTagRule"],
	["labelSyncRule", "labelSyncRule"],
	["queueCleanerConfig", "queueCleanerConfig"],
	["libraryCleanupConfig", "libraryCleanupConfig"],
	["libraryCleanupRule", "libraryCleanupRule"],
	["libraryCleanupApproval", "libraryCleanupApproval"],
	["libraryCleanupMediaServerScan", "libraryCleanupMediaServerScan"],
	["namingConfig", "namingConfig"],
	["userCustomFormat", "userCustomFormat"],
] as const;

/** Relational durable configuration that legacy files cannot safely replace. */
export const LEGACY_RELATIONAL_CONFIG_FIELDS = LEGACY_RELATIONAL_CONFIG_DELEGATES.map(
	([payloadField]) => payloadField,
);

type CoordinationRecord = Record<string, unknown>;

type CoordinationState = {
	rollbackStatus?: unknown;
	undeployStatus?: unknown;
	status?: unknown;
	rolledBack?: unknown;
};

function isRecord(value: unknown): value is CoordinationRecord {
	return typeof value === "object" && value !== null;
}

function isNonterminalStatus(value: unknown): boolean {
	return typeof value === "string" && value !== "COMPLETED";
}

const NONTERMINAL_SYNC_STATUSES = new Set(["IN_PROGRESS", "RUNNING"]);
const NONTERMINAL_DEPLOYMENT_STATUSES = new Set(["PARTIAL_UNDEPLOY", "IN_PROGRESS"]);

export function isNonterminalRollback(record: CoordinationState): boolean {
	if (record.rolledBack === true || record.rollbackStatus === "COMPLETED") {
		return false;
	}

	return (
		isNonterminalStatus(record.rollbackStatus) ||
		(typeof record.status === "string" && NONTERMINAL_SYNC_STATUSES.has(record.status))
	);
}

export function isNonterminalUndeploy(record: CoordinationState): boolean {
	if (record.rolledBack === true || record.undeployStatus === "COMPLETED") {
		return false;
	}

	return (
		isNonterminalStatus(record.undeployStatus) ||
		(typeof record.status === "string" && NONTERMINAL_DEPLOYMENT_STATUSES.has(record.status))
	);
}

/**
 * Convert snapshotless v1.0 partial undeploy rows into honest audit-only state.
 * These legacy payloads predate v1.1's recovery-evidence contract and cannot
 * safely claim that undeploy or rollback remains resumable without a snapshot.
 */
export function normalizeBackupForRestore(backup: BackupData): BackupData {
	if (backup.version !== LEGACY_BACKUP_VERSION) {
		return backup;
	}

	const snapshots = Array.isArray(backup.data.trashBackups) ? backup.data.trashBackups : [];
	const snapshotIds = new Set<string>();
	for (const snapshot of snapshots) {
		if (isRecord(snapshot) && typeof snapshot.id === "string" && snapshot.id.length > 0) {
			snapshotIds.add(snapshot.id);
		}
	}
	const deploymentHistory = Array.isArray(backup.data.templateDeploymentHistory)
		? backup.data.templateDeploymentHistory
		: [];
	let changed = false;
	const normalizedDeploymentHistory = deploymentHistory.map((row) => {
		if (!isRecord(row)) {
			return row;
		}
		if (
			row.status !== "PARTIAL_UNDEPLOY" ||
			(typeof row.backupId === "string" && snapshotIds.has(row.backupId))
		) {
			return row;
		}

		changed = true;
		return {
			...row,
			status: "UNCERTAIN",
			undeployStatus: null,
			backupId: null,
			canRollback: false,
		};
	});

	if (!changed) {
		return backup;
	}

	return {
		...backup,
		data: {
			...backup.data,
			templateDeploymentHistory: normalizedDeploymentHistory,
		},
	};
}

function coordinationId(record: CoordinationRecord): string {
	return typeof record.id === "string" && record.id.length > 0 ? record.id : "<unknown>";
}

function recordsById(value: unknown, label: string): Map<string, CoordinationRecord> {
	const records = new Map<string, CoordinationRecord>();
	if (!Array.isArray(value)) {
		return records;
	}

	for (const record of value) {
		if (isRecord(record) && typeof record.id === "string" && record.id.length > 0) {
			if (records.has(record.id)) {
				throw new Error(
					`Invalid TRaSH recovery evidence: duplicate ${label} identity ${record.id}`,
				);
			}
			records.set(record.id, record);
		}
	}

	return records;
}

/**
 * Verify that rollback/undeploy work can still be resumed after restore.
 * This runs before secrets or database state are changed.
 */
export function validateCoordinationEvidence(data: Record<string, unknown>): void {
	const instancesById = recordsById(data.serviceInstances, "service instance");
	const templatesById = recordsById(data.trashTemplates, "template");
	const snapshots = Array.isArray(data.trashBackups) ? data.trashBackups : [];
	const snapshotsById = new Map<string, CoordinationRecord>();
	for (let index = 0; index < snapshots.length; index++) {
		const snapshot = snapshots[index];
		if (!isRecord(snapshot) || typeof snapshot.id !== "string" || snapshot.id.length === 0) {
			throw new Error(
				`Invalid TRaSH recovery snapshot at index ${index}: missing snapshot identity`,
			);
		}
		if (snapshotsById.has(snapshot.id)) {
			throw new Error(
				`Invalid TRaSH recovery evidence: duplicate backup snapshot identity ${snapshot.id}`,
			);
		}
		if (
			typeof snapshot.instanceId !== "string" ||
			snapshot.instanceId.length === 0 ||
			typeof snapshot.userId !== "string" ||
			snapshot.userId.length === 0
		) {
			throw new Error(
				`Invalid TRaSH recovery snapshot ${snapshot.id}: missing instance or owner identity`,
			);
		}

		const instance = instancesById.get(snapshot.instanceId);
		if (!instance) {
			throw new Error(
				`Invalid TRaSH recovery snapshot ${snapshot.id}: referenced service instance ${snapshot.instanceId} is missing`,
			);
		}
		if (instance.userId !== snapshot.userId) {
			throw new Error(
				`Invalid TRaSH recovery snapshot ${snapshot.id}: owner does not match service instance ${snapshot.instanceId}`,
			);
		}

		snapshotsById.set(snapshot.id, snapshot);
	}

	const requiredRows: Array<{ kind: "rollback" | "undeploy"; row: CoordinationRecord }> = [];
	if (Array.isArray(data.trashSyncHistory)) {
		for (const row of data.trashSyncHistory) {
			if (isRecord(row) && isNonterminalRollback(row)) {
				requiredRows.push({ kind: "rollback", row });
			}
		}
	}
	if (Array.isArray(data.templateDeploymentHistory)) {
		for (const row of data.templateDeploymentHistory) {
			if (isRecord(row) && isNonterminalUndeploy(row)) {
				requiredRows.push({ kind: "undeploy", row });
			}
		}
	}

	for (const { kind, row } of requiredRows) {
		const rowId = coordinationId(row);
		if (
			typeof row.instanceId !== "string" ||
			row.instanceId.length === 0 ||
			typeof row.userId !== "string" ||
			row.userId.length === 0
		) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: missing instance or owner identity`,
			);
		}

		const instance = instancesById.get(row.instanceId);
		if (!instance) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: referenced service instance ${row.instanceId} is missing`,
			);
		}
		if (instance.userId !== row.userId) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: owner does not match service instance ${row.instanceId}`,
			);
		}

		const requiresTemplate =
			kind === "undeploy" || (row.templateId !== null && row.templateId !== undefined);
		if (requiresTemplate) {
			if (typeof row.templateId !== "string" || row.templateId.length === 0) {
				throw new Error(
					`Invalid ${kind} coordination evidence for row ${rowId}: missing template reference`,
				);
			}

			const template = templatesById.get(row.templateId);
			if (!template) {
				throw new Error(
					`Invalid ${kind} coordination evidence for row ${rowId}: referenced template ${row.templateId} is missing`,
				);
			}
			if (template.userId !== row.userId) {
				throw new Error(
					`Invalid ${kind} coordination evidence for row ${rowId}: owner does not match template ${row.templateId}`,
				);
			}
		}

		if (typeof row.backupId !== "string" || row.backupId.length === 0) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: missing backup snapshot reference`,
			);
		}

		const snapshot = snapshotsById.get(row.backupId);
		if (!snapshot) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: referenced snapshot ${row.backupId} is missing`,
			);
		}
		if (
			snapshot.instanceId !== row.instanceId ||
			snapshot.userId !== row.userId ||
			typeof snapshot.backupData !== "string" ||
			snapshot.backupData.length === 0
		) {
			throw new Error(
				`Invalid ${kind} coordination evidence for row ${rowId}: referenced snapshot ${row.backupId} is incomplete or belongs to a different instance or owner`,
			);
		}
	}
}

/**
 * Validate that an object is a valid encrypted backup envelope
 * Performs strict type checking on all required fields to prevent misclassification
 */
export function isEncryptedBackupEnvelope(obj: unknown): obj is EncryptedBackupEnvelope {
	if (typeof obj !== "object" || obj === null) {
		return false;
	}

	const envelope = obj as Record<string, unknown>;

	// Validate all required fields with correct types
	return (
		typeof envelope.version === "string" &&
		typeof envelope.salt === "string" &&
		typeof envelope.iv === "string" &&
		typeof envelope.tag === "string" &&
		typeof envelope.cipherText === "string" &&
		typeof envelope.kdfParams === "object" &&
		envelope.kdfParams !== null &&
		typeof (envelope.kdfParams as Record<string, unknown>).algorithm === "string" &&
		typeof (envelope.kdfParams as Record<string, unknown>).hash === "string" &&
		typeof (envelope.kdfParams as Record<string, unknown>).iterations === "number" &&
		typeof (envelope.kdfParams as Record<string, unknown>).saltLength === "number"
	);
}

/**
 * Validate that an object is a valid plaintext backup (legacy format)
 * Performs strict type checking on all required fields to prevent misclassification
 */
export function isPlaintextBackup(obj: unknown): obj is BackupData {
	if (typeof obj !== "object" || obj === null) {
		return false;
	}

	const backup = obj as Record<string, unknown>;

	// Validate all required top-level fields with correct types
	return (
		typeof backup.version === "string" &&
		typeof backup.appVersion === "string" &&
		typeof backup.timestamp === "string" &&
		typeof backup.data === "object" &&
		backup.data !== null &&
		typeof backup.secrets === "object" &&
		backup.secrets !== null &&
		// Ensure this isn't an encrypted envelope (no cipherText field)
		!("cipherText" in backup)
	);
}

/**
 * Validate that records have the expected shape before inserting
 * Prevents runtime errors from corrupted or incompatible backup data
 */
export function validateRecords(
	records: unknown[],
	entityType: string,
	requiredFields: string[],
): void {
	for (let i = 0; i < records.length; i++) {
		const record = records[i];

		if (!record || typeof record !== "object") {
			throw new Error(`Invalid ${entityType} record at index ${i}: not an object`);
		}

		const recordObj = record as Record<string, unknown>;
		for (const field of requiredFields) {
			if (!(field in recordObj) || recordObj[field] === undefined) {
				throw new Error(
					`Invalid ${entityType} record at index ${i}: missing required field '${field}'`,
				);
			}

			// Basic type check: ensure field is a primitive (string, number, boolean) or Date
			// Complex objects likely indicate corrupted or incompatible backup data
			const value = recordObj[field];
			if (value !== null && typeof value === "object" && !(value instanceof Date)) {
				throw new Error(
					`Invalid ${entityType} record at index ${i}: field '${field}' has unexpected type (expected primitive, got object)`,
				);
			}
		}
	}
}

const SINGLETON_PAYLOAD_FIELDS = [
	"oidcProviders",
	"systemSettings",
	"backupSettings",
	"vapidKeys",
] as const;

/** Reject payloads whose singleton selection would otherwise depend on array order. */
export function validateSingletonCollections(
	data: BackupData["data"] | Record<string, unknown>,
): void {
	const record = data as Record<string, unknown>;
	for (const field of SINGLETON_PAYLOAD_FIELDS) {
		const rows = record[field];
		if (Array.isArray(rows) && rows.length > 1) {
			throw new Error(`Invalid backup format: ${field} must contain at most one record`);
		}
	}
}

/**
 * Validate backup structure
 */
export function validateBackup(backup: unknown): asserts backup is BackupData {
	if (typeof backup !== "object" || backup === null) {
		throw new Error("Invalid backup format: not an object");
	}

	const b = backup as Partial<BackupData>;

	if (!b.version || typeof b.version !== "string") {
		throw new Error("Invalid backup format: missing or invalid version");
	}

	if (!SUPPORTED_BACKUP_VERSIONS.has(b.version)) {
		throw new Error(
			`Unsupported backup version: ${b.version} (supported: ${[...SUPPORTED_BACKUP_VERSIONS].join(", ")})`,
		);
	}

	if (!b.data || typeof b.data !== "object") {
		throw new Error("Invalid backup format: missing or invalid data");
	}

	if (!b.secrets || typeof b.secrets !== "object") {
		throw new Error("Invalid backup format: missing or invalid secrets");
	}

	// Validate required data fields
	const requiredFields = [
		"users",
		"sessions",
		"serviceInstances",
		"serviceTags",
		"serviceInstanceTags",
		"oidcAccounts",
		"webAuthnCredentials",
	];

	const dataRecord = b.data as Record<string, unknown>;
	// Provider observation runs and staging rows are disposable operational state;
	// they intentionally have no backup payload or restore validation contract.
	for (const field of requiredFields) {
		if (!Array.isArray(dataRecord[field])) {
			throw new Error(`Invalid backup format: missing or invalid data.${field}`);
		}
	}

	// Optional fields for backward compatibility
	// These fields were added in later versions, so old backups may not have them
	const optionalArrayFields = [
		"oidcProviders",
		// System settings
		"systemSettings",
		// TRaSH Guides configuration
		"trashTemplates",
		"trashSettings",
		"trashSyncSchedules",
		"templateQualityProfileMappings",
		"instanceQualityProfileOverrides",
		"standaloneCFDeployments",
		// TRaSH Guides history/audit
		"trashSyncHistory",
		"templateDeploymentHistory",
		// TRaSH instance backups (optional, can be large)
		"trashBackups",
		// Hunting feature
		"huntConfigs",
		"huntLogs",
		"huntSearchHistory",
		// Durable configuration (required in v1.2, optional for legacy files)
		...DURABLE_CONFIG_PAYLOAD_FIELDS,
		...PORTABLE_SAFETY_PAYLOAD_FIELDS,
		...GRAB_SAFETY_PAYLOAD_FIELDS,
	];

	for (const field of optionalArrayFields) {
		if (dataRecord[field] !== undefined && !Array.isArray(dataRecord[field])) {
			throw new Error(`Invalid backup format: ${field} must be an array`);
		}
	}

	if (dataRecord.labelSyncMutationAttempts !== undefined) {
		const attempts = validateLabelSyncMutationAttempts(
			dataRecord.labelSyncMutationAttempts,
			dataRecord.users,
			dataRecord.labelSyncRule,
			dataRecord.serviceInstances,
		);
		for (const [index, attempt] of attempts.entries()) {
			if (requiresNativeLabelReader(attempt) && b.version !== BACKUP_VERSION)
				throw new Error("Native label attempts require backup format 1.7");
			if (
				hasCompleteGrabCoverage(b.version) || b.version === HELD_EVIDENCE_BACKUP_VERSION
					? (dataRecord.labelSyncMutationAttempts as CoordinationRecord[])[index]!
							.restoreEvidence === undefined
					: attempt.status === "restored-held" ||
						attempt.status === "reconciled" ||
						attempt.restoreEvidence != null
			) {
				throw new Error("Invalid label sync mutation attempt backup format evidence");
			}
		}
	}

	if (b.version === CONFIG_BACKUP_VERSION || hasCompleteSafetyCoverage(b.version)) {
		for (const field of COMPLETE_V1_2_PAYLOAD_FIELDS) {
			if (!Array.isArray(dataRecord[field])) {
				throw new Error(`Invalid backup format: ${field} is required for version ${b.version}`);
			}
		}
	}
	if (hasCompleteGrabCoverage(b.version)) {
		for (const field of GRAB_SAFETY_PAYLOAD_FIELDS)
			if (!Array.isArray(dataRecord[field]))
				throw new Error(`Invalid backup format: ${field} is required for version ${b.version}`);
	}
	if (hasCompleteNotificationOutboxCoverage(b.version)) {
		for (const field of NOTIFICATION_OUTBOX_PAYLOAD_FIELDS)
			if (!Array.isArray(dataRecord[field]))
				throw new Error(`Invalid backup format: ${field} is required for version ${b.version}`);
	}
	if (hasCompleteSafetyCoverage(b.version)) {
		for (const field of PORTABLE_SAFETY_PAYLOAD_FIELDS) {
			if (!Array.isArray(dataRecord[field])) {
				throw new Error(`Invalid backup format: ${field} is required for version ${b.version}`);
			}
		}
		validatePortableSafetyState(b.data);
	}

	validatePortableGrabSafety(b.data);
	validatePortableNotificationOutbox(b.data);
	validateSingletonCollections(dataRecord);

	if (
		hasCompleteSafetyCoverage(b.version) ||
		b.version === CONFIG_BACKUP_VERSION ||
		b.version === PRE_CONFIG_BACKUP_VERSION
	) {
		validateCoordinationEvidence(dataRecord);
	}

	// Validate required secret fields
	if (
		typeof b.secrets.encryptionKey !== "string" ||
		typeof b.secrets.sessionCookieSecret !== "string"
	) {
		throw new Error("Invalid backup format: missing or invalid secrets");
	}
}
