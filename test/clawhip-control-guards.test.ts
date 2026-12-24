import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ClawhipControl, controlBinding, validateControlCommand, type ControlCommand, type ControlExecutor } from "../src/clawhip-control";
import type { TaskRecord } from "../src/contracts";
import { observationDigest } from "../src/core";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";
import type { ResultManifest } from "../src/workspace";
import { headroom } from "./admission-fixture";

// Refusal paths of the control adapter: every case asserts that the executor is not reached (or that the
// command cannot end as `done`). Real on-disk SQLite; the executor is injected, not live GJC.
const THREAD = "4242";
const roots: string[] = [];
const handles: { close(): void }[] = [];
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-clawhip-guards-")));
	roots.push(root);
	const fleetDb = join(root, "fleet.sqlite");
	const dbPath = join(root, "control.sqlite");
	const store = new FleetStore(fleetDb); handles.push(store);
	store.putNode({ id: "node", os: process.platform, arch: process.arch, roots: { repo: root }, workspaceRoot: join(root, "workspaces"), enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["controlled"], transport: { command: "must-not-execute", args: [] }, operations: ["read", "write"] });
	const task = new Fleet(store).submit({ schemaVersion: 1, key: "guarded-task", caller: "clawhip-test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "Injected execution only", required: { model: "controlled", operations: ["write"] } }, headroom(["node"], 2));
	const policy = { thread: THREAD, fleetDb };
	const control = new ClawhipControl(dbPath, policy, true); handles.push(control);
	const start: ControlCommand = { schema: 1, thread: THREAD, key: "start-1", action: "start", binding: controlBinding(task), testArgv: null };
	const calls = { start: 0, inspect: 0, result: 0 };
	function observe(status: "active" | "completed_unverified", terminal: boolean) {
		const body = { sessionId: "original-session", turnId: "original-turn", status, terminal, evidence: { injected: status } };
		return store.observe(task.id, { ...body, eventId: "injected-" + status, digest: observationDigest(body) });
	}
	const executor: ControlExecutor = {
		async start(id) {
			calls.start++;
			store.recordSession(id, "original-session", true);
			store.recordTurn(id, "original-turn");
			return observe("active", false);
		},
		async inspect(id) { calls.inspect++; return { task: store.task(id)! }; },
		async result() { calls.result++; return { injected: true } as unknown as ResultManifest; }, // opaque stand-in: the adapter only serializes it
	};
	const enqueue = (command: ControlCommand = start) => {
		const staged = control.stage(command, store);
		control.ingest({ command_ref: staged.command_ref });
		return staged;
	};
	const collect = (key = "collect-1"): ControlCommand => ({ schema: 1, thread: THREAD, key, action: "collect", binding: control.binding(task.id, store), testArgv: [process.execPath, "verify.ts"] });
	const sql = (query: string, ...args: string[]) => {
		const db = new Database(dbPath);
		try { return db.query(query).all(...args); } finally { db.close(); }
	};
	const run = (key: string, using = executor, timeoutMs = 2000) => control.run(key, store, using, timeoutMs);
	/** Start through the adapter, then record terminal evidence: the only state from which collect is allowed. */
	async function settled() {
		enqueue();
		expect((await run("start-1")).state).toBe("done");
		observe("completed_unverified", true);
	}
	return { root, fleetDb, dbPath, policy, store, task, control, start, calls, executor, enqueue, collect, sql, run, settled };
}

describe("a pending start is dispatched only while the task is still untouched", () => {
	test("task moved to blocked_unknown after ingest: run refuses, nothing is dispatched", async () => {
		const f = fixture(); f.enqueue();
		// No session or turn id changes, so the binding still matches: only the start precondition stands.
		f.store.markUnknown(f.task.id, "ambiguity recorded by another path");
		await expect(f.run("start-1")).rejects.toThrow("Start no longer safe");
		expect(f.calls.start).toBe(0);
		expect(f.control.snapshot("start-1")?.state).toBe("pending");
	});

	test("task got a session from another path after ingest: run refuses as stale", async () => {
		const f = fixture(); f.enqueue();
		f.store.recordSession(f.task.id, "someone-elses-session", true);
		await expect(f.run("start-1")).rejects.toThrow("Stale command binding");
		expect(f.calls.start).toBe(0);
		expect(f.control.snapshot("start-1")?.state).toBe("pending");
	});

	test("start cannot be staged for a task that is already blocked_unknown", () => {
		const f = fixture();
		f.store.markUnknown(f.task.id, "ambiguity before staging");
		expect(() => f.control.stage({ ...f.start, binding: controlBinding(f.store.task(f.task.id)!) }, f.store)).toThrow("untouched admitted task");
		expect(f.sql("SELECT key FROM commands")).toEqual([]);
		expect(f.sql("SELECT task_id FROM owners")).toEqual([]);
	});
});

describe("collect is fenced by earlier commands of the same task", () => {
	test("a collect staged beforehand never reaches the executor after another collect ended unknown", async () => {
		const f = fixture(); await f.settled();
		f.enqueue(f.collect("collect-1")); f.enqueue(f.collect("collect-2"));
		const lost: ControlExecutor = { ...f.executor, async result() { f.calls.result++; throw new Error("reply lost"); } };
		expect((await f.run("collect-1", lost)).state).toBe("unknown");
		await expect(f.run("collect-2")).rejects.toThrow("observation only");
		expect(f.calls.result).toBe(1);
		expect(f.control.snapshot("collect-2")?.state).toBe("pending");
	});

	test("an interrupted start (still claimed) blocks collect even once the task has settled", async () => {
		const f = fixture(); await f.settled();
		f.sql("UPDATE commands SET state='claimed' WHERE key='start-1'");
		expect(() => f.control.stage(f.collect(), f.store)).toThrow("Unknown start held");
		expect(f.calls.result).toBe(0);
	});

	test("rerunning a claimed collect with no durable proof neither calls the executor nor invents a receipt", async () => {
		const f = fixture(); await f.settled();
		f.enqueue(f.collect());
		f.sql("UPDATE commands SET state='claimed' WHERE key='collect-1'");
		const again = await f.run("collect-1");
		expect(again).toMatchObject({ state: "claimed", status: "unknown_no_replay", receipt: null });
		expect(f.calls.result).toBe(0);
	});

	test("a pending command rewritten after ingest is refused at claim, not executed", async () => {
		const f = fixture(); await f.settled();
		const collect = f.collect(); f.enqueue(collect);
		f.sql("UPDATE commands SET command=? WHERE key='collect-1'", JSON.stringify({ ...collect, testArgv: ["other-verifier"] }));
		await expect(f.run("collect-1")).rejects.toThrow("digest mismatch");
		expect(f.calls.result).toBe(0);
	});

	test("a provisional completion is not collectable even where held no longer proves anything", async () => {
		const f = fixture(); f.enqueue(); await f.run("start-1");
		const body = { sessionId: "original-session", turnId: "original-turn", status: "completed_unverified" as const, terminal: false, evidence: { injected: "provisional" } };
		f.store.observe(f.task.id, { ...body, eventId: "injected-provisional", digest: observationDigest(body) });
		// Deferred resource return keeps settled attempts held, so executionTerminal is the only proof left.
		const deferred = { task: (id: string) => f.store.task(id), deferTerminalRelease: true };
		expect(() => f.control.stage(f.collect(), deferred)).toThrow("Unsettled execution");
		expect(f.calls.result).toBe(0);
	});

	test("a rewritten unresolved collect is refused instead of being reconciled", async () => {
		const f = fixture(); await f.settled();
		const collect = f.collect(); f.enqueue(collect);
		f.sql("UPDATE commands SET state='unknown', command=? WHERE key='collect-1'", JSON.stringify({ ...collect, testArgv: ["other-verifier"] }));
		await expect(f.run("collect-1")).rejects.toThrow("digest mismatch");
		expect(f.calls.result).toBe(0);
	});
});

describe("an executor reply becomes done only when it proves the outcome", () => {
	const cases: [string, (f: ReturnType<typeof fixture>) => ControlExecutor["start"]][] = [
		["no session or turn id was recorded", (f) => async (id) => f.store.task(id)!],
		["the reply is undefined", (f) => async (id) => { await f.executor.start(id); return undefined as unknown as TaskRecord; }],
		["the reply is larger than 1 MiB", (f) => async (id) => { await f.executor.start(id); return { ...f.store.task(id)!, big: "x".repeat(1024 * 1024) }; }],
		["the task ended cancel_unknown", (f) => async (id) => {
			await f.executor.start(id);
			const db = new Database(f.fleetDb);
			db.query("UPDATE tasks SET data=json_set(data,'$.phase','cancel_unknown') WHERE id=?").run(id);
			db.close();
			return f.store.task(id)!;
		}],
	];
	test.each(cases)("start stays unknown with no receipt when %s", async (_name, reply) => {
		const f = fixture(); f.enqueue();
		const result = await f.run("start-1", { ...f.executor, start: reply(f) });
		expect(result).toMatchObject({ state: "unknown", status: "unknown_no_replay", receipt: null });
	});

	test("a timeout outside 1..120000 ms is refused before the command is claimed", async () => {
		const f = fixture(); f.enqueue();
		for (const timeout of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 120001])
			await expect(f.run("start-1", f.executor, timeout)).rejects.toThrow("Invalid execution timeout");
		expect(f.calls.start).toBe(0);
		expect(f.control.snapshot("start-1")?.state).toBe("pending");
	});
});

