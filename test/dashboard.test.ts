import { test, expect, spyOn } from "bun:test";
import { getDashboardState, parseResourceLine, probeNode, renderDashboardHtml, startDashboardServer } from "../src/dashboard";
import { FleetStore } from "../src/store";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { refuseHostGjc } from "./host-gjc-guard";
import { observationDigest } from "../src/core";
import { activeOn, node } from "./fixtures/daemon";

test("dashboard state extracts summary, nodes and tasks", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-test-"));
	const dbPath = join(dir, "fleet.sqlite");
	const store = new FleetStore(dbPath);

	try {
		const state = getDashboardState(store);
		expect(state.summary.totalNodes).toBe(0);
		expect(state.summary.activeTasks).toBe(0);
		expect(Array.isArray(state.nodes)).toBe(true);
		expect(Array.isArray(state.tasks)).toBe(true);
		expect(state.pipeline.stages.map((stage) => stage.key)).toEqual([
			"submitted",
			"assigned",
			"workspace",
			"session",
			"turn",
			"result",
			"verified",
		]);
		expect(state.pipeline.stages.every((stage) => stage.inFlight === 0 && stage.reached === 0)).toBe(true);
		expect(state.summary.openNodes).toBeNull();
		expect(state.summary).not.toHaveProperty("globalCap");

		const html = renderDashboardHtml();
		expect(html).toContain("GJC Fleet Dashboard");
		expect(html).toContain("/api/state");
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("only running phases count as active work and node load; unsettled and unreturned slots are reported apart", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-truth-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		store.putNode(node("n", dir));
		const running = activeOn(store, "n", "running");
		const provisional = activeOn(store, "n", "provisional");
		const ended = { sessionId: `session-${provisional}`, turnId: `turn-${provisional}`, status: "completed_unverified" as const, terminal: false, evidence: {} };
		store.observe(provisional, { eventId: "provisional", digest: observationDigest(ended), ...ended });
		const done = activeOn(store, "n", "done");
		const succeeded = { sessionId: `session-${done}`, turnId: `turn-${done}`, status: "succeeded" as const, terminal: true, evidence: { native: "done" } };
		store.observe(done, { eventId: "done", digest: observationDigest(succeeded), ...succeeded });
		expect(store.taskStates().map((t) => [t.id, t.phase, t.held, t.result?.executionTerminal === true])).toEqual(
			expect.arrayContaining([[running, "preparing", true, false], [provisional, "completed_unverified", true, false], [done, "succeeded", false, true]]),
		);

		const state = getDashboardState(store);
		expect(state.summary.activeTasks).toBe(1);
		expect(state.summary.unsettledTasks).toBe(1);
		expect(state.summary.heldTasks).toBe(2);
		expect(state.pipeline.stages.reduce((n, stage) => n + stage.inFlight, 0)).toBe(1);
		expect(state.pipeline.outcome).toMatchObject({ succeeded: 1, unverified: 0, unsettled: 1 });
		const n = state.nodes[0]!;
		expect(n.currentLoad).toBe(1);
		expect(n.heldNotRunning).toBe(1);
		expect(n.holding.map((t) => t.id).sort()).toEqual([running, provisional].sort());
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("dashboard HTTP server serves index, /api/state and the live WebSocket", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-srv-"));
	const dbPath = join(dir, "fleet.sqlite");
	const store = new FleetStore(dbPath);

	const restoreGjc = refuseHostGjc();
	const server = startDashboardServer(store, 0, "127.0.0.1", { probeNodes: false });
	try {
		const resHtml = await fetch(`http://127.0.0.1:${server.port}/`);
		expect(resHtml.status).toBe(200);
		expect(await resHtml.text()).toContain("GJC Fleet Dashboard");

		const resJson = await fetch(`http://127.0.0.1:${server.port}/api/state`);
		expect(resJson.status).toBe(200);
		const json = await resJson.json();
		expect(json.summary.totalNodes).toBe(0);
		expect(json.live).toBe(false);

		const first = await new Promise<any>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
			ws.onmessage = (event) => {
				ws.close();
				resolve(JSON.parse(String(event.data)));
			};
			ws.onerror = () => reject(new Error("websocket failed"));
		});
		expect(first.type).toBe("state");
		expect(first.state.summary.totalNodes).toBe(0);
	} finally {
		server.stop(true);
		restoreGjc();
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("GJC-derived session states distinguish input, permission, work, idle and unknown", async () => {
	const { sessionState } = await import("../src/dashboard");
	const now = Date.now();
	const live = { live: true, activity: "idle", lastHeartbeatAt: now };
	expect(sessionState(live, { asks: 1, permissions: 0 }, now).state).toBe("waiting_answer");
	expect(sessionState(live, { asks: 0, permissions: 1 }, now).state).toBe("waiting_permission");
	expect(sessionState(live, { asks: 0, permissions: 0 }, now).state).toBe("idle");
	expect(sessionState(live, undefined, now).state).toBe("unknown");
	// A failed request read never turns into "working" just because the heartbeat says active.
	expect(sessionState({ ...live, activity: "active" }, undefined, now).state).toBe("unknown");
	expect(sessionState(live, { asks: 0, permissions: 0, gates: 1 }, now).state).toBe("waiting_workflow");
	expect(sessionState({ ...live, activity: "active" }, { asks: 0, permissions: 0 }, now).state).toBe("working");
	expect(sessionState({ ...live, lastHeartbeatAt: now - 180000 }, undefined, now).state).toBe("stale");
	expect(sessionState({ ...live, live: false }, { asks: 1, permissions: 0 }, now).state).toBe("ended");
});

test("request query failures preserve bounded diagnostics without failing the sessions list", async () => {
	const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
	const empty = JSON.stringify({ ok: true, page: { items: [] } });
	const permission = JSON.stringify({ ok: true, result: { requests: [] } });
	const cases = [
		{ response: JSON.stringify({ ok: false, error: { code: "quota_exceeded", message: "private quota details" } }), code: "quota_exceeded" },
		{ response: "not json", code: "query_malformed" },
		{ response: JSON.stringify({ ok: true, page: {} }), code: "query_malformed" },
		{ response: JSON.stringify({ ok: false, error: { code: "x".repeat(500), message: "private" } }), code: "query_failed" },
		{ response: undefined, code: "query_threw" },
		{ response: empty, code: undefined },
	];
	for (const scenario of cases) {
		const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
			let stdout: string;
			if (cmd[0] === "sh") {
				if (scenario.response === undefined) throw new Error("private spawn error");
				stdout = [scenario.response, permission, empty].join("\n==FLEET-BATCH-SEP==\n");
			} else stdout = JSON.stringify({ ok: true, result: { sessions: [{ sessionId: id, live: true, activity: { state: "active" }, lastHeartbeatAt: Date.now() }] } });
			return { stdout: new Response(stdout).body, stderr: new Response("").body, exited: Promise.resolve(0), exitCode: 0 };
		}) as any);
		try {
			const probe = await probeNode({ id: "controlled", os: "linux", sdkTransport: { command: "gjc", args: [] } } as any, {
				version: "controlled", versionAt: Date.now(), titles: new Map([[id, null]]),
			});
			expect(probe.sessionsOk).toBe(true);
			expect(probe.totalSessions).toBe(1);
			expect(probe.liveSessions).toBe(1);
			const session = probe.sessions![0]!;
			expect(session.state).toBe(scenario.code ? "unknown" : "working");
			expect(session.pending).toBeUndefined();
			if (scenario.code) {
				expect(session.requestErrors?.[0]).toEqual({ source: "ask.requests.list", code: scenario.code });
				expect(session.requestErrors!.length).toBeLessThanOrEqual(3);
				expect(session.requestErrors!.every((error) => error.code.length <= 80)).toBe(true);
			} else expect(session.requestErrors).toBeUndefined();
			expect(JSON.stringify(probe)).not.toContain("private");
		} finally {
			spawn.mockRestore();
		}
	}
});

