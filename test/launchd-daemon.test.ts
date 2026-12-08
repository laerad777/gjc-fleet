import { expect, test } from "bun:test";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path/posix";
import { siblingAgents, DEFAULT_LABEL, assertDbFilesUsable, assertDbFormatUsable, assertDbSameSinceProbe, dbInstallIdentity, assertLogDirsClearOfProtected, assertDbOutsideSources, assertLogDirTrustedPath, bunCwdOperand, canonSpelling, plistRoot, loadedServiceField, installDbPreflight, assertLockClearOfSiblings, uninstallLockPrecheck, loadedServiceArguments, foldCase, parseLaunchctlServiceLabels, assertDbSeparateFromLogs, checkLogFiles, ensureDirWritable, counterpartWarning, defaultLogDir, applyLockPath, fileHasAcl, installService, isExecutableFile, isReadableRegularFile, isRegularFile, legacyRegistration, LEGACY_LABEL, loadedServicePath, logDirName, main, plistPath, readRegularFileWithMode, recordedHome, installLogProtection, renderPlist, sharesInode, siblingEntrypoints, uninstallService, withApplyLock } from "../scripts/launchd-daemon";

const options = { label: DEFAULT_LABEL, bun: "/opt/homebrew/bin/bun", repo: "/srv/fleet", db: "/srv/fleet/.local/fleet.sqlite", logDir: "/srv/fleet/logs" };

// A minimal plist this scanner can read back; extra content distinguishes fixtures sharing a Label.
const plistFor = (l: string, extra = "") => `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>${l}</string>\n${extra}</dict></plist>\n`;

test("the plist runs `daemon run` for the given database and restarts it", () => {
	const plist = renderPlist(options);
	expect(plist).toContain("<string>com.gjc.fleet.daemon</string>");
	// The exact ordered argument vector, taken from the ProgramArguments array itself.
	const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)![1]!;
	expect([...args.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])).toEqual(["/opt/homebrew/bin/bun", "/srv/fleet/src/cli.ts", "--db", "/srv/fleet/.local/fleet.sqlite", "daemon", "run"]);
	expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
	expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/); // restart after a crash, not a clean stop (docs/daemon.md)
	expect(plist).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/); // above the daemon's default 60 s drain (docs/daemon.md)
	expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/); // the configured 30 s restart throttle (docs/daemon.md)
	expect(plist.endsWith("</plist>\n")).toBe(true);
});

test("paths are escaped and bad values are refused", () => {
	expect(renderPlist({ ...options, db: "/srv/a&b/<x>.sqlite" })).toContain("/srv/a&amp;b/&lt;x&gt;.sqlite");
	expect(() => renderPlist({ ...options, repo: "relative" })).toThrow("repo_must_be_absolute_path");
	expect(() => renderPlist({ ...options, db: "/a\n/b" })).toThrow("db_must_be_absolute_path");
	expect(() => renderPlist({ ...options, db: "/srv/a\u000B.sqlite" })).toThrow("db_must_be_absolute_path"); // XML 1.0 cannot represent U+000B, even escaped
	expect(() => renderPlist({ ...options, db: "/srv/a\uFFFF.sqlite" })).toThrow("db_must_be_absolute_path"); // U+FFFE/U+FFFF are likewise forbidden
	expect(() => renderPlist({ ...options, db: "/srv/a\uFFFE.sqlite" })).toThrow("db_must_be_absolute_path");
	expect(() => renderPlist({ ...options, label: "bad label" })).toThrow("invalid_label");
	expect(() => renderPlist({ ...options, bun: "C:\\bun\\bun.exe" })).toThrow("bun_must_be_absolute_path"); // the plist is macOS/POSIX only
	expect(() => renderPlist({ ...options, repo: "\\\\host\\share\\repo" })).toThrow("repo_must_be_absolute_path");
});

test("install and uninstall are dry runs by default and write nothing", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-dry-");
	try {
		// A POSIX --log-dir is required either way: the default comes from homedir(), which is not a POSIX
		// path on Windows. On POSIX it lives inside the temporary home so its absence can be asserted.
		const logDir = process.platform === "win32" ? "/l" : join(home, "logs");
		// The POSIX child's apply lock is keyed by UID under /tmp and no longer follows TMPDIR: give the child a
		// fixture-local TMPDIR so a regression to an environment-derived lock path shows up here as a file.
		const fakeTmp = join(home, "tmp");
		mkdirSync(fakeTmp);
		for (const command of [["install", "--bun", "/b", "--repo", "/r", "--db", "/d", "--log-dir", logDir], ["uninstall"]]) {
			const proc = Bun.spawn([process.execPath, "scripts/launchd-daemon.ts", ...command], { env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: fakeTmp }, stdout: "pipe", stderr: "pipe" });
			expect(await proc.exited).toBe(0);
			expect(await new Response(proc.stdout).text()).toContain("dry run");
		}
		expect(existsSync(join(home, "Library/LaunchAgents"))).toBe(false); // the plist directory, not just "Library": the runtime may create its own caches under HOME
		if (process.platform !== "win32") expect(existsSync(logDir)).toBe(false); // a dry run must not create the log directory either; on Windows logDir is the drive-root-relative "/l", which can exist for other reasons
		expect(existsSync(applyLockPath(home))).toBe(false); // a dry run takes no apply lock
		if (process.platform !== "win32") expect(readdirSync(fakeTmp).filter((f) => f.startsWith("gjc-fleet-apply-"))).toEqual([]); // none under the child's temporary directory either (the shared UID default in /tmp is not asserted: a real install may hold it)
		expect(plistPath("x", home)).toBe(join(home, "Library/LaunchAgents/x.plist"));
		// A dry-run uninstall over an EXISTING plist keeps it byte for byte: with an empty home the same bug
		// (remove before the dry-run return) would pass undetected because there is nothing to remove.
		const target = plistPath("x", home);
		mkdirSync(dirname(target), { recursive: true });
		const bytes = plistFor("x");
		writeFileSync(target, bytes);
		const proc = Bun.spawn([process.execPath, "scripts/launchd-daemon.ts", "uninstall", "--label", "x"], { env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: fakeTmp }, stdout: "pipe", stderr: "pipe" });
		expect(await proc.exited).toBe(0);
		expect(await new Response(proc.stdout).text()).toContain("dry run");
		expect(readFileSync(target, "utf8")).toBe(bytes);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a label that would leave LaunchAgents is refused before any path is built", () => {
	expect(() => plistPath("../Preferences/com.example.other", "/srv/h")).toThrow("invalid_label");
	expect(() => plistPath("a/b", "/srv/h")).toThrow("invalid_label");
});

test("uninstall keeps the plist when a loaded service cannot be stopped, and removes it otherwise", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-status-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const run = (loaded: number, bootout: number) => { const calls: string[] = []; return { calls, fn: async (...a: string[]) => { calls.push(a[0]!); return a[0] === "print" ? loaded : bootout; } }; };
		const remove = (p: string) => rmSync(p, { force: true });
		writeFileSync(target, plistFor("x"));
		expect(await uninstallService("x", 501, run(0, 5).fn, remove, home)).toBe(5);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // failed bootout: plist intact
		expect(await uninstallService("x", 501, run(0, 0).fn, remove, home)).toBe(0);
		expect(existsSync(target)).toBe(false); // successful bootout: plist removed
		const absent = run(113, 5); // no plist, no job: no bootout, success
		expect(await uninstallService("x", 501, absent.fn, remove, home)).toBe(0);
		expect(absent.calls).toEqual(["print"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall keeps the plist and fails when the service state is unclear", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-unclear-");
	try {
		await expect(uninstallService("../Preferences/com.example.other", 501, async () => 0, () => {}, home)).rejects.toThrow("invalid_label");
		const kept = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const keptPath = plistPath("x", home);
		mkdirSync(dirname(keptPath), { recursive: true });
		writeFileSync(keptPath, kept);
		for (const printed of [1, 36, 133]) {
			const calls: string[] = [];
			const run = async (...a: string[]) => { calls.push(a[0]!); return a[0] === "print" ? printed : 0; };
			const removed: string[] = [];
			expect(await uninstallService("x", 501, run, (p) => { removed.push(p); }, home)).toBe(printed);
			expect(removed).toEqual([]);
			expect(calls).toEqual(["print"]); // no bootout against a service whose state we could not read
			expect(readFileSync(keptPath, "utf8")).toBe(kept); // the matching plist survives the inconclusive print
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install refuses a symlink or non-regular target and writes nothing over it", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-symlink-");
	try {
		const subdir = join(dir, "LaunchAgents");
		const target = join(subdir, "x.plist");
		const real = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const other = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		expect(await installService(target, real, async () => 0, 501)).toBe(0);
		const link = join(subdir, "link.plist");
		let linked = false;
		try {
			symlinkSync(target, link); linked = true;
		} catch (error) {
			// Only Windows without symlink privilege may skip the symlink case; on POSIX a failed fixture is a failed test.
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
		}
		if (linked) {
			await expect(installService(link, other, async () => 0, 501)).rejects.toThrow("target_is_symlink");
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			expect(readFileSync(link, "utf8")).toBe(real);
		}
		const subdirTarget = join(subdir, "dir.plist");
		expect(await installService(subdirTarget, real, async () => 0, 501)).toBe(0); rmSync(subdirTarget);
		mkdirSync(subdirTarget);
		await expect(installService(subdirTarget, other, async () => 0, 501)).rejects.toThrow("target_not_regular_file");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed bootstrap leaves a plist that changed during install alone, and no temp files", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-race-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		const oldPlist = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const newPlist = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		expect(await installService(target, oldPlist, async () => 0, 501)).toBe(0);
		const foreign = async () => { writeFileSync(target, "other"); return 7; };
		expect(await installService(target, newPlist, foreign, 501)).toBe(7);
		expect(readFileSync(target, "utf8")).toBe("other"); // another install's plist is not restored over
		writeFileSync(target, newPlist); // an unreadable leftover ("other") would itself refuse the next install
		const removedMidInstall = async () => { rmSync(target); return 7; };
		expect(await installService(target, newPlist, removedMidInstall, 501)).toBe(7);
		expect(existsSync(target)).toBe(false);
		expect(readdirSync(join(dir, "LaunchAgents")).filter((f) => f.includes(".tmp-"))).toEqual([]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed bootstrap restores the previous plist, or removes the new one", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-install-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		const oldPlist = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const newPlist = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		const newerPlist = plistFor("x", "\t<key>N</key><integer>3</integer>\n");
		const thrownPlist = plistFor("x", "\t<key>N</key><integer>4</integer>\n");
		expect(await installService(target, newPlist, async () => 7, 501)).toBe(7);
		expect(existsSync(target)).toBe(false);
		expect(await installService(target, oldPlist, async () => 0, 501)).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(oldPlist);
		expect(await installService(target, newerPlist, async () => 7, 501)).toBe(7);
		expect(readFileSync(target, "utf8")).toBe(oldPlist);
		await expect(installService(target, thrownPlist, async () => { throw new Error("spawn_failed"); }, 501)).rejects.toThrow("spawn_failed");
		expect(readFileSync(target, "utf8")).toBe(oldPlist);
		rmSync(target);
		await expect(installService(target, thrownPlist, async () => { throw new Error("spawn_failed"); }, 501)).rejects.toThrow("spawn_failed");
		expect(existsSync(target)).toBe(false);
		expect(await installService(target, oldPlist, async () => 0, 501)).toBe(0);
		expect(await installService(target, newerPlist, async () => 0, 501)).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(newerPlist);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// File mode bits are not enforced on Windows; the repo gates permission tests the same way.
// Serial: the umask is process-wide, and restoring it in finally cannot undo files a concurrent test created under it.
test.serial("install keeps an existing plist's mode on success and on rollback, under a restrictive umask", async () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(tmpdir() + "/launchd-mode-");
	const oldUmask = process.umask(0o077);
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		const oldPlist = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const newPlist = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		const newerPlist = plistFor("x", "\t<key>N</key><integer>3</integer>\n");
		expect(await installService(target, oldPlist, async () => 0, 501)).toBe(0);
		chmodSync(target, 0o640); // umask 077 narrows a plain 0640 create to 0600, so only the explicit chmod keeps 0640
		expect(await installService(target, newPlist, async () => 0, 501)).toBe(0); // success: mode preserved, not widened
		expect(readFileSync(target, "utf8")).toBe(newPlist);
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(await installService(target, newerPlist, async () => 7, 501)).toBe(7); // rollback: bytes and mode restored
		expect(readFileSync(target, "utf8")).toBe(newPlist);
		expect(statSync(target).mode & 0o777).toBe(0o640);
	} finally {
		process.umask(oldUmask);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("uninstall refuses to remove a plist whose embedded Label belongs to another service", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-label-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const remove = (p: string) => rmSync(p, { force: true });
		const recording = (code: number) => { const calls: string[] = []; return { calls, fn: async (...a: string[]) => { calls.push(a[0]!); return code; } }; };
		const absent = recording(113);
		writeFileSync(target, plistFor("y"));
		expect(await uninstallService("x", 501, absent.fn, remove, home)).toBe(1); // mismatched Label: kept
		expect(absent.calls).toEqual([]); // refused before any service change
		expect(existsSync(target)).toBe(true);
		const spoof = recording(0); // service even looks loaded: still no print, no bootout
		writeFileSync(target, `<?xml version="1.0"?>\n<!-- <key>Label</key><string>x</string> -->\n` + plistFor("y").replace(`<?xml version="1.0"?>`,  ""));
		expect(await uninstallService("x", 501, spoof.fn, remove, home)).toBe(1); // comment-spoofed Label: kept
		expect(spoof.calls).toEqual([]);
		expect(existsSync(target)).toBe(true);
		writeFileSync(target, "not a plist");
		expect(await uninstallService("x", 501, recording(113).fn, remove, home)).toBe(1); // no readable Label: kept
		expect(existsSync(target)).toBe(true);
		writeFileSync(target, plistFor("x"));
		expect(await uninstallService("x", 501, recording(113).fn, remove, home)).toBe(0); // matching Label, service absent: removed
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

// Root (or CAP_DAC_OVERRIDE) bypasses the mode-000 denial, so the unreadable path cannot be exercised there.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("uninstall leaves the service untouched when the plist is unreadable", async () => {
	// Setup inside the guarded block: a failure while creating the temporary home must not leak it.
	let home: string | undefined;
	try {
		home = mkdtempSync(tmpdir() + "/launchd-unreadable-");
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`);
		chmodSync(target, 0o000); // exists, but cannot be read
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a[0]!); return 0; }; // service looks loaded: a bootout here would sever it
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(calls).toEqual([]); // refused before any print or bootout
		expect(existsSync(target)).toBe(true); // file kept
	} finally { if (home !== undefined) { const t = join(home, "Library/LaunchAgents/x.plist"); if (existsSync(t)) chmodSync(t, 0o600); rmSync(home, { recursive: true, force: true }); } }
});

test("install and uninstall reject a Label hidden inside a processing instruction or DOCTYPE", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-pi-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const decl = `<?xml version="1.0"?>`;
		const bodyFor = (l: string) => plistFor(l).slice(decl.length);
		// Valid XML: the declaration comes first, and the PI body and DOCTYPE internal subset are not
		// markup, so their tags never enter the token stream. The real top-level Label is y; the
		// smuggled one says x. A second XML declaration after the root is not valid anywhere but the
		// start of a document, so a parser rejects the whole file: that reads as no Label too.
		// The DOCTYPE case uses a MATCHING root Label: validInternalSubset refuses the ENTITY declaration,
		// so its refusal proves the declaration was rejected, not that a skipped one exposed a mismatched Label.
		const spoofs = [
			decl + `\n<?x <dict><key>Label</key><string>x</string></dict>?>\n` + bodyFor("y"),
			decl + `\n<!DOCTYPE plist [ <!ENTITY spoof "<dict><key>Label</key><string>x</string></dict>"> ]>\n` + bodyFor("x"),
			`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\t<key>Label</key>\n\t<string>y</string>\n</dict></plist>\n`,
			plistFor("x") + decl + `\n`, // a declaration after the root element: malformed, not a skipped PI - matching Label, so accepting the declaration would pass the ownership check
		];
		for (const spoofed of spoofs) {
			writeFileSync(target, spoofed);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(spoofed); // y's plist untouched
		}
		// A genuinely top-level Label under the same DOCTYPE envelope still parses as that Label.
		writeFileSync(target, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` + bodyFor("x"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		// And under the same valid PI envelope, so a parser that rejected all PIs would fail this control.
		writeFileSync(target, decl + `\n<?x some instruction?>\n` + bodyFor("x"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		// xml-stylesheet is an ordinary PI target, not the reserved "xml" declaration target: a parser
		// accepts it in the prolog and after the root, so a matching Label under it must still be read.
		writeFileSync(target, decl + `\n<?xml-stylesheet href="a"?>\n` + bodyFor("x") + `<?xml-stylesheet href="b"?>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		// XML Name targets may be non-ASCII or long; Apple's reader skips any PI through "?>".
		for (const pi of ["<?r\u00E9vision note?>", "<?\u7248\u672C?>", `<?${"a".repeat(100)} x?>`, "<?a:b.c-d\u00B7e x?>"]) {
			writeFileSync(target, decl + `\n${pi}\n` + bodyFor("x") + `${pi}\n`);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
			expect(existsSync(target)).toBe(false);
		}
		// Malformed targets stay refused: no name, an invalid start character, no separator, or the reserved xml target.
		for (const pi of ["<?probe=value?>", "<?1a x?>", "<?-a x?>", "<? x?>", "<?r\u00E9vision", "<?xml x?>", "<?XmL x?>"]) {
			writeFileSync(target, decl + `\n${pi}\n` + bodyFor("x"));
			const refusals: string[] = [];
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home, (r) => refusals.push(r))).toBe(1);
			expect(existsSync(target)).toBe(true);
			expect(refusals.length).toBe(1);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});
// File mode bits are not enforced on Windows; the repo gates permission tests the same way.
// Root (or CAP_DAC_OVERRIDE) bypasses mode-000 denials, so the EACCES path cannot be exercised there.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("install fails instead of replacing when the existing plist cannot be inspected", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-lstat-");
	try {
		const subdir = join(dir, "LaunchAgents");
		const target = join(subdir, "x.plist");
		expect(await installService(target, plistFor("x"), async () => 0, 501)).toBe(0);
		chmodSync(subdir, 0o000); // lstat of the child now fails EACCES: not confirmed absence
		let calls = 0;
		await expect(installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), async () => { calls++; return 0; }, 501)).rejects.toMatchObject({ code: "EACCES" });
		expect(calls).toBe(0); // nothing bootstrapped
		chmodSync(subdir, 0o700);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // existing config untouched
	} finally {
		// Restore the mode only when the test restricted it, and never let a failed restore skip the cleanup.
		try { const agents = join(dir, "LaunchAgents"); if (existsSync(agents)) chmodSync(agents, 0o700); } finally { rmSync(dir, { recursive: true, force: true }); }
	}
});

test("install refuses to replace a plist whose embedded Label belongs to another service", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-install-label-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		const plistFor = (l: string) => `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>${l}</string>\n</dict></plist>\n`;
		expect(await installService(target, plistFor("y"), async () => 0, 501)).toBe(0);
		let calls = 0;
		await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0); // refused before any write or bootstrap
		expect(readFileSync(target, "utf8")).toBe(plistFor("y"));
		expect(await installService(target, plistFor("y"), async () => 0, 501)).toBe(0); // same job: replace allowed
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist whose only matching Label is nested in a sub-dictionary", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-nested-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// The spoof: a nested Label=x inside EnvironmentVariables comes first; the real top-level Label is y.
		const spoofed = `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>Label</key>
		<string>x</string>
	</dict>
	<key>Label</key>
	<string>y</string>
</dict></plist>
`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // y's plist untouched
		// A nested foreign Label does not block a matching top-level Label.
		// The nested Label is a different value (z) and the root Label is x, so a parser that wrongly
		// rejects a foreign nested Label would fail this control.
		const own = spoofed.replace("<string>x</string>",  "<string>z</string>").replace("<string>y</string>",  "<string>x</string>");
		writeFileSync(target, own);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a nested-Label spoof hidden by valid-XML tag whitespace", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-tagws-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// Valid XML: <dict > and <dict\t> are the same tag as <dict>. A parser that only recognizes
		// the bare form loses the nested dict's depth and reads its Label=x as the top-level one.
		for (const open of ["<dict >", "<dict\t>"]) {
			const spoofed = `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>EnvironmentVariables</key>
	${open}
		<key>Label</key>
		<string>x</string>
	</dict>
	<key>Label</key>
	<string>y</string>
</dict></plist>
`;
			writeFileSync(target, spoofed);
			let calls = 0;
			await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(spoofed); // y's plist untouched
		}
		// The same whitespace variants on a genuinely top-level Label still parse as that Label.
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict >\n\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist whose only matching Label key is padded", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-padded-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// A real plist parser reads the padded key literally as " Label ", not "Label": this job has no
		// Label, so the file cannot be confirmed as x's and both commands must refuse.
		const spoofed = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key> Label </key>\n\t<string>x</string>\n</dict></plist>\n`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // untouched
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a Label hidden in a comment inside the DOCTYPE internal subset", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-dtcomment-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// Valid XML: a comment inside the DOCTYPE internal subset is opaque, so its ] and > never close
		// the declaration and its tags never enter the token stream. The real top-level Label is y.
		const spoofed = `<!DOCTYPE plist [<!-- ]> <dict><key>Label</key><string>x</string></dict> -->]>\n<plist><dict><key>Label</key><string>y</string></dict></plist>\n`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0); // refused before any write or bootstrap
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // y's plist untouched
		// Control under the same DOCTYPE and comment: a matching top-level Label uninstalls and removes the file,
		// so a scanner that ends the subset at the ]> inside the comment is caught here, not only by the refusals.
		writeFileSync(target, `<!DOCTYPE plist [<!-- ]> <dict><key>Label</key><string>z</string></dict> -->]>\n<plist><dict><key>Label</key><string>x</string></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a Label from an incomplete or unbalanced plist", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-trunc-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// Each is well-formed enough to contain a Label-shaped fragment but is not a complete plist
		// document, so its Label cannot confirm ownership and both commands must refuse the file.
		const malformed = [
			`<plist><dict><key>Label</key><string>x</string>\n`, // truncated: no closing tags
			`<plist><dict><key>Label</key><string>x</string></dict></dict></plist>\n`, // extra </dict>
			`<dict><key>Label</key><string>x</string></dict>\n`, // no <plist> root
			`<plist><dict><key>Label</key><string>x</string></dict></plist><plist></plist>\n`, // two roots
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject an array-valued Label and an unclosed array", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-array-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// The array's nested string is not the top-level Label's value, and an array closed by the
		// wrong tag makes the whole document invalid: neither can confirm ownership.
		const malformed = [
			`<plist><dict><key>Label</key><array><string>x</string></array></dict></plist>\n`, // array-valued Label
			`<plist><dict><key>Label</key><string>x</string><key>A</key><array></dict></plist>\n`, // unclosed array in a value position
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// A valid plist with a real string Label next to an unrelated array still parses as that Label.
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>x</string><key>ProgramArguments</key><array><string>/bin/echo</string></array></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a scalar closed by a prefix-matching foreign tag", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-badclose-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// </keyBad> is not </key>: the key element is never closed, so the document is malformed and
		// its Label-shaped bytes cannot confirm ownership.
		const spoofed = `<plist><dict><key>Label</keyBad><string>x</string></dict></plist>\n`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0); // refused before any write or bootstrap
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // untouched
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist with duplicate top-level Labels", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-duplabel-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// Two top-level Labels (x then y): which one launchd honors is parser-dependent, so ownership is
		// ambiguous and both commands must refuse rather than trust the first one.
		const spoofed = `<plist><dict><key>Label</key><string>x</string><key>Label</key><string>y</string></dict></plist>\n`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0); // refused before any write or bootstrap
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // untouched
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a duplicate Label spelled with a character reference", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-charref-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// &#76; is L: the second key reads as "Label" to a real parser, so this is a duplicate-Label
		// document with ambiguous ownership, and both commands must refuse it.
		const spoofed = `<plist><dict><key>Label</key><string>x</string><key>&#76;abel</key><string>y</string></dict></plist>\n`;
		writeFileSync(target, spoofed);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0); // refused before any write or bootstrap
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]); // no print, no bootout
		expect(readFileSync(target, "utf8")).toBe(spoofed); // untouched
		// Decoding cuts the other way too: a real Label value spelled with a reference is that label.
		writeFileSync(target, `<plist><dict><key>Label</key><string>&#120;</string></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		// An unknown entity cannot be read, so the file is refused.
		writeFileSync(target, `<plist><dict><key>Label</key><string>&foo;</string></dict></plist>\n`);
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(existsSync(target)).toBe(true);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a dict with broken key/value structure", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-kv-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// None of these is a well-formed plist dict, so the Label-shaped bytes cannot confirm ownership.
		const malformed = [
			`<plist><dict><key>Other</key><key>Label</key><string>x</string></dict></plist>\n`, // key where Other's value belongs
			`<plist><dict><key>Label</key><string>x</string><key>Other</key></dict></plist>\n`, // key with no value
			`<plist><dict><string>x</string><key>Label</key><string>x</string></dict></plist>\n`, // value where a key belongs
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// A valid dict with several key/value pairs, including container values, still parses.
		writeFileSync(target, `<plist><dict><key>EnvironmentVariables</key><dict><key>A</key><string>1</string></dict><key>Label</key><string>x</string><key>ProgramArguments</key><array><string>/bin/echo</string></array></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist with an unknown entity in any scalar", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-entity-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// The unknown entity is nowhere near the Label, but a real parser cannot read the document,
		// so its Label cannot confirm ownership.
		const broken = `<plist><dict><key>Label</key><string>x</string><key>A</key><string>&unknown;</string></dict></plist>\n`;
		writeFileSync(target, broken);
		let calls = 0;
		await expect(installService(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]);
		expect(readFileSync(target, "utf8")).toBe(broken);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist with an unsupported value element", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-bogus-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// <bogus> is valid XML but not a plist value: a real plist parser rejects the document, so its
		// Label cannot confirm ownership.
		const malformed = [
			`<plist><dict><key>Label</key><string>x</string><key>A</key><bogus/></dict></plist>\n`,
			`<plist><dict><key>Label</key><string>x</string><key>A</key><bogus>v</bogus></dict></plist>\n`,
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// The full plist value vocabulary still parses.
		writeFileSync(target, `<plist><dict><key>Label</key><string>x</string><key>B</key><true/><key>C</key><integer>1</integer><key>D</key><real>1.5</real><key>E</key><date>2026-01-01T00:00:00Z</date><key>F</key><data>aGk=</data></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist with stray character data outside its elements", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-straytext-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// Text outside any element (or between a dict's elements) is not well-formed plist content,
		// so the document cannot confirm ownership.
		const malformed = [
			`garbage<plist><dict><key>Label</key><string>x</string></dict></plist>\n`,
			`<plist><dict>junk<key>Label</key><string>x</string></dict></plist>\n`,
			`<plist><dict><key>Label</key><string>x</string></dict></plist>tail\n`,
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the rendered plist preserves a repo or log path containing '..'", () => {
	// join() would collapse ".." and make argv/log paths diverge from the directories launchd resolves.
	const plist = renderPlist({ ...options, repo: "/srv/alias/..", logDir: "/srv/logs/alias/.." });
	expect(plist).toContain("<string>/srv/alias/../src/cli.ts</string>");
	expect(plist).toContain("<string>/srv/alias/..</string>"); // WorkingDirectory: same path the operator gave
	expect(plist).toContain("<string>/srv/logs/alias/../daemon.out.log</string>");
	expect(plist).toContain("<string>/srv/logs/alias/../daemon.err.log</string>");
});

test("install and uninstall reject a tag with malformed attributes", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-badattr-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// A bare word in a tag is not an attribute assignment: malformed XML, so no Label can be trusted.
		const malformed = [
			`<plist><dict invalid><key>Label</key><string>x</string></dict></plist>\n`,
			`<plist version=1.0><dict><key>Label</key><string>x</string></dict></plist>\n`, // unquoted value
			`<plist><dict><key>Label</key><string>x</string></dict></plist bad>\n`, // attribute on an end tag
			`<plist><dict a="1" a="2"><key>Label</key><string>x</string></dict></plist>\n`, // duplicate attribute
			`<plist><dict a="1" b="2" a="3"><key>Label</key><string>x</string></dict></plist>\n`, // duplicate attribute, non-adjacent
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// Valid attribute forms still parse.
		writeFileSync(target, `<?xml version="1.0" encoding="UTF-8"?>\n<plist  version = "1.0" ><dict><key>Label</key><string>x</string></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a typed scalar with invalid contents", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-badscalar-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		// Built rather than written out: the privacy scan flags long literal digit strings as IDs.
		const int64Max = ((1n << 63n) - 1n).toString();
		const uint64MaxDec = ((1n << 64n) - 1n).toString();
		const int64MinMagnitude = (1n << 63n).toString();
		const uint64MaxHex = `0x${((1n << 64n) - 1n).toString(16)}`;
		const decOverflow = (1n << 64n).toString();
		const hexOverflow = `0x${(1n << 64n).toString(16)}`;
		const negUnderflow = ((1n << 63n) + 1n).toString();
		// Real plist parsers reject these typed values, so the documents cannot confirm ownership.
		const malformed = [
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer></integer></dict></plist>\n`, // empty integer
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>1.5</integer></dict></plist>\n`, // non-integer
			`<plist><dict><key>Label</key><string>x</string><key>A</key><date>yesterday</date></dict></plist>\n`, // non-date
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>&#49;</integer></dict></plist>\n`, // integer digits are read raw, a reference is not a digit
			`<plist><dict><key>Label</key><string>x</string><key>A</key><real>+nan</real></dict></plist>\n`, // Apple takes nan only unsigned
			`<plist><dict><key>Label</key><string>x</string><key>A</key><real>infinityy</real></dict></plist>\n`, // not an Apple infinity spelling
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>${decOverflow}</integer></dict></plist>\n`, // decimal overflow
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>${hexOverflow}</integer></dict></plist>\n`, // hex overflow
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>-${negUnderflow}</integer></dict></plist>\n`, // negative underflow past INT64_MIN
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// Valid typed values still parse: zero, hexadecimal (signed included), and the full Apple range -
		// positives up to UINT64_MAX (past INT64_MAX Apple stores as 128-bit) and down to INT64_MIN.
		writeFileSync(target, `<plist><dict><key>Label</key><string>x</string><key>A</key><integer>0</integer><key>H</key><integer>0x12</integer><key>S</key><integer>-0x12</integer><key>M</key><integer>${int64Max}</integer><key>W</key><integer>${uint64MaxDec}</integer><key>L</key><integer>-${int64MinMagnitude}</integer><key>N</key><integer>${uint64MaxHex}</integer><key>B</key><real>-1.5e3</real><key>F</key><real>nan</real><key>G</key><real>-Infinity</real><key>I</key><real>+inf</real><key>C</key><date>2026-01-01T00:00:00Z</date></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a plist with XML-forbidden characters", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-badchar-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// Each scalar is unreadable to a real XML 1.0 parser, so the document cannot confirm ownership.
		const malformed = [
			`<plist><dict><key>Label</key><string>x</string><key>A</key><string>&#0;</string></dict></plist>\n`, // NUL reference
			`<plist><dict><key>Label</key><string>x</string><key>A</key><string>&#xD800;</string></dict></plist>\n`, // surrogate reference
			`<plist><dict><key>Label</key><string>x</string><key>A</key><string>&#xFFFE;</string></dict></plist>\n`, // U+FFFE reference
			`<plist><dict><key>Label</key><string>x</string><key>A</key><string>a\x01b</string></dict></plist>\n`, // literal control char
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// A legal reference still decodes: &#120; is x.
		writeFileSync(target, `<plist><dict><key>Label</key><string>&#120;</string></dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install refuses to write a plist it cannot read back, even over an unreadable one", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-proposed-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		// Fresh install: the proposed plist must carry a confirmable Label before anything is written.
		let calls = 0;
		await expect(installService(target, "not a plist", async () => { calls++; return 0; }, 501)).rejects.toThrow("proposed_plist_invalid");
		expect(calls).toBe(0);
		expect(existsSync(target)).toBe(false);
		// Existing file unreadable AND proposed unreadable: two "no Label" readings are not a match. Create the
		// directory here: it must not rely on the rejected install above creating it first.
		mkdirSync(join(dir, "LaunchAgents"), { recursive: true });
		writeFileSync(target, "garbage");
		await expect(installService(target, "also garbage", async () => { calls++; return 0; }, 501)).rejects.toThrow("proposed_plist_invalid");
		expect(calls).toBe(0);
		expect(readFileSync(target, "utf8")).toBe("garbage"); // untouched
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("install and uninstall read a Label spelled with CDATA, and reject comment markup inside a scalar", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-cdata-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// Apple's parser reads CDATA inside <string> as literal text, so this Label is x - and the
		// CDATA bytes that look like a close tag are content, not structure.
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string><![CDATA[x]]></string>\n\t<key>Note</key><string>a<![CDATA[</string> <b> & raw]]>c</string>\n</dict></plist>\n`);
		expect(await installService(target, plistFor("x"), async () => 0, 501)).toBe(0); // same owner: replaced
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string><![CDATA[x]]></string>\n</dict></plist>\n`);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0); // matched and removed
		expect(existsSync(target)).toBe(false);
		// A comment inside a scalar is not plist string content (Apple rejects it there): fail closed.
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x<!-- c --></string>\n</dict></plist>\n`);
		let calls = 0;
		await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		const runCalls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 113; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(runCalls).toEqual([]);
		expect(existsSync(target)).toBe(true);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall refuses a non-regular plist target without blocking on it", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-fifo-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const made = Bun.spawnSync(["mkfifo", target]);
		expect(made.exitCode).toBe(0);
		// A plain read of a writerless FIFO blocks forever, and a blocked read would freeze this runner
		// thread, so the probe runs in a child with a parent-side timeout.
		const probe = `import { uninstallService } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const calls = []; const code = await uninstallService("x", 501, async (...a) => { calls.push(a[0]); return 113; }, () => {}, ${JSON.stringify(home)});
console.log(JSON.stringify({ code, calls }));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		// The watchdog fires before Bun's 5 s per-test deadline so a blocking regression reports itself.
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000);
		let out = "";
		try {
			out = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("uninstall blocked on a writerless FIFO plist");
		expect(JSON.parse(out)).toEqual({ code: 1, calls: [] }); // refused, no print, no bootout
		expect(lstatSync(target).isFIFO()).toBe(true); // left in place
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall leaves a plist that was replaced or created while the service was queried", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-replaced-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const remove = (p: string) => rmSync(p, { force: true });
		// Replaced between the Label check and removal: the checked file is gone, its replacement stays.
		writeFileSync(target, plistFor("x"));
		const replaced = await uninstallService("x", 501, async () => { writeFileSync(target, plistFor("y")); return 113; }, remove, home);
		expect(replaced).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(plistFor("y"));
		// Absent at the start but present afterwards: a file that was never checked is never removed.
		rmSync(target);
		const created = await uninstallService("x", 501, async () => { writeFileSync(target, plistFor("x")); return 113; }, remove, home);
		expect(created).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x"));
		// Removed by someone else while queried: nothing left to do, and not an error.
		rmSync(target);
		writeFileSync(target, plistFor("x"));
		const gone = await uninstallService("x", 501, async () => { rmSync(target); return 113; }, remove, home);
		expect(gone).toBe(0);
		expect(existsSync(target)).toBe(false);
		// Untouched while queried: removed as before.
		writeFileSync(target, plistFor("x"));
		expect(await uninstallService("x", 501, async () => 113, remove, home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall read a Label after one UTF-8 BOM, and reject a DOCTYPE outside the prolog", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-bom-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		// Apple's parser skips one leading UTF-8 BOM; the declaration after it is still first.
		writeFileSync(target, "\uFEFF" + plistFor("x"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		// A DOCTYPE is prolog-only: inside the root dictionary, or a second one in the prolog, a parser
		// rejects the document, so both commands must refuse the file - matching Label or not.
		const malformed = [
			`<plist><dict><!DOCTYPE plist><key>Label</key><string>x</string></dict></plist>\n`, // DOCTYPE inside the root
			`<!DOCTYPE plist>\n<!DOCTYPE plist>\n` + plistFor("x").replace(`<?xml version="1.0"?>`,  ""), // twice in the prolog
			plistFor("x") + `<!DOCTYPE plist>\n`, // after the root
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 113; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]);
			expect(readFileSync(target, "utf8")).toBe(broken); // untouched
		}
		// The generated Apple DOCTYPE in the prolog stays accepted.
		writeFileSync(target, `<?xml version="1.0"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` + plistFor("x").replace(`<?xml version="1.0"?>`,  ""));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a bogus prolog declaration, a self-closed end tag and an inherited element name", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-misc-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const body = plistFor("x").replace(`<?xml version="1.0"?>`,  "");
		const malformed = [
			`<!bogus>\n` + body, // not a DOCTYPE
			`<?xml?>\n` + body, // declaration without version
			`<?xml encoding="UTF-8"?>\n` + body, // version is mandatory
			`<plist><dict><key>Label</key><string>x</string></dict/></plist>\n`, // </dict/>
			`<plist><dict><key>Label</key><string>x</string><key>A</key><constructor>v</constructor></dict></plist>\n`, // inherited property name
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 113; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		writeFileSync(target, `<plist><dict><key>Label</key><string>x</string></dict ></plist>\n`); // whitespace before > stays valid
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject split surrogate references and invalid UTF-8, and compare raw bytes", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-utf8-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const withNote = (note: string) => Buffer.from(plistFor("x", `\t<key>N</key><string>${note}</string>\n`));
		const malformed = [
			withNote("&#xD800;&#xDC00;"), // two invalid references that would join into a valid pair
			Buffer.from(withNote("@").toString("latin1").replace("@",  "\xff"), "latin1"), // invalid UTF-8 byte inside a well-formed document
		];
		for (const broken of malformed) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 113; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]);
			expect(readFileSync(target).equals(broken)).toBe(true);
		}
		writeFileSync(target, withNote("&#x10000; \uFFFD")); // a single valid reference and a literal U+FFFD stay accepted
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		// An in-place edit that keeps size and mtime and only swaps one invalid byte for another must be seen as a change.
		// The original holds a literal U+FFFD (EF BF BD, valid). The edit swaps those three bytes for a truncated
		// four-byte sequence (F0 9F 98) that a lossy UTF-8 decode also reads as one U+FFFD: only a raw-byte
		// comparison sees the difference.
		const before = withNote("\uFFFD");
		const after = Buffer.from(before); after.set([0xf0, 0x9f, 0x98], after.indexOf(Buffer.from([0xef, 0xbf, 0xbd])));
		expect(after.toString("utf8")).toBe(before.toString("utf8")); // same lossy text, different bytes
		const fixed = new Date("2026-01-01T00:00:00Z"); // mtime pinned so only the bytes can trigger the refusal
		writeFileSync(target, before); utimesSync(target, fixed, fixed);
		const meta = (p: string) => { const st = statSync(p); return [st.ino, st.size, st.mtimeMs]; };
		const metaBefore = meta(target);
		expect(await uninstallService("x", 501, async () => { writeFileSync(target, after); utimesSync(target, fixed, fixed); expect(meta(target)).toEqual(metaBefore); return 113; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(readFileSync(target).equals(after)).toBe(true);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a control character in a comment, a '..' database path, and paired empty booleans", async () => {
	expect(() => renderPlist({ ...options, db: "/srv/alias/../fleet.sqlite" })).toThrow("db_must_not_contain_dotdot");
	expect(renderPlist({ ...options, db: "/srv/a..b/fleet.sqlite" })).toContain("/srv/a..b/fleet.sqlite"); // only a whole segment counts
	const home = mkdtempSync(tmpdir() + "/launchd-bool-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const bad = [
			plistFor("x").replace("<dict>",  "<!-- \u0001 --><dict>"), // U+0001 inside a comment
			plistFor("x", "\t<key>R</key><true>yes</true>\n"), // boolean with content
			plistFor("x", "\t<key>R</key><true> </true>\n"),
		];
		for (const broken of bad) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		writeFileSync(target, plistFor("x", "\t<key>R</key><true></true><key>S</key><false></false>\n"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall refuse a declaration naming an encoding other than UTF-8", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-enc-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const body = plistFor("x").replace(`<?xml version="1.0"?>`,  "");
		const broken = `<?xml version="1.0" encoding="X-FLEET-TEST"?>` + body;
		writeFileSync(target, broken);
		let calls = 0;
		await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(broken);
		// A RECOGNIZED non-UTF-8 encoding is refused the same way: the policy is UTF-8-only, not
		// reject-only-invented-names. The UTF-8 controls below keep a reject-every-declaration
		// parser distinguishable.
		writeFileSync(target, `<?xml version="1.0" encoding="ISO-8859-1"?>` + body);
		await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
		expect(calls).toBe(0);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
		for (const ok of [`<?xml version="1.0" encoding="UTF-8"?>`, `<?xml version="1.0" encoding='utf-8'?>`]) {
			writeFileSync(target, ok + body);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

// Inode numbers are not stable identities on Windows filesystems, so the identity check is POSIX-gated.
test.skipIf(process.platform === "win32")("uninstall leaves a byte-identical plist that replaced the checked file by rename", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-inode-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const fixed = new Date("2026-01-01T00:00:00Z");
		writeFileSync(target, plistFor("x")); utimesSync(target, fixed, fixed);
		const inoBefore = statSync(target).ino;
		const swap = async () => {
			const next = join(dir, "next.tmp");
			writeFileSync(next, plistFor("x")); utimesSync(next, fixed, fixed); // same bytes, size and mtime
			renameSync(next, target); // only the inode differs
			return 113;
		};
		expect(await uninstallService("x", 501, swap, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(existsSync(target)).toBe(true); // the replacement stays
		expect(statSync(target).ino).not.toBe(inoBefore);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a literal ]]> in scalar text, and a trailing space in an integer", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-text-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const bad = [
			plistFor("x", "\t<key>N</key><string>a]]>b</string>\n"), // literal ]]> is forbidden in text
			plistFor("x", "\t<key>N</key><integer>1 </integer>\n"), // Apple rejects whitespace after the digits
		];
		for (const broken of bad) {
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		// The escaped spelling and native leading whitespace stay accepted.
		writeFileSync(target, plistFor("x", "\t<key>N</key><string>a]]&gt;b</string><key>I</key><integer> 7</integer>\n"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("db directory spellings, uppercase hex prefix, referenced dates, uninstall install-only flags and a directory --bun are refused", async () => {
	expect(() => renderPlist({ ...options, db: "/srv/fleet.sqlite/" })).toThrow("db_must_not_name_a_directory");
	expect(() => renderPlist({ ...options, db: "/srv/fleet.sqlite/." })).toThrow("db_must_not_name_a_directory");
	expect(renderPlist({ ...options, db: "/srv/fleet.sqlite" })).toContain("/srv/fleet.sqlite");
	const home = mkdtempSync(tmpdir() + "/launchd-misc-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		for (const broken of [
			plistFor("&#X78;"), // XML allows only the lowercase hexadecimal prefix
			plistFor("x", "\t<key>D</key><date>&#50;026-01-01T00:00:00Z</date>\n"),
		]) {
			writeFileSync(target, broken);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		writeFileSync(target, plistFor("&#x78;", "\t<key>D</key><date>2026-01-01T00:00:00Z</date><key>H</key><string>&#x4A;</string>\n"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		// A directory is not an executable file; a plain non-executable file is not either (POSIX, non-root).
		expect(isExecutableFile(home)).toBe(false);
		expect(isExecutableFile(join(home, "missing"))).toBe(false);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const f = join(home, "bun");
			writeFileSync(f, "#!/bin/sh\n"); chmodSync(f, 0o644);
			expect(isExecutableFile(f)).toBe(false);
			chmodSync(f, 0o755);
			expect(isExecutableFile(f)).toBe(true);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
	for (const flag of ["--bun", "--repo", "--db", "--log-dir"]) {
		await expect(main(["uninstall", flag, "/srv/other"])).rejects.toThrow(`uninstall_does_not_accept:${flag}`);
	}
	expect(await main(["uninstall", "--label", "x"])).toBe(0); // dry run with only --label stays valid
});

test("install and uninstall reject CDATA outside a scalar and an undefined entity in an attribute", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-cdata-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		const bad = [
			good.replace("</plist>",  "</plist><![CDATA[garbage]]>"), // after the root
			good.replace("<dict>",  "<dict><![CDATA[garbage]]>"), // between tags
			good.replace('<plist version="1.0">',  '<plist version="&unknown;">'), // undefined entity
			good.replace('<plist version="1.0">',  '<plist version="&#xD800;">'), // not an XML Char
			good.replace('<plist version="1.0">',  "<plist version='1.0&'>"), // bare ampersand
		];
		for (const broken of bad) {
			expect(broken).not.toBe(good);
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		// Legal attribute references and CDATA inside a scalar stay accepted.
		writeFileSync(target, good.replace('<plist version="1.0">',  '<plist version="1&#x2E;0&amp;">').replace("</dict>",  "<key>C</key><string><![CDATA[a<b]]></string></dict>"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject an invalid comment and a non-XML space outside tokens", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-ws-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		const nbsp = String.fromCharCode(0xa0);
		const bad = [
			good.replace("<dict>",  "<dict><!--a--b-->"), // "--" inside a comment
			good.replace("<dict>",  "<dict><!--a--->"), // comment ending in "-"
			good.replace("</plist>",  "</plist><!--a--b-->"),
			good.replace("</plist>\n", () => `</plist>${nbsp}`), // U+00A0 is not XML whitespace
			good.replace("<dict>", () => `<dict>${nbsp}`),
			good.replace('<plist version="1.0">', () => `<plist${nbsp}version="1.0">`),
			good.replace("</dict>", () => `<key>I</key><integer>${nbsp}1</integer></dict>`),
		];
		for (const broken of bad) {
			expect(broken).not.toBe(good);
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		// A five-digit year is a valid plist date (Apple reads the full digit run).
		writeFileSync(target, plistFor("x", "\t<key>D</key><date>10000-01-01T00:00:00Z</date><key>E</key><date>-0001-01-01T00:00:00Z</date>\n"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
		writeFileSync(target, good);
		// A valid comment with single hyphens and XML whitespace stays accepted.
		writeFileSync(target, good.replace("<dict>",  "<dict><!-- a-b -->\r\n\t").replace("</plist>\n",  "</plist>\r\n \t"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a processing instruction without a separator and a CDATA date", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-pi-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		const bad = [
			good.replace("<dict>",  "<dict><?probe=value?>"),
			good.replace("</plist>",  "</plist><?probe=value?>"),
			good.replace("<plist",  '<!DOCTYPE plist [<?probe=value?>]><plist'),
			good.replace("</dict>",  "<key>D</key><date><![CDATA[2026-01-01T00:00:00Z]]></date></dict>"),
			good.replace("</dict>",  "<key>D</key><data><![CDATA[QUJD]]></data></dict>"),
		];
		for (const broken of bad) {
			expect(broken).not.toBe(good);
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		// Well-formed processing instructions and a literal date stay accepted; CDATA stays valid in strings.
		writeFileSync(target, good.replace("<dict>",  '<dict><?probe?><?xml-stylesheet href="a"?>').replace("</dict>",  "<key>D</key><date>2026-01-01T00:00:00Z</date><key>B</key><data>QUJD</data><key>R</key><real><![CDATA[1.5]]></real><key>R2</key><real>&#49;.5</real><key>R3</key><real> 2.5</real><key>R4</key><real>nan</real><key>R5</key><real>-inf</real><key>S</key><string><![CDATA[a]]></string></dict>"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a malformed DOCTYPE and a malformed processing instruction", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-dt-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		const withDoctype = (d: string) => good.replace("<plist", () => `${d}<plist`);
		const bad = [
			withDoctype("<!DOCTYPE >"), // nameless
			withDoctype("<!DOCTYPE plist junk>"), // text that is not an external ID
			withDoctype("<!DOCTYPE plist SYSTEM>"), // missing literal
			withDoctype("<!DOCTYPE plist PUBLIC \"a\">"), // PUBLIC needs both literals
			withDoctype("<!DOCTYPE plist [] junk>"), // junk after the subset
			withDoctype("<!DOCTYPE plist ]>"), // unbalanced bracket
			good.replace("<dict>",  "<dict><?pi!?>"), // no separator after the target
			good.replace("</plist>",  "</plist><?pi!?>"),
		];
		for (const broken of bad) {
			expect(broken).not.toBe(good);
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		const valid = [
			withDoctype('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'),
			withDoctype("<!DOCTYPE plist>"),
			withDoctype("<!DOCTYPE plist SYSTEM 'a.dtd' [<!-- c -->]>"),
			good.replace("<dict>",  "<dict><?pi !?>"),
		];
		for (const ok of valid) {
			writeFileSync(target, ok);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
			expect(existsSync(target)).toBe(false);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a surrogate in a path, a padded date, and an unwritable LaunchAgents directory are refused", async () => {
	const lone = String.fromCharCode(0xd800);
	expect(() => renderPlist({ ...options, db: `/srv/${lone}/fleet.sqlite` })).toThrow("db_must_be_absolute_path");
	expect(() => renderPlist({ ...options, repo: `/srv/a${lone}` })).toThrow("repo_must_be_absolute_path");
	expect(renderPlist({ ...options, repo: "/srv/\u{1F600}" })).toContain("\u{1F600}"); // a valid pair stays accepted
	const home = mkdtempSync(tmpdir() + "/launchd-pre-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const padded = plistFor("x", "\t<key>D</key><date> 2026-01-01T00:00:00Z</date>\n");
		writeFileSync(target, padded);
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(padded);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			writeFileSync(target, plistFor("x"));
			chmodSync(dir, 0o500); // searchable, not writable
			try {
				const calls: string[] = [];
				expect(await uninstallService("x", 501, async (...a: string[]) => { calls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
				expect(calls).toEqual(["print"]); // the service is queried but never stopped when the plist cannot be removed
				expect(existsSync(target)).toBe(true);
			} finally { chmodSync(dir, 0o700); }
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a malformed DOCTYPE internal subset and an empty-CDATA boolean are refused; valid subsets stay accepted", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-sub-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		const withDoctype = (d: string) => good.replace("<plist", () => `${d}<plist`);
		const bad = [
			withDoctype("<!DOCTYPE plist [garbage]>"),
			withDoctype("<!DOCTYPE plist [%missing;]>"), // an undeclared parameter-entity reference is not well-formed
			withDoctype("<!DOCTYPE plist [<!-- c --> %pe; ]>"),
			withDoctype("<!DOCTYPE plist [<!BOGUS a>]>"),
			withDoctype("<!DOCTYPE plist [<!ELEMENT a>]>"), // declarations are refused, not trusted
			withDoctype("<!DOCTYPE plist [<!ENTITY a 'unterminated>]>"),
			good.replace("<dict>",  '<dict note="a>b">'), // Apple ends the tag at the first ">"
			good.replace("</dict>",  "<key>B</key><true><![CDATA[]]></true></dict>"),
			good.replace("</dict>",  "<key>R</key><real>1.5 </real></dict>"), // trailing whitespace after a real
			good.replace("</dict>",  "<key>R</key><real> nan</real></dict>"), // leading whitespace before a non-finite spelling
			good.replace("</dict>",  "<key>R</key><real> -inf</real></dict>"),
			good.replace("</dict>",  "<key>I</key><integer>  x</integer></dict>"), // whitespace then a nondigit is not an integer
		];
		for (const broken of bad) {
			expect(broken).not.toBe(good);
			writeFileSync(target, broken);
			let calls = 0;
			await expect(installService(target, good, async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		const valid = [
			withDoctype("<!DOCTYPE plist [<!-- c --><?pi data?> ]>"),
			good.replace("<dict>",  '<dict note="a b">'),
			good.replace("</dict>", () => `<key>I</key><integer>${String.fromCharCode(0x3000, 0x2003)}-${String.fromCharCode(0x2000)}1</integer></dict>`), // Apple whitespace before and after the sign
			good.replace("</dict>", () => `<key>I</key><integer>${String.fromCharCode(0x3000, 0x2003, 0x7f)}42</integer></dict>`), // unsigned: one Apple-whitespace run, no sign
			good.replace("</dict>",  "<key>B</key><true></true><key>C</key><false/></dict>"),
		];
		for (const ok of valid) {
			writeFileSync(target, ok);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
			expect(existsSync(target)).toBe(false);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install refuses when inspecting the target fails with EACCES, without publishing", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-insp-");
	try {
		const target = join(home, "Library/LaunchAgents/x.plist");
		mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
		writeFileSync(target, plistFor("x"));
		const deny = (() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }) as unknown as typeof lstatSync;
		let calls = 0;
		await expect(installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), async () => { calls++; return 0; }, 501, deny)).rejects.toMatchObject({ code: "EACCES" });
		expect(calls).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // the directory stays writable, yet nothing was published
		expect(readdirSync(join(home, "Library/LaunchAgents"))).toEqual(["x.plist"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a DOCTYPE identifier holding '>' or '[' is refused, and uninstall never removes a plist that appeared after the checks", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-late-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		for (const d of ['<!DOCTYPE plist SYSTEM "a>b.dtd">', '<!DOCTYPE plist SYSTEM "a[b.dtd">', "<!DOCTYPE plist SYSTEM 'a>b.dtd'>"]) {
			writeFileSync(target, good.replace("<plist", () => `${d}<plist`));
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(existsSync(target)).toBe(true);
		}
		rmSync(target);
		// Absent at both checks, then a writer publishes a plist: it is neither checked nor removed.
		let removed = 0;
		expect(await uninstallService("x", 501, async () => { writeFileSync(target, good); return 113; }, () => { removed++; }, home)).toBe(1);
		expect(removed).toBe(0);
		rmSync(target);
		// Absent throughout: success without calling remove.
		expect(await uninstallService("x", 501, async () => 113, () => { removed++; }, home)).toBe(0);
		expect(removed).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an empty <key/> is accepted in key position only, and install keeps the mode of the file it read", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-key-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const good = plistFor("x");
		writeFileSync(target, good.replace("</dict>",  "<key/><string>note</string></dict>"));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		for (const broken of [
			good.replace("</dict>",  "<key/></dict>"), // a key with no value
			good.replace("</dict>",  "<key>A</key><key/></dict>"), // <key/> where a value belongs
			good.replace("</dict>",  "<key>A</key><array><key/></array></dict>"), // not in a dict
		]) {
			writeFileSync(target, broken);
			expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(readFileSync(target, "utf8")).toBe(broken);
		}
		rmSync(target);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			// The inspected stat claims 0644 (a stale view); the file actually read is 0600. The mode must follow the read.
			writeFileSync(target, good); chmodSync(target, 0o600);
			const stale = ((p: string) => { const st = lstatSync(p); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: (st.mode & ~0o777) | 0o644 }); }) as unknown as typeof lstatSync;
			expect(await installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), async () => 0, 501, stale)).toBe(0);
			expect(statSync(target).mode & 0o777).toBe(0o600);
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a finite real may start with Apple whitespace, but nan keeps no leading whitespace", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-real-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const ideographic = String.fromCharCode(0x3000);
		writeFileSync(target, plistFor("x", `\t<key>R</key><real>${ideographic}2.5</real>\n`));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		writeFileSync(target, plistFor("x", `\t<key>R</key><real>${String.fromCharCode(0xa0)}2.5</real>\n`)); // the real reader also skips U+00A0
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		writeFileSync(target, plistFor("x", `\t<key>I</key><integer>${String.fromCharCode(0xa0)}2</integer>\n`)); // the integer reader does not
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
		writeFileSync(target, plistFor("x", `\t<key>R</key><real>${ideographic}nan</real>\n`));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(1);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall reports why it refused", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-why-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		writeFileSync(target, plistFor("y"));
		const reasons: string[] = [];
		const calls: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { calls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r))).toBe(1);
		expect(reasons).toHaveLength(1);
		expect(reasons[0]).toContain("Label x");
		expect(calls).toEqual([]); // no launchctl call on this path
		expect(readFileSync(target, "utf8")).toBe(plistFor("y"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the default log directory is per label", async () => {
	expect(defaultLogDir("a.one", "/srv/h")).toBe("/srv/h/Library/Logs/gjc-fleet/a.one");
	expect(defaultLogDir("a.two", "/srv/h")).not.toBe(defaultLogDir("a.one", "/srv/h"));
	if (process.platform === "win32") return;
	const home = mkdtempSync(tmpdir() + "/launchd-logs-");
	try {
		const render = async (...extra: string[]) => {
			const proc = Bun.spawn([process.execPath, "scripts/launchd-daemon.ts", "render", "--bun", "/b", "--repo", "/r", "--db", "/d", ...extra], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" });
			expect(await proc.exited).toBe(0);
			return new Response(proc.stdout).text();
		};
		const one = await render("--label", "a.one");
		const two = await render("--label", "a.two");
		expect(one).toContain(`${xmlEsc(home)}/Library/Logs/gjc-fleet/a.one/daemon.out.log`);
		expect(two).toContain(`${xmlEsc(home)}/Library/Logs/gjc-fleet/a.two/daemon.err.log`);
		expect(one).not.toContain("a.two");
		expect(await render("--label", "a.one", "--log-dir", "/srv/logs")).toContain("/srv/logs/daemon.out.log"); // explicit override unchanged
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("default log directory names never collide on a case-insensitive volume", () => {
	const labels = ["app.A", "app.a", "app_a", "app.a_", "App.a", "a_A", "a__a", "a_a", "aA", "a.A", "a-A"];
	const names = labels.map(logDirName);
	expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(labels.length);
	expect(names.every((n) => n === n.toLowerCase())).toBe(true);
	expect(defaultLogDir("app.A", "/srv/h")).not.toBe(defaultLogDir("app.a", "/srv/h"));
});

test("a directory at src/cli.ts is not an executable CLI", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cli-");
	try {
		mkdirSync(`${d}/src/cli.ts`, { recursive: true });
		expect(existsSync(`${d}/src/cli.ts`)).toBe(true);
		expect(isRegularFile(`${d}/src/cli.ts`)).toBe(false);
		writeFileSync(`${d}/src/real.ts`, "x");
		expect(isRegularFile(`${d}/src/real.ts`)).toBe(true);
		expect(isRegularFile(`${d}/src/missing.ts`)).toBe(false);
		expect(isReadableRegularFile(`${d}/src/real.ts`)).toBe(true);
		expect(isReadableRegularFile(`${d}/src/cli.ts`)).toBe(false);
		expect(isReadableRegularFile(`${d}/src/missing.ts`)).toBe(false);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(`${d}/src/real.ts`, 0o000);
			try { expect(isReadableRegularFile(`${d}/src/real.ts`)).toBe(false); } finally { chmodSync(`${d}/src/real.ts`, 0o644); }
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("default log directory names stay within the 255-byte name limit and distinct", () => {
	const upper = "A".repeat(128);
	const nearly = "A".repeat(127) + "B";
	const labels = [upper, nearly, "A".repeat(100), "A".repeat(100) + "a", "a".repeat(128), "_".repeat(128), "Z".repeat(128), "a".repeat(100)];
	const names = labels.map(logDirName);
	for (const n of names) { expect(Buffer.byteLength(n)).toBeLessThanOrEqual(255); expect(n).toBe(n.toLowerCase()); }
	expect(new Set(names).size).toBe(labels.length);
	expect(logDirName("app.A")).toBe("app._a"); // short labels keep the readable form
});

test("rollback keeps a mode changed after publish, and a first install never replaces a plist that appeared", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-mode-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		const target = join(dir, "x.plist");
		mkdirSync(dir, { recursive: true });
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old); chmodSync(target, 0o644);
		if (process.platform !== "win32") {
			// Another process tightens the published plist during bootstrap; the failed install restores the old bytes but not the old mode.
			const run = async () => { chmodSync(target, 0o600); return 5; };
			expect(await installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), run, 501)).toBe(5);
			expect(readFileSync(target, "utf8")).toBe(old);
			expect(statSync(target).mode & 0o777).toBe(0o600);
		}
		// First install: inspect reports the target absent after another writer published a different plist.
		rmSync(target);
		const foreign = plistFor("x", "\t<key>N</key><integer>9</integer>\n");
		const racing = ((p: string) => { writeFileSync(p, foreign); throw Object.assign(new Error("absent"), { code: "ENOENT" }); }) as unknown as typeof lstatSync;
		let calls = 0;
		await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501, racing)).rejects.toThrow("target_appeared_during_install");
		expect(calls).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(foreign);
		expect(readdirSync(dir)).toEqual(["x.plist"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("install probes appends on logs it creates: an inherited ACL can deny them", () => {
	if (process.platform !== "darwin") return; // only macOS ACLs split the create and append rights this way
	const d = mkdtempSync(tmpdir() + "/launchd-logacl-");
	let user = "";
	try {
		// On macOS the fixture must work: a setup failure fails the test instead of passing it without a check.
		user = spawnSync("id", ["-un"]).stdout.toString().trim();
		expect(user).not.toBe("");
		const acl = spawnSync("chmod", ["+a", `${user} deny append,file_inherit`, d]);
		expect(acl.stderr.toString()).toBe("");
		expect(acl.status).toBe(0);
		closeSync(openSync(`${d}/probe`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)); // creating still works
		expect(() => closeSync(openSync(`${d}/probe`, constants.O_WRONLY | constants.O_APPEND))).toThrow(); // the inherited deny blocks appends
		rmSync(`${d}/probe`);
		expect(() => checkLogFiles(d)).toThrow("log_path_not_writable:daemon.out.log"); // old code skipped the probe on files it created
		expect(existsSync(`${d}/daemon.out.log`)).toBe(false); // the log this call created is removed, so a later install is not stuck behind the inherited deny
	} finally {
		if (user !== "") spawnSync("chmod", ["-a", `${user} deny append,file_inherit`, d]);
		rmSync(d, { recursive: true, force: true });
	}
});

test("install refuses a log that resolves to the entrypoint the agent runs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logentry-");
	try {
		const entry = `${d}/cli.ts`; writeFileSync(entry, "// entrypoint\n");
		writeFileSync(`${d}/daemon.err.log`, "");
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(entry, `${d}/daemon.out.log`);
			expect(() => checkLogFiles(d, [entry])).toThrow("log_path_is_entrypoint:daemon.out.log"); // launchd would append the daemon's output over its own source
			rmSync(`${d}/daemon.out.log`);
		}
		writeFileSync(`${d}/daemon.out.log`, "");
		checkLogFiles(d, [entry]); // a separate regular log stays accepted
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("install refuses logs that reach the result store, by path or by hard link", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logres-");
	try {
		mkdirSync(`${d}/fleet.db.results`);
		writeFileSync(`${d}/fleet.db.results/blob`, "x");
		const logDir = `${d}/logs`; mkdirSync(logDir);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, logDir)).not.toThrow(); // separate logs stay valid
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/fleet.db.results`)).toThrow("results_overlaps_log:daemon.out.log"); // a log inside the result tree
		linkSync(`${d}/fleet.db.results/blob`, `${logDir}/daemon.out.log`); writeFileSync(`${logDir}/daemon.err.log`, "");
		expect(() => checkLogFiles(logDir, [], `${d}/fleet.db.results`)).toThrow("log_path_is_result_blob:daemon.out.log"); // a hard link shares the blob's inode
		rmSync(`${logDir}/daemon.out.log`); writeFileSync(`${logDir}/daemon.out.log`, "");
		checkLogFiles(logDir, [], `${d}/fleet.db.results`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("checkLogFiles refuses a log symlinked to the database", () => {
	if (process.platform === "win32") return; // symlink creation needs privileges on Windows
	const d = mkdtempSync(tmpdir() + "/launchd-dbsymlink-");
	try {
		writeFileSync(`${d}/fleet.db`, "x");
		const logDir = `${d}/logs`; mkdirSync(logDir);
		symlinkSync(`${d}/fleet.db`, `${logDir}/daemon.out.log`);
		writeFileSync(`${logDir}/daemon.err.log`, "");
		expect(() => checkLogFiles(logDir, [], undefined, [], `${d}/fleet.db`)).toThrow("log_path_is_database:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("checkLogFiles refuses a log hard-linked to the database", () => {
	if (process.platform === "win32") return; // hard link creation needs privileges on Windows
	const d = mkdtempSync(tmpdir() + "/launchd-dbhardlink-");
	try {
		writeFileSync(`${d}/fleet.db`, "x");
		const logDir = `${d}/logs`; mkdirSync(logDir);
		linkSync(`${d}/fleet.db`, `${logDir}/daemon.out.log`);
		writeFileSync(`${logDir}/daemon.err.log`, "");
		expect(() => checkLogFiles(logDir, [], undefined, [], `${d}/fleet.db`)).toThrow("log_path_is_database:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});
test("checkLogFiles refuses a log when a database file cannot be inspected", () => {
	if (process.platform === "win32") return; // symlink creation needs privileges on Windows
	const d = mkdtempSync(tmpdir() + "/launchd-dbeacces-");
	try {
		writeFileSync(`${d}/fleet.db`, "x");
		const logDir = `${d}/logs`; mkdirSync(logDir);
		writeFileSync(`${logDir}/daemon.out.log`, "");
		writeFileSync(`${logDir}/daemon.err.log`, "");
		// Create a symlink loop for the WAL file: statSync fails with ELOOP
		symlinkSync(`${d}/fleet.db-wal`, `${d}/fleet.db-wal`);
		expect(() => checkLogFiles(logDir, [], undefined, [], `${d}/fleet.db`)).toThrow("db_not_inspectable");
	} finally { rmSync(d, { recursive: true, force: true }); }
});


test("install refuses a log directory that would create directories inside the result store", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logplan-");
	try {
		mkdirSync(`${d}/fleet.db.results`);
		// POSIX mkdir resolves ".." per component, so it creates the empty digest directory on the way; the Win32 layer folds ".." lexically first and never creates it.
		if (process.platform !== "win32") expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/fleet.db.results/abc/../../logs`)).toThrow("log_dir_overlaps_results");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs/sub`)).not.toThrow(); // ordinary sibling log directories stay valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a pre-existing log that fails the append probe is never removed", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // needs mode bits that bind
	const d = mkdtempSync(tmpdir() + "/launchd-logclean-");
	try {
		writeFileSync(`${d}/daemon.err.log`, ""); chmodSync(`${d}/daemon.err.log`, 0o444); // pre-existing and unwritable
		expect(() => checkLogFiles(d)).toThrow("log_path_not_writable:daemon.err.log");
		expect(existsSync(`${d}/daemon.err.log`)).toBe(true); // never removed
		expect(existsSync(`${d}/daemon.out.log`)).toBe(true); // out was created and passed its probe
	} finally { try { chmodSync(`${d}/daemon.err.log`, 0o600); } catch { /* gone */ } rmSync(d, { recursive: true, force: true }); }
});

test("install refuses logs inside the source tree and a result path that is not a directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-srctree-");
	try {
		mkdirSync(`${d}/src/logs`, { recursive: true }); mkdirSync(`${d}/logs`);
		expect(() => checkLogFiles(`${d}/src/logs`, [], undefined, [`${d}/src`])).toThrow("log_dir_in_source_tree"); // next to the files Bun loads
		checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`]); // logs elsewhere in the checkout stay valid
		writeFileSync(`${d}/src/daemon.ts`, "// source\n"); rmSync(`${d}/logs/daemon.out.log`); writeFileSync(`${d}/logs/daemon.err.log`, "");
		linkSync(`${d}/src/daemon.ts`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`])).toThrow("log_path_is_entrypoint:daemon.out.log"); // a hard link to any file Bun loads
		rmSync(`${d}/logs/daemon.out.log`);
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(`${d}/src/daemon.ts`, `${d}/logs/daemon.out.log`);
			expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`])).toThrow("log_path_is_entrypoint:daemon.out.log"); // and a symlink to it
			rmSync(`${d}/logs/daemon.out.log`);
		}
		rmSync(`${d}/logs/daemon.err.log`);
		writeFileSync(`${d}/fleet.db.results`, "");
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).toThrow("db_results_not_directory"); // ResultStore refuses a non-directory
		rmSync(`${d}/fleet.db.results`); mkdirSync(`${d}/fleet.db.results`);
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow(); // a plain directory stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a source file reached through a symlink is protected from log overlap", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-srclink-");
	try {
		// A module outside src that a source file symlinks to.
		mkdirSync(`${d}/lib`); writeFileSync(`${d}/lib/worker.js`, "// module\n");
		mkdirSync(`${d}/src`); symlinkSync(`${d}/lib/worker.js`, `${d}/src/worker.ts`);
		mkdirSync(`${d}/logs`); writeFileSync(`${d}/logs/daemon.err.log`, "");
		// A log pointing to the same underlying module: sharesInode must follow the source symlink.
		linkSync(`${d}/lib/worker.js`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`])).toThrow("log_path_is_entrypoint:daemon.out.log");
		rmSync(`${d}/logs/daemon.out.log`);
		// A symlink to the module is also detected.
		symlinkSync(`${d}/lib/worker.js`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`])).toThrow("log_path_is_entrypoint:daemon.out.log");
		rmSync(`${d}/logs/daemon.out.log`);
		// A separate log stays valid.
		writeFileSync(`${d}/logs/daemon.out.log`, "");
		checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a source file below a symlinked directory is protected from log overlap", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-srcdirlink-");
	try {
		// A separate checkout that src/store symlinks to.
		mkdirSync(`${d}/checkout/store`, { recursive: true });
		writeFileSync(`${d}/checkout/store/core.ts`, "// store module\n");
		mkdirSync(`${d}/src`);
		symlinkSync(`${d}/checkout/store`, `${d}/src/store`); // src/store -> checkout/store
		mkdirSync(`${d}/logs`); writeFileSync(`${d}/logs/daemon.err.log`, "");
		// A log pointing to a file beneath the symlinked directory.
		linkSync(`${d}/checkout/store/core.ts`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`])).toThrow("log_path_is_entrypoint:daemon.out.log");
		rmSync(`${d}/logs/daemon.out.log`);
		// A separate log stays valid.
		writeFileSync(`${d}/logs/daemon.out.log`, "");
		checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a directory reached via a shallow symlink is re-traversed after a depth-limited visit", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-depthvisit-");
	try {
		// Deep path: d/a/b/c/d/e/f/g/X (X is 8 levels below d/a, so Y is at depth 9 from d/a)
		const deep = join(d, "a", "b", "c", "d", "e", "f", "g", "X");
		mkdirSync(join(deep, "Y"), { recursive: true });
		writeFileSync(join(deep, "Y", "module.ts"), "// deep module\n");
		mkdirSync(`${d}/src`);
		// Two symlinks in one source tree. Inject a readdirSync that returns deep before shallow,
		// so the deep path is traversed first: X is reached at depth 8, Y would be at depth 9 (beyond
		// the limit), and X is added to visited at depth 8. The shallow link then reaches X at depth 1;
		// without the fix, X is skipped (already in visited) and Y/module.ts is never compared.
		symlinkSync(join(d, "a"), `${d}/src/deep`); // src/deep -> d/a, so X is at depth 8 from src
		symlinkSync(deep, `${d}/src/shallow`); // src/shallow -> X directly
		mkdirSync(`${d}/logs`); writeFileSync(`${d}/logs/daemon.err.log`, "");
		linkSync(join(deep, "Y", "module.ts"), `${d}/logs/daemon.out.log`);
		// Inject a readdirSync that returns deep before shallow for the src directory
		const testHooks = {
			readdirSync: (path: string) => {
				if (path === `${d}/src`) return ["deep", "shallow"];
				return readdirSync(path);
			},
		} as { readdirSync: typeof readdirSync };
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`], undefined, testHooks)).toThrow("log_path_is_entrypoint:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the SQLite rollback journal path is protected from log overlap", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-journal-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		// A log directory that would create <db>-journal as a directory through a ".." spelling.
		// On Windows the Win32 layer folds ".." lexically, so the journal path is never created as a directory.
		if (process.platform !== "win32") {
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/fleet.db-journal/../logs`)).toThrow("db_overlaps_log_dir");
		}
		// A log file at the journal path itself.
		writeFileSync(`${d}/fleet.db-journal`, "");
		mkdirSync(`${d}/logs`);
		linkSync(`${d}/fleet.db-journal`, `${d}/logs/daemon.out.log`);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`)).toThrow("db_overlaps_log:daemon.out.log");
		rmSync(`${d}/logs/daemon.out.log`);
		// A separate log stays valid.
		writeFileSync(`${d}/logs/daemon.out.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("install refuses a database below a dangling symlink", () => {
	if (process.platform === "win32") return; // symlink creation needs privileges on Windows
	const d = mkdtempSync(tmpdir() + "/launchd-dbdangle-");
	try {
		symlinkSync(`${d}/missing`, `${d}/current`);
		expect(() => assertDbFilesUsable(`${d}/current/fleet.db`)).toThrow("db_dir_not_creatable");
		mkdirSync(`${d}/real`); symlinkSync(`${d}/real`, `${d}/live`);
		expect(() => assertDbFilesUsable(`${d}/live/fleet.db`)).not.toThrow(); // a symlink to an existing directory stays valid
		expect(() => assertDbFilesUsable(`${d}/plain/missing/fleet.db`)).not.toThrow(); // ordinary missing directories stay valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("install refuses a log path that is not a regular file before publishing", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logs-");
	try {
		checkLogFiles(d); // nothing there yet: the check creates the files, as launchd would
		expect(statSync(`${d}/daemon.out.log`).isFile()).toBe(true);
		expect(statSync(`${d}/daemon.err.log`).isFile()).toBe(true);
		if (process.platform !== "win32") { // Windows synthesizes mode bits from the read-only attribute
			expect(statSync(`${d}/daemon.out.log`).mode & 0o777).toBe(0o600);
			expect(statSync(`${d}/daemon.err.log`).mode & 0o777).toBe(0o600);
		}
		writeFileSync(`${d}/daemon.out.log`, "");
		checkLogFiles(d);
		rmSync(`${d}/daemon.err.log`); mkdirSync(`${d}/daemon.err.log`);
		expect(() => checkLogFiles(d)).toThrow("log_path_not_regular_file:daemon.err.log");
		rmSync(`${d}/daemon.err.log`, { recursive: true }); rmSync(`${d}/daemon.out.log`);
		mkdirSync(`${d}/daemon.out.log`);
		expect(() => checkLogFiles(d)).toThrow("log_path_not_regular_file:daemon.out.log");
		rmSync(`${d}/daemon.out.log`, { recursive: true, force: true });
		// Windows ignores mode bits and root bypasses them, so the read-only case runs on POSIX non-root only.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			writeFileSync(`${d}/daemon.err.log`, ""); chmodSync(`${d}/daemon.err.log`, 0o444);
			expect(() => checkLogFiles(d)).toThrow("log_path_not_writable:daemon.err.log");
			chmodSync(`${d}/daemon.err.log`, 0o644);
			writeFileSync(`${d}/daemon.out.log`, ""); chmodSync(`${d}/daemon.out.log`, 0o444);
			expect(() => checkLogFiles(d)).toThrow("log_path_not_writable:daemon.out.log");
			chmodSync(`${d}/daemon.out.log`, 0o644);
			checkLogFiles(d);
			// A directory that allows no new entries fails for missing logs but still accepts existing writable ones.
			rmSync(`${d}/daemon.out.log`); rmSync(`${d}/daemon.err.log`);
			chmodSync(d, 0o500);
			try { expect(() => checkLogFiles(d)).toThrow("log_path_not_creatable:daemon.out.log"); } finally { chmodSync(d, 0o700); }
			writeFileSync(`${d}/daemon.out.log`, ""); writeFileSync(`${d}/daemon.err.log`, "");
			chmodSync(d, 0o500);
			try { checkLogFiles(d); } finally { chmodSync(d, 0o700); }
			// Created under a restrictive umask, a new log stays owner-writable and reopenable for append.
			rmSync(`${d}/daemon.out.log`); rmSync(`${d}/daemon.err.log`);
			const ou = process.umask(0o277);
			try { checkLogFiles(d); } finally { process.umask(ou); }
			expect(statSync(`${d}/daemon.out.log`).mode & 0o777).toBe(0o600);
			expect(statSync(`${d}/daemon.err.log`).mode & 0o777).toBe(0o600);
			writeFileSync(`${d}/daemon.out.log`, "x", { flag: "a" });
			writeFileSync(`${d}/daemon.err.log`, "x", { flag: "a" });
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- #82 maintainer decisions: ACL, same-label ownership, install atomicity, legacy label ----
const mkHome = (prefix: string) => {
	const home = mkdtempSync(tmpdir() + `/${prefix}`);
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		return { home, dir, target: join(dir, "x.plist") };
	} catch (error) { rmSync(home, { recursive: true, force: true }); throw error; } // a failed setup must not leave the temporary home behind; the caller cleans up a ready one
};
const printer = (code: number, path?: string, args?: string[] | null) => async () => ({ code, path, args });

test("uninstall proves delete permission by removing first, never by a W_OK preflight, and restores the plist when bootout fails", async () => {
	const { home, dir, target } = mkHome("launchd-del-");
	try {
		const good = plistFor("x");
		writeFileSync(target, good); chmodSync(target, 0o600);
		// The plist is removed before the service is stopped (no W_OK preflight stands in for delete permission).
		const events: string[] = [];
		const run = async (...a: string[]) => { events.push(a[0]!); return 0; };
		expect(await uninstallService("x", 501, run, (p) => { events.push("remove"); rmSync(p, { force: true }); }, home)).toBe(0);
		expect(events).toEqual(["print", "remove", "bootout"]); // removed before the service is stopped
		// A failed removal never stops the service.
		writeFileSync(target, good);
		const e2: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { e2.push(a[0]!); return 0; }, () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, home, (r) => e2.push("refused")) ).toBe(1);
		expect(e2).toEqual(["print", "refused"]);
		expect(readFileSync(target, "utf8")).toBe(good);
		// A failed bootout puts the plist back: same bytes, same mode.
		chmodSync(target, 0o600);
		const e3: string[] = [];
		const run3 = async (...a: string[]) => (a[0] === "bootout" ? 7 : 0);
		expect(await uninstallService("x", 501, run3, (p) => rmSync(p, { force: true }), home, (r) => e3.push(r))).toBe(7);
		expect(readFileSync(target, "utf8")).toBe(good);
		if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o600);
		expect(e3).toEqual([]); // a clean restore emits no recovery warning
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall stops a job whose loaded plist path differs only in directory case", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-unscase-");
	try {
		// Probe the volume: only where the two spellings name one entry can launchd report the other.
		writeFileSync(`${dir}/probe-A.plist`, "");
		let folds = false;
		try { folds = statSync(`${dir}/probe-A.plist`).ino === statSync(`${dir}/probe-a.plist`).ino; } catch { folds = false; }
		rmSync(`${dir}/probe-A.plist`, { force: true });
		if (!folds) return; // case-sensitive volume: the other spelling names another file
		writeFileSync(target, plistFor("x"));
		const otherSpelling = target.replace("/Library/LaunchAgents/",  "/LIBRARY/LaunchAgents/");
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a.join(" ")); return 0; };
		// The registration reports the same file through the upper-case directory spelling: it is still this plist's job.
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, () => {}, printer(0, otherSpelling))).toBe(0);
		expect(calls).toEqual(["bootout gui/501/x"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall stops a job whose loaded plist path differs only in the file's case spelling", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-unscasebase-");
	try {
		// Probe the volume: only where X.plist and x.plist name one entry can launchd report the other spelling.
		writeFileSync(`${dir}/probe-A.plist`, "");
		let folds = false;
		try { folds = statSync(`${dir}/probe-A.plist`).ino === statSync(`${dir}/probe-a.plist`).ino; } catch { folds = false; }
		rmSync(`${dir}/probe-A.plist`, { force: true });
		if (!folds) return; // case-sensitive volume: the other spelling names another file
		writeFileSync(target, plistFor("x"));
		const otherSpelling = join(dir, "X.plist");
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a.join(" ")); return 0; };
		// The registration reports the same entry under the upper-case basename: it is still this plist's job.
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, () => {}, printer(0, otherSpelling))).toBe(0);
		expect(calls).toEqual(["bootout gui/501/x"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a service loaded from another path is never stopped, replaced or removed", async () => {
	const { home, dir, target } = mkHome("launchd-own-");
	try {
		const good = plistFor("x");
		const other = "/srv/other-home/Library/LaunchAgents/x.plist";
		// uninstall: plist present, loaded from elsewhere
		writeFileSync(target, good);
		let calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a.join(" ")); return 0; };
		const reasons: string[] = [];
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, other))).toBe(1);
		expect(calls).toEqual([]); expect(readFileSync(target, "utf8")).toBe(good); expect(reasons.length).toBe(1);
		// uninstall: plist absent, still loaded from elsewhere: must not be stopped
		rmSync(target);
		expect(await uninstallService("x", 501, run, () => {}, home, (r) => reasons.push(r), printer(0, other))).toBe(1);
		expect(calls).toEqual([]);
		// loaded but no path in the dump: unclear, refuse
		expect(await uninstallService("x", 501, run, () => {}, home, (r) => reasons.push(r), printer(0, undefined))).toBe(1);
		expect(calls).toEqual([]);
		// plist absent but loaded from this very path: stopped
		expect(await uninstallService("x", 501, run, () => {}, home, () => {}, printer(0, target))).toBe(0);
		expect(calls).toEqual(["bootout gui/501/x"]);
		// The path match alone does not prove the loaded definition: a job loaded from bytes the plist no
		// longer holds (replaced after bootstrap) is confirmed by its loaded arguments before any stop.
		const withArgs = plistFor("x", "\t<key>ProgramArguments</key>\n\t<array><string>/usr/local/bin/bun</string><string>/r/src/cli.ts</string></array>\n");
		writeFileSync(target, withArgs);
		calls = [];
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target, ["/usr/local/bin/bun", "/r/src/cli.ts"]))).toBe(0);
		expect(calls).toEqual(["bootout gui/501/x"]); expect(existsSync(target)).toBe(false);
		writeFileSync(target, withArgs);
		calls = [];
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target, ["/usr/local/bin/bun", "/other/cli.ts"]))).toBe(1);
		expect(calls).toEqual([]); expect(readFileSync(target, "utf8")).toBe(withArgs); // mismatch: not stopped, plist kept
		// An arguments block that cannot be read cannot confirm the definition either.
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target, null))).toBe(1);
		expect(calls).toEqual([]); expect(readFileSync(target, "utf8")).toBe(withArgs);
		// A dump with no arguments block contradicts a plist that declares ProgramArguments.
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target))).toBe(1);
		expect(calls).toEqual([]); expect(readFileSync(target, "utf8")).toBe(withArgs);
		// And a plist without ProgramArguments matches only a dump without an arguments block.
		writeFileSync(target, good);
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target, ["x"]))).toBe(1);
		expect(calls).toEqual([]); expect(readFileSync(target, "utf8")).toBe(good);
		rmSync(target); // the install assertions below expect the path absent
		// install: loaded from another path refuses before publishing; from this path proceeds; unclear refuses
		calls = [];
		await expect(installService(target, good, run, 501, lstatSync, { printer: printer(0, other) })).rejects.toThrow("label_loaded_from_another_path");
		await expect(installService(target, good, run, 501, lstatSync, { printer: printer(0, undefined) })).rejects.toThrow("label_loaded_from_another_path");
		await expect(installService(target, good, run, 501, lstatSync, { printer: printer(5) })).rejects.toThrow("service_state_unclear:5");
		expect(existsSync(target)).toBe(false); expect(calls).toEqual([]);
		expect(await installService(target, good, run, 501, lstatSync, { printer: printer(0, target) })).toBe(0);
		expect(calls).toEqual([`bootstrap gui/501 ${target}`]);
		expect(readdirSync(dir)).toEqual(["x.plist"]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall refuses a loaded origin whose leaf is a symlink to the local plist", async () => {
	const { home, dir, target } = mkHome("launchd-unlinkorigin-");
	try {
		writeFileSync(target, plistFor("x"));
		// launchd loaded the job from another directory, whose entry a configuration manager later replaced
		// with a symlink to this plist. Following the leaf would treat the foreign job as this plist's.
		mkdirSync(`${home}/foreign`, { recursive: true });
		const foreignLink = `${home}/foreign/x.plist`;
		symlinkSync(target, foreignLink);
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a.join(" ")); return 0; };
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, () => {}, printer(0, foreignLink))).toBe(1);
		expect(calls).toEqual([]); // the foreign job is never stopped
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // and the local plist stays
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the loaded plist path comes from the service-level path line of launchctl print", () => {
	const dump = "gui/501/x = {\n\tactive count = 1\n\tpath = /srv/a b/Library/LaunchAgents/x.plist\n\ttype = LaunchAgent\n\tendpoints = {\n\t\tpath = /nested\n\t}\n}\n";
	expect(loadedServicePath(dump)).toBe("/srv/a b/Library/LaunchAgents/x.plist");
	expect(loadedServicePath("gui/501/x = {\n\tstate = running\n}\n")).toBeUndefined();
});

test("an ACL-bearing plist with another hard link is never rewritten in place", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-aclink-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old);
		linkSync(target, join(dir, "x.plist.bak")); // a hard-linked backup: an in-place write would change it too
		await expect(installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), async () => 0, 501, lstatSync, { hasAcl: () => true })).rejects.toThrow("target_has_other_links");
		expect(readFileSync(join(dir, "x.plist.bak"), "utf8")).toBe(old); // the backup still holds the previous plist
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("replacing a plist that has an ACL keeps its inode, and a failed bootstrap restores it in place", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, target } = mkHome("launchd-acl-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const next = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		writeFileSync(target, old); chmodSync(target, 0o640);
		const ino = statSync(target).ino;
		expect(await installService(target, next, async () => 0, 501, lstatSync, { hasAcl: () => true })).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(next);
		expect(statSync(target).ino).toBe(ino); // same inode: the file-specific ACL stays
		expect(statSync(target).mode & 0o777).toBe(0o640);
		writeFileSync(target, old);
		const ino2 = statSync(target).ino;
		expect(await installService(target, next, async () => 9, 501, lstatSync, { hasAcl: () => true })).toBe(9);
		expect(readFileSync(target, "utf8")).toBe(old);
		expect(statSync(target).ino).toBe(ino2); // the rollback keeps it too
		// Without an ACL the replacement is the usual atomic rename (new inode), which is what an ACL-less file wants.
		expect(await installService(target, next, async () => 0, 501, lstatSync, { hasAcl: () => false })).toBe(0);
		expect(statSync(target).ino).not.toBe(ino2);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an interrupt between publish and bootstrap rolls the plist back before exiting", async () => {
	const { home, target } = mkHome("launchd-sig-");
	try {
		const next = plistFor("x", "\t<key>N</key><integer>2</integer>\n");
		const reports: string[] = [];
		// first install: the plist must not stay behind
		let signals = new EventEmitter();
		const exits: number[] = [];
		const atExit: (string | null)[] = [];
		const noteExit = () => { atExit.push(existsSync(target) ? readFileSync(target, "utf8") : null); };
		const opts = () => ({ signals, exit: (c: number) => { exits.push(c); noteExit(); }, report: (m: string) => reports.push(m) });
		const hang = () => { signals.emit("SIGINT"); return Promise.resolve(0); };
		await installService(target, next, hang, 501, lstatSync, opts());
		expect(exits).toEqual([130]);
		expect(atExit).toEqual([null]); // the first-install plist is already gone when exit is called
		expect(existsSync(target)).toBe(false);
		expect(reports[0]).toContain("SIGINT");
		expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM") + signals.listenerCount("SIGHUP")).toBe(0); // handlers removed afterwards
		// replacement: the previous plist comes back
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old);
		signals = new EventEmitter(); exits.length = 0;
		await installService(target, next, () => { signals.emit("SIGTERM"); return Promise.resolve(0); }, 501, lstatSync, opts());
		expect(exits).toEqual([143]);
		expect(atExit[1]).toBe(old); // the previous plist is already restored when exit is called
		expect(readFileSync(target, "utf8")).toBe(old);
		// The rollback runs even when no reporter is configured.
		rmSync(target);
		signals = new EventEmitter(); exits.length = 0;
		await installService(target, next, () => { signals.emit("SIGHUP"); return Promise.resolve(0); }, 501, lstatSync, { signals, exit: (c) => { exits.push(c); noteExit(); } });
		expect(exits).toEqual([129]);
		expect(atExit[2]).toBe(null);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a plist swapped after it was read is never overwritten, and a skipped rollback is reported", async () => {
	if (process.platform === "win32") return; // rename-over-open semantics differ
	const { home, dir, target } = mkHome("launchd-swap-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		const foreign = plistFor("x", "\t<key>N</key><integer>9</integer>\n");
		writeFileSync(target, old);
		let ran = 0;
		const swap = async () => { writeFileSync(join(dir, "swap.tmp"), foreign); renameSync(join(dir, "swap.tmp"), target); return { code: 113 }; };
		await expect(installService(target, plistFor("x"), async () => { ran++; return 0; }, 501, lstatSync, { printer: swap })).rejects.toThrow("target_changed_during_install");
		expect(ran).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(foreign);
		// Bootstrap fails after another writer changed the published file: the rollback is skipped and says so.
		writeFileSync(target, old);
		const reports: string[] = [];
		const code = await installService(target, plistFor("x"), async () => { writeFileSync(target, foreign); return 4; }, 501, lstatSync, { report: (m) => reports.push(m) });
		expect(code).toBe(4);
		expect(readFileSync(target, "utf8")).toBe(foreign);
		expect(reports.length).toBe(1);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a byte-identical replacement of the published plist is not rolled back, and a rejected bootstrap still reports a skipped rollback", async () => {
	if (process.platform === "win32") return; // rename-over-open semantics differ
	const { home, dir, target } = mkHome("launchd-ident-");
	try {
		const proposed = plistFor("x");
		// A configuration manager replaces the published plist with a byte-identical copy (new inode) while bootstrap is pending.
		const reports: string[] = [];
		const code = await installService(target, proposed, async () => { writeFileSync(join(dir, "c.tmp"), proposed); renameSync(join(dir, "c.tmp"), target); return 4; }, 501, lstatSync, { report: (m) => reports.push(m) });
		expect(code).toBe(4);
		expect(readFileSync(target, "utf8")).toBe(proposed); // the replacement is left alone
		expect(reports.join(" ")).toContain("changed after it was published");
		// The same skip is reported when bootstrap rejects: the original error propagates and the rollback outcome is still reported.
		const r2: string[] = [];
		await expect(installService(target, plistFor("x", "\t<key>N</key><integer>2</integer>\n"), async () => { writeFileSync(target, plistFor("z")); throw new Error("spawn failed"); }, 501, lstatSync, { report: (m) => r2.push(m) })).rejects.toThrow("spawn failed");
		expect(r2.join(" ")).toContain("install failed; rollback skipped");
		expect(readFileSync(target, "utf8")).toBe(plistFor("z"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a recovery copy that cannot be verified is not restored; it is kept and named", async () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // needs an unreadable file
	const { home, dir, target } = mkHome("launchd-nover-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		let keptName: string | undefined;
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				keptName = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				chmodSync(join(dir, keptName!), 0o000); // the recovery copy becomes unreadable during the stop
				return 7;
			}
			return 0;
		};
		let code: number | undefined;
		try { code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r)); } finally { if (keptName) chmodSync(join(dir, keptName), 0o600); }
		expect(code).toBe(7);
		expect(existsSync(target)).toBe(false); // unverified bytes are never restored
		expect(readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-")).length).toBe(1);
		expect(reasons.join(" ")).toContain("could not be verified");
		expect(reasons.join(" ")).toContain("kept at");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("only one apply runs per label: the lock is held by the OS and released on every exit", async () => {
	if (process.platform === "win32") return; // flock(2) is POSIX; install and uninstall are macOS-only
	const d = mkdtempSync(tmpdir() + "/launchd-lock-");
	try {
		const lock = join(d, "locks", "x.lock");
		let inner = "";
		const result = await withApplyLock(lock, async () => {
			await expect(withApplyLock(lock, async () => "second")).rejects.toThrow("apply_in_progress");
			inner = "ran"; return 7;
		});
		expect(result).toBe(7); expect(inner).toBe("ran");
		await expect(withApplyLock(lock, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
		expect(await withApplyLock(lock, async () => "free again")).toBe("free again"); // released on success and on failure
		// A lock file left behind by a dead process (stale pid text inside) is no lock at all: ownership is the OS lock, not file contents.
		writeFileSync(lock, "2147483646");
		expect(await withApplyLock(lock, async () => "took over")).toBe("took over");
		// Exclusion is between PROCESSES: a child holding the flock locks this process out, and its exit frees it.
		const probe = `import { withApplyLock } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
await withApplyLock(${JSON.stringify(lock)}, async () => { console.log("ACQUIRED"); await new Promise((r) => setTimeout(r, 30000)); });`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		try {
			const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
			let buf = "";
			while (!buf.includes("ACQUIRED")) {
				const step = await Promise.race([reader.read(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("child did not acquire the lock in time")), 10_000))]);
				if (step.done) throw new Error("child exited before acquiring the lock");
				buf += new TextDecoder().decode(step.value);
			}
			await expect(withApplyLock(lock, async () => "second process")).rejects.toThrow("apply_in_progress");
		} finally { child.kill(); await child.exited; }
		expect(await withApplyLock(lock, async () => "free after child")).toBe("free after child");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("uninstall keeps the original file until the stop succeeds, and restores it when the stop fails or never runs", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-keep-");
	try {
		const good = plistFor("x");
		writeFileSync(target, good); chmodSync(target, 0o640);
		const ino = statSync(target).ino;
		// stop fails: the same inode (so its ACL) is back, and no recovery name is left
		expect(await uninstallService("x", 501, async (...a: string[]) => (a[0] === "bootout" ? 7 : 0), (p) => rmSync(p, { force: true }), home)).toBe(7);
		expect(statSync(target).ino).toBe(ino);
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(readdirSync(dir)).toEqual(["x.plist"]);
		// stop never runs (the command rejects): restored, the original error surfaces
		await expect(uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") throw new Error("spawn failed"); return 0; }, (p) => rmSync(p, { force: true }), home)).rejects.toThrow("spawn failed");
		expect(statSync(target).ino).toBe(ino);
		expect(readdirSync(dir)).toEqual(["x.plist"]);
		// stop succeeds: the plist stays removed and the recovery name is gone
		expect(await uninstallService("x", 501, async () => 0, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(readdirSync(dir)).toEqual([]);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a default-label install is refused while the guide's dev.gjc.fleet-daemon is registered", async () => {
	const { home } = mkHome("launchd-legacy-");
	try {
		const absent = async () => ({ code: 113 });
		expect(await legacyRegistration(DEFAULT_LABEL, 501, home, absent)).toBeUndefined();
		expect(await legacyRegistration(DEFAULT_LABEL, 501, home, async () => ({ code: 0, path: "/x" }))).toContain(LEGACY_LABEL);
		expect(await legacyRegistration(DEFAULT_LABEL, 501, home, async () => ({ code: 5 }))).toContain("unclear");
		expect(await legacyRegistration("com.example.other", 501, home, async () => ({ code: 0 }))).toBeUndefined(); // an explicit label is deliberate
		writeFileSync(plistPath(LEGACY_LABEL, home), plistFor(LEGACY_LABEL));
		expect(await legacyRegistration(DEFAULT_LABEL, 501, home, absent)).toContain("plist");
		rmSync(plistPath(LEGACY_LABEL, home));
		// The reverse order is blocked too: installing the guide's label while the default label is registered.
		expect(await legacyRegistration(LEGACY_LABEL, 501, home, absent)).toBeUndefined();
		expect(await legacyRegistration(LEGACY_LABEL, 501, home, async () => ({ code: 0, path: "/x" }))).toContain(DEFAULT_LABEL);
		expect(await legacyRegistration(LEGACY_LABEL, 501, home, async () => ({ code: 5 }))).toContain("unclear");
		writeFileSync(plistPath(DEFAULT_LABEL, home), plistFor(DEFAULT_LABEL));
		expect(await legacyRegistration(LEGACY_LABEL, 501, home, absent)).toContain("plist");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the default label and dev.gjc.fleet-daemon applies share one lock, so their absence checks cannot interleave", async () => {
	if (process.platform === "win32") return; // flock(2) is POSIX
	const home = mkdtempSync(tmpdir() + "/launchd-pair-");
	try {
		// Both labels' applies take applyLockPath(): there is no per-label lock to hold apart.
		await withApplyLock(applyLockPath(home), async () => {
			await expect(withApplyLock(applyLockPath(home), async () => "other label")).rejects.toThrow("apply_in_progress");
		});
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall refuses when no recovery copy can be kept, and a failed restore keeps the recovery copy", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-norec-");
	try {
		const good = plistFor("x");
		writeFileSync(target, good);
		// A name already in use makes the second hard link impossible, like a directory that denies adding entries.
		const blocker = join(dir, `.x.plist.uninstall-${process.pid}`);
		writeFileSync(blocker, "occupied");
		const events: string[] = [];
		const reasons: string[] = [];
		expect(await uninstallService("x", 501, async (...a: string[]) => { events.push(a[0]!); return 0; }, () => { events.push("remove"); }, home, (r) => reasons.push(r))).toBe(1);
		expect(events).toEqual(["print"]); // neither removed nor stopped: the original could not be restored if the stop failed
		expect(readFileSync(target, "utf8")).toBe(good);
		expect(reasons.length).toBe(1);
		rmSync(blocker);
		if (process.getuid?.() !== 0) {
			// The restore link fails (directory not writable at that moment): the only copy of the original must stay.
			const rs: string[] = [];
			const run = async (...a: string[]) => { if (a[0] === "bootout") { chmodSync(dir, 0o500); return 7; } return 0; };
			try {
				expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => rs.push(r))).toBe(7);
			} finally { chmodSync(dir, 0o700); }
			const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
			expect(kept.length).toBe(1);
			expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe(good);
			expect(rs.join(" ")).toContain("kept at");
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an ACL inspection that fails is not read as no ACL, and install refuses before replacing", async () => {
	const ls = (status: number, stdout = "") => (() => ({ status, stdout, error: undefined })) as unknown as typeof import("node:child_process").spawnSync;
	expect(fileHasAcl("/x", ls(0, "-rw-r--r--  1 u  s  9 Jan  1 00:00 /x\n"), "darwin")).toBe(false);
	expect(fileHasAcl("/x", ls(0, "-rw-r--r--+ 1 u  s  9 Jan  1 00:00 /x\n 0: user:a allow read\n"), "darwin")).toBe(true);
	expect(() => fileHasAcl("/x", ls(1), "darwin")).toThrow("acl_inspection_failed");
	expect(() => fileHasAcl("/x", (() => ({ status: null, error: new Error("spawn") })) as unknown as typeof import("node:child_process").spawnSync, "darwin")).toThrow("acl_inspection_failed");
	expect(fileHasAcl("/x", ls(1), "linux")).toBe(false); // other hosts have no macOS ACLs to lose
	const { home, target } = mkHome("launchd-aclfail-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old);
		let ran = 0;
		await expect(installService(target, plistFor("x"), async () => { ran++; return 0; }, 501, lstatSync, { hasAcl: () => { throw new Error("acl_inspection_failed"); } })).rejects.toThrow("acl_inspection_failed");
		expect(ran).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(old);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a mode tightened while the loaded-service lookup ran is kept by the replacement and by the rollback", async () => {
	if (process.platform === "win32") return; // mode bits are not enforced on Windows
	const { home, target } = mkHome("launchd-mode2-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old); chmodSync(target, 0o644);
		let tightened = false;
		const tighten = async () => { if (tightened) return { code: 0, path: target }; tightened = true; chmodSync(target, 0o600); return { code: 113 }; }; // a chmod changes ctime, not mtime: the identity guard cannot see it
		expect(await installService(target, plistFor("x"), async () => 0, 501, lstatSync, { printer: tighten, hasAcl: () => false })).toBe(0);
		expect(statSync(target).mode & 0o777).toBe(0o600);
		writeFileSync(target, old); chmodSync(target, 0o644);
		tightened = false;
		expect(await installService(target, plistFor("x"), async () => 3, 501, lstatSync, { printer: tighten, hasAcl: () => false })).toBe(3);
		expect(readFileSync(target, "utf8")).toBe(old);
		expect(statSync(target).mode & 0o777).toBe(0o600);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall reports an unclear print, keeps the original when another plist took its place, and reports a cleanup failure on its own", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-edge-");
	try {
		const good = plistFor("x");
		const foreign = plistFor("x", "\t<key>N</key><integer>9</integer>\n");
		writeFileSync(target, good);
		const reasons: string[] = [];
		expect(await uninstallService("x", 501, async () => 5, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r))).toBe(5);
		expect(reasons.length).toBe(1); expect(reasons[0]).toContain("5");
		expect(readFileSync(target, "utf8")).toBe(good);
		// Another writer publishes a different plist while the stop is pending, and the stop fails: that plist stays, the original's recovery name stays too.
		const rs: string[] = [];
		const run = async (...a: string[]) => { if (a[0] === "bootout") { writeFileSync(target, foreign); return 7; } return 0; };
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => rs.push(r))).toBe(7);
		expect(readFileSync(target, "utf8")).toBe(foreign);
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe(good);
		expect(rs.join(" ")).toContain("kept at");
		// Same when the stop rejects: the original error surfaces and the original is still kept.
		rmSync(join(dir, kept[0]!));
		writeFileSync(target, good);
		await expect(uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") { writeFileSync(target, foreign); throw new Error("spawn failed"); } return 0; }, (p) => rmSync(p, { force: true }), home)).rejects.toThrow("spawn failed");
		expect(readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-")).length).toBe(1);
		for (const n of readdirSync(dir)) rmSync(join(dir, n));
		// The stop succeeds but the recovery name cannot be removed (directory made read-only meanwhile): uninstall still reports success, plus the leftover.
		if (process.getuid?.() !== 0) {
			writeFileSync(target, good);
			const r3: string[] = [];
			try {
				expect(await uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") chmodSync(dir, 0o500); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => r3.push(r))).toBe(0);
			} finally { chmodSync(dir, 0o700); }
			expect(r3.join(" ")).toContain("could not be removed");
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an uninstall whose plist removal fails reports the refusal even when the recovery name cannot be removed either", async () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // needs a directory that denies unlink
	const { home, dir, target } = mkHome("launchd-rmfail-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// The backup link is made while the directory is writable; removing the plist then makes it read-only first, so both the removal and the backup cleanup fail.
		const remove = (p: string) => { chmodSync(dir, 0o500); rmSync(p, { force: true }); };
		let code: number | undefined;
		try { code = await uninstallService("x", 501, async () => 0, remove, home, (r) => reasons.push(r)); } finally { chmodSync(dir, 0o700); }
		expect(code).toBe(1);
		const msg = reasons.join(" ");
		expect(msg).toContain("could not be removed, so the service was not stopped");
		expect(msg).toContain("recovery copy");
		expect(msg).toContain("delete it by hand");
		expect(msg).not.toContain("uninstall finished");
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // the plist is untouched
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the apply lock refuses a symlink and leaves its target's mode alone", async () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-locksym-");
	try {
		const real = join(d, "real.txt");
		writeFileSync(real, "keep");
		chmodSync(real, 0o644);
		const lock = join(d, "x.lock");
		symlinkSync(real, lock);
		await expect(withApplyLock(lock, async () => "no")).rejects.toThrow("apply_lock_is_symlink");
		expect(statSync(real).mode & 0o777).toBe(0o644); // never chmodded through the link
		expect(readFileSync(real, "utf8")).toBe("keep");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a plist whose contents change during the stop is not put back; the changed file is kept and named", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-edit-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// An editor that still has the plist open saves new contents (through the recovery name's shared inode) while bootout runs; the stop then fails.
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				const kept = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				writeFileSync(join(dir, kept!), plistFor("x", "\t<key>N</key><integer>5</integer>\n"));
				return 7;
			}
			return 0;
		};
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r))).toBe(7);
		expect(existsSync(target)).toBe(false); // unverified bytes are never put back
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		expect(readFileSync(join(dir, kept[0]!), "utf8")).toContain("<integer>5</integer>"); // the editor's file is retained, not lost
		const msg = reasons.join(" ");
		expect(msg).toContain("contents changed");
		expect(msg).toContain("kept at");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a byte-identical replacement of the recovery copy is not restored as if it were the original", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-repl-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// Another tool replaces the recovery name with a byte-identical copy (new inode, possibly other mode/ACL) during the stop, which then fails.
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				const kept = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				writeFileSync(join(dir, "r.tmp"), plistFor("x"));
				renameSync(join(dir, "r.tmp"), join(dir, kept!));
				return 7;
			}
			return 0;
		};
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r))).toBe(7);
		expect(existsSync(target)).toBe(false); // the replacement is not restored as if it were the original
		const msg = reasons.join(" ");
		expect(msg).toContain("replaced");
		expect(msg).toContain("the replacement is at");
		expect(readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-")).length).toBe(1); // the name is left for the operator
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the counterpart warning survives a failed advisory check", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-cw-");
	try {
		// The advisory lookup rejects: the warning says the other label's state is unknown instead of failing the uninstall.
		expect(await counterpartWarning(DEFAULT_LABEL, 501, home, async () => { throw new Error("spawn failed"); })).toContain(LEGACY_LABEL);
		expect(await counterpartWarning(DEFAULT_LABEL, 501, home, async () => { throw new Error("spawn failed"); })).toContain("could not be checked");
		// No counterpart for an unrelated label, and a clean check warns about nothing.
		expect(await counterpartWarning("com.example.other", 501, home, async () => { throw new Error("must not be called"); })).toBeUndefined();
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.serial("the apply lock file stays reopenable after a restrictive umask", async () => {
	if (process.platform === "win32") return; // POSIX modes and flock(2)
	const d = mkdtempSync(tmpdir() + "/launchd-umask-");
	const old = process.umask(0o277); // would create the file as 0400 and a new directory as 0500
	try {
		const mid = join(d, "mid"); // two missing components: each new directory must allow creating its own child
		const sub = join(mid, "priv");
		const lock = join(sub, "x.lock");
		await withApplyLock(lock, async () => "first");
		process.umask(old);
		expect(statSync(mid).mode & 0o777).toBe(0o755);
		expect(statSync(sub).mode & 0o777).toBe(0o700);
		expect(statSync(lock).mode & 0o777).toBe(0o600);
		expect(await withApplyLock(lock, async () => "second")).toBe("second");
	} finally { process.umask(old); rmSync(d, { recursive: true, force: true }); }
});

test.serial("install creates a missing LaunchAgents directory writable under a restrictive umask", async () => {
	if (process.platform === "win32") return;
	// Setup inside the guarded block: a failure while creating the temporary home must not leak it. Library
	// is created with the ORIGINAL umask (installService must be able to write LaunchAgents into it); the
	// restrictive umask covers only what installService creates.
	let home: string | undefined;
	let old: number | undefined;
	try {
		home = mkdtempSync(tmpdir() + "/launchd-la-umask-");
		mkdirSync(join(home, "Library")); // only Library exists; LaunchAgents is missing
		const target = join(home, "Library/LaunchAgents/x.plist");
		old = process.umask(0o277);
		expect(await installService(target, plistFor("x"), async () => 0, 501)).toBe(0);
		process.umask(old);
		old = undefined;
		expect(statSync(join(home, "Library/LaunchAgents")).mode & 0o777).toBe(0o755);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x"));
	} finally { if (old !== undefined) process.umask(old); if (home !== undefined) rmSync(home, { recursive: true, force: true }); }
});

test("a publish whose identity cannot be recorded is rolled back and reported", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-pst-");
	try {
		let calls = 0;
		const inspect = ((p: string) => { calls++; if (calls === 2) { const e = new Error("io") as NodeJS.ErrnoException; e.code = "EIO"; throw e; } return lstatSync(p); }) as typeof lstatSync;
		const reports: string[] = [];
		await expect(installService(target, plistFor("x"), async () => 0, 501, inspect, { report: (m) => reports.push(m) })).rejects.toThrow("io");
		expect(existsSync(target)).toBe(false); // no live plist is left behind
		expect(reports.join(" ")).toContain("could not be inspected");
		expect(reports.join(" ")).toContain("rollback removed");
		// The rollback runs even with no reporter configured.
		calls = 0;
		await expect(installService(target, plistFor("x"), async () => 0, 501, inspect)).rejects.toThrow("io");
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("rollback follows the ACL state of the inode that is there now", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-aclnow-");
	try {
		const old = plistFor("x", "\t<key>N</key><integer>1</integer>\n");
		writeFileSync(target, old);
		// No ACL at publish time; an administrator adds one while bootstrap is pending: the rollback keeps that inode.
		let acl = false;
		let published = 0;
		const hasAcl = () => acl;
		const run = async () => { published = statSync(target).ino; acl = true; return 4; };
		expect(await installService(target, plistFor("x"), run, 501, lstatSync, { hasAcl })).toBe(4);
		expect(readFileSync(target, "utf8")).toBe(old);
		expect(statSync(target).ino).toBe(published);
		// An ACL state that cannot be read at rollback leaves the published inode untouched and says so.
		writeFileSync(target, old);
		let fail = false;
		const reports: string[] = [];
		const next = plistFor("x", "\t<key>N</key><integer>3</integer>\n");
		const code = await installService(target, next, async () => { fail = true; return 4; }, 501, lstatSync, { hasAcl: () => { if (fail) throw new Error("acl_inspection_failed"); return false; }, report: (m) => reports.push(m) });
		expect(code).toBe(4);
		expect(readFileSync(target, "utf8")).toBe(next);
		expect(reports.length).toBe(1);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an interrupted uninstall puts the plist back and says the stop may have happened", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-uisig-");
	try {
		const good = plistFor("x");
		writeFileSync(target, good);
		const ino = statSync(target).ino;
		const signals = new EventEmitter();
		const exits: number[] = [];
		const reasons: string[] = [];
		const inoAtExit: (number | null)[] = [];
		await uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") signals.emit("SIGTERM"); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), undefined, { signals, exit: (c) => { exits.push(c); try { inoAtExit.push(statSync(target).ino); } catch { inoAtExit.push(null); } } });
		expect(exits).toEqual([143]);
		expect(inoAtExit).toEqual([ino]); // the live plist is already restored when exit is called
		expect(statSync(target).ino).toBe(ino); // the same file is back
		expect(readdirSync(dir)).toEqual(["x.plist"]);
		expect(reasons.join(" ")).toContain("may or may not have been stopped");
		expect(signals.listenerCount("SIGTERM")).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an interrupted uninstall that finds another plist in place keeps the original and says so", async () => {
	if (process.platform === "win32") return;
	const { home, dir, target } = mkHome("launchd-uisig2-");
	try {
		writeFileSync(target, plistFor("x"));
		const signals = new EventEmitter();
		const exits: number[] = [];
		const reasons: string[] = [];
		// Another writer publishes a plist while bootout runs, then the interrupt lands: the original cannot be put back.
		await uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") { writeFileSync(target, plistFor("y")); signals.emit("SIGHUP"); } return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), undefined, { signals, exit: (c) => { exits.push(c); } });
		expect(exits).toEqual([129]);
		expect(readFileSync(target, "utf8")).toBe(plistFor("y")); // the interloper is left alone
		const msg = reasons.join(" ");
		expect(msg).toContain("could not be put back");
		expect(msg).toContain("another plist is in its place");
		expect(msg).toContain("kept at");
		expect(msg).toContain("may or may not have been stopped");
		const kept = readdirSync(dir).find((f) => f.startsWith(".x.plist.uninstall-"));
		expect(kept).toBeDefined();
		expect(readFileSync(join(dir, kept!), "utf8")).toBe(plistFor("x")); // the kept copy is the original
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("uninstall of an absent service needs no recovery copy, so an un-linkable recovery name does not block it", async () => {
	if (process.platform === "win32") return; // recovery-copy naming uses inode semantics
	const { home, dir, target } = mkHome("launchd-nolink-");
	try {
		writeFileSync(target, plistFor("x"));
		const blocker = join(dir, `.x.plist.uninstall-${process.pid}`);
		writeFileSync(blocker, "occupied"); // a hard link cannot be created at the recovery name
		const refusals: string[] = [];
		const code = await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home, (r) => refusals.push(r));
		expect(code).toBe(0);
		expect(existsSync(target)).toBe(false); // the verified plist is removed
		expect(readFileSync(blocker, "utf8")).toBe("occupied"); // the occupying name is left alone
		expect(refusals).toEqual([]); // no stop runs, so no recovery refusal either
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a successful stop leaves a replaced recovery copy in place and names it", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-recswap-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				const kept = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				rmSync(join(dir, kept!), { force: true });
				writeFileSync(join(dir, kept!), "someone else"); // another tool replaces the recovery name while the stop is pending
			}
			return 0; // the stop succeeds
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r));
		expect(code).toBe(0);
		expect(existsSync(target)).toBe(false); // the plist is gone
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe("someone else"); // the replacement was not deleted by pathname
		expect(reasons.join(" ")).toContain("left in place"); // "was replaced" or "changed while the service was being stopped" (a freed inode can be reused)
		expect(reasons.join(" ")).toContain(join(dir, kept[0]!)); // the warning names the retained recovery entry
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a failed stop with a replaced recovery copy keeps the target and warns", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-postlink-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// Replace the recovery copy during bootout so that when putBack links it and then verifies,
		// the verification can fail if the replacement happens between the pre-link read and linkSync.
		// This simulates the race Jerome's option A addresses.
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				const kept = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				rmSync(join(dir, kept!), { force: true });
				writeFileSync(join(dir, kept!), "tampered");
				return 7; // the stop fails, so putBack is called
			}
			return 0;
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r));
		expect(code).toBe(7);
		// The recovery copy was replaced before putBack, so the pre-link check fails and putBack returns "retained".
		// The target is NOT restored (it was renamed to the backup name).
		expect(existsSync(target)).toBe(false);
		// The backup (recovery copy) is kept.
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		expect(readFileSync(join(dir, kept[0]!), "utf8")).toBe("tampered");
		// The warning names the retained recovery entry.
		expect(reasons.join(" ")).toMatch(/(its contents changed|the recovery copy was replaced) while the service was being stopped/);
		expect(reasons.join(" ")).toMatch(/(the original is kept at|the replacement is at)/);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a failed stop with a post-link verification mismatch keeps the target and warns to verify the recovery copy", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-postlink-mm-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// Inject a readFile that returns mismatched bytes on the post-link check, forcing warnUnverified.
		let callCount = 0;
		const testHooks = {
			readRegularFileWithMode: (path: string) => {
				callCount++;
				// The first call is the pre-link check on backup. Return the real content.
				// The second call is the post-link check on target. Return mismatched bytes.
				if (callCount === 2) {
					const real = readFileSync(path);
					const realStat = statSync(path);
					// Change exactly one byte, preserving the real dev, ino, and size.
					const bytes = Buffer.from(real);
					bytes[0] = bytes[0] ^ 0xFF;
					return { dev: realStat.dev, ino: realStat.ino, size: realStat.size, bytes, mode: 0o644, mtimeMs: Date.now() };
				}
				// For other calls, use the real implementation
				return readRegularFileWithMode(path);
			},
		};
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") return 7; // the stop fails, so putBack is called
			return 0;
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), undefined, {}, testHooks);
		expect(code).toBe(7);
		// The post-link check failed, so putBack returned "retained" without deleting target.
		expect(existsSync(target)).toBe(true);
		// The backup (recovery copy) is kept.
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		// The warning says to verify the recovery copy before using it.
		expect(reasons.join(" ")).toContain("an unverified plist may still be loaded");
		expect(reasons.join(" ")).toContain("verify the recovery copy");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a failed stop with a post-link read failure keeps the target and warns to verify the recovery copy", async () => {
	if (process.platform === "win32") return; // inode identity is not meaningful on Windows
	const { home, dir, target } = mkHome("launchd-postlink-rf-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		// Inject a readFile that throws on the post-link check, forcing warnUnverified.
		let callCount = 0;
		const testHooks = {
			readRegularFileWithMode: (path: string) => {
				callCount++;
				// The first call is the pre-link check on backup. Return the real content.
				// The second call is the post-link check on target. Throw an error.
				if (callCount === 2) throw new Error("simulated read failure");
				return readRegularFileWithMode(path);
			},
		};
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") return 7; // the stop fails, so putBack is called
			return 0;
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), undefined, {}, testHooks);
		expect(code).toBe(7);
		// The post-link check failed (read error), so putBack returned "retained" without deleting target.
		expect(existsSync(target)).toBe(true);
		// The backup (recovery copy) is kept.
		const kept = readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-"));
		expect(kept.length).toBe(1);
		// The warning says to verify the recovery copy before using it.
		expect(reasons.join(" ")).toContain("an unverified plist may still be loaded");
		expect(reasons.join(" ")).toContain("verify the recovery copy");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a non-regular replacement of the recovery copy is never read or restored; it is kept and named", async () => {
	if (process.platform === "win32") return; // symlink creation needs privileges on Windows
	const { home, dir, target } = mkHome("launchd-fifo-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		let keptName: string | undefined;
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				keptName = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				rmSync(join(dir, keptName!), { force: true });
				symlinkSync("/etc/hostname", join(dir, keptName!)); // a non-regular replacement (a FIFO would block a plain read)
				return 7;
			}
			return 0;
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r));
		expect(code).toBe(7);
		expect(existsSync(target)).toBe(false); // unverified bytes are never restored
		expect(readdirSync(dir).filter((n) => n.startsWith(".x.plist.uninstall-")).length).toBe(1); // the replacement is kept
		expect(reasons.join(" ")).toContain("could not be verified"); // O_NOFOLLOW refuses the symlink before any read
		expect(reasons.join(" ")).toContain("kept at");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("a recovery copy deleted during the stop is reported missing, not kept", async () => {
	if (process.platform === "win32") return; // recovery-copy naming uses inode semantics
	const { home, dir, target } = mkHome("launchd-nobk-");
	try {
		writeFileSync(target, plistFor("x"));
		const reasons: string[] = [];
		const run = async (...a: string[]) => {
			if (a[0] === "bootout") {
				const kept = readdirSync(dir).find((n) => n.startsWith(".x.plist.uninstall-"));
				rmSync(join(dir, kept!), { force: true }); // another process removes the recovery entry while the stop is pending
				return 7;
			}
			return 0;
		};
		const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r));
		expect(code).toBe(7);
		expect(existsSync(target)).toBe(false); // nothing was restored
		expect(reasons.join(" ")).toContain("recovery copy is missing");
		expect(reasons.join(" ")).not.toContain("kept at"); // the message never points at a path that holds nothing
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the database is never one of the daemon's logs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dblog-");
	try {
		writeFileSync(`${d}/daemon.out.log`, "");
		writeFileSync(`${d}/daemon.err.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/daemon.out.log`, d)).toThrow("db_overlaps_log:daemon.out.log"); // the same path
		linkSync(`${d}/daemon.out.log`, `${d}/linked.db`);
		expect(() => assertDbSeparateFromLogs(`${d}/linked.db`, d)).toThrow("db_overlaps_log:daemon.out.log"); // a hard link is the same file
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(`${d}/daemon.err.log`, `${d}/aliased.db`);
			expect(() => assertDbSeparateFromLogs(`${d}/aliased.db`, d)).toThrow("db_overlaps_log:daemon.err.log"); // a symlink resolves to the log
		}
		expect(() => assertDbSeparateFromLogs(`${d}/other.db`, d)).not.toThrow(); // a separate database is fine
		expect(() => assertDbSeparateFromLogs(`${d}/state/fleet.db`, d)).not.toThrow(); // a missing database can still be created
		// A log symlinked to a hard link of the database: the text differs and lstat sees the symlink, but the open reaches the store.
		writeFileSync(`${d}/fleet.sqlite`, "");
		linkSync(`${d}/fleet.sqlite`, `${d}/store-alias`);
		rmSync(`${d}/daemon.err.log`);
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(`${d}/store-alias`, `${d}/daemon.err.log`);
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.sqlite`, d)).toThrow("db_overlaps_log:daemon.err.log");
		}
		// Both files missing and the directories spelled differently: the resolved parents still meet.
		const d2 = `${d}/sub`;
		mkdirSync(d2);
		expect(() => assertDbSeparateFromLogs(`${d2}/daemon.out.log`, `${d2}/.`)).toThrow("db_overlaps_log:daemon.out.log");
		expect(() => assertDbSeparateFromLogs(`${d2}/fleet.db`, `${d2}/.`)).not.toThrow(); // a distinct missing database stays valid
		// The managed plist is a destination too: the database must never be the file install publishes.
		expect(() => assertDbSeparateFromLogs(`${d2}/x.plist`, d2, `${d2}/x.plist`)).toThrow("db_overlaps_plist");
		expect(() => assertDbSeparateFromLogs(`${d2}/fleet.db`, d2, `${d2}/x.plist`)).not.toThrow(); // a separate database and plist are fine
		// The log directory must not be the database path or below it: creating it would make the database a directory.
		expect(() => assertDbSeparateFromLogs(`${d2}/fleet.db`, `${d2}/fleet.db/logs`)).toThrow("db_overlaps_log_dir");
		expect(() => assertDbSeparateFromLogs(`${d2}/fleet.db`, `${d2}/fleet.db`)).toThrow("db_overlaps_log_dir");
		expect(() => assertDbSeparateFromLogs(`${d2}/fleet.db`, `${d2}/logs`)).not.toThrow(); // a sibling log directory is fine
		expect(() => assertDbSeparateFromLogs(`${d2}/logs/fleet.db`, `${d2}/logs`)).not.toThrow(); // a database inside the log directory is fine
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the database and log destinations are compared through symlinked ancestors with missing leaves", () => {
	if (process.platform === "win32") return; // symlink creation needs privileges on Windows
	const d = mkdtempSync(tmpdir() + "/launchd-dblink-");
	try {
		mkdirSync(`${d}/real`);
		symlinkSync(`${d}/real`, `${d}/alias`); // /alias -> /real, and neither has a "new" subdirectory
		expect(() => assertDbSeparateFromLogs(`${d}/real/new/daemon.out.log`, `${d}/alias/new`)).toThrow("db_overlaps_log:daemon.out.log");
		expect(() => assertDbSeparateFromLogs(`${d}/real/new/fleet.sqlite`, `${d}/alias/new`)).not.toThrow(); // a separate missing database stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the database is never a directory install creates, and the log directory is never the plist path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbpdir-");
	try {
		// A fresh home has no LaunchAgents directory: install creates it, so the database must not be that path.
		const agents = join(d, "Library", "LaunchAgents");
		const plist = `${agents}/com.example.plist`;
		expect(() => assertDbSeparateFromLogs(agents, `${d}/logs`, plist)).toThrow("db_overlaps_plist_dir"); // the database path would be created as a directory
		expect(() => assertDbSeparateFromLogs(join(d, "Library"), `${d}/logs`, plist)).toThrow("db_overlaps_plist_dir"); // a missing ancestor above the plist directory too
		expect(() => assertDbSeparateFromLogs(`${agents}/fleet.db`, `${d}/logs`, plist)).not.toThrow(); // a missing database file beneath it stays valid
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plist)).not.toThrow(); // a separate database is fine
		// The log directory must not be the managed plist path or below it: creating it would strand every later install.
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, plist, plist)).toThrow("log_dir_overlaps_plist");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${plist}/logs`, plist)).toThrow("log_dir_overlaps_plist");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, agents, plist)).not.toThrow(); // logs next to the plist stay valid
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plist)).not.toThrow(); // a sibling log directory is fine
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a log that reaches another agent's plist is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibplist-");
	try {
		// Two agents in the same LaunchAgents directory: A (existing) and B (being installed).
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, plistFor("com.example.a"));
		writeFileSync(`${d}/fleet.db`, "");
		// B's log directory with a log that resolves to A's plist.
		const logs = `${d}/logs`;
		mkdirSync(logs);
		linkSync(plistA, `${logs}/daemon.out.log`); // hard link: same inode
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, logs, plistB)).toThrow("log_overlaps_plist:daemon.out.log");
		rmSync(`${logs}/daemon.out.log`);
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(plistA, `${logs}/daemon.out.log`);
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, logs, plistB)).toThrow("log_overlaps_plist:daemon.out.log");
			rmSync(`${logs}/daemon.out.log`);
		}
		// A separate regular log for B stays valid.
		writeFileSync(`${logs}/daemon.out.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, logs, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database that reaches another agent's log is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsiblog-");
	try {
		// Two agents in the same LaunchAgents directory: A (existing) and B (being installed).
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		// Agent A's plist with a log path containing an XML entity (& stored as &amp;).
		const logDirA = `${d}/a&b`; // real path contains &
		mkdirSync(logDirA);
		writeFileSync(`${logDirA}/daemon.err.log`, "");
		const escapedLogDir = logDirA.replace(/&/g,  "&amp;");
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string>${escapedLogDir}/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${escapedLogDir}/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B tries to use A's log file as its database.
		expect(() => assertDbSeparateFromLogs(`${logDirA}/daemon.err.log`, `${d}/logs`, plistB)).toThrow("db_overlaps_log:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database that reaches another agent's log with literal &lt; is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsiblt-");
	try {
		// Agent A uses a directory named with a literal ampersand followed by "lt;": old&lt;logs
		// renderPlist encodes & as &amp;, so the plist stores old&amp;lt;logs
		// Decoding must produce old&lt;logs (the original), not old<logs (double-decoded).
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const logDirA = `${d}/old&lt;logs`; // literal path contains &lt;
		mkdirSync(logDirA);
		writeFileSync(`${logDirA}/daemon.err.log`, "");
		// Encode & as &amp; for the plist (what renderPlist does).
		const encodedLogDir = logDirA.replace(/&/g,  "&amp;");
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string>${encodedLogDir}/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${encodedLogDir}/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B tries to use A's log file as its database.
		expect(() => assertDbSeparateFromLogs(`${logDirA}/daemon.err.log`, `${d}/logs`, plistB)).toThrow("db_overlaps_log:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database that reaches another agent's log with whitespace in string tag is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsibws-");
	try {
		// Agent A's plist uses <string > (whitespace before closing bracket), which is valid XML.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const logDirA = `${d}/logs-a`;
		mkdirSync(logDirA);
		writeFileSync(`${logDirA}/daemon.err.log`, "");
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string >${xmlEsc(logDirA)}/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string >${xmlEsc(logDirA)}/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B tries to use A's log file as its database.
		expect(() => assertDbSeparateFromLogs(`${logDirA}/daemon.err.log`, `${d}/logs`, plistB)).toThrow("db_overlaps_log:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database that reaches another agent's rotated log is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbrotd-");
	try {
		// Agent A's log was rotated: daemon.err.log renamed to daemon.err.log.1, new file at daemon.err.log.
		// The running A still writes to daemon.err.log.1. B tries to use that rotated file as its database.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const logDirA = `${d}/logs-a`;
		mkdirSync(logDirA);
		writeFileSync(`${logDirA}/daemon.err.log.1`, ""); // rotated log (A still writes here)
		writeFileSync(`${logDirA}/daemon.err.log`, ""); // new file at original path
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string>${xmlEsc(logDirA)}/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(logDirA)}/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B tries to use A's rotated log file as its database.
		expect(() => assertDbSeparateFromLogs(`${logDirA}/daemon.err.log.1`, `${d}/logs`, plistB)).toThrow("db_overlaps_rotated_log:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database that reaches another agent's result store is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbresults-");
	try {
		// Agent A's database at /state/a.db reserves /state/a.db.results for its ResultStore.
		// Agent B must not use that path as its own database.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const sibDb = `${d}/state/a.db`;
		mkdirSync(`${d}/state`, { recursive: true });
		// A's plist with --db pointing to its database.
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(sibDb)}</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B tries to use A's result store path as its database.
		expect(() => assertDbSeparateFromLogs(`${sibDb}.results`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_results:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a repeated --db reserves storage for the effective (last) value", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dblastdb-");
	try {
		// The daemon uses the LAST --db when the argument repeats (src/cli.ts assigns on each occurrence).
		// A sibling with --db /state/old.db --db /state/live.db runs on live.db: its result store is
		// /state/live.db.results, and that path is what other agents must not use as a database.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/old.db</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/live.db</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// The effective database is live.db: its result store is reserved.
		expect(() => assertDbSeparateFromLogs(`${d}/state/live.db.results`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_results:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a result directory on a sibling's database or sidecar path is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbresultssib-");
	try {
		// Sibling A uses /state/b.db.results as its database. B installs /state/b.db: B's result directory
		// would be /state/b.db.results, colliding with A's database file. First writer wins; either order is bad.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/b.db.results</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs`, plistB)).toThrow("results_overlaps_sibling_db:");
		// A separate result directory stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling log destination on the new result directory is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dblogresults-");
	try {
		// A stopped sibling writes stderr to /state/b.db.results. B installs /state/b.db: B's result directory
		// would be /state/b.db.results. If the sibling opens its log first, it creates a regular file where B
		// needs a directory.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/state/b.db.results</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs`, plistB)).toThrow("results_overlaps_sibling_log:");
		// A separate log destination stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling's relative --db resolves from its WorkingDirectory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbrelwd-");
	try {
		// Sibling A has WorkingDirectory=/srv/fleet and --db state/a.db. Its real database is
		// /srv/fleet/state/a.db, and /srv/fleet/state/a.db.results is its result store.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const workDir = `${d}/srv/fleet`;
		mkdirSync(`${workDir}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>WorkingDirectory</key>
	<string>${xmlEsc(workDir)}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>state/a.db</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B must not use A's resolved result store as its database.
		expect(() => assertDbSeparateFromLogs(`${workDir}/state/a.db.results`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_results:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory created through a sibling's sidecar path is refused", () => {
	// POSIX mkdir -p creates each intermediate component; on Windows the Win32 layer folds ".." lexically
	// before any syscall, so a.db-wal is never created. The guard matters only on POSIX.
	const d = mkdtempSync(tmpdir() + "/launchd-dblogsidecar-");
	try {
		// Sibling A's database is /state/a.db. B installs with --log-dir /state/a.db-wal/../logs-b:
		// ensureDirWritable would create /state/a.db-wal as a directory on the way to /state/logs-b,
		// blocking A from opening its WAL on restart.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/a.db</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/state/a.db-wal/../logs-b`, plistB)).toThrow("log_dir_overlaps_sibling_sidecar");
		// A direct log directory stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database beneath or above a sibling's sidecar path is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsidecarpath-");
	try {
		// Sibling A's database is /state/team/a.db. B must not use a path that would create a directory where
		// A needs a file (below A's sidecar), or a file where A needs a directory (above A's database).
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state/team`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/team/a.db</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// Below A's WAL: B's store would create /state/team/a.db-wal as a directory (either error is a refusal).
		expect(() => assertDbSeparateFromLogs(`${d}/state/team/a.db-wal/archive/b.db`, `${d}/logs`, plistB)).toThrow(/db_overlaps_sibling_sidecar:|results_overlaps_sibling_db:/);
		// Above A's database: B's store would create /state/team as a regular file.
		expect(() => assertDbSeparateFromLogs(`${d}/state/team`, `${d}/logs`, plistB)).toThrow(/db_overlaps_sibling_sidecar:|results_overlaps_sibling_db:/);
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling plist with a whitespace <array > spelling still reserves its result store", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbarrayws-");
	try {
		// The sibling's ProgramArguments array uses the whitespace variant <array >: the argument vector is
		// unchanged, and its --db must still reserve <db>.results against other agents.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const sibDb = `${d}/state/a.db`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array >
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(sibDb)}</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		expect(() => assertDbSeparateFromLogs(`${sibDb}.results`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_results:");
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow(); // a separate database stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database on another agent's SQLite sidecar path is refused, in both directions", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsidecar-");
	try {
		// Agent A's database at /state/a.db runs in WAL mode: /state/a.db-wal, /state/a.db-shm and
		// /state/a.db-journal are SQLite's own files. Agent B must not use any of them as its database, and B's
		// own sidecars must not land on A's main file either.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const sibDb = `${d}/state/a.db`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>--db</string>
		<string>${xmlEsc(sibDb)}</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B's main file on A's WAL, SHM and journal paths.
		expect(() => assertDbSeparateFromLogs(`${sibDb}-wal`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${sibDb}-shm`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${sibDb}-journal`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		// The reverse direction: A configured at <B's db>-wal would reuse B's database pathname as A's WAL.
		const plistA2 = `${agents}/com.example.a2.plist`;
		writeFileSync(plistA2, plistAContent.replace("com.example.a",  "com.example.a2").replace(xmlEsc(sibDb),  xmlEsc(`${d}/state/b.db-wal`)));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		// A separate database stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a case-folded spelling of another agent's rotated log is refused on a case-insensitive volume", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbrotdcase-");
	try {
		// DAEMON.ERR.LOG.1 names the same rotated file as daemon.err.log.1 on a case-insensitive volume.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const logDirA = `${d}/logs-a`;
		mkdirSync(logDirA);
		writeFileSync(`${logDirA}/daemon.err.log.1`, ""); // rotated log (A still writes here)
		writeFileSync(`${logDirA}/daemon.err.log`, ""); // new file at original path
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>StandardOutPath</key>
	<string>${xmlEsc(logDirA)}/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(logDirA)}/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// Probe the volume itself: the upper-case spelling reaches the rotated file only when the volume folds
		// case (default APFS, Win32). On a case-sensitive volume the two names are distinct files and stay valid.
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })();
		if (ci) {
			expect(() => assertDbSeparateFromLogs(`${logDirA}/DAEMON.ERR.LOG.1`, `${d}/logs`, plistB)).toThrow("db_overlaps_rotated_log:");
		} else {
			expect(() => assertDbSeparateFromLogs(`${logDirA}/DAEMON.ERR.LOG.1`, `${d}/logs`, plistB)).not.toThrow();
		}
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow(); // a separate database stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a missing result directory under an unwritable database directory is refused", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // Windows has no POSIX modes; root bypasses them
	const d = mkdtempSync(tmpdir() + "/launchd-dbresultsmiss-");
	try {
		// The database and all three sidecars already exist, so a preflight that only checks them never reaches
		// the creation-access walk; with result externalisation enabled the daemon then cannot create
		// <db>.results at startup.
		writeFileSync(`${d}/fleet.db`, "");
		writeFileSync(`${d}/fleet.db-wal`, "");
		writeFileSync(`${d}/fleet.db-shm`, "");
		writeFileSync(`${d}/fleet.db-journal`, "");
		chmodSync(d, 0o500); // searchable, not writable: the store could not create <db>.results here
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).toThrow("db_dir_not_writable");
		chmodSync(d, 0o700);
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow(); // a missing result directory below a writable parent stays fine
		expect(existsSync(`${d}/fleet.db.results`)).toBe(false); // the check creates nothing
	} finally { chmodSync(d, 0o700); rmSync(d, { recursive: true, force: true }); }
});

test("a log directory below another label's absent plist slot is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbslot-");
	try {
		// $LaunchAgents/com.other.plist is absent. A log directory at or below it would be created as a
		// directory, blocking that label's later installation without any concurrent writer.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${agents}/com.other.plist/logs`, plistB)).toThrow("log_dir_overlaps_sibling_plist:com.other.plist");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${agents}/com.other.plist`, plistB)).toThrow("log_dir_overlaps_sibling_plist:com.other.plist");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow(); // an ordinary log directory stays valid
		expect(existsSync(`${agents}/com.other.plist`)).toBe(false); // the check creates nothing
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a writerless FIFO log reaches the regular-file refusal without being opened by the overlap check", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbfifo-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		writeFileSync(`${d}/daemon.out.log`, "");
		const made = Bun.spawnSync(["mkfifo", `${d}/daemon.err.log`]); // a writerless FIFO: opening it read-only blocks forever
		if (made.exitCode !== 0) throw new Error(`mkfifo failed (${made.exitCode}): ${made.stderr}`);
		// A blocking-open regression would freeze this runner thread, so the probes run in a child with a
		// parent-side watchdog, like the uninstall FIFO probe above.
		const probe = `import { assertDbSeparateFromLogs, checkLogFiles } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const d = ${JSON.stringify(d)};
let overlap = "pass", logs = "pass";
try { assertDbSeparateFromLogs(d + "/fleet.db", d); } catch (e) { overlap = String(e); }
try { checkLogFiles(d); } catch (e) { logs = String(e); }
console.log(JSON.stringify({ overlap, logs }));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let out = "";
		try {
			out = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("preflight blocked on a writerless FIFO log");
		const r = JSON.parse(out);
		expect(r.overlap).toBe("pass"); // the overlap check resolves the FIFO without opening it
		expect(r.logs).toContain("log_path_not_regular_file:daemon.err.log"); // the preflight then refuses it
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a writerless FIFO named by --log-dir is refused without being opened", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-fifodir-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		const fifo = `${d}/pipe`;
		const made = Bun.spawnSync(["mkfifo", fifo]);
		if (made.exitCode !== 0) throw new Error(`mkfifo failed (${made.exitCode}): ${made.stderr}`);
		const probe = `import { assertDbSeparateFromLogs, ensureDirWritable } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const d = ${JSON.stringify(d)}, fifo = ${JSON.stringify(fifo)};
const out = {};
for (const [name, fn] of [["leaf", () => assertDbSeparateFromLogs(d + "/fleet.db", fifo)], ["ancestor", () => assertDbSeparateFromLogs(d + "/fleet.db", fifo + "/sub")], ["setupLeaf", () => ensureDirWritable(fifo)], ["setupAncestor", () => ensureDirWritable(fifo + "/sub")]]) {
\ttry { fn(); out[name] = "pass"; } catch (e) { out[name] = String(e); }
}
console.log(JSON.stringify(out));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let out = "";
		try {
			out = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("preflight blocked on a writerless FIFO log directory");
		const r = JSON.parse(out);
		expect(r.leaf).toBe("pass"); // resolved without opening the FIFO
		expect(r.ancestor).toBe("pass"); // a FIFO ancestor of the log files too
		expect(r.setupLeaf).toContain("dir_not_directory"); // the directory setup refuses it
		expect(r.setupAncestor).toContain("dir_not_directory"); // and a FIFO above a missing part
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the database's WAL and shared-memory files are never one of the daemon's logs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbw-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		writeFileSync(`${d}/fleet.db-wal`, "");
		linkSync(`${d}/fleet.db-wal`, `${d}/daemon.out.log`);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d)).toThrow("db_overlaps_log:daemon.out.log"); // a hard link to the WAL is the database
		rmSync(`${d}/daemon.out.log`);
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			writeFileSync(`${d}/fleet.db-shm`, "");
			symlinkSync(`${d}/fleet.db-shm`, `${d}/daemon.out.log`);
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d)).toThrow("db_overlaps_log:daemon.out.log"); // a symlink to the shm is the database
			rmSync(`${d}/daemon.out.log`);
		}
		writeFileSync(`${d}/daemon.out.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d)).not.toThrow(); // a separate log is fine
		expect(() => assertDbSeparateFromLogs(`${d}/other.db`, d)).not.toThrow(); // and an unrelated database
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the daemon's logs never reach the managed plist", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logplist-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		writeFileSync(`${d}/x.plist`, plistFor("x"));
		writeFileSync(`${d}/daemon.err.log`, "");
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			symlinkSync(`${d}/x.plist`, `${d}/daemon.out.log`); // the log resolves to the plist
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d, `${d}/x.plist`)).toThrow("log_overlaps_plist:daemon.out.log");
			rmSync(`${d}/daemon.out.log`);
		}
		linkSync(`${d}/x.plist`, `${d}/daemon.out.log`); // a hard link shares the plist's inode
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d, `${d}/x.plist`)).toThrow("log_overlaps_plist:daemon.out.log");
		rmSync(`${d}/daemon.out.log`);
		writeFileSync(`${d}/daemon.out.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, d, `${d}/x.plist`)).not.toThrow(); // a separate log file stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("log setup never creates a database file's path as a directory through a '..' spelling", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbdotdot-");
	try {
		// fleet.db is missing; the log directory spelling walks up through it, and the planned mkdir would create it.
		// POSIX resolves ".." per component, so the walk passes through the missing file path; Windows folds ".."
		// lexically, so the same spelling creates only the folded directory and never the database path.
		if (process.platform !== "win32") {
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/fleet.db/../logs`)).toThrow("db_overlaps_log_dir");
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/fleet.db-wal/../logs`)).toThrow("db_overlaps_log_dir"); // the WAL path too
			// A symlinked ancestor (like macOS's /var -> /private/var) must not hide the match behind a spelling difference.
			mkdirSync(`${d}/real`);
			symlinkSync(`${d}/real`, `${d}/alias`);
			expect(() => assertDbSeparateFromLogs(`${d}/alias/fleet.db`, `${d}/alias/fleet.db/../logs`)).toThrow("db_overlaps_log_dir");
			// A ".." right of a symlinked component backs out of the symlink's target, not its name: mkdir on
			// "alias/../fleet.db" creates real/fleet.db. The lexical fold alone would compare "fleet.db" beside the alias.
			mkdirSync(`${d}/target/child`, { recursive: true });
			symlinkSync(`${d}/target/child`, `${d}/link`);
			expect(() => assertDbSeparateFromLogs(`${d}/target/fleet.db`, `${d}/link/../fleet.db/../logs`)).toThrow("db_overlaps_log_dir");
			// But the fold alone must never refuse a spelling whose creation reaches a DIFFERENT directory:
			// "link/../fleet.db" creates other/fleet.db, which conflicts with nothing beside the link.
			expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/link/../fleet.db/../logs`)).not.toThrow();
		}
		mkdirSync(`${d}/sub`);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/sub/../logs`)).not.toThrow(); // ".." through an existing directory is fine
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`)).not.toThrow(); // an ordinary spelling is fine
		expect(existsSync(`${d}/fleet.db`)).toBe(false); // the check creates nothing
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("log setup never creates the managed plist's path as a directory through a '..' spelling", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistdotdot-");
	try {
		mkdirSync(`${d}/LA`); // LaunchAgents exists, the plist does not
		const plist = `${d}/LA/x.plist`;
		// POSIX resolves ".." per component, so the planned-mkdir walk passes through the missing plist path and
		// mkdir would create it as a directory; every later install then rejects it. Windows folds ".." lexically
		// and creates only the folded directory, so the harmful creation is POSIX-only.
		if (process.platform !== "win32") {
			expect(() => assertDbSeparateFromLogs(`${d}/db/fleet.db`, `${d}/LA/x.plist/../logs`, plist)).toThrow("log_dir_overlaps_plist");
		}
		expect(() => assertDbSeparateFromLogs(`${d}/db/fleet.db`, `${d}/LA/logs`, plist)).not.toThrow(); // an ordinary sibling log directory stays valid
		expect(existsSync(plist)).toBe(false); // the check creates nothing
	} finally { rmSync(d, { recursive: true, force: true }); }
});


test("install refuses an existing database the daemon cannot write", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbusable-");
	try {
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow();
		if (process.platform !== "win32" && process.getuid?.() !== 0) { // Windows ignores mode bits; root bypasses them
			chmodSync(`${d}/fleet.db`, 0o444);
			expect(() => assertDbFilesUsable(`${d}/fleet.db`)).toThrow("db_not_writable"); // StoreCore opens the database read-write at startup
			chmodSync(`${d}/fleet.db`, 0o600);
			expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow();
		}
	} finally { try { chmodSync(`${d}/fleet.db`, 0o600); } catch { /* already gone */ } rmSync(d, { recursive: true, force: true }); }
});

test("install rejects a database layout the store cannot open", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dblayout-");
	try {
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow(); // all three missing: the store creates them
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow(); // a regular unshared file is fine
		mkdirSync(`${d}/fleet.db-wal`);
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).toThrow("db_not_regular_file"); // a directory sidecar: StoreCore refuses it
		rmSync(`${d}/fleet.db-wal`, { recursive: true });
		writeFileSync(`${d}/other.db`, "");
		linkSync(`${d}/other.db`, `${d}/fleet.db-shm`); // a separate source: the main database keeps one link, so only the sidecar's count can refuse
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).toThrow("db_not_regular_file"); // a hard-linked sidecar (nlink > 1): StoreCore refuses it
		rmSync(`${d}/fleet.db-shm`);
		rmSync(`${d}/other.db`);
		linkSync(`${d}/fleet.db`, `${d}/shared.db`);
		expect(() => assertDbFilesUsable(`${d}/shared.db`)).toThrow("db_not_regular_file"); // a hard-linked main file: StoreCore refuses it
		if (process.platform !== "win32") { // symlink creation needs privileges on Windows
			rmSync(`${d}/shared.db`);
			symlinkSync(`${d}/fleet.db`, `${d}/shared.db`);
			expect(() => assertDbFilesUsable(`${d}/shared.db`)).toThrow("db_not_regular_file"); // a symlinked main file: StoreCore refuses it
		}
		expect(existsSync(`${d}/fleet.db-wal`)).toBe(false); // the check creates nothing
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the database is never below a file that apply creates", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbbelow-");
	try {
		expect(() => assertDbSeparateFromLogs(`${d}/logs/daemon.out.log/fleet.db`, `${d}/logs`)).toThrow("db_overlaps_log:daemon.out.log");
		expect(() => assertDbSeparateFromLogs(`${d}/logs/daemon.err.log/fleet.db`, `${d}/logs`)).toThrow("db_overlaps_log:daemon.err.log");
		expect(() => assertDbSeparateFromLogs(`${d}/LA/x.plist/fleet.db`, `${d}/logs2`, `${d}/LA/x.plist`)).toThrow("db_overlaps_plist");
		expect(() => assertDbSeparateFromLogs(`${d}/lockdir/launchd-apply.lock/fleet.db`, `${d}/logs2`, undefined, `${d}/lockdir/launchd-apply.lock`)).toThrow("db_overlaps_apply_lock");
		expect(() => assertDbSeparateFromLogs(`${d}/logs/fleet.db`, `${d}/logs`)).not.toThrow(); // a database in the log directory stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a case-folded spelling through a missing component still names the database on a case-insensitive volume", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbcase-");
	try {
		writeFileSync(`${d}/DAEMON.OUT.LOG`, "x"); // the database, in upper case
		// Probe the volume itself: a case-swapped spelling of the directory reaches it only when the volume folds
		// case (default APFS, Win32). On a case-sensitive volume the two names are distinct files and stay valid.
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })(); // looked up inside the fixture directory, which is what the volume's rule decides
		if (ci) {
			// "new" is missing, so no inode can prove the identity; the volume's name rules must decide.
			expect(() => assertDbSeparateFromLogs(`${d}/DAEMON.OUT.LOG`, `${d}/new/..`)).toThrow("db_overlaps_log:daemon.out.log");
		} else {
			expect(() => assertDbSeparateFromLogs(`${d}/DAEMON.OUT.LOG`, `${d}/new/..`)).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a missing database under an uncreatable directory is refused", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // Windows has no POSIX modes; root bypasses them
	const d = mkdtempSync(tmpdir() + "/launchd-dbperm-");
	try {
		writeFileSync(`${d}/afile`, "");
		expect(() => assertDbFilesUsable(`${d}/afile/fleet.db`)).toThrow("db_dir_not_creatable"); // a file sits where a parent directory must be
		mkdirSync(`${d}/ro`);
		chmodSync(`${d}/ro`, 0o500); // searchable, not writable: the store could not create the database here
		expect(() => assertDbFilesUsable(`${d}/ro/fleet.db`)).toThrow("db_dir_not_writable");
		chmodSync(`${d}/ro`, 0o700);
		expect(() => assertDbFilesUsable(`${d}/ro/fleet.db`)).not.toThrow(); // a missing database below a writable parent stays fine
		expect(existsSync(`${d}/ro/fleet.db`)).toBe(false); // the check creates nothing
	} finally { if (existsSync(`${d}/ro`)) chmodSync(`${d}/ro`, 0o700); rmSync(d, { recursive: true, force: true }); }
});

test("an upper-cased log spelling through a missing component names the database on a case-insensitive volume", () => {
	// mkdtemp's random suffix can contain uppercase, and the probe this regresses against only missed
	// all-lowercase names: pick a deterministic lowercase name so the old probe misses here every time.
	const d = join(tmpdir(), `launchd-casefold-${process.pid}-${Date.now().toString(36)}`);
	mkdirSync(d); // non-recursive: an existing entry must fail here rather than merge with a leftover fixture
	try {
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })(); // looked up inside the fixture directory, which is what the volume's rule decides
		if (ci) {
			expect(() => assertDbSeparateFromLogs(`${d}/DAEMON.OUT.LOG`, `${d}/new/..`)).toThrow("db_overlaps_log:daemon.out.log");
		} else {
			expect(() => assertDbSeparateFromLogs(`${d}/DAEMON.OUT.LOG`, `${d}/new/..`)).not.toThrow(); // distinct names on a case-sensitive volume stay valid
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("normalization-folded spellings through a missing component still name the database on APFS", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbnorm-");
	try {
		mkdirSync(`${d}/café`); // present in NFD; the database and "new" are both absent
		const db = `${d}/café/daemon.out.log`;
		const logDir = `${d}/new/../café`; // the NFC spelling, through a missing component
		// APFS and HFS+ compare names normalization-insensitively on every volume; probe the volume too so a
		// normalization-sensitive volume (Linux ext4) keeps the names distinct and valid.
		const ni = (() => { try { return statSync(`${d}/café`).ino === statSync(`${d}/café`).ino; } catch { return false; } })();
		if (process.platform === "darwin" || ni) {
			expect(() => assertDbSeparateFromLogs(db, logDir)).toThrow("db_overlaps_log:daemon.out.log");
		} else {
			expect(() => assertDbSeparateFromLogs(db, logDir)).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the database is never the apply lock or a directory its setup creates", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dblock-");
	try {
		const lockDir = join(d, "Library", "Application Support", "gjc-fleet"); // missing, like a fresh home
		const lock = `${lockDir}/launchd-apply.lock`;
		expect(() => assertDbSeparateFromLogs(lock, `${d}/logs`, undefined, lock)).toThrow("db_overlaps_apply_lock"); // the lock file itself
		expect(() => assertDbSeparateFromLogs(lockDir, `${d}/logs`, undefined, lock)).toThrow("db_overlaps_lock_dir"); // the directory lock setup creates
		expect(() => assertDbSeparateFromLogs(join(d, "Library"), `${d}/logs`, undefined, lock)).toThrow("db_overlaps_lock_dir"); // a missing ancestor above it
		expect(() => assertDbSeparateFromLogs(`${lockDir}/fleet.db`, `${d}/logs`, undefined, lock)).not.toThrow(); // a database file beneath it stays valid
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, undefined, lock)).not.toThrow(); // a separate database is fine
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("directory setup repairs permissions even when the umask strips every bit", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // Windows has no POSIX modes; root bypasses them
	const d = mkdtempSync(tmpdir() + "/launchd-umask0-");
	try {
		const target = join(d, "a", "b");
		const old = process.umask(0o777); // every new entry starts as mode 0000
		try { ensureDirWritable(target, 0o700); } finally { process.umask(old); }
		expect(statSync(target).mode & 0o777).toBe(0o700); // the leaf got its mode despite starting unreadable
		expect(statSync(join(d, "a")).mode & 0o777).toBe(0o755);
		ensureDirWritable(target, 0o700); // a retry over existing directories still works
		expect(statSync(target).mode & 0o777).toBe(0o700);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an existing directory reached through a symlink is never chmodded", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // symlink creation needs privileges on Windows; root bypasses modes
	const d = mkdtempSync(tmpdir() + "/launchd-swapdir-");
	try {
		const victim = join(d, "victim");
		mkdirSync(victim); chmodSync(victim, 0o755);
		symlinkSync(victim, join(d, "leaf"));
		// The path already resolves to a directory, so setup creates and changes nothing. There is no post-creation
		// chmod at all (the mode is set atomically by mkdir), so no swapped-in path can ever receive one.
		ensureDirWritable(join(d, "leaf"), 0o700);
		expect(statSync(victim).mode & 0o777).toBe(0o755); // never touched
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling's relative log path resolves against its WorkingDirectory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibrellog-");
	try {
		// Sibling A has WorkingDirectory /work and a relative StandardErrorPath logs/err.log.
		// launchd opens it as /work/logs/err.log. B must not put its database there.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/work/logs`, { recursive: true });
		writeFileSync(`${d}/work/logs/err.log`, "");
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>WorkingDirectory</key>
	<string>${xmlEsc(d)}/work</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>logs/out.log</string>
	<key>StandardErrorPath</key>
	<string>logs/err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B's database at the sibling's resolved log path must be refused.
		expect(() => assertDbSeparateFromLogs(`${d}/work/logs/err.log`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_log:");
		// A database elsewhere stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a non-Fleet sibling does not reserve the default database path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-nonfleet-");
	try {
		// A sibling whose ProgramArguments does not invoke the Fleet daemon (e.g., /bin/echo hello)
		// has no Fleet database. The default .local/fleet.sqlite inference must not fire.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/work/.local`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>WorkingDirectory</key>
	<string>${xmlEsc(d)}/work</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/echo</string>
		<string>hello</string>
	</array>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B's database at the would-be-default path is fine: the sibling is not a Fleet daemon.
		writeFileSync(`${d}/work/.local/fleet.sqlite`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/work/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a Fleet sibling without --db reserves the default database path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-fleetnodb-");
	try {
		// Control for the non-Fleet test: a sibling whose ProgramArguments invokes the Fleet daemon
		// but omits --db defaults to .local/fleet.sqlite under its WorkingDirectory. A new install must
		// refuse to use that path.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/work/.local`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>WorkingDirectory</key>
	<string>${xmlEsc(d)}/work</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>daemon</string>
		<string>run</string>
	</array>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// The sibling's default .local/fleet.sqlite reserves that path.
		expect(() => assertDbSeparateFromLogs(`${d}/work/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a planned log directory on a sibling's result store is refused", () => {
	if (process.platform === "win32") return; // Win32 folds ".." lexically, so the intermediate dir is never created
	const d = mkdtempSync(tmpdir() + "/launchd-sibresultsdir-");
	try {
		// Sibling A has --db /state/a.db. Its result store is /state/a.db.results.
		// B's log dir must not create a directory on that path (e.g., via a ".." spelling).
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/state`, { recursive: true });
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>--db</string>
		<string>${xmlEsc(d)}/state/a.db</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		writeFileSync(`${d}/fleet.db`, "");
		// A log dir whose planned mkdir would land on the sibling's result store must be refused.
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/state/a.db.results/../logs-b`, plistB)).toThrow("log_dir_overlaps_sibling_sidecar");
		// A direct log directory stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling log path that names the managed plist is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-siblogplist-");
	try {
		// A sibling's StandardErrorPath names the new agent's plist. launchd would append the sibling's
		// stderr to the plist file, damaging it for the next install or uninstall.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardOutPath</key>
	<string>${xmlEsc(d)}/logs-a/daemon.out.log</string>
	<key>StandardErrorPath</key>
	<string>${xmlEsc(plistB)}</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).toThrow("sibling_log_overlaps_plist:");
		// A separate sibling log stays valid.
		const plistAContent2 = plistAContent.replace(`<string>${xmlEsc(plistB)}</string>`, () => `<string>${xmlEsc(d)}/logs-a/daemon.err.log</string>`);
		writeFileSync(plistA, plistAContent2);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a sibling log path with a letter-colon prefix resolves from WorkingDirectory", () => {
	if (process.platform === "win32") return; // Windows does not allow : in a directory name
	const d = mkdtempSync(tmpdir() + "/launchd-lettercolon-");
	try {
		// A relative sibling log path like l:ogs/err.log is not a Windows drive path on macOS.
		// It must resolve against the sibling's WorkingDirectory, not the installer's CWD.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/work/l:ogs`, { recursive: true });
		writeFileSync(`${d}/work/l:ogs/err.log`, "");
		const plistAContent = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.example.a</string>
	<key>WorkingDirectory</key>
	<string>${xmlEsc(d)}/work</string>
	<key>ProgramArguments</key>
	<array>
		<string>/usr/local/bin/bun</string>
		<string>${xmlEsc(d)}/work/src/cli.ts</string>
		<string>daemon</string>
		<string>run</string>
	</array>
	<key>StandardErrorPath</key>
	<string>l:ogs/err.log</string>
</dict>
</plist>`;
		writeFileSync(plistA, plistAContent);
		// B's database at the sibling's resolved log path must be refused.
		expect(() => assertDbSeparateFromLogs(`${d}/work/l:ogs/err.log`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_log:");
		// A database elsewhere stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database at another label's plist slot is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbplistslot-");
	try {
		// Installing with --db "$LaunchAgents/b.plist" would block a later install of b.
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// B's database must not be another label's plist slot.
		expect(() => assertDbSeparateFromLogs(`${agents}/com.other.plist`, `${d}/logs`, plistB)).toThrow("db_overlaps_sibling_plist:");
		// A distinct filename stays valid.
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an unrelated SQLite database is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unrelateddb-");
	try {
		// An operator-owned SQLite file with a notes table passes file property checks but is not a
		// Fleet database. StoreCore would reject it at startup.
		const { Database } = require("bun:sqlite");
		const dbPath = `${d}/notes.db`;
		const db = new Database(dbPath);
		try { db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)"); } finally { db.close(); }
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_unrelated_sqlite");
		// A missing path is fine.
		expect(() => assertDbFilesUsable(`${d}/fleet.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a plain-text file at --db is refused as not a database", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-notsql-");
	try {
		// A writable plain-text file passes fs property checks, but SQLite confirms it is not a
		// database. Install must refuse before publishing the plist.
		const dbPath = `${d}/fleet.db`;
		writeFileSync(dbPath, "not a sqlite database");
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_not_sqlite:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a SQLite database with an unsupported user_version is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-badver-");
	try {
		const { Database } = require("bun:sqlite");
		// user_version 4 is not a known Fleet format.
		const dbPath = `${d}/v4.db`;
		const db = new Database(dbPath);
		try { db.exec("PRAGMA user_version = 4; PRAGMA application_id = 1195789396; CREATE TABLE nodes (id TEXT)"); } finally { db.close(); } // GFLT aid
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_unrelated_sqlite");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("ladder v3 without the fence table is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-nofence-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		// Start from a valid v3 database (the positive test's fixture) so the fence table is the ONLY missing schema element.
		const good = `${d}/v3.db`;
		const store = new FleetStore(good, 2);
		store.enableResultStore({ actor: "test", reason: "install preflight fixture" });
		const task = store.submit({ schemaVersion: 1, key: "k", caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "p", required: {} });
		const writer = new Database(good);
		writer.query("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify({ ...task, resultManifest: { patch: "x".repeat(5000) } }), task.id);
		writer.close();
		store.migrateResults(true);
		store.close();
		const probe = new Database(good, { readonly: true });
		try { expect(probe.query("PRAGMA user_version").get()).toEqual({ user_version: 3 }); } finally { probe.close(); }
		// The unchanged v3 database stays the passing control.
		expect(() => assertDbFilesUsable(good)).not.toThrow();
		// Removing ONLY the fence table makes it invalid per StoreCore inspectFormat.
		const noFence = `${d}/v3nofence.db`;
		copyFileSync(good, noFence);
		const w = new Database(noFence);
		try {
			w.run("PRAGMA foreign_keys = OFF");
			w.run("DROP TABLE fleet_features");
		} finally { w.close(); } // close on a fixture SQL failure too, or the cleanup below deletes an open database
		expect(() => assertDbFilesUsable(noFence)).toThrow("db_unrelated_sqlite");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a versioned database whose tables lack a startup DDL column is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-nocol-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		// A complete v2 database stays the passing control: every required table AND column is present.
		const good = `${d}/v2.db`;
		const store = new FleetStore(good, 2);
		store.close();
		expect(() => assertDbFilesUsable(good)).not.toThrow();
		// Removing ONLY audit.kind leaves every required table in place, but StoreCore's startup index on
		// audit(kind) cannot be created (src/store/core.ts:227): the daemon would fail on every start.
		const broken = `${d}/v2nocol.db`;
		copyFileSync(good, broken);
		const w = new Database(broken);
		try {
			w.run("DROP INDEX IF EXISTS audit_global_kind");
			w.run("ALTER TABLE audit DROP COLUMN kind");
		} finally { w.close(); } // close on a fixture SQL failure too, or the cleanup below deletes an open database
		expect(() => assertDbFilesUsable(broken)).toThrow("db_missing_column:audit.kind");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a version-zero database with a view that blocks a startup table is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-blockview-");
	try {
		const { Database } = require("bun:sqlite");
		// user_version=0, application_id=0, no tables: the file looks fresh, but CREATE TABLE IF NOT EXISTS
		// tasks leaves the view in place and the startup trigger over it fails on every start.
		const dbPath = `${d}/v0view.db`;
		const db = new Database(dbPath);
		try { db.exec("CREATE VIEW tasks AS SELECT 1 AS id"); } finally { db.close(); }
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_blocking_view:tasks");
		// A view that blocks nothing stays valid, like an empty database.
		const okPath = `${d}/v0ok.db`;
		const ok = new Database(okPath);
		try { ok.exec("CREATE VIEW scratch AS SELECT 1 AS id"); } finally { ok.close(); }
		expect(() => assertDbFilesUsable(okPath)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a version-zero database with an index that blocks a startup table is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-blockidx-");
	try {
		const { Database } = require("bun:sqlite");
		// Indexes share the schema namespace with tables and views: CREATE TABLE IF NOT EXISTS tasks fails
		// with "there is already an index named tasks" even though the file carries no table or view of that
		// name, and the store rolls back on every start.
		const dbPath = `${d}/v0idx.db`;
		const db = new Database(dbPath);
		try { db.exec("CREATE TABLE node_health_rows (id TEXT)"); db.exec("CREATE INDEX tasks ON node_health_rows (id)"); } finally { db.close(); }
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_blocking_index:tasks");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a version-zero database is refused on a blocking name under another case or on the startup index name", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-blockcase-");
	try {
		const { Database } = require("bun:sqlite");
		// SQLite folds identifier names ASCII case-insensitively: a view named TASKS still blocks
		// CREATE TABLE IF NOT EXISTS tasks.
		const withDb = (path: string, setup: (db: InstanceType<typeof Database>) => void): void => {
			// Close even when a setup statement throws: an open handle makes the directory removal fail on
			// Windows and hides the original SQL error behind the cleanup error.
			const db = new Database(path);
			try { setup(db); } finally { db.close(); }
		};
		const casePath = `${d}/v0case.db`;
		withDb(casePath, (db) => db.exec("CREATE VIEW TASKS AS SELECT 1 AS data"));
		expect(() => assertDbFilesUsable(casePath)).toThrow("db_blocking_view:TASKS");
		// Startup also runs CREATE INDEX IF NOT EXISTS audit_global_kind: a view occupying that name blocks it.
		const idxPath = `${d}/v0idxname.db`;
		withDb(idxPath, (db) => db.exec("CREATE VIEW audit_global_kind AS SELECT 1 AS kind"));
		expect(() => assertDbFilesUsable(idxPath)).toThrow("db_blocking_view:audit_global_kind");
		// An INDEX named audit_global_kind blocks nothing: startup's CREATE INDEX IF NOT EXISTS
		// audit_global_kind skips an existing index of that name (verified against bun:sqlite), so the
		// database stays installable.
		const okIdx = `${d}/v0okidx.db`;
		withDb(okIdx, (db) => db.exec("CREATE TABLE node_health_rows (id TEXT);CREATE INDEX audit_global_kind ON node_health_rows (id)"));
		expect(() => assertDbFilesUsable(okIdx)).not.toThrow();
		// An unrelated view stays valid.
		const okPath = `${d}/v0ok.db`;
		withDb(okPath, (db) => db.exec("CREATE VIEW scratch AS SELECT 1 AS id"));
		expect(() => assertDbFilesUsable(okPath)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a valid Fleet database passes the format preflight", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-validfleet-");
	try {
		// Build the fixture through the store's own open path: a fresh v2 database, then the supported
		// feature-enablement path and a real migration so user_version actually reaches 3.
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const v2Path = `${d}/fleet-v2.db`;
		const plain = new FleetStore(v2Path, 2);
		plain.close();
		expect(() => assertDbFilesUsable(v2Path)).not.toThrow(); // v2 control
		const dbPath = `${d}/fleet.db`;
		const store = new FleetStore(dbPath, 2);
		// Both handles close on every outcome: a failure here must not hold the file open into the probe or
		// the fixture cleanup (Windows would fail the delete and hide the original error).
		try {
			store.enableResultStore({ actor: "test", reason: "install preflight fixture" });
			// enableResultStore alone keeps user_version at 2: the v2 -> v3 step commits with the first
			// externalised row. Write an inline manifest as an older build would have, then migrate it.
			const task = store.submit({ schemaVersion: 1, key: "k", caller: "test", repoId: "repo", baseCommit: "a".repeat(40), prompt: "p", required: {} });
			const writer = new Database(dbPath);
			try {
				writer.query("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify({ ...task, resultManifest: { patch: "x".repeat(5000) } }), task.id);
			} finally { writer.close(); } // the writer closes before the migration opens its write transaction
			store.migrateResults(true);
		} finally { store.close(); }
		const probe = new Database(dbPath, { readonly: true });
		try { expect(probe.query("PRAGMA user_version").get()).toEqual({ user_version: 3 }); } finally { probe.close(); }
		expect(() => assertDbFilesUsable(dbPath)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an unlistable source tree refuses the log scan", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unlistable-");
	try {
		mkdirSync(`${d}/src`); writeFileSync(`${d}/src/cli.ts`, "// entry\n");
		mkdirSync(`${d}/logs`); writeFileSync(`${d}/logs/daemon.out.log`, "");
		// A readdir failure is an incomplete scan, not a verified non-match.
		const failing = (p: string) => { if (p === `${d}/src`) { const e = new Error("denied") as NodeJS.ErrnoException; e.code = "EACCES"; throw e; } return readdirSync(p); };
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`], undefined, { readdirSync: failing as typeof readdirSync })).toThrow("tree_not_listable:");
		// A missing tree has no aliases and stays a non-match.
		expect(sharesInode(`${d}/missing`, statSync(`${d}/logs/daemon.out.log`))).toBe(false);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an unlistable LaunchAgents directory refuses the sibling scan", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-agentsunlist-");
	const agents = `${d}/Library/LaunchAgents`;
	try {
		// Searchable but not listable (x without r): sibling plists cannot be scanned.
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/other.plist`, "<plist/>");
		chmodSync(agents, 0o300);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs`, `${agents}/com.gjc.fleet.daemon.plist`)).toThrow("agents_dir_not_listable:");
	} finally { chmodSync(agents, 0o700); rmSync(d, { recursive: true, force: true }); }
});

test("a fresh database hiding a user table behind the sqlite_ LIKE pattern is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sqliteglob-");
	try {
		const { Database } = require("bun:sqlite");
		// In SQL LIKE, _ matches any one character: NOT LIKE 'sqlite_%' also hides a user table named
		// sqliteNotes, which would leave an unrelated database looking empty.
		const dbPath = `${d}/sneaky.db`;
		const db = new Database(dbPath);
		try { db.exec("CREATE TABLE sqliteNotes (id INTEGER PRIMARY KEY)"); } finally { db.close(); }
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_unrelated_sqlite");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database stored under a different cap is refused, and matching cap passes", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cap-");
	try {
		const { FleetStore } = require("../src/store");
		// fleet_meta.global_cap is 5; the agent starts with the default cap 2 unless --cap is given, and
		// FleetStore would throw SCHEMA_VERSION on every start.
		const dbPath = `${d}/fleet.db`;
		const store = new FleetStore(dbPath, 5);
		store.close();
		expect(() => assertDbFilesUsable(dbPath)).toThrow("db_cap_mismatch:stored=5,requested=2");
		expect(() => assertDbFilesUsable(dbPath, 5)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a non-default cap is passed through to the agent arguments", async () => {
	const plist = renderPlist({ ...options, cap: 5 });
	const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)![1]!;
	expect([...args.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])).toEqual(["/opt/homebrew/bin/bun", "/srv/fleet/src/cli.ts", "--db", "/srv/fleet/.local/fleet.sqlite", "--cap", "5", "daemon", "run"]);
	// The default cap keeps the historical argument vector.
	const def = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(renderPlist(options))![1]!;
	expect([...def.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])).toEqual(["/opt/homebrew/bin/bun", "/srv/fleet/src/cli.ts", "--db", "/srv/fleet/.local/fleet.sqlite", "daemon", "run"]);
	expect(() => renderPlist({ ...options, cap: 0 })).toThrow("cap_must_be_a_positive_integer");
	expect(() => renderPlist({ ...options, cap: 1.5 })).toThrow("cap_must_be_a_positive_integer");
	if (process.platform !== "win32") {
		// The CLI passes --cap through to the rendered arguments as well (main() must not drop it).
		const home = mkdtempSync(tmpdir() + "/launchd-caprender-");
		try {
			const proc = Bun.spawn([process.execPath, "scripts/launchd-daemon.ts", "render", "--bun", "/b", "--repo", "/r", "--db", "/d", "--cap", "5"], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" });
			expect(await proc.exited).toBe(0);
			const out = await new Response(proc.stdout).text();
			const cliArgs = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(out)![1]!;
			expect([...cliArgs.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])).toEqual(["/b", "/r/src/cli.ts", "--db", "/d", "--cap", "5", "daemon", "run"]);
		} finally { rmSync(home, { recursive: true, force: true }); }
	}
});

test.skipIf(process.platform === "win32")("a sibling --db with a letter-colon prefix resolves from its WorkingDirectory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbcolon-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/work`, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/work</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>x:live.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		const plistB = `${agents}/com.example.b.plist`;
		// x:live.db is relative on macOS: the sibling really uses <work>/x:live.db.
		expect(() => assertDbSeparateFromLogs(`${d}/work/x:live.db`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/work/x:live.db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an unlistable symlinked source directory refuses the log scan", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-symunlist-");
	try {
		mkdirSync(`${d}/checkout/store`, { recursive: true }); writeFileSync(`${d}/checkout/store/core.ts`, "//\n");
		mkdirSync(`${d}/src`); symlinkSync(`${d}/checkout/store`, `${d}/src/store`);
		mkdirSync(`${d}/logs`); writeFileSync(`${d}/logs/daemon.out.log`, "");
		const failing = (p: string) => { if (p.endsWith("/store")) { const e = new Error("denied") as NodeJS.ErrnoException; e.code = "EACCES"; throw e; } return readdirSync(p); };
		expect(() => checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`], undefined, { readdirSync: failing as typeof readdirSync })).toThrow("tree_not_listable:");
		// A readable symlinked directory without a match still passes.
		checkLogFiles(`${d}/logs`, [], undefined, [`${d}/src`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("siblingEntrypoints returns other Fleet agents' entrypoints and checkLogFiles protects them", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibentry-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/a/src`, { recursive: true }); writeFileSync(`${d}/a/src/cli.ts`, "// a\n");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/a/src/cli.ts</string><string>daemon</string><string>run</string></array></dict></plist>`);
		writeFileSync(`${agents}/com.example.other.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.other</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>/x/cli.ts</string></array></dict></plist>`);
		const entries = siblingEntrypoints(`${agents}/com.example.b.plist`);
		expect(entries).toEqual([`${d}/a/src/cli.ts`]);
		mkdirSync(`${d}/logs`); linkSync(`${d}/a/src/cli.ts`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, entries)).toThrow("log_path_is_entrypoint:daemon.out.log");
		rmSync(`${d}/logs/daemon.out.log`); writeFileSync(`${d}/logs/daemon.out.log`, "");
		checkLogFiles(`${d}/logs`, entries);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory shared with a sibling agent is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sharedlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/logs-a`); writeFileSync(`${d}/logs-a/daemon.out.log`, "");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/daemon.out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/daemon.err.log</string></dict></plist>`);
		const plistB = `${agents}/com.example.b.plist`;
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-a`, plistB)).toThrow("log_shared_with_sibling:");
		// A hard link to the sibling's log is the same file by inode.
		mkdirSync(`${d}/logs-b`); linkSync(`${d}/logs-a/daemon.out.log`, `${d}/logs-b/daemon.out.log`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("log_shared_with_sibling:");
		// Separate logs stay valid.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-c`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("install log protection covers each sibling's executable, entrypoint and source tree", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibprot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/a/src`, { recursive: true }); mkdirSync(`${d}/abin`);
		writeFileSync(`${d}/a/src/cli.ts`, "//\n"); writeFileSync(`${d}/a/src/daemon.ts`, "//\n"); writeFileSync(`${d}/abin/bun`, "#!/bin/sh\n");
		mkdirSync(`${d}/b/src`, { recursive: true }); writeFileSync(`${d}/b/src/cli.ts`, "//\n"); writeFileSync(`${d}/bbin-bun`, "#!/bin/sh\n");
		// A's plist runs a bare "cli.ts" from its src directory with its own Bun.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/a/src</string><key>ProgramArguments</key><array><string>${xmlEsc(d)}/abin/bun</string><string>cli.ts</string><string>daemon</string><string>run</string></array></dict></plist>`);
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`);
		mkdirSync(`${d}/logs`);
		const check = () => checkLogFiles(`${d}/logs`, prot.protectedPaths, undefined, prot.protectedTrees);
		// A separate log passes.
		writeFileSync(`${d}/logs/daemon.out.log`, ""); check();
		// A hard link to A's executable, entrypoint or another A module is refused.
		for (const target of [`${d}/abin/bun`, `${d}/a/src/cli.ts`, `${d}/a/src/daemon.ts`]) {
			rmSync(`${d}/logs/daemon.out.log`); linkSync(target, `${d}/logs/daemon.out.log`);
			expect(check).toThrow("log_path_is_entrypoint:daemon.out.log");
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's Program key is protected beside ProgramArguments[0]", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibprogram-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/a/src`, { recursive: true }); writeFileSync(`${d}/a/src/cli.ts`, "//\n");
		writeFileSync(`${d}/real-bun`, "#!/bin/sh\n"); writeFileSync(`${d}/other-bun`, "#!/bin/sh\n");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>Program</key><string>${xmlEsc(d)}/real-bun</string><key>ProgramArguments</key><array><string>${xmlEsc(d)}/other-bun</string><string>${xmlEsc(d)}/a/src/cli.ts</string><string>daemon</string><string>run</string></array></dict></plist>`);
		const prot = installLogProtection({ bun: `${d}/mybun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`);
		expect(prot.protectedPaths).toContain(`${d}/real-bun`);
		expect(prot.protectedPaths).toContain(`${d}/other-bun`);
		mkdirSync(`${d}/logs`); linkSync(`${d}/real-bun`, `${d}/logs/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs`, prot.protectedPaths, undefined, prot.protectedTrees)).toThrow("log_path_is_entrypoint:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the new plist path is refused when it is a sibling's database or sidecar", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistsibdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(plistB)}</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("plist_overlaps_sibling_db:");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the new plist path is refused when it would sit above a sibling's database", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistabove-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// A's database lives below the path where B's plist would be created as a file.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(plistB)}/state/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("plist_overlaps_sibling_db:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the file checks leave a WAL database's sidecars alone until the format probe runs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-walprobe-");
	try {
		const { FleetStore } = require("../src/store");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 2).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		assertDbFilesUsable(p, 2, false);
		expect(existsSync(`${p}-wal`) || existsSync(`${p}-shm`)).toBe(false);
		assertDbFormatUsable(p, 2); // the probe itself is still available and accepts a valid database
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an overlap refusal never reaches the SQLite probe, a clean destination does", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-preflight-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(plistB)}/state/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		let probed = 0;
		const probe = () => { probed++; };
		const lock = `${d}/lock/launchd-apply.lock`;
		expect(() => installDbPreflight({ db: `${d}/b.db`, cap: 2, logDir: `${d}/logs-b` }, plistB, lock, probe, NO_SERVICE)).toThrow(/plist_overlaps_sibling_db:/);
		expect(probed).toBe(0);
		expect(() => installDbPreflight({ db: `${d}/clean/b.db`, cap: 2, logDir: `${d}/logs-b` }, `${agents}/com.example.c.plist`, lock, probe, NO_SERVICE)).not.toThrow();
		expect(probed).toBe(1);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a nested endpoint path is not taken as the loaded plist path", () => {
	expect(loadedServicePath("gui/501/x = {\n\tendpoints = {\n\t\tpath = /nested\n\t}\n}\n")).toBeUndefined();
});

test.skipIf(process.platform === "win32")("lock setup is refused where it would occupy a sibling's database, but not when the database sits inside the lock directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const lock = `${d}/Support/launchd-apply.lock`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/Support</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock)).toThrow("sibling_db_overlaps_lock_dir");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/Support/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("case folding maps final sigma to sigma and lowercases ASCII", () => {
	expect(foldCase("\u03c2.db")).toBe(foldCase("\u03c3.db"));
	expect(foldCase("A.DB")).toBe("a.db");
});

test.skipIf(process.platform === "win32")("a sibling database below the lock file is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockbelow-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const lock = `${d}/Support/launchd-apply.lock`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/Support/launchd-apply.lock/state/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, `${agents}/com.example.b.plist`, lock)).toThrow("sibling_db_overlaps_lock_dir");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall's lock setup is checked against sibling storage before anything is created", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-uninstlock-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const lock = `${d}/Support/launchd-apply.lock`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/Support/launchd-apply.lock/state/a.db</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).toThrow("sibling_db_overlaps_lock_dir");
		expect(existsSync(`${d}/Support`)).toBe(false);
		rmSync(`${agents}/com.example.a.plist`);
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// No service is registered: path-conflict tests must not depend on (or wait for) the host's launchctl.
const NO_SERVICE = () => ({ status: 113, stdout: "" });
const xmlEsc = (x: string) => x.replace(/&/g,  "&amp;").replace(/</g,  "&lt;").replace(/>/g,  "&gt;");
const sibPlist = (label: string, db: string, out: string, err: string, d: string) => `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>${xmlEsc(label)}</string>
	<key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(db)}</string><string>daemon</string><string>run</string></array>
	<key>StandardOutPath</key><string>${xmlEsc(out)}</string>
	<key>StandardErrorPath</key><string>${xmlEsc(err)}</string>
</dict></plist>`;

test.skipIf(process.platform === "win32")("a new log file that is an ancestor of a sibling's log path is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logancestor-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-b/daemon.out.log/archive/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("log_overlaps_sibling_log_dir:");
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-b/other.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall is not blocked by a sibling log that names the plist being removed", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-uninstlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, "x");
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, plistB, d));
		expect(() => assertLockClearOfSiblings(`${d}/Support/launchd-apply.lock`, plistB, NO_SERVICE)).not.toThrow();
		// the storage rules still apply
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/Support`, `${d}/logs-a/out.log`, plistB, d));
		expect(() => assertLockClearOfSiblings(`${d}/Support/launchd-apply.lock`, plistB, NO_SERVICE)).toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the sibling's loaded plist path decides whether the SQLite probe is reached", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedpath-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const o = { db: `${d}/clean/b.db`, cap: 2, logDir: `${d}/logs-b` };
		const lock = `${d}/lock/launchd-apply.lock`;
		const plistB = `${agents}/com.example.b.plist`;
		let probed = 0;
		const probe = () => { probed++; };
		const loaded = (path?: string) => (label: string) => { if (label === "com.example.b") return { status: 113, stdout: "" }; expect(label).toBe("com.example.a"); return { status: 0, stdout: path === undefined ? "gui/501/x = {\n\tstate = running\n}\n" : `gui/501/x = {\n\tpath = ${path}\n}\n` }; };
		expect(() => installDbPreflight(o, plistB, lock, probe, loaded(`${d}/elsewhere.plist`))).toThrow("sibling_plist_changed:com.example.a");
		expect(() => installDbPreflight(o, plistB, lock, probe, (label: string) => { if (label === "com.example.b") return { status: 113, stdout: "" }; expect(label).toBe("com.example.a"); return { status: 1, stdout: "" }; })).toThrow("sibling_state_unclear:com.example.a");
		expect(() => installDbPreflight(o, plistB, lock, probe, loaded())).toThrow("sibling_state_unclear:com.example.a");
		expect(probed).toBe(0);
		// The passing control carries a complete loaded Fleet definition with an absolute --db: preflight advances
		// only after it can account for both the on-disk and the loaded destinations, not just a matching path.
		// Fixed, glob-free absolute paths for the simulated entrypoint and database: the test never opens
		// them, and a TMPDIR with glob characters (Fleet [QA]) must not trip the loaded-arguments glob guard.
		const loadedFull = (label: string) => { if (label === "com.example.b") return { status: 113, stdout: "" }; expect(label).toBe("com.example.a"); return { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-sibling/work/src/cli.ts\n\t\t--db\n\t\t/fleet-sibling/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }; };
		expect(() => installDbPreflight(o, plistB, lock, probe, loadedFull)).not.toThrow();
		expect(probed).toBe(1);
		expect(() => installDbPreflight(o, plistB, lock, probe, (label: string) => { if (label === "com.example.b") return { status: 113, stdout: "" }; expect(label).toBe("com.example.a"); return { status: 113, stdout: "" }; })).not.toThrow(); // confirmed absence
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("lock setup is refused where it would occupy a sibling's log path, a separate log inside the lock directory stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-locklog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const lock = `${d}/Support/launchd-apply.lock`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/Support`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock)).toThrow("sibling_db_overlaps_lock_dir");
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/Support/a.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a new plist above a sibling's log path is refused on install but not on uninstall", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistlogbelow-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${plistB}/archive/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_log_overlaps_plist:");
		expect(() => assertLockClearOfSiblings(`${d}/Support/launchd-apply.lock`, plistB, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's relative database path without WorkingDirectory resolves from /", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-reldb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const rel = `gjcreldb-${process.pid}-${Date.now().toString(36)}`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${rel}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// B's database would be the sibling's WAL, at its absolute location below /.
		expect(() => assertDbSeparateFromLogs(`/${rel}/a.db-wal`, `${d}/logs-b`, `${agents}/com.example.b.plist`)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`/${rel}/other.db`, `${d}/logs-b`, `${agents}/com.example.b.plist`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling database written with a trailing slash reserves its real result directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-slashdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db/`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db.results`, `${d}/logs-b`, `${agents}/com.example.b.plist`)).toThrow("db_overlaps_sibling_results:");
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, `${agents}/com.example.b.plist`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall's lock setup also checks the storage of the agent being removed", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-uninstown-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const lock = `${d}/Support/launchd-apply.lock`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/Support/launchd-apply.lock/state/b.db`, `${d}/logs-b/out.log`, `${d}/logs-b/err.log`, d));
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).toThrow("sibling_db_overlaps_lock_dir");
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/b.db`, `${d}/logs-b/out.log`, `${d}/logs-b/err.log`, d));
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a new log file above a sibling's database is refused, a separate log file is not", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logabovedb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/logs-b/daemon.out.log/archive/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("log_file_overlaps_sibling_storage:");
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/logs-b/other/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory that plans its own log slot as a directory is refused before anything is created", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logslot-");
	try {
		mkdirSync(`${d}/logs`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs/daemon.out.log/..`)).toThrow("log_dir_overlaps_log_file");
		expect(existsSync(`${d}/logs/daemon.out.log`)).toBe(false);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs/sub/..`)).not.toThrow(); // ".." through a directory that is not a log slot
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a cleanly closed WAL database that a read-only connection cannot open is judged on a private copy, cap included", () => {
	if (process.getuid?.() === 0) return; // root writes despite mode 0555: SQLite opens the original and can leave -wal/-shm behind, so the copy path is not exercised
	const d = mkdtempSync(tmpdir() + "/launchd-walclosed-");
	try {
		const { FleetStore } = require("../src/store");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		chmodSync(d, 0o555); // no -shm can be created beside it: the read-only open fails where the platform needs one
		try {
			expect(() => assertDbFormatUsable(p, 5)).not.toThrow();
			expect(() => assertDbFormatUsable(p, 2)).toThrow("db_cap_mismatch"); // the fallback keeps the stored-cap check
		} finally { chmodSync(d, 0o755); }
		expect(existsSync(`${p}-wal`) || existsSync(`${p}-shm`)).toBe(false);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a binary sibling plist is converted for the scan, or the install is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-binplist-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, Buffer.from("bplist00\u0000\u0001"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, false, false, undefined, () => undefined)).toThrow("sibling_plist_unreadable:com.example.a.plist");
		const xml = sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/b.db`, d);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, false, false, undefined, () => xml)).toThrow(/db_overlaps_log|log_shared/);
		const ok = sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, false, false, undefined, () => ok)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the loaded job's arguments are read from the service-level block of launchctl print", () => {
	const dump = "gui/501/x = {\n\tpath = /p.plist\n\targuments = {\n\t\t/bin/bun\n\t\t--db\n\t\t/s/a b.db\n\t}\n\tendpoints = {\n\t\targuments = {\n\t\t\tno\n\t\t}\n\t}\n}\n";
	expect(loadedServiceArguments(dump)).toEqual(["/bin/bun", "--db", "/s/a b.db"]);
	expect(loadedServiceArguments("gui/501/x = {\n\tstate = running\n}\n")).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a sibling's loaded database is reserved even when its plist file was edited after loading", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadeddb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/new-a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		// The fixture directory lives under TMPDIR like every other fixture: a TMPDIR with a glob character
		// (a [ in the runner's path) stays out of the SIMULATED arguments because --db is the relative
		// old-a.db and the fixture directory rides the loaded working directory field, which no glob guard
		// scans. The entrypoint is a fixed glob-free path (never opened); the database lives in the real
		// fixture directory so B's database directory stays writable. The dump's path field keeps the real
		// temporary plist.
		const g = mkdtempSync(tmpdir() + "/launchd-loadeddb-g-");
		try {
		const q = (loadedDb: string) => (label: string) => label === "com.example.b" ? { status: 113, stdout: "" } : ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\tworking directory = ${g}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-sibling/work/src/cli.ts\n\t\t--db\n\t\t${loadedDb}\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const probe = () => {};
		expect(() => installDbPreflight({ db: `${g}/old-a.db-wal`, logDir: `${d}/logs-b` }, plistB, lock, probe, q("old-a.db"))).toThrow(/sibling_sidecar|overlaps_sibling/);
		expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, lock, probe, q("new-a.db"))).not.toThrow();
		} finally { rmSync(g, { recursive: true, force: true }); }
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a new log file at a sibling's database path is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logatdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/logs-b/daemon.out.log`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, `${agents}/com.example.b.plist`)).toThrow("log_file_overlaps_sibling_storage:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a binary sibling plist still protects its executable and source tree", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-binprot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, Buffer.from("bplist00\u0000\u0001"));
		const xml = sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d);
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`, () => xml);
		expect(prot.protectedPaths).toContain("/usr/local/bin/bun");
		expect(prot.protectedTrees.some((t) => t.startsWith(`${d}/work`))).toBe(true);
		expect(() => installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`, () => undefined)).toThrow("sibling_plist_unreadable:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded relative --db resolves against the loaded working directory, not the edited plist's", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/oldwd`, { recursive: true });
		mkdirSync(`${d}/newwd`, { recursive: true });
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/new-a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("</dict>", () => `<key>WorkingDirectory</key><string>${xmlEsc(d)}/newwd</string></dict>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		// Answer by the requested label: B is not loaded (113), only A reports a dump. A label-blind stub
		// would answer A's plist for B and fail a separate database with sibling_plist_changed:com.example.b
		// before the format probe.
		const q = (wd: string | undefined) => (label: string) => label === "com.example.b" ? { status: 113, stdout: "" } : ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n${wd === undefined ? "" : `\tworking directory = ${wd}\n`}\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-sibling/work/src/cli.ts\n\t\t--db\n\t\trel.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const probe = () => {};
		expect(() => installDbPreflight({ db: `${d}/oldwd/rel.db`, logDir: `${d}/logs-b` }, plistB, lock, probe, q(`${d}/oldwd`))).toThrow(/sibling_sidecar|db_overlaps_sibling|overlaps_sibling/);
		expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, lock, probe, q(`${d}/oldwd`))).not.toThrow(); // a separate database under the same loaded working directory reaches the probe
		expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, lock, probe, q(undefined))).toThrow("sibling_state_unclear");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the loaded sibling's executable and source tree are protected after its plist was edited", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedprot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = () => ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/old/bin/bun\n\t\t/old/src/cli.ts\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`, undefined, q);
		expect(prot.protectedPaths).toContain("/old/bin/bun");
		expect(prot.protectedPaths).toContain("/old/src/cli.ts");
		expect(prot.protectedTrees).toContain("/old/src");
		expect(installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`).protectedTrees).not.toContain("/old/src");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the loaded sibling's database and sidecars are protected from the same loaded read", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadeddbprot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		// The plist on disk names an old database; the job was reloaded with another. A log check that only
		// sees the first pass's storage would accept a log at the reloaded database.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = () => ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/old/bin/bun\n\t\t/old/src/cli.ts\n\t\t--db\n\t\t${d}/reloaded.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`, undefined, q);
		expect(prot.protectedPaths).toContain(`${d}/reloaded.db`);
		expect(prot.protectedPaths).toContain(`${d}/reloaded.db-wal`);
		expect(prot.protectedPaths).toContain(`${d}/reloaded.db-shm`);
		expect(prot.protectedPaths).toContain(`${d}/reloaded.db-journal`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the lock pre-check ignores a sibling log under its never-created placeholder log directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-placeholder-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/lock/.gjc-no-logs/daemon.out.log`, `${d}/lock/.gjc-no-logs/daemon.err.log`, d));
		expect(() => assertLockClearOfSiblings(`${d}/lock/launchd-apply.lock`, `${agents}/com.example.b.plist`, NO_SERVICE)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/lock/.gjc-no-logs`, `${agents}/com.example.b.plist`)).toThrow(/log_shared_with_sibling|log_overlaps_sibling_log_dir|log_dir_overlaps/); // a real install still refuses it
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("recordedHome resolves a directory-backed macOS account through the search policy, verifying the uid", () => {
	const uid = process.getuid?.() ?? 0;
	const good = `UniqueID: ${uid}\nNFSHomeDirectory: /r/u\n`;
	const stub = (localOut: { status: number; stdout: string }, searchOut: { status: number; stdout: string }) => ((cmd: string, args: string[]) => {
		if (cmd === "/usr/bin/id") return { status: 0, stdout: "jerome\n" };
		return args[1] === "." ? localOut : searchOut;
	}) as unknown as typeof spawnSync;
	// Local node hit with the matching uid wins.
	expect(recordedHome(stub({ status: 0, stdout: good }, { status: 1, stdout: "" }), "darwin", uid)).toBe("/r/u");
	// A directory-backed account has no local record: the search policy resolves it.
	expect(recordedHome(stub({ status: 1, stdout: "" }, { status: 0, stdout: good }), "darwin", uid)).toBe("/r/u");
	// A colliding short name in another domain is refused: the record's uid is not this process's.
	expect(() => recordedHome(stub({ status: 1, stdout: "" }, { status: 0, stdout: `UniqueID: ${uid + 1}\nNFSHomeDirectory: /r/other\n` }), "darwin", uid)).toThrow("apply_lock_home_unknown");
	// No record anywhere keeps refusing; never HOME or TMPDIR.
	expect(() => recordedHome(stub({ status: 1, stdout: "" }, { status: 1, stdout: "" }), "darwin", uid)).toThrow("apply_lock_home_unknown");
});

test("a --db value that ends in a space survives the loaded-arguments parse", () => {
	const dump = "gui/501/x = {\n\tpath = /p.plist\n\targuments = {\n\t\t/bin/bun\n\t\t--db\n\t\t/s/a.db \n\t}\n}\n";
	expect(loadedServiceArguments(dump)).toEqual(["/bin/bun", "--db", "/s/a.db "]);
});

test.skipIf(process.platform === "win32")("an unreadable sibling plist stops the install instead of being skipped", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unreadable-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(`${agents}/com.example.a.plist`, { recursive: true }); // not a regular file: the read fails
		const plistB = `${agents}/com.example.b.plist`;
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_plist_unreadable:com.example.a.plist");
		expect(() => installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, plistB)).toThrow("sibling_plist_unreadable:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling without --db and without WorkingDirectory reserves /.local/fleet.sqlite", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-defaultdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>com.example.a</string>
	<key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string></array>
	<key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string>
	<key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string>
</dict></plist>`);
		const plistB = `${agents}/com.example.b.plist`;
		expect(() => assertDbSeparateFromLogs("/.local/fleet.sqlite-wal", `${d}/logs-b`, plistB)).toThrow(/sibling/);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the WAL fallback opens a private copy and keeps the cap check there", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-walcopy-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const opened: string[] = [];
		const open = (path: string, readonly: boolean) => {
			opened.push(`${readonly ? "ro" : "rw"}:${path === p ? "orig" : "copy"}`);
			if (path === p) return { query: () => { throw new Error("unable to open database file"); }, close: () => {} };
			return new Database(path, { readonly });
		};
		expect(() => assertDbFormatUsable(p, 5, open)).not.toThrow();
		expect(() => assertDbFormatUsable(p, 2, open)).toThrow("db_cap_mismatch");
		expect(opened).toEqual(["ro:orig", "rw:copy", "ro:orig", "rw:copy"]);
		expect(existsSync(`${p}-wal`) || existsSync(`${p}-shm`)).toBe(false);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a mount reached under another case spelling is spelled the way its directory lists it", () => {
	// /mnt folds case, the Fleet volume mounted below it does not: /mnt/FLEET and /mnt/Fleet are one directory.
	const ino: Record<string, number> = { "/mnt": 1, "/mnt/Fleet": 2, "/mnt/FLEET": 2, "/mnt/Fleet/a.db": 3, "/mnt/Fleet/A.DB": 4 };
	const dirs: Record<string, string[]> = { "/": ["mnt"], "/mnt": ["Fleet"], "/mnt/Fleet": ["a.db", "A.DB"] };
	const fs = {
		lstat: (p: string) => { if (ino[p] === undefined) throw new Error("ENOENT"); return { dev: 1, ino: ino[p]! }; },
		readdir: (p: string) => dirs[p] ?? [],
	};
	expect(canonSpelling("/mnt/FLEET/a.db-wal", fs)).toBe("/mnt/Fleet/a.db-wal");
	expect(canonSpelling("/mnt/Fleet/a.db-wal", fs)).toBe("/mnt/Fleet/a.db-wal");
	// distinct entries that the case-sensitive volume lists as written stay distinct
	expect(canonSpelling("/mnt/FLEET/A.DB", fs)).toBe("/mnt/Fleet/A.DB");
	expect(canonSpelling("/mnt/FLEET/a.db", fs)).toBe("/mnt/Fleet/a.db");
	expect(canonSpelling("/mnt/FLEET/a.db", fs)).not.toBe(canonSpelling("/mnt/FLEET/A.DB", fs));
});

test.skipIf(process.platform === "win32")("a loaded sibling's old log destination stays reserved after its plist was edited", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/a.db`, `${d}/new-logs/out.log`, `${d}/new-logs/err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label === "com.example.b" ? { status: 113, stdout: "" } : ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\tstdout path = ${d}/old-logs/out.log\n\tstderr path = ${d}/old-logs/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const probe = () => {};
		expect(() => installDbPreflight({ db: `${d}/old-logs/err.log`, logDir: `${d}/logs-b` }, plistB, lock, probe, q)).toThrow(/db_overlaps_log/);
		expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, lock, probe, q)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the case probe uses an unguessable name and its cleanup never deletes a file swapped in under it", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-probe-race-");
	try {
		mkdirSync(`${d}/db`, { recursive: true }); // empty: only an empty directory gets a probe file
		let seen = "";
		assertDbSeparateFromLogs(`${d}/db/x.db`, `${d}/logs`, undefined, undefined, true, false, undefined, undefined, {
			afterProbeCreate: (p) => { seen = p; rmSync(p); writeFileSync(p, "someone else's file"); }, // a replacement lands before cleanup
		});
		expect(seen).toMatch(/\/\.gjc-case-probe-[0-9a-f]{24}$/);
		expect(readFileSync(seen, "utf8")).toBe("someone else's file");
		expect(readdirSync(`${d}/db`)).toEqual([seen.split("/").pop()!]); // nothing moved aside, nothing stranded
		// Without a swap, the probe file it created is removed, and a second probe uses another name.
		rmSync(seen);
		const names: string[] = [];
		for (let i = 0; i < 2; i++) assertDbSeparateFromLogs(`${d}/db/x.db`, `${d}/logs`, undefined, undefined, true, false, undefined, undefined, { afterProbeCreate: (p) => { names.push(p); } });
		expect(readdirSync(`${d}/db`)).toEqual([]);
		expect(names[0]).not.toBe(names[1]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("only the root dict's own keys are read from a plist", () => {
	const xml = `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>EnvironmentVariables</key><dict><key>Label</key><string>nested</string><key>ProgramArguments</key><array><string>x</string></array></dict>
	<key>Label</key><string>real</string>
	<key>RunAtLoad</key><true/>
	<key>ProgramArguments</key><array><string>/bin/bun</string><string>daemon</string></array>
	<key>WorkingDirectory</key><string>/w</string>
</dict></plist>`;
	const root = plistRoot(xml)!;
	expect(root.strings.get("Label")).toBe("real");
	expect(root.strings.get("WorkingDirectory")).toBe("/w");
	expect(root.arrays.get("ProgramArguments")).toEqual(["/bin/bun", "daemon"]);
	expect(plistRoot(`<plist><dict><key>EnvironmentVariables</key><dict><key>Label</key><string>n</string></dict></dict></plist>`)!.strings.has("Label")).toBe(false);
});

test("a loaded log path keeps a trailing space", () => {
	expect(loadedServiceField("gui/501/x = {\n\tstdout path = /l/out.log \n}\n", "stdout path")).toBe("/l/out.log ");
});

test.skipIf(process.platform === "win32")("the loaded job is queried by the sibling's root Label, not a nested one", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rootlabel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/new-a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<dict>",  "<dict><key>EnvironmentVariables</key><dict><key>Label</key><string>com.example.nested</string></dict>"));
		const lock = `${d}/lock/launchd-apply.lock`;
		const asked: string[] = [];
		const q = (label: string) => { asked.push(label); return label !== "com.example.a" ? { status: 113, stdout: "" } : { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/old-a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }; };
		expect(() => installDbPreflight({ db: `${d}/old-a.db-wal`, logDir: `${d}/logs-b` }, plistB, lock, () => {}, q)).toThrow(/sibling_sidecar|overlaps_sibling/);
		expect(asked).toContain("com.example.a");
		expect(asked).not.toContain("com.example.nested");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a planned log directory below a sibling's result store is refused, a neighbour is not", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-belowresults-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/a.db.results`, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const plistB = `${agents}/com.example.b.plist`;
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/a.db.results/H/logs`, plistB)).toThrow("log_dir_overlaps_sibling_results");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/a.db.results-archive/logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a same-label reinstall keeps the previous database out of the new log destinations", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-samelabel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d));
		writeFileSync(`${d}/old.db`, "");
		mkdirSync(`${d}/logs-new`, { recursive: true });
		symlinkSync(`${d}/old.db`, `${d}/logs-new/daemon.out.log`);
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB)).toThrow("log_file_overlaps_sibling_storage:");
		// the same database with separate logs is an ordinary reinstall
		rmSync(`${d}/logs-new/daemon.out.log`);
		expect(() => assertDbSeparateFromLogs(`${d}/old.db`, `${d}/logs-new`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the read-only lock pre-check also reserves what a loaded sibling holds", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockloaded-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/new-a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = () => ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${lock}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const plistB = `${agents}/com.example.b.plist`;
		expect(() => assertLockClearOfSiblings(lock, plistB, q)).toThrow("sibling_db_overlaps_lock_dir");
		expect(() => assertLockClearOfSiblings(lock, plistB, () => ({ status: 113, stdout: "" }))).not.toThrow();
		// An unclear answer refuses when lock setup would create the lock directory, and is ignored when the directory already exists.
		expect(() => assertLockClearOfSiblings(lock, plistB, () => ({ status: null, stdout: "" }))).toThrow("sibling_state_unclear:com.example.a");
		// An existing lock directory without the lock file still means the file is about to be created: the checks stay strict, and nothing is created.
		mkdirSync(`${d}/lock`, { recursive: true });
		expect(() => assertLockClearOfSiblings(lock, plistB, () => ({ status: null, stdout: "" }))).toThrow("sibling_state_unclear:com.example.a");
		expect(() => assertLockClearOfSiblings(lock, plistB, q)).toThrow("sibling_db_overlaps_lock_dir");
		expect(existsSync(lock)).toBe(false);
		// With the lock file present nothing is created, so an unclear answer is ignored.
		writeFileSync(lock, "");
		expect(() => assertLockClearOfSiblings(lock, plistB, () => ({ status: null, stdout: "" }))).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the sibling's decoded paths are what is reserved: numeric references and CDATA", () => {
	const mk = (err: string) => `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>com.example.a</string>
	<key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>/w/src/cli.ts</string><string>daemon</string><string>run</string></array>
	<key>StandardErrorPath</key>${err}
</dict></plist>`;
	expect(plistRoot(mk("<string>/s/err&#46;log</string>"))!.strings.get("StandardErrorPath")).toBe("/s/err.log");
	expect(plistRoot(mk("<string>/s/err&#x2E;log</string>"))!.strings.get("StandardErrorPath")).toBe("/s/err.log");
	expect(plistRoot(mk("<string><![CDATA[/s/err.log]]></string>"))!.strings.get("StandardErrorPath")).toBe("/s/err.log");
	expect(plistRoot(mk("<string>/s/a&amp;lt;b</string>"))!.strings.get("StandardErrorPath")).toBe("/s/a&lt;b"); // decoded once, never twice
	expect(plistRoot("not a plist")).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a stopped sibling's log written as a numeric reference or CDATA is reserved, and an unparseable plist is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-decodedlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (err: string) => `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>com.example.a</string>
	<key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/a.db</string><string>daemon</string><string>run</string></array>
	<key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string>
	<key>StandardErrorPath</key>${err}
</dict></plist>`;
		const q = NO_SERVICE;
		// CDATA cannot contain ]]> : split any such sequence in the temporary path across adjacent sections
		// (]]]]><![CDATA[> decodes back to the same bytes), so the fixture stays valid wherever TMPDIR points.
		const cdata = (x: string): string => x.replace(/]]>/g, "]]]]><![CDATA[>");
		for (const spelling of [`<string>${xmlEsc(d)}/logs-a/err&#46;log</string>`, `<string><![CDATA[${cdata(d)}/logs-a/err.log]]></string>`]) {
			writeFileSync(`${agents}/com.example.a.plist`, mk(spelling));
			expect(() => installDbPreflight({ db: `${d}/logs-a/err.log`, logDir: `${d}/logs-b` }, plistB, `${d}/lock/launchd-apply.lock`, () => {}, q)).toThrow(/db_overlaps_log/);
			expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, `${d}/lock/launchd-apply.lock`, () => {}, q)).not.toThrow();
		}
		writeFileSync(`${agents}/com.example.a.plist`, mk("<string>unterminated"));
		expect(() => installDbPreflight({ db: `${d}/b.db`, logDir: `${d}/logs-b` }, plistB, `${d}/lock/launchd-apply.lock`, () => {}, q)).toThrow("sibling_plist_unreadable:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the loaded sibling's Program is protected beside argv[0]", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedprogram-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = () => ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${agents}/com.example.a.plist\n\tprogram = /old/bin/bun\n\targuments = {\n\t\t/other/bin/bun\n\t\t/old/src/cli.ts\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`, undefined, q);
		expect(prot.protectedPaths).toContain("/old/bin/bun");
		expect(prot.protectedPaths).toContain("/other/bin/bun");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the WAL fallback refuses when a write-ahead log appears during the copy", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-walrace-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		expect(() => assertDbFormatUsable(p, 5, open, () => writeFileSync(`${p}-wal`, "committed after the copy"))).toThrow("db_probe_failed");
		rmSync(`${p}-wal`);
		expect(() => assertDbFormatUsable(p, 5, open)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the WAL fallback refuses when a write-ahead log appears after the last sidecar check", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-wallate-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		// The WAL commit lands between the last sidecar check and the end of the probe: the main file's metadata
		// is unchanged, so only a sidecar recheck AFTER the metadata comparison sees it.
		expect(() => assertDbFormatUsable(p, 5, open, undefined, undefined, lstatSync, () => writeFileSync(`${p}-wal`, "x"))).toThrow("db_probe_failed");
		rmSync(`${p}-wal`);
		expect(() => assertDbFormatUsable(p, 5, open, undefined, undefined, lstatSync, () => {})).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the fallback copy is refused when another opener initializes the database after the copy", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-copystale-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		writeFileSync(p, ""); // a fresh file: the private copy looks like an empty, usable database
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		const init = () => { new FleetStore(p, 5).close(); for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true }); };
		expect(() => assertDbFormatUsable(p, 2, open, init)).toThrow("db_probe_failed");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an apply lock path that is a hard link to another file is refused without changing that file's mode", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockhard-");
	try {
		writeFileSync(`${d}/other.db`, "x");
		chmodSync(`${d}/other.db`, 0o664);
		mkdirSync(`${d}/lock`, { recursive: true });
		linkSync(`${d}/other.db`, `${d}/lock/launchd-apply.lock`);
		await expect(withApplyLock(`${d}/lock/launchd-apply.lock`, async () => 1)).rejects.toThrow("apply_lock_is_hard_linked");
		expect(statSync(`${d}/other.db`).mode & 0o777).toBe(0o664);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded registration is found by plist path when the file's Label was edited after loading", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-oldlabel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, sibPlist("com.example.a-renamed", `${d}/a.db`, `${d}/logs-a/new-out.log`, `${d}/logs-a/new-err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label !== "com.example.a" ? { status: 113, stdout: "" } : { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\tstderr path = ${d}/logs-a/old-err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` };
		const hooks = { listLoaded: () => ["com.apple.something", "com.example.a", "com.example.other"] };
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/old-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow(/db_overlaps_log/);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).not.toThrow();
		// when the registrations cannot be listed, publication is refused
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, { listLoaded: () => undefined })).toThrow("sibling_state_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a job still registered from a plist that is no longer on disk reserves its database and logs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-gone-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const gone = `${agents}/com.example.gone.plist`; // never written: only launchd still knows it
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label !== "com.example.gone" ? { status: 113, stdout: "" } : { status: 0, stdout: `gui/501/x = {\n\tpath = ${gone}\n\tstderr path = ${d}/logs-gone/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/gone.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` };
		const hooks = { listLoaded: () => ["com.apple.x", "com.example.gone"] };
		expect(() => assertDbSeparateFromLogs(`${d}/gone.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/logs-gone/err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow(/db_overlaps_log/);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, { listLoaded: () => undefined })).toThrow("sibling_state_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("protection also covers a loaded-only sibling's executable and source, and a loaded job whose file no longer runs Fleet", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-protect-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const gone = `${agents}/com.example.gone.plist`;
		const edited = `${agents}/com.example.edited.plist`;
		writeFileSync(edited, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.edited</string><key>ProgramArguments</key><array><string>/bin/echo</string></array></dict></plist>`);
		const loaded = (path: string, root: string) => ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${path}\n\tprogram = /opt/${root}/bun\n\targuments = {\n\t\t/opt/${root}/bun\n\t\t/${root}/checkout/src/cli.ts\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const q = (label: string) => label === "com.example.gone" ? loaded(gone, "gone") : label === "com.example.edited" ? loaded(edited, "edited") : { status: 113, stdout: "" };
		const prot = installLogProtection({ bun: "/opt/me/bun", repo: `${d}/repo` }, plistB, undefined, q, () => ["com.apple.x", "com.example.gone"]);
		expect(prot.protectedPaths).toContain("/gone/checkout/src/cli.ts");
		expect(prot.protectedPaths).toContain("/opt/gone/bun");
		expect(prot.protectedPaths).toContain("/edited/checkout/src/cli.ts");
		expect(() => installLogProtection({ bun: "/opt/me/bun", repo: `${d}/repo` }, plistB, undefined, q, () => undefined)).toThrow("sibling_state_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall does not read unrelated plists when the lock already exists, and a failed query of a listed job is not absence", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unlock-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const lock = `${d}/lock/launchd-apply.lock`;
		writeFileSync(`${agents}/com.example.broken.plist`, sibPlist("com.example.broken", `${d}/lock`, `${d}/o.log`, `${d}/e.log`, d)); // its database would be the lock directory
		expect(() => uninstallLockPrecheck(lock, plistB, NO_SERVICE)).toThrow(/overlaps/);
		mkdirSync(`${d}/lock`, { recursive: true });
		writeFileSync(lock, "");
		expect(() => uninstallLockPrecheck(lock, plistB, NO_SERVICE)).not.toThrow();
		// a listed job whose query fails is unclear, not absent
		rmSync(`${agents}/com.example.broken.plist`);
		const q = (label: string) => label === "com.example.timeout" ? { status: null as unknown as number, stdout: "" } : { status: 113, stdout: "" };
		expect(() => installLogProtection({ bun: "/opt/me/bun", repo: `${d}/repo` }, plistB, undefined, q, () => ["com.example.timeout"])).toThrow("sibling_state_unclear:com.example.timeout");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, `${d}/lock2/l.lock`, true, false, q, undefined, { listLoaded: () => ["com.example.timeout"] })).toThrow("sibling_state_unclear:com.example.timeout");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("log protection finds a loaded job registered under the Label the file had before an edit", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-oldlabel-prot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const a = `${agents}/com.example.a.plist`;
		writeFileSync(a, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a-renamed</string><key>ProgramArguments</key><array><string>/new/bun</string><string>/new/src/cli.ts</string><string>daemon</string><string>run</string></array></dict></plist>`);
		const q = (label: string) => label === "com.example.a" ? { status: 0, stdout: `gui/501/x = {\n\tpath = ${a}\n\targuments = {\n\t\t/old/bun\n\t\t/old/src/cli.ts\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		const prot = installLogProtection({ bun: "/opt/me/bun", repo: `${d}/repo` }, plistB, undefined, q, () => ["com.example.a"]);
		expect(prot.protectedPaths).toContain("/old/src/cli.ts");
		expect(prot.protectedTrees).toContain("/old/src");
		expect(prot.protectedPaths).toContain("/new/src/cli.ts");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a plist without a root value is refused; the selected label's loaded database is reserved before logs are created", () => {
	expect(plistRoot('<?xml version="1.0"?><plist version="1.0"></plist>')).toBeUndefined();
	expect(plistRoot('<?xml version="1.0"?><plist version="1.0"><dict></dict></plist>')).toBeDefined();
	const d = mkdtempSync(tmpdir() + "/launchd-ownloaded-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/new.db`, `${d}/o.log`, `${d}/e.log`, d)); // the file on disk names another database
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label === "com.example.b" ? { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/src/cli.ts\n\t\t--db\n\t\t${d}/old.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		// a log directory that would be created on the loaded database's path is refused; the unchanged database with separate logs is fine
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/old.db/logs`, plistB, lock, true, false, q)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs`, plistB, lock, true, false, q)).not.toThrow();
		// a job from a different plist holds the label: refused before any log directory is created
		const foreign = (label: string) => label === "com.example.b" ? { status: 0, stdout: `gui/501/x = {\n\tpath = ${d}/elsewhere.plist\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs`, plistB, lock, true, false, foreign)).toThrow("sibling_plist_changed:com.example.b");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's log is reserved under its RootDirectory, and the sibling storage is handed to the caller", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rootdir-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		expect(() => assertDbSeparateFromLogs(`${d}/jail/logs/out.log`, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE)).toThrow(/db_overlaps_log/);
		let storage: string[] = [];
		assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE, undefined, { collectStorage: (p) => { storage = p; } });
		// The collector must return the JAILED host paths: jail root resolved on the host (realpathSync
		// keeps this portable when the temporary directory is reached through a symlink, /var vs
		// /private/var), the in-jail database path spelled as the daemon sees it. A suffix match would
		// pass on the unjailed host paths too.
		const jailHost = `${realpathSync(d)}/jail`;
		expect(storage).toContain(`${jailHost}${d}/a.db`);
		expect(storage).toContain(`${jailHost}${d}/a.db-wal`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the append probe refuses a log that is, or links to, a blob inside a sibling's result store", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibblob-");
	try {
		const root = `${d}/a.db.results`;
		mkdirSync(`${root}/ab`, { recursive: true });
		writeFileSync(`${root}/ab/blob`, "payload");
		const logs = `${d}/logs`;
		mkdirSync(logs, { recursive: true });
		// control: ordinary logs stay valid
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [root])).not.toThrow();
		rmSync(`${logs}/daemon.out.log`);
		symlinkSync(`${root}/ab/blob`, `${logs}/daemon.out.log`); // single-link blob reached through a symlink
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [root])).toThrow("log_path_is_result_blob");
		rmSync(`${logs}/daemon.out.log`);
		linkSync(`${root}/ab/blob`, `${logs}/daemon.out.log`); // hard link
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [root])).toThrow("log_path_is_result_blob");
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [])).not.toThrow(); // without the sibling root nothing names the blob
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("one preflight pass asks launchd about each listed job once", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-memo-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		for (const n of ["a", "c", "e"]) writeFileSync(`${agents}/com.example.${n}.plist`, sibPlist(`com.example.${n}`, `${d}/${n}.db`, `${d}/logs-${n}/o.log`, `${d}/logs-${n}/e.log`, d));
		const counts = new Map<string, number>();
		const q = (label: string) => { counts.set(label, (counts.get(label) ?? 0) + 1); return { status: 113, stdout: "" }; };
		let lists = 0;
		assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, `${d}/lock/l.lock`, true, false, q, undefined, { listLoaded: () => { lists++; return ["com.x.1", "com.x.2"]; } });
		expect(lists).toBe(1);
		for (const l of ["com.x.1", "com.x.2"]) expect(counts.get(l)).toBe(1); // every listed job was asked about
		expect(Math.max(...counts.values())).toBe(1);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log that is a hard link to a sibling's database is refused by the opened-descriptor check, and an unrelated log is not", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibdb-");
	try {
		const sib = `${d}/a.db`;
		writeFileSync(sib, "sqlite");
		const logs = `${d}/logs`;
		mkdirSync(logs, { recursive: true });
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [], [sib, `${sib}-wal`])).not.toThrow(); // control, missing sidecars are fine
		rmSync(`${logs}/daemon.err.log`);
		linkSync(sib, `${logs}/daemon.err.log`);
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [], [sib, `${sib}-wal`])).toThrow("log_path_is_entrypoint");
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, undefined, [], [])).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a source-tree scan that stops at the depth limit without a match refuses", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-depthrefuse-");
	try {
		const deep = join(d, "src", "a", "b", "c", "d", "e", "f", "g", "h", "i");
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(deep, "m.ts"), "x");
		const logs = `${d}/logs`;
		mkdirSync(logs);
		expect(() => checkLogFiles(logs, [], undefined, [`${d}/src`])).toThrow("tree_scan_incomplete");
		rmSync(`${d}/src/a`, { recursive: true });
		mkdirSync(`${d}/src/a`);
		expect(() => checkLogFiles(logs, [], undefined, [`${d}/src`])).not.toThrow(); // a completed scan with no match stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the opened-descriptor check catches a log swapped for a hard link to a sibling database before the append open", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-swapsib-");
	try {
		const sib = `${d}/a.db`;
		writeFileSync(sib, "sqlite");
		const logs = `${d}/logs`;
		mkdirSync(logs);
		writeFileSync(`${logs}/daemon.err.log`, ""); // a separate regular log passes the first identity check
		const swap = (path: string) => { if (path.endsWith("daemon.err.log")) { rmSync(path); linkSync(sib, path); } };
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, { beforeAppendOpen: swap } as never, [], [sib])).toThrow("log_path_is_entrypoint");
		rmSync(`${logs}/daemon.err.log`);
		writeFileSync(`${logs}/daemon.err.log`, "");
		expect(() => checkLogFiles(logs, [], undefined, [], undefined, { beforeAppendOpen: () => {} } as never, [], [sib])).not.toThrow(); // unchanged log
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database that records a feature this build does not understand is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-feature-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const w = new Database(p);
		w.run("CREATE TABLE IF NOT EXISTS fleet_features (name TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID");
		w.run("INSERT OR IGNORE INTO fleet_features(name) VALUES ('from_the_future')");
		w.run("PRAGMA user_version = 3");
		w.close();
		expect(() => assertDbFormatUsable(p, 5)).toThrow("db_unknown_feature:from_the_future");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling plist with no readable Label still reserves what its registered job holds", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-nolabel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const a = `${agents}/com.example.a.plist`;
		writeFileSync(a, sibPlist("com.example.a", `${d}/new-a.db`, `${d}/logs-a/o.log`, `${d}/logs-a/e.log`, d).replace(/<key>Label<\/key><string>[^<]*<\/string>/,  ""));
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label === "com.example.old" ? { status: 0, stdout: `gui/501/x = {\n\tpath = ${a}\n\tstderr path = ${d}/old-logs/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/old-a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		const hooks = { listLoaded: () => ["com.example.old"] };
		expect(() => assertDbSeparateFromLogs(`${d}/old-a.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow(/overlaps_sibling|sibling_sidecar/);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the append probe refuses a log swapped for a hard link to a sibling plist, and the unchanged log passes", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistswap-");
	try {
		const agents = join(d, "LaunchAgents");
		mkdirSync(agents);
		const own = `${agents}/com.example.b.plist`;
		const sib = `${agents}/com.example.a.plist`;
		writeFileSync(sib, sibPlist("com.example.a", `${d}/a.db`, `${d}/la/o.log`, `${d}/la/e.log`, d));
		const prot = installLogProtection({ bun: `${d}/bun`, repo: `${d}/repo` }, own, () => "<plist/>", undefined, undefined);
		expect(prot.protectedPaths).toContain(sib);
		const logs = `${d}/logs`;
		mkdirSync(logs);
		writeFileSync(`${logs}/daemon.out.log`, "");
		writeFileSync(`${logs}/daemon.err.log`, "");
		const swap = (path: string) => { if (path.endsWith("daemon.out.log")) { rmSync(path); linkSync(sib, path); } };
		expect(() => checkLogFiles(logs, prot.protectedPaths, undefined, [], undefined, { beforeAppendOpen: swap })).toThrow("log_path_is_entrypoint");
		rmSync(`${logs}/daemon.out.log`);
		writeFileSync(`${logs}/daemon.out.log`, "");
		expect(() => checkLogFiles(logs, prot.protectedPaths, undefined, [], undefined, { beforeAppendOpen: () => {} })).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("loadedServicePath keeps trailing whitespace verbatim", () => {
	expect(loadedServicePath("gui/501/x = {\n\tpath = /a/b.plist \n}\n")).toBe("/a/b.plist ");
});

test.skipIf(process.platform === "win32")("siblingAgents reads the script operand, not an argv[0] that is itself named cli.ts", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-operand-");
	try {
		const agents = join(d, "LaunchAgents");
		mkdirSync(agents);
		const x = sibPlist("com.example.a", `${d}/a.db`, `${d}/la/o.log`, `${d}/la/e.log`, d)
			.replace(/<array>[\s\S]*?<\/array>/, () => `<array><string>${xmlEsc(d)}/tools/cli.ts</string><string>${xmlEsc(d)}/checkout-a/src/cli.ts</string><string>daemon</string><string>run</string></array>`);
		writeFileSync(`${agents}/com.example.a.plist`, x);
		const found = siblingAgents(`${agents}/com.example.b.plist`, () => undefined);
		expect(found.map((a) => a.entry)).toEqual([`${d}/checkout-a/src/cli.ts`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a WAL commit that lands during the final byte comparison is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-walfinal-");
	let writer: { close: () => void } | undefined;
	try {
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		const { FleetStore } = require("../src/store");
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const hook = () => { const w = new Database(p); writer = w; w.run("PRAGMA wal_autocheckpoint = 0"); w.run("CREATE TABLE zz (x)"); }; // assign before the SQL: a failing statement must not leave the connection out of the outer finally
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		expect(() => assertDbFormatUsable(p, 5, open as never, undefined, hook)).toThrow("db_probe_failed");
		writer?.close(); writer = undefined; for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p, 5, open as never)).not.toThrow(); // an unchanged database is still accepted
	} finally { writer?.close(); rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a writer that commits, checkpoints and closes during the final checks is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-probemeta-");
	try {
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		const { FleetStore } = require("../src/store");
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		// The commit lands after the last byte comparison, and closing removes the WAL before the last sidecar
		// check: both miss it, so the metadata guard from before the copy refuses the install.
		const hook = () => { const w = new Database(p); try { w.run("PRAGMA wal_autocheckpoint = 0"); w.run("CREATE TABLE zz (x)"); w.run("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { w.close(); } }; // a failing statement must not skip the close before the fixture directory is removed
		expect(() => assertDbFormatUsable(p, 5, open as never, undefined, undefined, lstatSync, hook)).toThrow("db_probe_failed");
		expect(() => assertDbFormatUsable(p, 5, open as never)).not.toThrow(); // an unchanged database is still accepted
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a bootstrap that returns 0 for a registration that is not this plist is reported as a failed install, and nothing is touched", async () => {
	const { home, target } = mkHome("launchd-bootverify-");
	try {
		const reports: string[] = [];
		const mk = (afterBoot: { code: number; path?: string }) => { let booted = false; return { run: async () => { booted = true; return 0; }, printer: async () => (booted ? afterBoot : { code: 113 }) }; };
		const bad = mk({ code: 113 });
		expect(await installService(target, plistFor("x"), bad.run, 501, lstatSync, { printer: bad.printer, hasAcl: () => false, report: (m) => reports.push(m) })).toBe(1);
		expect(reports.join("\n")).toContain("does not hold");
		expect(existsSync(target)).toBe(false); // a confirmed absence rolls back the plist this call published, so nothing starts at the next login
		// ...but a replacement written by another tool while launchd was loading is left alone
		let booted2 = false;
		const swapRun = async () => { booted2 = true; writeFileSync(target, plistFor("x", "\t<key>Other</key><true/>\n")); return 0; };
		expect(await installService(target, plistFor("x"), swapRun, 501, lstatSync, { printer: async () => (booted2 ? { code: 113 } : { code: 113 }), hasAcl: () => false })).toBe(1);
		expect(readFileSync(target, "utf8")).toContain("Other");
		rmSync(target);
		const elsewhere = mk({ code: 0, path: "/other/x.plist" });
		const proposed = plistFor("x");
		expect(await installService(target, proposed, elsewhere.run, 501, lstatSync, { printer: elsewhere.printer, hasAcl: () => false })).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(proposed); // a foreign registration leaves the published plist in place
		rmSync(target);
		const good = mk({ code: 0, path: target });
		expect(await installService(target, plistFor("x"), good.run, 501, lstatSync, { printer: good.printer, hasAcl: () => false })).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an existing lock file keeps its mode, a lock file this call creates is 0600", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockmode-");
	try {
		const lock = `${d}/lock/launchd-apply.lock`;
		mkdirSync(`${d}/lock`, { recursive: true, mode: 0o700 });
		writeFileSync(lock, "x"); chmodSync(lock, 0o664);
		await withApplyLock(lock, async () => {});
		expect(statSync(lock).mode & 0o777).toBe(0o664);
		rmSync(lock);
		await withApplyLock(lock, async () => {});
		expect(statSync(lock).mode & 0o777).toBe(0o600);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a result-store database without its row-form triggers is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-triggers-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 5).close();
		const w = new Database(p);
		w.run("CREATE TABLE IF NOT EXISTS fleet_features (name TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID");
		w.run("INSERT OR IGNORE INTO fleet_features(name) VALUES ('result-store-v1')");
		w.run("PRAGMA user_version = 3");
		w.close();
		expect(() => assertDbFormatUsable(p, 5)).toThrow("db_result_triggers_missing");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a planned log directory cannot sit on the previous plist's log path, while reusing the existing log file stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/old`);
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/old.db`, `${d}/old/daemon.out.log`, `${d}/old/daemon.err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/old/daemon.err.log/../new-logs`, plistB, lock, false, false, NO_SERVICE)).toThrow("log_dir_overlaps_sibling_sidecar");
		writeFileSync(`${d}/old/daemon.err.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/old`, plistB, lock, false, false, NO_SERVICE)).not.toThrow(); // reusing the existing log files
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a reinstall cannot move the database onto the previous database's WAL slot, but keeping the same database is valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevwal-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/a.db`, `${d}/logs/o.log`, `${d}/logs/e.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		expect(() => assertDbSeparateFromLogs(`${d}/a.db-wal`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).toThrow("db_overlaps_previous_storage");
		expect(() => assertDbSeparateFromLogs(`${d}/a.db-wal/replacement.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).toThrow("db_overlaps_previous_storage"); // a database below the slot would make the slot a directory
		expect(() => assertDbSeparateFromLogs(`${d}/a.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).not.toThrow();
		// the previous MAIN file must not become the proposed database's WAL either
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/live.db-wal`, `${d}/logs/o.log`, `${d}/logs/e.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/live.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).toThrow("db_overlaps_previous_storage");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the loaded job's log paths are reserved against planned directories even after the plist was edited", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedlog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/old`);
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/b.db`, `${d}/new/o.log`, `${d}/new/e.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		const q = (label: string) => label === "com.example.b" ? { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistB}\n\tstderr path = ${d}/old/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/b.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/old/daemon.err.log/../logs`, plistB, lock, true, false, q)).toThrow("log_dir_overlaps_sibling_sidecar");
		writeFileSync(`${d}/old/daemon.err.log`, "");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/old`, plistB, lock, true, false, q)).not.toThrow(); // reusing the existing log file
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a post-bootstrap registration query that throws is reported with reconciliation steps instead of exiting silently", async () => {
	const { home, target } = mkHome("launchd-printthrows-");
	try {
		const reports: string[] = [];
		let booted = false;
		const printer = async () => { if (booted) throw new Error("spawn failed"); return { code: 113 }; };
		expect(await installService(target, plistFor("x"), async () => { booted = true; return 0; }, 501, lstatSync, { printer, hasAcl: () => false, report: (m) => reports.push(m) })).toBe(1);
		expect(reports.join("\n")).toContain("could not be checked");
		expect(existsSync(target)).toBe(true);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an interrupt while the stop of a loaded job with no plist on disk runs says the stop may still be running", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-filelessint-");
	try {
		const signals = new EventEmitter();
		const exits: number[] = [];
		const reasons: string[] = [];
		const printer = async () => ({ code: 0, path: target });
		await uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") signals.emit("SIGTERM"); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer, { signals, exit: (c) => { exits.push(c); } });
		expect(exits).toEqual([143]);
		expect(reasons.join(" ")).toContain("may still be running");
		expect(signals.listenerCount("SIGTERM")).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a reinstall refuses a result directory over the previous database and a database above the previous path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevtree-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const lock = `${d}/lock/launchd-apply.lock`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/b.db.results/H/old.db`, `${d}/logs/o.log`, `${d}/logs/e.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).toThrow("results_overlaps_previous_db");
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/team/a.db`, `${d}/logs/o.log`, `${d}/logs/e.log`, d));
		expect(() => assertDbSeparateFromLogs(`${d}/team`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).toThrow("db_above_previous_storage");
		expect(() => assertDbSeparateFromLogs(`${d}/other.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/team/a.db`, `${d}/logs-new`, plistB, lock, false, false, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the append probe protects the previous plist's checkout source", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevsrc-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/b.db`, `${d}/logs/o.log`, `${d}/logs/e.log`, d));
		const prot = installLogProtection({ bun: `${d}/new-bun`, repo: `${d}/checkout-b` }, plistB, () => undefined);
		expect(prot.protectedTrees).toContain(`${d}/work/src`);
		expect(prot.protectedPaths).toContain(`${d}/work/src/cli.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an interrupt after bootstrap returned 0 leaves the plist in place and reports an unverified registration", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-intafter-");
	try {
		const signals = new EventEmitter();
		const exits: number[] = [];
		const reports: string[] = [];
		let booted = false;
		const printer = async () => { if (booted) { signals.emit("SIGTERM"); return { code: 0, path: target }; } return { code: 113 }; };
		// Capture the state at the exit call itself: a real exit(143) prevents any later report, so the
		// warning and the retained plist must already hold when exit runs, not only after installService returns.
		let reportsAtExit: string[] = [];
		let plistAtExit = false;
		await installService(target, plistFor("x"), async () => { booted = true; return 0; }, 501, lstatSync, { printer, hasAcl: () => false, signals, exit: (c) => { exits.push(c); reportsAtExit = [...reports]; plistAtExit = existsSync(target); }, report: (m) => reports.push(m) });
		expect(exits).toEqual([143]);
		expect(reportsAtExit.join(" ")).toContain("not verified");
		expect(plistAtExit).toBe(true);
		expect(existsSync(target)).toBe(true);
		expect(reports.join(" ")).toContain("not verified");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the format probe refuses a database FleetStore cannot open: a missing required table, or a missing metadata row", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-fmt-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const mk = (name: string, edit: (w: InstanceType<typeof Database>) => void): string => {
			const p = `${d}/${name}.db`;
			new FleetStore(p, 5).close();
			const w = new Database(p);
			// The handle closes even when the edit throws: a leaked handle keeps the file open.
			try {
				w.run("PRAGMA journal_mode = DELETE");
				edit(w);
			} finally {
				w.close();
			}
			for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
			return p;
		};
		expect(() => assertDbFormatUsable(mk("ok", () => {}), 5)).not.toThrow();
		expect(() => assertDbFormatUsable(mk("notable", (w) => { w.run("PRAGMA foreign_keys = OFF"); w.run("DROP TABLE receipts"); }), 5)).toThrow("db_missing_table:receipts");
		expect(() => assertDbFormatUsable(mk("norow", (w) => { w.run("DELETE FROM fleet_meta"); }), 5)).toThrow("db_meta_row_missing");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a previous log path spelled through a symlink and .. is resolved the way the kernel does", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevlink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/other/child`, { recursive: true });
		symlinkSync(`${d}/other/child`, `${d}/link`);
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/b.db`, `${d}/o.log`, `${d}/link/../old.err`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		// /link/../old.err reaches other/old.err, so a planned directory there must be refused
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/other/old.err/../logs`, plistB, lock, false, false, NO_SERVICE)).toThrow("log_dir_overlaps_sibling_sidecar");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an interrupt during bootstrap tells the operator to wait for the bootstrap to end before checking", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-intduring-");
	try {
		const signals = new EventEmitter();
		const reports: string[] = [];
		await installService(target, plistFor("x"), async () => { signals.emit("SIGTERM"); return 0; }, 501, lstatSync, { hasAcl: () => false, signals, exit: () => {}, report: (m) => reports.push(m) });
		expect(reports.join(" ")).toContain("pgrep -f 'launchctl bootstrap'");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("an interrupt during the stop after the plist vanished while the service was queried warns that the stop may still be running", async () => {
	if (process.platform === "win32") return;
	const { home, target } = mkHome("launchd-vanish-");
	try {
		writeFileSync(target, plistFor("x"));
		const signals = new EventEmitter();
		const exits: number[] = [];
		const reasons: string[] = [];
		const printer = async () => { rmSync(target, { force: true }); return { code: 0, path: target }; }; // another tool removes the plist while launchd is queried
		await uninstallService("x", 501, async (...a: string[]) => { if (a[0] === "bootout") signals.emit("SIGTERM"); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer, { signals, exit: (c) => { exits.push(c); } });
		expect(exits).toEqual([143]);
		expect(reasons.join(" ")).toContain("may still be running");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a staging name that is already taken is refused without deleting the file that holds it", async () => {
	const { home, dir, target } = mkHome("launchd-staging-");
	try {
		// The injected suffix names the staging file deterministically: the refusal must name the collision
		// itself, not any error an install can hit before it stages.
		const taken = join(dir, `.${target.split("/").pop()}.tmp-${process.pid}-occupied`);
		writeFileSync(taken, "someone else's file");
		const opts = { hasAcl: () => false, testHooks: { stagingSuffix: "occupied" } };
		await expect(installService(target, plistFor("x"), async () => 0, 501, lstatSync, opts)).rejects.toThrow("EEXIST");
		expect(readFileSync(taken, "utf8")).toBe("someone else's file");
		expect(existsSync(target)).toBe(false);
		// With the blocker removed, the same install succeeds: the collision was the only obstacle.
		rmSync(taken);
		expect(await installService(target, plistFor("x"), async () => 0, 501, lstatSync, opts)).toBe(0);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("install returns 1 when the published plist is removed while launchctl print runs, and 0 when it is unchanged", async () => {
	const run = async (mutate: (target: string) => void): Promise<{ code: number; reports: string[]; exists: boolean }> => {
		const { home, target } = mkHome("launchd-recheck-");
		try {
			let booted = false;
			const reports: string[] = [];
			const printer = async () => { if (booted) { mutate(target); return { code: 0, path: target }; } return { code: 113 }; };
			const code = await installService(target, plistFor("x"), async () => { booted = true; return 0; }, 501, lstatSync, { printer, hasAcl: () => false, report: (m) => reports.push(m) });
			return { code, reports, exists: existsSync(target) };
		} finally { rmSync(home, { recursive: true, force: true }); }
	};
	const removed = await run((t) => rmSync(t, { force: true }));
	expect(removed.code).toBe(1);
	expect(removed.reports.join(" ")).toContain("missing or changed");
	const changed = await run((t) => { rmSync(t, { force: true }); writeFileSync(t, "<plist/>"); });
	expect(changed.code).toBe(1);
	expect(changed.exists).toBe(true); // a replacement is never removed
	expect((await run(() => {})).code).toBe(0);
});

test.skipIf(process.platform === "win32")("install does not block or return 0 when the published plist is replaced by a named pipe during verification", async () => {
	const { home, target } = mkHome("launchd-fifo-");
	try {
		// A blocking read of a writerless FIFO would freeze this runner thread, so the install runs in a child with a parent-side watchdog.
		// Resolve mkfifo from PATH here: the child inherits no PATH lookup for an absolute-only fixture.
		const mkfifo = Bun.which("mkfifo") ?? "mkfifo";
		const probe = `import { installService } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
import { lstatSync, rmSync } from "node:fs";
const target = ${JSON.stringify(target)};
let booted = false, fifo = false, made = -1;
const reports = [];
const printer = async () => { if (booted) { rmSync(target, { force: true }); made = Bun.spawnSync([${JSON.stringify(mkfifo)}, target]).exitCode; try { fifo = lstatSync(target).isFIFO(); } catch {} return { code: 0, path: target }; } return { code: 113 }; };
const code = await installService(target, ${JSON.stringify(plistFor("x"))}, async () => { booted = true; return 0; }, 501, lstatSync, { printer, hasAcl: () => false, report: (m) => reports.push(m) });
console.log(JSON.stringify({ code, made, fifo, reports }));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let out = "";
		try { out = await new Response(child.stdout).text(); await child.exited; } finally { clearTimeout(timer); }
		if (blocked) throw new Error("install blocked on a writerless FIFO plist");
		const r = JSON.parse(out);
		expect(r.made).toBe(0); // the fixture really created the pipe
		expect(r.fifo).toBe(true);
		expect(r.code).toBe(1);
		expect(r.reports.join(" ")).toContain("missing or changed");
		expect(lstatSync(target).isFIFO()).toBe(true); // an unverified replacement is left untouched
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a version-1 database needs the fleet_meta row the store validates before it migrates", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-v1-");
	try {
		const { FleetStore } = require("../src/store");
		const { Database } = require("bun:sqlite");
		const mk = (name: string, edit: (w: InstanceType<typeof Database>) => void): string => {
			const p = `${d}/${name}.db`;
			new FleetStore(p, 5).close();
			const w = new Database(p);
			// The handle closes even when the edit throws: a leaked handle keeps the file open.
			try {
				w.run("PRAGMA journal_mode = DELETE");
				edit(w);
			} finally {
				w.close();
			}
			for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
			return p;
		};
		const toV1 = (w: InstanceType<typeof Database>) => { w.run("PRAGMA foreign_keys = OFF"); w.run("DROP TABLE IF EXISTS fleet_features"); w.run("PRAGMA user_version = 1"); };
		expect(() => assertDbFormatUsable(mk("v1nometa", (w) => { toV1(w); w.run("DROP TABLE fleet_meta"); }), 5)).toThrow("db_missing_table:fleet_meta");
		expect(() => assertDbFormatUsable(mk("v1norow", (w) => { toV1(w); w.run("DELETE FROM fleet_meta"); }), 5)).toThrow("db_meta_row_missing");
		// SQLite folds identifier names ASCII case-insensitively: a v1 database declared with ID in place of id
		// carries the pinned column under another spelling, like StoreCore.assertFleetMetaColumns accepts.
		expect(() => assertDbFormatUsable(mk("v1casecols", (w) => { toV1(w); w.run("ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(ID INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;"); }), 5)).not.toThrow();
		// The TABLE spelling folds the same way: StoreCore reaches fleet_meta only through SQLite identifiers,
		// so a FLEET_META database opens and migrates fine while the exact-name lookup used to refuse it.
		expect(() => assertDbFormatUsable(mk("v1casetable", (w) => { toV1(w); w.run("ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE FLEET_META(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO FLEET_META SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;"); }), 5)).not.toThrow();
		// The v1 -> v2 migration renames fleet_meta to fleet_meta_v1: an object already holding that name
		// makes the rename fail on every start.
		expect(() => assertDbFormatUsable(mk("v1renameblocked", (w) => { toV1(w); w.run("CREATE TABLE fleet_meta_v1(x INTEGER)"); }), 5)).toThrow("db_migration_name_occupied:fleet_meta_v1");
		// A TRIGGER of that name does not block the rename: trigger names are their own namespace and a
		// trigger on tasks survives the migration (verified against bun:sqlite), so it must not refuse.
		expect(() => assertDbFormatUsable(mk("v1triggerok", (w) => { toV1(w); w.run("ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;"); w.run("CREATE TRIGGER fleet_meta_v1 AFTER INSERT ON tasks BEGIN SELECT 1; END"); }), 5)).not.toThrow();
		// A view or an index of that name blocks the rename like a table does.
		expect(() => assertDbFormatUsable(mk("v1viewblocked", (w) => { toV1(w); w.run("CREATE VIEW fleet_meta_v1 AS SELECT id FROM tasks"); }), 5)).toThrow("db_migration_name_occupied:fleet_meta_v1");
		expect(() => assertDbFormatUsable(mk("v1indexblocked", (w) => { toV1(w); w.run("CREATE INDEX fleet_meta_v1 ON tasks(id)"); }), 5)).toThrow("db_migration_name_occupied:fleet_meta_v1");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database or sidecar that is a source file an agent runs is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsrc-");
	try {
		mkdirSync(`${d}/a/src`, { recursive: true });
		writeFileSync(`${d}/a/src/setup.ts`, "");
		writeFileSync(`${d}/entry.ts`, "");
		const protection = { protectedPaths: [`${d}/entry.ts`], protectedTrees: [`${d}/a/src`] };
		expect(() => assertDbOutsideSources(`${d}/a/src/setup.ts`, protection)).toThrow("db_in_source_tree");
		expect(() => assertDbOutsideSources(`${d}/a/src/new.db`, protection)).toThrow("db_in_source_tree");
		linkSync(`${d}/entry.ts`, `${d}/alias.db`);
		expect(() => assertDbOutsideSources(`${d}/alias.db`, protection)).toThrow("db_is_executable");
		writeFileSync(`${d}/fleet.db`, "");
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).not.toThrow();
		// An entry point hard-linked as the WAL sidecar of an ordinary database is caught by its sidecar
		// spelling too: the refusal names the sidecar path.
		writeFileSync(`${d}/side.db`, "");
		linkSync(`${d}/entry.ts`, `${d}/side.db-wal`);
		expect(() => assertDbOutsideSources(`${d}/side.db`, protection)).toThrow(`db_is_executable:${d}/side.db-wal`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall does not stop a registration that changed after the first print, and restores the plist it removed", async () => {
	const other = "/srv/other-home/Library/LaunchAgents/x.plist";
	const attempt = async (second: { code: number; path?: string } | "throw") => {
		const { home, target } = mkHome("launchd-recheck-un-");
		try {
			const good = plistFor("x");
			writeFileSync(target, good);
			const calls: string[] = [];
			const reasons: string[] = [];
			let n = 0;
			const printer = async () => { n++; if (n === 1) return { code: 0, path: target }; if (second === "throw") throw new Error("print timed out"); return second; };
			const code = await uninstallService("x", 501, async (...a: string[]) => { calls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer);
			return { code, calls, reasons, plist: existsSync(target) ? readFileSync(target, "utf8") : undefined, good };
		} finally { rmSync(home, { recursive: true, force: true }); }
	};
	for (const second of [{ code: 0, path: other }, "throw" as const, { code: 5 }]) {
		const r = await attempt(second);
		expect(r.code).toBe(1);
		expect(r.calls).toEqual([]); // nothing was stopped
		expect(r.plist).toBe(r.good); // the removed plist is back
		expect(r.reasons.join(" ")).toContain("was not stopped");
	}
	const gone = await attempt({ code: 113 });
	expect(gone.code).toBe(0); // already unloaded: nothing left to stop
	expect(gone.calls).toEqual([]);
	expect(gone.plist).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a database that is a symlinked source entry is refused by inode", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbsym-");
	try {
		mkdirSync(`${d}/a/src`, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		writeFileSync(`${d}/state/setup.db`, "");
		symlinkSync(`${d}/state/setup.db`, `${d}/a/src/setup.ts`);
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/a/src`] };
		expect(() => assertDbOutsideSources(`${d}/state/setup.db`, protection)).toThrow("db_is_source_file");
		writeFileSync(`${d}/state/other.db`, "");
		expect(() => assertDbOutsideSources(`${d}/state/other.db`, protection)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling plist with an invalid UTF-8 byte is refused, while a literal U+FFFD stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-badutf-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const base = sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/o.log`, `${d}/logs-a/e.log`, d);
		const withNote = (note: Buffer) => Buffer.concat([Buffer.from(base.replace("</dict></plist>",  "\t<key>Note</key><string>")), note, Buffer.from("</string>\n</dict></plist>")]);
		writeFileSync(plistA, withNote(Buffer.from([0x61, 0xff, 0x62])));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_plist_unreadable");
		writeFileSync(plistA, withNote(Buffer.from("a\uFFFDb", "utf8")));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the uninstall lock pre-check reserves a loaded sibling's database even when its plist cannot be parsed", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-badsib-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		writeFileSync(plistA, "this is not a plist");
		const lock = `${d}/lock/launchd-apply.lock`;
		const plistB = `${agents}/com.example.b.plist`;
		const q = (label: string) => label === "com.example.a"
			? { status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/lock\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		const lister = () => ["com.example.a"];
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, false, true, q, undefined, { readLoaded: true, listLoaded: lister })).toThrow("sibling_db_overlaps_lock_dir");
		expect(existsSync(`${d}/lock`)).toBe(false);
		// An existing lock file adds no check for other plists, and an unregistered unreadable plist is still skipped.
		mkdirSync(`${d}/lock`, { recursive: true });
		writeFileSync(lock, "");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, false, true, q, undefined, { readLoaded: true, listLoaded: lister })).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database whose result root contains a protected source tree is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-resroot-");
	try {
		const hex = "a".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}/src`, { recursive: true });
		writeFileSync(`${d}/other.db`, "");
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/fleet.db.results/${hex}/src`] };
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).toThrow("result_root_contains_source");
		expect(() => assertDbOutsideSources(`${d}/other.db`, protection)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed source tree's absolute link into a result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailres-");
	try {
		const jail = `${d}/srv/jail`;
		const hex = "b".repeat(64);
		mkdirSync(`${jail}/src`, { recursive: true });
		mkdirSync(`${jail}/state/b.db.results/${hex}`, { recursive: true });
		writeFileSync(`${jail}/state/b.db.results/${hex}/worker.ts`, "// module");
		// The link target is absolute from the SIBLING's root: in-jail /state/... is host <jail>/state/....
		symlinkSync(`/state/b.db.results/${hex}/worker.ts`, `${jail}/src/worker.ts`);
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${jail}/src`], protectedTreeJails: [jail] };
		expect(() => assertDbOutsideSources(`${jail}/state/b.db`, protection)).toThrow("result_root_contains_source");
		expect(() => assertDbOutsideSources(`${jail}/state/other.db`, protection)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("storage of a job loaded from the selected plist under another label stays reserved, a same-label reinstall does not", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-relabel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The file was edited after the job loaded: it now names label b and a new database, while launchd still holds label a with the old one.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/new.db`, `${d}/logs-b/o.log`, `${d}/logs-b/e.log`, d));
		const held = (label: string, db: string) => (l: string) => l === label
			? { status: 0, stdout: `gui/501/${label} = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${db}\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		const run = (q: (l: string) => { status: number; stdout: string }, labels: string[], db: string) =>
			assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, `${d}/lock/launchd-apply.lock`, true, false, q, undefined, { listLoaded: () => labels });
		// Loaded as label a with the old database: an install of label b may not take that database over.
		expect(() => run(held("com.example.a", `${d}/state/old.db`), ["com.example.a"], `${d}/state/old.db`)).toThrow("sibling");
		expect(() => run(held("com.example.a", `${d}/state/old.db`), ["com.example.a"], `${d}/state/old.db-wal`)).toThrow("sibling");
		// Loaded under the selected label itself: an ordinary same-database reinstall passes.
		expect(() => run(held("com.example.b", `${d}/state/old.db`), ["com.example.b"], `${d}/state/old.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Bun executable or entrypoint under the result root is refused, by configured path and by resolved destination", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-resexe-");
	try {
		const hex = "b".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		writeFileSync(`${d}/fleet.db.results/${hex}/bun`, "");
		writeFileSync(`${d}/real-bun`, "");
		symlinkSync(`${d}/fleet.db.results/${hex}/bun`, `${d}/linked-bun`);
		writeFileSync(`${d}/other.db`, "");
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, { protectedPaths: [`${d}/fleet.db.results/${hex}/bun`], protectedTrees: [] })).toThrow("result_root_contains_executable");
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, { protectedPaths: [`${d}/linked-bun`], protectedTrees: [] })).toThrow("result_root_contains_executable"); // the link lives outside, its target inside
		expect(() => assertDbOutsideSources(`${d}/other.db`, { protectedPaths: [`${d}/real-bun`], protectedTrees: [] })).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a job loaded from the selected plist under another label keeps its source protected", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-relabel-src-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/new.db`, `${d}/logs-b/o.log`, `${d}/logs-b/e.log`, d));
		const entryA = `${d}/checkout-a/src/cli.ts`;
		const held = (label: string) => (l: string) => l === label
			? { status: 0, stdout: `gui/501/${label} = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${entryA}\n\t\t--db\n\t\t${d}/state/old.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		const o = { bun: "/usr/local/bin/bun", repo: `${d}/checkout-b` };
		expect(installLogProtection(o, plistB, undefined, held("com.example.a"), () => ["com.example.a"]).protectedPaths).toContain(entryA);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall does not report success when a plist is published again at the live path", async () => {
	for (const where of ["recheck", "bootout"] as const) {
		const { home, target } = mkHome("launchd-republish-");
		try {
			writeFileSync(target, plistFor("x"));
			const reasons: string[] = [];
			const calls: string[] = [];
			let n = 0;
			const printer = async () => {
				n++;
				if (n === 1) return { code: 0, path: target };
				if (where === "recheck") { writeFileSync(target, plistFor("x")); return { code: 113 }; }
				return { code: 0, path: target };
			};
			const run = async (...a: string[]) => { calls.push(a[0]!); if (where === "bootout") writeFileSync(target, plistFor("x")); return 0; };
			const code = await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer);
			expect(code).toBe(1);
			expect(existsSync(target)).toBe(true); // the new plist is left in place
			expect(reasons.join(" ")).toContain("not a complete uninstall");
			// Confirmed absence never runs bootout; only the still-registered case stops the job before reporting.
			if (where === "recheck") expect(calls).toEqual([]);
			else expect(calls).toEqual(["bootout"]);
			// Not a finished uninstall: the recovery copy of the original plist stays for the inspection, and the refusal names it.
			const kept = readdirSync(dirname(target)).filter((f) => f.includes(".uninstall-"));
			expect(kept.length).toBe(1);
			expect(reasons.join(" ")).toContain("the original plist is kept at");
		} finally { rmSync(home, { recursive: true, force: true }); }
	}
});

test.skipIf(process.platform === "win32")("install returns 1 when the published plist is replaced by a byte-identical copy during verification", async () => {
	const { home, target } = mkHome("launchd-identical-");
	try {
		let booted = false;
		const reports: string[] = [];
		const printer = async () => {
			if (booted) { const copy = `${target}.copy`; writeFileSync(copy, readFileSync(target)); renameSync(copy, target); return { code: 0, path: target }; }
			return { code: 113 };
		};
		const code = await installService(target, plistFor("x"), async () => { booted = true; return 0; }, 501, lstatSync, { printer, hasAcl: () => false, report: (m) => reports.push(m) });
		expect(code).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(plistFor("x")); // the replacement stays
		expect(reports.join(" ")).toContain("missing or changed");
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Bun path that reaches the result root through another spelling is refused by identity", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-resalias-");
	try {
		const hex = "c".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		writeFileSync(`${d}/fleet.db.results/${hex}/bun`, "");
		symlinkSync(`${d}/fleet.db.results`, `${d}/alias`);
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, { protectedPaths: [`${d}/alias/${hex}/bun`], protectedTrees: [] })).toThrow("result_root_contains_executable");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// A case-only alias is the spelling the resolved-string check cannot see: on a case-folding volume both names reach
// the same result root, so only the device-and-inode ancestor check can refuse it. The symlink test above stays as
// the control whose resolved spelling already names the root.
test("a Bun path that reaches the result root through a case-only spelling is refused by identity", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rescase-");
	try {
		mkdirSync(`${d}/MiXeD/Store.db.results`, { recursive: true });
		writeFileSync(`${d}/MiXeD/Store.db.results/bun`, "");
		// Probe the volume itself: the upper-case spelling reaches the same directory only when the volume folds
		// case (default APFS, Win32). On a case-sensitive volume the alias names nothing and stays valid.
		const ci = (() => { try { return statSync(`${d}/MIXED`).ino === statSync(`${d}/MiXeD`).ino; } catch { return false; } })();
		const aliasDb = `${d}/mixed/store.db`;
		const aliasBun = `${d}/MIXED/STORE.DB.RESULTS/bun`;
		// The containment is invisible to the string check: the spellings differ by more than a symlink splice.
		expect(aliasBun.startsWith(`${aliasDb}.results`)).toBe(false);
		if (ci) {
			expect(() => assertDbOutsideSources(aliasDb, { protectedPaths: [aliasBun], protectedTrees: [] })).toThrow("result_root_contains_executable");
		} else {
			expect(() => assertDbOutsideSources(aliasDb, { protectedPaths: [aliasBun], protectedTrees: [] })).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// results gc --apply deletes unreferenced digest directories under the result root recursively: a source module
// linked into one disappears with it, and the installed agent can no longer import it.
test.skipIf(process.platform === "win32")("a source module that resolves inside the result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-reslink-");
	try {
		const hex = "d".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		writeFileSync(`${d}/fleet.db.results/${hex}/worker.ts`, "");
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		mkdirSync(`${d}/elsewhere`, { recursive: true });
		writeFileSync(`${d}/elsewhere/util.ts`, "");
		symlinkSync(`${d}/fleet.db.results/${hex}/worker.ts`, `${d}/checkout/src/worker.ts`); // a linked module
		symlinkSync(`${d}/elsewhere/util.ts`, `${d}/checkout/src/util.ts`); // a link that stays outside: fine
		symlinkSync(`${d}/elsewhere`, `${d}/checkout/mods`); // a linked directory outside the result root: fine
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/checkout`] };
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).toThrow("result_root_contains_source");
		expect(() => assertDbOutsideSources(`${d}/other.db`, protection)).not.toThrow(); // no link reaches this result root
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// A chain whose final module lies outside the result root is still unsafe when an intermediate link sits inside
// it: gc removes the unreferenced digest directory with the link, and the chain stops resolving.
test.skipIf(process.platform === "win32")("a source module whose resolution chain passes through the result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-reschain-");
	try {
		const hex = "f".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		mkdirSync(`${d}/outside`, { recursive: true });
		writeFileSync(`${d}/outside/worker.ts`, "");
		symlinkSync(`${d}/outside/worker.ts`, `${d}/fleet.db.results/${hex}/mid.ts`); // the intermediate link lives in the store
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		symlinkSync(`${d}/fleet.db.results/${hex}/mid.ts`, `${d}/checkout/src/worker.ts`);
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/checkout`] };
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).toThrow("result_root_contains_source");
		// Re-pointed at the module directly, every link on the chain stays outside the result root: accepted.
		rmSync(`${d}/checkout/src/worker.ts`);
		symlinkSync(`${d}/outside/worker.ts`, `${d}/checkout/src/worker.ts`);
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// On a case-folding volume the link destination keeps its own spelling while the result root keeps the one from
// --db: the string check cannot match them, so only the device-and-inode ancestor check refuses.
test.skipIf(process.platform === "win32")("a source link that reaches an aliased result root is refused by identity", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-reslc-");
	try {
		mkdirSync(`${d}/MiXeD/Store.db.results/aa`, { recursive: true });
		writeFileSync(`${d}/MiXeD/Store.db.results/aa/worker.ts`, "");
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		symlinkSync(`${d}/MiXeD/Store.db.results/aa/worker.ts`, `${d}/checkout/src/worker.ts`);
		// Probe the volume itself: the upper-case spelling reaches the same directory only when the volume folds case.
		const ci = (() => { try { return statSync(`${d}/MIXED`).ino === statSync(`${d}/MiXeD`).ino; } catch { return false; } })();
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/checkout`] };
		if (ci) {
			expect(() => assertDbOutsideSources(`${d}/mixed/store.db`, protection)).toThrow("result_root_contains_source");
		} else {
			// Case-sensitive: the alias names another result root, which holds nothing and stays valid.
			expect(() => assertDbOutsideSources(`${d}/mixed/store.db`, protection)).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// A linked module directory inside the tree: the modules beneath it resolve through it into the result root.
test.skipIf(process.platform === "win32")("a linked source directory that resolves inside the result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-reslinkdir-");
	try {
		const hex = "e".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}/gen`, { recursive: true });
		writeFileSync(`${d}/fleet.db.results/${hex}/gen/worker.ts`, "");
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		symlinkSync(`${d}/fleet.db.results/${hex}/gen`, `${d}/checkout/src/gen`);
		const protection = { protectedPaths: [] as string[], protectedTrees: [`${d}/checkout`] };
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, protection)).toThrow("result_root_contains_source");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

// Listed by readdir, read, then gone before the conversion: the registration still holds the loaded definition, so
// its log and database paths stay reserved. Without the reservation the SQLite probe that follows could create
// sidecars where the loaded job writes. The bplist magic routes the read through the injected converter, whose real
// failure result is undefined (plutilXml never throws); the file is gone when the converter reports that failure.
test.skipIf(process.platform === "win32")("a sibling plist that vanishes after the listing keeps its loaded paths reserved", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-vanish-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/b.db`, `${d}/logs-b/o.log`, `${d}/logs-b/e.log`, d));
		const stdoutA = `gui/501/com.example.a = {\n\tpath = ${plistA}\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: stdoutA } : { status: 113, stdout: "" };
		let conversions = 0;
		const vanish = () => { conversions++; rmSync(plistA, { force: true }); return undefined; }; // the converter finds the file gone and reports its one failure result
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, q, vanish, { listLoaded: () => ["com.example.a"] });
		// Each conversion-time disappearance check starts with the binary plist present again, and the converter must run.
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		expect(() => run(`${d}/logs-a/daemon.err.log`)).toThrow("db_overlaps_log");
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		expect(() => run(`${d}/state/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		expect(() => run(`${d}/fine.db`)).not.toThrow();
		expect(conversions).toBe(3);
		// Absent at listing time instead: no converter run, and the loaded registration still reserves its paths.
		expect(() => run(`${d}/logs-a/daemon.err.log`)).toThrow("db_overlaps_log");
		expect(conversions).toBe(3);
		// No registration holds the file: a vanished sibling is simply skipped.
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/daemon.err.log`, `${d}/logs-b`, plistB, lock, true, false, () => ({ status: 113, stdout: "" }), vanish, { listLoaded: () => [] })).not.toThrow();
		// A binary plist that still exists but cannot be converted stays a refusal.
		writeFileSync(plistA, Buffer.from("bplist00corrupt"));
		expect(() => assertDbSeparateFromLogs(`${d}/fine.db`, `${d}/logs-b`, plistB, lock, true, false, q, () => undefined, { listLoaded: () => [] })).toThrow("sibling_plist_unreadable");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("protection keeps the proposed plist on the list before it exists (a first install with a successful listing)", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-firstinstall-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		// The directory lists fine but names no b.plist yet: the listing must not replace the proposed plist on the
		// protected list, or an executable or source sitting on that path would not be refused before it is published.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		mkdirSync(`${d}/b/src`, { recursive: true }); writeFileSync(`${d}/b/src/cli.ts`, "//\n"); writeFileSync(`${d}/bun`, "#!/bin/sh\n");
		const prot = installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`);
		expect(prot.protectedPaths).toContain(`${agents}/com.example.b.plist`);
		expect(prot.protectedPaths).toContain(`${agents}/com.example.a.plist`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a symlinked proposed entry protects the resolved module directory, not only the spelled one", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-ownlink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/real/src`, { recursive: true }); writeFileSync(`${d}/real/src/cli.ts`, "//\n");
		mkdirSync(`${d}/b/src`, { recursive: true });
		symlinkSync(`${d}/real/src/cli.ts`, `${d}/b/src/cli.ts`);
		writeFileSync(`${d}/bun`, "#!/bin/sh\n");
		const prot = installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, `${agents}/com.example.b.plist`);
		// Bun loads the entry's relative imports from the resolved directory (on macOS /tmp also resolves under /private).
		const rd = realpathSync(d);
		const i = prot.protectedTrees.indexOf(`${rd}/real/src`);
		expect(i).toBeGreaterThanOrEqual(0);
		expect(prot.protectedTreeJails[i]).toBe(undefined);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an executable or sources under a sibling agent's results root still refuse the database", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibresults-");
	try {
		const hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
		// The sibling results gc deletes unreferenced entries the same way as the agent's own: neither the executable nor the sources may sit under it.
		expect(() => assertDbOutsideSources(`${d}/fine.db`, { protectedPaths: [`${d}/sib.db.results/${hex}/bun`], protectedTrees: [] }, [`${d}/sib.db.results`])).toThrow("sibling_result_root_contains_executable");
		expect(() => assertDbOutsideSources(`${d}/fine.db`, { protectedPaths: [], protectedTrees: [`${d}/sib.db.results/${hex}/work/src`] }, [`${d}/sib.db.results`])).toThrow("sibling_result_root_contains_source");
		// A symlink living outside whose target sits inside the sibling's root is refused the same way.
		mkdirSync(`${d}/sib.db.results/${hex}`, { recursive: true }); writeFileSync(`${d}/sib.db.results/${hex}/bun`, "#!/bin/sh\n");
		symlinkSync(`${d}/sib.db.results/${hex}/bun`, `${d}/linked-bun`);
		expect(() => assertDbOutsideSources(`${d}/fine.db`, { protectedPaths: [`${d}/linked-bun`], protectedTrees: [] }, [`${d}/sib.db.results`])).toThrow("sibling_result_root_contains_executable");
		// The agent's own root keeps its own codes.
		expect(() => assertDbOutsideSources(`${d}/fine.db`, { protectedPaths: [`${d}/fine.db.results/${hex}/bun`], protectedTrees: [] }, [`${d}/sib.db.results`])).toThrow("result_root_contains_executable");
		expect(() => assertDbOutsideSources(`${d}/fine.db`, { protectedPaths: [], protectedTrees: [`${d}/work/src`] }, [`${d}/sib.db.results`])).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a registration that reports the sibling plist through another case spelling still reserves its destinations", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-casereg-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		// Probe the volume: only where the two spellings name one entry can a registration report the other.
		writeFileSync(`${agents}/probe-A.plist`, "");
		let folds = false;
		try { folds = statSync(`${agents}/probe-A.plist`).ino === statSync(`${agents}/probe-a.plist`).ino; } catch { folds = false; }
		rmSync(`${agents}/probe-A.plist`, { force: true });
		if (!folds) return; // case-sensitive volume: the other spelling names another file
		const plistB = `${agents}/com.example.b.plist`;
		const plistC = `${agents}/com.example.c.plist`;
		writeFileSync(plistC, sibPlist("com.example.c", `${d}/state/new.db`, `${d}/logs-c/new-out.log`, `${d}/logs-c/new-err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		// The older job reports the plist through the upper-case directory spelling; on this volume both name one file.
		const otherSpelling = `${d}/LIBRARY/LaunchAgents/com.example.c.plist`;
		const defs: Record<string, { db: string; err: string; path: string }> = {
			"com.example.a": { db: `${d}/state/old.db`, err: `${d}/logs-a/old-err.log`, path: otherSpelling },
			"com.example.c": { db: `${d}/state/newer.db`, err: `${d}/logs-c/loaded-err.log`, path: plistC },
		};
		const q = (label: string) => {
			const def = defs[label];
			if (def === undefined) return { status: 113, stdout: "" };
			return { status: 0, stdout: `gui/501/${label} = {\n\tpath = ${def.path}\n\tstderr path = ${def.err}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${def.db}\n\t\tdaemon\n\t\trun\n\t}\n}\n` };
		};
		const hooks = { listLoaded: () => ["com.example.a", "com.example.c"] };
		// The older job's database sidecar and stderr stay reserved even though its reported spelling differs in case.
		expect(() => assertDbSeparateFromLogs(`${d}/state/old.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar");
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/old-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_log");
		// The current label's loaded destinations stay reserved as well.
		expect(() => assertDbSeparateFromLogs(`${d}/state/newer.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar");
		expect(() => assertDbSeparateFromLogs(`${d}/logs-c/loaded-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_log");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("every registration loaded from one sibling file reserves its destinations, not just the label the file names now", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-twojobs-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const plistC = `${agents}/com.example.c.plist`;
		// c.plist was edited after the old job loaded: the file now names label c and new destinations, while launchd
		// still holds the old job under label a with the old destinations, both loaded from the same file.
		writeFileSync(plistC, sibPlist("com.example.c", `${d}/state/new.db`, `${d}/logs-c/new-out.log`, `${d}/logs-c/new-err.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		const defs: Record<string, { db: string; err: string }> = {
			"com.example.a": { db: `${d}/state/old.db`, err: `${d}/logs-a/old-err.log` },
			// The loaded definition of the file's current label gets its own database, distinct from the disk plist's:
			// reserving only the first loaded registration (or only the disk definition) is then visible in the assertions.
			// A stderr path distinct from the disk plist's: a regression that reserves only one definition's log is visible.
			"com.example.c": { db: `${d}/state/newer.db`, err: `${d}/logs-c/loaded-err.log` },
		};
		const q = (label: string) => {
			const def = defs[label];
			if (def === undefined) return { status: 113, stdout: "" };
			return { status: 0, stdout: `gui/501/${label} = {\n\tpath = ${plistC}\n\tstderr path = ${def.err}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${def.db}\n\t\tdaemon\n\t\trun\n\t}\n}\n` };
		};
		const hooks = { listLoaded: () => ["com.example.a", "com.example.c"] };
		// The old job's loaded database, sidecars and log stay reserved even though the file names label c now.
		expect(() => assertDbSeparateFromLogs(`${d}/state/old.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar");
		expect(() => assertDbSeparateFromLogs(`${d}/state/old.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar");
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/old-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_log");
		// The file's current label still reserves its own loaded destinations, independently of the disk plist's.
		expect(() => assertDbSeparateFromLogs(`${d}/state/new.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar"); // the disk plist's database
		expect(() => assertDbSeparateFromLogs(`${d}/state/newer.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_sibling_sidecar"); // the loaded registration's database sidecar
		expect(() => assertDbSeparateFromLogs(`${d}/logs-c/new-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_log"); // the disk plist's stderr
		expect(() => assertDbSeparateFromLogs(`${d}/logs-c/loaded-err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).toThrow("db_overlaps_log"); // the second loaded job's stderr
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, hooks)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("only ENOENT means no database: another inspection error does not skip the format probe", () => {
	let probed = false;
	const open = () => { probed = true; throw new Error("unreachable"); };
	const failing = (code: string) => () => { const e = new Error(`${code}: injected`) as NodeJS.ErrnoException; e.code = code; throw e; };
	// EACCES propagates; the probe never runs.
	expect(() => assertDbFormatUsable("/mnt-x/fleet.db", 2, open as never, undefined, undefined, failing("EACCES") as never)).toThrow("EACCES");
	expect(probed).toBe(false);
	// ENOENT (and ENOTDIR, which proves no file can exist at the path) is confirmed absence: no probe either.
	expect(() => assertDbFormatUsable("/mnt-x/fleet.db", 2, open as never, undefined, undefined, failing("ENOENT") as never)).not.toThrow();
	expect(() => assertDbFormatUsable("/mnt-x/fleet.db", 2, open as never, undefined, undefined, failing("ENOTDIR") as never)).not.toThrow();
	expect(probed).toBe(false);
});

test.skipIf(process.platform === "win32")("an executable chain whose intermediate link lies inside the result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-exechain-");
	try {
		const hex = "c".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		writeFileSync(`${d}/real-bun`, "");
		symlinkSync(`${d}/real-bun`, `${d}/fleet.db.results/${hex}/mid`); // the hop that dies with its digest directory at the next results gc
		symlinkSync(`${d}/fleet.db.results/${hex}/mid`, `${d}/bun`); // the configured path: both endpoints lie outside the root
		writeFileSync(`${d}/other.db`, "");
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, { protectedPaths: [`${d}/bun`], protectedTrees: [] })).toThrow("result_root_contains_executable");
		// A chain that stays outside the root passes.
		symlinkSync(`${d}/real-bun`, `${d}/mid2`);
		symlinkSync(`${d}/mid2`, `${d}/bun2`);
		expect(() => assertDbOutsideSources(`${d}/fleet.db`, { protectedPaths: [`${d}/bun2`], protectedTrees: [] })).not.toThrow();
		expect(() => assertDbOutsideSources(`${d}/other.db`, { protectedPaths: [`${d}/bun`], protectedTrees: [] })).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("uninstall of a loaded job whose plist is already gone refuses when a plist appears during the stop", async () => {
	const { home, target } = mkHome("launchd-stopcheck-");
	try {
		const reasons: string[] = [];
		let calls = 0;
		const replacement = plistFor("x", "\t<key>N</key><integer>9</integer>\n");
		// A writer that does not follow this tool publishes a plist while the stop runs.
		const run = async (...a: string[]) => { calls++; expect(a[0]).toBe("bootout"); writeFileSync(target, replacement); return 0; };
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), printer(0, target))).toBe(1);
		expect(calls).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(replacement); // the replacement is left in place, byte for byte
		expect(reasons.length).toBe(1);
		expect(reasons[0]).toContain("not a complete uninstall");
		// When the path stays absent, the stop still succeeds.
		rmSync(target, { force: true });
		expect(await uninstallService("x", 501, async () => 0, (p) => rmSync(p, { force: true }), home, () => {}, printer(0, target))).toBe(0);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall reports an unverifiable plist path instead of a finished uninstall", async () => {
	if (process.getuid?.() === 0) return; // root bypasses the directory mode
	const { home, dir, target } = mkHome("launchd-unverifiable-");
	try {
		// The plist is already gone and the job is loaded from that path: after the stop the path cannot be checked
		// (the directory is unsearchable), so this is not a complete uninstall.
		const reasonsA: string[] = [];
		const stop = async () => { chmodSync(dir, 0o000); return 0; };
		expect(await uninstallService("x", 501, stop, (p) => rmSync(p, { force: true }), home, (r) => reasonsA.push(r), printer(0, target))).toBe(1);
		expect(reasonsA.length).toBe(1);
		expect(reasonsA[0]).toContain("could not be checked");
		chmodSync(dir, 0o700);
		// The plist is removed and the path cannot be checked afterwards either.
		writeFileSync(target, plistFor("x"));
		const reasonsB: string[] = [];
		const remove = (p: string) => { rmSync(p, { force: true }); chmodSync(dir, 0o000); };
		expect(await uninstallService("x", 501, async () => 0, remove, home, (r) => reasonsB.push(r), printer(113))).toBe(1);
		expect(reasonsB.length).toBe(1);
		expect(reasonsB[0]).toContain("could not be checked");
		// An inspectable absent path still completes.
		chmodSync(dir, 0o700);
		writeFileSync(target, plistFor("x"));
		expect(await uninstallService("x", 501, async () => 0, (p) => rmSync(p, { force: true }), home, () => {}, printer(113))).toBe(0);
	} finally { try { chmodSync(dir, 0o700); } catch { /* already gone */ } rmSync(home, { recursive: true, force: true }); }
});

test("uninstall refuses when a replacement plist appears during the stop of a job whose plist vanished while it was queried", async () => {
	const { home, target } = mkHome("launchd-vanish-stop-");
	try {
		const replacement = plistFor("x", "\t<key>N</key><integer>9</integer>\n");
		const reasons: string[] = [];
		writeFileSync(target, plistFor("x"));
		// The plist disappears while the service is queried, so the second snapshot finds nothing and there is no recovery copy.
		const vanishing = async () => { rmSync(target, { force: true }); return { code: 0, path: target }; };
		// A writer that does not follow this tool publishes a replacement during the stop.
		const run = async (...a: string[]) => { expect(a[0]).toBe("bootout"); writeFileSync(target, replacement); return 0; };
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home, (r) => reasons.push(r), vanishing)).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(replacement); // the replacement is left in place, byte for byte
		expect(reasons.length).toBe(1);
		expect(reasons[0]).toContain("not a complete uninstall");
		// When nothing is published, the stop of the vanished plist's job still succeeds.
		writeFileSync(target, plistFor("x"));
		expect(await uninstallService("x", 501, async () => 0, (p) => rmSync(p, { force: true }), home, () => {}, vanishing)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's database, sidecars and result store are reserved under its RootDirectory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jaildb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The jailed sibling's in-jail --db ${d}/inner/state/a.db names the HOST path ${d}/jail${d}/inner/state/a.db: the
		// SQLite files the running job writes live under its root, so an install that targets them must be refused...
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/inner/state/a.db`, "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		// ...and a relative --db resolves against the jailed WorkingDirectory: on the host, again under the root.
		writeFileSync(`${agents}/com.example.c.plist`, sibPlist("com.example.c", "rel.db", "/logs-c/out.log", "/logs-c/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail2</string><key>WorkingDirectory</key><string>/work</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/jail${d}/inner/state/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail${d}/inner/state/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail${d}/inner/state/a.db.results`)).toThrow(/db_overlaps_sibling/);
		expect(run(`${d}/jail2/work/rel.db-shm`)).toThrow("db_overlaps_sibling_sidecar");
		// The exact unjailed path is the passing control: the mapping replaces it instead of adding it.
		expect(run(`${d}/inner/state/a.db`)).not.toThrow();
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's relative log path is reserved under its RootDirectory and working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailrellog-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// launchd opens a relative StandardErrorPath after changing to the working directory inside the jail: on the
		// host the destination lives under the root.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>WorkingDirectory</key><string>/work</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/jail/work/logs/err.log`)).toThrow(/db_overlaps_log/);
		// An absent jailed sibling cannot write outside its root: the bare spelling of its log destination is free.
		expect(run(`${d}/work/logs/err.log`)).not.toThrow();
		expect(run("/work/logs/err.log")).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's database path is resolved inside the jail, following symlinks from the root", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailsym-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Inside the jail /state is a symlink to /data: both name paths inside the jail, so the host files live under
		// ${d}/jail/data. resolveDest alone would follow the target from the HOST root and reserve /data instead.
		mkdirSync(`${d}/jail/data`, { recursive: true });
		symlinkSync("/data", `${d}/jail/state`);
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/jail/data/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail/data/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail/data/a.db.results`)).toThrow(/db_overlaps_sibling/);
		// control: an ordinary directory inside the jail stays free
		expect(run(`${d}/jail/other/a.db`)).not.toThrow();
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling whose jail cannot be inspected is refused instead of reserving a guess", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailnoaccess-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		mkdirSync(`${d}/jail/private`, { recursive: true });
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/private/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		// Inject EACCES at the lookup of the child inside the jail: a mode-000 directory cannot guarantee it
		// (root and CAP_DAC_OVERRIDE bypass the mode), but the resolver must treat any inspection failure as
		// unverifiable rather than absence.
		const denied = (p: string): never => { const e = new Error(`denied: ${p}`) as NodeJS.ErrnoException; e.code = "EACCES"; throw e; };
		// The resolver walks the PHYSICAL jail spelling (macOS maps /var to /private/var), so match that.
		const realJail = realpathSync(`${d}/jail`);
		const injecting: typeof lstatSync = ((p: Parameters<typeof lstatSync>[0]) => (typeof p === "string" && (p === `${realJail}/private` || p.startsWith(`${realJail}/private/`))) ? denied(p) : lstatSync(p)) as typeof lstatSync;
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE, undefined, { lstatSync: injecting })).toThrow("sibling_state_unclear");
		// Control: the same lookup succeeding (or confirming absence) permits the install.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE, undefined, { lstatSync: ((p: Parameters<typeof lstatSync>[0]) => lstatSync(p)) as typeof lstatSync })).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling whose loaded definition disagrees with its plist is refused: the loaded root cannot be established", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailedit-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		const lock = `${d}/lock/launchd-apply.lock`;
		writeFileSync(plistA, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		const printOut = (db: string) => `gui/501/x = {\n\tpath = ${plistA}\n\tstdout path = /logs/out.log\n\tstderr path = /logs/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${db}\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const run = (db: string, q: (label: string) => { status: number; stdout: string }) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, q);
		// The loaded definition names a different database than the file: the RootDirectory may have been edited as
		// well, and launchctl print does not report the loaded job's root, so nothing can be reserved safely.
		const qEdited = (label: string) => label === "com.example.a" ? { status: 0, stdout: printOut("/state/old.db") } : { status: 113, stdout: "" };
		expect(run(`${d}/b.db`, qEdited)).toThrow("sibling_state_unclear:com.example.a");
		// Only RootDirectory differs between the loaded definition and the file: matching arguments, working directory
		// and logs cannot rule out a RootDirectory-only edit after the load, and launchctl print does not report the
		// loaded job's root, so the root cannot be established and the install is refused. Reserving under the file's
		// root alone would leave the old root's database, sidecars and result store unprotected.
		const qSame = (label: string) => label === "com.example.a" ? { status: 0, stdout: printOut("/state/a.db") } : { status: 113, stdout: "" };
		expect(run(`${d}/jail/state/a.db`, qSame)).toThrow("sibling_state_unclear:com.example.a");
		expect(run("/state/a.db", qSame)).toThrow("sibling_state_unclear:com.example.a");
		expect(run(`${d}/b.db`, qSame)).toThrow("sibling_state_unclear:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a removed sibling plist found through a case-folded directory spelling keeps its loaded paths reserved", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-originfold-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/b.db`, `${d}/logs-b/o.log`, `${d}/logs-b/e.log`, d));
		const lock = `${d}/lock/launchd-apply.lock`;
		// The loaded registration names its plist through a case-folded spelling of the same directory. On a
		// case-insensitive volume that is the same origin: the registration must be reserved like one found through
		// the exact spelling. On a case-sensitive volume the spellings name different directories, so the file
		// handling (replacement, stand-in) does not reach it, but its loaded log destinations are still reserved:
		// a registration anywhere in the GUI domain keeps writing to them.
		const folded = `${join(d, "LIBRARY", "LaunchAgents")}/com.example.a.plist`;
		const stdoutA = `gui/501/com.example.a = {\n\tpath = ${folded}\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: stdoutA } : { status: 113, stdout: "" };
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })();
		const run = (db: string) => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, q, undefined, { listLoaded: () => ["com.example.a"] });
		if (ci) {
			// a.plist is absent from the listing: the loaded registration still reserves its stderr log, before the SQLite probe.
			expect(() => run(`${d}/logs-a/daemon.err.log`)).toThrow("db_overlaps_log");
			expect(() => run(`${d}/fine.db`)).not.toThrow();
		} else {
			// A case-sensitive volume: the folded spelling names a different directory, so the registration is no
			// sibling of this file, but its loaded stderr destination is reserved across the GUI domain anyway.
			expect(() => run(`${d}/logs-a/daemon.err.log`)).toThrow("db_overlaps_log");
			expect(() => run(`${d}/fine.db`)).not.toThrow(); // a separate destination still passes
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling plist read through a case-folded directory spelling that vanishes at conversion keeps its loaded paths reserved", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-heldfold-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistA, Buffer.from("bplist00vanished"));
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/b.db`, `${d}/logs-b/o.log`, `${d}/logs-b/e.log`, d));
		const foldedA = `${join(d, "LIBRARY", "LaunchAgents")}/com.example.a.plist`;
		const stdoutA = `gui/501/com.example.a = {\n\tpath = ${foldedA}\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: stdoutA } : { status: 113, stdout: "" };
		const vanish = () => { rmSync(plistA, { force: true }); return undefined; }; // the converter finds the file gone and reports its one failure result
		const lock = `${d}/lock/launchd-apply.lock`;
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })();
		if (ci) {
			// Listed, then gone before the conversion: the registration found through the folded spelling of the same
			// directory holds this file, so its loaded definition stands in and reserves its stderr log.
			expect(() => assertDbSeparateFromLogs(`${d}/logs-a/daemon.err.log`, `${d}/logs-b`, plistB, lock, true, false, q, vanish, { listLoaded: () => ["com.example.a"] })).toThrow("db_overlaps_log");
		} else {
			// A case-sensitive volume: the folded spelling names a different directory, so the registration is no
			// sibling of this file, but its loaded stderr destination is reserved across the GUI domain anyway.
			expect(() => assertDbSeparateFromLogs(`${d}/logs-a/daemon.err.log`, `${d}/logs-b`, plistB, lock, true, false, q, vanish, { listLoaded: () => ["com.example.a"] })).toThrow("db_overlaps_log");
			expect(() => assertDbSeparateFromLogs(`${d}/fine.db`, `${d}/logs-b`, plistB, lock, true, false, q, vanish, { listLoaded: () => ["com.example.a"] })).not.toThrow(); // a separate destination still passes
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a job loaded from another home's LaunchAgents keeps its log destinations reserved", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-otherhome-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Agent A was registered under a command-local HOME override: its plist lives in ANOTHER home's
		// LaunchAgents, so it is no sibling of B's directory (nothing replaces its plist or stops its job).
		// Its loaded stdout/stderr destinations are live across the GUI domain either way: a database accepted
		// where A appends is initialized over A's log, and A's next write damages B's SQLite file.
		const stdoutA = `gui/501/com.example.a = {\n\tpath = ${d}/other-home/Library/LaunchAgents/com.example.a.plist\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: stdoutA } : { status: 113, stdout: "" };
		const lock = `${d}/lock/launchd-apply.lock`;
		const loaded = { listLoaded: () => ["com.example.a"] };
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/daemon.err.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, loaded)).toThrow("db_overlaps_log:");
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/daemon.out.log`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, loaded)).toThrow("db_overlaps_log:");
		// B's own log destinations must not land on A's either.
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-a`, plistB, lock, true, false, q, undefined, loaded)).toThrow("log_shared_with_sibling:");
		// A's loaded database is reserved across the domain too: claiming it, or a sidecar SQLite creates
		// next to it (the WAL the finding names), as B's database puts two stores on one file.
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, loaded)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db-wal`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, loaded)).toThrow("db_overlaps_sibling_sidecar:");
		// Separate destinations still pass.
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, lock, true, false, q, undefined, loaded)).not.toThrow();
		// The same registration's executable and source tree stay protected from this install's logs even
		// though its plist lives in another home: B's stdout as a source alias of A's entry is refused,
		// and a separate log passes.
		mkdirSync(`${d}/work/src`, { recursive: true });
		writeFileSync(`${d}/work/src/cli.ts`, "// fleet entry");
		const prot = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, plistB, undefined, q, loaded.listLoaded);
		expect(prot.protectedPaths).toContain(`${d}/work/src/cli.ts`);
		expect(prot.protectedTrees).toContain(`${d}/work/src`);
		mkdirSync(`${d}/logs-b`, { recursive: true });
		linkSync(`${d}/work/src/cli.ts`, `${d}/logs-b/daemon.out.log`);
		expect(() => checkLogFiles(`${d}/logs-b`, prot.protectedPaths, undefined, prot.protectedTrees, undefined, undefined, [], [], prot.protectedTreeJails)).toThrow("log_path_is_entrypoint:");
		rmSync(`${d}/logs-b/daemon.out.log`);
		writeFileSync(`${d}/logs-b/daemon.out.log`, "o");
		expect(() => checkLogFiles(`${d}/logs-b`, prot.protectedPaths, undefined, prot.protectedTrees, undefined, undefined, [], [], prot.protectedTreeJails)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a job loaded from another home keeps its plist out of the proposed result root", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-otherhomeplist-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Agent A was registered under a command-local HOME override, and its plist lives inside an
		// unreferenced digest directory under the result root B's database would claim: install passes with
		// A's executable, working directory, logs and database all outside the root, then results gc --apply
		// deletes the digest directory and A has no plist to load at its next login.
		const dump = (origin: string) => `gui/501/com.example.a = {\n\tpath = ${origin}\n\tworking directory = ${d}/work\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (origin: string) => (l: string) => l === "com.example.a" ? { status: 0, stdout: dump(origin) } : { status: 113, stdout: "" };
		const loaded = { listLoaded: () => ["com.example.a"] };
		const inside = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, plistB, undefined, q(`${d}/b.db.results/${"a".repeat(64)}/com.example.a.plist`), loaded.listLoaded);
		expect(inside.protectedPaths).toContain(`${d}/b.db.results/${"a".repeat(64)}/com.example.a.plist`);
		expect(() => assertDbOutsideSources(`${d}/b.db`, inside)).toThrow("result_root_contains_executable:");
		// An origin outside the proposed root stays valid.
		const outside = installLogProtection({ bun: `${d}/bbin-bun`, repo: `${d}/b` }, plistB, undefined, q(`${d}/other-home/Library/LaunchAgents/com.example.a.plist`), loaded.listLoaded);
		expect(() => assertDbOutsideSources(`${d}/b.db`, outside)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a job loaded from another home keeps its working directory reserved from the result root", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-otherhomewd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Agent A was registered under a command-local HOME override with a working directory inside the
		// digest tree B's result store would claim: the next results gc --apply would delete it, and A
		// cannot start with its configured working directory.
		const dump = (wd: string) => `gui/501/com.example.a = {\n\tpath = ${d}/other-home/Library/LaunchAgents/com.example.a.plist\n\tworking directory = ${wd}\n\tstdout path = ${d}/logs-a/daemon.out.log\n\tstderr path = ${d}/logs-a/daemon.err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n`;
		const q = (wd: string) => (l: string) => l === "com.example.a" ? { status: 0, stdout: dump(wd) } : { status: 113, stdout: "" };
		const lock = `${d}/lock/launchd-apply.lock`;
		const loaded = { listLoaded: () => ["com.example.a"] };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q(`${d}/b.db.results/deep/wd`), undefined, loaded)).toThrow("results_contains_sibling_workdir:");
		// A working directory outside the proposed root stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, lock, true, false, q(`${d}/elsewhere/wd`), undefined, loaded)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling working directory inside the proposed result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-wdgc-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The sibling's working directory sits inside another agent's future result root, below a digest
		// directory: the next results gc would delete the unreferenced digest above it, stranding the sibling.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/b.db.results/${"a".repeat(64)}/work</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir");
		// The same working directory is outside another database's result root: valid there.
		expect(() => assertDbSeparateFromLogs(`${d}/state/other.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling working directory reaching its target through a link inside the proposed result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-wdgclink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The sibling's working directory ends at real-work, outside the proposed result root, but reaches it
		// through a symlink inside a digest directory below that root: the next results gc deletes the link and
		// launchd can no longer enter the configured path.
		const digest = `${d}/state/b.db.results/${"a".repeat(64)}`;
		mkdirSync(`${d}/real-work`, { recursive: true });
		mkdirSync(digest, { recursive: true });
		symlinkSync(`${d}/real-work`, `${digest}/link`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(digest)}/link</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/real-work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir_link:");
		// The destination itself is outside the root: another database's install stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/state/other.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// No symlink is needed: an EXISTING digest directory traversed before ".." is just as removable by
		// results gc, and launchd then cannot enter the configured path even though /state/work-a survives.
		rmSync(`${agents}/com.example.a.plist`);
		mkdirSync(`${d}/state/work-a`, { recursive: true });
		writeFileSync(`${agents}/com.example.c.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.c</string><key>WorkingDirectory</key><string>${xmlEsc(digest)}/../../work-a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work-a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/c.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-c/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-c/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir_transit:");
		// The direct path to the same existing destination stays valid.
		writeFileSync(`${agents}/com.example.c.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.c</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/work-a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work-a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/c.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-c/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-c/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling database path reaching its file through a link inside the proposed result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibdblink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The sibling's --db resolves to a file outside the proposed result root, but reaches it through a
		// symlink inside a digest directory below that root: results gc deletes the link and the sibling
		// cannot reopen its database through the configured path.
		const digest = `${d}/state/b.db.results/${"a".repeat(64)}`;
		mkdirSync(`${d}/disk-a`, { recursive: true });
		mkdirSync(digest, { recursive: true });
		symlinkSync(`${d}/disk-a`, `${digest}/link`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(digest)}/link/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_db_link:");
		// The resolved file is outside the root: another database's install stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/state/other.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling log path reaching its file through a link inside the proposed result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibloglink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The sibling's stderr resolves to a file outside the proposed result root, but reaches it through a
		// symlink inside a digest directory below that root: results gc deletes the link and launchd cannot
		// reopen the log through the configured path when the sibling starts.
		const digest = `${d}/state/b.db.results/${"a".repeat(64)}`;
		mkdirSync(`${d}/disk-a`, { recursive: true });
		mkdirSync(digest, { recursive: true });
		symlinkSync(`${d}/disk-a`, `${digest}/link`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(digest)}/link/a.err</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_log_link:");
		// A chain that stays outside the proposed result root stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/state/other.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an unloaded sibling plist named with an uppercase suffix still reserves its database", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-upperplist-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// launchctl's loader accepts a *.plist name case-insensitively: A.PLIST can load even though a
		// lowercase-only suffix test would skip it. Its declared storage must be reserved either way.
		writeFileSync(`${agents}/com.example.a.PLIST`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log redirected to the checkout's bunfig.toml is refused like a preload", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logbunfig-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/repo/src`, { recursive: true });
		mkdirSync(`${d}/logs-b`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Daemon output appended to the config breaks every later launch, and the preload inventory never
		// names the config file itself: the protected list covers it directly.
		writeFileSync(`${d}/repo/bunfig.toml`, `preload = ["./setup.ts"]\n`);
		symlinkSync(`${d}/repo/bunfig.toml`, `${d}/logs-b/daemon.out.log`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/repo/bunfig.toml`);
		expect(() => checkLogFiles(`${d}/logs-b`, protection.protectedPaths, `${d}/state/b.db.results`, protection.protectedTrees, `${d}/state/b.db`, undefined, [], [], protection.protectedTreeJails)).toThrow("log_path_is_entrypoint:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a stopped sibling's bunfig.toml preloads join the protected inventory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibfig-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/fleet-a/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/fleet-a/src/cli.ts`, "// fleet entry");
		// An empty setup.ts outside src still loads before the sibling's entry on every start: taking it as a
		// database would write SQLite into the module the sibling preloads.
		writeFileSync(`${d}/fleet-a/bunfig.toml`, `preload = ["./setup.ts"]\n`);
		writeFileSync(`${d}/fleet-a/setup.ts`, "");
		// The job's working directory is the checkout, so its bunfig.toml is the default project config Bun reads.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/fleet-a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet-a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/fleet-a`)}/setup.ts`);
		// The config file itself corrupts like a preload when a log lands on it. It is protected in its
		// physical spelling: the working directory is kernel-resolved first (macOS: /var -> /private/var).
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/fleet-a`)}/bunfig.toml`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's default bunfig.toml is found from its working directory, not the checkout", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-wdfig-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		mkdirSync(`${d}/runtime`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/checkout/src/cli.ts`, "// fleet entry");
		// Bun resolves the default project config from the runtime's effective working directory, never from
		// beside the entry (verified against bun: an absolute entry run from another directory reads THAT
		// directory's bunfig.toml). An empty setup.ts there still loads before the sibling's entry on every
		// start: taking it as a database would write SQLite into the module the sibling preloads.
		writeFileSync(`${d}/runtime/bunfig.toml`, `preload = ["./setup.ts"]\n`);
		writeFileSync(`${d}/runtime/setup.ts`, "");
		writeFileSync(`${d}/checkout/bunfig.toml`, `preload = ["./not-loaded.ts"]\n`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/runtime</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/checkout/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/runtime`)}/setup.ts`);
		// Physical spelling, like the preloads: the working directory is kernel-resolved first.
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/runtime`)}/bunfig.toml`);
		// The checkout's bunfig.toml is not read when the working directory is elsewhere.
		expect(protection.protectedPaths).not.toContain(`${realpathSync(`${d}/checkout`)}/bunfig.toml`);
		expect(protection.protectedPaths).not.toContain(`${d}/checkout/bunfig.toml`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's --config= selects the protected config and its preloads", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibconfig-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/fleet-a/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/fleet-a/src/cli.ts`, "// fleet entry");
		// --config=<file> replaces the checkout's bunfig.toml (the separate-token form consumes no value):
		// daemon output appended to the selected config breaks the sibling's next start, so the file and
		// the preloads it names join the protected inventory.
		writeFileSync(`${d}/agent-a.toml`, `preload = ["./setup.ts"]\n`);
		writeFileSync(`${d}/setup.ts`, "");
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--config=${xmlEsc(d)}/agent-a.toml</string><string>${xmlEsc(d)}/fleet-a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/agent-a.toml`);
		expect(protection.protectedPaths).toContain(`${realpathSync(d)}/setup.ts`);
		// The checkout's bunfig.toml is not read when --config selects another file.
		expect(protection.protectedPaths).not.toContain(`${d}/fleet-a/bunfig.toml`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an unrelated job carrying the daemon and run tokens reserves no Fleet database", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-echo-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/state/work`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// /bin/echo daemon run never opens a Fleet database: nothing of it is reserved, and a Fleet agent may
		// take the path the two-token inference would have blocked.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/work</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/work/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a proposed database on a missing dependency's path is refused by spelling, not inode", () => {
	// The sibling's executable is temporarily absent (an unmounted /runtime): no inode exists to compare,
	// but the configured path is still the sibling's. A database that IS that path, or that sits where a
	// directory above it must be created, is refused; a database beside it stays valid.
	const protection = { protectedPaths: ["/runtime/bin/bun"], protectedTrees: [] as string[] };
	expect(() => assertDbOutsideSources("/runtime/bin/bun", protection)).toThrow("db_overlaps_executable:/runtime/bin/bun");
	expect(() => assertDbOutsideSources("/runtime", protection)).toThrow("db_overlaps_executable:/runtime/bin/bun");
	expect(() => assertDbOutsideSources("/state/b.db", protection)).not.toThrow();
	if (process.platform !== "win32") {
		// The configured path also reaches its slot through a symlink: current -> release with the leaf
		// temporarily absent. The unresolved spelling compares clean, so the resolved one must refuse too.
		const d = mkdtempSync(tmpdir() + "/launchd-depresolve-");
		try {
			mkdirSync(`${d}/release`, { recursive: true });
			symlinkSync(`${d}/release`, `${d}/current`);
			const linked = { protectedPaths: [`${d}/current/bin/bun`], protectedTrees: [] as string[] };
			expect(() => assertDbOutsideSources(`${d}/release/bin/bun`, linked)).toThrow(`db_overlaps_executable:${d}/current/bin/bun`);
			expect(() => assertDbOutsideSources(`${d}/release/bin/other.db`, linked)).not.toThrow(); // beside it stays valid
		} finally { rmSync(d, { recursive: true, force: true }); }
	}
});

test("a missing dependency name reserves its slot under the parent volume's case rules", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-depfold-");
	try {
		// The sibling's executable is temporarily absent: no inode exists to compare, so the reservation is by
		// name under the resolved parent volume's rules. Probe the volume the way the scanfold test does.
		mkdirSync(`${d}/bin`, { recursive: true });
		let folds = false;
		try { folds = statSync(`${d}/bin`).ino === statSync(`${d}/BIN`).ino; } catch { folds = false; }
		const protection = { protectedPaths: [`${d}/bin/bun`], protectedTrees: [] as string[] };
		if (folds) {
			// Case-folding volume: BUN names the sibling's bun slot, and the daemon would create SQLite there.
			expect(() => assertDbOutsideSources(`${d}/bin/BUN`, protection)).toThrow("db_overlaps_executable:");
			expect(() => assertDbOutsideSources(`${d}/bin/bUNx`, protection)).not.toThrow(); // a genuinely different name stays allowed
		} else {
			// Case-sensitive volume: BUN and bun stay distinct names.
			expect(() => assertDbOutsideSources(`${d}/bin/BUN`, protection)).not.toThrow();
			expect(() => assertDbOutsideSources(`${d}/bin/bun`, protection)).toThrow("db_overlaps_executable:");
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the storage scan excludes the selected plist by file origin, not name spelling", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-scanfold-");
	try {
		// Probe the volume: only where two case spellings name one entry can the directory list the selected
		// plist under another case (X.plist for a target of x.plist).
		writeFileSync(`${d}/probe-A.plist`, "");
		let folds = false;
		try { folds = statSync(`${d}/probe-A.plist`).ino === statSync(`${d}/probe-a.plist`).ino; } catch { folds = false; }
		rmSync(`${d}/probe-A.plist`, { force: true });
		if (!folds) return; // case-sensitive volume: X.plist and x.plist are distinct entries
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		// The volume stores the selected plist under the upper-case name. A spelled compare would scan it as
		// a sibling and refuse the reinstall's database as overlapping itself.
		writeFileSync(`${agents}/X.plist`, sibPlist("x", `${d}/state/x.db`, `${d}/logs-x/out.log`, `${d}/logs-x/err.log`, d));
		const probe = () => {};
		expect(() => installDbPreflight({ db: `${d}/state/x.db`, cap: 2, logDir: `${d}/logs-x` }, `${agents}/x.plist`, `${d}/lock/launchd-apply.lock`, probe, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("an inventory error in the previous plist refuses the log protection instead of dropping the old checkout", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevunclear-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/fleet-a/src`, { recursive: true });
		writeFileSync(`${d}/fleet-a/src/cli.ts`, "// fleet entry");
		// A basic-string escape this resolver cannot reproduce (\t): configPreloads refuses the inventory.
		// Swallowing that error would silently drop the previous checkout's executables from the protection,
		// so a log could land on them; confirmed absence (no previous plist) is the only skipped case.
		writeFileSync(`${d}/fleet-a/bunfig.toml`, `preload = ["./a\\tb.ts"]\n`);
		writeFileSync(`${agents}/x.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>x</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/fleet-a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet-a/src/cli.ts</string><string>daemon</string><string>run</string></array></dict></plist>`);
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, `${agents}/x.plist`)).toThrow("bunfig_preload_unclear:");
		// No previous plist at all (a fresh, empty agents directory): confirmed absence, nothing to protect.
		const empty = join(d, "empty", "LaunchAgents");
		mkdirSync(empty, { recursive: true });
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, `${empty}/y.plist`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a planned log directory on a protected path is refused before anything is created", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plannedexec-");
	try {
		mkdirSync(`${d}/runtime/bin`, { recursive: true });
		// The sibling's bun is temporarily absent: mkdir -p through the ".." spelling would create
		// runtime/bin/bun as a DIRECTORY, and the append probe only ever checks the two log files.
		expect(() => assertLogDirsClearOfProtected(`${d}/runtime/bin/bun/../fleet-logs`, [`${d}/runtime/bin/bun`])).toThrow("log_dir_overlaps_protected:");
		// A log directory that plans no directory at a protected path stays valid.
		expect(() => assertLogDirsClearOfProtected(`${d}/runtime/fleet-logs`, [`${d}/runtime/bin/bun`])).not.toThrow();
		// Everything already existing plans nothing.
		mkdirSync(`${d}/runtime/fleet-logs`);
		expect(() => assertLogDirsClearOfProtected(`${d}/runtime/fleet-logs`, [`${d}/runtime/bin/bun`])).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a missing log at a protected executable's path is refused before creation", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logprotected-");
	try {
		mkdirSync(`${d}/runtime`, { recursive: true });
		// The stopped sibling's bun is temporarily absent: creating the log here would occupy its slot, and
		// the inode checks see nothing because the executable is missing.
		expect(() => checkLogFiles(`${d}/runtime`, [`${d}/runtime/daemon.out.log`])).toThrow("log_path_is_protected:daemon.out.log");
		expect(existsSync(`${d}/runtime/daemon.out.log`)).toBe(false);
		// A protected dependency BELOW the missing log's spelling is blocked the same way: the new log file
		// would sit where the dependency needs its parent directory.
		expect(() => checkLogFiles(`${d}/runtime`, [`${d}/runtime/daemon.out.log/bin/bun`])).toThrow("log_path_is_protected:daemon.out.log");
		expect(existsSync(`${d}/runtime/daemon.out.log`)).toBe(false);
		// A separator boundary decides: a dependency under a -backup sibling of the log name stays valid.
		expect(() => checkLogFiles(`${d}/runtime`, [`${d}/runtime/daemon.out.log-backup/bin/bun`])).not.toThrow();
		rmSync(`${d}/runtime/daemon.out.log`, { force: true });
		rmSync(`${d}/runtime/daemon.err.log`, { force: true });
		// Missing logs at separate paths are created as before.
		expect(() => checkLogFiles(`${d}/runtime`, [`${d}/bin/bun`])).not.toThrow();
		expect(statSync(`${d}/runtime/daemon.out.log`).mode & 0o777).toBe(0o600);
		// Case-distinct names stay distinct on a case-sensitive volume (the destination volume's rules
		// decide, probed on the fixture directory itself, not guessed from the OS); a folding volume folds
		// DAEMON.OUT.LOG onto the planned log name and refuses it through volumeNameNorm.
		mkdirSync(`${d}/other`, { recursive: true });
		let otherFolds = false;
		try { otherFolds = statSync(`${d}/other`).ino === statSync(`${d}/OTHER`).ino; } catch { otherFolds = false; }
		if (otherFolds) expect(() => checkLogFiles(`${d}/other`, [`${d}/other/DAEMON.OUT.LOG`])).toThrow("log_path_is_protected");
		else expect(() => checkLogFiles(`${d}/other`, [`${d}/other/DAEMON.OUT.LOG`])).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("the default apply lock is keyed by the user, not by HOME or TMPDIR", () => {
	if (process.platform === "win32") return;
	// Two applies by one user with different HOME or TMPDIR values bootstrap into the same GUI domain
	// (gui/$UID): the lock must not move with either, or both can pass the counterpart-label checks in the
	// same window. A shared directory (/tmp) is not allowed either: another local account could occupy a
	// predictable name there before the first apply and refuse every install and uninstall for this UID.
	// The lock lives under the account's RECORDED home from the passwd database (getent/dscl), not $HOME or
	// TMPDIR. Bun 1.4.x's os.userInfo().homedir comes from homedir(), which honors $HOME (oven-sh/bun
	// node_os.rs), so the invariance is observed across two CHILD processes with different environments,
	// never asserted against userInfo() in-process.
	if (process.platform === "darwin") {
		const script = `import { applyLockPath } from ${JSON.stringify(join(import.meta.dir, "..", "scripts", "launchd-daemon.ts"))};\nprocess.stdout.write(applyLockPath());`;
		const run = (home: string, tmp: string) => spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: tmp }, timeout: 30_000, killSignal: "SIGKILL" });
		const a = run("/state/other-home", "/state/other-tmp");
		const b = run("/state/another-home", "/state/another-tmp");
		expect(a.status).toBe(0);
		expect(b.status).toBe(0);
		expect(a.stdout).toBe(b.stdout);
		expect(a.stdout.endsWith("/Library/Application Support/gjc-fleet/launchd-apply.lock")).toBe(true);
		// No prefix assertion on the path: an account whose RECORDED home is under /state returns that home
		// from both children, correctly and identically. The equality check already detects a lock path that
		// followed either override, because the two override values differ between the children.
	} else {
		// A Linux runner can be a numeric UID with no passwd entry: the real getent lookup fails there for
		// reasons unrelated to the lock. Inject the recorded-home lookup instead; nothing but the lookup
		// reads HOME or TMPDIR, so equal outputs under both override sets prove the same independence.
		const prevHome = process.env.HOME; const prevTmp = process.env.TMPDIR;
		try {
			process.env.HOME = "/state/other-home"; process.env.TMPDIR = "/state/other-tmp";
			const a = applyLockPath(undefined, () => "/recorded/home");
			process.env.HOME = "/state/another-home"; process.env.TMPDIR = "/state/another-tmp";
			const b = applyLockPath(undefined, () => "/recorded/home");
			expect(a).toBe(b);
			expect(a).toBe("/recorded/home/Library/Application Support/gjc-fleet/launchd-apply.lock");
			// A failed lookup fails closed: no fallback to either override.
			expect(() => applyLockPath(undefined, () => { throw new Error("apply_lock_home_unknown"); })).toThrow("apply_lock_home_unknown");
		} finally {
		// Assigning undefined would leave the literal string "undefined" in the environment.
		if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
		if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp;
	}
	}
	// An explicit home keeps the historical path for tooling and tests.
	expect(applyLockPath("/srv/home")).toBe("/srv/home/Library/Application Support/gjc-fleet/launchd-apply.lock");
});

test.skipIf(process.platform === "win32")("a sibling script alias to a non-regular target is refused, not opened", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-aliasfifo-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The alias resolves to a FIFO NAMED cli.ts: realpathSync would open it and can block on a writerless
		// FIFO (macOS) while the apply lock is held, and even where it cannot block, a pipe is not a Fleet
		// entry. The resolver must stay metadata-only and refuse. Run it in a child with a parent-side
		// watchdog so a blocking regression hangs the child, never the runner.
		const made = Bun.spawnSync(["mkfifo", `${d}/checkout/src/cli.ts`]);
		expect(made.exitCode).toBe(0);
		symlinkSync(`${d}/checkout/src/cli.ts`, `${d}/start.ts`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/start.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const probe = `import { installLogProtection } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const out = {};
try { installLogProtection({ bun: "/usr/local/bin/bun", repo: ${JSON.stringify(`${d}/repo`)} }, ${JSON.stringify(plistB)}); out.r = "pass"; } catch (e) { out.r = String(e); }
console.log(JSON.stringify(out));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let stdout = "";
		try {
			stdout = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("the alias resolution opened the FIFO and hung");
		const r = JSON.parse(stdout);
		expect(r.r).toContain("sibling_entry_unclear:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a planned file at or above a sibling's working directory is refused; a file inside it stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-sibwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const wdPlist = (label: string, wd: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/w/${wd}</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/${label}.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-${label}/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-${label}/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, wdPlist("com.example.a", "disk"));
		// The loaded definition names a DIFFERENT working directory (the file was edited after the load).
		const q = (label: string) => label === "com.example.a"
			? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tworking directory = ${d}/w/loaded\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/com.example.a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		// A new database AT a sibling's working directory would leave a regular file where the job needs a directory.
		expect(() => assertDbSeparateFromLogs(`${d}/w/disk`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("dest_blocks_sibling_workdir");
		expect(() => assertDbSeparateFromLogs(`${d}/w/loaded`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("dest_blocks_sibling_workdir");
		// A new database ABOVE the working directory blocks creating it the same way.
		expect(() => assertDbSeparateFromLogs(`${d}/w`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("dest_blocks_sibling_workdir");
		// A database INSIDE the working directory conflicts with nothing.
		expect(() => assertDbSeparateFromLogs(`${d}/w/disk/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
		// A log FILE at the working directory is a file destination too (the directory is absent during maintenance).
		writeFileSync(`${agents}/com.example.c.plist`, wdPlist("com.example.c", "logfile/daemon.out.log")); // the working directory names the very file the new install plans to log to
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/w/logfile`, plistB, undefined, true, false, q)).toThrow("dest_blocks_sibling_workdir");
		// A log directory elsewhere, and a database clear of every working directory, stay valid.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose --db launchd expands by globbing has no reservable storage destination: the install is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-globdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// EnableGlobbing makes launchd expand the operand before every launch: /state/[a].db is not the sibling's
		// fixed database, so reserving its literal spelling protects nothing.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/[a].db", `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// A globbed operand in the LOADED definition is just as unreservable: the file's flag describes its next launch too.
		// The passing controls keep glob characters out of the file's literal operand too: a TMPDIR with a
		// glob character (Fleet [QA]) must not turn a literal control into the refusal case. Fixed glob-free
		// spellings; the deliberate pattern stays in the refusal case's operand.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/fleet-a/state/lit.db", `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, "/fleet-a").replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		const qGlob = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tstdout path = ${d}/logs-a/out.log\n\tstderr path = ${d}/logs-a/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-a/work/src/cli.ts\n\t\t--db\n\t\t/fleet-a/state/[a].db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qGlob)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// Globbing enabled with a LITERAL operand: the destination is fixed and stays accepted.
		const qLit = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tstdout path = ${d}/logs-a/out.log\n\tstderr path = ${d}/logs-a/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-a/work/src/cli.ts\n\t\t--db\n\t\t/fleet-a/state/lit.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qLit)).not.toThrow();
		// Globbing disabled: the bracketed operand is a literal path and stays accepted (reserved literally).
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/[a].db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// The literal reservation includes the sidecar slots: selecting one names the sibling's WAL.
		expect(() => assertDbSeparateFromLogs(`${d}/state/[a].db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose loaded --db globs is refused even when the file's EnableGlobbing was edited to false", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-gloaded-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The file was edited after the load without a reload: its flag now says false and its --db is literal, but
		// the loaded registration still carries the glob operand with its unreadable loaded flag. The loaded job wins.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/lit.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><false/><key>StandardOutPath</key>"));
		const qGlob = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tstdout path = ${d}/logs-a/out.log\n\tstderr path = ${d}/logs-a/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/[a].db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qGlob)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// A loaded LITERAL --db with globbing edited off stays accepted: nothing may expand.
		const qLit = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tstdout path = ${d}/logs-a/out.log\n\tstderr path = ${d}/logs-a/err.log\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-a/work/src/cli.ts\n\t\t--db\n\t\t/fleet-a/state/lit.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qLit)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a same-label reinstall refuses a previous plist whose --db launchd expands by globbing", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevglob-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// EnableGlobbing makes launchd expand the operand on every launch (see the sibling scan): the old job's real
		// database is not the literal spelling, so reserving that spelling protects nothing and the reinstall is refused.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/[o].db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB)).toThrow("previous_db_glob_uncertain:com.example.b");
		// The same glob in the own label's LOADED definition refuses too: the loaded EnableGlobbing state is unreadable.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d));
		const qGlob = (l: string) => l === "com.example.b" ? { status: 0, stdout: `gui/501/com.example.b = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/[o].db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB, undefined, true, false, qGlob)).toThrow("previous_db_glob_uncertain:com.example.b");
		// A literal previous --db under EnableGlobbing, on disk and loaded, stays an ordinary reinstall.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		const qLit = (l: string) => l === "com.example.b" ? { status: 0, stdout: `gui/501/com.example.b = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/old.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB, undefined, true, false, qLit)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling jail root inside the proposed result root is refused; a jail root outside it stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailroot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const hex = "c".repeat(64);
		// A stopped non-Fleet sibling whose whole filesystem root is an unreferenced digest directory: the next
		// results gc would delete the jail and the sibling could not start. No working directory or log path needed.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>RootDirectory</key><string>${xmlEsc(d)}/state/b.db.results/${hex}</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir:");
		// A jail root outside the result store stays valid.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded sibling whose arguments cannot be read refuses the install", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-badargs-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// A loaded argument with a line break prints without the item indent: the argument list cannot be read and
		// the loaded database would go unreserved. Refuse rather than skip the record.
		const qBad = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\tBADLINE\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qBad)).toThrow("sibling_state_unclear:com.example.a");
		// A loaded job with no arguments block at all has no Fleet database to reserve: the install proceeds.
		const qNone = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tstate = running\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qNone)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's bun --cwd moves where its relative and default --db resolve", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-buncwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (wd: string, args: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(wd)}</string><key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// bun run --cwd /live ... --db a.db: Fleet opens /live/a.db, not <WorkingDirectory>/a.db.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/launch`, `<string>/usr/local/bin/bun</string><string>run</string><string>--cwd</string><string>${xmlEsc(d)}/live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/live/a.db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// A relative --cwd resolves against the working directory; the default database lands under it too.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/state`, `<string>/usr/local/bin/bun</string><string>--cwd=live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/state/live/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/state/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).not.toThrow();
		// The loaded definition's --cwd decides too: the file names the launch directory, the loaded job moved.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/launch`, `<string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string>`));
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tworking directory = ${d}/launch\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/live\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\ta.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/live/a.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
		// A relative --cwd with an unloaded working directory cannot be established: refuse.
		const qUnknown = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\tlive\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\ta.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qUnknown)).toThrow("sibling_state_unclear:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a bun --cwd directory named like the entry point still counts as the working directory", () => {
	// The flag's operand is never the entry point, even when its name ends in /cli.ts.
	expect(bunCwdOperand(["bun", "run", "--cwd", "/state/cli.ts", "/fleet/src/cli.ts", "--db", "a.db"])).toBe("/state/cli.ts");
	expect(bunCwdOperand(["bun", "--cwd=/state/cli.ts", "/fleet/src/cli.ts", "daemon", "run"])).toBe("/state/cli.ts");
	expect(bunCwdOperand(["bun", "/fleet/src/cli.ts", "--cwd", "/state/cli.ts"])).toBeUndefined(); // the script's own flag
	const d = mkdtempSync(tmpdir() + "/launchd-cwddir-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/tools/cli.ts`, { recursive: true }); // a directory can be named that
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (args: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// --cwd <directory named cli.ts> ... --db a.db: the database opens inside the --cwd directory.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/tools/cli.ts</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/tools/cli.ts/a.db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/launch/a.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// The = form reads it too.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd=${xmlEsc(d)}/tools/cli.ts</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/tools/cli.ts/.local/fleet.sqlite`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a boolean WorkingDirectory or ProgramArguments refuses the install instead of passing as an absent key", () => {
	// A wrong-type value is not an omitted key: the reservation scan must refuse, not fall back to defaults.
	const d = mkdtempSync(tmpdir() + "/launchd-boolkey-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (body: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string>${body}<key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<key>WorkingDirectory</key><true/><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>daemon</string><string>run</string></array>`));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_plist_unreadable:com.example.a.plist");
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><false/>`));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_plist_unreadable:com.example.a.plist");
		// An absent key is still an omitted key.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array>`));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's lower-cased standarderrorpath is still reserved, and case-variant keys are duplicates", () => {
	// launchd matches plist keys case-insensitively (its import compares with strcasecmp): the stderr file is the
	// sibling's log whatever the spelling, and two spellings of one key make the file unreadable.
	const d = mkdtempSync(tmpdir() + "/launchd-keycase-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>standarderrorpath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		// The new database must not take the sibling's stderr file, whatever the key's case.
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a/err.log`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_log:");
		expect(() => assertDbSeparateFromLogs(`${d}/logs-a`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_log:"); // a database above the log blocks its directory
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// Two spellings of one key are duplicates: the plist is unreadable, not a coin flip between them.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string><key>STANDARDERRORPATH</key><string>${xmlEsc(d)}/other/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_plist_unreadable:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a --cwd directory named like the entry point is not protected as the entry", () => {
	// bun --cwd /tools/cli.ts /work/src/cli.ts daemon run: the directory is the cwd; the script is the entry point.
	const d = mkdtempSync(tmpdir() + "/launchd-cwdentry-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/tools/cli.ts`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/tools/cli.ts</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const onDisk = siblingAgents(plistB);
		expect(onDisk.length).toBe(1);
		expect(onDisk[0]!.entry).toBe(`${d}/work/src/cli.ts`);
		// The loaded definition follows the same rule.
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {
	path = ${agents}/com.example.a.plist
	working directory = ${d}/launch
	arguments = {
		/usr/local/bin/bun
		--cwd
		${d}/tools/cli.ts
		${d}/work/src/cli.ts
		daemon
		run
	}
}
` } : { status: 113, stdout: "" };
		const loaded = siblingAgents(plistB, () => undefined, q);
		expect(loaded.length).toBe(2);
		expect(loaded[1]!.entry).toBe(`${d}/work/src/cli.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("pre-entry Bun options do not name the entry point or hide a later --cwd", () => {
	// --env-file=/x/cli.ts is one option token, not the script; a separate-value option consumes the next token.
	expect(bunCwdOperand(["bun", "--env-file=/x/cli.ts", "--cwd", "/live", "/fleet/src/cli.ts", "daemon", "run"])).toBe("/live");
	expect(bunCwdOperand(["bun", "--env-file", "/x/cli.ts", "--cwd=/live", "/fleet/src/cli.ts"])).toBe("/live");
	const d = mkdtempSync(tmpdir() + "/launchd-envfile-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (args: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// bun --env-file=<...cli.ts> /work/src/cli.ts: Bun runs the second; the option value is not the script.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--env-file=${xmlEsc(d)}/tools/settings/cli.ts</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(siblingAgents(plistB)[0]!.entry).toBe(`${d}/work/src/cli.ts`);
		// The separate-value form skips its operand too.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--env-file</string><string>${xmlEsc(d)}/tools/settings/cli.ts</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(siblingAgents(plistB)[0]!.entry).toBe(`${d}/work/src/cli.ts`);
		// A boolean flag stands alone: the next token is the script.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--watch</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(siblingAgents(plistB)[0]!.entry).toBe(`${d}/work/src/cli.ts`);
		// The loaded scan follows the same rule.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/bin/echo</string><string>hi</string>`));
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {
	path = ${agents}/com.example.a.plist
	working directory = ${d}/launch
	arguments = {
		/usr/local/bin/bun
		--env-file=${d}/tools/settings/cli.ts
		${d}/work/src/cli.ts
		daemon
		run
	}
}
` } : { status: 113, stdout: "" };
		const loaded = siblingAgents(plistB, () => undefined, q);
		expect(loaded[loaded.length - 1]!.entry).toBe(`${d}/work/src/cli.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a globbed sibling --cwd with a relative entry point is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-globcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (globbing: string, args: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string>${globbing}<key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// With globbing on, launchd expands the --cwd pattern before each launch; the relative entry point moves
		// with it, to a tree no fixed path protects.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<key>EnableGlobbing</key><true/>`, `<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/checkouts/*</string><string>cli.ts</string><string>daemon</string><string>run</string>`));
		expect(() => siblingAgents(plistB)).toThrow("sibling_exec_glob_uncertain:com.example.a.plist");
		// An absolute entry point stays protected.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<key>EnableGlobbing</key><true/>`, `<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/checkouts/*</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string>`));
		expect(() => siblingAgents(plistB)).not.toThrow();
		// With globbing off the pattern is a literal directory name.
		writeFileSync(`${agents}/com.example.a.plist`, mk(``, `<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/checkouts/*</string><string>cli.ts</string><string>daemon</string><string>run</string>`));
		expect(() => siblingAgents(plistB)).not.toThrow();
		// A loaded job's EnableGlobbing state is unreadable: the same shape is refused outright.
		writeFileSync(`${agents}/com.example.a.plist`, mk(``, `<string>/bin/echo</string><string>hi</string>`));
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {
	path = ${agents}/com.example.a.plist
	working directory = ${d}/launch
	arguments = {
		/usr/local/bin/bun
		--cwd
		${d}/checkouts/*
		cli.ts
		daemon
		run
	}
}
` } : { status: 113, stdout: "" };
		expect(() => siblingAgents(plistB, () => undefined, q)).toThrow("sibling_exec_glob_uncertain:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("install and uninstall refuse a plist with a case-variant duplicate Label", async () => {
	// launchd matches keys case-insensitively: a Label/LABEL pair (or a lone lower-case label) reads as an
	// ambiguous owner, so both directions fail closed without touching the file or calling launchctl.
	const home = mkdtempSync(tmpdir() + "/launchd-labelfold-");
	try {
		mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
		const target = join(home, "Library", "LaunchAgents", "x.plist");
		const plistFor = (l: string) => `<?xml version="1.0"?><plist version="1.0"><dict>	<key>Label</key>
	<string>${l}</string>
</dict></plist>
`;
		const variants = [
			`<?xml version="1.0"?><plist version="1.0"><dict>	<key>Label</key>
	<string>x</string>
	<key>LABEL</key>
	<string>y</string>
</dict></plist>
`,
			`<?xml version="1.0"?><plist version="1.0"><dict>	<key>label</key>
	<string>x</string>
</dict></plist>
`,
		];
		for (const content of variants) {
			writeFileSync(target, content);
			let calls = 0;
			await expect(installService(target, plistFor("x"), async () => { calls++; return 0; }, 501)).rejects.toThrow("target_label_mismatch");
			expect(calls).toBe(0); // refused before any write or bootstrap
			const runCalls: string[] = [];
			expect(await uninstallService("x", 501, async (...a: string[]) => { runCalls.push(a[0]!); return 0; }, (p) => rmSync(p, { force: true }), home)).toBe(1);
			expect(runCalls).toEqual([]); // no print, no bootout
			expect(readFileSync(target, "utf8")).toBe(content); // untouched
		}
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's relative executable is protected from its WorkingDirectory, not Bun's --cwd", () => {
	// launchd starts the job in WorkingDirectory and resolves a relative Program/argv[0] there; Bun's --cwd only
	// moves the script. The protected executable is the file launchd runs.
	const d = mkdtempSync(tmpdir() + "/launchd-relexe-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><array><string>./bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/live</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const onDisk = siblingAgents(plistB);
		expect(onDisk.length).toBe(1);
		expect(onDisk[0]!.bun).toEqual([`${d}/launch/bin/bun`]);
		expect(onDisk[0]!.entry).toBe(`${d}/work/src/cli.ts`);
		// The loaded definition follows the same rule.
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {
	path = ${agents}/com.example.a.plist
	working directory = ${d}/launch
	arguments = {
		./bin/bun
		--cwd
		${d}/live
		${d}/work/src/cli.ts
		daemon
		run
	}
}
` } : { status: 113, stdout: "" };
		const loaded = siblingAgents(plistB, () => undefined, q);
		expect(loaded[loaded.length - 1]!.bun).toEqual([`${d}/launch/bin/bun`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling log named through a case alias is compared on its canonical spelling", () => {
	// The log destinations compare canonically, so an aliased parent (a case-folding parent above a volume that
	// does not fold) cannot hide that both agents append to one file.
	const d = join(tmpdir(), `launchd-logalias-${process.pid}-${Date.now().toString(36)}`);
	mkdirSync(d);
	try {
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })();
		const dUpper = `${dirname(d)}/${basename(d).toUpperCase()}`;
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/daemon.out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/daemon.err.log</string></dict></plist>`);
		if (ci) {
			// The alias names the same destination: the shared log is refused.
			expect(() => assertDbSeparateFromLogs(`${dUpper}/state/b.db`, `${dUpper}/logs-a`, plistB)).toThrow("log_shared_with_sibling:");
		} else {
			// Distinct spellings are distinct entries here: the alias names nothing.
			expect(() => assertDbSeparateFromLogs(`${dUpper}/state/b.db`, `${dUpper}/logs-a`, plistB)).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a previous plist's relative log paths resolve from its WorkingDirectory, not Bun's --cwd", () => {
	// launchd opens StandardOutPath/StandardErrorPath from WorkingDirectory; Bun's --cwd moves only the database.
	const d = mkdtempSync(tmpdir() + "/launchd-prevlogwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(plistB, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.b</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/runtime</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>out.log</string><key>StandardErrorPath</key><string>err.log</string></dict></plist>`);
		// --log-dir /old/err.log/../new-logs plans /old/err.log as a directory: the old agent's stderr slot.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/old/err.log/../new-logs`, plistB)).toThrow("log_dir_overlaps_sibling_sidecar");
		// The --cwd directory is not the old agent's log slot: the same shape below it stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/runtime/err.log/../new-logs`, plistB)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a result directory that cannot be inspected is reported, not treated as absent", () => {
	if (process.platform === "win32" || process.getuid?.() === 0) return; // Windows has no POSIX modes; root bypasses them
	const d = mkdtempSync(tmpdir() + "/launchd-reseio-");
	let modeChanged = false; // restore the mode only after the fixture changed it; the root goes either way
	try {
		// A directory nobody can search makes lstatSync fail EACCES: the check cannot establish anything about
		// <db>.results and must say so instead of installing on a guess.
		mkdirSync(`${d}/locked`);
		chmodSync(`${d}/locked`, 0o000);
		modeChanged = true;
		expect(() => assertDbFilesUsable(`${d}/locked/x.db`)).toThrow("db_results_unreadable:EACCES");
		chmodSync(`${d}/locked`, 0o700);
		modeChanged = false;
		// A plain missing directory is still fine.
		expect(() => assertDbFilesUsable(`${d}/ok/x.db`)).not.toThrow();
	} finally { try { if (modeChanged) chmodSync(`${d}/locked`, 0o700); } finally { rmSync(d, { recursive: true, force: true }); } }
});

test.skipIf(process.platform === "win32")("a sibling working directory inside the proposed result root is caught through a case-alias spelling of the database", () => {
	// <db>.results is reserved against a sibling working directory inside it; the comparison also runs on the
	// canonical on-disk spelling so a path reached through a case-folding parent still matches.
	const d = join(tmpdir(), `launchd-aliaswd-${process.pid}-${Date.now().toString(36)}`);
	mkdirSync(d);
	try {
		const ci = (() => { try { writeFileSync(`${d}/casefold-probe`, ""); return statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { return false; } })();
		const dUpper = `${dirname(d)}/${basename(d).toUpperCase()}`;
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const hex = "e".repeat(64);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/b.db.results/${hex}</string><key>ProgramArguments</key><array><string>/bin/echo</string><string>hi</string></array></dict></plist>`);
		if (ci) {
			// The database spelled through the upper-cased leaf names the same directory: the canonical key catches it.
			expect(() => assertDbSeparateFromLogs(`${dUpper}/state/b.db`, `${dUpper}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir:");
		} else {
			// Distinct spellings are distinct entries here: the alias names nothing.
			expect(() => assertDbSeparateFromLogs(`${dUpper}/state/b.db`, `${dUpper}/logs-b`, plistB)).not.toThrow();
		}
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose --cwd launchd expands by globbing has no reservable database directory: the install is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-gcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (args: string, glob: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>EnableGlobbing</key><${glob}/><key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// EnableGlobbing expands --cwd too: /st[a]te is not the sibling's real directory, so its relative --db has
		// no fixed destination.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/st[a]te</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>live.db</string><string>daemon</string><string>run</string>`, "true"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// An absolute --db does not resolve against --cwd, but the globbed --cwd can still expand to several words
		// and shift every later position: no parsed operand is stable, so the install is refused anyway.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/st[a]te</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string>`, "true"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// Globbing disabled: the bracketed --cwd is a literal directory name and stays accepted.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/st[a]te</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>live.db</string><string>daemon</string><string>run</string>`, "false"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// A globbed --cwd in the LOADED definition refuses whatever the file's flag says (the loaded flag is unreadable).
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/state</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>live.db</string><string>daemon</string><string>run</string>`, "false"));
		const qGlob = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/st[a]te\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\tlive.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qGlob)).toThrow("sibling_db_glob_uncertain:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's bun --cwd directory inside the proposed result root is refused; outside it stays valid", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cwdresv-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const hex = "d".repeat(64);
		// A stopped sibling whose working directory lies elsewhere but which Bun starts inside an unreferenced
		// digest directory: the next results gc would delete that directory and the sibling could not start.
		const mk = (cwd: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(cwd)}</string><string>${xmlEsc(d)}/tools/script.ts</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/state/b.db.results/${hex}`));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir:");
		// A --cwd directory outside the result store stays valid.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/live`));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// The loaded definition's --cwd directory is reserved too.
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tworking directory = ${d}/launch\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/state/b.db.results/${hex}\n\t\t${d}/tools/script.ts\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("results_contains_sibling_workdir:");
		// A loaded job WITHOUT a working directory field still reserves an absolute --cwd: it needs no base.
		const qNoWd = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/state/b.db.results/${hex}\n\t\t${d}/tools/script.ts\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qNoWd)).toThrow("results_contains_sibling_workdir:");
		// Without the field an absolute --cwd outside the result root stays valid (the separate-directory control).
		const qNoWdOut = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/live\n\t\t${d}/tools/script.ts\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qNoWdOut)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a symlinked --cwd with a relative --db reserves the physical database path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-symcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/data/child`, { recursive: true });
		symlinkSync(`${d}/data/child`, `${d}/live`);
		const plistB = `${agents}/com.example.b.plist`;
		// Bun chdirs through the symlink, so the daemon resolves ../a.db from the PHYSICAL directory: it opens
		// data/a.db, not the a.db that folding ".." against the spelled --cwd would name.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(d)}/live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>../a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/data/a.db-wal`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded relative --db that begins with a tab keeps its tab", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-tabdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/work`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// launchctl prints two tabs of indentation, then the value: a value that itself begins with a tab shows
		// three. Only the indentation is the dump's; dropping the value's tab reserves the wrong database.
		const q = (label: string) => label === "com.example.a"
			? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\tworking directory = ${d}/work\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t\tx.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/work/\tx.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("db_overlaps_sibling_sidecar");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a paired <true></true> EnableGlobbing element is read like <true/>", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-pairedbool-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The tokenizer captures <true></true> as ONE scalar element; it must still be read as the boolean true.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/[a].db", `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true></true><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// The paired false form is read as false: a bracketed operand is a literal path and stays accepted.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/[a].db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><false></false><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded sibling whose entry point launchd expands by globbing is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lgex-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The file was edited after the load: it names another entry point now, but the loaded job still runs the
		// glob operand with its unreadable loaded EnableGlobbing state. No fixed file to protect: refuse.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/sr[c]/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		const o = { bun: "/usr/local/bin/bun", repo: `${d}/checkout-b` };
		expect(() => installLogProtection(o, plistB, undefined, q)).toThrow("sibling_exec_glob_uncertain:com.example.a");
		// A loaded literal entry point stays protected, not refused.
		// The simulated entrypoint and database keep fixed, glob-free spellings: a TMPDIR with glob
		// characters (Fleet [QA]) must not turn this literal control into the refusal case above.
		const qLit = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t/fleet-a/work/src/cli.ts\n\t\t--db\n\t\t/fleet-a/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(installLogProtection(o, plistB, undefined, qLit).protectedPaths).toContain("/fleet-a/work/src/cli.ts");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose entry point launchd expands by globbing has no fixed file to protect: the install is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-globexec-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// EnableGlobbing makes launchd expand the operand before every launch: /work/sr[c]/cli.ts names no fixed
		// entry point, so protecting its literal spelling protects nothing.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("/work/src/cli.ts",  "/work/sr[c]/cli.ts").replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		expect(() => installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, plistB)).toThrow("sibling_exec_glob_uncertain:com.example.a");
		// A literal entry point with globbing enabled names a fixed file and stays accepted.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		expect(() => installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, plistB)).not.toThrow();
		// Globbing disabled: the bracketed operand is a literal path and stays accepted (protected literally).
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace("/work/src/cli.ts",  "/work/sr[c]/cli.ts"));
		const protLit = installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, plistB);
		expect(protLit.protectedPaths).toContain(`${d}/work/sr[c]/cli.ts`); // the literal entrypoint is protected, not dropped
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the lock preflight ignores sibling logs at its placeholder paths but still refuses storage lock setup would occupy", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockpre-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const lock = `${d}/lock/launchd-apply.lock`;
		// The sibling's stderr log names the placeholder database path the pre-check uses internally: lock setup
		// never creates that path, so the log is no conflict.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/lock/.gjc-no-database.db`, d));
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).not.toThrow();
		// Lock setup creating the lock file where the sibling keeps its database is still refused.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/lock/launchd-apply.lock/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).toThrow("sibling_db_overlaps_lock_dir");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's storage is reserved when the jail root is reached through a symlink", () => {
	// macOS reaches the temporary directory through /var, a symlink to /private/var: the reservation and the checked
	// path must share the resolved spelling.
	const real = mkdtempSync(tmpdir() + "/launchd-jailsymlink-");
	const link = `${real}-link`;
	let linked = false; // remove the link only when this test created it; the temporary directory goes either way
	try {
		symlinkSync(real, link);
		linked = true;
		const d = link; // every path is spelled through the symlink
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>WorkingDirectory</key><string>/work</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/jail/state/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail/state/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail/work/logs/err.log`)).toThrow(/db_overlaps_log/);
		expect(run(`${d}/inner/state/a.db`)).not.toThrow();
	} finally { if (linked) rmSync(link, { force: true }); rmSync(real, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's relative --db resolves against its physical working directory inside the jail", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Inside the jail /work is a symlink to /data/child: the job chdir()s to the physical directory and resolves
		// ../a.db from there, so its database is the host path ${d}/jail/data/a.db, not ${d}/jail/a.db.
		mkdirSync(`${d}/jail/data/child`, { recursive: true });
		symlinkSync("/data/child", `${d}/jail/work`);
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "../a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>WorkingDirectory</key><string>/work</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/jail/data/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/jail/data/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		// control: the lexical-from-the-spelling path is not the sibling's file
		expect(run(`${d}/jail/a.db`)).not.toThrow();
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's program and entry point are protected under its RootDirectory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailprotect-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		// The jailed sibling runs ${d}/jail${d}/work/src/cli.ts on the host: that file, not the unjailed spelling, is
		// protected. Reserved paths carry the resolved jail spelling, so compare against the real path (on macOS /tmp
		// resolves under /private).
		const rd = realpathSync(d);
		const agents1 = siblingAgents(plistB);
		expect(agents1.length).toBe(1);
		expect(agents1[0]!.entry).toBe(`${rd}/jail${d}/work/src/cli.ts`);
		expect(agents1[0]!.bun).toEqual([`${rd}/jail/usr/local/bin/bun`]);
		const protection = installLogProtection({ bun: `${d}/bun`, repo: `${d}/repo` }, plistB);
		expect(protection.protectedTrees).toContain(`${rd}/jail${d}/work/src`);
		expect(protection.protectedPaths).toContain(`${rd}/jail${d}/work/src/cli.ts`);
		// control: an unjailed sibling keeps the host spelling
		writeFileSync(`${agents}/com.example.c.plist`, sibPlist("com.example.c", `${d}/c.db`, `${d}/logs-c/out.log`, `${d}/logs-c/err.log`, d));
		expect(siblingAgents(plistB).some((a) => a.entry === `${d}/work/src/cli.ts`)).toBe(true);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's relative --cwd folds from its physical working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const jail = `${d}/jail`;
		// Inside the jail /work is a link to /data/team. Bun applies a relative --cwd from the PHYSICAL
		// working directory (verified against bun), so --cwd ../live enters /data/live and a relative
		// entry point runs from there. Folding the spelled /work/../live lexically to /live would protect
		// the wrong source tree.
		mkdirSync(`${jail}/data/team`, { recursive: true });
		mkdirSync(`${jail}/data/live`, { recursive: true });
		symlinkSync("/data/team", `${jail}/work`);
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>com.example.a</string>
	<key>RootDirectory</key><string>${xmlEsc(jail)}</string>
	<key>WorkingDirectory</key><string>/work</string>
	<key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>cli.ts</string><string>--db</string><string>/state/a.db</string><string>daemon</string><string>run</string></array>
	<key>StandardOutPath</key><string>/logs/out.log</string>
	<key>StandardErrorPath</key><string>/logs/err.log</string>
</dict></plist>`);
		// Reserved paths carry the resolved jail spelling, so compare against the real path (on macOS /tmp
		// resolves under /private).
		const rd = realpathSync(d);
		const agents1 = siblingAgents(plistB);
		expect(agents1.length).toBe(1);
		expect(agents1[0]!.entry).toBe(`${rd}/jail/data/live/cli.ts`);
		const protection = installLogProtection({ bun: `${d}/bun`, repo: `${d}/repo` }, plistB);
		expect(protection.protectedTrees).toContain(`${rd}/jail/data/live`);
		expect(protection.protectedPaths).toContain(`${rd}/jail/data/live/cli.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log matching a jailed sibling's module behind an absolute source link is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jaillink-");
	try {
		const jail = `${d}/jail`;
		// The sibling's module lives under its root; its source tree reaches it through an ABSOLUTE link, which
		// launchd resolves from the root, not the host's.
		mkdirSync(`${jail}/modules`, { recursive: true });
		writeFileSync(`${jail}/modules/worker.ts`, "x");
		mkdirSync(`${jail}/fleet/src`, { recursive: true });
		symlinkSync("/modules/worker.ts", `${jail}/fleet/src/worker.ts`);
		const logs = `${d}/logs`;
		mkdirSync(logs, { recursive: true });
		linkSync(`${jail}/modules/worker.ts`, `${logs}/daemon.out.log`);
		expect(() => checkLogFiles(logs, [], undefined, [`${jail}/fleet/src`], undefined, undefined, [], [], [jail])).toThrow("log_path_is_entrypoint:daemon.out.log");
		// control: without the jail context the absolute link resolves from the host root and the match is missed
		checkLogFiles(logs, [], undefined, [`${jail}/fleet/src`], undefined, undefined, [], [], [undefined]);
		// control: a clean directory's logs are allowed with the jail context
		mkdirSync(`${logs}/clean`, { recursive: true });
		checkLogFiles(`${logs}/clean`, [], undefined, [`${jail}/fleet/src`], undefined, undefined, [], [], [jail]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a previous plist's database is reserved under its RootDirectory on reinstall", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevjail-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The stopped agent ran jailed: its database and WAL slot live on the host under ${d}/jail.
		writeFileSync(plistB, sibPlist("com.example.b", "/state/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		// The old WAL slot is under the root: a same-label reinstall must not initialize its new database there.
		expect(run(`${d}/jail/state/a.db-wal`)).toThrow("db_overlaps_previous_storage");
		expect(run(`${d}/jail/state/a.db-shm`)).toThrow("db_overlaps_previous_storage");
		// The bare in-jail spelling is not the old database's host path: it stays allowed.
		expect(run(`${d}/state/a.db-wal`)).not.toThrow();
		// A reinstall keeping the same effective database still passes.
		expect(run(`${d}/jail/state/a.db`)).not.toThrow();
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's default database resolves against the physical in-jail working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jaildefdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Inside the jail /work is a symlink to /data/child, so WorkingDirectory /work/.. means /data physically:
		// the job's default database is /data/.local/fleet.sqlite in the jail, not /.local/fleet.sqlite.
		const jail = `${d}/jail`;
		mkdirSync(`${jail}/data/child`, { recursive: true });
		symlinkSync("/data/child", `${jail}/work`);
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "UNUSED", "/logs/out.log", "/logs/err.log", d)
			.replace("<string>--db</string><string>UNUSED</string>",  "")
			.replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(jail)}</string><key>WorkingDirectory</key><string>/work/..</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${jail}/data/.local/fleet.sqlite`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${jail}/data/.local/fleet.sqlite-wal`)).toThrow("db_overlaps_sibling_sidecar");
		// The lexical fold of /work/../.local/fleet.sqlite is not where the process lands: that slot stays free.
		expect(run(`${jail}/.local/fleet.sqlite-wal`)).not.toThrow();
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a previous plist's default database resolves against the physical in-jail working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevdefdb-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const jail = `${d}/jail`;
		mkdirSync(`${jail}/data/child`, { recursive: true });
		symlinkSync("/data/child", `${jail}/work`);
		writeFileSync(plistB, sibPlist("com.example.b", "UNUSED", "/logs/out.log", "/logs/err.log", d)
			.replace("<string>--db</string><string>UNUSED</string>",  "")
			.replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(jail)}</string><key>WorkingDirectory</key><string>/work/..</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${jail}/data/.local/fleet.sqlite-wal`)).toThrow("db_overlaps_previous_storage");
		// A reinstall keeping the same effective database still passes.
		expect(run(`${jail}/data/.local/fleet.sqlite`)).not.toThrow();
		expect(run(`${jail}/.local/fleet.sqlite-wal`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling with RootDirectory '/' and a relative database reserves the host path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rootrel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/wd`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "live.db", "/logs/out.log", "/logs/err.log", d)
			.replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>/</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/wd</string><key>StandardOutPath</key>`));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/wd/live.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/wd/live.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the probe fallback refuses when a sidecar cannot be inspected", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-probeeio-");
	try {
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		const { FleetStore } = require("../src/store");
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		// A link loop: inspecting the WAL fails with ELOOP, which is not a confirmed absence.
		symlinkSync(`${p}-wal`, `${p}-wal`);
		const open = (path: string, readonly: boolean) => path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly });
		expect(() => assertDbFormatUsable(p, 5, open as never)).toThrow("db_probe_failed");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database whose symlink chain passes through a sibling's result store is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbchain-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// A symlink inside an unreferenced digest directory of A's result store points back out: the chain
		// /dbdir -> a.db.results/<hex>/link -> /realdb resolves outside the store, but the next results gc
		// deletes the digest directory and with it the link, stranding B's database on its next start.
		const hex = "e".repeat(64);
		mkdirSync(`${d}/state/a.db.results/${hex}`, { recursive: true });
		mkdirSync(`${d}/realdb`);
		symlinkSync(`${d}/realdb`, `${d}/state/a.db.results/${hex}/link`);
		symlinkSync(`${d}/state/a.db.results/${hex}/link`, `${d}/dbdir`);
		expect(() => assertDbSeparateFromLogs(`${d}/dbdir/b.db`, `${d}/logs-b`, plistB)).toThrow("db_chain_through_sibling_results:");
		// A symlink chain that stays outside the reserved roots stays valid.
		mkdirSync(`${d}/realc`);
		symlinkSync(`${d}/realc`, `${d}/cdir`);
		expect(() => assertDbSeparateFromLogs(`${d}/cdir/c.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a --db through a pivot/../ symlink chain resolves like the kernel and does not hang", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbpivot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// live -> pivot/../live and pivot -> /other/child: the kernel follows pivot's target first and lands in
		// /other/live; a walk that folds ".." lexically returns to live and restarts forever.
		mkdirSync(`${d}/state`, { recursive: true });
		mkdirSync(`${d}/other/child`, { recursive: true });
		mkdirSync(`${d}/other/live`);
		symlinkSync(`${d}/other/child`, `${d}/state/pivot`);
		symlinkSync("pivot/../live", `${d}/state/live`);
		// A sibling whose database sits at the PHYSICAL destination: only a resolver that lands in other/live
		// sees the overlap, so "pass" alone can no longer hide a wrong, nonconflicting resolution.
		writeFileSync(`${agents}/com.example.c.plist`, sibPlist("com.example.c", `${d}/other/live/b.db`, `${d}/logs-c/out.log`, `${d}/logs-c/err.log`, d));
		// A symlink loop can never resolve: the walk must stop at the kernel's 40-link bound and refuse.
		symlinkSync("loopy", `${d}/loopx`);
		symlinkSync("loopx", `${d}/loopy`);
		// A resolver regression that restarts at the same symlink would freeze this runner thread and defeat
		// the per-test timeout, so the probes run in a child with a parent-side watchdog, like the FIFO probes.
		const probe = `import { assertDbSeparateFromLogs } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const d = ${JSON.stringify(d)}, plistB = ${JSON.stringify(plistB)};
const out = {};
try { assertDbSeparateFromLogs(d + "/state/live/b.db", d + "/logs-b", plistB); out.pivot = "pass"; } catch (e) { out.pivot = String(e); }
try { assertDbSeparateFromLogs(d + "/state/live/c.db", d + "/logs-b", plistB); out.safe = "pass"; } catch (e) { out.safe = String(e); }
try { assertDbSeparateFromLogs(d + "/loopx/b.db", d + "/logs-b", plistB); out.loop = "pass"; } catch (e) { out.loop = String(e); }
console.log(JSON.stringify(out));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let stdout = "";
		try {
			stdout = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("the symlink-chain walk restarted at the same link and hung");
		const r = JSON.parse(stdout);
		expect(r.pivot).toContain("db_overlaps_sibling_sidecar:"); // the physical pivot lands in other/live, on the sibling's database
		expect(r.safe).toBe("pass"); // a destination beside it stays valid
		expect(r.loop).toContain("db_chain_unresolved:"); // the actual loop refuses at the link bound
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the probe fallback refuses a WAL inspection error before opening a private copy", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-probechain-");
	try {
		const { Database } = require("bun:sqlite");
		const p = `${d}/fleet.db`;
		const { FleetStore } = require("../src/store");
		new FleetStore(p, 5).close();
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true }); // sidecars confirmed absent on disk
		const opened: string[] = [];
		const open = (path: string, readonly: boolean) => { opened.push(path); return path === p ? { query: () => { throw new Error("unable to open database file"); }, close: () => {} } : new Database(path, { readonly }); };
		// EIO at the -wal inspection boundary while the sidecar is absent is not a confirmed absence.
		const eio = Object.assign(new Error("i/o error"), { code: "EIO" });
		const stat = (path: string) => { if (path === `${p}-wal`) throw eio; return statSync(path); };
		expect(() => assertDbFormatUsable(p, 5, open as never, undefined, undefined, lstatSync, undefined, stat as never)).toThrow("db_probe_failed");
		expect(opened.some((x) => x.endsWith("/probe.db"))).toBe(false); // refused before opening the private copy
		// A confirmed absence opens the copy and accepts the unchanged database.
		opened.length = 0;
		expect(() => assertDbFormatUsable(p, 5, open as never)).not.toThrow();
		expect(opened.some((x) => x.endsWith("/probe.db"))).toBe(true);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's symlinked entry point protects the directory it resolves to", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-entrylink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/real`, { recursive: true });
		mkdirSync(`${d}/work/src`, { recursive: true });
		writeFileSync(`${d}/real/cli.ts`, "// real");
		symlinkSync(`${d}/real/cli.ts`, `${d}/work/src/cli.ts`);
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const protection = installLogProtection({ bun: `${d}/bun`, repo: `${d}/repo` }, plistB);
		expect(protection.protectedTrees).toContain(`${d}/work/src`); // the link's own directory stays protected
		// Bun loads the sibling's relative imports from the resolved directory (resolved spelling, like the other trees).
		expect(protection.protectedTrees).toContain(`${realpathSync(d)}/real`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database aliasing a jailed sibling's module behind an absolute source link is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbjail-");
	try {
		const jail = `${d}/jail`;
		mkdirSync(`${jail}/state`, { recursive: true });
		writeFileSync(`${jail}/state/setup.db`, "x");
		mkdirSync(`${jail}/fleet/src`, { recursive: true });
		symlinkSync("/state/setup.db", `${jail}/fleet/src/setup.ts`);
		expect(() => assertDbOutsideSources(`${jail}/state/setup.db`, { protectedPaths: [], protectedTrees: [`${jail}/fleet/src`], protectedTreeJails: [jail] })).toThrow("db_is_source_file");
		// control: without the jail context the absolute link resolves from the host root and the alias is missed
		assertDbOutsideSources(`${jail}/state/setup.db`, { protectedPaths: [], protectedTrees: [`${jail}/fleet/src`] });
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling with RootDirectory '/' reserves the same host paths", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rootjail-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// A root of "/" is the host: the sibling's --db and sidecars name these same host paths, so they are reserved.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/inner/state/a.db`, "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>",  "<key>RootDirectory</key><string>/</string><key>StandardOutPath</key>"));
		const lock = `${d}/lock/launchd-apply.lock`;
		const run = (db: string) => () => assertDbSeparateFromLogs(db, `${d}/logs-b`, plistB, lock, true, false, NO_SERVICE);
		expect(run(`${d}/inner/state/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		expect(run(`${d}/inner/state/a.db-wal`)).toThrow("db_overlaps_sibling_sidecar");
		// A trailing-slash spelling of the root names the same directory.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/inner/state/a.db`, "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>",  "<key>RootDirectory</key><string>//</string><key>StandardOutPath</key>"));
		expect(run(`${d}/inner/state/a.db`)).toThrow("db_overlaps_sibling_sidecar");
		// A path outside the sibling's database stays allowed.
		expect(run(`${d}/b.db`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose self-closing <array/> ProgramArguments is the empty array stays installable", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-emptyargs-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// <array/> is the empty array, exactly like <array></array>: no daemon, no --db, nothing to reserve. A
		// self-closing array is not an unreadable plist.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d).replace(/<key>ProgramArguments<\/key><array>.*<\/array>/,  "<key>ProgramArguments</key><array/>"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling whose globbed command word can hide the Fleet daemon has no reservable storage: the install is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-globcmd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (args: string, glob: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/launch</string><key>EnableGlobbing</key><${glob}/><key>ProgramArguments</key><array>${args}</array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// EnableGlobbing expands EVERY ProgramArguments entry before launch: [d]aemon can expand to daemon — or to
		// anything else, or to several words shifting every later position — so the parsed --db operand is not the
		// word the daemon will see and nothing can be reserved.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>[d]aemon</string><string>run</string>`, "true"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// Globbing disabled: [d]aemon is a literal word, the job is no Fleet daemon, and the install proceeds.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>[d]aemon</string><string>run</string>`, "false"));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// A globbed command word in the LOADED definition refuses whatever the file's flag says: the loaded
		// EnableGlobbing state is unreadable.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string>`, "false"));
		const qGlob = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\t${d}/state/a.db\n\t\t[d]aemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qGlob)).toThrow("sibling_db_glob_uncertain:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling loaded under a root directory whose file dropped RootDirectory is refused: the print still reports the jail", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jaildrop-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		const plistB = `${agents}/com.example.b.plist`;
		// The job was loaded from a jailed plist and the file's RootDirectory was removed afterwards: the file shows
		// no jail, but launchctl print still reports the root directory the registration runs under, and the loaded
		// job's /state/a.db is <root>/state/a.db on the host. No bare-spelling reservation covers that storage.
		writeFileSync(plistA, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "/logs/err.log", d));
		const q = (label: string) => label === "com.example.a"
			? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${plistA}\n\troot directory = ${d}/jail\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` }
			: { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/jail/state/a.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("sibling_state_unclear:com.example.a");
		expect(() => assertDbSeparateFromLogs("/state/a.db", `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("sibling_state_unclear:com.example.a");
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("sibling_state_unclear:com.example.a");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a same-label reinstall refuses a previous plist whose globbed command word can hide the Fleet daemon", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevcmdglob-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// EnableGlobbing expands EVERY entry (see the sibling scan): [d]aemon can expand to daemon, so the parsed
		// command is not the word launchd will run and the old job's storage cannot be reserved. Refused.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d).replace("<string>daemon</string>",  "<string>[d]aemon</string>").replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><true/><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB)).toThrow("previous_db_glob_uncertain:com.example.b");
		// Globbing disabled: [d]aemon is a literal word, the old job is no Fleet daemon, and the reinstall proceeds.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d).replace("<string>daemon</string>",  "<string>[d]aemon</string>").replace("<key>StandardOutPath</key>",  "<key>EnableGlobbing</key><false/><key>StandardOutPath</key>"));
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB)).not.toThrow();
		// The globbed command word in the own label's LOADED definition refuses too: the loaded EnableGlobbing state
		// is unreadable.
		writeFileSync(plistB, sibPlist("com.example.b", `${d}/state/old.db`, `${d}/logs-old/out.log`, `${d}/logs-old/err.log`, d));
		const qGlob = (l: string) => l === "com.example.b" ? { status: 0, stdout: `gui/501/com.example.b = {\n\tpath = ${plistB}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/state/old.db\n\t\t[d]aemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/new.db`, `${d}/logs-new`, plistB, undefined, true, false, qGlob)).toThrow("previous_db_glob_uncertain:com.example.b");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's preload modules are protected like its entry point", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-preload-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Bun loads --preload/-r/--import/--require modules before the entry point: a new database that overwrites
		// one breaks the sibling's next start just like overwriting its entry script.
		// Without a WorkingDirectory Bun reads the config from "/": a host /bunfig.toml would add its
		// preloads to the exact array below. Anchor the job in the fixture directory, which has none.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d)
			.replace("<string>/usr/local/bin/bun</string>", () => `<string>/usr/local/bin/bun</string><string>--preload</string><string>${xmlEsc(d)}/mods/first.js</string><string>-r</string><string>${xmlEsc(d)}/mods/second.js</string><string>--import=${xmlEsc(d)}/mods/third.js</string>`)
			.replace("<key>StandardOutPath</key>", () => `<key>WorkingDirectory</key><string>${xmlEsc(d)}</string><key>StandardOutPath</key>`));
		const found = siblingAgents(plistB);
		expect(found[0]!.preloads).toEqual([`${d}/mods/first.js`, `${d}/mods/second.js`, `${d}/mods/third.js`]);
		const protection = installLogProtection({ bun: `${d}/bun`, repo: `${d}/b` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/mods/first.js`);
		expect(protection.protectedPaths).toContain(`${d}/mods/second.js`);
		expect(protection.protectedPaths).toContain(`${d}/mods/third.js`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's extensionless preload protects every file Bun resolves from it", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-preload-ext-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// `--preload ./setup` names no extension: Bun's module resolution loads ./setup.ts (or another
		// candidate it tries). The literal spelling alone would miss the file Bun actually reads, and a
		// database accepted there would be initialized over the module the sibling preloads.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d)
			.replace("<string>/usr/local/bin/bun</string>", () => `<string>/usr/local/bin/bun</string><string>--preload</string><string>${xmlEsc(d)}/mods/setup</string>`)
			.replace("</dict>", () => `<key>WorkingDirectory</key><string>${xmlEsc(d)}</string></dict>`));
		const preloads = siblingAgents(plistB)[0]!.preloads;
		expect(preloads).toContain(`${d}/mods/setup`);
		expect(preloads).toContain(`${d}/mods/setup.ts`);
		const protection = { protectedPaths: preloads, protectedTrees: [] };
		expect(() => assertDbOutsideSources(`${d}/mods/setup`, protection)).toThrow("db_overlaps_executable:");
		expect(() => assertDbOutsideSources(`${d}/mods/setup.ts`, protection)).toThrow("db_overlaps_executable:");
		expect(() => assertDbOutsideSources(`${d}/mods/setup.tsx`, protection)).toThrow("db_overlaps_executable:");
		expect(() => assertDbOutsideSources(`${d}/mods/other.db`, protection)).not.toThrow();
		// An explicit-extension operand keeps naming exactly the one file Bun loads.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d)
			.replace("<string>/usr/local/bin/bun</string>", () => `<string>/usr/local/bin/bun</string><string>--preload</string><string>${xmlEsc(d)}/mods/explicit.ts</string>`)
			.replace("</dict>", () => `<key>WorkingDirectory</key><string>${xmlEsc(d)}</string></dict>`));
		expect(siblingAgents(plistB)[0]!.preloads).toEqual([`${d}/mods/explicit.ts`]);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("launchctl service label rows keep a label with spaces whole, and an unreadable row is unclear", () => {
	// <pid> <status> [(token)] <label>: the label is the rest of the line after the status column.
	expect(parseLaunchctlServiceLabels("gui/501 = {\n\tservices = {\n\t\t123\t0\tcom.example my job\n\t\t-\t-\tcom.example.other\n\t\t45\t0 (pe)\tcom.example.pe\n\t}\n}\n")).toEqual(["com.example my job", "com.example.other", "com.example.pe"]);
	// A service can print a parenthesized marker as its STATUS token: still a valid row, never an unclear listing.
	expect(parseLaunchctlServiceLabels("gui/501 = {\n\tservices = {\n\t\t0\t(pe)\tcom.apple.siriinferenced\n\t}\n}\n")).toEqual(["com.apple.siriinferenced"]);
	// A row that matches no known shape makes the listing unclear, never absent.
	expect(parseLaunchctlServiceLabels("gui/501 = {\n\tservices = {\n\t\tnonsense row\n\t}\n}\n")).toBeUndefined();
});

test.skipIf(process.platform === "win32" || process.platform === "darwin")("two hard links under two case spellings do not make the volume case-folding", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-hardfold-");
	try {
		// The platform guard admits Linux on a case-folding TMPDIR: there PROBE already names probe and the
		// linkSync fails before preflight runs. The two-entry assertion needs a case-sensitive volume.
		writeFileSync(`${d}/casefold-probe`, "");
		let folds = false;
		try { folds = statSync(`${d}/CASEFOLD-PROBE`).ino === statSync(`${d}/casefold-probe`).ino; } catch { folds = false; }
		if (folds) return; // the case-folding branches have their own tests
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		mkdirSync(`${d}/state`, { recursive: true });
		// probe and PROBE are two hard links to one inode on this case-sensitive volume: a device/inode match
		// between them is not folding, so A.db and a.db stay distinct database slots.
		writeFileSync(`${d}/state/probe`, "");
		linkSync(`${d}/state/probe`, `${d}/state/PROBE`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/A.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a non-Bun sibling's --cwd argument reserves no working directory, on disk or loaded", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-echocwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		const mk = (exe: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>ProgramArguments</key><array><string>${xmlEsc(exe)}</string><string>--cwd</string><string>${xmlEsc(d)}/work</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// /bin/echo --cwd <dir> moves nothing: --cwd is a Bun option. The directory path ITSELF stays a valid
		// database (a reservation of the directory would refuse exactly this path).
		writeFileSync(`${agents}/com.example.a.plist`, mk("/bin/echo"));
		expect(() => assertDbSeparateFromLogs(`${d}/work`, `${d}/logs-b`, plistB)).not.toThrow();
		// The loaded definition's --cwd is just as inert when the loaded executable is not Bun.
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/bin/echo\n\t\t--cwd\n\t\t${d}/work\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/work`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
		// Bun control: a Bun sibling's --cwd IS reserved, and the same path is refused.
		writeFileSync(`${agents}/com.example.a.plist`, mk("/usr/local/bin/bun"));
		expect(() => assertDbSeparateFromLogs(`${d}/work`, `${d}/logs-b`, plistB)).toThrow("dest_blocks_sibling_workdir:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Bun Program reserves --cwd whatever ProgramArguments[0] is named", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-progcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The classifier takes the executable from the Program key when present: a custom argv[0] cannot hide Bun.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>Program</key><string>/usr/local/bin/bun</string><key>ProgramArguments</key><array><string>custom-name</string><string>--cwd</string><string>${xmlEsc(d)}/work</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/work`, `${d}/logs-b`, plistB)).toThrow("dest_blocks_sibling_workdir:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded sibling's --cwd folds '..' lexically before links resolve", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadfold-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/data/team`, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		symlinkSync(`${d}/data/team`, `${d}/state/link`);
		const plistB = `${agents}/com.example.b.plist`;
		// state/link points at data/team. Bun folds --cwd state/link/.. lexically to state, then resolves:
		// the job runs in state, not in data. The disk plist names an unrelated database.
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/other/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--cwd\n\t\t${d}/state/link/..\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\ta.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db-wal`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("db_overlaps_sibling_sidecar:");
		expect(() => assertDbSeparateFromLogs(`${d}/data/a.db-wal`, `${d}/logs-b`, plistB, undefined, true, false, q)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database is refused beside a sibling's rotated log through a case-folded parent spelling", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-rotfold-");
	try {
		// Probe the volume: only where two case spellings name one entry can the database name the rotated
		// log through a differently cased parent.
		writeFileSync(`${d}/probe-A`, "");
		let folds = false;
		try { folds = statSync(`${d}/probe-A`).ino === statSync(`${d}/probe-a`).ino; } catch { folds = false; }
		rmSync(`${d}/probe-A`, { force: true });
		if (!folds) return; // case-sensitive volume: the upper-case parent names no directory
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/logs-a`, { recursive: true });
		writeFileSync(`${d}/logs-a/err.log`, "");
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// The sibling keeps err.log.1 open after rotation; the upper-cased fixture directory names the same directory here.
		// Only the basename is case-swapped: the probe checked the volume d lives on, not its ancestors.
		expect(() => assertDbSeparateFromLogs(`${join(dirname(d), basename(d).toUpperCase())}/logs-a/err.log.1`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_rotated_log:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("Bun's --origin consumes its URL, so a later --cwd still reserves its directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-origin-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The origin URL ends in /cli.ts: a walk that misses --origin's value stops there and never sees --cwd.
		const mk = (origin: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string>${origin}<string>--cwd</string><string>${xmlEsc(d)}/live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>--origin</string><string>https://example.test/cli.ts</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/live`, `${d}/logs-b`, plistB)).toThrow("dest_blocks_sibling_workdir:");
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>-u</string><string>https://example.test/cli.ts</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/live`, `${d}/logs-b`, plistB)).toThrow("dest_blocks_sibling_workdir:");
		writeFileSync(`${agents}/com.example.a.plist`, mk(`<string>--origin=https://example.test/cli.ts</string>`));
		expect(() => assertDbSeparateFromLogs(`${d}/live`, `${d}/logs-b`, plistB)).toThrow("dest_blocks_sibling_workdir:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a relative --cwd joins the sibling's physical working directory before Bun normalizes it", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cwdphys-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/data/team`, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		symlinkSync(`${d}/data/team`, `${d}/state/link`);
		const plistB = `${agents}/com.example.b.plist`;
		// WorkingDirectory is a symlink: the kernel starts the job in /data/team, and Bun joins --cwd ../live
		// with that physical directory before normalizing: the job runs in /data/live, not /state/live.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/link</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/data/live/a.db-wal`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/state/live/a.db-wal`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the checkout's bunfig.toml preloads join the protected inventory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-bunfig-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/repo/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/repo/bunfig.toml`, `preload = ["./setup.ts", "/opt/shared/boot.ts"]\n[test]\npreload = ["./test-only.ts"]\n`);
		writeFileSync(`${d}/repo/setup.ts`, "// loaded before the entry");
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/repo/setup.ts`);
		expect(protection.protectedPaths).toContain("/opt/shared/boot.ts");
		expect(protection.protectedPaths).not.toContain(`${d}/repo/test-only.ts`); // [test].preload is not the daemon's
		// A top-level preload the one-line form cannot name leaves the inventory incomplete: refuse.
		writeFileSync(`${d}/repo/bunfig.toml`, `preload = [\n  "./setup.ts",\n]\n`);
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB)).toThrow("bunfig_preload_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("bunfig.toml preloads parse as TOML: quoted keys and commas inside names", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-bunfigtoml-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/repo/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Bun reads "preload" (a quoted key) as the same top-level key.
		writeFileSync(`${d}/repo/bunfig.toml`, `"preload" = ["./setup.ts"]\n`);
		let protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/repo/setup.ts`);
		// A comma inside the quotes is part of the name, not a separator.
		writeFileSync(`${d}/repo/bunfig.toml`, `preload = ["./setup,local.ts"]\n`);
		protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/repo/setup,local.ts`);
		// A non-string entry is not a plain preload list: refuse rather than guess which file Bun loads.
		writeFileSync(`${d}/repo/bunfig.toml`, `preload = ["./setup.ts", 42]\n`);
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB)).toThrow("bunfig_preload_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a FIFO bunfig.toml is refused without blocking the read", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-bunfigfifo-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/repo/src`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// A writerless FIFO blocks a plain read forever, and install reads the config under the apply lock:
		// the inventory check must refuse it instead of waiting. If the nonblocking open is lost this
		// synchronous call hangs the test runner past any deadline, so it runs in a child with a
		// parent-side watchdog, like the private-copy probe.
		const made = Bun.spawnSync(["mkfifo", `${d}/repo/bunfig.toml`]);
		if (made.exitCode !== 0) throw new Error(`mkfifo failed (${made.exitCode}): ${made.stderr}`);
		const probe = `import { installLogProtection } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
const out = {};
try { installLogProtection({ bun: "/usr/local/bin/bun", repo: ${JSON.stringify(`${d}/repo`)} }, ${JSON.stringify(plistB)}); out.r = "pass"; } catch (e) { out.r = String(e); }
console.log(JSON.stringify(out));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let stdout = "";
		try {
			stdout = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("the config read opened the FIFO without O_NONBLOCK and hung");
		const r = JSON.parse(stdout);
		expect(r.r).toContain("bunfig_preload_unclear:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a bunfig preload is protected at the checkout's physical path as well", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-bunfigphys-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/checkouts/repo/src`, { recursive: true });
		// --repo names a symlink: launchd starts the job in the physical checkout, and Bun resolves a
		// relative preload from there. Both spellings need protection.
		symlinkSync(`${d}/checkouts/repo`, `${d}/repo-link`);
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/checkouts/repo/bunfig.toml`, `preload = ["./setup.ts"]\n`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo-link` }, plistB);
		expect(protection.protectedPaths).toContain(`${d}/repo-link/setup.ts`);
		// TMPDIR can sit behind a symlink (macOS): compare the physical spelling bunfigPreloads returns.
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/checkouts/repo`)}/setup.ts`);
		// An extensionless config entry expands to the candidates Bun resolves, like a command-line preload:
		// the literal spelling alone would miss setup.ts, the file Bun actually loads.
		writeFileSync(`${d}/checkouts/repo/bunfig.toml`, `preload = ["./setup"]\n`);
		const extProt = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo-link` }, plistB);
		expect(extProt.protectedPaths).toContain(`${d}/repo-link/setup.ts`);
		expect(extProt.protectedPaths).toContain(`${realpathSync(`${d}/checkouts/repo`)}/setup.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a database swapped for a FIFO is refused without blocking the apply lock", async () => {
	const d = mkdtempSync(tmpdir() + "/launchd-probefifo-");
	try {
		// Start with a REGULAR file so the initial file-type inspection passes, then swap it for a FIFO inside
		// the injected open callback, before the simulated SQLite failure sends the probe down the private-copy
		// path: an initial-guard refusal would otherwise mask a lost O_NONBLOCK in the copy's own open.
		writeFileSync(`${d}/fleet.db`, "fleet");
		// The private copy opens the source itself: a FIFO there must refuse, not block on a writerless pipe.
		// If the nonblocking open is lost, that open hangs the probing thread past any test deadline, so the
		// probe runs in a child with a parent-side watchdog, like the symlink-chain probes.
		const probe = `import { assertDbFormatUsable } from ${JSON.stringify(join(process.cwd(), "scripts/launchd-daemon.ts"))};
import { rmSync } from "node:fs";
const open = () => {
	rmSync(${JSON.stringify(`${d}/fleet.db`)}, { force: true });
	const made = Bun.spawnSync(["mkfifo", ${JSON.stringify(`${d}/fleet.db`)}]);
	if (made.exitCode !== 0) throw new Error("fifo swap failed");
	return { query: () => { throw new Error("unable to open database file"); }, close: () => {} };
};
const out = {};
try { assertDbFormatUsable(${JSON.stringify(`${d}/fleet.db`)}, 2, open); out.r = "pass"; } catch (e) { out.r = String(e); }
console.log(JSON.stringify(out));`;
		const child = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
		let blocked = false;
		const timer = setTimeout(() => { blocked = true; child.kill(9); }, 3_000); // fires before the 5 s per-test deadline
		let stdout = "";
		try {
			stdout = await new Response(child.stdout).text();
			await child.exited;
		} finally { clearTimeout(timer); }
		if (blocked) throw new Error("the private copy opened the FIFO without O_NONBLOCK and hung");
		const r = JSON.parse(stdout);
		expect(r.r).toContain("db_not_regular:");
		expect(lstatSync(`${d}/fleet.db`).isFIFO()).toBe(true); // the swap landed: the copy's own open faced the FIFO
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an apply lock whose chain passes through a reserved result root is refused like a log", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockroot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// results gc removes unreferenced digest entries: a lock file it deletes mid-apply lets a second apply
		// lock a fresh file and run alongside the first.
		const hex = "f".repeat(64);
		mkdirSync(`${d}/state/b.db.results/${hex}`, { recursive: true });
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, `${d}/state/b.db.results/${hex}/launchd-apply.lock`)).toThrow("apply_lock_chain_through_results:");
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB, `${d}/locks/launchd-apply.lock`)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("uninstall refuses an apply lock inside a result root, missing or existing", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unlockroot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// results gc removes unreferenced digest entries under a.db.results: a lock file it deletes
		// mid-uninstall lets a second apply lock a fresh file and run alongside the first.
		const lock = `${d}/state/a.db.results/${"f".repeat(64)}/launchd-apply.lock`;
		expect(() => uninstallLockPrecheck(lock, plistB, NO_SERVICE)).toThrow("apply_lock_chain_through_results:");
		// The same refusal applies when the lock file already exists: the destination comparisons stay
		// skipped, but the chain through the result root is still refused.
		mkdirSync(dirname(lock), { recursive: true });
		writeFileSync(lock, "");
		expect(() => uninstallLockPrecheck(lock, plistB, NO_SERVICE)).toThrow("apply_lock_chain_through_results:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("an existing apply lock outside result storage is not blocked by an unreadable unrelated plist", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-unlockskip-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// A symlinked unrelated plist fails the no-follow read, but the lock chain lives in a normal
		// directory with no <db>.results component, so results gc can never collect it and no sibling
		// plist is read.
		writeFileSync(`${d}/real.plist`, sibPlist("com.example.broken", `${d}/lock`, `${d}/o.log`, `${d}/e.log`, d));
		symlinkSync(`${d}/real.plist`, `${agents}/com.example.broken.plist`);
		const lock = `${agents}/launchd-apply.lock`;
		writeFileSync(lock, "");
		expect(() => uninstallLockPrecheck(lock, plistB, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Fleet sibling's --cwd applies whatever its Bun executable is named", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-bunver-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// /opt/bin/bun-1.3 is still Bun: --cwd moves the daemon's database directory, name or no name. The sibling's
		// real database is /live/a.db, so its WAL must be reserved there — not under the launchd working directory.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/opt/bin/bun-1.3</string><string>--cwd</string><string>${xmlEsc(d)}/live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/live/a.db-wal`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/live/a.db`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a built cli.js entry point ends Bun's flags and marks the sibling Fleet", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-clijs-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// .local/build/cli.js is the build's entry point (package.json "build"). bun cli.js --db a.db daemon run
		// is a valid invocation: the database lands in the launchd WorkingDirectory and must be reserved.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/wd</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/build/cli.js</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/wd/a.db`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/scriptdir/a.db`, `${d}/logs-b`, plistB)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
		// A --cwd AFTER the entry point is the script's own argument, not Bun's: it moves no working directory.
		expect(bunCwdOperand(["/usr/local/bin/bun", `${d}/build/cli.js`, "--cwd", `${d}/scriptdir`, "--db", "a.db", "daemon", "run"])).toBeUndefined();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("Bun normalizes its --cwd operand before the filesystem follows its symlinks", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cwdnorm-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Bun folds ".." in its --cwd operand BEFORE chdir: --cwd state/link/.. enters state, not the link's
		// target tree. The sibling's database is state/a.db and must be reserved there.
		mkdirSync(`${d}/state`, { recursive: true });
		mkdirSync(`${d}/data/team`, { recursive: true });
		symlinkSync(`${d}/data/team`, `${d}/state/link`);
		const mk = (cwd: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>${xmlEsc(cwd)}</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/state/link/..`));
		expect(() => assertDbSeparateFromLogs(`${d}/state/a.db-wal`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/data/a.db-wal`, `${d}/logs-b`, plistB)).not.toThrow();
		// A plain --cwd through a symlink still lands in the target, like the kernel's chdir.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/state/link`));
		expect(() => assertDbSeparateFromLogs(`${d}/data/team/a.db-wal`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a relative --cwd operand joins the working directory before Bun normalizes it", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-cwdrel-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/state/team`, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// Bun joins a relative --cwd with the process working directory (launchd's WorkingDirectory) and
		// normalizes the result: --cwd ../live from /state/team enters /state/live, not /state/team/live.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/team</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/live/a.db-wal`, `${d}/logs-b`, plistB)).toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/state/team/live/a.db-wal`, `${d}/logs-b`, plistB)).not.toThrow();
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's leading-tilde operand is refused when globbing is enabled or unknown, valid when off", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-tilde-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// launchd globs with GLOB_TILDE: --db ~alice/state/a.db opens alice's home directory's state/a.db,
		// which no literal reservation under the sibling's working directory covers.
		const mk = (globbing: boolean) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>~alice/state/a.db</string><string>daemon</string><string>run</string></array><key>EnableGlobbing</key><${globbing}/><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(true));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// The loaded registration's globbing state is unreadable: a tilde in the loaded arguments is refused too.
		// The disk plist names a literal database, so only the loaded arguments can trigger this refusal.
		const mkLit = `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/old/state/a.db</string><string>daemon</string><string>run</string></array><key>EnableGlobbing</key><true/><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mkLit);
		const q = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\t~alice/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("sibling_db_glob_uncertain:com.example.a");
		// A literal database in the loaded arguments stays valid against the same disk plist.
		const qLit = (l: string) => l === "com.example.a" ? { status: 0, stdout: `gui/501/com.example.a = {\n\tpath = ${agents}/com.example.a.plist\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/fleet/src/cli.ts\n\t\t--db\n\t\t${d}/old/state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qLit)).not.toThrow();
		// Globbing off in the disk definition keeps the literal spelling valid.
		writeFileSync(`${agents}/com.example.a.plist`, mk(false));
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("log setup is refused when the selected registration reports a jail", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-seljail-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The selected label's loaded job runs under a root directory: its storage lives in the jail and the
		// bare spellings reserve nothing, so directory setup must not run.
		const q = (l: string) => l === "com.example.b" ? { status: 0, stdout: `gui/501/com.example.b = {\n\tpath = ${plistB}\n\troot directory = /srv/old-jail\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` } : { status: 113, stdout: "" };
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, q)).toThrow("sibling_state_unclear:com.example.b");
		// A stopped same-label reinstall (confirmed absent) stays allowed.
		const qAbsent = () => ({ status: 113, stdout: "" });
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB, undefined, true, false, qAbsent)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Bun sibling that runs Fleet through a script alias protects the resolved source tree", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-alias-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/checkout/src/cli.ts`, "// fleet entry");
		symlinkSync(`${d}/checkout/src/cli.ts`, `${d}/start.ts`); // the alias "points to" cli.ts
		const mk = (script: string) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>${xmlEsc(script)}</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/start.ts`));
		// The protection names the resolved entry, so a log hard-linked into the real source tree is refused.
		// (macOS spelling: realpath maps /var/... to /private/var/... — compare the resolved spelling.)
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(realpathSync(`${d}/checkout/src/cli.ts`));
		// A Bun daemon whose script resolves to no cli entry leaves its storage unestablished: refuse.
		writeFileSync(`${d}/server.ts`, "// not fleet");
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/server.ts`));
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB)).toThrow("sibling_entry_unclear:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the source scan joins a relative --cwd with the sibling's physical working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-srcphys-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/data/team`, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		symlinkSync(`${d}/data/team`, `${d}/state/link`);
		const plistB = `${agents}/com.example.b.plist`;
		// WorkingDirectory is a symlink: the job starts in /data/team, so --cwd ../live moves it to /data/live,
		// and a relative entry point runs from there. Protecting /state/live would miss the module.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/link</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		// The protected path is the physical one: where tmpdir() itself contains a symlink (macOS /var), the
		// resolved prefix differs from the spelled one, so compare against the resolved fixture directory.
		const real = realpathSync(d);
		expect(protection.protectedPaths).toContain(`${real}/data/live/cli.ts`);
		expect(protection.protectedPaths).not.toContain(`${real}/state/live/cli.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the previous-agent reservation joins a relative --cwd with the physical working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevphys-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/data/team`, { recursive: true });
		mkdirSync(`${d}/state`, { recursive: true });
		symlinkSync(`${d}/data/team`, `${d}/state/link`);
		const plistB = `${agents}/com.example.b.plist`;
		// The stopped agent at the destination ran with WorkingDirectory a symlink: it started in /data/team, so
		// its --cwd ../live put its database at /data/live/a.db. Reserving /state/live would miss it, and a
		// same-label reinstall could take the old database's WAL slot as its own database path.
		writeFileSync(plistB, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.b</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/state/link</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>${xmlEsc(d)}/fleet/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/data/live/a.db-wal`, `${d}/logs-b`, plistB, undefined, false, false, NO_SERVICE)).toThrow("db_overlaps_previous_storage:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a jailed sibling's relative --cwd joins the physical in-jail working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-jailcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/jail/data/team`, { recursive: true });
		symlinkSync("/data/team", `${d}/jail/work`); // an in-jail absolute target
		const plistB = `${agents}/com.example.b.plist`;
		// WorkingDirectory /work is a symlink inside the jail to /data/team: the sibling starts in
		// <jail>/data/team, so --cwd ../live puts its database at <jail>/data/live/a.db. Folding /work/../live
		// lexically would reserve <jail>/live instead and miss the WAL slot the sibling uses.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>WorkingDirectory</key><string>/work</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>/work/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>/logs-a/out.log</string><key>StandardErrorPath</key><string>/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/jail/data/live/a.db-wal`, `${d}/logs-b`, plistB, undefined, false, false, NO_SERVICE)).toThrow("db_overlaps_sibling_sidecar:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the previous-agent reservation joins a jailed relative --cwd with the physical in-jail working directory", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-prevjail-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/jail/data/team`, { recursive: true });
		symlinkSync("/data/team", `${d}/jail/work`); // an in-jail absolute target
		const plistB = `${agents}/com.example.b.plist`;
		// The stopped jailed agent at the destination started in <jail>/data/team (WorkingDirectory /work is a
		// symlink to /data/team inside the jail), so its --cwd ../live put its database at <jail>/data/live/a.db.
		// A lexical fold of /work/../live would reserve <jail>/live and miss it.
		writeFileSync(plistB, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.b</string><key>RootDirectory</key><string>${xmlEsc(d)}/jail</string><key>WorkingDirectory</key><string>/work</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--cwd</string><string>../live</string><string>/work/src/cli.ts</string><string>--db</string><string>a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>/logs-a/out.log</string><key>StandardErrorPath</key><string>/logs-a/err.log</string></dict></plist>`);
		expect(() => assertDbSeparateFromLogs(`${d}/jail/data/live/a.db-wal`, `${d}/logs-b`, plistB, undefined, false, false, NO_SERVICE)).toThrow("db_overlaps_previous_storage:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a Bun sibling through `bun run` resolves the script alias past the subcommand", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-runalias-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${d}/checkout/src/cli.ts`, "// fleet entry");
		symlinkSync(`${d}/checkout/src/cli.ts`, `${d}/start.ts`); // the alias "points to" cli.ts
		const mk = (script: string, db = "a.db") => `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/old</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>run</string><string>${xmlEsc(script)}</string><string>--db</string><string>${xmlEsc(db)}</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`;
		// bun run start.ts: the subcommand is not the script; the alias still resolves to cli.ts.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/start.ts`));
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(realpathSync(`${d}/checkout/src/cli.ts`));
		// A cli-named --db OPERAND is not the script's entrypoint: the actual CLI consumes cli.ts as the
		// database path and dispatches daemon run (a bare cli.ts argument would be rejected as the command
		// before the store opens), and the scanner still resolves the run target's alias.
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/start.ts`, "cli.ts"));
		expect(installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB).protectedPaths).toContain(realpathSync(`${d}/checkout/src/cli.ts`));
		// A run target that resolves to no cli entry is still refused.
		writeFileSync(`${d}/server.ts`, "// not fleet");
		writeFileSync(`${agents}/com.example.a.plist`, mk(`${d}/server.ts`));
		expect(() => installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB)).toThrow("sibling_entry_unclear:com.example.a.plist");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("install runs the database guard after the service-state query and again before bootstrap", async () => {
	if (process.platform === "win32") return;
	const home = mkdtempSync(tmpdir() + "/launchd-dbguard-");
	try {
		const target = join(home, "Library", "LaunchAgents", "x.plist");
		mkdirSync(dirname(target), { recursive: true });
		const order: string[] = [];
		let printed = 0;
		const printer = async () => { order.push("print"); printed += 1; return printed === 1 ? { code: 113, path: undefined } : { code: 0, path: target }; };
		const run = async (...a: string[]) => { order.push(a[0]!); return 0; };
		const dbGuard = () => { order.push("guard"); };
		expect(await installService(target, plistFor("x"), run, 501, undefined, { printer, dbGuard })).toBe(0);
		expect(order).toEqual(["print", "guard", "guard", "bootstrap", "print"]);
		// A guard refusal after the state query publishes nothing and bootstraps nothing.
		const target2 = join(home, "Library", "LaunchAgents", "y.plist");
		const order2: string[] = [];
		const printer2 = async () => { order2.push("print"); return { code: 113, path: undefined }; };
		const run2 = async (...a: string[]) => { order2.push(a[0]!); return 0; };
		await expect(installService(target2, plistFor("y"), run2, 501, undefined, { printer: printer2, dbGuard: () => { throw new Error("db_replaced_during_install:y"); } })).rejects.toThrow("db_replaced_during_install:");
		expect(order2).toEqual(["print"]);
		expect(existsSync(target2)).toBe(false);
		// A guard failure AFTER publication rolls the published plist back and never bootstraps: the next GUI
		// login must not start the rejected configuration.
		const target3 = join(home, "Library", "LaunchAgents", "z.plist");
		const order3: string[] = [];
		const printer3 = async () => { order3.push("print"); return { code: 113, path: undefined }; };
		const run3 = async (...a: string[]) => { order3.push(a[0]!); return 0; };
		let guard3 = 0;
		let published3 = "";
		await expect(installService(target3, plistFor("z"), run3, 501, undefined, { printer: printer3, dbGuard: () => { guard3 += 1; if (guard3 === 2) { published3 = readFileSync(target3, "utf8"); throw new Error("db_replaced_during_install:z"); } } })).rejects.toThrow("db_replaced_during_install:");
		expect(order3).toEqual(["print"]);
		// The second guard ran AFTER publication (it could read the proposed plist), and rollback removed it.
		expect(published3).toBe(plistFor("z"));
		expect(existsSync(target3)).toBe(false);
		// On a reinstall the previous plist is restored.
		writeFileSync(target3, plistFor("z", "\t<key>Program</key><string>/old/bun</string>\n"));
		let guard4 = 0;
		let published4 = "";
		const printer4 = async () => ({ code: 113, path: undefined });
		const run4 = async () => 0;
		await expect(installService(target3, plistFor("z"), run4, 501, undefined, { printer: printer4, dbGuard: () => { guard4 += 1; if (guard4 === 2) { published4 = readFileSync(target3, "utf8"); throw new Error("db_replaced_during_install:z2"); } } })).rejects.toThrow("db_replaced_during_install:");
		// The proposed plist was live when the second guard ran; the previous one is restored afterwards.
		expect(published4).toBe(plistFor("z"));
		expect(readFileSync(target3, "utf8")).toBe(plistFor("z", "\t<key>Program</key><string>/old/bun</string>\n"));
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("the selected plist is excluded by filesystem identity, not name spelling", () => {
	if (process.platform === "win32") return;
	const d = mkdtempSync(tmpdir() + "/launchd-selfold-");
	try {
		// Probe the volume: only where two case spellings name one entry can the directory list the selected
		// plist under another case.
		writeFileSync(`${d}/probe-A.plist`, "");
		let folds = false;
		try { folds = statSync(`${d}/probe-A.plist`).ino === statSync(`${d}/probe-a.plist`).ino; } catch { folds = false; }
		rmSync(`${d}/probe-A.plist`, { force: true });
		if (!folds) return; // case-sensitive volume: X.plist and x.plist are distinct entries
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		// The volume stores the selected plist under the upper-case name: x.plist and X.plist are one entry,
		// so it is not a sibling of the install that targets x.plist.
		writeFileSync(`${agents}/X.plist`, sibPlist("x", `${d}/state/x.db`, `${d}/logs-x/out.log`, `${d}/logs-x/err.log`, d));
		expect(siblingAgents(`${agents}/x.plist`).length).toBe(0);
		expect(siblingAgents(`${agents}/x.plist`, undefined, undefined, undefined, true).length).toBe(1);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a --db whose symlink chain passes through its own result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-ownchain-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// No sibling reserves anything: results gc of THIS database still removes unreferenced digest
		// directories, so a chain hop inside `${db}.results` is deleted by the next gc --apply and the
		// daemon cannot reopen its database on restart.
		const hex = "f".repeat(64);
		mkdirSync(`${d}/fleet.db.results/${hex}`, { recursive: true });
		writeFileSync(`${d}/real.db`, "");
		symlinkSync(`${d}/real.db`, `${d}/fleet.db.results/${hex}/link`);
		symlinkSync(`${d}/fleet.db.results/${hex}/link`, `${d}/fleet.db`);
		expect(() => assertDbSeparateFromLogs(`${d}/fleet.db`, `${d}/logs-b`, plistB)).toThrow("db_chain_through_sibling_results:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory whose symlink chain passes through a sibling's result store is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logchain-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// A symlink inside an unreferenced digest directory of A's result store points back out: the next results
		// gc deletes the digest directory and with it the link, so launchd cannot reopen the logs on restart.
		const hex = "e".repeat(64);
		mkdirSync(`${d}/state/a.db.results/${hex}`, { recursive: true });
		mkdirSync(`${d}/reallogs`);
		symlinkSync(`${d}/reallogs`, `${d}/state/a.db.results/${hex}/link`);
		symlinkSync(`${d}/state/a.db.results/${hex}/link`, `${d}/logdir`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logdir`, plistB)).toThrow("log_chain_through_sibling_results:");
		// A symlink chain that stays outside the reserved roots stays valid.
		mkdirSync(`${d}/realok`);
		symlinkSync(`${d}/realok`, `${d}/okdir`);
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/okdir`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory that reaches a result digest through a lexical .. is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logdotdot-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", `${d}/state/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// No symlink anywhere: the spelled log directory cancels an unreferenced digest directory of A's
		// result store with "..". The kernel still walks through the digest directory on every start, and
		// the next results gc removes it, so launchd cannot reopen either log stream.
		const hex = "e".repeat(64);
		mkdirSync(`${d}/state/a.db.results/${hex}`, { recursive: true });
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/state/a.db.results/${hex}/../../logs`, plistB)).toThrow("log_dir_through_sibling_results:");
		// The digest directory missing entirely is refused earlier: install would create it inside the
		// result root on the way, which the planned-creation guard rejects.
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/state/a.db.results/${"f".repeat(64)}/../../logs`, plistB)).toThrow("log_dir_overlaps_sibling_sidecar");
		// control: a ".." that cancels only directories outside any reserved root stays valid.
		mkdirSync(`${d}/plain/team`, { recursive: true });
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/plain/team/../logs`, plistB)).not.toThrow();
		// control: results gc keeps the result ROOT while the database lives, so a ".." that cancels only
		// the root stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/state/a.db.results/../logs`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a POSIX database path with a literal backslash is not below a source tree", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-backslash-");
	try {
		mkdirSync(`${d}/checkout/src`, { recursive: true });
		// On POSIX the backslash is a literal name character: checkout\src is not checkout/src.
		expect(() => assertDbOutsideSources(`${d}/checkout\\src/fleet.db`, { protectedPaths: [], protectedTrees: [`${d}/checkout/src`] })).not.toThrow();
		// The database actually inside the tree is still refused.
		expect(() => assertDbOutsideSources(`${d}/checkout/src/fleet.db`, { protectedPaths: [], protectedTrees: [`${d}/checkout/src`] })).toThrow("db_in_source_tree:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded absolute --db is reserved under the spelling Fleet resolves", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-loadedabs-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		// Fleet's CLI applies path.resolve to --db (src/cli.ts): /link/../state/a.db OPENS /state/a.db. The
		// loaded job's database must be reserved under the resolved spelling, or a log proposed at that path
		// passes the check and appends output to the sibling's SQLite file.
		const q = (label: string) => label === "com.example.b" ? { status: 113, stdout: "" } : ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/link/../state/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const found = siblingAgents(`${agents}/com.example.b.plist`, () => undefined, q);
		const dbs = found.flatMap((a) => a.dbs ?? []);
		expect(dbs).toContain(`${d}/state/a.db`);
		expect(dbs).toContain(`${d}/state/a.db-wal`);
		expect(dbs).not.toContain(`${d}/link/../state/a.db`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling's relative config preload is protected from its working directory too", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-figcwd-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/fleet-a/src`, { recursive: true });
		mkdirSync(`${d}/work-a`, { recursive: true });
		writeFileSync(`${d}/fleet-a/src/cli.ts`, "// fleet entry");
		writeFileSync(`${d}/agent-a.toml`, `preload = ["./setup.ts"]\n`);
		const plistB = `${agents}/com.example.b.plist`;
		// Bun resolves a relative preload from the working directory, not the config's directory
		// (oven-sh/bun#16289): ./setup.ts here names work-a/setup.ts, and taking THAT path as a database
		// writes SQLite into the module the sibling loads before its entry on every start.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>com.example.a</string><key>WorkingDirectory</key><string>${xmlEsc(d)}/work-a</string><key>ProgramArguments</key><array><string>/usr/local/bin/bun</string><string>--config=${xmlEsc(d)}/agent-a.toml</string><string>${xmlEsc(d)}/fleet-a/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/state/a.db</string><string>daemon</string><string>run</string></array><key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string><key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string></dict></plist>`);
		const protection = installLogProtection({ bun: "/usr/local/bin/bun", repo: `${d}/repo` }, plistB);
		expect(protection.protectedPaths).toContain(`${realpathSync(`${d}/work-a`)}/setup.ts`);
		expect(protection.protectedPaths).toContain(`${d}/agent-a.toml`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a loaded job's relative config preload is protected from its loaded working directory too", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-figcwdloaded-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		mkdirSync(`${d}/work-a`, { recursive: true });
		const plistA = `${agents}/com.example.a.plist`;
		writeFileSync(`${d}/agent-a.toml`, `preload = ["./setup.ts"]\n`);
		writeFileSync(plistA, sibPlist("com.example.a", `${d}/a.db`, `${d}/logs-a/out.log`, `${d}/logs-a/err.log`, d));
		const q = (label: string) => label === "com.example.b" ? { status: 113, stdout: "" } : ({ status: 0, stdout: `gui/501/x = {\n\tpath = ${plistA}\n\tworking directory = ${d}/work-a\n\targuments = {\n\t\t/usr/local/bin/bun\n\t\t--config=${d}/agent-a.toml\n\t\t${d}/work/src/cli.ts\n\t\t--db\n\t\t${d}/a.db\n\t\tdaemon\n\t\trun\n\t}\n}\n` });
		const found = siblingAgents(`${agents}/com.example.b.plist`, () => undefined, q);
		const preloads = found.flatMap((a) => a.preloads);
		expect(preloads).toContain(`${realpathSync(`${d}/work-a`)}/setup.ts`);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a sibling jail root reaching its target through a link inside the proposed result root is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-rootgclink-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// The jail root ends at srv/jail, outside the proposed result root, but the configured path reaches it
		// through a symlink inside a digest directory below that root: results gc deletes the link and the
		// sibling cannot enter its jail on restart.
		const digest = `${d}/state/b.db.results/${"a".repeat(64)}`;
		mkdirSync(`${d}/srv/jail`, { recursive: true });
		mkdirSync(digest, { recursive: true });
		symlinkSync(`${d}/srv/jail`, `${digest}/jail-link`);
		writeFileSync(`${agents}/com.example.a.plist`, sibPlist("com.example.a", "/state/a.db", "/logs/out.log", "/logs/err.log", d).replace("<key>StandardOutPath</key>", () => `<key>RootDirectory</key><string>${xmlEsc(digest)}/jail-link</string><key>StandardOutPath</key>`));
		expect(() => assertDbSeparateFromLogs(`${d}/state/b.db`, `${d}/logs-b`, plistB)).toThrow("results_contains_sibling_workdir_link:");
		// A root whose chain stays outside the result store stays valid.
		expect(() => assertDbSeparateFromLogs(`${d}/state/other.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a log directory or database at another label's uppercase .PLIST slot is refused like sibling discovery", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-plistupper-");
	try {
		const agents = join(d, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`;
		// launchctl's loader accepts a *.plist name case-insensitively, so B.PLIST is a plist slot even on a
		// case-sensitive volume: a log directory created below it (or a database at it) blocks that label's
		// later install, and the next sibling scan would refuse it as an unparseable plist.
		// The message carries the volume-NORMED spelling (case-folded on a folding volume), so match the name
		// case-insensitively.
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${agents}/B.PLIST/logs`, plistB)).toThrow(/log_dir_overlaps_sibling_plist:b\.plist/i);
		expect(() => assertDbSeparateFromLogs(`${agents}/C.PLIST`, `${d}/logs-b`, plistB)).toThrow(/db_overlaps_sibling_plist:c\.plist/i);
		expect(() => assertDbSeparateFromLogs(`${d}/b.db`, `${d}/logs-b`, plistB)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("another label's plist slot is reserved through an equivalent parent spelling", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-slotalias-");
	try {
		mkdirSync(`${d}/Fleet/Library/LaunchAgents`, { recursive: true });
		// Probe the volume: only where two case spellings of a directory name reach it can the slot check see
		// the same LaunchAgents through /FLEET. On a case-sensitive volume FLEET is a different, missing name.
		let folds = false;
		try { folds = statSync(`${d}/Fleet`).ino === statSync(`${d}/FLEET`).ino; } catch { folds = false; }
		if (!folds) return;
		const plistB = `${d}/Fleet/Library/LaunchAgents/com.example.b.plist`;
		expect(() => assertDbSeparateFromLogs(`${d}/FLEET/Library/LaunchAgents/com.other.plist`, `${d}/logs-b`, plistB)).toThrow("db_overlaps_sibling_plist:com.other.plist");
		expect(() => assertDbSeparateFromLogs(`${d}/FLEET/Library/LaunchAgents/other.db`, `${d}/logs-b`, plistB)).not.toThrow(); // a non-plist slot stays valid
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("canonSpelling corrects a component reached through a case-folding parent to its on-disk spelling", () => {
	// A case-sensitive volume mounted at /v/Fleet, reached through the folding root as /v/FLEET: the
	// mountpoint's name resolves by case-insensitive lookup in /v, and the on-disk spelling is Fleet. This
	// is the mechanism the plist-slot prefix compare relies on when the database volume itself does not fold.
	const fs = {
		lstat: (p: string) => {
			const entries: Record<string, { dev: number; ino: number }> = { "/v": { dev: 1, ino: 1 }, "/v/Fleet": { dev: 2, ino: 2 }, "/v/FLEET": { dev: 2, ino: 2 } };
			const hit = entries[p];
			if (hit === undefined) { const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }
			return hit;
		},
		readdir: (p: string) => p === "/v" ? ["Fleet"] : [],
	};
	expect(canonSpelling("/v/FLEET/Library/LaunchAgents/com.other.plist", fs)).toBe("/v/Fleet/Library/LaunchAgents/com.other.plist");
	// A genuinely distinct name (both spellings listed, different inodes) keeps its spelling.
	expect(canonSpelling("/v/FLEET/Library/x", { lstat: (p: string) => { if (p === "/v") return { dev: 1, ino: 1 }; if (p === "/v/FLEET") return { dev: 3, ino: 3 }; const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }, readdir: (q: string) => q === "/v" ? ["Fleet", "FLEET"] : [] })).toBe("/v/FLEET/Library/x");
});

test("a v1 database whose fleet_meta carries an extra column is refused; the same column on v2 installs", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-v1extra-");
	try {
		const { Database } = require("bun:sqlite");
		const { FleetStore } = require("../src/store");
		const p = `${d}/fleet.db`;
		new FleetStore(p, 2).close();
		const w = new Database(p);
		try {
			// A v1 database another tool extended: the daemon's startup v1 -> v2 rebuild carries only the pinned
			// columns (src/store/core.ts assertFleetMetaColumns), so installing over it would register an agent
			// that fails on every start.
			w.exec(`DROP TRIGGER IF EXISTS archived_phase_fence;ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0),note TEXT);INSERT INTO fleet_meta SELECT id,1,global_cap,'keep' FROM meta_new;DROP TABLE meta_new;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);
	
		} finally { w.close(); }
		for (const f of [`${p}-wal`, `${p}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p, 2)).toThrow("db_extra_column:fleet_meta.note");
		// A v1 database carrying a SECOND fleet_meta row: the rebuild copies every row into a table with
		// CHECK(id=1), so the migration fails and rolls back on every start (verified against bun:sqlite).
		// The id=1 row itself validates; only the count refuses.
		const pr = `${d}/fleet-rows.db`;
		new FleetStore(pr, 2).close();
		const wr = new Database(pr);
		try {
			wr.exec(`DROP TRIGGER IF EXISTS archived_phase_fence;ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY,schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_new;INSERT INTO fleet_meta VALUES(2,1,2);DROP TABLE meta_new;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { wr.close(); }
		for (const f of [`${pr}-wal`, `${pr}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pr, 2)).toThrow("db_meta_extra_row:fleet_meta");
		// The lease inserts name their columns (src/store/operations.ts), so a KEPT resource_return_leases
		// table tolerates an extra nullable or defaulted column, but an extra NOT NULL column without a
		// default makes every lease insert skip its row (OR IGNORE swallows the conflict) and no lease is
		// ever written: the probe refuses that layout.
		const pl = `${d}/fleet-lease.db`;
		new FleetStore(pl, 2).close();
		const wl = new Database(pl);
		try {
			wl.exec(`ALTER TABLE resource_return_leases ADD COLUMN note TEXT;PRAGMA journal_mode=DELETE;`);
		} finally { wl.close(); }
		for (const f of [`${pl}-wal`, `${pl}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pl, 2)).not.toThrow();
		const pn = `${d}/fleet-lease-notnull.db`;
		new FleetStore(pn, 2).close();
		const wn = new Database(pn);
		try {
			wn.exec(`ALTER TABLE resource_return_leases ADD COLUMN note TEXT NOT NULL;PRAGMA journal_mode=DELETE;`);
		} finally { wn.close(); }
		for (const f of [`${pn}-wal`, `${pn}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pn, 2)).toThrow("db_extra_notnull_column:resource_return_leases.note");
		// A declared DEFAULT NULL stores the SQL TEXT "NULL": it supplies NULL to the omitted NOT NULL column
		// and the insert skips its row exactly like a missing default. (ALTER cannot add such a column, so
		// the table is rebuilt; CREATE accepts the contradictory declaration.)
		const pz = `${d}/fleet-lease-nulldefault.db`;
		new FleetStore(pz, 2).close();
		const wz = new Database(pz);
		try {
			wz.exec(`DROP TABLE resource_return_leases;CREATE TABLE resource_return_leases(node_id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL, note TEXT NOT NULL DEFAULT NULL);PRAGMA journal_mode=DELETE;`);
		} finally { wz.close(); }
		for (const f of [`${pz}-wal`, `${pz}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pz, 2)).toThrow("db_extra_notnull_column:resource_return_leases.note");
		// A compatible non-NULL default keeps the lease inserts working.
		const pd = `${d}/fleet-lease-default.db`;
		new FleetStore(pd, 2).close();
		const wd = new Database(pd);
		try {
			wd.exec(`ALTER TABLE resource_return_leases ADD COLUMN note TEXT NOT NULL DEFAULT 'x';PRAGMA journal_mode=DELETE;`);
		} finally { wd.close(); }
		for (const f of [`${pd}-wal`, `${pd}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pd, 2)).not.toThrow();
		// A kept table missing a column the lease inserts name (token here) accepts the install and fails the
		// daemon's first lease read on every start: required columns are probed too.
		const pm = `${d}/fleet-lease-missing.db`;
		new FleetStore(pm, 2).close();
		const wm = new Database(pm);
		try {
			wm.exec(`DROP TABLE resource_return_leases;CREATE TABLE resource_return_leases(node_id TEXT PRIMARY KEY, expires INTEGER NOT NULL);PRAGMA journal_mode=DELETE;`);
		} finally { wm.close(); }
		for (const f of [`${pm}-wal`, `${pm}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pm, 2)).toThrow("db_missing_column:resource_return_leases.token");
		// A VIEW or TABLE named audit_global_kind blocks StoreCore's startup CREATE INDEX on a VERSIONED
		// database too; the existing INDEX of that name is what IF NOT EXISTS tolerates (the pl control).
		const pv = `${d}/fleet-indexview.db`;
		new FleetStore(pv, 2).close();
		const wv = new Database(pv);
		try {
			wv.exec(`DROP INDEX audit_global_kind;CREATE VIEW audit_global_kind AS SELECT 1 AS x;PRAGMA journal_mode=DELETE;`);
		} finally { wv.close(); }
		for (const f of [`${pv}-wal`, `${pv}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pv, 2)).toThrow("db_blocking_view:audit_global_kind");
		// A GENERATED column is hidden from pragma_table_info (bun:sqlite marks it hidden=2/3 only in
		// table_xinfo) but the v1 -> v2 rebuild drops it the same: the probe reads table_xinfo.
		const pg = `${d}/fleet-gen.db`;
		new FleetStore(pg, 2).close();
		const wg = new Database(pg);
		try {
			wg.exec(`DROP TRIGGER IF EXISTS archived_phase_fence;ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0),note TEXT GENERATED ALWAYS AS ('x') VIRTUAL);INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_new;DROP TABLE meta_new;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);
	
		} finally { wg.close(); }
		for (const f of [`${pg}-wal`, `${pg}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(pg, 2)).toThrow("db_extra_column:fleet_meta.note");
		// v2 keeps its table at open: the same extra nullable column stays installable there.
		const p2 = `${d}/fleet2.db`;
		new FleetStore(p2, 2).close();
		const w2 = new Database(p2);
		try {
			w2.exec(`ALTER TABLE fleet_meta ADD COLUMN note TEXT;PRAGMA journal_mode=DELETE;`);
	
		} finally { w2.close(); }
		for (const f of [`${p2}-wal`, `${p2}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p2, 2)).not.toThrow();
		// A GENERATED pinned column passes the name check (xinfo lists it) but StoreCore's startup INSERT
		// names id, schema_version and global_cap explicitly, so it rejects every writable open. The probe
		// refuses it through the table_xinfo hidden flag.
		const p3 = `${d}/fleet3.db`;
		new FleetStore(p3, 2).close();
		const w3 = new Database(p3);
		try {
			w3.exec(`ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER GENERATED ALWAYS AS (2) VIRTUAL,global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta(id,global_cap) SELECT id,global_cap FROM meta_new;DROP TABLE meta_new;PRAGMA journal_mode=DELETE;`);
	
		} finally { w3.close(); }
		for (const f of [`${p3}-wal`, `${p3}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p3, 2)).toThrow("db_generated_column:fleet_meta.schema_version");
		// v1 keeps a generated pinned column: the migration rebuilds fleet_meta with ordinary columns before
		// the startup insert (selecting id and global_cap by name and a literal schema_version), so StoreCore
		// accepts the same database the v2 check above refuses.
		const p3v1 = `${d}/fleet3v1.db`;
		new FleetStore(p3v1, 2).close();
		const w3v1 = new Database(p3v1);
		try {
			w3v1.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER GENERATED ALWAYS AS (1) VIRTUAL,global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta(id,global_cap) SELECT id,global_cap FROM meta_old;DROP TABLE meta_old;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w3v1.close(); }
		for (const f of [`${p3v1}-wal`, `${p3v1}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p3v1, 2)).not.toThrow();
		// A v1 database whose own table references fleet_meta(id) ON DELETE CASCADE: the v1 -> v2 rename
		// retargets the foreign key to fleet_meta_v1 and the DROP deletes its rows. Refuse before registration.
		const p4 = `${d}/fleet4.db`;
		new FleetStore(p4, 2).close();
		const w4 = new Database(p4);
		try {
			w4.exec(`DROP TRIGGER IF EXISTS archived_phase_fence;ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_new;DROP TABLE meta_new;CREATE TABLE customs(id INTEGER PRIMARY KEY, meta_id INTEGER REFERENCES fleet_meta(id) ON DELETE CASCADE);INSERT INTO customs VALUES (1,1);PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);
	
		} finally { w4.close(); }
		for (const f of [`${p4}-wal`, `${p4}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4, 2)).toThrow("db_fk_to_fleet_meta:customs");
		// A view over fleet_meta is retargeted to fleet_meta_v1 by the rename and broken by the DROP
		// (verified against bun:sqlite): refuse it before registration. An unrelated view stays valid.
		const p4v = `${d}/fleet4v.db`;
		new FleetStore(p4v, 2).close();
		const w4v = new Database(p4v);
		try {
			w4v.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;CREATE VIEW report_cap AS SELECT global_cap FROM fleet_meta;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w4v.close(); }
		for (const f of [`${p4v}-wal`, `${p4v}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4v, 2)).toThrow("db_view_on_fleet_meta:report_cap");
		const p4w = `${d}/fleet4w.db`;
		new FleetStore(p4w, 2).close();
		const w4w = new Database(p4w);
		try {
			w4w.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;CREATE VIEW node_ids AS SELECT id FROM nodes;CREATE VIEW report AS SELECT 1 AS old_fleet_meta;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w4w.close(); }
		for (const f of [`${p4w}-wal`, `${p4w}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4w, 2)).not.toThrow(); // an alias ending in fleet_meta never reads the table
		// A trigger on another table whose body reads fleet_meta retargets to fleet_meta_v1 at the rename and
		// the DROP breaks every statement firing it (verified against bun:sqlite): refuse before registration.
		const p4t = `${d}/fleet4t.db`;
		new FleetStore(p4t, 2).close();
		const w4t = new Database(p4t);
		try {
			w4t.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;CREATE TRIGGER node_cap_fence BEFORE INSERT ON nodes WHEN (SELECT global_cap FROM fleet_meta WHERE id=1) > 1000000 BEGIN SELECT RAISE(ABORT, 'cap'); END;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w4t.close(); }
		for (const f of [`${p4t}-wal`, `${p4t}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4t, 2)).toThrow("db_trigger_on_fleet_meta:node_cap_fence");
		// A trigger ON fleet_meta itself survives the rebuild mechanically but is silently DISCARDED with the
		// renamed table's DROP (verified against bun:sqlite: the migration succeeds and the trigger is gone):
		// refuse it before registration, like the body-referencing ones.
		const p4u = `${d}/fleet4u.db`;
		new FleetStore(p4u, 2).close();
		const w4u = new Database(p4u);
		try {
			w4u.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;CREATE TRIGGER meta_guard BEFORE UPDATE ON fleet_meta BEGIN SELECT RAISE(ABORT, 'no'); END;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w4u.close(); }
		for (const f of [`${p4u}-wal`, `${p4u}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4u, 2)).toThrow("db_trigger_on_fleet_meta:meta_guard");
		// An unrelated trigger never retargets and stays valid.
		const p4u2 = `${d}/fleet4u2.db`;
		new FleetStore(p4u2, 2).close();
		const w4u2 = new Database(p4u2);
		try {
			w4u2.exec(`DROP TABLE IF EXISTS fleet_features;ALTER TABLE fleet_meta RENAME TO meta_old;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_old;DROP TABLE meta_old;CREATE TRIGGER node_seen AFTER INSERT ON nodes BEGIN SELECT 1; END;PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);

		} finally { w4u2.close(); }
		for (const f of [`${p4u2}-wal`, `${p4u2}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p4u2, 2)).not.toThrow();
		// An ordinary extra table without an incoming reference stays installable.
		const p5 = `${d}/fleet5.db`;
		new FleetStore(p5, 2).close();
		const w5 = new Database(p5);
		try {
			w5.exec(`DROP TRIGGER IF EXISTS archived_phase_fence;ALTER TABLE fleet_meta RENAME TO meta_new;CREATE TABLE fleet_meta(id INTEGER PRIMARY KEY CHECK(id=1),schema_version INTEGER NOT NULL CHECK(schema_version=1),global_cap INTEGER NOT NULL CHECK(global_cap>0));INSERT INTO fleet_meta SELECT id,1,global_cap FROM meta_new;DROP TABLE meta_new;CREATE TABLE customs(id INTEGER PRIMARY KEY);PRAGMA user_version=1;PRAGMA journal_mode=DELETE;`);
	
		} finally { w5.close(); }
		for (const f of [`${p5}-wal`, `${p5}-shm`]) rmSync(f, { force: true });
		expect(() => assertDbFormatUsable(p5, 2)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test("a database created or replaced between the format probe and bootstrap is refused", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-dbrace-");
	try {
		const p = `${d}/fleet.db`;
		expect(() => assertDbSameSinceProbe(p, undefined)).not.toThrow(); // absent at probe, still absent
		// The sidecar rule runs with the main file absent too: a restore tool leaving a DIRECTORY at -wal
		// after the probe is refused (StoreCore rejects the sidecar before it ever creates the main file).
		mkdirSync(`${p}-wal`);
		expect(() => assertDbSameSinceProbe(p, undefined)).toThrow("db_not_regular_file");
		rmSync(`${p}-wal`, { recursive: true });
		expect(() => assertDbSameSinceProbe(p, undefined)).not.toThrow(); // an unchanged fresh path stays eligible
		// The rollback journal slot is checked the same way: a directory at -journal blocks the WAL-mode
		// switch on bootstrap, before the main file ever exists.
		mkdirSync(`${p}-journal`);
		expect(() => assertDbSameSinceProbe(p, undefined)).toThrow("db_not_regular_file");
		rmSync(`${p}-journal`, { recursive: true });
		expect(() => assertDbSameSinceProbe(p, undefined)).not.toThrow();
		// A first install probes an absent database without recording a cap: another Fleet process creating it
		// in the install window picks its own cap, and the installed daemon would refuse it on every start.
		writeFileSync(p, "x");
		const id1 = dbInstallIdentity(p);
		expect(id1).not.toBeUndefined();
		expect(() => assertDbSameSinceProbe(p, undefined)).toThrow("db_created_during_install:");
		// The database the probe validated reaches bootstrap unchanged.
		expect(() => assertDbSameSinceProbe(p, id1)).not.toThrow();
		// A hard link added before a capture changes nothing in the identity string, but the store refuses a
		// multiply-linked database (UNSAFE_DB_PATH) once the job runs: the capture and the re-check both
		// enforce the same eligibility assertDbFilesUsable checked earlier.
		linkSync(p, `${d}/linked.db`);
		expect(() => dbInstallIdentity(p)).toThrow("db_not_regular_file");
		expect(() => assertDbSameSinceProbe(p, id1)).toThrow("db_not_regular_file");
		rmSync(`${d}/linked.db`);
		// Recapture after the link churn: adding and removing a name moves the inode's ctime, which the
		// identity string covers. A probe taken now would see this state.
		const id1b = dbInstallIdentity(p);
		// A hard-linked WAL passes the main-file identity but the store refuses it on every start: the
		// pre-bootstrap recheck applies the same single-link rule to the sidecars.
		writeFileSync(`${p}-wal`, "w");
		linkSync(`${p}-wal`, `${d}/wal-link`);
		expect(() => assertDbSameSinceProbe(p, id1b)).toThrow("db_not_regular_file");
		rmSync(`${d}/wal-link`);
		expect(() => assertDbSameSinceProbe(p, id1b)).not.toThrow();
		rmSync(`${p}-wal`);
		// A REPLACEMENT swaps in a file whose cap and format were never checked: the identity no longer matches.
		writeFileSync(p, "yy");
		expect(() => assertDbSameSinceProbe(p, id1)).toThrow("db_replaced_during_install:");
		// Removed outright reads the same: whatever appears at bootstrap was never probed.
		rmSync(p);
		expect(() => assertDbSameSinceProbe(p, id1)).toThrow("db_replaced_during_install:");
		// A parent component replaced by a non-directory (ENOTDIR) is not "absent": bootstrap would fail to
		// create the database there, so the capture and the re-check refuse instead of validating a gap.
		const p2 = `${d}/sub/fleet.db`;
		mkdirSync(`${d}/sub`);
		expect(dbInstallIdentity(p2)).toBeUndefined(); // ENOENT: genuinely absent
		rmSync(`${d}/sub`, { recursive: true });
		writeFileSync(`${d}/sub`, "x");
		if (process.platform === "win32") {
			// Windows lstat reports ENOENT through a component that is a file (there is no ENOTDIR errno
			// to key on): the capture reads the path as absent and bootstrap fails on the creation itself.
			expect(dbInstallIdentity(p2)).toBeUndefined();
			expect(() => assertDbSameSinceProbe(p2, undefined)).not.toThrow();
		} else {
			expect(() => dbInstallIdentity(p2)).toThrow("db_not_inspectable:");
			expect(() => assertDbSameSinceProbe(p2, undefined)).toThrow("db_not_inspectable:");
		}
		// A same-size replacement written aside and renamed over the path restores the bytes and the
		// timestamps, but the identity check catches it because the inode differs.
		writeFileSync(p, "yy");
		const id2 = dbInstallIdentity(p);
		const repl = `${d}/repl.db`;
		writeFileSync(repl, "zz");
		utimesSync(repl, statSync(p).atime, statSync(p).mtime);
		renameSync(repl, p);
		expect(() => assertDbSameSinceProbe(p, id2)).toThrow("db_replaced_during_install:");
		expect(readFileSync(p, "utf8")).toBe("zz");
		// Isolate the inode: utimesSync cannot restore ctime, so the rename case above could pass on the
		// ctimeMs component alone. With only ino differing in the injected lstat, the identity still
		// refuses, and an identical snapshot still passes.
		const realStat = lstatSync(p);
		const fakeLstat = (ino: number | bigint) => (() => ({ ...realStat, ino, isFile: () => true, isSymbolicLink: () => false, nlink: 1 }) as unknown as ReturnType<typeof lstatSync>) as typeof lstatSync;
		const idSame = dbInstallIdentity(p, fakeLstat(realStat.ino));
		expect(() => assertDbSameSinceProbe(p, idSame, fakeLstat(realStat.ino))).not.toThrow();
		expect(() => assertDbSameSinceProbe(p, idSame, fakeLstat(BigInt(realStat.ino) + 1n))).toThrow("db_replaced_during_install:");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a depth-capped inode scan is cleared by a shallower re-visit", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-scan-clear-");
	try {
		// Route 1 reaches the holding directory past the depth cap; route 2 reaches it through a top-level
		// symlink at a scannable depth. The second visit scans it fully, so no refusal may remain.
		let deep = d;
		for (let i = 0; i < 9; i++) { deep = `${deep}/a${i}`; mkdirSync(deep); }
		const hold = `${deep}/hold`; mkdirSync(hold);
		writeFileSync(`${hold}/f.txt`, "x");
		symlinkSync(deep, `${d}/z-link`);
		const sorted = ((p: string) => readdirSync(p).sort()) as unknown as typeof readdirSync;
		// A non-matching inode: the scan completes through the symlink, so it is neither a match nor incomplete.
		const scan = { incomplete: false, pending: new Set<string>() };
		expect(sharesInode(d, statSync(d), 0, new Map(), sorted, scan)).toBe(false);
		expect(scan.incomplete).toBe(false);
		expect(scan.pending.size).toBe(0);
		// A matching inode under the deep path is still found through the shallow route.
		expect(sharesInode(d, statSync(`${hold}/f.txt`), 0, new Map(), sorted)).toBe(true);
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a depth-capped result-root link scan is cleared by a shallower re-visit", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-link-clear-");
	try {
		// The deep chain reaches the linked module directory past the depth cap; the top-level symlink
		// reaches it again at a scannable depth, and that visit completes the scan: no tree_scan_incomplete.
		const root = `${d}/root`; mkdirSync(root);
		let deep = root;
		for (let i = 0; i < 9; i++) { deep = `${deep}/a${i}`; mkdirSync(deep); }
		const mods = `${d}/mods`; mkdirSync(mods); writeFileSync(`${mods}/m.ts`, "// m");
		symlinkSync(mods, `${deep}/m-link`);
		// A sorted listing visits the deep chain before the symlink: the cap fires first, and the clearing
		// under test is what the shallower visit then does.
		const sorted = ((p: string) => readdirSync(p).sort()) as unknown as typeof readdirSync;
		// Control: without the shallow route the scan stops at the depth cap and refuses, so a scanner that
		// silently ignored everything past the cap could not pass this fixture.
		expect(() => assertDbOutsideSources(`${d}/clean/x.db`, { protectedPaths: [], protectedTrees: [root] }, [], sorted)).toThrow("tree_scan_incomplete");
		symlinkSync(deep, `${root}/z-link`);
		expect(() => assertDbOutsideSources(`${d}/clean/x.db`, { protectedPaths: [], protectedTrees: [root] }, [], sorted)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("a protected executable restored between the log checks is still caught", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-logrestore-");
	try {
		const logs = `${d}/logs`; mkdirSync(logs);
		const bun = `${d}/bun`; // the protected executable is absent at the first identity read
		writeFileSync(`${logs}/daemon.out.log`, "o");
		writeFileSync(`${logs}/daemon.err.log`, "e");
		// The restore lands between the stat and the append open: the log entry is swapped for a hard link to
		// the restored executable, and only a per-check identity read can match it.
		const restore = (path: string) => { writeFileSync(bun, "b"); rmSync(path); linkSync(bun, path); };
		expect(() => checkLogFiles(logs, [bun], undefined, [], undefined, { beforeAppendOpen: restore })).toThrow("log_path_is_entrypoint:daemon.out.log");
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("lock setup is refused where it would occupy a sibling's executable or entrypoint path", () => {
	const d = mkdtempSync(tmpdir() + "/launchd-lockexec-");
	try {
		const agents = join(d, "Library", "LaunchAgents"); mkdirSync(agents, { recursive: true });
		const plistB = `${agents}/com.example.b.plist`; writeFileSync(plistB, "x");
		const lock = `${d}/Support/launchd-apply.lock`;
		// A stopped sibling whose executable lives at the (currently absent) lock path: creating the lock
		// occupies its slot and strands the sibling.
		writeFileSync(`${agents}/com.example.a.plist`, `<?xml version="1.0"?><plist version="1.0"><dict>
	<key>Label</key><string>com.example.a</string>
	<key>ProgramArguments</key><array><string>${xmlEsc(lock)}</string><string>${xmlEsc(d)}/work/src/cli.ts</string><string>--db</string><string>${xmlEsc(d)}/a.db</string><string>daemon</string><string>run</string></array>
	<key>StandardOutPath</key><string>${xmlEsc(d)}/logs-a/out.log</string>
	<key>StandardErrorPath</key><string>${xmlEsc(d)}/logs-a/err.log</string>
</dict></plist>`);
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).toThrow("lock_overlaps_protected:");
		// An existing lock creates nothing: no creation reservation applies.
		mkdirSync(`${d}/Support`, { recursive: true }); writeFileSync(lock, "");
		expect(() => assertLockClearOfSiblings(lock, plistB, NO_SERVICE)).not.toThrow();
	} finally { rmSync(d, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the log directory's chain must stay trusted for the service lifetime", () => {
	const uid = process.getuid!();
	// The walk sees only uid and mode: components are owned by this user or root and owner-writable only.
	const mk = (chain: Record<string, { uid: number; mode: number }>) => ((p: string) => {
		const hit = chain[p];
		if (hit === undefined) { const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }
		return { uid: hit.uid, mode: hit.mode } as ReturnType<typeof statSync>;
	}) as unknown as typeof statSync;
	const good = { "/r/u/lib/logs": { uid, mode: 0o40700 }, "/r/u/lib": { uid, mode: 0o40755 }, "/r/u": { uid, mode: 0o40755 }, "/r": { uid: 0, mode: 0o40755 }, "/": { uid: 0, mode: 0o40755 } };
	// Mock paths have no real ACL listing: a no-ACL listing stands in so the uid/mode assertions stay hermetic.
	const noAcl = ((cmd: string) => cmd === "/usr/bin/id" ? { status: 0, stdout: "u\n" } : { status: 0, stdout: "drwxr-xr-x 1 u g 0 Jan 1 00:00 x" }) as unknown as typeof spawnSync;
	// Missing components are the installer's own private mkdirs: they are skipped.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs/fleet", mk(good), undefined, undefined, noAcl)).not.toThrow();
	// A group- or world-writable component lets another local principal replace entries after apply.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs/fleet", mk({ ...good, "/r/u/lib/logs": { uid, mode: 0o40775 } }), undefined, undefined, noAcl)).toThrow("log_dir_untrusted:/r/u/lib/logs");
	// A component owned by another account is writable by that account even at mode 755.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs/fleet", mk({ ...good, "/r/u/lib": { uid: uid + 1, mode: 0o40755 } }), undefined, undefined, noAcl)).toThrow("log_dir_untrusted:/r/u/lib");
	// A root-owned group-writable component (an admin-group directory) fails the same way.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs/fleet", mk({ ...good, "/r": { uid: 0, mode: 0o40775 } }), undefined, undefined, noAcl)).toThrow("log_dir_untrusted:/r");
});

test.skipIf(process.platform === "win32")("the log path's full resolution chain is checked, through every symlink hop", () => {
	const uid = process.getuid!();
	const mk = (chain: Record<string, { uid: number; mode: number }>) => ((p: string) => {
		const hit = chain[p];
		if (hit === undefined) { const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }
		return { uid: hit.uid, mode: hit.mode } as ReturnType<typeof statSync>;
	}) as unknown as typeof statSync;
	// /r/u/priv/logs is a symlink to /r/x/shared/logs; the lexical parents of the spelling are all private.
	const links: Record<string, string> = { "/r/u/priv/logs": "/r/x/shared/logs" };
	const lst = ((p: string) => {
		if (links[p] !== undefined) return { isSymbolicLink: () => true };
		const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e;
	}) as unknown as typeof lstatSync;
	const rdl = ((p: string) => links[p]!) as unknown as typeof readlinkSync;
	// stat follows the link: the spelling itself stats as the destination.
	const base = { "/r/u/priv": { uid, mode: 0o40700 }, "/r/u": { uid, mode: 0o40755 }, "/r": { uid: 0, mode: 0o40755 }, "/": { uid: 0, mode: 0o40755 }, "/r/u/priv/logs": { uid, mode: 0o40700 }, "/r/x/shared/logs": { uid, mode: 0o40700 }, "/r/x/shared": { uid, mode: 0o40755 } };
	const noAcl = ((cmd: string) => cmd === "/usr/bin/id" ? { status: 0, stdout: "u\n" } : { status: 0, stdout: "drwxr-xr-x 1 u g 0 Jan 1 00:00 x" }) as unknown as typeof spawnSync;
	// The destination's parent is world-writable: the lexical walk never saw it, but launchd resolves through it.
	expect(() => assertLogDirTrustedPath("/r/u/priv/logs", mk({ ...base, "/r/x": { uid, mode: 0o40777 } }), lst, rdl, noAcl)).toThrow("log_dir_untrusted:/r/x");
	// A link whose entire chain is trusted stays allowed.
	expect(() => assertLogDirTrustedPath("/r/u/priv/logs", mk({ ...base, "/r/x": { uid: 0, mode: 0o40755 } }), lst, rdl, noAcl)).not.toThrow();
	// A two-hop chain whose ORIGINAL spelling and FINAL destination ancestors are all trusted still fails
	// when the INTERMEDIATE link sits in an untrusted directory: launchd resolves through it on every start.
	const twoHop: Record<string, string> = { "/r/u/priv/logs": "/r/mid/logs", "/r/mid/logs": "/r/x/shared/logs" };
	const lst3 = ((p: string) => {
		if (twoHop[p] !== undefined) return { isSymbolicLink: () => true };
		const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e;
	}) as unknown as typeof lstatSync;
	const rdl3 = ((p: string) => twoHop[p]!) as unknown as typeof readlinkSync;
	expect(() => assertLogDirTrustedPath("/r/u/priv/logs", mk({ ...base, "/r/mid": { uid: uid + 1, mode: 0o40755 }, "/r/x": { uid: 0, mode: 0o40755 } }), lst3, rdl3, noAcl)).toThrow("log_dir_untrusted:/r/mid");
	// The same two-hop chain with every ancestor trusted stays allowed.
	expect(() => assertLogDirTrustedPath("/r/u/priv/logs", mk({ ...base, "/r/mid": { uid, mode: 0o40755 }, "/r/x": { uid: 0, mode: 0o40755 } }), lst3, rdl3, noAcl)).not.toThrow();
	// A symlink on a log FILENAME whose destination sits under another account's directory is caught too.
	const fileLinks: Record<string, string> = { "/r/u/lib/logs/fleet/daemon.err.log": "/r/y/evil/err.log" };
	const lst2 = ((p: string) => {
		if (fileLinks[p] !== undefined) return { isSymbolicLink: () => true };
		const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e;
	}) as unknown as typeof lstatSync;
	const rdl2 = ((p: string) => fileLinks[p]!) as unknown as typeof readlinkSync;
	const good = { "/r/u/lib/logs/fleet": { uid, mode: 0o40700 }, "/r/u/lib/logs": { uid, mode: 0o40700 }, "/r/u/lib": { uid, mode: 0o40755 }, "/r/u": { uid, mode: 0o40755 }, "/r": { uid: 0, mode: 0o40755 }, "/": { uid: 0, mode: 0o40755 } };
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs/fleet", mk({ ...good, "/r/y/evil": { uid: uid + 1, mode: 0o40755 }, "/r/y": { uid, mode: 0o40755 } }), lst2, rdl2, noAcl)).toThrow("log_dir_untrusted:/r/y/evil");
});

test.skipIf(process.platform === "win32")("a macOS log directory whose ACL lets another account replace entries is refused", () => {
	const uid = process.getuid!();
	const mk = (chain: Record<string, { uid: number; mode: number }>) => ((p: string) => {
		const hit = chain[p];
		if (hit === undefined) { const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }
		return { uid: hit.uid, mode: hit.mode } as ReturnType<typeof statSync>;
	}) as unknown as typeof statSync;
	const good = { "/r/u/lib/logs": { uid, mode: 0o40755 }, "/r/u/lib": { uid, mode: 0o40755 }, "/r/u": { uid, mode: 0o40755 }, "/r": { uid: 0, mode: 0o40755 }, "/": { uid: 0, mode: 0o40755 } };
	const lst = ((p: string) => { const e = new Error("missing") as NodeJS.ErrnoException; e.code = "ENOENT"; throw e; }) as unknown as typeof lstatSync;
	const aclSpawn = (aces: Record<string, string>) => ((cmd: string, args: string[]) => {
		if (cmd === "/usr/bin/id") return { status: 0, stdout: "jerome\n" };
		return { status: 0, stdout: `drwxr-xr-x 2 jerome staff 0 Jan 1 00:00 ${args[1]}${aces[args[1]!] ?? ""}` };
	}) as unknown as typeof spawnSync;
	// No ACLs anywhere: accepted as before.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({}), "darwin")).not.toThrow();
	// An ACE granting entry-replacing rights to another account is refused.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: user:mallory allow add_file,delete_child" }), "darwin")).toThrow("log_dir_untrusted_acl:/r/u/lib/logs");
	// A group ACE granting the same rights is refused.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: group:staff allow add_subdirectory" }), "darwin")).toThrow("log_dir_untrusted_acl:/r/u/lib/logs");
	// Read-only rights for another account, and entry rights for the invoking user or root, stay accepted.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: user:mallory allow list,search\n 1: user:jerome allow add_file,delete_child\n 2: user:root inherited allow delete" }), "darwin")).not.toThrow();
	// ACL management rights are control of the entries too: writesecurity rewrites the ACL, chown retakes ownership.
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: user:mallory allow writesecurity" }), "darwin")).toThrow("log_dir_untrusted_acl:/r/u/lib/logs");
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: user:mallory allow chown" }), "darwin")).toThrow("log_dir_untrusted_acl:/r/u/lib/logs");
	// An ACE that cannot be parsed, or a failed inspection, is never an "all clear".
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, aclSpawn({ "/r/u/lib/logs": "\n 0: ???" }), "darwin")).toThrow("acl_inspection_failed");
	expect(() => assertLogDirTrustedPath("/r/u/lib/logs", mk(good), lst, undefined, ((cmd: string) => cmd === "/usr/bin/id" ? { status: 0, stdout: "jerome\n" } : { status: 1, stdout: "" }) as unknown as typeof spawnSync, "darwin")).toThrow("acl_inspection_failed");
});
