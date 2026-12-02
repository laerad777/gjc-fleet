// Seeded property tests of node selection (core.selectNode / selectNodeWithReason) and of the store's
// reservation loop built on it. Every generated world is synthetic. A failing property reports the
// seeds that broke it; replay one with PLACEMENT_PROPERTY_SEED=<seed> (PLACEMENT_PROPERTY_SEEDS=<n>
// widens the run).
//
// Properties:
//  (1) determinism: the same world gives the same selection, and selection mutates none of its inputs;
//  (2) permutation invariance: node, task and held-charge order never change the winner, its reason or
//      any node's exclusion reasons (exclusions keep the caller's node order);
//  (3) excluded nodes are never selected: every hard-ineligible node (registry flags, task
//      requirements, pin, subject node) or resource-excluded node is reported, the winner has no reason;
//  (4) tie-break stability: the winner is the least eligible node by (preference index, held tasks, id),
//      its reason names the criterion that beat the runner-up, and removing another node or adding held
//      work to another node never changes it;
//  (5) capacity: reserving until no node is left never admits more tasks onto a node than its measured
//      memory headroom allows, and fills every node with headroom (pure fold and real FleetStore).
import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ADMISSION_POLICY as POLICY, resourceReasons, type AdmissionContext, type HeldCharge, type ResourceSample } from "../src/admission";
import type { NodeConfig, NodeExclusion, TaskInput, TaskState } from "../src/contracts";
import { selectNode, selectNodeWithReason } from "../src/core";
import { FleetStore } from "../src/store";
import { headroom } from "./admission-fixture";
import { input as taskInput, node as storeNode } from "./fixtures/daemon";

const ONE = process.env.PLACEMENT_PROPERTY_SEED;
const COUNT = Number(process.env.PLACEMENT_PROPERTY_SEEDS ?? 400);
const SEEDS = ONE !== undefined ? [Number(ONE)] : Array.from({ length: COUNT }, (_, index) => index + 1);
const STORE_SEEDS = ONE !== undefined ? [Number(ONE)] : SEEDS.slice(0, 6);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
/** Fixed synthetic clock: selection never reads the wall clock when given an admission context. */
const NOW = 1_800_000_000_000;

