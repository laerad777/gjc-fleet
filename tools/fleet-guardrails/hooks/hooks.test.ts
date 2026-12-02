import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { localEnvironment, processEvent, runCheck } from "./gate.ts";
import { regenerateManifest, sha256 } from "./integrity.ts";
import { attempts } from "./offline-test.ts";
import { decide, enforcementMode, recordDefect, runFixture, validateRules } from "./rules.ts";
import { json } from "./storage.ts";
import { protectWorktree } from "./worktree.ts";

const roots: string[] = [];
function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "wave1-hooks-"));
	roots.push(root);
	return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
afterAll(() => expect(attempts).toBe(0));

const preload = join(import.meta.dir, "offline-test.ts");
const entry = join(import.meta.dir, "cli.ts");
function cli(input: unknown, ...args: string[]) {
	const run = spawnSync(process.execPath, ["--no-env-file", "--preload", preload, entry, ...args], {
		input: JSON.stringify(input), encoding: "utf8", env: localEnvironment(), timeout: 6_000, windowsHide: true,
	});
	if (run.error) throw run.error;
	return run;
}

function save(path: string, value: unknown): string {
	writeFileSync(path, JSON.stringify(value));
	return path;
}

test("timeout, exit 1, crash and invalid success are all blocked", () => {
	const run = (code: string, timeout = 2_000) => runCheck(["--preload", preload, "-e", code], "", timeout);
	expect(run('console.log(JSON.stringify({reason:""}))')).toEqual({ blocked: false, reason: "" });
	// The parent must kill a real hung process; fake JS timers cannot drive spawnSync's OS deadline.
	expect(run("setInterval(() => {}, 1000)", 350)).toEqual({ blocked: true, reason: "check timed out" });
	expect(run("process.exit(1)")).toEqual({ blocked: true, reason: "check exited with status 1" });
	expect(run('process.kill(process.pid, "SIGKILL")').blocked).toBe(true);
	expect(run('console.log("not a decision")').blocked).toBe(true);
});

test("duplicate preserves denial, skips action, tolerates corrupt JSONL, and keys by all three fields", () => {
	const store = join(scratch(), "receipts.jsonl");
	const damaged = 'not-json\n{"source":';
	writeFileSync(store, damaged);
	const key = { source: "host", event_id: "sample", rule_version: "v1" };
	const verdict = { blocked: true, reason: "denied" };
	const original = processEvent(store, key, "session", () => verdict);
	expect(original).toEqual({ outcome: "processed", verdict });
	const once = readFileSync(store, "utf8");
	expect(once.startsWith(`${damaged}\n`)).toBe(true);
	expect(processEvent(store, key, "session", () => { throw new Error("ran twice"); })).toEqual({ outcome: "duplicate", verdict });
	expect(readFileSync(store, "utf8")).toBe(once);
	for (const distinct of [{ ...key, source: "other" }, { ...key, event_id: "other" }, { ...key, rule_version: "v2" }]) {
		expect(processEvent(store, distinct, "session", () => verdict).outcome).toBe("processed");
	}
	mkdirSync(`${store}.lock`);
	expect(() => processEvent(store, key, "session", () => { throw new Error("lock ignored"); })).toThrow(/EEXIST/);
});

test("manifest verify rejects missing, unlisted and tampered files; explicit regeneration prints diff", () => {
	const root = scratch();
	const hook = join(root, "hook.ts");
	const manifest = join(root, "manifest.json");
	writeFileSync(hook, "// original\n");
	expect(regenerateManifest(manifest, ["hook.ts"])[0]).toMatch(/^\+ hook\.ts [a-f0-9]{64}$/);
	expect(cli({}, "verify-manifest", manifest, "hook.ts").status).toBe(0);
	const unlisted = cli({}, "verify-manifest", manifest, "not-listed.ts");
	expect(unlisted.status).toBe(2);
	expect(unlisted.stderr).toContain("not allowlisted");
	writeFileSync(hook, "// modified\n");
	const tampered = cli({}, "verify-manifest", manifest, "hook.ts");
	expect(tampered.status).toBe(2);
	expect(tampered.stderr).toContain("sha256 mismatch");
	const approved = cli({}, "regenerate-manifest", manifest, "hook.ts");
	expect(approved.stdout).toMatch(/^- hook\.ts .+\r?\n\+ hook\.ts /);
	rmSync(hook);
	const missing = cli({}, "verify-manifest", manifest, "hook.ts");
	expect(missing.status).toBe(2);
	expect(missing.stderr).toContain("missing or non-regular hook");
});

