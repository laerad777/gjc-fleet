import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path/posix";
import { DEFAULT_LABEL, installService, plistPath, renderPlist, uninstallService } from "../scripts/launchd-daemon";

const options = { label: DEFAULT_LABEL, bun: "/opt/homebrew/bin/bun", repo: "/srv/fleet", db: "/srv/fleet/.local/fleet.sqlite", logDir: "/srv/fleet/logs" };

test("the plist runs `daemon run` for the given database and restarts it", () => {
	const plist = renderPlist(options);
	expect(plist).toContain("<string>com.gjc.fleet.daemon</string>");
	for (const arg of ["/opt/homebrew/bin/bun", "/srv/fleet/src/cli.ts", "--db", "/srv/fleet/.local/fleet.sqlite", "daemon", "run"]) expect(plist).toContain(`<string>${arg}</string>`);
	expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
	expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/); // restart after a crash, not a clean stop (docs/daemon.md)
	expect(plist).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>90<\/integer>/); // above the daemon's default 60 s drain (docs/daemon.md)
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
		for (const command of [["install", "--bun", "/b", "--repo", "/r", "--db", "/d", "--log-dir", "/l"], ["uninstall"]]) { // explicit POSIX --log-dir: the default comes from homedir(), which is not a POSIX path on Windows
			const proc = Bun.spawn(["bun", "scripts/launchd-daemon.ts", ...command], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdout: "pipe", stderr: "pipe" });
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

test("uninstall keeps the plist and fails when the service state is unclear", async () => {
	await expect(uninstallService("../Preferences/com.example.other", 501, async () => 0, () => {}, "/srv/h")).rejects.toThrow("invalid_label");
	for (const printed of [1, 36, 133]) {
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a[0]!); return a[0] === "print" ? printed : 0; };
		const removed: string[] = [];
		expect(await uninstallService("x", 501, run, (p) => { removed.push(p); }, "/srv/h")).toBe(printed);
		expect(removed).toEqual([]);
		expect(calls).toEqual(["print"]); // no bootout against a service whose state we could not read
	}
});

