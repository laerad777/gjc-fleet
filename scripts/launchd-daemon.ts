// launchd service for `fleet daemon run` (macOS). Code only: nothing here is applied unless an operator
// runs `install --apply` on the target host. Default is a dry run that prints the plan and writes nothing.
//   bun scripts/launchd-daemon.ts render  --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR]
//   bun scripts/launchd-daemon.ts install --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR] [--apply]
//   bun scripts/launchd-daemon.ts uninstall [--label L] [--apply]
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path/posix"; // macOS paths: POSIX rules on every host

export interface LaunchdOptions { label: string; bun: string; repo: string; db: string; logDir: string }
export const DEFAULT_LABEL = "com.gjc.fleet.daemon";

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function validateLaunchdOptions(o: LaunchdOptions): LaunchdOptions {
	if (!LABEL.test(o.label)) throw new Error("invalid_label");
	// The plist is read by launchd on macOS, so only POSIX-absolute paths are usable; a Windows path would install but never run.
	// Also reject characters XML 1.0 forbids outright (control chars other than tab, and U+FFFE/U+FFFF), which xml() escaping cannot represent.
	for (const [name, value] of Object.entries({ bun: o.bun, repo: o.repo, db: o.db, logDir: o.logDir }))
		if (!value || !isAbsolute(value) || /[\0-\x08\x0B\x0C\x0E-\x1F\r\n\uFFFE\uFFFF]/.test(value)) throw new Error(`${name}_must_be_absolute_path`);
	return o;
}

/** Keeps the daemon alive and starts it at login/boot. A second daemon is refused by the daemon's own owner lease. */
export function renderPlist(input: LaunchdOptions): string {
	const o = validateLaunchdOptions(input);
	const args = [o.bun, join(o.repo, "src/cli.ts"), "--db", o.db, "daemon", "run"];
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(o.label)}</string>
	<key>ProgramArguments</key>
	<array>
