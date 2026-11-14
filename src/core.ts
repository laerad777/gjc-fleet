import { createHash } from "node:crypto";
import { SDK_UI_APPROVAL_CONTRACT } from "./approval";
import { posix, win32 } from "node:path";
import type {
	Json,
	NodeConfig,
	Observation,
	Phase,
	Selection,
	TaskInput,
	TaskResult,
	TaskState,
	TaskSubject,
} from "./contracts";
import { type AdmissionContext, resourceReasons, unmeasuredTasks } from "./admission";

export class FleetError extends Error {
	constructor(
		public readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "FleetError";
	}
}
export function demand(
	condition: unknown,
	code: string,
	message: string,
): asserts condition {
	if (!condition) throw new FleetError(code, message);
}
export function object(
	value: unknown,
): asserts value is Record<string, unknown> {
	demand(
		value !== null &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			(Object.getPrototypeOf(value) === Object.prototype ||
				Object.getPrototypeOf(value) === null),
		"INVALID_INPUT",
		"Expected a plain object",
	);
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
	demand(
		Object.keys(value).every((key) => allowed.includes(key)),
		"INVALID_INPUT",
		"Unexpected field",
	);
}
export function text(value: unknown): asserts value is string {
	demand(
		typeof value === "string" && value.trim().length > 0,
		"INVALID_INPUT",
		"Expected a nonempty string",
	);
}
function strings(value: unknown): asserts value is string[] {
	demand(Array.isArray(value), "INVALID_INPUT", "Expected an array");
	for (const item of value) text(item);
}
export function positiveCap(value: unknown): asserts value is number {
	demand(
		Number.isSafeInteger(value) && (value as number) > 0,
		"INVALID_INPUT",
		"Concurrency must be a positive safe integer",
	);
}
export function canonicalJson(value: unknown): string {
	const seen = new Set<object>();
	function encode(item: unknown): string {
		if (item === null || typeof item === "boolean" || typeof item === "string")
			return JSON.stringify(item);
		if (typeof item === "number") {
			demand(
				Number.isFinite(item),
				"INVALID_INPUT",
				"JSON numbers must be finite",
			);
			return JSON.stringify(item);
		}
		demand(
			typeof item === "object" && item !== null,
			"INVALID_INPUT",
			"Value is not JSON",
		);
		demand(!seen.has(item), "INVALID_INPUT", "Cyclic JSON");
		seen.add(item);
		let encoded: string;
		if (Array.isArray(item)) {
			demand(
				Object.keys(item).length === item.length,
				"INVALID_INPUT",
				"Sparse or extended arrays are not JSON",
			);
			encoded = `[${item.map(encode).join(",")}]`;
		} else {
			object(item);
			demand(
				Object.getOwnPropertySymbols(item).length === 0,
				"INVALID_INPUT",
				"Symbol fields are not JSON",
			);
			encoded = `{${Object.keys(item)
				.sort()
				.map((key) => {
					const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
					demand(
						"value" in descriptor,
						"INVALID_INPUT",
						"Accessors are not JSON",
					);
					return `${JSON.stringify(key)}:${encode(descriptor.value)}`;
				})
				.join(",")}}`;
		}
		seen.delete(item);
		return encoded;
	}
	return encode(value);
}
export function digest(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
/** Work-unit switch state (src/work-unit.ts), read by the caller in its own snapshot. */
export type WorkUnitSwitchState = "off" | "on" | "inconsistent";
/** The fixed report contract path of a role task (work-unit Step 1). */
export const ROLE_REPORT_PATH = "fleet-review/report.md";
/** The first line a review report must start with; the prompt of a review task must name it. */
export const REVIEW_VERDICT_PREFIX = "VERDICT:";
/** A branch name as a plain `refs/heads/` component list (a subset of git check-ref-format). */
export const REVIEW_BRANCH = /^(?![-.])(?!.*\.\.)(?!.*\/\/)(?!.*\/[-.])(?!.*\.lock(?:\/|$))[A-Za-z0-9._/-]{1,200}(?<![/.])$/;
/**
 * `options.workUnits` defaults to "off": exactly the validation of code without work units (the key
 * `workUnit` is an unexpected field). Only with "on" is `workUnit` accepted: `{role: "report"}`, or
 * `{role: "review", subject: {taskId, branch}}` whose prompt also names the verdict line; never with an
 * input package (its files would be collected as the role task's own output). "inconsistent" refuses any
 * role input. Whether the subject is a Fleet commit is checked against the store by FleetStore.submit.
 */
export function validateTaskInput(value: unknown, options: { workUnits?: WorkUnitSwitchState } = {}): asserts value is TaskInput {
	if ((options.workUnits === "on" || options.workUnits === "inconsistent") && value !== null && typeof value === "object" && Object.hasOwn(value, "workUnit")) {
		demand(Buffer.byteLength(canonicalJson(value)) <= 32 * 1024 * 1024, "INVALID_INPUT", "Task input exceeds total byte limit");
		object(value);
		demand(options.workUnits === "on", "WORK_UNIT_SWITCH_INCONSISTENT", "Work-unit switch is inconsistent (table without its single row or with an unexpected schema); role tasks are refused");
		demand(!Object.hasOwn(value, "subject"), "INVALID_INPUT", "A role task (workUnit) never carries a subject: a work-unit review names its commit in workUnit.subject");
		const { workUnit, ...rest } = value;
		validateTaskInput(rest);
		object(workUnit);
		demand(workUnit.role === "review" || workUnit.role === "report", "INVALID_INPUT", "workUnit.role must be review or report");
		demand(rest.inputPackage === undefined, "INVALID_INPUT", "A role task never carries an input package: its files would be collected as the role task's own output");
		demand((rest.prompt as string).includes(ROLE_REPORT_PATH), "ROLE_PROMPT_CONTRACT", `A role task's prompt must tell the agent to write its report to ${ROLE_REPORT_PATH} and change nothing else`);
		if (workUnit.role === "report") {
			keys(workUnit, ["role"]);
			return;
		}
		keys(workUnit, ["role", "subject"]);
		const subject = workUnit.subject;
		object(subject);
		keys(subject, ["taskId", "branch"]);
		demand(typeof subject.taskId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(subject.taskId), "INVALID_INPUT", "workUnit.subject.taskId must name the Fleet task whose commit is reviewed");
		demand(typeof subject.branch === "string" && REVIEW_BRANCH.test(subject.branch), "INVALID_INPUT", "workUnit.subject.branch must be a plain branch name");
		demand((rest.prompt as string).includes(REVIEW_VERDICT_PREFIX), "ROLE_PROMPT_CONTRACT", `A review task's prompt must tell the agent to start its report with "${REVIEW_VERDICT_PREFIX} CLEAN" or "${REVIEW_VERDICT_PREFIX} NOT CLEAN"`);
		return;
	}
	demand(
		Buffer.byteLength(canonicalJson(value)) <= 32 * 1024 * 1024,
		"INVALID_INPUT",
		"Task input exceeds total byte limit",
	);
	object(value);
	keys(value, [
		"schemaVersion",
		"key",
		"caller",
		"repoId",
		"baseCommit",
		"prompt",
		"required",
		"preferences",
		"approvalContract",
		"inputPackage",
		"subject",
	]);
	demand(
		value.schemaVersion === 1,
		"SCHEMA_VERSION",
		"Task schemaVersion must be 1",
	);
	for (const field of ["key", "caller", "repoId", "baseCommit", "prompt"])
		text(value[field]);
	demand(
		Buffer.byteLength(value.prompt as string) <= 256 * 1024 &&
			[value.key, value.caller, value.repoId].every(
				(field) => Buffer.byteLength(field as string) <= 256,
			),
		"INVALID_INPUT",
		"Task identity or prompt exceeds its byte limit",
	);
	demand(
		/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.baseCommit as string),
		"INVALID_INPUT",
		"baseCommit must be a full lowercase immutable commit hash",
	);
	object(value.required);
	keys(value.required, [
		"os",
		"arch",
		"model",
		"modelProfile",
		"nodeId",
		"operations",
	]);
	for (const field of ["os", "arch", "model", "modelProfile", "nodeId"])
		if (field in value.required) text(value.required[field]);
	if ("operations" in value.required) strings(value.required.operations);
	if ("preferences" in value) strings(value.preferences);
	if ("subject" in value) validateSubject(value.subject);
	if ("approvalContract" in value)
		demand(
			value.approvalContract === SDK_UI_APPROVAL_CONTRACT,
			"INVALID_INPUT",
			"Unknown approval contract",
		);
	if (value.inputPackage !== undefined) {
		object(value.inputPackage);
		object(value.inputPackage.authorization);
		demand(
			Array.isArray(value.inputPackage.changes) &&
				value.inputPackage.changes.length <= 1024 &&
				value.inputPackage.changes.every(
					(change) =>
						change !== null &&
						typeof change === "object" &&
						!Array.isArray(change) &&
						typeof change.path === "string",
				),
			"INVALID_INPUT",
			"Bounded input changes require explicit paths",
		);
		demand(
			value.inputPackage.schemaVersion === 1 &&
				value.inputPackage.repoId === value.repoId &&
				value.inputPackage.baseCommit === value.baseCommit &&
				typeof value.inputPackage.digest === "string" &&
				/^[a-f0-9]{64}$/.test(value.inputPackage.digest) &&
				value.inputPackage.authorization.digest === value.inputPackage.digest &&
				typeof value.inputPackage.authorization.reference === "string" &&
				value.inputPackage.authorization.reference.trim().length > 0,
			"INPUT_AUTHORIZATION",
			"Input package must match exact repository/base and explicit digest-bound authorization",
		);
	}
}
/** Byte bound of `subject.path` (a collected manifest path; PATH_MAX of the common hub/node OSs). */
export const SUBJECT_PATH_MAX_BYTES = 4096;
/**
 * Shape of `subject` (step 2): exact keys; taskId a Fleet task id; path a normalized relative POSIX path
 * as collection records it (no absolute or drive path, no backslash, no control character, no empty, `.`
 * or `..` segment); sha256 64 lowercase hex; otherNode a boolean. The store checks the subject task.
 */
