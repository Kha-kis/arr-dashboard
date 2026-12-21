import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	realpathSync,
	statfsSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { SqliteDateCompatibilityError } from "../sqlite-datetime.js";
import {
	acquireSqliteRestoreRuntimeOwnership,
	type SqliteRestoreRuntimeOwnership,
} from "./restore-runtime-sqlite.js";
import {
	hasSqliteEnrollmentIntent,
	prepareSqliteEnrollment,
	retireSqliteEnrollment,
	startSqliteEnrollmentPublication,
} from "./restore-runtime-sqlite-intent.js";
import {
	assertDockerSqliteMount,
	assertSqliteOpenedDescriptor,
	resolveSqliteRestoreStorage,
	SqliteDockerMountRequiredError,
	type SqliteRestoreStorage,
	sqliteOpenedDescriptors,
} from "./restore-runtime-sqlite-storage.js";
import {
	inspectSqliteNativeWitness,
	SqliteStorageWitnessUnavailableError,
} from "./restore-runtime-sqlite-witness.js";
import {
	createInitialRestoreRuntimeRecord,
	parseRestoreRuntimeRecord,
	prepareRestoreRuntimeStartingRecord,
	type RestoreRuntimeRecord,
} from "./restore-runtime-state.js";
import {
	RuntimeSchemaStartupError,
	type RuntimeSchemaStartupSettings,
} from "./runtime-schema-startup.js";
import { timeSqliteStartupPhase, timeSqliteStartupPhaseAsync } from "./runtime-schema-timing.js";
import { validateTrackedSqliteForeignKeys } from "./runtime-sqlite-foreign-keys.js";
import { isSqliteSnapshotDateValidationTrigger } from "./runtime-sqlite-snapshot-dates.js";
import { applySqliteStartupCacheHint } from "./runtime-sqlite-startup-cache.js";

export class SqliteRestoreRuntimeEnrollmentError extends Error {
	readonly statusCode = 503;
	declare readonly storageBinding?: SqliteStorageBindingDiagnostic;
	constructor(storageBinding?: SqliteStorageBindingDiagnostic) {
		super("SQLite Restore runtime enrollment is unavailable");
		this.name = "SqliteRestoreRuntimeEnrollmentError";
		if (storageBinding) Object.defineProperty(this, "storageBinding", { value: storageBinding });
	}
}
export type SqliteRestoreRuntimeEnrollment = Readonly<{
	storage: SqliteRestoreStorage;
	ownership: SqliteRestoreRuntimeOwnership;
}>;
export type SqliteRestoreRuntimeStartup = Readonly<{ runtimeEpoch: string }>;

const COLUMNS = [
	"id",
	"protocolVersion",
	"databaseDevice",
	"databaseInode",
	"directoryDevice",
	"directoryInode",
	"coordinationDevice",
	"coordinationInode",
	"ownerDevice",
	"ownerInode",
	"operationsDevice",
	"operationsInode",
] as const;
type Binding = Record<(typeof COLUMNS)[number], string | number>;
type BindingVersion = 1 | 2 | 3;
type NativeWitness = ReturnType<typeof inspectSqliteNativeWitness>;
type BindingTarget = {
	version: BindingVersion;
	directoryProbe?: NativeWitness;
};

// Native protocols are filesystem-specific. Never reinterpret a persisted row
// based on the current mount, or downgrade when a witness is unavailable.
const ZFS_MAGIC = 0x2fc12fc1n;
const BTRFS_MAGIC = 0x9123683en;

function selectEnrollmentTarget(storage: SqliteRestoreStorage): BindingTarget {
	const { type } = statfsSync(storage.directoryPath, { bigint: true });
	if (type !== ZFS_MAGIC && type !== BTRFS_MAGIC) return { version: 1 };
	// Check the filesystem can supply native evidence before creating a cold
	// enrollment intent. The full five-object proof is still required later.
	const witness = inspectSqliteNativeWitness(storage.directoryPath);
	if (
		witness.filesystemType !== type ||
		(type === BTRFS_MAGIC && !validBtrfsIdentity(witness.btrfsIdentity)) ||
		!validLineage(witness.lineage) ||
		!validHandle(witness.handle)
	)
		throw new SqliteRestoreRuntimeEnrollmentError();
	if (type === ZFS_MAGIC) return { version: 2 };
	const stat = lstatSync(storage.directoryPath, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.dev !== witness.device ||
		stat.ino !== witness.inode ||
		!Number.isSafeInteger(witness.mountId) ||
		witness.mountId <= 0
	)
		throw new SqliteRestoreRuntimeEnrollmentError();
	return { version: 3, directoryProbe: witness };
}

