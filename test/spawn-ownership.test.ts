// Every child Fleet starts is owned where it is started, so a deadline, a cancel and the end of this
// process also reach what the child started. Real processes and real timers on purpose: process exit
// is OS state with no event to await.
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { startResourceStreams, probeNode } from "../src/dashboard";
import { discover } from "../src/onboarding";
import { discoverOrdinary } from "../src/ordinary";
import { StdioRpc } from "../src/rpc";
import { endsItsOwn, forceKillTree, spawnTrusted } from "../src/spawn";
import { run } from "../src/workspace";

const root = resolve(import.meta.dir, "..");
const fixture = join(import.meta.dir, "fixtures", "orphaning-root.ts");
const posix = process.platform !== "win32";
/** Outlives every deadline below, so a leaked one is still there to be seen. */
const LIFETIME_MS = 90_000;
/** argv of a root that records the descendant it starts on its pipes, then exits or hangs. */
const tree = (pidFile: string, shape: "exit" | "hang") => [process.execPath, fixture, pidFile, shape, String(LIFETIME_MS)];
const shapes = ["exit", "hang"] as const;

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// A killed descendant that nothing has reaped yet is gone for this purpose.
	if (process.platform === "linux") {
		try {
			return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch {
			return false;
		}
	}
	return true;
}

async function until(done: () => boolean, ms = 10_000): Promise<boolean> {
	for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(20);
	return done();
}

const recorded = (pidFile: string) => {
	try {
		return Number(readFileSync(pidFile, "utf8"));
	} catch {
		return 0;
	}
};

/** Runs `body`, then requires the descendant it recorded in `pidFile` to be gone. */
async function expectDescendantEnded(body: (pidFile: string, dir: string) => Promise<unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "fleet-owned-"));
	const pidFile = join(dir, "descendant.pid");
	try {
		await body(pidFile, dir);
		const pid = recorded(pidFile);
		expect(pid).toBeGreaterThan(0);
		expect(await until(() => !alive(pid), 3000)).toBe(true);
	} finally {
		const pid = recorded(pidFile);
		if (pid && alive(pid)) process.kill(pid, "SIGKILL");
		// Windows releases a killed process's working directory a moment after it has gone.
		await until(() => {
			try {
				rmSync(dir, { recursive: true, force: true });
				return true;
			} catch {
				return false;
			}
		});
	}
}

/**
 * Where a child may be started. `src/spawn.ts` is the one place; the scripts below are developer and
 * verification tools that start their own, with the number of sites each has, so a new one fails too.
 */
const OUTSIDE_THE_ONE_PLACE: Record<string, number> = {
	"scripts/bench-scheduler.ts": 1,
	"scripts/candidate-package.ts": 3,
	"scripts/release-probe-readonly.ts": 1,
	"scripts/windows-test-shards.ts": 1,
};
const START = /\bBun\s*\.\s*(?:spawn|spawnSync)\s*(?:<[^()]*>)?\(|\bBun\s*\.\s*\$|["'](?:node:)?child_process["']|import\s*\{[^}]*(?<![\w$.])(?:spawn|spawnSync|\$)(?![\w$])[^}]*\}\s*from\s*["']bun["']/g;

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? sources(join(dir, entry.name)) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [join(dir, entry.name)] : [],
	);
}

test("no source file starts a child outside src/spawn.ts", () => {
	const found: Record<string, number> = {};
	for (const file of [...sources(join(root, "src")), ...sources(join(root, "scripts"))]) {
		const name = relative(root, file).replaceAll("\\", "/");
		const code = readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
		const count = code.match(START)?.length ?? 0;
		if (count && name !== "src/spawn.ts") found[name] = count;
	}
	expect(found).toEqual(OUTSIDE_THE_ONE_PLACE);
});

