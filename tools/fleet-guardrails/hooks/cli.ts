import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkCompletion, completionConfig, stopInput } from "./completion.ts";
import { processEvent, runCheck, type Verdict } from "./gate.ts";
import { regenerateManifest, sha256, verifyManifest } from "./integrity.ts";
import { argv, decide, enforcementMode, recordDefect, runFixture, validateRules } from "./rules.ts";
import { atomicWrite, json, locked, object, text } from "./storage.ts";
import { protectWorktree } from "./worktree.ts";

const activeFiles = ["cli.ts", "completion.ts", "gate.ts", "integrity.ts", "rules.ts", "storage.ts", "worktree.ts"];
const defaultManifest = resolve(import.meta.dir, "hook-manifest.json");
const defaultConfig = resolve(import.meta.dir, "mode.json");
const describe = (error: unknown) => (error instanceof Error ? error.message : "unknown local error").replace(/[\x00-\x1f\x7f]/g, " ");
const print = (result: unknown) => console.log(JSON.stringify(result));

function exact(args: string[], count: number): void {
	if (args.length !== count) throw new Error("invalid number of arguments; see hooks README");
}

function policy(input: unknown, policyPath: string, approvalPath: string): Verdict {
	const raw = object(json(policyPath));
	if (text(raw.rule_version) !== text(object(input).rule_version)) throw new Error("policy version does not match the receipt key");
	const decision = decide(validateRules(raw), argv(object(input).argv));
	const mode = enforcementMode(raw, approvalPath === "-" ? undefined : json(approvalPath));
	if (decision !== "forbidden" && decision !== "prompt") return { blocked: false, reason: "" };
	const reason = `prefix_rule decision: ${decision}`;
	return mode === "shadow" ? { blocked: false, reason: `would-block: ${reason}` } : { blocked: true, reason };
}

async function main(command: string | undefined, args: string[]): Promise<number> {
	switch (command) {
		case "run": {
			if (args.length !== 7 && args.length !== 8) throw new Error("invalid run arguments; see hooks README");
			const [check, receipts, source, event_id, rule_version, format, first, second] = args as [string, string, string, string, string, string, string, string?];
			if (check !== "completion" && check !== "prefix") throw new Error("unknown fixed rule check");
			if (format !== "stderr" && format !== "json") throw new Error("invalid block output format");
			if (check === "prefix" && second === undefined) throw new Error("prefix check requires approval path or -");
			let verdict: Verdict;
			try {
				verifyManifest(defaultManifest, activeFiles);
				const input = object(JSON.parse(readFileSync(0, "utf8")));
				const session = check === "completion" ? stopInput(input).session : undefined;
				const result = processEvent(receipts, { source, event_id, rule_version }, session, (blocks) => runCheck(
					[import.meta.path, "_check", check, String(blocks), resolve(first), second === undefined ? defaultConfig : second === "-" ? "-" : resolve(second)],
					JSON.stringify({ ...input, rule_version }), 3_000,
				));
				if (result.outcome === "duplicate") console.error("duplicate");
				verdict = result.verdict;
			} catch (error) { verdict = { blocked: true, reason: describe(error) }; }
			if (!verdict.blocked) { if (verdict.reason) console.error(verdict.reason); return 0; }
			if (format === "json") {
				if (check === "completion") print({ decision: "block", reason: verdict.reason });
				else print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason } });
				return 0;
			}
			console.error(verdict.reason);
			return 2;
		}
		case "_check": {
			exact(args, 4);
			const input: unknown = JSON.parse(readFileSync(0, "utf8"));
			const verdict = args[0] === "completion" ? checkCompletion(input, Number(args[1]), args[2]!, args[3]!)
				: args[0] === "prefix" ? policy(input, args[2]!, args[3]!) : null;
			if (!verdict) return 1;
			print({ reason: verdict.reason, completionBlock: verdict.completionBlock });
			return verdict.blocked ? 2 : 0;
		}
		case "verify-manifest": verifyManifest(text(args[0]), args.slice(1)); break;
		case "regenerate-manifest": {
			const diff = regenerateManifest(text(args[0]), args.slice(1));
			console.log(diff.length ? diff.join("\n") : "manifest unchanged");
			break;
		}
		case "mode": {
			exact(args, 1); print(completionConfig(json(args[0]!))); break;
		}
		case "set-mode": {
			exact(args, 3);
			const [path, mode, switchedAt] = args as [string, string, string];
			const config = completionConfig({ mode, switchedAt });
			locked(`${resolve(path)}.lock`, () => atomicWrite(path, `${JSON.stringify({ mode, switchedAt })}\n`));
			print(config);
			break;
		}
		case "protect-worktree": exact(args, 2); print(await protectWorktree(args[0]!, args[1]!)); break;
		case "record-defect": exact(args, 2); print(recordDefect(args[0]!, args[1]!)); break;
		case "validate-rules": {
			exact(args, 1);
			const rules = validateRules(json(args[0]!));
			print({ rules: rules.length, rulesSha256: sha256(Buffer.from(JSON.stringify(rules))) });
			break;
		}
		case "run-fixture": exact(args, 2); print(runFixture(json(args[0]!), json(args[1]!))); break;
		default: throw new Error("unknown hook command; see hooks README");
	}
	return 0;
}

if (import.meta.main) {
	try { process.exitCode = await main(process.argv[2], process.argv.slice(3)); }
	catch (error) { console.error(describe(error)); process.exitCode = process.argv[2] === "_check" ? 1 : 2; }
}
