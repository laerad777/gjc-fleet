import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetDaemon } from "../src/daemon";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";
import { activeOn, node } from "./fixtures/daemon";

const readTurn = "gjc_coordinator_read_turn";
const questions = "gjc_coordinator_list_questions";
const epoch = Date.UTC(2030, 0, 1);
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

// Let only the promise/stream work for the current instant settle, never advance a deadline.
async function until(check: () => boolean) {
	for (let i = 0; i < 100 && !check(); i++) await Promise.resolve();
	expect(check()).toBe(true);
}

type Peer = "online" | "stall-questions" | "disconnect" | "hold-catalog";
function fixture(peers: Peer[], leaseMs = 600_000) {
	jest.useFakeTimers({ now: epoch });
	cleanups.push(() => jest.useRealTimers());
	const dir = mkdtempSync(join(tmpdir(), "fleet-reconnect-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = new FleetStore(join(dir, "fleet.db"));
	cleanups.push(() => store.close());
	store.putNode(node("fixture", dir, "linux"));
	const id = activeOn(store, "fixture", "reconnect");
	const fleet = new Fleet(store);
	const daemon = new FleetDaemon(fleet, {
		leaseMs, cycleMs: 100, backoffMs: 10, backoffMaxMs: 20, nodeGapMs: () => 1,
		observeEveryMs: 1, observeMaxEveryMs: 1,
	});
	const sessions: string[][] = [];
	let heldCatalog: (() => void) | undefined;
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		const peer = peers[sessions.length];
		const methods: string[] = [];
		sessions.push(methods);
		if (!peer) throw new Error("unexpected connection");
		const exit = Promise.withResolvers<number>();
		let out!: ReadableStreamDefaultController<Uint8Array>;
		const stdout = new ReadableStream<Uint8Array>({ start(c) { out = c; } });
		return {
			stdout, stderr: new ReadableStream({ start(c) { c.close(); } }), exited: exit.promise,
			kill() { out.close(); exit.resolve(0); },
			stdin: { write(line: string) {
				const { id, method, params } = JSON.parse(line);
				const name = params?.name ?? method;
				methods.push(name);
				const reply = (result: unknown) => out.enqueue(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"));
				if (method === "initialize") {
					if (peer === "disconnect") exit.resolve(1);
					else reply({});
				} else if (method === "tools/list") {
					const catalog = () => reply({ tools: [{ name: readTurn }, { name: questions }] });
					if (peer === "hold-catalog") heldCatalog = catalog;
					else catalog();
				} else if (name === readTurn) {
					reply({ structuredContent: { ok: true, turn: { ...params.arguments, status: "active" } } });
				} else if (name === questions && peer !== "stall-questions") {
					reply({ structuredContent: { ok: true, reconciliation: { complete: true }, questions: [] } });
				}
			} },
		} as unknown as Bun.Subprocess;
	});
	cleanups.push(() => spawn.mockRestore());
	daemon.acquire();
	cleanups.push(() => daemon.stop());
	const lane = () => {
		const status = daemon.status();
		if (!status || typeof status !== "object" || !("nodes" in status) || !Array.isArray(status.nodes)) throw new Error("missing nodes");
		const lane = status.nodes[0];
		if (!lane || typeof lane !== "object" || Array.isArray(lane)) throw new Error("missing lane");
		return lane;
	};
	return { store, id, fleet, daemon, sessions, lane, releaseCatalog: () => heldCatalog!() };
}

const handshake = ["initialize", "notifications/initialized", "tools/list"];
const poll = [...handshake, readTurn, questions];

test("a partial observation times out once; reconnect probes respect capped backoff and recovery resets it", async () => {
	const f = fixture(["stall-questions", "disconnect", "disconnect", "online", "online", "disconnect"]);
	const original = f.store.task(f.id)!;
	await f.daemon.cycle();
	await until(() => f.sessions[0]?.includes(questions) === true);
	jest.advanceTimersByTime(29_999);
	await f.daemon.cycle(); // Same lane already has the unanswered questions read.
	expect(f.sessions).toEqual([poll]);
	expect(f.lane().calls).toBe(0);
	jest.advanceTimersByTime(1);
	await until(() => f.lane().consecutiveFailures === 1);
	const afterTimeout = f.store.task(f.id)!;
	expect(afterTimeout).toMatchObject({ phase: original.phase, held: true, attemptId: original.attemptId, pollIssued: 1 });
	expect(afterTimeout.pollApplied).toBe(original.pollApplied);
	for (const [i, delay] of [10, 20, 20].entries()) {
		expect(f.lane().nextCallAt).toBe(new Date(Date.now() + delay).toISOString());
		jest.advanceTimersByTime(delay - 1);
		await f.daemon.cycle();
		expect(f.sessions).toEqual([poll, ...Array(i).fill(["initialize"])]);
		expect(f.store.task(f.id)!.pollIssued).toBe(1); // No journal churn for failed preflights.
		jest.advanceTimersByTime(1);
		await until(() => f.lane().calls === i + 2);
	}
	expect(f.sessions).toEqual([poll, ["initialize"], ["initialize"], handshake, poll]);
	expect(f.lane().consecutiveFailures).toBe(0);
	expect(f.store.task(f.id)).toMatchObject({ phase: "active", held: true, sessionId: original.sessionId, turnId: original.turnId, pollIssued: 2, pollApplied: 2 });
	jest.advanceTimersByTime(1);
	await until(() => f.lane().calls === 5);
	expect(f.lane()).toMatchObject({ consecutiveFailures: 1, nextCallAt: new Date(Date.now() + 10).toISOString() });
});

test("a stale owner's in-flight reconnect probe cannot issue a new poll after its heartbeat loses the lease", async () => {
	const f = fixture(["disconnect", "hold-catalog"], 1_000);
	const original = f.store.task(f.id)!;
	const stopped = f.daemon.run();
	await until(() => f.lane().consecutiveFailures === 1);
	jest.advanceTimersByTime(10);
	await until(() => f.sessions[1]?.includes("tools/list") === true);

	// Wall clock jumps past expiry, a successor takes over, then the clock moves back.
	jest.setSystemTime(epoch + 1_001);
	const successor = new FleetDaemon(f.fleet);
	successor.acquire();
	jest.setSystemTime(epoch + 20);
	jest.advanceTimersByTime(323); // First scheduled heartbeat sees the successor.
	expect(f.daemon.status()).toMatchObject({ stopping: true });
	f.releaseCatalog();
	await expect(stopped).rejects.toMatchObject({ code: "DAEMON_LEASE_LOST" });
	expect(f.store.daemonStatus()).toMatchObject({ alive: true, owner: successor.owner });
	expect(f.store.task(f.id)).toMatchObject({ phase: original.phase, held: true, pollIssued: 1 });
	expect(f.sessions).toEqual([["initialize"], handshake]);
});
