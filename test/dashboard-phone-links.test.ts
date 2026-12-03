import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { getDashboardState, renderDashboardHtml } from "../src/dashboard";
import { FleetStore } from "../src/store";
import { renderDashboardFixture } from "./dashboard-vm";

function node(id: string): NodeConfig {
	return {
		id, os: "linux", arch: "x64", roots: {}, workspaceRoot: "/fixture-workspaces/" + id,
		enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
		models: [], operations: [], maxConcurrency: 99,
		transport: { command: "ssh", args: ["fixture-endpoint.invalid", "fixture-coordinator"] },
	};
}

type El = {
	className: string;
	innerHTML: string;
	getAttribute(key: string): string | null;
	style: { top: string; left: string };
	children: El[];
};

function linkPath(els: Map<string, El>, index: number): string {
	return els.get("lk" + index)?.getAttribute("d") ?? "";
}

test("phone grid links run on a trunk, bus and gutter and do not cross a node", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-links-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		for (let i = 0; i < 7; i++) store.putNode(node("n" + i));
		const els = await renderDashboardFixture(getDashboardState(store), { width: 390, height: 800 });
		const world = els.get("world") as El;
		const placed = [...Array(7)].map((_, i) => {
			const orb = world.children.find((el) => el.getAttribute("data-id") === "n" + i)!;
			return { i, x: parseFloat(orb.style.left), y: parseFloat(orb.style.top), d: linkPath(els as Map<string, El>, i) };
		});
		const firstRow = Math.min(...placed.map((item) => item.y));
		const lower = placed.filter((item) => item.y > firstRow);
		expect(lower.length).toBeGreaterThan(0);
		for (const item of placed) {
			expect(item.d.includes("Q")).toBe(false);
			expect(item.d).toMatch(/^M[\d.-]+ [\d.-]+ V[\d.-]+ H/);
		}
		for (const item of lower) {
			const lane = /H([\d.-]+) V[\d.-]+ H([\d.-]+)$/.exec(item.d);
			expect(lane).not.toBeNull();
			expect(Number(lane![1])).toBeLessThan(item.x);
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test.each([6, 7])("phone grid with %i nodes clears an active badge in the row above", async (count) => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-links-badge-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		for (let i = 0; i < count; i++) store.putNode(node("n" + i));
		const state = getDashboardState(store);
		state.nodes.find((n) => n.id === "n0")!.currentLoad = 1;
		const els = await renderDashboardFixture(state, { width: 390, height: 800 });
		const world = els.get("world") as El;
		const badgeNode = world.children.find((el) => el.getAttribute("data-id") === "n0")!;
		expect(badgeNode.innerHTML).toContain('class="bl run" data-testid="balloon" aria-label="1 assignments marked active"');

		// Check a real crossing candidate, not merely that its lane is left of the target.
		const badgeX = parseFloat(badgeNode.style.left);
		const badgeY = parseFloat(badgeNode.style.top);
		const placed = Array.from({ length: count }, (_, i) => {
			const el = world.children.find((child) => child.getAttribute("data-id") === "n" + i)!;
			return { i, x: parseFloat(el.style.left), y: parseFloat(el.style.top) };
		});
		const followingRow = placed.filter((item) => item.y > badgeY).sort((a, b) => a.y - b.y || a.x - b.x);
		const lowerNeighbor = followingRow.find((item) => item.y === followingRow[0]?.y && item.x > badgeX);
		expect(lowerNeighbor).toBeDefined();
		const path = linkPath(els as Map<string, El>, lowerNeighbor!.i);
		const gutter = / V([\d.-]+) H([\d.-]+) V([\d.-]+) H/.exec(path);
		expect(gutter).not.toBeNull();

		// At 390px this fixture renders a 76px card. The active badge reaches
		// 4.5% past its right rim, and the widest link paints 1.4px on each side.
		const cardHalf = 38;
		const halfStroke = 1.4;
		const badgeRight = badgeX + cardHalf + 76 * 0.045;
		expect(Number(gutter![1])).toBeLessThan(badgeY - cardHalf);
		expect(Number(gutter![3])).toBeGreaterThan(badgeY + cardHalf);
		expect(Number(gutter![2]) - halfStroke).toBeGreaterThan(badgeRight);
		expect(Number(gutter![2]) + halfStroke).toBeLessThan(lowerNeighbor!.x - cardHalf);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a phone queue keeps its place and the link bus stays below it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-links-queue-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		for (let i = 0; i < 7; i++) store.putNode(node("q" + i));
		store.submit({
			schemaVersion: 1, key: "phone-queue", caller: "fixture", repoId: "fixture",
			baseCommit: "a".repeat(40), prompt: "fixture", required: {},
		} as Parameters<FleetStore["submit"]>[0]);
		const els = await renderDashboardFixture(getDashboardState(store), { width: 390, height: 800 });
		const world = els.get("world") as El;
		const hub = els.get("hubnode") as El;
		const pill = world.children.find((el) => el.className === "ql pill");
		expect(pill).toBeDefined();
		const hubY = parseFloat(hub.style.top);
		const pillY = parseFloat(pill!.style.top);
		const hs = 7 > 12 ? 0.5 : 7 > 6 ? 0.56 : 0.62;
		expect(pillY).toBeCloseTo(hubY + 150 / 2 * hs + 6, 5);
		const bus = / V([\d.-]+) /.exec(linkPath(els as Map<string, El>, 0));
		expect(bus).not.toBeNull();
		const busY = Number(bus![1]);
		const html = renderDashboardHtml();
		// A separate UI change must not translate the pill away from the
		// screen position used to compute the bus, or change its box contract.
		const pillCss = /^\.ql\.pill\{([^}]+)\}/m.exec(html)?.[1] ?? "";
		expect(html).toMatch(/^\.ql\{[^}]*transform:translateX\(-50%\)/m);
		expect(pillCss).not.toMatch(/(?:^|;)\s*(?:transform|translate|inset(?:-[^:]+)?|left|right|top|bottom|margin(?:-[^:]+)?):/);
		expect(pillCss).toContain("padding:var(--ql-pad-y)");
		expect(pillCss).toContain("border:var(--ql-border)");
		expect(pillCss).toContain("line-height:var(--ql-line)");
		const token = (name: string) => {
			const found = new RegExp(name + ":(\\d+(?:\\.\\d+)?)").exec(html);
			if (!found) throw new Error("missing " + name);
			return Number(found[1]);
		};
		const pillBox = token("--ql-border") * 2 + token("--ql-pad-y") * 2 + token("--ql-line");
		const hot = token("--lk-w-hot");
		const orb = token("--gr-orb");
		expect(busY).toBeGreaterThanOrEqual(pillY + pillBox + hot);
		const placed = [...Array(7)].map((_, i) => {
			const nodeEl = world.children.find((el) => el.getAttribute("data-id") === "q" + i)!;
			return { i, x: parseFloat(nodeEl.style.left), y: parseFloat(nodeEl.style.top), d: linkPath(els as Map<string, El>, i) };
		});
		const firstRow = Math.min(...placed.map((item) => item.y));
		for (const item of placed) {
			if (item.y !== firstRow) continue;
			expect(item.y - orb / 2).toBeGreaterThanOrEqual(busY + hot / 2);
		}
		const lower = placed.filter((item) => item.y > firstRow);
		expect(lower.length).toBeGreaterThan(0);
		for (const item of lower) {
			const lane = /H([\d.-]+) V[\d.-]+ H([\d.-]+)$/.exec(item.d);
			expect(lane).not.toBeNull();
			expect(Number(lane![1])).toBeLessThan(item.x);
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a desktop queue keeps its place and links stay on the hub curve", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-links-desk-queue-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		store.putNode(node("solo"));
		store.submit({
			schemaVersion: 1, key: "desk-queue", caller: "fixture", repoId: "fixture",
			baseCommit: "b".repeat(40), prompt: "fixture", required: {},
		} as Parameters<FleetStore["submit"]>[0]);
		const els = await renderDashboardFixture(getDashboardState(store), { width: 1280, height: 800 });
		const world = els.get("world") as El;
		const hub = els.get("hubnode") as El;
		const label = world.children.find((el) => el.className === "ql");
		expect(label).toBeDefined();
		expect(world.children.some((el) => el.className === "ql pill")).toBe(false);
		const hs = 1;
		expect(parseFloat(label!.style.top)).toBeCloseTo(parseFloat(hub.style.top) + 150 / 2 * hs + 8, 5);
		expect(linkPath(els as Map<string, El>, 0)).toMatch(/ Q[\d.-]+ [\d.-]+ /);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("desktop links stay on the hub curve", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-dashboard-links-desk-"));
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		store.putNode(node("solo"));
		const els = await renderDashboardFixture(getDashboardState(store), { width: 1280, height: 800 });
		expect(linkPath(els as Map<string, El>, 0)).toMatch(/ Q[\d.-]+ [\d.-]+ /);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