${args.map((a) => `		<string>${xml(a)}</string>`).join("\n")}
	</array>
	<key>WorkingDirectory</key>
	<string>${xml(o.repo)}</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>ExitTimeOut</key>
	<integer>90</integer>
	<key>StandardOutPath</key>
	<string>${xml(join(o.logDir, "daemon.out.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(join(o.logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The label becomes a file name, so it is checked before any path is built (no `..`, no separators). */
export const plistPath = (label: string, home = homedir()) => {
	if (!LABEL.test(label)) throw new Error("invalid_label");
	return join(home, "Library/LaunchAgents", `${label}.plist`);
};

/**
 * Writes via a completed temp file in the same directory, then atomically replaces the target. When `mode`
 * is given (a replaced file's mode) it is applied exactly: the create mode alone is narrowed by umask.
 */
function writeFileAtomic(target: string, content: string | Buffer, mode?: number): void {
	const temp = join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
	try {
		writeFileSync(temp, content, { mode: mode ?? 0o644, flag: "wx" });
		if (mode !== undefined) chmodSync(temp, mode);
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/**
 * The file name is a convention; the top-level Label says which service a plist belongs to. This is a
 * structural read, not a regex over the whole file: only a Label key that is a direct child of the root
 * <dict> counts, so a nested Label (e.g. inside EnvironmentVariables) or one hidden in a comment or CDATA
 * section cannot pass for it. Label characters need no XML unescaping.
 */
const topLevelLabel = (plist: string | Buffer): string | undefined => {
	const text = plist.toString().replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
	// XML allows whitespace (and, for invalid-but-well-formed-XML input, attributes) inside a tag:
	// <dict>, <dict >, <dict\t>, </dict > all parse as the same tag, and the tokenizer must agree.
	const tokens = text.match(/<\/?dict(?:\s[^>]*)?\/?>|<key(?:\s[^>]*)?>[^<]*<\/key\s*>|<string(?:\s[^>]*)?>[^<]*<\/string\s*>/g) ?? [];
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (/^<dict(?:\s[^>]*)?>$/.test(t) && !/\/>$/.test(t)) depth++; // self-closing <dict/> holds no keys
		else if (/^<\/dict\s*>$/.test(t)) depth--;
		else if (depth === 1 && /^<key(?:\s[^>]*)?>\s*Label\s*<\/key\s*>$/.test(t))
			return tokens[i + 1]?.match(/^<string(?:\s[^>]*)?>([^<]*)<\/string\s*>$/)?.[1];
	}
	return undefined;
};

/**
 * Writes the plist, then bootstraps it. If bootstrap fails, the plist is put back as it was: the previous
 * content when one existed, otherwise removed, so a reported failure leaves nothing for launchd to start at login.
 */
export async function installService(target: string, plist: string, run: Launchctl, uid: number): Promise<number> {
	mkdirSync(dirname(target), { recursive: true });
	let stat: ReturnType<typeof lstatSync> | undefined;
	try {
		stat = lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // only confirmed absence counts as absent
		stat = undefined;
	}
	if (stat?.isSymbolicLink()) throw new Error("target_is_symlink");
	if (stat && !stat.isFile()) throw new Error("target_not_regular_file");
	const previous = stat ? readFileSync(target) : undefined;
	if (previous !== undefined && topLevelLabel(previous) !== topLevelLabel(plist)) throw new Error("target_label_mismatch"); // another job's plist: leave it alone, like uninstall
	const mode = stat ? stat.mode & 0o777 : undefined; // keep an existing file's mode instead of widening it to 0644
	writeFileAtomic(target, plist, mode);
	const restore = () => {
		const current = existsSync(target) ? readFileSync(target) : undefined;
		if (!current?.equals(Buffer.from(plist))) return; // another install changed or removed it: leave it alone
		if (previous) writeFileAtomic(target, previous, mode); // restore the earlier permissions too, not just the bytes
		else rmSync(target, { force: true });
	};
	let code: number;
	try {
		code = await run("bootstrap", `gui/${uid}`, target);
	} catch (error) {
		restore();
		throw error;
	}
	if (code !== 0) restore();
	return code;
}

export type Launchctl = (...args: string[]) => Promise<number>;
/** `launchctl print` exits 113 when the service is not in the domain: confirmed absence, not a query error. */
export const LAUNCHCTL_SERVICE_NOT_FOUND = 113;
/**
 * Stops the service, then removes its plist. The plist is removed only when the service is confirmed stopped
 * or confirmed absent: a failed `bootout` keeps it, and a `print` failure that is not confirmed absence keeps
 * it too and returns the failure code, so an unclear state is never reported as removed.
 */
export async function uninstallService(label: string, uid: number, run: Launchctl, remove: (path: string) => void, home = homedir()): Promise<number> {
	if (!LABEL.test(label)) throw new Error("invalid_label"); // refuse traversal or separators before any path is built, same as install
	const target = plistPath(label, home);
	// Verify the plist belongs to this label before changing the service or the file (label chars need no XML
	// unescaping). Only ENOENT counts as absent: an unreadable plist means an unclear state, so refuse before
	// any print or bootout rather than severing a service whose plist we cannot inspect.
	let current: string | undefined;
	try {
		current = readFileSync(target, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") current = undefined;
		else return 1; // plist present but unreadable: keep the service and the file, report the refusal
	}
	if (current !== undefined && topLevelLabel(current) !== label) return 1; // mismatched Label: keep the plist, report the refusal
	const domain = `gui/${uid}/${label}`;
	const printed = await run("print", domain);
	if (printed === 0) {
		const code = await run("bootout", domain);
		if (code !== 0) return code;
	} else if (printed !== LAUNCHCTL_SERVICE_NOT_FOUND) {
		return printed; // state unclear: keep the plist, report the failure
	}
	remove(target);
	return 0;
}

function parse(args: string[]) {
	const flags = new Map<string, string>();
	let apply = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--apply") apply = true;
		else if (["--bun", "--repo", "--db", "--label", "--log-dir"].includes(a) && args[i + 1] && !flags.has(a)) flags.set(a, args[++i]!);
		else throw new Error(`unknown_or_repeated_option:${a}`);
	}
	return { flags, apply };
}

async function launchctl(...args: string[]): Promise<number> {
	// `print` dumps service state, including `launchctl setenv` values: keep it out of the terminal and logs
	const proc = Bun.spawn(["launchctl", ...args], { stdout: args[0] === "print" ? "ignore" : "inherit", stderr: "inherit" });
	return proc.exited;
}

export async function main(argv: string[]) {
	const [command, ...rest] = argv;
	const { flags, apply } = parse(rest);
	const label = flags.get("--label") ?? DEFAULT_LABEL;
	const target = plistPath(label); // validates the label for every command, before any path use
	const options = () => validateLaunchdOptions({
		label, bun: flags.get("--bun") ?? "", repo: flags.get("--repo") ?? "", db: flags.get("--db") ?? "",
		logDir: flags.get("--log-dir") ?? join(homedir(), "Library/Logs/gjc-fleet"),
	});
	if (command === "render") { process.stdout.write(renderPlist(options())); return 0; }
	if (command === "install") {
		const o = options();
		const plist = renderPlist(o);
		console.log(`${apply ? "install" : "dry run"}: write ${target}, then launchctl bootstrap gui/$UID`);
		if (!apply) { console.log("nothing written; pass --apply on the target host to install"); return 0; }
		if (process.platform !== "darwin") throw new Error("install_requires_macos");
		if (!existsSync(o.bun) || !existsSync(join(o.repo, "src/cli.ts"))) throw new Error("bun_or_repo_not_found");
		mkdirSync(o.logDir, { recursive: true });
		return installService(target, plist, launchctl, process.getuid!());
	}
	if (command === "uninstall") {
		console.log(`${apply ? "uninstall" : "dry run"}: launchctl bootout gui/$UID/${label}, remove ${target}`);
		if (!apply) { console.log("nothing changed; pass --apply on the target host to uninstall"); return 0; }
		if (process.platform !== "darwin") throw new Error("uninstall_requires_macos");
		return uninstallService(label, process.getuid!(), launchctl, (path) => rmSync(path, { force: true }));
	}
	throw new Error("usage: launchd-daemon.ts render|install|uninstall ...");
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
