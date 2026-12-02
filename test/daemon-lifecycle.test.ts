import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "../src/contracts";
import { canonicalJson } from "../src/core";
import { FleetDaemon } from "../src/daemon";
import { Fleet } from "../src/fleet";
import { DAEMON_LEASE_KEY, FleetStore } from "../src/store";
import { activeOn, fakeCoordinator, node } from "./fixtures/daemon";

// Start / stop / restart / status idempotence of `fleet daemon` (docs/daemon.md, "Single instance, crash and
// takeover"). Every process ends through a stop file or by termination, never through a signal handler, so the
// same assertions hold on Windows and POSIX.
const CLI = join(import.meta.dir, "../src/cli.ts");
const CHILD = join(import.meta.dir, "fixtures/daemon-lifecycle-child.ts");
const fast = { cycleMs: 20, leaseMs: 4000, graceMs: 1000, nodeGapMs: () => 0 };

/** One JSON line a child wrote (fixture reports, daemon log events): fields are asserted, never trusted. */
type Line = Record<string, unknown>;
type LogEvent = Record<string, Json>;
/** The fields of the published daemon status (FleetDaemon.status) these tests read. */
interface Published { cycles: number; takeover: { fromOwner: string; holderProvablyDead: boolean } | null; quietUntil: string | null }
// FleetDaemon.status() returns the untyped Json it publishes; its shape is owned by src/daemon.ts.
const published = (status: unknown) => status as Published | undefined;
interface Child {
	proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	lines: Line[];
	stdout: Promise<void>;
	stderr: Promise<string>;
	exited: () => boolean;
}
const children: Child[] = [];
const stopFiles = new Set<string>();
const cleanups: (() => void)[] = [];
afterEach(async () => {
	for (const file of stopFiles) writeFileSync(file, "");
	stopFiles.clear();
	for (const child of children.splice(0)) {
		if ((await Promise.race([child.proc.exited, Bun.sleep(10_000).then(() => "timeout" as const)])) === "timeout") child.proc.kill("SIGKILL");
		await child.proc.exited;
	}
	for (const c of cleanups.splice(0).reverse()) c();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}
/** Waits on a condition of live child processes or of the store; they expose no completion signal to await. */
async function until(check: () => boolean, ms = 20_000, what = "condition") {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(10);
	}
}
/** A child process whose stdout JSON lines are collected as they arrive (no blocking read of a live process). */
function spawnWatched(argv: string[]): Child {
	const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const lines: Line[] = [];
	let exitCode: number | undefined;
	const stdout = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of proc.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
				const line = buffer.slice(0, i).trim();
				buffer = buffer.slice(i + 1);
				if (line) lines.push(JSON.parse(line));
			}
		}
		if (buffer.trim()) lines.push(JSON.parse(buffer.trim()));
	})();
	const stderr = new Response(proc.stderr).text();
	void proc.exited.then((code) => { exitCode = code; });
	const child: Child = { proc, lines, stdout, stderr, exited: () => exitCode !== undefined };
	children.push(child);
	return child;
}
async function finished(child: Child) {
	const code = await child.proc.exited;
	await child.stdout;
	return { code, stderr: await child.stderr, lines: child.lines };
}
const leaseRow = (path: string) => {
	const db = new Database(path, { readonly: true });
	try {
		return db.query("SELECT token, expires FROM resource_return_leases WHERE node_id=?").all(DAEMON_LEASE_KEY) as { token: string; expires: number }[];
	} finally {
		db.close();
	}
};
const cliStatus = (path: string) => {
	const run = Bun.spawnSync([process.execPath, CLI, "--db", path, "--read-only", "daemon", "status"], { stdout: "pipe", stderr: "pipe" });
	return { code: run.exitCode, body: JSON.parse(run.stdout.toString()), stderr: run.stderr.toString() };
};
/** The pid of a process that has already exited on this host. */
function deadPid(): number {
	const run = Bun.spawnSync([process.execPath, "--eval", "console.log(process.pid)"], { stdout: "pipe" });
	return Number(run.stdout.toString().trim());
}

