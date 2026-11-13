import type { NodeConfig } from "./contracts";
import { nodeRpcTimeoutMs } from "./core";
import { sha256 } from "./workspace";

export class TransportError extends Error {
	/** The per-call limit that expired; set only on `transport_timeout` from StdioRpc. */
	declare timeoutMs?: number;
	constructor(
		public code: string,
		public certainty: "before_send" | "unknown",
		message = code,
		public publicResponse?: unknown,
	) {
		super(message);
	}
}
/**
 * The only constructor of a node's Coordinator RPC client. The per-call limit is the node's effective
 * `transport.timeoutMs` (see nodeRpcTimeoutMs) unless a caller with its own documented deadline
 * (onboarding probe, placement preflight) passes one explicitly.
 */
export function nodeRpc(node: Pick<NodeConfig, "os" | "transport">, timeoutMs = nodeRpcTimeoutMs(node)): StdioRpc {
	return new StdioRpc(node.transport.command, node.transport.args, timeoutMs);
}
/** Authenticated local process or an explicitly configured SSH stdio command; no shell or PTY. */
export class StdioRpc {
	private child: ReturnType<typeof Bun.spawn>;
	private nextId = 0;
	private pending = new Map<
		number,
		{
			resolve: (value: any) => void;
			reject: (e: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();
	private stopped = false;
	private stderrBytes = 0;
	private stderrHash = "";
	constructor(
		command: string,
		args: string[] = [],
		private timeoutMs = 30000,
	) {
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (typeof value === "string") env[key] = value;
		}
		this.child = Bun.spawn([command, ...args], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env,
		});
		this.readOutput();
		this.drainStderr();
		this.child.exited.then(() =>
			this.fail(new TransportError("transport_exited", "unknown")),
		);
	}
	private fail(error: Error) {
		if (this.stopped) return;
		this.stopped = true;
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(error);
		}
		this.pending.clear();
		this.child.kill();
	}
	private async drainStderr() {
		try {
			const reader = (
				this.child.stderr as ReadableStream<Uint8Array>
			).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				this.stderrBytes += value.length;
				this.stderrHash = sha256(this.stderrHash + sha256(value));
				if (this.stderrBytes > 1024 * 1024) {
					this.fail(new TransportError("stderr_limit", "unknown"));
					break;
				}
			}
		} catch {
			this.fail(new TransportError("stderr_failure", "unknown"));
		}
	}
	/** False once the transport failed or was closed: a request now would be refused before send. */
	get open(): boolean {
		return !this.stopped;
	}
	diagnostics() {
		return {
			stderrBytes: this.stderrBytes,
			stderrChainDigest: this.stderrHash,
		};
	}
	private async readOutput() {
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let buffer = "";
		try {
			const reader = (
				this.child.stdout as ReadableStream<Uint8Array>
			).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					buffer += decoder.decode();
					if (buffer.trim()) throw new Error("incomplete_frame");
					break;
				}
				buffer += decoder.decode(value, { stream: true });
				if (Buffer.byteLength(buffer) > 4 * 1024 * 1024)
					throw new Error("frame_limit");
				let nl: number;
				while ((nl = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					if (!line.trim()) continue;
					const message = JSON.parse(line);
					if (message.jsonrpc !== "2.0") throw new Error("invalid_rpc");
					if (message.id === undefined) continue;
					if (typeof message.id !== "number") throw new Error("invalid_rpc_id");
					const request = this.pending.get(message.id);
					if (!request) continue;
					this.pending.delete(message.id);
					clearTimeout(request.timer);
					if (message.error)
						request.reject(new TransportError("rpc_error", "unknown"));
					else if ("result" in message) request.resolve(message.result);
					else
						request.reject(new TransportError("invalid_rpc_result", "unknown"));
				}
			}
		} catch {
			this.fail(new TransportError("invalid_transport_output", "unknown"));
		}
	}
	async request(method: string, params: unknown): Promise<any> {
		if (this.stopped)
			throw new TransportError("transport_closed", "before_send");
		if (this.pending.size >= 16)
			throw new TransportError("too_many_requests", "before_send");
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const timeout = new TransportError("transport_timeout", "unknown");
				timeout.timeoutMs = this.timeoutMs;
				this.fail(timeout);
			}, this.timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				(this.child.stdin as any).write(
					JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
				);
			} catch {
				this.fail(new TransportError("transport_write_failed", "unknown"));
			}
		});
	}
	async initialize() {
		const result = await this.request("initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "gjc-fleet", version: "0.1.0" },
		});
		(this.child.stdin as any).write(
			JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
				"\n",
		);
		return result;
	}
	async tools(): Promise<any[]> {
		const list = await this.request("tools/list", {});
		if (!Array.isArray(list.tools))
			throw new TransportError("invalid_tools", "unknown");
		return list.tools;
	}
	async call(name: string, args: Record<string, unknown>): Promise<any> {
		const r = await this.request("tools/call", { name, arguments: args });
		let value = r.structuredContent;
		if (value === undefined) {
			const chunks = r.content
				?.filter((c: any) => c.type === "text")
				.map((c: any) => c.text);
			if (!chunks?.length)
				throw new TransportError("missing_tool_content", "unknown");
			try {
				value = JSON.parse(chunks.join("\n"));
			} catch {
				throw new TransportError("non_json_tool_content", "unknown");
			}
		}
		if (r.isError) {
			const reason = value?.error?.code ?? value?.reason;
			const code =
				typeof reason === "string" && /^[a-zA-Z0-9_:.-]{1,128}$/.test(reason)
					? "tool_refused:" + reason
					: "tool_refused";
			throw new TransportError(code, "unknown", code, value);
		}
		return value;
	}
	close() {
		this.fail(new TransportError("transport_closed", "unknown"));
	}
}
