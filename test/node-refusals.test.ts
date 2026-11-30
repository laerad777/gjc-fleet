import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile, rm, symlink, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { repositoryFixture } from "./fixtures/coordinator";
import { oneShot, NodeReplyError } from "../src/node";
import { prepareWorkspace, sha256 } from "../src/workspace";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";
import { headroom } from "./admission-fixture";

const dirs: string[] = [];
// Windows cannot remove a directory a process still uses (cwd, open handle): a timed-out helper's
// tree is terminated by taskkill /T asynchronously, after oneShot already rejected. Bun ignores
// rm's maxRetries, so the bounded wait for that termination is explicit.
async function removeDir(dir: string) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await rm(dir, { recursive: true, force: true });
		} catch (error: any) {
			if (process.platform !== "win32" || error?.code !== "EBUSY" || attempt >= 30) throw error;
			await Bun.sleep(100);
		}
	}
}
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await removeDir(dir);
});
async function fixture() {
	const f = await repositoryFixture("node-refusal-");
	dirs.push(f.dir);
	const node = {
		id: "node",
		os: process.platform,
		arch: process.arch,
		roots: { repo: f.repo },
		workspaceRoot: f.workspaceRoot,
		maxConcurrency: 1,
		enabled: true,
		draining: false,
		reachable: true,
		sdkReady: true,
		modelReady: true,
		models: [],
		operations: [],
		transport: { command: process.execPath, args: [] },
	};
	const config = join(f.dir, "config.json");
	await writeFile(config, JSON.stringify(node));
	const input = {
		taskId: "task",
		attemptId: "attempt",
		nodeId: "node",
		inputDigest: sha256("input"),
		baseCommit: f.baseCommit,
		repoId: "repo",
	};
	const identity = await prepareWorkspace({
		...input,
		repo: f.repo,
		workspaceRoot: f.workspaceRoot,
	});
	const args = [resolve("src/node.ts"), config];
	return {
		...f,
		config,
		node,
		input,
		identity,
		args,
		call: (request: any) => oneShot(process.execPath, args, request),
	};
}
async function refusal(
	call: Promise<any>,
	category: string,
	certainty = "before_send",
) {
	try {
		await call;
		throw new Error("expected refusal");
	} catch (e) {
		expect(e).toBeInstanceOf(NodeReplyError);
		const error = e as NodeReplyError;
		expect(error.reply.error).toBe(category);
		expect(error.certainty).toBe(certainty);
		expect(JSON.stringify(error.reply)).not.toContain("node-refusal-");
		return error.reply;
	}
}
test("actual helper: invalid request, identity and root refusals survive nonzero exit", async () => {
	const f = await fixture();
	await refusal(f.call({ action: "bogus" }), "invalid_request");
	await refusal(
		f.call({ action: "collect", identity: { ...f.identity, nodeId: "other" } }),
		"identity_mismatch",
	);
	await refusal(
		f.call({ action: "prepare", input: { ...f.input, repoId: "denied" } }),
		"root_denied",
	);
});
test("actual helper: missing workspace proves no command ran", async () => {
	const f = await fixture();
	await rm(f.identity.path, { recursive: true });
	await refusal(
		f.call({
			action: "test",
			identity: f.identity,
			argv: [process.execPath, "-e", "process.exit(0)"],
		}),
		"workspace_missing",
	);
});
test("actual helper: a source-root refusal is decided by the committed tree and repository configuration, before any effect", async () => {
	const f = await fixture();
	const input = { ...f.input, attemptId: "refused" };
	const path = join(f.workspaceRoot, "task-refused");
	// Checkout filters would run during materialization: refused before the first effect.
	await f.git("config", "filter.fleet-refusal.clean", "cat");
	for (const action of ["preflight", "prepare"])
		await refusal(f.call({ action, input }), "root_denied");
	expect(await Bun.file(join(path, ".fleet-identity.json")).exists()).toBe(false);
	await f.git("config", "--remove-section", "filter.fleet-refusal");
	// A committed gitlink is a nested repository preparation cannot materialize.
	await f.git("update-index", "--add", "--cacheinfo", "160000," + f.baseCommit + ",vendor/sub");
	await f.git("commit", "-qm", "gitlink");
	const gitlink = await f.git("rev-parse", "HEAD");
	await refusal(
		f.call({ action: "prepare", input: { ...input, baseCommit: gitlink } }),
		"nested_repository",
	);
	expect(await Bun.file(join(path, ".fleet-identity.json")).exists()).toBe(false);
});
test("actual helper: collected unignored symlink is unsafe after collection began and emits no target", async () => {
	const f = await fixture();
	const target = join(f.dir, "DO_NOT_DISCLOSE_SECRET");
	await writeFile(target, "secret");
	await symlink(target, join(f.identity.path, "link"));
	const reply = await refusal(
		f.call({ action: "collect", identity: f.identity }),
		"unsafe_path",
		"unknown",
	);
	expect(JSON.stringify(reply)).not.toContain("DO_NOT_DISCLOSE_SECRET");
});
test("actual helper: command output limit is answered but execution outcome is unknown", async () => {
	const f = await fixture();
	await refusal(
		f.call({
			action: "test",
			identity: f.identity,
			argv: [
				process.execPath,
				"-e",
				"process.stdout.write('x'.repeat(5*1024*1024))",
			],
		}),
		"output_limit",
		"unknown",
	);
});
test("actual helper: git failure before any effect is a proven refusal; after preparation begins it is not", async () => {
	const f = await fixture();
	// The base commit is not in the source root: read-only rev-parse fails, nothing was created.
	for (const action of ["preflight", "prepare"])
		await refusal(
			f.call({
				action,
				input: { ...f.input, attemptId: "new", baseCommit: "f".repeat(40) },
			}),
			"git_failed",
		);
	// Worktree registration fails after the checkout directory was created: an effect happened.
	await rm(join(f.repo, ".git", "worktrees"), { recursive: true });
	await writeFile(join(f.repo, ".git", "worktrees"), "not a directory");
	expect(
		(
			await f.call({ action: "preflight", input: { ...f.input, attemptId: "new" } })
		),
	).toEqual({ preflight: "passed" });
	await refusal(
		f.call({ action: "prepare", input: { ...f.input, attemptId: "new" } }),
		"git_failed",
		"unknown",
	);
});
test("actual helper: unknown exception has bounded correlation and local log", async () => {
	const f = await fixture();
	const reply = await refusal(
		f.call({ action: "test", identity: f.identity, argv: [f.dir] }),
		"internal",
		"unknown",
	);
	expect(reply.correlationId).toMatch(/^[a-f0-9-]{36}$/);
	const log = await readFile(resolve("src/.node-errors.log"), "utf8");
	expect(log).toContain(reply.correlationId!);
	expect(log).not.toContain(f.dir);
});
test("transport: actual helper timeout is distinct from a reply; malformed or contradictory replies are unknown", async () => {
	const f = await fixture();
	await expect(
		oneShot(
			process.execPath,
			f.args,
			{
				action: "test",
				identity: f.identity,
				argv: [process.execPath, "-e", "setTimeout(()=>{},500)"],
			},
			100,
		),
	).rejects.toMatchObject({ code: "node_timeout", certainty: "unknown" });
	for (const script of [
		"console.log('bad')",
		"process.exit(1)",
		"console.log(JSON.stringify({ok:false,error:'nested_repository',detail:'git_entry',certainty:'before_send'}))",
	]) {
		await expect(
			oneShot(process.execPath, ["-e", script], {}),
		).rejects.toMatchObject({
			code: "node_transport_failed",
			certainty: "unknown",
		});
	}
	await expect(oneShot("/missing-node-helper", [], {})).rejects.toMatchObject({
		code: "node_transport_failed",
		certainty: "before_send",
	});
});
test("caller preserves real helper refusal in audit and across repeated starts without unknown or redispatch", async () => {
	const f = await fixture();
	const store = new FleetStore(join(f.dir, "fleet.sqlite"));
	try {
		store.putNode({
			...f.node,
			workspaceTransport: { command: process.execPath, args: f.args },
		});
		const fleet = new Fleet(store);
		const task = store.submit({
			schemaVersion: 1,
			key: "refusal",
			caller: "test",
			repoId: "repo",
			baseCommit: f.baseCommit,
			prompt: "test",
			required: {},
		});
		store.reserve(task.id, headroom(["node"], 1));
		await f.git("config", "filter.fleet-refusal.clean", "cat");
		for (let i = 0; i < 2; i++)
			await expect(fleet.start(task.id)).rejects.toMatchObject({
				code: "node_refused:root_denied:allowlist",
			});
		expect(store.task(task.id)?.phase).not.toBe("blocked_unknown");
		expect(
			store.events(task.id).filter((e) => e.kind === "unknown"),
		).toHaveLength(0);
		expect(
			store.events(task.id).filter((e) => e.kind === "node_operation_failure"),
		).toHaveLength(2);
		expect(
			JSON.stringify(
				store
					.events(task.id)
					.filter((e) => e.kind === "node_operation_failure"),
			),
		).toContain("node_refused:root_denied:allowlist");
		expect(store.getOperation(task.id, "prepare")?.receipt).toMatchObject({
			nodeRefusal: { error: "root_denied", certainty: "before_send" },
		});
	} finally {
		store.close();
	}
});
test("actual helper: preflight reads Git but changes nothing in the source root (including .git) and never creates the workspace root", async () => {
	const f = await fixture();
	const { lstat, readdir } = await import("node:fs/promises");
	const snapshot = async (root: string) => {
		const out: string[] = [];
		const walk = async (dir: string) => {
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				const path = join(dir, entry.name);
				const s = await lstat(path);
				out.push(`${path} ${s.mode} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`);
				if (entry.isDirectory()) await walk(path);
			}
		};
		await walk(root);
		return out.sort();
	};
	const root = join(f.dir, "never-created");
	await writeFile(f.config, JSON.stringify({ ...f.node, workspaceRoot: root }));
	await f.git("config", "filter.fleet-refusal.clean", "cat");
	const before = await snapshot(f.repo);
	const input = { ...f.input, attemptId: "fresh" };
	await refusal(f.call({ action: "preflight", input }), "root_denied");
	await f.git("config", "--remove-section", "filter.fleet-refusal");
	const fixed = await snapshot(f.repo);
	expect(await f.call({ action: "preflight", input })).toEqual({ preflight: "passed" });
	await refusal(
		f.call({ action: "preflight", input: { ...input, baseCommit: "f".repeat(40) } }),
		"git_failed",
	);
	expect(await snapshot(f.repo)).toEqual(fixed);
	// Only the operator's own config edit changed anything between the two snapshots.
	expect(before.filter((line) => !line.includes(join(".git", "config")) && !line.startsWith(join(f.repo, ".git") + " "))).toEqual(
		fixed.filter((line) => !line.includes(join(".git", "config")) && !line.startsWith(join(f.repo, ".git") + " ")),
	);
	expect(await Bun.file(join(root, "x")).exists()).toBe(false);
	await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
});
// Review e265ea63 LOW-A: collection and preparation refusals are typed, never `internal`.
test("actual helper: operator configuration, snapshot, scan and moved-source refusals are typed", async () => {
	const f = await fixture();
	const input = { ...f.input, attemptId: "typed" };
	// An excludes file that is a directory cannot be resolved: an operator configuration problem.
	await mkdir(join(f.dir, "rules-dir"));
	await f.git("config", "core.excludesFile", join(f.dir, "rules-dir"));
	for (const action of ["preflight", "prepare"]) {
		const reply = await refusal(f.call({ action, input }), "invalid_request");
		expect(reply).not.toHaveProperty("correlationId");
	}
	await f.git("config", "--unset", "core.excludesFile");
	// A collection-relevant setting outside the replayable vocabulary.
	await f.git("config", "core.ignorecase", "");
	await refusal(f.call({ action: "preflight", input }), "invalid_request");
	await f.git("config", "--unset", "core.ignorecase");
	// A tampered node snapshot.
	const snapshot = join(f.workspaceRoot, ".collection-snapshots", "task-attempt.json");
	const original = await readFile(snapshot);
	await writeFile(snapshot, original.toString().replace('"info_exclude":""', '"info_exclude":"*\\n"'));
	await refusal(f.call({ action: "collect", identity: f.identity }), "identity_mismatch", "unknown");
	await writeFile(snapshot, original);
	// An unreadable directory in the workspace.
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const { chmod } = await import("node:fs/promises");
		await mkdir(join(f.identity.path, "locked"));
		await chmod(join(f.identity.path, "locked"), 0);
		try {
			const reply = await refusal(f.call({ action: "collect", identity: f.identity }), "unsafe_path", "unknown");
			expect(reply).not.toHaveProperty("correlationId");
		} finally {
			await chmod(join(f.identity.path, "locked"), 0o700);
		}
		await rm(join(f.identity.path, "locked"), { recursive: true });
	}
	// The source repository (the trusted object store) was moved away (G12).
	const { rename } = await import("node:fs/promises");
	await rename(f.repo, f.repo + "-moved");
	try {
		const reply = await refusal(f.call({ action: "collect", identity: f.identity }), "identity_mismatch", "unknown");
		expect(JSON.stringify(reply)).not.toContain("posix_spawn");
	} finally {
		await rename(f.repo + "-moved", f.repo);
	}
});
