import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Fleet } from "../src/fleet";
import { FleetStore } from "../src/store";
import { repositoryFixture } from "./fixtures/coordinator";
import { fileURLToPath } from "node:url";
const coordinatorPath = fileURLToPath(new URL("./fixtures/coordinator.ts", import.meta.url));
test("closing the store while start() is in flight fails with STORE_CLOSED, not a raw driver error", async () => {
	const repo = await repositoryFixture("repro-");
	const statePath = join(repo.dir, "s.json");
	await writeFile(statePath, JSON.stringify({ calls: [], hang: "send", hangMs: 800 }));
	const db = join(repo.dir, "fleet.sqlite");
	const store = new FleetStore(db, 2);
	const node: any = { id: "alpha", os: process.platform, arch: process.arch, roots: { repo: repo.repo }, workspaceRoot: repo.workspaceRoot, maxConcurrency: 1, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["controlled-model"], transport: { command: process.execPath, args: [coordinatorPath, statePath] }, operations: ["read", "write"] };
	const hc = join(repo.dir, "w.json");
	await writeFile(hc, JSON.stringify(node));
	store.putNode(node);
	const fleet = new Fleet(store, { localNodeId: "alpha" });
	const input: any = { schemaVersion: 1, key: "r", caller: "c", repoId: "repo", baseCommit: repo.baseCommit, prompt: "p", required: { os: process.platform, arch: process.arch, model: "controlled-model", operations: ["write"] } };
	const id = fleet.submit(input).id;
	const p = fleet.start(id).then((v) => ({ v }), (e) => ({ e }));
	// Signal, not a delay: the fixture records the call before it hangs, so close only once start() is inside send_prompt.
	const sent = async () => {
		try {
			return JSON.parse(await readFile(statePath, "utf8")).calls.some((call: { name: string }) => call.name === "gjc_coordinator_send_prompt");
		} catch {
			return false; // state file mid-write; poll again
		}
	};
	while (!(await sent())) await Bun.sleep(5);
	store.close();
	const r: any = await p;
	expect(r.e?.code).toBe("STORE_CLOSED");
	expect(String(r.e?.message)).not.toContain("Database has closed");
});