function assertSameBtrfsDirectory(probe: NativeWitness, current: NativeWitness): void {
	if (
		probe.device !== current.device ||
		probe.inode !== current.inode ||
		probe.mountId !== current.mountId ||
		probe.lineage !== current.lineage ||
		probe.handle !== current.handle ||
		probe.btrfsIdentity !== current.btrfsIdentity
	)
		throw new SqliteRestoreRuntimeEnrollmentError();
}

type SqliteStorageObject = "database" | "directory" | "coordination" | "owner" | "operations";
type SqliteStorageClassification =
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
type SqliteStorageBindingDiagnostic = Readonly<{
	header: "valid" | "invalid";
	objects: readonly Readonly<{
		object: SqliteStorageObject;
		classification: SqliteStorageClassification;
	}>[];
}>;
const STORAGE_OBJECTS = [
	{ object: "database", device: "databaseDevice", inode: "databaseInode" },
	{ object: "directory", device: "directoryDevice", inode: "directoryInode" },
	{ object: "coordination", device: "coordinationDevice", inode: "coordinationInode" },
	{ object: "owner", device: "ownerDevice", inode: "ownerInode" },
	{ object: "operations", device: "operationsDevice", inode: "operationsInode" },
] as const;

const RUNTIME_COLUMNS = [
	"id",
	"protocolVersion",
	"phase",
	"runtimeEpoch",
	"ownerBackendPid",
	"activeRestoreId",
	"lastCommittedRestoreId",
	"lastCommittedAt",
	"destinationInstallationId",
] as const;

function initialStartupRecord(
	startup: SqliteRestoreRuntimeStartup,
): Readonly<RestoreRuntimeRecord> {
	// Reject accessors/extra fields before touching storage. Capture only the
	// caller's canonical epoch; none of its later mutations become authority.
	if (typeof startup !== "object" || startup === null)
		throw new SqliteRestoreRuntimeEnrollmentError();
	const prototype = Object.getPrototypeOf(startup);
	const descriptor = Object.getOwnPropertyDescriptor(startup, "runtimeEpoch");
	if (
		(prototype !== Object.prototype && prototype !== null) ||
		Reflect.ownKeys(startup).length !== 1 ||
		!descriptor ||
		!("value" in descriptor)
	)
		throw new SqliteRestoreRuntimeEnrollmentError();
	return createInitialRestoreRuntimeRecord({
		runtimeEpoch: descriptor.value,
		ownerBackendPid: null,
	});
}

function writeStartingJournal(
	main: Database.Database,
	initial: Readonly<RestoreRuntimeRecord>,
	firstEnrollment: boolean,
): void {
	const rows = main
		.prepare(`SELECT ${RUNTIME_COLUMNS.join(", ")} FROM RestoreRuntimeControl LIMIT 2`)
		.all() as Record<string, unknown>[];
	if (firstEnrollment) {
		if (rows.length !== 0) throw new SqliteRestoreRuntimeEnrollmentError();
		main
			.prepare(`INSERT INTO RestoreRuntimeControl (${RUNTIME_COLUMNS.join(", ")})
			VALUES (${RUNTIME_COLUMNS.map((column) => `@${column}`).join(", ")})`)
			.run(initial);
		return;
	}
	if (rows.length !== 1) throw new SqliteRestoreRuntimeEnrollmentError();
	const raw = rows[0]!;
	const prior = parseSqliteRestoreRuntimeRecord(raw);
	const next = prepareRestoreRuntimeStartingRecord(prior, {
		runtimeEpoch: initial.runtimeEpoch!,
		ownerBackendPid: null,
	});
	const result = main
		.prepare(`UPDATE RestoreRuntimeControl
		SET phase = 'starting', runtimeEpoch = @nextEpoch, ownerBackendPid = NULL, activeRestoreId = NULL
		WHERE ${RUNTIME_COLUMNS.map((column) => `${column} IS @${column}`).join(" AND ")}`)
		.run({ ...raw, nextEpoch: next.runtimeEpoch });
	if (result.changes !== 1) throw new SqliteRestoreRuntimeEnrollmentError();
}

