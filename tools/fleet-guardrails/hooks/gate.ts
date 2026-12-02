import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { appendLine, lines, locked, object, optionalBytes, text } from "./storage.ts";

export type Verdict = { blocked: boolean; reason: string; completionBlock?: true };
type Key = { source: string; event_id: string; rule_version: string };
type Receipt = Key & { session_id?: string; verdict: Verdict };

// Spawn only the current Bun runtime. Production callers supply a fixed script
// and fixed selector; stdin is data and never becomes a command or option.
export function runCheck(args: string[], input: string, timeout: number, env = localEnvironment()): Verdict {
	const result = spawnSync(process.execPath, ["--no-env-file", ...args], {
		input, timeout, env, encoding: "utf8", killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
	});
	if (result.error) {
		return { blocked: true, reason: (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "check timed out" : "check process failed" };
	}
	if (result.signal || (result.status !== 0 && result.status !== 2)) {
		return { blocked: true, reason: result.signal ? "check crashed" : `check exited with status ${result.status}` };
	}
	try {
		const output = object(JSON.parse(result.stdout));
		const reason = typeof output.reason === "string" && output.reason === "" ? "" : text(output.reason);
		if (result.status === 2 && !reason) throw new Error();
		if (output.completionBlock !== undefined && (result.status !== 2 || output.completionBlock !== true)) throw new Error();
		return { blocked: result.status === 2, reason, ...(output.completionBlock === true ? { completionBlock: true } : {}) };
	} catch { return { blocked: true, reason: "invalid check response" }; }
}

export function localEnvironment(): NodeJS.ProcessEnv {
	const allowed = /^(path|systemroot|windir|temp|tmp|tmpdir|pathext)$/i;
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
}

function receipt(value: unknown): Receipt | undefined {
	try {
		const row = object(value);
		const verdict = object(row.verdict);
		if (typeof verdict.blocked !== "boolean" || (verdict.completionBlock !== undefined &&
			(verdict.completionBlock !== true || !verdict.blocked))) return;
		const reason = !verdict.blocked && verdict.reason === "" ? "" : text(verdict.reason);
		return {
			source: text(row.source), event_id: text(row.event_id), rule_version: text(row.rule_version),
			session_id: row.session_id === undefined ? undefined : text(row.session_id),
			verdict: { blocked: verdict.blocked, reason, ...(verdict.completionBlock === true ? { completionBlock: true } : {}) },
		};
	} catch { return; }
}

export function processEvent(path: string, key: Key, session: string | undefined, check: (blocks: number) => Verdict) {
	const target = resolve(path);
	const { source, event_id, rule_version } = key;
	text(source); text(event_id); text(rule_version);
	if (session !== undefined) text(session);
	return locked(`${target}.lock`, () => {
		const previous = optionalBytes(target);
		let blocks = 0;
		const counted = new Set<string>();
		for (const value of lines(previous)) {
			const row = receipt(value);
			if (!row || row.source !== source) continue;
			if (row.event_id === event_id && row.rule_version === rule_version) {
				if (row.session_id !== session) throw new Error("event replay has a different session");
				return { outcome: "duplicate" as const, verdict: row.verdict };
			}
			if (session !== undefined && row.session_id === session && row.verdict.completionBlock) {
				const id = JSON.stringify([row.event_id, row.rule_version]);
				if (!counted.has(id)) { counted.add(id); blocks++; }
			}
		}
		const verdict = check(blocks);
		appendLine(target, previous, { source, event_id, rule_version, session_id: session, verdict });
		return { outcome: "processed" as const, verdict };
	});
}