test("src/spawn.ts owns every child it starts, except taskkill and the synchronous Git", () => {
	const code = readFileSync(join(root, "src", "spawn.ts"), "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
	const started = code.match(/\b(?:Bun\.spawn|Bun\.spawnSync|nodeSpawn)\(/g)!.length;
	expect(code.match(/return own\(/g)!.length).toBe(started - 2);
});

test.each(shapes)("StdioRpc close ends what a server that will %s started", async (shape) => {
	await expectDescendantEnded(async (pidFile) => {
		const [command, ...args] = tree(pidFile, shape);
		const rpc = new StdioRpc(command!, args);
		expect(await until(() => recorded(pidFile) > 0)).toBe(true);
		if (shape === "exit") await Bun.sleep(500);
		rpc.close();
	});
}, 20_000);

test.each(shapes)("ordinary-session query: the deadline ends what a transport that will %s started", async (shape) => {
	await expectDescendantEnded(async (pidFile) => {
		const [command, ...args] = tree(pidFile, shape);
		await discoverOrdinary({ command: command!, args }, { sessionId: "s1", coordinatorTurnId: "c1", runtimeTurnId: "r1" });
	});
}, 30_000);

test.each(shapes)("dashboard probe: the deadline ends what a transport that will %s started", async (shape) => {
	await expectDescendantEnded(async (pidFile) => {
		const [command, ...args] = tree(pidFile, shape);
		await probeNode({ id: "n", os: process.platform, sdkTransport: { command, args } } as unknown as NodeConfig);
	});
}, 30_000);

test.each(shapes)("onboarding discovery: the deadline ends what a transport that will %s started", async (shape) => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const [command, ...args] = tree(pidFile, shape);
		const result = await discover({
			node: { id: "synthetic", os: process.platform as NodeConfig["os"], arch: process.arch, roots: { repo: join(dir, "repo") }, workspaceRoot: join(dir, "work"), enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["configured"], transport: { command: command!, args: [] }, operations: [] },
			physicalHostId: "physical-1",
			authenticatedTransport: true,
			paths: { executable: command!, bun: command!, git: command!, helper: command! },
			source: { repoId: "repo", baseCommit: "a".repeat(40) },
			discovery: { command: command!, args },
		});
		expect(result.checks.map((check) => check.code)).toEqual(["discovery_failed"]);
	});
}, 40_000);

test.each(shapes)("resource stream: stop ends what a source that will %s started", async (shape) => {
	await expectDescendantEnded(async (pidFile) => {
		const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
		const node = { id: "n" } as NodeConfig;
		const streams = startResourceStreams(() => [node], () => {}, { command: () => ({ argv: tree(pidFile, shape) }) });
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
			// A listener would keep a caller without one of its own alive through Ctrl-C (Windows).
			if (!posix) expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
			if (shape === "exit") await Bun.sleep(500);
		} finally {
			streams.stop();
		}
	});
}, 20_000);

test("run() without a time limit does not wait for ever on what an exited root left", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		expect(await run(tree(pidFile, "exit"), dir, 4096)).toMatchObject({ exit: 124, stdout: "out\n" });
	});
}, 30_000);

test("run() without a time limit: the output limit ends everything", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		await expect(run(tree(pidFile, "hang"), dir, 1)).rejects.toThrow("command_output_limit");
	});
}, 20_000);