function validateSubject(subject: unknown): asserts subject is TaskSubject {
	object(subject);
	keys(subject, ["taskId", "path", "sha256", "otherNode"]);
	demand(typeof subject.taskId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(subject.taskId), "INVALID_INPUT", "subject.taskId must name the Fleet task whose stored result is reviewed");
	const path = subject.path;
	demand(
		typeof path === "string" &&
			path.length > 0 &&
			Buffer.byteLength(path) <= SUBJECT_PATH_MAX_BYTES &&
			path.isWellFormed() &&
			!path.startsWith("/") &&
			!/^[A-Za-z]:/.test(path) &&
			!path.includes("\\") &&
			!/[\x00-\x1f\x7f]/.test(path) &&
			path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
		"INVALID_INPUT",
		`subject.path must be a normalized relative path of at most ${SUBJECT_PATH_MAX_BYTES} bytes without traversal`,
	);
	demand(typeof subject.sha256 === "string" && /^[a-f0-9]{64}$/.test(subject.sha256), "INVALID_INPUT", "subject.sha256 must be 64 lowercase hex characters");
	if ("otherNode" in subject) demand(typeof subject.otherNode === "boolean", "INVALID_INPUT", "subject.otherNode must be a boolean");
}
/**
 * The node a task with `subject.otherNode: true` must not be placed on: the subject task's node, read from
 * `tasks` (a task's node never changes once reserved, and a collected subject always has one).
 */
