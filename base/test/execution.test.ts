import { test, expect, spyOn } from "bun:test";
import {
	closeOwnedSession,
	readExecution,
	readSessionAuthority,
	settledExecution,
} from "../src/execution";
import type { NodeConfig, SessionAuthority } from "../src/contracts";
import { TransportError } from "../src/rpc";
function node(result: unknown): NodeConfig {
	return {
		sdkTransport: {
			command: process.execPath,
			args: [
				"--eval",
				`console.log(JSON.stringify(${JSON.stringify(result)}))`,
				"--",
			],
		},
	} as NodeConfig;
}
const receipt = {
	kind: "prompt",
	commandId: "original-command",
	turnId: "original-turn",
	status: "terminal_ok",
	receiptState: "present",
	terminalAt: 123,
	outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
};
const authority: SessionAuthority = {
	sessionId: 'owned "session"',
	cwd: "/workspace with spaces",
	endpointGeneration: 7,
	endpointIncarnation: "ab".repeat(32),
};
const authorityRow = {
	sessionId: authority.sessionId,
	locator: { cwd: authority.cwd },
	endpointGeneration: authority.endpointGeneration,
	endpointIncarnation: authority.endpointIncarnation,
	live: true,
	ambiguous: false,
	terminalUncertain: false,
	terminal: false,
	pid: 123,
	hostIncarnation: "cd".repeat(32),
};
function listing(sessions: unknown[], extra = {}) {
	return {
		type: "broker_response",
		ok: true,
		result: { indexSeq: 4, sessions, ...extra },
	};
}
function scriptedNode(script: string): NodeConfig {
	return {
		sdkTransport: { command: process.execPath, args: ["--eval", script, "--"] },
	} as NodeConfig;
}
test("authority capture uses only the narrow public raw list and whitelists durable identity", async () => {
	const args = [
		"sdk",
		"session",
		"raw",
		"global",
		"--op",
		"session.list",
		"--json-input-stdin",
		"--attach-only",
		"--page",
		"--limit",
		"2",
		"--json",
	];
	const configured = scriptedNode(`
		const input=JSON.parse(await new Response(Bun.stdin.stream()).text());
		const args=process.argv.slice(process.argv.indexOf('sdk'));
		if(JSON.stringify(args)!==${JSON.stringify(JSON.stringify(args))} ||
			JSON.stringify(input)!==${JSON.stringify(JSON.stringify({ resolveSessionId: authority.sessionId }))})process.exit(7);
		console.log(JSON.stringify(${JSON.stringify(listing([authorityRow]))}));
	`);
	expect(
		await readSessionAuthority(configured, authority.sessionId, authority.cwd),
	).toEqual(authority);
});
test("authority capture rejects mismatches, composite identities, pagination and unsafe state", async () => {
	const cases = [
		listing([{ ...authorityRow, endpointIncarnation: undefined }]),
		listing([
			{
				...authorityRow,
				endpointIncarnation: `${authorityRow.hostIncarnation}:${authorityRow.pid}`,
			},
		]),
		listing([{ ...authorityRow, endpointIncarnation: "AB".repeat(32) }]),
		listing([{ ...authorityRow, endpointIncarnation: "ab".repeat(31) }]),
		listing([{ ...authorityRow, sessionId: "another-session" }]),
		listing([{ ...authorityRow, locator: { cwd: authority.cwd + "/" } }]),
		listing([{ ...authorityRow, endpointGeneration: 0 }]),
		listing([{ ...authorityRow, endpointGeneration: 1.5 }]),
		listing([
			{ ...authorityRow, endpointGeneration: Number.MAX_SAFE_INTEGER + 1 },
		]),
		listing([{ ...authorityRow, live: false }]),
		listing([{ ...authorityRow, ambiguous: true }]),
		listing([{ ...authorityRow, ambiguous: undefined }]),
		listing([{ ...authorityRow, terminalUncertain: true }]),
		listing([{ ...authorityRow, terminalUncertain: undefined }]),
		listing([{ ...authorityRow, terminal: true }]),
		listing([{ ...authorityRow, terminal: undefined }]),
		listing([]),
		listing([authorityRow, authorityRow]),
		listing([authorityRow, { ...authorityRow, sessionId: "another-session" }]),
		listing([authorityRow], { continuationCursor: "next-page" }),
		{ ...listing([authorityRow]), continuationCursor: "next-page" },
		...[false, 0, null, "", {}, []].flatMap((continuationCursor) => [
			listing([authorityRow], { continuationCursor }),
			{ ...listing([authorityRow]), continuationCursor },
		]),
		{ ...listing([authorityRow]), ok: false },
		{ ...listing([authorityRow]), type: "query_response" },
		{ type: "broker_response", ok: true, result: { sessions: [authorityRow] } },
		null,
	];
	for (const response of cases)
		await expect(
			readSessionAuthority(node(response), authority.sessionId, authority.cwd),
		).rejects.toThrow("public session authority required");
});
test("authority capture permits unrelated safe list metadata", async () => {
	expect(
		await readSessionAuthority(
			node(listing([authorityRow], { diagnostic: "public metadata" })),
			authority.sessionId,
			authority.cwd,
		),
	).toEqual(authority);
});
test("normal close rejects incomplete retained authority and missing durable keys before spawning", async () => {
	const malformed: unknown[] = [
		null,
		undefined,
		{},
		...[
			{ sessionId: undefined },
			{ sessionId: "" },
			{ sessionId: 7 },
			{ cwd: undefined },
			{ cwd: "" },
			{ cwd: 7 },
			{ endpointGeneration: undefined },
			{ endpointGeneration: 0 },
			{ endpointGeneration: -1 },
			{ endpointGeneration: 1.5 },
			{ endpointGeneration: Number.MAX_SAFE_INTEGER + 1 },
			{ endpointGeneration: "7" },
			{ endpointIncarnation: undefined },
			{ endpointIncarnation: "" },
			{ endpointIncarnation: "AB".repeat(32) },
			{ endpointIncarnation: "ab".repeat(31) },
			{ endpointIncarnation: 7 },
		].map((patch) => ({ ...authority, ...patch })),
	];
	const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
		throw Error("unexpected child spawn");
	});
	try {
		for (const value of malformed)
			await expect(
				closeOwnedSession(node(null), value as SessionAuthority, "close-key"),
			).rejects.toThrow(
				"Complete retained session authority and durable close key required",
			);
		for (const key of [undefined, null, "", 7])
			await expect(
				closeOwnedSession(node(null), authority, key as string),
			).rejects.toThrow(
				"Complete retained session authority and durable close key required",
			);
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		spawn.mockRestore();
	}
});
test("normal close sends only pinned authority and durable key and returns the actual facade", async () => {
	const key = 'durable "close" key';
	const args = [
		"sdk",
		"session",
		"raw",
		"global",
		"--op",
		"session.close",
		"--idempotency-key",
		key,
		"--json-input-stdin",
		"--attach-only",
		"--json",
	];
	const input = {
		sessionId: authority.sessionId,
		endpointGeneration: authority.endpointGeneration,
		endpointIncarnation: authority.endpointIncarnation,
	};
	const response = {
		ok: true,
		operation: "session.close",
		result: { sessionId: authority.sessionId },
	};
	const configured = scriptedNode(`
		const input=JSON.parse(await new Response(Bun.stdin.stream()).text());
		const args=process.argv.slice(process.argv.indexOf('sdk'));
		if(JSON.stringify(args)!==${JSON.stringify(JSON.stringify(args))} ||
			JSON.stringify(input)!==${JSON.stringify(JSON.stringify(input))})process.exit(7);
		console.log(JSON.stringify(${JSON.stringify(response)}));
	`);
	expect(await closeOwnedSession(configured, authority, key)).toEqual(response);
	const unrelated = {
		ok: true,
		result: { nested: { closed: true, sessionId: authority.sessionId } },
	};
	expect(await closeOwnedSession(node(unrelated), authority, key)).toEqual(
		unrelated,
	);
});
test("nonzero public refusal preserves actual JSON and public certainty without inventing before-send", async () => {
	for (const outcomeCertainty of ["not-applied", "unknown"]) {
		const response = {
			ok: false,
			operation: "session.close",
			error: { code: "endpoint_identity_mismatch", outcomeCertainty },
		};
		const configured = scriptedNode(
			`console.error('private diagnostic');console.log(${JSON.stringify(JSON.stringify(response))});process.exitCode=1;`,
		);
		const error = await closeOwnedSession(
			configured,
			authority,
			"close-key",
		).catch((error) => error);
		expect(error).toBeInstanceOf(TransportError);
		expect(error.certainty).toBe("unknown");
		expect(error.publicResponse).toEqual(response);
		expect(error.message).not.toContain("private diagnostic");
	}
});
test("missing or malformed public output remains unknown without a fabricated public response", async () => {
	for (const script of [
		"console.error('private diagnostic');process.exitCode=1;",
		"console.log('not-json');process.exitCode=1;",
		"await Bun.write(Bun.stdout,new Uint8Array([255]));process.exitCode=1;",
		"console.log('x'.repeat(1024*1024+1));",
	]) {
		const error = await closeOwnedSession(
			scriptedNode(script),
			authority,
			"close-key",
		).catch((error) => error);
		expect(error).toBeInstanceOf(TransportError);
		expect(error.certainty).toBe("unknown");
		expect(error.publicResponse).toBeUndefined();
		expect(error.message).not.toContain("private diagnostic");
	}
});
test("public original-turn query accepts exact durable result and refuses another turn", async () => {
	expect(
		await readExecution(
			node({ type: "query_response", ok: true, result: receipt }),
			"owned-session",
			"original-command",
			"original-turn",
		),
	).toEqual(receipt);
	await expect(
		readExecution(
			node({
				type: "query_response",
				ok: true,
				result: { ...receipt, turnId: "successor" },
			}),
			"owned-session",
			"original-command",
			"original-turn",
		),
	).rejects.toThrow("Exact original runtime result");
});
test("runtime query transfers exact JSON through stdin rather than shell-sensitive argv", async () => {
	const commandId = 'command with "quotes"',
		turnId = "turn with space";
	const configured = {
		sdkTransport: {
			command: process.execPath,
			args: [
				"--eval",
				`const input=JSON.parse(await new Response(Bun.stdin.stream()).text());if(!process.argv.includes('--json-input-stdin')||process.argv.includes('--json-input')||input.kind!=='prompt')process.exit(7);console.log(JSON.stringify({type:'query_response',ok:true,result:{...${JSON.stringify(receipt)},commandId:input.commandId,turnId:input.turnId}}))`,
				"--",
			],
		},
	} as NodeConfig;
	expect(
		await readExecution(configured, "owned-session", commandId, turnId),
	).toEqual({ ...receipt, commandId, turnId });
});
test("acceptance unknown and evicted receipts never imply execution settlement", () => {
	expect(settledExecution(receipt)).toBe(true);
	for (const patch of [
		{ status: "accepted" },
		{ status: "in_flight" },
		{ status: "unknown" },
		{ receiptState: "evicted" },
		{ terminalAt: null },
		{ outcome: null },
		{ outcome: { kind: "pending" } },
		{ outcome: { kind: "" } },
		{ outcome: { kind: "stopped" } },
		{ status: "failed" },
	])
		expect(settledExecution({ ...receipt, ...patch })).toBe(false);
	expect(
		settledExecution({
			...receipt,
			status: "failed",
			outcome: {
				kind: "failed",
				code: "prompt_failed",
				provenance: "agent_failed",
				message: "controlled failure",
			},
		}),
	).toBe(true);
});
