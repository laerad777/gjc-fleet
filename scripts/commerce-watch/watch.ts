/**
 * Read-only, zero-token draft for the four commerce watchers with no
 * xenon/orca replacement (task 608).
 *
 * Input is a local JSON snapshot the operator already collected. This
 * process never opens a socket, never writes a file, and never mutates
 * the snapshot. Stdout is one JSON object. A second sighting of a key
 * already present in `seen` is suppressed. Re-running inside the night
 * window (KST 22:00–08:59) is suppressed unless `--force` is passed;
 * the flag does not register a schedule.
 */
import { COVERAGE, gaps, type WatcherCoverage } from "./coverage.ts";

export type WatchId = WatcherCoverage["id"];

export type Snapshot = {
	readonly rgPlans?: readonly RgPlan[];
	readonly naverEvents?: readonly NaverEvent[];
	readonly ssgRows?: readonly SsgRow[];
	readonly archiveDeltas?: readonly ArchiveDelta[];
	readonly seen?: readonly string[];
};

export type RgPlan = {
	readonly shipmentId: string;
	readonly status: string;
	readonly lines?: readonly { readonly stowed: number; readonly requested: number; readonly rejected: number; readonly undelivered: number }[];
};

export type NaverEvent = {
	readonly store: string;
	readonly productOrderId: string;
	readonly claimType: string;
	readonly status: string;
};

export type SsgRow = {
	readonly askNo: string;
	readonly division: string;
	readonly duplicateOf?: string;
};

export type ArchiveDelta = {
	readonly source: "talktalk" | "ssg_note";
	readonly key: string;
	readonly digest: string;
};

export type Finding = {
	readonly watch: WatchId;
	readonly key: string;
	readonly kind: string;
	readonly detail: string;
};

export type WatchReport = {
	readonly ok: true;
	readonly mode: "read-only";
	readonly writes: 0;
	readonly network: "none";
	readonly scheduled: 0;
	readonly at: string;
	readonly suppressed: "night-window" | null;
	readonly findings: readonly Finding[];
	readonly suppressedKeys: readonly string[];
	readonly coverage: readonly { readonly id: WatchId; readonly verdict: WatcherCoverage["verdict"] }[];
};

const NIGHT_START = 22;
const NIGHT_END = 9;

export function inNightWindow(at: Date): boolean {
	const hour = kstHour(at);
	return hour >= NIGHT_START || hour < NIGHT_END;
}

function kstHour(at: Date): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: "Asia/Seoul",
		hour: "2-digit",
		hourCycle: "h23",
	}).formatToParts(at);
	const hour = parts.find((part) => part.type === "hour")?.value;
	if (hour === undefined) throw new Error("kst hour missing");
	return Number(hour);
}

function fresh(key: string, seen: ReadonlySet<string>, findings: Finding[], suppressed: string[], finding: Finding): void {
	if (seen.has(key)) {
		suppressed.push(key);
		return;
	}
	findings.push(finding);
}

export function inspect(snapshot: Snapshot, at: Date, force: boolean): WatchReport {
	const seen = new Set(snapshot.seen ?? []);
	const findings: Finding[] = [];
	const suppressed: string[] = [];
	const night = !force && inNightWindow(at);
	if (!night) {
		for (const plan of snapshot.rgPlans ?? []) {
			const ready =
				plan.status === "STOWING" &&
				(plan.lines ?? []).length > 0 &&
				(plan.lines ?? []).every((line) => line.stowed === line.requested && line.rejected === 0 && line.undelivered === 0);
			if (!ready) continue;
			const key = `rg:${plan.shipmentId}`;
			fresh(key, seen, findings, suppressed, {
				watch: "rg_stow",
				key,
				kind: "stow-ready",
				detail: `${plan.shipmentId} stowed==requested; move not executed`,
			});
		}
		for (const event of snapshot.naverEvents ?? []) {
			const key = `naver:${event.store}:${event.productOrderId}:${event.status}`;
			fresh(key, seen, findings, suppressed, {
				watch: "naver_claim",
				key,
				kind: "claim-change",
				detail: `${event.store} ${event.claimType} ${event.status}; no refund/pickup`,
			});
		}
		for (const row of snapshot.ssgRows ?? []) {
			if (row.division !== "001" || !row.duplicateOf) continue;
			const key = `ssg:${row.askNo}`;
			fresh(key, seen, findings, suppressed, {
				watch: "ssg_duplicates",
				key,
				kind: "duplicate-001",
				detail: `${row.askNo} duplicates ${row.duplicateOf}; 004 move not executed`,
			});
		}
		for (const delta of snapshot.archiveDeltas ?? []) {
			const key = `archive:${delta.source}:${delta.key}:${delta.digest}`;
			fresh(key, seen, findings, suppressed, {
				watch: "inquiry_archive",
				key,
				kind: "archive-delta",
				detail: `${delta.source} ${delta.key} changed; nothing sent`,
			});
		}
	}
	return {
		ok: true,
		mode: "read-only",
		writes: 0,
		network: "none",
		scheduled: 0,
		at: at.toISOString(),
		suppressed: night ? "night-window" : null,
		findings,
		suppressedKeys: suppressed,
		coverage: COVERAGE.map((row) => ({ id: row.id, verdict: row.verdict })),
	};
}

export function parseArgs(argv: readonly string[]): { force: boolean; now?: string } {
	let force = false;
	let now: string | undefined;
	for (const arg of argv) {
		if (arg === "--force") force = true;
		else if (arg.startsWith("--now=")) now = arg.slice("--now=".length);
		else if (arg === "--help") {
			throw new Help();
		} else throw new Error(`unknown argument: ${arg}`);
	}
	return { force, now };
}

export class Help extends Error {}

export function reportFromStdin(input: string, argv: readonly string[], clock: Date = new Date()): WatchReport {
	const args = parseArgs(argv);
	const snapshot = input.trim() ? (JSON.parse(input) as Snapshot) : {};
	const at = args.now ? new Date(args.now) : clock;
	if (Number.isNaN(at.getTime())) throw new Error("bad --now");
	return inspect(snapshot, at, args.force);
}

export function gapCount(): number {
	return gaps().length;
}

if (import.meta.main) {
	try {
		const input = await new Response(Bun.stdin.stream()).text();
		const report = reportFromStdin(input, process.argv.slice(2));
		process.stdout.write(`${JSON.stringify(report)}\n`);
	} catch (error) {
		if (error instanceof Help) {
			process.stderr.write("usage: commerce-watch [--force] [--now=ISO] < snapshot.json\n");
			process.exit(0);
		}
		const message = error instanceof Error ? error.message : "failed";
		process.stderr.write(`commerce-watch: ${message}\n`);
		process.exit(1);
	}
}
