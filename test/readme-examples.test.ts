import { afterAll, afterEach, expect, test as bunTest } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { FleetStore } from "../src/store";
import { repositoryFixture } from "./fixtures/coordinator";

const root = resolve(import.meta.dir, "..");
const cli = join(root, "src", "cli.ts");
const readme = readFileSync(join(root, "README.md"), "utf8");
// Fleet CLI examples only: inline code and standalone commands in shell blocks, not CI,
// release scripts, or service-manager installation templates. Never execute a shell.
const examples = [readme, ...readdirSync(join(root, "docs")).filter(n => n.endsWith(".md")).map(n => readFileSync(join(root, "docs", n), "utf8"))]
	.flatMap(text => Array.from(text.matchAll(/(?:^|`)bun src\/cli\.ts ([^`\r\n]+?)(?=`|\r?$)/gm), m => m[1]!.replace(/\s+#.*$/, "").trim()));
const distinct = [...new Set(examples)];
const covered = new Set<string>();
let registered = 0, completed = 0;
function scenario(name: string, check: () => void | Promise<void>, timeout = 30000) {
	registered++;
	bunTest(name, async () => { await check(); completed++; }, timeout);
}
// A filtered run checks only its selected workflows; on a full run, surface new examples
// without an outcome assertion (and don't obscure a failed scenario with a second error).
afterAll(() => { if (completed === registered) expect(distinct.filter(e => !covered.has(e))).toEqual([]); });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(dir = realpathSync(mkdtempSync(join(tmpdir(), "fe-")))) {
	dirs.push(dir);
	mkdirSync(join(dir, ".local"));
	const db = join(dir, ".local", "fleet.sqlite");
	const json = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
	const values: Record<string, string> = { DB: db, EXISTING_DB: db, MATCHING_CAP: "2", "/absolute/own/fleet.sqlite": db,
		NODE_ID: "local", NAME: "operator", TEXT: "fixture reason", SHA: "abcdef0", "clean|not-clean": "clean", ID: "local",
		"/absolute/notes.json": join(dir, "notes.json"), "/absolute/NEW_DIR": join(dir, "export"), GLOB: "*.txt",
		P: "archived", "P[,P]": "archived", S: "my-task", ISO: "2000-01-01T00:00:00Z", "K[,K]": "deployed",
		"deployed[,superseded,review-recorded,discarded]": "deployed,superseded,review-recorded,discarded",
		"/absolute/NEW-task-owned-repository": join(dir, "imported") };
	function exec(example: string, substitutions: Record<string, string> = {}, code = 0) {
		covered.add(example);
		// Expand the optional flag groups once (including repeatable --include/--require).
		const words = example.replace(/\[(--(?:[^\[\]]|\[,\w\])+)\](?:\.\.\.)?/g, "$1").replaceAll("[NODE_ID]", "NODE_ID");
		const vars = { ...values, ...substitutions };
		const tokens = words.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		const args = tokens.map((w, i) => {
			const token = w.replace(/^(["'])(.*)\1$/, "$2");
			if (token === "MS" && tokens[i - 1] === "--lease-ms") return "4000";
			if (Object.hasOwn(vars, token)) return vars[token]!;
			if (isAbsolute(token) || /^[A-Za-z]:/.test(token) || token.split(/[/\\]/).includes("..") || /^[A-Z_]+$/.test(token)) throw Error(`Unbound example token: ${token}`);
			return token;
		});
		// No host probes: the documented submit and reconsider accept recorded resource samples.
		if (args.includes("submit") || args.includes("reconsider")) args.unshift("--resources", join(dir, "samples.json"));
		const proc = Bun.spawnSync([process.execPath, cli, ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000,
			env: { ...process.env, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty-gitconfig"), GJC_SDK_BROKER_AUTOSTART: "0", GJC_CODING_AGENT_DIR: join(dir, "agent") } });
		const stdout = proc.stdout.toString().trim(), stderr = proc.stderr.toString().trim();
		expect({ example, exit: proc.exitCode, diagnostic: proc.exitCode !== code ? stderr || stdout : "" }).toEqual({ example, exit: code, diagnostic: "" });
		return { stdout, stderr, body: () => JSON.parse(stdout || stderr) };
	}
	function run(prefix: string, substitutions?: Record<string, string>, code?: number) {
		const matches = distinct.filter(e => e === prefix || e.startsWith(prefix + " "));
		expect(matches, prefix).toHaveLength(1);
		return exec(matches[0]!, substitutions, code);
	}
	return { dir, db, json, values, exec, run };
}

scenario("README: enable, migrate, check, collect and disable results in documented order", () => {
	const f = fixture();
	const s = new FleetStore(f.db); s.close();
	const block = readme.match(/```sh\r?\n(bun [^\n]* results status [\s\S]+?)\r?\n```/)![1]!;
	const outcomes: Record<string, object> = {
		"results status": { externalisation: "off", externalResults: 0 }, "backup .local/fleet-pre-v3.sqlite": { path: join(f.dir, ".local/fleet-pre-v3.sqlite") },
		"results enable": { enabled: true, oneWayStepTaken: false }, "results disable": { enabled: false },
		"migrate results": { dryRun: true }, "migrate results --apply": { dryRun: false, failed: [] },
		"results check": { missing: [], corrupt: [] }, "results gc": { dryRun: true }, "results gc --apply": { dryRun: false, removed: [] },
	};
	for (const line of block.split(/\r?\n/)) {
		const example = line.replace(/^bun src\/cli\.ts /, "").replace(/\s+#.*$/, "");
		const operation = example.split("--cap 2 ")[1]!.replace(/ --(?:reason|confirm-one-way) .*/, "");
		expect(outcomes[operation], example).toBeDefined();
		expect(f.exec(example).body()).toMatchObject({ ok: true, ...outcomes[operation] });
	}
});

scenario("README: preview, authorize and import only base objects from a synthetic repository", async () => {
	const repo = await repositoryFixture("fleet-examples-input-");
	const f = fixture(repo.dir); f.values.REPO = repo.repo;
	writeFileSync(join(repo.repo, "tracked.txt"), "changed\n");
	f.json(".local/input-request.json", { repo: repo.repo, repoId: "sample", baseCommit: repo.baseCommit, paths: ["tracked.txt"], includeObjects: true });
	expect(f.run("collection-rules").body()).toMatchObject({ ok: true, repository: repo.repo, collectionRules: expect.any(Object) });
	const pending = f.run("input preview").body();
	expect(pending).toMatchObject({ authorized: false, baseCommit: repo.baseCommit, changes: [{ path: "tracked.txt", operation: "modify" }] });
	expect(f.run("input authorize", { ACTUAL_DIGEST: pending.digest }).body()).toMatchObject({ digest: pending.digest, authorized: true });
	expect(f.run("input import").body()).toMatchObject({ ok: true });
	expect(readFileSync(join(f.dir, "imported", "tracked.txt"), "utf8")).toBe("base bytes\n");
	expect(readFileSync(join(repo.repo, "tracked.txt"), "utf8")).toBe("changed\n");
}, 30000);

scenario("README: register an unready node, queue a task, withdraw and restore a snapshot", () => {
	const f = fixture();
	const node = { id: "local", os: process.platform, arch: process.arch, roots: { sample: f.dir }, workspaceRoot: join(f.dir, "work"), enabled: false, draining: false, reachable: false, sdkReady: false, modelReady: false, models: [], operations: [], transport: { command: process.execPath, args: ["-e", "process.exit(17)"] } };
	f.json(".local/node.json", node);
	const task = JSON.parse(readme.match(/```json\s*(\{\s*"schemaVersion"[\s\S]*?)\s*```/)![1]!);
	f.json(".local/task.json", task);
	f.json("samples.json", {});
	expect(f.run("--help").stdout).toContain("Usage: bun src/cli.ts");
	expect(f.run("node add").body()).toEqual({ ok: true });
	expect(f.run("node list").body()).toMatchObject([{ id: "local", enabled: false, sdkReady: false }]);
	expect(f.run("node enable").body()).toEqual({ ok: true });
	expect(f.run("node list").body()).toMatchObject([{ enabled: true, draining: false, sdkReady: false }]);
	expect(f.run("node drain").body()).toEqual({ ok: true });
	expect(f.run("node list").body()).toMatchObject([{ enabled: true, draining: true }]);
	const queued = f.run("--local-node-id local submit", {}, 1).body();
	expect(queued).toMatchObject({ phase: "queued", held: false });
	f.values.TASK_ID = f.values.ORIGINAL_TASK_ID = queued.id;
	expect(f.run("--local-node-id local queue").body()).toMatchObject([{ id: queued.id, phase: "queued" }]);
	expect(f.run("--local-node-id local run", {}, 2).body()).toMatchObject({ taskId: queued.id, exit: 2, outcome: "queued" });
	expect(f.run("show TASK_ID").body()).toMatchObject({ id: queued.id, phase: "queued", placement: { verdict: "unplaceable" } });
	expect(f.run("queue withdraw").body()).toMatchObject({ outcome: "withdrawn", withdrawal: { actor: "operator", reason: "NODEB does not serve example-repo" }, nodeContacted: false });
	expect(f.run("events TASK_ID").body()).toContainEqual(expect.objectContaining({ kind: "withdrawn" }));
	expect(f.run("tasks [--phase", { ID: queued.id }).stdout).toBe("");
	expect(f.run("watch --all-active", { MS: "10", N: "1" }).body()).toMatchObject({ observation: "summary", tasks: {}, exit: 0 });
	expect(f.run("--db .local/fleet.sqlite --cap 2 backup .local/fleet-backup-001.sqlite").body()).toMatchObject({ path: join(f.dir, ".local/fleet-backup-001.sqlite"), ok: true });
	expect(f.run("--db .local/fleet-backup-001.sqlite --cap 2 tasks").body()).toMatchObject([{ id: queued.id, phase: "archived" }]);
	expect(f.run("--db .local/fleet-backup-001.sqlite --cap 2 show").body()).toMatchObject({ id: queued.id, phase: "archived" });
	expect(f.run("--db EXISTING_DB --cap MATCHING_CAP rollback").body()).toMatchObject({ disabled: true, remoteFence: false });
	expect(f.run("--db EXISTING_DB --cap MATCHING_CAP observability").body()).toMatchObject({ scope: "persisted_local_snapshot", gauges: { reserved_slots: 0 } });
	expect(f.run("--read-only --db EXISTING_DB").body()).toMatchObject([{ id: queued.id, phase: "archived" }]);
}, 30000);

scenario("README and daemon guide: status and second-owner refusal without starting a daemon", () => {
	const f = fixture(); const s = new FleetStore(f.db);
	try {
		s.putNode({ id: "local", os: process.platform, arch: process.arch, roots: { sample: f.dir }, workspaceRoot: join(f.dir, "work"), enabled: false, draining: false, reachable: false, sdkReady: false, modelReady: false, models: [], operations: [], transport: { command: process.execPath, args: [] } });
		const status = distinct.filter(e => e.endsWith("daemon status"));
		for (const e of status) expect(f.exec(e, {}, 10).body()).toMatchObject({ ok: true, running: false });
		expect(s.claimDaemonLease({ owner: "fixture", pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }, 60000)).toBe(true);
		for (const e of status) expect(f.exec(e).body()).toMatchObject({ ok: true, running: true });
		for (const e of distinct.filter(e => e.includes(" daemon run ")))
			expect(f.exec(e, { MS: "1000", N: "1" }, 1).body()).toEqual({ ok: false, error: "DAEMON_RUNNING" });
	} finally { s.close(); }
});

scenario("README node-health guard: bootstrap is refused when off and switch changes are audited", () => {
	const f = fixture(); const s = new FleetStore(f.db); s.close();
	f.json("APPROVAL.json", { operator: "operator", reason: "fixture" });
	expect(f.run("node-health show").body()).toMatchObject({ gating: { enabled: false } });
	expect(f.run("node-health gating off").body()).toMatchObject({ unchanged: true });
	expect(f.run("node-health bootstrap", {}, 1).body()).toEqual({ ok: false, error: "node_health_gating_off" });
	expect(f.run("node-health gating on APPROVAL.json").body()).toMatchObject({ forced: false, gating: { enabled: true } });
	expect(f.run("node-health gating on --force").body()).toMatchObject({ forced: true, gating: { enabled: true } });
	expect(f.run("node-health gating off").body()).toMatchObject({ gating: { enabled: false } });
});

scenario("README: each disposition is an operator record, and disposed tasks reject verification", () => {
	const f = fixture(); const seed = Bun.spawnSync([process.execPath, join(import.meta.dir, "fixtures/dispose-seed.ts"), root, f.db, f.dir, "5"], { stdout: "pipe", stderr: "pipe" });
	expect(seed.stderr.toString()).toBe(""); expect(seed.exitCode).toBe(0);
	const ids = JSON.parse(seed.stdout.toString()).ids;
	for (const [i, kind] of ["deployed", "superseded", "review-recorded", "discarded"].entries()) {
		const report = f.run(`task dispose TASK_ID --as ${kind}`, { TASK_ID: ids[`completed-${i}`], OTHER_TASK_ID: ids.queued }).body();
		expect(report).toMatchObject({ ok: true, outcome: "disposed" });
		expect(f.run("show TASK_ID", { TASK_ID: ids[`completed-${i}`] }).body()).toMatchObject({ phase: "archived", disposition: { kind, verifiedByFleet: false } });
	}
	f.json("ITEMS.json", [{ taskId: ids["completed-4"], as: "discarded", reason: "fixture" }]);
	expect(f.run("task dispose --batch").body()).toMatchObject({ ok: true, dryRun: true, total: 1, refused: 0 });
	expect(f.run("tasks --disposition").stdout).toContain("disposed=review-recorded");
	f.json("notes.json", { source: "fixture" });
	expect(f.run("--db /absolute/own/fleet.sqlite task archive", { TASK_ID: ids.failed }).body()).toMatchObject({ phase: "archived", archivedFrom: { phase: "failed" } });
	f.values.TASK_ID = ids.failed;
	expect(f.run("--db /absolute/own/fleet.sqlite task accept-late-receipt", {}, 1).body()).toEqual({ ok: false, error: "ARCHIVED_TASK" });
	f.values.TASK_ID = ids["completed-0"];
	f.json(".local/test-argv.json", [process.execPath, "--version"]);
	expect(f.run("--local-node-id local result", {}, 1).body()).toMatchObject({ error: "ARCHIVED_TASK" });
	expect(f.run("--db .local/fleet.sqlite export TASK_ID", {}, 1).body()).toMatchObject({ code: "ARCHIVED_TASK" });
	expect(existsSync(join(f.dir, "export"))).toBe(false);
	f.json(".local/approval.json", { operator: "fixture", reason: "fixture" });
	expect(f.run("return-override", { TASK_ID: ids.held }, 3).body()).toMatchObject({ state: "released_by_operator_unconfirmed", observedGone: false });
	const store = new FleetStore(f.db);
	try { store.blockResourceReturnNode("n1", ids.held, "fixture-operation", "fixture-block"); } finally { store.close(); }
	expect(f.run("return-unblock", { NODE_ID: "n1" }).body()).toMatchObject({ unblocked: true, nodeId: "n1" });
}, 30000);

scenario("README: start, discover a workflow question, answer, collect and review a synthetic workspace", async () => {
	const repo = await repositoryFixture("fleet-examples-run-");
	const f = fixture(repo.dir), state = join(f.dir, "coordinator.json");
	f.json("coordinator.json", { calls: [], questions: "bound" });
	// SDK tail is read-only; unsupported SDK operations must never fall through to a host broker.
	f.json("sdk.json", { replies: { "sdk session tail": { ok: true, result: { version: 2, source: "session", session: { sessionId: "controlled-session", live: true, deleted: false, hostIncarnation: "fixture", endpointGeneration: 1 }, checkpoint: { revision: 1, generation: 1, seq: 0 }, items: [] } } } });
	writeFileSync(join(f.dir, "sdk.log"), "");
	const store = new FleetStore(f.db);
	try {
		store.putNode({ id: "local", os: process.platform, arch: process.arch, roots: { sample: repo.repo }, workspaceRoot: repo.workspaceRoot, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: [], operations: [],
			transport: { command: process.execPath, args: [join(import.meta.dir, "fixtures/coordinator.ts"), state] }, sdkTransport: { command: process.execPath, args: [join(import.meta.dir, "fixtures/scripted-sdk.ts"), join(f.dir, "sdk.json"), join(f.dir, "sdk.log")] } });
		f.values.TASK_ID = store.reserve(store.submit({ schemaVersion: 1, caller: "operator", key: "fixture", repoId: "sample", baseCommit: repo.baseCommit, prompt: "fixture", required: {} }).id).id;
	} finally { store.close(); }
	const started = f.run("--local-node-id local start").body();
	expect(started).toMatchObject({ id: f.values.TASK_ID, phase: "active" });
	expect(f.run("poll TASK_ID").body()).toMatchObject({ task: { phase: "approval_required" }, questionCount: 1 });
	expect(f.run("ordinary TASK_ID").body()).toMatchObject({ status: "discovery_only", answerSupported: false });
	f.json(".local/answer.json", { questionId: "controlled-question", answerBinding: "current-binding", answer: { choice: "fixture" } });
	expect(f.run("answer TASK_ID").body()).toMatchObject({ accepted: true, question_id: "controlled-question" });
	expect(f.run("return TASK_ID", {}, 1).body()).toMatchObject([{ state: "refused", refusal: "not_settled" }]);
	// Signal a completed turn with a receipt in the controlled SDK, not via a live session.
	f.json("coordinator.json", { ...JSON.parse(readFileSync(state, "utf8")), terminal: true, questions: "absent" });
	f.json("sdk.json", { replies: { "turn.result": { status: "terminal_ok", receiptState: "present", terminalAt: 100, outcome: { kind: "stopped", provenance: "agent", reason: "end_turn" } } } });
	expect(f.run("poll TASK_ID").body()).toMatchObject({ task: { phase: "completed_unverified" } });
	writeFileSync(join(started.workspace.path, "output.txt"), "fixture\n");
	mkdirSync(join(started.workspace.path, "nested", ".git"), { recursive: true });
	f.json(".local/test-argv.json", [process.execPath, "--version"]);
	expect(f.run("--local-node-id local result").body()).toMatchObject({ status: "verified", exportComplete: false });
	const review = f.run("export review").body();
	expect(review).toMatchObject({ required: true, completeness: "incomplete", exclusions: [expect.objectContaining({ path: "nested" })] });
	const accepted = f.run("export accept", { REVIEW_DIGEST: review.reviewDigest }).body();
	expect(accepted).toMatchObject({ phase: "succeeded" });
	expect(f.run("--db .local/fleet.sqlite export TASK_ID").body()).toMatchObject({ ok: true, manifestDigest: accepted.resultManifest.digest, exportReview: "accepted" });
	expect(readFileSync(join(f.dir, "export", "output.txt"), "utf8")).toBe("fixture\n");
}, 30000);
