import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordUsage } from "./skills.ts";

// Separate from lifecycle.test.ts, which forbids child processes: only a file size limit on a
// real process makes write(2) stop part-way.
let fixture: string | undefined;
afterEach(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });

test.skipIf(process.platform === "win32")("a concurrent recorder cannot append behind a short write", async () => {
	fixture = mkdtempSync(join(tmpdir(), "fleet-short-write-"));
	const log = join(fixture, "usage.jsonl");
	for (const session of ["synthetic-1", "synthetic-2", "synthetic-3", "synthetic-4"]) recordUsage(log, "observed", session);
	const before = readFileSync(log, "utf8");
	const id = "관".repeat(128);
	// `ulimit -f 1` is 512 or 1024 bytes depending on the shell; the record crosses both.
	expect(before.length).toBeLessThan(512);
	expect(before.length + 2 * Buffer.byteLength(id)).toBeGreaterThan(1024);
	const driver = join(fixture, "recorder.test.ts");
	writeFileSync(driver, `
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { recordUsage } from ${JSON.stringify(join(import.meta.dir, "skills.ts"))};
const { TEST_LOG: log, TEST_ROLE: role, TEST_ID: id } = process.env;
const sleep = Bun.sleepSync;
const write = fs.writeSync;
const wait = (path) => {
	const end = performance.now() + 3000;
	while (!fs.existsSync(path) && performance.now() < end) sleep(5);
	if (!fs.existsSync(path)) throw new Error("missing test rendezvous: " + path);
};
test("record", () => {
	spyOn(fs, "writeSync").mockImplementation((fd, line, ...rest) => {
		if (typeof line === "string" && line.includes(id)) {
			fs.writeFileSync(log + "." + role, "");
			wait(log + (role === "short" ? ".next" : ".written"));
		}
		return write(fd, line, ...rest);
	});
	if (role === "next") spyOn(Bun, "sleepSync").mockImplementation((ms) => {
		fs.writeFileSync(log + ".next", "");
		sleep(ms);
	});
	const append = () => recordUsage(log, id, id);
	if (role === "short") {
		expect(append).toThrow("short write to usage log");
		fs.writeFileSync(log + ".written", "");
	} else {
		expect(append).toThrow("unterminated final record");
	}
});
`);
	const argv = [process.execPath, "test", driver];
	const short = Bun.spawn(["/bin/sh", "-c", 'ulimit -f 1 && exec "$@"', "sh", ...argv], {
		env: { ...process.env, TEST_LOG: log, TEST_ROLE: "short", TEST_ID: id }, stderr: "pipe",
	});
	let next: Bun.Subprocess | undefined;
	try {
		// The short writer has validated the log and is paused immediately before write(2).
		// Poll the actual cross-process rendezvous; the OS file limit and clocks are real here.
		const end = performance.now() + 2500;
		while (!existsSync(log + ".short") && short.exitCode === null && performance.now() < end) await Bun.sleep(5);
		expect(existsSync(log + ".short")).toBe(true);
		next = Bun.spawn(argv, {
			env: { ...process.env, TEST_LOG: log, TEST_ROLE: "next", TEST_ID: "synthetic-5" }, stderr: "pipe",
		});
		for (const writer of [short, next]) {
			const [exit, stderr] = await Promise.all([writer.exited, new Response(writer.stderr).text()]);
			expect({ exit, stderr }).toMatchObject({ exit: 0 });
		}
	} finally {
		for (const writer of [short, next]) if (writer?.exitCode === null) { writer.kill(); await writer.exited; }
	}
	// Part of the record did reach the file, so this was a short write and not a refused one.
	const after = readFileSync(log);
	expect(after.length).toBeGreaterThan(before.length);
	expect(after.at(-1)).not.toBe(0x0a);
	expect(after.subarray(0, before.length).toString()).toBe(before);
	expect(() => recordUsage(log, "observed", "synthetic-5")).toThrow("unterminated final record");
}, 8000);
