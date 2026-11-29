import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FleetStore } from "../src/store";

// `watch --all-active` bounds its --interval (10..60000 ms, invalid_watch_bounds); plain `watch TASK_ID`
// must refuse the same malformed or out-of-bounds values instead of busy-looping a live node read.
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function cli(db: string, ...args: string[]) {
	const child = Bun.spawn([process.execPath, CLI, "--db", db, ...args], {
		cwd: join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exit, stdout, stderr };
}

// An archived (terminal) task: the watch loop exits after one pass, so the refusal is what is asserted,
// never a hang. On an active task an accepted "--interval 0" would spin fleet.inspect with no delay.
function archivedTask() {
	const dir = mkdtempSync(join(tmpdir(), "fleet-cli-watch-"));
	dirs.push(dir);
	const db = join(dir, "fleet.sqlite");
	const store = new FleetStore(db);
	const task = store.submit({
		schemaVersion: 1,
		key: "watch-bounds",
		caller: "controlled-cli-watch",
		repoId: "repo",
		baseCommit: "a".repeat(40),
		prompt: "Controlled",
		required: {},
	});
	store.withdrawQueued(task.id, "done", "operator");
	store.close();
	return { db, id: task.id };
}

test("CLI watch TASK_ID refuses malformed or out-of-bounds --interval like watch --all-active", async () => {
	const { db, id } = archivedTask();
	for (const extra of [["--interval", "abc"], ["--interval", "0"], ["--interval", "5"], ["--interval", "-50"], ["--interval", "60001"], ["--interval", "1.5"], ["--interval"], ["--interval", ""],
		// Each occurrence is validated as consumed: an invalid value is refused even when a
		// later valid --interval would otherwise override it.
		["--interval", "--interval", "10", "--interval", "2000"], ["--interval", "5", "--interval", "2000"], ["--interval", "abc", "--interval", "2000"], ["--interval", "", "--interval", "2000"]]) {
		const run = await cli(db, "watch", id, ...extra);
		expect({ extra, exit: run.exit, stderr: run.stderr.trim() }).toEqual({
			extra,
			exit: 1,
			stderr: JSON.stringify({ ok: false, error: "invalid_watch_bounds" }),
		});
	}
});

test("CLI watch TASK_ID still accepts an in-bounds --interval and the default", async () => {
	const { db, id } = archivedTask();
	for (const extra of [[], ["--interval", "10"], ["--interval", "2000"], ["--interval", "60000"]]) {
		const run = await cli(db, "watch", id, ...extra);
		expect({ extra, exit: run.exit, stderr: run.stderr }).toEqual({ extra, exit: 0, stderr: "" });
		expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!).phase).toBe("archived");
	}
});
