/**
 * Fresh-headroom placement ranking (Jerome policy).
 *
 * Advisory and composable on top of the real core: every admission reason comes from the actual
 * `resourceReasons` (and the selection from the actual `selectNode`), never a re-implementation.
 * A node ranks on the spare capacity its own FRESH sample still shows after the whole physical
 * environment's unmeasured held reservations are charged — which is how Jerome's "use spare
 * capacity aggressively" policy picks a node before anything is dispatched. It never mutates
 * state and never kills existing work: work already held stays held; it only lowers the headroom
 * left for NEW placement.
 *
 * There are no fixed per-node slots and no global cap anywhere (see admission.ts and the reserve()
 * comment in store.ts): `score` below is a DERIVED whole-task estimate of what the fresh sample can
 * still fund under the policy, never a limit. `globalCap` on FleetStore is a schema/telemetry
 * field (meta.global_cap and the `global_capacity` audit-reason counter), not a dispatch limit, and
 * is deliberately not consulted here.
 *
 * Order of precedence (preferences never override admission, only ranking):
 *   1. hard admission verdict (real `resourceReasons` + real `selectNode` hard filters): nodes with
 *      any reason first, ordered by node id;
 *   2. preferred nodes (position in `preferences`), then the rest;
 *   3. within each group: most remaining whole task slots the unmeasured-reservation charge can
 *      still fund (memory and disk, shared physical environments charged once per environment),
 *      most first;
 *   4. node id, so identical inputs always produce an identical ranking and digest.
 *
 * A missing, failed, stale, future-timestamped or otherwise unverifiable sample (NaN/non-finite
 * readings) is judged by the REAL `resourceReasons`, which fails closed. Such a node is still
 * ranked — it simply has no measured headroom to rank on (no score), so it can never outrank a
 * node that can fund a task.
 *
 * `now` is optional: without a wall clock the ranking anchors on the newest self-consistent sample
 * time and every other sample is judged against that anchor, so stale samples fail closed and the
 * result is a pure function of the data (identical inputs always digest identically).
 */

import {
	DEFAULT_ADMISSION_POLICY,
	type AdmissionPolicy,
	type HeldCharge,
	type ResourceSample,
	resourceReasons,
	workspaceDisk,
} from "./admission";
import type { Json, NodeConfig, TaskInput } from "./contracts";
import { canonicalJson, demand, digest, object, positiveCap, text, validateNode, validateTaskInput } from "./core";
import { selectNode, type Selection } from "./core";

export interface HeadroomNode {
	node: NodeConfig;
	/** The fresh sample attributed to this node, if any. */
	sample?: ResourceSample;
	/**
	 * Held charges attributed to this node (live-store and externally reserved charges; the caller
	 * decides which belong to which node). Charges already reflected in the sample are not charged
	 * twice: only never-started or reserved-after-sample charges count (admission's
	 * `unmeasuredTasks` rule).
	 */
	held?: HeldCharge[];
	/**
	 * Stable id of the shared physical environment this node's sample was taken on (host, VM host,
	 * WSL distro). Members of one environment share one memory view, so its headroom is counted
	 * once for the group, never once per member. A node without an environment id is its own
	 * environment.
	 */
	environment?: string;
}

export interface HeadroomRankingInput {
	schemaVersion: 1;
	/** Task the ranking is for; its hard requirements filter, and its preferences only rank. */
	input: TaskInput;
	nodes: HeadroomNode[];
	/** Preferred node ids, highest first. Ordering is ranking-only: it never admits a node. */
	preferences?: string[];
	/** Time to evaluate freshness against (epoch ms). Defaults to the newest self-consistent sample. */
	now?: number;
	policy?: AdmissionPolicy;
}

export interface HeadroomRanking {
	schemaVersion: 1;
	/** SHA-256 of the canonical JSON of this ranking (minus `digest`); identical inputs digest identically. */
	digest: string;
	/** The selection the real core `selectNode` would make from these nodes — never overridden by preferences. */
	selection: Selection;
	policy: Record<string, Json>;
	ranked: Array<{
		nodeId: string;
		/** Whole additional task slots the fresh headroom can still fund; absent for nodes that fail admission. */
		score?: number;
		/** Hard admission reasons; empty means the node is eligible. */
		reasons: string[];
		/** True only for the top of the ranking. */
		top: boolean;
		environment?: string;
		/** Members of this node's physical environment (node id order). */
		environmentMembers: string[];
	}>;
}

