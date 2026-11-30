import { Database } from "bun:sqlite";
import { consumeArchiveObservation } from "./fleet";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
	AuditEvent,
	DispositionKind,
	DispositionRequest,
	Json,
	LateReceipt,
	NodeConfig,
	Observation,
	OperationIntent,
	OperationLease,
	Phase,
	SessionAuthority,
	TaskInput,
	TaskDisposition,
	TaskProgress,
	TaskRecord,
	TaskState,
	TaskWithdrawal,
} from "./contracts";
import {
	canonicalJson,
	demand,
	digest,
	FleetError,
	nonemptyEvidence,
	object,
	positiveCap,
	receiptlessUnverifiable,
	selectNode,
	sendRefusals,
	subjectNodeId,
	text,
	validateNode,
	validateObservation,
	validateTaskInput,
	placementRecord,
} from "./core";
import { type AdmissionPolicy, DEFAULT_ADMISSION_POLICY, type HeldCharge, type ResourceSample } from "./admission";
import { type FailureDiagnostic, failureDiagnostic, normalizeDiagnostic, prototypeChain } from "./diagnostic";
import { EXECUTION_FAILURE_REPORTED } from "./execution";
import { PROGRESS_EPISODE_COALESCE_SECONDS, PROGRESS_PHASES, type ProgressRead, type ProgressReading, progressHint, progressOrderToleranceMs, progressSettled, progressVerdict } from "./progress";
import { type ExternalManifest, type ResultInventory, ResultStore, SHA as BLOB_NAME, syncDirectory, TEMP as BLOB_TEMP } from "./result-store";
import { assertFleetCommit, fleetCommitSubject, inputOptions, isRoleTask, OUTPUT_HEAD_CREATED, OUTPUT_HEAD_UNPROVEN, type OutputHeadProof, recordInSave, type WorkUnitAccess } from "./work-unit";
import { NODE_HEALTH_TABLE } from "./node-health";
import { assertSubject, subjectLinks } from "./subject";

/** Hub samples for resource admission plus the caller-side node-health gate's inputs. */
export interface ReserveResources {
	samples: ReadonlyMap<string, ResourceSample>;
	policy?: AdmissionPolicy;
	/** Nodes a caller-side gate (preflight, node health) excluded, with their exact reasons. */
	exclusions?: readonly { nodeId: string; reasons: readonly string[] }[];
	/** Pinned dispatch onto an unstable node: recorded atomically with the reservation it describes. */
	healthWarning?: { nodeId: string; failingDimensions: readonly string[] };
}

type DataRow = { data: string };
/** Visible held reason of a task whose verifier request conflicts with its retained verifier evidence. */
export const VERIFICATION_CONFLICT_REASON = "verification_conflict";
/** Visible reason of a task whose verifier claim lost its owner without a receipt (never rerun). */
export const VERIFICATION_OUTCOME_UNKNOWN_REASON = "verification_outcome_unknown";
/** Retained verifier argv digests kept in one conflict record (receipt, manifest tests, result-test, verify-test). */
const VERIFICATION_RETAINED_DIGESTS = 8;
/** Distinct conflicting requested argv digests recorded (and audited) per attempt; later new ones are only rejected. */
export const VERIFICATION_RECORDED_REQUESTS = 8;
/**
 * A task row without either result form, computed by SQLite. SQLite still reads and JSON-parses each
 * full row natively (in this process), so memory follows the largest single row, not the total result size.
 */
const STATE_COLUMN = "json_remove(data,'$.resultManifest','$.resultExternal')";
/**
 * Row key of the daemon owner lease in the existing token-CAS lease table (resource_return_leases).
 * It contains ':' so it can never be a node id (validateNode allows [a-zA-Z0-9_-] only).
 */
export const DAEMON_LEASE_KEY = "daemon:owner";
/** Upper bound of the published daemon status carried by its lease row. */
export const DAEMON_STATUS_LIMIT = 64 * 1024;
/** The process that holds the daemon owner lease (persisted as the lease token, with its published status). */
export interface DaemonLeaseHolder {
	owner: string;
	pid: number;
	host: string;
	startedAt: string;
	status?: Json;
}
/**
 * The scheduling projection of one task: scalars SQLite extracts from the row, so no result body,
 * prompt or observation evidence reaches this process (see schedulingIndex).
 */
export interface SchedulingRow {
	id: string;
	phase: Phase;
	nodeId?: string;
	attemptId?: string;
	sessionId?: string;
	turnId?: string;
	held: boolean;
	reason?: string;
	approvalContract?: string;
	executionTerminal: boolean;
	resultStatus?: string;
	settledAt?: string;
	lateObservationUntil?: string;
	lateReceipt: boolean;
	/** A collected result is stored (inline or externalised); never read here. */
	resultStored: boolean;
	workspace: boolean;
	sdkTransport: boolean;
	nodeOs?: string;
}

// Operator report text of `migrate results --apply` (failed[].message) and `results check`
// (rows[].problem): fixed, chosen by a code only, never copied from the error
// (deny-by-default, docs/failure-diagnostics.md). A failed row's transaction is rolled back
// (or never began), so "row left inline" holds for every code that says it.
const MIGRATION_FAILURE_TEXT: ReadonlyMap<string, string> = new Map([
	// Fleet's own codes.
	["MIGRATION_NOT_APPLIED", "Row update was not applied"],
	["RESULT_INTEGRITY", "Result integrity check failed; row left inline (run results check)"],
	["RESULT_STORE_OFF", "Result store switch is off; row left inline"],
	["SCHEMA_VERSION", "Unsupported database format version; row left inline"],
	// SQLite errors, by primary result code.
	["DB_BUSY", "Database is locked by another connection; row left inline (retry when the other writer is done)"],
	["DB_FULL", "Database or disk is full; row left inline"],
	["DB_CONSTRAINT", "Database constraint refused the migration write; row left inline"],
	["DB_ERROR", "Database error; row left inline"],
	// OS errors: inside a migration transaction only result-directory file operations raise them.
	["RESULT_DIR_DENIED", "Result directory not writable (permission denied or read-only file system); row left inline"],
	["RESULT_DIR_FULL", "No space left for the result directory (disk full or quota); row left inline"],
	["RESULT_DIR_ERROR", "Result directory file operation failed; row left inline"],
	// Anything else (a programming error, a non-Error value, an error without a known code).
	["STORE_ERROR", "Error not classified further; row left inline"],
]);
/** Text for a Fleet code outside the table: still reported by its code. */
const MIGRATION_FAILURE_OTHER = "Row not migrated; row left inline";
const FLEET_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
const OS_CODE = /^E[A-Z0-9]{1,31}$/;
/** An own data property holding a string; accessors and everything else yield undefined (no user code runs). */
function ownString(value: object, key: string): string | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor !== undefined && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "string" ? descriptor.value : undefined;
}
/**
 * The report code of a failed migration row. Reads only the prototype chain (src/diagnostic.ts, which
 * refuses Proxies) and own data properties, so no getter, toString or Proxy trap of the thrown value runs.
 * bun:sqlite errors are plain Errors whose class test is `name === "SQLiteError"` (its Symbol.hasInstance);
 * the same test is made here on the own data `name`, together with an own `SQLITE_*` code.
 */
function migrationFailureCode(error: unknown): string {
	if ((typeof error !== "object" && typeof error !== "function") || error === null) return "STORE_ERROR";
	const chain = prototypeChain(error);
	if (!chain) return "STORE_ERROR";
	const code = ownString(error, "code");
	if (chain.includes(FleetError.prototype)) return code !== undefined && FLEET_CODE.test(code) ? code : "STORE_ERROR";
	if (!chain.includes(Error.prototype) || code === undefined) return "STORE_ERROR";
	if (ownString(error, "name") === "SQLiteError" && /^SQLITE_[A-Z_]{1,40}$/.test(code)) {
		if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) return "DB_BUSY";
		if (code === "SQLITE_FULL") return "DB_FULL";
		if (/^SQLITE_CONSTRAINT(_|$)/.test(code)) return "DB_CONSTRAINT";
		return "DB_ERROR";
	}
	if (OS_CODE.test(code)) {
		if (["EACCES", "EPERM", "EROFS"].includes(code)) return "RESULT_DIR_DENIED";
		if (["ENOSPC", "EDQUOT"].includes(code)) return "RESULT_DIR_FULL";
		return "RESULT_DIR_ERROR";
	}
	return "STORE_ERROR";
}
/** True only for Fleet's own RESULT_INTEGRITY error, read without running any code of the thrown value. */
function isResultIntegrity(error: unknown): boolean {
	if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
	const chain = prototypeChain(error);
	return chain !== undefined && chain.includes(FleetError.prototype) && ownString(error, "code") === "RESULT_INTEGRITY";
}
const REHYDRATE_INTEGRITY_TEXT =
	"Externalised result does not verify (invalid manifest or blob reference, unreadable blob, or skeleton/digest mismatch)";
const REHYDRATE_OTHER_TEXT = "Externalised result could not be read";

