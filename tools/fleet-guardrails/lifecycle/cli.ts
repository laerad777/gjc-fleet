import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { consolidationReport } from "./consolidate.ts";
import { display, writeReport } from "./files.ts";
import { checkMemory, DEFAULT_LIMITS, wrapUntrustedContent } from "./memory.ts";
import { lintSkills, lintTable, recordUsage, usageReport } from "./skills.ts";

const HELP = `Lifecycle tools (local, review only)
  memory-gate MEMORY.md [--lines N] [--bytes N] [--out NEW_REPORT]
  wrap FILE [--out NEW_REPORT]
  skill-lint SKILLS_DIR [--trigger KEYWORD ...] [--out NEW_REPORT]
  skill-record USAGE.jsonl SKILL SESSION_ID
  skill-report SKILLS_DIR USAGE.jsonl [--out NEW_REPORT]
  consolidate MEMORY.md [--memory-dir DIR] [--threshold N] [--lines N] [--bytes N] [--out NEW_REPORT]
`;

const LIMIT_OPTIONS = { lines: { type: "string" }, bytes: { type: "string" } } as const;
const OUT_OPTION = { out: { type: "string" } } as const;
type Streams = { stdout: (text: string) => void; stderr: (text: string) => void };

function positiveInteger(value: string | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	const number = Number(value);
	if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number <= 0) throw new Error("limits must be positive integers");
	return number;
}

export function runLifecycle(argv: readonly string[], streams: Streams): number {
	const [command, ...args] = argv;
	const parse = { args, strict: true, allowPositionals: true } as const;
	function paths(positionals: string[], count: number): void {
		if (positionals.length !== count || positionals.some((arg) => !arg)) {
			throw new Error(`${command} requires ${count} nonempty positional argument(s); use --help for usage`);
		}
	}
	function emit(text: string, out: string | undefined): void {
		if (out === undefined) streams.stdout(text);
		else writeReport(out, text);
	}
	try {
		switch (command) {
			case "--help":
			case undefined:
				streams.stdout(HELP);
				return 0;
			case "memory-gate": {
				const { values, positionals } = parseArgs({ ...parse, options: { ...LIMIT_OPTIONS, ...OUT_OPTION } });
				paths(positionals, 1);
				const report = checkMemory(positionals[0]!, {
					lines: positiveInteger(values.lines, DEFAULT_LIMITS.lines), bytes: positiveInteger(values.bytes, DEFAULT_LIMITS.bytes),
				});
				emit(`${report.status}\nLines: ${report.lines.used}/${report.lines.limit} (${report.lines.percent.toFixed(2)}%)\nBytes: ${report.bytes.used}/${report.bytes.limit} (${report.bytes.percent.toFixed(2)}%)\n`, values.out);
				return report.exitCode;
			}
			case "wrap": {
				const { values, positionals } = parseArgs({ ...parse, options: OUT_OPTION });
				paths(positionals, 1);
				emit(wrapUntrustedContent(readFileSync(positionals[0]!, "utf8")), values.out);
				return 0;
			}
			case "skill-lint": {
				const { values, positionals } = parseArgs({ ...parse, options: { ...OUT_OPTION, trigger: { type: "string", multiple: true } } });
				paths(positionals, 1);
				const results = lintSkills(positionals[0]!, values.trigger);
				emit(lintTable(results), values.out);
				return results.some(({ issue }) => issue !== null) ? 1 : 0;
			}
			case "skill-record": {
				const { positionals } = parseArgs(parse);
				paths(positionals, 3);
				recordUsage(positionals[0]!, positionals[1]!, positionals[2]!);
				return 0;
			}
			case "skill-report": {
				const { values, positionals } = parseArgs({ ...parse, options: OUT_OPTION });
				paths(positionals, 2);
				emit(usageReport(positionals[0]!, positionals[1]!), values.out);
				return 0;
			}
			case "consolidate": {
				const { values, positionals } = parseArgs({ ...parse, options: {
					...LIMIT_OPTIONS, ...OUT_OPTION, "memory-dir": { type: "string" }, threshold: { type: "string" },
				} });
				paths(positionals, 1);
				emit(consolidationReport(positionals[0]!, {
					...(values["memory-dir"] !== undefined ? { memoryDir: values["memory-dir"] } : {}),
					...(values.threshold !== undefined ? { threshold: Number(values.threshold) } : {}),
					limits: { lines: positiveInteger(values.lines, DEFAULT_LIMITS.lines), bytes: positiveInteger(values.bytes, DEFAULT_LIMITS.bytes) },
				}), values.out);
				return 0;
			}
			default:
				throw new Error("unknown lifecycle command; use --help for usage");
		}
	} catch (error) {
		streams.stderr(`lifecycle: ${display(error instanceof Error ? error.message : String(error))}\n`);
		return 2;
	}
}

if (import.meta.main) {
	process.exitCode = runLifecycle(process.argv.slice(2), {
		stdout: (text) => { process.stdout.write(text); },
		stderr: (text) => { process.stderr.write(text); },
	});
}