export function subjectNodeId(input: TaskInput, tasks: readonly Pick<TaskState, "id" | "nodeId">[]): string | undefined {
	if (input.subject?.otherNode !== true) return undefined;
	const id = input.subject.taskId;
	return tasks.find((task) => task.id === id)?.nodeId;
}
/** Bounds of a node's configured per-call Coordinator transport timeout (`transport.timeoutMs`). */
export const NODE_RPC_TIMEOUT_MIN_MS = 5_000;
export const NODE_RPC_TIMEOUT_MAX_MS = 600_000;
/**
 * Per-call default when `transport.timeoutMs` is absent. POSIX nodes keep the historical 30 s (measured
 * max 6.3 s). Windows nodes answer a prompt in 17.7-20.1 s on average, up to 29.5 s, and 6 of 47 sends hit
 * 30 s while delivered; 120 s is 4x the old limit and the longest observed answer, and the same ceiling
 * the node helper (`oneShot`) already uses.
 */
export const DEFAULT_NODE_RPC_TIMEOUT_MS = { posix: 30_000, win32: 120_000 } as const;
function rpcTimeout(value: unknown): asserts value is number {
	demand(
		Number.isSafeInteger(value) &&
			(value as number) >= NODE_RPC_TIMEOUT_MIN_MS &&
			(value as number) <= NODE_RPC_TIMEOUT_MAX_MS,
		"INVALID_INPUT",
		`transport.timeoutMs must be an integer from ${NODE_RPC_TIMEOUT_MIN_MS} to ${NODE_RPC_TIMEOUT_MAX_MS} ms`,
	);
}
/** Effective per-call limit of a node's Coordinator transport: the configured value, else the OS default. */
export function nodeRpcTimeoutMs(node: Pick<NodeConfig, "os" | "transport">): number {
	const configured = node.transport.timeoutMs;
	if (configured !== undefined) {
		rpcTimeout(configured);
		return configured;
	}
	return node.os === "win32" ? DEFAULT_NODE_RPC_TIMEOUT_MS.win32 : DEFAULT_NODE_RPC_TIMEOUT_MS.posix;
}
/**
 * Floor of the per-call limit of the read-only observation calls (Coordinator read_turn, list_questions).
 * A read of a RUNNING turn on a Windows node takes 37-53 s (earlier samples 28-62 s) because the
 * Coordinator reconciles its whole session roster; 180 s is about 3x the longest sample. POSIX keeps 30 s.
 */
