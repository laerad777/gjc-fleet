import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let cwd: string;
let db: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "fleet argv "));
	db = join(cwd, "synthetic inventory.sqlite");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function invoke(...args: string[]) {
	const result = Bun.spawnSync([process.execPath, entry, "--db", db, ...args], {
		cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
	});
	return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function expectError(args: string[], error: string) {
	const { exit, stdout, stderr } = invoke(...args);
	expect({ args, exit, stdout, diagnostic: JSON.parse(stderr) }).toEqual({
		args, exit: 1, stdout: "", diagnostic: { ok: false, error },
	});
}

test("help aliases print the same usage and exit table without opening the DB", () => {
	const help = invoke("--help");
	expect(help.exit).toBe(0);
	expect(help.stderr).toBe("");
	expect(help.stdout).toContain("Usage: bun src/cli.ts [--db PATH]");
	expect(help.stdout).toContain("Exit codes of run, run --wait and watch --all-active");
	expect(invoke("help")).toEqual(help);
	expect(invoke()).toEqual(help);
	expect(existsSync(db)).toBe(false);
});

test("node list uses the complete native DB path including spaces", () => {
	const { exit, stdout, stderr } = invoke("node", "list");
	expect({ exit, stderr, nodes: JSON.parse(stdout) }).toEqual({ exit: 0, stderr: "", nodes: [] });
	expect(existsSync(db)).toBe(true);
});

test("unknown commands, unknown filters and absent option values are usage errors on stderr", () => {
	expectError(["no-such-command"], "unknown_command_use_help");
	expectError(["tasks", "--no-such-filter"], "unknown_tasks_filter");
	expectError(["tasks", "--phase"], "tasks_filter_value_required");
	expectError(["--db", "--read-only", "tasks"], "db_path_required");
});

test("batch and individual disposition flags conflict before the batch file is read", () => {
	expectError(["task", "dispose", "--batch", "absent.json", "--as", "discarded"],
		"usage_task_dispose_--batch_FILE_[--actor_NAME]_[--dry-run]");
});

test("a missing disposition option value cannot consume the dry-run switch", () => {
	writeFileSync(join(cwd, "batch.json"), JSON.stringify([{ taskId: "missing", as: "discarded", reason: "fixture" }]));
	expectError(["task", "dispose", "--batch", "batch.json", "--actor", "--dry-run"], "dispose_option_value_required");
});

test("lookup failure is not a successful empty listing", () => {
	expectError(["show", "missing"], "task_not_found");
});
