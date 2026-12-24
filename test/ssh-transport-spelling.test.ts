// OpenSSH configured as `ssh.exe` or by full path is as remote as a bare `ssh`: nothing meant for the
// node may run on the hub. No command here reaches a network: they are built, or refused, only.
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { sshSerialized, streamCommand } from "../src/dashboard";
import { dashboardSshLinks } from "../src/dashboard-map-view";
import { listSession } from "../src/execution";
import { Fleet } from "../src/index";
import { progressConfig, progressInvocation, progressSessionLimit } from "../src/progress";
import { FleetStore } from "../src/store";

const spellings = [
	"ssh",
	"ssh.exe",
	String.raw`C:\Windows\System32\OpenSSH\ssh.exe`,
	"/usr/bin/ssh",
];
const id = "00000000-0000-0000-0000-000000000000";
const node = (command: string, os: NodeConfig["os"], remote: string): NodeConfig =>
	({ id: "n", os, transport: { command, args: ["node.example", remote] } }) as unknown as NodeConfig;

test.each(spellings)("%s: progress, resource stream and SSH link commands go to the node", (command) => {
	for (const os of ["win32", "linux", "darwin"] as const) {
		const remote = node(command, os, os === "win32" ? "cmd.exe /c gjc" : "gjc");
		const progress = progressInvocation(remote, [id], progressConfig());
		expect(progress.argv.slice(0, 2)).toEqual([command, "node.example"]);
		const stream = streamCommand(remote);
		expect(stream?.argv.slice(0, 5)).toEqual([command, "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2"]);
		expect(stream?.argv).toContain("node.example");
		expect(dashboardSshLinks([remote])).toHaveLength(1);
	}
	expect(progressSessionLimit(node(command, "win32", "cmd.exe /c gjc"), progressConfig())).toBe(
		progressSessionLimit(node("ssh", "win32", "cmd.exe /c gjc"), progressConfig()),
	);
});

test.each(spellings)("%s: calls to one destination run one after another", async (command) => {
	const order: string[] = [];
	const gate = Promise.withResolvers<void>();
	const first = sshSerialized([command, `host-${command}`, "one"], async () => {
		await gate.promise;
		order.push("first");
	});
	const second = sshSerialized([command, `host-${command}`, "two"], async () => {
		order.push("second");
	});
	await Bun.sleep(20);
	expect(order).toEqual([]);
	gate.resolve();
	await Promise.all([first, second]);
	expect(order).toEqual(["first", "second"]);
});

test("archive refuses a win32 ssh remote it cannot guard, whatever the spelling of ssh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-ssh-archive-"));
	// A path that does not exist: if the guard were skipped, the spawn would fail instead of running ssh.
	const command = join(dir, "missing", process.platform === "win32" ? "ssh.exe" : "ssh");
	const store = new FleetStore(join(dir, "fleet.db"));
	try {
		const fleet = new Fleet(store);
		const observe = (fleet as unknown as { archiveObservation(task: unknown, request: object): Promise<object> }).archiveObservation.bind(fleet);
		const registered = { id: "n", os: "win32", sdkTransport: { command, args: ["node.example", "powershell -c gjc"] } };
		Object.defineProperty(store, "nodes", { value: () => [registered] });
		await expect(observe({ nodeId: "n", nodeSnapshot: registered }, {})).rejects.toThrow("Cannot disable remote broker autostart");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a public SDK call over a win32 ssh remote it cannot guard starts nothing", async () => {
	const spawn = spyOn(Bun, "spawn");
	try {
		const unguarded = { os: "win32", sdkTransport: { command: process.execPath.replace(/[^\\/]+$/, "ssh.exe"), args: ["node.example", "powershell -c gjc"] } } as unknown as NodeConfig;
		await expect(listSession(unguarded, "s1")).rejects.toThrow("Cannot disable remote broker autostart");
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		spawn.mockRestore();
	}
});
