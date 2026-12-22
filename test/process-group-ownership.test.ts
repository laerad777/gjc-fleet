import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "../src/workspace";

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
if (process.platform === "linux")
	dlopen("libc.so.6", { prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" } }).symbols.prctl(4, 0, 0, 0, 0);
const script = 'echo $$ >"' + file + '.tmp"; mv "' + file + '.tmp" "' + file + '"; ' +
	(mode === "ignored" ? 'until [ -e "' + file + '.go" ]; do sleep 0.05; done' : 'exec sleep 30');
const transport = { command: "/bin/sh", args: ["-c", script, "sh"] };
if (mode === "graceful") process.once("SIGINT", () => {
	setTimeout(() => {
		let alive = true;
		try { process.kill(Number(readFileSync(file, "utf8")), 0); } catch { alive = false; }
		console.log(alive ? "child alive" : "child gone");
		process.exit(7);
	}, 200);
});
if (call === "run") await run(["/bin/sh", "-c", script], ${JSON.stringify(dir)}, 4096, undefined, 25000);
if (call === "sdk") await listSession({ os: process.platform, sdkTransport: transport }, "s1");
if (call === "ordinary") await discoverOrdinary(transport, { sessionId: "s1", coordinatorTurnId: "t1", runtimeTurnId: "r1" });
`;
/** Exists and is not a zombie waiting for its parent (containers may have no reaping init). */
function processRunning(pid: number): boolean {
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

test.skipIf(process.platform === "win32")("a process that handles the signal keeps its calls until it exits", async () => {
	expect(await interrupt("graceful", "run", "SIGINT", "graceful")).toEqual({ left: false, signal: null, exit: 7, out: "child alive\n" });
}, 20_000);

test("a settled call leaves no process listener behind", async () => {
	const count = () => (["SIGTERM", "exit", "SIGHUP", "SIGINT", "SIGQUIT"] as const).map((event) => process.listenerCount(event));
	const before = count();
	const calls = [run(["sh", "-c", "exit 0"], dir, 4096, undefined, 5000), run(["sh", "-c", "exec sleep 5"], dir, 4096, undefined, 200)];
	// The others get no listener when this test run itself started with them ignored.
	if (process.platform !== "win32") expect(count().slice(0, 2)).toEqual(before.slice(0, 2).map((n) => n + 1));
	await Promise.all(calls);
	expect(count()).toEqual(before);
});
