import { appendFileSync, closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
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

function sleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Cross-process mutual exclusion for read/validate/repair/append: without it,
// two writers can read the same torn tail and one repair can truncate a record
// the other writer has already completed. mkdir is atomic on every supported
// platform; a lock abandoned by a crashed writer is reclaimed after staleMs.
export function withLogLock<T>(path: string, fn: () => T, waitMs = 10_000, staleMs = 30_000): T {
	const lock = `${path}.lock`;
	const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			mkdirSync(lock, 0o700);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stat;
			try {
				stat = lstatSync(lock);
			} catch (statError) {
				// Only the expected disappearance race retries; every other
				// filesystem error (EACCES, EPERM, ...) propagates.
				if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw statError;
			}
			if (Date.now() - stat.mtimeMs > staleMs) {
				// Reclaim policy: a lock older than staleMs is treated as abandoned
				// by a crashed writer. A merely paused writer longer than staleMs
				// cannot be distinguished from a crash without fencing, so this is a
				// documented tradeoff, mitigated by the owner check on release.
				rmSync(lock, { recursive: true, force: true });
				continue;
			}
			if (Date.now() >= deadline) throw new Error("usage log is locked by another writer");
			sleepMs(50);
		}
	}
	try {
		writeFileSync(join(lock, "owner"), token, { mode: 0o600 });
	} catch (error) {
		rmSync(lock, { recursive: true, force: true });
		throw error;
	}
	try {
		return fn();
	} finally {
		// Remove only our own lock: if our lock was reclaimed as stale while we
		// were paused, another writer may already hold a new lock at this path.
		try {
			if (readFileSync(join(lock, "owner"), "utf8") === token) rmSync(lock, { recursive: true, force: true });
		} catch {
			// The lock is already gone (reclaimed or removed); nothing to release.
		}
	}
}

export function recordUsage(log: string, skill: string, sessionId: string, clock: Clock = systemClock): void {
	validateIdentifier(skill, "skill name");
	validateIdentifier(sessionId, "session ID");
	const row: UsageEvent = { skill, ts: clock().toISOString(), sessionId };
	const path = outputPath(log);
	if (extname(path).toLowerCase() !== ".jsonl") throw new Error("usage log must have a .jsonl extension");
	withLogLock(path, () => {
		let fd: number;
		// Set when the existing file was opened r+ (Windows rejects ftruncate on
		// an append-only handle); the row is then written at this explicit offset.
		let end: number | undefined;
		try {
			fd = openSync(path, "ax+", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const entry = lstatSync(path, { bigint: true });
			if (!entry.isFile() || entry.nlink !== 1n || extname(realpathSync(path)).toLowerCase() !== ".jsonl") {
				throw new Error("usage log must be a regular, unaliased .jsonl file");
			}
			fd = openSync(path, "r+");
			try {
				const opened = fstatSync(fd, { bigint: true });
				if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== entry.dev || opened.ino !== entry.ino) {
					throw new Error("usage log changed while opening");
				}
				let existing = readFileSync(fd, "utf8");
				if (existing && !existing.endsWith("\n")) {
					// Repair a torn tail from an interrupted earlier append, but only
					// after the retained complete records validate: the file is never
					// modified when its rows are not usage records. A file with no
					// valid history at all is left for an operator instead of being
					// truncated on sight.
					const retained = existing.slice(0, existing.lastIndexOf("\n") + 1);
					parseLog(retained);
					if (!retained) throw new Error("usage log has an unterminated record");
					ftruncateSync(fd, Buffer.byteLength(retained, "utf8"));
					existing = retained;
				} else {
					parseLog(existing);
				}
				end = Buffer.byteLength(existing, "utf8");
			} catch (validationError) {
				closeSync(fd);
				throw validationError;
			}
		}
		try {
			const line = `${JSON.stringify(row)}\n`;
			if (end === undefined) appendFileSync(fd, line);
			else if (writeSync(fd, line, end) !== Buffer.byteLength(line, "utf8")) throw new Error("short write to usage log");
		} finally {
			closeSync(fd);
		}
	});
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
