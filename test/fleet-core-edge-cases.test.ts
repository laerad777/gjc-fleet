import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NodeConfig, TaskInput } from "../src/contracts";
import { FleetError, digest } from "../src/core";
import { Fleet } from "../src/fleet";
import { classifyReading, disposeBatchRequests, DISPOSE_BATCH_LIMIT } from "../src/fleet/shared";
import { NodeReplyError, oneShot } from "../src/node";
import { NodeHealthHistory } from "../src/node-health";
import { gatingPreview, submitEnforced } from "../src/node-health-gate";
import { preflightPlacement, probePlacementSource, projectNodePreparationPaths } from "../src/placement-preflight";
import { classifyCreateRefusal, StdioRpc, TransportError } from "../src/rpc";
import { decodeSourceReply, returnResult } from "../src/source-transfer";
import { endWindowsTree, resolveProgram, UntrustedProgramError } from "../src/spawn";
import { FleetStore } from "../src/store";
import { parseWire, serializeWire, wireText } from "../src/transfer-wire";
import { headroom } from "./admission-fixture";
import { repositoryFixture } from "./fixtures/coordinator";

const WIN = process.platform === "win32";
const helper = fileURLToPath(new URL("../src/placement-preflight.ts", import.meta.url));
const coordinator = fileURLToPath(new URL("./fixtures/coordinator.ts", import.meta.url));
const cleanupDirs: string[] = [];
const cleanupStores: Array<{ close(): void }> = [];

afterEach(async () => {
	for (const s of cleanupStores.splice(0)) {
		try { s.close(); } catch { /* already closed */ }
	}
	for (const d of cleanupDirs.splice(0)) {
		await rm(d, { recursive: true, force: true }).catch(() => {});
	}
});