/** Normalize native storage evidence without rewriting its historical value. */
export function parseSqliteRestoreRuntimeRecord(
	value: Record<string, unknown>,
): Readonly<RestoreRuntimeRecord> {
	let timestamp = value.lastCommittedAt;
	if (typeof timestamp === "number") {
		if (!Number.isSafeInteger(timestamp)) throw new SqliteRestoreRuntimeEnrollmentError();
		timestamp = new Date(timestamp);
	} else if (typeof timestamp === "string" && timestamp.endsWith("+00:00")) {
		// The installed Prisma SQLite adapter writes UTC ISO with this suffix.
		// Normalize only the evidence projection; retain the original stored value.
		timestamp = `${timestamp.slice(0, -6)}Z`;
	}
	const prior = parseRestoreRuntimeRecord({
		...value,
		lastCommittedAt: timestamp,
	});
	// PostgreSQL's backend identity never belongs to a SQLite destination.
	if (prior.ownerBackendPid !== null) throw new SqliteRestoreRuntimeEnrollmentError();
	return prior;
}

function bindingHeaderIsValid(binding: Binding): boolean {
	return (
		binding.id === 1 &&
		(binding.protocolVersion === 1 ||
			binding.protocolVersion === 2 ||
			binding.protocolVersion === 3)
	);
}

export function classifySqliteBindingObject(
	storedDevice: unknown,
	storedInode: unknown,
	currentDevice: unknown,
	currentInode: unknown,
): SqliteStorageClassification {
	const validIdentity = (value: unknown) =>
		typeof value === "string" && /^(0|[1-9]\d*)$/.test(value);
	if (!validIdentity(storedDevice) || !validIdentity(storedInode)) return "invalid";
	if (typeof currentDevice !== "string" || typeof currentInode !== "string") return "unknown";
	const deviceMismatch = storedDevice !== currentDevice;
	const inodeMismatch = storedInode !== currentInode;
	if (deviceMismatch && inodeMismatch) return "device-and-inode-mismatch";
	if (deviceMismatch) return "device-mismatch";
	if (inodeMismatch) return "inode-mismatch";
	return "match";
}

function validLineage(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{16}$/.test(value) && value !== "0000000000000000";
}

function validBtrfsIdentity(value: unknown): value is string {
	return typeof value === "string" && /^(?!0{32}:)[0-9a-f]{32}:(?!0{16}$)[0-9a-f]{16}$/.test(value);
}

function validHandle(value: unknown): value is string {
	return typeof value === "string" && /^[1-9][0-9]{0,9}:(?:[0-9a-f]{2}){1,128}$/.test(value);
}

function classifyNativeBinding(
	storedLineage: unknown,
	storedHandle: unknown,
	currentLineage: unknown,
	currentHandle: unknown,
	validIdentity: (value: unknown) => boolean,
): SqliteStorageClassification {
	if (!validIdentity(storedLineage) || !validHandle(storedHandle)) return "invalid";
	if (!validIdentity(currentLineage) || !validHandle(currentHandle)) return "unknown";
	if (storedLineage !== currentLineage)
		return storedHandle === currentHandle ? "lineage-mismatch" : "lineage-and-handle-mismatch";
	return storedHandle === currentHandle ? "match" : "handle-mismatch";
}

function compareBinding(binding: Binding, current: Binding): SqliteStorageBindingDiagnostic {
	return {
		header: bindingHeaderIsValid(binding) ? "valid" : "invalid",
		objects: STORAGE_OBJECTS.map(({ object, device, inode }) => ({
			object,
			classification:
				binding.protocolVersion === 2 || binding.protocolVersion === 3
					? classifyNativeBinding(
							binding[device],
							binding[inode],
							current[device],
							current[inode],
							binding.protocolVersion === 3 ? validBtrfsIdentity : validLineage,
						)
					: classifySqliteBindingObject(
							binding[device],
							binding[inode],
							current[device],
							current[inode],
						),
		})),
	};
}

/** Pure diagnostic projection; never supplies authority to accept a binding. */
export function classifySqliteUnavailableStorageObject(
	errorCode: unknown,
): SqliteStorageClassification {
	if (errorCode === "ENOENT") return "missing";
	if (errorCode === "ENOTDIR") return "invalid";
	return "unknown";
}

