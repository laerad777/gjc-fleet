import { Database } from "bun:sqlite";
import { consumeArchiveObservation } from "./fleet";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type {
	AuditEvent,
	Json,
	LateReceipt,
	NodeConfig,
	Observation,
	OperationIntent,
	OperationLease,
	SessionAuthority,
	TaskInput,
	TaskRecord,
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
	text,
	validateNode,
	validateObservation,
	validateTaskInput,
} from "./core";
import { type AdmissionPolicy, DEFAULT_ADMISSION_POLICY, type HeldCharge, type ResourceSample } from "./admission";
import { type FailureDiagnostic, failureDiagnostic, normalizeDiagnostic } from "./diagnostic";

type DataRow = { data: string };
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
export const OPERATOR_RELEASE_STATEMENT = "Released by operator: the session was NOT observed gone and may still be running on the node. It stays reported as possibly running until a later fresh listing shows it gone.";
export type ResourceReturnStatus =
	| { state: "returned"; observedGone: true; observed: string; afterOperatorRelease: boolean }
	| { state: "released_by_operator_unconfirmed"; observedGone: false; possiblyRunningOnNode: true; statement: string; operator: string; reason: string; nodeId: string | null; sessionId: string | null; at: string | null };
export class FleetStore {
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
			const version = this.db
				.query<{ user_version: number }, []>("PRAGMA user_version")
				.get()!.user_version;
			demand(
				version === 2 || version === 1 || (!this.readOnly && version === 0),
				"SCHEMA_VERSION",
				"Unsupported database schemaVersion",
			);
			const applicationId = this.db
				.query<{ application_id: number }, []>("PRAGMA application_id")
				.get()!.application_id;
			const tables = this.db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
				)
				.all();
			demand(
				applicationId === 0x47464c54 ||
					(!this.readOnly &&
						applicationId === 0 &&
						version === 0 &&
						tables.length === 0),
				"SCHEMA_VERSION",
				"Refusing an unrelated database",
			);
			if (this.readOnly) {
				this.validateMetadata(version);
				return;
			}
			chmodSync(dbPath, 0o600);
			this.db.exec(
				"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;",
			);
			try {
				if (version === 1) {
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
				this.validateMetadata();
				this.db.exec(
					"PRAGMA application_id=1195789396; PRAGMA user_version=2; COMMIT;",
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
	private validateMetadata(expectedVersion = 2): void {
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
	private audit(
		kind: string,
		data: Json,
		taskId?: string,
		knownTask?: TaskRecord,
	): void {
		// Only facts known at this event are retained. Never enrich historical
		// events from a later task row or infer a hub epoch from endpoint state.
		const task = knownTask ?? (taskId ? this.task(taskId) : undefined);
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
	private save(task: TaskRecord): TaskRecord {
		this.db
			.query("UPDATE tasks SET data=? WHERE id=?")
			.run(canonicalJson(task), task.id);
		return task;
	}
	private requireTask(id: string): TaskRecord {
		text(id);
		const task = this.task(id);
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
			if (this.tasks().some((task) => task.nodeId === nodeId)) throw new Error("node_has_tasks");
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
				!this.tasks().some(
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
				validateTaskInput(input);
				const inputDigest = digest(input);
				knownInputDigest = inputDigest;
				const existing = this.db
					.query<DataRow, [string, string]>(
						"SELECT data FROM tasks WHERE caller=? AND request_key=?",
					)
					.get(input.caller, input.key);
				if (existing) {
					const task: TaskRecord = JSON.parse(existing.data);
					demand(
						task.inputDigest === inputDigest,
						"KEY_CONFLICT",
						"Caller/key already identifies a different task input",
					);
					return task;
				}
				this.assertDispatchEnabled();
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
	tasks(): TaskRecord[] {
		return this.db
			.query<DataRow, []>("SELECT data FROM tasks ORDER BY rowid")
			.all()
			.map((row) => JSON.parse(row.data));
	}
	task(id: string): TaskRecord | undefined {
		text(id);
		const row = this.db
			.query<DataRow, [string]>("SELECT data FROM tasks WHERE id=?")
			.get(id);
		return row ? JSON.parse(row.data) : undefined;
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
	heldCharges(): Map<string, HeldCharge[]> {
		const out = new Map<string, HeldCharge[]>();
		const reservedAt = new Map(
			this.db
				.query<{ task_id: string; at: string }, []>("SELECT task_id, MAX(at) AS at FROM audit WHERE kind='reserved' AND task_id IS NOT NULL GROUP BY task_id")
				.all()
				.map((row) => [row.task_id, Date.parse(row.at)] as const)
				.filter(([, at]) => Number.isFinite(at)),
		);
		for (const task of this.tasks()) {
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
	reserve(
		taskId: string,
		resources?: { samples: ReadonlyMap<string, ResourceSample>; policy?: AdmissionPolicy },
	): TaskRecord {
		return this.reserveInternal(taskId, resources);
	}
	private reserveInternal(
		taskId: string,
		resources?: { samples: ReadonlyMap<string, ResourceSample>; policy?: AdmissionPolicy },
		eligible?: (task: TaskRecord) => boolean,
	): TaskRecord {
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
				const selection = selectNode(
					task.input,
					this.nodes(),
					this.tasks(),
					resources
						? {
								samples: resources.samples,
								held: this.heldCharges(),
								now,
								policy,
							}
						: undefined,
				);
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
				if (!selection.nodeId) {
					outcome = "rejected";
					task.reason = "no_eligible_node";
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
				this.audit(
					"reserved",
					{ nodeId: task.nodeId, attemptId: task.attemptId },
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
	reserveQueued(taskId: string, resources: { samples: ReadonlyMap<string, ResourceSample> }): TaskRecord | undefined {
		let selected = false;
		const result = this.reserveInternal(taskId, resources, task => {
			if (task.phase !== "queued" || task.attemptId || task.sessionId || task.held ||
				this.db.query("SELECT 1 FROM operations WHERE task_id=? LIMIT 1").get(taskId)) return false;
			selected = true;
			return true;
		});
		return selected ? result : undefined;
	}
	beginOperation(taskId: string, kind: string, payload: Json): OperationIntent {
		return this.operation(taskId, kind, payload, false)!;
	}
	claimOperation(
		taskId: string,
		kind: string,
		payload: Json,
	): OperationIntent | null {
		return this.operation(taskId, kind, payload, true);
	}
	claimResultTest(taskId: string, argv: string[]): OperationIntent | null {
		return this.claimOperation(taskId, "result-test", resultTestBinding(this.requireTask(taskId), argv));
	}
	private hasTable(name: string): boolean {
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
	recordResourceReturnUnknown(taskId: string, reason: string, diagnostic?: FailureDiagnostic): void {
		this.recordResourceReturnOutcome(taskId, "resource_return_unknown", reason, null, diagnostic);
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
		if (confirmed) return { state: "returned", observedGone: true, observed: String((confirmed.payload as any)?.observed), afterOperatorRelease: Boolean(released) };
		if (!released) return undefined;
		const p = released.payload as any;
		return { state: "released_by_operator_unconfirmed", observedGone: false, possiblyRunningOnNode: true, statement: OPERATOR_RELEASE_STATEMENT, operator: String(p.operator), reason: String(p.reason), nodeId: p.nodeId ?? this.task(taskId)?.nodeId ?? null, sessionId: p.sessionId ?? null, at: p.at ?? null };
	}
	getOperation(taskId: string, kind: string): OperationIntent | undefined {
		text(kind);
		const task = this.requireTask(taskId);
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
			return intent;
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
		const task = this.requireTask(taskId);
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
	): OperationIntent | null {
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
				const id = randomUUID();
				const intent: OperationIntent = {
					id,
					key: id,
					digest: payloadDigest,
					taskId,
					attemptId: task.attemptId!,
					kind,
					payload: JSON.parse(canonicalJson(payload)),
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
				!this.tasks().some(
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
			task.archivedFrom = { phase: task.phase, ...(task.reason !== undefined ? { reason: task.reason } : {}),
				...(task.result !== undefined ? { result: task.result } : {}) };
			task.archivedAt = new Date().toISOString();
			task.archiveActor = actor;
			task.archiveEvidenceDigest = evidenceDigest;
			task.phase = "archived";
			if (task.held) this.audit("released", { attemptId: task.attemptId ?? null, cause: "archived" }, taskId);
			task.held = false;
			this.audit("archived", { archivedFrom: task.archivedFrom as unknown as Json,
				archivedAt: task.archivedAt, actor, evidenceDigest, observation: {nodeId: evidence.nodeId, capturedAt: evidence.capturedAt, command: evidence.command, rawResponseDigest: evidence.rawResponseDigest}, request: evidence.request }, taskId);
			return this.save(task);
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
			const owner = this.tasks().find(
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
	observe(
		taskId: string,
		observation: Observation,
		pollSequence?: number,
	): TaskRecord {
		return this.transaction("observe", taskId, () => {
			validateObservation(observation);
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
	saveResult(taskId: string, manifest: Json): TaskRecord {
		return this.transaction("saveResult", taskId, () => {
			nonemptyEvidence(manifest);
			const task = this.requireTask(taskId);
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
			return this.save(task);
		});
	}
	recordVerification(taskId: string, receipt: Json): TaskRecord {
		return this.transaction("recordVerification", taskId, () => {
			const task = this.requireTask(taskId);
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
			return this.save(task);
		});
	}
	verifyResult(taskId: string, evidence: Json): TaskRecord {
		return this.transaction("verifyResult", taskId, () => {
			canonicalJson(evidence);
			const task = this.requireTask(taskId);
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
			task.result.verified = true;
			task.result.verificationEvidence = evidence;
			if (task.phase === "completed_unverified") task.phase = "succeeded";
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
	observability() {
		return this.db
			.transaction(() => {
				const collectedAt = new Date().toISOString();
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
					],
					warningScope:
						"operator_local_only_not_external_alert_delivery_not_remote_settlement",
					logs,
				};
			})
			.deferred();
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
	backup(destination: string): {
		path: string;
		sha256: string;
		bytes: number;
		directorySynced: boolean;
	} {
		demand(!this.readOnly, "READ_ONLY", "Store is read-only");
		let fd: number | undefined;
		try {
			text(destination);
			const path = resolve(destination);
			// Refuse stale SQLite companions too: opening the copy must never replay
			// a pre-existing journal. The parent directory must be operator-owned.
			for (const file of [
				path,
				`${path}-wal`,
				`${path}-shm`,
				`${path}-journal`,
			]) {
				try {
					lstatSync(file);
					throw new FleetError("BACKUP_EXISTS", "backup_destination_exists");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			const snapshot = this.db
				.transaction(() => {
					// A read pins one committed WAL view throughout page counting and
					// sqlite3_serialize's pager reads; no checkpoint or raw file copy.
					this.db
						.query("SELECT schema_version FROM fleet_meta WHERE id=1")
						.get();
					const pages = this.db
						.query<{ page_count: number }, []>("PRAGMA page_count")
						.get()!.page_count;
					const pageSize = this.db
						.query<{ page_size: number }, []>("PRAGMA page_size")
						.get()!.page_size;
					demand(
						pages * pageSize > 0 && pages * pageSize <= 256 * 1024 * 1024,
						"BACKUP_LIMIT",
						"backup_size_limit_256_mib",
					);
					const bytes = this.db.serialize();
					demand(
						bytes.byteLength === pages * pageSize,
						"BACKUP_FAILED",
						"backup_failed",
					);
					return bytes;
				})
				.deferred();
			fd = openSync(path, "wx", 0o600);
			writeFileSync(fd, snapshot);
			closeSync(fd);
			fd = undefined;
			// serialize preserves the WAL-mode header. Convert only this owned
			// destination using SQLite's supported journal transition so its first
			// reader needs no WAL/SHM creation (sqlite.org/wal.html#read_only_databases).
			const copy = new Database(path, {
				readwrite: true,
				create: false,
				strict: true,
			});
			try {
				copy.exec("PRAGMA busy_timeout=10000; PRAGMA synchronous=FULL;");
				const mode = copy
					.query<{ journal_mode: string }, []>("PRAGMA journal_mode=DELETE")
					.get();
				demand(
					mode?.journal_mode === "delete",
					"BACKUP_FAILED",
					"backup_failed",
				);
			} finally {
				copy.close(true);
			}
			fd = openSync(path, "r+");
			fsyncSync(fd);
			const finalBytes = readFileSync(fd);
			demand(
				finalBytes.byteLength === snapshot.byteLength,
				"BACKUP_FAILED",
				"backup_failed",
			);
			const sha256 = createHash("sha256").update(finalBytes).digest("hex");
			closeSync(fd);
			fd = undefined;
			let directorySynced = false;
			// Windows does not expose portable directory fsync through node:fs.
			if (process.platform !== "win32") {
				fd = openSync(dirname(path), "r");
				try {
					fsyncSync(fd);
					directorySynced = true;
				} catch (error) {
					if (
						!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(
							(error as NodeJS.ErrnoException).code ?? "",
						)
					)
						throw error;
				}
				closeSync(fd);
				fd = undefined;
			}
			return { path, sha256, bytes: finalBytes.byteLength, directorySynced };
		} catch (error) {
			if (error instanceof FleetError) throw error;
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				throw new FleetError("BACKUP_EXISTS", "backup_destination_exists");
			throw new FleetError("BACKUP_FAILED", "backup_failed");
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {}
			}
		}
	}
	close(): void {
		this.db.close();
	}
}
