import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig, TaskInput } from "../src/contracts";
import { Fleet, FleetError, FleetStore, submitPlacement } from "../src/index";
import { headroom } from "./admission-fixture";

test("public submission discards a readiness snapshot if the node registry changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "placement-index-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		const node: NodeConfig = {
			id: "fixture-node", os: "linux", arch: "x64", roots: { repo: "/repo" }, workspaceRoot: "/work",
			enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
			models: [], operations: [], maxConcurrency: 1,
			transport: { command: "fixture-not-executed", args: [] },
		};
		store.putNode(node);
		const input: TaskInput = {
			schemaVersion: 1, key: "placement", caller: "fixture", repoId: "repo",
			baseCommit: "a".repeat(40), prompt: "test", required: {},
		};
		const probed: string[] = [];
		const draining = { ...node, draining: true };
		const submit = submitPlacement(new Fleet(store), input, headroom([node.id], 10), {
			nodeCall: async (id) => {
				probed.push(id);
				// Hand the scheduler a deferred probe after a concurrent inventory edit.
				await Promise.resolve();
				store.putNode(draining);
				throw new FleetError("NODE_BUSY", "fixture call slot unavailable");
			},
		});
		await expect(submit).rejects.toThrow("placement_changed_during_preflight");
		expect(probed).toEqual([node.id]);
		expect(store.tasks()).toEqual([]);
		expect(store.nodes()).toEqual([draining]);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
