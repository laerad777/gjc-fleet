import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { display } from "./files.ts";
import { memoryUsage, physicalLines, type Limits } from "./memory.ts";

export type ConsolidationOptions = { memoryDir?: string; threshold?: number; limits?: Limits };
type Fact = { source: string; line: number; exact: string; tokens: Set<string>; subject: string; polarity: Map<number, number> };
const OPPOSITES = [["금지", "허용"], ["never", "always"], ["on", "off"]] as const;

function facts(source: string, raw: string): Fact[] {
	return physicalLines(raw).flatMap((line, index) => {
		const content = line.trim();
		if (!content || /^(?:#{1,6}\s|<!--)/u.test(content)) return [];
		const exact = content.replace(/^(?:[-*+]\s+)?(?:\d{4}-\d{2}-\d{2}(?:\s+|:\s*|$))?/u, "")
			.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
		const words = exact.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
		if (!words.length) return [];
		const polarity = new Map<number, number>();
		const subject = words.filter((word) => {
			for (const [i, [a, b]] of OPPOSITES.entries()) {
				if (word === a || word === b) {
					polarity.set(i, (polarity.get(i) ?? 0) | (word === a ? 1 : 2));
					return false;
				}
			}
			return true;
		}).join(" ");
		return [{ source, line: index + 1, exact, tokens: new Set(words), subject, polarity }];
	});
}

function jaccard(a: Set<string>, b: Set<string>): number {
	if (a.size > b.size) return jaccard(b, a);
	let shared = 0;
	for (const word of a) if (b.has(word)) shared++;
	return shared / (a.size + b.size - shared);
}

function conflict(a: Fact, b: Fact): string | undefined {
	if (!a.subject || a.subject !== b.subject) return;
	for (const [index, left] of a.polarity) {
		const right = b.polarity.get(index);
		if ((left === 1 && right === 2) || (left === 2 && right === 1)) return OPPOSITES[index]!.join(" vs ");
	}
}

function citation(fact: Fact): string {
	// Escape filenames for Markdown without republishing memory contents.
	return `${display(fact.source).replace(/[\\`*_\[\]<>!&|~]/gu, "\\$&")}:${fact.line}`;
}

export function consolidationReport(memory: string, options: ConsolidationOptions = {}): string {
	const threshold = options.threshold ?? 0.8;
	if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new Error("threshold must be in (0, 1]");
	const bytes = readFileSync(memory);
	const usage = memoryUsage(bytes, options.limits);
	const all = facts(memory, bytes.toString("utf8"));
	if (options.memoryDir !== undefined) {
		for (const entry of readdirSync(options.memoryDir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
			if (!entry.isFile() || !/\.md$/iu.test(entry.name)) continue;
			const path = join(options.memoryDir, entry.name);
			// Avoid re-reading the index if the directory also contains it.
			if (pathIdentity(path) === pathIdentity(memory)) continue;
			all.push(...facts(path, readFileSync(path, "utf8")));
		}
	}
	const duplicates: string[] = [];
	const conflicts: string[] = [];
	for (let i = 0; i < all.length; i++) {
		const a = all[i]!;
		for (let j = i + 1; j < all.length; j++) {
			const b = all[j]!;
			const opposite = conflict(a, b);
			if (opposite) {
				conflicts.push(`- ${citation(a)} ↔ ${citation(b)}: resolve contradictory rules (${opposite}); 승인 후 반영.`);
			} else if (a.exact === b.exact) {
				duplicates.push(`- ${citation(a)} ↔ ${citation(b)}: remove one after review (exact normalized duplicate); 승인 후 반영.`);
			} else {
				const score = jaccard(a.tokens, b.tokens);
				if (score >= threshold) duplicates.push(`- ${citation(a)} ↔ ${citation(b)}: consider merging (token Jaccard ${score.toFixed(3)} ≥ ${threshold}); 승인 후 반영.`);
			}
		}
	}
	return ["# Weekly memory consolidation PROPOSAL", "", "승인 후 반영 — approval required; no source changes applied.", "",
		"## Index size / over-limit growth", "",
		`- ${usage.status}: ${usage.lines.used}/${usage.lines.limit} lines (${usage.lines.percent.toFixed(2)}%); ${usage.bytes.used}/${usage.bytes.limit} bytes (${usage.bytes.percent.toFixed(2)}%).`,
		...(usage.status === "PASS" ? [] : ["- Review moving older facts out of the index or consolidating confirmed duplicates; 승인 후 반영."]),
		"", "## Duplicate candidates", "", ...(duplicates.length ? duplicates : ["None."]),
		"", "## Contradiction candidates", "", ...(conflicts.length ? conflicts : ["None."]), ""].join("\n");
}

function pathIdentity(path: string): string {
	const target = realpathSync(path);
	return process.platform === "win32" ? target.toLowerCase() : target;
}