describe("command validation", () => {
	const binding = { taskId: "task-1", taskKey: "key", inputDigest: "a".repeat(64), attemptId: "attempt-1", sessionId: "session-1", turnId: "turn-1" };
	const collect = { schema: 1, thread: THREAD, key: "c-1", action: "collect", binding, testArgv: ["verify"] };

	test("the verifier boundary values are accepted", () => {
		expect(() => validateControlCommand({ ...collect, testArgv: Array(64).fill("a") }, THREAD)).not.toThrow();
		expect(() => validateControlCommand({ ...collect, testArgv: ["a".repeat(4096)] }, THREAD)).not.toThrow();
	});

	test.each<[string, unknown]>([
		["null", null],
		["an array", [collect]],
		["a class instance", Object.assign(new (class Command {})(), collect)],
		["an extra field", { ...collect, prompt: "extra" }],
		["a missing field replaced by another", (({ testArgv: _, ...rest }) => ({ ...rest, argv: ["verify"] }))(collect)],
		["schema 2", { ...collect, schema: 2 }],
		["an unknown action", { ...collect, action: "cancel", testArgv: null }],
		["a non-hex input digest", { ...collect, binding: { ...binding, inputDigest: "z".repeat(64) } }],
		["a session id with spaces", { ...collect, binding: { ...binding, sessionId: "a b" } }],
		["an empty verifier argv", { ...collect, testArgv: [] }],
		["65 verifier arguments", { ...collect, testArgv: Array(65).fill("a") }],
		["an empty verifier argument", { ...collect, testArgv: [""] }],
		["a non-string verifier argument", { ...collect, testArgv: ["verify", 1] }],
		["a NUL in a verifier argument", { ...collect, testArgv: ["verify\0--extra"] }],
		["an oversized verifier argument", { ...collect, testArgv: ["a".repeat(4097)] }],
		["a verifier on start", { ...collect, action: "start" }],
		["a verifier on inspect", { ...collect, action: "inspect" }],
		["more than 32 KiB in total", { ...collect, testArgv: Array(9).fill("a".repeat(4096)) }],
	])("%s is refused", (_name, value) => {
		expect(() => validateControlCommand(value, THREAD)).toThrow();
	});
});

