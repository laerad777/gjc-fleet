// A Windows node whose GJC agent directory is not the default one: session titles must be read from it.
// ssh is never started: the dashboard's commands are captured, and only its own title script is then
// run, here, against synthetic transcripts.
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeConfig } from "../src/contracts";
import { probeNode } from "../src/dashboard";

const sessionId = "0f9e8d7c-1234-4abc-8def-000000000009";
const windowsOnly = test.skipIf(process.platform !== "win32");

/** Probes a win32 ssh node with one stored session and returns the PowerShell its titles are read with. */
async function titleScript(remote: string): Promise<string> {
	let script = "";
	const original = Bun.spawn.bind(Bun);
	const spy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[], options: any) => {
		const command = cmd.at(-1)!;
		const encoded = /-EncodedCommand (\S+)/.exec(command)?.[1];
		if (encoded) script = Buffer.from(encoded, "base64").toString("utf16le");
		const reply = command.includes("--version")
			? "gjc 0.0.0"
			: command.includes("session list")
				? JSON.stringify({ ok: true, result: { sessions: [{ sessionId, live: false }] } })
				: "";
		return original([process.execPath, "-e", `process.stdout.write(${JSON.stringify(reply)})`], options);
	}) as any);
	try {
		await probeNode({ id: "w", os: "win32", sdkTransport: { command: "ssh", args: ["node.example", remote] } } as unknown as NodeConfig);
	} finally {
		spy.mockRestore();
	}
	return script;
}

windowsOnly.each([
	["the node's own GJC_CODING_AGENT_DIR", false, "fleet-titles-"],
	["the GJC_CODING_AGENT_DIR of its route", true, "fleet-titles-"],
	["a directory name with wildcard characters", false, "fleet-titles-[a]-"],
])("session titles honour %s", async (_name, inRoute, prefix) => {
	const agentDir = mkdtempSync(join(tmpdir(), prefix));
	try {
		mkdirSync(join(agentDir, "sessions", "project"), { recursive: true });
		writeFileSync(
			join(agentDir, "sessions", "project", `t_${sessionId}.jsonl`),
			JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "synthetic title" }] } }) + "\n",
		);
		const script = await titleScript(inRoute ? `cmd.exe /c env GJC_CODING_AGENT_DIR=${agentDir} gjc` : "cmd.exe /c gjc");
		const env = { ...process.env, GJC_CODING_AGENT_DIR: inRoute ? undefined : agentDir };
		const output = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "-"], { stdin: Buffer.from(script), env }).stdout.toString();
		expect(output).toContain("synthetic title");
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}, 60_000);