// POSIX only: the child signals its parent before that has run another line.
test.skipIf(!posix).each(["rpc", "run"])("%s: a signal that arrives as the child starts leaves no child", async (site) => {
	for (let attempt = 0; attempt < 8; attempt++) {
		await expectDescendantEnded(async (pidFile, dir) => {
			const owner = join(dir, "owner.ts");
			writeFileSync(
				owner,
				`import { StdioRpc } from ${JSON.stringify(resolve(root, "src", "rpc.ts"))};
import { run } from ${JSON.stringify(resolve(root, "src", "workspace.ts"))};
const [site, pidFile] = process.argv.slice(2);
const args = ["-c", 'echo $$ >"$0"; kill -TERM $PPID; exec sleep 30', pidFile];
if (site === "rpc") void new StdioRpc("sh", args).request("ping", {}, 60000).catch(() => {});
else void run(["sh", ...args], ".", 4096);
setInterval(() => {}, 1000);
`,
			);
			const child = Bun.spawn([process.execPath, owner, site, pidFile], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			await child.exited;
			expect(child.signalCode).toBe("SIGTERM");
		});
	}
}, 60_000);

// Fleet's own helpers start Git and verification commands in groups of their own: a SIGKILL of the
// helper's group alone left them running.
const helpers = [
	...(["SIGINT", "SIGTERM", "SIGHUP", "deadline"] as const).map((end) => ["node", end] as const),
	["source", "SIGTERM"],
	["source", "deadline"],
	["discovery", "SIGTERM"],
] as const;
test.skipIf(!posix).each(helpers)("%s helper: %s of the hub ends what the helper runs", async (kind, end) => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const helper = join(dir, "helper.ts");
		writeFileSync(
			helper,
			`import { run } from ${JSON.stringify(resolve(root, "src", "workspace.ts"))};
await run(${JSON.stringify(tree(pidFile, "hang"))}, ".", 4096);
`,
		);
		const owner = join(dir, "owner.ts");
		const from = (file: string) => JSON.stringify(resolve(root, "src", file));
		const args = `process.execPath, [${JSON.stringify(helper)}]`;
		// boundedLocal refuses more than 30 s.
		const deadlineMs = end === "deadline" ? 2000 : 30_000;
		const registration = {
			node: { id: "synthetic", os: process.platform, arch: process.arch, roots: { repo: join(dir, "repo") }, workspaceRoot: join(dir, "work"), enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["configured"], transport: { command: process.execPath, args: [] }, operations: [] },
			physicalHostId: "physical-1",
			authenticatedTransport: true,
			paths: { executable: process.execPath, bun: process.execPath, git: process.execPath, helper: process.execPath },
			source: { repoId: "repo", baseCommit: "a".repeat(40) },
			discovery: { command: process.execPath, args: [helper] },
		};
		const call = {
			node: `import { oneShot } from ${from("node.ts")};\nawait oneShot(${args}, {}, ${deadlineMs}).catch(() => {});`,
			source: `import { boundedLocal } from ${from("source-transfer.ts")};\nawait boundedLocal(${args}, "{}", ${deadlineMs}).catch(() => {});`,
			discovery: `import { discover } from ${from("onboarding.ts")};\nawait discover(${JSON.stringify(registration)});`,
		}[kind];
		writeFileSync(owner, call);
		const child = Bun.spawn([process.execPath, owner], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
			if (end !== "deadline") child.kill(end);
		} finally {
			await child.exited;
		}
		if (end !== "deadline") expect(child.signalCode).toBe(end);
	});
}, 30_000);

// A helper that does not run for a moment (swap, a long synchronous step) still ends its own groups,
// and the hub goes as soon as it has, not after the whole grace.
test.skipIf(!posix).each(["SIGTERM", "deadline"] as const)("node helper that does not run for 0.6 s: %s of the hub ends what it runs", async (end) => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const helper = join(dir, "helper.ts");
		const helperPid = join(dir, "helper.pid");
		// For the deadline the helper blocks itself until 0.6 s after it.
		const block = `while (!existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(10);
Bun.sleepSync(Math.max(0, started + 2600 - Date.now()));`;
		writeFileSync(
			helper,
			`import { existsSync, writeFileSync } from "node:fs";
import { run } from ${JSON.stringify(resolve(root, "src", "workspace.ts"))};
const started = Date.now();
writeFileSync(${JSON.stringify(helperPid)}, String(process.pid));
const running = run(${JSON.stringify(tree(pidFile, "hang"))}, ".", 4096);
${end === "deadline" ? block : ""}
await running;
`,
		);
		const owner = join(dir, "owner.ts");
		writeFileSync(
			owner,
			`import { oneShot } from ${JSON.stringify(resolve(root, "src", "node.ts"))};
await oneShot(process.execPath, [${JSON.stringify(helper)}], {}, ${end === "deadline" ? 2000 : 30_000}).catch(() => {});
`,
		);
		const child = Bun.spawn([process.execPath, owner], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
			if (end === "SIGTERM") {
				process.kill(recorded(helperPid), "SIGSTOP");
				const signalled = Date.now();
				child.kill(end);
				// Real time on purpose: how long the helper's process does not run is what is tested.
				await Bun.sleep(600);
				process.kill(recorded(helperPid), "SIGCONT");
				await child.exited;
				expect(child.signalCode).toBe(end);
				expect(Date.now() - signalled).toBeLessThan(1800);
			}
		} finally {
			await child.exited;
		}
	});
}, 30_000);

/**
 * A helper behind a wrapper shell that does not `exec`: the wrapper goes on SIGTERM at once, while
 * the helper takes 60 ms (a listener of its own) before it ends what it runs. Real time on purpose:
 * it is another process, and how long it has after SIGTERM is what is tested.
 */
