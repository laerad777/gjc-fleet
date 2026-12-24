import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioRpc } from "../src/rpc";

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
// Real time: what is awaited is the exit of another process, which no fake clock moves.
async function until(done: () => boolean, ms = 3000) {
	for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(10);
	return done();
}

/** A stdio server that starts a helper, records its pid, then runs `then`. */
async function withServer(then: string, act: (rpc: StdioRpc, started: () => Promise<void>) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "rpc-tree-"));
	const file = join(dir, "pid");
	const read = () => (existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0);
	const rpc = new StdioRpc("/bin/sh", ["-c", `sleep 30 >/dev/null 2>&1 & echo $! > "$0"; ${then}`, file]);
	try {
		await act(rpc, async () => expect(await until(() => read() > 0)).toBe(true));
		expect(await until(() => !alive(read()))).toBe(true);
	} finally {
		rpc.close();
		if (read() > 0 && alive(read())) process.kill(read(), "SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
}

const posix = test.skipIf(process.platform === "win32");
posix("a request timeout ends the server's descendants", () =>
	withServer("exec cat >/dev/null", async (rpc, started) => {
		await started();
		await expect(rpc.request("ping", {}, 200)).rejects.toThrow("transport_timeout");
	}));
posix("close ends the server's descendants", () =>
	withServer("exec cat >/dev/null", async (rpc, started) => {
		await started();
		rpc.close();
	}));
posix("a server that exits by itself leaves no descendant behind", () =>
	withServer("exit 0", async (_rpc, started) => {
		await started();
	}));