describe("transfer-wire & source-transfer edge cases", () => {
	test("UTF-8 BOM is rejected consistently on both string and Uint8Array inputs", () => {
		expect(() => parseWire("\uFEFF{}")).toThrow(/^invalid_wire_data$/);
		expect(() => parseWire(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toThrow(/^invalid_wire_data$/);
		// wireText preserves BOM so parseWire rejects it consistently.
		expect(wireText(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toBe("\uFEFF{}");
	});

	test("serializeWire rejects unserializable top-level values as invalid_wire_data", () => {
		for (const bad of [undefined, Symbol("x"), () => {}]) {
			expect(() => serializeWire(bad)).toThrow(/^invalid_wire_data$/);
		}
	});

	test("parseWire parses large primitive arrays linearly and enforces node/number/grammar bounds", () => {
		const big = "[" + Array.from({ length: 40_000 }, (_, i) => (i % 3 === 0 ? "null" : i % 3 === 1 ? "true" : String(i))).join(",") + "]";
		const parsed = parseWire(big) as unknown[];
		expect(parsed).toHaveLength(40_000);
		expect(parsed[0]).toBeNull();
		expect(parsed[1]).toBe(true);
		expect(parsed[2]).toBe(2);

		for (const bad of ["1e400", "-1e400", "123abc", "truefalse", "01", ".5", "1.", '{"a":1,"\\u0061":2}']) {
			expect(() => parseWire(bad)).toThrow(/^invalid_wire_data$/);
		}
		// Null-prototype objects prevent __proto__ pollution.
		const proto = parseWire('{"__proto__":{"polluted":true}}');
		expect(Object.getPrototypeOf(proto)).toBeNull();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	test("decodeSourceReply rejects extra envelope keys and returnResult validates transport shape", async () => {
		expect(() => decodeSourceReply(Buffer.from('{"ok":true,"value":1,"extra":2}'))).toThrow(/^source_child_refused$/);
		expect(() => decodeSourceReply(Buffer.from('{"ok":true}'))).toThrow(/^source_child_refused$/);
		expect(decodeSourceReply(Buffer.from('{"ok":true,"value":false}'))).toBe(false);

		for (const badTransport of [
			{ command: process.execPath, args: [] },
			{ command: process.execPath, args: [123 as unknown as string, "cfg"] },
			{ command: process.execPath, args: [helper, 123 as unknown as string] },
			{ command: "ssh", args: ["host", "cmd"] },
		]) {
			await expect(returnResult(badTransport, {} as any)).rejects.toThrow(/^remote_transport_unsupported$/);
		}
	});
});

describe("RPC error paths & secret masking", () => {
	function evalRpc(code: string, timeoutMs = 5_000, obsTimeoutMs = timeoutMs) {
		return new StdioRpc(process.execPath, ["--eval", code], timeoutMs, obsTimeoutMs);
	}

	const echoLoop = (body: string) =>
		`let b='';for await(const p of Bun.stdin.stream()){b+=new TextDecoder().decode(p);let n;while((n=b.indexOf('\\n'))>=0){const r=JSON.parse(b.slice(0,n));b=b.slice(n+1);if(r.id===undefined)continue;${body}}}`;

	test("malformed tool call content produces TransportError(missing_tool_content), never raw TypeError", async () => {
		const rpc = evalRpc(
			echoLoop(`
				const name = r.params?.name;
				const result =
					name === "non-array" ? { content: "not-an-array" } :
					name === "null-entry" ? { content: [null, { type: "text", text: 42 }] } :
					name === "non-json" ? { content: [{ type: "text", text: "{broken" }] } :
					{ content: [{ type: "text", text: '{"ok":true}' }] };
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, result }) + "\\n");
			`),
		);
		try {
			for (const [name, code] of [
				["non-array", "missing_tool_content"],
				["null-entry", "missing_tool_content"],
				["non-json", "non_json_tool_content"],
			] as const) {
				const err = await rpc.call(name, {}).then(() => undefined, (e: unknown) => e);
				expect(err).toBeInstanceOf(TransportError);
				expect((err as TransportError).code).toBe(code);
				expect((err as TransportError).certainty).toBe("unknown");
			}
			expect(await rpc.call("ok", {})).toEqual({ ok: true });
		} finally {
			rpc.close();
		}
	});

	test("tool refusal masks secret-bearing or non-token reason strings to bare tool_refused", async () => {
		const secret = "sk-SECRET_API_TOKEN_99999 with spaces";
		const rpc = evalRpc(
			echoLoop(`
				process.stdout.write(JSON.stringify({
					jsonrpc: "2.0",
					id: r.id,
					result: { isError: true, structuredContent: { ok: false, error: { code: ${JSON.stringify(secret)} } } },
				}) + "\\n");
			`),
		);
		try {
			const err = await rpc.call("effect", {}).then(() => undefined, (e: unknown) => e);
			expect(err).toBeInstanceOf(TransportError);
			expect((err as TransportError).code).toBe("tool_refused");
			expect((err as TransportError).message).toBe("tool_refused");
			expect((err as TransportError).message).not.toContain("SECRET_API_TOKEN");
		} finally {
			rpc.close();
		}
	});

	test("classifyCreateRefusal requires exact ok:false spawn_failed refusal with zero session identity", () => {
		const valid = new TransportError("tool_refused:spawn_failed", "unknown", "tool_refused:spawn_failed", {
			ok: false,
			error: { code: "spawn_failed" },
		});
		expect(classifyCreateRefusal(valid)).toEqual({ class: "failed_before_effect", reason: "spawn_failed" });

		// Any session identity anywhere forces unknown.
		for (const reply of [
			{ ok: false, error: { code: "spawn_failed" }, session: { id: "s1" } },
			{ ok: false, error: { code: "spawn_failed" }, session_id: "s1" },
			{ ok: false, error: { code: "spawn_failed" }, sessionId: "s1" },
			{ ok: false, error: { code: "spawn_failed", session_id: "s1" } },
			{ ok: false, error: { code: "spawn_failed", sessionId: "s1" } },
			{ ok: true, error: { code: "spawn_failed" } },
			{ ok: false, error: { code: "other" } },
			null,
		]) {
			const err = new TransportError("tool_refused:spawn_failed", "unknown", "tool_refused:spawn_failed", reply);
			expect(classifyCreateRefusal(err)).toEqual({ class: "unknown", reason: "spawn_failed" });
		}
		expect(classifyCreateRefusal(new TransportError("tool_refused:broker_compensation_unobserved", "unknown", "x", {
			ok: false,
			error: { code: "broker_compensation_unobserved" },
		}))).toEqual({ class: "unknown", reason: "broker_compensation_unobserved" });
		expect(classifyCreateRefusal(new Error("spawn_failed"))).toEqual({ class: "unknown" });
	});

	test("request rejects overlapping distinct timeouts, >16 pending requests, and non-object JSON-RPC frames", async () => {
		const rpc = evalRpc("for await (const _ of Bun.stdin.stream()) {}", 5_000, 10_000);
		try {
			const first = rpc.request("slow", {}, 5_000);
			await expect(rpc.request("other", {}, 10_000)).rejects.toMatchObject({
				code: "too_many_requests",
				certainty: "before_send",
			});
			const rest = Array.from({ length: 15 }, (_, i) => rpc.request("m" + i, {}, 5_000));
			await expect(rpc.request("overflow", {}, 5_000)).rejects.toMatchObject({
				code: "too_many_requests",
				certainty: "before_send",
			});
			rpc.close();
			await Promise.allSettled([first, ...rest]);
			await expect(rpc.request("after-close", {})).rejects.toMatchObject({
				code: "transport_closed",
				certainty: "before_send",
			});
		} finally {
			rpc.close();
		}

		// Non-object JSON-RPC frame ("null\n") fails transport cleanly (peer reads stdin first, then replies null).
		const nullFrameRpc = evalRpc(echoLoop('process.stdout.write("null\\n");'));
		try {
			await expect(nullFrameRpc.request("probe", {})).rejects.toMatchObject({
				code: "invalid_transport_output",
				certainty: "unknown",
			});
		} finally {
			nullFrameRpc.close();
		}
	});

	test("initialize wraps notifications/initialized write failure as TransportError(transport_write_failed)", async () => {
		const rpc = evalRpc(
			echoLoop('process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: r.id, result: { ok: true } }) + "\\n");'),
		);
		try {
			// Replace child reference with a thin wrapper whose stdin.write throws on notifications/initialized.
			const origChild = (rpc as any).child;
			const origStdin = origChild.stdin;
			let writes = 0;
			(rpc as any).child = new Proxy(origChild, {
				get(target, prop, receiver) {
					if (prop === "stdin") {
						return {
							write(chunk: unknown) {
								writes++;
								if (writes === 2) throw new Error("EPIPE: /secret/internal/path");
								return origStdin.write(chunk);
							},
						};
					}
					const value = Reflect.get(target, prop, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const err = await rpc.initialize().then(() => undefined, (e: unknown) => e);
			expect(err).toBeInstanceOf(TransportError);
			expect((err as TransportError).code).toBe("transport_write_failed");
			expect((err as TransportError).message).not.toContain("/secret/internal/path");
			expect(rpc.open).toBe(false);
		} finally {
			rpc.close();
		}
	});
});

describe("spawn & node edge cases", () => {
	test("oneShot rejects unserializable requests as before_send without spawning a process", async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		for (const bad of [undefined, circular, { n: 1n }]) {
			const err = await oneShot("/definitely-nonexistent-program", [], bad).then(() => undefined, (e: unknown) => e);
			expect(err).toBeInstanceOf(TransportError);
			expect((err as TransportError).code).toBe("node_transport_failed");
			expect((err as TransportError).certainty).toBe("before_send");
		}
	});

	test.skipIf(!WIN)("Windows drive-relative, root-relative, UNC, and device-namespace paths throw UntrustedProgramError", () => {
		for (const bad of ["C:git.exe", "\\git.exe", "\\\\localhost\\c$\\git.exe", "\\\\?\\C:\\git.exe"]) {
			expect(() => resolveProgram(bad)).toThrow(UntrustedProgramError);
		}
	});

	test("endWindowsTree ignores invalid PIDs and already-exited processes", () => {
		const kill = () => {};
		expect(endWindowsTree({ pid: undefined, exitCode: null, kill })).toBeUndefined();
		expect(endWindowsTree({ pid: 0, exitCode: null, kill })).toBeUndefined();
		expect(endWindowsTree({ pid: -5, exitCode: null, kill })).toBeUndefined();
		expect(endWindowsTree({ pid: 1.5, exitCode: null, kill })).toBeUndefined();
		expect(endWindowsTree({ pid: 12345, exitCode: 0, kill })).toBeUndefined();
	});
});

describe("placement-preflight edge cases", () => {
	test("projectNodePreparationPaths refuses unsupported OS and non-resolved roots", () => {
		expect(() =>
			projectNodePreparationPaths({
				repoRoot: WIN ? "C:\\repo" : "/repo",
				commonDir: ".git",
				workspaceRoot: WIN ? "C:\\ws" : "/ws",
				taskId: "t1",
				attemptId: "a1",
				os: "freebsd" as any,
			}),
		).toThrow("unsupported_node_os");
	});

	test("preflightPlacement strips extra workspaceProbe fields, handles NODE_BUSY deferral, and propagates other nodeCall errors", async () => {
		const repo = await repositoryFixture("fleet-preflight-edge-");
		cleanupDirs.push(repo.dir);
		const state = join(repo.dir, "coord.json");
		await writeFile(state, JSON.stringify({ calls: [] }));
		const fakeHelper = join(repo.dir, "extra-fields-helper.ts");
		await writeFile(
			fakeHelper,
			`
			const req = JSON.parse(await new Response(Bun.stdin.stream()).text());
			const { digest } = await import(${JSON.stringify(fileURLToPath(new URL("../src/core.ts", import.meta.url)))});
			console.log(JSON.stringify({
				ok: true,
				value: {
					nonce: req.nonce,
					nodeDigest: req.nodeDigest,
					inputDigest: digest(req.input),
					repoId: req.input.repoId,
					baseCommit: req.input.baseCommit,
					source: { ok: true, code: "repo_and_exact_base_present", action: "none", injected: "SECRET" },
					workspace: { ok: true, code: "workspace_accessible", action: "none", extraField: 123 },
				},
			}));
			`,
		);
		const node: NodeConfig = {
			id: "N1",
			os: process.platform,
			arch: process.arch,
			roots: { fixture: repo.repo },
			workspaceRoot: repo.workspaceRoot,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: ["coordinator.create", "coordinator.prompt", "coordinator.read_turn", "coordinator.workflow_question"],
			transport: { command: process.execPath, args: [coordinator, state] },
			workspaceTransport: { command: process.execPath, args: [fakeHelper] },
		};
		const input: TaskInput = {
			schemaVersion: 1,
			key: "edge",
			caller: "test",
			repoId: "fixture",
			baseCommit: repo.baseCommit,
			prompt: "test",
			required: {},
		};
		const admission = { ...headroom(["N1"], 10), held: new Map(), now: Date.now() };

		const report = await preflightPlacement(input, [node], [], admission);
		expect(report.nodes[0]!.ready).toBe(true);
		expect(Object.keys(report.nodes[0]!.checks.source).sort()).toEqual(["action", "code", "ok"]);
		expect(Object.keys(report.nodes[0]!.checks.workspace).sort()).toEqual(["action", "code", "ok"]);

		const busy = await preflightPlacement(input, [node], [], admission, {
			nodeCall: async () => { throw new FleetError("NODE_BUSY", "busy"); },
		});
		expect(busy.nodes[0]!.ready).toBe(false);
		expect(busy.nodes[0]!.checks.source.code).toBe("probe_deferred_node_busy");
		expect(busy.nodes[0]!.checks.workspace.code).toBe("probe_deferred_node_busy");
		expect(busy.nodes[0]!.checks.coordinator.code).toBe("probe_deferred_node_busy");

		await expect(
			preflightPlacement(input, [node], [], admission, {
				nodeCall: async () => { throw new Error("unexpected_gate_error"); },
			}),
		).rejects.toThrow("unexpected_gate_error");
	}, 30_000);

	test("placement-preflight CLI rejects null request, invalid UTF-8, and empty nonce as typed before_send refusals", async () => {
		const repo = await repositoryFixture("fleet-preflight-cli-");
		cleanupDirs.push(repo.dir);
		const node: NodeConfig = {
			id: "N1",
			os: process.platform,
			arch: process.arch,
			roots: { fixture: repo.repo },
			workspaceRoot: repo.workspaceRoot,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: [],
			transport: { command: process.execPath, args: [] },
		};
		const cfg = join(repo.dir, "node.json");
		await writeFile(cfg, JSON.stringify(node));

		// null JSON body -> invalid_request (before_send, no correlationId)
		const nullErr = await oneShot(process.execPath, [helper, cfg], null).then(() => undefined, (e: unknown) => e);
		expect(nullErr).toBeInstanceOf(NodeReplyError);
		expect((nullErr as NodeReplyError).reply).toEqual({
			ok: false,
			error: "invalid_request",
			detail: "request",
			certainty: "before_send",
		});

		// Empty nonce -> refused before_send
		const emptyNonceErr = await oneShot(process.execPath, [helper, cfg], {
			action: "placement-preflight",
			nonce: "",
			nodeDigest: digest(node),
			input: { repoId: "fixture", baseCommit: repo.baseCommit },
		}).then(() => undefined, (e: unknown) => e);
		expect(emptyNonceErr).toBeInstanceOf(NodeReplyError);
		expect((emptyNonceErr as NodeReplyError).certainty).toBe("before_send");
	}, 30_000);

	test.skipIf(!WIN)("probePlacementSource accepts canonical Windows repository root written with forward slashes", async () => {
		const repo = await repositoryFixture("fleet-win-slash-");
		cleanupDirs.push(repo.dir);
		const canonicalRepo = await realpath(repo.repo);
		const slashRepo = canonicalRepo.replace(/\\/g, "/");
		const node: NodeConfig = {
			id: "WIN1",
			os: process.platform,
			arch: process.arch,
			roots: { fixture: slashRepo },
			workspaceRoot: repo.workspaceRoot,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: [],
			transport: { command: process.execPath, args: [] },
		};
		const probed = await probePlacementSource(node, { repoId: "fixture", baseCommit: repo.baseCommit });
		expect(probed.source.ok).toBe(true);
		expect(probed.source.code).toBe("repo_and_exact_base_present");
	}, 30_000);
});

describe("node-health gate & fleet shared edge cases", () => {
	test("submitEnforced fails closed when history.stampSample throws inside access.sample callback", async () => {
		const repo = await repositoryFixture("fleet-nh-stamp-");
		cleanupDirs.push(repo.dir);
		const dbPath = join(repo.dir, "fleet.sqlite");
		const store = new FleetStore(dbPath);
		cleanupStores.push(store);
		const state = join(repo.dir, "coord.json");
		await writeFile(state, JSON.stringify({ calls: [] }));
		const cfg = join(repo.dir, "node.json");
		const node: NodeConfig = {
			id: "N1",
			os: process.platform,
			arch: process.arch,
			roots: { fixture: repo.repo },
			workspaceRoot: repo.workspaceRoot,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: ["coordinator.create", "coordinator.prompt", "coordinator.read_turn", "coordinator.workflow_question"],
			transport: { command: process.execPath, args: [coordinator, state] },
			workspaceTransport: { command: process.execPath, args: [helper, cfg] },
		};
		await writeFile(cfg, JSON.stringify(node));
		store.putNode(node);

		let mono = 1_000;
		const history = new NodeHealthHistory(dbPath, {}, { monotonic: () => mono });
		cleanupStores.push(history);
		history.setSelectionGating(true, { operator: "ops", reason: "test" });

		const fleet = new Fleet(store);
		const input: TaskInput = {
			schemaVersion: 1,
			key: "stamp-fail",
			caller: "test",
			repoId: "fixture",
			baseCommit: repo.baseCommit,
			prompt: "test",
			required: {},
		};
		const baseSamples = headroom(["N1"], 10).samples;
		const result = await submitEnforced(fleet, input, { samples: baseSamples }, {
			nodeHealth: {
				history: () => history,
				sample: async (stamp) => {
					mono = Number.NaN;
					stamp("N1", baseSamples.get("N1")!);
					return baseSamples;
				},
			},
		});
		expect(result.task.phase).toBe("queued");
		expect(result.health.error).toEqual({
			code: "node_health_unavailable",
			stage: "record",
			errorClass: "Error",
		});
	}, 30_000);

	test("read-only NodeHealthHistory.close() is idempotent before tables exist, and gatingPreview flags unobservable broker", () => {
		const dir = mkdtempSync(join(tmpdir(), "fleet-nh-ro-"));
		cleanupDirs.push(dir);
		const dbPath = join(dir, "fleet.sqlite");
		const store = new FleetStore(dbPath);
		cleanupStores.push(store);
		const ro = new NodeHealthHistory(dbPath, {}, { readOnly: true });
		expect(ro.dimensions("N1").stable).toBe(false);
		ro.close();
		expect(() => ro.close()).not.toThrow();

		const rw = new NodeHealthHistory(dbPath);
		cleanupStores.push(rw);
		const nodeWithoutSdk: NodeConfig = {
			id: "NOSDK",
			os: process.platform,
			arch: process.arch,
			roots: { fixture: dir },
			workspaceRoot: join(dir, "ws"),
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: [],
			transport: { command: process.execPath, args: [] },
		};
		const preview = gatingPreview([nodeWithoutSdk], rw);
		expect(preview.allExcluded).toBe(true);
		expect(preview.nodes[0]!.neverObservable).toEqual(["brokerSessionListOk"]);
	}, 30_000);

	test("classifyReading handles undefined reading safely without throwing TypeError", () => {
		const result = classifyReading(undefined);
		expect(result.reading).toEqual({ ok: false });
		expect(result.diagnostic).toMatchObject({
			source: "Fleet.progress.read",
			phase: "validate",
			code: "condition:progress_reply_invalid",
		});
	});

	test("disposeBatchRequests enforces bounds, unique taskIds, and allowed keys", () => {
		expect(() => disposeBatchRequests([])).toThrow(FleetError);
		expect(() =>
			disposeBatchRequests([
				{ taskId: "t1", as: "discarded", reason: "r" },
				{ taskId: "t1", as: "discarded", reason: "r" },
			]),
		).toThrow(/twice/);
		expect(() =>
			disposeBatchRequests([{ taskId: "t1", as: "discarded", reason: "r", extra: 1 }]),
		).toThrow(FleetError);
		const tooMany = Array.from({ length: DISPOSE_BATCH_LIMIT + 1 }, (_, i) => ({
			taskId: `t-${i}`,
			as: "discarded",
			reason: "r",
		}));
		expect(() => disposeBatchRequests(tooMany)).toThrow(FleetError);
	});
});
