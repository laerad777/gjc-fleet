import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordUsage } from "./skills.ts";

// Separate from lifecycle.test.ts, which forbids child processes: only a file size limit on a
// real process makes write(2) stop part-way.
let fixture: string | undefined;
afterEach(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });

test.skipIf(process.platform === "win32")("a record that is only partly written is reported, not taken as success", () => {
	fixture = mkdtempSync(join(tmpdir(), "fleet-short-write-"));
	const log = join(fixture, "usage.jsonl");
	for (const session of ["synthetic-1", "synthetic-2", "synthetic-3", "synthetic-4"]) recordUsage(log, "observed", session);
	const before = readFileSync(log, "utf8");
	const id = "관".repeat(128);
	// `ulimit -f 1` is 512 or 1024 bytes depending on the shell; the record crosses both.
	expect(before.length).toBeLessThan(512);
	expect(before.length + 2 * Buffer.byteLength(id)).toBeGreaterThan(1024);
	const child = Bun.spawnSync(["/bin/sh", "-c", 'ulimit -f 1 && exec "$@"', "sh",
		process.execPath, join(import.meta.dir, "cli.ts"), "skill-record", log, id, id]);
	expect(child.stderr.toString()).toContain("short write to usage log");
	expect(child.exitCode).toBe(2);
	// Part of the record did reach the file, so this was a short write and not a refused one.
	const after = readFileSync(log);
	expect(after.length).toBeGreaterThan(before.length);
	expect(after.at(-1)).not.toBe(0x0a);
	expect(after.subarray(0, before.length).toString()).toBe(before);
	expect(() => recordUsage(log, "observed", "synthetic-5")).toThrow("unterminated final record");
});
