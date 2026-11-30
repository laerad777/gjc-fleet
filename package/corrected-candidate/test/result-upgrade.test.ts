import { afterEach, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Fleet, retainedResult } from "../src/fleet";
import { FleetStore } from "../src/store";
import { digest, observationDigest } from "../src/core";
import { repositoryFixture } from "./fixtures/coordinator";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(unknownVerifier = false, collectResult = true) {
	const repo = await repositoryFixture("fleet-result-upgrade-");
	cleanups.push(() => rm(repo.dir, { recursive: true, force: true }));
	const db = join(repo.dir, "fleet.sqlite");
	let store = new FleetStore(db);
	cleanups.push(async () => store.close());
	const state = join(repo.dir, "coordinator.json");
	await writeFile(state, JSON.stringify({ calls: [] }));
	store.putNode({ id: "local", os: process.platform, arch: process.arch,
		roots: { repo: repo.repo }, workspaceRoot: repo.workspaceRoot,
		enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
		models: [], operations: [], transport: { command: process.execPath,
			args: [join(import.meta.dir, "fixtures/coordinator.ts"), state] } });
	let fleet = new Fleet(store, { localNodeId: "local" });
	const task = await fleet.start(fleet.submit({ schemaVersion: 1, key: "upgrade", caller: "controlled",
		repoId: "repo", baseCommit: repo.baseCommit, prompt: "Controlled artifact verification", required: {} }).id);
	const body = { sessionId: task.sessionId!, turnId: task.turnId!, status: "completed_unverified" as const,
		terminal: true, evidence: { injected: "not provider settlement proof" } };
	store.observe(task.id, { ...body, eventId: "controlled-settlement", digest: observationDigest(body) });
	let original;
	if (unknownVerifier) {
		store.claimOperation(task.id, "verify-test", { argv: ["unknown-original-verifier"] });
		// Simulate an already retained artifact beside an interrupted earlier test claim.
		original = await (fleet as any).node(task, { action: "collect", identity: task.workspace, tests: [] });
		store.saveResult(task.id, original);
	} else if (collectResult) original = await fleet.result(task.id);
	const counter = join(repo.dir, "verifier-count");
	const argv = [process.execPath, "--eval", `import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(counter)},'once\\n');console.log('artifact receipt, not CLEAN')`];
	function reopen() { store.close(); store = new FleetStore(db); fleet = new Fleet(store, { localNodeId: "local" }); }
	return { ...repo, db, task, original, argv, counter, reopen, get store() { return store; }, get fleet() { return fleet; } };
}

test("cached not_run upgrades with explicit once-only artifact verification while collected bytes stay immutable", async () => {
	const f = await fixture();
	expect(f.original.status).toBe("not_run");
	const upgraded = await f.fleet.result(f.task.id, f.argv);
	expect(upgraded.status).toBe("verified");
	expect(upgraded.tests[0].argv).toEqual(f.argv);
	expect(upgraded.tests[0].stdout).toBe("artifact receipt, not CLEAN\n");
	expect({ ...upgraded, tests: [], status: "not_run" }).toEqual(f.original);
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
	expect(f.store.task(f.task.id)).toMatchObject({ attemptId: f.task.attemptId, phase: "succeeded", result: { verified: true } });
	expect(f.store.getOperation(f.task.id, "result-test")?.receipt).toBeDefined();
	const corrupt = structuredClone(f.store.getOperation(f.task.id, "result-test")!);
	(corrupt.receipt as any).beforeDigest = "0".repeat(64);
	expect(() => retainedResult(f.store.task(f.task.id)!, f.argv, corrupt)).toThrow("binding mismatch");
	f.reopen();
	expect(await f.fleet.result(f.task.id, f.argv)).toEqual(upgraded);
	expect(await f.fleet.result(f.task.id)).toEqual(upgraded);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
	await expect(f.fleet.result(f.task.id, [process.execPath, "--eval", "console.log('different')"])).rejects.toThrow();
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
});

