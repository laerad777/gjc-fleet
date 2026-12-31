import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FleetError } from "../src/core";
import {
	dashboardWsOriginAllowed,
	getDashboardState,
	parseResourceLine,
	probeNode,
	publicSessionCwd,
	startDashboardServer,
	type DashboardState,
} from "../src/dashboard";
import { publicPollCliBody } from "../src/dashboard-poll-view";
import type { Fleet } from "../src/fleet";
import { exportResult, publicExportFailure } from "../src/result-export";
import { ResultStore } from "../src/result-store";
import { FleetStore } from "../src/store";
import { classifyReport, ROLE_REPORT_PATH } from "../src/work-unit";
import { renderDashboardFixture } from "./dashboard-vm";
import { refuseHostGjc } from "./host-gjc-guard";
import { stubPrograms } from "./support/stub-path";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

async function runCli(args: string[]) {
	const child = Bun.spawn([process.execPath, CLI, ...args], {
		cwd: join(import.meta.dir, ".."),
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
		env: { ...process.env, GJC_SDK_BROKER_AUTOSTART: "0" },
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exit, stdout, stderr };
}

test("CLI refuses malformed --cap, daemon run, watch, and return-override/unblock edge cases", async () => {
	const dir = tempDir("fleet-cli-hygiene-");
	const db = join(dir, "fleet.sqlite");

	for (const badCap of ["", "   ", "0", "-2", "1.5", "abc", "0x10"]) {
		const res = await runCli(["--db", db, "--cap", badCap, "tasks"]);
		expect({ badCap, exit: res.exit, stderr: res.stderr.trim() }).toEqual({
			badCap,
			exit: 1,
			stderr: JSON.stringify({ ok: false, error: "cap_value_required" }),
		});
	}

	for (const daemonArgs of [
		["daemon", "run", "--cycle-ms", ""],
		["daemon", "run", "--cycle-ms", "   "],
		["daemon", "run", "--cycle-ms", "0x10"],
		["daemon", "run", "--lease-ms", "1e4"],
	]) {
		const res = await runCli(["--db", db, ...daemonArgs]);
		expect({ daemonArgs, exit: res.exit, stderr: res.stderr.trim() }).toEqual({
			daemonArgs,
			exit: 1,
			stderr: JSON.stringify({ ok: false, error: "usage_daemon_run" }),
		});
	}

	// watch --interval without a task ID refuses task_id_required instead of looking up "--interval" as a task.
	const missingTaskId = await runCli(["--db", db, "watch", "--interval", "50"]);
	expect(missingTaskId.exit).toBe(1);
	expect(missingTaskId.stderr.trim()).toBe(JSON.stringify({ ok: false, error: "task_id_required" }));

	// watch --all-active validates every --interval / --max-polls as consumed and rejects duplicates.
	for (const [watchArgs, expected] of [
		[["watch", "--all-active", "--interval", "abc", "--interval", "2000"], "invalid_watch_bounds"],
		[["watch", "--all-active", "--interval", "100", "--interval", "200"], "usage_watch_all_active"],
		[["watch", "--all-active", "--max-polls", "1", "--max-polls", "2"], "usage_watch_all_active"],
		[["watch", "--all-active", "--interval", "0x64"], "invalid_watch_bounds"],
		[["watch", "--all-active", "--max-polls", ""], "invalid_watch_bounds"],
	] as const) {
		const res = await runCli(["--db", db, ...watchArgs]);
		expect({ watchArgs, exit: res.exit, stderr: res.stderr.trim() }).toEqual({
			watchArgs,
			exit: 1,
			stderr: JSON.stringify({ ok: false, error: expected }),
		});
	}

	for (const badReturn of [
		["return-override", "--bad", "a.json"],
		["return-override", "T1", ""],
		["return-unblock", "--bad", "a.json"],
		["return-unblock", "n1", ""],
	]) {
		const res = await runCli(["--db", db, ...badReturn]);
		expect(res.exit).toBe(1);
		expect(JSON.parse(res.stderr)).toEqual({
			ok: false,
			error: `usage_${badReturn[0]!.replace("-", "_")}`,
		});
	}
}, 60_000);

test("CLI accepts Unicode and space-containing native DB paths cleanly", async () => {
	const dir = tempDir("fleet-unicode-");
	const nested = join(dir, "작업 폴더 한글");
	mkdirSync(nested, { recursive: true });
	const db = join(nested, "함대 상태.sqlite");
	const res = await runCli(["--db", db, "node", "list"]);
	expect(res.exit).toBe(0);
	expect(res.stderr).toBe("");
	expect(JSON.parse(res.stdout)).toEqual([]);
	expect(existsSync(db)).toBe(true);
});

test("dashboard HTML escapes hostile XSS payloads across text and malformed numeric fields", async () => {
	const xss = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
	const state: DashboardState = {
		generatedAt: new Date().toISOString(),
		live: true,
		summary: {
			overall: { state: "normal", reasons: [], confirmedRunning: 1 },
			totalNodes: 1,
			healthyNodes: 1,
			activeTasks: 1,
			unsettledTasks: 0,
			provisionalTasks: 0,
			failureReportedTasks: 0,
			queuedTasks: 0,
			unplaceableTasks: 0,
			succeededTasks: 0,
			exportIncompleteTasks: 0,
			failedTasks: 0,
			heldTasks: 1,
			openNodes: 1,
			totalTasks: 1,
			listedTasks: 1,
			omittedTasks: 0,
			listedArchived: 0,
			omittedArchived: 0,
		},
		pipeline: {
			stages: [{ key: "submitted", label: xss, inFlight: xss as unknown as number, reached: xss as unknown as number }],
			outcome: { succeeded: 0, unverified: 0, resultMissing: 0, unsettled: 0, troubled: 0, cancelled: 0, approval: 0 },
		},
		gjcRuntime: { installed: true, version: xss, lastCheckedAt: new Date().toISOString() },
		nodes: [
			{
				id: xss,
				os: "linux",
				arch: "x64",
				enabled: true,
				draining: false,
				reachable: true,
				sdkReady: true,
				modelReady: true,
				currentLoad: xss as unknown as number,
				heldNotRunning: 0,
				admission: { open: false, reasons: [xss] },
				modelProfiles: [xss],
				operations: [],
				holding: [],
				possiblyRunning: [],
				assignedTotal: xss as unknown as number,
				succeeded: 0,
				troubled: 0,
				exclusions: { [xss]: xss as unknown as number },
				probe: { nodeId: xss, checkedAt: new Date().toISOString(), probed: false, ok: false },
				resources: {
					ok: true,
					cores: xss as unknown as number,
					physicalCores: xss as unknown as number,
					threads: xss as unknown as number,
					cpuPct: 42,
					memTotal: 1024 * 1024 * 1024,
					memUsed: 512 * 1024 * 1024,
					disks: [{ path: xss, total: 1024 * 1024 * 1024, used: 100 }],
				},
			},
		],
		sshLinks: [],
		tasks: [
			{
				id: "t-xss",
				key: xss,
				title: xss,
				caller: xss,
				phase: "active",
				nodeId: xss,
				held: true,
				executionTerminal: false,
				outcome: null,
				required: {},
				preferences: [],
				stages: [null, null, null, null, null, null, null],
				stageIndex: 0,
				timeline: [{ at: new Date().toISOString(), kind: xss, detail: xss, count: xss as unknown as number }],
			},
		],
		archivedTasks: [],
	};

	const els = await renderDashboardFixture(JSON.parse(JSON.stringify(state)));
	for (const id of ["flow", "tasks", "nodes"]) {
		const html = els.get(id)!.innerHTML;
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("<img ");
		expect(html).not.toContain('onerror="alert(1)"');
	}
	// Regression: probeChip checks n.resources (not dead p.resources) when !probe.probed.
	expect(els.get("nodes")!.innerHTML).toContain("Host responding");
});

test("dashboard HTTP endpoints set anti-sniffing, referrer, and CSP headers, and normalize WS Host casing", async () => {
	const dir = tempDir("fleet-dash-hdrs-");
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	const restoreGjc = refuseHostGjc();
	const server = startDashboardServer(store, 0, "127.0.0.1", { probeNodes: false });
	try {
		const htmlRes = await fetch(`http://127.0.0.1:${server.port}/`);
		expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
		const csp = htmlRes.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("base-uri 'none'");

		const stateRes = await fetch(`http://127.0.0.1:${server.port}/api/state`);
		expect(stateRes.headers.get("x-content-type-options")).toBe("nosniff");

		const badTaskRes = await fetch(`http://127.0.0.1:${server.port}/api/task/%E0%A4%A`);
		expect(badTaskRes.status).toBe(400);
		expect(badTaskRes.headers.get("x-content-type-options")).toBe("nosniff");
	} finally {
		server.stop(true);
		restoreGjc();
		store.close();
	}

	const upperHost = new Request("http://localhost:8080/ws", {
		headers: { Origin: "http://localhost:8080", Host: "LOCALHOST:8080" },
	});
	expect(dashboardWsOriginAllowed(upperHost, "0.0.0.0")).toBe(true);
	const sneakyHost = new Request("http://localhost:8080/ws", {
		headers: { Origin: "http://localhost:8080", Host: "evil@localhost:8080" },
	});
	expect(dashboardWsOriginAllowed(sneakyHost, "0.0.0.0")).toBe(false);
});

test("publicSessionCwd and probeNode redact OS home directories, drive letters, controls and long UUIDs", async () => {
	const userMarker = "alice_private_user";
	expect(publicSessionCwd(`/Users/${userMarker}/work/gjc-fleet`)).toBe("work/gjc-fleet");
	expect(publicSessionCwd(`C:\\Users\\${userMarker}\\Documents\\project\\12345678-1234-4123-8123-123456789abc`)).toBe(
		"project/12345678…",
	);
	expect(publicSessionCwd(`/home/${userMarker}`)).toBe("~");
	expect(publicSessionCwd(`C:\\Users\\${userMarker}`)).toBe("~");
	expect(publicSessionCwd("D:\\builds\\nested\\lane-1")).toBe("nested/lane-1");
	expect(publicSessionCwd("\u001b[31m/srv/a/b\u202e")).toBe("a/b");
	expect(publicSessionCwd("   ")).toBeUndefined();
	expect(publicSessionCwd(undefined)).toBeUndefined();

	const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const stubs = stubPrograms(["gjc"]);
	const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
		if (cmd[0] === stubs.program("gjc") && cmd.includes("list")) {
			return {
				stdout: new Response(
					JSON.stringify({
						ok: true,
						result: {
							sessions: [
								{
									sessionId: id,
									live: false,
									locator: { cwd: `C:\\Users\\${userMarker}\\secret-org\\repo` },
									lastHeartbeatAt: Date.now(),
								},
							],
						},
					}),
				).body,
				stderr: new Response("").body,
				exited: Promise.resolve(0),
				exitCode: 0,
			};
		}
		throw new Error(`unexpected spawn: ${cmd.join(" ")}`);
	}) as unknown as typeof Bun.spawn);
	try {
		const probe = await probeNode(
			{ id: "win", os: "linux", sdkTransport: { command: stubs.program("gjc"), args: [] } } as unknown as Parameters<typeof probeNode>[0],
			{ version: "1.0.0", versionAt: Date.now(), titles: new Map([[id, null]]) },
		);
		expect(probe.sessions?.[0]?.cwd).toBe("secret-org/repo");
		expect(JSON.stringify(probe)).not.toContain(userMarker);
	} finally {
		spawn.mockRestore();
		stubs.restore();
	}
});