function captureBinding(
	storage: SqliteRestoreStorage,
	{ version, directoryProbe }: BindingTarget,
	diagnosticBinding?: Binding,
): Binding {
	storage.assertUnchanged();
	const result: Binding = { id: 1, protocolVersion: version } as Binding;
	let filesystem: { lineage: string; mountId: number; device: bigint } | undefined;
	const handles = new Set<string>();
	const paths = [
		["database", storage.databasePath],
		["directory", storage.directoryPath],
		["coordination", storage.coordinationDirectoryPath],
		["owner", join(storage.coordinationDirectoryPath, "owner.sqlite3")],
		["operations", join(storage.coordinationDirectoryPath, "operations.sqlite3")],
	] as const;
	for (const [prefix, path] of paths) {
		try {
			const stat = lstatSync(path, { bigint: true });
			if (version === 1) {
				result[`${prefix}Device`] = String(stat.dev);
				result[`${prefix}Inode`] = String(stat.ino);
				continue;
			}
			const directory = prefix === "directory" || prefix === "coordination";
			if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) {
				throw new SqliteRestoreRuntimeEnrollmentError();
			}
			const native = inspectSqliteNativeWitness(path);
			if (
				native.filesystemType !== (version === 3 ? BTRFS_MAGIC : ZFS_MAGIC) ||
				stat.dev !== native.device ||
				stat.ino !== native.inode ||
				!validLineage(native.lineage) ||
				!validHandle(native.handle) ||
				!Number.isSafeInteger(native.mountId) ||
				native.mountId <= 0 ||
				handles.has(native.handle) ||
				(filesystem &&
					(filesystem.lineage !== native.lineage ||
						filesystem.device !== native.device ||
						filesystem.mountId !== native.mountId))
			) {
				throw new SqliteRestoreRuntimeEnrollmentError();
			}
			filesystem ??= native;
			handles.add(native.handle);
			if (version === 3) {
				// Handles can repeat on an independent Btrfs filesystem. Both
				// directories must attest to one domain, and all five pins must
				// share the current mount, device and f_fsid checked above.
				if (prefix === "directory") {
					if (directoryProbe) assertSameBtrfsDirectory(directoryProbe, native);
					if (!validBtrfsIdentity(native.btrfsIdentity))
						throw new SqliteRestoreRuntimeEnrollmentError();
					// The database was observed first. Its domain becomes known
					// only once we have also pinned the containing directory.
					result.databaseDevice = native.btrfsIdentity;
					result.directoryDevice = native.btrfsIdentity;
				} else if (prefix !== "database") {
					if (prefix === "coordination" && native.btrfsIdentity !== result.directoryDevice)
						throw new SqliteRestoreRuntimeEnrollmentError();
					result[`${prefix}Device`] = result.directoryDevice;
				}
			} else {
				result[`${prefix}Device`] = native.lineage;
			}
			result[`${prefix}Inode`] = native.handle;
		} catch (error) {
			if (diagnosticBinding && typeof error === "object" && error !== null) {
				const code = Object.getOwnPropertyDescriptor(error, "code");
				const errorCode = code && "value" in code ? code.value : undefined;
				const observed = compareBinding(diagnosticBinding, result);
				const objects = observed.objects.map((entry) =>
					entry.object === prefix
						? { ...entry, classification: classifySqliteUnavailableStorageObject(errorCode) }
						: entry,
				);
				try {
					Object.defineProperty(error, "storageBinding", {
						value: { ...observed, objects },
						configurable: true,
					});
				} catch {
					// Diagnostics never replace the original native error.
				}
			}
			throw error;
		}
	}
	storage.assertUnchanged();
	return result;
}

function assertBinding(
	storage: SqliteRestoreStorage,
	binding: Binding,
	includeDiagnostic = false,
): void {
	const current = captureBinding(
		storage,
		{
			version:
				binding.protocolVersion === 2 || binding.protocolVersion === 3
					? binding.protocolVersion
					: 1,
		},
		includeDiagnostic ? binding : undefined,
	);
	if (
		!bindingHeaderIsValid(binding) ||
		COLUMNS.some((field) => binding[field] !== current[field])
	) {
		throw new SqliteRestoreRuntimeEnrollmentError(
			includeDiagnostic ? compareBinding(binding, current) : undefined,
		);
	}
}

/** Actual native connection projection; this validation grants no ownership. */
export function assertSqliteRestoreRuntimeBindingRecord(
	storage: SqliteRestoreStorage,
	value: Record<string, unknown>,
): void {
	if (Reflect.ownKeys(value).length !== COLUMNS.length)
		throw new SqliteRestoreRuntimeEnrollmentError();
	assertBinding(storage, value as Binding);
}

