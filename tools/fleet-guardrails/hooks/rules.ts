import { resolve } from "node:path";
import { date, shadowMs } from "./completion.ts";
import { sha256 } from "./integrity.ts";
import { appendLine, lines, locked, object, optionalBytes, text } from "./storage.ts";

type Token = string | string[];
export type Decision = "allow" | "prompt" | "forbidden";
export type Rule = { pattern: Token[]; decision: Decision; match: string[][]; not_match: string[][] };
const rank = { allow: 0, prompt: 1, forbidden: 2 };

function array<T>(value: unknown, parse: (value: unknown) => T): T[] {
	if (!Array.isArray(value)) throw new Error("expected an array");
	return value.map(parse);
}

export function argv(value: unknown): string[] {
	const tokens = array(value, (token) => {
		if (typeof token !== "string" || token.includes("\0")) throw new Error("expected argv strings");
		return token;
	});
	if (!tokens.length || !tokens[0]) throw new Error("expected a nonempty argv executable");
	return tokens;
}

export function matches(pattern: Token[], command: string[]): boolean {
	return command.length >= pattern.length && pattern.every((token, i) => Array.isArray(token) ? token.includes(command[i]!) : token === command[i]);
}

function rule(value: unknown): Rule {
	const raw = object(value);
	const pattern = array(raw.pattern, (value) => {
		if (!Array.isArray(value)) return text(value);
		const choices = array(value, text);
		if (!choices.length) throw new Error("token alternatives cannot be empty");
		return choices;
	});
	if (!pattern.length) throw new Error("prefix pattern cannot be empty");
	const { decision } = raw;
	if (decision !== "forbidden" && decision !== "prompt" && decision !== "allow") throw new Error("invalid prefix_rule decision");
	const match = array(raw.match, argv);
	const not_match = array(raw.not_match, argv);
	if (match.some((command) => !matches(pattern, command))) throw new Error("prefix_rule match example did not match");
	if (not_match.some((command) => matches(pattern, command))) throw new Error("prefix_rule not_match example matched");
	return { pattern, decision, match, not_match };
}

export function validateRules(value: unknown): Rule[] {
	return array(object(value).prefix_rule, rule);
}

export function decide(rules: Rule[], command: string[]): Decision | null {
	let winner: Decision | null = null;
	for (const item of rules) {
		if ((winner === null || rank[item.decision] > rank[winner]) && matches(item.pattern, command)) winner = item.decision;
	}
	return winner;
}

export function runFixture(fixture: unknown, versions: unknown): { failToPass: number; passToPass: number } {
	const input = object(fixture);
	const sets = object(versions);
	const affected = text(input.affectedVersion);
	const fixed = text(input.fixedVersion);
	if (affected === fixed || !Object.hasOwn(sets, affected) || !Object.hasOwn(sets, fixed)) throw new Error("fixture requires distinct known rule versions");
	const oldRules = validateRules(sets[affected]);
	const newRules = validateRules(sets[fixed]);
	function group(value: unknown, name: string, previouslyPassed: boolean): number {
		const cases = array(value, (value) => {
			const entry = object(value);
			const expected = entry.expected;
			if (expected !== null && expected !== "allow" && expected !== "prompt" && expected !== "forbidden") throw new Error("invalid expected fixture decision");
			return { command: argv(entry.argv), expected };
		});
		if (!cases.length) throw new Error(`${name} requires at least one case`);
		for (const [i, { command, expected }] of cases.entries()) {
			if ((decide(oldRules, command) === expected) !== previouslyPassed || decide(newRules, command) !== expected) {
				throw new Error(`${name} case ${i + 1} did not demonstrate the expected transition`);
			}
		}
		return cases.length;
	}
	return { failToPass: group(input.failToPass, "failToPass", false), passToPass: group(input.passToPass, "passToPass", true) };
}

export function enforcementMode(policy: unknown, approval: unknown, now = Date.now()): "shadow" | "enforce" {
	const raw = object(policy);
	const author = text(raw.author).trim().toLowerCase();
	const version = text(raw.rule_version);
	const start = date(raw.shadowSince);
	const configuration = validateRules(raw);
	if (approval === undefined || !Number.isFinite(now)) return "shadow";
	const record = object(approval);
	const approvalTime = date(record.approvedAt);
	return text(record.approver).trim().toLowerCase() !== author &&
		record.rule_version === version && record.rulesSha256 === sha256(Buffer.from(JSON.stringify(configuration))) &&
		approvalTime >= start + shadowMs && now >= approvalTime ? "enforce" : "shadow";
}

export function recordDefect(path: string, defect_id: string) {
	const target = resolve(path);
	text(defect_id);
	return locked(`${target}.lock`, () => {
		const previous = optionalBytes(target);
		const recurrence = 1 + lines(previous).filter((row) => row && typeof row === "object" && "defect_id" in row && row.defect_id === defect_id).length;
		const proposal = recurrence === 2 ? { type: "promotion-proposal", defect_id, stages: ["memory line", "skill/path rule", "hook"] } : undefined;
		const result = { defect_id, recurrence, proposal };
		appendLine(target, previous, result);
		return result;
	});
}
