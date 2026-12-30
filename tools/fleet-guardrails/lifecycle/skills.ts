import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, writeSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { display, outputPath } from "./files.ts";
import { physicalLines } from "./memory.ts";

export const DEFAULT_TRIGGERS: readonly string[] = ["use when", "trigger:", "triggers:", "트리거:", "사용 시:"];
const WORD = /[\p{L}\p{N}\p{M}_]/u;
const PREFIX_LIMIT = 150;

function descriptionFrom(frontmatter: string[]): string | undefined {
	const indices = frontmatter.flatMap((line, index) => /^description\s*:/u.test(line) ? [index] : []);
	if (indices.length === 0) return undefined;
	if (indices.length > 1) throw new Error("duplicate description");
	const index = indices[0]!;
	const first = frontmatter[index]!.replace(/^description\s*:\s*/u, "").trim();
	const continuation: string[] = [];
	for (let i = index + 1; i < frontmatter.length; i++) {
		const line = frontmatter[i]!;
		if (line && !/^\s/u.test(line)) break;
		continuation.push(line);
	}
	if (/^[>|][-+]?\s*(?:#.*)?$/u.test(first)) {
		const content = continuation.map((line) => line.trim());
		return content.join(first.startsWith("|") ? "\n" : " ").trim();
	}
	if (first.startsWith('"')) {
		const match = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/u.exec(first);
		if (!match) throw new Error("unsupported double-quoted description");
		return (JSON.parse(match[1]!) as string).trim();
	}
	if (first.startsWith("'")) {
		const match = /^'((?:[^']|'')*)'(?:\s+#.*)?$/u.exec(first);
		if (!match) throw new Error("unsupported single-quoted description");
		return match[1]!.replaceAll("''", "'").trim();
	}
	if (/^(?:[\[{*&!]|(?:null|~)(?:\s|$))/iu.test(first)) throw new Error("expected a string description");
	return [first, ...continuation].map((line) => line.trim().replace(/(?:^|\s+)#.*$/u, "")).filter(Boolean).join(" ");
}

export function lintSkill(text: string, triggers: readonly string[] = DEFAULT_TRIGGERS): string | null {
	if (!triggers.length || triggers.some((trigger) => !trigger.trim())) throw new Error("triggers must be nonempty");
	const lines = physicalLines(text.replace(/^\uFEFF/u, ""));
	const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[\t ]*$/u.test(line));
	if (!/^---[\t ]*$/u.test(lines[0] ?? "") || end === -1) return "missing frontmatter";
	let description: string | undefined;
	try {
		description = descriptionFrom(lines.slice(1, end));
	} catch (error) {
		return `invalid description: ${error instanceof SyntaxError ? "invalid quoted scalar" : (error as Error).message}`;
	}
	if (!description) return "empty or missing description";
	const prefix = [...description].slice(0, PREFIX_LIMIT).join("");
	for (const trigger of triggers) {
		const chars = [...trigger.trim()];
		const escaped = chars.join("").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
		const word = "[\\p{L}\\p{N}\\p{M}_]";
		const match = new RegExp(`${WORD.test(chars[0]!) ? `(?<!${word})` : ""}${escaped}${WORD.test(chars.at(-1)!) ? `(?!${word})` : ""}`, "iu");
		// Match in the full scalar so a truncated word cannot look like a trigger.
		const first = match.exec(description);
		if (first && first.index + first[0].length <= prefix.length) return null;
	}
	return `no trigger keyword entirely within the first ${PREFIX_LIMIT} characters`;
}

export type Skill = { name: string; path: string };
export type SkillLintResult = Skill & { issue: string | null };

export function listSkills(root: string): Skill[] {
	const skills: Skill[] = [];
	const names = new Set<string>();
	const pending = [resolve(root)];
	while (pending.length) {
		const dir = pending.pop()!;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) pending.push(path);
			if (entry.isFile() && entry.name === "SKILL.md") {
				const name = basename(dir);
				validateIdentifier(name, "skill name");
				if (names.has(name)) throw new Error(`duplicate skill directory name: ${name}`);
				names.add(name);
				skills.push({ name, path });
			}
		}
	}
	return skills.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function lintSkills(root: string, triggers?: readonly string[]): SkillLintResult[] {
	return listSkills(root).map((skill) => ({ ...skill, issue: lintSkill(readFileSync(skill.path, "utf8"), triggers) }));
}

export function lintTable(results: readonly SkillLintResult[]): string {
	return ["SKILL\tSTATUS\tDETAIL", ...results.map(({ name, issue }) => `${name}\t${issue ? "FAIL" : "PASS"}\t${issue ?? "-"}`), ""].join("\n");
}

type UsageEvent = { skill: string; ts: string; sessionId: string };
const DAY_MS = 86_400_000;
const UNUSED_AFTER_MS = 90 * DAY_MS;

function validateIdentifier(value: unknown, label: string): asserts value is string {
	if (typeof value !== "string" || !/^[\p{L}\p{N}\p{M}_.-]{1,128}$/u.test(value)) {
		throw new Error(`${label} must be a short identifier, not prompt text`);
	}
}

function parseLog(raw: string): UsageEvent[] {
	if (raw && !raw.endsWith("\n")) throw new Error("usage log has an unterminated record");
	return physicalLines(raw).map((line, i) => {
		try {
			const row: unknown = JSON.parse(line);
			if (!row || typeof row !== "object" || Object.keys(row).length !== 3 || !("skill" in row && "sessionId" in row && "ts" in row)) throw new Error();
			const { skill, ts, sessionId } = row;
			validateIdentifier(skill, "skill name");
			validateIdentifier(sessionId, "session ID");
			if (typeof ts !== "string" || new Date(ts).toISOString() !== ts) throw new Error();
			return { skill, ts, sessionId };
		} catch {
			throw new Error(`invalid usage record at line ${i + 1}`);
		}
	});
}

export type Clock = () => Date;
const systemClock: Clock = () => new Date();

const USAGE_OPEN_FLAGS = constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
const LOCK_WAIT_MS = 2000;

/** Serialize both new and existing logs. Never steal a lock: a paused writer can resume. */
function lockUsage(path: string): string {
	const lock = path + ".lock";
	const deadline = performance.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			mkdirSync(lock, { mode: 0o700 });
			return lock;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (performance.now() >= deadline) throw new Error("usage log is locked; retry or remove the .lock directory after stopping all recorders");
			Bun.sleepSync(10);
		}
	}
}

