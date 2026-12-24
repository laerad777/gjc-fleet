import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "signal-tree-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// The repository probe runs Git only for an existing canonical directory.
mkdirSync(join(dir, "repo"));

/** One call in flight through `site`, on a child that has a grandchild; neither reads stdin. */
const program = `
import { StdioRpc } from ${JSON.stringify(resolve("src/rpc.ts"))};
import { probeNode } from ${JSON.stringify(resolve("src/dashboard.ts"))};
import { discover, probeRegistration } from ${JSON.stringify(resolve("src/onboarding.ts"))};
const [command, site] = process.argv.slice(-2);
const value = {
	node: { id: "synthetic", os: process.platform, arch: process.arch, roots: { repo: ${JSON.stringify(join(dir, "repo"))} }, workspaceRoot: ${JSON.stringify(join(dir, "work"))}, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["configured"], transport: { command: "/usr/bin/true", args: [] }, operations: [] },
	physicalHostId: "physical-1",
	authenticatedTransport: true,
	paths: { executable: command, bun: site === "gitProbe" ? "/usr/bin/true" : command, git: site === "gitProbe" ? command : "/usr/bin/git", helper: command },
	source: { repoId: "repo", baseCommit: "a".repeat(40) },
	discovery: { command, args: [] },
};
if (site === "rpc") await new StdioRpc(command).request("ping", {}, 25000);
if (site === "probeNode") await probeNode({ id: "synthetic", os: "linux", sdkTransport: { command, args: [] } });
if (site === "probeRegistration" || site === "gitProbe") await probeRegistration(value);
if (site === "discover") await discover(value);
`;

/** Exists and is not a zombie waiting for its parent. */
const running = (pid: number) => {
	const state = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
	return state !== "" && !state.startsWith("Z");
};

// Real processes and signals: nothing here runs on a clock the test could fake, so it polls.
const cases = ["rpc", "probeNode", "probeRegistration", "gitProbe", "discover"].flatMap((site) =>
	(["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => [site, signal] as const),
);
test.skipIf(process.platform === "win32").each(cases)("%s: %s to the parent leaves no child or grandchild", async (site, signal) => {
	const command = join(dir, `${site}-${signal}.sh`);
	const file = command + ".pids";
	const publish = (pids: string) => `echo "${pids}" > '${file}.tmp'\nmv '${file}.tmp' '${file}'`;
	// Git probes are not group leaders (`spawnGit`), so only the Git process itself is theirs to end.
	writeFileSync(command, site === "gitProbe" ? `#!/bin/sh\n[ "$1" = --version ] && exit 0\n${publish("$$")}\nexec sleep 30\n` : `#!/bin/sh\nsleep 30 &\n${publish("$$ $!")}\nwait\n`);
	chmodSync(command, 0o755);
	const owner = Bun.spawn([process.execPath, "-e", program, command, site], { stdout: "ignore", stderr: "ignore" });
	let pids: number[] = [];
	try {
		for (let wait = 0; wait < 300 && !existsSync(file); wait++) await Bun.sleep(10);
		pids = readFileSync(file, "utf8").trim().split(" ").map(Number);
		owner.kill(signal);
		await owner.exited;
		for (let wait = 0; wait < 100 && pids.some(running); wait++) await Bun.sleep(10);
		expect(pids.filter(running)).toEqual([]);
		expect(owner.signalCode).toBe(signal);
	} finally {
		owner.kill("SIGKILL");
		for (const pid of pids.filter(running)) process.kill(pid, "SIGKILL");
	}
}, 15_000);
