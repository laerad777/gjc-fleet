// `preflight` must refuse a workspace root that `prepare` would only refuse after creating it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { authorizeInput, previewInput } from "../src/inputs";
import { NodeReplyError, nodeOperation } from "../src/node";
import { run, sha256 } from "../src/workspace";

let dir = "", repo = "", baseCommit = "";
beforeAll(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "fleet-canonical-")));
	repo = join(dir, "repo");
	const git = async (...args: string[]) => {
		const result = await run(["git", "-c", "core.hooksPath=" + join(dir, "no-hooks"), "-c", "commit.gpgsign=false", ...args], dir);
		if (result.exit !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	await git("init", "-q", repo);
	writeFileSync(join(repo, "tracked.txt"), "base\n");
	await git("-C", repo, "add", "tracked.txt");
	await git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
	baseCommit = await git("-C", repo, "rev-parse", "HEAD");
	mkdirSync(join(dir, "real"));
	symlinkSync(join(dir, "real"), join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Workspace roots that name a directory other than by its canonical path; neither exists yet. */
const roots: [string, () => string][] = [
	["below a directory link", () => join(dir, "link", "workspaces")],
	...(process.platform === "win32"
		? ([["with a lower-case drive letter", () => dir[0]!.toLowerCase() + join(dir, "real", "lower").slice(1)]] as [string, () => string][])
		: []),
];

async function refused(workspaceRoot: string, action: "preflight" | "prepare", withObjects: boolean) {
	const node = { id: "node", os: process.platform, arch: process.arch, roots: { repo }, workspaceRoot, maxConcurrency: 1, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: [], operations: [], transport: { command: process.execPath, args: [] } } as unknown as NodeConfig;
	const preview = withObjects ? await previewInput({ repo, repoId: "repo", baseCommit, paths: [], includeObjects: true }) : undefined;
	const inputPackage = preview && authorizeInput(preview, preview.digest, "synthetic test");
	const error = await nodeOperation(node, {
		action,
		input: { taskId: "task", attemptId: "attempt", nodeId: "node", inputDigest: sha256("input"), baseCommit, repoId: "repo", ...(inputPackage ? { inputPackage } : {}) },
	}).then((value) => value, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(NodeReplyError);
	expect((error as NodeReplyError).reply).toMatchObject({ error: "unsafe_path", certainty: "before_send" });
	expect(existsSync(workspaceRoot)).toBe(false);
}

test.each(roots)("a workspace root %s is refused by preflight and prepare before any effect", async (_name, root) => {
	for (const withObjects of [false, true])
		for (const action of ["preflight", "prepare"] as const) await refused(root(), action, withObjects);
}, 60_000);
