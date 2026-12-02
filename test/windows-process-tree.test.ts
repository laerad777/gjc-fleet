// Windows never ends children with their parent. When the spawned root is a launcher (a `.cmd`
// shim run by cmd.exe, Git's `cmd\git.exe`), killing only the root leaves the real program
// running and holding the inherited pipes. Each deadline/teardown below must end the whole tree.
// Real processes and real timers on purpose: process exit is OS state with no event to await,
// and the code under test bounds its work by the platform clock.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readExecution } from "../src/execution";
import { discoverOrdinary } from "../src/ordinary";
import { StdioRpc } from "../src/rpc";
import { run } from "../src/workspace";

const windowsOnly = test.skipIf(process.platform !== "win32");

/**
 * A `.cmd` shim whose Bun grandchild inherits stdin/stdout/stderr. "hung" runs until killed;
 * "stdio-server" exits on stdin EOF like an MCP stdio server.
 */
function launcherShim(grandchild: "hung" | "stdio-server") {
	const dir = mkdtempSync(join(tmpdir(), "fleet-proctree-"));
	const pidFile = join(dir, "grandchild.pid");
	const script = join(dir, "grandchild.js");
	const life = grandchild === "hung"
		? "setInterval(() => {}, 1000);"
		: `process.stdin.on("end", () => process.exit(0)); process.stdin.resume();`;
	writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${life}`);
	const shim = join(dir, "launcher.cmd");
	writeFileSync(shim, `@"${process.execPath}" "${script}"\r\n`);
	return { dir, shim, pidFile };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function grandchildPid(pidFile: string): Promise<number> {
	for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(25);
	return Number(readFileSync(pidFile, "utf8"));
}

/** Runs `body` against a fresh shim, then requires the grandchild to be gone within 3 s. */
async function expectTreeEnded(
	body: (shim: string, dir: string, pidFile: string) => Promise<void>,
	grandchild: "hung" | "stdio-server" = "hung",
) {
	const fixture = launcherShim(grandchild);
	let pid = 0;
	try {
		await body(fixture.shim, fixture.dir, fixture.pidFile);
		pid = await grandchildPid(fixture.pidFile);
		const until = Date.now() + 3000;
		while (alive(pid) && Date.now() < until) await Bun.sleep(50);
		expect(alive(pid)).toBe(false);
	} finally {
		if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
		rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	}
}

windowsOnly("workspace run: the deadline ends a launcher's grandchild that holds stdout", async () => {
	await expectTreeEnded(async (shim, dir) => {
		const started = Date.now();
		const hung = Promise.withResolvers<"hung">();
		const fallback = setTimeout(() => hung.resolve("hung"), 10_000);
		const outcome = await Promise.race([
			run([shim], dir, 1024, undefined, 1000, undefined, undefined, []),
			hung.promise,
		]).finally(() => clearTimeout(fallback));
		expect(outcome).not.toBe("hung");
		if (outcome === "hung") return;
		expect(outcome.exit).not.toBe(0);
		expect(Date.now() - started).toBeLessThan(8000);
	});
}, 20_000);

windowsOnly("StdioRpc close lets a stdio server behind a launcher see EOF and exit", async () => {
	await expectTreeEnded(async (shim, _dir, pidFile) => {
		const rpc = new StdioRpc(shim, [], 5000);
		await grandchildPid(pidFile);
		rpc.close();
	}, "stdio-server");
}, 20_000);

windowsOnly("StdioRpc request timeout ends a launcher's grandchild", async () => {
	await expectTreeEnded(async (shim, _dir, pidFile) => {
		const rpc = new StdioRpc(shim, [], 1000);
		await grandchildPid(pidFile);
		const error = await rpc.request("ping", {}).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "transport_timeout" });
	});
}, 20_000);

windowsOnly("public SDK lookup deadline ends a launcher's grandchild", async () => {
	await expectTreeEnded(async (shim) => {
		const node = { id: "node", os: process.platform, sdkTransport: { command: shim, args: [] } };
		const error = await readExecution(node as never, "session", "command", "turn").catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "execution_query_timeout" });
	});
}, 30_000);

windowsOnly("ordinary observation deadline ends a launcher's grandchild", async () => {
	await expectTreeEnded(async (shim) => {
		const outcome = await discoverOrdinary(
			{ command: shim, args: [] } as never,
			{ sessionId: "session", coordinatorTurnId: "turn", runtimeTurnId: "runtime" } as never,
		);
		expect(outcome).toMatchObject({ status: "unknown", reason: "observation_timeout" });
	});
}, 20_000);
