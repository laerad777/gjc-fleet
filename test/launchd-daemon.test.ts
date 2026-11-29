import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path/posix";
import { DEFAULT_LABEL, plistPath, renderPlist } from "../scripts/launchd-daemon";

const options = { label: DEFAULT_LABEL, bun: "/opt/homebrew/bin/bun", repo: "/srv/fleet", db: "/srv/fleet/.local/fleet.sqlite", logDir: "/srv/fleet/logs" };

test("the plist runs `daemon run` for the given database and restarts it", () => {
	const plist = renderPlist(options);
	expect(plist).toContain("<string>com.gjc.fleet.daemon</string>");
	for (const arg of ["/opt/homebrew/bin/bun", "/srv/fleet/src/cli.ts", "--db", "/srv/fleet/.local/fleet.sqlite", "daemon", "run"]) expect(plist).toContain(`<string>${arg}</string>`);
	expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
	expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
	expect(plist.endsWith("</plist>\n")).toBe(true);
});

test("paths are escaped and bad values are refused", () => {
	expect(renderPlist({ ...options, db: "/srv/a&b/<x>.sqlite" })).toContain("/srv/a&amp;b/&lt;x&gt;.sqlite");
	expect(() => renderPlist({ ...options, repo: "relative" })).toThrow("repo_must_be_absolute_path");
	expect(() => renderPlist({ ...options, db: "/a\n/b" })).toThrow("db_must_be_absolute_path");
	expect(() => renderPlist({ ...options, label: "bad label" })).toThrow("invalid_label");
});

test("install and uninstall are dry runs by default and write nothing", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-dry-");
	try {
		for (const command of [["install", "--bun", "/b", "--repo", "/r", "--db", "/d"], ["uninstall"]]) {
			const proc = Bun.spawn(["bun", "scripts/launchd-daemon.ts", ...command], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
			expect(await proc.exited).toBe(0);
			expect(await new Response(proc.stdout).text()).toContain("dry run");
		}
		expect(readdirSync(home).filter((name) => name === "Library")).toEqual([]);
		expect(plistPath("x", home)).toBe(join(home, "Library/LaunchAgents/x.plist"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});