test("install refuses a symlink or non-regular target and writes nothing over it", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-symlink-");
	try {
		const subdir = join(dir, "LaunchAgents");
		const target = join(subdir, "x.plist");
		expect(await installService(target, "real", async () => 0, 501)).toBe(0);
		const link = join(subdir, "link.plist");
		let linked = false;
		try { symlinkSync(target, link); linked = true; } catch { /* Windows without symlink privilege */ }
		if (linked) {
			await expect(installService(link, "new", async () => 0, 501)).rejects.toThrow("target_is_symlink");
			expect(lstatSync(link).isSymbolicLink()).toBe(true);
			expect(readFileSync(link, "utf8")).toBe("real");
		}
		const subdirTarget = join(subdir, "dir.plist");
		expect(await installService(subdirTarget, "x", async () => 0, 501)).toBe(0); rmSync(subdirTarget);
		mkdirSync(subdirTarget);
		await expect(installService(subdirTarget, "new", async () => 0, 501)).rejects.toThrow("target_not_regular_file");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed bootstrap leaves a plist that changed during install alone, and no temp files", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-race-");
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		expect(await installService(target, "old", async () => 0, 501)).toBe(0);
		const foreign = async () => { writeFileSync(target, "other"); return 7; };
		expect(await installService(target, "new", foreign, 501)).toBe(7);
		expect(readFileSync(target, "utf8")).toBe("other"); // another install's plist is not restored over
		const removedMidInstall = async () => { rmSync(target); return 7; };
		expect(await installService(target, "new", removedMidInstall, 501)).toBe(7);
		expect(existsSync(target)).toBe(false);
		expect(readdirSync(join(dir, "LaunchAgents")).filter((f) => f.includes(".tmp-"))).toEqual([]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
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

// File mode bits are not enforced on Windows; the repo gates permission tests the same way.
test.skipIf(process.platform === "win32")("install keeps an existing plist's mode on success and on rollback, under a restrictive umask", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-mode-");
	const oldUmask = process.umask(0o077);
	try {
		const target = join(dir, "LaunchAgents", "x.plist");
		expect(await installService(target, "old", async () => 0, 501)).toBe(0);
		chmodSync(target, 0o640); // umask 077 narrows a plain 0640 create to 0600, so only the explicit chmod keeps 0640
		expect(await installService(target, "new", async () => 0, 501)).toBe(0); // success: mode preserved, not widened
		expect(readFileSync(target, "utf8")).toBe("new");
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(await installService(target, "newer", async () => 7, 501)).toBe(7); // rollback: bytes and mode restored
		expect(readFileSync(target, "utf8")).toBe("new");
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
		const plistFor = (l: string) => `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>${l}</string>\n</dict></plist>\n`;
		const remove = (p: string) => rmSync(p, { force: true });
		const recording = (code: number) => { const calls: string[] = []; return { calls, fn: async (...a: string[]) => { calls.push(a[0]!); return code; } }; };
		const absent = recording(113);
		writeFileSync(target, plistFor("y"));
		expect(await uninstallService("x", 501, absent.fn, remove, home)).toBe(1); // mismatched Label: kept
		expect(absent.calls).toEqual([]); // refused before any service change
		expect(existsSync(target)).toBe(true);
		const spoof = recording(0); // service even looks loaded: still no print, no bootout
		writeFileSync(target, `<!-- <key>Label</key><string>x</string> -->\n` + plistFor("y"));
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

test.skipIf(process.platform === "win32")("uninstall leaves the service untouched when the plist is unreadable", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-unreadable-");
	const dir = join(home, "Library/LaunchAgents");
	mkdirSync(dir, { recursive: true });
	const target = join(dir, "x.plist");
	try {
		writeFileSync(target, `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`);
		chmodSync(target, 0o000); // exists, but cannot be read
		const calls: string[] = [];
		const run = async (...a: string[]) => { calls.push(a[0]!); return 0; }; // service looks loaded: a bootout here would sever it
		expect(await uninstallService("x", 501, run, (p) => rmSync(p, { force: true }), home)).toBe(1);
		expect(calls).toEqual([]); // refused before any print or bootout
		expect(existsSync(target)).toBe(true); // file kept
	} finally { chmodSync(target, 0o600); rmSync(home, { recursive: true, force: true }); }
});

test("install and uninstall reject a Label hidden inside a processing instruction or DOCTYPE", async () => {
	const home = mkdtempSync(tmpdir() + "/launchd-pi-");
	try {
		const dir = join(home, "Library/LaunchAgents");
		mkdirSync(dir, { recursive: true });
		const target = join(dir, "x.plist");
		const plistFor = (l: string) => `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>${l}</string>\n</dict></plist>\n`;
		// Valid XML: the PI body and the DOCTYPE internal subset are not markup, so their tags never
		// enter the token stream. The real top-level Label is y; the smuggled one says x.
		const spoofs = [
			`<?x <dict><key>Label</key><string>x</string></dict>?>\n` + plistFor("y"),
			`<!DOCTYPE plist [ <!ENTITY spoof "<dict><key>Label</key><string>x</string></dict>"> ]>\n` + plistFor("y"),
			`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\t<key>Label</key>\n\t<string>y</string>\n</dict></plist>\n`,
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
		// A genuinely top-level Label under the same PI/DOCTYPE envelope still parses as that Label.
		writeFileSync(target, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` + plistFor("x").replace(`<?xml version="1.0"?>`, ""));
		expect(await uninstallService("x", 501, async () => 113, (p) => rmSync(p, { force: true }), home)).toBe(0);
		expect(existsSync(target)).toBe(false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});
// File mode bits are not enforced on Windows; the repo gates permission tests the same way.
test.skipIf(process.platform === "win32")("install fails instead of replacing when the existing plist cannot be inspected", async () => {
	const dir = mkdtempSync(tmpdir() + "/launchd-lstat-");
	try {
		const subdir = join(dir, "LaunchAgents");
		const target = join(subdir, "x.plist");
		expect(await installService(target, "old", async () => 0, 501)).toBe(0);
		chmodSync(subdir, 0o000); // lstat of the child now fails EACCES: not confirmed absence
		let calls = 0;
		await expect(installService(target, "new", async () => { calls++; return 0; }, 501)).rejects.toMatchObject({ code: "EACCES" });
		expect(calls).toBe(0); // nothing bootstrapped
		chmodSync(subdir, 0o700);
		expect(readFileSync(target, "utf8")).toBe("old"); // existing config untouched
	} finally { chmodSync(join(dir, "LaunchAgents"), 0o700); rmSync(dir, { recursive: true, force: true }); }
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
		const own = spoofed.replace("<string>y</string>", "<string>x</string>");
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
			`<plist><dict><key>Label</key><string>x</string><array></dict></plist>\n`, // unclosed array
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
		const good = `<?xml version="1.0"?><plist version="1.0"><dict>\t<key>Label</key>\n\t<string>x</string>\n</dict></plist>\n`;
		// Real plist parsers reject these typed values, so the documents cannot confirm ownership.
		const malformed = [
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer></integer></dict></plist>\n`, // empty integer
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>1.5</integer></dict></plist>\n`, // non-integer
			`<plist><dict><key>Label</key><string>x</string><key>A</key><date>yesterday</date></dict></plist>\n`, // non-date
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>18446744073709551616</integer></dict></plist>\n`, // decimal overflow
			`<plist><dict><key>Label</key><string>x</string><key>A</key><integer>0x10000000000000000</integer></dict></plist>\n`, // hex overflow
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
		// Valid typed values still parse, <integer>0</integer> included.
		writeFileSync(target, `<plist><dict><key>Label</key><string>x</string><key>A</key><integer>0</integer><key>H</key><integer>0x12</integer><key>M</key><integer>9223372036854775807</integer><key>N</key><integer>0xFFFFFFFFFFFFFFFF</integer><key>B</key><real>-1.5e3</real><key>C</key><date>2026-01-01T00:00:00Z</date></dict></plist>\n`);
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
