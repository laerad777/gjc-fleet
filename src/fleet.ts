import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { ArchiveEvidence, DispositionRequest, NodeConfig, TaskDisposition, TaskInput, TaskRecord, TaskState, OperationIntent, OperationLease, Json } from "./contracts";
import type { ApprovalDiscovery, ApprovalSessionContext, FleetOptions, NativeWorkflowQuestion, TaskApprovalBackend, TaskApprovalChannel } from "./approval";
import { DISPOSITION_LIMITS, FleetStore, normaliseDisposition, resultTestBinding, type FailureContext } from "./store";
import { conditionDiagnostic, type DiagnosticCondition, type DiagnosticStep, type FailureDiagnostic, failureDiagnostic } from "./diagnostic";
import {
	canonicalJson,
	demand,
	digest,
	FleetError,
	observationDigest,
	nonemptyEvidence,
	receiptlessUnverifiable,
	validateTaskInput,
} from "./core";
import { classifyCreateRefusal, nodeRpc, type StdioRpc, TransportError } from "./rpc";
import { nodeOperation, oneShot, NodeReplyError, PREFLIGHT_PASSED } from "./node";
import { discoverOrdinary } from "./ordinary";
import {
	abortOwnedSession,
	closeOwnedSession,
	confirmReceiptlessEnd,
	EXECUTION_FAILURE_REPORTED,
	failedExecutionReceipt,
	failureReported,
	LATE_RECEIPT_WINDOW_MS,
	lateReceiptObservation,
	type LateReceiptBinding,
	readSessionAuthority,
	readExecution,
	receiptlessTurnEnd,
	settledExecution,
	type ReceiptlessCandidate,
} from "./execution";
import { validateInputPackage } from "./inputs";
import { inputOptions, isRoleTask, type OutputHeadProof, recordCached, workUnitState } from "./work-unit";
import {
	entryKind,
	PROGRESS_CLOCK_TOLERANCE_SECONDS,
	progressSessionLimit,
	type ProgressConfig,
	progressConfig,
	progressEligible,
	progressOrderToleranceMs,
	ProgressRouteError,
	type ProgressReading,
	readNodeProgress,
	type SessionReading,
} from "./progress";
import {
	sha256,
	safeRelative,
	excluded,
	validateSelectedOutputs,
	type WorkspaceIdentity,
	type ResultManifest,
} from "./workspace";

/**
 * Upper bound on how long the owner of a verifier claim (verify-test, result-test) is presumed alive when it
 * cannot be checked (another host, or a claim written before owner leases existed). After it, an unreceipted
 * claim's outcome is recorded as unknown; the test is never rerun.
 */
export const VERIFIER_OWNER_BOUND_MS = 24 * 60 * 60_000;
/** Owners of verifier calls running in THIS process (a same-pid lease whose owner is absent here has ended). */
const liveVerifierOwners = new Set<string>();

export function validateTestEvidence(
	identity: WorkspaceIdentity,
	test: any,
): void {
	demand(
		test &&
			test.cwd === identity.path &&
			Array.isArray(test.argv) &&
			test.argv.length > 0 &&
			test.argv.every((s: any) => typeof s === "string") &&
			Number.isInteger(test.exit) &&
			test.exit >= 0 &&
			test.exit <= 255 &&
			typeof test.stdout === "string" &&
			typeof test.stderr === "string" &&
			sha256(test.stdout) === test.stdoutDigest &&
			sha256(test.stderr) === test.stderrDigest &&
			typeof test.startedAt === "string" &&
			typeof test.endedAt === "string" &&
			Number.isFinite(Date.parse(test.startedAt)) &&
			Number.isFinite(Date.parse(test.endedAt)),
		"TEST_EVIDENCE",
		"Invalid command evidence",
	);
}
export function validateResult(
	identity: WorkspaceIdentity,
	value: any,
): asserts value is ResultManifest {
	demand(
		value?.schemaVersion === 1 &&
			canonicalJson(value.identity) === canonicalJson(identity),
		"RESULT_BINDING",
		"Result must own exact input, attempt and node",
	);
	demand(
		typeof value.patch === "string" &&
			sha256(value.patch) === value.patchDigest,
		"RESULT_DIGEST",
		"Patch digest mismatch",
	);
	demand(
		/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.outputHead),
		"RESULT_HEAD",
		"Exact output commit required",
	);
	demand(
		value.producer &&
			["platform", "arch", "bun"].every(
				(key) =>
					typeof value.producer[key] === "string" &&
					value.producer[key].length > 0,
			),
		"RESULT_PRODUCER",
		"Result reader runtime identity required",
	);
	demand(
		Array.isArray(value.files) &&
			value.files.length <= 1024 &&
			Array.isArray(value.tests),
		"RESULT_SCHEMA",
		"Bounded file and test lists required",
	);
	let total = 0;
	const seen = new Set<string>();
	if (value.custody !== undefined) {
		const paths = validateSelectedOutputs(value.custody.paths);
		demand(value.custody.kind === "selected" && canonicalJson(paths) === canonicalJson(value.custody.paths) && value.custody.selectionDigest === sha256(canonicalJson(paths)) && canonicalJson(value.files.map((f: any) => f.path)) === canonicalJson(paths) && value.files.every((f: any) => !f.deleted), "RESULT_BINDING", "Selected custody must contain exactly the requested regular files");
	}
	for (const file of value.files) {
		safeRelative(file.path);
		demand(
			!excluded(file.path) && !seen.has(file.path.toLowerCase()),
			"RESULT_PATH",
			"Excluded or duplicate result path",
		);
		seen.add(file.path.toLowerCase());
		demand(
			typeof file.contentBase64 === "string" &&
				typeof file.deleted === "boolean" &&
				Number.isInteger(file.mode) &&
				file.mode >= 0 &&
				file.mode <= 0o777 &&
				file.type === (file.deleted ? "deleted" : "regular"),
			"RESULT_SCHEMA",
			"File bytes, mode and type required",
		);
		const bytes = Buffer.from(file.contentBase64, "base64");
		total += bytes.length;
		demand(
			bytes.toString("base64") === file.contentBase64 &&
				file.bytes === bytes.length &&
				sha256(bytes) === file.sha256 &&
				(!file.deleted || bytes.length === 0) &&
				bytes.length <= 4 * 1024 * 1024 &&
				total <= 16 * 1024 * 1024,
			"RESULT_DIGEST",
			"File bytes are incomplete or mismatched",
		);
	}
	for (const test of value.tests) validateTestEvidence(identity, test);
	demand(
		value.status ===
			(!value.tests.length
				? "not_run"
				: value.tests.every((t: any) => t.exit === 0)
					? "verified"
					: "tests_failed"),
		"RESULT_STATUS",
		"Result status must match real exits",
	);
}
// TransportError.code is public string data, not itself a safe category.
const transportCodes = new Set([
	"transport_exited",
	"stderr_limit",
	"stderr_failure",
	"rpc_error",
	"invalid_rpc_result",
	"invalid_transport_output",
	"invalid_public_sdk_response",
	"transport_closed",
	"too_many_requests",
	"transport_timeout",
	"transport_write_failed",
	"invalid_tools",
	"missing_tool_content",
	"non_json_tool_content",
	"tool_refused",
]);
function transportCode(error: unknown, fallback: string): string {
	// A tool refusal carries its bounded reason as "tool_refused:<code>".
	// Collapsing that to the generic fallback hides the actual refusal.
	const code = error instanceof TransportError ? error.code : "";
	if (error instanceof NodeReplyError || ["node_timeout", "node_transport_failed", "node_output_limit"].includes(code)) return code;
	return transportCodes.has(code) || /^tool_refused:[a-zA-Z0-9_:.-]{1,128}$/.test(code)
		? code
		: fallback;
}
function failureEvidence(
	error: unknown,
	context?: FailureContext,
): FailureContext | undefined {
	if (!context) return undefined;
	return {
		...context,
		errorType:
			error instanceof TransportError ? "transport_error" : "unclassified",
		...(error instanceof TransportError ? { certainty: error.certainty } : {}),
	};
}
/** Validate retained proof without dispatching any operation. */
function artifactDigest(manifest: ResultManifest): string {
	const { tests, status, producer, ...artifact } = manifest;
	return digest(artifact);
}
function withResultTest(task: TaskRecord, cached: ResultManifest, operation?: OperationIntent): ResultManifest {
	if (!operation?.receipt) return cached;
	const proof = operation.receipt as any;
	const test = proof.test;
	validateTestEvidence(cached.identity, test);
	demand(operation.taskId === task.id && operation.attemptId === task.attemptId && operation.kind === "result-test" && operation.id === operation.key && operation.digest === digest(operation.payload) && canonicalJson(operation.payload) === canonicalJson(resultTestBinding(task, test.argv)) && proof.manifestDigest === digest(cached) && proof.beforeDigest === artifactDigest(cached) && proof.afterDigest === proof.beforeDigest && cached.status === "not_run" && cached.tests.length === 0, "VERIFICATION_CONFLICT", "Retained artifact verification receipt binding mismatch");
	const result: ResultManifest = { ...cached, tests: [test], status: test.exit === 0 ? "verified" : "tests_failed" };
	validateResult(cached.identity, result);
	return result;
}
export function retainedResult(task: TaskRecord, testArgv: string[], resultTest?: OperationIntent, deferTerminalRelease = false): ResultManifest {
	demand(task.workspace && task.sessionId && task.turnId && task.result?.executionTerminal && (!task.held || deferTerminalRelease) && task.resultManifest, "RESULT_NOT_READY", "Durable settled result required");
	demand(!receiptlessUnverifiable(task.result), "RECEIPTLESS_UNVERIFIABLE", "Execution ended without a runtime receipt; never verified");
	const identity = task.workspace as unknown as WorkspaceIdentity;
	demand(identity.taskId === task.id && identity.attemptId === task.attemptId && identity.nodeId === task.nodeId && identity.inputDigest === task.inputDigest && identity.baseCommit === task.input.baseCommit, "WORKSPACE_BINDING", "Original workspace required");
	validateResult(identity, task.resultManifest);
	const manifest = withResultTest(task, task.resultManifest as unknown as ResultManifest, resultTest);
	demand(manifest.tests.some(test => canonicalJson(test.argv) === canonicalJson(testArgv)), "VERIFICATION_CONFLICT", "Cached result does not verify the newly requested command");
	return manifest;
}
/** The fields lateReceiptWatched reads; a full task or the daemon's scheduling projection. */
export interface LateReceiptFacts {
	phase: TaskRecord["phase"];
	result?: { executionTerminal?: boolean; settlement?: { settledAt: string; lateObservationUntil: string }; lateReceipt?: unknown };
}
/** True while a receipt-less failed settlement is still inside its late-receipt window. */
export function lateReceiptWatched(task: LateReceiptFacts, now: number): boolean {
	const settlement = task.result?.settlement;
	if (!(task.phase === "failed" && task.result?.executionTerminal && settlement && !task.result.lateReceipt))
		return false;
	const from = Date.parse(settlement.settledAt), until = Date.parse(settlement.lateObservationUntil);
	return Number.isFinite(from) && Number.isFinite(until) && from <= now && now <= until;
}
function lateReceiptBinding(task: TaskRecord): LateReceiptBinding {
	const execution = (task.result?.evidence as any)?.execution;
	demand(
		task.sessionId && task.turnId && typeof execution?.commandId === "string" && typeof execution?.turnId === "string",
		"LATE_RECEIPT_BINDING",
		"Settled runtime command identity required",
	);
	return { sessionId: task.sessionId!, turnId: task.turnId!, runtimeCommandId: execution.commandId, runtimeTurnId: execution.turnId };
}
/** The archive binding: the task row except its progress record, which observation paths rewrite concurrently. */
function archiveDigest(task: TaskState): string {
	const { progress, ...rest } = task;
	return digest(rest);
}
const archiveObservations = new WeakMap<object, { store: FleetStore; taskDigest: string; evidence: any }>();
/** Consume only: callers cannot mint observations, replay them, or move them between tasks/stores. */
export function consumeArchiveObservation(token: object, store: FleetStore, task: TaskRecord): any {
	const observation = archiveObservations.get(token);
	archiveObservations.delete(token);
	demand(observation?.store === store && observation.taskDigest === archiveDigest(task), "ARCHIVE_AUTHORITY", "Trusted Fleet archive observation required");
	return observation.evidence;
}
export interface DisposeResult {
	taskId: string;
	outcome: "disposed" | "already_disposed" | "would_dispose";
	dryRun: boolean;
	/** archived once disposed; the current phase for a dry run. Never succeeded. */
	phase: TaskState["phase"];
	archivedFrom: TaskState["phase"];
	/** A disposition never releases a reservation; a held task is refused (DISPOSE_RESOURCE_UNPROVEN). */
	releasedReservation: false;
	verifiedByFleet: false;
	succeeded: false;
	/** The stored result is carried over byte-identical: never read, re-collected, rewritten, externalised or deleted. */
	resultUntouched: true;
	disposition: Omit<TaskDisposition, "at"> & { at?: string };
}
export type DisposeBatchItem = ({ ok: true } & DisposeResult) | { ok: false; taskId: string; outcome: "refused"; code: string; message: string };
/** Most items one batch accepts. */
export const DISPOSE_BATCH_LIMIT = 500;
const batchKeys = new Set(["taskId", "as", "reason", "commit", "by", "subject", "verdict", "nodeRetired"]);
/**
 * The whole batch, validated before anything is applied: a JSON list of 1..DISPOSE_BATCH_LIMIT items
 * {taskId, as, reason, commit?|by?|subject?+verdict?, nodeRetired?} (the CLI flags), each a valid
 * disposition, no task twice. Any violation is a usage error (DISPOSE_INPUT) naming the item.
 */