export const NODE_OBSERVATION_TIMEOUT_FLOOR_MS = { posix: 30_000, win32: 180_000 } as const;
/**
 * Per-call limit of a node's observation reads: never shorter than the node's effective transport limit
 * (nodeRpcTimeoutMs, so `transport.timeoutMs` raises it too) and never below the OS floor. No own setting.
 */
export function nodeObservationTimeoutMs(node: Pick<NodeConfig, "os" | "transport">): number {
	return Math.max(nodeRpcTimeoutMs(node), node.os === "win32" ? NODE_OBSERVATION_TIMEOUT_FLOOR_MS.win32 : NODE_OBSERVATION_TIMEOUT_FLOOR_MS.posix);
}
export function validateNode(value: unknown): asserts value is NodeConfig {
	canonicalJson(value);
	object(value);
	keys(value, [
		"id",
		"os",
		"arch",
		"roots",
		"workspaceRoot",
		"maxConcurrency",
		"enabled",
		"draining",
		"reachable",
		"sdkReady",
		"modelReady",
		"models",
		"modelProfiles",
		"transport",
		"workspaceTransport",
		"sdkTransport",
		"operations",
	]);
	for (const field of ["id", "os", "arch", "workspaceRoot"]) text(value[field]);
	demand(
		/^[a-zA-Z0-9_-]{1,128}$/.test(value.id as string),
		"INVALID_INPUT",
		"Node id must be a stable safe identifier",
	);
	const absolute = (path: unknown) => {
		text(path);
		demand(
			posix.isAbsolute(path) || win32.isAbsolute(path),
			"INVALID_INPUT",
			"Repository and workspace paths must be absolute",
		);
	};
	absolute(value.workspaceRoot);
	object(value.roots);
	for (const [repo, path] of Object.entries(value.roots)) {
		text(repo);
		absolute(path);
	}
	if (value.maxConcurrency !== undefined) positiveCap(value.maxConcurrency);
	for (const field of [
		"enabled",
		"draining",
		"reachable",
		"sdkReady",
		"modelReady",
	])
		demand(
			typeof value[field] === "boolean",
			"INVALID_INPUT",
			`Expected boolean ${field}`,
		);
	strings(value.models);
	if (value.modelProfiles !== undefined) strings(value.modelProfiles);
	strings(value.operations);
	object(value.transport);
	keys(value.transport, ["command", "args", "timeoutMs"]);
	text(value.transport.command);
	demand(
		Array.isArray(value.transport.args) &&
			value.transport.args.every((arg) => typeof arg === "string"),
		"INVALID_INPUT",
		"Transport args must be strings",
	);
	if (value.transport.timeoutMs !== undefined) rpcTimeout(value.transport.timeoutMs);
	for (const key of ["workspaceTransport", "sdkTransport"])
		if (value[key] !== undefined) {
			const transport = value[key];
			object(transport);
			keys(transport, ["command", "args"]);
			text(transport.command);
			demand(
				Array.isArray(transport.args) &&
					transport.args.every((arg) => typeof arg === "string"),
				"INVALID_INPUT",
				"Optional transport args must be strings",
			);
		}
}
export const observationPhases: readonly Phase[] = [
	"preparing",
	"dispatching",
	"active",
	"approval_required",
	"blocked_unknown",
	"cancel_unknown",
	"completed_unverified",
	"succeeded",
	"failed",
	"cancelled",
];
export function observationDigest(
	value: Omit<Observation, "eventId" | "digest">,
): string {
	return digest(value);
}
export function nonemptyEvidence(value: unknown): void {
	canonicalJson(value);
	demand(
		(typeof value === "string" && value.trim().length > 0) ||
			(typeof value === "object" &&
				value !== null &&
				Object.keys(value).length > 0),
		"INVALID_EVIDENCE",
		"Evidence must be nonempty structured data or text",
	);
}
export function validateObservation(
	value: unknown,
): asserts value is Observation {
	canonicalJson(value);
	object(value);
	keys(value, [
		"eventId",
		"digest",
		"sessionId",
		"turnId",
		"status",
		"terminal",
		"evidence",
		"settlement",
	]);
	text(value.eventId);
	text(value.sessionId);
	text(value.digest);
	if ("turnId" in value) text(value.turnId);
	demand(
		observationPhases.includes(value.status as Phase),
		"INVALID_INPUT",
		"Unknown observation status",
	);
	demand(
		typeof value.terminal === "boolean" && "evidence" in value,
		"INVALID_INPUT",
		"Observation requires terminal and evidence",
	);
	const { eventId: _id, digest: supplied, ...body } = value;
	demand(
		supplied === digest(body),
		"DIGEST_MISMATCH",
		"Observation digest does not match its canonical content",
	);
	demand(
		!["succeeded", "failed", "cancelled"].includes(value.status as string) ||
			value.terminal,
		"INVALID_INPUT",
		"Terminal status requires an authoritative terminal receipt",
	);
	demand(
		!value.terminal ||
			["succeeded", "failed", "cancelled", "completed_unverified"].includes(
				value.status as string,
			),
		"INVALID_INPUT",
		"Terminal receipt requires a terminal execution status",
	);
	if (value.terminal) nonemptyEvidence(value.evidence);
	if ("settlement" in value) {
		// A receipt-less settlement is only ever a terminal failure, never success.
		const settlement = value.settlement as Record<string, unknown>;
		object(settlement);
		keys(settlement, ["kind", "receiptState", "cause", "settledAt", "lateObservationUntil"]);
		const at = (field: unknown) =>
			typeof field === "string" && Number.isFinite(Date.parse(field));
		demand(
			value.terminal === true &&
				value.status === "failed" &&
				["failed_without_receipt", "ended_without_receipt"].includes(
					settlement.kind as string,
				) &&
				["missing", "absent"].includes(settlement.receiptState as string) &&
				typeof settlement.cause === "string" &&
				settlement.cause.trim().length > 0 &&
				at(settlement.settledAt) &&
				at(settlement.lateObservationUntil) &&
				Date.parse(settlement.lateObservationUntil as string) >=
					Date.parse(settlement.settledAt as string),
			"INVALID_INPUT",
			"Receipt-less settlement must be a terminal failure with its cause",
		);
	}
}
/**
 * The CURRENT execution outcome of a task, derived from its state. Receipts rows and `result.status` are
 * point-in-time records of the observation that produced them (frozen once terminal; verification and
 * archiving never append or rewrite one), so no reader may present them as current state on their own.
 * null: never observed; unsettled: no terminal proof (any last observation is history only).
 */