/** The actual control connection must still hold native participation. */
export function assertSqliteRestoreRuntimeStorageBinding(
	main: Database.Database,
	storage: SqliteRestoreStorage,
): void {
	const rows = main
		.prepare(`SELECT ${COLUMNS.join(", ")} FROM SqliteRestoreStorageBinding LIMIT 2`)
		.all() as Binding[];
	if (rows.length !== 1) throw new SqliteRestoreRuntimeEnrollmentError();
	assertBinding(storage, rows[0]!);
}

/**
 * Controlled cold bootstrap only: all old application actors must be stopped.
 * Returns exclusion, NOT a running epoch or permission for application work.
 * Never invoke in ordinary connection creation or silently repair prior state.
 */
export async function enrollSqliteRestoreRuntimeStorage(
	databaseUrl: string,
	startup?: SqliteRestoreRuntimeStartup,
	requireCompleted = false,
): Promise<SqliteRestoreRuntimeEnrollment> {
	let main: Database.Database | undefined;
	let ownership: SqliteRestoreRuntimeOwnership | undefined;
	try {
		const initial = startup === undefined ? undefined : initialStartupRecord(startup);
		const storage = resolveSqliteRestoreStorage(databaseUrl);
		const priorDescriptors = new Set(sqliteOpenedDescriptors(storage.databasePath));
		main = new Database(storage.databasePath, { fileMustExist: true, timeout: 0 });
		const nativeDescriptors = sqliteOpenedDescriptors(storage.databasePath).filter(
			(descriptor) => !priorDescriptors.has(descriptor),
		);
		const descriptor = nativeDescriptors.length === 1 ? nativeDescriptors[0] : undefined;
		const writer = main;
		const fence = () => {
			storage.assertUnchanged();
			if (
				!writer.open ||
				writer.name !== storage.databasePath ||
				!writer.inTransaction ||
				(descriptor !== undefined
					? !sqliteOpenedDescriptors(storage.databasePath).includes(descriptor)
					: sqliteOpenedDescriptors(storage.databasePath).length === 0)
			)
				throw new SqliteRestoreRuntimeEnrollmentError();
			storage.assertUnchanged();
		};
		main.pragma("synchronous = FULL");
		main.exec("BEGIN IMMEDIATE");
		fence();
		if (hasSqliteEnrollmentIntent(main)) throw new SqliteRestoreRuntimeEnrollmentError();
		const rows = main
			.prepare(`SELECT ${COLUMNS.join(", ")} FROM SqliteRestoreStorageBinding LIMIT 2`)
			.all() as Binding[];
		let binding: Binding;
		let enrollment: ReturnType<typeof prepareSqliteEnrollment> | undefined;
		if (rows.length === 0) {
			// A later bound connection can reuse SQLite's retained descriptor.
			// Only new durable enrollment can require one newly observed handle.
			if (requireCompleted || descriptor === undefined)
				throw new SqliteRestoreRuntimeEnrollmentError();
			const target = selectEnrollmentTarget(storage);
			writer.exec("ROLLBACK");
			writer.exec("BEGIN EXCLUSIVE");
			enrollment = prepareSqliteEnrollment(writer, storage, fence, false);
			binding = captureBinding(storage, target);
		} else {
			if (rows.length !== 1) throw new SqliteRestoreRuntimeEnrollmentError();
			binding = rows[0]!;
			assertBinding(storage, binding);
		}
		// Acquisition validates private metadata and SQLite protocol. Retain both
		// native locks beyond the main transaction; COMMIT is not an owner grant.
		ownership = await acquireSqliteRestoreRuntimeOwnership(`file:${storage.databasePath}`);
		if (!(await ownership.tryAcquireExclusive())) {
			throw new SqliteRestoreRuntimeEnrollmentError();
		}
		assertBinding(storage, binding);
		if (enrollment) {
			await ownership.assertOwned();
			enrollment = startSqliteEnrollmentPublication(writer, storage, enrollment, fence);
			await ownership.assertOwned();
			assertBinding(storage, binding);
			retireSqliteEnrollment(writer, enrollment);
			main
				.prepare(`INSERT INTO SqliteRestoreStorageBinding (${COLUMNS.join(", ")})
				VALUES (${COLUMNS.map((field) => `@${field}`).join(", ")})`)
				.run(binding);
		}
		// First journal and original binding share this same actual main commit.
		// Reconciliation also runs under the retained native owner/exclusion.
		if (initial) writeStartingJournal(main, initial, rows.length === 0);
		fence();
		main.exec("COMMIT");
		main.close();
		main = undefined;
		await ownership.assertOwned();
		assertBinding(storage, binding);
		return Object.freeze({ storage, ownership });
	} catch {
		try {
			if (main?.inTransaction) main.exec("ROLLBACK");
		} catch {
			/* No authority escapes. */
		}
		try {
			if (main?.open) main.close();
		} catch {
			/* Retain generic failure. */
		}
		try {
			await ownership?.close();
		} catch {
			/* A failed close grants no capability. */
		}
		// Deliberately retain newly created unanchored coordination. A subsequent
		// bootstrap must refuse it instead of creating a second lock universe.
		throw new SqliteRestoreRuntimeEnrollmentError();
	}
}