type R = () => number;
function rng(seed: number): R {
	let s = (seed * 2654435761) >>> 0 || 1;
	return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
}
const pick = <T>(r: R, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const int = (r: R, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
function shuffle<T>(r: R, xs: readonly T[]): T[] {
	const out = [...xs];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}
const subset = <T>(r: R, xs: readonly T[], p = 0.5) => xs.filter(() => r() < p);

/** Runs `body` for every seed and fails once with every broken seed (at most 5) and its message. */
function forEachSeed(seeds: readonly number[], property: string, body: (seed: number, r: R) => void) {
	const failures: string[] = [];
	for (const seed of seeds) {
		try {
			body(seed, rng(seed));
		} catch (error) {
			failures.push(`seed=${seed}: ${error instanceof Error ? error.message : String(error)}`);
			if (failures.length >= 5) break;
		}
	}
	if (failures.length)
		throw new Error(`${property} failed (replay with PLACEMENT_PROPERTY_SEED=<seed>):\n${failures.join("\n\n")}`);
}

// Registry-valid ids (validateNode: [a-zA-Z0-9_-]) mixing case, digits, "-" and "_": the id tie-break is by
// UTF-16 code unit ("-" < digits < upper case < "_" < lower case), never by locale.
const IDS = ["a", "b", "A", "B", "node-1", "node-10", "node-2", "a-b", "a_b", "Z", "_x", "-y", "9", "zz"];
const OSES = ["linux", "win32", "darwin"];
const ARCHES = ["x64", "arm64"];
const MODELS = ["m-small", "m-large", "m-code"];
const PROFILES = ["fast", "deep"];
const OPERATIONS = ["write", "test", "review"];
const REPO = "repo";

interface World {
	input: TaskInput;
	nodes: NodeConfig[];
	tasks: TaskState[];
	admission?: AdmissionContext;
	subjectNode?: string;
}

/** selectNode reads only `held` and `nodeId` of a task state. */
const taskState = (id: string, nodeId: string, held: boolean) =>
	({ id, nodeId, held, phase: held ? "active" : "succeeded" }) as unknown as TaskState;

function genNode(r: R, id: string, index: number): NodeConfig {
	const modelProfiles = r() < 0.3 ? undefined : subset(r, PROFILES, 0.6);
	return {
		id,
		os: pick(r, OSES),
		arch: pick(r, ARCHES),
		roots: r() < 0.85 ? { [REPO]: `/src/${index}` } : { other: `/src/${index}` },
		workspaceRoot: `/work/${index}`,
		enabled: r() >= 0.1,
		draining: r() < 0.1,
		reachable: r() >= 0.1,
		sdkReady: r() >= 0.08,
		modelReady: r() >= 0.08,
		models: subset(r, MODELS, 0.7),
		...(modelProfiles ? { modelProfiles } : {}),
		transport: { command: "fleet-node", args: [] },
		operations: subset(r, OPERATIONS, 0.7),
	};
}

function genSample(r: R): ResourceSample | undefined {
	const kind = r();
	if (kind < 0.08) return undefined;
	if (kind < 0.12) return { ok: false, error: "probe failed", at: NOW - 1_000 };
	const at = kind < 0.17 ? NOW - POLICY.maxSampleAgeMs - 1_000 : NOW - pick(r, [0, 1_000, 5_000, 10_000]);
	const memTotal = 64 * GiB;
	// Multiples of 256 MiB / 512 MiB keep every headroom product exact in a double.
	const memUsed = int(r, 0, 256) * 256 * MiB;
	const memReclaimed = r() < 0.3 ? int(r, 0, (memTotal - memUsed) / (512 * MiB)) * 512 * MiB : undefined;
	const diskTotal = 1024 * GiB;
	const diskUsed = r() < 0.1 ? diskTotal - int(r, 0, 4) * GiB : int(r, 0, 900) * GiB;
	return {
		ok: true,
		at,
		cpuPct: r() < 0.15 ? int(r, 85, 100) : int(r, 0, 84),
		memTotal,
		memUsed,
		...(memReclaimed !== undefined ? { memReclaimed } : {}),
		disks: [{ path: "/", total: diskTotal, used: diskUsed }],
	};
}

function genWorld(r: R): World {
	const ids = shuffle(r, IDS).slice(0, int(r, 1, 8));
	const nodes = ids.map((id, index) => genNode(r, id, index));
	const required: TaskInput["required"] = {};
	if (r() < 0.3) required.os = pick(r, OSES);
	if (r() < 0.3) required.arch = pick(r, ARCHES);
	if (r() < 0.3) required.model = pick(r, MODELS);
	if (r() < 0.2) required.modelProfile = pick(r, PROFILES);
	if (r() < 0.1) required.nodeId = r() < 0.8 ? pick(r, ids) : "ghost";
	if (r() < 0.3) required.operations = subset(r, OPERATIONS, 0.4);
	let preferences: string[] | undefined;
	if (r() < 0.6) {
		preferences = shuffle(r, ids).slice(0, int(r, 0, ids.length));
		if (r() < 0.2) preferences.splice(int(r, 0, preferences.length), 0, "ghost");
		if (r() < 0.2 && preferences.length) preferences.push(pick(r, preferences));
	}
	const input: TaskInput = {
		schemaVersion: 1, key: "property", caller: "placement-property", repoId: REPO, baseCommit: "a".repeat(40), prompt: "synthetic",
		required, ...(preferences ? { preferences } : {}),
	};
	const tasks: TaskState[] = [];
	const held = new Map<string, HeldCharge[]>();
	let serial = 0;
	for (const id of [...ids, "ghost"]) {
		for (let i = int(r, 0, 3); i > 0; i--) {
			tasks.push(taskState(`t${serial++}`, id, true));
			const charges = held.get(id) ?? [];
			charges.push({ reservedAt: NOW - pick(r, [2_000, 8_000, 30_000]), started: r() < 0.6 });
			held.set(id, charges);
		}
		for (let i = int(r, 0, 2); i > 0; i--) tasks.push(taskState(`t${serial++}`, id, false));
	}
	let admission: AdmissionContext | undefined;
	if (r() < 0.7) {
		const samples = new Map<string, ResourceSample>();
		for (const id of ids) {
			const sample = genSample(r);
			if (sample) samples.set(id, sample);
		}
		admission = { samples, held, now: NOW, ...(r() < 0.5 ? { policy: POLICY } : {}) };
	}
	const subjectNode = r() < 0.15 ? pick(r, ids) : undefined;
	return { input, nodes, tasks, admission, ...(subjectNode !== undefined ? { subjectNode } : {}) };
}

const select = (w: World) => selectNodeWithReason(w.input, w.nodes, w.tasks, w.admission, w.subjectNode);

/** Independent statement of the hard filters: registry flags, task requirements, pin and subject node. */
function hardReasons(node: NodeConfig, w: World): Set<string> {
	const req = w.input.required;
	const out = new Set<string>();
	if (!node.enabled) out.add("disabled");
	if (node.draining) out.add("draining");
	if (!node.reachable) out.add("unreachable");
	if (!node.sdkReady) out.add("sdk_not_ready");
	if (!node.modelReady) out.add("model_not_ready");
	if (!(w.input.repoId in node.roots)) out.add("repo_unavailable");
	if (req.os !== undefined && req.os !== node.os) out.add("os_mismatch");
	if (req.arch !== undefined && req.arch !== node.arch) out.add("arch_mismatch");
	if (req.model !== undefined && !node.models.includes(req.model)) out.add("model_unavailable");
	if (req.modelProfile !== undefined && !(node.modelProfiles ?? []).includes(req.modelProfile)) out.add("model_profile_unavailable");
	if (req.nodeId !== undefined && req.nodeId !== node.id) out.add("manual_node_mismatch");
	if (w.subjectNode === node.id) out.add("subject_node");
	for (const operation of req.operations ?? []) if (!node.operations.includes(operation)) out.add(`operation_unavailable:${operation}`);
	return out;
}

const heldLoad = (w: World, id: string) => w.tasks.filter((task) => task.held && task.nodeId === id).length;
const preferenceIndex = (w: World, id: string) => {
	const index = (w.input.preferences ?? []).indexOf(id);
	return index === -1 ? Infinity : index;
};

/** Eligible ids ranked by (preference index, held tasks, id): the oracle of the selection order. */
function ranked(w: World, eligible: readonly string[]): string[] {
	return [...eligible].sort((a, b) => preferenceIndex(w, a) - preferenceIndex(w, b) || heldLoad(w, a) - heldLoad(w, b) || (a < b ? -1 : a > b ? 1 : 0));
}

function expectedReason(w: World, order: readonly string[]): string {
	const [winner, next] = order;
	if (next === undefined) return "only_eligible_node";
	if (preferenceIndex(w, winner!) < preferenceIndex(w, next)) return "higher_preference";
	if (heldLoad(w, winner!) < heldLoad(w, next)) return "fewer_held_tasks";
	return "node_id_tiebreak";
}

const exclusionMap = (exclusions: readonly NodeExclusion[]) => new Map(exclusions.map((row) => [row.nodeId, [...row.reasons].sort()]));

test(`property (1): selection is deterministic and mutates none of its inputs (${SEEDS.length} seeds)`, () => {
	forEachSeed(SEEDS, "determinism", (_seed, r) => {
		const world = genWorld(r);
		const before = structuredClone(world);
		const first = select(world);
		const again = select(world);
		const copy = select(structuredClone(world));
		expect(again).toEqual(first);
		expect(copy).toEqual(first);
		const { reason: _reason, ...plain } = first;
		expect(selectNode(world.input, world.nodes, world.tasks, world.admission, world.subjectNode)).toEqual(plain);
		expect(world).toEqual(before);
	});
});

test(`property (2): node, task and held-charge order never change the selection (${SEEDS.length} seeds)`, () => {
	forEachSeed(SEEDS, "permutation invariance", (_seed, r) => {
		const world = genWorld(r);
		const base = select(world);
		for (let round = 0; round < 4; round++) {
			const nodes = shuffle(r, world.nodes);
			const permuted: World = {
				...world,
				nodes,
				tasks: shuffle(r, world.tasks),
				admission: world.admission && {
					...world.admission,
					samples: new Map(shuffle(r, [...world.admission.samples])),
					held: new Map(shuffle(r, [...world.admission.held]).map(([id, charges]) => [id, shuffle(r, charges)])),
				},
			};
			const result = select(permuted);
			expect(result.nodeId).toBe(base.nodeId);
			expect(result.reason).toBe(base.reason);
			expect(exclusionMap(result.exclusions)).toEqual(exclusionMap(base.exclusions));
			const excluded = new Set(result.exclusions.map((row) => row.nodeId));
			expect(result.exclusions.map((row) => row.nodeId)).toEqual(nodes.map((node) => node.id).filter((id) => excluded.has(id)));
		}
	});
});

test(`property (3): excluded nodes are reported and never selected (${SEEDS.length} seeds)`, () => {
	forEachSeed(SEEDS, "excluded never selected", (_seed, r) => {
		const world = genWorld(r);
		const result = select(world);
		const ids = world.nodes.map((node) => node.id);
		const excluded = exclusionMap(result.exclusions);
		expect(excluded.size).toBe(result.exclusions.length);
		for (const row of result.exclusions) {
			expect(ids).toContain(row.nodeId);
			expect(row.reasons.length).toBeGreaterThan(0);
		}
		for (const node of world.nodes) {
			const hard = hardReasons(node, world);
			const resource = world.admission
				? resourceReasons(node.workspaceRoot, world.admission.samples.get(node.id), (world.admission.held.get(node.id) ?? []).filter((c) => !c.started || c.reservedAt > (world.admission!.samples.get(node.id)?.at ?? Infinity)).length, NOW, world.admission.policy)
				: [];
			const expected = [...new Set([...hard, ...resource])].sort();
			if (expected.length) expect([node.id, excluded.get(node.id)]).toEqual([node.id, expected]);
			else expect([node.id, excluded.has(node.id)]).toEqual([node.id, false]);
		}
		if (result.nodeId === undefined) expect(excluded.size).toBe(ids.length);
		else {
			expect(excluded.has(result.nodeId)).toBe(false);
			expect([...hardReasons(world.nodes.find((node) => node.id === result.nodeId)!, world)]).toEqual([]);
		}
	});
});

test(`property (4): the winner is the least eligible node by (preference, held tasks, id) and is stable (${SEEDS.length} seeds)`, () => {
	forEachSeed(SEEDS, "tie-break stability", (_seed, r) => {
		const world = genWorld(r);
		const result = select(world);
		const excluded = new Set(result.exclusions.map((row) => row.nodeId));
		const order = ranked(world, world.nodes.map((node) => node.id).filter((id) => !excluded.has(id)));
		expect(result.nodeId).toBe(order[0]);
		if (!result.nodeId) {
			expect(result.reason).toBeUndefined();
			return;
		}
		expect(result.reason).toBe(expectedReason(world, order) as typeof result.reason);
		const winner = result.nodeId;
		const others = world.nodes.filter((node) => node.id !== winner);
		if (others.length) {
			// Removing any other node leaves the winner; removing the winner promotes the runner-up.
			const removed = pick(r, others).id;
			expect(select({ ...world, nodes: world.nodes.filter((node) => node.id !== removed) }).nodeId).toBe(winner);
			expect(select({ ...world, nodes: others }).nodeId).toBe(order[1]);
			// More held work on another node (charged as unstarted) never takes the win from the winner.
			const loaded = pick(r, others).id;
			const extra = int(r, 1, 3);
			const held = new Map(world.admission?.held ?? []);
			held.set(loaded, [...(held.get(loaded) ?? []), ...Array.from({ length: extra }, () => ({ reservedAt: NOW, started: false }))]);
			const busier: World = {
				...world,
				tasks: [...world.tasks, ...Array.from({ length: extra }, (_, i) => taskState(`extra-${i}`, loaded, true))],
				admission: world.admission && { ...world.admission, held },
			};
			expect(select(busier).nodeId).toBe(winner);
		}
	});
});

/** Tasks the node can still take: free memory after every charge must stay at or above minFreeMemBytes. */
function capacityOracle(node: NodeConfig, w: World, hardEligible: boolean): number {
	const sample = w.admission!.samples.get(node.id);
	if (!hardEligible || !sample?.ok || NOW - sample.at > POLICY.maxSampleAgeMs) return 0;
	if (sample.cpuPct! >= POLICY.maxCpuPct) return 0;
	const disk = sample.disks![0]!;
	if (disk.total - disk.used < POLICY.minFreeDiskBytes) return 0;
	const charged = (w.admission!.held.get(node.id) ?? []).filter((c) => !c.started || c.reservedAt > sample.at).length;
	const free = sample.memTotal! - sample.memUsed! - (sample.memReclaimed ?? 0) * (1 - POLICY.balloonTrust) - charged * POLICY.taskMemReserveBytes;
	return free < POLICY.minFreeMemBytes ? 0 : Math.floor((free - POLICY.minFreeMemBytes) / POLICY.taskMemReserveBytes) + 1;
}

test(`property (5): reserving until no node is left fills each node to exactly its measured headroom (${SEEDS.length} seeds)`, () => {
	forEachSeed(SEEDS, "capacity", (_seed, r) => {
		const world = genWorld(r);
		// A world generated without admission still holds tasks: measure every node and charge each held task.
		const samples = new Map<string, ResourceSample>();
		const held = new Map<string, HeldCharge[]>();
		if (world.admission) for (const [id, charges] of world.admission.held) held.set(id, [...charges]);
		else for (const task of world.tasks) if (task.held) held.set(task.nodeId!, [...(held.get(task.nodeId!) ?? []), { reservedAt: NOW - 2_000, started: false }]);
		for (const node of world.nodes) {
			const sample = world.admission ? world.admission.samples.get(node.id) : genSample(r);
			if (sample) samples.set(node.id, sample);
		}
		const w: World = { ...world, admission: { samples, held, now: NOW }, tasks: [...world.tasks] };
		const capacity = new Map(w.nodes.map((node) => [node.id, capacityOracle(node, w, hardReasons(node, w).size === 0)]));
		const admitted = new Map(w.nodes.map((node) => [node.id, 0]));
		let steps = 0;
		for (;;) {
			const { nodeId } = select(w);
			if (nodeId === undefined) break;
			admitted.set(nodeId, admitted.get(nodeId)! + 1);
			expect([nodeId, admitted.get(nodeId)! <= capacity.get(nodeId)!]).toEqual([nodeId, true]);
			// What FleetStore.reserve records: a held task on the node, charged as reserved now and not started.
			w.tasks.push(taskState(`new-${steps}`, nodeId, true));
			held.set(nodeId, [...(held.get(nodeId) ?? []), { reservedAt: NOW, started: false }]);
			expect(++steps).toBeLessThanOrEqual(64 * w.nodes.length);
		}
		expect(Object.fromEntries(admitted)).toEqual(Object.fromEntries(capacity));
	});
});

const storeDirs: string[] = [];
afterAll(() => {
	for (const dir of storeDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** One real FleetStore run: nodes registered in `order`, every key submitted and reserved in sequence. */
async function storeRun(nodes: readonly NodeConfig[], capacity: ReadonlyMap<string, number>, keys: readonly string[]) {
	const dir = await mkdtemp(join(tmpdir(), "fleet-placement-property-"));
	storeDirs.push(dir);
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		for (const node of nodes) store.putNode({ ...node, roots: { repo: dir }, workspaceRoot: join(dir, "work", node.id) });
		// headroom(): a fresh sample whose memory admits exactly `capacity` unmeasured tasks (0: none).
		const samples = new Map([...capacity].flatMap(([id, tasks]) => [...headroom([id], tasks).samples]));
		const placed = new Map<string, string | undefined>();
		for (const key of keys) placed.set(key, store.reserve(store.submit({ ...taskInput(key), schemaVersion: 1 }).id, { samples }).nodeId);
		return placed;
	} finally {
		store.close();
	}
}

test(`property (5, FleetStore): real reservations never overbook a node, skip excluded nodes, and ignore registration order (${STORE_SEEDS.length} seeds)`, async () => {
	const failures: string[] = [];
	for (const seed of STORE_SEEDS) {
		const r = rng(seed);
		try {
			const ids = shuffle(r, IDS).slice(0, int(r, 2, 4));
			const nodes = ids.map((id) => {
				const base = storeNode(id, "unused");
				const roll = r();
				return roll < 0.15 ? { ...base, enabled: false } : roll < 0.3 ? { ...base, draining: true } : base;
			});
			const capacity = new Map(ids.map((id) => [id, int(r, 0, 3)]));
			const usable = (node: NodeConfig) => node.enabled && !node.draining;
			const total = nodes.reduce((sum, node) => sum + (usable(node) ? capacity.get(node.id)! : 0), 0);
			const keys = Array.from({ length: total + 2 }, (_, i) => `k${i}`);
			const placed = await storeRun(nodes, capacity, keys);
			const counts = new Map<string, number>();
			for (const nodeId of placed.values()) if (nodeId) counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
			for (const node of nodes) expect([node.id, counts.get(node.id) ?? 0]).toEqual([node.id, usable(node) ? capacity.get(node.id)! : 0]);
			expect([...placed.values()].filter((nodeId) => nodeId === undefined).length).toBe(2);
			const reordered = await storeRun(shuffle(r, nodes), capacity, keys);
			expect(Object.fromEntries(reordered)).toEqual(Object.fromEntries(placed));
		} catch (error) {
			failures.push(`seed=${seed}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (failures.length) throw new Error(`FleetStore capacity failed (replay with PLACEMENT_PROPERTY_SEED=<seed>):\n${failures.join("\n\n")}`);
}, 120_000);