test("resource stream lines parse into measurements", () => {
	const first = parseResourceLine("L 4 0.50 900 1000 8000000 6000000|100000 60000 /|2000000 500000 /mnt/data disk", undefined);
	expect(first?.resources).toMatchObject({ ok: true, cores: 4, load1: 0.5, memTotal: 8000000 * 1024, memUsed: 2000000 * 1024 });
	expect(first?.resources.disks).toEqual([
		{ path: "/", total: 100000 * 1024, used: 40000 * 1024 },
		{ path: "/mnt/data disk", total: 2000000 * 1024, used: 1500000 * 1024 },
	]);
	// Without a previous sample CPU is unmeasured (no load-average stand-in); with one it is the real busy delta.
	expect(first?.resources.cpuPct).toBeUndefined();
	const second = parseResourceLine("L 4 0.50 950 1200 8000000 6000000|100000 60000 /", first?.counters);
	expect(second?.resources.cpuPct).toBeCloseTo(75);

	const mac = parseResourceLine("D 10 6.2 34359738368 10000000000 10 35|482797652 206217532 /|1953498180 1007129140 /Volumes/Data", undefined);
	expect(mac?.resources).toMatchObject({ ok: true, cores: 10, cpuPct: 65, memUsed: 34359738368 - 10000000000 });
	// A Mac line without the iostat idle column leaves CPU unmeasured instead of using load.
	expect(parseResourceLine("D 10 6.2 34359738368 10000000000 10|1 1 /", undefined)?.resources.cpuPct).toBeUndefined();
	expect(mac?.resources.disks?.map((disk) => disk.path)).toEqual(["/", "/Volumes/Data"]);

	const win = parseResourceLine("W 8 36 22989320 17838480|255352852480 108416958464 C:|1000 400 D:", undefined);
	expect(win?.resources).toMatchObject({ ok: true, cores: 8, cpuPct: 36, memTotal: 22989320 * 1024 });
	expect(win?.resources.disks).toEqual([
		{ path: "C:", total: 255352852480, used: 255352852480 - 108416958464 },
		{ path: "D:", total: 1000, used: 600 },
	]);

	expect(parseResourceLine("L 4 0.50 900 1000 8000000 6000000", undefined)?.resources.disks).toEqual([]);
	expect(parseResourceLine("E no-sshd-session", undefined)).toBeUndefined();
	expect(parseResourceLine("", undefined)).toBeUndefined();
});