function wrappedSlowHelper(dir: string, pidFile: string): [string, string[]] {
	const helper = join(dir, "helper.ts");
	writeFileSync(
		helper,
		`import { run } from ${JSON.stringify(resolve(root, "src", "workspace.ts"))};
process.on("SIGTERM", () => setTimeout(() => process.exit(), 60));
await run(${JSON.stringify(tree(pidFile, "hang"))}, ".", 4096);
`,
	);
	// The second command keeps every sh from replacing itself with the helper.
	return ["/bin/sh", ["-c", '"$0" "$1"; :', process.execPath, helper]];
}

test.skipIf(!posix).each(["SIGTERM", "deadline"] as const)("wrapped node helper: %s of the hub leaves it time to end what it runs", async (end) => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const [command, args] = wrappedSlowHelper(dir, pidFile);
		const owner = join(dir, "owner.ts");
		writeFileSync(
			owner,
			`import { oneShot } from ${JSON.stringify(resolve(root, "src", "node.ts"))};
await oneShot(${JSON.stringify(command)}, ${JSON.stringify(args)}, {}, ${end === "deadline" ? 2000 : 30_000}).catch(() => {});
`,
		);
		const child = Bun.spawn([process.execPath, owner], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
			if (end === "SIGTERM") child.kill(end);
		} finally {
			await child.exited;
		}
		if (end === "SIGTERM") expect(child.signalCode).toBe(end);
	});
}, 30_000);

// Discovery ends its child at the deadline and again once that child has exited.
test.skipIf(!posix)("a second forceKillTree does not take a helper's time to end what it runs", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const [command, args] = wrappedSlowHelper(dir, pidFile);
		using child = spawnTrusted([command, ...args], { stdout: "ignore", stderr: "ignore" });
		endsItsOwn(child);
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
		} finally {
			forceKillTree(child);
			await child.exited;
			forceKillTree(child);
		}
	});
}, 30_000);

// SIGKILL is still to come when the deadline has sent SIGTERM: ending the process must not lose it.
test.skipIf(!posix)("node helper: a hub that exits right after the deadline still ends it", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const owner = join(dir, "owner.ts");
		writeFileSync(
			owner,
			`import { oneShot } from ${JSON.stringify(resolve(root, "src", "node.ts"))};
await oneShot("/bin/sh", ["-c", 'trap "" TERM; echo $$ >"$0"; exec sleep 60', ${JSON.stringify(pidFile)}], {}, 2000).catch(() => {});
process.exit(0);
`,
		);
		await Bun.spawn([process.execPath, owner], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
	});
}, 30_000);

// The owner is a real second process. TERM on POSIX: nothing can run when a process is SIGKILLed.
test.each(["rpc", "ordinary", "probe", "stream", "run"])("%s: a killed parent leaves nothing behind", async (site) => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const owner = join(dir, "owner.ts");
		const from = (file: string) => JSON.stringify(resolve(root, "src", file));
		writeFileSync(
			owner,
			`import { StdioRpc } from ${from("rpc.ts")};
import { discoverOrdinary } from ${from("ordinary.ts")};
import { probeNode, startResourceStreams } from ${from("dashboard.ts")};
import { run } from ${from("workspace.ts")};
const [site, command, ...args] = process.argv.slice(2);
if (site === "rpc") void new StdioRpc(command, args).request("ping", {}, 60000).catch(() => {});
if (site === "ordinary") void discoverOrdinary({ command, args }, { sessionId: "s1", coordinatorTurnId: "c1", runtimeTurnId: "r1" });
if (site === "probe") void probeNode({ id: "n", os: process.platform, sdkTransport: { command, args } });
if (site === "stream") startResourceStreams(() => [{ id: "n" }], () => {}, { command: () => ({ argv: [command, ...args] }) });
if (site === "run") void run([command, ...args], ".", 4096);
setInterval(() => {}, 1000);
`,
		);
		const child = Bun.spawn([process.execPath, owner, site, ...tree(pidFile, "hang")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		try {
			expect(await until(() => recorded(pidFile) > 0)).toBe(true);
		} finally {
			child.kill(posix ? "SIGTERM" : "SIGKILL");
			await child.exited;
		}
	});
}, 30_000);