test("publicExportFailure redacts --pwd flags and OS home paths; exportResult rejects empty/NUL DEST", async () => {
	const msg = 'missing --pwd "my secret val" and /Users/alice/private/key.pem and C:\\Users\\bob\\vault\\tok.txt and /srv/a';
	const body = JSON.parse(publicExportFailure("t-1", new FleetError("EXPORT_REQUIRED_MISSING", msg))) as { error: string };
	expect(body.error).not.toContain("my secret val");
	expect(body.error).not.toContain("alice");
	expect(body.error).not.toContain("bob");
	expect(body.error).toContain("[redacted-home]/private/key.pem");
	expect(body.error).toContain("[redacted-home]\\vault\\tok.txt");
	expect(body.error).toContain("/srv/a");

	const fakeFleet = { store: { task: () => undefined } } as unknown as Fleet;
	for (const badDest of ["", "   ", "dest\0evil"]) {
		await expect(exportResult(fakeFleet, "t-1", badDest)).rejects.toMatchObject({ code: "INVALID_INPUT" });
	}
});

test("parseResourceLine rejects non-finite or out-of-range metrics and clamps disk usage", () => {
	expect(parseResourceLine("L bad 0.5 100 200 1000 500", undefined)).toBeUndefined();
	expect(parseResourceLine("L 0 0.5 100 200 1000 500", undefined)).toBeUndefined();
	expect(parseResourceLine("L 4 0.5 100 200 0 500", undefined)).toBeUndefined();
	expect(parseResourceLine("D 8 1.0 nan 1000", undefined)).toBeUndefined();
	expect(parseResourceLine("W 4 150 1000 500", undefined)).toBeUndefined();
	expect(parseResourceLine("W 4 -5 1000 500", undefined)).toBeUndefined();
	const overFree = parseResourceLine("W 4 20 1000 500|100 120 C:", undefined);
	expect(overFree?.resources.disks).toEqual([{ path: "C:", total: 100, used: 0 }]);
});

