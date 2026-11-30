import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { getDashboardState, renderDashboardHtml, type DashboardState, type DashboardTask } from "../src/dashboard";
import { observationDigest } from "../src/core";
import { FleetStore } from "../src/store";
import { activeOn, node } from "./fixtures/daemon";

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
	const running = holding.filter((t) => ["preparing", "dispatching", "active"].includes(t.phase)).length;
	const exportIncomplete = tasks.filter((t) => t.phase === "completed_unverified" && t.exportReview === "required").length;
	return {
		generatedAt: "2026-01-01T00:00:00Z", live: false,
		summary: {
			totalNodes: 1, healthyNodes: 1, activeTasks: count("active", "preparing", "dispatching"), unsettledTasks: 0,
			queuedTasks: count("queued"), succeededTasks: succeeded, exportIncompleteTasks: exportIncomplete, failedTasks: troubled,
			heldTasks: holding.length, openNodes: null, totalTasks: tasks.length,
		},
		pipeline: { stages: [], outcome: { succeeded, unverified: count("completed_unverified") - exportIncomplete, unsettled: 0, exportIncomplete, troubled, cancelled: count("cancelled"), approval: count("approval_required") } },
		gjcRuntime: { installed: false, lastCheckedAt: "2026-01-01T00:00:00Z" },
		nodes: [{
			id: "local", os: "linux", arch: "x64", enabled: true, draining: false, reachable: true,
			sdkReady: true, modelReady: true, currentLoad: running, heldNotRunning: holding.length - running, admission: null,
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
		snapshot.summary.unsettledTasks = 1;
		snapshot.pipeline.outcome.unverified = 0;
		snapshot.pipeline.outcome.unsettled = 1;
		const view = await page(snapshot);
		const rendered = view.element("tasks").innerHTML;
		const pending = "종료 미확인 · 실행 슬롯 유지";
		expect(await select(rendered, ".tk-head .chip")).toEqual([{ text: pending, className: "chip warn" }]);
		expect((await select(rendered, ".kv dd")).map(item => item.text)).toContain(pending);
		expect(await select(rendered, ".fold")).toEqual([]);
		expect(rendered).not.toContain("진행 중인 작업이 없습니다");
		expect(rendered).not.toContain(awaiting);
		expect((await select(view.element("nodes").innerHTML, ".hold .chip"))[0].text).toBe(`completion · ${pending}`);
		expect((await select(view.element("outcome").innerHTML, ".chip")).map((item) => item.text)).toContain("정산 대기 1");
		expect((await select(view.element("nodes").innerHTML, ".adm span"))[0].text).toBe("자원 실측 꺼짐 · 배정 유지 0 · 미반환 1");
	}
});