test("node remove drops an unused node and rejects unknown ids", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-node-rm-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		store.putNode({
			id: "spare",
			os: "linux",
			arch: "x64",
			roots: { fleet: "/srv/fleet" },
			workspaceRoot: "/srv/fleet/workspaces",
			maxConcurrency: 1,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: false,
			modelReady: false,
			models: [],
			modelProfiles: [],
			operations: [],
			transport: { command: "ssh", args: ["spare", "gjc"] },
		} as any);
		expect(store.nodes().map((node) => node.id)).toEqual(["spare"]);
		expect(() => store.removeNode("missing")).toThrow("node_not_found");
		store.removeNode("spare");
		expect(store.nodes()).toEqual([]);
	} finally {
		store.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("admission charges only tasks a sample cannot contain and rejects non-finite measurements", async () => {
	const { resourceReasons, unmeasuredTasks } = await import("../src/admission");
	const now = Date.now();
	const held = [
		{ reservedAt: now - 60_000, started: true },
		{ reservedAt: now - 60_000, started: false },
		{ reservedAt: now + 500, started: true },
	];
	expect(unmeasuredTasks(held, now)).toBe(2);
	expect(unmeasuredTasks(undefined, now)).toBe(0);
	const GiB = 1024 ** 3;
	const base = { ok: true, at: now, cpuPct: 10, memTotal: 16 * GiB, memUsed: 8 * GiB, disks: [{ path: "/", total: 100 * GiB, used: 10 * GiB }] };
	expect(resourceReasons("/srv/w", base, 0, now)).toEqual([]);
	expect(resourceReasons("/srv/w", { ...base, memUsed: Number.NaN }, 0, now)).toContain("resources_unknown");
	expect(resourceReasons("/srv/w", { ...base, disks: [{ path: "/", total: Number.NaN, used: 0 }] }, 0, now)).toContain("workspace_disk_unknown");
	expect(resourceReasons("/srv/w", { ...base, cpuPct: undefined }, 0, now)).toContain("resources_unknown");
	expect(resourceReasons("/srv/w", { ...base, at: now - 60_000 }, 0, now)).toEqual(["resources_stale"]);
	expect(resourceReasons("/srv/w", { ...base, at: Number.NaN }, 0, now)).toEqual(["resources_unknown"]);
	expect(resourceReasons("/srv/w", base, 7, now)).toContain("memory_low");
});

test("drive-letter workspaces match only their own volume and never a POSIX root disk", async () => {
	const { resourceReasons, workspaceDisk } = await import("../src/admission");
	const { headroom } = await import("./admission-fixture");
	const now = Date.now();
	const base = { ...headroom(["local"], 1).samples.get("local")!, at: now };
	// The Windows probe reports Win32_LogicalDisk DeviceID, e.g. "C:".
	const disk = { path: "C:", total: 1024 ** 4, used: 0 };
	expect(workspaceDisk("c:\\owned\\work", [disk])).toEqual(disk);
	expect(workspaceDisk("C:\\owned", [{ ...disk, path: "C:\\" }])?.path).toBe("C:\\");
	expect(workspaceDisk("D:\\owned", [disk])).toBeUndefined();
	expect(resourceReasons("C:\\owned", { ...base, disks: [{ ...disk, path: "/" }] }, 0, now)).toContain("workspace_disk_unknown");
	expect(resourceReasons("C:\\owned", { ...base, disks: [disk] }, 0, now)).toEqual([]);
	expect(resourceReasons("C:\\owned", { ...base, disks: [{ ...disk, used: disk.total }] }, 0, now)).toContain("disk_low");
	// The shared fixture admits a local workspace on this host's cwd and temp volumes.
	expect(resourceReasons(process.cwd(), base, 0, now)).toEqual([]);
	expect(resourceReasons(tmpdir(), base, 0, now)).toEqual([]);
});

test("balloon-reclaimed Linux memory is reported apart from real use and half-trusted for admission", async () => {
	const { linuxMemory } = await import("../src/dashboard");
	const { resourceReasons } = await import("../src/admission");
	const GiB = 1024 ** 3;
	// MUSE: 7.75 GiB total, 0.3 GiB MemAvailable, kernel reports Balloon: 6443824 kB.
	const muse = linuxMemory(8_124_900, 318_276, 6_443_824);
	expect(muse.memReclaimed! / GiB).toBeGreaterThan(6);
	expect(muse.memUsed! / GiB).toBeLessThan(2);
	// HUB reports Balloon: 0 kB; an old kernel without the line reports -1. Neither is split.
	expect(linuxMemory(24_548_032, 17_418_388, 0).memReclaimed).toBeUndefined();
	const plain = linuxMemory(16_000_000, 8_000_000, -1);
	expect(plain.memReclaimed).toBeUndefined();
	expect(plain.memUsed).toBe(8_000_000 * 1024);
	const now = Date.now();
	const base = { ok: true, at: now, cpuPct: 5, disks: [{ path: "/", total: 100 * GiB, used: 1 * GiB }] };
	expect(resourceReasons("/home/hatch/w", { ...base, ...muse }, 0, now)).toEqual([]);
	// Without the balloon split the same node looks out of memory.
	expect(resourceReasons("/home/hatch/w", { ...base, memTotal: muse.memTotal, memUsed: muse.memTotal - 318_276 * 1024 }, 0, now)).toContain("memory_low");
});

test("a resource stream that goes silent is killed and reconnected", async () => {
	const { startResourceStreams } = await import("../src/dashboard");
	const node = { id: "FROZEN", os: "linux" } as any;
	let launches = 0;
	const samples: boolean[] = [];
	const streams = startResourceStreams(
		() => [node],
		(_id, resources) => samples.push(resources.ok),
		{
			stallMs: 400,
			// One valid sample, then the remote freezes without closing the session.
			command: () => {
				launches += 1;
				return { argv: ["sh", "-c", "echo 'L 4 0.50 900 1000 8000000 6000000|100000 60000 /'; exec sleep 600"], script: "\n" };
			},
		},
	);
	try {
		const deadline = Date.now() + 8_000;
		while (launches < 2 && Date.now() < deadline) await Bun.sleep(50);
		expect(launches).toBeGreaterThanOrEqual(2);
		expect(samples[0]).toBe(true);
		expect(samples).toContain(false); // the stall surfaced as a reconnecting, not-ok state
	} finally {
		streams.stop();
	}
});

test("a resource stream that keeps sampling is not killed", async () => {
	const { startResourceStreams } = await import("../src/dashboard");
	const node = { id: "LIVE", os: "linux" } as any;
	let launches = 0;
	const streams = startResourceStreams(() => [node], () => {}, {
		stallMs: 400,
		command: () => {
			launches += 1;
			return { argv: ["sh", "-c", "while read -r _; do echo 'L 4 0.50 900 1000 8000000 6000000|100000 60000 /'; done"], script: "\n" };
		},
	});
	try {
		await Bun.sleep(1_500);
		expect(launches).toBe(1);
	} finally {
		streams.stop();
	}
});

test("eventsByTask returns for every task exactly what events(taskId) returns (one grouped read for the dashboard)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-events-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	const input = (key: string) => ({ schemaVersion: 1, key, caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "p", required: {} }) as any;
	const ids = ["one", "two", "three"].map((key) => store.submit(input(key)).id);
	const grouped = store.eventsByTask();
	for (const id of ids) {
		expect(store.events(id).length).toBeGreaterThan(0);
		expect(grouped.get(id)).toEqual(store.events(id));
	}
	expect([...grouped.keys()].sort()).toEqual([...ids].sort());
	store.close();
	await rm(dir, { recursive: true, force: true });
});

test("bulk reads used by the dashboard equal the per-task reads: resourceReturnStatuses(states) and heldCharges(states)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "gjc-fleet-dash-bulk-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	store.putNode(node("A", dir));
	const active = activeOn(store, "A", "bulk-held");
	const input = (key: string) => ({ schemaVersion: 1, key, caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "p", required: {} }) as any;
	store.submit(input("bulk-queued"));
	const states = store.taskStates();
	const bulk = store.resourceReturnStatuses(states);
	for (const task of states) expect(bulk.get(task.id)).toEqual(store.resourceReturnStatus(task.id));
	expect([...store.heldCharges(states)]).toEqual([...store.heldCharges()]);
	expect(store.heldCharges(states).get("A")?.length).toBe(1);
	expect(active).toBeDefined();
	store.close();
	await rm(dir, { recursive: true, force: true });
});
