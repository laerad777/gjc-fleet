import type { Verdict } from "./gate.ts";
import { json, object, text } from "./storage.ts";

const day = 24 * 60 * 60 * 1000;
export const shadowMs = 7 * day;

export function date(value: unknown): number {
	const iso = text(value);
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms) || (new Date(ms).toISOString() !== iso && new Date(ms).toISOString().slice(0, 10) !== iso)) {
		throw new Error("expected an ISO UTC date or timestamp");
	}
	return ms;
}

export function completionConfig(value: unknown): { mode: "observe" | "enforce"; switchedAt: string; observeUntil: string } {
	const { mode, switchedAt } = object(value);
	if (mode !== "observe" && mode !== "enforce") throw new Error("invalid completion mode");
	return { mode, switchedAt: text(switchedAt), observeUntil: new Date(date(switchedAt) + shadowMs).toISOString() };
}

export function stopInput(input: unknown): { session: string; active: boolean } {
	const payload = object(input);
	if (payload.stop_hook_active !== undefined && typeof payload.stop_hook_active !== "boolean") throw new Error("invalid stop_hook_active");
	return { session: text(payload.session_id), active: payload.stop_hook_active === true };
}

function list(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("expected a declared leftover list");
	return value.map(text);
}

function reasons(path: string, session: string): string[] {
	try {
		const state = object(json(path));
		if (state.session_id !== session) return ["completion evidence belongs to a different session"];
		const found: string[] = [];
		if (state.testEvidence === undefined) found.push("tests were not run: no evidence record");
		else {
			try {
				const evidence = object(state.testEvidence);
				text(evidence.command); text(evidence.resultRef);
				if (evidence.passed !== true) found.push("tests did not pass");
			} catch { found.push("test evidence is incomplete"); }
		}
		if (list(state.leftoverPaths).length) found.push("leftover paths remain");
		if (list(state.retainedSessions).length) found.push("retained sessions remain");
		return found;
	} catch { return ["completion evidence or reclaim declarations are missing or invalid"]; }
}

export function checkCompletion(input: unknown, blocks: number, path: string, configPath: string): Verdict {
	const { session, active } = stopInput(input);
	if (active || blocks >= 2) return { blocked: false, reason: "completion loop guard: allow" };
	const { mode } = completionConfig(json(configPath));
	const reason = reasons(path, session).join("; ");
	if (!reason) return { blocked: false, reason };
	return mode === "observe"
		? { blocked: false, reason: `would-block: ${reason}` }
		: { blocked: true, reason, completionBlock: true };
}
