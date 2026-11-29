import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeGjcRuntime } from "../src/dashboard";
import { refuseHostGjc } from "./host-gjc-guard";

// The product resolves `gjc` to an absolute path (spawnTrusted) before Bun.spawn, so the guard must
// refuse by program name, not only the literal argv[0] "gjc".
const cleanup: Array<() => void> = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()!();
});

test("refuseHostGjc stops a PATH-resolved host gjc from running", async () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "fleet-gjc-guard-"));
	const log = join(dir, "ran");
	writeFileSync(join(dir, "gjc"), `#!/bin/sh\necho ran >> "${log}"\necho 9.9.9\n`);
	chmodSync(join(dir, "gjc"), 0o755);
	const oldPath = process.env.PATH;
	process.env.PATH = `${dir}:${oldPath}`;
	cleanup.push(() => {
		process.env.PATH = oldPath;
		rmSync(dir, { recursive: true, force: true });
	});
	cleanup.push(refuseHostGjc());
	const status = await probeGjcRuntime();
	expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
	expect(status.installed).toBe(false);
});
