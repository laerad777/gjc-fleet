import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDashboardState, getDashboardTask, type DashboardState, type NodeProbe } from "../src/dashboard";
import type { NodeConfig } from "../src/contracts";
import { FleetStore } from "../src/store";
import { renderDashboardFixture } from "./dashboard-vm";
import { activeOn, input, node } from "./fixtures/daemon";

// Synthetic fixtures only. Every string a task carries into the dashboard is caller text.

async function withStore<T>(run: (store: FleetStore, dir: string) => Promise<T> | T): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-edge-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		return await run(store, dir);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
}

// Synthetic task input; validation in store.submit is the contract under test, so the literal is cast once here.
const submit = (store: FleetStore, key: string, prompt: string, extra: Record<string, unknown> = {}) =>
	store.submit({ ...input(key, prompt), ...extra } as unknown as Parameters<FleetStore["submit"]>[0]).id;

/** C0, DEL and C1 controls (tab/newline are collapsed by the headline before this matters). */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Embedding, override and isolate controls that reorder neighbouring display text. */
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/;

function titles(state: DashboardState): string[] {
	return [...state.tasks, ...state.archivedTasks].map((task) => task.title);
}

test("zero nodes and zero tasks: state is complete and the page renders empty lists", async () => {
	await withStore(async (store) => {
		const state = getDashboardState(store, undefined, new Map(), () => undefined);
		expect(state.nodes).toEqual([]);
		expect(state.tasks).toEqual([]);
		expect(state.archivedTasks).toEqual([]);
		expect(state.sshLinks).toEqual([]);
		expect(state.summary).toMatchObject({ totalNodes: 0, healthyNodes: 0, totalTasks: 0, listedTasks: 0, openNodes: 0 });
		expect(state.summary.overall?.state).toBeString();
		const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
		expect(els.get("n-count")!.textContent).toBe("0 nodes");
		expect(els.get("p-count")!.textContent).toBe("Tasks 0");
	});
});

test("thousands of nodes (bounded at 1500): every node is projected once and the page counts them", async () => {
	await withStore(async (store, dir) => {
		const count = 1500;
		const base = node("seed", dir);
		for (let i = 0; i < count; i++) store.putNode({ ...base, id: `n-${String(i).padStart(4, "0")}` });
		const state = getDashboardState(store);
		expect(state.summary.totalNodes).toBe(count);
		expect(state.nodes.length).toBe(count);
		expect(new Set(state.nodes.map((n) => n.id)).size).toBe(count);
		expect(state.nodes.every((n) => n.currentLoad === 0 && n.holding.length === 0 && n.probe === null)).toBe(true);
		const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
		expect(els.get("n-count")!.textContent).toBe(`${count} nodes`);
	});
}, 60_000);

test("missing optional node, probe and task fields project to empty defaults, not undefined holes", async () => {
	await withStore(async (store, dir) => {
		const bare = node("bare", dir) as Partial<NodeConfig>;
		delete bare.workspaceTransport;
		delete bare.modelProfiles;
		delete bare.maxConcurrency;
		store.putNode(bare as NodeConfig);
		const id = submit(store, "bare-task", "do it");
		// A probe that only answered the required fields: no sessions, version, timing or error text.
		const probes = new Map<string, NodeProbe>([["bare", { nodeId: "bare", checkedAt: new Date(0).toISOString(), probed: true, ok: false }]]);
		const state = getDashboardState(store, undefined, probes, () => undefined);
		const n = state.nodes[0]!;
		expect(n.modelProfiles).toEqual([]);
		// No resource sample: admission fails closed instead of reading a missing field as open.
		expect(n.admission?.open).toBe(false);
		expect(n.resources).toBeNull();
		expect(n.probe?.sessions).toBeUndefined();
		const row = state.tasks.find((task) => task.id === id)!;
		expect(row.preferences).toEqual([]);
		expect(row.required).toEqual({});
		expect(row.nodeId).toBeUndefined();
		const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
		expect(els.get("tasks")!.innerHTML).toContain("do it");
	});
});

