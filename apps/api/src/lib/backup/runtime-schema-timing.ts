import { performance } from "node:perf_hooks";
import pino, { type Logger } from "pino";

const failureOnlyPhases = [
	"schema-registry",
	"startup-record",
	"database-file",
	"storage-resolution",
	"database-open",
	"descriptor-identity",
	"database-configuration",
	"exclusive-transaction-begin",
	"enrollment-catalog-read",
	"cold-enrollment-check",
	"enrollment-intent-commit",
	"enrollment-object-checkpoint",
	"coordination-enrollment",
	"storage-binding-validation",
	"startup-journal-validation",
	"ownership-acquire",
	"ownership-exclusive",
	"pre-apply-ownership",
	"rollback",
	"database-close",
	"ownership-close",
] as const;

type SqliteStartupPhase =
	| (typeof failureOnlyPhases)[number]
	| "catalog-preflight"
	| "schema-plan"
	| "date-plan"
	| "oidc-migration"
	| "schema-apply"
	| "catalog-postflight"
	| "date-apply"
	| "foreign-key-check"
	| "commit"
	| "total";

let diagnosticLogger: Pick<Logger, "info"> | undefined;

const FILESYSTEM_CODES = new Set([
	"EACCES",
	"EPERM",
	"ENOENT",
	"ENOSPC",
	"EMFILE",
	"EIO",
	"EROFS",
	"ENOTDIR",
	"EISDIR",
]);
const SQLITE_CODES = new Set([
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"SQLITE_CANTOPEN",
	"SQLITE_PERM",
	"SQLITE_READONLY",
	"SQLITE_IOERR",
	"SQLITE_FULL",
	"SQLITE_CORRUPT",
	"SQLITE_NOTADB",
	"SQLITE_ERROR",
	"SQLITE_IOERR_FSTAT",
	"SQLITE_IOERR_LOCK",
	"SQLITE_IOERR_SHMOPEN",
	"SQLITE_CANTOPEN_FULLPATH",
	"SQLITE_READONLY_CANTLOCK",
	"SQLITE_BUSY_TIMEOUT",
]);
type SafeFailure = Readonly<{
	errorCategory:
		| "filesystem"
		| "database"
		| "schema"
		| "storage-identity"
		| "storage-ownership"
		| "unknown";
	code: string | null;
	refusal?: string;
	operatorHint?: string;
	storageBinding?: Readonly<{
		header: "valid" | "invalid";
		objects: readonly Readonly<{
			object: "database" | "directory" | "coordination" | "owner" | "operations";
			classification:
				| "match"
				| "device-mismatch"
				| "inode-mismatch"
				| "device-and-inode-mismatch"
				| "lineage-mismatch"
				| "handle-mismatch"
				| "lineage-and-handle-mismatch"
				| "missing"
				| "invalid"
				| "unknown";
		}>[];
	}>;
}>;

const COLD_REFUSALS = new Set([
	"runtime-journal",
	"migration-receipt-table",
	"data-format-receipt",
	"coordination-path",
]);

function safeStorageBinding(error: unknown): SafeFailure["storageBinding"] | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	try {
		const property = Object.getOwnPropertyDescriptor(error, "storageBinding");
		if (!property || !("value" in property)) return undefined;
		const value = property.value;
		if (typeof value !== "object" || value === null) return undefined;
		const header = Object.getOwnPropertyDescriptor(value, "header");
		const objectsDescriptor = Object.getOwnPropertyDescriptor(value, "objects");
		if (
			!header ||
			!("value" in header) ||
			(header.value !== "valid" && header.value !== "invalid") ||
			!objectsDescriptor ||
			!("value" in objectsDescriptor) ||
			!Array.isArray(objectsDescriptor.value) ||
			objectsDescriptor.value.length !== 5
		)
			return undefined;
		const allowedObjects = ["database", "directory", "coordination", "owner", "operations"];
		const allowedClassifications = [
			"match",
			"device-mismatch",
			"inode-mismatch",
			"device-and-inode-mismatch",
			"lineage-mismatch",
			"handle-mismatch",
			"lineage-and-handle-mismatch",
			"missing",
			"invalid",
			"unknown",
		];
		const objects: NonNullable<SafeFailure["storageBinding"]>["objects"][number][] = [];
		for (const [index, item] of objectsDescriptor.value.entries()) {
			if (typeof item !== "object" || item === null) return undefined;
			const object = Object.getOwnPropertyDescriptor(item, "object");
			const classification = Object.getOwnPropertyDescriptor(item, "classification");
			if (
				!object ||
				!("value" in object) ||
				object.value !== allowedObjects[index] ||
				!classification ||
				!("value" in classification) ||
				!allowedClassifications.includes(classification.value)
			)
				return undefined;
			objects.push({
				object: object.value as NonNullable<
					SafeFailure["storageBinding"]
				>["objects"][number]["object"],
				classification: classification.value as NonNullable<
					SafeFailure["storageBinding"]
				>["objects"][number]["classification"],
			});
		}
		return { header: header.value, objects };
	} catch {
		return undefined;
	}
}