test("concurrent start race: one owner per round from a fresh DB path, the losers refused; a stop file stops it and the next round starts clean", async () => {
	const dir = tempDir("fleet-daemon-race-");
	// Neither the directory nor the database exists: round 1 races directory, schema and lease creation.
	const db = join(dir, "state", "fleet.sqlite");
	const owners = new Set<string>();
	for (let round = 1; round <= 3; round++) {
		const control = join(dir, `round-${round}`);
		mkdirSync(control);
		stopFiles.add(join(control, "stop"));
		const startAt = Date.now() + 2_500;
		const racers = ["a", "b", "c"].map((name) => spawnWatched([process.execPath, CHILD, db, control, `${round}${name}`, String(startAt)]));
		await until(() => racers.every((r) => r.lines.length > 0 || r.exited()), 30_000, `round ${round} racers to report`);
		// A racer that ended without a report crashed (e.g. a raw SQLITE_BUSY while creating the database).
		const crashed = await Promise.all(racers.filter((r) => r.lines.length === 0).map(async (r) => (await finished(r)).stderr.split("\n").filter((l) => /Error|code/.test(l)).join(" ")));
		expect({ round, crashed }).toEqual({ round, crashed: [] });
		const reports = racers.map((r) => r.lines[0]);
		const won = racers.filter((r) => r.lines[0]?.result === "won");
		expect(won).toHaveLength(1);
		expect(reports.filter((r) => r?.result === "refused")).toEqual([expect.objectContaining({ code: "DAEMON_RUNNING" }), expect.objectContaining({ code: "DAEMON_RUNNING" })]);
		for (const loser of racers.filter((r) => r !== won[0])) expect(await finished(loser)).toMatchObject({ code: 0, stderr: "" });
		const winner = won[0]!;
		const report = winner.lines[0]!;
		const owner = String(report.owner);
		const pid = winner.proc.pid;
		expect(report.pid).toBe(pid);
		expect(owners.has(owner)).toBe(false);
		owners.add(owner);
		// One row, held by the winner, published with cycles; the previous round left nothing to take over.
		const status = new FleetStore(db, 2, { readOnly: true });
		try {
			await until(() => (published(status.daemonStatus()?.status)?.cycles ?? 0) >= 1, 20_000, "published cycles");
			expect(status.daemonStatus()).toMatchObject({ alive: true, owner, pid, host: hostname(), status: { takeover: null, quietUntil: null } });
		} finally {
			status.close();
		}
		expect(leaseRow(db)).toHaveLength(1);
		writeFileSync(join(control, "stop"), "");
		const end = await finished(winner);
		expect(end).toMatchObject({ code: 0, stderr: "" });
		expect(end.lines.at(-1)).toMatchObject({ result: "stopped", abandoned: 0 });
		expect(leaseRow(db)).toEqual([]);
	}
	expect(owners.size).toBe(3);
}, 120_000);

