import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oneShot } from "../src/node";
import { StdioRpc } from "../src/rpc";

// Each fixture receives only synthetic requests over anonymous pipes; no SSH client or host.
const rpcChild = (script: string) => new StdioRpc(process.execPath, ["-e", script], 5000);
const readRequests = `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {const q = JSON.parse(line);`;
const nodeCli = join(import.meta.dir, "../src/node.ts");
const badText = Buffer.from([0xb0, 0xa1]); // CP949 '가', not UTF-8

function config(dir: string, id: string) {
	return { id, os: process.platform, arch: process.arch, roots: { repo: dir }, workspaceRoot: dir,
		enabled: false, draining: false, reachable: false, sdkReady: false, modelReady: false,
		models: [], operations: [], transport: { command: process.execPath, args: [] } };
}

test("large CRLF frame followed by LF response routes each receipt by id, not by read or request order", async () => {
	// Set the pipe-read boundaries explicitly: Windows can coalesce the tail of one frame with the next.
	const { readable, writable } = new TransformStream<Uint8Array>();
	const writer = writable.getWriter();
	const fake = { stdout: readable, stderr: new Blob().stream(), exited: new Promise(() => {}), stdin: { write() {} }, kill() {} };
	const spawn = spyOn(Bun, "spawn").mockReturnValue(fake as unknown as Bun.Subprocess);
	try {
		const rpc = rpcChild("");
		try {
			const replies = Promise.allSettled([rpc.request("first", {}), rpc.request("second", {})]);
			const large = "a".repeat(4 * 1024 * 1024 - 128) + "끝";
			const frame = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, result: large }) + "\r\n");
			const split = frame.indexOf(Buffer.from("끝")) + 1;
			await writer.write(frame.subarray(0, split));
			await writer.write(Buffer.concat([frame.subarray(split), Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "b".repeat(512) }) + "\n")]));
			const [first, second] = await replies;
			expect(first).toEqual({ status: "fulfilled", value: "b".repeat(512) });
			expect(second.status).toBe("fulfilled");
			if (second.status === "fulfilled") expect(Bun.hash(second.value)).toBe(Bun.hash(large));
		} finally { rpc.close(); }
	} finally { spawn.mockRestore(); await writer.close(); }
});

test("a single oversized reply, even with a delimiter, closes all pending calls as uncertain", async () => {
	const rpc = rpcChild(readRequests + `if(q.id === 2) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:'가'.repeat(1400000)})+'\\n'); });`);
	try {
		const outcomes = await Promise.allSettled([rpc.request("first", {}), rpc.request("second", {})]);
		for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "rejected", reason: { code: "invalid_transport_output", certainty: "unknown" } });
		await expect(rpc.request("later", {})).rejects.toMatchObject({ code: "transport_closed", certainty: "before_send" });
	} finally { rpc.close(); }
});

test("a CP949 diagnostic is not protocol text; the same bytes in a receipt invalidate it", async () => {
	const rpc = rpcChild(readRequests + `
		if (q.id !== 2) return;
		const bytes = Buffer.from([176,161]);
		const valid = JSON.stringify({jsonrpc:'2.0',id:1,result:'가'})+'\\r\\n';
		require('node:fs').writeSync(2,bytes);
		require('node:fs').writeSync(1,Buffer.concat([Buffer.from(valid+'{"jsonrpc":"2.0","id":2,"result":"'),bytes,Buffer.from('"}\\n')]));
	});`);
	try {
		const [valid, invalid] = await Promise.allSettled([rpc.request("first", {}), rpc.request("second", {})]);
		expect(valid).toEqual({ status: "fulfilled", value: "가" });
		expect(invalid).toMatchObject({ status: "rejected", reason: { code: "invalid_transport_output", certainty: "unknown" } });
	} finally { rpc.close(); }
});

test("one-shot helper never returns a replacement character as a successful path", async () => {
	const script = `process.stdout.write(Buffer.concat([Buffer.from('{"ok":true,"value":{"path":"'),Buffer.from([176,161]),Buffer.from('"}}\\r\\n')]));`;
	await expect(oneShot(process.execPath, ["-e", script], {})).rejects.toMatchObject({ code: "node_transport_failed", certainty: "unknown" });
});

