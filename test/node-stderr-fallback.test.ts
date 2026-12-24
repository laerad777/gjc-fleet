import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NodeReplyError, oneShot } from "../src/node";

const logPath = resolve(import.meta.dir, "../src/.node-errors.log");

test("oneShot retains a shape-checked stderr correlation fallback in the hub log", async () => {
	const correlationId = randomUUID();
	const secret = "synthetic-stderr-secret";
	const script = `
		const reply = { ok: false, error: "internal", detail: "exception", certainty: "before_send", correlationId: ${JSON.stringify(correlationId)} };
		console.log(JSON.stringify(reply));
		console.error("not-json ${secret}");
		console.error(JSON.stringify({ correlationId: ${JSON.stringify(correlationId)}, error: "internal", extra: "${secret}" }));
		console.error(JSON.stringify({ correlationId: "bad-uuid", error: "internal" }));
		console.error(JSON.stringify({ correlationId: ${JSON.stringify(correlationId)}, error: "internal" }));
		process.exitCode = 1;
	`;
	const error = await oneShot(process.execPath, ["-e", script], {}).catch((e) => e);
	expect(error).toBeInstanceOf(NodeReplyError);
	expect(error.code).toContain(correlationId);
	const log = await readFile(logPath, "utf8").catch(() => "");
	expect(log).toContain(JSON.stringify({ correlationId, error: "internal" }));
	expect(log).not.toContain(secret);
});
