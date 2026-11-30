import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { renderDashboardHtml, type DashboardState, type DashboardTask } from "../src/dashboard";
import { getDashboardState } from "../src/dashboard";
import { FleetStore } from "../src/store";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const awaiting = "실행 종료 · 감독자 검증 대기";
const verified = "검증 완료 · 배포 별도";
const unknown = "상태 불명 · 실패 아님";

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
			heldTasks: holding.length, openNodes: null, totalTasks: tasks.length, verificationJobs: 0,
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

test("execution-ended tasks await supervisor verification in cards, details, holds and totals", async () => {
	const view = await page(state([task("completed_unverified", { resultStatus: "completed", verified: false })]));
	const tasks = view.element("tasks").innerHTML;
	expect(await select(tasks, ".tk-head .chip")).toEqual([{ text: awaiting, className: "chip warn" }]);
	expect((await select(tasks, ".kv dd")).map((item) => item.text)).toContain(awaiting);
	expect((await select(tasks, ".steps i")).map((item) => item.className)).toEqual([...Array(6).fill("done"), "wait"]);
	expect((await select(tasks, ".tk-sub"))[0].text).toContain("배정 유지");
	expect((await select(tasks, ".tk-sub"))[0].text).not.toContain("실행 중");
	expect((await select(view.element("nodes").innerHTML, ".hold .chip"))[0].text).toBe(`completion · ${awaiting}`);
	expect((await select(view.element("outcome").innerHTML, ".chip")).map((item) => item.text)).toContain(`${awaiting} 1`);
	expect(view.element("rt-cap").lastElementChild.textContent).toBe("배정 유지 1");
});

test("live snapshots replace pending execution with verified, never deployed, completion", async () => {
	const view = await page(state([task("active")]));
	expect((await select(view.element("tasks").innerHTML, ".tk-head .chip"))[0].text).toBe("실행 중");
	view.update(state([task("completed_unverified")]));
	expect((await select(view.element("tasks").innerHTML, ".tk-head .chip"))[0].text).toBe(awaiting);
	const completed = state([task("succeeded", { resultStatus: "completed", verified: true })]);
	view.update(completed);
	const rendered = view.element("tasks").innerHTML;
	expect(await select(rendered, ".tk-head .chip")).toEqual([{ text: verified, className: "chip ok" }]);
	expect((await select(rendered, ".kv dd")).map((item) => item.text)).toContain(verified);
	expect((await select(rendered, ".steps i")).map((item) => item.className)).toEqual(Array(7).fill("done"));
	expect((await select(view.element("nodes").innerHTML, ".stats div"))[1].text).toBe(`1${verified}`);
	expect(rendered).not.toContain(awaiting);
	expect((await select(view.html, ".note"))[0].text).toContain("검증 완료는 배포 완료를 의미하지 않습니다");
	view.update(completed);
	expect(view.element("tasks").innerHTML).toBe(rendered);
});

test("false or missing settlement proof keeps completion metadata visible and never claims execution ended", async () => {
	for (const proof of [false, undefined]) {
		const provisional = task("completed_unverified", { executionTerminal: proof, resultStatus: "completed_unverified" });
		if (proof === undefined) delete (provisional as Partial<DashboardTask>).executionTerminal;
		const snapshot = state([provisional]);
		// Use the server's authoritative aggregate contract, not a page-side recount.
		snapshot.summary.activeTasks = 1;
		snapshot.pipeline.outcome.unverified = 0;
		const view = await page(snapshot);
		const rendered = view.element("tasks").innerHTML;
		const pending = "종료 미확인 · 실행 슬롯 유지";
		expect(await select(rendered, ".tk-head .chip")).toEqual([{ text: pending, className: "chip warn" }]);
		expect((await select(rendered, ".kv dd")).map(item => item.text)).toContain(pending);
		expect(await select(rendered, ".fold")).toEqual([]);
		expect(rendered).not.toContain("진행 중인 작업이 없습니다");
		expect(rendered).not.toContain(awaiting);
		expect((await select(view.element("nodes").innerHTML, ".hold .chip"))[0].text).toBe(`completion · ${pending}`);
	}
});

test("unknown states use warning and waiting markers, while confirmed failure stays failed", async () => {
	const view = await page(state([task("blocked_unknown", {
		timeline: [{ at: "2026-01-01T00:00:00Z", kind: "unknown" }],
	})]));
	const tasks = view.element("tasks").innerHTML;
	expect(await select(tasks, ".tk-head .chip")).toEqual([{ text: unknown, className: "chip warn" }]);
	expect((await select(tasks, ".steps i")).map((item) => item.className)).toEqual([...Array(5).fill("done"), "wait", ""]);
	expect((await select(tasks, ".tl li"))[0].className).not.toBe("bad");
	expect((await select(tasks, ".fold"))[0].text).toBe("결과 / 상태 확인 작업 1건");
	expect((await select(view.element("nodes").innerHTML, ".hold .chip"))[0].text).toBe(`completion · ${unknown}`);
	view.update(state([task("failed")]));
	expect(await select(view.element("tasks").innerHTML, ".tk-head .chip")).toEqual([{ text: "실패", className: "chip bad" }]);
	expect((await select(view.element("tasks").innerHTML, ".steps i"))[5].className).toBe("fail");
	view.update(state([task("cancel_unknown")]));
	expect((await select(view.element("tasks").innerHTML, ".tk-head .chip"))[0]).toEqual({ text: "취소 상태 불명", className: "chip warn" });
	expect((await select(view.element("tasks").innerHTML, ".steps i"))[5].className).toBe("wait");
});

