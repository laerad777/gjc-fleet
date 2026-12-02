import { afterEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskInput } from "../src/contracts";
import { observationDigest } from "../src/core";
import { Fleet } from "../src/fleet";
import { reconsiderQueue } from "../src/index";
import { leaseLive } from "../src/operator-commands";
import type { StdioRpc } from "../src/rpc";
import { FleetStore, operatorRunPayload } from "../src/store";
import { enableWorkUnits, ROLE_PROMPT_INSTRUCTION } from "../src/work-unit";
import { headroom } from "./admission-fixture";
import { node } from "./fixtures/daemon";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0).reverse()) fn();
	jest.useRealTimers();
});

function fixture() {
	jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
	const dir = mkdtempSync(join(tmpdir(), "fleet-dispatch-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const open = () => {
		const store = new FleetStore(join(dir, "state.sqlite"));
		cleanup.push(() => store.close());
		return store;
	};
	return { dir, store: open(), open };
}

const input = (key: string): TaskInput => ({
	schemaVersion: 1, key, caller: "fixture", repoId: "repo", baseCommit: "a".repeat(40), prompt: key, required: {},
});

test("two dispatches share a node without mixing prompt receipts or spending measured headroom twice", async () => {
	const { store, open, dir } = fixture();
	const peer = open();
	store.putNode(node("only", dir));
	const resources = headroom(["only"], 2);
	const promptPending = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const prompts: [string, string][] = [];
	class ControlledFleet extends Fleet {
		protected override async connect() {
			return {
				async call(tool: string, args: Record<string, string>) {
					if (tool === "gjc_coordinator_start_session") return { ok: true, session: { cwd: args.cwd, session_id: `session-${args.cwd}` } };
					if (tool !== "gjc_coordinator_send_prompt") throw new Error("unexpected call");
					prompts.push([args.prompt, args.session_id]);
					if (args.prompt === "first") { promptPending.resolve(); await resume.promise; }
					return { ok: true, session_id: args.session_id, turn_id: `turn-${args.prompt}`, delivered: true };
				},
				close() {},
			} as StdioRpc;
		}
	}
	const first = new ControlledFleet(store), second = new ControlledFleet(peer);
	const a = first.submit(input("first"), resources);
	store.setWorkspace(a.id, { path: "first" });
	const starting = first.start(a.id);
	try {
		await promptPending.promise;
		const b = second.submit(input("second"), resources);
		peer.setWorkspace(b.id, { path: "second" });
		expect(await second.start(b.id)).toMatchObject({ phase: "active", nodeId: "only", sessionId: "session-second", turnId: "turn-second" });
		expect(peer.task(a.id)?.turnId).toBeUndefined();
		const waiting = second.submit(input("third"), resources);
		expect(waiting).toMatchObject({ phase: "queued", held: false, placement: { verdict: "waiting" } });
		expect(waiting.attemptId).toBeUndefined();
	} finally {
		resume.resolve();
		await starting;
	}
	expect(peer.task(a.id)).toMatchObject({ phase: "active", nodeId: "only", sessionId: "session-first", turnId: "turn-first" });
	expect(prompts).toEqual([["first", "session-first"], ["second", "session-second"]]);
});

test("at lease expiry a contender takes over without the old owner releasing first", () => {
	const { store, open, dir } = fixture();
	const peer = open();
	store.putNode(node("only", dir));
	const task = new Fleet(store).submit(input("run"));
	const run = store.claimOperation(task.id, "operator-run", operatorRunPayload(task))!;
	const lease = { owner: "first", host: "synthetic.invalid", pid: 1, expiresAt: Date.now() + 1_000 };
	const successor = { ...lease, owner: "next", expiresAt: lease.expiresAt + 1_000 };
	const replace = (held: typeof lease) => !leaseLive(held);
	expect(store.leaseOperatorRun(task.id, run.id, lease, replace)).toBe(true);
	jest.advanceTimersByTime(999);
	expect(peer.leaseOperatorRun(task.id, run.id, successor, replace)).toBe(false);
	jest.advanceTimersByTime(1);
	expect(peer.leaseOperatorRun(task.id, run.id, successor, replace)).toBe(true);
	expect(store.renewOperatorRun(task.id, run.id, { ...lease, expiresAt: successor.expiresAt })).toBe(false);
	store.releaseOperatorRun(task.id, run.id, lease.owner);
	expect(peer.getOperation(task.id, "operator-run")).toMatchObject({ id: run.id, lease: successor });
});

test("withdraw while reconsider is sampling: a stale queue snapshot cannot start or re-queue the task", async () => {
	const { store, open } = fixture();
	const peer = open();
	const task = store.submit(input("withdraw"));
	const resume = Promise.withResolvers<void>();
	const sampling = Promise.withResolvers<void>();
	const pass = reconsiderQueue(new Fleet(store), async () => {
		sampling.resolve(); await resume.promise; return new Map();
	});
	try {
		await sampling.promise;
		expect(peer.withdrawQueued(task.id, "not needed", "operator").outcome).toBe("withdrawn");
		expect(peer.withdrawQueued(task.id, "retry", "operator").outcome).toBe("already_withdrawn");
	} finally {
		resume.resolve();
	}
	expect(await pass).toEqual([]);
	expect(store.task(task.id)).toMatchObject({ phase: "archived", held: false, withdrawal: { reason: "not needed" } });
	expect(store.task(task.id)?.attemptId).toBeUndefined();
});

test("a poll issued before active cancellation cannot supersede retirement when its result arrives after release", async () => {
	const { store, open, dir } = fixture();
	const peer = open();
	store.putNode(node("only", dir));
	const fleet = new Fleet(store);
	const task = fleet.submit(input("running"));
	const cwd = join(dir, "work", task.id);
	store.setWorkspace(task.id, { path: cwd });
	const create = store.claimOperation(task.id, "create", { cwd })!;
	const authority = { cwd, sessionId: "session", endpointGeneration: 1, endpointIncarnation: "a".repeat(64) };
	store.recordSession(task.id, "session", true, { operationId: create.id, ephemeral: true, cwd });
	store.recordSessionAuthority(task.id, authority);
	store.recordTurn(task.id, "turn");
	const live = { sessionId: "session", turnId: "turn", status: "active" as const, terminal: false, evidence: { accepted: true } };
	const active = store.observe(task.id, { ...live, eventId: "accepted", digest: observationDigest(live) });
	const sequence = peer.beginObservation(task.id)!;
	store.admitCancellation(task.id, active, authority);
	expect(() => peer.admitCancellation(task.id, active, authority)).toThrow(expect.objectContaining({ code: "CANCEL_PENDING" }));
	const abort = { ok: true, result: { ok: true, selection: "owned", turn: "stopped", ownedWork: "stopped", automaticDelivery: "none", resumeOnOwnedCompletion: false } };
	store.retainCancellationReply(task.id, "abort", abort);
	store.claimCancellationClose(task.id, abort);
	expect(peer.task(task.id)).toMatchObject({ held: true, reason: "cancel_requested" });
	const close = { ok: true, operation: "session.close", result: { sessionId: "session" } };
	store.retainCancellationReply(task.id, "close", close);
	store.finishCancellation(task.id, close);
	const late = { sessionId: "session", turnId: "turn", status: "completed_unverified" as const, terminal: true, evidence: { native: "complete" } };
	peer.observe(task.id, { ...late, eventId: "late-result", digest: observationDigest(late) }, sequence);
	expect(await fleet.cancel(task.id)).toMatchObject({ ok: true, task: { phase: "cancelled", held: false, result: { status: "cancelled", evidence: { abort, close } } } });
	const events = store.events(task.id).filter(event => ["released", "observation"].includes(event.kind));
	expect(events.map(event => event.kind)).toEqual(["observation", "released", "observation"]);
	expect(events.at(-1)?.data).toMatchObject({ eventId: "late-result", digest: observationDigest(late) });
});

test("a bounded queue pass prioritizes actionable waiting tasks in FIFO order over skipped role tasks", async () => {
	const { store } = fixture();
	enableWorkUnits(store, { actor: "operator", reason: "queue fixture" });
	const role = store.submit({ ...input("role"), prompt: ROLE_PROMPT_INSTRUCTION, workUnit: { role: "report" } });
	const older = store.submit(input("older"));
	const newer = store.submit(input("newer"));
	// Simulate a switch without its required row: only role tasks become ineligible for reconsideration.
	store.workUnitAccess().db.exec("DELETE FROM work_unit_switch");
	const firstPass = await reconsiderQueue(new Fleet(store), async () => new Map(), { limit: 1 });
	expect(firstPass.map(task => task.id)).toEqual([older.id]);
	// With no nodes, the first ordinary task is now classified unplaceable. The next pass still gets
	// both the newer waiting task and its one recheck, and reports them in queue order.
	const pass = await reconsiderQueue(new Fleet(store), async () => new Map(), { limit: 2 });
	expect(pass.map(task => task.id)).toEqual([older.id, newer.id]);
	expect(store.task(role.id)?.placement).toBeUndefined();
	expect(store.task(older.id)?.placement).toBeDefined();
	expect(store.task(newer.id)?.placement).toBeDefined();
});
