import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { getDashboardState, renderDashboardHtml } from "../src/dashboard";
import { FleetStore } from "../src/store";
import { renderDashboardFixture } from "./dashboard-vm";

test("phone grid keeps the at-risk count alongside Down and Degraded node badges", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-risk-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		const node: NodeConfig = {
			id: "fixture", os: "linux", arch: "x64", roots: {}, workspaceRoot: "/fixture-workspaces",
			enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
			models: [], operations: [], maxConcurrency: 4,
			transport: { command: "ssh", args: ["fixture-endpoint.invalid", "fixture-coordinator"] },
		};
		store.putNode({ ...node, id: "down-node" });
		store.putNode({ ...node, id: "degraded-node" });

		const state = getDashboardState(store);
		state.nodes = state.nodes.map((n) => n.id === "down-node"
			? { ...n, status: { level: "down", reasons: ["coordinator_unreachable"] }, tasksAtRisk: { count: 2, taskIds: ["t1", "t2"] } }
			: { ...n, status: { level: "degraded", reasons: ["sdk_probe_failed"] }, tasksAtRisk: { count: 1, taskIds: ["t3"] } });
		const world = (await renderDashboardFixture(state, { width: 390, height: 800 })).get("world")!;
		expect(world.className.split(" ")).toContain("gr");
		const nodes = world.children as Array<typeof world>;
		const down = nodes.find((el) => el.getAttribute("data-id") === "down-node")!;
		const degraded = nodes.find((el) => el.getAttribute("data-id") === "degraded-node")!;
		expect(down.innerHTML).toMatch(/class="nchip dn"[^<]*><u><\/u>Down<\/i>/);
		expect(down.innerHTML).toMatch(/class="nchip rk">[^]*?2 at risk<\/i>/);
		expect(degraded.innerHTML).toMatch(/class="nchip dg"[^>]*>[^]*?Degraded<\/i>/);
		expect(degraded.innerHTML).toMatch(/class="nchip rk">[^]*?1 at risk<\/i>/);

		// The DOM fixture doesn't apply CSS. Check that the page never hides the rendered risk chip.
		const css = /<style>([^]*?)<\/style>/.exec(renderDashboardHtml())?.[1];
		expect(css).toBeDefined();
		const hiddenRiskRules = css!.match(/\.nchip\.rk\b[^{}]*\{[^{}]*\bdisplay\s*:\s*none\b/g) ?? [];
		expect(hiddenRiskRules).toEqual([]);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
