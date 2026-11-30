import type { InputPackage } from "./inputs";
import type { ApprovalContract } from "./approval";

export type Json =
	| null
	| boolean
	| number
	| string
	| Json[]
	| { [key: string]: Json };

export interface NodeConfig {
	id: string;
	os: string;
	arch: string;
	roots: Record<string, string>;
	workspaceRoot: string;
	/** Legacy field from slot-based scheduling; accepted but no longer enforced. */
	maxConcurrency?: number;
	enabled: boolean;
	draining: boolean;
	reachable: boolean;
	sdkReady: boolean;
	modelReady: boolean;
	models: string[];
	modelProfiles?: string[];
	/**
	 * Coordinator stdio transport. `timeoutMs` bounds each call over it (initialize, tools/list and every
	 * tool call); absent = the OS default (see `nodeRpcTimeoutMs`).
	 */
	transport: { command: string; args: string[]; timeoutMs?: number };
	workspaceTransport?: { command: string; args: string[] };
	sdkTransport?: { command: string; args: string[] };
	operations: string[];
}

export interface SessionAuthority {
	sessionId: string;
	cwd: string;
	endpointGeneration: number;
	endpointIncarnation: string;
}

export interface TaskInput {
	schemaVersion: 1;
	key: string;
	caller: string;
	repoId: string;
	baseCommit: string;
	prompt: string;
	required: {
		os?: string;
		arch?: string;
		model?: string;
		modelProfile?: string;
		nodeId?: string;
		operations?: string[];
	};
	preferences?: string[];
	/** Work-unit Step 1: accepted only while the work-unit switch is on (validateTaskInput). */
	workUnit?: { role: "report" } | { role: "review"; subject: { taskId: string; branch: string } };
	approvalContract?: ApprovalContract;
	inputPackage?: InputPackage;
}

export type Phase =
	| "queued"
	| "preparing"
	| "dispatching"
	| "active"
	| "approval_required"
	| "blocked_unknown"
	| "cancel_unknown"
	| "completed_unverified"
	| "succeeded"
	| "failed"
	| "archived"
	| "cancelled";
export interface ArchiveEvidence {
	/** Caller-supplied annotations, never authorization or broker evidence. */
	notes?: Json;
	/** Required in addition to node_retired when no session/create outcome exists. */
	noSessionConfirmation?: { kind: "never_started" | "create_outcome_unknown_operator_confirmed"; reason: string };
	operatorOverride?: {
		kind: "never_started" | "create_outcome_unknown_operator_confirmed" | "node_retired";
		reason: string;
	};
}
export type DispositionKind = "deployed" | "superseded" | "review-recorded" | "discarded";
/**
 * Operator disposition of a completed_unverified task: an audited operator RECORD, never Fleet
 * verification. The task moves to the terminal archived phase; it never becomes succeeded.
 */
export interface DispositionRequest {
	kind: DispositionKind;
	reason: string;
	/** deployed only: the commit the operator states the work landed in (7-40 hex). Recorded, not verified. */
	commit?: string;
	/** superseded only: an existing different task. */
	supersededBy?: string;
	/** review-recorded only. */
	subject?: string;
	verdict?: "clean" | "not-clean";
	/** Audited reason when the task's node was unregistered (the archive node_retired override). */
	nodeRetired?: string;
}
export interface TaskDisposition extends DispositionRequest {
	actor: string;
	at: string;
	/** digest of the normalised request; with actor, the idempotency identity. */
	requestDigest: string;
	/** Fixed wording of what the record means (and does not mean). */
	statement: string;
	verifiedByFleet: false;
}
/**
 * Terminal settlement of a turn that is provably over but has NO runtime command
 * receipt. Always paired with status "failed"; never success, never verifiable.
 */
export interface ReceiptlessSettlement {
	kind: "failed_without_receipt" | "ended_without_receipt";
	/** Runtime receiptState that was observed (missing/absent); never "present". */
	receiptState: string;
	/** Operator-facing original failure cause (bounded, control-stripped, redacted). */
	cause: string;
	/** Fleet-clock instant of the confirming poll. */
	settledAt: string;
	/** Inspect keeps a read-only late-receipt check for the exact turn until this instant. */
	lateObservationUntil: string;
}
/**
 * A runtime receipt for the SAME session/turn/runtime command that appeared AFTER a
 * receipt-less settlement. Recorded as a durable contradiction; never rewrites finality.
 */