function absent(path: string): boolean {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
			return true;
		throw error;
	}
}

/** Create only a known-new file; never raw-open/close an existing SQLite file. */
function createMissingSchemaFile(
	databaseUrl: string,
	requireSeparate: boolean,
): Readonly<{ path: string; device: bigint; inode: bigint }> | undefined {
	if (
		typeof databaseUrl !== "string" ||
		!databaseUrl.startsWith("file:") ||
		/\p{Cc}/u.test(databaseUrl)
	)
		throw new RuntimeSchemaStartupError();
	const raw = databaseUrl.slice(5).trim();
	if (!raw || raw === ":memory:" || /^[a-z][a-z0-9+.-]*:/i.test(raw))
		throw new RuntimeSchemaStartupError();
	const alias = resolve(raw);
	if (!absent(alias)) {
		if (requireSeparate) assertDockerSqliteMount(realpathSync(alias));
		return undefined;
	}
	const path = join(realpathSync(dirname(alias)), basename(alias));
	if (requireSeparate) assertDockerSqliteMount(path);
	if (!absent(`${path}.arr-restore-runtime`)) throw new RuntimeSchemaStartupError();
	const descriptor = openSync(
		path,
		constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		const stat = fstatSync(descriptor, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n) throw new RuntimeSchemaStartupError();
		return Object.freeze({ path, device: stat.dev, inode: stat.ino });
	} finally {
		closeSync(descriptor);
	}
}

function assertMainDescriptor(storage: SqliteRestoreStorage, main: Database.Database): void {
	storage.assertUnchanged();
	if (!main.open || main.name !== storage.databasePath) throw new RuntimeSchemaStartupError();
	assertSqliteOpenedDescriptor(storage.databasePath);
	storage.assertUnchanged();
}

export type SqliteRuntimeSchemaProvisioning<Plan> = Readonly<{
	/** Date-aware callers prepare tracking before sealing their schema checkpoint. */
	requirePreparedForeignKeySchema?: boolean;
	requireDockerSqliteMount?: boolean;
	preflight(main: Database.Database): Plan;
	apply(main: Database.Database, plan: Plan, assertOwned: () => Promise<void>): Promise<void>;
	finish(main: Database.Database, plan: Plan): RuntimeSchemaStartupSettings;
}>;

/**
 * Explicit pre-launch schema actor only. Its main descriptor owns the actual
 * transaction; original binding, startup journal, schema and receipt commit
 * together. Checkpointed cold setup resumes only under positive native proof.
 */