export function disposeBatchRequests(items: unknown): { taskId: string; request: DispositionRequest }[] {
	demand(Array.isArray(items) && items.length >= 1 && items.length <= DISPOSE_BATCH_LIMIT, "DISPOSE_INPUT", `Batch must be a JSON list of 1-${DISPOSE_BATCH_LIMIT} items`);
	const seen = new Set<string>();
	return items.map((item, index) => {
		try {
			demand(item !== null && typeof item === "object" && !Array.isArray(item) && Object.keys(item).every(key => batchKeys.has(key)), "DISPOSE_INPUT", "Item must be an object with only taskId, as, reason, commit, by, subject, verdict, nodeRetired");
			const { taskId, as, by, ...rest } = item as Record<string, unknown>;
			demand(typeof taskId === "string" && taskId.trim().length > 0 && taskId.length <= DISPOSITION_LIMITS.taskId, "DISPOSE_INPUT", "Item taskId required");
			demand(!seen.has(taskId), "DISPOSE_INPUT", "Task appears twice in the batch");
			seen.add(taskId);
			return { taskId, request: normaliseDisposition({ kind: as, ...rest, ...(by !== undefined ? { supersededBy: by } : {}) }) };
		} catch (error) {
			if (error instanceof FleetError) throw new FleetError(error.code, `batch item ${index}: ${error.message}`);
			throw error;
		}
	});
}
/** One session's node line -> the store's reading, plus the condition diagnostic of a failed one. */
function classifyReading(line: SessionReading): { reading: ProgressReading; diagnostic?: FailureDiagnostic } {
	const step: DiagnosticStep = { source: "Fleet.progress.read", phase: "validate" };
	if (line.status === "missing") return { reading: { ok: false }, diagnostic: conditionDiagnostic(step, "transcript_missing") };
	if (line.status === "ambiguous") return { reading: { ok: false }, diagnostic: conditionDiagnostic(step, "transcript_ambiguous") };
	if (line.status === "unreadable") return { reading: { ok: false }, diagnostic: conditionDiagnostic(step, "transcript_unreadable") };
	if (line.status !== "ok") return { reading: { ok: false }, diagnostic: conditionDiagnostic(step, "progress_reply_invalid") };
	const age = line.nodeNow - line.mtime;
	if (age < -PROGRESS_CLOCK_TOLERANCE_SECONDS)
		return { reading: { ok: false }, diagnostic: conditionDiagnostic(step, "progress_clock_inconsistent") };
	const { kind, stopReason, pendingToolsUnknown } = entryKind(line);
	return { reading: { ok: true, kind, ...(stopReason ? { stopReason } : {}), ...(pendingToolsUnknown ? { pendingToolsUnknown } : {}), idleSeconds: Math.max(0, age), writtenAt: line.mtime, nodeNow: line.nodeNow } };
}
export class Fleet {
	async archive(id: string, request: ArchiveEvidence = {}, actor = "operator"): Promise<TaskRecord> {
		request = JSON.parse(canonicalJson(request));
		const task = this.store.task(id);
		demand(task, "TASK_NOT_FOUND", "Unknown task");
		demand(typeof task.nodeId === "string" && task.nodeId.trim().length > 0, "ARCHIVE_NODE", "Present original nodeId required");
		const override = request.operatorOverride;
		if (request.noSessionConfirmation) demand(["never_started", "create_outcome_unknown_operator_confirmed"].includes(request.noSessionConfirmation.kind) && typeof request.noSessionConfirmation.reason === "string" && request.noSessionConfirmation.reason.trim().length > 0, "ARCHIVE_OVERRIDE", "Explicit no-session classification and audited reason required");
		if (override) demand(["never_started", "create_outcome_unknown_operator_confirmed", "node_retired"].includes(override.kind) && typeof override.reason === "string" && override.reason.trim().length > 0, "ARCHIVE_OVERRIDE", "Explicit operator classification and audited reason required");
		return this.store.archive(id, await this.archiveObservation(task, request), actor);
	}
	/**
	 * The fresh read-only original-node session listing `task archive` decides on (broker autostart off,
	 * bounded output and time), sealed into a single-use token bound to this store and exactly `task`.
	 * The one copy: archive and dispose both observe through it. It lists sessions; it never collects.
	 */
	private async archiveObservation(task: TaskState, request: ArchiveEvidence): Promise<object> {
		const node = this.store.nodes().find(node => node.id === task.nodeId);
		const override = request.operatorOverride;
		const capturedAt = new Date().toISOString();
		let command: string[] = [], raw = "", sessionList: any;
		if (!node) {
			demand(override?.kind === "node_retired", "ARCHIVE_NODE", "Missing registry node requires explicit audited node_retired override");
		} else {
			demand(override?.kind !== "node_retired", "ARCHIVE_NODE", "node_retired requires a missing registry node");
			const transport = task.nodeSnapshot?.sdkTransport;
			demand(transport && task.nodeSnapshot?.id === task.nodeId, "ARCHIVE_NODE", "Recorded original node SDK transport required");
			const args = ["sdk", "session", "list", "--scope", "all", "--json"];
			command = [transport.command, ...transport.args, ...args];
			if (transport.command === "ssh") {
				const remote = transport.args.at(-1) ?? "";
				let guarded: string;
				if (task.nodeSnapshot.os === "win32") {
					demand(/^cmd\.exe \/c /i.test(remote), "ARCHIVE_TRANSPORT", "Cannot disable remote broker autostart");
					guarded = `cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& ${remote.replace(/^cmd\.exe \/c /i, "") } ${args.join(" ")}"`;
				} else guarded = `env GJC_SDK_BROKER_AUTOSTART=0 ${remote} ${args.join(" ")}`;
				command = ["ssh", ...transport.args.slice(0, -1), guarded];
			}
			const child = Bun.spawn(command, { env: { ...process.env, GJC_SDK_BROKER_AUTOSTART: "0" }, stdout: "pipe", stderr: "pipe" });
			const timer = setTimeout(() => child.kill(), 15000);
			async function bounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<string> {
				const reader = stream.getReader(), parts: Uint8Array[] = [];
				let size = 0;
				try {
					for (;;) {
						const {done, value} = await reader.read();
						if (done) return Buffer.concat(parts).toString();
						size += value.byteLength;
						demand(size <= limit, "ARCHIVE_OUTPUT_LIMIT", "Original node session query exceeded output limit");
						parts.push(value);
					}
				} catch (error) { child.kill(); throw error; }
				finally { reader.releaseLock(); }
			}
			try {
				const outputs = await Promise.all([bounded(child.stdout, 8 * 1024 * 1024), bounded(child.stderr, 1024 * 1024), child.exited]);
				demand(outputs[2] === 0, "ARCHIVE_QUERY", "Original node session query failed");
				raw = outputs[0];
				sessionList = JSON.parse(raw);
			} finally { clearTimeout(timer); }
		}
		const token = {};
		archiveObservations.set(token, { store: this.store, taskDigest: archiveDigest(task), evidence: { capturedAt, nodeId: task.nodeId, command, rawResponseDigest: sha256(raw), sessionList, request } });
		return token;
	}
	/**
	 * Audited operator disposition of a completed_unverified task (`task dispose`). An operator record
	 * through the archive machinery, never verification: the task becomes archived (never succeeded),
	 * its result is never read, re-collected, rewritten, externalised or deleted, and the node is only
	 * asked for the same read-only session listing `task archive` decides on. Refusals that need no
	 * observation (input, phase, conflict, superseder, a still held reservation) are made before the node
	 * is contacted; an exact
	 * repeat of the recorded disposition by the same actor is answered without contacting the node.
	 */
	async dispose(id: string, request: DispositionRequest, actor = "operator", options: { dryRun?: boolean } = {}): Promise<DisposeResult> {
		request = normaliseDisposition(JSON.parse(canonicalJson(request as unknown as Json)));
		const dryRun = options.dryRun === true;
		const task = this.store.taskState(id);
		demand(task, "TASK_NOT_FOUND", "Unknown task");
		let token: object | undefined;
		if (!this.store.checkDisposition(id, request, actor, dryRun)) {
			demand(typeof task.nodeId === "string" && task.nodeId.trim().length > 0, "ARCHIVE_NODE", "Present original nodeId required");
			const observed = this.store.nodes().some(node => node.id === task.nodeId);
			demand(observed || request.nodeRetired !== undefined, "ARCHIVE_NODE", "Missing registry node requires --node-retired REASON");
			demand(!observed || request.nodeRetired === undefined, "ARCHIVE_NODE", "--node-retired requires a missing registry node");
			token = await this.archiveObservation(task, request.nodeRetired !== undefined ? { operatorOverride: { kind: "node_retired", reason: request.nodeRetired } } : {});
		}
		const done = this.store.dispose(id, request, token, actor, dryRun);
		return {
			taskId: id,
			outcome: done.outcome,
			dryRun,
			phase: done.outcome === "would_dispose" ? done.task.phase : "archived",
			archivedFrom: done.outcome === "would_dispose" ? done.task.phase : done.task.archivedFrom!.phase,
			releasedReservation: done.releasedReservation,
			verifiedByFleet: false,
			succeeded: false,
			resultUntouched: true,
			disposition: done.disposition,
		};
	}
	/**
	 * Batch form of dispose: every item is validated first (any malformed item is a usage error and
	 * nothing is applied), then each item is applied independently, in order; a refusal or failure of
	 * one item is reported and never stops the others.
	 */
	async disposeBatch(items: unknown, actor = "operator", options: { dryRun?: boolean } = {}): Promise<DisposeBatchItem[]> {
		const requests = disposeBatchRequests(items);
		const results: DisposeBatchItem[] = [];
		for (const { taskId, request } of requests) {
			try {
				results.push({ ok: true, ...(await this.dispose(taskId, request, actor, options)) });
			} catch (error) {
				// A non-Fleet error (for example an unparsable node listing) is reported by class only, never its text.
				results.push({ ok: false, taskId, outcome: "refused", code: error instanceof FleetError ? error.code : "UNCLASSIFIED",
					message: error instanceof FleetError ? error.message : `Unexpected ${error instanceof Error ? error.name : "non-error"}; this item was not disposed` });
			}
		}
		return results;
	}
	private readonly approvalBackends = new Map<string, TaskApprovalBackend>();
	private readonly approvalChannels = new Map<string, TaskApprovalChannel>();
	private readonly localNodeId?: string;
	private readonly clock: () => number;
	readonly progressConfig: ProgressConfig;
	constructor(readonly store: FleetStore, options: FleetOptions = {}) {
		this.localNodeId = options.localNodeId;
		this.clock = options.clock ?? Date.now;
		this.progressConfig = progressConfig(options.progress);
		for (const backend of options.approvalBackends ?? []) {
			demand(backend.contract === "sdk-ui-waiter-v1" && !this.approvalBackends.has(backend.contract), "APPROVAL_CONTRACT", "Unsupported or duplicate approval backend");
			this.approvalBackends.set(backend.contract, backend);
		}
	}
	private requireApprovalBackend(input: TaskInput) {
		if (input.approvalContract !== undefined)
			demand(this.approvalBackends.has(input.approvalContract), "APPROVAL_BACKEND_UNAVAILABLE", "Explicit approval backend is unavailable");
	}
	private approvalContext(task: TaskRecord): ApprovalSessionContext {
		const authority = this.store.getOperation(task.id, "session-authority")?.payload as any;
		const create = this.store.getOperation(task.id, "create");
		demand(task.input.approvalContract === "sdk-ui-waiter-v1" && authority && create && authority.sessionId === task.sessionId && authority.cwd === (task.workspace as any)?.path, "APPROVAL_AUTHORITY", "Original session authority required");
		return Object.freeze({
			contract: task.input.approvalContract,
			taskId: task.id, attemptId: task.attemptId!, nodeId: task.nodeId!, inputDigest: task.inputDigest,
			sessionId: task.sessionId!, workspacePath: (task.workspace as any).path, createOperationId: create.id,
			sessionAuthority: Object.freeze({ sessionId: authority.sessionId, cwd: authority.cwd, endpointGeneration: authority.endpointGeneration, endpointIncarnation: authority.endpointIncarnation }),
		});
	}
	private originalChannel(task: TaskRecord): TaskApprovalChannel {
		const channel = this.approvalChannels.get(task.id);
		const context = this.approvalContext(task);
		const claim = this.store.getOperation(task.id, "approval-attach");
		demand(channel && claim && canonicalJson(claim.payload) === canonicalJson(context) && canonicalJson(channel.context) === canonicalJson(context), "APPROVAL_CHANNEL_LOST", "Original live approval channel required; no reattachment");
		return channel;
	}
	private async discoverApproval(task: TaskRecord): Promise<ApprovalDiscovery> {
		const channel = this.originalChannel(task);
		return this.validApprovalDiscovery(task, channel, await channel.discover(), false);
	}
	/**
	 * Local identity/binding validation of one original UI discovery. With `allowIncomplete`, an incomplete
	 * discovery of the exact original session is returned unvalidated so the caller reports it as a failed read;
	 * it is never applied.
	 */
	private validApprovalDiscovery(task: TaskRecord, channel: TaskApprovalChannel, discovery: ApprovalDiscovery, allowIncomplete: boolean): ApprovalDiscovery {
		demand(discovery.contract === task.input.approvalContract && discovery.sessionId === task.sessionId, "APPROVAL_DISCOVERY", "Complete original UI discovery required");
		if (allowIncomplete && discovery.complete !== true) return discovery;
		demand(discovery.complete === true && Array.isArray(discovery.questions) && Array.isArray(discovery.consumed), "APPROVAL_DISCOVERY", "Complete original UI discovery required");
		const seen = new Set<string>();
		nonemptyEvidence(discovery.evidence);
		const validAuthority = (authority: NativeWorkflowQuestion["authority"]) => {
			demand(authority?.kind === "sdk_ui_waiter" && [authority.requestId, authority.connectionId, authority.leaseId, authority.attachmentAuthorityId].every(value => typeof value === "string" && value.trim().length > 0) && authority.endpointGeneration === channel.context.sessionAuthority.endpointGeneration, "APPROVAL_AUTHORITY", "Original native request authority required");
		};
		for (const question of discovery.questions) {
			validAuthority(question.authority);
			nonemptyEvidence(question.workflow?.evidence);
			demand(typeof question.questionId === "string" && question.questionId.length > 0 && !seen.has(question.questionId) && question.workflow?.stage === "ralplan" && question.workflow.kind === "approval" && question.workflow.questionId === question.questionId && typeof question.workflow.toolCallId === "string" && question.workflow.toolCallId.length > 0 && ["pending", "sent_unconfirmed"].includes(question.status) && question.answerBinding === digest({ context: channel.context, authority: question.authority, form: question.form, workflow: question.workflow, questionId: question.questionId }), "APPROVAL_BINDING", "Exact local UI CAS binding required");
			seen.add(question.questionId);
		}
		for (const consumed of discovery.consumed) {
			validAuthority(consumed.authority);
			nonemptyEvidence(consumed.evidence);
			demand(typeof consumed.questionId === "string" && consumed.questionId.length > 0 && typeof consumed.toolCallId === "string" && consumed.toolCallId.length > 0, "APPROVAL_CONSUMPTION", "Native tool completion evidence required");
		}
		return discovery;
	}
	async close(): Promise<void> {
		// Only retained UI capabilities are released; held attempts and SDK sessions remain owned.
		const channels = [...this.approvalChannels.values()];
		this.approvalChannels.clear();
		const results = await Promise.allSettled(channels.map(channel => channel.close()));
		const failed = results.find(result => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
	}
	/** Submit and admit. Pass measured `resources` to bound admission by node headroom (the CLI always does). */
	submit(input: TaskInput, resources?: Parameters<FleetStore["reserve"]>[1]) {
		validateTaskInput(input, inputOptions(this.store, input));
		this.requireApprovalBackend(input);
		if (input.inputPackage !== undefined)
			validateInputPackage(input.inputPackage);
		return this.store.reserve(this.store.submit(input).id, resources);
	}
	/** Operator diagnostic for a recorded failure. Never throws and never feeds a decision. */
	private diagnose(error: unknown, step: DiagnosticStep): FailureDiagnostic | undefined {
		try {
			return failureDiagnostic(error, step);
		} catch {
			return undefined;
		}
	}
	/** Condition diagnostic (not caused by reading a thrown value). Never throws and never feeds a decision. */
	private condition(step: DiagnosticStep, condition: DiagnosticCondition): FailureDiagnostic | undefined {
		try {
			return conditionDiagnostic(step, condition);
		} catch {
			return undefined;
		}
	}
	/** Diagnostic for an unknown state caused by an already retained claim, naming that claim when it can be read. */
	private claimed(id: string, step: DiagnosticStep, kind: NonNullable<DiagnosticStep["operationKind"]>): FailureDiagnostic | undefined {
		let existing: OperationIntent | undefined;
		try {
			existing = this.store.getOperation(id, kind);
		} catch {
			// Diagnostic only: the claim is then not named, but the condition is still recorded.
		}
		try {
			return conditionDiagnostic(existing ? { ...step, operationKind: kind, operationId: existing.id } : step, "operation_already_claimed");
		} catch {
			return undefined;
		}
	}
	private task(id: string) {
		const task = this.store.task(id);
		demand(
			task?.attemptId && task.nodeSnapshot,
			"NO_ATTEMPT",
			"Task must have an admitted attempt",
		);
		return task;
	}
	private requireWorkspaceRoute(task: TaskRecord): void {
		const node = task.nodeSnapshot!;
		demand(node.workspaceTransport || (node.id === this.localNodeId && node.os === process.platform && node.arch === process.arch), "REMOTE_WORKSPACE_TRANSPORT_REQUIRED", "Explicit authenticated workspace route required before effect intent");
	}
	private async node(task: TaskRecord, request: unknown) {
		this.requireWorkspaceRoute(task);
		const node = task.nodeSnapshot!;
		if (node.workspaceTransport)
			return oneShot(
				node.workspaceTransport.command,
				node.workspaceTransport.args,
				request,
			);
		return nodeOperation(node, request);
	}
	private async connect(node: NodeConfig, required: string[]) {
		const rpc = nodeRpc(node);
		try {
			await rpc.initialize();
			const tools = await rpc.tools();
			for (const name of required)
				demand(
					tools.some((t) => t.name === name),
					"OPERATION_UNAVAILABLE",
					"Required Coordinator tool unavailable",
				);
			return rpc;
		} catch (error) {
			rpc.close();
			throw error;
		}
	}
	/**
	 * Side-effect-free re-check of a retained before_send preparation refusal. Returns the error to
	 * surface while the cause persists or cannot be re-checked (audited; the attempt stays held and
	 * nothing is claimed), or undefined once the preflight passed.
	 */
	private async reevaluatePreparation(
		task: TaskRecord,
		refused: OperationIntent,
	): Promise<FleetError | undefined> {
		let code = "preflight_reply_invalid";
		let outcome: "still_refused" | "unavailable" = "unavailable";
		const step: DiagnosticStep = { source: "Fleet.start.preflight", phase: "call", operationKind: "prepare", operationId: refused.id };
		let diagnostic = conditionDiagnostic(step, "preflight_reply_invalid") as FailureDiagnostic | undefined;
		try {
			const value = await this.node(task, {
				action: "preflight",
				input: refused.payload,
			});
			if (canonicalJson(value) === canonicalJson(PREFLIGHT_PASSED))
				return undefined;
		} catch (error) {
			const observed = transportCode(error, "node_transport_failed");
			code = /^node_/.test(observed) ? observed : "node_transport_failed";
			diagnostic = this.diagnose(error, step);
			// A helper without `preflight` refuses the unknown action as invalid_request. Unless the retained
			// refusal was itself invalid_request, that is a protocol mismatch (unavailable), not the old cause.
			const protocolMismatch =
				error instanceof NodeReplyError &&
				error.reply.error === "invalid_request" &&
				(refused.receipt as any)?.nodeRefusal?.error !== "invalid_request";
			if (error instanceof NodeReplyError && error.certainty === "before_send" && !protocolMismatch) {
				outcome = "still_refused";
				this.store.recordResultValidationRejected(task.id, code, diagnostic);
			}
		}
		this.store.recordPreparationReevaluation(task.id, refused.id, outcome, code, diagnostic);
		return new FleetError(code, code);
	}
	async start(id: string): Promise<TaskRecord> {
		let task = this.task(id);
		const ended =
			task.phase === "blocked_unknown" ||
			task.phase === "cancel_unknown" ||
			task.result?.executionTerminal;
		// An admitted role task that already ended is returned as is, whatever the work-unit switch is now.
		if (!(ended && isRoleTask(task)))
			validateTaskInput(task.input, inputOptions(this.store, task.input));
		this.requireApprovalBackend(task.input);
		if (ended) return task;
		let failureContext: FailureContext | undefined;
		let retainedRefusal: FleetError | undefined;
		// Diagnostic step only: advanced before each action and never cleared, so the step that
		// failed is recorded even after failureContext is cleared for a completed call.
		let step: DiagnosticStep = { source: "Fleet.start.prepare", phase: "precondition" };
		try {
			this.store.assertDispatchEnabled();
			if (!task.workspace) {
				this.requireWorkspaceRoute(task);
				// Only a held, still-retained proven before_send refusal of the current attempt is
				// re-evaluated. Archived, released, unknown or otherwise changed tasks take the base
				// path, which never dispatches for them; no preflight reaches their node.
				const refused = this.store.retainedPreparationRefusal(id);
				if (refused) {
					// Send-time admission: the preflight carries the input package. Nothing awaits between
					// this check and the spawn of the preflight request. (A new prepare claim checks the same
					// atomically; an existing uncertain claim is never sent again, whatever the node state.)
					this.store.assertNodeAdmissible(id);
					// The helper proved this preparation ran nothing. Re-run only its side-effect-free
					// preflight; the refused claim itself is never replayed.
					const outcome = await this.reevaluatePreparation(task, refused);
					if (outcome) throw (retainedRefusal = outcome);
					task = this.store.renewRefusedPreparation(id, refused.id);
				}
				const input = {
					taskId: id,
					attemptId: task.attemptId!,
					nodeId: task.nodeId!,
					inputDigest: task.inputDigest,
					repoId: task.input.repoId,
					baseCommit: task.input.baseCommit,
					...(task.input.inputPackage
						? { inputPackage: task.input.inputPackage as any }
						: {}),
					// Work-unit R7: the node refuses before any effect a base tree that tracks fleet-review/.
					...(isRoleTask(task) ? { reviewDirAbsent: true as const } : {}),
					// Work-unit review: the node refuses before any effect unless this branch's head is baseCommit.
					...(task.input.workUnit?.role === "review" ? { reviewBranch: task.input.workUnit.subject.branch } : {}),
				};
				step = { source: "Fleet.start.prepare", phase: "claim" };
				const op = this.store.claimOperation(id, "prepare", input);
				if (!op)
					return this.store.markUnknown(
						id,
						"preparation_inflight_or_unknown_no_replay",
						undefined,
						this.claimed(id, step, "prepare"),
					);
				step = { source: "Fleet.start.prepare", phase: "call", operationKind: "prepare", operationId: op.id };
				failureContext = {
					source: "Fleet.start.prepare",
					errorType: "unclassified",
					operationKind: "prepare",
					operationId: op.id,
					operationKey: op.key,
					payloadDigest: op.digest,
				};
				const workspace = (await this.node(task, {
					action: "prepare",
					input,
				})) as WorkspaceIdentity;
				failureContext = undefined;
				step = { ...step, phase: "validate" };
				demand(
					workspace.taskId === id &&
						workspace.attemptId === task.attemptId &&
						workspace.nodeId === task.nodeId &&
						workspace.inputDigest === task.inputDigest &&
						workspace.baseCommit === task.input.baseCommit &&
						workspace.inputPackageDigest === task.input.inputPackage?.digest,
					"WORKSPACE_BINDING",
					"Prepared input identity mismatch",
				);
				step = { ...step, phase: "record" };
				task = this.store.setWorkspace(id, workspace as any);
			}
			const workspace = task.workspace as unknown as WorkspaceIdentity;
			step = { source: "Fleet.start.connect", phase: "precondition" };
			this.store.assertDispatchEnabled();
			step = { source: "Fleet.start.connect", phase: "call" };
			failureContext = {
				source: "Fleet.start.connect",
				errorType: "unclassified",
			};
			const rpc = await this.connect(task.nodeSnapshot!, [
				...(!task.sessionId ? ["gjc_coordinator_start_session"] : []),
				...(!task.turnId ? ["gjc_coordinator_send_prompt"] : []),
			]);
			failureContext = undefined;
			try {
				if (!task.sessionId) {
					const args = {
						cwd: workspace.path,
						allow_mutation: true,
						...(task.input.required.modelProfile
							? { mpreset: task.input.required.modelProfile }
							: {}),
						...(task.input.required.model
							? { model: task.input.required.model }
							: {}),
					};
					step = { source: "Fleet.start.create", phase: "claim" };
					const op = this.store.claimOperation(id, "create", args);
					if (!op)
						return this.store.markUnknown(
							id,
							"create_response_unavailable_no_readonly_key_lookup",
							undefined,
							this.claimed(id, step, "create"),
						);
					step = { source: "Fleet.start.create", phase: "call", operationKind: "create", operationId: op.id };
					failureContext = {
						source: "Fleet.start.create",
						errorType: "unclassified",
						operationKind: "create",
						operationId: op.id,
						operationKey: op.key,
						payloadDigest: op.digest,
					};
					const response = await rpc.call("gjc_coordinator_start_session", {
						...args,
						idempotency_key: op.key,
					});
					failureContext = undefined;
					step = { ...step, phase: "validate" };
					demand(
						response.ok === true &&
							typeof response.session?.session_id === "string",
						"CREATE_UNCONFIRMED",
						"Creation not confirmed",
					);
					step = { ...step, phase: "record" };
					task = this.store.recordSession(
						id,
						response.session.session_id,
						response.session.cwd === workspace.path,
						{
							operationId: op.id,
							ephemeral: response.session.ephemeral === true,
							cwd: response.session.cwd,
						},
					);
				}
				step = { source: "Fleet.start.create", phase: "validate" };
				demand(
					task.sessionValidated === true,
					"CWD_MISMATCH",
					"Node creation cwd was not validated; prompt blocked",
				);
				if (!task.turnId) {
					step = { source: "Fleet.start.authority", phase: "precondition" };
					const owner = this.store.getOperation(id, "session-ownership");
					if (
						((owner?.payload as any)?.retirementRoute ===
							"sdk-session-close-v1" || task.input.approvalContract !== undefined) &&
						!this.store.getOperation(id, "session-authority")
					) {
						demand(
							!this.store.getOperation(id, "prompt"),
							"AUTHORITY_CONFLICT",
							"Cannot capture original authority after prompt intent",
						);
						step = { source: "Fleet.start.authority", phase: "call" };
						failureContext = {
							source: "Fleet.start.authority",
							errorType: "unclassified",
						};
						const authority = await readSessionAuthority(
							task.nodeSnapshot!,
							task.sessionId!,
							workspace.path,
						);
						failureContext = undefined;
						step = { source: "Fleet.start.authority", phase: "record" };
						this.store.recordSessionAuthority(id, authority);
					}
					if (task.input.approvalContract) {
						step = { source: "Fleet.start.approval_attach", phase: "precondition" };
						const context = this.approvalContext(task);
						if (!this.approvalChannels.has(id)) {
							demand(!this.store.getOperation(id, "prompt"), "APPROVAL_CHANNEL_LOST", "Cannot attach after original prompt intent");
							this.store.assertDispatchEnabled();
							step = { source: "Fleet.start.approval_attach", phase: "claim" };
							const attach = this.store.claimOperation(id, "approval-attach", context as unknown as Json);
							if (!attach) return this.store.markUnknown(id, "approval_channel_lost_no_reattach", undefined, this.claimed(id, step, "approval-attach"));
							step = { source: "Fleet.start.approval_attach", phase: "call", operationKind: "approval-attach", operationId: attach.id };
							failureContext = { source: "Fleet.start.approval_attach", errorType: "unclassified", operationKind: "approval-attach", operationId: attach.id, operationKey: attach.key, payloadDigest: attach.digest };
							const channel = await this.approvalBackends.get(task.input.approvalContract)!.attach(context, attach.key);
							step = { ...step, phase: "record" };
							this.approvalChannels.set(id, channel);
							this.originalChannel(task);
							this.store.recordOperationReceipt(id, "approval-attach", attach.id, channel.receipt);
							failureContext = undefined;
						} else {
							step = { source: "Fleet.start.approval_attach", phase: "validate" };
							this.originalChannel(task);
						}
					}
					const args = {
						session_id: task.sessionId!,
						prompt: task.input.prompt,
						allow_mutation: true,
					};
					step = { source: "Fleet.start.prompt", phase: "claim" };
					const op = this.store.claimOperation(id, "prompt", args);
					if (!op)
						return this.store.markUnknown(
							id,
							"prompt_response_unavailable_no_readonly_key_lookup",
							undefined,
							this.claimed(id, step, "prompt"),
						);
					step = { source: "Fleet.start.prompt", phase: "call", operationKind: "prompt", operationId: op.id };
					failureContext = {
						source: "Fleet.start.prompt",
						errorType: "unclassified",
						operationKind: "prompt",
						operationId: op.id,
						operationKey: op.key,
						payloadDigest: op.digest,
					};
					const response = await rpc.call("gjc_coordinator_send_prompt", {
						...args,
						idempotency_key: op.key,
					});
					failureContext = undefined;
					step = { ...step, phase: "validate" };
					demand(
						response.ok === true &&
							response.session_id === task.sessionId &&
							typeof response.turn_id === "string",
						"TURN_UNCONFIRMED",
						"Prompt acceptance not confirmed",
					);
					step = { ...step, phase: "record" };
					task = this.store.recordTurn(id, response.turn_id);
					if (task.input.approvalContract) this.originalChannel(task).bindTurn(task.turnId!);
					const body = {
						sessionId: task.sessionId!,
						turnId: task.turnId!,
						status: "active" as const,
						terminal: false,
						evidence: {
							delivered: response.delivered === true,
							accepted: true,
							consumed: "unproven",
						},
					};
					task = this.store.observe(id, {
						...body,
						eventId: op.id + ":accepted",
						digest: observationDigest(body),
					});
				}
				if (task.input.approvalContract) {
					step = { source: "Fleet.start.approval_attach", phase: "validate" };
					this.originalChannel(task);
				}
				return task;
			} finally {
				try {
					rpc.close();
				} catch (closeError) {
					// Diagnostic step only: a failing close is not a failure of the last step.
					step = { source: "Fleet.start.close", phase: "call" };
					throw closeError;
				}
			}
		} catch (error) {
			if (error instanceof FleetError && (error.code === "DISPATCH_DISABLED" || error.code === "NODE_NOT_ADMISSIBLE"))
				throw error;
			// Nothing effectful was dispatched while re-evaluating; the original attempt stays held.
			if (error === retainedRefusal) throw error;
			if (error instanceof NodeReplyError && error.certainty === "before_send") {
				if (failureContext?.operationKind === "prepare" && failureContext.operationId)
					this.store.recordOperationReceipt(id, "prepare", failureContext.operationId, { nodeRefusal: error.reply } as any);
				this.store.recordResultValidationRejected(id, error.code, this.diagnose(error, step));
				throw new FleetError(error.code, error.code);
			}
			// A create refusal that proves no session exists settles the attempt as failed before any effect.
			if (
				failureContext?.source === "Fleet.start.create" &&
				failureContext.operationKind === "create" &&
				failureContext.operationId &&
				error instanceof TransportError &&
				classifyCreateRefusal(error).class === "failed_before_effect"
			) {
				const settled = this.store.settleCreateRefusal(
					id,
					failureContext.operationId,
					error.code,
					this.condition(step, "create_refused_before_effect"),
				);
				if (settled) return settled;
			}
			return this.store.markUnknown(
				id,
				error instanceof TransportError
					? transportCode(error, "transport_error")
					: "node_operation_failed_original_attempt_held",
				failureEvidence(error, failureContext),
				this.diagnose(error, step),
			);
		}
	}
	/**
	 * Read-only reachability check of the Coordinator an observation of this task would read: the same
	 * connection and tool catalog as inspect, then closed. It issues no poll sequence and writes nothing (the
	 * daemon's gate before a new poll of a node in failure backoff).
	 */
	async observationReachable(id: string): Promise<void> {
		const task = this.task(id);
		const late = lateReceiptWatched(task, this.clock());
		const rpc = await this.connect(task.nodeSnapshot!, [
			"gjc_coordinator_read_turn",
			...(late || task.input.approvalContract ? [] : ["gjc_coordinator_list_questions"]),
		]);
		rpc.close();
	}
	/**
	 * The single public exact-turn observation path. With `tolerateReadFailure`, only a failed read step
	 * (connect, read_turn, question/approval discovery, execution receipt) or an incomplete question
	 * reconciliation throws OBSERVATION_UNAVAILABLE instead of marking the attempt unknown: the task stays as it
	 * was and held, and the read is abandoned so it never supersedes a concurrent strict poll's failure.
	 * Identity/binding mismatches and local errors (including the original approval channel, authority and
	 * discovery binding checks) take the strict path in both modes. Settlement rules are
	 * identical in both modes. With `recordUnchanged: false` (the daemon), a read whose observation digest
	 * equals the one already applied writes no receipt and no audit row (see FleetStore.observe).
	 */
	async inspect(
		id: string,
		options: { tolerateReadFailure?: boolean; recordUnchanged?: boolean } = {},
	): Promise<{ task: TaskRecord; publicTurn?: unknown; questions?: unknown; lateReceipt?: unknown }> {
		const start = this.store.beginReconcileTiming();
		let outcome: "applied" | "stale" | "unknown" | "failed" | undefined;
		try {
			return await this.inspectSnapshot(id, options.tolerateReadFailure === true, options.recordUnchanged !== false, (value) => {
				outcome = value;
			});
		} catch (error) {
			if (outcome !== undefined) outcome = "failed";
			throw error;
		} finally {
			if (outcome) this.store.finishReconcileTiming(start, outcome);
		}
	}
	private async inspectSnapshot(
		id: string,
		tolerateReadFailure: boolean,
		recordUnchanged: boolean,
		setOutcome: (
			value: "applied" | "stale" | "unknown" | "failed" | undefined,
		) => void,
	): Promise<{ task: TaskRecord; publicTurn?: unknown; questions?: unknown; lateReceipt?: unknown }> {
		const task = this.task(id);
		if (task.sessionId && task.turnId && lateReceiptWatched(task, this.clock()))
			return this.inspectLateReceipt(task);
		if (!task.sessionId || !task.turnId || task.result?.executionTerminal)
			return { task };
		setOutcome("failed");
		const pollSequence = this.store.beginObservation(id);
		if (pollSequence === null) {
			setOutcome(undefined);
			return { task: this.task(id) };
		}
		// Read after this poll was issued: every earlier applied poll is visible here,
		// and any earlier poll applied later becomes stale.
		const issued = this.task(id);
		let rpc: StdioRpc | undefined;
		let source: FailureContext["source"] | undefined = "Fleet.inspect.connect";
		// A local identity/binding check inside approval discovery keeps the discovery's evidence source but is
		// never a tolerable read failure.
		let localCheck = false;
		// Diagnostic step only; unlike `source` it is never cleared before the failure is recorded.
		let step: DiagnosticStep = { source: "Fleet.inspect.connect", phase: "call" };
		try {
			rpc = await this.connect(task.nodeSnapshot!, [
				"gjc_coordinator_read_turn",
				...(task.input.approvalContract ? [] : ["gjc_coordinator_list_questions"]),
			]);
			source = "Fleet.inspect.read_turn";
			step = { source: "Fleet.inspect.read_turn", phase: "call" };
			const turn = await rpc.call("gjc_coordinator_read_turn", {
				session_id: task.sessionId,
				turn_id: task.turnId,
			});
			source = undefined;
			step = { ...step, phase: "validate" };
			demand(
				turn.ok === true &&
					turn.turn?.session_id === task.sessionId &&
					turn.turn?.turn_id === task.turnId,
				"OBSERVATION_BINDING",
				"Exact turn observation required",
			);
			source = task.input.approvalContract ? "Fleet.inspect.approval_discovery" : "Fleet.inspect.list_questions";
			step = { source: task.input.approvalContract ? "Fleet.inspect.approval_discovery" : "Fleet.inspect.list_questions", phase: "call" };
			let questions: any;
			if (task.input.approvalContract) {
				localCheck = true;
				const channel = this.originalChannel(task);
				localCheck = false;
				const discovery = await channel.discover();
				localCheck = true;
				questions = this.validApprovalDiscovery(task, channel, discovery, tolerateReadFailure);
				localCheck = false;
			} else questions = await rpc.call("gjc_coordinator_list_questions", {
				session_id: task.sessionId,
				turn_id: task.turnId,
				status: "pending",
			});
			source = undefined;
			step = { ...step, phase: "validate" };
			const status = turn.turn.status;
			const questionsComplete =
				task.input.approvalContract ? questions.complete === true :
				questions.ok === true && questions.reconciliation?.complete === true && Array.isArray(questions.questions);
			const pendingQuestion =
				questionsComplete && questions.questions.length > 0;
			if (!questionsComplete) {
				if (tolerateReadFailure) {
					// An incomplete reconciliation is a failed discovery read, not a binding fault.
					source = task.input.approvalContract ? "Fleet.inspect.approval_discovery" : "Fleet.inspect.list_questions";
					throw new FleetError("OBSERVATION_UNAVAILABLE", "Incomplete question reconciliation");
				}
				const unknown = this.store.markObservationUnknown(
					id,
					pollSequence,
					"observation_unavailable_original_attempt_held",
					undefined,
					conditionDiagnostic(step, "questions_incomplete"),
				);
				setOutcome(unknown.pollIssued !== pollSequence ? "stale" : "unknown");
				return {
					task: unknown,
					publicTurn: turn,
					questions,
				};
			}
			// A metadata terminal is not an execution receipt. Require an acknowledged
			// nonqueued runtime turn plus a separate live SDK idle observation and exact
			// terminal sidecar identity. Missing proof keeps both slots held.
			const state = turn.session_state;
			let execution: unknown;
			const delivery = turn.turn.delivery;
			if (
				!pendingQuestion &&
				["completed", "failed"].includes(status) &&
				task.nodeSnapshot!.sdkTransport &&
				typeof delivery?.runtime_command_id === "string" &&
				delivery.runtime_command_id.trim().length > 0 &&
				typeof delivery.runtime_turn_id === "string" &&
				delivery.runtime_turn_id.trim().length > 0
			) {
				source = "Fleet.inspect.read_execution";
				step = { source: "Fleet.inspect.read_execution", phase: "call" };
				execution = await readExecution(
					task.nodeSnapshot!,
					task.sessionId,
					delivery.runtime_command_id,
					delivery.runtime_turn_id,
				);
				source = undefined;
			}
			step = { source: "Fleet.inspect.observe", phase: "validate" };
			const exactSettlement =
				execution !== undefined && settledExecution(execution);
			const sidecarLabels = [state?.current_turn_id, state?.last_turn_id];
			const sidecarBinding = sidecarLabels.every(
				(label) => label === null || label === undefined,
			)
				? exactSettlement
				: sidecarLabels.every(
						(label) =>
							label === null || label === undefined || label === task.turnId,
					);
			const terminal = Boolean(
				!pendingQuestion &&
					["completed", "failed"].includes(status) &&
					turn.turn.final_response?.source === "agent_end" &&
					turn.turn.delivery?.prompt_acknowledged === true &&
					turn.turn.delivery?.queued === false &&
					typeof turn.turn.delivery?.runtime_turn_id === "string" &&
					turn.turn.delivery.runtime_turn_id.trim().length > 0 &&
					turn.advisory_status?.authority === "sdk" &&
					turn.advisory_status?.live === true &&
					turn.advisory_status?.is_streaming === false &&
					state?.session_id === task.sessionId &&
					sidecarBinding &&
					(!task.nodeSnapshot!.sdkTransport || exactSettlement) &&
					["completed", "errored"].includes(state.state),
			);
			// No receipt: settle only when receiptlessTurnEnd proves the exact turn over on
			// two distinct polls spaced by the minimum interval. Never success.
			step = { source: "Fleet.inspect.receiptless", phase: "validate" };
			const receiptlessEnd =
				!terminal && !pendingQuestion && execution !== undefined
					? receiptlessTurnEnd(
							{ sessionId: task.sessionId, turnId: task.turnId },
							turn,
							execution,
						)
					: null;
			const receiptless: ReceiptlessCandidate | undefined = receiptlessEnd
				? confirmReceiptlessEnd(
						(issued.result?.evidence as any)?.receiptless,
						receiptlessEnd,
						pollSequence,
						this.clock(),
						issued.pollApplied,
					)
				: undefined;
			const settledWithoutReceipt = receiptless?.confirmed === true;
			// Evidence -> phase (README "Settlement evidence table"): a durable failed receipt of the exact
			// command settles as failed even without the success-oriented terminal predicate; a REPORTED
			// failure that nothing proves over stays held (provisional) with a visible reason; it is never failed.
			const failedWithReceipt =
				!pendingQuestion && !terminal && !settledWithoutReceipt &&
				["completed", "failed"].includes(status) &&
				execution !== undefined && failedExecutionReceipt(turn, execution);
			const reportedFailure =
				!pendingQuestion && !terminal && !settledWithoutReceipt && !failedWithReceipt &&
				["completed", "failed"].includes(status) && failureReported(turn, execution);
			step = { source: settledWithoutReceipt ? "Fleet.inspect.receiptless" : "Fleet.inspect.observe", phase: "validate" };
			const phase = pendingQuestion
				? "approval_required"
				: settledWithoutReceipt || failedWithReceipt
					? "failed"
				: terminal
					? status === "failed" || (execution as any)?.status === "failed"
						? "failed"
						: "completed_unverified"
					: ["completed", "failed", "cancelled", "superseded"].includes(status)
						? "completed_unverified"
						: "active";
			const body = {
				sessionId: task.sessionId,
				turnId: task.turnId,
				status: phase as any,
				terminal: terminal || settledWithoutReceipt || failedWithReceipt,
				evidence: {
					publicTurn: turn,
					questions,
					...(execution !== undefined ? { execution: execution as any } : {}),
					...(receiptless ? { receiptless: receiptless as any } : {}),
				},
				...(settledWithoutReceipt
					? {
							settlement: {
								kind: receiptless!.kind,
								receiptState: receiptless!.receiptState,
								cause: receiptless!.causeText,
								settledAt: new Date(receiptless!.observedAt).toISOString(),
								lateObservationUntil: new Date(
									receiptless!.observedAt + LATE_RECEIPT_WINDOW_MS,
								).toISOString(),
							},
						}
					: {}),
			};
			step = { ...step, phase: "record" };
			const observed = this.store.observe(
				id,
				{
					...body,
					eventId: task.attemptId + ":poll:" + pollSequence,
					digest: observationDigest(body),
				},
				pollSequence,
				recordUnchanged,
				reportedFailure ? EXECUTION_FAILURE_REPORTED : undefined,
			);
			setOutcome(
				observed.pollApplied !== pollSequence
					? "stale"
					: ["blocked_unknown", "cancel_unknown"].includes(observed.phase)
						? "unknown"
						: "applied",
			);
			return { task: observed, publicTurn: turn, questions };
		} catch (error) {
			setOutcome("failed");
			if (tolerateReadFailure && source !== undefined && !localCheck) {
				const kept = this.store.abandonObservation(
					id,
					pollSequence,
					failureEvidence(error, { source, errorType: "unclassified" }),
					this.diagnose(error, step),
				);
				// The durable task changed meanwhile (e.g. a strict poll failure deferred to this read is now
				// applied by abandonObservation): report that state instead of "unavailable".
				if (kept.phase !== task.phase) {
					setOutcome("unknown");
					return { task: kept };
				}
				throw new FleetError("OBSERVATION_UNAVAILABLE", "Exact observation unavailable; attempt unchanged and held");
			}
			const unknown = this.store.markObservationUnknown(
				id,
				pollSequence,
				"observation_unavailable_original_attempt_held",
				failureEvidence(
					error,
					source ? { source, errorType: "unclassified" } : undefined,
				),
				this.diagnose(error, step),
			);
			setOutcome(unknown.pollIssued !== pollSequence ? "stale" : "unknown");
			return {
				task: unknown,
			};
		} finally {
			rpc?.close();
		}
	}
	/**
	 * Lane progress for tasks in a progress phase (active, blocked_unknown) with a GJC session: ONE bounded,
	 * read-only command per node for all of its due sessions (src/progress.ts), each result persisted by
	 * store.recordProgress. Called by the existing observation paths (poll, watch, queue reconsider); it is not a
	 * loop of its own. A task read less than minIntervalSeconds ago is skipped, so overlapping callers share one
	 * durable rate limit; overlapping reads are ordered by their issue time and never touch poll sequences.
	 * A failed read records verdict unknown with a deny-by-default diagnostic and changes nothing else.
	 * With `settle` (default true) a finished_unobserved `active` task gets the normal tolerant observation
	 * (inspect) once per finished transcript state; a blocked_unknown task is never observed here. `settle` as
	 * an id list limits that observation to those tasks (every other task is read and displayed only). Nothing is
	 * ever killed, closed, resent or reassigned.
	 */
	async refreshProgress(
		ids?: readonly string[],
		options: { settle?: boolean | readonly string[] } = {},
	): Promise<Array<{ taskId: string; progress: NonNullable<TaskRecord["progress"]>; settled?: boolean }>> {
		if (!this.store.writable) return [];
		const config = this.progressConfig;
		const settleIds = typeof options.settle === "object" ? new Set(options.settle) : undefined;
		const settles = (id: string) => (settleIds ? settleIds.has(id) : options.settle !== false);
		const now = this.clock();
		// Only the named rows when ids are given (poll, single watch): never a scan of the whole tasks table.
		const candidates = ids ? [...new Set(ids)].map((id) => this.store.taskState(id)).filter((task): task is TaskState => task !== undefined) : this.store.taskStates();
		const due = candidates.filter((task) => {
			if (!progressEligible(task)) return false;
			const last = Date.parse(task.progress?.observedAt ?? "");
			// |elapsed|: a record from the hub's own future (clock stepped back) is rate-limited too, not read every poll.
			if (Number.isFinite(last) && Math.abs(now - last) < config.minIntervalSeconds * 1000) return false;
			// A stored read issued up to the order tolerance in the hub's future would win over this read
			// (store.recordProgress): not read until the clock passes it, so a step-back never reads every poll.
			const ahead = Date.parse(task.progress?.readStartedAt ?? "") - now;
			return !(ahead >= 0 && ahead <= progressOrderToleranceMs(config));
		});
		const groups = new Map<string, typeof due>();
		for (const task of due) {
			const node = task.nodeSnapshot!;
			const key = digest({ id: node.id, os: node.os, route: node.sdkTransport ?? node.transport });
			groups.set(key, [...(groups.get(key) ?? []), task]);
		}
		const recorded: Array<{ taskId: string; progress: NonNullable<TaskRecord["progress"]>; settle: boolean }> = [];
		await Promise.all(
			[...groups.values()].map(async (group) => {
				// Least recently read first, so sessions beyond the per-command limit are read next time.
				const batch = group
					.sort((a, b) => (a.progress?.observedAt ?? "").localeCompare(b.progress?.observedAt ?? ""))
					.slice(0, progressSessionLimit(group[0]!.nodeSnapshot!, config));
				const node = batch[0]!.nodeSnapshot!;
				const startedAt = this.clock();
				let reply: Map<string, SessionReading> | undefined;
				let failure: FailureDiagnostic | undefined;
				try {
					reply = await readNodeProgress(node, batch.map((task) => task.sessionId!), config);
				} catch (error) {
					failure =
						error instanceof ProgressRouteError
							? conditionDiagnostic({ source: "Fleet.progress.read", phase: "precondition" }, "progress_route_unavailable")
							: (this.diagnose(error, { source: "Fleet.progress.read", phase: error instanceof TransportError && error.code === "progress_reply_invalid" ? "validate" : "call" }) ??
								conditionDiagnostic({ source: "Fleet.progress.read", phase: "call" }, "progress_reply_invalid"));
				}
				const observedAt = this.clock();
				for (const task of batch) {
					const { reading, diagnostic } = reply
						? classifyReading(reply.get(task.sessionId!)!)
						: { reading: { ok: false } as ProgressReading, diagnostic: failure };
					try {
						const result = this.store.recordProgress(
							task.id,
							{ attemptId: task.attemptId!, sessionId: task.sessionId!, startedAt, observedAt, config },
							reading,
							diagnostic,
							{ settle: settles(task.id) },
						);
						if (result.recorded && result.progress) recorded.push({ taskId: task.id, progress: result.progress, settle: result.settle });
					} catch {
						// The store already audited its refusal; progress is display only.
						this.store.noteTelemetryFailure();
					}
				}
			}),
		);
		const out: Array<{ taskId: string; progress: NonNullable<TaskRecord["progress"]>; settled?: boolean }> = [];
		for (const entry of recorded) {
			if (!entry.settle || !settles(entry.taskId)) {
				out.push({ taskId: entry.taskId, progress: entry.progress });
				continue;
			}
			// The normal observation path, tolerant: a failed read leaves the task exactly as it was.
			let settled = false;
			try {
				const observed = await this.inspect(entry.taskId, { tolerateReadFailure: true });
				settled = observed.task.result?.executionTerminal === true;
			} catch {
				// OBSERVATION_UNAVAILABLE or a strict-path failure already recorded by inspect itself.
			}
			out.push({ taskId: entry.taskId, progress: entry.progress, settled });
		}
		return out;
	}
	/**
	 * Read-only late-receipt check of a receipt-less settled task (bounded window, see
	 * LATE_RECEIPT_WINDOW_MS). Reads only the exact turn and the exact original runtime
	 * command; records a genuine receipt as a contradiction and never changes finality.
	 */
	private async inspectLateReceipt(
		task: TaskRecord,
	): Promise<{ task: TaskRecord; publicTurn?: unknown; lateReceipt?: unknown }> {
		const binding = lateReceiptBinding(task);
		let rpc: StdioRpc | undefined;
		let turn: any;
		try {
			rpc = await this.connect(task.nodeSnapshot!, ["gjc_coordinator_read_turn"]);
			turn = await rpc.call("gjc_coordinator_read_turn", {
				session_id: task.sessionId,
				turn_id: task.turnId,
			});
			const execution = await readExecution(
				task.nodeSnapshot!,
				binding.sessionId,
				binding.runtimeCommandId,
				binding.runtimeTurnId,
			);
			const late = lateReceiptObservation(binding, turn, execution);
			if (!late)
				return { task: this.task(task.id), publicTurn: turn, lateReceipt: { checked: true, found: false } };
			const recorded = this.store.recordLateReceipt(task.id, {
				...late,
				sessionId: binding.sessionId,
				turnId: binding.turnId,
				runtimeCommandId: binding.runtimeCommandId,
				runtimeTurnId: binding.runtimeTurnId,
				observedAt: new Date(this.clock()).toISOString(),
			});
			return { task: recorded, publicTurn: turn, lateReceipt: { checked: true, found: true } };
		} catch {
			// A failed read-only check (transport, binding, or a task that moved on, e.g.
			// archived concurrently) changes nothing; store refusals are already audited.
			return { task: this.task(task.id), ...(turn ? { publicTurn: turn } : {}), lateReceipt: { checked: false } };
		} finally {
			rpc?.close();
		}
	}
	/**
	 * Operator-driven, audited acceptance of a recorded late terminal_ok receipt. The
	 * receipt is re-proven on a fresh exact read, then the task goes to
	 * completed_unverified for the NORMAL verifier (`result(id, argv)`). Never success.
	 */
	async acceptLateReceipt(id: string, request: { reason: string }, actor = "operator"): Promise<TaskRecord> {
		const task = this.task(id);
		demand(task.phase !== "archived", "ARCHIVED_TASK", "Archived tasks are never re-observed or accepted");
		demand(typeof request?.reason === "string" && request.reason.trim().length > 0, "INVALID_INPUT", "Audited operator reason required");
		if (task.result?.lateReceipt?.acceptance) return this.store.acceptLateReceipt(id, { actor, reason: request.reason, digest: task.result.lateReceipt.digest, evidence: task.result.evidence });
		demand(
			task.phase === "failed" && task.result?.settlement && task.result.lateReceipt?.status === "terminal_ok" && task.sessionId && task.turnId,
			"LATE_RECEIPT_STATE",
			"Only a recorded late terminal_ok receipt of a receipt-less failed settlement can be accepted",
		);
		const binding = lateReceiptBinding(task);
		const rpc = await this.connect(task.nodeSnapshot!, ["gjc_coordinator_read_turn"]);
		let turn: any;
		try {
			turn = await rpc.call("gjc_coordinator_read_turn", { session_id: task.sessionId, turn_id: task.turnId });
		} finally {
			rpc.close();
		}
		const execution = await readExecution(task.nodeSnapshot!, binding.sessionId, binding.runtimeCommandId, binding.runtimeTurnId);
		const late = lateReceiptObservation(binding, turn, execution);
		demand(late?.status === "terminal_ok", "LATE_RECEIPT_CHANGED", "Fresh exact read no longer shows a genuine terminal_ok receipt");
		return this.store.acceptLateReceipt(id, {
			actor,
			reason: request.reason,
			digest: late!.digest,
			evidence: { publicTurn: turn, execution: execution as Json, acceptedLateReceipt: true },
		});
	}
	async answer(
		id: string,
		request: { questionId: string; answerBinding: string; answer: Json; contract?: "sdk-ui-waiter-v1"; sessionId?: string; expectedTurnId?: string },
	): Promise<unknown> {
		const task = this.task(id);
		demand(
			task.phase === "approval_required" && task.sessionId && task.turnId,
			"APPROVAL_BLOCKED",
			"Discover current bound workflow question before answering",
		);
		this.store.assertDispatchEnabled();
		if (task.input.approvalContract) {
			// expectedTurnId is the caller's Fleet CAS, never a field of the native UI form.
			demand(request.contract === task.input.approvalContract && request.sessionId === task.sessionId && request.expectedTurnId === task.turnId, "APPROVAL_BINDING", "Selected contract, session and original caller expectedTurnId required");
			let discovery: ApprovalDiscovery;
			try { discovery = await this.discoverApproval(task); }
			catch (error) {
				this.store.markUnknown(id, "approval_discovery_unknown_original_attempt_held", undefined, this.diagnose(error, { source: "Fleet.answer.discovery", phase: "call" }));
				throw error;
			}
			const question = discovery.questions.find(row => row.questionId === request.questionId && row.answerBinding === request.answerBinding && row.status === "pending");
			demand(question, "APPROVAL_BINDING", "Missing or stale local UI binding");
			const channel = this.originalChannel(task);
			channel.validateAnswer(question, request.answer);
			const payload = { contract: request.contract, sessionId: task.sessionId, expectedTurnId: task.turnId, questionId: question.questionId, answerBinding: question.answerBinding, authority: question.authority, context: channel.context, form: question.form, workflow: question.workflow, answer: request.answer };
			const op = this.store.claimOperation(id, "answer:" + question.questionId, payload as unknown as Json);
			if (!op) throw new Error("answer_already_sent_reconcile_consumption");
			let step: DiagnosticStep = { source: "Fleet.answer.submit", phase: "call", operationKind: "answer", operationId: op.id };
			try {
				const dispatch = await channel.answer(question, request.answer, op.key);
				step = { ...step, phase: "validate" };
				demand(dispatch.contract === request.contract && dispatch.questionId === question.questionId && canonicalJson(dispatch.authority) === canonicalJson(question.authority) && dispatch.delivery === "sent_unconfirmed" && dispatch.consumption === "unproven", "APPROVAL_DISPATCH", "UI send is not proof of consumption");
				return dispatch;
			} catch (error) {
				this.store.markUnknown(id, "answer_consumption_unknown_no_replay", { source: "Fleet.answer.submit", errorType: "unclassified", operationKind: "answer", operationId: op.id, operationKey: op.key, payloadDigest: op.digest }, this.diagnose(error, step));
				throw error;
			}
		}
		const rpc = await this.connect(task.nodeSnapshot!, [
			"gjc_coordinator_list_questions",
			"gjc_coordinator_submit_question_answer",
		]);
		try {
			const current = await rpc.call("gjc_coordinator_list_questions", {
				session_id: task.sessionId,
				turn_id: task.turnId,
				status: "pending",
			});
			demand(
				current.ok === true && current.reconciliation?.complete === true,
				"APPROVAL_TRANSPORT",
				"Incomplete question discovery is not approval",
			);
			const row = current.questions?.find(
				(q: any) =>
					q.question_id === request.questionId &&
					q.answer_binding === request.answerBinding &&
					q.session_id === task.sessionId &&
					q.turn_id === task.turnId,
			);
			demand(
				row && row.answer_schema,
				"APPROVAL_BINDING",
				"Missing or stale workflow binding; generic ask.answer is never substituted",
			);
			const args = {
				session_id: task.sessionId,
				turn_id: task.turnId,
				question_id: request.questionId,
				answer_binding: request.answerBinding,
				answer: request.answer,
				allow_mutation: true,
			};
			const op = this.store.claimOperation(
				id,
				"answer:" + request.questionId,
				args,
			);
			if (!op) throw new Error("answer_already_sent_reconcile_consumption");
			try {
				return await rpc.call("gjc_coordinator_submit_question_answer", {
					...args,
					idempotency_key: op.key,
				});
			} catch (error) {
				this.store.markUnknown(id, "answer_consumption_unknown_no_replay", {
					source: "Fleet.answer.submit",
					errorType:
						error instanceof TransportError
							? "transport_error"
							: "unclassified",
					...(error instanceof TransportError
						? { certainty: error.certainty }
						: {}),
					operationKind: "answer",
					operationId: op.id,
					operationKey: op.key,
					payloadDigest: op.digest,
				}, this.diagnose(error, { source: "Fleet.answer.submit", phase: "call", operationKind: "answer", operationId: op.id }));
				throw new Error("answer_consumption_unknown_no_replay");
			}
		} finally {
			rpc.close();
		}
	}
	async cancel(id: string): Promise<unknown> {
		const task = this.task(id);
		if (this.store.getOperation(id, "cancel")) {
			const retained = task.held
				? this.store.cancellationUnknown(
						id,
						task.reason?.startsWith("cancel_transport_failure:")
							? task.reason
							: "cancel_outcome_unknown_no_replay",
						undefined,
						this.claimed(id, { source: "Fleet.cancel.abort", phase: "claim" }, "cancel"),
					)
				: task;
			return {
				ok: retained.phase === "cancelled" && !retained.held,
				task: retained,
				abort: this.store.getOperation(id, "cancel-abort-reply")?.payload,
				close: this.store.getOperation(id, "cancel-close-reply")?.payload,
			};
		}
		this.store.assertDispatchEnabled();
		this.store.cancellationOwnership(id);
		demand(
			task.held &&
				["active", "approval_required"].includes(task.phase) &&
				!task.result?.executionTerminal,
			"CANCEL_BLOCKED",
			"Only a current active exclusively owned session can be cancelled",
		);
		const snapshot = await this.inspect(id);
		const current = snapshot.task;
		const publicTurn = snapshot.publicTurn as any;
		demand(
			current.held &&
				["active", "approval_required"].includes(current.phase) &&
				publicTurn?.turn?.session_id === task.sessionId &&
				publicTurn.turn.turn_id === task.turnId &&
				publicTurn.advisory_status?.authority === "sdk" &&
				publicTurn.advisory_status.live === true &&
				!["completed", "failed", "cancelled", "superseded"].includes(
					publicTurn.turn.status,
				) &&
				publicTurn.session_state?.session_id === task.sessionId &&
				[
					publicTurn.session_state.current_turn_id,
					publicTurn.session_state.last_turn_id,
				].every(
					(label) =>
						label === null || label === undefined || label === task.turnId,
				),
			"CANCEL_BLOCKED",
			"Fresh public execution must still match the active owned session",
		);
		const authority = await readSessionAuthority(
			task.nodeSnapshot!,
			task.sessionId!,
			(task.workspace as any).path,
		);
		const op = this.store.admitCancellation(id, task, authority);
		let failureContext: FailureContext | undefined = {
			source: "Fleet.cancel.abort",
			errorType: "unclassified",
			operationKind: "cancel",
			operationId: op.id,
			operationKey: op.key,
			payloadDigest: op.digest,
		};
		let stage: "abort" | "close" = "abort";
		// Diagnostic step only; never cleared before the failure is recorded.
		let step: DiagnosticStep = { source: "Fleet.cancel.abort", phase: "call", operationKind: "cancel", operationId: op.id };
		try {
			const abort = await abortOwnedSession(
				task.nodeSnapshot!,
				task.sessionId!,
				op.key,
			);
			failureContext = undefined;
			step = { ...step, phase: "record" };
			this.store.retainCancellationReply(id, "abort", abort as Json);
			step = { source: "Fleet.cancel.close", phase: "claim" };
			const close = this.store.claimCancellationClose(id, abort as Json);
			stage = "close";
			step = { source: "Fleet.cancel.close", phase: "call", operationKind: "cancel-close", operationId: close.id };
			failureContext = {
				source: "Fleet.cancel.close",
				errorType: "unclassified",
				operationKind: "cancel-close",
				operationId: close.id,
				operationKey: close.key,
				payloadDigest: close.digest,
			};
			const receipt = await closeOwnedSession(
				task.nodeSnapshot!,
				{ ...(close.payload as any), cwd: authority.cwd },
				close.key,
			);
			failureContext = undefined;
			step = { ...step, phase: "record" };
			this.store.retainCancellationReply(id, "close", receipt as Json);
			const settled = this.store.finishCancellation(id, receipt as Json);
			return { ok: true, abort, close: receipt, task: settled };
		} catch (error) {
			if (error instanceof FleetError && error.code === "DISPATCH_DISABLED")
				throw error;
			const refusal =
				error instanceof TransportError && error.publicResponse !== undefined;
			if (refusal && !this.store.getOperation(id, `cancel-${stage}-reply`))
				this.store.retainCancellationReply(
					id,
					stage,
					error.publicResponse as Json,
				);
			const noReply = !this.store.getOperation(
				id,
				stage === "abort" ? "cancel-abort-reply" : "cancel-close-reply",
			);
			const code =
				error instanceof TransportError &&
				/^[a-zA-Z0-9_:.-]{1,160}$/.test(error.code)
					? error.code
					: "cancellation_operation_failed";
			const certainty =
				error instanceof TransportError ? error.certainty : "unknown";
			const reason = noReply
				? `cancel_transport_failure:${stage}:${certainty === "before_send" ? "before_send" : "unknown"}:${transportCode(error, "cancellation_operation_failed")}`
				: "cancel_outcome_unknown_no_replay";
			return {
				ok: false,
				task: this.store.cancellationUnknown(
					id,
					reason,
					failureEvidence(error, failureContext),
					this.diagnose(error, step),
				),
				...(noReply ? { transportFailure: { stage, code, certainty } } : {}),
				abort: this.store.getOperation(id, "cancel-abort-reply")?.payload,
				close: this.store.getOperation(id, "cancel-close-reply")?.payload,
			};
		}
	}
	async ordinary(id: string) {
		const task = this.task(id);
		demand(
			task.nodeSnapshot?.sdkTransport && task.sessionId && task.turnId,
			"ORDINARY_TRANSPORT",
			"Explicit existing SDK CLI transport and exact execution identity required",
		);
		const snapshot = await this.inspect(id);
		const turn = (snapshot.publicTurn as any)?.turn;
		demand(
			turn?.session_id === task.sessionId &&
				turn?.turn_id === task.turnId &&
				typeof turn.delivery?.runtime_turn_id === "string" &&
				turn.delivery.runtime_turn_id.length > 0,
			"ORDINARY_BINDING",
			"Exact public runtime-turn identity unavailable; ordinary answer authority is not inferred",
		);
		return discoverOrdinary(task.nodeSnapshot.sdkTransport, {
			sessionId: task.sessionId,
			coordinatorTurnId: task.turnId,
			runtimeTurnId: turn.delivery.runtime_turn_id,
		});
	}
	async stop(id: string): Promise<unknown> {
		const task = this.task(id);
		demand(
			task.result?.executionTerminal && task.sessionId,
			"STOP_BLOCKED",
			"Only a proven settled task-owned ephemeral session can be stopped",
		);
		const args = {
			session_id: task.sessionId,
			allow_mutation: true,
			reason: "Fleet task execution settled",
		};
		const stopped = "Stop was already requested; inspect original session, never force-close";
		demand(!this.store.getOperation(id, "stop"), "STOP_UNKNOWN", stopped);
		this.store.assertDispatchEnabled();
		// The once-only claim depends on a connected Coordinator exposing the stop tool: verify that
		// first, so an unreachable Coordinator leaves no claim behind. Nothing awaits between the
		// claim and the write of the stop request.
		const rpc = await this.connect(task.nodeSnapshot!, [
			"gjc_coordinator_stop_session",
		]);
		try {
			if (!rpc.open) throw new TransportError("transport_closed", "before_send");
			const op = this.store.claimOperation(id, "stop", args);
			demand(op, "STOP_UNKNOWN", stopped);
			return await rpc.call("gjc_coordinator_stop_session", args);
		} finally {
			rpc.close();
		}
	}
	async result(id: string, testArgv?: string[], selectedOutputs?: string[]): Promise<ResultManifest> {
		let argv: string[] | undefined;
		try {
			demand(testArgv === undefined || (Array.isArray(testArgv) && testArgv.length > 0 && typeof testArgv[0] === "string" && testArgv[0].length > 0 && testArgv.every(arg => typeof arg === "string" && !arg.includes("\0"))), "INVALID_INPUT", "Explicit verifier argv required");
			argv = testArgv === undefined ? undefined : [...testArgv];
			return await this.resultValue(id, argv, selectedOutputs === undefined ? this.task(id).input.autoCustody?.paths : validateSelectedOutputs(selectedOutputs));
		} catch (error) {
			// Retained verifier evidence is immutable, so a conflicting request can never succeed: it is recorded
			// on the task as final once; a repeat of an already recorded request only advances the record's count.
			// Anything not recorded (archived task, not a request-versus-retained conflict, bound reached) is audited.
			let repeatedConflict = false;
			if (error instanceof FleetError && error.code === "VERIFICATION_CONFLICT" && argv) {
				try {
					repeatedConflict = this.store.recordVerificationConflict(id, argv, this.condition({ source: "Fleet.result", phase: "validate" }, "verification_conflict")) === "repeat";
				} catch {
					this.store.noteTelemetryFailure();
				}
			}
			if ((error instanceof FleetError || error instanceof NodeReplyError) && !repeatedConflict) {
				try {
					this.store.recordResultValidationRejected(id, error.code, this.diagnose(error, { source: "Fleet.result", phase: "validate" }));
				} catch {
					this.store.noteTelemetryFailure();
				}
			}
			throw error;
		}
	}
	/** A verifier claimer's owner lease: this process, this host, bounded by VERIFIER_OWNER_BOUND_MS. */
	private verifierLease(): OperationLease {
		return { owner: randomUUID(), pid: process.pid, host: hostname(), expiresAt: this.clock() + VERIFIER_OWNER_BOUND_MS };
	}
	/**
	 * Whether the owner of an unreceipted verifier claim is provably gone: its lease expired, or it was taken on
	 * this host by a process that no longer exists, or by this process for a call that already ended. A claim
	 * written before owner leases existed (no lease) is gone once VERIFIER_OWNER_BOUND_MS passed since its
	 * recorded claim; until then its owner is unknown. Another host's live lease is trusted until it expires.
	 */
	private verifierOwnerGone(id: string, intent: OperationIntent): boolean {
		const now = this.clock();
		const lease = intent.lease;
		if (!lease) {
			const claimed = this.store.operationClaimedAt(id, intent.id);
			const at = claimed === undefined ? Number.NaN : Date.parse(claimed);
			return Number.isFinite(at) && now - at >= VERIFIER_OWNER_BOUND_MS;
		}
		if (!Number.isSafeInteger(lease.expiresAt) || now >= lease.expiresAt) return true;
		if (lease.host !== hostname()) return false;
		if (lease.pid === process.pid) return !liveVerifierOwners.has(lease.owner);
		try {
			process.kill(lease.pid, 0);
			return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException)?.code === "ESRCH";
		}
	}
	/**
	 * An unreceipted verifier claim of the current attempt: a live owner is reported as TEST_UNKNOWN (a
	 * concurrent verifier, never run twice); a gone owner is recorded once on the task (never rerun). A gone
	 * claimer does not prove its admitted test process is gone, so the caller still refuses with TEST_UNKNOWN.
	 */
	private unreceiptedVerifier(id: string, kind: "verify-test" | "result-test", intent: OperationIntent): void {
		const gone = this.verifierOwnerGone(id, intent);
		if (!gone && intent.lease) throw new FleetError("TEST_UNKNOWN", "Verifier claim is held by a live owner; never run twice");
		if (gone) this.store.recordVerifierOwnerGone(id, kind, intent.id, this.condition({ source: "Fleet.result", phase: "validate" }, "verification_owner_gone"));
	}
	/** Submission is the authority; this entry point never supplies a verifier or invents paths. */
	async automaticCustody(id: string): Promise<ResultManifest> {
		const refusal = this.store.autoCustodyRefusal(id);
		demand(!refusal, "AUTO_CUSTODY_REFUSED", refusal ?? "Custody refused");
		return this.result(id, undefined, this.task(id).input.autoCustody!.paths);
	}
	private async resultValue(
		id: string,
		testArgv?: string[],
		selectedOutputs?: string[],
	): Promise<ResultManifest> {
		const task = this.task(id);
		if (task.input.autoCustody) demand(canonicalJson(selectedOutputs ?? null) === canonicalJson(task.input.autoCustody.paths), "RESULT_CONFLICT", "Submission already binds the exact custody selector");
		// Work-unit Step 1: a role task delivers a report, never a test receipt (before any claim).
		demand(testArgv === undefined || !isRoleTask(task), "ROLE_NO_TESTS", "Role tasks are collected by `result TASK_ID` without ARGV; their report is never tested or verified");
		// A disposition is final: the result is never collected, tested or verified afterwards.
		demand(!task.disposition, "ARCHIVED_TASK", "A disposed task is an operator record; its result is never re-collected, tested or verified");
		demand(
			task.workspace && task.sessionId && task.turnId,
			"RESULT_NOT_READY",
			"Executed identity required",
		);
		demand(
			task.result?.executionTerminal,
			"RESULT_NOT_READY",
			"Authoritative runtime settlement required before result collection or tests",
		);
		// A receipt-less settlement may be collected as evidence (never tested or
		// verified) unless an operator accepted a genuine late terminal_ok receipt.
		demand(
			!receiptlessUnverifiable(task.result) ||
				(testArgv === undefined &&
					task.testReceipt === undefined &&
					!this.store.getOperation(id, "verify-test") &&
					!this.store.getOperation(id, "result-test")),
			"RECEIPTLESS_UNVERIFIABLE",
			"Execution ended without a runtime receipt; results are collected only as unverified evidence, never tested or verified as success",
		);
		const identity = task.workspace as unknown as WorkspaceIdentity;
		if (selectedOutputs || task.resultCustodyRequest) this.store.bindResultCustody(id, selectedOutputs ?? null);
		if (task.resultManifest) {
			validateResult(identity, task.resultManifest);
			demand(canonicalJson((task.resultManifest as any).custody?.paths ?? null) === canonicalJson(selectedOutputs ?? null), "RESULT_CONFLICT", "Cached selector differs from request");
			// Work-unit Step 1 (b): best effort for a role task collected earlier; never changes this reply.
			if (isRoleTask(task)) recordCached(this.store, task, validateResult);
			let cached = withResultTest(task, task.resultManifest as unknown as ResultManifest, this.store.getOperation(id, "result-test"));
			if (testArgv && cached.status === "not_run")
				cached = await this.upgradeResult(task, cached, testArgv);
			demand(
				!testArgv ||
					cached.tests.some(
						(test) => canonicalJson(test.argv) === canonicalJson(testArgv),
					),
				"VERIFICATION_CONFLICT",
				"Cached result does not verify the newly requested command",
			);
			this.acceptResult(id, cached);
			return cached;
		}
		const tests: any[] = task.testReceipt ? [task.testReceipt] : [];
		if (task.testReceipt) validateTestEvidence(identity, task.testReceipt);
		if (testArgv && task.testReceipt)
			demand(
				canonicalJson((task.testReceipt as any).argv) ===
					canonicalJson(testArgv),
				"VERIFICATION_CONFLICT",
				"Requested command differs from the retained test receipt",
			);
		const verifier = task.testReceipt ? undefined : this.store.getOperation(id, "verify-test");
		// The original test outcome is unknown and never rerun. Once its claimer is provably gone that is recorded
		// on the task, but collection stays refused: the admitted test process may outlive its claimer and still
		// write to the workspace, and the collected manifest is immutable.
		if (verifier) {
			this.unreceiptedVerifier(id, "verify-test", verifier);
			throw new Error(
				"TEST_UNKNOWN: original test outcome unavailable; never rerun",
			);
		}
		if (testArgv && !task.testReceipt) {
			this.requireWorkspaceRoute(task);
			const lease = this.verifierLease();
			liveVerifierOwners.add(lease.owner);
			try {
				const op = this.store.claimOperation(id, "verify-test", {
					argv: testArgv,
				}, lease);
				demand(
					op,
					"TEST_UNKNOWN",
					"Test command already admitted; never rerun unknown effects",
				);
				let receipt: any;
				try {
					receipt = await this.node(task, {
						action: "test",
						identity,
						argv: testArgv,
					});
				} catch (error) {
					// The node checks the workspace path and identity before it runs anything.
					this.releaseUnsentVerifier(id, "verify-test", op.id, error, false);
					throw error;
				}
				validateTestEvidence(identity, receipt);
				this.store.recordVerification(id, receipt as Json);
				tests.push(receipt);
			} finally {
				liveVerifierOwners.delete(lease.owner);
			}
		}
		// The durable claim is shared by foreground and daemon collection of an opted-in task.
		// A missing receipt never grants replay, including after restart or loss of the daemon lease.
		let custodyClaim;
		if (task.input.autoCustody) {
			this.requireWorkspaceRoute(task);
			custodyClaim = this.store.claimOperation(id, "auto-custody", { inputDigest: task.inputDigest, paths: task.input.autoCustody.paths });
			demand(custodyClaim, "CUSTODY_UNKNOWN", "Original custody collection already claimed; inspect cached custody or recover explicitly, never replay");
		}
		const result = await this.node(task, {
			action: "collect",
			identity,
			tests,
			...(selectedOutputs ? { selectedOutputs } : {}),
		});
		validateResult(identity, result);
		demand(canonicalJson((result as any).custody?.paths ?? null) === canonicalJson(selectedOutputs ?? null), "RESULT_BINDING", "Node returned different custody selection");
		// Work-unit review evidence: a separate read-only node query, kept outside the manifest and every digest.
		// Asked only while the switch is on; switch off: no query and no row, exactly as without work units.
		const proof = !isRoleTask(task) && workUnitState(this.store) === "on" ? await this.outputHeadProof(task, identity, result.outputHead) : undefined;
		this.store.saveResult(id, result as any, proof);
		if (custodyClaim) this.store.recordOperationReceipt(id, "auto-custody", custodyClaim.id, { manifestDigest: digest(result) });
		this.acceptResult(id, result);
		return result;
	}
	/**
	 * Deny by default: any refusal, failure or reply other than exactly `{created: true}` is not proven, and the
	 * reason (with a diagnostic for a failure) is saved with the result as its `output_head_unproven` row.
	 */
	private async outputHeadProof(task: TaskRecord, identity: WorkspaceIdentity, head: string): Promise<OutputHeadProof> {
		let reply: unknown;
		try {
			reply = await this.node(task, { action: "provenance", identity, head });
		} catch (error) {
			// N (docs/failure-diagnostics.md): not a conversion; the reason and diagnostic are recorded by saveResult.
			const refused = error instanceof NodeReplyError && error.certainty === "before_send";
			return { created: false, reason: refused ? "node_refused" : "node_failed", diagnostic: this.diagnose(error, { source: "Fleet.result", phase: "call" }) };
		}
		const is = (value: Json) => {
			try {
				return canonicalJson(reply as Json) === canonicalJson(value);
			} catch {
				return false;
			}
		};
		if (is({ created: true })) return { created: true };
		return { created: false, reason: is({ created: false }) ? "not_created" : "reply_invalid" };
	}
	private async upgradeResult(task: TaskRecord, cached: ResultManifest, argv: string[]): Promise<ResultManifest> {
		const id = task.id;
		const verifier = task.testReceipt === undefined ? this.store.getOperation(id, "verify-test") : undefined;
		if (verifier && verifier.receipt === undefined) this.unreceiptedVerifier(id, "verify-test", verifier);
		demand(!this.store.getOperation(id, "verify-test") && task.testReceipt === undefined, "TEST_UNKNOWN", "Original verifier already exists; never bypass its outcome");
		const existing = this.store.getOperation(id, "result-test");
		if (existing && existing.receipt === undefined) this.unreceiptedVerifier(id, "result-test", existing);
		demand(!existing, "TEST_UNKNOWN", "Original result-test outcome unavailable; never rerun");
		this.requireWorkspaceRoute(task);
		const lease = this.verifierLease();
		liveVerifierOwners.add(lease.owner);
		try {
			return await this.leasedUpgrade(task, cached, argv, lease);
		} finally {
			liveVerifierOwners.delete(lease.owner);
		}
	}
	private async leasedUpgrade(task: TaskRecord, cached: ResultManifest, argv: string[], lease: OperationLease): Promise<ResultManifest> {
		const id = task.id;
		const operation = this.store.claimResultTest(id, argv, lease);
		demand(operation, "TEST_UNKNOWN", "Result-test already claimed; never rerun unknown effects");
		const identity = cached.identity;
		let before: any;
		try {
			before = await this.node(task, { action: "collect", identity, tests: [], ...(cached.custody ? { selectedOutputs: cached.custody.paths } : {}) });
			validateResult(identity, before);
			demand(artifactDigest(before) === artifactDigest(cached), "ARTIFACT_CHANGED", "ARTIFACT_CHANGED: workspace no longer matches collected bytes");
		} catch (error) {
			// Read-only collection failed or refused: the verifier was never sent.
			this.releaseUnsentVerifier(id, "result-test", operation.id, error, true);
			throw error;
		}
		let test: any;
		try {
			test = await this.node(task, { action: "test", identity, argv });
		} catch (error) {
			this.releaseUnsentVerifier(id, "result-test", operation.id, error, false);
			throw error;
		}
		validateTestEvidence(identity, test);
		demand(canonicalJson((test as any).argv) === canonicalJson(argv), "VERIFICATION_CONFLICT", "Verifier receipt must match explicit argv");
		const after = await this.node(task, { action: "collect", identity, tests: [], ...(cached.custody ? { selectedOutputs: cached.custody.paths } : {}) });
		validateResult(identity, after);
		demand(artifactDigest(after) === artifactDigest(cached), "ARTIFACT_CHANGED", "ARTIFACT_CHANGED: verifier changed collected artifact bytes");
		this.store.recordOperationReceipt(id, "result-test", operation.id, { manifestDigest: digest(cached), beforeDigest: artifactDigest(before), afterDigest: artifactDigest(after), test: test as Json });
		return withResultTest(task, cached, this.store.getOperation(id, "result-test"));
	}
	/**
	 * Release a verifier claim when its verifier request provably never reached the node: it failed
	 * before that request (`beforeVerifier`), or the request failed with proven before_send certainty
	 * (a typed node refusal: the helper checks workspace path and identity before running anything; or
	 * a spawn failure). Any other outcome is unknown and keeps the claim (TEST_UNKNOWN, never rerun).
	 * A failed release also keeps the claim; the original error is what the caller sees.
	 */
	private releaseUnsentVerifier(id: string, kind: "verify-test" | "result-test", operationId: string, error: unknown, beforeVerifier: boolean): void {
		if (!beforeVerifier && !(error instanceof TransportError && error.certainty === "before_send")) return;
		try {
			this.store.releaseUnsentClaim(id, kind, operationId, this.diagnose(error, { source: "Fleet.result", phase: "call" }));
		} catch {
			this.store.noteTelemetryFailure();
		}
	}
	private acceptResult(id: string, result: ResultManifest): void {
		if (result.status === "verified")
			this.store.verifyResult(id, {
				manifestDigest: digest(result),
				testCount: result.tests.length,
				trust: "trusted node command evidence, not remote attestation",
			});
	}
}