test("completion observes by default, enforces two attempts, and independently honors stop_hook_active", () => {
	const root = scratch();
	const state = save(join(root, "state.json"), { session_id: "s", leftoverPaths: ["tmp/item"], retainedSessions: ["session-b"] });
	const mode = save(join(root, "mode.json"), { mode: "enforce", switchedAt: "2026-11-01" });
	const receipts = join(root, "receipts.jsonl");
	const run = (id: string, enforced = true, input = { session_id: "s", stop_hook_active: false }) => cli(input, "run", "completion",
		receipts, "Stop", id, enforced ? "enforce-v1" : "observe-v1", "stderr", state, ...(enforced ? [mode] : []));
	const observed = run("observe", false);
	expect(observed.status).toBe(0);
	expect(observed.stderr).toContain("would-block");
	const active = run("active", true, { session_id: "other", stop_hook_active: true });
	expect(active.status).toBe(0);
	expect(active.stderr).toContain("loop guard");
	const first = run("first");
	expect(first.status).toBe(2);
	expect(first.stderr).toContain("tests were not run");
	expect(first.stderr).toContain("leftover paths remain");
	expect(first.stderr).toContain("retained sessions remain");
	const duplicate = run("first");
	expect(duplicate.status).toBe(2);
	expect(duplicate.stderr).toContain("duplicate");
	expect(run("second").status).toBe(2);
	const third = run("third");
	expect(third.status).toBe(0);
	expect(third.stderr).toContain("loop guard");
});

test("TaskCompleted denies missing/incomplete evidence, then passes after verification and reclaim", () => {
	const root = scratch();
	const state = join(root, "state.json");
	const mode = save(join(root, "mode.json"), { mode: "enforce", switchedAt: "2026-11-01" });
	const run = (id: string) => cli({ session_id: "s" }, "run", "completion", join(root, "receipts.jsonl"), "TaskCompleted", id, "v1", "json", state, mode);
	expect(JSON.parse(run("missing").stdout)).toMatchObject({ decision: "block", reason: expect.stringContaining("missing or invalid") });
	save(state, { session_id: "s", testEvidence: { command: "bun test", passed: true }, leftoverPaths: [], retainedSessions: [] });
	expect(JSON.parse(run("incomplete").stdout)).toMatchObject({ decision: "block", reason: expect.stringContaining("incomplete") });
	// A fresh session must pass on evidence after one block, not via the two-block loop guard.
	const verify = (id: string) => cli({ session_id: "verified" }, "run", "completion", join(root, "receipts.jsonl"), "TaskCompleted", id, "v1", "stderr", state, mode);
	save(state, { session_id: "verified", testEvidence: { command: "bun test", resultRef: "receipt-1", passed: true }, leftoverPaths: ["tmp/item"], retainedSessions: [] });
	expect(verify("before-reclaim").status).toBe(2);
	save(state, { session_id: "verified", testEvidence: { command: "bun test", resultRef: "receipt-1", passed: true }, leftoverPaths: [], retainedSessions: [] });
	const good = verify("after-reclaim");
	expect(good.status).toBe(0);
	expect(good.stderr).toBe("");
});

const allow = { pattern: ["sample"], decision: "allow", match: [["sample", "read"]], not_match: [["other"]] };
const prompt = { pattern: ["sample", ["write", "delete"]], decision: "prompt", match: [["sample", "write"]], not_match: [["sample", "read"]] };
const forbidden = { pattern: ["sample", "delete", "all"], decision: "forbidden", match: [["sample", "delete", "all"]], not_match: [["sample", "delete"]] };
const policy = { prefix_rule: [allow, prompt, forbidden], author: "Author", rule_version: "v1", shadowSince: "2020-01-01" };
const approval = { approver: "Reviewer", rule_version: "v1", rulesSha256: sha256(Buffer.from(JSON.stringify(validateRules(policy)))), approvedAt: "2020-01-08" };

test("prefix decisions use argv alternatives and strongest precedence in either order", () => {
	for (const rules of [policy.prefix_rule, [...policy.prefix_rule].reverse()]) {
		const checked = validateRules({ prefix_rule: rules });
		expect(decide(checked, ["sample", "delete", "all", "extra"])).toBe("forbidden");
		expect(decide(checked, ["sample", "write"])).toBe("prompt");
		expect(decide(checked, ["sample", "read"])).toBe("allow");
		expect(decide(checked, ["other"])).toBeNull();
	}
	expect(() => validateRules({ prefix_rule: [{ ...allow, match: [["other"]] }] })).toThrow("match example did not match");
	expect(() => validateRules({ prefix_rule: [{ ...allow, not_match: [["sample"]] }] })).toThrow("not_match example matched");
});

test("enforcement requires an independent, timely, content-bound approval", () => {
	const week = Date.parse("2020-01-08");
	expect(enforcementMode(policy, approval, week)).toBe("enforce");
	expect(enforcementMode(policy, { ...approval, approver: " author " }, week)).toBe("shadow");
	expect(enforcementMode(policy, approval, week - 1)).toBe("shadow");
	expect(enforcementMode(policy, { ...approval, approvedAt: "2020-01-07" }, week)).toBe("shadow");
	expect(enforcementMode({ ...policy, prefix_rule: [allow] }, approval, week)).toBe("shadow");
	expect(enforcementMode(policy, undefined, week)).toBe("shadow");
});