function openUsage(path: string): number {
	try {
		return openSync(path, USAGE_OPEN_FLAGS | constants.O_CREAT | constants.O_EXCL, 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const entry = lstatSync(path, { bigint: true });
	if (!entry.isFile() || entry.nlink !== 1n || extname(realpathSync(path)).toLowerCase() !== ".jsonl") {
		throw new Error("usage log must be a regular, unaliased .jsonl file");
	}
	const fd = openSync(path, USAGE_OPEN_FLAGS);
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== entry.dev || opened.ino !== entry.ino) {
			throw new Error("usage log changed while opening");
		}
		const existing = readFileSync(fd, "utf8");
		if (existing && !existing.endsWith("\n")) {
			throw new Error("usage log has an unterminated final record from an interrupted append; delete the last, incomplete line of the log (or the whole file when it holds no valid records) and retry");
		}
		parseLog(existing);
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

export function recordUsage(log: string, skill: string, sessionId: string, clock: Clock = systemClock): void {
	validateIdentifier(skill, "skill name");
	validateIdentifier(sessionId, "session ID");
	const row: UsageEvent = { skill, ts: clock().toISOString(), sessionId };
	const path = outputPath(log);
	if (extname(path).toLowerCase() !== ".jsonl") throw new Error("usage log must have a .jsonl extension");
	const lock = lockUsage(path);
	try {
		const fd = openUsage(path);
		try {
			const line = `${JSON.stringify(row)}\n`;
			if (writeSync(fd, line) !== Buffer.byteLength(line, "utf8")) throw new Error("short write to usage log");
		} finally {
			closeSync(fd);
		}
	} finally {
		rmdirSync(lock);
	}
}

function tomlString(path: string): string {
	return JSON.stringify(path).replace(/\x7f/gu, "\\u007f").replace(/\\(?:\\|\/|[bfnrt"]|u[0-9a-f]{4})/giu, (escape) => {
		// JSON permits isolated UTF-16 surrogates; TOML does not.
		if (/^\\ud[89a-f][\da-f]{2}$/iu.test(escape)) throw new Error("invalid Unicode in skill path");
		return escape;
	});
}

export function usageReport(root: string, log: string, clock: Clock = systemClock): string {
	const latest = new Map<string, number>();
	let start = Infinity;
	let raw: string;
	try {
		raw = readFileSync(log, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		raw = "";
	}
	// Sample the clock after reading the log: an event appended concurrently
	// must not look like it comes from the future. Genuinely future
	// timestamps are still rejected below.
	const now = clock().getTime();
	if (!Number.isFinite(now)) throw new Error("invalid report clock");
	// A torn tail from an interrupted append drops out of the report instead
	// of rejecting the valid history ahead of it.
	if (raw && !raw.endsWith("\n")) raw = raw.slice(0, raw.lastIndexOf("\n") + 1);
	for (const event of parseLog(raw)) {
		const at = Date.parse(event.ts);
		if (at > now) throw new Error("usage log contains a future timestamp");
		start = Math.min(start, at);
		latest.set(event.skill, Math.max(latest.get(event.skill) ?? -Infinity, at));
	}
	const proposals: string[] = [];
	const never: string[] = [];
	for (const { name, path } of listSkills(root)) {
		const at = latest.get(name);
		if (at === undefined) never.push(`- ${name}`);
		else if (now - at >= UNUSED_AFTER_MS) {
			proposals.push(`### ${name} — ${Math.floor((now - at) / DAY_MS)} days since last use\n\n` +
				`\`\`\`toml\n[[skills.config]]\npath = ${tomlString(path)}\nenabled = false\n\`\`\`\n`);
		}
	}
	const started = Number.isFinite(start) ? new Date(start).toISOString().slice(0, 10) : "unknown (no recorded events)";
	return ["# Skill usage PROPOSALS — review only", "", "## Disable candidates (90+ elapsed days)", "",
		proposals.length ? proposals.join("\n") : "None.", "", `## Never recorded (log start: ${display(started)})`, "",
		never.length ? never.join("\n") : "None.", ""].join("\n");
}
