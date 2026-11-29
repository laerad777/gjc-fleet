// launchd service for `fleet daemon run` (macOS). Code only: nothing here is applied unless an operator
// runs `install --apply` on the target host. Default is a dry run that prints the plan and writes nothing.
//   bun scripts/launchd-daemon.ts render  --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR]
//   bun scripts/launchd-daemon.ts install --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR] [--apply]
//   bun scripts/launchd-daemon.ts uninstall [--label L] [--apply]
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path/posix"; // macOS paths: POSIX rules on every host

export interface LaunchdOptions { label: string; bun: string; repo: string; db: string; logDir: string }
export const DEFAULT_LABEL = "com.gjc.fleet.daemon";

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function validateLaunchdOptions(o: LaunchdOptions): LaunchdOptions {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(o.label)) throw new Error("invalid_label");
	for (const [name, value] of Object.entries({ bun: o.bun, repo: o.repo, db: o.db, logDir: o.logDir }))
		if (!value || !isAbsolute(value) || /[\0\r\n]/.test(value)) throw new Error(`${name}_must_be_absolute_path`);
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
	<true/>
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>StandardOutPath</key>
	<string>${xml(join(o.logDir, "daemon.out.log"))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(join(o.logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

export const plistPath = (label: string, home = homedir()) => join(home, "Library/LaunchAgents", `${label}.plist`);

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

async function launchctl(...args: string[]) {
	const proc = Bun.spawn(["launchctl", ...args], { stdout: "inherit", stderr: "inherit" });
	return proc.exited;
}

export async function main(argv: string[]) {
	const [command, ...rest] = argv;
	const { flags, apply } = parse(rest);
	const label = flags.get("--label") ?? DEFAULT_LABEL;
	const options = () => validateLaunchdOptions({
		label, bun: flags.get("--bun") ?? "", repo: flags.get("--repo") ?? "", db: flags.get("--db") ?? "",
		logDir: flags.get("--log-dir") ?? join(homedir(), "Library/Logs/gjc-fleet"),
	});
	const target = plistPath(label);
	if (command === "render") { process.stdout.write(renderPlist(options())); return 0; }
	if (command === "install") {
		const o = options();
		const plist = renderPlist(o);
		console.log(`${apply ? "install" : "dry run"}: write ${target}, then launchctl bootstrap gui/$UID`);
		if (!apply) { console.log("nothing written; pass --apply on the target host to install"); return 0; }
		if (process.platform !== "darwin") throw new Error("install_requires_macos");
		if (!existsSync(o.bun) || !existsSync(join(o.repo, "src/cli.ts"))) throw new Error("bun_or_repo_not_found");
		mkdirSync(o.logDir, { recursive: true });
		writeFileSync(target, plist, { mode: 0o644 });
		return launchctl("bootstrap", `gui/${process.getuid!()}`, target);
	}
	if (command === "uninstall") {
		console.log(`${apply ? "uninstall" : "dry run"}: launchctl bootout gui/$UID/${label}, remove ${target}`);
		if (!apply) { console.log("nothing changed; pass --apply on the target host to uninstall"); return 0; }
		if (process.platform !== "darwin") throw new Error("uninstall_requires_macos");
		await launchctl("bootout", `gui/${process.getuid!()}/${label}`);
		rmSync(target, { force: true });
		return 0;
	}
	throw new Error("usage: launchd-daemon.ts render|install|uninstall ...");
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