export function executionOutcome(task: { result?: TaskResult }): string | null {
	const result = task.result;
	if (!result) return null;
	if (!result.executionTerminal) return "unsettled";
	if (result.verified) return "verified";
	return result.status;
}
/**
 * A receipt-less settlement is never verified or collected for verification, unless
 * an operator explicitly accepted a genuine late terminal_ok receipt for the same turn.
 */
export function receiptlessUnverifiable(result: TaskResult | undefined): boolean {
	return Boolean(result?.settlement && !result.lateReceipt?.acceptance);
}
export function selectNode(
	input: TaskInput,
	nodes: NodeConfig[],
	tasks: readonly TaskState[],
	admission?: AdmissionContext,
	/** subjectNodeId(input, ...): excluded with reason `subject_node`. */
	subjectNode?: string,
): Selection {
	// No slot limits: a node's new work is bounded only by measured resource headroom.
	// Without an admission context (in-process callers and tests) only the hard filters apply.
	const held = tasks.filter((task) => task.held);
	const exclusions: Selection["exclusions"] = [];
	const eligible: { node: NodeConfig; load: number; preference: number }[] = [];
	for (const node of nodes) {
		const reasons: string[] = [];
		if (!node.enabled) reasons.push("disabled");
		if (node.draining) reasons.push("draining");
		if (!node.reachable) reasons.push("unreachable");
		if (!node.sdkReady) reasons.push("sdk_not_ready");
		if (!node.modelReady) reasons.push("model_not_ready");
		if (!Object.hasOwn(node.roots, input.repoId))
			reasons.push("repo_unavailable");
		if (input.required.os && input.required.os !== node.os)
			reasons.push("os_mismatch");
		if (input.required.arch && input.required.arch !== node.arch)
			reasons.push("arch_mismatch");
		if (input.required.model && !node.models.includes(input.required.model))
			reasons.push("model_unavailable");
		if (
			input.required.modelProfile &&
			!node.modelProfiles?.includes(input.required.modelProfile)
		)
			reasons.push("model_profile_unavailable");
		if (input.required.nodeId && input.required.nodeId !== node.id)
			reasons.push("manual_node_mismatch");
		if (subjectNode !== undefined && node.id === subjectNode) reasons.push("subject_node");
		for (const operation of input.required.operations ?? [])
			if (!node.operations.includes(operation))
				reasons.push(`operation_unavailable:${operation}`);
		const load = held.filter((task) => task.nodeId === node.id).length;
		if (admission)
			reasons.push(
				...resourceReasons(
					node.workspaceRoot,
					admission.samples.get(node.id),
					unmeasuredTasks(admission.held.get(node.id), admission.samples.get(node.id)?.at),
					admission.now,
					admission.policy,
				),
			);
		if (reasons.length) exclusions.push({ nodeId: node.id, reasons });
		else {
			const index = input.preferences?.indexOf(node.id) ?? -1;
			eligible.push({
				node,
				load,
				preference: index === -1 ? Number.MAX_SAFE_INTEGER : index,
			});
		}
	}
	eligible.sort(
		(a, b) =>
			a.preference - b.preference ||
			a.load - b.load ||
			(a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0),
	);
	return {
		...(eligible[0] ? { nodeId: eligible[0].node.id } : {}),
		exclusions,
	};
}
/**
 * The node fields a send of THIS task to its admission snapshot actually uses: its own repository
 * root only, and the SDK transport only when the snapshot has one (start never uses another).
 */
