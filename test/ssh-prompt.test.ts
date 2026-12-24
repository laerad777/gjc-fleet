import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ssh-prompt-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** One call in flight through `site`, with a stand-in for `ssh` as its command. */
const program = `
import { StdioRpc } from ${JSON.stringify(resolve("src/rpc.ts"))};
import { probeNode } from ${JSON.stringify(resolve("src/dashboard.ts"))};
import { discover } from ${JSON.stringify(resolve("src/onboarding.ts"))};
import { listSession } from ${JSON.stringify(resolve("src/execution.ts"))};
import { discoverOrdinary } from ${JSON.stringify(resolve("src/ordinary.ts"))};
const [command, site] = process.argv.slice(-2);
if (site === "rpc") await new StdioRpc(command).request("ping", {}, 25000).catch(() => {});
if (site === "probeNode") await probeNode({ id: "synthetic", os: "linux", sdkTransport: { command, args: [] } });
if (site === "sdk") await listSession({ os: "linux", sdkTransport: { command, args: ["synthetic-host", "gjc"] } }, "s1").catch(() => {});
if (site === "ordinary") await discoverOrdinary({ command, args: [] }, { sessionId: "s1", coordinatorTurnId: "c1", runtimeTurnId: "r1" });
if (site === "discover") await discover({
	node: { id: "synthetic", os: process.platform, arch: process.arch, roots: { repo: ${JSON.stringify(join(dir, "repo"))} }, workspaceRoot: ${JSON.stringify(join(dir, "work"))}, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["configured"], transport: { command: "/usr/bin/true", args: [] }, operations: [] },
	physicalHostId: "physical-1",
	authenticatedTransport: true,
	paths: { executable: command, bun: command, git: "/usr/bin/git", helper: command },
	source: { repoId: "repo", baseCommit: "a".repeat(40) },
	discovery: { command, args: [] },
});
`;

/** A program named `ssh` in its own directory: `body` runs with `$out` naming the file the test reads. */
function fakeSsh(name: string, body: string) {
	mkdirSync(join(dir, name));
	const command = join(dir, name, "ssh");
	const out = join(dir, name, "out");
	writeFileSync(command, `#!/bin/sh\nout='${out}'\n${body}\n`);
	chmodSync(command, 0o755);
	return { command, out };
}

// Real processes and a real terminal: nothing here runs on a clock the test could fake, so it polls.
const until = async (done: () => boolean) => {
	for (let wait = 0; wait < 500 && !done(); wait++) await Bun.sleep(10);
};
const posix = test.skipIf(process.platform === "win32");

posix.each(["rpc", "probeNode", "discover", "sdk", "ordinary"])("%s: ssh can prompt on the caller's terminal", async (site) => {
	// Like ssh asking for a passphrase: it opens /dev/tty, not stdin.
	const { command, out } = fakeSsh(`prompt-${site}`, `printf 'Enter passphrase: ' >/dev/tty || exit 1
read -r answer </dev/tty && printf '%s' "$answer" >"$out"`);
	let screen = "";
	const owner = Bun.spawn([process.execPath, "-e", program, command, site], {
		terminal: { data: (_terminal, chunk) => void (screen += new TextDecoder().decode(chunk)) },
	});
	try {
		await until(() => screen.includes("Enter passphrase:") || owner.exitCode !== null);
		expect(screen).toContain("Enter passphrase:");
		owner.terminal!.write("synthetic-passphrase\n");
		await until(() => existsSync(out) && readFileSync(out, "utf8") !== "");
		expect(readFileSync(out, "utf8")).toBe("synthetic-passphrase");
	} finally {
		owner.kill("SIGKILL");
		await owner.exited;
		owner.terminal!.close();
	}
}, 15_000);

// The terminal sends Ctrl-C to ssh too, which exits and settles the call before the parent's listener runs.
posix("Ctrl-C that also ends ssh still ends the parent", async () => {
	for (let run = 0; run < 8; run++) {
		const { command, out } = fakeSsh(`ctrlc-${run}`, `echo $$ >"$out.tmp"; mv "$out.tmp" "$out"; exec sleep 8`);
		const owner = Bun.spawn([process.execPath, "-e", `${program}\nawait Bun.sleep(8000);`, command, "rpc"], { terminal: { data: () => {} } });
		try {
			await until(() => existsSync(out));
			owner.terminal!.write("\x03");
			await owner.exited;
			expect(owner.signalCode).toBe("SIGINT");
		} finally {
			owner.kill("SIGKILL");
			owner.terminal!.close();
		}
	}
}, 90_000);

// Real ssh turns echo back on when it gets SIGTERM; SIGKILL at its prompt left echo off for as long
// as this process ran (Bun restores the terminal only when it exits).
posix.each(["rpc", "probeNode", "ordinary"])("%s: a deadline at the prompt leaves terminal echo on", async (site) => {
	const { command } = fakeSsh(`echo-${site}`, `stty -echo </dev/tty
trap 'stty echo </dev/tty; exit 1' TERM
printf 'Enter passphrase: ' >/dev/tty
while :; do sleep 0.05; done`);
	// The stand-in restores echo some time after the call has returned: poll for it, a real process.
	const after = `const echo = () => Bun.spawnSync(["/bin/sh", "-c", "stty -a </dev/tty"]).stdout.toString().split(/\\s+/).find((word) => word === "echo" || word === "-echo");
for (let wait = 0; wait < 200 && echo() !== "echo"; wait++) await Bun.sleep(10);
console.log("AFTER " + echo());`;
	const body = site === "rpc" ? program.replace('request("ping", {}, 25000)', 'request("ping", {}, 1000)') : program;
	let screen = "";
	const owner = Bun.spawn([process.execPath, "-e", `${body}\n${after}`, command, site], {
		terminal: { data: (_terminal, chunk) => void (screen += new TextDecoder().decode(chunk)) },
	});
	try {
		await owner.exited;
		await until(() => /AFTER \S+/.test(screen));
		expect(screen).toContain("Enter passphrase:");
		expect(screen).toContain("AFTER echo");
	} finally {
		owner.kill("SIGKILL");
		owner.terminal!.close();
	}
}, 30_000);

// ssh leads no process group of its own, so a signal to the parent alone has to end it by pid.
const signalled = ["rpc", "sdk", "ordinary"].flatMap((site) => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [site, signal] as const));
posix.each(signalled)("%s: %s to the parent ends an ssh client", async (site, signal) => {
	const { command, out } = fakeSsh(`${site}-${signal}`, `echo $$ >"$out.tmp"; mv "$out.tmp" "$out"; exec sleep 30`);
	const owner = Bun.spawn([process.execPath, "-e", program, command, site], { stdout: "ignore", stderr: "ignore" });
	const running = (pid: number) => {
		const state = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
		return state !== "" && !state.startsWith("Z");
	};
	let pid = 0;
	try {
		await until(() => existsSync(out));
		pid = Number(readFileSync(out, "utf8"));
		owner.kill(signal);
		await owner.exited;
		await until(() => !running(pid));
		expect(running(pid)).toBe(false);
		expect(owner.signalCode).toBe(signal);
	} finally {
		owner.kill("SIGKILL");
		if (pid > 0 && running(pid)) process.kill(pid, "SIGKILL");
	}
}, 15_000);
