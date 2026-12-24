// Windows never ends children with their parent, and once a process has exited no parent link leads
// to what it started. A deadline must still end those descendants: they hold the inherited pipes.
// Real processes and real timers on purpose: process exit is OS state with no event to await.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { listSession } from "../src/execution";
import { Fleet } from "../src/index";
import { oneShot } from "../src/node";
import { runProgressCommand } from "../src/progress";
import { FleetStore } from "../src/store";
import { run } from "../src/workspace";

const windowsOnly = test.skipIf(process.platform !== "win32");
const fixture = join(import.meta.dir, "fixtures", "orphaning-root.ts");
/** Outlives every deadline below, so a leaked one is still there to be seen. */
const LIFETIME_MS = 60_000;

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Runs `body`, then requires the descendant it recorded in `pidFile` to be gone. */
async function expectDescendantEnded(body: (pidFile: string, dir: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "fleet-orphan-"));
	const pidFile = join(dir, "descendant.pid");
	let pid = 0;
	try {
		await body(pidFile, dir);
		pid = Number(readFileSync(pidFile, "utf8"));
		for (let wait = 0; wait < 100 && alive(pid); wait++) await Bun.sleep(20);
		expect(alive(pid)).toBe(false);
	} finally {
		if (pid && alive(pid)) process.kill(pid);
		rmSync(dir, { recursive: true, force: true });
	}
}

/** argv of a root that leaves a descendant on its pipes and exits at once. */
const exitedRoot = (pidFile: string) => [process.execPath, fixture, pidFile, "exit", String(LIFETIME_MS)];

windowsOnly("run(): an exited root's descendant is ended and the cut output is no success", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const result = await run(exitedRoot(pidFile), dir, 4096, undefined, 1500);
		expect(result).toMatchObject({ exit: 124, stdout: "out\n" });
	});
}, 20_000);

windowsOnly("run(): a descendant of an intermediate process that has exited is ended", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const root = join(dir, "root.js");
		writeFileSync(root, `Bun.spawn(${JSON.stringify(exitedRoot(pidFile))}, { stdio: ["ignore", "inherit", "inherit"] }); setInterval(() => {}, 1000);`);
		const result = await run([process.execPath, root], dir, 4096, undefined, 1500);
		expect(result.exit).not.toBe(0);
		expect(result.stdout).toBe("out\n");
	});
}, 20_000);

windowsOnly("public SDK call: an exited transport's descendant is ended at the deadline", async () => {
	await expectDescendantEnded(async (pidFile) => {
		const [command, ...args] = exitedRoot(pidFile);
		const node = { os: process.platform, sdkTransport: { command, args } } as unknown as NodeConfig;
		await expect(listSession(node, "s1")).rejects.toThrow("execution_query_timeout");
	});
}, 30_000);

windowsOnly("node helper call: an exited helper's descendant is ended at the deadline", async () => {
	await expectDescendantEnded(async (pidFile) => {
		const [command, ...args] = exitedRoot(pidFile);
		await expect(oneShot(command!, args, {}, 1500)).rejects.toThrow("node_timeout");
	});
}, 20_000);

windowsOnly("progress read: an exited root's descendant is ended at the deadline", async () => {
	await expectDescendantEnded(async (pidFile) => {
		await expect(runProgressCommand(exitedRoot(pidFile), 1500)).rejects.toThrow("progress_timeout");
	});
}, 20_000);

windowsOnly("archive session query: an exited transport's descendant is ended at the deadline", async () => {
	await expectDescendantEnded(async (pidFile, dir) => {
		const store = new FleetStore(join(dir, "fleet.db"));
		try {
			const fleet = new Fleet(store);
			const observe = (fleet as unknown as { archiveObservation(task: unknown, request: object): Promise<object> }).archiveObservation.bind(fleet);
			const [command, ...args] = exitedRoot(pidFile);
			const registered = { id: "n", os: "win32", sdkTransport: { command, args } };
			Object.defineProperty(store, "nodes", { value: () => [registered] });
			await expect(observe({ nodeId: "n", nodeSnapshot: registered }, {})).rejects.toThrow("timed out");
		} finally {
			store.close();
		}
	});
}, 60_000);