function validate(value: unknown): asserts value is HeadroomRankingInput {
	object(value);
	demand(value.schemaVersion === 1, "SCHEMA_VERSION", "Headroom ranking schemaVersion must be 1");
	validateTaskInput(value.input);
	demand(Array.isArray(value.nodes) && value.nodes.length > 0, "INVALID_INPUT", "Headroom ranking requires at least one node");
	const ids = new Set<string>();
	for (const node of value.nodes) {
		object(node);
		demand(Object.keys(node).every((key) => ["node", "sample", "held", "environment"].includes(key)), "INVALID_INPUT", "Unexpected field");
		validateNode(node.node);
		demand(!ids.has(node.node.id), "INVALID_INPUT", "Duplicate node id in headroom ranking");
		ids.add(node.node.id);
		if (node.sample !== undefined) {
			object(node.sample);
			demand(typeof node.sample.ok === "boolean", "INVALID_INPUT", "Sample requires boolean ok");
			if (node.sample.error !== undefined) text(node.sample.error);
			demand(node.sample.at === undefined || Number.isFinite(node.sample.at), "INVALID_INPUT", "Sample at must be a finite epoch ms");
			demand(node.sample.disks === undefined || Array.isArray(node.sample.disks), "INVALID_INPUT", "Sample disks must be an array");
		}
		if (node.held !== undefined) {
			demand(Array.isArray(node.held), "INVALID_INPUT", "Held charges must be an array");
			for (const charge of node.held) {
				object(charge);
				demand(Object.keys(charge).every((key) => ["reservedAt", "started"].includes(key)), "INVALID_INPUT", "Unexpected field");
				demand(charge.reservedAt === undefined || Number.isFinite(charge.reservedAt), "INVALID_INPUT", "Held charge reservedAt must be a finite epoch ms");
				demand(typeof charge.started === "boolean", "INVALID_INPUT", "Held charge requires boolean started");
			}
		}
		if (node.environment !== undefined) text(node.environment);
	}
	if (value.preferences !== undefined) {
		demand(Array.isArray(value.preferences), "INVALID_INPUT", "Preferences must be an array");
		const seen = new Set<string>();
		for (const id of value.preferences) {
			text(id);
			demand(!seen.has(id), "INVALID_INPUT", "Duplicate node id in preferences");
			seen.add(id);
		}
	}
	if (value.now !== undefined) demand(Number.isFinite(value.now), "INVALID_INPUT", "now must be a finite epoch ms");
	if (value.policy !== undefined) object(value.policy);
}

// Same rule as admission.unmeasuredTasks, but over the charges the CALLER attributed to this node
// (a live store's heldCharges() and any external charges merged into one list per node).
function unmeasured(held: HeldCharge[] | undefined, sampleAt: number | undefined): number {
	return (held ?? []).filter((charge) => !charge.started || sampleAt === undefined || charge.reservedAt > sampleAt).length;
}

// A sample is self-consistent when every reading is a finite non-negative number with used <= total
// — exactly what `resourceReasons` requires before it will look at the values at all. Only such
// samples can anchor the default clock, so the fallback clock is a clock the policy itself trusts.
function selfConsistent(sample: ResourceSample): boolean {
	if (!sample.ok || !Number.isFinite(sample.at)) return false;
	const finite = (value: number | undefined): boolean => value !== undefined && Number.isFinite(value) && value >= 0;
	if (!finite(sample.cpuPct) || !finite(sample.memTotal) || !finite(sample.memUsed) || !finite(sample.memReclaimed)) return false;
	return sample.memUsed! <= sample.memTotal!;
}

function wholeSlots(freeBytes: number, floorBytes: number, reserveBytes: number): number {
	if (reserveBytes <= 0 || !Number.isFinite(freeBytes) || !Number.isFinite(floorBytes) || !Number.isFinite(reserveBytes)) return 0;
	return Math.max(0, Math.floor((freeBytes - floorBytes) / reserveBytes));
}

