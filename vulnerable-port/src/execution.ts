import type { NodeConfig, SessionAuthority } from "./contracts";
import { demand } from "./core";
import { TransportError } from "./rpc";

/** Capture public authority for persistence before any retirement effect. */
export async function readSessionAuthority(
	node: NodeConfig,
	sessionId: string,
	cwd: string,
): Promise<SessionAuthority> {
	const response: any = await publicSdk(
		node,
		[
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
		],
		{ resolveSessionId: sessionId },
	);
	const result = response?.result;
	demand(
		response?.type === "broker_response" &&
			response.ok === true &&
			Number.isSafeInteger(result?.indexSeq) &&
			result.indexSeq >= 0 &&
			Array.isArray(result.sessions) &&
			result.sessions.length === 1 &&
			response.continuationCursor === undefined &&
			result.continuationCursor === undefined,
		"SESSION_AUTHORITY_REQUIRED",
		"Exact unpaginated public session authority required",
	);
	const row = result.sessions[0];
	demand(
		row?.sessionId === sessionId &&
			row.locator?.cwd === cwd &&
			Number.isSafeInteger(row.endpointGeneration) &&
			row.endpointGeneration > 0 &&
			typeof row.endpointIncarnation === "string" &&
			/^[a-f0-9]{64}$/.test(row.endpointIncarnation) &&
			row.live === true &&
			row.ambiguous === false &&
			row.terminalUncertain === false &&
			row.terminal === false,
		"SESSION_AUTHORITY_REQUIRED",
		"Exact live public session authority required",
	);
	return {
		sessionId: row.sessionId,
		cwd: row.locator.cwd,
		endpointGeneration: row.endpointGeneration,
		endpointIncarnation: row.endpointIncarnation,
	};
}

/** Normal lifecycle close consumes only the previously persisted exact authority. */
export async function closeOwnedSession(
	node: NodeConfig,
	authority: SessionAuthority,
	key: string,
): Promise<unknown> {
	demand(
		typeof authority?.sessionId === "string" &&
			authority.sessionId.length > 0 &&
			typeof authority.cwd === "string" &&
			authority.cwd.length > 0 &&
			Number.isSafeInteger(authority.endpointGeneration) &&
			authority.endpointGeneration > 0 &&
			typeof authority.endpointIncarnation === "string" &&
			/^[a-f0-9]{64}$/.test(authority.endpointIncarnation) &&
			typeof key === "string" &&
			key.length > 0,
		"SESSION_AUTHORITY_REQUIRED",
		"Complete retained session authority and durable close key required",
	);
	return publicSdk(
		node,
		[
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
		],
		{
			sessionId: authority.sessionId,
			endpointGeneration: authority.endpointGeneration,
			endpointIncarnation: authority.endpointIncarnation,
		},
		30000,
	);
}

/** Read-only, exact original-command lookup through the configured public SDK CLI. */
export async function readExecution(
	node: NodeConfig,
	sessionId: string,
	commandId: string,
	turnId: string,
): Promise<unknown> {
	const response: any = await publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"query",
			sessionId,
			"--query",
			"turn.result",
			"--json-input-stdin",
			"--attach-only",
			"--json",
		],
		{ kind: "prompt", commandId, turnId },
	);
	demand(
		response.type === "query_response" &&
			response.ok === true &&
			response.result?.kind === "prompt" &&
			response.result.commandId === commandId &&
			response.result.turnId === turnId,
		"EXECUTION_BINDING",
		"Exact original runtime result required",
	);
	return response.result;
}

/** Public Broker operator route returns {ok,result}, not a filesystem one-shot envelope. */
export async function abortOwnedSession(
	node: NodeConfig,
	sessionId: string,
	key: string,
): Promise<unknown> {
	return publicSdk(
		node,
		[
			"sdk",
			"session",
			"raw",
			"control",
			sessionId,
			"--op",
			"turn.abort",
			"--json-input-stdin",
			"--idempotency-key",
			key,
			"--confirm",
			"--attach-only",
			"--json",
		],
		{ mode: "terminal", scope: "owned", operator: true },
	);
}

async function publicSdk(
	node: NodeConfig,
	args: string[],
	input: unknown,
	timeoutMs = 10000,
): Promise<unknown> {
	const transport = node.sdkTransport;
	demand(
		transport,
		"SDK_TRANSPORT_REQUIRED",
		"Exact execution lookup requires explicit public SDK transport",
	);
	const child = Bun.spawn([transport.command, ...transport.args, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, GJC_SDK_BROKER_AUTOSTART: "0" },
	});
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			child.kill();
			reject(new TransportError("execution_query_timeout", "unknown"));
		}, timeoutMs);
	});
	async function bounded(stream: ReadableStream<Uint8Array>) {
		const reader = stream.getReader();
		let size = 0;
		const chunks: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > 1024 * 1024) {
				child.kill();
				throw new TransportError("execution_query_output_limit", "unknown");
			}
			chunks.push(value);
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks),
		);
	}
	try {
		child.stdin.write(JSON.stringify(input));
		child.stdin.end();
		const [stdout, , exit] = await Promise.race([
			Promise.all([bounded(child.stdout), bounded(child.stderr), child.exited]),
			deadline,
		]);
		const response: unknown = JSON.parse(stdout);
		if (exit !== 0)
			throw new TransportError(
				"EXECUTION_QUERY_FAILED",
				"unknown",
				"Public SDK execution lookup refused",
				response,
			);
		return response;
	} catch (error) {
		if (error instanceof TransportError) throw error;
		throw new TransportError("invalid_public_sdk_response", "unknown");
	} finally {
		clearTimeout(timer!);
		child.kill();
	}
}

export function settledExecution(value: any): boolean {
	return Boolean(
		value &&
			["terminal_ok", "failed"].includes(value.status) &&
			value.receiptState === "present" &&
			Number.isFinite(value.terminalAt) &&
			value.terminalAt > 0 &&
			value.outcome &&
			(value.status === "terminal_ok"
				? value.outcome.kind === "stopped" &&
					[
						"end_turn",
						"max_tokens",
						"max_turn_requests",
						"refusal",
						"cancelled",
					].includes(value.outcome.reason) &&
					["agent", "client_cancel"].includes(value.outcome.provenance)
				: value.outcome.kind === "failed" &&
					["prompt_failed", "prompt_deadline_exceeded"].includes(
						value.outcome.code,
					) &&
					["agent_failed", "deadline"].includes(value.outcome.provenance) &&
					typeof value.outcome.message === "string" &&
					value.outcome.message.length > 0),
	);
}
