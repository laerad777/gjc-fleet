import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Real CLI processes on temporary synthetic databases: argument refusals must exit 1 with one public
// JSON line on stderr and nothing on stdout, and must never hang or leave side effects behind.
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDb() {
	const dir = mkdtempSync(join(tmpdir(), "fleet-cli-edge-"));
	dirs.push(dir);
	return join(dir, "fleet.sqlite");
}

/** Runs the CLI; a process still alive after `limitMs` is killed and reported as hung. The watchdog is a
 * real timer on purpose: the subject is a separate process (fake timers cannot reach it) and the defect
 * under test is that it never exits; on success the timer is cleared and adds no delay. */
async function cli(args: string[], limitMs = 15_000) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
		env: { ...process.env, GJC_SDK_BROKER_AUTOSTART: "0" },
	});
	let hung = false;
	const timer = setTimeout(() => {
		hung = true;
		child.kill("SIGKILL");
	}, limitMs);
	const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	clearTimeout(timer);
	return { exit, stdout, stderr, hung };
}
const refused = (error: string) => ({ exit: 1, stdout: "", stderr: `${JSON.stringify({ ok: false, error })}\n`, hung: false });

test("an unknown command is refused before the database is created", async () => {
	for (const command of ["bogus", "tsks", "명령 with space"]) {
		const db = tempDb();
		expect({ command, ...(await cli(["--db", db, command, "x"])) }).toEqual({ command, ...refused("unknown_command_use_help") });
		expect({ command, created: existsSync(db) }).toEqual({ command, created: false });
	}
});

test("ui refuses unknown, missing, duplicate and malformed options before binding, and exits", async () => {
	const db = tempDb();
	for (const options of [
		["--prot", "0", "--no-probe"],
		["--port", "--no-probe"],
		["--port"],
		["--port", "", "--no-probe"],
		["--port", "abc", "--no-probe"],
		["--port", "65536", "--no-probe"],
		["--port", "-1", "--no-probe"],
		["--port", "1.5", "--no-probe"],
		["--port", "0", "--port", "0", "--no-probe"],
		["--host", "--no-probe", "--port", "0"],
		["--host", "", "--port", "0", "--no-probe"],
		["--port", "0", "--no-probe", "--no-probe"],
		["--port", "0", "--no-probe", "extra"],
	]) {
		expect({ options, ...(await cli(["--db", db, "ui", ...options])) }).toEqual({ options, ...refused("usage_ui") });
	}
}, 120_000);

test("ui exits with an error instead of hanging when the server cannot bind", async () => {
	const busy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("busy") });
	try {
		const run = await cli(["--db", tempDb(), "ui", "--port", String(busy.port), "--no-probe"]);
		expect(run).toEqual(refused("operation_failed"));
	} finally {
		busy.stop(true);
	}
}, 30_000);

test("fixed usage codes of queue reconsider, workunits and deliverable reach stderr, not operation_failed", async () => {
	const db = tempDb();
	const sha = "a".repeat(64);
	const legacy = (overrides: Record<string, string>) => {
		const flags: Record<string, string> = { "--legacy-report": "report.md", "--sha256": sha, "--role": "review", "--actor": "op", "--reason": "why", ...overrides };
		return ["deliverable", "T1", ...Object.entries(flags).flat()];
	};
	for (const [args, error] of [
		[["queue", "reconsider", "abc"], "queue_limit_1_to_100"],
		[["queue", "reconsider", "0"], "queue_limit_1_to_100"],
		[["queue", "reconsider", "101"], "queue_limit_1_to_100"],
		[["workunits", "bogus"], "usage_workunits_status_enable_disable_--reason_TEXT"],
		[["workunits", "enable", "--reason", ""], "usage_workunits_status_enable_disable_--reason_TEXT"],
		[legacy({ "--role": "bad" }), "deliverable_role_review_or_report_required"],
		[legacy({ "--sha256": "XYZ" }), "deliverable_sha256_hex_required"],
		[legacy({ "--actor": " " }), "deliverable_actor_1_to_200_printable_characters"],
		[legacy({ "--reason": "r".repeat(1001) }), "deliverable_reason_1_to_1000_printable_characters"],
	] as const) {
		expect({ args, ...(await cli(["--db", db, "--resources", "none.json", ...args])) }).toEqual({ args, ...refused(error) });
	}
}, 120_000);
