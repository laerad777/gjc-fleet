import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { COVERAGE, gaps } from "../scripts/commerce-watch/coverage.ts";
import { inspect, reportFromStdin, type Snapshot } from "../scripts/commerce-watch/watch.ts";

const root = resolve(import.meta.dir, "..");
const sources = ["scripts/commerce-watch/watch.ts", "scripts/commerce-watch/coverage.ts"].map((path) =>
	readFileSync(resolve(root, path), "utf8"),
);

const DAY = new Date("2026-12-04T02:00:00.000Z"); // 11:00 KST
const NIGHT = new Date("2026-12-04T14:30:00.000Z"); // 23:30 KST

const FULL: Snapshot = {
	rgPlans: [
		{
			shipmentId: "RG1",
			status: "STOWING",
			lines: [{ stowed: 2, requested: 2, rejected: 0, undelivered: 0 }],
		},
		{
			shipmentId: "RG2",
			status: "RECEIVING",
			lines: [{ stowed: 0, requested: 1, rejected: 0, undelivered: 1 }],
		},
	],
	naverEvents: [
		{ store: "store-1", productOrderId: "P1", claimType: "RETURN", status: "RETURN_REQUEST" },
	],
	ssgRows: [
		{ askNo: "9001", division: "001", duplicateOf: "8001" },
		{ askNo: "9002", division: "004" },
	],
	archiveDeltas: [{ source: "talktalk", key: "room-7", digest: "abc" }],
};

describe("coverage of the four stopped watchers", () => {
	test("all four are recorded and none is absorbed", () => {
		expect(COVERAGE.map((row) => row.id)).toEqual([
			"rg_stow",
			"naver_claim",
			"ssg_duplicates",
			"inquiry_archive",
		]);
		expect(COVERAGE.every((row) => row.legacyPresent)).toBe(true);
		expect(COVERAGE.every((row) => row.replacement === "없음")).toBe(true);
		expect(gaps().map((row) => row.verdict)).toEqual(["missing", "missing", "missing", "missing"]);
	});
});

describe("read-only draft", () => {
	test("empty input yields one quiet report and no findings", () => {
		const report = reportFromStdin("", [], DAY);
		expect(report.findings).toEqual([]);
		expect(report.suppressedKeys).toEqual([]);
		expect(report.writes).toBe(0);
		expect(report.network).toBe("none");
		expect(report.scheduled).toBe(0);
		expect(report.suppressed).toBeNull();
		expect(JSON.parse(JSON.stringify(report)).ok).toBe(true);
	});

	test("a ready stow, an open claim, a 001 duplicate and an archive delta are reported once", () => {
		const report = inspect(FULL, DAY, false);
		expect(report.findings.map((finding) => finding.key)).toEqual([
			"rg:RG1",
			"naver:store-1:P1:RETURN_REQUEST",
			"ssg:9001",
			"archive:talktalk:room-7:abc",
		]);
	});

	test("a key already seen is suppressed and not reported again", () => {
		const again: Snapshot = {
			...FULL,
			seen: ["rg:RG1", "naver:store-1:P1:RETURN_REQUEST", "ssg:9001", "archive:talktalk:room-7:abc"],
		};
		const report = inspect(again, DAY, false);
		expect(report.findings).toEqual([]);
		expect(report.suppressedKeys).toEqual(again.seen);
	});

	test("the night window suppresses a rerun unless forced", () => {
		expect(inspect(FULL, NIGHT, false).suppressed).toBe("night-window");
		expect(inspect(FULL, NIGHT, false).findings).toEqual([]);
		expect(inspect(FULL, NIGHT, true).findings).toHaveLength(4);
	});

	test("the draft has no write function and does not touch the snapshot", () => {
		const frozen = JSON.parse(JSON.stringify(FULL)) as Snapshot;
		const before = JSON.stringify(frozen);
		inspect(frozen, DAY, false);
		expect(JSON.stringify(frozen)).toBe(before);
		const joined = sources.join("\n");
		expect(joined).not.toContain("writeFile");
		expect(joined).not.toContain("Bun.write");
		expect(joined).not.toContain("fetch(");
		expect(joined).not.toContain("createConnection");
		expect(joined).not.toContain("launchctl");
		expect(joined).not.toContain("crontab");
		expect(sources[0]).not.toMatch(/\bfunction\s+\w*[Ww]rite\b/);
		expect(sources[0]).not.toMatch(/\b(?:async\s+)?function\s+sb_move\b/);
		expect(reportFromStdin("{}", ["--now=2026-12-04T02:00:00.000Z"]).writes).toBe(0);
	});
});