test("fixed prefix invocation emits JSON denial; shadow emits only a warning", () => {
	const root = scratch();
	const policyPath = save(join(root, "policy.json"), policy);
	const approvalPath = save(join(root, "approval.json"), approval);
	const run = (id: string, approval: string) => cli({ argv: ["sample", "delete", "all"] }, "run", "prefix", join(root, "receipts.jsonl"), "PreToolUse", id, "v1", "json", policyPath, approval);
	const enforced = run("enforced", approvalPath);
	expect(enforced.status).toBe(0);
	expect(JSON.parse(enforced.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "prefix_rule decision: forbidden" } });
	const shadow = run("shadow", "-");
	expect(shadow.status).toBe(0);
	expect(shadow.stdout).toBe("");
	expect(shadow.stderr).toContain("would-block");
});

test("fixture runner distinguishes repaired failures and preserved passes", () => {
	const f = json(join(import.meta.dir, "fixtures.json")) as Record<string, unknown>;
	const sets = json(join(import.meta.dir, "rule-versions.json"));
	expect(runFixture(f, sets)).toEqual({ failToPass: 1, passToPass: 1 });
	expect(() => runFixture({ ...f, affectedVersion: f.fixedVersion, fixedVersion: f.affectedVersion }, sets)).toThrow("failToPass case 1");
	expect(() => runFixture({ ...f, passToPass: [{ argv: ["sample", "write"], expected: "allow" }] }, sets)).toThrow("passToPass case 1");
});

test("the second recurrence proposes promotion once and does not affect other defects", () => {
	const store = join(scratch(), "defects.jsonl");
	expect(recordDefect(store, "one")).toMatchObject({ recurrence: 1, proposal: undefined });
	expect(recordDefect(store, "other").recurrence).toBe(1);
	expect(recordDefect(store, "one")).toMatchObject({ recurrence: 2, proposal: { type: "promotion-proposal", defect_id: "one", stages: ["memory line", "skill/path rule", "hook"] } });
	expect(recordDefect(store, "one")).toMatchObject({ recurrence: 3, proposal: undefined });
});

test("dirty linked worktree preserves binary, staged and untracked changes plus unpushed HEAD", async () => {
	const root = scratch();
	const repo = join(root, "repo");
	const checkout = join(root, "linked checkout");
	const archive = join(root, "archive");
	mkdirSync(repo); mkdirSync(archive);
	function git(cwd: string, ...args: string[]): string {
		const run = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=", ...args], {
			cwd, encoding: "utf8", env: { ...localEnvironment(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0" },
		});
		if (run.error || run.status !== 0) throw new Error(`test Git ${args[0]} failed: ${run.stderr}`);
		return run.stdout.trim();
	}
	git(repo, "init", "-q", "-b", "fixture");
	writeFileSync(join(repo, "tracked.bin"), Buffer.from([0, 1]));
	git(repo, "add", "."); git(repo, "commit", "-qm", "base");
	git(repo, "update-ref", "refs/remotes/sample/fixture", "HEAD");
	git(repo, "worktree", "add", "-qb", "slot", checkout);
	expect(await protectWorktree(checkout, archive)).toEqual({ outcome: "clean" });
	await expect(protectWorktree(checkout, checkout)).rejects.toThrow("outside the worktree");
	git(checkout, "commit", "-qm", "unpushed", "--allow-empty");
	const head = git(checkout, "rev-parse", "HEAD");
	writeFileSync(join(checkout, "tracked.bin"), Buffer.from([0, 2]));
	git(checkout, "add", "tracked.bin");
	const binary = Buffer.from([0, 3]);
	writeFileSync(join(checkout, "tracked.bin"), binary);
	writeFileSync(join(checkout, "new file.txt"), "untracked fixture\n");
	const before = git(checkout, "status", "--porcelain");
	const result = await protectWorktree(checkout, archive);
	if (result.outcome !== "snapshot-verified") throw new Error("expected snapshot");
	const tarBytes = readFileSync(join(result.snapshot, "dirty.tar"));
	expect(result.checksums["dirty.tar"]).toBe(sha256(tarBytes));
	const files = await new Bun.Archive(tarBytes).files();
	expect(Buffer.from(await files.get("files/tracked.bin")!.arrayBuffer())).toEqual(binary);
	expect(await files.get("files/new file.txt")!.text()).toBe("untracked fixture\n");
	expect(await files.get("index.patch")!.text()).toContain("GIT binary patch");
	const bundle = join(result.snapshot, "unpushed.bundle");
	expect(result.checksums["unpushed.bundle"]).toBe(sha256(readFileSync(bundle)));
	expect(git(checkout, "bundle", "list-heads", bundle)).toBe(`${head} HEAD`);
	expect(git(checkout, "status", "--porcelain")).toBe(before);
}, 15_000);
