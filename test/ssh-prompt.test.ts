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
const [command, site] = process.argv.slice(-2);
if (site === "rpc") await new StdioRpc(command).request("ping", {}, 25000).catch(() => {});
if (site === "probeNode") await probeNode({ id: "synthetic", os: "linux", sdkTransport: { command, args: [] } });
if (site === "sdk") await listSession({ os: "linux", sdkTransport: { command, args: ["synthetic-host", "gjc"] } }, "s1").catch(() => {});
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

posix.each(["rpc", "probeNode", "discover", "sdk"])("%s: ssh can prompt on the caller's terminal", async (site) => {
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

// ssh leads no process group of its own, so a signal to the parent alone has to end it by pid.
const signalled = ["rpc", "sdk"].flatMap((site) => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [site, signal] as const));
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
