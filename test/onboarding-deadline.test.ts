import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discover, probeRegistration, type Registration } from "../src/onboarding";

// Each command exits 0 at once and leaves a child holding its stdout, so only the deadline can end the read.
async function withHolder(run: (value: Registration, holder: string) => Promise<void>) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "onboarding-pipe-")));
	const pids = join(dir, "pids");
	const holder = join(dir, "holder.sh");
	writeFileSync(holder, `#!/bin/sh\nsleep 60 &\necho $! >> '${pids}'\necho '{}'\n`);
	chmodSync(holder, 0o755);
	const value: Registration = {
		node: { id: "synthetic", os: process.platform, arch: process.arch, roots: { repo: join(dir, "repo") }, workspaceRoot: join(dir, "work"), enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["configured"], transport: { command: "/usr/bin/true", args: [] }, operations: [] },
		physicalHostId: "physical-1",
		authenticatedTransport: true,
		paths: { executable: holder, bun: holder, git: "/usr/bin/git", helper: holder },
		source: { repoId: "repo", baseCommit: "a".repeat(40) },
		discovery: { command: holder, args: [] },
	};
	const started = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
	const alive = () =>
		started().filter((pid) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		});
	try {
		await run(value, holder);
		// Real time: the killed processes are reaped by the system, not by a clock the test controls.
		await Bun.sleep(100);
		expect(started().length).toBeGreaterThan(0);
		expect(alive()).toEqual([]);
	} finally {
		for (const pid of alive()) process.kill(pid, "SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
}

const posix = test.skipIf(process.platform === "win32");
posix("the 5 s probe deadline holds while a descendant keeps the pipe", () =>
	withHolder(async (value) => {
		const checks = await probeRegistration(value);
		expect(checks.filter((check) => !check.ok).map((check) => check.code)).toContain("bun_failed");
	}), 15_000);
posix("the 15 s discovery deadline holds while a descendant keeps the pipe", () =>
	withHolder(async (value) => {
		expect((await discover(value)).checks[0]?.code).toBe("discovery_failed");
	}), 25_000);
