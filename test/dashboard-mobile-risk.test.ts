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

test("mobile keeps both Unknown chips when the majority summary is hidden", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-unknown-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		const node: NodeConfig = {
			id: "fixture", os: "linux", arch: "x64", roots: {}, workspaceRoot: "/fixture-workspaces",
			enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
			models: [], operations: [], maxConcurrency: 4,
			transport: { command: "ssh", args: ["fixture-endpoint.invalid", "fixture-coordinator"] },
		};
		for (const id of ["unknown-1", "unknown-2", "healthy-1"]) store.putNode({ ...node, id });
		const state = getDashboardState(store);
		expect(state.tasks).toHaveLength(0);
		state.nodes = state.nodes.map((n) => ({
			...n,
			status: n.id === "healthy-1"
				? { level: "healthy", reasons: [] }
				: { level: "unknown", reasons: ["no_fresh_control_observation"] },
		}));

		for (const width of [390, 1280]) {
			const fixture = await renderDashboardFixture(state, { width, height: 800 });
			const world = fixture.get("world")!;
			const nodes = (world.children as Array<typeof world>).filter((el) => el.getAttribute("data-id"));
			expect(nodes.filter((el) => /class="nchip pz summary-unknown">Unknown<\/i>/.test(el.innerHTML))
				.map((el) => el.getAttribute("data-id")).sort()).toEqual(["unknown-1", "unknown-2"]);
			expect(fixture.get("sum")!.innerHTML).toContain("Node states: 2 unknown, 1 healthy");
		}

		// The VM does not evaluate CSS. Both alternates stay in the DOM so changing width
		// swaps which is shown at the same breakpoint without relying on a new state update.
		const css = /<style>([^]*?)<\/style>/.exec(renderDashboardHtml())?.[1] ?? "";
		const boundary = css.indexOf("@media(max-width:480px)");
		expect(boundary).toBeGreaterThan(0);
		expect(css.slice(0, boundary)).toMatch(/\.nchip\.summary-unknown\s*\{\s*display:none\s*\}/);
		const smallPhone = css.slice(boundary, css.indexOf("@media", boundary + 1));
		expect(smallPhone).toMatch(/\.sum \.states\s*\{\s*display:none\s*\}/);
		expect(smallPhone).toMatch(/\.nchip\.summary-unknown\s*\{\s*display:inline-flex\s*\}/);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
