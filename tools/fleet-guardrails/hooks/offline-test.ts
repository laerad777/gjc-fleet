import { Socket } from "node:net";
import http from "node:http";
import https from "node:https";
import dgram from "node:dgram";
import dns from "node:dns";

export const modelCredentialName = /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|API_TOKEN)$|^(?:OPENAI|ANTHROPIC|CODEX|CLAUDE|OPENROUTER|GOOGLE|GEMINI|GROQ|MISTRAL|COHERE|AZURE_OPENAI|AWS|BEDROCK|VERTEX|XAI|DEEPSEEK|HF)_/i;
export let attempts = 0;
function deny(): never {
	attempts++;
	throw new Error("network must not be used by a hook test");
}

export function installOfflineTestGuards(): void {
	if (Object.keys(process.env).some((name) => modelCredentialName.test(name))) throw new Error("remove model credentials before running tests");
	globalThis.fetch = Object.assign(deny, { preconnect: deny });
	Object.assign(Bun, { connect: deny });
	Object.assign(Bun.dns, { lookup: deny, resolve: deny });
	Object.assign(Socket.prototype, { connect: deny });
	Object.assign(http, { request: deny, get: deny });
	Object.assign(https, { request: deny, get: deny });
	Object.assign(dgram, { createSocket: deny });
	Object.assign(dns, { lookup: deny, resolve: deny });
	Object.assign(dns.promises, { lookup: deny, resolve: deny });
	Object.assign(globalThis, { WebSocket: deny });
	// Exit nonzero even if a caller caught the network exception in a spawned CLI.
	process.once("exit", () => { if (attempts) process.exitCode = 97; });
}

if (import.meta.main) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !modelCredentialName.test(name)));
	process.exit(Bun.spawnSync([process.execPath, "--no-env-file", "test", import.meta.dir], {
		env, stdout: "inherit", stderr: "inherit",
	}).exitCode);
} else installOfflineTestGuards();