test("running work shows no unsettled or unreturned counts", async () => {
	const view = await page(state([task("active")]));
	expect((await select(view.element("outcome").innerHTML, ".chip")).map((item) => item.text).join(" ")).not.toContain("정산 대기");
	expect((await select(view.element("nodes").innerHTML, ".adm span"))[0].text).toBe("자원 실측 꺼짐 · 배정 유지 1");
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

test("receipt-less settlements render as failure with their cause, never as unconfirmed or verified", async () => {
	for (const [kind, label] of [
		["failed_without_receipt", "실패 · 실행 영수증 없음"],
		["ended_without_receipt", "종료 · 실행 영수증 없음 · 성공 아님"],
	] as const) {
		const cause = "model stream stalled <b>x</b>; prompt_failed/agent_failed; turn: unavailable";
		const settled = task("failed", {
			executionTerminal: true, held: false, verified: false, resultStatus: "failed",
			settlement: { kind, receiptState: "missing", cause, settledAt: "2026-11-12T10:01:00.000Z", lateObservationUntil: "2026-11-13T10:01:00.000Z" },
		});
		const view = await page(state([settled]));
		const rendered = view.element("tasks").innerHTML;
		expect(await select(rendered, ".tk-head .chip")).toEqual([{ text: label, className: "chip bad" }]);
		const details = (await select(rendered, ".kv dd")).map((item) => item.text);
		expect(details).toContain(label);
		expect(details).toContain("model stream stalled &lt;b&gt;x&lt;/b&gt;; prompt_failed/agent_failed; turn: unavailable");
		expect(rendered).not.toContain("종료 미확인");
		expect(rendered).not.toContain(verified);
		expect(rendered).not.toContain(awaiting);
		expect((await select(rendered, ".fold"))[0].text).toBe("결과 / 상태 확인 작업 1건");
		const outcomes = await select(view.element("outcome").innerHTML, ".chip");
		expect(outcomes).toContainEqual({ text: `${verified} 0`, className: "chip mute" });
	}
});

const settlement = {
	kind: "ended_without_receipt" as const, receiptState: "absent", cause: "turn reported completed but runtime no runtime receipt",
	settledAt: "2026-11-12T10:01:00.000Z", lateObservationUntil: "2026-11-13T10:01:00.000Z",
};
const lateReceipt = {
	status: "terminal_ok", digest: "ab".repeat(32), terminalAt: 1, outcome: { kind: "stopped" },
	sessionId: "s", turnId: "t", runtimeCommandId: "c", runtimeTurnId: "r",
	observedAt: "2026-11-12T10:05:00.000Z", settlementKind: "ended_without_receipt" as const,
};

test("a late receipt after a receipt-less settlement is a visible contradiction; finality label stays failed", async () => {
	const open = task("failed", { executionTerminal: true, held: false, verified: false, resultStatus: "failed", settlement });
	let view = await page(state([open]));
	let details = (await select(view.element("tasks").innerHTML, ".kv dd")).map((item) => item.text);
	expect(details).toContain("2026-11-13T10:01:00.000Z 까지");
	const late = task("failed", { executionTerminal: true, held: false, verified: false, resultStatus: "failed", settlement, lateReceipt,
		timeline: [{ at: "2026-11-12T10:05:00.000Z", kind: "late_receipt_contradiction", detail: "terminal_ok" }] });
	view = await page(state([late]));
	const rendered = view.element("tasks").innerHTML;
	const label = "종료 · 실행 영수증 없음 · 성공 아님 · 늦은 영수증 terminal_ok";
	expect(await select(rendered, ".tk-head .chip")).toEqual([{ text: label, className: "chip bad" }]);
	details = (await select(rendered, ".kv dd")).map((item) => item.text);
	expect(details).toContain(label);
	expect(details.some((d) => d.startsWith("terminal_ok · " + "ab".repeat(6)) && d.endsWith("확정 결과 유지"))).toBe(true);
	expect(rendered).toContain("늦은 실행 영수증 · 확정 결과와 모순");
	expect(rendered).not.toContain(verified);
	expect(rendered).not.toContain(awaiting);
});

test("archived wins over the settlement label; an accepted late receipt awaits the normal verifier", async () => {
	const archived = task("archived", { executionTerminal: true, held: false, verified: false, resultStatus: "failed", settlement, lateReceipt,
		archivedFrom: { phase: "failed" } as any });
	const snapshot = state([]);
	snapshot.archivedTasks = [archived];
	const view = await page(snapshot);
	const rendered = view.element("tasks").innerHTML;
	expect((await select(rendered, ".tk-head .chip"))[0]).toEqual({ text: "보관됨", className: "chip mute" });
	const details = (await select(rendered, ".kv dd")).map((item) => item.text);
	expect(details).toContain("종료 · 실행 영수증 없음 · 성공 아님 · 늦은 영수증 terminal_ok");
	expect(details).not.toContain("2026-11-13T10:01:00.000Z 까지");
	const accepted = task("completed_unverified", { executionTerminal: true, held: false, verified: false, resultStatus: "completed_unverified", settlement,
		lateReceipt: { ...lateReceipt, acceptance: { at: "2026-11-12T11:00:00.000Z", actor: "operator", reason: "late receipt checked", evidenceDigest: "cd".repeat(32) } } });
	const next = await page(state([accepted]));
	const html = next.element("tasks").innerHTML;
	expect(await select(html, ".tk-head .chip")).toEqual([{ text: awaiting, className: "chip warn" }]);
	expect((await select(html, ".kv dd")).map((item) => item.text)).toContain("operator · late receipt checked · 검증기 대기");
	expect(html).not.toContain(verified);
});

test("aggregate labels preserve server totals even when task history is truncated", async () => {
	const snapshot = state([]);
	snapshot.pipeline.outcome = { succeeded: 18, unverified: 4, unsettled: 0, exportIncomplete: 5, troubled: 7, cancelled: 2, approval: 3 };
	snapshot.nodes[0].succeeded = 12;
	snapshot.nodes[0].troubled = 6;
	const view = await page(snapshot);
	const outcomes = await select(view.element("outcome").innerHTML, ".chip");
	expect(outcomes).toContainEqual({ text: `${verified} 18`, className: "chip ok" });
	expect(outcomes).toContainEqual({ text: `${awaiting} 4`, className: "chip warn" });
	expect(outcomes).toContainEqual({ text: "실패 / 상태 불명 7", className: "chip warn" });
	// Review 5cf4c1e0 LOW-5: tasks waiting for export acceptance stay visible in the totals.
	expect(outcomes).toContainEqual({ text: "내보내기 불완전 · 운영자 수락 필요 5", className: "chip warn" });
	expect((await select(view.element("nodes").innerHTML, ".stats div")).map((item) => item.text)).toEqual([
		"0누적 배정", `12${verified}`, "6실패 / 상태 불명",
	]);
	view.update(state([]));
	const empty = await select(view.element("outcome").innerHTML, ".chip");
	expect(empty.every((item) => item.className === "chip mute")).toBe(true);
	expect(empty.map((item) => item.text)).toContain(`${verified} 0`);
	expect(empty.map((item) => item.text)).toContain(`${awaiting} 0`);
});

test("review fx-093cc54b F6: the server counts unsettled, export-review and plain unverified completions apart", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-f6-"));
	const db = join(dir, "fleet.sqlite");
	const store = new FleetStore(db);
	try {
		store.putNode(node("n", dir));
		const settle = (id: string, terminal: boolean) => {
			const body = { sessionId: `session-${id}`, turnId: `turn-${id}`, status: "completed_unverified" as const, terminal, evidence: terminal ? { native: "settled" } : {} };
			store.observe(id, { eventId: `settle-${id}`, digest: observationDigest(body), ...body });
		};
		const provisional = activeOn(store, "n", "provisional");
		settle(provisional, false);
		const review = activeOn(store, "n", "review");
		settle(review, true);
		const plain = activeOn(store, "n", "plain");
		settle(plain, true);
		// A pending export review as Fleet records it on a settled completion (`result.exportIncomplete`).
		const raw = new Database(db);
		raw.query("UPDATE tasks SET data=json_set(data,'$.result.exportIncomplete',json(?)) WHERE id=?").run(JSON.stringify({ subject: {}, reviewDigest: "0".repeat(64), requiredAt: "2026-01-01T00:00:00Z" }), review);
		raw.close();
		const state = getDashboardState(store);
		expect({ unsettled: state.summary.unsettledTasks, exportIncomplete: state.summary.exportIncompleteTasks }).toEqual({ unsettled: 1, exportIncomplete: 1 });
		expect(state.pipeline.outcome).toMatchObject({ succeeded: 0, unverified: 1, unsettled: 1, exportIncomplete: 1 });
		expect(state.tasks.find((t) => t.id === review)).toMatchObject({ exportReview: "required" });
		// Every task is in exactly one outcome bucket.
		const { succeeded, unverified, unsettled, exportIncomplete, troubled, cancelled, approval } = state.pipeline.outcome;
		expect(succeeded + unverified + unsettled + exportIncomplete + troubled + cancelled + approval).toBe(state.summary.totalTasks);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("review fx-093cc54b F6: the page shows the unsettled and the export-review chips together, beside plain unverified", async () => {
	const snapshot = state([
		task("completed_unverified", { executionTerminal: false, resultStatus: "completed_unverified" }),
		task("completed_unverified", { exportReview: "required" }),
		task("completed_unverified"),
	]);
	snapshot.summary.unsettledTasks = 1;
	snapshot.pipeline.outcome.unsettled = 1;
	snapshot.pipeline.outcome.unverified = 1;
	const view = await page(snapshot);
	const outcomes = await select(view.element("outcome").innerHTML, ".chip");
	expect(outcomes).toContainEqual({ text: `${awaiting} 1`, className: "chip warn" });
	expect(outcomes).toContainEqual({ text: "정산 대기 1", className: "chip warn" });
	expect(outcomes).toContainEqual({ text: "내보내기 불완전 · 운영자 수락 필요 1", className: "chip warn" });
});

test("unknown future phases remain escaped rather than acquiring completion semantics", async () => {
	const view = await page(state([task("<new-state>" as DashboardTask["phase"], { title: "<script>unsafe</script>" })]));
	const tasks = view.element("tasks").innerHTML;
	expect(tasks).toContain("&lt;new-state&gt;");
	expect(tasks).toContain("&lt;script&gt;unsafe&lt;/script&gt;");
	expect(await select(tasks, "script")).toEqual([]);
	expect((await select(tasks, ".tk-head .chip"))[0].className).toBe("chip info");
});
