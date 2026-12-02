import { describe, expect, test } from "bun:test";
import type { TaskState } from "../src/contracts";
import { parseProgressReply, progressConfig, progressMarker } from "../src/progress";

const at = Date.UTC(2030, 0, 1);
const iso = new Date(at).toISOString();
const stalled: TaskState = {
	id: "task",
	input: { schemaVersion: 1, key: "task", caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "test", required: {} },
	inputDigest: "test",
	phase: "active",
	held: true,
	progress: {
		version: 1,
		verdict: "stalled_model",
		observedAt: iso,
		readStartedAt: iso,
		lastProgressAt: iso,
		thresholds: { modelSeconds: 480, toolSeconds: 2400 },
		hint: "test",
	},
};

describe("compact progress age", () => {
	test("clamps negative elapsed time and floors monotonically to whole seconds for an unchanged transcript", () => {
		const offsets = [-1500, -1, 0, 999, 1000, 1999, 2000, 100_000, 101_000];
		expect(offsets.map((ms) => progressMarker(stalled, at + ms)))
			.toEqual([0, 0, 0, 0, 1, 1, 2, 100, 101].map((s) => `STALLED_MODEL:${s}s`));
	});

	test.each([NaN, Infinity, -Infinity])("shows unknown age for a non-finite clock (%p)", (now) => {
		expect(progressMarker(stalled, now)).toBe("STALLED_MODEL:?");
	});

	test("completion progress never reappears on an already failed task", () => {
		const finished: TaskState = { ...stalled, progress: { ...stalled.progress!, verdict: "finished_unobserved" } };
		expect(progressMarker(finished, at)).toBe("FINISHED_UNOBSERVED");
		expect(progressMarker({ ...finished, phase: "failed" }, at)).toBe("");
	});
});

describe("progress numeric and ordering boundaries", () => {
	const first = "00000000-0000-4000-8000-000000000001";
	const second = "00000000-0000-4000-8000-000000000002";
	const reply = (...rows: string[]) => ["FLEETPROGRESS 1", ...rows, "FLEETPROGRESS end"].join("\r\n");

	test.each(["NaN", "Infinity", "-Infinity", "-1", "1.5"])("rejects invalid wire clock numbers (%s) without discarding valid sessions", (token) => {
		const parsed = parseProgressReply(reply(`S ${first} ok ${token} 100 message user - 1 0 -`, `S ${second} missing`), [first, second]);
		expect(parsed.get(first)).toEqual({ status: "invalid" });
		expect(parsed.get(second)).toEqual({ status: "missing" });
		expect(parseProgressReply(reply(`S ${first} ok 0 ${token} message user - 1 0 -`), [first]).get(first)).toEqual({ status: "invalid" });
	});

	test("identifies replies by session regardless of row order and rejects duplicate rows", () => {
		const finish = `S ${first} ok 100 101 message assistant stop 1 0 stop`;
		const missing = `S ${second} missing`;
		const parsed = parseProgressReply(reply(missing, finish), [first, second]);
		expect(parsed.get(first)).toMatchObject({ status: "ok", mtime: 100, nodeNow: 101, lastMessageStop: "stop" });
		expect(parsed.get(second)).toEqual({ status: "missing" });
		expect(() => parseProgressReply(reply(missing, finish, finish), [first, second])).toThrow("progress_reply_invalid");
	});

	test.each([NaN, Infinity, -Infinity, -1])("rejects invalid durations in seconds and milliseconds (%p)", (duration) => {
		expect(() => progressConfig({ modelStallSeconds: duration })).toThrow("invalid_progress_modelStallSeconds");
		expect(() => progressConfig({ win32TimeoutMs: duration })).toThrow("invalid_progress_win32TimeoutMs");
	});
});