test("unknown result-test effect after execution cannot rerun across reopen", async () => {
	const f = await fixture();
	const original = (f.fleet as any).node.bind(f.fleet);
	(f.fleet as any).node = async (task: unknown, request: any) => {
		const value = await original(task, request);
		if (request.action === "test") throw Error("lost real verifier response");
		return value;
	};
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("lost real verifier response");
	f.reopen();
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toMatchObject({ code: "TEST_UNKNOWN" });
	await expect(f.fleet.result(f.task.id, ["different"])).rejects.toThrow();
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
	expect(f.store.task(f.task.id)?.result?.verified).toBe(false);
});

test("verifier mutation cannot be attributed to cached artifact bytes", async () => {
	const f = await fixture();
	const argv = [process.execPath, "--eval", "await Bun.write('changed.txt','mutated after collection')"];
	await expect(f.fleet.result(f.task.id, argv)).rejects.toThrow("ARTIFACT_CHANGED");
	expect(f.store.getOperation(f.task.id, "result-test")?.receipt).toBeUndefined();
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
	expect(f.store.task(f.task.id)?.result?.verified).toBe(false);
	await expect(f.fleet.result(f.task.id, argv)).rejects.toMatchObject({ code: "TEST_UNKNOWN" });
});

test("workspace drift before verifier refuses execution and preserves immutable manifest", async () => {
	const f = await fixture();
	await writeFile(join((f.task.workspace as any).path, "changed.txt"), "drift");
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("ARTIFACT_CHANGED");
	expect(await Bun.file(f.counter).exists()).toBe(false);
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
});

test("failed explicit verifier is retained without success or replay", async () => {
	const f = await fixture();
	const argv = [process.execPath, "--eval", "console.error('artifact test failed');process.exit(9)"];
	const failed = await f.fleet.result(f.task.id, argv);
	expect(failed.status).toBe("tests_failed");
	expect(failed.tests[0].exit).toBe(9);
	f.reopen();
	expect(await f.fleet.result(f.task.id, argv)).toEqual(failed);
	expect(f.store.task(f.task.id)?.result?.verified).toBe(false);
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
});

test("receipt-before-accept crash recovers without rerun, including cache-only reader", async () => {
	const f = await fixture();
	f.store.verifyResult = () => { throw Error("lost accept ACK"); };
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("lost accept ACK");
	f.reopen();
	const current = f.store.task(f.task.id)!;
	const recovered = retainedResult(current, f.argv, f.store.getOperation(f.task.id, "result-test"));
	expect(recovered.status).toBe("verified");
	expect(await f.fleet.result(f.task.id, f.argv)).toEqual(recovered);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
	expect(digest(f.store.task(f.task.id)!.resultManifest)).toBe(digest(f.original));
});

test("rollback blocks new cached-result verifier claims but preserves retained upgrade receipt", async () => {
	const f = await fixture();
	f.store.enterRollback();
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("rollback");
	expect(await Bun.file(f.counter).exists()).toBe(false);
	expect(f.store.getOperation(f.task.id, "result-test")).toBeUndefined();
});

test("existing unknown verify-test cannot be bypassed by result-test under any argv", async () => {
	const f = await fixture(true);
	expect(() => f.store.claimResultTest(f.task.id, f.argv)).toThrow("never bypass");
	for (const argv of [f.argv, ["unknown-original-verifier"]])
		await expect(f.fleet.result(f.task.id, argv)).rejects.toMatchObject({ code: "TEST_UNKNOWN" });
	expect(f.store.getOperation(f.task.id, "result-test")).toBeUndefined();
	expect(await Bun.file(f.counter).exists()).toBe(false);
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
});

test("concurrent cached-result upgrades execute the explicit verifier once", async () => {
	const f = await fixture();
	const results = await Promise.allSettled([f.fleet.result(f.task.id, f.argv), f.fleet.result(f.task.id, f.argv)]);
	expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
	expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
	expect((await f.fleet.result(f.task.id, f.argv)).status).toBe("verified");
});

