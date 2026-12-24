import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { probeNode } from "../src/dashboard";

// The version probe has a 12 s deadline. The command exits at once and leaves a child holding its stdout.
test.skipIf(process.platform === "win32")("a probe ends at its deadline while a descendant holds the pipe", async () => {
	const dir = mkdtempSync(join(tmpdir(), "probe-pipe-"));
	const file = join(dir, "pid");
	const pid = () => (existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0);
	try {
		// Only the fields probeNode reads.
		const node = { id: "synthetic", os: "linux", sdkTransport: { command: "/bin/sh", args: ["-c", `sleep 60 & echo $! > '${file}'; echo 1.0.0`] } };
		const probe = await probeNode(node as unknown as NodeConfig);
		expect(probe.ok).toBe(false);
		expect(probe.error).toBeString();
		// Real time: the killed process is reaped by the system, not by a clock the test controls.
		await Bun.sleep(100);
		expect(() => process.kill(pid(), 0)).toThrow();
	} finally {
		try {
			if (pid() > 0) process.kill(pid(), "SIGKILL");
		} catch {
			/* already ended by the probe */
		}
		rmSync(dir, { recursive: true, force: true });
	}
}, 20_000);
