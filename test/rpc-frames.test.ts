import { expect, test } from "bun:test";
import { StdioRpc, TransportError } from "../src/rpc";

const rpcTimeoutMs = 5_000;
const testTimeoutMs = 8_000;

function peer(handle: string) {
	const program = `
		const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
		const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const chunk of Bun.stdin.stream()) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline;
			while ((newline = buffer.indexOf("\\n")) !== -1) {
				const request = JSON.parse(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
				${handle}
			}
		}
	`;
	return new StdioRpc(process.execPath, ["--eval", program], rpcTimeoutMs);
}

async function rejection(pending: Promise<unknown>, ...codes: string[]) {
	const error: unknown = await pending.catch((reason: unknown) => reason);
	expect(error).toBeInstanceOf(TransportError);
	if (!(error instanceof TransportError)) throw new Error("expected TransportError");
	expect(codes).toContain(error.code);
	expect(error.message).toBe(error.code);
	expect(error.certainty).toBe("unknown");
	expect(error.publicResponse).toBeUndefined();
}

for (const [label, frame] of [
	["malformed JSON", `process.stdout.write('{broken}\\n');`],
	["wrong ID type", `reply(String(request.id), 'not a receipt');`],
	["wrong version type", `send({ jsonrpc: 2, id: request.id, result: true });`],
]) {
	test(`${label} rejects all pending requests with a bounded transport error`, async () => {
		const rpc = peer(`if (request.method === 'second') { ${frame} }`);
		try {
			await Promise.all([
				rejection(rpc.request("first", {}), "invalid_transport_output"),
				rejection(rpc.request("second", {}), "invalid_transport_output"),
			]);
			expect(rpc.open).toBe(false);
			await expect(rpc.request("third", {})).rejects.toMatchObject({
				code: "transport_closed", certainty: "before_send",
			});
		} finally {
			rpc.close();
		}
	}, testTimeoutMs);
}

test("ill-typed and contradictory replies cannot settle a request as successful", async () => {
	const rpc = peer(`
		const envelope = { jsonrpc: "2.0", id: request.id };
		if (request.method === "null-error") send({ ...envelope, error: null, result: true });
		else if (request.method === "string-error") send({ ...envelope, error: "fixture detail" });
		else if (request.method === "both") send({ ...envelope, error: { code: -32601, message: "fixture detail" }, result: true });
		else if (request.method === "server-request") send({ ...envelope, method: "peer/probe", result: true });
		else reply(request.id, "still usable");
	`);
	try {
		await Promise.all([
			rejection(rpc.request("null-error", {}), "invalid_rpc_result"),
			rejection(rpc.request("string-error", {}), "invalid_rpc_result"),
			rejection(rpc.request("both", {}), "invalid_rpc_result"),
			rejection(rpc.request("server-request", {}), "invalid_rpc_result"),
			expect(rpc.request("probe", {})).resolves.toBe("still usable"),
		]);
	} finally {
		rpc.close();
	}
}, testTimeoutMs);

test("an unknown method maps to rpc_error without exposing the peer's error detail", async () => {
	const rpc = peer(`
		if (request.method === "probe") reply(request.id, true);
		else send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "fixture detail" } });
	`);
	try {
		await rejection(rpc.request("unknown/method", { fixture: true }), "rpc_error");
		expect(await rpc.request("probe", {})).toBe(true);
	} finally {
		rpc.close();
	}
}, testTimeoutMs);

test("huge unmatched and duplicate response IDs do not steal a pending result", async () => {
	const rpc = peer(`
		if (request.method === "first") {
			reply(request.id, "first result");
		} else {
			reply(Number.MAX_SAFE_INTEGER + 1, "unmatched");
			reply(request.id - 1, "duplicate");
			reply(request.id, "second result");
		}
	`);
	try {
		const first = rpc.request("first", {});
		const second = rpc.request("second", {});
		expect(await Promise.all([first, second])).toEqual(["first result", "second result"]);
	} finally {
		rpc.close();
	}
}, testTimeoutMs);

test("a partial response is reassembled; a JSON prefix without its delimiter is not a receipt", async () => {
	const rpc = peer(`
		if (request.method === "split") {
			process.stdout.write('{"jsonrpc":"2.0","id":' + request.id + ',"result":');
		} else if (request.method === "finish") {
			process.stdout.write('"assembled"}\\n');
			reply(request.id, "ack");
		} else if (request.method === "undelimited") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: true }));
		} else {
			process.stdout.write('not a delimiter\\n');
		}
	`);
	try {
		expect(await Promise.all([rpc.request("split", {}), rpc.request("finish", {})]))
			.toEqual(["assembled", "ack"]);
		await Promise.all([
			rejection(rpc.request("undelimited", {}), "invalid_transport_output"),
			rejection(rpc.request("trailing-data", {}), "invalid_transport_output"),
		]);
	} finally {
		rpc.close();
	}
}, testTimeoutMs);

test("exit after flushing half a reply rejects every pending request without a timeout", async () => {
	const rpc = peer(`
		if (request.method === "second") {
			const flushed = Promise.withResolvers();
			process.stdout.write('{"jsonrpc":"2.0","id":' + request.id, flushed.resolve);
			await flushed.promise;
			process.exit(1);
		}
	`);
	try {
		// Stdout EOF and the exit event can arrive in either order.
		await Promise.all([
			rejection(rpc.request("first", {}), "invalid_transport_output", "transport_exited"),
			rejection(rpc.request("second", {}), "invalid_transport_output", "transport_exited"),
		]);
		expect(rpc.open).toBe(false);
	} finally {
		rpc.close();
	}
}, testTimeoutMs);