test("CLI: concurrent `daemon run` starts one daemon; a terminated owner leaves its row and the next start on this host replaces it at once", async () => {
	const dir = tempDir("fleet-daemon-cli-race-");
	const db = join(dir, "fleet.sqlite");
	new FleetStore(db).close();
	const run = () => spawnWatched([process.execPath, CLI, "--db", db, "daemon", "run", "--cycle-ms", "20", "--lease-ms", "4000"]);
	const started = (c: Child) => c.lines.some((l) => l.event === "started");
	const racers = [run(), run(), run()];
	await until(() => racers.every((r) => started(r) || r.exited()), 60_000, "CLI racers to start or exit");
	const winners = racers.filter(started);
	expect(winners).toHaveLength(1);
	for (const loser of racers.filter((r) => r !== winners[0])) {
		const end = await finished(loser);
		expect(end.code).toBe(1);
		expect(JSON.parse(end.stderr)).toEqual({ ok: false, error: "DAEMON_RUNNING" });
		expect(end.lines).toEqual([]);
	}
	const first = winners[0]!;
	expect(first.lines.find((l) => l.event === "lease_taken_over")).toBeUndefined();
	const shown = cliStatus(db);
	expect(shown).toMatchObject({ code: 0, body: { ok: true, running: true, daemon: { pid: first.proc.pid, host: hostname() } } });
	// Termination from outside runs no handler on any platform (on Windows every stop by another process is one).
	first.proc.kill("SIGKILL");
	await first.proc.exited;
	const [stale] = leaseRow(db);
	expect(JSON.parse(stale!.token)).toMatchObject({ pid: first.proc.pid, host: hostname() });
	// The row stays until it expires; status reports the lease, not process liveness.
	expect(cliStatus(db)).toMatchObject({ code: 0, body: { running: true, daemon: { pid: first.proc.pid } } });
	const second = run();
	await until(() => started(second) || second.exited(), 60_000, "restart");
	expect(second.exited()).toBe(false);
	expect(second.lines.find((l) => l.event === "lease_taken_over")).toMatchObject({ fromPid: first.proc.pid, holderProvablyDead: true, quietUntil: null });
	expect(cliStatus(db)).toMatchObject({ code: 0, body: { running: true, daemon: { pid: second.proc.pid } } });
	second.proc.kill("SIGKILL");
	await second.proc.exited;
}, 120_000);

test("stale owner-lease rows: liveness and expiry decide refusal, takeover and quiet period; status reads change nothing", async () => {
	const dir = tempDir("fleet-daemon-stale-");
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	cleanups.push(() => store.close());
	const fleet = new Fleet(store);
	const dead = deadPid();
	const now = Date.now();
	const holder = (owner: string, pid: number, host: string) => ({ owner, pid, host, startedAt: new Date(now - 60_000).toISOString() });
	const local = hostname();
	const cases: { name: string; token: string; expires: number; alive: boolean; outcome: "refused" | "quiet" | "immediate" }[] = [
		{ name: "dead local pid, unexpired", token: canonicalJson(holder("crashed", dead, local)), expires: now + 600_000, alive: true, outcome: "immediate" },
		{ name: "dead local pid, expired", token: canonicalJson(holder("crashed", dead, local)), expires: now - 1_000, alive: false, outcome: "immediate" },
		{ name: "live local pid, unexpired", token: canonicalJson(holder("live", process.pid, local)), expires: now + 600_000, alive: true, outcome: "refused" },
		{ name: "live local pid, expired", token: canonicalJson(holder("live", process.pid, local)), expires: now - 1_000, alive: false, outcome: "quiet" },
		{ name: "remote, unexpired", token: canonicalJson(holder("remote", 1, "other-host.invalid")), expires: now + 600_000, alive: true, outcome: "refused" },
		{ name: "remote, expired", token: canonicalJson(holder("remote", 1, "other-host.invalid")), expires: now - 1_000, alive: false, outcome: "quiet" },
		// A writer observed the expiry; the clock has since moved back before the original expiry.
		{ name: "remote, retired", token: canonicalJson({ ...holder("remote", 1, "other-host.invalid"), retired: true }), expires: now + 600_000, alive: false, outcome: "quiet" },
		// Not written by this build: reported with owner = token, never treated as a provably dead local holder.
		{ name: "unparsable, unexpired", token: "legacy-owner", expires: now + 600_000, alive: true, outcome: "refused" },
		{ name: "unparsable, expired", token: "legacy-owner", expires: now - 1_000, alive: false, outcome: "quiet" },
	];
	const plant = (token: string, expires: number) => {
		const db = new Database(path);
		try {
			db.query("DELETE FROM resource_return_leases WHERE node_id=?").run(DAEMON_LEASE_KEY);
			db.query("INSERT INTO resource_return_leases VALUES (?,?,?)").run(DAEMON_LEASE_KEY, token, expires);
		} finally {
			db.close();
		}
	};
	for (const c of cases) {
		plant(c.token, c.expires);
		const planted = leaseRow(path);
		const owner = store.daemonLease()!.holder.owner;
		expect({ case: c.name, status: store.daemonStatus() }).toMatchObject({ case: c.name, status: { alive: c.alive, owner } });
		const cli = cliStatus(path);
		expect({ case: c.name, code: cli.code, running: cli.body.running }).toEqual({ case: c.name, code: c.alive ? 0 : 10, running: c.alive });
		// Status (in-process, CLI) never retires, renews or removes a row.
		expect(leaseRow(path)).toEqual(planted);
		const logs: LogEvent[] = [];
		const d = new FleetDaemon(fleet, { ...fast, log: (e) => logs.push(e) });
		if (c.outcome === "refused") {
			expect(() => d.acquire()).toThrow("Another daemon holds the owner lease");
			expect({ case: c.name, row: leaseRow(path) }).toEqual({ case: c.name, row: planted });
			continue;
		}
		d.acquire();
		expect({ case: c.name, rows: leaseRow(path).length, owner: store.daemonStatus()?.owner }).toEqual({ case: c.name, rows: 1, owner: d.owner });
		const status = published(d.status())!;
		expect({ case: c.name, takeover: status.takeover, quiet: status.quietUntil !== null }).toEqual({
			case: c.name,
			takeover: { fromOwner: owner, holderProvablyDead: c.outcome === "immediate" },
			quiet: c.outcome === "quiet",
		});
		expect(logs.filter((e) => e.event === "lease_taken_over")).toHaveLength(1);
		d.stop();
		expect(await d.run()).toEqual({ abandoned: 0 });
		expect({ case: c.name, row: leaseRow(path) }).toEqual({ case: c.name, row: [] });
	}
}, 60_000);

