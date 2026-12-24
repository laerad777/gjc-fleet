// A win32 ssh line that cannot disable broker autostart: what is guarded, what the refusal says, and how
// a task admitted with such a line goes on once it is corrected. Synthetic host; no ssh is started.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicCliError } from "../src/cli";
import type { NodeConfig } from "../src/contracts";
import { FleetError } from "../src/core";
import { demandGuarded, win32SshCommand } from "../src/execution";
import { Fleet } from "../src/index";
import { FleetStore } from "../src/store";

// resolveProgram requires a drive-absolute path on Windows.
const SSH = process.platform === "win32" ? String.raw`C:\Windows\System32\OpenSSH\ssh.exe` : "/usr/bin/ssh";
const guard = (remote: string) => win32SshCommand(remote, (program) => `${program} sdk`);

test.each([
	["cmd.exe /c gjc", 'cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& gjc sdk"'],
	["cmd /c gjc", 'cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& gjc sdk"'],
	["cmd.exe /d /c gjc", 'cmd.exe /d /c "set GJC_SDK_BROKER_AUTOSTART=0&& gjc sdk"'],
	["gjc", 'cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& gjc sdk"'],
	["C:\\tools\\gjc.exe", 'cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& C:\\tools\\gjc.exe sdk"'],
	["C:\\도구\\gjc.exe", 'cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& C:\\도구\\gjc.exe sdk"'],
])("guards %s", (remote, expected) => {
	expect(guard(remote)).toBe(expected);
});

test.each(["powershell -c gjc", "pwsh", "wsl", "cmd.exe", "C:\\Windows\\System32\\cmd.exe", "cd x && gjc", "gjc & other", "gjc -x", ""])(
	"refuses what it cannot guard: %s",
	(remote) => {
		expect(guard(remote)).toBeUndefined();
	},
);

test("a refusal under one code does not silence the same line under the other", () => {
	const printed = spyOn(console, "error").mockImplementation(() => {});
	try {
		for (const code of ["ARCHIVE_TRANSPORT", "SDK_TRANSPORT_UNGUARDED", "SDK_TRANSPORT_UNGUARDED"] as const)
			expect(() => demandGuarded(undefined, code, "print-once", "pwsh")).toThrow(FleetError);
		expect(printed.mock.calls.map(([line]) => String(line).split(": ")[1])).toEqual(["ARCHIVE_TRANSPORT", "SDK_TRANSPORT_UNGUARDED"]);
	} finally {
		printed.mockRestore();
	}
});

test.each([
	["C:\\도구 폴더\\gjc.exe", 'cmd.exe /c "C:\\도구 폴더\\gjc.exe"'],
	["C:\\tools\\gjc.exe --profile x", "cmd.exe /c C:\\tools\\gjc.exe --profile x"],
	["C:\\tools\\wrapper --exec C:\\tools\\gjc.exe", "cmd.exe /c C:\\tools\\wrapper --exec C:\\tools\\gjc.exe"],
	["C:\\tools\\wrapper /exec C:\\tools\\gjc.exe", "cmd.exe /c C:\\tools\\wrapper /exec C:\\tools\\gjc.exe"],
	["C:\\tools\\wrapper C:\\tools\\gjc.exe", "cmd.exe /c C:\\tools\\wrapper C:\\tools\\gjc.exe"],
	["C:\\OneDrive - Contoso\\gjc.exe", 'cmd.exe /c "C:\\OneDrive - Contoso\\gjc.exe"'],
])("the line to change runs %s", (remote, line) => {
	const printed = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(() => demandGuarded(undefined, "SDK_TRANSPORT_UNGUARDED", "spaces", remote)).toThrow(`to ${JSON.stringify(line)}, then`);
	} finally {
		printed.mockRestore();
	}
});

test("the refusal code crosses the CLI boundary", () => {
	expect(publicCliError(new FleetError("SDK_TRANSPORT_UNGUARDED", "text"))).toBe("SDK_TRANSPORT_UNGUARDED");
});

const SESSION = "S1";
const TURN = "T1";

