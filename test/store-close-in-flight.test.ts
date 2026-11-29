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
	await writeFile(statePath, JSON.stringify({ calls: [] }));
	// Proxy over the controlled coordinator: it withholds the send_prompt response until the release file exists,
	// so the call stays in flight for exactly as long as the test needs (no timing assumption).
	const releasePath = join(repo.dir, "release-send-prompt");
	const proxy = join(repo.dir, "hold-send-prompt.ts");
	await writeFile(
		proxy,
		`
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
const child = Bun.spawn([process.execPath, ${JSON.stringify(coordinatorPath)}, ${JSON.stringify(statePath)}], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
process.on("SIGTERM", () => { child.kill(); process.exit(0); });
process.on("exit", () => child.kill());
const requests = new Map();
createInterface({ input: process.stdin }).on("line", (line) => { const request = JSON.parse(line); requests.set(request.id, request); child.stdin.write(line + "\\n"); });
for await (const line of createInterface({ input: Readable.fromWeb(child.stdout) })) {
	const request = requests.get(JSON.parse(line).id);
	if (request?.params?.name === "gjc_coordinator_send_prompt") while (!existsSync(${JSON.stringify(releasePath)})) await Bun.sleep(5);
	console.log(line);
}
`,
	);
	const db = join(repo.dir, "fleet.sqlite");
	const store = new FleetStore(db, 2);
	const node: any = { id: "alpha", os: process.platform, arch: process.arch, roots: { repo: repo.repo }, workspaceRoot: repo.workspaceRoot, maxConcurrency: 1, enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true, models: ["controlled-model"], transport: { command: process.execPath, args: [proxy] }, operations: ["read", "write"] };
	const hc = join(repo.dir, "w.json");
	await writeFile(hc, JSON.stringify(node));
	store.putNode(node);
	const fleet = new Fleet(store, { localNodeId: "alpha" });
	const input: any = { schemaVersion: 1, key: "r", caller: "c", repoId: "repo", baseCommit: repo.baseCommit, prompt: "p", required: { os: process.platform, arch: process.arch, model: "controlled-model", operations: ["write"] } };
	const id = fleet.submit(input).id;
	const p = fleet.start(id).then((v) => ({ v }), (e) => ({ e }));
	// Signal, not a delay: the fixture records the call before replying and the proxy then holds the reply, so close only once start() is inside send_prompt.
	const sent = async () => {
		try {
			return JSON.parse(await readFile(statePath, "utf8")).calls.some((call: { name: string }) => call.name === "gjc_coordinator_send_prompt");
		} catch {
			return false; // state file mid-write; poll again
		}
	};
	while (!(await sent())) await Bun.sleep(5);
	store.close();
	await writeFile(releasePath, "");
	const r: any = await p;
	expect(r.e?.code).toBe("STORE_CLOSED");
	expect(String(r.e?.message)).not.toContain("Database has closed");
});