test("long keys, callers and prompts stay within the title budget without splitting a surrogate pair", async () => {
	await withStore(async (store) => {
		const key = "k".repeat(256);
		const caller = "c".repeat(256);
		// Code unit 109 (the last kept by the 110 cap) and 47 (the last kept by the live 48 cap) are each
		// the high half of an emoji pair.
		const detailPrompt = `${"a".repeat(108)}😀${"b".repeat(4000)}`;
		const livePrompt = `${"a".repeat(46)}😀${"b".repeat(256 * 1024 - 100)}`;
		const detailId = submit(store, key, detailPrompt, { caller });
		const liveId = submit(store, "live-cut", livePrompt);
		const state = getDashboardState(store);
		for (const title of titles(state)) {
			expect(title.length).toBeLessThanOrEqual(48);
			expect(title.isWellFormed()).toBe(true);
			expect(title.endsWith("…")).toBe(true);
		}
		const live = state.tasks.find((task) => task.id === liveId)!;
		expect(live.title).toBe(`${"a".repeat(46)}…`);
		const detail = getDashboardTask(store, detailId)!;
		expect(detail.key).toBe(key);
		expect(detail.caller).toBe(caller);
		expect(detail.title.length).toBeLessThanOrEqual(110);
		expect(detail.title.isWellFormed()).toBe(true);
		expect(detail.title).toBe(`${"a".repeat(108)}…`);
		// A pair that fits is kept whole.
		const fits = submit(store, "fits", `${"a".repeat(107)}😀${"b".repeat(10)}`);
		expect(getDashboardTask(store, fits)!.title).toBe(`${"a".repeat(107)}😀…`);
	});
});

test("RTL text, emoji sequences and combining marks pass through the title unchanged", async () => {
	await withStore(async (store) => {
		const prompt = "שלום עולם · مرحبا · 👩‍👩‍👧 🇰🇷 · e\u0301 · 한국어";
		const id = submit(store, "unicode", prompt);
		const state = getDashboardState(store);
		expect(state.tasks.find((task) => task.id === id)!.title).toBe(prompt);
		expect(getDashboardTask(store, id)!.title).toBe(prompt);
		const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
		expect(els.get("tasks")!.innerHTML).toContain(prompt);
	});
});

test("ANSI escapes, C0/C1 controls and bidi overrides are stripped from task titles", async () => {
	await withStore(async (store, dir) => {
		store.putNode(node("n", dir));
		const prompt =
			"\u001b[1;31mred\u001b[0m alert\u0007 \u0000nul\u007f \u009b31mcsi " +
			"\u001b]8;;https://example.invalid\u0007link\u001b]8;;\u0007 \u001b(Bset \u202eevil\u202c \u2067iso\u2069 tail";
		const id = submit(store, "ansi", prompt);
		const active = activeOn(store, "n", "ansi-active", "\u001b[2Kcleared line\r\u001b[1Aup");
		const state = getDashboardState(store);
		const detail = getDashboardTask(store, id)!;
		for (const title of [...titles(state), detail.title]) {
			expect(title).not.toMatch(CONTROL);
			expect(title).not.toMatch(BIDI_CONTROL);
		}
		expect(detail.title).toBe("red alert nul csi link set evil iso tail");
		expect(getDashboardTask(store, active)!.title).toBe("cleared line up");
	});
});

test("a prompt of only control characters falls back to the key on the page", async () => {
	await withStore(async (store) => {
		const id = submit(store, "control-only", "\u001b[0m\u0007\u202e");
		const state = getDashboardState(store);
		expect(state.tasks.find((task) => task.id === id)!.title).toBe("");
		const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
		expect(els.get("tasks")!.innerHTML).toContain('<div class="tk-key">control-only</div>');
	});
});

test("identity fields keep control characters verbatim but the JSON wire escapes them", async () => {
	await withStore(async (store) => {
		const key = "key\u001b[31m\u0007";
		const id = submit(store, key, "plain");
		const state = getDashboardState(store);
		expect(state.tasks.find((task) => task.id === id)!.key).toBe(key);
		const wire = JSON.stringify(state);
		expect(wire).not.toMatch(CONTROL);
		expect(wire).toContain("key\\u001b[31m\\u0007");
	});
});