export async function provisionSqliteRestoreRuntimeSchema<Plan>(
	databaseUrl: string,
	startup: SqliteRestoreRuntimeStartup,
	operation: SqliteRuntimeSchemaProvisioning<Plan>,
): Promise<RuntimeSchemaStartupSettings> {
	let main: Database.Database | undefined;
	let ownership: SqliteRestoreRuntimeOwnership | undefined;
	let commitStarted = false;
	let commitAcknowledged = false;
	let result: RuntimeSchemaStartupSettings | undefined;
	let failure: RuntimeSchemaStartupError | undefined;
	try {
		const initial = timeSqliteStartupPhase("startup-record", () => initialStartupRecord(startup));
		const created = timeSqliteStartupPhase("database-file", () =>
			createMissingSchemaFile(databaseUrl, operation.requireDockerSqliteMount === true),
		);
		const storage = timeSqliteStartupPhase("storage-resolution", () => {
			const resolved = resolveSqliteRestoreStorage(databaseUrl);
			if (operation.requireDockerSqliteMount) assertDockerSqliteMount(resolved.databasePath);
			if (created) {
				const current = lstatSync(resolved.databasePath, { bigint: true });
				if (
					created.path !== resolved.databasePath ||
					created.device !== current.dev ||
					created.inode !== current.ino
				)
					throw new RuntimeSchemaStartupError();
			}
			return resolved;
		});
		main = timeSqliteStartupPhase(
			"database-open",
			() => new Database(storage.databasePath, { fileMustExist: true, timeout: 0 }),
		);
		const writer = main;
		timeSqliteStartupPhase("descriptor-identity", () => assertMainDescriptor(storage, writer));
		const mode = timeSqliteStartupPhase("database-configuration", () => {
			applySqliteStartupCacheHint(writer);
			writer.pragma("foreign_keys=ON");
			writer.pragma("synchronous=FULL");
			const configuredMode = writer.pragma("journal_mode", { simple: true });
			if (
				!["delete", "wal"].includes(String(configuredMode)) ||
				writer.pragma("foreign_keys", { simple: true }) !== 1 ||
				writer.pragma("synchronous", { simple: true }) !== 2
			)
				throw new RuntimeSchemaStartupError();
			return configuredMode;
		});
		timeSqliteStartupPhase("exclusive-transaction-begin", () => writer.exec("BEGIN EXCLUSIVE"));
		timeSqliteStartupPhase("descriptor-identity", () => assertMainDescriptor(storage, writer));
		// Complete read-only plan before any coordination creation/application DDL.
		let plan = operation.preflight(writer);
		const fence = () => {
			if (!writer.inTransaction) throw new RuntimeSchemaStartupError();
			assertMainDescriptor(storage, writer);
		};
		const exists = (table: string) =>
			writer
				.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?")
				.get(table) !== undefined;
		const { bindings, journals } = timeSqliteStartupPhase("enrollment-catalog-read", () => {
			const bindings = exists("SqliteRestoreStorageBinding")
				? (writer
						.prepare(`SELECT ${COLUMNS.join(", ")} FROM SqliteRestoreStorageBinding LIMIT 2`)
						.all() as Binding[])
				: [];
			const journals = exists("RestoreRuntimeControl")
				? (writer
						.prepare(`SELECT ${RUNTIME_COLUMNS.join(", ")} FROM RestoreRuntimeControl LIMIT 2`)
						.all() as Record<string, unknown>[])
				: [];
			return { bindings, journals };
		});
		const cold = bindings.length === 0;
		let binding: Binding;
		let enrollment: ReturnType<typeof prepareSqliteEnrollment> | undefined;
		if (cold) {
			const target = selectEnrollmentTarget(storage);
			enrollment = timeSqliteStartupPhase("cold-enrollment-check", () =>
				prepareSqliteEnrollment(writer, storage, fence, true),
			);
			binding = captureBinding(storage, target);
		} else {
			if (hasSqliteEnrollmentIntent(writer)) throw new RuntimeSchemaStartupError();
			binding = timeSqliteStartupPhase("storage-binding-validation", () => {
				if (bindings.length !== 1 || journals.length !== 1) throw new RuntimeSchemaStartupError();
				const persisted = bindings[0]!;
				assertBinding(storage, persisted, true);
				return persisted;
			});
			timeSqliteStartupPhase("startup-journal-validation", () =>
				parseSqliteRestoreRuntimeRecord(journals[0]!),
			);
		}
		ownership = await timeSqliteStartupPhaseAsync("ownership-acquire", () =>
			acquireSqliteRestoreRuntimeOwnership(`file:${storage.databasePath}`),
		);
		const owner = ownership;
		await timeSqliteStartupPhaseAsync("ownership-exclusive", async () => {
			if (!(await owner.tryAcquireExclusive())) throw new RuntimeSchemaStartupError();
		});
		const assertOwned = async () => {
			await owner.assertOwned();
			if (!(await owner.tryAcquireExclusive()) || !writer.inTransaction)
				throw new RuntimeSchemaStartupError();
			assertMainDescriptor(storage, writer);
			assertBinding(storage, binding);
		};
		await timeSqliteStartupPhaseAsync("pre-apply-ownership", assertOwned);
		if (enrollment) {
			const current = enrollment;
			enrollment = timeSqliteStartupPhase("coordination-enrollment", () =>
				startSqliteEnrollmentPublication(writer, storage, current, fence),
			);
			await assertOwned();
			// Retire the intent before sealing the date checkpoint to this schema cookie.
			// A failed publication still rolls back to the committed publishing hold.
			retireSqliteEnrollment(writer, enrollment);
			plan = operation.preflight(writer);
		}
		const upgrade =
			!cold && binding.protocolVersion === 1 ? selectEnrollmentTarget(storage) : undefined;
		const successor =
			upgrade && upgrade.version !== 1 ? captureBinding(storage, upgrade) : undefined;
		await operation.apply(writer, plan, assertOwned);
		await assertOwned();
		if (enrollment) {
			writer
				.prepare(
					`INSERT INTO SqliteRestoreStorageBinding (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((field) => `@${field}`).join(", ")})`,
				)
				.run(binding);
		}
		writeStartingJournal(writer, initial, cold);
		if (successor) {
			await assertOwned();
			assertBinding(storage, successor);
			// Both native locks and the exclusive main transaction remain
			// held. Publish the row and startup journal in the same commit.
			const prior = Object.fromEntries(
				COLUMNS.map((column) => [`prior_${column}`, binding[column]]),
			);
			const updated = writer
				.prepare(
					`UPDATE SqliteRestoreStorageBinding
					SET ${COLUMNS.slice(1)
						.map((column) => `${column} = @${column}`)
						.join(", ")}
					WHERE ${COLUMNS.map((column) => `${column} IS @prior_${column}`).join(" AND ")}`,
				)
				.run({ ...successor, ...prior });
			if (updated.changes !== 1) throw new SqliteRestoreRuntimeEnrollmentError();
			binding = successor;
		}
		assertSqliteRestoreRuntimeStorageBinding(writer, storage);
		const after = writer
			.prepare(`SELECT ${RUNTIME_COLUMNS.join(", ")} FROM RestoreRuntimeControl LIMIT 2`)
			.all() as Record<string, unknown>[];
		if (after.length !== 1) throw new RuntimeSchemaStartupError();
		const record = parseSqliteRestoreRuntimeRecord(after[0]!);
		if (
			record.runtimeEpoch !== initial.runtimeEpoch ||
			record.phase !== "starting" ||
			record.activeRestoreId !== null
		)
			throw new RuntimeSchemaStartupError();
		result = operation.finish(writer, plan);
		await assertOwned();
		assertSqliteRestoreRuntimeStorageBinding(writer, storage);
		if (
			writer.pragma("foreign_keys", { simple: true }) !== 1 ||
			writer.pragma("synchronous", { simple: true }) !== 2 ||
			writer.pragma("journal_mode", { simple: true }) !== mode
		)
			throw new RuntimeSchemaStartupError();
		timeSqliteStartupPhase("foreign-key-check", () =>
			validateTrackedSqliteForeignKeys(
				writer,
				COLUMNS.map((field) => binding[field]),
				isSqliteSnapshotDateValidationTrigger,
				{ requirePreparedSchema: operation.requirePreparedForeignKeySchema === true },
			),
		);
		commitStarted = true;
		timeSqliteStartupPhase("commit", () => writer.exec("COMMIT"));
		commitAcknowledged = true;
	} catch (error) {
		failure =
			error instanceof SqliteDockerMountRequiredError ||
			error instanceof SqliteStorageWitnessUnavailableError ||
			(error instanceof RuntimeSchemaStartupError && error.category === "commit-unknown")
				? error
				: new RuntimeSchemaStartupError(
						commitStarted && !commitAcknowledged
							? "commit-unknown"
							: error instanceof SqliteDateCompatibilityError
								? "format-migration-required"
								: "startup-unavailable",
					);
	} finally {
		try {
			timeSqliteStartupPhase("rollback", () => {
				if (main?.inTransaction) main.exec("ROLLBACK");
			});
		} catch {
			if (!failure || failure.category === "format-migration-required")
				failure = new RuntimeSchemaStartupError();
		}
		try {
			timeSqliteStartupPhase("database-close", () => {
				if (main?.open) main.close();
				if (main?.open) throw new RuntimeSchemaStartupError("closure-unverified");
			});
		} catch {
			if (!failure || failure.category === "format-migration-required")
				failure = new RuntimeSchemaStartupError("closure-unverified");
		}
		try {
			await timeSqliteStartupPhaseAsync("ownership-close", async () => {
				await ownership?.close();
			});
		} catch {
			if (!failure || failure.category === "format-migration-required")
				failure = new RuntimeSchemaStartupError("closure-unverified");
		}
	}
	if (failure) throw failure;
	if (!result || !commitAcknowledged) throw new RuntimeSchemaStartupError();
	return result;
}
