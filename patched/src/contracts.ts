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
	transport: { command: string; args: string[] };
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
export interface TaskResult {
	status: Phase;
	evidence: Json;
	executionTerminal: boolean;
	verified: boolean;
	verificationEvidence?: Json;
}
export interface VerificationBinding {
	originalId: string;
	originalInputDigest: string;
	candidateDigest: string;
	scope: string;
	implementationSession: string;
}
export interface VerificationDisposition {
	binding: VerificationBinding;
	tests: Array<{ argv: string[]; exit: number; stdoutDigest: string; stderrDigest: string }>;
	independentReview: {
		session: string;
		candidateDigest: string;
		scope: string;
		verdict: "clean" | "failed" | "unknown";
		receiptDigest: string;
	};
	status: "covered" | "failed" | "unknown";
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
	sessionId?: string;
	sessionValidated?: boolean;
	turnId?: string;
	held: boolean;
	reason?: string;
	result?: TaskResult;
	workspace?: Json;
	resultManifest?: Json;
	testReceipt?: Json;
	pollIssued?: number;
	pollApplied?: number;
	/** Explicit verifier relationship; never inferred from task prose or terminal phase. */
	verification?: VerificationBinding;
	verificationDisposition?: VerificationDisposition;
}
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