test("a task admitted with a refused line goes on after the node line is corrected", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-sdk-guard-"));
	const store = new FleetStore(join(dir, "fleet.sqlite"), 8);
	const printed = spyOn(console, "error").mockImplementation(() => {});
	const original = Bun.spawn.bind(Bun);
	const sent: string[] = [];
	// Stand-in for the corrected ssh call: the node answers the exact execution lookup.
	const receipt = { kind: "prompt", commandId: "c1", turnId: "r1", status: "failed", receiptState: "present", terminalAt: 1, outcome: { kind: "failed", code: "prompt_failed", provenance: "agent_failed", message: "synthetic" } };
	const spawn = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: any) => {
		sent.push(cmd.at(-1)!);
		return original([process.execPath, "--eval", `console.log(${JSON.stringify(JSON.stringify({ type: "query_response", ok: true, result: receipt }))})`], options);
	}) as any);
	try {
		const line = (remote: string, host = "node.example"): NodeConfig => ({
			id: "n", os: "win32", arch: "x64", roots: { repo: dir }, workspaceRoot: dir, enabled: true, draining: false, reachable: true,
			sdkReady: true, modelReady: true, models: ["model"], operations: ["write"],
			transport: { command: join(dir, "coordinator-must-not-spawn"), args: [] },
			sdkTransport: { command: SSH, args: [host, remote] },
		});
		store.putNode(line("powershell -c gjc"));
		// The task a hub without the guard admitted and started.
		const task = store.reserve(store.submit({ schemaVersion: 1, key: "k", caller: "sdk-guard", repoId: "repo", baseCommit: "a".repeat(40), prompt: "synthetic", required: {} }).id);
		store.setWorkspace(task.id, { schemaVersion: 1, taskId: task.id, attemptId: task.attemptId!, nodeId: "n", inputDigest: task.inputDigest, path: join(dir, "ws"), repo: dir, baseCommit: "a".repeat(40) });
		const create = store.claimOperation(task.id, "create", { cwd: join(dir, "ws") })!;
		store.recordSession(task.id, SESSION, true, { operationId: create.id, ephemeral: true, cwd: join(dir, "ws") });
		store.recordTurn(task.id, TURN);
		const fleet: any = new Fleet(store, { localNodeId: "n" });
		const turn = {
			ok: true,
			turn: { session_id: SESSION, turn_id: TURN, status: "failed", completed_at: "2026-11-12T09:41:07.512Z", delivery: { runtime_command_id: "c1", runtime_turn_id: "r1", prompt_acknowledged: true, queued: false }, final_response: { source: "agent_end" } },
			advisory_status: { authority: "sdk", live: true, is_streaming: false },
			session_state: { session_id: SESSION, current_turn_id: null, state: "errored" },
		};
		fleet.connect = async () => ({
			call: async (name: string) => (name === "gjc_coordinator_read_turn" ? structuredClone(turn) : { ok: true, reconciliation: { complete: true }, questions: [] }),
			close() {},
		});

		const refused = await fleet.inspect(task.id, { tolerateReadFailure: true }).then((r: any) => r.task, () => store.task(task.id));
		expect(refused.held).toBe(true);
		expect(sent).toEqual([]);
		const said = printed.mock.calls.flat().join("\n");
		expect(said).toContain('from "powershell -c gjc" to "cmd.exe /c powershell -c gjc", then run: node add NODE_FILE');

		// Another destination is not a correction of this line: the admitted route stays.
		store.putNode(line("cmd.exe /c powershell -c gjc", "other.example"));
		expect(store.task(task.id)!.nodeSnapshot!.sdkTransport!.args).toEqual(["node.example", "powershell -c gjc"]);

		store.putNode(line("cmd.exe /c powershell -c gjc"));
		expect(store.task(task.id)!.nodeSnapshot!.sdkTransport!.args).toEqual(["node.example", "cmd.exe /c powershell -c gjc"]);
		const after = (await fleet.inspect(task.id)).task;
		expect(sent).toEqual(['cmd.exe /c "set GJC_SDK_BROKER_AUTOSTART=0&& powershell -c gjc sdk session raw query S1 --query turn.result --json-input-stdin --attach-only --json"']);
		expect(after.phase).not.toBe("blocked_unknown");
		expect(after.result?.executionTerminal).toBe(true);
	} finally {
		spawn.mockRestore();
		printed.mockRestore();
		store.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
}, 30_000);
