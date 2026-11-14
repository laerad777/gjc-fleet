// Node-health dashboard labels (review 36ebedc2 L2, port 34d0622, review caba7bbd M1). Kept apart
// from dashboard-completion-labels.test.ts, which runs unmodified; the page harness below is the
// same local DOM/network adapter, copied so the existing file stays untouched.
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { renderDashboardHtml, type DashboardState, type DashboardTask } from "../src/dashboard";

// Execute the public page's unmodified script with local DOM/network adapters.
// This exercises rendering and snapshot updates, not browser layout or real transport.
class Element {
	innerHTML = "";
	textContent = "";
	className = "";
	lastElementChild = { textContent: "" };
	listeners = new Map<string, (event: any) => void>();
	classList = {
		add: (name: string) => this.classList.toggle(name, true),
		remove: (name: string) => this.classList.toggle(name, false),
		toggle: (name: string, enabled: boolean) => {
			const classes = new Set(this.className.split(" ").filter(Boolean));
			if (enabled) classes.add(name);
			else classes.delete(name);
			this.className = [...classes].join(" ");
		},
	};
	addEventListener(name: string, handler: (event: any) => void) {
		this.listeners.set(name, handler);
	}
}

async function select(html: string, selector: string) {
	const matches: Array<{ text: string; className: string }> = [];
	await new HTMLRewriter().on(selector, {
		element(element) {
			matches.push({ text: "", className: element.getAttribute("class") ?? "" });
		},
		text(chunk) {
			matches[matches.length - 1].text += chunk.text;
		},
	}).transform(new Response(html)).text();
	return matches;
}

