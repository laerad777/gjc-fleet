import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path/posix";
import { DEFAULT_LABEL, installService, plistPath, renderPlist, uninstallService } from "../scripts/launchd-daemon";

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
		expect(existsSync(join(home, "Library/LaunchAgents"))).toBe(false); // the plist directory, not just "Library": the runtime may create its own caches under HOME
		expect(plistPath("x", home)).toBe(join(home, "Library/LaunchAgents/x.plist"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a label that would leave LaunchAgents is refused before any path is built", () => {
	expect(() => plistPath("../Preferences/com.example.other", "/srv/h")).toThrow("invalid_label");
	expect(() => plistPath("a/b", "/srv/h")).toThrow("invalid_label");
});

test("uninstall keeps the plist when a loaded service cannot be stopped, and removes it otherwise", async () => {
	const run = (loaded: number, bootout: number) => { const calls: string[] = []; return { calls, fn: async (...a: string[]) => { calls.push(a[0]!); return a[0] === "print" ? loaded : bootout; } }; };
	const removed: string[] = [];
	const remove = (p: string) => { removed.push(p); };
	const stuck = run(0, 5);
	expect(await uninstallService("x", 501, stuck.fn, remove, "/srv/h")).toBe(5);
	expect(removed).toEqual([]);
	const stopped = run(0, 0);
	expect(await uninstallService("x", 501, stopped.fn, remove, "/srv/h")).toBe(0);
	expect(removed).toEqual(["/srv/h/Library/LaunchAgents/x.plist"]);
	const absent = run(113, 5);
	expect(await uninstallService("x", 501, absent.fn, remove, "/srv/h")).toBe(0);
	expect(absent.calls).toEqual(["print"]);
});

test("a failed bootstrap restores the previous plist, or removes the new one", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-install-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		expect(await installService(target, "new", async () => 7, 501)).toBe(7);
		expect(existsSync(target)).toBe(false);
		expect(await installService(target, "old", async () => 0, 501)).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("old");
		expect(await installService(target, "newer", async () => 7, 501)).toBe(7);
		expect(readFileSync(target, "utf8")).toBe("old");
		await expect(installService(target, "thrown", async () => { throw new Error("spawn_failed"); }, 501)).rejects.toThrow("spawn_failed");
		expect(readFileSync(target, "utf8")).toBe("old");
		rmSync(target);
		await expect(installService(target, "thrown", async () => { throw new Error("spawn_failed"); }, 501)).rejects.toThrow("spawn_failed");
		expect(existsSync(target)).toBe(false);
		expect(await installService(target, "old", async () => 0, 501)).toBe(0);
		expect(await installService(target, "newer", async () => 0, 501)).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("newer");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
