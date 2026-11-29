import { expect, test } from "bun:test";
import { StdioRpc, TransportError } from "../src/rpc";

const server = (result: string) =>
	`let b='';for await(const p of Bun.stdin.stream()){b+=new TextDecoder().decode(p);let n;while((n=b.indexOf('\\n'))>=0){const r=JSON.parse(b.slice(0,n));b=b.slice(n+1);if(r.id===undefined)continue;process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:${result}})+'\\n')}}`;
for (const [name, run] of [
	["call", (rpc: StdioRpc) => rpc.call("x", {})],
	["tools", (rpc: StdioRpc) => rpc.tools()],
] as const)
	test(`a null JSON-RPC result from ${name} is a TransportError, not a TypeError`, async () => {
		const rpc = new StdioRpc(process.execPath, ["--eval", server("null")], 2000);
		try {
			await expect(run(rpc)).rejects.toBeInstanceOf(TransportError);
		} finally {
			rpc.close();
		}
	});