export interface LateReceipt {
	/** Runtime outcome kind of the late receipt (terminal_ok, failed, ...). */
	status: string;
	/** SHA256 of the canonical exact runtime execution record. */
	digest: string;
	/** Runtime terminal instant (ms) carried by the receipt. */
	terminalAt: number;
	/** Bounded structured outcome codes of the receipt (no free text beyond the cap). */
	outcome: { [key: string]: Json };
	sessionId: string;
	turnId: string;
	runtimeCommandId: string;
	runtimeTurnId: string;
	observedAt: string;
	settlementKind: ReceiptlessSettlement["kind"];
	/** Present only after an audited operator acceptance of a terminal_ok late receipt. */
	acceptance?: { at: string; actor: string; reason: string; evidenceDigest: string };
}
export interface TaskResult {
	status: Phase;
	evidence: Json;
	executionTerminal: boolean;
	verified: boolean;
	verificationEvidence?: Json;
	settlement?: ReceiptlessSettlement;
	lateReceipt?: LateReceipt;
}
export interface TaskRecord {
	id: string;
	input: TaskInput;
	inputDigest: string;
	nodeId?: string;
	nodeSnapshot?: NodeConfig;
	attemptId?: string;
	phase: Phase;
	archivedFrom?: { phase: Phase; reason?: string; result?: TaskResult };
	archivedAt?: string;
	archiveActor?: string;
	archiveEvidenceDigest?: string;
	/** Present only on a task archived by `task dispose`. */
	disposition?: TaskDisposition;
	sessionId?: string;
	sessionValidated?: boolean;
	turnId?: string;
	held: boolean;
	reason?: string;
	result?: TaskResult;
	workspace?: Json;
	resultManifest?: Json;
	testReceipt?: Json;
	/**
	 * Last recorded verifier outcome that is NOT a receipt, for the current attempt: a final conflict between a
	 * requested verifier argv and the attempt's immutable retained verifier evidence, or a verifier claim whose
	 * owner is gone without a receipt (never rerun). Bounded: one object per task, digests only.
	 */
	verification?: VerificationRecord;
	pollIssued?: number;
	pollApplied?: number;
}
export type VerificationRecord =
	| {
			state: "conflict";
			attemptId: string;
			requestedArgvDigest: string;
			/** Distinct requested argv digests already audited for this attempt (bounded, see store.ts). */
			recordedArgvDigests: string[];
			/** Digests of every verifier argv retained for the attempt (receipt, cached manifest tests, result-test). */
			retainedArgvDigests: string[];
			/** Conflicting requests recorded for this attempt, repeats included; firstAt is the first of them. */
			count: number;
			firstAt: string;
			lastAt: string;
	  }
	| {
			state: "owner_gone";
			attemptId: string;
			kind: "verify-test" | "result-test";
			operationId: string;
			at: string;
	  };
/** A task row without its result: what scheduling, placement and listings need. */
export type TaskState = Omit<TaskRecord, "resultManifest">;
export interface OperationIntent {
	id: string;
	key: string;
	digest: string;
	taskId: string;
	attemptId: string;
	kind: string;
	payload: Json;
	/** Immutable evidence returned for this exact persisted operation claim. */
	receipt?: Json;
	/** Mutable owner lease of an operator-run claim; never part of the payload digest or the receipt. */
	lease?: OperationLease;
}
/** A live process that currently owns an operator-run start. Expiry or a dead same-host pid frees it. */
export interface OperationLease {
	owner: string;
	pid: number;
	host: string;
	expiresAt: number;
}
export interface Observation {
	eventId: string;
	/** SHA256 of canonical JSON of the observation excluding eventId and digest. */
	digest: string;
	sessionId: string;
	turnId?: string;
	status: Exclude<Phase, "queued" | "archived">;
	terminal: boolean;
	evidence: Json;
	settlement?: ReceiptlessSettlement;
}
export interface AuditEvent {
	sequence: number;
	taskId?: string;
	kind: string;
	at: string;
	data: Json;
}
export interface NodeExclusion {
	nodeId: string;
	reasons: string[];
}
export interface Selection {
	nodeId?: string;
	exclusions: NodeExclusion[];
}