function sendRoute(node: NodeConfig, repoId: string, withSdkTransport: boolean) {
	return {
		id: node.id,
		os: node.os,
		arch: node.arch,
		root: Object.hasOwn(node.roots, repoId) ? node.roots[repoId] : null,
		workspaceRoot: node.workspaceRoot,
		transport: node.transport,
		workspaceTransport: node.workspaceTransport ?? null,
		sdkTransport: withSdkTransport ? (node.sdkTransport ?? null) : null,
	};
}
/**
 * Why the admitted node may not receive new work of this task NOW ([] = admissible). Fleet sends to
 * the task's admission snapshot, so the CURRENT registry entry must still be hard-eligible for this
 * task (enabled, not draining, reachable, ready, repository, platform, model, operations, manual pin)
 * and must still describe the same route. Resource headroom is not re-measured: the reservation
 * already charges it.
 */
export function sendRefusals(
	input: TaskInput,
	snapshot: NodeConfig | undefined,
	current: NodeConfig | undefined,
): string[] {
	if (!snapshot) return ["not_admitted"];
	if (!current) return ["not_registered"];
	const reasons = [
		...(selectNode(input, [current], []).exclusions[0]?.reasons ?? []),
	];
	const withSdk = snapshot.sdkTransport !== undefined;
	if (
		canonicalJson(sendRoute(current, input.repoId, withSdk)) !==
		canonicalJson(sendRoute(snapshot, input.repoId, withSdk))
	)
		reasons.push("route_changed");
	return reasons;
}