test("already claimed result-test may retain late evidence after rollback without new effects", async () => {
	const f = await fixture();
	const node = (f.fleet as any).node.bind(f.fleet);
	(f.fleet as any).node = async (task: unknown, request: any) => {
		const value = await node(task, request);
		if (request.action === "test") f.store.enterRollback();
		return value;
	};
	const result = await f.fleet.result(f.task.id, f.argv);
	expect(result.status).toBe("verified");
	f.reopen();
	expect(await f.fleet.result(f.task.id, f.argv)).toEqual(result);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
	expect(f.store.task(f.task.id)?.resultManifest).toEqual(f.original);
});

test("read-only store rejects fresh upgrade without verifier effects", async () => {
	const f = await fixture();
	const readonly = new FleetStore(f.db, 2, { readOnly: true });
	try {
		const fleet = new Fleet(readonly, { localNodeId: "local" });
		await expect(fleet.result(f.task.id, f.argv)).rejects.toMatchObject({ code: "READ_ONLY" });
		expect(await Bun.file(f.counter).exists()).toBe(false);
		expect(f.store.getOperation(f.task.id, "result-test")).toBeUndefined();
	} finally { readonly.close(); }
});

test("caller mutation after result starts cannot change the durably authorized verifier", async () => {
	const f = await fixture();
	const approved = [...f.argv];
	const pending = f.fleet.result(f.task.id, f.argv);
	f.argv.splice(0, f.argv.length, "must-not-execute");
	const result = await pending;
	expect(result.tests[0].argv).toEqual(approved);
	expect((f.store.getOperation(f.task.id, "result-test")!.payload as any).argv).toEqual(approved);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
});

test("missing explicit workspace route cannot consume the once-only upgrade claim", async () => {
	const f = await fixture();
	const implicit = new Fleet(f.store);
	await expect(implicit.result(f.task.id, f.argv)).rejects.toMatchObject({ code: "REMOTE_WORKSPACE_TRANSPORT_REQUIRED" });
	expect(f.store.getOperation(f.task.id, "result-test")).toBeUndefined();
	expect(await Bun.file(f.counter).exists()).toBe(false);
	expect((await f.fleet.result(f.task.id, f.argv)).status).toBe("verified");
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
});

test("missing explicit workspace route cannot consume the initial verifier claim", async () => {
	const f = await fixture(false, false);
	const implicit = new Fleet(f.store);
	await expect(implicit.result(f.task.id, f.argv)).rejects.toMatchObject({ code: "REMOTE_WORKSPACE_TRANSPORT_REQUIRED" });
	expect(f.store.getOperation(f.task.id, "verify-test")).toBeUndefined();
	expect(f.store.task(f.task.id)?.resultManifest).toBeUndefined();
	expect(await Bun.file(f.counter).exists()).toBe(false);
	const result = await f.fleet.result(f.task.id, f.argv);
	expect(result.status).toBe("verified");
	expect(f.store.getOperation(f.task.id, "verify-test")).toBeDefined();
	f.reopen();
	expect(await f.fleet.result(f.task.id, f.argv)).toEqual(result);
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
});

test("unknown initial verifier effects cannot rerun after route restoration or reopen", async () => {
	const f = await fixture(false, false);
	const node = (f.fleet as any).node.bind(f.fleet);
	(f.fleet as any).node = async (task: unknown, request: any) => {
		const value = await node(task, request);
		if (request.action === "test") throw Error("lost initial verifier response");
		return value;
	};
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("lost initial verifier response");
	expect(f.store.getOperation(f.task.id, "verify-test")).toBeDefined();
	const implicit = new Fleet(f.store);
	await expect(implicit.result(f.task.id, f.argv)).rejects.toThrow("TEST_UNKNOWN");
	f.reopen();
	await expect(f.fleet.result(f.task.id, f.argv)).rejects.toThrow("TEST_UNKNOWN");
	await expect(f.fleet.result(f.task.id, ["different"])).rejects.toThrow("TEST_UNKNOWN");
	expect(f.store.getOperation(f.task.id, "result-test")).toBeUndefined();
	expect(await readFile(f.counter, "utf8")).toBe("once\n");
});
