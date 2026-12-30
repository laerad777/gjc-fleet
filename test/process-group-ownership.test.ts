import { afterAll, expect, spyOn, test } from "bun:test";
import * as ffi from "bun:ffi";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "../src/workspace";
import { forceKillTree, spawnOwned } from "../src/spawn";
import * as windowsTree from "../src/windows-process-tree";

const dir = mkdtempSync(join(tmpdir(), "group-owner-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Real processes and signals: nothing here runs on a clock the test could fake, so it polls.
/** One call in flight on a child that writes its pid and then sleeps, or waits for a file in "ignored" mode. */
const program = `
import { dlopen } from "bun:ffi";
import { readFileSync } from "node:fs";
import { listSession } from ${JSON.stringify(resolve("src/execution.ts"))};
import { discoverOrdinary } from ${JSON.stringify(resolve("src/ordinary.ts"))};
import { run } from ${JSON.stringify(resolve("src/workspace.ts"))};
const [file, call, mode] = process.argv.slice(-3);
// SIGQUIT also dumps core. Where core_pattern is a pipe, "ulimit -c 0" does not stop that, and this process
// ends only after its gigabytes of address space went through the pipe. PR_SET_DUMPABLE (4) 0: no dump.
if (process.platform === "linux") {
	const symbols = { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } };
	let libc;
	try { libc = dlopen("libc.so.6", symbols); }
	catch { libc = dlopen("/lib/ld-musl-" + (process.arch === "arm64" ? "aarch64" : "x86_64") + ".so.1", symbols); }
	libc.symbols.prctl(4, 0, 0, 0, 0);
}
const script = 'echo $$ >"' + file + '.tmp"; mv "' + file + '.tmp" "' + file + '"; ' +
	(mode === "ignored" ? 'until [ -e "' + file + '.go" ]; do sleep 0.05; done' : 'exec sleep 30');
const transport = { command: "/bin/sh", args: ["-c", script, "sh"] };
const graceful = () => {
	setTimeout(() => {
		let alive = true;
		try { process.kill(Number(readFileSync(file, "utf8")), 0); } catch { alive = false; }
		console.log(alive ? "child alive" : "child gone");
		process.exit(7);
	}, 200);
};
if (mode === "graceful") process.once("SIGINT", graceful);
const pending = call === "run" ? run(["/bin/sh", "-c", script], ${JSON.stringify(dir)}, 4096, undefined, 25000)
	: call === "sdk" ? listSession({ os: process.platform, sdkTransport: transport }, "s1")
	: discoverOrdinary(transport, { sessionId: "s1", coordinatorTurnId: "t1", runtimeTurnId: "r1" });
if (mode === "prepended") process.prependOnceListener("SIGINT", graceful);
await pending;
`;
/** Exists and is not a zombie waiting for its parent (containers may have no reaping init). */
function processRunning(pid: number): boolean {
	if (process.platform === "win32") {
		try { process.kill(pid, 0); return true; } catch { return false; }
	}
	const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
	return state !== "" && !state.startsWith("Z");
}
async function interrupt(name: string, call: string, signal: NodeJS.Signals, mode = "plain") {
	const file = join(dir, name);
	const launcher = mode === "ignored" ? ["/bin/sh", "-c", `trap '' ${signal.slice(3)}; exec "$@"`, "sh"] : [];
	const owner = Bun.spawn([...launcher, process.execPath, "-e", program, file, call, mode], { stdout: "pipe", stderr: "ignore" });
	for (let wait = 0; wait < 1000 && !existsSync(file); wait++) await Bun.sleep(10);
	const pid = Number(readFileSync(file, "utf8"));
	owner.kill(signal);
	if (mode === "ignored") writeFileSync(file + ".go", "");
	await owner.exited;
	for (let wait = 0; wait < 100 && processRunning(pid); wait++) await Bun.sleep(10);
	const left = processRunning(pid);
	if (left) process.kill(pid, "SIGKILL");
	return { left, signal: owner.signalCode, exit: owner.exitCode, out: await new Response(owner.stdout).text() };
}

test.skipIf(process.platform === "win32").each([
	["run", "SIGINT"],
	["sdk", "SIGINT"],
	["ordinary", "SIGINT"],
	["run", "SIGTERM"],
	// What the process gets when its terminal goes away; the detached child gets nothing.
	["run", "SIGHUP"],
	["sdk", "SIGHUP"],
	["ordinary", "SIGHUP"],
	["run", "SIGQUIT"],
] as const)("%s: %s ends the process and the child it has in flight", async (call, signal) => {
	expect(await interrupt(`${call}-${signal}`, call, signal)).toMatchObject({ left: false, signal });
}, 20_000);

// nohup starts a program with SIGHUP ignored; a shell script's `command &` does so with SIGINT and SIGQUIT.
test.skipIf(process.platform === "win32").each(["SIGHUP", "SIGINT", "SIGQUIT"] as const)("%s stays ignored during a call when the process started that way", async (signal) => {
	expect(await interrupt(`ignored-${signal}`, "run", signal, "ignored")).toEqual({ left: false, signal: null, exit: 0, out: "" });
}, 20_000);

test.skipIf(process.platform === "win32").each(["graceful", "prepended"])("a process with a %s once-listener keeps its calls until it exits", async (mode) => {
	expect(await interrupt(mode, "run", "SIGINT", mode)).toEqual({ left: false, signal: null, exit: 7, out: "child alive\n" });
}, 20_000);

test.skipIf(process.platform === "win32")("a detached group receives one final signal, and none after its scope settles", async () => {
	const kill = spyOn(process, "kill");
	try {
		let pid: number;
		{
			using group = spawnOwned([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
			pid = group.child.pid;
			forceKillTree(group.child);
			await group.child.exited;
			forceKillTree(group.child);
		}
		{
			using group = spawnOwned([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
			const child = group.child;
			await child.exited;
			group[Symbol.dispose]();
			forceKillTree(child);
			expect(kill.mock.calls.filter(([target]) => target === -child.pid)).toEqual([]);
		}
		expect(kill.mock.calls.filter(([target]) => target === -pid)).toEqual([[-pid, "SIGKILL"]]);
	} finally {
		kill.mockRestore();
	}
});

test.skipIf(process.platform === "win32")("unavailable signal symbols refuse before spawning a detached child", async () => {
	// A fresh module has not cached libc from earlier successful spawns.
	const url = new URL("../src/spawn.ts?missing-signal-libc", import.meta.url);
	const { spawnOwned: isolatedSpawn }: { spawnOwned: typeof spawnOwned } = await import(url.href);
	const loader = spyOn(ffi, "dlopen").mockImplementation(() => { throw new Error("library not present"); });
	const spawn = spyOn(Bun, "spawn");
	try {
		expect(() => isolatedSpawn([process.execPath, "-e", ""], {})).toThrow("process_group_signals_unavailable");
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		spawn.mockRestore();
		loader.mockRestore();
	}
});

const orphaningRoot = join(import.meta.dir, "fixtures", "orphaning-root.ts");
async function expectWindowsExit(pid: number): Promise<void> {
	const until = Date.now() + 8000;
	while (processRunning(pid) && Date.now() < until) await Bun.sleep(10);
	expect(processRunning(pid)).toBe(false);
}

test.if(process.platform === "win32")("an abruptly terminated owner closes its Job and kills both child and descendant", async () => {
	const file = join(dir, "abrupt-windows");
	const owner = Bun.spawn([process.execPath, "-e", `
		import { writeFileSync } from "node:fs";
		import { spawnOwned } from ${JSON.stringify(resolve("src/spawn.ts"))};
		const [root, file] = process.argv.slice(-2);
		using group = spawnOwned([process.execPath, root, file, "hang", "30000"], { stdout: "ignore", stderr: "ignore" });
		writeFileSync(file + ".root", String(group.child.pid));
		await group.child.exited;
	`, orphaningRoot, file], { stdout: "ignore", stderr: "inherit" });
	try {
		const until = Date.now() + 5000;
		while ((!existsSync(file) || !existsSync(file + ".root")) && Date.now() < until) await Bun.sleep(10);
		const pids = [file + ".root", file].map((path) => Number(readFileSync(path, "utf8")));
		expect(pids.map(processRunning)).toEqual([true, true]);
		owner.kill("SIGKILL");
		expect(await owner.exited).not.toBe(0);
		await Promise.all(pids.map(expectWindowsExit));
	} finally {
		if (owner.exitCode === null) owner.kill("SIGKILL");
		for (const path of [file + ".root", file]) {
			if (!existsSync(path)) continue;
			const pid = Number(readFileSync(path, "utf8"));
			if (pid > 0 && processRunning(pid)) process.kill(pid, "SIGKILL");
		}
	}
}, 15_000);

test.if(process.platform === "win32")("normal Job disposal kills a detached descendant after the root exits zero", async () => {
	const file = join(dir, "settled-windows");
	let pid = 0;
	try {
		{
			using group = spawnOwned([process.execPath, orphaningRoot, file, "exit", "30000"], { stdout: "ignore", stderr: "ignore" });
			expect(await group.child.exited).toBe(0);
			pid = Number(readFileSync(file, "utf8"));
			expect(processRunning(pid)).toBe(true);
		}
		await expectWindowsExit(pid);
	} finally {
		if (pid > 0 && processRunning(pid)) process.kill(pid, "SIGKILL");
	}
}, 10_000);

test.if(process.platform === "win32")("Windows ownership refuses and kills a live child if Job assignment fails", async () => {
	let pid = 0;
	const job = spyOn(windowsTree, "createWindowsJob").mockImplementation((target) => {
		pid = target;
		return undefined;
	});
	try {
		expect(() => spawnOwned([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {})).toThrow("windows_job_unavailable");
		expect(pid).toBeGreaterThan(0);
		await expectWindowsExit(pid);
	} finally {
		job.mockRestore();
		if (pid > 0 && processRunning(pid)) process.kill(pid, "SIGKILL");
	}
}, 10_000);

test.if(process.platform === "win32")("Windows ownership tolerates a real exit before Job assignment and before Bun reaps", async () => {
	const job = spyOn(windowsTree, "createWindowsJob").mockImplementation((pid) => {
		// Keep Bun's event loop out of the race: the OS has ended this child, but Bun hasn't reaped it.
		const until = Date.now() + 3000;
		while (processRunning(pid) && Date.now() < until) Bun.sleepSync(5);
		expect(processRunning(pid)).toBe(false);
		return undefined;
	});
	try {
		using group = spawnOwned([process.execPath, "-e", "process.exit(7)"], { stdout: "ignore", stderr: "ignore" });
		expect(job).toHaveBeenCalledTimes(1);
		expect(await group.child.exited).toBe(7);
	} finally {
		job.mockRestore();
	}
	for (let i = 0; i < 20; i++) {
		using group = spawnOwned([process.execPath, "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
		expect(await group.child.exited).toBe(0);
	}
}, 10_000);

test("a settled call leaves no process listener behind", async () => {
	const count = () => (["SIGTERM", "exit", "SIGHUP", "SIGINT", "SIGQUIT", "newListener"] as const).map((event) => process.listenerCount(event));
	const before = count();
	await expect(run([join(dir, "missing-executable")], dir, 4096, undefined, 5000, undefined, undefined, [])).rejects.toThrow();
	expect(count()).toEqual(before);
	const calls = [run(["sh", "-c", "exit 0"], dir, 4096, undefined, 5000), run(["sh", "-c", "exec sleep 5"], dir, 4096, undefined, 200)];
	// The others get no listener when this test run itself started with them ignored.
	if (process.platform !== "win32") expect(count().slice(0, 2)).toEqual(before.slice(0, 2).map((n) => n + 1));
	await Promise.all(calls);
	expect(count()).toEqual(before);
});