export function rankHeadroom(value: HeadroomRankingInput): HeadroomRanking {
	validate(value);
	const policy: AdmissionPolicy = { ...DEFAULT_ADMISSION_POLICY, ...(value.policy ?? {}) };
	const nodes = [...value.nodes].sort((a, b) => (a.node.id < b.node.id ? -1 : 1));

	// Default time: the newest self-consistent sample, so a caller that only has a set of
	// measurements (no wall clock) still gets a deterministic ranking; an explicit `now` is
	// evaluated by the real `resourceReasons` and can make everything fail closed — exactly like a
	// real admission pass.
	const at = (node: HeadroomNode) => (node.sample && selfConsistent(node.sample) ? node.sample.at : undefined);
	const now = value.now ?? Math.max(...nodes.map(at).filter((t): t is number => t !== undefined), Number.NEGATIVE_INFINITY);

	// The real core selection sees the same verdicts: ranking must never override it.
	const tasks = nodes.map((node) => ({ id: `rank:${node.node.id}`, ...value.input, nodeId: node.node.id, held: true, phase: "queued" as const }));
	const selection = selectNode(value.input, nodes.map((node) => node.node), tasks, {
		samples: new Map(nodes.filter((node) => node.sample !== undefined).map((node) => [node.node.id, node.sample!] as const)),
		held: new Map(nodes.filter((node) => node.held !== undefined).map((node) => [node.node.id, node.held!] as const)),
		now,
		policy,
	});

	// Shared physical environments: members share one memory view, so the whole environment's
	// unmeasured charges are deducted from EVERY member's score — the pool funds the group, never
	// each member in full again. Disk stays per-node: two roots on one mount can both fund a task
	// from one partition, and each node's own workspace disk is its own limit.
	const groups = new Map<string, HeadroomNode[]>();
	for (const node of nodes) {
		const key = node.environment ?? `\0node:${node.node.id}`;
		const group = groups.get(key);
		if (group) group.push(node);
		else groups.set(key, [node]);
	}

	const preferenceRank = (id: string) => {
		const index = (value.preferences ?? []).indexOf(id);
		return index === -1 ? Number.MAX_SAFE_INTEGER : index;
	};

	const ranked = nodes.map((node) => {
		const reasons = resourceReasons(node.node.workspaceRoot, node.sample, unmeasured(node.held, node.sample?.at), now, policy);
		const group = groups.get(node.environment ?? `\0node:${node.node.id}`)!;
		// A node ranks on its own sample only when the real gate finds it fresh and self-consistent;
		// everything else gets no score and falls below every funding node without being dropped.
		let score: number | undefined;
		if (reasons.length === 0 && node.sample) {
			const groupCharge = group.reduce((sum, member) => sum + unmeasured(member.held, node.sample!.at), 0);
			const memory = wholeSlots(node.sample.memTotal! - node.sample.memUsed! - (node.sample.memReclaimed ?? 0) * (1 - policy.balloonTrust), policy.minFreeMemBytes, policy.taskMemReserveBytes) - groupCharge;
			const disk = workspaceDisk(node.node.workspaceRoot, node.sample.disks ?? []);
			const diskSlots = disk ? wholeSlots(disk.total - disk.used, policy.minFreeDiskBytes, policy.taskMemReserveBytes) : 0;
			score = Math.max(0, Math.min(memory, diskSlots));
		}
		return { node, reasons, score };
	});

	ranked.sort((a, b) => {
		if (a.reasons.length !== b.reasons.length) return a.reasons.length ? 1 : -1; // eligible first
		const aPreferred = preferenceRank(a.node.id) !== Number.MAX_SAFE_INTEGER;
		const bPreferred = preferenceRank(b.node.id) !== Number.MAX_SAFE_INTEGER;
		if (aPreferred && bPreferred && a.node.id !== b.node.id) return preferenceRank(a.node.id) - preferenceRank(b.node.id);
		if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
		if ((a.score ?? 0) !== (b.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0); // headroom decides
		return a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0;
	});

	const environmentMembers = (node: HeadroomNode) => {
		const key = node.environment ?? `\0node:${node.node.id}`;
		return nodes.filter((other) => (other.environment ?? `\0node:${other.node.id}`) === key).map((other) => other.node.id).sort();
	};

	const ranking: HeadroomRanking = {
		schemaVersion: 1,
		digest: "",
		selection,
		policy: canonicalJson
			? {
					schemaVersion: 1,
					maxSampleAgeMs: policy.maxSampleAgeMs,
					maxCpuPct: policy.maxCpuPct,
					minFreeMemBytes: policy.minFreeMemBytes,
					minFreeDiskBytes: policy.minFreeDiskBytes,
					taskMemReserveBytes: policy.taskMemReserveBytes,
					balloonTrust: policy.balloonTrust,
				}
			: {},
		ranked: ranked.map((entry) => ({
			...(entry.node.environment !== undefined ? { environment: entry.node.environment } : {}),
			...(entry.score === undefined ? {} : { score: entry.score }),
			nodeId: entry.node.id,
			reasons: entry.reasons,
			top: false,
			environmentMembers: environmentMembers(entry.node),
		})),
	};
	delete (ranking.policy as { schemaVersion?: unknown }).schemaVersion;
	ranking.ranked[0] = { ...ranking.ranked[0]!, top: true };
	const { digest: _digest, ...body } = ranking;
	ranking.digest = digest(body);
	return ranking;
}