test("stop is idempotent before, during and after run; sequential restarts on one DB leave no row and never report a takeover", async () => {
	const dir = tempDir("fleet-daemon-restart-");
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	cleanups.push(() => store.close());
	store.putNode(node("n1", dir));
	const fleet = new Fleet(store);
	const id = activeOn(store, "n1", "active");
	const coordinator = fakeCoordinator(fleet, () => 1);
	const events = (logs: LogEvent[], event: string) => logs.filter((e) => e.event === event).length;
	// Stopped before it ran: run() claims and releases the lease without a cycle or a node call.
	const early: LogEvent[] = [];
	const first = new FleetDaemon(fleet, { ...fast, log: (e) => early.push(e) });
	first.stop();
	first.stop();
	expect(await first.run()).toEqual({ abandoned: 0 });
	expect(published(first.status())?.cycles).toBe(0);
	expect(coordinator.reads.get(`session-${id}`) ?? 0).toBe(0);
	expect(early.map((e) => e.event)).toEqual(["stopping", "started", "stopped"]);
	expect(store.daemonStatus()).toBeUndefined();
	let reads = 0;
	for (let restart = 1; restart <= 3; restart++) {
		const logs: LogEvent[] = [];
		const d = new FleetDaemon(fleet, { ...fast, observeEveryMs: 1, observeMaxEveryMs: 1, log: (e) => logs.push(e) });
		const running = d.run();
		await until(() => (coordinator.reads.get(`session-${id}`) ?? 0) > reads && (published(d.status())?.cycles ?? 0) >= 2, 20_000, `restart ${restart} to observe`);
		reads = coordinator.reads.get(`session-${id}`)!;
		expect(store.daemonStatus()).toMatchObject({ alive: true, owner: d.owner, status: { takeover: null } });
		d.stop();
		d.stop();
		d.stop();
		expect(await running).toEqual({ abandoned: 0 });
		d.stop();
		expect({ restart, stopping: events(logs, "stopping"), stopped: events(logs, "stopped"), lost: events(logs, "lease_lost"), takeover: events(logs, "lease_taken_over") })
			.toEqual({ restart, stopping: 1, stopped: 1, lost: 0, takeover: 0 });
		expect(store.daemonStatus()).toBeUndefined();
		// A released owner cannot renew or release again.
		expect(store.renewDaemonLease(d.owner, fast.leaseMs, null)).toBe(false);
		expect(store.releaseDaemonLease(d.owner)).toBe(false);
	}
	expect(store.task(id)!.phase).toBe("active");
}, 60_000);