test("aggregate labels preserve server totals even when task history is truncated", async () => {
	const snapshot = state([]);
	snapshot.pipeline.outcome = { succeeded: 18, unverified: 4, troubled: 7, cancelled: 2, approval: 3 };
	snapshot.nodes[0].succeeded = 12;
	snapshot.nodes[0].troubled = 6;
	const view = await page(snapshot);
	const outcomes = await select(view.element("outcome").innerHTML, ".chip");
	expect(outcomes).toContainEqual({ text: `${verified} 18`, className: "chip ok" });
	expect(outcomes).toContainEqual({ text: `${awaiting} 4`, className: "chip warn" });
	expect(outcomes).toContainEqual({ text: "실패 / 상태 불명 7", className: "chip warn" });
	expect((await select(view.element("nodes").innerHTML, ".stats div")).map((item) => item.text)).toEqual([
		"0누적 배정", `12${verified}`, "6실패 / 상태 불명",
	]);
	view.update(state([]));
	const empty = await select(view.element("outcome").innerHTML, ".chip");
	expect(empty.every((item) => item.className === "chip mute")).toBe(true);
	expect(empty.map((item) => item.text)).toContain(`${verified} 0`);
	expect(empty.map((item) => item.text)).toContain(`${awaiting} 0`);
});

test("unknown future phases remain escaped rather than acquiring completion semantics", async () => {
	const view = await page(state([task("<new-state>" as DashboardTask["phase"], { title: "<script>unsafe</script>" })]));
	const tasks = view.element("tasks").innerHTML;
	expect(tasks).toContain("&lt;new-state&gt;");
	expect(tasks).toContain("&lt;script&gt;unsafe&lt;/script&gt;");
	expect(await select(tasks, "script")).toEqual([]);
	expect((await select(tasks, ".tk-head .chip"))[0].className).toBe("chip info");
});

test("rendered SQLite-backed verification job keeps parent, digest, scope and unknown disposition visible without duplicate backlog", async () => {
	const root = mkdtempSync(join(tmpdir(), "fleet-render-verification-"));
	const path = join(root, "fleet.sqlite");
	const store = new FleetStore(path);
	const sql = new Database(path);
	try {
		const input = { schemaVersion: 1 as const, caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "fixture", required: {} };
		const original = store.submit({ ...input, key: "original" });
		const verifier = store.submit({ ...input, key: "verifier" });
		for (const task of [original, verifier]) sql.query("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify({ ...task, phase: "completed_unverified", result: { status: "completed_unverified", executionTerminal: true, verified: false, evidence: { fixture: true } } }), task.id);
		const view = await page(getDashboardState(store));
		expect((await select(view.element("outcome").innerHTML, ".chip")).map(item => item.text)).toContain(awaiting + " 2");
		const binding = { originalId: original.id, originalInputDigest: original.inputDigest, candidateDigest: "b".repeat(64), scope: "local <tests>", implementationSession: "owner" };
		store.linkVerification(verifier.id, binding);
		view.update(getDashboardState(store));
		const rendered = view.element("tasks").innerHTML;
		expect(rendered).toContain(original.id);
		expect(rendered).toContain(binding.candidateDigest);
		expect(rendered).toContain("local &lt;tests&gt;");
		expect((await select(rendered, ".kv dd")).map(item => item.text)).toContain("unknown");
		const chips = (await select(view.element("outcome").innerHTML, ".chip")).map(item => item.text);
		expect(chips).toContain(awaiting + " 1");
		expect(chips).toContain("검증 작업 · 원본 집계 제외 1");
		store.recordVerificationDisposition(verifier.id, {
			binding, tests: [{ argv: ["bun", "test"], exit: 1, stdoutDigest: "c".repeat(64), stderrDigest: "d".repeat(64) }],
			independentReview: { session: "independent", candidateDigest: binding.candidateDigest, scope: binding.scope, verdict: "unknown", receiptDigest: "e".repeat(64) }, status: "failed",
		});
		view.update(getDashboardState(store));
		expect((await select(view.element("tasks").innerHTML, ".kv dd")).map(item => item.text)).toContain("failed");
		expect(getDashboardState(store).pipeline.outcome.unverified).toBe(1);
		expect(store.task(original.id)?.phase).toBe("completed_unverified");
	} finally { sql.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});