test("node CLI rejects malformed UTF-8 before interpreting the operation", async () => {
	const dir = await mkdtemp(join(tmpdir(), "node-bytes-"));
	try {
		const file = join(dir, "config.json");
		await writeFile(file, JSON.stringify(config(dir, "fixture")));
		const child = Bun.spawn([process.execPath, nodeCli, file], { stdin: Buffer.concat([
			Buffer.from('{"action":"test","note":"'), badText, Buffer.from('"}')]), stdout: "pipe", stderr: "ignore" });
		const [reply, exit] = await Promise.all([new Response(child.stdout).json(), child.exited]);
		expect(exit).toBe(1);
		expect(reply).toEqual({ ok: false, error: "invalid_request", detail: "request", certainty: "before_send" });
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("node CLI reloads the replaced config at a long native path with spaces", async () => {
	const dir = await mkdtemp(join(tmpdir(), "node config "));
	try {
		const deep = join(dir, ...Array<string>(8).fill("long synthetic configuration folder"));
		await mkdir(deep, { recursive: true });
		const file = join(deep, "node config.json");
		const args = [nodeCli, file];
		const identity = { schemaVersion: 1, nodeId: "old", taskId: "task", attemptId: "attempt", path: join(dir, "task-attempt"), repo: dir };
		await writeFile(file, JSON.stringify(config(dir, "old")));
		await expect(oneShot(process.execPath, args, { action: "test", identity })).rejects.toMatchObject({ code: "node_refused:workspace_missing:workspace" });
		await writeFile(file + ".tmp", JSON.stringify(config(dir, "new")));
		await rename(file + ".tmp", file);
		await expect(oneShot(process.execPath, args, { action: "test", identity })).rejects.toMatchObject({ code: "node_refused:identity_mismatch:identity" });
	} finally { await rm(dir, { recursive: true, force: true }); }
});

for (const stop of ["close", "timeout"] as const) {
	test(`${stop} reaps the live RPC child, settles in-flight calls and refuses later sends`, async () => {
		const rpc = rpcChild(readRequests + `if (q.method==='ready') console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:process.pid})); });`);
		try {
			const pid = await rpc.request("ready", {});
			const limit = stop === "timeout" ? 100 : 5000;
			const pending = Promise.allSettled([rpc.request("pending", {}, limit), rpc.request("also-pending", {}, limit)]);
			if (stop === "close") {
				// Confirm the child consumed both pending requests before interrupting their replies.
				expect(await rpc.request("ready", {}, limit)).toBe(pid);
				rpc.close();
			}
			for (const outcome of await pending) expect(outcome).toMatchObject({ status: "rejected", reason: {
				code: stop === "close" ? "transport_closed" : "transport_timeout", certainty: "unknown", ...(stop === "timeout" ? { timeoutMs: limit } : {}) } });
			await expect(rpc.request("late", {})).rejects.toMatchObject({ code: "transport_closed", certainty: "before_send" });
			// Kernel process termination has no synchronous notification through the public RPC client.
			const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; return false; } };
			const until = performance.now() + 3000;
			while (alive() && performance.now() < until) await Bun.sleep(10);
			expect(alive()).toBe(false);
		} finally { rpc.close(); }
	});
}

test("a helper exiting without a receipt rejects outstanding requests; a missing helper refused before send", async () => {
	const rpc = rpcChild(readRequests + `if (q.id === 2) process.exit(3); });`);
	try {
		const pending = await Promise.allSettled([rpc.request("first", {}), rpc.request("second", {})]);
		for (const outcome of pending) expect(outcome).toMatchObject({ status: "rejected", reason: { code: "transport_exited", certainty: "unknown" } });
	} finally { rpc.close(); }
	const dir = await mkdtemp(join(tmpdir(), "missing helper "));
	try {
		await expect(oneShot(join(dir, "missing helper.exe"), [], {})).rejects.toMatchObject({ code: "node_transport_failed", certainty: "before_send" });
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test("one-shot output failure reaps a descendant while the helper is still alive", async () => {
	const dir = await mkdtemp(join(tmpdir(), "node-tree-"));
	const pidFile = join(dir, "descendant.pid");
	try {
		// Emit the failure only after recording the actual descendant PID. Both fixtures self-expire if cleanup regresses.
		const script = `const child=Bun.spawn([process.execPath,'-e','setTimeout(()=>{},15000)'],{stdin:'ignore',stdout:'ignore',stderr:'ignore'});
			require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(child.pid));
			process.stderr.write(Buffer.alloc(1024*1024+1));setTimeout(()=>{},15000);`;
		await expect(oneShot(process.execPath, ["-e", script], {}, 5000)).rejects.toMatchObject({ code: "node_output_limit", certainty: "unknown" });
		const pid = Number(await readFile(pidFile, "utf8"));
		// taskkill works asynchronously on Windows; a fake clock cannot drive OS process teardown.
		const until = performance.now() + 3000;
		while (performance.now() < until) {
			try { process.kill(pid, 0); } catch (e) { expect((e as NodeJS.ErrnoException).code).toBe("ESRCH"); return; }
			await Bun.sleep(10);
		}
		throw new Error("one-shot descendant survived cleanup");
	} finally { await rm(dir, { recursive: true, force: true }); }
});