async function page(initial: DashboardState) {
	const elements = new Map<string, Element>();
	let script = "";
	const html = renderDashboardHtml();
	await new HTMLRewriter()
		.on("[id]", { element(element) { elements.set(element.getAttribute("id")!, new Element()); } })
		.on("script", { text(chunk) { script += chunk.text; } })
		.transform(new Response(html)).text();
	const main = new Element();
	let socket: LocalSocket;
	class LocalSocket {
		onmessage?: (event: { data: string }) => void;
		constructor() { socket = this; }
	}
	const requests: string[] = [];
	runInNewContext(script, {
		document: {
			getElementById: (id: string) => {
				const element = elements.get(id);
				if (!element) throw new Error(`Missing page element ${id}`);
				return element;
			},
			body: new Element(),
			querySelector: (selector: string) => {
				if (selector !== "main") throw new Error(`Unexpected selector ${selector}`);
				return main;
			},
			// Resource meter patching is outside these label tests; initial node HTML is captured.
			querySelectorAll: () => [],
		},
		fetch: async (url: string) => {
			requests.push(url);
			return { ok: true, json: async () => initial };
		},
		WebSocket: LocalSocket,
		location: { protocol: "http:", host: "dashboard.invalid" },
		setTimeout: () => 0,
		setInterval: () => 0,
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(requests).toEqual(["/api/state"]);
	expect(elements.get("p-count")!.textContent).toBe(`작업 ${initial.summary.totalTasks}건`);
	return {
		html,
		element: (id: string) => elements.get(id)!,
		update: (state: DashboardState) => socket!.onmessage!({ data: JSON.stringify({ type: "state", state }) }),
	};
}

function task(phase: DashboardTask["phase"], overrides: Partial<DashboardTask> = {}): DashboardTask {
	const stageIndex = phase === "succeeded" ? 6 : phase === "completed_unverified" ? 5 : 4;
	return {
		id: "task-1", key: "completion", title: "Completion labels", caller: "test", phase,
		nodeId: "local", held: phase !== "succeeded", required: {}, preferences: [],
		executionTerminal: phase === "completed_unverified" || phase === "succeeded",
		stageIndex, stages: Array.from({ length: 7 }, (_, i) => i <= stageIndex ? "2026-01-01T00:00:00Z" : null),
		timeline: [], ...overrides,
	};
}

function state(tasks: DashboardTask[]): DashboardState {
	const count = (...phases: DashboardTask["phase"][]) => tasks.filter((t) => phases.includes(t.phase)).length;
	const succeeded = count("succeeded");
	const troubled = count("failed", "blocked_unknown", "cancel_unknown");
	const holding = tasks.filter((t) => t.held);
	return {
		generatedAt: "2026-01-01T00:00:00Z", live: false,
		summary: {
			totalNodes: 1, healthyNodes: 1, activeTasks: count("active", "preparing", "dispatching"),
			queuedTasks: count("queued"), succeededTasks: succeeded, failedTasks: troubled,
			heldTasks: holding.length, openNodes: null, totalTasks: tasks.length,
		},
		pipeline: { stages: [], outcome: { succeeded, unverified: count("completed_unverified"), troubled, cancelled: count("cancelled"), approval: count("approval_required") } },
		gjcRuntime: { installed: false, lastCheckedAt: "2026-01-01T00:00:00Z" },
		nodes: [{
			id: "local", os: "linux", arch: "x64", enabled: true, draining: false, reachable: true,
			sdkReady: true, modelReady: true, currentLoad: holding.length, admission: null,
			modelProfiles: [], operations: [], holding, assignedTotal: tasks.length, succeeded, troubled,
			exclusions: {}, probe: null, resources: null,
		}],
		tasks,
		archivedTasks: [],
	};
}
test("node-health exclusion codes and the pinned warning event are labelled, never shown raw (review 36ebedc2 L2)", async () => {
	const reasons = ["node_unstable", "reachable", "consecutive_observations", "unobserved:resourceSampleOk", "decision_probe_required", "no_history"];
	const snapshot = state([task("queued", {
		nodeId: undefined, held: false,
		selection: { outcome: "rejected", exclusions: [{ nodeId: "local", reasons }] },
		timeline: [{ at: "2026-01-01T00:00:00Z", kind: "node_health_warning" }],
	})]);
	snapshot.nodes[0].exclusions = { node_unstable: 2, "unobserved:brokerSessionListOk": 1, brokerSessionListOk: 1 };
	const view = await page(snapshot);
	const tasks = view.element("tasks").innerHTML;
	const excluded = (await select(tasks, ".kv dd")).map(item => item.text).find(text => text.startsWith("local ("));
	expect(excluded).toBe("local (노드 불안정, Coordinator 도달 실패 후 회복 중, 안정 확인 관측 부족, 자원 실측 미관측, 이번 결정의 실측 없음, 노드 건강 기록 없음)");
	expect((await select(tasks, ".tl li span")).map(item => item.text)).toContain("불안정 노드 고정 배정 경고");
	const nodes = view.element("nodes").innerHTML;
	expect(nodes).toContain("노드 불안정 ×2");
	expect(nodes).toContain("Broker 세션 목록 미관측 ×1");
	expect(nodes).toContain("Broker 세션 목록 실패 후 회복 중 ×1");
	for (const code of [...reasons, "node_health_warning", "brokerSessionListOk"]) {
		expect(tasks).not.toContain(code);
		expect(nodes).not.toContain(code);
	}
});

test("node stability is displayed per node with the gating mode, labelled, never raw (port 34d0622)", async () => {
	const snapshot = state([]);
	snapshot.nodes[0].health = { gating: "observe", stable: false, failingDimensions: ["reachable", "consecutive_observations"], consecutiveGood: 1, required: 5, neverObservable: [], lastFailure: { at: Date.now() - 120_000, dimensions: ["reachable"] } };
	snapshot.nodeHealth = { gating: "observe" };
	let nodes = (await page(snapshot)).element("nodes").innerHTML;
	expect(nodes).toContain("<b>노드 불안정</b> · Coordinator 도달 실패 후 회복 중, 안정 확인 관측 부족 · 안정 관측 <b>1/5</b> · 최근 실패 2분 전 · 관측 전용 · 자동 배정에 미적용");
	for (const code of ["reachable", "consecutive_observations", "observe"]) expect(nodes).not.toContain(code);
	snapshot.nodes[0].health = { gating: "enforce", stable: true, failingDimensions: [], consecutiveGood: 3, required: 3, neverObservable: [] };
	snapshot.nodeHealth = { gating: "enforce", operator: "ops", reason: "rollout", at: Date.now() };
	nodes = (await page(snapshot)).element("nodes").innerHTML;
	expect(nodes).toContain("<b>노드 안정</b> · 안정 관측 <b>3/3</b> · 자동 배정에 적용");
	// Without a health history the node card has no stability row at all.
	delete snapshot.nodes[0].health;
	nodes = (await page(snapshot)).element("nodes").innerHTML;
	expect(nodes).not.toContain("안정 관측");
});

test("a node that can never observe a dimension says so, and that gating would exclude it permanently (review caba7bbd M1)", async () => {
	const snapshot = state([]);
	snapshot.nodes[0].health = { gating: "observe", stable: false, failingDimensions: ["unobserved:brokerSessionListOk"], consecutiveGood: 6, required: 3, neverObservable: ["brokerSessionListOk"] };
	snapshot.nodeHealth = { gating: "observe" };
	const nodes = (await page(snapshot)).element("nodes").innerHTML;
	expect(nodes).toContain("<b>노드 불안정</b> · Broker 세션 목록 미관측 · 안정 관측 <b>6/3</b> · 관측 전용 · 자동 배정에 미적용 · <b>Broker 세션 목록 관측 불가</b> · 적용 시 자동 배정 영구 제외");
	expect(nodes).not.toContain("brokerSessionListOk");
	snapshot.nodes[0].health.neverObservable = [];
	expect((await page(snapshot)).element("nodes").innerHTML).not.toContain("관측 불가");
});