// Backup staging `DEST.backup-<token>`: the token is a fresh UUID, recorded with the destination, host and
// pid in BACKUP_OWNER before anything else is created; BACKUP_RESULTS_INTENT is written before DEST.results
// is created and BACKUP_RESULTS_OWNER (its dev:ino:birthtime) right after; BACKUP_PUBLISH_INTENT is written
// before DEST is linked, so a retry knows a DEST absent by then was published and moved away.
const BACKUP_TOOL = "gjc-fleet-backup";
const BACKUP_OWNER = "owner.json";
const BACKUP_RESULTS_INTENT = "results.intent";
const BACKUP_RESULTS_OWNER = "results.owner";
const BACKUP_PUBLISH_INTENT = "publish.intent";
const SNAPSHOT_FILES = ["snapshot.sqlite", "snapshot.sqlite-journal", "snapshot.sqlite-wal", "snapshot.sqlite-shm"];
// Removal order: the ownership proof goes last, so a killed removal stays provable for the next retry.
const BACKUP_STAGING_FILES = [...SNAPSHOT_FILES, BACKUP_RESULTS_INTENT, BACKUP_RESULTS_OWNER, BACKUP_PUBLISH_INTENT, BACKUP_OWNER];
const BACKUP_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** dev:ino:birthtime of a path (not followed), or undefined when it does not exist. */
function fileIdentity(path: string): string | undefined {
	try {
		const stat = lstatSync(path, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
function regularFile(path: string): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return stat !== undefined && stat.isFile();
}
/**
 * The staging directory is provably a dead backup's own: a real directory of this user whose entries are only
 * the files backup() writes, with an intact ownership record naming this token and destination, written on
 * this host by a process that no longer exists.
 */
function deadBackupStaging(staging: string, token: string, destination: string): boolean {
	const stat = lstatSync(staging, { throwIfNoEntry: false });
	if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return false;
	const entries = readdirSync(staging);
	if (!entries.includes(BACKUP_OWNER) || !entries.every((name) => BACKUP_STAGING_FILES.includes(name) && regularFile(join(staging, name)))) return false;
	let owner: { tool?: unknown; token?: unknown; destination?: unknown; host?: unknown; pid?: unknown };
	try {
		owner = JSON.parse(readFileSync(join(staging, BACKUP_OWNER), "utf8"));
	} catch {
		return false;
	}
	if (owner?.tool !== BACKUP_TOOL || owner.token !== token || owner.destination !== destination || owner.host !== hostname()) return false;
	if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0 || owner.pid === process.pid) return false;
	try {
		process.kill(owner.pid as number, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}
/** SHA-256 of a regular file's bytes, read without following a symlink. */
function fileSha256(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(1024 * 1024);
		for (let n: number, position = 0; (n = readSync(fd, chunk, 0, chunk.length, position)) > 0; position += n)
			hash.update(chunk.subarray(0, n));
		return hash.digest("hex");
	} finally {
		closeSync(fd);
	}
}
/**
 * What a backup's DEST.results may be removed as: exactly what ResultStore.copyTo writes into it, `<sha256>`
 * directories holding at most a regular `data` file whose bytes hash to that name, and the store's own
 * `<sha256>.tmp-XXXXXX` directories (a killed write) holding at most a regular `data` file. Undefined when it
 * holds anything else (another name, a symlink, a special file, a nested directory, other bytes) or cannot be
 * read: such a DEST.results is never touched.
 */
function backupResultsRemoval(resultsPath: string): { files: string[]; directories: string[] } | undefined {
	const files: string[] = [];
	const directories: string[] = [];
	try {
		for (const name of readdirSync(resultsPath)) {
			const published = BLOB_NAME.test(name);
			if (!published && !BLOB_TEMP.test(name)) return undefined;
			const directory = join(resultsPath, name);
			if (!lstatSync(directory).isDirectory()) return undefined;
			const entries = readdirSync(directory);
			if (entries.some((entry) => entry !== "data")) return undefined;
			if (entries.length === 1) {
				const data = join(directory, "data");
				if (!regularFile(data) || (published && fileSha256(data) !== name)) return undefined;
				files.push(data);
			}
			directories.push(directory);
		}
	} catch {
		return undefined;
	}
	return { files, directories };
}
/**
 * Removes a backup's own DEST.results one entry at a time (files, then each directory, then DEST.results,
 * never recursively), only when backupResultsRemoval proves every entry; false (nothing foreign removed)
 * otherwise, also when something appears meanwhile.
 */
function removeBackupResults(resultsPath: string): boolean {
	const removal = backupResultsRemoval(resultsPath);
	if (!removal) return false;
	try {
		for (const file of removal.files) unlinkSync(file);
		for (const directory of removal.directories) rmdirSync(directory);
		rmdirSync(resultsPath);
		return true;
	} catch {
		return false;
	}
}
function removeBackupStaging(staging: string): void {
	for (const name of BACKUP_STAGING_FILES) rmSync(join(staging, name), { force: true });
	// Fails on anything this tool did not write: that is left in place and named by the next retry.
	rmdirSync(staging);
}
/**
 * Leftovers of killed backups to this destination. A dead backup's own staging directory is removed, and so
 * is the DEST.results it recorded creating when DEST itself was never published (DEST absent, no publish
 * intent), entry by entry and only when it holds nothing but the blobs backup() writes. Anything else that may
 * be such a leftover (a staging directory without an intact record or of a possibly live process, a
 * DEST.results whose creation was intended but not recorded, that holds anything else, or whose DEST was
 * published and then moved away) is never touched: the backup is refused with BACKUP_LEFTOVER naming exactly
 * those paths.
 */
function recoverBackupLeftovers(destination: string, resultsPath: string): void {
	const parent = dirname(destination);
	const prefix = `${basename(destination)}.backup-`;
	let names: string[];
	try {
		names = readdirSync(parent);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const named: string[] = [];
	let moved = false;
	for (const name of names.sort()) {
		if (!name.startsWith(prefix) || !BACKUP_TOKEN.test(name.slice(prefix.length))) continue;
		const staging = join(parent, name);
		const results = fileIdentity(resultsPath);
		const unpublished = results !== undefined && fileIdentity(destination) === undefined;
		if (!deadBackupStaging(staging, name.slice(prefix.length), destination)) {
			if (unpublished && regularFile(join(staging, BACKUP_RESULTS_INTENT)) && !named.includes(resultsPath)) named.push(resultsPath);
			named.push(staging);
			continue;
		}
		if (unpublished) {
			let recorded: string | undefined;
			try {
				recorded = readFileSync(join(staging, BACKUP_RESULTS_OWNER), "utf8");
			} catch {}
			if (recorded === results) {
				const published = existsSync(join(staging, BACKUP_PUBLISH_INTENT));
				moved ||= published;
				if (published || !removeBackupResults(resultsPath)) {
					if (!named.includes(resultsPath)) named.push(resultsPath);
					named.push(staging);
					continue;
				}
			} else if (existsSync(join(staging, BACKUP_RESULTS_INTENT))) {
				if (!named.includes(resultsPath)) named.push(resultsPath);
				named.push(staging);
				continue;
			}
		}
		removeBackupStaging(staging);
	}
	if (named.length > 0)
		throw new FleetError(
			"BACKUP_LEFTOVER",
			`backup_leftover: an interrupted or running backup to this destination left paths this tool cannot prove it may remove${moved ? `; ${resultsPath} may hold the results of a published backup whose database was moved away: keep it with that database (move it, do not delete it)` : ""}; make sure no backup is running, then remove exactly ${JSON.stringify(named)}`,
		);
}
/**
 * The migration ladder owns PRAGMA user_version: it is the ladder version and
 * nothing else, and fleet_meta.schema_version always equals it. This build
 * opens exactly these versions and refuses every other value, read-only
 * included, before it changes any file.
 *   1  legacy layout; a writable open upgrades it to 2.
 *   2  archived-phase fence (production 52374c9).
 *   3  fleet_features: must-understand format capabilities. Applied only in
 *      the write transaction that commits the first externalised result row,
 *      and only while the operator switch (below) is on, so a database without
 *      externalised results stays at 2 and older code keeps opening it.
 * Later format capabilities are rows in fleet_features and never move
 * user_version; only a real layout change adds a ladder step.
 *
 * The operator switch is the single row of RESULT_SWITCH_TABLE, an additive
 * table that ladder-v2 code ignores. `results enable --confirm-one-way --reason`
 * creates it; `results disable --reason` drops it. Enabling changes no ladder
 * version: it only permits the one-way step, which then happens in the
 * transaction of the first save or migration that externalises a row. While
 * the switch is off every new result is stored inline; rows already
 * externalised stay externalised and readable (the fence is never removed).
 */
const LEGACY_VERSION = 1;
const ARCHIVE_VERSION = 2;
const FEATURES_VERSION = 3;
export const RESULT_STORE_FEATURE = "result-store-v1";
const KNOWN_FEATURES: ReadonlySet<string> = new Set([RESULT_STORE_FEATURE]);
const RESULT_STORE_OFF_MESSAGE =
	"Result externalisation is off; an operator turns it on with `results enable --confirm-one-way --reason TEXT` (the first externalised row then moves the database to ladder v3, one-way)";
/** Operator switch for externalising new results; present = on. Never read by ladder-v2 code. */
const RESULT_SWITCH_TABLE = "result_externalisation";
/** Part of result-store-v1: no writer (older code included) can store a result in both forms. */
const RESULT_FORM_TRIGGERS = ["INSERT", "UPDATE OF data"]
	.map(
		(event) => `CREATE TRIGGER IF NOT EXISTS result_form_fence_${event === "INSERT" ? "insert" : "update"} BEFORE ${event} ON tasks
		WHEN json_type(NEW.data,'$.resultExternal') IS NOT NULL AND json_type(NEW.data,'$.resultManifest') IS NOT NULL
		BEGIN SELECT RAISE(ABORT,'Result stored both inline and externalised'); END;`,
	)
	.join("\n");
const failureSources = [
	"Fleet.start.prepare",
	"Fleet.start.connect",
	"Fleet.start.create",
	"Fleet.start.authority",
	"Fleet.start.prompt",
	"Fleet.inspect.connect",
	"Fleet.inspect.read_turn",
	"Fleet.inspect.list_questions",
	"Fleet.inspect.read_execution",
	"Fleet.answer.submit",
	"Fleet.cancel.abort",
	"Fleet.cancel.close",
] as const;
export type FailureContext = {
	source: (typeof failureSources)[number];
	errorType: "transport_error" | "unclassified";
	certainty?: "before_send" | "unknown";
	operationKind?:
		| "prepare"
		| "create"
		| "prompt"
		| "answer"
		| "cancel"
		| "cancel-close";
	operationId?: string;
	operationKey?: string;
	payloadDigest?: string;
};
function safeFailureContext(context?: FailureContext): Record<string, Json> {
	const safe: Record<string, Json> = {};
	if (!context || !failureSources.includes(context.source)) return safe;
	if (!["transport_error", "unclassified"].includes(context.errorType))
		return safe;
	safe.source = context.source;
	safe.errorType = context.errorType;
	if (
		context.errorType === "transport_error" &&
		(context.certainty === "before_send" || context.certainty === "unknown")
	)
		safe.certainty = context.certainty;
	if (
		context.operationKind &&
		[
			"prepare",
			"create",
			"prompt",
			"answer",
			"cancel",
			"cancel-close",
		].includes(context.operationKind)
	) {
		safe.operationKind = context.operationKind;
		for (const key of ["operationId", "operationKey", "payloadDigest"] as const)
			if (typeof context[key] === "string") safe[key] = context[key]!;
	}
	return safe;
}
const durationBounds = [1, 10, 100, 1000, 10000];
type DurationOperation = "enqueue_to_admission" | "admission" | "reconcile";
type DurationOutcome =
	| "admission_start"
	| "reserved"
	| "rejected"
	| "failed"
	| "applied"
	| "stale"
	| "unknown";
/** Claims whose send carries source/archive bytes, session-creation arguments or a prompt: new work for the node. */
const SEND_CLAIM_KINDS: ReadonlySet<string> = new Set(["prepare", "create", "approval-attach", "prompt"]);
/** Post-execution verifier claims that are released when their request provably never reached the node. */
const RELEASABLE_CLAIM_KINDS: ReadonlySet<string> = new Set(["verify-test", "result-test"]);
// Bounded node diagnostic vocabulary. node_refused = proven before_send; node_failed = unknown.
const nodePairs =
	"unsafe_path:unsafe_entry|nested_repository:git_entry|identity_mismatch:identity|root_denied:allowlist|workspace_missing:workspace|output_limit:bytes|timeout:deadline|git_failed:git_exit|invalid_request:request|internal:exception:[a-f0-9-]{36}";
const nodeFailureCode = new RegExp(
	`^(?:node_refused:(?:${nodePairs})|node_failed:(?:${nodePairs}|executed_reply_failed:reply:[a-f0-9-]{36}|refused:legacy_unspecified))$`,
);
/** The typed code of a bounded node refusal reply. */
export function refusalCode(refusal: any): string {
	return `node_refused:${refusal?.error}:${refusal?.detail}${refusal?.correlationId ? ":" + refusal.correlationId : ""}`;
}
const preparationReevaluationOutcomes = new Set(["still_refused", "unavailable"]);
const resultValidationCodes = new Set([
	"RESULT_BINDING",
	"RESULT_DIGEST",
	"RESULT_HEAD",
	"RESULT_PRODUCER",
	"RESULT_SCHEMA",
	"RESULT_PATH",
	"RESULT_STATUS",
	"RESULT_EXCLUSIONS",
	"RESULT_COMPLETENESS",
	"RESULT_IGNORED",
	"TEST_EVIDENCE",
	"VERIFICATION_CONFLICT",
]);
const observableRefusalCodes = new Set([
	...resultValidationCodes,
	"KEY_CONFLICT",
	"CANCEL_PENDING",
	"UNKNOWN_EXECUTION",
	"AUTHORITY_CONFLICT",
	"READ_ONLY",
	"INVALID_INPUT",
	"NOT_FOUND",
	"STORE_ERROR",
	"NO_HELD_ATTEMPT",
	"NO_ATTEMPT",
	"NO_SESSION",
	"NO_TURN",
	"NOT_TERMINAL",
	"ALREADY_TERMINAL",
	"OPERATION_CONFLICT",
	"RESERVED_OPERATION",
	"SESSION_CONFLICT",
	"TURN_CONFLICT",
	"EVENT_CONFLICT",
	"POLL_CONFLICT",
	"POLL_LIMIT",
	"WORKSPACE_CONFLICT",
	"CANCEL_UNSUPPORTED",
	"CANCEL_BLOCKED",
	"CANCEL_UNKNOWN",
	"CANCEL_UNCONFIRMED",
	"ANSWER_PENDING",
	"DISPATCH_DISABLED",
]);
/** The claim payload of an operator `run` start on the task's current attempt (its owner lease is separate). */
export function operatorRunPayload(task: TaskRecord): Json {
	return { inputDigest: task.inputDigest, nodeId: task.nodeId!, attemptId: task.attemptId! };
}
/** Digest an operator quotes to accept an incomplete export (task, attempt, result, exclusions). */
export function exportReviewDigest(subject: Json): string {
	return digest({ kind: "fleet-export-review-v1", subject });
}
/**
 * The passing result-test receipt held with a pending export review: the receipt-less claim's
 * `held`, bound by the review's `resultTestDigest`. It is held once, outside the task row
 * (review fx-6f923f88 F3); anything that does not match is no receipt.
 */
export function heldResultTest(task: TaskRecord, operation: OperationIntent | undefined): Json | undefined {
	const bound = task.result?.exportIncomplete?.resultTestDigest;
	return operation !== undefined && operation.receipt === undefined && operation.held !== undefined && bound !== undefined && digest(operation.held) === bound ? operation.held : undefined;
}
/**
 * Export completeness of the stored result, recomputed from the stored manifest
 * and its retained result-test receipt. Store-level defense in depth: a review
 * subject or verification must describe exactly this, never a caller value.
 */
function storedExport(task: TaskRecord, resultTest: OperationIntent | undefined) {
	const stored = task.resultManifest as any;
	// A passing verification held with the export review (review fx-093cc54b F1, see Fleet).
	const proof = (resultTest?.receipt ?? heldResultTest(task, resultTest)) as any;
	const retained = !proof && stored.status === "not_run" && stored.tests.length === 0 ? (task.testReceipt as any) : undefined;
	const test = proof?.test ?? retained;
	const effective = test ? { ...stored, tests: [test], status: test.exit === 0 ? "verified" : "tests_failed" } : stored;
	const legacy = stored.exclusions === undefined && stored.exportComplete === undefined;
	const observed = proof?.observedExclusions;
	const state: { completeness: string; exclusions: Json } = !legacy
		? stored.exportComplete === true ? { completeness: "complete", exclusions: [] } : { completeness: "incomplete", exclusions: stored.exclusions }
		: Array.isArray(observed) ? (observed.length ? { completeness: "incomplete", exclusions: observed } : { completeness: "complete", exclusions: [] }) : { completeness: "unknown", exclusions: null };
	return { ...state, artifactSchema: legacy ? "legacy-v1" : "exclusions-v1", manifestDigest: digest(effective), status: effective.status as string };
}
function subjectDescribesStored(subject: Record<string, Json>, task: TaskRecord, resultTest: OperationIntent | undefined): boolean {
	if (task.resultManifest === undefined) return false;
	const expected = storedExport(task, resultTest);
	return (
		Object.keys(subject).sort().join(",") === "artifactSchema,attemptId,completeness,exclusions,manifestDigest,taskId" &&
		expected.status === "verified" &&
		expected.completeness !== "complete" &&
		subject.manifestDigest === expected.manifestDigest &&
		subject.artifactSchema === expected.artifactSchema &&
		subject.completeness === expected.completeness &&
		canonicalJson(subject.exclusions) === canonicalJson(expected.exclusions)
	);
}
/** Exact binding for a verifier added after immutable artifact collection. */
export function resultTestBinding(task: TaskRecord, argv: string[]): Json {
	demand(task.resultManifest && task.workspace && task.sessionId && task.turnId, "RESULT_NOT_READY", "Original collected execution required");
	demand(Array.isArray(argv) && argv.length > 0 && typeof argv[0] === "string" && argv[0].length > 0 && argv.every(arg => typeof arg === "string" && !arg.includes("\0")), "INVALID_INPUT", "Explicit verifier argv required");
	return { argv, manifestDigest: digest(task.resultManifest), workspaceDigest: digest(task.workspace), sessionId: task.sessionId, turnId: task.turnId };
}
/** The fresh listing an operator release was decided on (never a gone session). */
export type OperatorReleaseListing =
	| { kind: "exact_live"; indexSeq: number; activity: string | null }
	| { kind: "exact_unproven"; indexSeq: number; live: boolean | null; terminal: boolean | null; activity: string | null }
	| { kind: "foreign_incarnation"; indexSeq: number }
	| { kind: "unverifiable_without_authority"; indexSeq: number; live: boolean | null; activity: string | null }
	| { kind: "unavailable"; error: string };
/** What each disposition records, and what it does not: an operator record, never Fleet verification or success. */
export const DISPOSITION_STATEMENT: Readonly<Record<DispositionKind, string>> = {
	deployed: "Operator record: the operator states this work landed in the recorded commit. Fleet cannot see the code repository and verified neither the commit, the result nor any deployment. Not succeeded.",
	superseded: "Operator record: a later task supersedes this one; its result is discarded unverified. Not succeeded.",
	"review-recorded": "Operator record of a review verdict; nothing to deploy. Fleet verified nothing. Not succeeded.",
	discarded: "Operator record: discarded unverified (for example a rehearsal). Not succeeded.",
};
export const DISPOSITION_KINDS = Object.keys(DISPOSITION_STATEMENT) as DispositionKind[];
/** Upper bounds of operator-supplied disposition text (characters). */
export const DISPOSITION_LIMITS = { reason: 2000, subject: 500, actor: 200, taskId: 200 } as const;
/** Upper bounds of a queue withdrawal's operator text (characters). */
export const WITHDRAWAL_LIMITS = { reason: 200, actor: 200 } as const;
const dispositionFields: Readonly<Record<DispositionKind, readonly string[]>> = {
	deployed: ["commit"],
	superseded: ["supersededBy"],
	"review-recorded": ["subject", "verdict"],
	discarded: [],
};
function boundedText(value: unknown, limit: number): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= limit && !value.includes("\0");
}
/**
 * The exact accepted form of a disposition request (DISPOSE_INPUT otherwise): exactly the fields of its
 * kind, bounded text, a 7-40 hex commit (stored lower-case; recorded, never verified).
 */
export function normaliseDisposition(value: unknown): DispositionRequest {
	demand(value !== null && typeof value === "object" && !Array.isArray(value), "DISPOSE_INPUT", "Disposition request object required");
	const request = value as Record<string, unknown>;
	const kind = request.kind as DispositionKind;
	demand(typeof kind === "string" && Object.hasOwn(dispositionFields, kind), "DISPOSE_INPUT", "Disposition kind must be deployed, superseded, review-recorded or discarded");
	const allowed = new Set(["kind", "reason", "nodeRetired", ...dispositionFields[kind]]);
	demand(Object.keys(request).every((key) => allowed.has(key) && request[key] !== undefined), "DISPOSE_INPUT", "Only the fields of this disposition kind are accepted");
	demand(dispositionFields[kind].every((key) => Object.hasOwn(request, key)), "DISPOSE_INPUT", "Every field of this disposition kind is required");
	demand(boundedText(request.reason, DISPOSITION_LIMITS.reason), "DISPOSE_INPUT", "A nonempty reason of at most 2000 characters is required");
	if (Object.hasOwn(request, "nodeRetired"))
		demand(boundedText(request.nodeRetired, DISPOSITION_LIMITS.reason), "DISPOSE_INPUT", "A nonempty node-retired reason of at most 2000 characters is required");
	if (kind === "deployed")
		demand(typeof request.commit === "string" && /^[0-9a-fA-F]{7,40}$/.test(request.commit), "DISPOSE_INPUT", "--commit must be 7-40 hexadecimal characters");
	if (kind === "superseded") demand(boundedText(request.supersededBy, DISPOSITION_LIMITS.taskId), "DISPOSE_INPUT", "--by must name a task");
	if (kind === "review-recorded") {
		demand(boundedText(request.subject, DISPOSITION_LIMITS.subject), "DISPOSE_INPUT", "A nonempty subject of at most 500 characters is required");
		demand(request.verdict === "clean" || request.verdict === "not-clean", "DISPOSE_INPUT", "--verdict must be clean or not-clean");
	}
	return {
		kind,
		reason: request.reason as string,
		...(kind === "deployed" ? { commit: (request.commit as string).toLowerCase() } : {}),
		...(kind === "superseded" ? { supersededBy: request.supersededBy as string } : {}),
		...(kind === "review-recorded" ? { subject: request.subject as string, verdict: request.verdict as "clean" | "not-clean" } : {}),
		...(Object.hasOwn(request, "nodeRetired") ? { nodeRetired: request.nodeRetired as string } : {}),
	};
}
export const OPERATOR_RELEASE_STATEMENT = "Released by operator: the session was NOT observed gone and may still be running on the node. It stays reported as possibly running until a later fresh listing shows it gone.";
export type ResourceReturnStatus =
	| { state: "returned"; observedGone: true; observed: string; afterOperatorRelease: boolean }
	| { state: "released_by_operator_unconfirmed"; observedGone: false; possiblyRunningOnNode: true; statement: string; operator: string; reason: string; nodeId: string | null; sessionId: string | null; at: string | null };
/** The CLI listing summary of a stored result, read without its body (see taskListing). */
export type ResultListing =
	| { stored: "inline" | "external"; digest: string; status?: Json; files?: number; tests?: number }
	/** A falsy manifest value (null, false, 0, ""): listed as the value itself, as for a full task. */
	| { stored: "inline" | "external"; value: Json };
export class FleetStore {
	private readonly results: ResultStore;
	/** Stored form of manifests this instance decoded or externalised; reused only while the digest is unchanged. */
	private readonly externalised = new WeakMap<object, ExternalManifest>();
	private readonly db: Database;
	private readonly readOnly: boolean;
	private readonly enqueueOrigins = new Map<string, number>();
	private readonly durationHistograms = new Map<
		string,
		{
			operation: DurationOperation;
			outcome: DurationOutcome;
			count: number;
			sumMs: number;
			buckets: number[];
		}
	>();
	private telemetryFailures = 0;
	private missingEnqueueOrigins = 0;
	private evictedEnqueueOrigins = 0;
	private durationNoops = 0;
	private idempotentReuses = 0;
	private operationClaimsSuppressed = 0;
	readonly globalCap: number;
	readonly deferTerminalRelease: boolean;
	constructor(
		dbPath: string,
		globalCap = 2,
		options: { readOnly?: boolean; deferTerminalRelease?: boolean } = {},
	) {
		text(dbPath);
		positiveCap(globalCap);
		demand(
			options !== null &&
				typeof options === "object" &&
				(options.readOnly === undefined ||
					typeof options.readOnly === "boolean"),
			"INVALID_INPUT",
			"readOnly must be boolean",
		);
		this.readOnly = options.readOnly === true;
		demand(options.deferTerminalRelease === undefined || typeof options.deferTerminalRelease === "boolean", "INVALID_INPUT", "deferTerminalRelease must be boolean");
		this.deferTerminalRelease = options.deferTerminalRelease === true;
		this.results = new ResultStore(`${dbPath}.results`, { readOnly: this.readOnly });
		this.globalCap = globalCap;
		demand(
			dbPath !== ":memory:",
			"INVALID_INPUT",
			"A durable local database path is required",
		);
		if (!this.readOnly)
			mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
		const checkFile = (path: string, required = false) => {
			try {
				const stat = lstatSync(path);
				demand(
					stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1,
					"UNSAFE_DB_PATH",
					"Database files must be regular unshared local files",
				);
			} catch (error) {
				if (required && (error as NodeJS.ErrnoException).code === "ENOENT")
					throw new FleetError(
						"UNSAFE_DB_PATH",
						"Existing database file required",
					);
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		};
		for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`])
			checkFile(path, this.readOnly && path === dbPath);
		if (!this.readOnly && !existsSync(dbPath)) {
			try {
				closeSync(openSync(dbPath, "wx", 0o600));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		checkFile(dbPath);
		// A real readonly connection retains committed WAL visibility. SQLite may
		// still use SHM/read locks; immutable URIs would incorrectly hide live WAL.
		this.db = new Database(
			dbPath,
			this.readOnly
				? { readonly: true, create: false, strict: true }
				: { strict: true },
		);
		try {
			this.db.exec("PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;");
			if (this.readOnly) this.db.exec("PRAGMA query_only=ON;");
			// L2: the whole format fence is validated in one read transaction before
			// this process changes any file (no chmod, no journal-mode change).
			// L1: one snapshot, so a fence committing concurrently is seen either
			// entirely or not at all.
			this.db.transaction(() => this.inspectFormat()).deferred();
			if (this.readOnly) return;
			chmodSync(dbPath, 0o600);
			this.db.exec(
				"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;",
			);
			try {
				// Re-read under the write lock: another process may have upgraded or
				// fenced the database since the snapshot above.
				const locked = this.inspectFormat();
				if (locked === LEGACY_VERSION) {
					this.db.exec(`ALTER TABLE fleet_meta RENAME TO fleet_meta_v1;
					CREATE TABLE fleet_meta (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version=2), global_cap INTEGER NOT NULL CHECK(global_cap>0));
					INSERT INTO fleet_meta SELECT id,2,global_cap FROM fleet_meta_v1;
					DROP TABLE fleet_meta_v1;`);
				}
				this.db.exec(`
          CREATE TABLE IF NOT EXISTS fleet_meta (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version=2), global_cap INTEGER NOT NULL CHECK(global_cap>0));
          CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, caller TEXT NOT NULL, request_key TEXT NOT NULL, input_digest TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(caller,request_key));
          CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), attempt_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(attempt_id,kind));
          CREATE TABLE IF NOT EXISTS receipts (event_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), data TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS audit (sequence INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, kind TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS audit_global_kind ON audit(kind) WHERE task_id IS NULL;
          CREATE TRIGGER IF NOT EXISTS archived_phase_fence BEFORE UPDATE OF data ON tasks
          WHEN json_extract(OLD.data,'$.phase')='archived' AND json_extract(NEW.data,'$.phase') IS NOT 'archived'
          BEGIN SELECT RAISE(ABORT,'Archived phase is immutable'); END;
          CREATE TABLE IF NOT EXISTS resource_return_leases (node_id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS resource_return_node_blocks (node_id TEXT PRIMARY KEY, data TEXT NOT NULL);
        `);
				this.db
					.query("INSERT OR IGNORE INTO fleet_meta VALUES (1,2,?)")
					.run(globalCap);
				// Opening only ever reaches ladder v2; v3 is never set here.
				const target = locked === FEATURES_VERSION ? FEATURES_VERSION : ARCHIVE_VERSION;
				this.validateMetadata(target);
				this.db.exec(
					locked === target
						? "PRAGMA application_id=1195789396; COMMIT;"
						: `PRAGMA application_id=1195789396; PRAGMA user_version=${target}; COMMIT;`,
				);
			} catch (error) {
				try {
					if (this.db.inTransaction) this.db.exec("ROLLBACK");
				} catch {}
				throw error;
			}
			this.secureFiles(dbPath);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}
	private secureFiles(path: string): void {
		for (const file of [path, `${path}-wal`, `${path}-shm`])
			if (existsSync(file)) chmodSync(file, 0o600);
	}
	private validateMetadata(expectedVersion: number): void {
		const meta = this.db
			.query<{ schema_version: number; global_cap: number }, []>(
				"SELECT schema_version,global_cap FROM fleet_meta WHERE id=1",
			)
			.get();
		demand(
			meta?.schema_version === expectedVersion && meta.global_cap === this.globalCap,
			"SCHEMA_VERSION",
			"Database schemaVersion or global cap differs from configuration",
		);
	}
	private userVersion(): number {
		return this.db
			.query<{ user_version: number }, []>("PRAGMA user_version")
			.get()!.user_version;
	}
	private hasFeatureTable(): boolean {
		return Boolean(
			this.db
				.query(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='fleet_features'",
				)
				.get(),
		);
	}
	/** Every recorded capability must be one this build understands (must-understand). */
	private validateFeatures(): string[] {
		const features = this.db
			.query<{ name: unknown }, []>("SELECT name FROM fleet_features ORDER BY name")
			.all()
			.map((row) => String(row.name));
		const unknown = features.filter((name) => !KNOWN_FEATURES.has(name));
		demand(
			unknown.length === 0,
			"SCHEMA_VERSION",
			`Database requires format features this build does not support: ${unknown.join(", ").slice(0, 200)}`,
		);
		return features;
	}
	/**
	 * Validates the ladder version, application id, fleet_meta and the format
	 * fence. Reads only; callers run it inside one read or write transaction so
	 * every value comes from the same snapshot. Returns the ladder version
	 * (0 only for a new, empty database opened writable).
	 */
	private inspectFormat(): number {
		const version = this.userVersion();
		demand(
			version === LEGACY_VERSION ||
				version === ARCHIVE_VERSION ||
				version === FEATURES_VERSION ||
				(!this.readOnly && version === 0),
			"SCHEMA_VERSION",
			"Unsupported database schemaVersion",
		);
		const tables = this.db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
			)
			.all();
		// Ladder v3 and the fence table exist together or not at all.
		const features = tables.some((table) => table.name === "fleet_features");
		demand(
			features === (version === FEATURES_VERSION),
			"SCHEMA_VERSION",
			features
				? "Unsupported database schemaVersion: a format fence table below ladder version 3"
				: "Unsupported database schemaVersion: ladder version 3 requires the format fence table",
		);
		const applicationId = this.db
			.query<{ application_id: number }, []>("PRAGMA application_id")
			.get()!.application_id;
		// A fresh file, or one that only holds the node-health sidecar (opened first on a shared path).
		demand(
			applicationId === 0x47464c54 ||
				(!this.readOnly &&
					applicationId === 0 &&
					version === 0 &&
					tables.every((table) => NODE_HEALTH_TABLE.test(table.name))),
			"SCHEMA_VERSION",
			"Refusing an unrelated database",
		);
		if (features && this.validateFeatures().includes(RESULT_STORE_FEATURE))
			demand(
				this.hasResultFormTriggers(),
				"SCHEMA_VERSION",
				"Unsupported database schemaVersion: the result-store format requires its row-form triggers",
			);
		if (version !== 0) this.validateMetadata(version);
		return version;
	}
	/**
	 * Ladder step v2 -> v3 plus the result-store capability row and its row-form
	 * triggers, in the caller's write transaction. Only encodeTask calls it, in
	 * the transaction that commits the first externalised row, and only while
	 * the operator switch is on: opening, listing, enabling, inline saves and
	 * dry-runs never move the ladder. fleet_meta is rebuilt because its CHECK
	 * pins the version (as the v1 -> v2 step does).
	 */
	private stepResultStoreFormat(): void {
		demand(
			!this.readOnly && this.db.inTransaction,
			"STORE_ERROR",
			"The format fence is set only under the write lock",
		);
		const version = this.userVersion();
		if (version === ARCHIVE_VERSION) {
			demand(
				!this.hasFeatureTable(),
				"SCHEMA_VERSION",
				"Unsupported database schemaVersion: a format fence table below ladder version 3",
			);
			this.validateMetadata(ARCHIVE_VERSION);
			this.db.exec(`ALTER TABLE fleet_meta RENAME TO fleet_meta_v2;
				CREATE TABLE fleet_meta (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version=3), global_cap INTEGER NOT NULL CHECK(global_cap>0));
				INSERT INTO fleet_meta SELECT id,3,global_cap FROM fleet_meta_v2;
				DROP TABLE fleet_meta_v2;
				CREATE TABLE fleet_features (name TEXT PRIMARY KEY NOT NULL CHECK(length(name) BETWEEN 1 AND 64)) WITHOUT ROWID;
				PRAGMA user_version=3;`);
		} else
			demand(
				version === FEATURES_VERSION && this.hasFeatureTable(),
				"SCHEMA_VERSION",
				"Unsupported database schemaVersion",
			);
		this.validateMetadata(FEATURES_VERSION);
		// L2: a row can never hold both forms, whichever process writes it. A
		// process of older code that opened the database before this step
		// checks the version only at open; these triggers refuse its write of
		// an inline result onto an externalised row (and any other writer's).
		this.db.exec(RESULT_FORM_TRIGGERS);
		if (!this.validateFeatures().includes(RESULT_STORE_FEATURE))
			this.db.query("INSERT INTO fleet_features(name) VALUES (?)").run(RESULT_STORE_FEATURE);
	}
	/** The operator switch row, read in the caller's snapshot; undefined = off. */
	private resultSwitch(): { enabledAt: string; enabledBy: string; reason: string } | undefined {
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(RESULT_SWITCH_TABLE)) return undefined;
		const row = this.db
			.query<{ enabled_at: string; enabled_by: string; reason: string }, []>(
				`SELECT enabled_at, enabled_by, reason FROM ${RESULT_SWITCH_TABLE} WHERE id=1`,
			)
			.get();
		return row ? { enabledAt: row.enabled_at, enabledBy: row.enabled_by, reason: row.reason } : undefined;
	}
	/** The switch as committed now (one short read snapshot). */
	private externalisationOn(): boolean {
		return this.db.inTransaction
			? this.resultSwitch() !== undefined
			: this.db.transaction(() => this.resultSwitch() !== undefined).deferred();
	}
	private hasResultFormTriggers(): boolean {
		return (
			this.db
				.query<{ n: number }, []>(
					"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='tasks' AND name IN ('result_form_fence_insert','result_form_fence_update')",
				)
				.get()!.n === 2
		);
	}
	/** Committed fences are never removed, so a fence seen outside a transaction is cached. */
	private resultFenceCommitted = false;
	/** True when externalised rows are valid here: ladder v3 with the result-store capability (and only known ones). */
	private resultFenced(): boolean {
		if (this.resultFenceCommitted) return true;
		const read = () =>
			this.userVersion() === FEATURES_VERSION &&
			this.hasFeatureTable() &&
			this.validateFeatures().includes(RESULT_STORE_FEATURE);
		// One snapshot (L1): inside the caller's transaction, or a short read transaction.
		const fenced = this.db.inTransaction ? read() : this.db.transaction(read).deferred();
		if (fenced && !this.db.inTransaction) this.resultFenceCommitted = true;
		return fenced;
	}
	private audit(
		kind: string,
		data: Json,
		taskId?: string,
		knownTask?: TaskState,
	): void {
		// Only facts known at this event are retained. Never enrich historical
		// events from a later task row or infer a hub epoch from endpoint state.
		// Attribution needs row metadata only: the result is never read here.
		const task = knownTask ?? (taskId ? this.taskState(taskId) : undefined);
		const attributes: Record<string, Json> = {};
		if (taskId) attributes.taskId = taskId;
		if (task) {
			attributes.inputDigest = task.inputDigest;
			for (const key of ["attemptId", "nodeId", "sessionId", "turnId"] as const)
				if (task[key]) attributes[key] = task[key]!;
		}
		const value = data as Record<string, Json>;
		if (["unknown", "stale_poll_failure", "abandoned_poll", "cancel_unknown"].includes(kind))
			Object.assign(
				attributes,
				this.failureAttributes(value.failure as FailureContext | undefined),
			);
		for (const key of [
			"nodeId",
			"inputDigest",
			"payloadDigest",
			"operationId",
			"operationKey",
		])
			if (typeof value[key] === "string") attributes[key] = value[key]!;
		if (kind === "operation_intent") {
			attributes.operationId = value.id!;
			attributes.operationKey = value.key!;
			attributes.payloadDigest = value.digest!;
		}
		if (kind === "observation" || kind === "stale_poll") {
			attributes.receiptEventId = value.eventId!;
			attributes.receiptDigest = value.digest!;
		}
		if (
			["workspace_recorded", "result_saved", "verification_receipt"].includes(
				kind,
			)
		)
			attributes.contentDigest = value.digest!;
		this.db
			.query("INSERT INTO audit(task_id,kind,at,data) VALUES (?,?,?,?)")
			.run(
				taskId ?? null,
				kind,
				new Date().toISOString(),
				canonicalJson({
					...value,
					observability: { version: 1, attributes },
				}),
			);
	}
	/** False for a --read-only store: observation paths then skip progress reads they could not record. */
	get writable(): boolean {
		return !this.readOnly;
	}
	/** One-way local control, not a remote fence or proof about older snapshots. */
	dispatchStatus() {
		const disabled = !!this.db
			.query<{ sequence: number }, []>(
				"SELECT sequence FROM audit WHERE task_id IS NULL AND kind='rollback_dispatch_disabled' LIMIT 1",
			)
			.get();
		return Object.freeze({
			disabled,
			scope: "local_admission_and_new_effect_claims_only" as const,
			preexistingClaims: "held_not_cancelled_or_retired" as const,
			remoteFence: false as const,
			olderSnapshotsAndWriters: "not_proven_safe" as const,
		});
	}
	enterRollback() {
		return this.transaction("enterRollback", undefined, () => {
			if (!this.dispatchStatus().disabled)
				this.audit("rollback_dispatch_disabled", {
					scope: "local_admission_and_new_effect_claims_only",
				});
			return this.dispatchStatus();
		});
	}
	/** Preflight for routes which read before claiming; claims also check atomically. */
	assertDispatchEnabled(): void {
		demand(
			!this.dispatchStatus().disabled,
			"DISPATCH_DISABLED",
			"Local rollback suppresses new admission and effect claims; existing operations remain held",
		);
	}
	private clock(): number | undefined {
		try {
			const now = performance.now();
			if (Number.isFinite(now) && now >= 0) return now;
		} catch {
			/* Exposed as a bounded diagnostic, never a primary failure. */
		}
		this.telemetryFailures++;
		return undefined;
	}
	private duration(
		operation: DurationOperation,
		outcome: DurationOutcome,
		start: number | undefined,
		completedAt?: number,
	): void {
		if (start === undefined) return;
		try {
			const end = completedAt ?? this.clock();
			if (end === undefined) return;
			const elapsed = end - start;
			if (!Number.isFinite(elapsed) || elapsed < 0) {
				this.telemetryFailures++;
				return;
			}
			const key = operation + ":" + outcome;
			const histogram = this.durationHistograms.get(key) ?? {
				operation,
				outcome,
				count: 0,
				sumMs: 0,
				buckets: durationBounds.map(() => 0).concat(0),
			};
			if (
				!Number.isFinite(histogram.sumMs + elapsed) ||
				!Number.isSafeInteger(histogram.count + 1)
			) {
				this.telemetryFailures++;
				return;
			}
			histogram.count++;
			histogram.sumMs += elapsed;
			for (let i = 0; i < durationBounds.length; i++)
				if (elapsed <= durationBounds[i]!)
					histogram.buckets[i] = histogram.buckets[i]! + 1;
			histogram.buckets[durationBounds.length] =
				histogram.buckets[durationBounds.length]! + 1;
			this.durationHistograms.set(key, histogram);
		} catch {
			this.telemetryFailures++;
		}
	}
	/** Start/finish are instance-local monotonic instrumentation, never durable authority. */
	beginReconcileTiming(): number | undefined {
		return this.clock();
	}
	noteTelemetryFailure(): void {
		this.telemetryFailures++;
	}
	finishReconcileTiming(
		start: number | undefined,
		outcome: "applied" | "stale" | "unknown" | "failed",
	): void {
		if (!["applied", "stale", "unknown", "failed"].includes(outcome)) {
			this.telemetryFailures++;
			return;
		}
		this.duration("reconcile", outcome, start);
	}
	recordResultValidationRejected(taskId: string, code: string, diagnostic?: FailureDiagnostic): void {
		demand(!this.readOnly, "READ_ONLY", "Store is read-only");
		const nodeFailure = nodeFailureCode.test(code);
		if (!resultValidationCodes.has(code) && !nodeFailure) return;
		try {
			this.transaction("resultValidation", taskId, () => {
				this.audit(
					nodeFailure ? "node_operation_failure" : "result_validation_rejected",
					{ code, certainty: nodeFailure ? (code.startsWith("node_refused:") ? "before_send" : "unknown") : "local_validation", ...this.diagnosticData(diagnostic) },
					taskId,
				);
			});
		} catch {
			this.telemetryFailures++;
		}
	}
	private transaction<T>(
		action: string,
		taskId: string | undefined,
		body: () => T,
		failureContext?: () => Record<string, Json>,
	): T {
		demand(!this.readOnly, "READ_ONLY", "Store is read-only");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = body();
			this.db.exec("COMMIT");
			return result;
		} catch (error) {
			try {
				if (this.db.inTransaction) this.db.exec("ROLLBACK");
			} catch {
				this.telemetryFailures++;
			}
			// Refusals contain only stable codes and a deny-by-default diagnostic (error class, allowlisted
			// code, fixed text), never rejected prompts, payloads, credentials or anything derived from error text.
			try {
				this.db.exec("BEGIN IMMEDIATE");
				this.audit(
					"refused",
					{
						action,
						code: error instanceof FleetError ? error.code : "STORE_ERROR",
						certainty: "local_transaction_rolled_back",
						...failureContext?.(),
						...this.diagnosticData(this.refusalDiagnostic(error)),
					},
					typeof taskId === "string" ? taskId : undefined,
				);
				this.db.exec("COMMIT");
			} catch {
				this.telemetryFailures++;
				try {
					if (this.db.inTransaction) this.db.exec("ROLLBACK");
				} catch {
					this.telemetryFailures++;
				}
			}
			throw error;
		}
	}
	/** Row JSON → TaskRecord. An externalised manifest is fully rehydrated and digest-verified, never summarised from claims. */
	private decodeTask(data: string): TaskRecord {
		const row = JSON.parse(data);
		if (!Object.hasOwn(row, "resultExternal")) return row;
		const { resultExternal, ...rest } = row;
		let resultManifest: TaskRecord["resultManifest"];
		try {
			demand(!Object.hasOwn(row, "resultManifest"), "RESULT_INTEGRITY", "Inline and externalised manifests both present");
			demand(this.resultFenced(), "RESULT_INTEGRITY", "Externalised result in a database without the result-store format fence");
			resultManifest = this.results.rehydrate(resultExternal);
		} catch (error) {
			throw new FleetError("RESULT_INTEGRITY", `Task ${row.id} result: ${(error as Error).message}`);
		}
		// Same top-level key order as the inline row (canonicalJson sorts keys), so `show` prints both forms identically.
		const task = Object.fromEntries(
			Object.entries({ ...rest, resultManifest }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		) as unknown as TaskRecord;
		if (typeof task.resultManifest === "object" && task.resultManifest !== null)
			this.externalised.set(task.resultManifest, resultExternal);
		return task;
	}
	/**
	 * TaskRecord → row JSON. Must run under the write lock: blob publication
	 * happens before the row commit.
	 * Switch off and never stepped (the default; ladder v2): the row is exactly
	 * what code without this feature writes, canonicalJson(task).
	 * Switch on: a result already stored inline stays inline (only
	 * migrateResults moves it) and an archived task's result is never
	 * externalised (a disposed one's only by migrateResults); any other result is externalised, and the first such row
	 * takes the one-way ladder step v2 -> v3 in this same transaction.
	 * Switch off after the step: new results are stored inline again; a result
	 * already externalised stays externalised (and readable).
	 */
	private encodeTask(task: TaskRecord, migrate = false): string {
		if (task.resultManifest === undefined) return canonicalJson(task);
		const fenced = this.resultFenced();
		const on = this.resultSwitch() !== undefined;
		if (!fenced && !on) {
			demand(!migrate, "RESULT_STORE_OFF", RESULT_STORE_OFF_MESSAGE);
			return canonicalJson(task);
		}
		const { resultManifest, ...rest } = task;
		const object =
			typeof resultManifest === "object" && resultManifest !== null
				? resultManifest
				: undefined;
		const manifestDigest = digest(resultManifest);
		const cached = fenced && object ? this.externalised.get(object) : undefined;
		let known = cached?.digest === manifestDigest ? cached : undefined;
		if (!known) {
			if (!migrate) {
				const current = this.db
					.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?")
					.get(task.id);
				const row = current ? JSON.parse(current.data) : undefined;
				if (row && Object.hasOwn(row, "resultManifest")) {
					demand(
						digest(row.resultManifest) === manifestDigest,
						"RESULT_CONFLICT",
						"Result manifest is immutable",
					);
					return canonicalJson(task);
				}
				// An externalised result this instance did not decode keeps its stored
				// form once it rehydrates to exactly this manifest (switch on or off).
				if (fenced && row && Object.hasOwn(row, "resultExternal") && row.resultExternal?.digest === manifestDigest) {
					demand(
						canonicalJson(this.results.rehydrate(row.resultExternal)) === canonicalJson(resultManifest),
						"RESULT_INTEGRITY",
						"Externalised result does not match the saved manifest",
					);
					known = row.resultExternal as ExternalManifest;
				}
			}
			if (!known) {
				// A disposed task's inline result stays eligible for the explicit migrateResults step.
				if (task.phase === "archived" && !(migrate && task.disposition)) return canonicalJson(task);
				if (!on) {
					demand(!migrate, "RESULT_STORE_OFF", RESULT_STORE_OFF_MESSAGE);
					return canonicalJson(task);
				}
			}
		}
		const stored = known ?? this.results.externalise(resultManifest);
		if (!fenced) {
			// The one-way point: only here, in the transaction that commits the first externalised row.
			const fromVersion = this.userVersion();
			const enabled = this.resultSwitch()!;
			this.stepResultStoreFormat();
			this.audit("result_store_format_step", {
				fromVersion,
				toVersion: FEATURES_VERSION,
				feature: RESULT_STORE_FEATURE,
				firstTaskId: task.id,
				by: migrate ? "migrate" : "save",
				enabledBy: enabled.enabledBy,
				reason: enabled.reason,
				oneWay: true,
			});
		}
		if (object) this.externalised.set(object, stored);
		return canonicalJson({ ...rest, resultExternal: stored } as unknown as Json);
	}
	private save(task: TaskRecord): TaskRecord {
		// A settled task's progress record is never shown again (progressShown): drop it rather than keep it forever.
		if (task.progress && progressSettled(task)) delete task.progress;
		this.db
			.query("UPDATE tasks SET data=? WHERE id=?")
			.run(this.encodeTask(task), task.id);
		return task;
	}
	/**
	 * Move inline legacy manifests to the result store, one row per write
	 * transaction. Each row is shrunk only after its new encoding decodes back
	 * to exactly the original row (full canonical equality, not only blob
	 * digests). A failing row is reported and left untouched; the run continues.
	 */
	migrateResults(apply = false) {
		demand(!apply || !this.readOnly, "READ_ONLY", "Store is read-only");
		const externalisation = this.externalisationOn() ? ("on" as const) : ("off" as const);
		// Shrinking existing rows is a separate explicit step after the audited switch;
		// its first migrated row takes the one-way ladder step.
		demand(!apply || externalisation === "on", "RESULT_STORE_OFF", RESULT_STORE_OFF_MESSAGE);
		const report = {
			dryRun: !apply,
			externalisation,
			eligible: 0,
			eligibleBytes: 0,
			migrated: 0,
			alreadyExternal: 0,
			/** Inline results of archived tasks without a disposition: never externalised. */
			archived: 0,
			failed: [] as { taskId: string; code: string; message: string }[],
		};
		const select = this.db.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?");
		const ids = this.db
			.query<{ id: string }, []>("SELECT id FROM tasks ORDER BY rowid")
			.all()
			.map((row) => row.id);
		for (const id of ids) {
			const scanned = select.get(id);
			const parsed = scanned ? JSON.parse(scanned.data) : undefined;
			if (!parsed || !Object.hasOwn(parsed, "resultManifest")) continue;
			if (parsed.phase === "archived" && !parsed.disposition) {
				report.archived++;
				continue;
			}
			report.eligible++;
			report.eligibleBytes += Buffer.byteLength(canonicalJson(parsed.resultManifest));
			if (!apply) continue;
			try {
				const outcome = this.transaction("migrateResults", id, () => {
					const row = select.get(id);
					if (!row) return "alreadyExternal" as const;
					const legacy = JSON.parse(row.data);
					if (!Object.hasOwn(legacy, "resultManifest")) return "alreadyExternal" as const;
					if (legacy.phase === "archived" && !legacy.disposition) return "archived" as const;
					const encoded = this.encodeTask(legacy, true);
					demand(
						canonicalJson(this.decodeTask(encoded)) === canonicalJson(legacy),
						"RESULT_INTEGRITY",
						"Migration round trip mismatch",
					);
					const changes = this.db
						.query("UPDATE tasks SET data=? WHERE id=? AND data=?")
						.run(encoded, id, row.data).changes;
					demand(changes === 1, "MIGRATION_NOT_APPLIED", "Row update was not applied");
					return "migrated" as const;
				});
				report[outcome]++;
			} catch (error) {
				const code = migrationFailureCode(error);
				report.failed.push({ taskId: id, code, message: MIGRATION_FAILURE_TEXT.get(code) ?? MIGRATION_FAILURE_OTHER });
			}
		}
		// Freed pages stay in the file until the operator runs VACUUM (I4).
		const pages = this.db
			.query<{ free: number; size: number }, []>(
				"SELECT (SELECT freelist_count FROM pragma_freelist_count) AS free, (SELECT page_size FROM pragma_page_size) AS size",
			)
			.get()!;
		return { ...report, freeBytes: pages.free * pages.size };
	}
	/**
	 * Blob references of every externalised row, read one row at a time; inline
	 * rows are filtered out by SQLite and never parsed here. Rows whose stored
	 * form is unusable are reported in `rows` (L2), not thrown, so one bad row
	 * cannot hide the others. `unknownReferences` is true when some row's blob
	 * list cannot be read, so the referenced set is incomplete and gc must not run.
	 */
	private referencedResults(): {
		referenced: Map<string, { bytes: number; taskIds: string[] }>;
		rows: { taskId: string; problem: string }[];
		unknownReferences: boolean;
		externalRows: string[];
	} {
		const referenced = new Map<string, { bytes: number; taskIds: string[] }>();
		const rows: { taskId: string; problem: string }[] = [];
		const externalRows: string[] = [];
		let unknownReferences = false;
		const fenced = this.resultFenced();
		const select = this.db.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?");
		const ids = this.db
			.query<{ id: string }, []>(
				"SELECT id FROM tasks WHERE json_type(data,'$.resultExternal') IS NOT NULL ORDER BY rowid",
			)
			.all();
		for (const { id } of ids) {
			const row = select.get(id);
			if (!row) continue;
			const parsed = JSON.parse(row.data);
			const stored = parsed.resultExternal;
			if (Object.hasOwn(parsed, "resultManifest"))
				rows.push({ taskId: id, problem: "Inline and externalised manifests both present" });
			else if (!fenced)
				rows.push({ taskId: id, problem: "Externalised result in a database without the result-store format fence" });
			else externalRows.push(id);
			const blobs: unknown[] | undefined = Array.isArray(stored?.blobs) ? stored.blobs : undefined;
			const valid =
				blobs?.every(
					(ref: any) =>
						typeof ref?.sha256 === "string" &&
						/^[a-f0-9]{64}$/.test(ref.sha256) &&
						Number.isSafeInteger(ref.bytes) &&
						ref.bytes >= 0,
				) ?? false;
			if (!valid) {
				unknownReferences = true;
				rows.push({ taskId: id, problem: "Invalid externalised result manifest or blob reference" });
				const at = externalRows.indexOf(id);
				if (at >= 0) externalRows.splice(at, 1);
				continue;
			}
			for (const ref of blobs as { sha256: string; bytes: number }[]) {
				const entry = referenced.get(ref.sha256) ?? { bytes: ref.bytes, taskIds: [] };
				if (!entry.taskIds.includes(id)) entry.taskIds.push(id);
				referenced.set(ref.sha256, entry);
			}
		}
		return { referenced, rows, unknownReferences, externalRows };
	}
	/**
	 * References and the directory listing, taken under the write lock when the
	 * store is writable: no writer then holds published blobs whose row has not
	 * committed, so the unreferenced/temporary lists are exact. A read-only
	 * store cannot take the lock and reports exact: false.
	 */
	private resultListing() {
		const take = () => {
			const references = this.referencedResults();
			return { references, listing: this.results.listEntries(references.referenced) };
		};
		if (this.readOnly) return { ...take(), exact: false };
		return { ...this.transaction("resultListing", undefined, take), exact: true };
	}
	/**
	 * Verifies every referenced blob (outside the lock: gc never removes a
	 * referenced blob) and lists missing/corrupt (with task ids), unreferenced,
	 * temporary and unknown entries.
	 */
	resultInventory(): ResultInventory & { exact: boolean; rows: { taskId: string; problem: string }[] } {
		const { references, listing, exact } = this.resultListing();
		const blobs = this.results.verifyReferenced(references.referenced);
		// Row level: every externalised row whose blobs are all intact must also
		// rehydrate to its recorded digest (skeleton and reference list included).
		const damaged = new Set([...blobs.missing, ...blobs.corrupt].flatMap((entry) => entry.taskIds));
		const rows = [...references.rows];
		const select = this.db.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?");
		for (const id of references.externalRows) {
			if (damaged.has(id)) continue;
			const row = select.get(id);
			if (!row) continue;
			try {
				this.results.rehydrate(JSON.parse(row.data).resultExternal);
			} catch (error) {
				rows.push({
					taskId: id,
					problem: isResultIntegrity(error) ? REHYDRATE_INTEGRITY_TEXT : REHYDRATE_OTHER_TEXT,
				});
			}
		}
		return { ...blobs, ...listing, rows, exact };
	}
	/** Dry-run by default. --apply removes unreferenced blobs and abandoned temporaries while holding the write lock. */
	collectResults(apply = false) {
		demand(!apply || !this.readOnly, "READ_ONLY", "Store is read-only");
		if (!apply) {
			const { listing, exact, references } = this.resultListing();
			demand(!references.unknownReferences, "RESULT_INTEGRITY", "A row's result references cannot be read; run results check");
			return {
				dryRun: true,
				exact,
				removable: [...listing.unreferenced.map((entry) => entry.sha256), ...listing.temporary],
			};
		}
		return {
			dryRun: false,
			...this.transaction("collectResults", undefined, () => {
				const { referenced, unknownReferences } = this.referencedResults();
				demand(!unknownReferences, "RESULT_INTEGRITY", "A row's result references cannot be read; run results check");
				return this.results.collect(referenced);
			}),
		};
	}
	/**
	 * The operator switch (on). Result externalisation is off until an operator
	 * calls this: deploying the code, opening, saving results, listing and
	 * dry-runs never change the format. Enabling itself changes no ladder
	 * version either: it records the switch row (an additive table ladder-v2
	 * code ignores) and a `result_store_enabled` audit event in one write
	 * transaction, so the database still opens in ladder-v2 builds and
	 * disableResultStore() fully undoes it until the first externalised row.
	 * The one-way step v2 -> v3 happens only in the transaction that commits the
	 * first externalised row (a later save, or migrateResults(true)).
	 * Idempotent: a second call changes nothing.
	 */
	enableResultStore(request: { actor: string; reason: string }) {
		return this.transaction("enableResultStore", undefined, () => {
			this.switchRequest(request);
			const userVersion = this.userVersion();
			const fenced = this.resultFenced();
			if (this.resultSwitch())
				return { enabled: true, changed: false, userVersion, oneWayStepTaken: fenced };
			this.db.exec(
				`CREATE TABLE IF NOT EXISTS ${RESULT_SWITCH_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), enabled_at TEXT NOT NULL, enabled_by TEXT NOT NULL CHECK(length(enabled_by) BETWEEN 1 AND 200), reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 1000))`,
			);
			this.db
				.query(`INSERT INTO ${RESULT_SWITCH_TABLE}(id, enabled_at, enabled_by, reason) VALUES (1,?,?,?)`)
				.run(new Date().toISOString(), request.actor, request.reason);
			const counts = this.resultCounts();
			this.audit("result_store_enabled", {
				actor: request.actor,
				reason: request.reason,
				userVersion,
				feature: RESULT_STORE_FEATURE,
				inlineResults: counts.inline,
				externalResults: counts.external,
				oneWayStepTaken: fenced,
				oneWayAt: fenced ? "taken" : "first externalised row",
			});
			return { enabled: true, changed: true, userVersion, oneWayStepTaken: fenced };
		});
	}
	/**
	 * The operator switch (off). New results are stored inline again from the
	 * next write transaction on. Before the first externalised row this removes
	 * every trace of the switch except its audit events: the database is the
	 * ladder-v2 format older builds open. After the one-way step the database
	 * stays at ladder v3 and every externalised row stays readable; migrate
	 * --apply is refused until the switch is on again. Idempotent.
	 */
	disableResultStore(request: { actor: string; reason: string }) {
		return this.transaction("disableResultStore", undefined, () => {
			this.switchRequest(request);
			const userVersion = this.userVersion();
			const fenced = this.resultFenced();
			if (!this.resultSwitch())
				return { enabled: false, changed: false, userVersion, oneWayStepTaken: fenced };
			this.db.exec(`DROP TABLE ${RESULT_SWITCH_TABLE}`);
			const counts = this.resultCounts();
			this.audit("result_store_disabled", {
				actor: request.actor,
				reason: request.reason,
				userVersion,
				inlineResults: counts.inline,
				externalResults: counts.external,
				oneWayStepTaken: fenced,
			});
			return { enabled: false, changed: true, userVersion, oneWayStepTaken: fenced };
		});
	}
	private switchRequest(request: { actor: string; reason: string }): void {
		text(request?.actor);
		text(request.reason);
		demand(request.reason.length <= 1000 && request.actor.length <= 200, "INVALID_INPUT", "Reason or actor too long");
	}
	private resultCounts(): { inline: number; external: number } {
		return this.db
			.query<{ inline: number; external: number }, []>(
				"SELECT COALESCE(SUM(json_type(data,'$.resultManifest') IS NOT NULL),0) AS inline, COALESCE(SUM(json_type(data,'$.resultExternal') IS NOT NULL),0) AS external FROM tasks",
			)
			.get()!;
	}
	/** Read-only report of the externalisation switch, the ladder and where results are stored. */
	resultStoreStatus() {
		return this.db
			.transaction(() => {
				const userVersion = this.userVersion();
				const features = this.hasFeatureTable() ? this.validateFeatures() : [];
				const counts = this.resultCounts();
				const enabled = this.resultSwitch();
				return {
					externalisation: enabled ? ("on" as const) : ("off" as const),
					userVersion,
					features,
					/** True once the first externalised row moved the database to ladder v3. */
					oneWayStepTaken: this.resultFenced(),
					inlineResults: counts.inline,
					externalResults: counts.external,
					...(enabled ? { enabledAt: enabled.enabledAt, enabledBy: enabled.enabledBy, reason: enabled.reason } : {}),
				};
			})
			.deferred();
	}
	private requireTask(id: string): TaskRecord {
		text(id);
		const task = this.task(id);
		demand(task, "NOT_FOUND", "Task does not exist");
		return task;
	}
	/** requireTask without the result: for reads that need row metadata only. */
	private requireTaskState(id: string): TaskState {
		const task = this.taskState(id);
		demand(task, "NOT_FOUND", "Task does not exist");
		return task;
	}
	private mutableAttempt(task: TaskRecord): void {
		demand(
			!this.getOperation(task.id, "cancel"),
			"CANCEL_PENDING",
			"Cancellation fences new effects",
		);
		demand(
			task.attemptId && task.held && !task.result?.executionTerminal,
			"NO_HELD_ATTEMPT",
			"Task has no mutable held attempt",
		);
		demand(
			task.phase !== "blocked_unknown" &&
				task.phase !== "cancel_unknown" &&
				task.phase !== "completed_unverified",
			"UNKNOWN_EXECUTION",
			"Unknown execution requires authoritative observation, not another effect",
		);
	}
	private requireAdmissibleNode(task: TaskRecord): void {
		const current = task.nodeId === undefined ? undefined : this.nodes().find((node) => node.id === task.nodeId);
		demand(
			sendRefusals(task.input, task.nodeSnapshot, current).length === 0,
			"NODE_NOT_ADMISSIBLE",
			"The admitted node is not active for this task now; nothing is sent and the reservation stays held",
		);
	}
	/**
	 * Send-time admission: the task's admitted node, as registered NOW, is still hard-eligible for this
	 * task and still has the admitted route (see core sendRefusals). Callers check this immediately
	 * before a send that carries source, an archive, a prompt or session-creation arguments; the
	 * prepare/create/approval-attach/prompt claims check it again atomically. A refusal is audited
	 * (`refused`, NODE_NOT_ADMISSIBLE) and changes no task state: the reservation stays held.
	 */
	assertNodeAdmissible(taskId: string): void {
		this.transaction("assertNodeAdmissible", taskId, () => {
			this.requireAdmissibleNode(this.requireTask(taskId));
		});
	}
	putNode(node: NodeConfig): void {
		this.transaction("putNode", undefined, () => {
			validateNode(node);
			this.db
				.query(
					"INSERT INTO nodes(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
				)
				.run(node.id, canonicalJson(node));
			this.audit("node_updated", { nodeId: node.id });
		});
	}
	/** Remove a node from the inventory. Refused while any task record still points at it. */
	removeNode(nodeId: string): void {
		this.transaction("removeNode", undefined, () => {
			if (!this.nodes().some((node) => node.id === nodeId)) throw new Error("node_not_found");
			if (this.taskStates().some((task) => task.nodeId === nodeId)) throw new Error("node_has_tasks");
			this.db.query("DELETE FROM nodes WHERE id=?").run(nodeId);
			this.audit("node_removed", { nodeId });
		});
	}
	/** Archive disabled inventory only; never settle, release or replay its tasks. */
	unregisterNode(nodeId: string): void {
		this.transaction("unregisterNode", undefined, () => {
			text(nodeId);
			const node = this.nodes().find((node) => node.id === nodeId);
			if (!node) {
				const archived = this.db
					.query<{ found: number }, [string]>(
						"SELECT 1 AS found FROM audit WHERE task_id IS NULL AND kind='node_unregistered' AND json_extract(data,'$.nodeId')=? LIMIT 1",
					)
					.get(nodeId);
				demand(archived, "NOT_FOUND", "Node does not exist and has not been unregistered");
				return;
			}
			demand(!node.enabled, "NODE_ENABLED", "Disable the node before unregistering it");
			demand(
				!this.taskStates().some(
					(task) =>
						(task.nodeId === nodeId || task.nodeSnapshot?.id === nodeId) &&
						["preparing", "dispatching", "active", "approval_required"].includes(task.phase),
				),
				"NODE_HAS_LIVE_TASKS",
				"Node has preparing, dispatching, active or approval-waiting tasks",
			);
			this.db.query("DELETE FROM nodes WHERE id=?").run(nodeId);
			this.audit("node_unregistered", {
				nodeId,
				archivedNode: JSON.parse(canonicalJson(node)),
				scope: "inventory_only_no_task_release_or_remote_fence",
			});
		});
	}
	nodes(): NodeConfig[] {
		return this.db
			.query<DataRow, []>("SELECT data FROM nodes ORDER BY id")
			.all()
			.map((row) => JSON.parse(row.data));
	}
	submit(input: TaskInput): TaskRecord {
		let inserted = false;
		let knownInputDigest: string | undefined;
		const result = this.transaction(
			"submit",
			undefined,
			() => {
				validateTaskInput(input, inputOptions(this, input));
				const inputDigest = digest(input);
				knownInputDigest = inputDigest;
				const existing = this.db
					.query<DataRow, [string, string]>(
						"SELECT data FROM tasks WHERE caller=? AND request_key=?",
					)
					.get(input.caller, input.key);
				if (existing) {
					const task = this.decodeTask(existing.data);
					// The only way an input can name itself: its caller/key already identifies the subject task.
					demand(input.subject?.taskId !== task.id, "SUBJECT_SELF", "A task cannot be its own subject: this caller/key identifies the subject task");
					demand(
						task.inputDigest === inputDigest,
						"KEY_CONFLICT",
						"Caller/key already identifies a different task input",
					);
					return task;
				}
				this.assertDispatchEnabled();
				if (input.workUnit?.role === "review") assertFleetCommit(input, fleetCommitSubject(this.db, input.workUnit.subject.taskId));
				assertSubject(this.db, input);
				const task: TaskRecord = {
					id: randomUUID(),
					input: JSON.parse(canonicalJson(input)),
					inputDigest,
					phase: "queued",
					held: false,
				};
				this.db
					.query(
						"INSERT INTO tasks(id,caller,request_key,input_digest,data) VALUES (?,?,?,?,?)",
					)
					.run(
						task.id,
						input.caller,
						input.key,
						inputDigest,
						canonicalJson(task),
					);
				this.audit("submitted", { inputDigest }, task.id);
				inserted = true;
				return task;
			},
			(): Record<string, Json> =>
				knownInputDigest ? { inputDigest: knownInputDigest } : {},
		);
		if (!inserted) this.idempotentReuses++;
		if (inserted) {
			try {
				const origin = this.clock();
				if (origin !== undefined) {
					if (this.enqueueOrigins.size >= 1024) {
						this.enqueueOrigins.delete(
							this.enqueueOrigins.keys().next().value!,
						);
						this.evictedEnqueueOrigins++;
					}
					this.enqueueOrigins.set(result.id, origin);
				}
			} catch {
				this.telemetryFailures++;
			}
		}
		return result;
	}
	/** Every task with its fully verified result; one unreadable result fails the whole list. */
	tasks(): TaskRecord[] {
		return this.db
			.query<DataRow, []>("SELECT data FROM tasks ORDER BY rowid")
			.all()
			.map((row) => this.decodeTask(row.data));
	}
	/**
	 * Every task without its result. Scheduling, placement, the queue, the
	 * dashboard and listings use this, so one damaged result cannot stop
	 * admission of other work; results are verified where they are consumed
	 * (task(), tasks()). SQLite drops both result forms before the row reaches
	 * JavaScript, so an inline result is never copied into a JS string or
	 * parsed here and result blobs are never opened. SQLite itself still reads
	 * and JSON-parses every full row in this process, one row at a time: peak
	 * memory follows the largest single row, not the total size of all results,
	 * and no fixed memory figure is guaranteed.
	 */
	taskStates(): TaskState[] {
		return this.db
			.query<DataRow, []>(`SELECT ${STATE_COLUMN} AS data FROM tasks ORDER BY rowid`)
			.all()
			.map((row) => JSON.parse(row.data));
	}
	/** `show` fields of the subject linkage (src/subject.ts); {} for an unlinked task. */
	subjectLinks(task: Pick<TaskState, "id" | "input">, options: { reviews: boolean }): Record<string, Json> {
		return subjectLinks(this.db, task, options);
	}
	/** One task without its result (see taskStates). */
	taskState(id: string): TaskState | undefined {
		text(id);
		const row = this.db
			.query<DataRow, [string]>(`SELECT ${STATE_COLUMN} AS data FROM tasks WHERE id=?`)
			.get(id);
		return row ? JSON.parse(row.data) : undefined;
	}
	/**
	 * Listing rows: each task without its result plus the listing summary of
	 * its result (the CLI `tasks` contract: digest, status, files, tests), all
	 * read without the result body. SQLite hands JS only the scalars: status,
	 * the files/tests counts, the truthiness of the manifest value and, for an
	 * externalised row, its recorded digest (verified on every full read). An
	 * inline row's digest is the one its `result_saved` audit event recorded
	 * (results are immutable once saved); only a row without that event (written
	 * by hand or by a pre-audit build) is hashed here, one row at a time.
	 * show TASK_ID (task()) reads and verifies the result itself.
	 */
	taskListing(): { state: TaskState; result?: ResultListing }[] {
		return this.db
			.transaction(() => {
				const saved = new Map<string, string>();
				for (const row of this.db
					.query<{ task_id: string; digest: unknown }, []>(
						"SELECT task_id, json_extract(data,'$.digest') AS digest FROM audit WHERE kind='result_saved' AND task_id IS NOT NULL ORDER BY sequence",
					)
					.all())
					if (typeof row.digest === "string") saved.set(row.task_id, row.digest);
				const inlineManifest = this.db.query<{ manifest: string }, [string]>(
					"SELECT data -> '$.resultManifest' AS manifest FROM tasks WHERE id=?",
				);
				return this.db
					.query<
						{ id: string; data: string; stored: "inline" | "external" | null; falsy: string | null; external_digest: unknown; status: string | null; files: number | null; tests: number | null },
						[]
					>(
						`SELECT id, state AS data, stored, external_digest,
							CASE json_type(full, root) WHEN 'null' THEN 'null' WHEN 'false' THEN 'false'
								WHEN 'integer' THEN CASE WHEN json_extract(full, root) = 0 THEN '0' END
								WHEN 'real' THEN CASE WHEN json_extract(full, root) = 0 THEN '0' END
								WHEN 'text' THEN CASE WHEN length(json_extract(full, root)) = 0 THEN '""' END END AS falsy,
							full -> (root || '.status') AS status,
							CASE json_type(full, root || '.files') WHEN 'array' THEN json_array_length(full, root || '.files') END AS files,
							CASE json_type(full, root || '.tests') WHEN 'array' THEN json_array_length(full, root || '.tests') END AS tests
						FROM (SELECT rowid AS position, id, ${STATE_COLUMN} AS state, data AS full,
							CASE WHEN json_type(data,'$.resultExternal') IS NOT NULL THEN 'external' WHEN json_type(data,'$.resultManifest') IS NOT NULL THEN 'inline' END AS stored,
							CASE WHEN json_type(data,'$.resultExternal') IS NOT NULL THEN '$.resultExternal.skeleton' WHEN json_type(data,'$.resultManifest') IS NOT NULL THEN '$.resultManifest' END AS root,
							json_extract(data,'$.resultExternal.digest') AS external_digest
						FROM tasks) ORDER BY position`,
					)
					.all()
					.map((row) => {
						const state = JSON.parse(row.data) as TaskState;
						if (!row.stored) return { state };
						if (row.falsy !== null) return { state, result: { stored: row.stored, value: JSON.parse(row.falsy) } };
						const recorded = row.stored === "external" ? row.external_digest : saved.get(row.id);
						const result: ResultListing = {
							stored: row.stored,
							digest:
								typeof recorded === "string"
									? recorded
									: digest(JSON.parse(inlineManifest.get(row.id)?.manifest ?? "null")),
							...(row.status !== null ? { status: JSON.parse(row.status) } : {}),
							...(row.files !== null ? { files: row.files } : {}),
							...(row.tests !== null ? { tests: row.tests } : {}),
						};
						return { state, result };
					});
			})
			.deferred();
	}
	task(id: string): TaskRecord | undefined {
		text(id);
		const row = this.db
			.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?")
			.get(id);
		return row ? this.decodeTask(row.data) : undefined;
	}
	setNodeState(
		id: string,
		state: { enabled?: boolean; draining?: boolean },
	): NodeConfig {
		return this.transaction("setNodeState", undefined, () => {
			text(id);
			canonicalJson(state);
			object(state);
			demand(
				Object.keys(state).every(
					(key) => key === "enabled" || key === "draining",
				),
				"INVALID_INPUT",
				"Only enabled and draining can be changed",
			);
			for (const value of Object.values(state))
				demand(
					typeof value === "boolean",
					"INVALID_INPUT",
					"Node state must be boolean",
				);
			const row = this.db
				.query<DataRow, [string]>("SELECT data FROM nodes WHERE id=?")
				.get(id);
			demand(row, "NOT_FOUND", "Node does not exist");
			const node: NodeConfig = { ...JSON.parse(row.data), ...state };
			this.db
				.query("UPDATE nodes SET data=? WHERE id=?")
				.run(canonicalJson(node), id);
			this.audit("node_state", { nodeId: id, ...state });
			return node;
		});
	}
	/** Held tasks per node with their latest reservation time and whether a session exists yet. */
	heldCharges(states: readonly TaskState[] = this.taskStates()): Map<string, HeldCharge[]> {
		const out = new Map<string, HeldCharge[]>();
		const reservedAt = new Map(
			this.db
				.query<{ task_id: string; at: string }, []>("SELECT task_id, MAX(at) AS at FROM audit WHERE kind='reserved' AND task_id IS NOT NULL GROUP BY task_id")
				.all()
				.map((row) => [row.task_id, Date.parse(row.at)] as const)
				.filter(([, at]) => Number.isFinite(at)),
		);
		for (const task of states) {
			if (!task.held || !task.nodeId) continue;
			const list = out.get(task.nodeId) ?? [];
			// A missing or unparsable time counts as "after the sample" so it is always charged.
			list.push({ reservedAt: reservedAt.get(task.id) ?? Number.POSITIVE_INFINITY, started: Boolean(task.sessionId) });
			out.set(task.nodeId, list);
		}
		return out;
	}
	/**
	 * Admit a task onto a node. With `resources`, a node is eligible only while its fresh sample shows
	 * headroom (see admission.ts); there are no slot limits either way.
	 */
	reserve(taskId: string, resources?: ReserveResources): TaskRecord {
		return this.reserveInternal(taskId, resources);
	}
	private reserveInternal(
		taskId: string,
		resources?: ReserveResources,
		eligible?: (task: TaskRecord) => boolean,
	): TaskRecord {
		const excluded = new Map<string, string[]>();
		for (const row of resources?.exclusions ?? []) {
			text(row?.nodeId);
			demand(Array.isArray(row.reasons) && row.reasons.length > 0 && !excluded.has(row.nodeId), "INVALID_INPUT", "Exclusions need unique nodes and reasons");
			for (const reason of row.reasons) text(reason);
			excluded.set(row.nodeId, [...row.reasons]);
		}
		const warning = resources?.healthWarning;
		if (warning) {
			text(warning.nodeId);
			demand(Array.isArray(warning.failingDimensions), "INVALID_INPUT", "Health warning needs failing dimensions");
			for (const dimension of warning.failingDimensions) text(dimension);
		}
		const start = this.clock();
		let outcome: "reserved" | "rejected" | "failed" | undefined;
		try {
			const result = this.transaction("reserve", taskId, () => {
				const task = this.requireTask(taskId);
				if (eligible && !eligible(task)) return task;
				demand(task.phase !== "archived", "ARCHIVED_TASK", "Archived tasks cannot be reserved");
				if (task.attemptId) return task;
				this.assertDispatchEnabled();
				const origin = this.enqueueOrigins.get(taskId);
				if (origin === undefined) this.missingEnqueueOrigins++;
				else if (start !== undefined)
					this.duration(
						"enqueue_to_admission",
						"admission_start",
						origin,
						start,
					);
				this.enqueueOrigins.delete(taskId);
				const now = Date.now();
				const policy = resources?.policy ?? DEFAULT_ADMISSION_POLICY;
				const states = this.taskStates();
				const selection = selectNode(
					task.input,
					this.nodes().filter((node) => !excluded.has(node.id)),
					states,
					resources
						? {
								samples: resources.samples,
								held: this.heldCharges(),
								now,
								policy,
							}
						: undefined,
					subjectNodeId(task.input, states),
				);
				selection.exclusions = [
					...[...excluded].map(([nodeId, reasons]) => ({ nodeId, reasons })),
					...selection.exclusions,
				];
				// A rejection with exactly the exclusions already recorded on the task is counted on its placement
				// record instead of appending another identical selection row (bounded audit growth).
				const rejection = selection.nodeId
					? undefined
					: placementRecord(task.placement, task.input, selection.exclusions, new Date(now).toISOString());
				if (!rejection?.repeat)
					this.audit(
						"selection",
						{
							...JSON.parse(canonicalJson(selection)),
							outcome: selection.nodeId ? "selected" : "rejected",
							...(!selection.nodeId
								? { reason: "no_eligible_node" }
								: {}),
						},
						taskId,
					);
				if (rejection) {
					outcome = "rejected";
					task.reason = "no_eligible_node";
					task.placement = rejection.placement;
					return this.save(task);
				}
				task.nodeId = selection.nodeId;
				task.nodeSnapshot = this.nodes().find(
					(node) => node.id === selection.nodeId,
				)!;
				task.attemptId = randomUUID();
				task.phase = "preparing";
				task.held = true;
				delete task.reason;
				delete task.placement;
				this.audit(
					"reserved",
					{ nodeId: task.nodeId, attemptId: task.attemptId },
					taskId,
					task,
				);
				if (warning && warning.nodeId === task.nodeId)
					this.audit(
						"node_health_warning",
						{ nodeId: task.nodeId, pinned: true, failingDimensions: [...warning.failingDimensions] },
						taskId,
						task,
					);
				outcome = "reserved";
				return this.save(task);
			});
			if (outcome === undefined) this.idempotentReuses++;
			return result;
		} catch (error) {
			outcome = "failed";
			throw error;
		} finally {
			if (outcome) this.duration("admission", outcome, start);
			else this.durationNoops++;
		}
	}
	/** Atomic eligibility check and reservation; only the winning caller receives the attempt. */
	reserveQueued(taskId: string, resources: Omit<ReserveResources, "policy">): TaskRecord | undefined {
		let selected = false;
		const result = this.reserveInternal(taskId, resources, task => {
			if (task.phase !== "queued" || task.attemptId || task.sessionId || task.held ||
				this.db.query("SELECT 1 FROM operations WHERE task_id=? LIMIT 1").get(taskId)) return false;
			selected = true;
			return true;
		});
		return selected ? result : undefined;
	}
	/**
	 * The node-health selection gating switch (latest row of the additive `node_health_gating` table,
	 * written only by `NodeHealthHistory.setSelectionGating`). A plain read on this connection: no
	 * write lock, no table creation, also on a read-only store. No table or no row means off.
	 */
	nodeHealthGating(): { enabled: boolean; operator?: string; reason?: string; at?: number } {
		if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_health_gating'").get()) return { enabled: false };
		const row = this.db.query("SELECT enabled, operator, reason, at FROM node_health_gating ORDER BY id DESC LIMIT 1").get() as { enabled: number; operator: string; reason: string; at: number } | null;
		return row ? { enabled: row.enabled === 1, operator: row.operator, reason: row.reason, at: row.at } : { enabled: false };
	}
	beginOperation(taskId: string, kind: string, payload: Json): OperationIntent {
		return this.operation(taskId, kind, payload, false)!;
	}
	/** `owner`: the claimer's identity lease, kept only on a verifier claim (verify-test, result-test) so a
	 * later caller can tell a live concurrent verifier from a claim whose owner is gone. Never in the digest. */
	claimOperation(
		taskId: string,
		kind: string,
		payload: Json,
		owner?: OperationLease,
	): OperationIntent | null {
		return this.operation(taskId, kind, payload, true, owner);
	}
	claimResultTest(taskId: string, argv: string[], owner?: OperationLease): OperationIntent | null {
		return this.claimOperation(taskId, "result-test", resultTestBinding(this.requireTask(taskId), argv), owner);
	}
	hasTable(name: string): boolean {
		return Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
	}
	/** Pure read; an older read-only database without the table simply has no lease (null). */
	resourceReturnNode(nodeId: string): { token: string; expires: number } | null {
		if (!this.hasTable("resource_return_leases")) return null;
		return this.db.query("SELECT token, expires FROM resource_return_leases WHERE node_id=?").get(nodeId) as { token: string; expires: number } | null;
	}
	/** Pacing lease only. It is wall-clock based and is NOT the mutation fence: a
	 * settled-session close is excluded by its durable per-attempt claim
	 * (claimResourceReturnClose, UNIQUE(attempt_id,kind)) and by the broker's exact
	 * generation/incarnation check. An expired lease is taken over by token CAS without
	 * consulting unrelated tasks, so no legacy row can block a node forever. */
	claimResourceReturnNode(nodeId: string, token: string): boolean {
		return this.transaction("claimResourceReturnNode", undefined, () => {
			text(nodeId); text(token);
			const now = Date.now();
			const prior = this.resourceReturnNode(nodeId);
			if (prior) {
				if (prior.expires > now) return false;
				return this.db.query("UPDATE resource_return_leases SET token=?,expires=? WHERE node_id=? AND token=? AND expires<=?").run(token, now + 120000, nodeId, prior.token, now).changes === 1;
			}
			return this.db.query("INSERT OR IGNORE INTO resource_return_leases VALUES (?,?,?)").run(nodeId, token, now + 120000).changes === 1;
		});
	}
	renewResourceReturnNode(nodeId: string, token: string): boolean {
		return this.transaction("renewResourceReturnNode", undefined, () => this.db.query("UPDATE resource_return_leases SET expires=? WHERE node_id=? AND token=? AND expires>?").run(Date.now() + 120000, nodeId, token, Date.now()).changes === 1);
	}
	releaseResourceReturnNode(nodeId: string, token: string): void {
		this.transaction("releaseResourceReturnNode", undefined, () => {
			this.db.query("DELETE FROM resource_return_leases WHERE node_id=? AND token=?").run(nodeId, token);
		});
	}
	/** Raw daemon lease row; an older read-only database without the lease table has none. */
	private daemonLeaseRow(): { token: string; expires: number } | null {
		if (!this.hasTable("resource_return_leases")) return null;
		return this.db
			.query<{ token: string; expires: number }, [string]>("SELECT token, expires FROM resource_return_leases WHERE node_id=?")
			.get(DAEMON_LEASE_KEY);
	}
	/** Pure read of the daemon owner lease. An unparsable token (never written by this build) is reported with owner = token. */
	daemonLease(): { holder: DaemonLeaseHolder; expires: number } | null {
		const row = this.daemonLeaseRow();
		if (!row) return null;
		let holder: any;
		try {
			holder = JSON.parse(row.token);
		} catch {
			holder = undefined;
		}
		const valid = holder && typeof holder === "object" && typeof holder.owner === "string" && Number.isSafeInteger(holder.pid) && typeof holder.host === "string" && typeof holder.startedAt === "string";
		return { holder: valid ? holder : { owner: row.token, pid: 0, host: "", startedAt: "" }, expires: row.expires };
	}
	/**
	 * Single-instance guarantee of the daemon: the same wall-clock token-CAS lease as the resource-return
	 * pacing lease, on a key that is never a node id. Taken when absent, expired, or when `replaceable`
	 * (the caller's liveness check of the holder process) says the holder is gone. Like that lease it is
	 * NOT a mutation fence: effects stay fenced by their durable claims (UNIQUE(attempt_id,kind)).
	 */
	claimDaemonLease(holder: DaemonLeaseHolder, ttlMs: number, replaceable: (held: { holder: DaemonLeaseHolder; expires: number }) => boolean = () => false): boolean {
		return this.transaction("claimDaemonLease", undefined, () => {
			text(holder?.owner); text(holder?.host); text(holder?.startedAt);
			demand(holder.owner.length <= 128 && holder.host.length <= 256 && Number.isSafeInteger(holder.pid) && holder.pid > 0 && Number.isSafeInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= 600_000, "INVALID_INPUT", "Bounded daemon lease holder and lifetime required");
			const now = Date.now();
			const token = canonicalJson({ owner: holder.owner, pid: holder.pid, host: holder.host, startedAt: holder.startedAt });
			const prior = this.daemonLeaseRow();
			if (prior) {
				const held = this.daemonLease()!;
				if (prior.expires > now && !replaceable(held)) return false;
				return this.db.query("UPDATE resource_return_leases SET token=?,expires=? WHERE node_id=? AND token=?").run(token, now + ttlMs, DAEMON_LEASE_KEY, prior.token).changes === 1;
			}
			return this.db.query("INSERT OR IGNORE INTO resource_return_leases VALUES (?,?,?)").run(DAEMON_LEASE_KEY, token, now + ttlMs).changes === 1;
		});
	}
	/** Renews only while `owner` holds the unexpired lease, publishing its bounded status in the same row. */
	renewDaemonLease(owner: string, ttlMs: number, status: Json): boolean {
		return this.transaction("renewDaemonLease", undefined, () => {
			text(owner);
			demand(Number.isSafeInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= 600_000, "INVALID_INPUT", "Bounded daemon lease lifetime required");
			const now = Date.now();
			const prior = this.daemonLeaseRow();
			const held = this.daemonLease();
			if (!prior || !held || held.holder.owner !== owner || prior.expires <= now) return false;
			const { status: _previous, ...holder } = held.holder;
			const token = canonicalJson({ ...holder, status });
			demand(Buffer.byteLength(token) <= DAEMON_STATUS_LIMIT, "INVALID_INPUT", "Daemon status exceeds its byte limit");
			return this.db.query("UPDATE resource_return_leases SET token=?,expires=? WHERE node_id=? AND token=?").run(token, now + ttlMs, DAEMON_LEASE_KEY, prior.token).changes === 1;
		});
	}
	/** Graceful stop: removes the row only for its own owner, so the store looks as if no daemon ever ran. */
	releaseDaemonLease(owner: string): boolean {
		return this.transaction("releaseDaemonLease", undefined, () => {
			text(owner);
			const prior = this.daemonLeaseRow();
			if (!prior || this.daemonLease()!.holder.owner !== owner) return false;
			return this.db.query("DELETE FROM resource_return_leases WHERE node_id=? AND token=?").run(DAEMON_LEASE_KEY, prior.token).changes === 1;
		});
	}
	/** Read-only view of the daemon for CLI, dashboard and observability; undefined when no daemon row exists. */
	daemonStatus(now = Date.now()): { alive: boolean; leaseExpiresAt: string; owner: string; pid: number; host: string; startedAt: string; status: Json } | undefined {
		const lease = this.daemonLease();
		if (!lease) return undefined;
		return {
			alive: lease.expires > now,
			leaseExpiresAt: new Date(lease.expires).toISOString(),
			owner: lease.holder.owner,
			pid: lease.holder.pid,
			host: lease.holder.host,
			startedAt: lease.holder.startedAt,
			status: lease.holder.status ?? null,
		};
	}
	/**
	 * Change feed of the scheduling projection: every write of a task row commits an audit event for that
	 * task in the same transaction (except the poll counter, which the projection does not contain), and a
	 * new task gets a larger rowid. A cursor taken before the projection is read therefore never misses a
	 * change; one that arrives during the read is reported again next time.
	 */
	schedulingCursor(): { audit: number; rowid: number } {
		const row = this.db
			.query<{ audit: number | null; rowid: number | null }, []>("SELECT (SELECT max(sequence) FROM audit) AS audit, (SELECT max(rowid) FROM tasks) AS rowid")
			.get()!;
		return { audit: row.audit ?? 0, rowid: row.rowid ?? 0 };
	}
	/** Task ids changed after `since` (see schedulingCursor), or undefined when more than `limit` changed. */
	schedulingChanges(since: { audit: number; rowid: number }, limit = 1000): string[] | undefined {
		demand(Number.isSafeInteger(since.audit) && Number.isSafeInteger(since.rowid) && Number.isSafeInteger(limit) && limit > 0, "INVALID_INPUT", "Bounded scheduling cursor required");
		const ids = this.db
			.query<{ id: string }, [number, number, number]>(
				"SELECT id FROM (SELECT DISTINCT task_id AS id FROM audit WHERE sequence>? AND task_id IS NOT NULL UNION SELECT id FROM tasks WHERE rowid>?) LIMIT ?",
			)
			.all(since.audit, since.rowid, limit + 1)
			.map((row) => row.id);
		return ids.length > limit ? undefined : ids;
	}
	/** Operation kinds recorded for exactly this attempt of the task (no task row is read). */
	attemptOperationKinds(taskId: string, attemptId: string): Set<string> {
		text(taskId); text(attemptId);
		return new Set(
			this.db
				.query<{ kind: string }, [string, string]>("SELECT kind FROM operations WHERE task_id=? AND attempt_id=?")
				.all(taskId, attemptId)
				.map((row) => row.kind),
		);
	}
	/**
	 * The scheduling projection of every task, or of the given ids (rowid order). SQLite extracts only scalars
	 * and type tests, so neither result form, the prompt nor observation evidence is materialised in this process.
	 */
	schedulingIndex(ids?: readonly string[]): SchedulingRow[] {
		type Row = { id: string; phase: Phase; node_id: string | null; attempt_id: string | null; session_id: string | null; turn_id: string | null; held: number | null; reason: unknown; approval: unknown; terminal: number | null; status: unknown; settled_at: unknown; late_until: unknown; late_receipt: number; result_stored: number; workspace: number; sdk: number; node_os: unknown };
		const str = (value: unknown) => (typeof value === "string" ? value : undefined);
		return this.db
			.query<Row, string[]>(
				`SELECT id, json_extract(data,'$.phase') AS phase, json_extract(data,'$.nodeId') AS node_id,
					json_extract(data,'$.attemptId') AS attempt_id, json_extract(data,'$.sessionId') AS session_id,
					json_extract(data,'$.turnId') AS turn_id, json_extract(data,'$.held') AS held, json_extract(data,'$.reason') AS reason,
					json_extract(data,'$.input.approvalContract') AS approval, json_extract(data,'$.result.executionTerminal') AS terminal,
					json_extract(data,'$.result.status') AS status, json_extract(data,'$.result.settlement.settledAt') AS settled_at,
					json_extract(data,'$.result.settlement.lateObservationUntil') AS late_until,
					json_type(data,'$.result.lateReceipt') IS NOT NULL AS late_receipt,
					(json_type(data,'$.resultManifest') IS NOT NULL OR json_type(data,'$.resultExternal') IS NOT NULL) AS result_stored,
					json_type(data,'$.workspace') IS NOT NULL AS workspace, json_type(data,'$.nodeSnapshot.sdkTransport') IS NOT NULL AS sdk,
					json_extract(data,'$.nodeSnapshot.os') AS node_os
				FROM tasks ${ids ? "WHERE id IN (SELECT value FROM json_each(?))" : ""} ORDER BY rowid`,
			)
			.all(...(ids ? [JSON.stringify(ids)] : []))
			.map((row) => ({
				id: row.id,
				phase: row.phase,
				...(typeof row.node_id === "string" ? { nodeId: row.node_id } : {}),
				...(typeof row.attempt_id === "string" ? { attemptId: row.attempt_id } : {}),
				...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
				...(typeof row.turn_id === "string" ? { turnId: row.turn_id } : {}),
				held: row.held === 1,
				...(str(row.reason) !== undefined ? { reason: str(row.reason) } : {}),
				...(str(row.approval) !== undefined ? { approvalContract: str(row.approval) } : {}),
				executionTerminal: row.terminal === 1,
				...(str(row.status) !== undefined ? { resultStatus: str(row.status) } : {}),
				...(str(row.settled_at) !== undefined ? { settledAt: str(row.settled_at) } : {}),
				...(str(row.late_until) !== undefined ? { lateObservationUntil: str(row.late_until) } : {}),
				lateReceipt: row.late_receipt === 1,
				resultStored: row.result_stored === 1,
				workspace: row.workspace === 1,
				sdkTransport: row.sdk === 1,
				...(str(row.node_os) !== undefined ? { nodeOs: str(row.node_os) } : {}),
			}));
	}
	/**
	 * Resource-return outcomes recorded for the task's given attempt (audit only; no task body is read). With
	 * `afterClose` (a close claim's operation id): only the outcomes recorded after that claim.
	 */
	resourceReturnOutcomes(taskId: string, attemptId: string, afterClose?: string): { kind: string; reason: string | null }[] {
		text(taskId); text(attemptId);
		if (afterClose !== undefined) text(afterClose);
		return this.db
			.query<{ kind: string; reason: unknown }, [string, string, string, string | null]>(
				"SELECT kind, json_extract(data,'$.reason') AS reason FROM audit WHERE task_id=? AND kind IN ('resource_return_unknown','resource_return_not_ours','resource_return_session_busy') AND json_extract(data,'$.attemptId')=? AND sequence > COALESCE((SELECT max(sequence) FROM audit WHERE task_id=? AND kind='resource_return_close_intent' AND json_extract(data,'$.operationId')=?),0) ORDER BY sequence",
			)
			.all(taskId, attemptId, taskId, afterClose ?? null)
			.map((row) => ({ kind: row.kind, reason: typeof row.reason === "string" ? row.reason : null }));
	}
	/**
	 * Why the daemon did not act on a task, as an audit observation written at most once per task attempt
	 * and note (repeated cycles add nothing). Not a conversion: nothing about the task changes.
	 */
	recordDaemonNote(taskId: string, note: string): boolean {
		return this.transaction("recordDaemonNote", taskId, () => {
			demand(typeof note === "string" && /^[a-z0-9_:.-]{1,160}$/.test(note), "INVALID_INPUT", "Bounded daemon note required");
			const task = this.taskState(taskId);
			demand(task, "TASK_NOT_FOUND", "Unknown task");
			const attemptId = task.attemptId ?? null;
			const seen = this.db
				.query("SELECT 1 FROM audit WHERE task_id=? AND kind='daemon_note' AND json_extract(data,'$.note')=? AND json_extract(data,'$.attemptId') IS ? LIMIT 1")
				.get(taskId, note, attemptId);
			if (seen) return false;
			this.audit("daemon_note", { note, attemptId }, taskId, task);
			return true;
		});
	}
	recordResourceReturnUnknown(taskId: string, reason: string, diagnostic?: FailureDiagnostic): void {
		this.recordResourceReturnOutcome(taskId, "resource_return_unknown", reason, null, diagnostic);
	}
	/** Audit-only record of the tasks refused by resource-return eligibility in one return call,
	 * before any read or close: per task the stable refusal code plus the classified diagnostic. Never
	 * releases anything. Row metadata only, so a task whose externalised result is damaged is still
	 * recorded. All refusals of the call are recorded in one write transaction, so a held write lock
	 * costs the call at most one busy wait. A refusal identical to ANY resource_return_refused row of
	 * the same task (same attempt, session, code and diagnostic) is never written again, however many
	 * audit rows came in between: the lookup reads every resource_return_refused row of these tasks
	 * (one scan of the audit table per call, no schema object). Returns the number of rows written. */
	recordResourceReturnRefused(refusals: readonly { taskId: string; refusal: string; diagnostic?: FailureDiagnostic }[]): number {
		if (refusals.length === 0) return 0;
		return this.transaction("recordResourceReturnRefused", refusals.length === 1 ? refusals[0]!.taskId : undefined, () => {
			const ids = [...new Set(refusals.map((r) => r.taskId))];
			const seen = new Set<string>();
			for (const row of this.db
				.query<{ task_id: string; data: string }, [string]>("SELECT task_id, data FROM audit WHERE kind='resource_return_refused' AND task_id IN (SELECT value FROM json_each(?))")
				.all(JSON.stringify(ids))) {
				const { observability: _attributes, ...previous } = JSON.parse(row.data);
				seen.add(row.task_id + "\n" + canonicalJson(previous));
			}
			let written = 0;
			for (const { taskId, refusal, diagnostic } of refusals) {
				text(refusal);
				const task = this.requireTaskState(taskId);
				const data: Record<string, Json> = { attemptId: task.attemptId ?? null, sessionId: task.sessionId ?? null, reason: refusal, replay: false, ...this.diagnosticData(diagnostic) };
				const key = taskId + "\n" + canonicalJson(data);
				if (seen.has(key)) continue;
				seen.add(key);
				this.audit("resource_return_refused", data, taskId, task);
				written++;
			}
			return written;
		});
	}
	/** Audit-only outcome of one return attempt; never releases or settles anything. */
	recordResourceReturnOutcome(taskId: string, kind: "resource_return_unknown" | "resource_return_not_ours" | "resource_return_session_busy", reason: string, detail: Json = null, diagnostic?: FailureDiagnostic): void {
		this.transaction("recordResourceReturnOutcome", taskId, () => {
			demand(["resource_return_unknown", "resource_return_not_ours", "resource_return_session_busy"].includes(kind), "INVALID_INPUT", "Unknown return outcome");
			text(reason);
			const task = this.requireTask(taskId);
			this.audit(kind, { attemptId: task.attemptId ?? null, sessionId: task.sessionId ?? null, reason, physicalState: kind === "resource_return_not_ours" ? "not_owned_incarnation" : "unknown", replay: false, detail, ...this.diagnosticData(diagnostic) }, taskId);
		});
	}
	/** Durable intent for one exact-incarnation idle-only close, claimed BEFORE dispatch.
	 * UNIQUE(attempt_id,kind) makes this the mutation fence: of any number of controllers
	 * (regardless of clocks or leases) exactly one can claim ordinal N. Ordinal N+1 may be
	 * claimed only after ordinal N retained a public pre-effect refusal receipt. */
	claimResourceReturnClose(taskId: string, ordinal: number, payload: { sessionId: string; cwd: string; endpointGeneration: number; endpointIncarnation: string; ifIdle: true }): OperationIntent | null {
		return this.transaction("claimResourceReturnClose", taskId, () => {
			this.assertDispatchEnabled();
			const task = this.requireTask(taskId);
			demand(Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= 5, "RETURN_BOUNDS", "Bounded close ordinal required");
			demand(task.result?.executionTerminal && task.resultManifest && task.sessionId === payload.sessionId, "RETURN_NOT_SETTLED", "Settled collected attempt required before close");
			demand(!this.getOperation(taskId, "cancel"), "CANCEL_PENDING", "Cancellation owns retirement");
			demand(!this.getOperation(taskId, "resource-return-confirmed") && !this.getOperation(taskId, "resource-return-override"), "RETURN_ALREADY_SETTLED", "Return already settled");
			const original = this.authority(task).payload as any;
			demand(payload.ifIdle === true && original.sessionId === payload.sessionId && original.cwd === payload.cwd && original.endpointGeneration === payload.endpointGeneration && original.endpointIncarnation === payload.endpointIncarnation && Object.keys(payload).length === 5, "AUTHORITY_CONFLICT", "Close must carry exactly the original recorded authority");
			if (ordinal > 1) demand(this.getOperation(taskId, `resource-return-close:${ordinal - 1}`)?.receipt !== undefined, "RETURN_REPLAY", "A new close requires the previous close's retained public refusal");
			// Checked in the same transaction as the claim, so a block written by another
			// process before this claim commits always prevents the close.
			demand(!task.nodeId || !this.resourceReturnNodeBlock(task.nodeId), "RETURN_NODE_BLOCKED", "Node is blocked for resource-return closes until an audited unblock");
			const kind = `resource-return-close:${ordinal}`;
			if (this.getOperation(taskId, kind)) return null;
			const intent = this.insertIntent(task, kind, payload);
			this.audit("resource_return_close_intent", { operationId: intent.id, kind, endpointGeneration: payload.endpointGeneration, endpointIncarnation: payload.endpointIncarnation, ifIdle: true }, taskId);
			return intent;
		});
	}
	resourceReturnNodeBlock(nodeId: string): { diagnostic: string; taskId: string; operationId: string; at: string } | undefined {
		if (!this.hasTable("resource_return_node_blocks")) return undefined;
		const row = this.db.query<{ data: string }, [string]>("SELECT data FROM resource_return_node_blocks WHERE node_id=?").get(nodeId);
		return row ? JSON.parse(row.data) : undefined;
	}
	/** A node whose broker deterministically refuses targeted closes before dispatch.
	 * Persisted so later passes do not hammer it; read-only reconciliation continues. */
	blockResourceReturnNode(nodeId: string, taskId: string, operationId: string, diagnostic: string, failure?: FailureDiagnostic): void {
		this.transaction("blockResourceReturnNode", taskId, () => {
			text(nodeId); text(diagnostic);
			if (this.resourceReturnNodeBlock(nodeId)) return;
			const block = { diagnostic, taskId, operationId, at: new Date().toISOString() };
			this.db.query("INSERT INTO resource_return_node_blocks VALUES (?,?)").run(nodeId, canonicalJson(block));
			// The operator diagnostic goes on the audit event only; the persisted block is unchanged.
			this.audit("resource_return_blocked_by_node", { nodeId, ...block, applied: false, ...this.diagnosticData(failure) }, taskId);
		});
	}
	/** Audited operator action after the node's lifecycle ledger is repaired. */
	clearResourceReturnNodeBlock(nodeId: string, approval: { operator: string; reason: string }): void {
		this.transaction("clearResourceReturnNodeBlock", undefined, () => {
			text(nodeId); text(approval?.operator); text(approval?.reason);
			const block = this.resourceReturnNodeBlock(nodeId);
			demand(block, "RETURN_NOT_BLOCKED", "Node has no resource-return block");
			this.db.query("DELETE FROM resource_return_node_blocks WHERE node_id=?").run(nodeId);
			this.audit("resource_return_node_unblocked", { nodeId, operator: approval.operator, reason: approval.reason, block });
		});
	}
	/** Explicit audited operator release of a held reservation whose return cannot be
	 * proven (missing authority, reused id, lost close outcome, blocked node, unreachable
	 * node). It is NOT a return: it sends nothing, records that the session was NOT
	 * observed gone, and releases at most once. The caller supplies the fresh listing it
	 * took immediately before (same trust model as confirmResourceReturn). Refused when
	 * that listing shows the session gone (use return), shows it live and not idle
	 * (possibly running a turn), or shows the exact incarnation live and idle while no
	 * fenced close was ever tried (use return first). The session stays reported as
	 * possibly running on the node until a later fresh listing shows it gone. */
	overrideResourceReturn(taskId: string, approval: { operator: string; reason: string }, listing: OperatorReleaseListing, diagnostic?: FailureDiagnostic): OperationIntent {
		return this.transaction("overrideResourceReturn", taskId, () => {
			text(approval?.operator); text(approval?.reason);
			demand(approval.operator.length <= 200 && approval.reason.length <= 2000, "INVALID_INPUT", "Bounded operator and reason required");
			const task = this.requireTask(taskId);
			demand(!this.getOperation(taskId, "resource-return-confirmed") && !this.getOperation(taskId, "resource-return-override"), "RETURN_ALREADY_SETTLED", "Return already settled");
			demand(task.attemptId && task.result?.executionTerminal, "RETURN_NOT_SETTLED", "Only a settled attempt's reservation can be overridden");
			demand(!this.getOperation(taskId, "cancel"), "CANCEL_PENDING", "Cancellation owns retirement");
			demand(task.held, "RETURN_NOT_HELD", "Reservation is not held");
			const hasAuthority = Boolean(this.getOperation(taskId, "session-authority"));
			const kinds: Record<OperatorReleaseListing["kind"], boolean> = { exact_live: hasAuthority, exact_unproven: hasAuthority, foreign_incarnation: hasAuthority, unverifiable_without_authority: !hasAuthority, unavailable: true };
			demand(listing && kinds[listing.kind] === true && (listing.kind === "unavailable" ? typeof listing.error === "string" : Number.isSafeInteger(listing.indexSeq) && listing.indexSeq >= 0), "OVERRIDE_LISTING_REQUIRED", "A fresh listing of the session (or its failure) taken for this override is required");
			const live = listing.kind === "exact_live" || ((listing.kind === "exact_unproven" || listing.kind === "unverifiable_without_authority") && listing.live === true);
			const activity = "activity" in listing ? listing.activity : null;
			demand(!live || activity === "idle", "OVERRIDE_SESSION_RUNNING", "Fresh listing shows the session live and not idle (possibly running a turn); override refused");
			const closes: Json[] = [];
			for (let n = 1; n <= 5; n++) {
				const close = this.getOperation(taskId, `resource-return-close:${n}`);
				if (!close) break;
				closes.push({ id: close.id, receipt: close.receipt ?? null });
			}
			demand(listing.kind !== "exact_live" || closes.length > 0, "OVERRIDE_RETURN_FIRST", "Fresh listing shows the exact session live and idle and no fenced close was tried; run return instead");
			const stop = this.getOperation(taskId, "stop");
			const payload = { operator: approval.operator, reason: approval.reason, attemptId: task.attemptId, nodeId: task.nodeId ?? null, sessionId: task.sessionId ?? null, stopOperationId: stop?.id ?? null, stopReceipt: stop?.receipt ?? null, closes, freshListing: listing as unknown as Json, observedGone: false, physicalState: "possibly_running_on_node", at: new Date().toISOString() };
			const intent = this.insertIntent(task, "resource-return-override", payload);
			this.audit("resource_return_operator_override", { ...payload, ...this.diagnosticData(diagnostic) }, taskId);
			task.held = false;
			this.audit("released", { attemptId: task.attemptId, reason: "resource_return_operator_override" }, taskId);
			this.save(task);
			return intent;
		});
	}
	/** Called only with a fresh absence or exact-incarnation terminal observation from the
	 * controller. After an operator release the observation is still recorded (that is when
	 * the session stops being reported as possibly running) but nothing is released again. */
	confirmResourceReturn(taskId: string, attemptId: string, sessionId: string, evidence: Json): void {
		this.transaction("confirmResourceReturn", taskId, () => {
			const task = this.requireTask(taskId);
			const released = this.getOperation(taskId, "resource-return-override");
			demand(task.attemptId === attemptId && task.sessionId === sessionId && task.result?.executionTerminal && (task.resultManifest || released), "RETURN_BINDING", "Exact settled collected attempt required");
			const proof = evidence as any;
			demand(proof?.attemptId === attemptId && proof.sessionId === sessionId && proof.manifestDigest === (task.resultManifest ? digest(task.resultManifest) : null) && ["absent", "terminal"].includes(proof.observed) && Number.isSafeInteger(proof.indexSeq) && proof.indexSeq >= 0, "RETURN_BINDING", "Exact fresh absence and custody binding required");
			if (!released) this.cancellationOwnership(taskId);
			if (this.getOperation(taskId, "resource-return-confirmed")) return;
			if (released) {
				const floor = (released.payload as any)?.freshListing?.indexSeq;
				demand(!Number.isSafeInteger(floor) || proof.indexSeq > floor, "RETURN_STALE_LIST", "Observation not newer than the override's own listing");
				const observed = { ...proof, afterOperatorRelease: true, overrideOperationId: released.id };
				this.insertIntent(task, "resource-return-confirmed", observed);
				this.audit("resource_return_confirmed", { attemptId, sessionId, evidence: observed, afterOperatorRelease: true, released: false }, taskId);
				return;
			}
			this.insertIntent(task, "resource-return-confirmed", evidence);
			this.audit("resource_return_confirmed", { attemptId, sessionId, evidence }, taskId);
			if (task.held) {
				task.held = false;
				this.audit("released", { attemptId, reason: "resource_return_confirmed" }, taskId);
				this.save(task);
			}
		});
	}
	/** Pure read for CLI and dashboard: returned only after a fresh listing showed the
	 * session gone; an operator release without that observation is reported separately. */
	resourceReturnStatus(taskId: string): ResourceReturnStatus | undefined {
		const confirmed = this.getOperation(taskId, "resource-return-confirmed");
		const released = this.getOperation(taskId, "resource-return-override");
		return this.returnStatus(confirmed, released, () => this.taskState(taskId)?.nodeId ?? null);
	}
	/**
	 * `resourceReturnStatus` for many tasks from task states the caller already holds: one read of the two
	 * operation kinds instead of two task-row reads per task. Same value per task as `resourceReturnStatus(id)`.
	 */
	resourceReturnStatuses(states: readonly Pick<TaskState, "id" | "attemptId" | "nodeId">[]): Map<string, ResourceReturnStatus> {
		const byAttempt = new Map<string, { confirmed?: OperationIntent; released?: OperationIntent }>();
		const rows = this.db
			.query<{ attempt_id: string; kind: string; data: string }, []>("SELECT attempt_id, kind, data FROM operations WHERE kind IN ('resource-return-confirmed','resource-return-override')")
			.all();
		for (const row of rows) {
			const entry = byAttempt.get(row.attempt_id) ?? {};
			if (row.kind === "resource-return-confirmed") entry.confirmed = JSON.parse(row.data);
			else entry.released = JSON.parse(row.data);
			byAttempt.set(row.attempt_id, entry);
		}
		const out = new Map<string, ResourceReturnStatus>();
		for (const task of states) {
			const entry = task.attemptId ? byAttempt.get(task.attemptId) : undefined;
			const status = entry ? this.returnStatus(entry.confirmed, entry.released, () => task.nodeId ?? null) : undefined;
			if (status) out.set(task.id, status);
		}
		return out;
	}
	private returnStatus(confirmed: OperationIntent | undefined, released: OperationIntent | undefined, nodeId: () => string | null): ResourceReturnStatus | undefined {
		if (confirmed) return { state: "returned", observedGone: true, observed: String((confirmed.payload as any)?.observed), afterOperatorRelease: Boolean(released) };
		if (!released) return undefined;
		const p = released.payload as any;
		return { state: "released_by_operator_unconfirmed", observedGone: false, possiblyRunningOnNode: true, statement: OPERATOR_RELEASE_STATEMENT, operator: String(p.operator), reason: String(p.reason), nodeId: p.nodeId ?? nodeId(), sessionId: p.sessionId ?? null, at: p.at ?? null };
	}
	getOperation(taskId: string, kind: string): OperationIntent | undefined {
		text(kind);
		// Only the attempt id is needed: never read (or fail on) the task's result here.
		const task = this.requireTaskState(taskId);
		if (!task.attemptId) return undefined;
		const row = this.db
			.query<DataRow, [string, string]>(
				"SELECT data FROM operations WHERE attempt_id=? AND kind=?",
			)
			.get(task.attemptId, kind);
		return row ? JSON.parse(row.data) : undefined;
	}
	/** Retain an already claimed effect's evidence, including late replies after rollback.
	 * This does not authorize dispatch, settle an execution or release its held attempt. */
	recordOperationReceipt(
		taskId: string,
		kind: string,
		operationId: string,
		receipt: Json,
	): OperationIntent {
		return this.transaction("recordOperationReceipt", taskId, () => {
			text(kind);
			text(operationId);
			nonemptyEvidence(receipt);
			const task = this.requireTask(taskId);
			const row = this.db.query<DataRow, [string, string, string, string]>(
				"SELECT data FROM operations WHERE task_id=? AND attempt_id=? AND kind=? AND id=?",
			).get(taskId, task.attemptId ?? "", kind, operationId);
			demand(row && task.attemptId, "OPERATION_BINDING", "Exact original task, attempt and claim required");
			const intent: OperationIntent = JSON.parse(row.data);
			demand(!(kind === "result-test" && task.disposition), "ARCHIVED_TASK", "A disposed task is an operator record; a late result-test receipt is never recorded onto it");
			demand(
				intent.taskId === taskId && intent.attemptId === task.attemptId &&
				intent.kind === kind && intent.id === operationId && intent.key === intent.id &&
				intent.digest === digest(intent.payload),
				"OPERATION_BINDING", "Stored operation does not match original claim",
			);
			const encodedReceipt = canonicalJson(receipt);
			if (intent.receipt !== undefined) {
				demand(canonicalJson(intent.receipt) === encodedReceipt, "OPERATION_CONFLICT", "Operation receipt is immutable");
				return intent;
			}
			intent.receipt = JSON.parse(encodedReceipt);
			this.db.query("UPDATE operations SET data=? WHERE task_id=? AND attempt_id=? AND kind=? AND id=?")
				.run(canonicalJson(intent), taskId, task.attemptId, kind, operationId);
			this.audit("operation_receipt", { operationId, kind, digest: digest(receipt) }, taskId);
			if (this.clearOwnerGone(task, kind, operationId)) this.save(task);
			return intent;
		});
	}
	/**
	 * Release a post-execution verifier claim (verify-test, result-test) whose verifier request
	 * provably never reached the node: the caller saw a proven before_send failure of that request, or
	 * failed before sending it. Only the exact, unreceipted claim of the current attempt is deleted
	 * (never a claim with a receipt, never one whose test receipt is retained), so the same task can be
	 * verified once its environment is repaired; an uncertain outcome is never released. The release is
	 * audited (`operation_claim_released`) with the deny-by-default diagnostic of the failure. Returns
	 * false when that exact claim no longer exists (already released or superseded).
	 */
	releaseUnsentClaim(taskId: string, kind: string, operationId: string, diagnostic?: FailureDiagnostic): boolean {
		return this.transaction("releaseUnsentClaim", taskId, () => {
			text(kind);
			text(operationId);
			demand(RELEASABLE_CLAIM_KINDS.has(kind), "RESERVED_OPERATION", "Only an unsent verifier claim can be released");
			const task = this.requireTask(taskId);
			const row = this.db.query<DataRow, [string, string, string, string]>(
				"SELECT data FROM operations WHERE task_id=? AND attempt_id=? AND kind=? AND id=?",
			).get(taskId, task.attemptId ?? "", kind, operationId);
			if (!row) return false;
			const intent: OperationIntent = JSON.parse(row.data);
			demand(
				intent.taskId === taskId && intent.attemptId === task.attemptId && intent.kind === kind &&
					intent.id === operationId && intent.digest === digest(intent.payload) && intent.receipt === undefined && intent.held === undefined &&
					(kind !== "verify-test" || task.testReceipt === undefined),
				"OPERATION_BINDING",
				"Only the exact unreceipted verifier claim can be released",
			);
			this.db.query("DELETE FROM operations WHERE task_id=? AND attempt_id=? AND kind=? AND id=?")
				.run(taskId, task.attemptId!, kind, operationId);
			if (this.clearOwnerGone(task, kind, operationId)) this.save(task);
			this.audit(
				"operation_claim_released",
				{ operationId, kind, digest: intent.digest, cause: "verifier_not_sent", ...this.diagnosticData(diagnostic) },
				taskId,
			);
			return true;
		});
	}
	/**
	 * The current attempt's prepare claim when it is a retained, proven before_send refusal: the
	 * task is held in `dispatching` with no workspace, session, turn, cancel or terminal result,
	 * and the attempt has exactly one effect operation, an unaltered prepare claim whose only receipt
	 * is a bounded `before_send` node refusal. The only other row admitted is the exact, unreceipted
	 * `operator-run` claim of this attempt: a run's start lease, never sent to a node. Anything else
	 * (including unknown, legacy or effectful outcomes, archived or released tasks) is not a retained
	 * refusal.
	 */
	retainedPreparationRefusal(taskId: string): OperationIntent | undefined {
		// Metadata only (M2): listings call this per task; the result is never read here.
		const task = this.requireTaskState(taskId);
		if (
			!task.attemptId ||
			!task.held ||
			task.phase !== "dispatching" ||
			task.workspace ||
			task.sessionId ||
			task.turnId ||
			task.result?.executionTerminal
		)
			return undefined;
		const rows = this.db
			.query<DataRow, [string, string]>(
				"SELECT data FROM operations WHERE task_id=? AND attempt_id=?",
			)
			.all(taskId, task.attemptId);
		const effects = rows
			.map((row) => JSON.parse(row.data) as OperationIntent)
			.filter((intent) => !this.pendingOperatorRun(task, intent));
		if (effects.length !== 1 || rows.length > 2 || this.getOperation(taskId, "cancel")) return undefined;
		const intent = effects[0]!;
		const refusal = (intent.receipt as any)?.nodeRefusal;
		return intent.kind === "prepare" &&
			intent.taskId === taskId &&
			intent.attemptId === task.attemptId &&
			intent.key === intent.id &&
			intent.digest === digest(intent.payload) &&
			Object.keys((intent.receipt ?? {}) as object).length === 1 &&
			refusal?.ok === false &&
			refusal.certainty === "before_send" &&
			nodeFailureCode.test(refusalCode(refusal))
			? intent
			: undefined;
	}
	/** The attempt's own unreceipted operator-run claim, exactly as `run` makes it. */
	private pendingOperatorRun(task: TaskRecord, intent: OperationIntent): boolean {
		return intent.kind === "operator-run" &&
			intent.taskId === task.id &&
			intent.attemptId === task.attemptId &&
			intent.key === intent.id &&
			intent.digest === digest(intent.payload) &&
			canonicalJson(intent.payload) === canonicalJson(operatorRunPayload(task)) &&
			intent.receipt === undefined;
	}
	/**
	 * Fresh-attempt transition for a proven before_send preparation refusal, used only after a new
	 * side-effect-free preflight passed. The helper proved nothing ran, so the reservation is kept
	 * and a fresh attempt id is admitted; the refused attempt's claim and receipt stay immutable.
	 * A pending operator-run claim moves with it in the same transaction: the fresh attempt gets the
	 * same claim for itself, carrying the owner lease, so the run that cleared it keeps fencing
	 * other runs and no other run can claim the fresh attempt in between.
	 * Any other claim, workspace, session, unknown or cancelled state is never renewed.
	 */
	renewRefusedPreparation(taskId: string, operationId: string): TaskRecord {
		return this.transaction("renewRefusedPreparation", taskId, () => {
			text(operationId);
			const task = this.requireTask(taskId);
			this.mutableAttempt(task);
			const rows = this.db
				.query<DataRow, [string, string]>(
					"SELECT data FROM operations WHERE task_id=? AND attempt_id=?",
				)
				.all(taskId, task.attemptId!);
			// A concurrent start already renewed this attempt; the caller re-reads and claims normally.
			if (!rows.some((row) => JSON.parse(row.data).id === operationId)) return task;
			const intent = this.retainedPreparationRefusal(taskId);
			demand(
				intent?.id === operationId,
				"PREPARATION_NOT_RENEWABLE",
				"Only a lone, proven before_send preparation refusal can be renewed",
			);
			const code = refusalCode((intent!.receipt as any).nodeRefusal);
			this.assertDispatchEnabled();
			const previousAttemptId = task.attemptId!;
			const previousRun = rows
				.map((row) => JSON.parse(row.data) as OperationIntent)
				.find((row) => this.pendingOperatorRun(task, row));
			task.attemptId = randomUUID();
			task.phase = "preparing";
			delete task.reason;
			let operatorRun: { previousOperationId: string; operationId: string } | undefined;
			if (previousRun) {
				const carried = this.insertIntent(task, "operator-run", operatorRunPayload(task));
				if (previousRun.lease) {
					carried.lease = previousRun.lease;
					this.db.query("UPDATE operations SET data=? WHERE id=?").run(canonicalJson(carried as unknown as Json), carried.id);
					delete previousRun.lease;
					this.db.query("UPDATE operations SET data=? WHERE id=?").run(canonicalJson(previousRun as unknown as Json), previousRun.id);
				}
				operatorRun = { previousOperationId: previousRun.id, operationId: carried.id };
			}
			this.audit(
				"preparation_refusal_cleared",
				{
					previousAttemptId,
					attemptId: task.attemptId,
					operationId,
					code,
					certainty: "before_send",
					preflight: "passed",
					...(operatorRun ? { operatorRun } : {}),
				},
				taskId,
				task,
			);
			return this.save(task);
		});
	}
	/**
	 * Audit a re-evaluation that did not clear a retained refusal and record on the task why its held
	 * attempt waits (`preparation_refusal_retained:<outcome>`); nothing is claimed or released.
	 */
	recordPreparationReevaluation(
		taskId: string,
		operationId: string,
		outcome: "still_refused" | "unavailable",
		code: string,
		diagnostic?: FailureDiagnostic,
	): void {
		text(operationId);
		demand(
			preparationReevaluationOutcomes.has(outcome) &&
				(nodeFailureCode.test(code) ||
					["node_timeout", "node_transport_failed", "node_output_limit", "preflight_reply_invalid"].includes(code)),
			"INVALID_INPUT",
			"Bounded re-evaluation outcome required",
		);
		this.transaction("preparationReevaluation", taskId, () => {
			this.audit(
				"preparation_reevaluation",
				{ operationId, outcome, code, ...this.diagnosticData(diagnostic) },
				taskId,
			);
			const task = this.requireTask(taskId);
			// Never overwrite another reason (for example cancel_requested) or touch a released task.
			// Only the refused claim that was re-evaluated, still retained on the current attempt:
			// a re-evaluation that lands after a concurrent renewal must not stamp the fresh attempt.
			if (
				this.retainedPreparationRefusal(taskId)?.id === operationId &&
				(task.reason === undefined || task.reason.startsWith("preparation_refusal_retained:"))
			) {
				task.reason = `preparation_refusal_retained:${outcome}`;
				this.save(task);
			}
		});
	}
	/** Atomically take or renew the owner lease of an unreceipted operator-run claim. A lease held by another
	 * owner is replaced only when `replaceable` says it is no longer live. This never claims or dispatches. */
	leaseOperatorRun(
		taskId: string,
		operationId: string,
		lease: OperationLease,
		replaceable: (held: OperationLease) => boolean,
	): boolean {
		return this.transaction("leaseOperatorRun", taskId, () => {
			text(lease.owner);
			text(lease.host);
			demand(Number.isSafeInteger(lease.pid) && lease.pid > 0 && Number.isSafeInteger(lease.expiresAt), "INVALID_INPUT", "Lease requires pid and expiry");
			const { task, intent } = this.operatorRun(taskId, operationId);
			if (intent.receipt !== undefined || task.phase === "archived") return false;
			const held = intent.lease;
			if (held && held.owner !== lease.owner && !replaceable(held)) return false;
			intent.lease = { owner: lease.owner, pid: lease.pid, host: lease.host, expiresAt: lease.expiresAt };
			this.db.query("UPDATE operations SET data=? WHERE task_id=? AND attempt_id=? AND kind='operator-run' AND id=?")
				.run(canonicalJson(intent as unknown as Json), taskId, task.attemptId!, operationId);
			if (held?.owner !== lease.owner)
				this.audit("operator_run_lease", { operationId, owner: lease.owner, pid: lease.pid, ...(held ? { replacedOwner: held.owner } : {}) }, taskId);
			return true;
		});
	}
	/** Drop this owner's operator-run lease; a lease taken over by another owner is left untouched. */
	releaseOperatorRun(taskId: string, operationId: string, owner: string): void {
		this.transaction("releaseOperatorRun", taskId, () => {
			const { task, intent } = this.operatorRun(taskId, operationId);
			if (intent.lease?.owner !== owner) return;
			delete intent.lease;
			this.db.query("UPDATE operations SET data=? WHERE task_id=? AND attempt_id=? AND kind='operator-run' AND id=?")
				.run(canonicalJson(intent as unknown as Json), taskId, task.attemptId!, operationId);
		});
	}
	private operatorRun(taskId: string, operationId: string): { task: TaskRecord; intent: OperationIntent } {
		text(operationId);
		const task = this.requireTask(taskId);
		const row = this.db.query<DataRow, [string, string, string]>(
			"SELECT data FROM operations WHERE task_id=? AND attempt_id=? AND kind='operator-run' AND id=?",
		).get(taskId, task.attemptId ?? "", operationId);
		demand(row && task.attemptId, "OPERATION_BINDING", "Exact original task, attempt and operator-run claim required");
		const intent: OperationIntent = JSON.parse(row.data);
		demand(intent.taskId === taskId && intent.attemptId === task.attemptId && intent.id === operationId && intent.digest === digest(intent.payload),
			"OPERATION_BINDING", "Stored operation does not match original claim");
		return { task, intent };
	}
	private operation(
		taskId: string,
		kind: string,
		payload: Json,
		claimOnly: boolean,
		owner?: OperationLease,
	): OperationIntent | null {
		if (owner !== undefined) {
			demand(["verify-test", "result-test"].includes(kind), "INVALID_INPUT", "Only a verifier claim carries an owner lease");
			text(owner.owner);
			text(owner.host);
			demand(Number.isSafeInteger(owner.pid) && owner.pid > 0 && Number.isSafeInteger(owner.expiresAt), "INVALID_INPUT", "Lease requires pid and expiry");
		}
		let reused = false;
		const failureAttributes: Record<string, Json> = {};
		const result = this.transaction(
			claimOnly ? "claimOperation" : "beginOperation",
			taskId,
			() => {
				const task = this.requireTask(taskId);
				text(kind);
				demand(
					!["session-ownership", "session-authority"].includes(kind) &&
						!kind.startsWith("cancel"),
					"RESERVED_OPERATION",
					"Ownership and cancellation require transactional admission",
				);
				if (
					kind === "prompt" &&
					(this.getOperation(taskId, "session-ownership")?.payload as any)
						?.retirementRoute === "sdk-session-close-v1"
				)
					this.authority(task);
				demand(
					!this.getOperation(taskId, "cancel"),
					"CANCEL_PENDING",
					"Cancellation fences other effect claims",
				);
				demand(!((kind === "result-test" || kind === "verify-test") && task.disposition), "ARCHIVED_TASK", "A disposed task is an operator record; it is never tested");
				if (kind === "result-test") {
					const manifest = task.resultManifest as any;
					demand(claimOnly && task.result?.executionTerminal && (!task.held || this.deferTerminalRelease) && manifest?.status === "not_run" && Array.isArray(manifest.tests) && manifest.tests.length === 0, "NOT_TERMINAL", "Verification upgrade requires settled immutable unverified artifact");
					demand(!this.getOperation(taskId, "verify-test") && task.testReceipt === undefined, "TEST_UNKNOWN", "Original verifier already exists; never bypass its outcome");
					object(payload);
					demand(canonicalJson(payload) === canonicalJson(resultTestBinding(task, (payload as any).argv)), "VERIFICATION_CONFLICT", "Exact artifact and original execution binding required");
				} else if (kind === "verify-test" || kind === "stop") {
					demand(
						claimOnly &&
							task.result?.executionTerminal &&
							(kind === "stop" || !task.resultManifest),
						"NOT_TERMINAL",
						"Post-execution command requires an authoritative settled execution",
					);
				} else this.mutableAttempt(task);
				const payloadDigest = digest(payload);
				failureAttributes.payloadDigest = payloadDigest;
				const row = this.db
					.query<DataRow, [string, string]>(
						"SELECT data FROM operations WHERE attempt_id=? AND kind=?",
					)
					.get(task.attemptId!, kind);
				if (row) {
					const intent: OperationIntent = JSON.parse(row.data);
					failureAttributes.operationId = intent.id;
					failureAttributes.operationKey = intent.key;
					demand(
						intent.digest === payloadDigest,
						"OPERATION_CONFLICT",
						"Operation kind already has different payload",
					);
					reused = true;
					return claimOnly ? null : intent;
				}
				this.assertDispatchEnabled();
				// Atomic with the claim: the send that follows it is linearized here.
				if (SEND_CLAIM_KINDS.has(kind)) this.requireAdmissibleNode(task);
				const id = randomUUID();
				const intent: OperationIntent = {
					id,
					key: id,
					digest: payloadDigest,
					taskId,
					attemptId: task.attemptId!,
					kind,
					payload: JSON.parse(canonicalJson(payload)),
					...(owner ? { lease: { owner: owner.owner, pid: owner.pid, host: owner.host, expiresAt: owner.expiresAt } } : {}),
				};
				this.db
					.query(
						"INSERT INTO operations(id,task_id,attempt_id,kind,data) VALUES (?,?,?,?,?)",
					)
					.run(id, taskId, task.attemptId!, kind, canonicalJson(intent));
				if (task.phase === "preparing") task.phase = "dispatching";
				this.save(task);
				this.audit(
					"operation_intent",
					{ id, key: id, digest: payloadDigest, kind },
					taskId,
				);
				return intent;
			},
			() => failureAttributes,
		);
		if (reused) {
			if (claimOnly) this.operationClaimsSuppressed++;
			else this.idempotentReuses++;
		}
		return result;
	}
	recordSession(
		taskId: string,
		sessionId: string,
		validated = false,
		creation?: { operationId: string; ephemeral: boolean; cwd: string },
	): TaskRecord {
		return this.transaction("recordSession", taskId, () =>
			this.attachSession(taskId, sessionId, validated, creation),
		);
	}
	private insertIntent(
		task: TaskRecord,
		kind: string,
		payload: Json,
	): OperationIntent {
		const id = randomUUID();
		const intent: OperationIntent = {
			id,
			key: id,
			digest: digest(payload),
			taskId: task.id,
			attemptId: task.attemptId!,
			kind,
			payload: JSON.parse(canonicalJson(payload)),
		};
		this.db
			.query(
				"INSERT INTO operations(id,task_id,attempt_id,kind,data) VALUES (?,?,?,?,?)",
			)
			.run(id, task.id, task.attemptId!, kind, canonicalJson(intent));
		this.audit(
			"operation_intent",
			{ id, key: id, kind, digest: intent.digest },
			task.id,
			task,
		);
		return intent;
	}
	private ownership(task: TaskRecord): OperationIntent {
		const owner = this.getOperation(task.id, "session-ownership");
		const create = this.getOperation(task.id, "create");
		const value = owner?.payload as any;
		demand(
			task.nodeSnapshot?.sdkTransport &&
				task.sessionValidated &&
				owner &&
				create &&
				value.retirementRoute === "sdk-session-close-v1" &&
				value.ephemeral === true &&
				value.taskId === task.id &&
				value.attemptId === task.attemptId &&
				value.nodeId === task.nodeId &&
				value.sessionId === task.sessionId &&
				value.createOperationId === create.id &&
				canonicalJson(value.workspace) === canonicalJson(task.workspace) &&
				(create.payload as any).cwd === (task.workspace as any)?.path &&
				!this.taskStates().some(
					(other) =>
						other.id !== task.id &&
						other.nodeId === task.nodeId &&
						other.sessionId === task.sessionId,
				),
			"CANCEL_UNSUPPORTED",
			"Fresh exclusive ephemeral ownership and SDK transport required",
		);
		return owner;
	}
	cancellationOwnership(taskId: string): OperationIntent {
		const task = this.requireTask(taskId);
		this.authority(task);
		return this.ownership(task);
	}
	private authority(task: TaskRecord): OperationIntent {
		const owner = this.ownership(task);
		const receipt = this.getOperation(task.id, "session-authority");
		const value = receipt?.payload as any;
		demand(
			receipt &&
				value.ownershipOperationId === owner.id &&
				canonicalJson(value.ownership) === canonicalJson(owner.payload) &&
				value.sessionId === task.sessionId &&
				value.cwd === (task.workspace as any)?.path &&
				Number.isSafeInteger(value.endpointGeneration) &&
				value.endpointGeneration > 0 &&
				typeof value.endpointIncarnation === "string" &&
				/^[a-f0-9]{64}$/.test(value.endpointIncarnation),
			"CANCEL_UNSUPPORTED",
			"Original session authority receipt required",
		);
		return receipt;
	}
	recordSessionAuthority(
		taskId: string,
		authority: SessionAuthority,
	): OperationIntent {
		return this.transaction("recordSessionAuthority", taskId, () => {
			const task = this.requireTask(taskId);
			this.mutableAttempt(task);
			const owner = this.ownership(task);
			demand(
				!task.turnId &&
					!this.getOperation(taskId, "prompt") &&
					authority.sessionId === task.sessionId &&
					authority.cwd === (task.workspace as any)?.path &&
					Number.isSafeInteger(authority.endpointGeneration) &&
					authority.endpointGeneration > 0 &&
					typeof authority.endpointIncarnation === "string" &&
					/^[a-f0-9]{64}$/.test(authority.endpointIncarnation),
				"AUTHORITY_CONFLICT",
				"Original authority requires fresh ownership before any prompt intent or turn",
			);
			const payload = {
				sessionId: authority.sessionId,
				cwd: authority.cwd,
				endpointGeneration: authority.endpointGeneration,
				endpointIncarnation: authority.endpointIncarnation,
				ownershipOperationId: owner.id,
				ownership: owner.payload,
			};
			const previous = this.getOperation(taskId, "session-authority");
			if (previous) {
				demand(
					canonicalJson(previous.payload) === canonicalJson(payload),
					"AUTHORITY_CONFLICT",
					"Original authority is immutable",
				);
				return previous;
			}
			return this.insertIntent(task, "session-authority", payload);
		});
	}
	admitCancellation(
		taskId: string,
		snapshot: TaskRecord,
		freshAuthority: SessionAuthority,
	): OperationIntent {
		return this.transaction("admitCancellation", taskId, () => {
			this.assertDispatchEnabled();
			const task = this.requireTask(taskId);
			this.mutableAttempt(task);
			demand(
				["active", "approval_required"].includes(task.phase) &&
					task.turnId &&
					task.attemptId === snapshot.attemptId &&
					task.sessionId === snapshot.sessionId &&
					task.turnId === snapshot.turnId &&
					task.nodeId === snapshot.nodeId &&
					canonicalJson(task.workspace) === canonicalJson(snapshot.workspace),
				"CANCEL_BLOCKED",
				"Cancellation requires the current active exact attempt",
			);
			const owner = this.ownership(task);
			const authority = this.authority(task);
			const original = authority.payload as any;
			demand(
				freshAuthority &&
					freshAuthority.sessionId === original.sessionId &&
					freshAuthority.cwd === original.cwd &&
					freshAuthority.endpointGeneration === original.endpointGeneration &&
					freshAuthority.endpointIncarnation === original.endpointIncarnation &&
					canonicalJson(task.nodeSnapshot) ===
						canonicalJson(snapshot.nodeSnapshot),
				"AUTHORITY_CONFLICT",
				"Fresh authority must match the original session authority",
			);
			demand(
				!this.db
					.query<{ id: string }, [string]>(
						"SELECT id FROM operations WHERE attempt_id=? AND kind LIKE 'answer:%'",
					)
					.get(task.attemptId!),
				"ANSWER_PENDING",
				"Existing answer consumption must be reconciled before cancellation",
			);
			const op = this.insertIntent(task, "cancel", {
				ownership: owner.payload,
				authorityOperationId: authority.id,
				authority: authority.payload,
				turnId: task.turnId,
			});
			task.reason = "cancel_requested";
			this.save(task);
			return op;
		});
	}
	claimCancellationClose(taskId: string, abortReceipt: Json): OperationIntent {
		return this.transaction("claimCancellationClose", taskId, () => {
			this.assertDispatchEnabled();
			const task = this.requireTask(taskId);
			this.ownership(task);
			const authority = this.authority(task);
			const cancel = this.getOperation(taskId, "cancel");
			demand(
				(cancel?.payload as any)?.authorityOperationId === authority.id &&
					canonicalJson((cancel?.payload as any)?.authority) ===
						canonicalJson(authority.payload) &&
					canonicalJson(
						this.getOperation(taskId, "cancel-abort-reply")?.payload,
					) === canonicalJson(abortReceipt),
				"CANCEL_UNKNOWN",
				"Close must retain the original authority and actual abort reply",
			);
			const proof = (abortReceipt as any)?.result;
			demand(
				(abortReceipt as any)?.ok === true &&
					proof?.ok === true &&
					proof.selection === "owned" &&
					proof.turn === "stopped" &&
					proof.ownedWork === "stopped" &&
					proof.automaticDelivery === "none" &&
					proof.resumeOnOwnedCompletion === false,
				"CANCEL_UNCONFIRMED",
				"Owned-work settlement required before close",
			);
			demand(
				task.held &&
					this.getOperation(taskId, "cancel") &&
					!this.getOperation(taskId, "cancel-close"),
				"CANCEL_UNKNOWN",
				"Cancellation close cannot be replayed",
			);
			this.insertIntent(task, "cancel-abort-receipt", abortReceipt);
			const original = authority.payload as any;
			return this.insertIntent(task, "cancel-close", {
				sessionId: original.sessionId,
				endpointGeneration: original.endpointGeneration,
				endpointIncarnation: original.endpointIncarnation,
			});
		});
	}
	retainCancellationReply(
		taskId: string,
		stage: "abort" | "close",
		reply: Json,
	): void {
		this.transaction("retainCancellationReply", taskId, () => {
			const task = this.requireTask(taskId);
			demand(
				this.getOperation(taskId, "cancel") &&
					!this.getOperation(taskId, `cancel-${stage}-reply`),
				"CANCEL_UNKNOWN",
				"Original cancellation reply cannot be replaced",
			);
			demand(
				stage === "abort" || this.getOperation(taskId, "cancel-close"),
				"CANCEL_UNKNOWN",
				"Close reply requires its original intent",
			);
			this.insertIntent(task, `cancel-${stage}-reply`, reply);
		});
	}
	finishCancellation(taskId: string, closeReceipt: Json): TaskRecord {
		return this.transaction("finishCancellation", taskId, () => {
			const task = this.requireTask(taskId);
			if (task.phase === "archived") return task;
			const receipt = closeReceipt as any;
			const close = this.getOperation(taskId, "cancel-close");
			const original = this.authority(task).payload as any;
			const cancel = this.getOperation(taskId, "cancel");
			demand(
				task.held &&
					close &&
					close.digest === digest(close.payload) &&
					canonicalJson((cancel?.payload as any)?.authority) ===
						canonicalJson(original) &&
					this.getOperation(taskId, "cancel-abort-receipt") &&
					canonicalJson(close.payload) ===
						canonicalJson({
							sessionId: original.sessionId,
							endpointGeneration: original.endpointGeneration,
							endpointIncarnation: original.endpointIncarnation,
						}) &&
					canonicalJson(
						this.getOperation(taskId, "cancel-close-reply")?.payload,
					) === canonicalJson(closeReceipt) &&
					receipt?.ok === true &&
					receipt.operation === "session.close" &&
					receipt.result?.sessionId === task.sessionId,
				"CANCEL_UNKNOWN",
				"Exact authoritative session retirement required",
			);
			this.insertIntent(task, "cancel-close-receipt", closeReceipt);
			task.phase = "cancelled";
			if (!task.result?.executionTerminal)
				task.result = {
					status: "cancelled",
					evidence: {
						abort: this.getOperation(taskId, "cancel-abort-receipt")!.payload,
						close: closeReceipt,
					},
					executionTerminal: false,
					verified: false,
				};
			task.result.executionTerminal = true;
			task.held = false;
			delete task.reason;
			this.audit("released", { attemptId: task.attemptId! }, taskId);
			return this.save(task);
		});
	}
	cancellationUnknown(
		taskId: string,
		reason: string,
		context?: FailureContext,
		diagnostic?: FailureDiagnostic,
	): TaskRecord {
		return this.transaction("cancellationUnknown", taskId, () => {
			const task = this.requireTask(taskId);
			demand(
				this.getOperation(taskId, "cancel"),
				"CANCEL_BLOCKED",
				"Cancellation was not admitted",
			);
			if (!task.held) return task;
			task.phase = "cancel_unknown";
			task.reason = reason;
			this.audit(
				"cancel_unknown",
				{ reason, failure: this.failureAttributes(context), ...this.diagnosticData(diagnostic) },
				taskId,
			);
			return this.save(task);
		});
	}
	archive(taskId: string, token: object, actor = "operator"): TaskRecord {
		return this.transaction("archive", taskId, () => {
			const task = this.requireTask(taskId);
			text(actor);
			const evidence = consumeArchiveObservation(token, this, task);
			const evidenceDigest = digest({nodeId: evidence.nodeId, request: evidence.request});
			if (task.phase === "archived") {
				demand(task.archiveEvidenceDigest === evidenceDigest && task.archiveActor === actor,
					"ARCHIVE_CONFLICT", "Archive identity differs from retained evidence or actor");
				return task;
			}
			// A retained before_send preparation refusal proved nothing ran on the node; archiving is
			// its operator release route (the refused claim is never replayed).
			demand(["blocked_unknown", "cancel_unknown", "failed"].includes(task.phase) || this.retainedPreparationRefusal(taskId),
				"ARCHIVE_PHASE", "Only unknown or failed tasks may be archived");
			this.archiveObservationChecks(task, evidence);
			task.archivedFrom = { phase: task.phase, ...(task.reason !== undefined ? { reason: task.reason } : {}),
				...(task.result !== undefined ? { result: task.result } : {}) };
			task.archivedAt = new Date().toISOString();
			task.archiveActor = actor;
			task.archiveEvidenceDigest = evidenceDigest;
			task.phase = "archived";
			// Lane progress is display only and never shown for an archived task: not retained.
			delete task.progress;
			if (task.held) this.audit("released", { attemptId: task.attemptId ?? null, cause: "archived" }, taskId);
			task.held = false;
			this.audit("archived", { archivedFrom: task.archivedFrom as unknown as Json,
				archivedAt: task.archivedAt, actor, evidenceDigest, observation: {nodeId: evidence.nodeId, capturedAt: evidence.capturedAt, command: evidence.command, rawResponseDigest: evidence.rawResponseDigest}, request: evidence.request }, taskId);
			return this.save(task);
		});
	}
	/**
	 * What `task archive` checks on its fresh Fleet session observation (operator-run lease, evidence
	 * freshness and completeness, create outcome, live original session). The one copy: archive and
	 * dispose both run it. Reads row metadata only.
	 */
	private archiveObservationChecks(task: TaskState, evidence: any): void {
			const taskId = task.id;
			const run = this.getOperation(taskId, "operator-run");
			demand(!(run && run.receipt === undefined && run.lease && run.lease.expiresAt > Date.now()),
				"ARCHIVE_IN_PROGRESS", "An operator run still holds this task's start lease");
			const age = Date.now() - Date.parse(evidence.capturedAt);
			const list = evidence.sessionList as any;
			demand(typeof task.nodeId === "string" && task.nodeId.trim().length > 0 && evidence.nodeId === task.nodeId, "ARCHIVE_NODE", "Present equal nodeId required");
			const retired = evidence.request.operatorOverride?.kind === "node_retired";
			demand(Number.isFinite(age) && age >= 0 && age <= 300000 && (retired || (
				list?.ok === true && list.result?.version === 2 && list.result.source === "broker" &&
				list.result.scope === "all" && list.result.selection?.scope === "all" &&
				Array.isArray(list.result.sessions) && Array.isArray(list.result.warnings) &&
				list.result.warnings.length === 0 && list.result.truncated !== true && list.result.hasMore !== true &&
				list.result.partial !== true && list.result.complete !== false && !list.result.nextCursor)),
				"ARCHIVE_EVIDENCE", "Fresh complete all-scope broker session-list evidence for the task node required");
			const workspace = task.workspace as any;
			if (!task.sessionId && this.getOperation(taskId, "create")?.receipt === undefined) {
				const confirmation = evidence.request.noSessionConfirmation ?? evidence.request.operatorOverride;
				demand(["never_started", "create_outcome_unknown_operator_confirmed"].includes(confirmation?.kind), "ARCHIVE_CREATE_UNKNOWN", "No session or create outcome requires explicit operator classification and reason");
			}
			for (const session of list?.result?.sessions ?? []) {
				// Sessions started outside a git worktree legitimately report null/absent path fields;
				// null/absent means "not provided", any other non-string (or empty) value is malformed.
				const record = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
				const optionalPath = (value: unknown) => value === undefined || value === null || (typeof value === "string" && value.length > 0);
				const locator = session?.locator;
				demand(record(session) && typeof session.sessionId === "string" && session.sessionId.length > 0 &&
					typeof session.live === "boolean" && (locator === undefined || locator === null || record(locator)) &&
					optionalPath(session.cwd) && optionalPath(locator?.cwd) && optionalPath(locator?.worktreeRoot) && optionalPath(locator?.stateRoot),
					"ARCHIVE_EVIDENCE", "Incomplete session identity or liveness");
				const paths = [session.cwd, ...Object.values(locator ?? {})].filter((path): path is string => typeof path === "string" && path.length > 0);
				const matches = session.sessionId === task.sessionId || session.taskId === task.id ||
					(task.attemptId && session.attemptId === task.attemptId) || paths.some((path: string) =>
						path === workspace?.path || path.includes(task.id) || (!!task.attemptId && path.includes(task.attemptId)));
				demand(!(matches && session.live), "ARCHIVE_LIVE_SESSION", "Original task or attempt session is still live");
				// A live session with no locating path could be running inside the task workspace under an
				// unrecorded id; a differing sessionId does not prove it unrelated.
				demand(!(session.live && paths.length === 0), "ARCHIVE_EVIDENCE", "Live session without any locating path cannot be proven unrelated");
			}
	}
	/**
	 * Refusals of a disposition that need no node observation. Returns true when the task already
	 * carries exactly this disposition by this actor (an idempotent repeat). Row metadata only.
	 */
	private dispositionPrecheck(task: TaskState, request: DispositionRequest, actor: string): boolean {
		if (task.phase === "archived") {
			demand(task.disposition, "DISPOSE_CONFLICT", "Task was archived without a disposition; a disposition is never added to an archived task");
			demand(task.disposition.requestDigest === digest(request as unknown as Json) && task.disposition.actor === actor,
				"DISPOSE_CONFLICT", "Task already carries a different disposition or actor; a disposition is never overwritten");
			return true;
		}
		demand(task.phase === "completed_unverified", "DISPOSE_PHASE", "Only completed_unverified tasks may be disposed");
		demand(task.result?.executionTerminal === true, "DISPOSE_NOT_TERMINAL",
			"Execution end is not confirmed; the attempt keeps its slot until a terminal observation releases it");
		if (task.nodeId) {
			const pass = this.resourceReturnNode(task.nodeId);
			demand(!(pass && pass.expires > Date.now()), "DISPOSE_RETURN_IN_PROGRESS", "A resource-return pass holds this task's node; retry after it ends");
		}
		// A disposition never releases a reservation and never judges a session listing for one: a held
		// task leaves its reservation only through resource return (or its audited operator override).
		demand(task.held !== true, "DISPOSE_RESOURCE_UNPROVEN",
			`Task ${task.id} still holds its node reservation and a disposition never releases one; run 'return ${task.id}' first (or the audited 'return-override ${task.id} JSON'), then dispose`);
		if (request.kind === "superseded") {
			const seen = new Set<string>([task.id]);
			let next = this.taskState(request.supersededBy!);
			demand(next && next.id !== task.id, "DISPOSE_SUPERSEDER", "--by must name an existing different task");
			// Never a cycle: a chain of superseded-by records always ends at a task that is not superseded.
			while (next?.disposition?.kind === "superseded") {
				const by = next.disposition.supersededBy!;
				demand(!seen.has(by), "DISPOSE_SUPERSEDER", "Superseding task is itself superseded by this task (cycle)");
				seen.add(next.id);
				next = this.taskState(by);
			}
		}
		return false;
	}
	/**
	 * Pre-observation check of a disposition, before the node is contacted. True: already disposed exactly
	 * so. Writes nothing on success; a refusal is recorded like every Store.transaction refusal, except
	 * for a dry run, which writes nothing at all.
	 */
	checkDisposition(taskId: string, request: DispositionRequest, actor: string, dryRun = false): boolean {
		request = normaliseDisposition(request);
		demand(boundedText(actor, DISPOSITION_LIMITS.actor), "DISPOSE_INPUT", "A nonempty actor of at most 200 characters is required");
		const body = () => this.dispositionPrecheck(this.requireTaskState(taskId), request, actor);
		return dryRun ? this.db.transaction(body).deferred() : this.transaction("dispose", taskId, body);
	}
	/**
	 * Audited operator disposition of a completed_unverified task, through the archive machinery:
	 * the same observation checks, archivedFrom and actor/evidence digest as archive. It never releases a
	 * reservation: a held task is refused (DISPOSE_RESOURCE_UNPROVEN) until resource return releases it. The row's stored result (inline manifest or externalised reference) is carried over
	 * byte-identical: the result is never decoded, verified, rehydrated, re-encoded, externalised or
	 * deleted, and a row whose stored text is not canonical is refused rather than rewritten. With
	 * dryRun nothing is written (no refusal record either) and the planned record is returned.
	 */
	dispose(taskId: string, request: DispositionRequest, token: object | undefined, actor: string, dryRun = false): {
		task: TaskState; outcome: "disposed" | "already_disposed" | "would_dispose"; releasedReservation: false; disposition: Omit<TaskDisposition, "at"> & { at?: string };
	} {
		request = normaliseDisposition(request);
		demand(boundedText(actor, DISPOSITION_LIMITS.actor), "DISPOSE_INPUT", "A nonempty actor of at most 200 characters is required");
		const body = () => {
			const task = this.requireTaskState(taskId);
			if (this.dispositionPrecheck(task, request, actor))
				return { task, outcome: "already_disposed" as const, releasedReservation: false, disposition: task.disposition! };
			demand(token, "ARCHIVE_AUTHORITY", "Trusted Fleet archive observation required");
			const evidence = consumeArchiveObservation(token, this, task);
			this.archiveObservationChecks(task, evidence);
			const raw = this.db.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?").get(taskId)!;
			const row = JSON.parse(raw.data);
			demand(canonicalJson(row) === raw.data, "DISPOSE_ROW_FORM", "Stored task row is not in canonical form; it is never rewritten here");
			const planned = { ...request, actor, requestDigest: digest(request as unknown as Json), statement: DISPOSITION_STATEMENT[request.kind], verifiedByFleet: false as const };
			const releasedReservation = false as const;
			if (dryRun) return { task, outcome: "would_dispose" as const, releasedReservation, disposition: planned };
			// Bound to the disposition too: `task archive` never takes a disposed task as its own archive.
			const evidenceDigest = digest({nodeId: evidence.nodeId, request: evidence.request, disposition: planned.requestDigest});
			const disposition: TaskDisposition = { ...planned, at: new Date().toISOString() };
			// Only these row keys change; every other key, the stored result included, is carried as parsed.
			const changed = {
				archivedFrom: { phase: task.phase, ...(task.reason !== undefined ? { reason: task.reason } : {}),
					...(task.result !== undefined ? { result: task.result } : {}) },
				archivedAt: disposition.at,
				archiveActor: actor,
				archiveEvidenceDigest: evidenceDigest,
				phase: "archived" as const,
				held: false,
				disposition,
			};
			this.audit("archived", { archivedFrom: changed.archivedFrom as unknown as Json,
				archivedAt: changed.archivedAt, actor, evidenceDigest, observation: {nodeId: evidence.nodeId, capturedAt: evidence.capturedAt, command: evidence.command, rawResponseDigest: evidence.rawResponseDigest}, request: evidence.request,
				disposition: disposition as unknown as Json }, taskId);
			// Lane progress is display only and never shown for an archived task: not retained (as archive).
			const { progress: _rowProgress, ...kept } = row;
			const updated = canonicalJson({ ...kept, ...changed } as unknown as Json);
			const changes = this.db.query("UPDATE tasks SET data=? WHERE id=? AND data=?").run(updated, taskId, raw.data).changes;
			demand(changes === 1, "DISPOSE_ROW_FORM", "Task row changed during disposition");
			const { progress: _taskProgress, ...rest } = task;
			return { task: { ...rest, ...changed }, outcome: "disposed" as const, releasedReservation, disposition };
		};
		if (dryRun) return this.db.transaction(body).deferred();
		return this.transaction("dispose", taskId, body);
	}
	/**
	 * Audited operator withdrawal (`queue withdraw`) of a queued task that never had an admitted attempt: no
	 * attempt id, node snapshot, session, workspace, reservation or operation row, so nothing was ever sent to a
	 * node. It ends in the existing terminal phase `archived` (archivedFrom keeps phase and reason) with a
	 * `withdrawal` record and one `withdrawn` audit row; it contacts no node. One write transaction, so it is
	 * atomic against a concurrent reserve: a withdrawn task is never reserved (archived), and a task reserved
	 * first is refused here (WITHDRAW_ATTEMPTED; cancel/return/task archive keep owning it). Any repeat on a
	 * withdrawn task returns `already_withdrawn` and writes nothing.
	 */
	withdrawQueued(taskId: string, reason: string, actor: string): { task: TaskState; outcome: "withdrawn" | "already_withdrawn"; withdrawal: TaskWithdrawal; nodeContacted: false } {
		return this.transaction("withdraw", taskId, () => {
			demand(boundedText(reason, WITHDRAWAL_LIMITS.reason), "WITHDRAW_INPUT", `A nonempty reason of at most ${WITHDRAWAL_LIMITS.reason} characters is required`);
			demand(boundedText(actor, WITHDRAWAL_LIMITS.actor), "WITHDRAW_INPUT", `A nonempty actor of at most ${WITHDRAWAL_LIMITS.actor} characters is required`);
			const task = this.requireTask(taskId);
			if (task.withdrawal) return { task, outcome: "already_withdrawn" as const, withdrawal: task.withdrawal, nodeContacted: false as const };
			const operation = this.db.query("SELECT 1 FROM operations WHERE task_id=? LIMIT 1").get(taskId);
			demand(
				!task.attemptId && !task.nodeSnapshot && !task.sessionId && !task.held && task.workspace === undefined && !operation,
				"WITHDRAW_ATTEMPTED",
				`Task ${task.id} has an admitted attempt; withdraw only takes never-admitted queued tasks (use cancel, return or task archive)`,
			);
			demand(task.phase === "queued", "WITHDRAW_PHASE", `Only a queued task can be withdrawn; task ${task.id} is ${task.phase}`);
			const at = new Date().toISOString();
			const withdrawal: TaskWithdrawal = { actor, reason, at };
			const archivedFrom = { phase: task.phase, ...(task.reason !== undefined ? { reason: task.reason } : {}) };
			const placement = task.placement;
			delete task.placement;
			Object.assign(task, { archivedFrom, archivedAt: at, archiveActor: actor, phase: "archived", held: false, withdrawal });
			this.audit("withdrawn", { actor, reason, archivedFrom, ...(placement ? { placement: placement as unknown as Json } : {}), nodeContacted: false }, taskId, task);
			return { task: this.save(task), outcome: "withdrawn" as const, withdrawal, nodeContacted: false as const };
		});
	}
	private attachSession(
		taskId: string,
		sessionId: string,
		validated = false,
		creation?: { operationId: string; ephemeral: boolean; cwd: string },
	): TaskRecord {
		{
			const task = this.requireTask(taskId);
			text(sessionId);
			demand(
				task.attemptId,
				"NO_ATTEMPT",
				"Reserve before recording session identity",
			);
			demand(
				!task.sessionId || task.sessionId === sessionId,
				"SESSION_CONFLICT",
				"Session identity is immutable",
			);
			const owner = this.taskStates().find(
				(other) =>
					other.id !== taskId &&
					other.sessionId === sessionId &&
					other.nodeId === task.nodeId,
			);
			demand(
				!owner,
				"SESSION_CONFLICT",
				"Session already belongs to another attempt on this node",
			);
			if (!task.sessionId) {
				task.sessionId = sessionId;
				task.sessionValidated = validated === true;
				this.audit("session_recorded", { sessionId }, taskId, task);
				this.save(task);
				const create = this.getOperation(taskId, "create");
				if (
					task.nodeSnapshot?.sdkTransport &&
					validated &&
					creation?.ephemeral === true &&
					create?.id === creation.operationId &&
					(create.payload as any).cwd === creation.cwd &&
					(task.workspace as any)?.path === creation.cwd
				) {
					this.insertIntent(task, "session-ownership", {
						taskId,
						attemptId: task.attemptId!,
						nodeId: task.nodeId!,
						sessionId,
						workspace: task.workspace!,
						createOperationId: create.id,
						ephemeral: true,
						retirementRoute: "sdk-session-close-v1",
					});
				}
			}
			return task;
		}
	}
	recordTurn(taskId: string, turnId: string): TaskRecord {
		return this.transaction("recordTurn", taskId, () => {
			const task = this.requireTask(taskId);
			demand(
				!this.getOperation(taskId, "cancel"),
				"CANCEL_PENDING",
				"Cancellation fences late turn effects",
			);
			text(turnId);
			demand(task.sessionId, "NO_SESSION", "Record a session before its turn");
			demand(
				!task.turnId || task.turnId === turnId,
				"TURN_CONFLICT",
				"Turn identity is immutable",
			);
			if (!task.turnId) {
				demand(
					!task.result?.executionTerminal,
					"ALREADY_TERMINAL",
					"Cannot add a turn to a terminal attempt",
				);
				task.turnId = turnId;
				this.audit("turn_recorded", { turnId }, taskId, task);
				this.save(task);
			}
			return task;
		});
	}
	beginObservation(taskId: string): number | null {
		return this.transaction("beginObservation", taskId, () => {
			const task = this.requireTask(taskId);
			demand(
				task.sessionId && task.turnId,
				"NO_TURN",
				"Exact execution identity required for a poll",
			);
			if (task.result?.executionTerminal) return null;
			const sequence = (task.pollIssued ?? 0) + 1;
			demand(
				Number.isSafeInteger(sequence),
				"POLL_LIMIT",
				"Poll sequence exhausted",
			);
			task.pollIssued = sequence;
			this.save(task);
			return sequence;
		});
	}
	/**
	 * `recordUnchanged: false` (the daemon's periodic poll): a current poll whose digest equals the observation
	 * already applied to this non-terminal task only advances pollApplied (as applying it would); it writes no
	 * receipt and no audit row, so an unchanged task does not grow either table.
	 */
	observe(
		taskId: string,
		observation: Observation,
		pollSequence?: number,
		recordUnchanged = true,
		heldReason?: typeof EXECUTION_FAILURE_REPORTED,
	): TaskRecord {
		return this.transaction("observe", taskId, () => {
			validateObservation(observation);
			demand(
				heldReason === undefined ||
					(heldReason === EXECUTION_FAILURE_REPORTED && !observation.terminal && observation.status === "completed_unverified"),
				"INVALID_INPUT",
				"A held reason belongs only to a non-terminal active observation",
			);
			const task = this.requireTask(taskId);
			const encoded = canonicalJson(observation);
			const previous = this.db
				.query<{ task_id: string; data: string }, [string]>(
					"SELECT task_id,data FROM receipts WHERE event_id=?",
				)
				.get(observation.eventId);
			if (previous) {
				demand(
					previous.task_id === taskId && previous.data === encoded,
					"EVENT_CONFLICT",
					"Event identity already has different content or owner",
				);
				return task;
			}
			demand(
				task.attemptId && task.sessionId === observation.sessionId,
				"SESSION_CONFLICT",
				"Observation must own the exact recorded session",
			);
			demand(
				task.turnId === observation.turnId,
				"TURN_CONFLICT",
				"Observation must own the exact recorded turn",
			);
			if (pollSequence !== undefined) {
				demand(
					Number.isSafeInteger(pollSequence) &&
						pollSequence > 0 &&
						pollSequence <= (task.pollIssued ?? 0),
					"POLL_CONFLICT",
					"Poll must match a locally issued read",
				);
				if (pollSequence !== task.pollIssued && pollSequence !== this.latestLiveSequence(task)) {
					if (this.getOperation(taskId, "cancel"))
						this.db
							.query(
								"INSERT INTO receipts(event_id,task_id,data) VALUES (?,?,?)",
							)
							.run(observation.eventId, taskId, encoded);
					this.audit(
						"stale_poll",
						{
							sequence: pollSequence,
							eventId: observation.eventId,
							digest: observation.digest,
						},
						taskId,
					);
					return task;
				}
				task.pollApplied = pollSequence;
				// Unchanged also requires the held reason to stay as it is (it follows the latest applied observation).
				const reasonUnchanged = heldReason !== undefined ? Boolean(task.reason) : task.reason !== EXECUTION_FAILURE_REPORTED;
				if (!recordUnchanged && reasonUnchanged && this.appliedUnchanged(task, observation)) return this.save(task);
			}
			this.db
				.query("INSERT INTO receipts(event_id,task_id,data) VALUES (?,?,?)")
				.run(observation.eventId, taskId, encoded);
			this.audit(
				"observation",
				{
					eventId: observation.eventId,
					digest: observation.digest,
					status: observation.status,
					terminal: observation.terminal,
				},
				taskId,
			);
			if (task.phase === "archived") return task;
			if (this.getOperation(taskId, "cancel")) {
				// Retain native late evidence, but cancellation owns retirement and release.
				if (observation.terminal && !task.result?.executionTerminal)
					task.result = {
						status: observation.status,
						evidence: observation.evidence,
						executionTerminal: true,
						verified: false,
						...(observation.settlement
							? { settlement: observation.settlement }
							: {}),
					};
				return this.save(task);
			}
			if (task.result?.executionTerminal) {
				// Receipt retained, but neither a late update nor a contradictory terminal can rewrite finality.
				if (observation.terminal)
					demand(
						task.result.status === observation.status &&
							canonicalJson(task.result.evidence) ===
								canonicalJson(observation.evidence),
						"TERMINAL_CONFLICT",
						"Authoritative terminal result is immutable",
					);
				return task;
			}
			const recoveredRead =
				pollSequence !== undefined &&
				task.reason === "observation_unavailable_original_attempt_held";
			const sticky =
				!recoveredRead &&
				(task.phase === "blocked_unknown" || task.phase === "cancel_unknown");
			const rank = (phase: string) =>
				phase === "approval_required"
					? 2
					: ["preparing", "dispatching", "active"].indexOf(phase);
			const currentRank = rank(task.phase);
			const incomingRank = rank(observation.status);
			if (
				!observation.terminal &&
				((sticky && task.phase !== observation.status) ||
					(incomingRank >= 0 && currentRank > incomingRank))
			)
				return pollSequence === undefined ? task : this.save(task);
			const before = task.phase;
			task.phase = observation.status;
			if (
				["blocked_unknown", "cancel_unknown"].includes(before) &&
				!["blocked_unknown", "cancel_unknown"].includes(task.phase)
			)
				this.audit(
					"unknown_reconciled",
					{
						before,
						after: task.phase,
						receiptEventId: observation.eventId,
						receiptDigest: observation.digest,
					},
					taskId,
					task,
				);
			if (recoveredRead) delete task.reason;
			// The reported-failure reason follows the latest applied observation; it never replaces another reason.
			if (heldReason !== undefined) {
				// An empty reason (written by older trees) is no reason.
				if (!task.reason) task.reason = heldReason;
			} else if (task.reason === EXECUTION_FAILURE_REPORTED) delete task.reason;
			task.result = {
				status: observation.status,
				evidence: observation.evidence,
				executionTerminal: observation.terminal,
				verified: false,
				...(observation.settlement
					? { settlement: observation.settlement }
					: {}),
			};
			if (observation.terminal && !this.deferTerminalRelease) {
				task.held = false;
				delete task.reason;
				this.audit("released", { attemptId: task.attemptId }, taskId);
			}
			return this.save(task);
		});
	}
	/** True when applying `observation` would change nothing but pollApplied: its digest is the applied one. */
	private appliedUnchanged(task: TaskRecord, observation: Observation): boolean {
		const result = task.result;
		if (!result || result.executionTerminal || observation.terminal || task.phase === "archived") return false;
		if (task.phase !== observation.status || task.phase === "blocked_unknown" || task.phase === "cancel_unknown") return false;
		if (this.getOperation(task.id, "cancel")) return false;
		// Observation digests are digest() of the body without eventId/digest (validateObservation).
		const applied = digest({
			sessionId: task.sessionId!,
			...(task.turnId !== undefined ? { turnId: task.turnId } : {}),
			status: result.status,
			terminal: result.executionTerminal,
			evidence: result.evidence,
			...(result.settlement ? { settlement: result.settlement } : {}),
		});
		return applied === observation.digest;
	}
	/**
	 * Persist one node-side progress read of a task's session (see src/progress.ts). Display and operator hint
	 * only: touches nothing but the row's `progress` field and two audit kinds (progress_stalled when a stall
	 * episode starts, progress_recovered when it ends). Never changes phase, hold, poll sequences, receipts or
	 * claims, so it cannot fence, supersede or be superseded by an observation. The row is rewritten from its
	 * stored JSON (never re-encoded through encodeTask), so it can never externalise or move a result.
	 * An older read completing after a newer one, a repeated identical read, or a task that left its progress
	 * phase, attempt or session meanwhile is ignored; a stored read issued beyond progressOrderToleranceMs after
	 * this one is a hub clock step-back and is replaced. `settle` is true for exactly one recorder per
	 * finished-but-unobserved transcript state of an `active` task (again only after settleRetrySeconds); a
	 * blocked_unknown task is read and displayed only, and a caller that will not run the observation
	 * (`options.settle` false) records no settle request.
	 */
	recordProgress(
		taskId: string,
		read: ProgressRead,
		reading: ProgressReading,
		diagnostic?: FailureDiagnostic,
		options: { settle?: boolean } = {},
	): { recorded: boolean; settle: boolean; progress?: TaskProgress } {
		return this.transaction("recordProgress", taskId, () => {
			text(taskId);
			const row = this.db.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?").get(taskId);
			if (!row) return { recorded: false, settle: false };
			const stored = JSON.parse(row.data) as Record<string, any>;
			const previous = stored.progress?.version === 1 ? (stored.progress as TaskProgress) : undefined;
			if (
				!PROGRESS_PHASES.includes(stored.phase) ||
				stored.result?.executionTerminal ||
				stored.attemptId !== read.attemptId ||
				stored.sessionId !== read.sessionId
			)
				return { recorded: false, settle: false, ...(previous ? { progress: previous } : {}) };
			const ahead = previous ? Date.parse(previous.readStartedAt) - read.startedAt : Number.NaN;
			if (previous && ahead >= 0 && ahead <= progressOrderToleranceMs(read.config))
				return { recorded: false, settle: false, progress: previous };
			const iso = (ms: number) => new Date(ms).toISOString();
			const observedAt = iso(read.observedAt);
			const thresholds = { modelSeconds: read.config.modelStallSeconds, toolSeconds: read.config.toolStallSeconds };
			let next: TaskProgress;
			if (reading.ok) {
				const verdict = progressVerdict(reading.kind, reading.idleSeconds, stored.phase, read.config, reading.pendingToolsUnknown === true);
				next = {
					version: 1,
					verdict,
					observedAt,
					readStartedAt: iso(read.startedAt),
					lastEntryKind: reading.kind,
					...(reading.stopReason ? { lastStopReason: reading.stopReason } : {}),
					...(reading.pendingToolsUnknown ? { pendingToolsUnknown: true as const } : {}),
					lastProgressAt: iso(read.observedAt - reading.idleSeconds * 1000),
					idleSeconds: reading.idleSeconds,
					nodeWrittenAt: iso(reading.writtenAt * 1000),
					nodeClockOffsetSeconds: reading.nodeNow - Math.floor(read.observedAt / 1000),
					factObservedAt: observedAt,
					thresholds,
					hint: progressHint(verdict),
				};
			} else {
				next = {
					version: 1,
					verdict: "unknown",
					observedAt,
					readStartedAt: iso(read.startedAt),
					...(previous
						? Object.fromEntries(
								(["lastEntryKind", "lastStopReason", "pendingToolsUnknown", "lastProgressAt", "idleSeconds", "nodeWrittenAt", "nodeClockOffsetSeconds", "factObservedAt", "stall", "settle"] as const)
									.filter((key) => previous[key] !== undefined)
									.map((key) => [key, previous[key]]),
							)
						: {}),
					thresholds,
					hint: progressHint("unknown"),
					...this.progressDiagnostic(diagnostic),
				};
			}
			const event = (kind: "progress_stalled" | "progress_recovered", data: Record<string, Json>) =>
				this.audit(kind, { ...data, lastEntryKind: next.lastEntryKind ?? null, idleSeconds: next.idleSeconds ?? null, lastProgressAt: next.lastProgressAt ?? null, nodeWrittenAt: next.nodeWrittenAt ?? null }, taskId);
			// Stall/recover pairs are coalesced: a recovery is audited only once no new stall followed within
			// PROGRESS_EPISODE_COALESCE_SECONDS, and a stall within it (or a new write that is stalled again by the
			// next read) continues the open episode without an audit row.
			const stall = previous?.stall;
			const coalesceMs = PROGRESS_EPISODE_COALESCE_SECONDS * 1000;
			const closed = (s: NonNullable<TaskProgress["stall"]>) => !!s.recovered && read.observedAt - Date.parse(s.recovered.at) > coalesceMs;
			const recoveredEvent = (s: NonNullable<TaskProgress["stall"]>) =>
				event("progress_recovered", { verdict: s.recovered!.verdict, previousVerdict: s.verdict, stalledSince: s.since, recoveredAt: s.recovered!.at, coalesced: s.coalesced ?? 0, cause: "transcript_progressed" });
			if (next.verdict === "stalled_model" || next.verdict === "stalled_tool") {
				if (stall && !closed(stall)) {
					const again = !!stall.recovered || stall.nodeWrittenAt !== next.nodeWrittenAt;
					const coalesced = (stall.coalesced ?? 0) + (again ? 1 : 0);
					next.stall = { verdict: next.verdict, since: stall.since, nodeWrittenAt: next.nodeWrittenAt!, ...(coalesced ? { coalesced } : {}) };
				} else {
					if (stall) recoveredEvent(stall);
					next.stall = { verdict: next.verdict, since: observedAt, nodeWrittenAt: next.nodeWrittenAt! };
					event("progress_stalled", {
						verdict: next.verdict,
						thresholdSeconds: next.verdict === "stalled_tool" ? thresholds.toolSeconds : thresholds.modelSeconds,
						hint: next.hint,
					});
				}
			} else if (next.verdict !== "unknown" && stall) {
				if (!stall.recovered) next.stall = { ...stall, recovered: { at: observedAt, verdict: next.verdict } };
				else if (closed(stall)) recoveredEvent(stall);
				else next.stall = stall;
			}
			let settle = false;
			if (next.verdict === "finished_unobserved") {
				const requested = previous?.settle;
				if (requested && requested.nodeWrittenAt === next.nodeWrittenAt && read.observedAt - Date.parse(requested.requestedAt) < read.config.settleRetrySeconds * 1000)
					next.settle = requested;
				else if (options.settle !== false && stored.phase === "active") {
					next.settle = { requestedAt: observedAt, nodeWrittenAt: next.nodeWrittenAt! };
					settle = true;
				} else if (requested) next.settle = requested;
			}
			stored.progress = next;
			const changes = this.db
				.query("UPDATE tasks SET data=? WHERE id=? AND data=?")
				.run(canonicalJson(stored as Json), taskId, row.data).changes;
			demand(changes === 1, "STORE_ERROR", "Progress row update was not applied");
			return { recorded: true, settle, progress: next };
		});
	}
	private failureAttributes(context?: FailureContext): Record<string, Json> {
		try {
			return safeFailureContext(context);
		} catch {
			this.noteTelemetryFailure();
			return {};
		}
	}
	/** Operator diagnostic only: validated, rebuilt and stored beside the event; never read by decisions. */
	private diagnosticData(diagnostic?: FailureDiagnostic): Record<string, Json> {
		if (diagnostic === undefined) return {};
		try {
			const safe = normalizeDiagnostic(diagnostic);
			if (safe) return { failureDiagnostic: safe as unknown as Json };
		} catch {}
		this.noteTelemetryFailure();
		return {};
	}
	private progressDiagnostic(diagnostic?: FailureDiagnostic): { diagnostic?: Json } {
		const data = this.diagnosticData(diagnostic);
		return data.failureDiagnostic ? { diagnostic: data.failureDiagnostic } : {};
	}
	private refusalDiagnostic(error: unknown): FailureDiagnostic | undefined {
		try {
			return failureDiagnostic(error, { source: "Store.transaction", phase: "record" });
		} catch {
			return undefined;
		}
	}
	/**
	 * Diagnostic of the event that set the task's current reason (latest unknown/blocked/cancel_unknown
	 * event carrying that reason), for read-only display. Not evidence for any decision.
	 */
	reasonDiagnostic(taskId: string): { event: string; sequence: number; diagnostic: FailureDiagnostic } | undefined {
		text(taskId);
		const reason = this.task(taskId)?.reason;
		if (typeof reason !== "string") return undefined;
		const row = this.db
			.query<{ sequence: number; kind: string; data: string }, [string, string]>(
				"SELECT sequence, kind, data FROM audit WHERE task_id=? AND kind IN ('unknown','blocked','cancel_unknown') AND json_extract(data,'$.reason')=? ORDER BY sequence DESC LIMIT 1",
			)
			.get(taskId, reason);
		const diagnostic = row ? normalizeDiagnostic(JSON.parse(row.data).failureDiagnostic) : undefined;
		return row && diagnostic ? { event: row.kind, sequence: row.sequence, diagnostic } : undefined;
	}
	markUnknown(
		taskId: string,
		reason: string,
		context?: FailureContext,
		diagnostic?: FailureDiagnostic,
	): TaskRecord {
		return this.block(taskId, reason, "unknown", undefined, context, diagnostic);
	}
	markObservationUnknown(
		taskId: string,
		sequence: number,
		reason: string,
		context?: FailureContext,
		diagnostic?: FailureDiagnostic,
	): TaskRecord {
		return this.block(taskId, reason, "unknown", sequence, context, diagnostic);
	}
	/** A tolerant read failed: record it as abandoned so it never decides ordering. Nothing is marked or
	 * released for the abandoned read itself; a strict failure that was deferred only to this read is fenced. */
	abandonObservation(
		taskId: string,
		sequence: number,
		context?: FailureContext,
		diagnostic?: FailureDiagnostic,
	): TaskRecord {
		return this.transaction("abandonObservation", taskId, () => {
			const task = this.requireTask(taskId);
			if (task.phase === "archived") return task;
			demand(
				Number.isSafeInteger(sequence) &&
					sequence > 0 &&
					sequence <= (task.pollIssued ?? 0),
				"POLL_CONFLICT",
				"Abandoned read must match an issued read",
			);
			this.audit(
				"abandoned_poll",
				{ sequence, attemptId: task.attemptId ?? null, failure: this.failureAttributes(context), ...this.diagnosticData(diagnostic) },
				taskId,
			);
			const latest = this.latestLiveSequence(task);
			if (latest <= (task.pollApplied ?? 0)) return task;
			const deferred = this.pollEvents(task, "stale_poll_failure").find(
				(data) => data.sequence === latest,
			);
			if (!deferred || task.result?.executionTerminal || this.getOperation(taskId, "cancel"))
				return task;
			const reason =
				typeof deferred.reason === "string"
					? deferred.reason
					: "observation_unavailable_original_attempt_held";
			task.pollApplied = latest;
			task.phase = "blocked_unknown";
			task.reason = reason;
			this.audit(
				"unknown",
				// The deferred strict failure's own diagnostic (display only, re-normalized), not this read's.
				{ reason, deferredSequence: latest, failure: deferred.failure ?? {}, ...this.diagnosticData(normalizeDiagnostic(deferred.failureDiagnostic)) },
				taskId,
			);
			return this.save(task);
		});
	}
	/** Highest issued poll sequence of this attempt that was not abandoned by a failed tolerant read. */
	private latestLiveSequence(task: TaskRecord): number {
		let latest = task.pollIssued ?? 0;
		if (latest === 0) return 0;
		const abandoned = new Set(
			this.pollEvents(task, "abandoned_poll").map((data) => data.sequence),
		);
		while (latest > 0 && abandoned.has(latest)) latest--;
		return latest;
	}
	private pollEvents(task: TaskRecord, kind: "abandoned_poll" | "stale_poll_failure"): Record<string, Json>[] {
		return this.db
			.query<DataRow, [string, string]>("SELECT data FROM audit WHERE task_id=? AND kind=? ORDER BY sequence")
			.all(task.id, kind)
			.map((row) => JSON.parse(row.data) as Record<string, Json>)
			.filter((data) => data.attemptId === (task.attemptId ?? null));
	}
	/**
	 * Settle an attempt whose exact create claim was refused with a reason that proves no session exists
	 * (classified by the caller, see rpc.ts CREATE_REFUSAL_CLASSES): the claim keeps the refusal as its
	 * immutable receipt, the task becomes `failed` (executionTerminal, never verifiable) and its reservation is
	 * released once, also in a deferTerminalRelease store (there is no session to return). Nothing is re-sent.
	 * Returns undefined, changing nothing, unless the task is exactly that held, session-less, uncancelled
	 * attempt with that unreceipted create claim; the caller then records the outcome as unknown.
	 */
	settleCreateRefusal(taskId: string, operationId: string, code: string, diagnostic?: FailureDiagnostic): TaskRecord | undefined {
		return this.transaction("settleCreateRefusal", taskId, () => {
			text(operationId);
			demand(/^tool_refused:[a-zA-Z0-9_:.-]{1,128}$/.test(code), "INVALID_INPUT", "Bounded create refusal code required");
			const task = this.requireTask(taskId);
			const create = this.getOperation(taskId, "create");
			if (
				task.phase === "archived" || !task.attemptId || !task.held || task.sessionId || task.turnId ||
				task.result?.executionTerminal || this.getOperation(taskId, "cancel") ||
				!create || create.id !== operationId || create.receipt !== undefined
			)
				return undefined;
			const refusal = { code, class: "failed_before_effect" };
			create.receipt = { createRefusal: refusal };
			this.db.query("UPDATE operations SET data=? WHERE id=? AND task_id=? AND attempt_id=? AND kind='create'")
				.run(canonicalJson(create as unknown as Json), create.id, taskId, task.attemptId);
			const before = task.phase;
			task.phase = "failed";
			task.reason = code;
			task.result = { status: "failed", evidence: { createRefusal: { operationId, ...refusal } }, executionTerminal: true, verified: false };
			task.held = false;
			this.audit("create_refused", { operationId, code, class: "failed_before_effect", ...this.diagnosticData(diagnostic) }, taskId);
			// An overlapping start may have recorded this attempt as unknown meanwhile; the refusal resolves it.
			if (before === "blocked_unknown")
				this.audit("unknown_reconciled", { before, after: task.phase, cause: "create_refused_before_effect" }, taskId);
			this.audit("released", { attemptId: task.attemptId, cause: "create_refused_before_effect" }, taskId);
			return this.save(task);
		});
	}
	markBlocked(taskId: string, reason: string, diagnostic?: FailureDiagnostic): TaskRecord {
		return this.block(taskId, reason, "blocked", undefined, undefined, diagnostic);
	}
	private block(
		taskId: string,
		reason: string,
		kind: "unknown" | "blocked",
		pollSequence?: number,
		context?: FailureContext,
		diagnostic?: FailureDiagnostic,
	): TaskRecord {
		return this.transaction(
			kind === "unknown" ? "markUnknown" : "markBlocked",
			taskId,
			() => {
				text(reason);
				const task = this.requireTask(taskId);
				if (task.phase === "archived") return task;
				if (pollSequence !== undefined) {
					demand(
						Number.isSafeInteger(pollSequence) &&
							pollSequence > 0 &&
							pollSequence <= (task.pollIssued ?? 0),
						"POLL_CONFLICT",
						"Poll failure must match an issued read",
					);
					if (pollSequence !== task.pollIssued && pollSequence !== this.latestLiveSequence(task)) {
						// A newer read decides. If it is later abandoned, abandonObservation applies this fence.
						this.audit(
							"stale_poll_failure",
							{
								sequence: pollSequence,
								attemptId: task.attemptId ?? null,
								reason,
								failure: this.failureAttributes(context),
								...this.diagnosticData(diagnostic),
							},
							taskId,
						);
						return task;
					}
					task.pollApplied = pollSequence;
				}
				demand(
					task.attemptId,
					"NO_ATTEMPT",
					"Only a reserved attempt can become unknown",
				);
				if (task.result?.executionTerminal) return task;
				if (this.getOperation(taskId, "cancel")) return task;
				task.phase = "blocked_unknown";
				task.reason = reason;
				this.audit(
					kind,
					{
						reason,
						...(context ? { failure: this.failureAttributes(context) } : {}),
						...this.diagnosticData(diagnostic),
					},
					taskId,
				);
				return this.save(task);
			},
		);
	}
	setWorkspace(taskId: string, identity: Json): TaskRecord {
		return this.transaction("setWorkspace", taskId, () => {
			nonemptyEvidence(identity);
			const task = this.requireTask(taskId);
			demand(
				task.attemptId,
				"NO_ATTEMPT",
				"Workspace identity belongs to a reserved attempt",
			);
			if (task.workspace !== undefined) {
				demand(
					canonicalJson(task.workspace) === canonicalJson(identity),
					"WORKSPACE_CONFLICT",
					"Workspace identity is immutable",
				);
				return task;
			}
			demand(
				!task.result?.executionTerminal,
				"ALREADY_TERMINAL",
				"Cannot attach a workspace after terminal execution",
			);
			task.workspace = identity;
			this.audit("workspace_recorded", { digest: digest(identity) }, taskId);
			return this.save(task);
		});
	}
	/**
	 * `proof`: the node's separate provenance outcome for this manifest's outputHead (work-unit review evidence).
	 * Kept out of the manifest and every digest: its own `output_head_created` audit row, or an
	 * `output_head_unproven` row with the reason (and diagnostic) when it was asked and not obtained, written only
	 * with the first save. Undefined (switch off, role task): no row, exactly as without work units.
	 */
	saveResult(taskId: string, manifest: Json, proof?: OutputHeadProof): TaskRecord {
		return this.transaction("saveResult", taskId, () => {
			nonemptyEvidence(manifest);
			const task = this.requireTask(taskId);
			// A collection that was in flight when a disposition committed never lands on the disposed record.
			demand(!task.disposition, "ARCHIVED_TASK", "A disposed task is an operator record; a late collected result is never saved onto it");
			demand(
				task.attemptId,
				"NO_ATTEMPT",
				"Results belong to a reserved attempt",
			);
			if (task.resultManifest !== undefined) {
				demand(
					canonicalJson(task.resultManifest) === canonicalJson(manifest),
					"RESULT_CONFLICT",
					"Result manifest is immutable",
				);
				return task;
			}
			task.resultManifest = manifest;
			this.audit("result_saved", { digest: digest(manifest) }, taskId);
			const head = (manifest as { outputHead?: unknown }).outputHead;
			if (proof !== undefined && typeof head === "string") {
				if (proof.created === true) this.audit(OUTPUT_HEAD_CREATED, { outputHead: head }, taskId);
				else this.audit(OUTPUT_HEAD_UNPROVEN, { outputHead: head, reason: proof.reason, ...this.diagnosticData(proof.diagnostic) }, taskId);
			}
			const saved = this.save(task);
			// Work-unit Step 1 (a): role tasks only; under its own savepoint, never able to undo this save.
			if (isRoleTask(saved)) recordInSave(this.workUnitAccess(), saved, manifest);
			return saved;
		});
	}
	/** Narrow access for src/work-unit.ts: its own tables, the audit writer and the refusal-audited transaction. */
	workUnitAccess(): WorkUnitAccess {
		return {
			db: this.db,
			readOnly: this.readOnly,
			transaction: (action, taskId, body) => this.transaction(action, taskId, body),
			audit: (kind, value, taskId) => this.audit(kind, value, taskId),
			dispatchDisabled: () => this.dispatchStatus().disabled,
		};
	}
	recordVerification(taskId: string, receipt: Json): TaskRecord {
		return this.transaction("recordVerification", taskId, () => {
			const task = this.requireTask(taskId);
			demand(!task.disposition, "ARCHIVED_TASK", "A disposed task is an operator record; a late verifier receipt is never recorded onto it");
			demand(
				task.result?.executionTerminal,
				"NOT_TERMINAL",
				"Verification receipt requires a settled execution",
			);
			demand(
				!receiptlessUnverifiable(task.result),
				"RECEIPTLESS_UNVERIFIABLE",
				"Execution ended without a runtime receipt; it is never verified unless an operator accepts a genuine late receipt",
			);
			object(receipt);
			const intent = this.getOperation(taskId, "verify-test");
			demand(
				intent &&
					canonicalJson((intent.payload as Record<string, Json>).argv) ===
						canonicalJson(receipt.argv),
				"VERIFICATION_CONFLICT",
				"Receipt must match the original verification command",
			);
			nonemptyEvidence(receipt);
			if (task.testReceipt !== undefined) {
				demand(
					canonicalJson(task.testReceipt) === canonicalJson(receipt),
					"VERIFICATION_CONFLICT",
					"Verification receipt is immutable",
				);
				return task;
			}
			task.testReceipt = receipt;
			this.audit("verification_receipt", { digest: digest(receipt) }, taskId);
			this.clearOwnerGone(task, "verify-test", intent!.id);
			return this.save(task);
		});
	}
	/**
	 * Record, once per attempt and on the task itself, that a requested verifier argv conflicts with the
	 * attempt's immutable retained verifier evidence. Retained evidence never changes, so the same request can
	 * never succeed: the conflict is final at its first occurrence. Each distinct requested argv is audited once
	 * as `verification_conflict` (at most VERIFICATION_RECORDED_REQUESTS per attempt, kept in
	 * `recordedArgvDigests`); a repeat of a recorded request only advances count/lastAt (one bounded object per
	 * task). Returns `first` (audited now), `repeat` (already audited; the caller audits nothing) or
	 * `not_recorded` (nothing changed: archived task, no attempt, a request that IS retained evidence so this is
	 * not a request-versus-retained conflict, or the bound is reached; the caller audits the rejection). A task
	 * still waiting for its verifier gets the visible reason `verification_conflict` unless another reason is set.
	 */
	recordVerificationConflict(taskId: string, requestedArgv: string[], diagnostic?: FailureDiagnostic): "first" | "repeat" | "not_recorded" {
		return this.transaction("verificationConflict", taskId, () => {
			const task = this.requireTask(taskId);
			if (task.phase === "archived" || !task.attemptId) return "not_recorded";
			const argvs: unknown[] = [];
			if (task.testReceipt !== undefined) argvs.push((task.testReceipt as any)?.argv);
			for (const test of ((task.resultManifest as any)?.tests ?? []) as any[]) argvs.push(test?.argv);
			const resultTest = this.getOperation(taskId, "result-test");
			if (resultTest) argvs.push((resultTest.payload as any)?.argv);
			const verifyTest = this.getOperation(taskId, "verify-test");
			if (verifyTest) argvs.push((verifyTest.payload as any)?.argv);
			const retained = [...new Set(argvs.filter((argv) => argv !== undefined).map((argv) => digest(argv as Json)))].sort();
			const requestedArgvDigest = digest(requestedArgv as unknown as Json);
			// Only a request that differs from every retained verifier argv conflicts with retained evidence; any other
			// VERIFICATION_CONFLICT (a node reply for another argv, a receipt binding mismatch) is not recorded here.
			if (retained.length === 0 || retained.includes(requestedArgvDigest)) return "not_recorded";
			const retainedArgvDigests = retained.slice(0, VERIFICATION_RETAINED_DIGESTS);
			const current = task.verification?.state === "conflict" && task.verification.attemptId === task.attemptId ? task.verification : undefined;
			const recorded = current?.recordedArgvDigests ?? [];
			const repeat = recorded.includes(requestedArgvDigest);
			if (!repeat && recorded.length >= VERIFICATION_RECORDED_REQUESTS) return "not_recorded";
			const at = new Date().toISOString();
			// count and firstAt belong to the record (every recorded conflicting request of this attempt), so a
			// repeat of any recorded request advances count and never resets firstAt.
			task.verification = {
				state: "conflict",
				attemptId: task.attemptId,
				requestedArgvDigest,
				recordedArgvDigests: repeat ? recorded : [...recorded, requestedArgvDigest],
				retainedArgvDigests,
				count: Math.min((current?.count ?? 0) + 1, Number.MAX_SAFE_INTEGER),
				firstAt: current?.firstAt ?? at,
				lastAt: at,
			};
			if (!repeat)
				this.audit("verification_conflict", {
					attemptId: task.attemptId,
					requestedArgvDigest: task.verification.requestedArgvDigest,
					retainedArgvDigests,
					final: true,
					...this.diagnosticData(diagnostic),
				}, taskId);
			if (task.phase === "completed_unverified" && !task.reason) task.reason = VERIFICATION_CONFLICT_REASON;
			this.save(task);
			return repeat ? "repeat" : "first";
		});
	}
	/**
	 * Record that an unreceipted verifier claim of the current attempt has no live owner any more (the caller
	 * proved it, see Fleet). Its test effect may or may not have run, and may still be running, so it is never
	 * rerun and collection stays refused (TEST_UNKNOWN); recording it makes the outcome visible
	 * (`verification_outcome_unknown`). Idempotent: audited once per claim.
	 */
	recordVerifierOwnerGone(taskId: string, kind: "verify-test" | "result-test", operationId: string, diagnostic?: FailureDiagnostic): TaskRecord {
		return this.transaction("verifierOwnerGone", taskId, () => {
			text(operationId);
			const task = this.requireTask(taskId);
			const intent = this.getOperation(taskId, kind);
			demand(task.attemptId && intent?.id === operationId && intent.receipt === undefined && (kind !== "verify-test" || task.testReceipt === undefined),
				"OPERATION_BINDING", "Exact unreceipted verifier claim of the current attempt required");
			if (task.verification?.state === "owner_gone" && task.verification.operationId === operationId) return task;
			if (task.phase === "archived") return task;
			task.verification = { state: "owner_gone", attemptId: task.attemptId!, kind, operationId, at: new Date().toISOString() };
			if (!task.reason || task.reason === VERIFICATION_CONFLICT_REASON) task.reason = VERIFICATION_OUTCOME_UNKNOWN_REASON;
			this.audit("verification_owner_gone", { attemptId: task.attemptId!, kind, operationId, ...this.diagnosticData(diagnostic) }, taskId);
			return this.save(task);
		});
	}
	/**
	 * The owner-gone record of exactly this claim is history once the claim resolves (its receipt is recorded, or
	 * it is released as never sent): its owner was in fact alive. Clears that record and its visible reason
	 * `verification_outcome_unknown` (never another reason). Mutates `task` only; true when it changed.
	 */
	private clearOwnerGone(task: TaskRecord, kind: string, operationId: string): boolean {
		const record = task.verification;
		if (task.phase === "archived" || record?.state !== "owner_gone" || record.kind !== kind || record.operationId !== operationId || record.attemptId !== task.attemptId) return false;
		delete task.verification;
		if (task.reason === VERIFICATION_OUTCOME_UNKNOWN_REASON) delete task.reason;
		return true;
	}
	verifyResult(taskId: string, evidence: Json, exportEvidence?: Json): TaskRecord {
		return this.transaction("verifyResult", taskId, () => {
			canonicalJson(evidence);
			const task = this.requireTask(taskId);
			demand(!task.disposition, "ARCHIVED_TASK", "A disposed task is an operator record; it is never verified");
			demand(
				task.result?.executionTerminal,
				"NOT_TERMINAL",
				"Result verification requires an authoritative terminal receipt",
			);
			demand(
				!receiptlessUnverifiable(task.result),
				"RECEIPTLESS_UNVERIFIABLE",
				"Execution ended without a runtime receipt; it is never verified unless an operator accepts a genuine late receipt",
			);
			nonemptyEvidence(evidence);
			if (task.result.verified) {
				demand(
					canonicalJson(task.result.verificationEvidence) ===
						canonicalJson(evidence),
					"VERIFICATION_CONFLICT",
					"Verification evidence is immutable",
				);
				return task;
			}
			// A stored legacy-v1 result (completeness unknown) is verified here as production did; Fleet
			// itself sends one to export review before it verifies (port of r4 onto 3eb6ec2).
			demand(
				task.result.exportIncomplete === undefined &&
					(task.resultManifest === undefined || storedExport(task, this.getOperation(taskId, "result-test")).completeness !== "incomplete"),
				"EXPORT_REVIEW_REQUIRED",
				"EXPORT_REVIEW_REQUIRED: incomplete export requires explicit operator acceptance",
			);
			task.result.verified = true;
			task.result.verificationEvidence = evidence;
			if (exportEvidence !== undefined) task.result.exportEvidence = exportEvidence;
			if (task.phase === "completed_unverified") task.phase = "succeeded";
			// A conflict recorded earlier on this attempt is history now: the retained evidence verified it.
			if (task.reason === VERIFICATION_CONFLICT_REASON) delete task.reason;
			this.audit("result_verified", {}, taskId);
			return this.save(task);
		});
	}
	/**
	 * Durable record of a genuine runtime receipt for the SAME session/turn/command that
	 * appeared after a receipt-less settlement. A contradiction only: phase, held,
	 * executionTerminal and verified never change. Archived tasks are never re-observed.
	 */
	recordLateReceipt(
		taskId: string,
		late: Omit<LateReceipt, "settlementKind" | "acceptance">,
	): TaskRecord {
		return this.transaction("recordLateReceipt", taskId, () => {
			const task = this.requireTask(taskId);
			if (task.phase === "archived") return task;
			const result = task.result;
			const execution = (result?.evidence as any)?.execution;
			demand(
				task.phase === "failed" &&
					result?.executionTerminal === true &&
					result.settlement &&
					(!task.held || this.deferTerminalRelease),
				"LATE_RECEIPT_STATE",
				"Late receipts are recorded only for receipt-less failed settlements",
			);
			for (const field of [late.status, late.digest, late.observedAt]) text(field);
			demand(
				["terminal_ok", "failed"].includes(late.status) &&
					/^[0-9a-f]{64}$/.test(late.digest) &&
					Number.isFinite(Date.parse(late.observedAt)) &&
					Number.isFinite(late.terminalAt) &&
					late.terminalAt > 0 &&
					late.outcome !== null &&
					typeof late.outcome === "object" &&
					late.sessionId === task.sessionId &&
					late.turnId === task.turnId &&
					late.runtimeCommandId === execution?.commandId &&
					late.runtimeTurnId === execution?.turnId,
				"LATE_RECEIPT_BINDING",
				"Late receipt must belong to the exact settled session, turn and runtime command",
			);
			const recorded = result!.lateReceipt;
			if (recorded) {
				if (recorded.digest !== late.digest)
					this.audit(
						"late_receipt_conflict",
						{ recordedDigest: recorded.digest, digest: late.digest, status: late.status },
						taskId,
					);
				return task;
			}
			const lateReceipt: LateReceipt = {
				status: late.status,
				digest: late.digest,
				terminalAt: late.terminalAt,
				outcome: late.outcome,
				sessionId: late.sessionId,
				turnId: late.turnId,
				runtimeCommandId: late.runtimeCommandId,
				runtimeTurnId: late.runtimeTurnId,
				observedAt: late.observedAt,
				settlementKind: result!.settlement!.kind,
			};
			result!.lateReceipt = lateReceipt;
			this.audit(
				"late_receipt_contradiction",
				{
					status: late.status,
					digest: late.digest,
					settlementKind: lateReceipt.settlementKind,
					sessionId: late.sessionId,
					turnId: late.turnId,
					runtimeCommandId: late.runtimeCommandId,
					runtimeTurnId: late.runtimeTurnId,
					observedAt: late.observedAt,
					phase: task.phase,
					finality: "unchanged",
				},
				taskId,
			);
			return this.save(task);
		});
	}
	/**
	 * Audited operator acceptance of a recorded late terminal_ok receipt, re-proven by
	 * the caller on a fresh exact read. Moves the task to completed_unverified so the
	 * NORMAL verifier decides; never success, never re-reserves the released slot.
	 */
	acceptLateReceipt(
		taskId: string,
		acceptance: { actor: string; reason: string; digest: string; evidence: Json },
	): TaskRecord {
		return this.transaction("acceptLateReceipt", taskId, () => {
			const task = this.requireTask(taskId);
			text(acceptance.actor);
			text(acceptance.reason);
			nonemptyEvidence(acceptance.evidence);
			demand(task.phase !== "archived", "ARCHIVED_TASK", "Archived tasks are never re-observed or accepted");
			const late = task.result?.lateReceipt;
			if (late?.acceptance) {
				demand(
					late.acceptance.actor === acceptance.actor &&
						late.acceptance.reason === acceptance.reason &&
						late.acceptance.evidenceDigest === digest(acceptance.evidence),
					"LATE_RECEIPT_ACCEPTED",
					"Late receipt was already accepted",
				);
				return task;
			}
			demand(
				task.phase === "failed" &&
					task.result?.executionTerminal === true &&
					task.result.settlement &&
					(!task.held || this.deferTerminalRelease) &&
					late?.status === "terminal_ok",
				"LATE_RECEIPT_STATE",
				"Only a recorded late terminal_ok receipt of a receipt-less failed settlement can be accepted",
			);
			demand(
				late!.digest === acceptance.digest,
				"LATE_RECEIPT_CHANGED",
				"Fresh runtime receipt differs from the recorded late receipt",
			);
			const priorEvidenceDigest = digest(task.result!.evidence);
			const at = new Date().toISOString();
			const evidenceDigest = digest(acceptance.evidence);
			task.phase = "completed_unverified";
			task.result = {
				...task.result!,
				status: "completed_unverified",
				evidence: acceptance.evidence,
				executionTerminal: true,
				verified: false,
				lateReceipt: {
					...late!,
					acceptance: { at, actor: acceptance.actor, reason: acceptance.reason, evidenceDigest },
				},
			};
			this.audit(
				"late_receipt_accepted",
				{
					status: late!.status,
					digest: late!.digest,
					actor: acceptance.actor,
					reason: acceptance.reason,
					priorEvidenceDigest,
					evidenceDigest,
					before: "failed",
					after: "completed_unverified",
					verifier: "required",
				},
				taskId,
			);
			return this.save(task);
		});
	}
	/**
	 * Passing commands with an incomplete (or legacy-unknown) export: record the
	 * immutable review subject as `result.exportIncomplete`. The task stays
	 * `completed_unverified` (a phase every release understands) and is never
	 * verified until `acceptIncompleteExport`. Idempotent for the identical subject.
	 */
	requireExportReview(taskId: string, subject: Json, reviewDigest: string, resultTest?: Json): TaskRecord {
		return this.transaction("requireExportReview", taskId, () => {
			const task = this.requireTask(taskId);
			object(subject);
			demand(reviewDigest === exportReviewDigest(subject), "VERIFICATION_CONFLICT", "Export review digest must match its subject");
			const recorded = task.result?.exportIncomplete;
			if (recorded !== undefined) {
				demand(
					recorded.reviewDigest === reviewDigest &&
						canonicalJson(recorded.subject) === canonicalJson(subject) &&
						(resultTest === undefined || recorded.resultTestDigest === digest(resultTest)),
					"VERIFICATION_CONFLICT",
					"Export review is immutable",
				);
				return task;
			}
			// A held result-test receipt belongs to this attempt's receipt-less result-test claim on the stored result.
			const claim = this.getOperation(taskId, "result-test");
			if (resultTest !== undefined) {
				object(resultTest);
				demand(claim !== undefined && claim.receipt === undefined && claim.held === undefined && (resultTest as Record<string, Json>).manifestDigest === digest(task.resultManifest), "OPERATION_BINDING", "A held result-test receipt requires the stored result's receipt-less claim");
			}
			const value = subject as Record<string, Json>;
			demand(
				task.result?.executionTerminal &&
					!task.result.verified &&
					task.phase === "completed_unverified" &&
					task.resultManifest !== undefined &&
					value.taskId === task.id &&
					value.attemptId === task.attemptId &&
					["incomplete", "unknown"].includes(value.completeness as string),
				"NOT_TERMINAL",
				"Export review requires a settled unverified result of this attempt",
			);
			demand(subjectDescribesStored(value, task, resultTest === undefined ? claim : { ...claim!, receipt: resultTest }), "VERIFICATION_CONFLICT", "Export review subject must describe the stored passing result");
			if (resultTest !== undefined) {
				// Held once, on its claim; the task row keeps only its digest (review fx-6f923f88 F3).
				claim!.held = resultTest;
				this.db.query("UPDATE operations SET data=? WHERE task_id=? AND attempt_id=? AND kind=? AND id=?")
					.run(canonicalJson(claim as unknown as Json), taskId, task.attemptId!, "result-test", claim!.id);
			}
			task.result!.exportIncomplete = { subject, reviewDigest, requiredAt: new Date().toISOString(), ...(resultTest === undefined ? {} : { resultTestDigest: digest(resultTest) }) };
			this.audit(
				"export_review_required",
				{
					reviewDigest,
					manifestDigest: value.manifestDigest!,
					completeness: value.completeness!,
					exclusions: Array.isArray(value.exclusions) ? value.exclusions.length : null,
				},
				taskId,
				task,
			);
			return this.save(task);
		});
	}
	/**
	 * Explicit operator acceptance of a reviewed incomplete export: records who,
	 * when and which review digest, then verifies the `completed_unverified` task
	 * (`succeeded`). Refused unless the digest equals the recorded review.
	 */
	acceptIncompleteExport(taskId: string, operator: string, reviewDigest: string, evidence: Json): TaskRecord {
		return this.transaction("acceptIncompleteExport", taskId, () => {
			demand(typeof operator === "string" && /^[A-Za-z0-9._@+-]{1,128}$/.test(operator), "INVALID_INPUT", "INVALID_INPUT: operator identity required");
			demand(typeof reviewDigest === "string" && /^[a-f0-9]{64}$/.test(reviewDigest), "INVALID_INPUT", "INVALID_INPUT: reviewDigest must be a SHA256 hex digest");
			const task = this.requireTask(taskId);
			const review = task.result?.exportIncomplete;
			demand(review, "EXPORT_REVIEW_NOT_REQUIRED", "EXPORT_REVIEW_NOT_REQUIRED: task has no incomplete export awaiting review");
			if (task.result?.verified) {
				demand(
					review.acceptance?.operator === operator && review.acceptance.reviewDigest === reviewDigest,
					"VERIFICATION_CONFLICT",
					"VERIFICATION_CONFLICT: export acceptance is immutable",
				);
				return task;
			}
			const subject = review.subject as Record<string, Json>;
			demand(
				reviewDigest === review.reviewDigest &&
					review.reviewDigest === exportReviewDigest(review.subject) &&
					subject.taskId === task.id &&
					subject.attemptId === task.attemptId,
				"EXPORT_REVIEW_CHANGED",
				"EXPORT_REVIEW_CHANGED: exclusion set differs from the reviewed digest",
			);
			demand(subjectDescribesStored(subject, task, this.getOperation(taskId, "result-test")), "VERIFICATION_CONFLICT", "Export review subject must describe the stored passing result");
			demand(
				task.phase === "completed_unverified" && task.result?.executionTerminal,
				"NOT_TERMINAL",
				"Only a settled completed_unverified task awaiting export review can be accepted",
			);
			demand(
				!receiptlessUnverifiable(task.result),
				"RECEIPTLESS_UNVERIFIABLE",
				"Execution ended without a runtime receipt; it is never verified unless an operator accepts a genuine late receipt",
			);
			const acceptance = { operator, reviewDigest, acceptedAt: new Date().toISOString() };
			// Accepted: a held result-test receipt becomes the claim's receipt. The stored result is
			// never rewritten (review fx-397df5a5 F1: it is immutable and its stored form, inline or
			// externalised, never changes as a side effect); a retained verifier receipt beside a
			// held `not_run` result stays there and is joined on every read (see Fleet withResultTest).
			const claim = this.getOperation(taskId, "result-test");
			if (review.resultTestDigest !== undefined) {
				const held = heldResultTest(task, claim);
				demand(claim !== undefined && held !== undefined, "OPERATION_BINDING", "A held result-test receipt requires its receipt-less claim");
				claim.receipt = held;
				delete claim.held;
				this.db.query("UPDATE operations SET data=? WHERE task_id=? AND attempt_id=? AND kind=? AND id=?")
					.run(canonicalJson(claim as unknown as Json), taskId, task.attemptId!, "result-test", claim.id);
				this.audit("operation_receipt", { operationId: claim.id, kind: "result-test", digest: digest(held) }, taskId);
			}
			review.acceptance = acceptance;
			task.result.verified = true;
			demand(
				evidence && typeof evidence === "object" && !Array.isArray(evidence) && (evidence as Record<string, Json>).manifestDigest === subject.manifestDigest,
				"VERIFICATION_CONFLICT",
				"Verification evidence must describe the reviewed result",
			);
			nonemptyEvidence(evidence);
			// The verification evidence keeps the shape every release re-derives; the
			// acceptance and the reviewed exclusions are export evidence beside it.
			task.result.verificationEvidence = evidence;
			task.result.exportEvidence = {
				manifestDigest: subject.manifestDigest!,
				exportComplete: false,
				artifactSchema: subject.artifactSchema!,
				completeness: subject.completeness!,
				exclusions: subject.exclusions!,
				reviewDigest,
				acceptance,
				trust: "operator-accepted incomplete export; trusted node command evidence, not remote attestation",
			};
			task.phase = "succeeded";
			this.audit(
				"incomplete_export_accepted",
				{
					operator,
					reviewDigest,
					acceptedAt: acceptance.acceptedAt,
					manifestDigest: subject.manifestDigest!,
					completeness: subject.completeness!,
					exclusions: Array.isArray(subject.exclusions) ? subject.exclusions.length : null,
				},
				taskId,
				task,
			);
			return this.save(task);
		});
	}
	observability() {
		return this.db
			.transaction(() => {
				const collectedAt = new Date().toISOString();
				const daemon = this.daemonStatus();
				const gauges = this.db
					.query<
						{
							reserved_slots: number;
							active_tasks: number;
							unknown_tasks: number;
							approval_tasks: number;
						},
						[]
					>(`SELECT
				COALESCE(SUM(json_extract(data,'$.held')=1),0) AS reserved_slots,
				COALESCE(SUM(json_extract(data,'$.phase')='active'),0) AS active_tasks,
				COALESCE(SUM(json_extract(data,'$.phase') IN ('blocked_unknown','cancel_unknown')),0) AS unknown_tasks,
				COALESCE(SUM(json_extract(data,'$.phase')='approval_required'),0) AS approval_tasks
				FROM tasks`)
					.get()!;
				const heldUnknown = this.db
					.query<{ count: number }, []>(
						"SELECT COUNT(*) AS count FROM tasks WHERE json_extract(data,'$.held')=1 AND json_extract(data,'$.phase') IN ('blocked_unknown','cancel_unknown')",
					)
					.get()!.count;
				const count = (condition: string, ...params: string[]) =>
					this.db
						.query<{ count: number }, string[]>(
							`SELECT COUNT(*) AS count FROM audit WHERE ${condition}`,
						)
						.get(...params)!.count;
				const total = count("1=1");
				const enriched = count(
					"json_extract(data,'$.observability.version')=1",
				);
				const logs = this.db
					.query<
						{ sequence: number; kind: string; at: string; data: string },
						[]
					>(
						"SELECT sequence,kind,at,data FROM audit ORDER BY sequence DESC LIMIT 100",
					)
					.all()
					.reverse()
					.map((row) => {
						const data = JSON.parse(row.data);
						// A strict projection: never forward arbitrary legacy audit bodies,
						// reasons, transport errors, replies, payloads, paths or argv.
						const source =
							data.observability?.version === 1
								? data.observability.attributes
								: undefined;
						const attributes: Record<string, Json> = {};
						if (
							["unknown", "stale_poll_failure", "abandoned_poll", "cancel_unknown"].includes(
								row.kind,
							)
						)
							Object.assign(
								attributes,
								this.failureAttributes(source as FailureContext | undefined),
							);
						for (const key of [
							"taskId",
							"attemptId",
							"nodeId",
							"sessionId",
							"turnId",
							"inputDigest",
							"operationId",
							"operationKey",
							"payloadDigest",
							"receiptEventId",
							"receiptDigest",
							"contentDigest",
						])
							if (typeof source?.[key] === "string")
								attributes[key] = source[key];
						if (row.kind === "unknown_reconciled") {
							for (const key of [
								"before",
								"after",
								"receiptEventId",
								"receiptDigest",
							])
								if (typeof data[key] === "string") attributes[key] = data[key];
						}
						if (
							row.kind === "refused" ||
							row.kind === "result_validation_rejected"
						) {
							if (
								typeof data.code === "string" &&
								observableRefusalCodes.has(data.code)
							)
								attributes.code = data.code;
							if (
								["local_validation", "local_transaction_rolled_back"].includes(
									data.certainty,
								)
							)
								attributes.certainty = data.certainty;
						}
						return {
							sequence: row.sequence,
							kind: row.kind,
							at: row.at,
							coverage: source
								? "event_time_context"
								: "historical_sparse_unenriched",
							attributes,
						};
					});
				const recorded = [
					{
						operation: "submit",
						outcome: "rejected",
						reason: "key_conflict",
						count: count(
							"kind='refused' AND json_extract(data,'$.action')='submit' AND json_extract(data,'$.code')='KEY_CONFLICT'",
						),
					},
					...(["global_capacity", "no_eligible_node"] as const).map(
						(reason) => ({
							operation: "admission",
							outcome: "admission_rejected",
							reason,
							count: count(
								"kind='selection' AND json_extract(data,'$.outcome')='rejected' AND json_extract(data,'$.reason')=?",
								reason,
							),
						}),
					),
					{
						operation: "reconcile",
						outcome: "stale",
						reason: "local_poll_sequence",
						count: count("kind IN ('stale_poll','stale_poll_failure')"),
					},
					{
						operation: "reconcile",
						outcome: "reconciled",
						reason: "authoritative_observation",
						count: count("kind='unknown_reconciled'"),
					},
					...Array.from(resultValidationCodes).map((code) => ({
						operation: "result",
						outcome: "validation_rejected",
						reason: code,
						count: count(
							"kind='result_validation_rejected' AND json_extract(data,'$.code')=?",
							code,
						),
					})),
					...(
						[
							"CANCEL_PENDING",
							"UNKNOWN_EXECUTION",
							"AUTHORITY_CONFLICT",
						] as const
					).map((code) => ({
						operation: "local_mutation",
						outcome: "rejected",
						reason: code,
						count: count(
							"kind='refused' AND json_extract(data,'$.code')=?",
							code,
						),
					})),
				];
				// Lane progress of tasks in a progress phase that have a record (absent without any: unchanged output).
				const progressRows = this.db
					.query<{ id: string; progress: string }, []>(
						"SELECT id, json_extract(data,'$.progress') AS progress FROM tasks WHERE json_type(data,'$.progress') = 'object' AND json_extract(data,'$.phase') IN ('active','blocked_unknown') AND COALESCE(json_extract(data,'$.result.executionTerminal'),0) = 0 ORDER BY rowid",
					)
					.all()
					.map((row) => ({ id: row.id, progress: JSON.parse(row.progress) as TaskProgress }));
				const verdicts = ["progressing", "stalled_model", "stalled_tool", "finished_unobserved", "unknown"] as const;
				const flagged = progressRows.filter((row) => ["stalled_model", "stalled_tool", "finished_unobserved"].includes(row.progress.verdict));
				const progress = progressRows.length
					? {
							progress: {
								scope: "persisted_last_node_read_per_task",
								source: "node_transcript_file_time_and_last_entry_kind",
								counts: Object.fromEntries(verdicts.map((verdict) => [verdict, progressRows.filter((row) => row.progress.verdict === verdict).length])),
								flagged: flagged.slice(0, 100).map((row) => ({
									taskId: row.id,
									verdict: row.progress.verdict,
									lastEntryKind: row.progress.lastEntryKind ?? null,
									idleSeconds: row.progress.idleSeconds ?? null,
									lastProgressAt: row.progress.lastProgressAt ?? null,
									observedAt: row.progress.observedAt,
									stalledSince: row.progress.stall && !row.progress.stall.recovered ? row.progress.stall.since : null,
									hint: row.progress.hint,
								})),
								flaggedLimit: 100,
								action: "detection_and_operator_hint_only_never_kill_close_resend_or_reassign",
							},
						}
					: {};
				const progressWarnings = (["stalled_model", "stalled_tool", "finished_unobserved"] as const).flatMap((verdict) => {
					const n = flagged.filter((row) => row.progress.verdict === verdict).length;
					return n ? [{ reason: verdict === "finished_unobserved" ? "progress_finished_unobserved" : "progress_" + verdict, count: n }] : [];
				});
				return {
					scope: "persisted_local_snapshot",
					collectedAt,
					collectedAtSource:
						"local_wall_clock_label_not_remote_event_time_or_duration",
					gauges,
					coverage: {
						remoteLive: "unavailable_no_remote_queries",
						pendingQuestions:
							"unavailable_no_current_public_complete_question_observation",
						hubEpoch: "unavailable_not_established",
						codeRevision: "unavailable_not_established",
						audits: {
							total,
							eventTimeContext: enriched,
							historicalSparse: total - enriched,
							returnedLogs: logs.length,
							logLimit: 100,
						},
						admissionRejected:
							"new_selection_outcomes_only_historical_sparse_not_reconstructed",
						resultValidationRejected:
							"new_typed_local_validation_events_only_untyped_errors_not_classified",
						localFenceRejected:
							"recorded_typed_local_refusals_only_not_remote_fence_receipts",
						remoteFenceRejected: "unavailable_no_typed_public_remote_boundary",
						remoteCursorGaps: "unavailable_no_typed_public_remote_boundary",
						transportErrorCertainty:
							"new_typed_transport_failure_events_only_historical_and_unclassified_unavailable",
					},
					counters: {
						scope: "all_matching_recorded_audits",
						values: recorded,
						instance: {
							scope: "store_instance",
							idempotent_reuse: this.idempotentReuses,
							operation_claim_suppressed: this.operationClaimsSuppressed,
							coverage:
								"successful_submit_reserve_and_operation_reuse_only_nonpersistent_no_additional_writes_no_restart_history",
						},
					},
					durations: {
						scope: "store_instance",
						clock: "monotonic_performance_now",
						unit: "milliseconds",
						status: this.durationHistograms.size ? "available" : "unavailable",
						coverage:
							"completed_same_instance_spans_only_no_restart_or_wall_clock_reconstruction",
						boundaries: {
							enqueue_to_admission:
								"successful_submit_commit_to_first_reserve_entry_with_known_origin",
							admission:
								"reserve_entry_to_commit_or_failure_including_sqlite_busy_wait_and_failure_diagnostics",
							reconcile:
								"actual_inspect_entry_to_outcome_and_connection_cleanup_noop_excluded",
						},
						unavailableReason: this.durationHistograms.size
							? null
							: "no_completed_spans_in_this_store_instance",
						enqueueOriginLimit: 1024,
						enqueueOriginCoverage:
							"new_submissions_in_this_instance_only_oldest_origin_evicted_at_limit_no_wall_clock_fallback",
						missingEnqueueOrigins: this.missingEnqueueOrigins,
						noopsWithoutSample: this.durationNoops,
						evictedEnqueueOrigins: this.evictedEnqueueOrigins,
						telemetryFailures: this.telemetryFailures,
						boundsMs: [...durationBounds],
						finalBucket: "infinity",
						operations: (
							["enqueue_to_admission", "admission", "reconcile"] as const
						).map((operation) => ({
							operation,
							status: Array.from(this.durationHistograms.values()).some(
								(value) => value.operation === operation,
							)
								? "available"
								: "unavailable_no_completed_same_instance_span",
						})),
						values: Array.from(this.durationHistograms.values()).map(
							(value) => ({ ...value, buckets: [...value.buckets] }),
						),
					},
					warnings: [
						...(heldUnknown
							? [
									{
										reason: "held_unknown_requires_original_observation",
										count: heldUnknown,
									},
								]
							: []),
						...(gauges.approval_tasks
							? [
									{
										reason: "approval_requires_explicit_operator_review",
										count: gauges.approval_tasks,
									},
								]
							: []),
						...progressWarnings,
					],
					warningScope:
						"operator_local_only_not_external_alert_delivery_not_remote_settlement",
					logs,
					// Only while a daemon lease row exists (running, or crashed and not yet taken over).
					...(daemon ? { daemon } : {}),
					...progress,
				};
			})
			.deferred();
	}
	/** When an operation intent was claimed (its `operation_intent` audit row), or undefined. */
	operationClaimedAt(taskId: string, operationId: string): string | undefined {
		const row = this.db
			.query<{ at: string }, [string, string]>("SELECT at FROM audit WHERE task_id=? AND kind='operation_intent' AND json_extract(data,'$.id')=? ORDER BY sequence LIMIT 1")
			.get(taskId, operationId);
		return row?.at;
	}
	events(taskId: string): AuditEvent[] {
		text(taskId);
		return this.db
			.query<
				{
					sequence: number;
					task_id: string | null;
					kind: string;
					at: string;
					data: string;
				},
				[string]
			>("SELECT * FROM audit WHERE task_id=? ORDER BY sequence")
			.all(taskId)
			.map((row) => ({
				sequence: row.sequence,
				...(row.task_id ? { taskId: row.task_id } : {}),
				kind: row.kind,
				at: row.at,
				data: JSON.parse(row.data),
			}));
	}
	/**
	 * Every task's events in one read, grouped by task and ordered by sequence: the same rows and shape as
	 * `events(taskId)` for each task. For callers that need the events of ALL tasks (the dashboard snapshot):
	 * `audit` has no task_id index, so one `events()` call per task is one full table scan per task.
	 */
	eventsByTask(): Map<string, AuditEvent[]> {
		const grouped = new Map<string, AuditEvent[]>();
		const rows = this.db
			.query<{ sequence: number; task_id: string; kind: string; at: string; data: string }, []>(
				"SELECT sequence, task_id, kind, at, data FROM audit WHERE task_id IS NOT NULL ORDER BY sequence",
			)
			.all();
		for (const row of rows) {
			const event: AuditEvent = { sequence: row.sequence, taskId: row.task_id, kind: row.kind, at: row.at, data: JSON.parse(row.data) };
			const list = grouped.get(row.task_id);
			if (list) list.push(event);
			else grouped.set(row.task_id, [event]);
		}
		return grouped;
	}
	/**
	 * Consistent local snapshot of the whole database (every table: tasks,
	 * operations, audit, nodes, resource-return leases and node blocks, the
	 * result switch and fence) plus, when the snapshot has externalised
	 * results, exactly the blobs they reference in DEST.results.
	 * SQLite's VACUUM INTO writes one committed read snapshot page by page into
	 * a new private file next to the destination: no size limit, no whole-file
	 * buffer in memory, free pages dropped. The copy is switched to rollback
	 * (DELETE) journal mode, checked, its blobs are copied and verified, and only
	 * then is it published under the destination name with an exclusive link,
	 * so DEST never names an incomplete backup. Any failure removes everything
	 * this call created.
	 */
	backup(destination: string): {
		path: string;
		sha256: string;
		bytes: number;
		directorySynced: boolean;
		results: { path: string | null; blobs: number; bytes: number; inventorySha256: string };
	} {
		demand(!this.readOnly, "READ_ONLY", "Store is read-only");
		let fd: number | undefined;
		// Artifacts this call created exclusively; removed if the backup fails.
		const created: string[] = [];
		let stagingDirectory: string | undefined;
		let resultsDirectory: string | undefined;
		try {
			text(destination);
			const path = resolve(destination);
			const resultsPath = `${path}.results`;
			// A backup to this destination that was killed leaves its staging directory (and possibly an
			// unpublished DEST.results). Remove only what is provably its own; name anything else.
			recoverBackupLeftovers(path, resultsPath);
			// Refuse stale SQLite companions too: opening the copy must never replay
			// a pre-existing journal. The parent directory must be operator-owned.
			// An existing result directory is never merged into.
			for (const file of [
				path,
				`${path}-wal`,
				`${path}-shm`,
				`${path}-journal`,
				resultsPath,
			]) {
				try {
					lstatSync(file);
					throw new FleetError("BACKUP_EXISTS", "backup_destination_exists");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			// VACUUM INTO only creates a new file: give it an exclusive owner-only directory.
			const token = randomUUID();
			stagingDirectory = `${path}.backup-${token}`;
			mkdirSync(stagingDirectory, { mode: 0o700 });
			created.push(stagingDirectory);
			// The ownership record a retry after a kill uses as proof (recoverBackupLeftovers).
			writeFileSync(join(stagingDirectory, BACKUP_OWNER), JSON.stringify({ tool: BACKUP_TOOL, token, destination: path, host: hostname(), pid: process.pid }), { flag: "wx", mode: 0o600 });
			const staging = join(stagingDirectory, "snapshot.sqlite");
			this.db.query("VACUUM INTO ?").run(staging);
			chmodSync(staging, 0o600);
			const copy = new Database(staging, {
				readwrite: true,
				create: false,
				strict: true,
			});
			const external: string[] = [];
			try {
				copy.exec("PRAGMA busy_timeout=10000; PRAGMA synchronous=FULL;");
				// Readers of the copy need no WAL/SHM (sqlite.org/wal.html#read_only_databases).
				const mode = copy
					.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE")
					.get();
				demand(mode?.journal_mode === "delete", "BACKUP_FAILED", "backup_failed");
				demand(
					copy.query<{ quick_check: string }, []>("PRAGMA quick_check").get()?.quick_check === "ok",
					"BACKUP_FAILED",
					"backup_failed",
				);
				const header = copy
					.query<{ user_version: number; application_id: number }, []>(
						"SELECT (SELECT user_version FROM pragma_user_version) AS user_version, (SELECT application_id FROM pragma_application_id) AS application_id",
					)
					.get()!;
				const meta = copy
					.query<{ schema_version: number }, []>("SELECT schema_version FROM fleet_meta WHERE id=1")
					.get();
				demand(
					header.application_id === 0x47464c54 && meta?.schema_version === header.user_version,
					"BACKUP_FAILED",
					"backup_failed",
				);
				// Only the small stored forms reach this process, one row at a time.
				for (const row of copy
					.query<{ stored: string }, []>(
						"SELECT data -> '$.resultExternal' AS stored FROM tasks WHERE json_type(data,'$.resultExternal') IS NOT NULL ORDER BY rowid",
					)
					.iterate())
					external.push(row.stored);
			} finally {
				copy.close(true);
			}
			// Blobs before the database name: DEST only appears once every referenced
			// blob is copied byte-for-byte and the copy's results rehydrate.
			const blobs = new Map<string, number>();
			if (external.length > 0) {
				writeFileSync(join(stagingDirectory, BACKUP_RESULTS_INTENT), "", { flag: "wx", mode: 0o600 });
				mkdirSync(resultsPath, { mode: 0o700 });
				created.push(resultsPath);
				resultsDirectory = resultsPath;
				writeFileSync(join(stagingDirectory, BACKUP_RESULTS_OWNER), fileIdentity(resultsPath)!, { flag: "wx", mode: 0o600 });
				const target = new ResultStore(resultsPath);
				for (const stored of external)
					for (const ref of this.results.copyTo(target, JSON.parse(stored)))
						blobs.set(ref.sha256, ref.bytes);
			}
			fd = openSync(staging, "r+");
			fsyncSync(fd);
			const hash = createHash("sha256");
			const chunk = Buffer.allocUnsafe(1024 * 1024);
			let bytes = 0;
			for (let n: number; (n = readSync(fd, chunk, 0, chunk.length, bytes)) > 0; bytes += n)
				hash.update(chunk.subarray(0, n));
			closeSync(fd);
			fd = undefined;
			demand(bytes > 0, "BACKUP_FAILED", "backup_failed");
			const sha256 = hash.digest("hex");
			// From here a retry after a kill treats an absent DEST as published and moved away (its results stay).
			writeFileSync(join(stagingDirectory, BACKUP_PUBLISH_INTENT), "", { flag: "wx", mode: 0o600 });
			// Exclusive publication: never replaces a destination created meanwhile.
			linkSync(staging, path);
			created.push(path);
			removeBackupStaging(stagingDirectory);
			// Flushes the entries of both the database file and its result directory.
			const directorySynced = syncDirectory(dirname(path));
			const inventory = [...blobs]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([sha, size]) => `${sha} ${size}\n`)
				.join("");
			created.length = 0;
			return {
				path,
				sha256,
				bytes,
				directorySynced,
				results: {
					path: external.length > 0 ? resultsPath : null,
					blobs: blobs.size,
					bytes: [...blobs.values()].reduce((sum, n) => sum + n, 0),
					inventorySha256: createHash("sha256").update(inventory).digest("hex"),
				},
			};
		} catch (error) {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {}
				fd = undefined;
			}
			// Staging last: its ownership record outlives the other artifacts if this cleanup is killed. A
			// DEST.results holding anything this call did not write is kept, with the staging directory as the
			// proof a retry names (BACKUP_LEFTOVER).
			let keepStaging = false;
			for (const file of created.reverse()) {
				try {
					if (file === stagingDirectory) {
						if (!keepStaging) removeBackupStaging(file);
					} else if (file === resultsDirectory) {
						if (!removeBackupResults(file)) keepStaging = true;
					} else rmSync(file, { recursive: true, force: true });
				} catch {}
			}
			if (error instanceof FleetError) throw error;
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new FleetError("BACKUP_EXISTS", "backup_destination_exists");
			throw new FleetError("BACKUP_FAILED", "backup_failed");
		}
	}
	close(): void {
		this.db.close();
	}
}