describe("private database files", () => {
	test("a hard-linked control or Fleet database, or a linked journal sidecar, is refused", () => {
		const f = fixture();
		const controlAlias = join(f.root, "control-alias.sqlite");
		linkSync(f.dbPath, controlAlias);
		expect(() => new ClawhipControl(f.dbPath, f.policy)).toThrow("Unsafe database file");
		rmSync(controlAlias);
		symlinkSync(f.fleetDb, f.dbPath + "-journal");
		expect(() => new ClawhipControl(f.dbPath, f.policy)).toThrow("Unsafe database file");
		rmSync(f.dbPath + "-journal");
		linkSync(f.fleetDb, join(f.root, "fleet-alias.sqlite"));
		expect(() => new ClawhipControl(f.dbPath, f.policy)).toThrow("Unsafe database file");
	});

	test("relative paths, linked parent directories and sharing the Fleet database are refused", () => {
		const f = fixture();
		expect(() => new ClawhipControl(relative(process.cwd(), f.dbPath), f.policy)).toThrow("Canonical absolute");
		const real = join(f.root, "real"), linked = join(f.root, "linked");
		mkdirSync(real);
		symlinkSync(real, linked, "dir");
		expect(() => new ClawhipControl(join(linked, "control.sqlite"), f.policy, true)).toThrow("Canonical absolute");
		expect(() => new ClawhipControl(f.fleetDb, f.policy)).toThrow("must differ");
	});

	test("a thread that is not a decimal id is refused before any file is created", () => {
		const f = fixture();
		const path = join(f.root, "other.sqlite");
		expect(() => new ClawhipControl(path, { ...f.policy, thread: "general" }, true)).toThrow("Invalid allowed thread");
		expect(() => new ClawhipControl(path, f.policy)).toThrow();
	});
});

describe("command line", () => {
	async function cli(args: string[], input: string) {
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/clawhip-control.ts"), ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		child.stdin.write(input);
		child.stdin.end();
		const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { stdout, stderr, exit };
	}
	const rejected = { stdout: "", stderr: "Fleet control rejected\n", exit: 1 };

	test("a surplus argument is rejected and stages nothing", async () => {
		const f = fixture();
		const args = [f.dbPath, f.fleetDb, THREAD];
		expect(await cli(["stage", ...args, "surplus"], JSON.stringify(f.start))).toEqual(rejected);
		expect(f.sql("SELECT key FROM commands")).toEqual([]);
	});

	test("input over the byte cap is rejected even when it is valid JSON", async () => {
		const f = fixture();
		const staged = f.control.stage(f.start, f.store);
		const padded = JSON.stringify({ command_ref: staged.command_ref }) + " ".repeat(4096);
		expect(await cli(["ingest", f.dbPath, f.fleetDb, THREAD], padded)).toEqual(rejected);
		expect(f.control.snapshot("start-1")?.state).toBe("staged");
	});
});
