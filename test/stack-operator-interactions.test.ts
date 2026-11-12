// Interactions of the stacked patches on production main 34d0622: operator commands (run, run --wait,
// watch --all-active, tasks filters; no steer verb) with main's receipt-less settlement + late-receipt
// observation, settled-session resource return / operator override, archive, and the structured node
// refusals (retained before_send refusal, preflight/clear). Real temporary SQLite, real git fixtures,
// the real src/node.ts helper behind a recording shim, the controlled stdio Coordinator/SDK stand-ins of
// main's suites, and the real CLI as a separate process. No live service.
import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NodeConfig, TaskInput, TaskRecord } from "../src/contracts";
import { Fleet } from "../src/fleet";
import { exitCodes, runTask, watchTasks } from "../src/operator-commands";
import { operatorReleaseResource, returnResources } from "../src/resource-return";
import { FleetStore } from "../src/store";
import { headroom } from "./admission-fixture";
import { repositoryFixture } from "./fixtures/coordinator";
import type { StackSdkState } from "./fixtures/stack-sdk";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
/** The real CLI in its own process: exit code, every stdout JSON line (or one pretty value), stderr. */
async function cli(db: string, ...args: string[]) {
	const child = Bun.spawn([process.execPath, cliPath, "--db", db, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	// Operator commands print one JSON value per line, other commands one pretty value; --compact prints TSV.
	let lines: any[];
	try { lines = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
	catch {
		try { lines = [JSON.parse(stdout)]; } catch { lines = []; }
	}
	return { exit, lines, last: lines.at(-1), stdout, stderr };
}
const noSample = async (): Promise<never> => { throw new Error("run must not measure an existing reserved task"); };

// ---------------------------------------------------------------------------------------------
// Structured node refusals (stack-1) through `run` (stack-2).
// ---------------------------------------------------------------------------------------------
// The production transport helper: read-only placement probe plus prepare/preflight/test/collect.
const helperTs = resolve(root, "src/placement-preflight.ts");
const REFUSAL = "node_refused:root_denied:allowlist";

async function refusalWorld(key: string, reserve = true) {
	const f = await repositoryFixture("stack-op-refusal-");
	cleanups.push(() => rm(f.dir, { recursive: true, force: true }));
	const state = join(f.dir, "coordinator.json");
	await writeFile(state, JSON.stringify({ calls: [] }));
	const sessions = join(f.dir, "sessions.ts");
	await writeFile(sessions, `console.log(JSON.stringify({ok:true,result:{version:2,source:"broker",scope:"all",selection:{scope:"all"},sessions:[],warnings:[]}}))`);
	const base: any = {
		id: "node", os: process.platform, arch: process.arch, roots: { repo: f.repo },
		workspaceRoot: f.workspaceRoot, maxConcurrency: 1, enabled: true, draining: false,
		reachable: true, sdkReady: true, modelReady: true, models: [], operations: [],
		transport: { command: process.execPath, args: [resolve(root, "test/fixtures/coordinator.ts"), state] },
	};
	const config = join(f.dir, "config.json");
	await writeFile(config, JSON.stringify(base));
	// Recording shim in front of the real helper: one line "<action> <attemptId>" per node request.
	const counter = join(f.dir, "dispatches");
	const shim = join(f.dir, "helper.ts");
	await writeFile(shim, `import {appendFileSync} from 'node:fs';
const input=await Bun.stdin.text();let action='?';let attempt='?';try{const r=JSON.parse(input);action=String(r.action);attempt=String(r.input?.attemptId??r.identity?.attemptId)}catch{}
appendFileSync(${JSON.stringify(counter)},action+' '+attempt+'\\n');
const child=Bun.spawn([process.execPath,${JSON.stringify(helperTs)},${JSON.stringify(config)}],{stdin:new Blob([input]),stdout:'inherit',stderr:'inherit'});process.exitCode=await child.exited;`);
	const node = { ...base, workspaceTransport: { command: process.execPath, args: [shim] }, sdkTransport: { command: process.execPath, args: [sessions] } };
	// The helper's NODE_CONFIG is the exact registered node (the placement probe verifies it).
	await writeFile(config, JSON.stringify(node));
	const db = join(f.dir, "fleet.sqlite");
	const store = new FleetStore(db);
	cleanups.push(() => store.close());
	store.putNode(node);
	const input: TaskInput = { schemaVersion: 1, key, caller: "stack-op", repoId: "repo", baseCommit: f.baseCommit, prompt: "refusal", required: {} };
	const file = join(f.dir, "task.json");
	await writeFile(file, JSON.stringify(input));
	const resources = headroom(["node"], 1);
	resources.samples.get("node")!.disks![0]!.path = f.workspaceRoot;
	let id: string | undefined;
	if (reserve) {
		id = store.submit(input).id;
		store.reserve(id, resources);
	}
	const dispatches = async () => (await Bun.file(counter).exists()) ? (await readFile(counter, "utf8")).trim().split("\n") : [];
	const coordinatorCalls = async () => JSON.parse(await readFile(state, "utf8")).calls.length as number;
	const taskId = () => id ?? store.tasks()[0]!.id;
	return {
		...f, db, store, input, file, resources,
		taskId,
		task: (): TaskRecord => store.task(taskId())!,
		dispatches,
		actions: async () => (await dispatches()).map((line) => line.split(" ")[0]),
		coordinatorCalls,
		events: (kind: string) => store.events(taskId()).filter((e) => e.kind === kind),
		charges: () => [...store.heldCharges().values()].flat().length,
		breakSource: () => f.git("config", "filter.fleet-refusal.clean", "cat"),
		fixSource: () => f.git("config", "--remove-section", "filter.fleet-refusal"),
	};
}
type RefusalWorld = Awaited<ReturnType<typeof refusalWorld>>;
async function caught(p: Promise<unknown>): Promise<any> {
	try { await p; } catch (error) { return error; }
	throw new Error("expected rejection");
}
/** The exit-1 contract of `run`: stderr JSON and the identical last stdout row. */
function expectErrorRow(r: Awaited<ReturnType<typeof cli>>, error: string) {
	expect(r.exit).toBe(1);
	expect(JSON.parse(r.stderr.trim())).toEqual({ ok: false, error });
	expect(r.last).toEqual({ ok: false, error, exit: 1, outcome: "error" });
}
/** The first run refuses before send: exit 1 with the error row, the attempt held with its receipt. */
async function refusedRun(w: RefusalWorld, ...extra: string[]) {
	await w.breakSource();
	const r = await cli(w.db, "run", w.file, ...extra);
	expectErrorRow(r, REFUSAL);
	expect(await w.actions()).toEqual(["prepare"]);
	expect(await w.coordinatorCalls()).toBe(0);
	const task = w.task();
	expect(task).toMatchObject({ phase: "dispatching", held: true });
	expect(task.workspace).toBeUndefined();
	const prepare = w.store.getOperation(task.id, "prepare")!;
	expect((prepare.receipt as any).nodeRefusal).toMatchObject({ ok: false, certainty: "before_send" });
	const operatorRun = w.store.getOperation(task.id, "operator-run")!;
	expect(operatorRun.receipt).toBeUndefined();
	expect((operatorRun as any).lease).toBeUndefined();
	expect(w.events("node_operation_failure").map((e) => e.data)).toMatchObject([{ code: REFUSAL, certainty: "before_send" }]);
	await w.fixSource();
	return task;
}

describe("structured node refusal of a run's prepare", () => {
	test("CLI run on a reserved task: prepare refused before send -> exit 1, error row per table row 1; attempt held, nothing else sent", async () => {
		const w = await refusalWorld("run-refused");
		await refusedRun(w);
		expect(w.events("reserved")).toHaveLength(1);
		expect(w.charges()).toBe(1);
	}, 60000);

	test("run --wait with a refused prepare: same exit 1 and error row; --wait never watches an errored run", async () => {
		const w = await refusalWorld("run-wait-refused");
		const before = await refusedRun(w, "--wait");
		expect(w.task().attemptId).toBe(before.attemptId);
	}, 60000);

	test("runTask from absent (fresh measured admission) with a refused prepare: one reservation, the FleetError surfaces, held", async () => {
		const w = await refusalWorld("run-absent-refused", false);
		await w.breakSource();
		const error = await caught(runTask(new Fleet(w.store), w.input, { sample: async () => w.resources.samples }));
		expect(error.code).toBe(REFUSAL);
		expect(w.store.tasks()).toHaveLength(1);
		expect(w.task()).toMatchObject({ phase: "dispatching", held: true });
		expect(w.events("reserved")).toHaveLength(1);
		// The read-only placement probe passes (it does not read checkout filters); prepare refuses before send.
		expect(await w.actions()).toEqual(["placement-preflight", "prepare"]);
		expect(w.store.getOperation(w.taskId(), "operator-run")!.receipt).toBeUndefined();
		// The CLI re-invocation reuses the reserved task: no new measurement or reservation (S1 outcome).
		const again = await cli(w.db, "run", w.file);
		expect(again.exit).toBe(3);
		expect(again.last).toMatchObject({ phase: "blocked_unknown", reused: true, exit: 3, outcome: "blocked_unknown" });
		expect(await w.actions()).toEqual(["placement-preflight", "prepare"]);
		expect(w.store.tasks()).toHaveLength(1);
		expect(w.events("reserved")).toHaveLength(1);
	}, 60000);

	// STACK.md S1: the reviewed retained-refusal predicate admits exactly one operation row on the attempt,
	// and a run's `operator-run` claim is a second row. A run-started refusal is therefore never re-evaluated
	// by preflight; the next start takes main's no-replay path. Pinned here as the safe observed behaviour.
	test("S1: CLI run re-invocation after a run-started refusal: no preflight, no second prepare or reservation; blocked_unknown (exit 3), archivable", async () => {
		const w = await refusalWorld("run-rerun");
		const refused = await refusedRun(w);
		expect(w.store.retainedPreparationRefusal(refused.id)).toBeUndefined();
		const again = await cli(w.db, "run", w.file);
		expect(again.exit).toBe(3);
		expect(again.stderr).toBe("");
		expect(again.lines).toHaveLength(1);
		expect(again.last).toMatchObject({ taskId: refused.id, phase: "blocked_unknown", reused: true, exit: 3, outcome: "blocked_unknown" });
		expect(w.task()).toMatchObject({ phase: "blocked_unknown", held: true, attemptId: refused.attemptId, reason: "preparation_inflight_or_unknown_no_replay" });
		expect(await w.actions()).toEqual(["prepare"]);
		expect(w.events("preparation_reevaluation")).toHaveLength(0);
		expect(w.events("preparation_refusal_cleared")).toHaveLength(0);
		expect(w.events("reserved")).toHaveLength(1);
		expect(w.charges()).toBe(1);
		// Stable: a third run (and run --wait) reports the same held outcome and sends nothing.
		const third = await cli(w.db, "run", w.file, "--wait");
		expect(third.exit).toBe(3);
		expect(third.lines).toHaveLength(1);
		expect(await w.actions()).toEqual(["prepare"]);
		// Operator release through the normal archive flow; afterwards run reports archived (4), never runs.
		const archived = await new Fleet(w.store).archive(refused.id, { noSessionConfirmation: { kind: "never_started", reason: "prepare refused before send" } });
		expect(archived).toMatchObject({ phase: "archived", held: false });
		expect(w.charges()).toBe(0);
		const after = await cli(w.db, "run", w.file);
		expect(after.exit).toBe(4);
		expect(after.last).toMatchObject({ taskId: refused.id, phase: "archived", exit: 4, outcome: "failed" });
		expect(await w.actions()).toEqual(["prepare"]);
		expect(await w.coordinatorCalls()).toBe(0);
	}, 90000);

	test("S1: a run-started refusal is not archivable while dispatching (not a retained refusal); nothing released", async () => {
		const w = await refusalWorld("run-archive-dispatching");
		const refused = await refusedRun(w);
		const error = await caught(new Fleet(w.store).archive(refused.id, { noSessionConfirmation: { kind: "never_started", reason: "x" } }));
		expect(error.code).toBe("ARCHIVE_PHASE");
		expect(w.task()).toMatchObject({ phase: "dispatching", held: true });
		expect(w.charges()).toBe(1);
	}, 60000);

	test("S1: a start-retained refusal followed by CLI run: run's claim ends retention; no preflight, no replay, no second reservation (exit 3)", async () => {
		const w = await refusalWorld("start-then-run");
		await w.breakSource();
		expect((await caught(new Fleet(w.store).start(w.taskId()))).code).toBe(REFUSAL);
		await w.fixSource();
		expect(w.store.retainedPreparationRefusal(w.taskId())).toBeDefined();
		const r = await cli(w.db, "run", w.file);
		expect(r.exit).toBe(3);
		expect(r.last).toMatchObject({ phase: "blocked_unknown", exit: 3, outcome: "blocked_unknown", reused: true });
		expect(await w.actions()).toEqual(["prepare"]);
		expect(w.events("preparation_refusal_cleared")).toHaveLength(0);
		expect(w.events("reserved")).toHaveLength(1);
		expect(w.charges()).toBe(1);
	}, 60000);

	test("preflight/clear path (stack-1) stays intact without run: start re-evaluates once, clears, then CLI run reports the acknowledged start (exit 0) with no second reservation", async () => {
		const w = await refusalWorld("start-clear-then-run");
		await w.breakSource();
		expect((await caught(new Fleet(w.store).start(w.taskId()))).code).toBe(REFUSAL);
		const refusedAttempt = w.task().attemptId;
		// Still refused: preflight only, retained, nothing claimed.
		expect((await caught(new Fleet(w.store).start(w.taskId()))).code).toBe(REFUSAL);
		expect(w.task().reason).toBe("preparation_refusal_retained:still_refused");
		await w.fixSource();
		const started = await new Fleet(w.store).start(w.taskId());
		expect(started).toMatchObject({ phase: "active", held: true, sessionId: "controlled-session", turnId: "controlled-turn" });
		expect(started.attemptId).not.toBe(refusedAttempt);
		expect(await w.actions()).toEqual(["prepare", "preflight", "preflight", "prepare"]);
		expect(w.events("preparation_refusal_cleared")).toHaveLength(1);
		const r = await cli(w.db, "run", w.file);
		expect(r.exit).toBe(0);
		expect(r.last).toMatchObject({ taskId: started.id, phase: "active", sessionId: "controlled-session", reused: true, exit: 0, outcome: "ok" });
		expect(await w.actions()).toEqual(["prepare", "preflight", "preflight", "prepare"]);
		expect(w.events("reserved")).toHaveLength(1);
		expect(w.charges()).toBe(1);
	}, 90000);

	test("retained refusal released by archive (stack-1 route): run reports archived (4) and sends no preflight; watch --all-active ignores it", async () => {
		const w = await refusalWorld("archived-refusal");
		await w.breakSource();
		expect((await caught(new Fleet(w.store).start(w.taskId()))).code).toBe(REFUSAL);
		const archived = await new Fleet(w.store).archive(w.taskId(), { noSessionConfirmation: { kind: "never_started", reason: "refused before send" } });
		expect(archived).toMatchObject({ phase: "archived", held: false });
		await w.fixSource();
		const r = await cli(w.db, "run", w.file);
		expect(r.exit).toBe(4);
		expect(r.last).toMatchObject({ phase: "archived", exit: 4, outcome: "failed", reused: true, operationId: null });
		const watch = await cli(w.db, "watch", "--all-active", "--interval", "10", "--max-polls", "2");
		expect(watch.exit).toBe(0);
		expect(watch.lines).toEqual([{ observation: "summary", exit: 0, outcome: "ok", tasks: {} }]);
		expect(await w.actions()).toEqual(["prepare"]);
		expect(w.store.getOperation(w.taskId(), "operator-run")).toBeUndefined();
	}, 60000);

	test("resource return of a retained refusal (never had a session): return and return-override refuse, nothing sent; archive releases once; return after archive still refuses", async () => {
		const w = await refusalWorld("return-refusal");
		await w.breakSource();
		expect((await caught(new Fleet(w.store).start(w.taskId()))).code).toBe(REFUSAL);
		const refused = [{ taskId: w.taskId(), state: "refused", reason: "settlement_custody_or_ownership_missing" }];
		expect(await returnResources(w.store, [w.taskId()], { paceMs: 0 })).toEqual(refused);
		expect((await caught(operatorReleaseResource(w.store, w.taskId(), { operator: "op", reason: "r" }))).code).toBe("RETURN_NOT_SETTLED");
		expect(w.charges()).toBe(1);
		expect(w.events("released")).toHaveLength(0);
		await new Fleet(w.store).archive(w.taskId(), { noSessionConfirmation: { kind: "never_started", reason: "refused before send" } });
		expect(w.charges()).toBe(0);
		expect(w.events("released")).toHaveLength(1);
		expect(await returnResources(w.store, [w.taskId()], { paceMs: 0 })).toEqual(refused);
		const r = await cli(w.db, "return", w.taskId());
		expect(r.exit).toBe(1);
		expect(r.last).toEqual(refused);
		expect(w.store.resourceReturnStatus(w.taskId())).toBeUndefined();
		expect(w.events("released")).toHaveLength(1);
		expect(await w.actions()).toEqual(["prepare"]);
		expect(await w.coordinatorCalls()).toBe(0);
	}, 60000);
	test("watch of a held refused attempt: not acknowledged, so never inspected remotely; the poll limit reports unavailable (5), nothing marked", async () => {
		const w = await refusalWorld("watch-refused");
		const refused = await refusedRun(w);
		const output: any[] = [];
		const exit = await watchTasks(new Fleet(w.store), { ids: [refused.id], interval: 10, maxPolls: 2, emit: (v) => output.push(v), sleep: async () => {} });
		expect(exit).toBe(5);
		expect(output.at(-1)).toEqual({ observation: "summary", exit: 5, outcome: "unavailable", tasks: { [refused.id]: 5 } });
		expect(w.task()).toMatchObject({ phase: "dispatching", held: true });
		expect(await w.actions()).toEqual(["prepare"]);
		expect(await w.coordinatorCalls()).toBe(0);
	}, 60000);
});

// ---------------------------------------------------------------------------------------------
// Receipt-less settlement, late receipts, resource return / override, archive (main) x operator commands.
// World fixture as in main's test/stack-interactions.test.ts.
// ---------------------------------------------------------------------------------------------
const coordinatorPath = fileURLToPath(new URL("./fixtures/stack-coordinator.ts", import.meta.url));
const sdkPath = fileURLToPath(new URL("./fixtures/stack-sdk.ts", import.meta.url));
const SESSION = "controlled-session";
const TURN = "controlled-turn";
const INTERVAL = 60_000;
const T0 = Date.parse("2026-11-12T10:00:00.000Z");
const INCARNATION = "b".repeat(64);
const OK_ARGV = [process.execPath, "--eval", "process.exit(0)"];
type Shape = { turn: Record<string, any>; execution: Record<string, any> };
function publicTurn(status: "failed" | "completed", session: Record<string, any>, advisory: Record<string, any> = {}) {
	return {
		ok: true,
		turn: {
			session_id: SESSION, turn_id: TURN,
			prompt: { text: "CONTROLLED prompt", source: "mcp", created_at: "2026-11-12T09:00:00.000Z" },
			status, completed_at: "2026-11-12T09:41:07.512Z",
			...(status === "failed"
				? { error: { code: "unavailable", message: "Coordinator service is unavailable" } }
				: { final_response: { source: "agent_end" } }),
			delivery: { runtime_command_id: "runtime-command-1", runtime_turn_id: "runtime-turn-1", prompt_acknowledged: true, queued: false },
		},
		advisory_status: { authority: "sdk", is_streaming: false, ...advisory },
		session_state: { session_id: SESSION, current_turn_id: null, activity: { phase: "finished" }, active_tool_count: 0, ...session },
	};
}
const failedMissing: Shape = {
	turn: publicTurn("failed", { state: "errored", ended_at: "2026-11-12T09:41:07.600Z", ready_for_input: false }),
	execution: {
		status: "failed", receiptState: "missing", terminalAt: 1_763_000_467_512,
		outcome: { kind: "failed", code: "prompt_failed", provenance: "agent_failed", phase: "post_start", category: "agent_runtime", message: "model stream stalled" },
	},
};
const olderCompleted: Shape = { turn: publicTurn("completed", { state: "completed", ready_for_input: true }, { live: true }), execution: { status: "in_flight", receiptState: "absent" } };
const OK_RECEIPT = { status: "terminal_ok", receiptState: "present", terminalAt: 1_763_000_999_000, outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" } };
const lateOk = (base: Shape): Shape => {
	const s = structuredClone(base);
	s.turn.turn.status = "completed";
	delete s.turn.turn.error;
	s.turn.turn.final_response = { source: "agent_end" };
	s.turn.advisory_status.live = true;
	s.turn.session_state.state = "completed";
	s.execution = structuredClone(OK_RECEIPT);
	return s;
};
const KINDS = [["failed_without_receipt", failedMissing], ["ended_without_receipt", olderCompleted]] as const;

async function world(shape: Shape, defer: boolean) {
	const repo = await repositoryFixture("stack-op-world-");
	cleanups.push(() => rm(repo.dir, { recursive: true, force: true }));
	const coordinatorState = join(repo.dir, "coordinator.json");
	const sdkState = join(repo.dir, "sdk.json");
	const sdkLog = join(repo.dir, "sdk.log");
	const dbPath = join(repo.dir, "fleet.sqlite");
	await writeFile(coordinatorState, JSON.stringify({ calls: [], readTurn: shape.turn }));
	await writeFile(sdkLog, "");
	const initial: StackSdkState = {
		dbPath, indexSeq: 1, execution: shape.execution,
		session: { present: true, live: true, terminal: false, activity: "idle", endpointGeneration: 1, endpointIncarnation: INCARNATION },
	};
	await writeFile(sdkState, JSON.stringify(initial));
	const node: NodeConfig = {
		id: "alpha", os: process.platform, arch: process.arch, roots: { repo: repo.repo },
		workspaceRoot: repo.workspaceRoot, enabled: true, draining: false, reachable: true,
		sdkReady: true, modelReady: true, models: [], operations: [],
		transport: { command: process.execPath, args: [coordinatorPath, coordinatorState] },
		sdkTransport: { command: process.execPath, args: [sdkPath, sdkState, sdkLog, coordinatorState] },
	};
	const store = new FleetStore(dbPath, 2, { deferTerminalRelease: defer });
	cleanups.push(() => store.close());
	store.putNode(node);
	let now = T0;
	const fleet = new Fleet(store, { localNodeId: node.id, clock: () => now } as any);
	const input: TaskInput = { schemaVersion: 1, key: "stack-operator", caller: "controlled-operator", repoId: "repo", baseCommit: repo.baseCommit, prompt: "CONTROLLED prompt", required: {} };
	const file = join(repo.dir, "task.json");
	await writeFile(file, JSON.stringify(input));
	const started = await fleet.start(fleet.submit(input).id);
	expect(started).toMatchObject({ phase: "active", held: true, sessionId: SESSION, turnId: TURN });
	const id = started.id;
	const sdk = async (): Promise<StackSdkState> => JSON.parse(await readFile(sdkState, "utf8"));
	const sdkCalls = async () => (await readFile(sdkLog, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const coordinator = async () => JSON.parse(await readFile(coordinatorState, "utf8"));
	const events = (kind: string) => store.events(id).filter((e) => e.kind === kind);
	return {
		store, fleet, node, dbPath, repo, id, input, file,
		setNow(ms: number) { now = T0 + ms; },
		async poll(ms: number, tolerateReadFailure = false) { now = T0 + ms; return fleet.inspect(id, { tolerateReadFailure }); },
		/** Transport-level read failure: the stand-in cannot load its state and dies on the next tools/call. */
		breakCoordinator: () => rename(coordinatorState, coordinatorState + ".away"),
		fixCoordinator: () => rename(coordinatorState + ".away", coordinatorState),
		async setSdk(patch: (s: StackSdkState) => void) { const s = await sdk(); patch(s); await writeFile(sdkState, JSON.stringify(s)); },
		async setTurn(turn: Record<string, any> | undefined, gone = false) { await writeFile(coordinatorState, JSON.stringify({ ...(await coordinator()), readTurn: turn, readTurnGone: gone })); },
		sdkCalls,
		closes: async () => (await sdkCalls()).filter((c) => c.op === "close"),
		lists: async () => (await sdkCalls()).filter((c) => c.op === "list"),
		/** Every coordinator call (start/send/read) by name. */
		calls: async () => (await coordinator()).calls.map((c: any) => c.name as string),
		reads: async () => (await coordinator()).calls.filter((c: any) => c.name === "gjc_coordinator_read_turn").length,
		events,
		released: () => events("released").length,
		charges: () => [...store.heldCharges().values()].flat().length,
		auditCount: () => store.events(id).length,
		task: (): TaskRecord => store.task(id)!,
		ret: () => returnResources(store, [id], { paceMs: 0 }),
	};
}
type World = Awaited<ReturnType<typeof world>>;
async function settleByA(w: World, kind: string, defer: boolean) {
	expect((await w.poll(0)).task.result?.executionTerminal).not.toBe(true);
	const settled = (await w.poll(INTERVAL)).task;
	expect(settled).toMatchObject({ phase: "failed", held: defer, result: { executionTerminal: true, verified: false, settlement: { kind } } });
	return settled;
}
/** run of an existing settled/archived task: reported from durable state only; nothing measured, claimed, sent or read. */
async function expectReportedOnly(w: World, code: number, phase: string) {
	const calls = await w.calls();
	const sdk = (await w.sdkCalls()).length;
	const released = w.released();
	const charges = w.charges();
	const result = await runTask(w.fleet, w.input, { sample: noSample });
	expect(result).toMatchObject({ code, reused: true, task: { id: w.id, phase } });
	expect(w.store.getOperation(w.id, "operator-run")).toBeUndefined();
	const r = await cli(w.dbPath, "run", w.file);
	expect(r.exit).toBe(code);
	expect(r.stderr).toBe("");
	expect(r.lines).toHaveLength(1);
	expect(r.last).toMatchObject({ taskId: w.id, phase, reused: true, exit: code, operationId: null, sessionId: SESSION });
	const wait = await cli(w.dbPath, "run", w.file, "--wait");
	expect(wait.exit).toBe(code);
	// --wait watches only an ok run: the run row, the task line, then the summary.
	expect(wait.lines).toHaveLength(code === 0 ? 3 : 1);
	if (code === 0) expect(wait.last).toEqual({ observation: "summary", exit: 0, outcome: "ok", tasks: { [w.id]: 0 } });
	expect(await w.calls()).toEqual(calls);
	expect((await w.sdkCalls()).length).toBe(sdk);
	expect(w.released()).toBe(released);
	expect(w.charges()).toBe(charges);
	expect(w.store.getOperation(w.id, "operator-run")).toBeUndefined();
}
async function expectWatchIgnores(w: World) {
	const reads = await w.reads();
	const watch = await cli(w.dbPath, "watch", "--all-active", "--interval", "10", "--max-polls", "2");
	expect(watch.exit).toBe(0);
	expect(watch.lines).toEqual([{ observation: "summary", exit: 0, outcome: "ok", tasks: {} }]);
	expect(await w.reads()).toBe(reads);
}

describe("receipt-less settled tasks under run / watch", () => {
	for (const [kind, shape] of KINDS)
		test(`${kind}: run and run --wait report failed (4) without measuring, claiming, sending or reading; watch --all-active ignores it; watch by id reports 4 without a read`, async () => {
			const w = await world(shape, false);
			await settleByA(w, kind, false);
			expect(w.released()).toBe(1);
			await expectReportedOnly(w, 4, "failed");
			await expectWatchIgnores(w);
			const reads = await w.reads();
			const output: any[] = [];
			expect(await watchTasks(w.fleet, { ids: [w.id], interval: 10, maxPolls: 3, emit: (v) => output.push(v), sleep: async () => {} })).toBe(4);
			expect(output.at(-1)).toEqual({ observation: "summary", exit: 4, outcome: "failed", tasks: { [w.id]: 4 } });
			expect(await w.reads()).toBe(reads);
			const filtered = await cli(w.dbPath, "tasks", "--phase", "failed", "--compact");
			expect(filtered.exit).toBe(0);
			expect(filtered.stdout.trim().split("\t").slice(0, 3)).toEqual([w.id.slice(0, 12), "failed", "alpha"]);
		}, 60000);

	for (const [kind, shape] of KINDS)
		test(`${kind}: watch by id is the observer that settles it (two identical reads 60 s apart, tolerant mode, same rules): exit 4, one release, no unknown`, async () => {
			const w = await world(shape, false);
			const output: any[] = [];
			let tick = 0;
			const exit = await watchTasks(w.fleet, { ids: [w.id], interval: 10, maxPolls: 5, emit: (v) => output.push(v), sleep: async () => { w.setNow(++tick * INTERVAL); } });
			expect(exit).toBe(4);
			expect(w.task()).toMatchObject({ phase: "failed", held: false, result: { executionTerminal: true, verified: false, settlement: { kind } } });
			// The first read records main's non-terminal receipt-less candidate (completed_unverified, still watched).
			expect(output.filter((v) => v.taskId === w.id && v.phase).map((v) => [v.phase, v.executionTerminal])).toEqual([["completed_unverified", false], ["failed", true]]);
			expect(output.at(-1)).toEqual({ observation: "summary", exit: 4, outcome: "failed", tasks: { [w.id]: 4 } });
			expect(w.released()).toBe(1);
			expect(w.events("unknown")).toHaveLength(0);
			expect(w.events("abandoned_poll")).toHaveLength(0);
			// Only read-only calls after the original start: no second session or prompt.
			expect((await w.calls()).filter((n) => !["gjc_coordinator_read_turn", "gjc_coordinator_list_questions"].includes(n))).toEqual(["gjc_coordinator_start_session", "gjc_coordinator_send_prompt"]);
		}, 60000);

	test("a failed read between the two receipt-less observations: watch reports it unavailable (never unknown, nothing released), then the next good read settles (4)", async () => {
		const w = await world(failedMissing, false);
		const output: any[] = [];
		let tick = 0;
		const exit = await watchTasks(w.fleet, { ids: [w.id], interval: 10, maxPolls: 6, emit: (v) => output.push(v), sleep: async () => {
			tick++;
			if (tick === 1) { w.setNow(INTERVAL / 2); await w.breakCoordinator(); }
			if (tick === 2) { w.setNow(INTERVAL); await w.fixCoordinator(); }
			if (tick > 2) w.setNow(tick * INTERVAL);
		} });
		expect(output.filter((v) => v.observation === "unavailable")).toEqual([{ taskId: w.id, observation: "unavailable", consecutiveFailures: 1 }]);
		expect(w.events("abandoned_poll")).toHaveLength(1);
		expect(w.events("unknown")).toHaveLength(0);
		expect(exit).toBe(4);
		expect(w.task()).toMatchObject({ phase: "failed", held: false, result: { settlement: { kind: "failed_without_receipt" } } });
		expect(w.released()).toBe(1);
	}, 60000);

	test("two failed reads in a row after the receipt-less candidate: watch exits 5 (unavailable), the candidate stays held and unsettled, nothing marked or released", async () => {
		const w = await world(failedMissing, false);
		await w.poll(0);
		await w.breakCoordinator();
		const output: any[] = [];
		let tick = 0;
		const exit = await watchTasks(w.fleet, { ids: [w.id], interval: 10, maxPolls: 6, emit: (v) => output.push(v), sleep: async () => { w.setNow(++tick * INTERVAL); } });
		await w.fixCoordinator();
		expect(exit).toBe(5);
		expect(output.at(-1)).toEqual({ observation: "summary", exit: 5, outcome: "unavailable", tasks: { [w.id]: 5 } });
		expect(w.task()).toMatchObject({ phase: "completed_unverified", held: true });
		expect(w.task().result?.executionTerminal).not.toBe(true);
		expect(w.events("abandoned_poll")).toHaveLength(2);
		expect(w.events("unknown")).toHaveLength(0);
		expect(w.released()).toBe(0);
	}, 60000);

	test("tolerant inspection vs late-receipt observation: inside the window both modes take the same read-only late path; a failed read is never OBSERVATION_UNAVAILABLE and changes nothing", async () => {
		const w = await world(failedMissing, false);
		const settled = await settleByA(w, "failed_without_receipt", false);
		// Coordinator forgot the session and the runtime query fails: the tolerant read does not throw.
		await w.setTurn(undefined, true);
		await w.setSdk((s) => { s.executionFails = true; });
		const audit = w.auditCount();
		const tolerant = await w.poll(2 * INTERVAL, true);
		expect((tolerant.lateReceipt as any)?.found).not.toBe(true);
		expect(w.task()).toEqual(settled);
		expect(w.auditCount()).toBe(audit);
		expect(w.events("abandoned_poll")).toHaveLength(0);
		const strict = await w.poll(2 * INTERVAL, false);
		expect(strict.lateReceipt).toEqual(tolerant.lateReceipt);
		expect(w.task()).toEqual(settled);
		// A genuine late receipt: the tolerant read records it exactly like a strict poll; finality kept.
		const late = lateOk(failedMissing);
		await w.setTurn(late.turn);
		await w.setSdk((s) => { s.execution = late.execution; s.executionFails = false; });
		expect((await w.poll(3 * INTERVAL, true)).lateReceipt).toEqual({ checked: true, found: true });
		expect(w.task()).toMatchObject({ phase: "failed", held: false, result: { lateReceipt: { status: "terminal_ok", settlementKind: "failed_without_receipt" } } });
		expect(w.events("late_receipt_contradiction")).toHaveLength(1);
		// Recorded contradiction never changes the operator outcome: still failed (4), nothing sent or released.
		await expectReportedOnly(w, 4, "failed");
		// A second tolerant read is idempotent.
		await w.poll(4 * INTERVAL, true);
		expect(w.events("late_receipt_contradiction")).toHaveLength(1);
		// Past the window: no read in either mode.
		const reads = await w.reads();
		const settledAt = Date.parse(settled.result!.settlement!.settledAt);
		await w.poll(settledAt - T0 + 24 * 3600_000 + 1, true);
		expect(await w.reads()).toBe(reads);
	}, 60000);

	test("accepted late receipt: completed_unverified is reported like any completed_unverified task (row 0, --wait settles 0), nothing re-sent; still 0 after the normal verifier", async () => {
		const w = await world(failedMissing, false);
		await settleByA(w, "failed_without_receipt", false);
		const late = lateOk(failedMissing);
		await w.setTurn(late.turn);
		await w.setSdk((s) => { s.execution = late.execution; });
		expect((await w.poll(2 * INTERVAL, true)).lateReceipt).toEqual({ checked: true, found: true });
		const accepted = await w.fleet.acceptLateReceipt(w.id, { reason: "operator checked" });
		expect(accepted).toMatchObject({ phase: "completed_unverified", held: false, result: { executionTerminal: true } });
		const code = (await runTask(w.fleet, w.input, { sample: noSample })).code;
		// Acceptance yields completed_unverified with status completed_unverified (terminal, acknowledged turn):
		// table row 0, exactly as an ordinary completed_unverified task; never artifact verification.
		expect(accepted.result?.status).toBe("completed_unverified");
		expect(code).toBe(0);
		await expectReportedOnly(w, code, "completed_unverified");
		expect((await w.fleet.result(w.id, OK_ARGV)).status).toBe("verified");
		expect(w.task()).toMatchObject({ phase: "succeeded", held: false });
		await expectReportedOnly(w, 0, "succeeded");
		expect(w.released()).toBe(1);
	}, 60000);
});

describe("resource return / operator override (possibly-running) under run / watch / tasks", () => {
	test("override-released task: run 4 and no re-reservation; tasks (also filtered) and show carry the possibly-running resourceReturn; compact line has no indicator", async () => {
		const w = await world(failedMissing, true);
		await settleByA(w, "failed_without_receipt", true);
		expect(w.charges()).toBe(1);
		await w.setSdk((s) => { s.listFails = true; });
		const released = await operatorReleaseResource(w.store, w.id, { operator: "op", reason: "node unreachable" });
		expect(released).toMatchObject({ state: "released_by_operator_unconfirmed", observedGone: false });
		expect(w.released()).toBe(1);
		expect(w.charges()).toBe(0);
		await expectReportedOnly(w, 4, "failed");
		await expectWatchIgnores(w);
		const indicator = { state: "released_by_operator_unconfirmed", operator: "op", observedGone: false };
		const all = await cli(w.dbPath, "tasks");
		expect(all.exit).toBe(0);
		expect(all.last.find((t: any) => t.id === w.id).resourceReturn).toMatchObject(indicator);
		// Resolved overlap (STACK.md C3): the reviewed filters keep main's per-task view.
		for (const args of [["--phase", "failed"], ["--node", "alpha"], ["--key-prefix", "stack-"], ["--phase", "failed,archived", "--node", "alpha"]]) {
			const filtered = await cli(w.dbPath, "tasks", ...args);
			expect(filtered.exit).toBe(0);
			expect(filtered.last).toHaveLength(1);
			expect(filtered.last[0]).toMatchObject({ id: w.id, phase: "failed", resourceReturn: indicator });
		}
		const show = await cli(w.dbPath, "show", w.id);
		expect(show.last.resourceReturn).toMatchObject(indicator);
		const ro = await cli(w.dbPath, "--read-only", "tasks", "--phase", "failed");
		expect(ro.last[0].resourceReturn).toMatchObject(indicator);
		// Compact is the reviewed 6-field line (no resourceReturn column): see STACK.md S2.
		const compact = await cli(w.dbPath, "tasks", "--phase", "failed", "--compact");
		expect(compact.stdout.trim().split("\t")).toHaveLength(6);
		// The node ends the session: confirmation recorded without a second release; run still 4.
		await w.setSdk((s) => { s.listFails = false; s.session.present = false; s.indexSeq += 3; });
		expect(await w.ret()).toEqual([{ taskId: w.id, state: "returned", reason: "observed_gone_after_operator_release" }]);
		const after = await cli(w.dbPath, "tasks", "--phase", "failed");
		expect(after.last[0].resourceReturn).toMatchObject({ state: "returned", afterOperatorRelease: true });
		await expectReportedOnly(w, 4, "failed");
		expect(w.released()).toBe(1);
		expect(await w.closes()).toHaveLength(0);
	}, 60000);

	for (const [kind, shape] of KINDS)
		test(`${kind}: returned task: run 4 with no list/close; tasks --phase failed carries resourceReturn returned`, async () => {
			const w = await world(shape, false);
			await settleByA(w, kind, false);
			await w.fleet.result(w.id);
			expect(await w.ret()).toEqual([{ taskId: w.id, state: "returned" }]);
			const closes = (await w.closes()).length;
			await expectReportedOnly(w, 4, "failed");
			expect(await w.closes()).toHaveLength(closes);
			const filtered = await cli(w.dbPath, "tasks", "--phase", "failed");
			expect(filtered.last[0]).toMatchObject({ id: w.id, resourceReturn: { state: "returned" } });
		}, 60000);
});

describe("archived tasks under run / watch / steer", () => {
	test("archived A-settled, returned task: run/run --wait 4 (archived), never claimed or read; watch by id 4 without a read; --all-active ignores it; tasks --phase archived lists it", async () => {
		const w = await world(olderCompleted, false);
		await settleByA(w, "ended_without_receipt", false);
		await w.fleet.result(w.id);
		expect((await w.ret())[0]!.state).toBe("returned");
		expect(await w.fleet.archive(w.id)).toMatchObject({ phase: "archived", held: false });
		await expectReportedOnly(w, 4, "archived");
		await expectWatchIgnores(w);
		const reads = await w.reads();
		const output: any[] = [];
		expect(await watchTasks(w.fleet, { ids: [w.id], interval: 10, maxPolls: 2, emit: (v) => output.push(v), sleep: async () => {} })).toBe(4);
		expect(await w.reads()).toBe(reads);
		expect(w.events("abandoned_poll")).toHaveLength(0);
		const listed = await cli(w.dbPath, "tasks", "--phase", "archived");
		expect(listed.last).toHaveLength(1);
		expect(listed.last[0]).toMatchObject({ id: w.id, phase: "archived", resourceReturn: { state: "returned" } });
		expect(w.released()).toBe(1);
	}, 60000);

	test("steer is not a command (not delivered by the reviewed patch): exit 1, nothing sent to any task", async () => {
		const w = await world(failedMissing, false);
		await settleByA(w, "failed_without_receipt", false);
		const calls = await w.calls();
		const r = await cli(w.dbPath, "steer", w.id, "text");
		expect(r.exit).toBe(1);
		expect(JSON.parse(r.stderr.trim())).toEqual({ ok: false, error: "unknown_command_use_help" });
		expect(await w.calls()).toEqual(calls);
	}, 60000);
});

describe("exit-code table rows are the reviewed rows", () => {
	test("codes, outcomes and aggregation ranks are exactly the reviewed table (0..9)", () => {
		expect(exitCodes.map((r) => [r.code, r.outcome, r.rank])).toEqual([
			[0, "ok", 9], [1, "error", null], [2, "queued", 8], [3, "blocked_unknown", 1], [4, "failed", 3],
			[5, "unavailable", 5], [6, "approval_required", 4], [7, "in_progress", 7], [8, "cancel_unknown", 2], [9, "not_started", 6],
		]);
	});
});