test("classifyReport rejects duplicate report paths; ResultStore.verifyReferenced blocks non-SHA traversal; publicPollCliBody guards non-objects", () => {
	const text = "# Report\n";
	const entry = {
		path: ROLE_REPORT_PATH,
		bytes: Buffer.byteLength(text),
		sha256: sha256(text),
		contentBase64: Buffer.from(text).toString("base64"),
		deleted: false,
		type: "regular",
	};
	expect(
		classifyReport({
			identity: {},
			patch: "",
			patchDigest: sha256(""),
			files: [entry, entry],
			tests: [],
			status: "not_run",
		}),
	).toEqual({ kind: "report_rejected", reason: "report_outside_contract" });

	const root = tempDir("fleet-rs-trav-");
	const storeDir = join(root, "results");
	mkdirSync(storeDir, { recursive: true });
	// Plant an outside directory that a "../outside" traversal would otherwise inspect.
	const outside = join(root, "outside");
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "data"), "outside");
	const rs = new ResultStore(storeDir);
	const inv = rs.verifyReferenced(new Map([["../outside", { bytes: 7, taskIds: ["t1"] }]]));
	expect(inv.corrupt).toEqual([{ sha256: "../outside", taskIds: ["t1"] }]);
	expect(inv.missing).toEqual([]);

	expect(publicPollCliBody({ lateReceipt: "not-an-object" }, { id: "t" })).not.toHaveProperty("lateReceipt");
	expect(publicPollCliBody({ lateReceipt: [] }, { id: "t" })).not.toHaveProperty("lateReceipt");
});