function safeFailure(error: unknown, phase: SqliteStartupPhase): SafeFailure {
	let rawCode: unknown;
	let name: unknown;
	const storageBinding =
		phase === "storage-binding-validation" ? safeStorageBinding(error) : undefined;
	const withBinding = <T extends SafeFailure>(failure: T): SafeFailure =>
		storageBinding ? { ...failure, storageBinding } : failure;
	try {
		if (typeof error === "object" && error !== null) {
			const code = Object.getOwnPropertyDescriptor(error, "code");
			if (code && "value" in code) rawCode = code.value;
			const ownName = Object.getOwnPropertyDescriptor(error, "name");
			const refusal = Object.getOwnPropertyDescriptor(error, "refusal");
			if (
				phase === "cold-enrollment-check" &&
				ownName &&
				"value" in ownName &&
				ownName.value === "RuntimeSchemaStartupError" &&
				refusal &&
				"value" in refusal &&
				typeof refusal.value === "string" &&
				COLD_REFUSALS.has(refusal.value)
			)
				return withBinding({
					errorCategory: "schema",
					code: null,
					refusal: refusal.value,
					operatorHint:
						"SQLite could not verify initial enrollment. Preserve the database and coordination files together. See docs/SQLITE-STORAGE.md.",
				});
			if (ownName && "value" in ownName) name = ownName.value;
			else {
				const prototype = Object.getPrototypeOf(error);
				const inheritedName =
					prototype === null ? undefined : Object.getOwnPropertyDescriptor(prototype, "name");
				if (inheritedName && "value" in inheritedName) name = inheritedName.value;
			}
			if (phase === "schema-plan" && name === "RuntimeSchemaPlanError") {
				const category = Object.getOwnPropertyDescriptor(error, "category");
				if (
					category &&
					"value" in category &&
					(category.value === "incompatible-schema" ||
						category.value === "required-owner-migration" ||
						category.value === "constraint-migration-required")
				) {
					return withBinding({
						errorCategory: "schema",
						code: null,
						operatorHint:
							"The SQLite schema plan refused an incompatible change. Keep services stopped and check the release notes for a supported upgrade path.",
					});
				}
			}
		}
	} catch {
		return withBinding({ errorCategory: "unknown", code: null });
	}
	if (typeof rawCode === "string" && FILESYSTEM_CODES.has(rawCode))
		return withBinding({ errorCategory: "filesystem", code: rawCode });
	if (typeof rawCode === "string" && SQLITE_CODES.has(rawCode))
		return withBinding({ errorCategory: "database", code: rawCode });
	if (
		typeof name === "string" &&
		["RuntimeSchemaStartupError", "RuntimeSchemaRegistryError", "RuntimeSchemaPlanError"].includes(
			name,
		)
	)
		return withBinding({ errorCategory: "schema", code: null });
	if (
		typeof name === "string" &&
		["SqliteRestoreStorageUnavailableError", "SqliteRestoreRuntimeEnrollmentError"].includes(name)
	)
		return withBinding({
			errorCategory: "storage-identity",
			code: null,
			operatorHint:
				"SQLite could not verify storage identity. Preserve the database and coordination files together. See docs/SQLITE-STORAGE.md.",
		});
	if (name === "SqliteRestoreRuntimeOwnershipError")
		return withBinding({ errorCategory: "storage-ownership", code: null });
	return withBinding({ errorCategory: "unknown", code: null });
}

function report(
	phase: SqliteStartupPhase,
	outcome: "started" | "completed" | "failed",
	began?: number,
	failure?: SafeFailure,
) {
	// These checkpoints add failure detail without increasing normal startup output.
	if (outcome !== "failed" && failureOnlyPhases.some((earlyPhase) => earlyPhase === phase)) return;
	try {
		// Pre-launch stdout is a settings protocol. No app logger/file/worker
		// initialization is safe here; emit only bounded diagnostics on stderr.
		diagnosticLogger ??= pino(
			{ base: null, timestamp: false },
			pino.destination({ dest: 2, sync: true }),
		);
		diagnosticLogger.info({
			category: "sqlite-startup-phase",
			phase,
			outcome,
			elapsedMs:
				began === undefined ? 0 : Math.round(Math.max(0, performance.now() - began) * 1000) / 1000,
			...(failure ? failure : {}),
		});
	} catch {
		// Diagnostics never replace the original startup result or failure.
	}
}

/** Phase events describe diagnostics only. */
export function timeSqliteStartupPhase<T>(phase: SqliteStartupPhase, operation: () => T): T {
	// Native validation can still be running when the supervisor times out.
	if (phase === "schema-plan" || phase === "date-plan" || phase === "foreign-key-check")
		report(phase, "started");
	const began = performance.now();
	let outcome: "completed" | "failed" = "failed";
	let failure: SafeFailure | undefined;
	try {
		const result = operation();
		outcome = "completed";
		return result;
	} catch (error) {
		failure = safeFailure(error, phase);
		throw error;
	} finally {
		report(phase, outcome, began, failure);
	}
}

/** Await actual settlement, including native writer closure for the total. */
export async function timeSqliteStartupPhaseAsync<T>(
	phase: SqliteStartupPhase,
	operation: () => Promise<T>,
): Promise<T> {
	const began = performance.now();
	let outcome: "completed" | "failed" = "failed";
	let failure: SafeFailure | undefined;
	try {
		const result = await operation();
		outcome = "completed";
		return result;
	} catch (error) {
		failure = safeFailure(error, phase);
		throw error;
	} finally {
		report(phase, outcome, began, failure);
	}
}
