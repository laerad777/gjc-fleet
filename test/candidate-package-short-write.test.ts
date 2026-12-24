import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCandidate } from "../scripts/candidate-package";

const TOOL = join(import.meta.dir, "../scripts/candidate-package.ts");

// A file-size limit makes the kernel shorten the write that crosses it, the same result a full
// disk or a quota gives. POSIX only. The block unit of `ulimit -f` differs between shells, so it is measured.
test.skipIf(process.platform === "win32")("a short write fails packaging instead of leaving a truncated archive", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cand-short-"));
	try {
		const root = join(dir, "repo");
		mkdirSync(root);
		const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
		expect(Bun.spawnSync(["git", "-C", root, "init", "-q"], { env }).exitCode).toBe(0);
		writeFileSync(join(root, "data.bin"), randomBytes(100 * 1024));
		for (const args of [["add", "data.bin"], ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qm", "base"]])
			expect(Bun.spawnSync(["git", "-C", root, ...args], { env }).exitCode).toBe(0);
		const run = (out: string, limit: string) =>
			Bun.spawnSync(["/bin/sh", "-c", `trap '' XFSZ; ${limit} exec "$0" "$@"`, process.execPath, TOOL, "package", root, out], { env });

		const whole = join(dir, "whole.tar.gz");
		expect(run(whole, "").exitCode).toBe(0);
		await verifyCandidate(whole, whole + ".manifest.json");

		const probe = join(dir, "block");
		Bun.spawnSync(["/bin/sh", "-c", `trap '' XFSZ; ulimit -f 1; dd if=/dev/zero of="$0" bs=4096 count=1 2>/dev/null`, probe]);
		const block = statSync(probe).size;
		expect([512, 1024]).toContain(block);

		// The largest limit below the archive size: only the last chunk is cut, so no later write fails.
		const out = join(dir, "cut.tar.gz");
		const cut = run(out, `ulimit -f ${Math.floor((statSync(whole).size - 1) / block)};`);
		expect(cut.exitCode).not.toBe(0);
		expect(existsSync(out)).toBe(false);
		expect(existsSync(out + ".manifest.json")).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
