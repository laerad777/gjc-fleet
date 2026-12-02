// Fixed-seed synthetic benchmark of the daemon scheduler and its scheduling index (no node is ever called).
//   bun scripts/bench-scheduler.ts [--nodes N] [--tasks N] [--cycles N] [--seed N]
// prints one JSON line: per-phase milliseconds of one process run. A temp SQLite database is created and removed.
//   bun scripts/bench-scheduler.ts --runs 30 [same options]
// runs that many fresh processes one after another and prints median, p95 and stddev of every phase.
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { canonicalJson, digest } from "../src/core";
import { FleetDaemon } from "../src/daemon";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";

const arg = (name: string, fallback: number) => {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const NODES = arg("nodes", 60);
const TASKS = arg("tasks", 6000);
const CYCLES = arg("cycles", 40);
const SEED = arg("seed", 283);
const RUNS = arg("runs", 0);
const T0 = Date.UTC(2026, 0, 1);

if (RUNS > 0) {
	const at = process.argv.indexOf("--runs");
	const forwarded = process.argv.slice(2).filter((_, i) => i + 2 !== at && i + 2 !== at + 1);
	const samples: Record<string, number[]> = {};
	for (let run = 0; run < RUNS; run++) {
		const child = Bun.spawnSync([process.execPath, import.meta.path, ...forwarded], { stdout: "pipe", stderr: "inherit" });
		if (child.exitCode !== 0) throw new Error(`bench run ${run} failed`);
		const out = JSON.parse(child.stdout.toString()) as Record<string, unknown>;
		for (const [key, value] of Object.entries(out)) if (key.endsWith("Ms") && typeof value === "number") (samples[key] ??= []).push(value);
	}
	const summary: Record<string, { median: number; p95: number; stddev: number }> = {};
	for (const [key, values] of Object.entries(samples)) {
		const sorted = [...values].sort((a, b) => a - b);
		const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
		const stddev = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length);
		const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
		summary[key] = { median: (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2, p95, stddev };
	}
	console.log(JSON.stringify({ runs: RUNS, args: forwarded, summary }, null, 1));
	process.exit(0);
}

// mulberry32: deterministic synthetic layout for a given seed.
let state = SEED >>> 0;
const rand = () => {
	state = (state + 0x6d2b79f5) >>> 0;
	let t = state;
	t = Math.imul(t ^ (t >>> 15), t | 1);
	t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

const dir = mkdtempSync(join(tmpdir(), "fleet-bench-"));
const store = new FleetStore(join(dir, "fleet.sqlite"));
try {
	const nodeIds = Array.from({ length: NODES }, (_, i) => `node-${hex(i, 3)}`);
	for (const [i, id] of nodeIds.entries())
		store.putNode({
			id, os: i % 10 === 0 ? "win32" : "linux", arch: "x64", roots: { repo: "/synthetic/repo" }, workspaceRoot: "/synthetic/work",
			enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: [], operations: [], maxConcurrency: 4,
			transport: { command: "bench-not-executed", args: [] },
		} as NodeConfig);
	// Rows are written directly in their final shape (deterministic ids, rowid order = seed order).
	// The store's private handle is the bench seam: submit() would assign random ids.
	const internals = store as unknown as { db: Database };
	const db = internals.db;
	const insert = db.query("INSERT INTO tasks(id,caller,request_key,input_digest,data) VALUES (?,?,?,?,?)");
	const mix = { queued: 0, active: 0, settled: 0, archived: 0 };
	db.transaction(() => {
		for (let i = 0; i < TASKS; i++) {
			const input = { schemaVersion: 1, key: `bench-${i}`, caller: "bench", repoId: "repo", baseCommit: "a".repeat(40), prompt: "synthetic", required: {} };
			const id = `00000000-0000-4000-8000-${hex(i, 12)}`;
			const nodeId = nodeIds[Math.floor(rand() * NODES)]!;
			const roll = rand();
			const attempt = { attemptId: `attempt-${i}`, nodeId, sessionId: `session-${i}`, turnId: `turn-${i}` };
			let task: Record<string, unknown> = { id, input, inputDigest: digest(input), phase: "queued", held: false };
			if (roll < 0.3) mix.queued++;
			else if (roll < 0.7) {
				mix.active++;
				task = { ...task, ...attempt, phase: "active", held: true, result: { status: "active", executionTerminal: false, evidence: {} } };
			} else if (roll < 0.9) {
				mix.settled++;
				task = { ...task, ...attempt, phase: "succeeded", result: { status: "succeeded", executionTerminal: true, evidence: {} }, resultManifest: { patch: "" } };
			} else {
				mix.archived++;
				task = { ...task, ...attempt, phase: "archived", archivedFrom: { phase: "failed" } };
			}
			insert.run(id, "bench", `bench-${i}`, task.inputDigest as string, canonicalJson(task as never));
		}
	})();
	const fleet = new Fleet(store);
	(fleet as unknown as { connect: () => never }).connect = () => {
		throw new Error("bench: no node call may start");
	};
	let clock = T0;
	const daemon = new FleetDaemon(fleet, {
		now: () => clock,
		nodeGapMs: () => 0,
		sample: async () => ({ ok: false, at: clock, error: "bench_no_sample" }),
	});
	const d = daemon as unknown as {
		visits: Map<string, unknown>; deferred: Map<string, unknown>; calls: Set<Promise<void>>; inFlight: Set<string>;
		lanes: Map<string, { timer?: ReturnType<typeof setTimeout> }>; refreshIndex(now: number): void; renew(): void; index: { id: string; phase: string }[];
	};
	daemon.acquire();
	// Every observable task was just observed: steady state, nothing due, so no lane starts a call.
	d.refreshIndex(clock);
	for (const row of d.index)
		if (row.phase === "active") d.visits.set(row.id, { dueAt: T0 + 3_600_000, interval: 120_000, errors: new Set(), sameFailureCount: 0 });
	const settle = async () => {
		await Promise.allSettled([...d.calls]);
		await Bun.sleep(0);
		await Promise.allSettled([...d.calls]);
		if (d.inFlight.size) throw new Error("bench: a node call started");
	};
	// Production cadence on the fake clock: a 5 s cycle and a lease renewal (with its status) every 10 s.
	const step = async (i: number) => {
		if (i % 2 === 0) d.renew();
		await daemon.cycle();
		await settle();
		clock += 5_000;
	};
	const deferQueued = () => {
		for (const row of d.index) if (row.phase === "queued") d.deferred.set(row.id, { until: Number.MAX_SAFE_INTEGER, delay: 60_000 });
	};
	// Warm-up with the queue deferred, so every lane is pumped: every return decision and daemon note is
	// written here once, and the timed cycles below only read.
	deferQueued();
	for (let i = 0; i < 3; i++) await step(i);
	d.deferred.clear();
	const time = async (fn: () => unknown | Promise<unknown>) => {
		const started = performance.now();
		await fn();
		return performance.now() - started;
	};
	const cycles = () => time(async () => {
		for (let i = 0; i < CYCLES; i++) await step(i);
	});
	const before = store.schedulingCursor();
	// Unplaceable queued backlog: a queue pass (holding every node's gate for its sample) runs every cycle.
	const backlogMs = await cycles();
	// Every queued task deferred: no queue pass, so every cycle pumps every lane (the next-work scan).
	deferQueued();
	const idleMs = await cycles();
	// Audit rows the timed cycles wrote (daemon notes): 0 means a pure read-only steady state.
	const auditWrites = store.schedulingCursor().audit - before.audit;
	const indexMs = await time(() => {
		for (let i = 0; i < 5; i++) store.schedulingIndex();
	});
	// The per-cycle change-feed read with nothing changed (the steady state of every cycle).
	const cursor = store.schedulingCursor();
	const changesMs = await time(() => {
		for (let i = 0; i < 200; i++) if (store.schedulingChanges(cursor)?.length !== 0) throw new Error("bench: projection changed");
	});
	const statusMs = await time(() => {
		for (let i = 0; i < 20; i++) daemon.status();
	});
	for (const lane of d.lanes.values()) clearTimeout(lane.timer);
	console.log(JSON.stringify({
		seed: SEED, nodes: NODES, tasks: TASKS, mix, cycles: CYCLES, auditWrites,
		backlogCycleMs: backlogMs / CYCLES, idleCycleMs: idleMs / CYCLES, changesMs: changesMs / 200, indexFullMs: indexMs / 5, statusMs: statusMs / 20,
	}));
} finally {
	store.close();
	rmSync(dir, { recursive: true, force: true });
}
