// A workspace file another process holds open for writing (a leftover dev server's log) cannot be
// read: the reader shares it with no writer. The node's refusal must say which file and why.
import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFailure, NodeReplyError, oneShot } from "../src/node";
import { readWindowsAnchoredFile, type WindowsFileApi } from "../src/windows-reader";
import { prepareWorkspace, run, sha256 } from "../src/workspace";

const windowsOnly = test.skipIf(process.platform !== "win32");
const ERROR_SHARING_VIOLATION = 32;

windowsOnly("collect names the file held open for writing and GetLastError", async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-held-")));
	try {
		const repo = join(dir, "repo");
		const git = async (...args: string[]) => {
			const result = await run(["git", "-c", "core.hooksPath=" + join(dir, "no-hooks"), "-c", "commit.gpgsign=false", ...args], dir);
			if (result.exit !== 0) throw new Error(result.stderr);
			return result.stdout.trim();
		};
		await git("init", "-q", repo);
		writeFileSync(join(repo, "tracked.txt"), "base\n");
		await git("-C", repo, "add", "tracked.txt");
		await git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
		const workspaceRoot = join(dir, "workspaces");
		const identity = await prepareWorkspace({ taskId: "task", attemptId: "attempt", nodeId: "node", inputDigest: sha256("input"), repo, baseCommit: await git("-C", repo, "rev-parse", "HEAD"), workspaceRoot });
		const node = { id: "node", os: process.platform, arch: process.arch, roots: { repo }, workspaceRoot, maxConcurrency: 1, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: [], operations: [], transport: { command: process.execPath, args: [] } };
		const config = join(dir, "config.json");
		writeFileSync(config, JSON.stringify(node));
		const held = openSync(join(identity.path, "server.log"), "w");
		try {
			const error = await oneShot(process.execPath, [join(import.meta.dir, "../src/node.ts"), config], { action: "collect", identity }).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(NodeReplyError);
			expect((error as NodeReplyError).reply).toEqual({
				ok: false,
				error: "unsafe_path",
				detail: "unsafe_entry",
				certainty: "unknown",
				path: "server.log",
				win32Error: ERROR_SHARING_VIOLATION,
			});
		} finally {
			closeSync(held);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

// Controlled handles, no Windows API: the file changes between the two looks of the reader.
test("a file that changed while it was read is named in an unsafe_path reply, not an internal one", async () => {
	let looks = 0;
	const info = { volume: 1, fileId: "f", links: 1, mode: 0o644 };
	const api: WindowsFileApi = {
		open: (_path, directory) => (directory ? 1n : 2n),
		info: (handle) => (handle === 1n ? { ...info, attributes: 0x10, size: 0, writeTime: "0" } : { ...info, attributes: 0, size: 1, writeTime: String(looks++) }),
		path: (handle) => (handle === 1n ? String.raw`C:\owned` : String.raw`C:\owned\out\server.log`),
		read: () => Buffer.from("x"),
		close() {},
	};
	let error: unknown;
	try {
		readWindowsAnchoredFile(String.raw`C:\owned`, ["out", "server.log"], 16, api);
	} catch (caught) {
		error = caught;
	}
	expect(await nodeFailure(error, "unknown")).toEqual({ ok: false, error: "unsafe_path", detail: "unsafe_entry", certainty: "unknown", path: "out/server.log" });
});
