import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDashboardState } from "../src/dashboard";
import { FleetStore } from "../src/store";
import { renderDashboardFixture } from "./dashboard-vm";
import { activeOn, node } from "./fixtures/daemon";

test("the node sheet does not label an unknown-only outcome bucket as failed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-node-sheet-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		const nodeId = "node-with-unknown-result";
		store.putNode(node(nodeId, dir));
		const id = activeOn(store, nodeId, "unknown-result");
		store.markUnknown(id, "observation_unconfirmed");
		const state = getDashboardState(store);
		expect(state.tasks.map(task => task.phase)).toEqual(["blocked_unknown"]);
		expect(state.nodes[0]?.troubled).toBe(1);

		const elements = await renderDashboardFixture(state);
		const world = elements.get("world")!;
		const target = (world.children as (typeof world)[]).find(el => el.getAttribute("data-id") === nodeId)!;
		expect(target.onkeydown).toBeDefined();
		target.onkeydown!({ key: "Enter", preventDefault() {} });

		const sheet = elements.get("dw")!.innerHTML;
		expect(sheet).toContain("<span>Succeeded</span><b>0</b>");
		expect(sheet).toContain("<span>Failed / state unknown</span><b>1</b>");
		expect(sheet).not.toContain("<span>Succeeded / Failed</span>");
		expect(sheet).toContain("State unknown · not a failure");
		expect(elements.get("nodes")!.innerHTML).toContain("<b>1</b><small>Failed / state unknown</small>");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
