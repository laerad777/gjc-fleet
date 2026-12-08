// launchd service for `fleet daemon run` (macOS). Code only: nothing here is applied unless an operator
// runs `install --apply` on the target host. Default is a dry run that prints the plan and writes nothing.
//   bun scripts/launchd-daemon.ts render  --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR] [--cap N]
//   bun scripts/launchd-daemon.ts install --bun BUN --repo DIR --db FILE [--label L] [--log-dir DIR] [--cap N] [--apply]
//   bun scripts/launchd-daemon.ts uninstall [--label L] [--apply]
import { accessSync, chmodSync, closeSync, constants, copyFileSync, mkdtempSync, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, statSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve as lexicalResolve } from "node:path/posix"; // macOS paths: POSIX rules on every host
import { Database } from "bun:sqlite";
import { ARCHIVE_VERSION, FEATURES_VERSION, KNOWN_FEATURES, LEGACY_VERSION, RESULT_STORE_FEATURE } from "../src/store/shared";
import { NODE_HEALTH_TABLE } from "../src/node-health";

export interface LaunchdOptions { label: string; bun: string; repo: string; db: string; logDir: string; cap?: number }
export const DEFAULT_LABEL = "com.gjc.fleet.daemon";
/** The label the merge-base guide (docs/daemon.md) uses for the same daemon: a second registration would retry against the first one's owner lease. */
export const LEGACY_LABEL = "dev.gjc.fleet-daemon";

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function validateLaunchdOptions(o: LaunchdOptions): LaunchdOptions {
	if (!LABEL.test(o.label)) throw new Error("invalid_label");
	// The plist is read by launchd on macOS, so only POSIX-absolute paths are usable; a Windows path would install but never run.
	// Also reject characters XML 1.0 forbids outright (control chars other than tab, and U+FFFE/U+FFFF), which xml() escaping cannot represent.
	for (const [name, value] of Object.entries({ bun: o.bun, repo: o.repo, db: o.db, logDir: o.logDir }))
		if (!value || !isAbsolute(value) || /[\0-\x08\x0B\x0C\x0E-\x1F\r\n\uFFFE\uFFFF]/.test(value) || !XML_CHAR.test(value)) throw new Error(`${name}_must_be_absolute_path`);
	// --db is resolved lexically by the CLI (path.resolve drops ".." without following symlinks), while
	// repo and log paths reach launchd raw and resolve through symlinks. A ".." segment would therefore
	// name two different files, so it is refused for the database instead of guessed at.
	if (o.db.split("/").includes("..")) throw new Error("db_must_not_contain_dotdot");
	// A trailing slash or a final "." segment names a directory spelling; the CLI's path.resolve drops it and
	// opens a different path than the plist shows.
	if (o.db.endsWith("/") || o.db.endsWith("/.")) throw new Error("db_must_not_name_a_directory");
	const cap = o.cap ?? 2; // FleetStore's default (src/store/core.ts); fleet_meta.global_cap must match it at every open
	if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("cap_must_be_a_positive_integer");
	return { ...o, cap };
}

/** Keeps the daemon alive and starts it at login (a user LaunchAgent is not loaded before a GUI login). A second daemon is refused by the daemon's own owner lease. */
/** Per-label default log directory: one agent per database means two labels must not share daemon.out.log/daemon.err.log. */
/** Case-insensitive volumes fold app.A and app.a into one directory, so the directory name is all lowercase and injective: "_" becomes "__" and an uppercase letter becomes "_" plus its lowercase form. */
export const logDirName = (label: string): string => {
	const name = label.replace(/[A-Z_]/g, (c) => (c === "_" ? "__" : `_${c.toLowerCase()}`));
	// Escaping can double a 128-character label; a name over 200 bytes becomes a 150-byte prefix, "~" (never produced by the escaping) and a SHA-256 of the label, so it stays under the 255-byte name limit and distinct.
	return name.length <= 200 ? name : `${name.slice(0, 150)}~${createHash("sha256").update(label).digest("hex").slice(0, 32)}`;
};
export const defaultLogDir = (label: string, home = homedir()): string => join(home, "Library/Logs/gjc-fleet", logDirName(label));
export function isRegularFile(p: string): boolean {
	try { return statSync(p).isFile(); } catch { return false; }
}

/** A regular file (symlinks followed) the GUI user can read: Bun must read src/cli.ts to run it. */
export function isReadableRegularFile(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.R_OK);
		return true;
	} catch { return false; }
}

export const sharesInode = (dir: string, st: { dev: number | bigint; ino: number | bigint }, depth = 0, visited: Map<string, number> = new Map(), readdir: typeof readdirSync = readdirSync, scan?: { incomplete: boolean; pending: Set<string> }, jail?: string): boolean => {
	// Cycle detection: a symlinked directory can point back into the tree. Track the depth at which each
	// directory was fully traversed; a directory reached again at a shallower depth is re-traversed so a
	// depth-limited first pass does not hide files beneath it.
	let dirKey: string;
	try { const r = realpathSync(dir); dirKey = r; } catch { dirKey = dir; }
	const prev = visited.get(dirKey);
	if (prev !== undefined && prev <= depth) return false; // already traversed at this depth or shallower
	if (depth > 8) { if (scan !== undefined) { scan.pending.add(dirKey); scan.incomplete = true; } return false; } // the caller refuses when no match was found and the scan stopped short
	visited.set(dirKey, depth);
	let names: string[];
	try { names = readdir(dir); } catch (error) {
		// Only a missing tree has no aliases for sure. A directory the installer can search but not list
		// (x without r) can still hold a module the agent reads by name, so an incomplete scan is a refusal,
		// not a non-match.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new Error(`tree_not_listable:${dir}`);
	}
	for (const n of names) {
		let e: ReturnType<typeof lstatSync>;
		try { e = lstatSync(`${dir}/${n}`); } catch { continue; }
		if (e.isDirectory()) { if (sharesInode(`${dir}/${n}`, st, depth + 1, visited, readdir, scan, jail)) return true; }
		// A symlink's own inode is not the file it reaches: resolve it so a log pointing at the same
		// underlying file is detected (launchd follows the symlink when it appends). In a jailed tree an
		// ABSOLUTE target resolves from the sibling's root, not the host's: re-root it before comparing.
		else if (e.isSymbolicLink()) {
			let link = `${dir}/${n}`;
			if (jail !== undefined) {
				try { const raw = readlinkSync(link); if (raw.startsWith("/")) link = resolveJailed(jail, raw); } catch { /* unreadable: compare what the host sees */ }
			}
			let r: ReturnType<typeof statSync> | undefined;
			try { r = statSync(link); } catch { /* broken or unreadable: not a match */ }
			if (r !== undefined) {
				if (r.dev === st.dev && r.ino === st.ino) return true;
				// A symlink to a directory: traverse it so source files beneath are compared. A listing failure
				// below propagates: an incomplete scan must refuse, not pass.
				if (r.isDirectory() && sharesInode(link, st, depth + 1, visited, readdir, scan, jail)) return true;
			}
		}
		else if (e.dev === st.dev && e.ino === st.ino) return true;
	}
	// The listing completed: this directory stays scanned even if an earlier, deeper visit of it hit the
	// depth cap (a top-level symlink can reach it again at a shallower depth). Only a directory still
	// pending keeps the scan incomplete.
	if (scan !== undefined) { scan.pending.delete(dirKey); scan.incomplete = scan.pending.size > 0; }
	return false;
};

/** The direct children of a plist's root dict, read with the strict parser (CDATA and numeric references decoded exactly once). `strings`,
 * `arrays` and `bools` hold plain string, string-array and boolean values; a key whose value is any other type is in `other`, a key that appears twice is in `dups`.
 * launchd matches keys case-insensitively (its import compares with strcasecmp), so `spellings` indexes each key by its folded
 * spelling and two keys that differ only by case are duplicates.
 * Undefined when the document is malformed: callers refuse rather than guess a destination. A key nested deeper (EnvironmentVariables) is never the job's own. */
export type PlistRoot = { strings: Map<string, string>; arrays: Map<string, string[]>; bools: Map<string, boolean>; other: Set<string>; dups: Set<string>; spellings: Map<string, string> };
export const plistRoot = (xml: string | Buffer): PlistRoot | undefined => {
	const tokens = plistTokens(xml);
	if (tokens === undefined) return undefined;
	const root: PlistRoot = { strings: new Map(), arrays: new Map(), bools: new Map(), other: new Set(), dups: new Set(), spellings: new Map() };
	const level: string[] = [];
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k]!;
		if (t.kind === "open") { level.push(t.name); continue; }
		if (t.kind === "close") { level.pop(); continue; }
		if (!(t.kind === "elem" && t.name === "key" && level.length === 2 && level[0] === "plist" && level[1] === "dict")) continue;
		const key = t.text;
		const folded = foldCase(key);
		const prior = root.spellings.get(folded);
		if (prior !== undefined) { root.dups.add(key); root.dups.add(prior); } // a repeated key, or two spellings launchd reads as one
		else root.spellings.set(folded, key);
		const v = tokens[k + 1];
		if (v === undefined) { root.other.add(key); continue; }
		if (v.kind === "elem" && v.name === "string") { root.strings.set(key, v.text); continue; }
		if (v.kind === "open" && v.name === "array") {
			const items: string[] = [];
			let depth = 1, simple = true;
			for (let j = k + 2; j < tokens.length && depth > 0; j++) {
				const u = tokens[j]!;
				if (u.kind === "open") { depth++; simple = false; }
				else if (u.kind === "close") depth--;
				else if (u.kind === "selfclose") simple = false;
				else if (u.kind === "elem" && depth === 1 && u.name === "string") items.push(u.text);
				else simple = false;
			}
			if (simple) root.arrays.set(key, items); else root.other.add(key);
			continue;
		}
		if (v.kind === "selfclose" && v.name === "array") { root.arrays.set(key, []); continue; } // <array/> is the empty array, exactly like <array></array>
		if (v.kind === "selfclose" && (v.name === "true" || v.name === "false")) { root.bools.set(key, v.name === "true"); continue; }
		// <true></true> reaches here as ONE scalar element (the tokenizer captures scalars whole); a boolean
		// holds nothing, so only an empty body is one. Content stays rejected: it lands in other.
		if (v.kind === "elem" && (v.name === "true" || v.name === "false") && xmlTrim(v.text) === "") { root.bools.set(key, v.name === "true"); continue; } // <true></true>, accepted like <true/>
		root.other.add(key);
	}
	return root;
};
/** One string of the root dict, or null when absent or empty. A value of the wrong type or a repeated key is refused. */
/** The stored spelling of a root key, matched the way launchd matches keys: case-insensitively. */
const rootKey = (root: PlistRoot, key: string): string | undefined => root.spellings.get(foldCase(key));
const rootStr = (root: PlistRoot, key: string, name: string): [string, string] | null => {
	const k = rootKey(root, key);
	if (k !== undefined && (root.dups.has(k) || root.other.has(k) || root.arrays.has(k) || root.bools.has(k))) throw new Error(`sibling_plist_unreadable:${name}`);
	const v = k === undefined ? undefined : root.strings.get(k);
	return v === undefined || v === "" ? null : ["", v];
};
const rootArr = (root: PlistRoot, key: string, name: string): string[] | null => {
	const k = rootKey(root, key);
	if (k !== undefined && (root.dups.has(k) || root.other.has(k) || root.strings.has(k) || root.bools.has(k))) throw new Error(`sibling_plist_unreadable:${name}`);
	return k === undefined ? null : root.arrays.get(k) ?? null;
};
/** One boolean of the root dict, or null when absent. A value of the wrong type or a repeated key is refused. */
const rootBool = (root: PlistRoot, key: string, name: string): boolean | null => {
	const k = rootKey(root, key);
	if (k !== undefined && (root.dups.has(k) || root.other.has(k) || root.strings.has(k) || root.arrays.has(k))) throw new Error(`sibling_plist_unreadable:${name}`);
	return k === undefined ? null : root.bools.get(k) ?? null;
};

/** Resolved Bun executables and Fleet entrypoints of other agents in the same LaunchAgents directory: B's log must not append to A's executable or source. */
export function siblingAgents(plistDest: string, readBinary: BinaryPlistReader = plutilXml, query?: SiblingQuery, listLoaded?: LoadedLabelLister, onlySelf = false): { bun?: string[]; entry: string; jail?: string; preloads: string[]; dbs?: string[]; configs?: string[]; plist?: string }[] {
	const agentsDir = dirname(plistDest);
	let names: string[] = [];
	// Exclude (or select) the agent's own entry by filesystem identity, not spelling: on a case-folding
	// volume the directory can list it under another case (X.plist for x.plist), and a spelled compare would
	// treat the agent's own plist as a sibling and refuse its database as sibling storage. Distinct entries
	// on a case-sensitive volume keep distinct spellings and stay siblings.
	// launchctl's loader accepts a *.plist name case-insensitively: an A.PLIST the scan skipped can still load
	// and take a database the scan never reserved. Match the suffix folded, like the loader.
	try { names = readdirSync(agentsDir).filter((n) => foldCase(n).endsWith(".plist") && samePlistOrigin(`${agentsDir}/${n}`, plistDest) === onlySelf); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`agents_dir_not_listable:${agentsDir}`);
	}
	const out: { bun?: string[]; entry: string; jail?: string; preloads: string[]; dbs?: string[]; configs?: string[]; plist?: string }[] = [];
	// The loaded job can still run what it was loaded with after the file was edited, or after its on-disk command stopped being a Fleet command.
	const protectLoaded = (stdout: string, name: string): void => {
		const lArgs = loadedServiceArguments(stdout);
		// A present-but-unreadable arguments block (a loaded argument with a line break prints without the item
		// indent) means the loaded job's database and entry point cannot be established: refuse rather than skip.
		if (lArgs === undefined) { if (loadedServiceArgumentsUnreadable(stdout)) throw new Error(`sibling_state_unclear:${name}`); return; }
		const lWdRaw = loadedServiceField(stdout, "working directory");
		const lEntry = bunEntryOperand(lArgs); // argv[0] is the executable even when it is named cli.ts
		// launchd runs the loaded Program when there is one, whatever argv[0] says: protect both.
		const lProgram = loadedServiceField(stdout, "program");
		// A loaded Bun job that runs daemon run through a script alias has no cli-named entry, and its source
		// tree cannot be established from the printout (the alias cannot be resolved without the job's
		// filesystem and jail): refuse rather than omit its protection.
		if (lEntry === undefined && lArgs.includes("daemon") && lArgs.includes("run") && isBunExe(lProgram ?? lArgs[0])) throw new Error(`sibling_state_unclear:${name}`);
		if (lEntry !== undefined && lArgs.includes("daemon") && lArgs.includes("run")) {
			// The loaded job's --cwd also joins the PHYSICAL working directory: a loaded registration whose
			// recorded directory is a symlink resolves the operand from the link's target.
			const lWdBase = lWdRaw === undefined || process.platform === "win32" ? lWdRaw : resolveDest(lWdRaw);
			const lWd = effBunCwd(lArgs, lWdBase) ?? "/";
			const lResolve = (a: string) => (a.startsWith("/") ? a : `${lWd}/${a}`);
			// launchd, not Bun, resolves a relative executable (Program or argv[0]): it starts the job in the working
			// directory, whatever --cwd later moves for the script.
			const lWdLaunch = lWdRaw ?? "/";
			const lResolveExec = (a: string) => (a.startsWith("/") ? a : lexicalResolve(`${lWdLaunch}/${a}`));
			// The loaded EnableGlobbing state is unreadable (launchctl print does not report it): a glob in the loaded
			// program or entry point may still expand on every launch, and no fixed file can be protected. Refuse.
			// The same move for a loaded job, whose EnableGlobbing state is unreadable: a globbed --cwd with a
			// relative entry point names no fixed file to protect.
			const lCwdGlob = bunCwdOperand(lArgs);
			const lPreloads = bunPreloadOperands(lArgs);
			// The loaded job's runtime config too: --config=<file> selects it, otherwise the effective
			// working directory's bunfig.toml applies. It and its preloads are what the job's next start reads.
			const lConfigOp = bunConfigOperand(lArgs);
			const lResolvedEntry = lResolve(lEntry);
			// Bun resolves the default project config from the effective working directory, never from beside
			// the entry (verified against bun: an absolute entry run from another directory reads THAT
			// directory's bunfig.toml, and no config at all when it has none).
			const lConfig = lConfigOp !== undefined ? lResolve(lConfigOp) : lResolve("bunfig.toml");
			const lFigPreloads = lConfig === undefined ? [] : configPreloads(lConfig, lWd);
			if ([lProgram, lArgs[0], lEntry, ...lPreloads].some((a) => a !== undefined && globExpandable(a)) || (lCwdGlob !== undefined && globExpandable(lCwdGlob) && lEntry !== undefined && !lEntry.startsWith("/"))) throw new Error(`sibling_exec_glob_uncertain:${name}`);
			// The loaded job's --db is protected from the same read: the storage the first pass captured can
			// predate a reload, and a log redirected to the reloaded agent's live database or its sidecars
			// damages it. A relative --db resolves from the physical directory Bun enters, like the entry point.
			const lDbIdx = lArgs.lastIndexOf("--db");
			const lDbRaw = lDbIdx >= 0 && lDbIdx + 1 < lArgs.length ? lArgs[lDbIdx + 1]! : ".local/fleet.sqlite";
			// Fleet resolves --db with path.resolve (src/cli.ts): fold an absolute spelling's "." and ".." segments
			// lexically too, or the log-protection scan compares a spelling Fleet never opens.
			const lDbPath = lexicalResolve(lDbRaw.startsWith("/") ? lDbRaw : `${lWd}/${lDbRaw}`);
			// The origin pathname comes along: the registration keeps its plist live at that path (launchd
			// reloads from it), so a result root that would garbage-collect the directory holding it refuses
			// the install like one holding the executable. The origin check for replacing plists or stopping
			// jobs stays separate (samePlistOrigin above).
			const lOrigin = loadedServicePath(stdout);
			out.push({ bun: [lProgram, lArgs[0]].filter((x): x is string => x !== undefined && x.includes("/")).map(lResolveExec), entry: lResolvedEntry, preloads: [...lPreloads.map(lResolve).flatMap(bunPreloadCandidates), ...lFigPreloads], dbs: [lDbPath, `${lDbPath}-wal`, `${lDbPath}-shm`, `${lDbPath}-journal`], configs: lConfig === undefined ? [] : [lConfig], ...(lOrigin !== undefined ? { plist: lOrigin } : {}) });
		}
	};
	for (const n of names) {
		let content: string | Buffer; // the original bytes for XML: the strict parser's fatal UTF-8 decoder must see them, not text already repaired
		try {
			const bytes = readRegularFileWithMode(`${agentsDir}/${n}`).bytes;
			if (bytes.subarray(0, 6).toString("latin1") === "bplist") {
				const converted = readBinary(`${agentsDir}/${n}`);
				// The converter reports every failure alike: a file that vanished between the read and the conversion
				// takes the same path as one gone before the read; one still there is genuinely unreadable.
				if (converted === undefined) { lstatSync(`${agentsDir}/${n}`); throw new Error(`sibling_plist_unreadable:${n}`); }
				content = converted;
			} else content = bytes;
		} catch (e) { if ((e as Error).message.startsWith("sibling_plist_unreadable:")) throw e; if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw new Error(`sibling_plist_unreadable:${n}`); }
		const root = plistRoot(content);
		if (root === undefined) throw new Error(`sibling_plist_unreadable:${n}`); // a destination that cannot be read is never treated as absent
		const decode = (x: string) => x; // the strict parser already decoded each value once
		const m = rootArr(root, "ProgramArguments", n);
		const args = m === null ? [] : m.map((x) => decode(x));
		const labelM = rootStr(root, "Label", n);
		const wdm = rootStr(root, "WorkingDirectory", n);
		const wd = wdm === null ? "/" : decode(wdm[1]);
		// Bun's --cwd moves the directory a relative entry point or executable resolves against, like a relative
		// --db. A Fleet daemon runs under Bun whatever the executable is named, so this block applies it always.
		const programMatch = rootStr(root, "Program", n);
		// A jailed sibling (RootDirectory) runs its program, argv[0] and entry point INSIDE the root, with the working
		// directory as spelled: resolve them under the root, like the log and database paths, so the protection covers
		// the tree the job actually loads code from. A component that cannot be inspected refuses the install.
		const rootM = rootStr(root, "RootDirectory", n);
		const jail = rootM === null || process.platform === "win32" ? undefined : normalizeRootDir(rootM[1]);
		// Bun joins a relative --cwd with the PHYSICAL working directory before normalizing (a symlinked
		// WorkingDirectory resolves first), and a relative entry resolves from the directory it enters.
		// A jailed job's physical directory lives under its root: resolve the spelled WorkingDirectory
		// through the jail and cut the resolved root back off, the same jail-aware base the database scan
		// derives, so ".." backs out of the link's target where the process lands. Only a relative --cwd
		// uses the base; the spelled directory stays the base otherwise.
		const srcCwdOp = bunCwdOperand(args);
		const wdSrcBase = process.platform === "win32" ? wd
			: jail === undefined ? resolveDest(wd)
			: srcCwdOp === undefined || isAbsOperand(srcCwdOp) ? wd
			: resolveJailed(jail, wd).slice(resolveDest(jail).replace(/\/+$/, "").length) || "/";
		const wdEff = effBunCwd(args, wdSrcBase) ?? wd;
		const resolveArg = (a: string) => (a.startsWith("/") ? a : `${wdEff}/${a}`);
		const resolveProtected = (a: string) => jail === undefined ? resolveArg(a) : resolveJailed(jail, resolveArg(a));
		// launchd, not Bun, resolves a relative executable (Program or argv[0]): it starts the job in
		// WorkingDirectory, whatever --cwd later moves for the script. The jail applies to it the same way.
		const resolveExec = (a: string) => { const r = a.startsWith("/") ? a : lexicalResolve(`${wd}/${a}`); return jail === undefined ? r : resolveJailed(jail, r); };
		// A bare "cli.ts" runs the file in WorkingDirectory; an absolute or relative path runs that path.
		const entry = bunEntryOperand(args); // argv[0] is the executable even when it is named cli.ts
		// A Bun sibling can reach cli.ts through an alias (a start.ts that forwards to it): daemon+run is then a
		// Fleet command with no cli-named operand, and skipping the job would omit its source tree from the log
		// protection. Resolve the script operand through the filesystem; a resolved cli.ts/cli.js names the real
		// entry, and an entry that cannot be established leaves the job's storage unestablished: refuse.
		let entryProtected: string | undefined = entry === undefined ? undefined : resolveProtected(entry);
		if (entry === undefined && args.includes("daemon") && args.includes("run") && isBunExe(programMatch === null ? args[0] : decode(programMatch[1]))) {
			const script = bunScriptOperand(args);
			// Resolve the alias by metadata only: realpathSync opens the target, and on macOS that open can block
			// on a writerless FIFO while the apply lock is held. A non-regular target is not a Fleet entry.
			const resolved = script === undefined ? undefined : (() => { try { const meta = process.platform === "win32" ? realpathSync(resolveProtected(script)) : resolveKernel(resolveProtected(script)); return statSync(meta).isFile() ? meta : undefined; } catch { return undefined; } })();
			if (resolved === undefined || !isFleetEntryName(resolved)) throw new Error(`sibling_entry_unclear:${n}`);
			entryProtected = resolved;
		}
		if (args.includes("daemon") && args.includes("run") && entryProtected !== undefined) {
		// Bun resolves the default project config from the runtime's effective working directory (the job's
		// WorkingDirectory, moved by --cwd), never from beside the entry's checkout (verified against bun: an
		// absolute entry run from another directory reads THAT directory's bunfig.toml, and no config when it
		// has none). Its top-level preloads load before the entry point on every start, so they need the same
		// protection as the command-line ones. A jailed entry reads its config inside the root; the unjailed
		// reader cannot follow that, so jailed siblings contribute no project preloads.
		// --config=<file> selects the runtime config instead of the working directory's bunfig.toml: protect
		// the selected file and read ITS preloads. Without it, the working directory's bunfig.toml applies.
		// The config file itself corrupts like a preload when a log lands on it, so it joins the protected paths.
		const configOp = jail === undefined ? bunConfigOperand(args) : undefined;
		const configFile = jail === undefined ? (configOp !== undefined ? resolveProtected(configOp) : resolveProtected("bunfig.toml")) : undefined;
		const figPreloads = configFile !== undefined ? configPreloads(configFile, wdEff) : [];
		// A bare program name is looked up on PATH and has no file we can name; anything with a slash resolves like a path.
		// launchd runs the path named by Program when present, whatever ProgramArguments[0] says: protect both.
		const bunNames = [programMatch === null ? undefined : decode(programMatch[1]), args[0]].filter((x): x is string => x !== undefined && x.includes("/"));
		// EnableGlobbing makes launchd expand glob patterns in the arguments before EVERY launch (launchd.plist.5),
		// so a pattern in the program or the entry point names no fixed file to protect: an expansion at install time
		// would not guarantee the same match at the next launch. Refuse rather than protect the literal spelling.
		// Bun resolves a relative entry point against --cwd: with globbing on, a globbed --cwd moves the entry to a
		// tree no fixed path protects, like a glob in the entry itself. An absolute entry stays protected.
		const cwdGlob = bunCwdOperand(args);
		const preloads = bunPreloadOperands(args);
		if (rootBool(root, "EnableGlobbing", n) === true && ([programMatch === null ? undefined : decode(programMatch[1]), args[0], entryProtected, ...preloads].some((a) => a !== undefined && globExpandable(a)) || (cwdGlob !== undefined && globExpandable(cwdGlob) && !entryProtected.startsWith("/")))) throw new Error(`sibling_exec_glob_uncertain:${n}`);
		out.push({ bun: bunNames.map(resolveExec), entry: entryProtected, jail, preloads: [...preloads.map(resolveProtected).flatMap(bunPreloadCandidates), ...figPreloads], configs: configFile === undefined ? [] : [configFile] });
		}
		if (query !== undefined && labelM !== null) {
			const printed = query(decode(labelM[1]));
			if (printed.status === 0) protectLoaded(printed.stdout ?? "", decode(labelM[1]));
		}
	}
	// Jobs still registered from a plist that is no longer on disk.
	if (query !== undefined && !onlySelf) {
		const lister = listLoaded ?? (query === launchctlSiblingQuery ? launchctlListLabels : undefined);
		const labels = lister === undefined ? [] : lister();
		if (labels === undefined) throw new Error(`sibling_state_unclear:${agentsDir}`);
		const agentsReal = resolveDest(agentsDir);
		for (const label of labels) {
			const printed = query(label);
			if (printed.status === 113) continue; // confirmed absent
			if (printed.status !== 0) throw new Error(`sibling_state_unclear:${label}`);
			const lp = loadedServicePath(printed.stdout ?? "");
			if (lp === undefined) continue;
			const lpReal = resolveDest(lp);
			const name = basename(lpReal);
			// The selected file is exempt only under the selected label. A registration loaded from ANOTHER
			// home's directory (a command-local HOME override registers it in the same GUI domain) replaces no
			// plist here and stops no job, but its executable, entry point and source tree stay live corruption
			// targets for this install's logs: protect them like a local registration's.
			if (sameDirectoryIdentity(dirname(lpReal), agentsReal) && name === basename(plistDest) && label === basename(plistDest, ".plist")) continue;
			protectLoaded(printed.stdout ?? "", label);
		}
	}
	return out;
}
export const siblingEntrypoints = (plistDest: string, readBinary?: BinaryPlistReader, query?: SiblingQuery): string[] => siblingAgents(plistDest, readBinary, query).map((a) => a.entry);

/** Bun applies the checkout's bunfig.toml: a top-level preload module loads before the entry point on every
 * start, so it is as corruption-sensitive as the entry itself. Only the top-level preload counts — a
 * [test].preload runs under `bun test`, never in the daemon. A preload the simple form cannot name (a
 * multi-line array) leaves the inventory incomplete: refuse rather than protect a guess. */
export const bunfigPreloads = (repo: string): string[] => configPreloads(`${repo}/bunfig.toml`);
/** The top-level preloads of an explicit Bun config file, resolved from the config's own directory like
 * bunfigPreloads resolves them from the checkout. ENOENT means no config; anything else refuses. */
const configPreloads = (configPath: string, cwd?: string): string[] => {
	const repo = dirname(configPath);
	let text: string;
	// A FIFO or device would block the read while the apply lock is held: open nonblocking and take only a
	// regular file. Only ENOENT means "no config"; any other failure leaves the preload inventory unchecked,
	// so it is reported rather than skipped. The descriptor closes on every path.
	try {
		const fd = openSync(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
		try {
			if (!fstatSync(fd).isFile()) throw new Error(`bunfig_preload_unclear:${configPath}`);
			text = readFileSync(fd, "utf8");
		} finally { closeSync(fd); }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		if ((error as Error).message.startsWith("bunfig_preload_unclear:")) throw error;
		throw new Error(`bunfig_preload_unclear:${configPath}`);
	}
	const out: string[] = [];
	// launchd starts the job in the PHYSICAL checkout and Bun resolves a relative entry from there: protect
	// the physical spelling as well when a symlinked --repo reaches the checkout.
	const repoPhys = process.platform === "win32" ? repo : resolveDest(repo);
	// Bun resolves a relative preload from the process working directory, not from the config's directory
	// (oven-sh/bun#16289): protect that spelling and its physical form too. The config-directory spellings
	// stay: they cost nothing and keep covering a resolver based on the config file.
	const cwdPhys = cwd === undefined || process.platform === "win32" ? cwd : resolveDest(cwd);
	for (const line of text.split("\n")) {
		if (/^\s*\[/.test(line)) break; // top-level keys come before any section; [test].preload is not the daemon's
		// TOML accepts the key bare or as a quoted string: "preload" = [...] and 'preload' = [...] name the same
		// top-level key Bun reads.
		const km = line.match(/^\s*(?:preload|"preload"|'preload')\s*=\s*\[([^\]]*)\]\s*(#.*)?$/);
		if (km === null) {
			if (/^\s*(?:preload|"preload"|'preload')\s*=/.test(line)) throw new Error(`bunfig_preload_unclear:${configPath}`);
			continue;
		}
		// Entries are whole TOML strings: a comma inside quotes is part of the name, not a separator. Anything
		// left after removing the string literals, commas and whitespace is not a plain string list: refuse
		// rather than guess which file Bun loads.
		const body = km[1]!;
		if (body.replace(/"((?:[^"\\]|\\.)*)"|'[^']*'/g, "").replace(/[,\s]/g, "") !== "") throw new Error(`bunfig_preload_unclear:${configPath}`);
		for (const sm of body.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) {
			let s: string;
			if (sm[1] !== undefined) {
				// Basic-string escapes: only \" and \\ carry path bytes here; any other escape is a spelling
				// this resolver cannot reproduce, so refuse it like an unreadable entry.
				if (/\\(?!["\\])/.test(sm[1])) throw new Error(`bunfig_preload_unclear:${configPath}`);
				s = sm[1].replace(/\\(["\\])/g, "$1");
			} else s = sm[2]!;
			// An extensionless entry loads the first candidate Bun's module resolution finds (setup.ts and the
		// like), exactly like a command-line --preload: protect every candidate, or a database accepted at
		// one is initialized over the module the config preloads.
		if (s !== "") { const add = (r: string) => out.push(...bunPreloadCandidates(r)); add(s.startsWith("/") ? s : lexicalResolve(`${repo}/${s}`)); if (!s.startsWith("/")) { add(lexicalResolve(`${repoPhys}/${s}`)); if (cwd !== undefined) { add(lexicalResolve(`${cwd}/${s}`)); if (cwdPhys !== undefined && cwdPhys !== cwd) add(lexicalResolve(`${cwdPhys}/${s}`)); } } }
		}
	}
	return out;
};

/** The protected-file and source-tree lists the install append probe uses: this agent's executable, entrypoint and source, plus every sibling Fleet agent's executable, entrypoint and source directory. */
export function installLogProtection(o: { bun: string; repo: string }, plistDest: string, readBinary?: BinaryPlistReader, query?: SiblingQuery, listLoaded?: LoadedLabelLister): { protectedPaths: string[]; protectedTrees: string[]; protectedTreeJails: (string | undefined)[] } {
	const siblings = siblingAgents(plistDest, readBinary, query, listLoaded);
	// The previous plist of this label: its executable and checkout can be another place than the proposed ones, and a log landing on them would corrupt the old agent.
	// Errors propagate: an inventory error (an unreadable multiline preload, an unclear entry) must not
	// discard the previous checkout's protection. Confirmed absence returns an empty list, never a throw.
	siblings.push(...siblingAgents(plistDest, readBinary, query, listLoaded, true));
	// Every plist in the agents directory (this agent's own included): a log redirected to one would get the startup record appended to it.
	// plistDest belongs on the list even before it exists (a first install): a successful listing does not name it,
	// and publishing it inside an unreferenced result digest directory would lose it to the next results gc.
	let plists: string[] = [plistDest];
	try { plists = [plistDest, ...readdirSync(dirname(plistDest)).filter((n) => foldCase(n).endsWith(".plist") && n !== basename(plistDest)).map((n) => `${dirname(plistDest)}/${n}`)]; } catch { /* siblingAgents already refused an unlistable directory */ }
	// Bun loads a sibling's relative imports from the directory its entry RESOLVES to: when the entry is a
	// symlink, the target's directory needs the same protection as the link's. A jailed entry is already the
	// resolved spelling under its root.
	const treeJails: [string, string | undefined][] = [[`${o.repo}/src`, undefined]];
	// The proposed entry may be a symlink into another checkout: Bun loads its relative imports from the resolved directory.
	try { const real = dirname(resolveKernel(`${o.repo}/src/cli.ts`)); if (real !== `${o.repo}/src`) treeJails.push([real, undefined]); } catch { /* keep the spelled directory */ }
	for (const a of siblings) {
		const spelled = dirname(a.entry);
		treeJails.push([spelled, a.jail]);
		if (a.jail === undefined) {
			try { const real = dirname(resolveKernel(a.entry)); if (real !== spelled) treeJails.push([real, undefined]); } catch { /* keep the spelled directory */ }
		}
	}
	return {
		// The config file itself is as corruption-sensitive as the modules it names: daemon output appended to
	// bunfig.toml breaks every later launch, and the preload inventory alone never covers the config.
	protectedPaths: [o.bun, ...plists, `${o.repo}/src/cli.ts`, `${o.repo}/bunfig.toml`, ...bunfigPreloads(o.repo), ...siblings.flatMap((a) => [...(a.bun ?? []), a.entry, ...(a.plist !== undefined ? [a.plist] : []), ...a.preloads, ...(a.dbs ?? []), ...(a.configs ?? [])])],
		protectedTrees: treeJails.map(([t]) => t),
		// A sibling tree lives under its RootDirectory: an absolute source link inside it resolves from that root,
		// so the inode scan needs the jail. This agent's own tree is unjailed (undefined).
		protectedTreeJails: treeJails.map(([, j]) => j),
	};
}

/** The configured stdout and stderr log paths: one that is not a regular file (a directory, say) or not writable would leave launchd unable to open it, so refuse before publishing. Symlinks to regular files stay allowed, except one resolving to a protected path (the Bun executable or the entrypoint script): launchd's appends would corrupt the file the agent itself runs. A missing file is created by launchd. */
export function checkLogFiles(logDir: string, protectedPaths: string[] = [], resultsDir?: string, protectedTrees: string[] = [], db?: string, testHooks?: { readdirSync?: typeof readdirSync; beforeAppendOpen?: (path: string) => void }, siblingResultRoots: string[] = [], siblingFiles: string[] = [], protectedTreeJails: (string | undefined)[] = []): void {
	const readdir = testHooks?.readdirSync ?? readdirSync;
	const resultRoots = [resultsDir, ...siblingResultRoots].filter((r): r is string => r !== undefined);
	// Identities of the reserved sibling SQLite files are read when the log is checked, not once up front: a file can appear in between.
	const siblingIds = (): ({ dev: number | bigint; ino: number | bigint } | undefined)[] => siblingFiles.map((p) => { try { const x = statSync(p); return { dev: x.dev, ino: x.ino }; } catch { return undefined; } });
	// A scan that stopped at the depth limit without finding a match cannot show the log is separate from the files under the tree: refuse.
	const inTree = (t: string, id: { dev: number | bigint; ino: number | bigint }, jail?: string): boolean => {
		const scan = { incomplete: false, pending: new Set<string>() };
		const found = sharesInode(t, id, 0, new Map(), readdir, scan, jail);
		if (!found && scan.incomplete) throw new Error(`tree_scan_incomplete:${t}`);
		return found;
	};
	const viaSymlink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };
	// On POSIX a backslash is a literal name character: /state/checkout\src is NOT below /state/checkout/src.
	const under = (child: string, tree: string): boolean => { const c = process.platform === "win32" ? child.replace(/\\/g, "/") : child, t = process.platform === "win32" ? tree.replace(/\\/g, "/") : tree; return c === t || c.startsWith(`${t}/`); };
	const treeReals = protectedTrees.map((t) => { try { return resolveKernel(t); } catch { return undefined; } });
	// A log directory inside the source tree puts the daemon's output next to (or over) the files Bun loads.
	try { const real = resolveKernel(logDir); if (treeReals.some((t) => t !== undefined && under(real, t))) throw new Error("log_dir_in_source_tree"); } catch (error) { if ((error as Error).message === "log_dir_in_source_tree") throw error; }
	// Identities of the protected executables are read at each check too, like the sibling identities above:
	// a protected file absent now can be restored before a later check, and only the re-read matches it.
	const protectedIds = (): ({ dev: number | bigint; ino: number | bigint } | undefined)[] => protectedPaths.map((p) => { try { const s = statSync(p); return { dev: s.dev, ino: s.ino }; } catch { return undefined; } });
	// Name rules of the log volume for the creation check below: names fold on a case-folding volume.
	const normLog = process.platform === "win32" ? foldCase : volumeNameNorm(logDir);
	for (const name of ["daemon.out.log", "daemon.err.log"]) {
		// A log that resolves to a path inside another agent's result store would get daemon output appended to a blob it verifies by digest.
		for (const root of siblingResultRoots) {
			try { if (under(resolveKernel(`${logDir}/${name}`), resolveKernel(root))) throw new Error(`log_path_is_result_blob:${name}`); } catch (error) { if ((error as Error).message.startsWith("log_path_is_result_blob:")) throw error; }
		}
		let st: ReturnType<typeof statSync> | undefined;
		try { st = statSync(`${logDir}/${name}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		let created: { dev: number | bigint; ino: number | bigint } | undefined;
		if (st === undefined) {
			// Missing: if a protected executable, entrypoint, preload or config sits at this spelling but is
			// temporarily absent (a stopped sibling's bun), creating the log would occupy its slot. A protected
			// path BELOW the log spelling is blocked the same way: the log file becomes a regular file where the
			// dependency needs its parent directory. Compare names under the log volume's rules before creating;
			// the inode checks below cover existing files.
			const logKey = normLog(resolveDest(`${logDir}/${name}`));
			if (protectedPaths.some((p) => under(normLog(resolveDest(p)), logKey))) throw new Error(`log_path_is_protected:${name}`);
			// launchd opens the log paths with creation enabled: create them now (owner read/write even under a
			// restrictive umask, so launchd can reopen them for append), which proves the directory lets this user
			// create them, instead of publishing an agent that cannot open its logs.
			let fd: number | undefined;
			try { fd = openSync(`${logDir}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600); const cs = fstatSync(fd); created = { dev: cs.dev, ino: cs.ino }; fchmodSync(fd, 0o600); } // identity first, so any later cleanup targets only this inode
			catch {
				// Only the entry this call created may be removed (by inode, so a replacement is kept); name it if that fails or the identity is unknown.
				let left = "";
				if (fd !== undefined) {
					if (created === undefined) left = ` (${logDir}/${name} could not be verified as the file this call created; delete it by hand)`;
					else { try { const now = lstatSync(`${logDir}/${name}`); if (now.dev === created.dev && now.ino === created.ino) rmSync(`${logDir}/${name}`, { force: true }); } catch { left = ` (${logDir}/${name} could not be removed; delete it by hand)`; } }
				}
				throw new Error(`log_path_not_creatable:${name}${left}`);
			} finally { if (fd !== undefined) closeSync(fd); }
		} else {
			if (!st.isFile()) throw new Error(`log_path_not_regular_file:${name}`);
			// A log that IS the Bun executable or the entrypoint script (through a symlink) is corrupted by the
			// daemon's own output on the first run: refuse it before publishing.
			if ([...protectedIds(), ...siblingIds()].some((id) => id !== undefined && id.dev === st.dev && id.ino === st.ino)) throw new Error(`log_path_is_entrypoint:${name}`);
			// Compared by inode against the source tree's files, from metadata only: realpath would open the path and
			// can block on a FIFO swapped in here while the apply lock is held. This also catches a hard link or
			// a symlink to any file Bun loads (src/daemon.ts, say), not just the entrypoint.
			if (protectedTrees.some((t, i) => inTree(t, st, protectedTreeJails[i]))) throw new Error(`log_path_is_entrypoint:${name}`);
			// A hard link to a result blob shares its inode and passes any path comparison: appending to it breaks
			// the blob's SHA-256 on every read. Only a multiply-linked file can be one, so scan the tree just then.
			if ((st.nlink > 1 || viaSymlink(`${logDir}/${name}`)) && resultRoots.some((r) => sharesInode(r, st, 0, new Map(), readdir))) throw new Error(`log_path_is_result_blob:${name}`);
		}
		// launchd opens the log with O_APPEND, and an ACL can allow appends while denying writes to existing data,
		// which accessSync(W_OK) would reject: prove the append open itself, without creating or truncating the file.
		// This runs on a file this call created too: an inherited ACL can allow the create while denying appends,
		// and only this open reveals that before publishing. O_NONBLOCK keeps a writerless FIFO swapped in after
		// the stat above from blocking while the apply lock is held, and the descriptor's fstat re-checks the
		// regular-file requirement on the file actually opened.
		let fd: number | undefined;
		try { testHooks?.beforeAppendOpen?.(`${logDir}/${name}`); fd = openSync(`${logDir}/${name}`, constants.O_WRONLY | constants.O_APPEND | constants.O_NONBLOCK); }
		catch {
			// Remove only a log this call created, so the next install is not stuck behind an inherited deny; a
			// pre-existing log is never touched. Name the file when even that removal fails.
			let left = "";
			// Unlink only the inode this call created: a directory writer that swapped the entry in between keeps its file.
			if (created) { try { const now = lstatSync(`${logDir}/${name}`); if (now.dev === created.dev && now.ino === created.ino) rmSync(`${logDir}/${name}`, { force: true }); } catch { left = ` (${logDir}/${name} could not be removed; fix its ACL or delete it by hand)`; } }
			throw new Error(`log_path_not_writable:${name}${left}`); // a failed open starts the job with the stream unredirected
		}
		// The path was opened a second time above: re-check the identity of the descriptor actually opened, since a
		// writer can swap the entry between the stat and the open.
		try {
			const ofd = fstatSync(fd);
			if (!ofd.isFile()) throw new Error(`log_path_not_regular_file:${name}`);
			if ([...protectedIds(), ...siblingIds()].some((id) => id !== undefined && id.dev === ofd.dev && id.ino === ofd.ino)) throw new Error(`log_path_is_entrypoint:${name}`);
			if (protectedTrees.some((t, i) => inTree(t, ofd, protectedTreeJails[i]))) throw new Error(`log_path_is_entrypoint:${name}`);
			// A swap between the stat and the open can replace the checked entry with a symlink to a result blob;
			// the blob can have nlink === 1, so check the opened identity whenever it differs from the checked one.
			const swapped = (st !== undefined && (st.dev !== ofd.dev || st.ino !== ofd.ino)) || (created !== undefined && (created.dev !== ofd.dev || created.ino !== ofd.ino));
			if ((ofd.nlink > 1 || swapped || viaSymlink(`${logDir}/${name}`)) && resultRoots.some((r) => sharesInode(r, ofd, 0, new Map(), readdir))) throw new Error(`log_path_is_result_blob:${name}`);
			if (db !== undefined) { for (const p of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) { let st: ReturnType<typeof statSync> | undefined; try { st = statSync(p); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT") throw new Error(`db_not_inspectable:${p}`); } if (st !== undefined && st.dev === ofd.dev && st.ino === ofd.ino) throw new Error(`log_path_is_database:${name}`); } }
		}
		finally { closeSync(fd); }
	}
}
/** Resolve a path the way the kernel does: lstat each component, splice a symlink's target into the walk, and pop the resolved prefix on "..". Only metadata is read, so no component is ever opened (a writerless FIFO cannot block this walk). */
const resolveKernel = (p: string): string => {
	if (!p.startsWith("/")) return join(p); // callers pass absolute paths; a relative one gets a lexical normalization
	let resolved: string[] = [];
	let queue = p.split("/").filter((s) => s !== "" && s !== ".");
	let hops = 0;
	while (queue.length > 0) {
		const seg = queue.shift()!;
		if (seg === "..") { resolved.pop(); continue; }
		const cur = `/${[...resolved, seg].join("/")}`;
		let lst: ReturnType<typeof lstatSync>;
		try { lst = lstatSync(cur); } catch { resolved.push(seg); continue; } // missing or not traversable: append the spelling
		if (lst.isSymbolicLink() && hops++ < 40) { // the bound only stops a symlink loop, which mkdir would refuse with ELOOP
			const target = readlinkSync(cur);
			if (target.startsWith("/")) resolved = [];
			queue = [...target.split("/").filter((s) => s !== "" && s !== "."), ...queue];
			continue;
		}
		resolved.push(seg);
	}
	return `/${resolved.join("/")}`;
};
/** resolveKernel rooted at a jail: every component is looked up under the root, and an absolute symlink target names a
    path inside the jail, not on the host. A component that cannot be inspected for a reason other than absence makes
    the mapping unverifiable, so the install is refused instead of reserving a guess. */
/** A RootDirectory spelled with trailing slashes names the same directory without them; "/" itself stays "/". */
const normalizeRootDir = (r: string): string => { const s = r.replace(/\/+$/, ""); return s === "" ? "/" : s; };
const resolveJailed = (root: string, p: string, lstat: typeof lstatSync = lstatSync): string => {
	// The root itself is a host path: resolve it on the host first, so the result shares the resolved spelling every
	// other reserved path carries (on macOS /var is a symlink to /private/var, and resolveDest maps it there). A
	// resolved root of "/" keeps no trailing slash, so the walk below is the host walk with one leading slash.
	const base = resolveDest(root).replace(/\/+$/, "");
	let resolved: string[] = [];
	let queue = p.split("/").filter((s) => s !== "" && s !== ".");
	let hops = 0;
	while (queue.length > 0) {
		const seg = queue.shift()!;
		if (seg === "..") { resolved.pop(); continue; }
		const cur = `/${[...resolved, seg].join("/")}`;
		let lst: ReturnType<typeof lstatSync>;
		try { lst = lstat(`${base}${cur}`); }
		catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`sibling_state_unclear:${base}${cur}`); // uninspectable: the mapping cannot be established
			resolved.push(seg); continue; // absent inside the jail: keep the spelling
		}
		if (lst.isSymbolicLink() && hops++ < 40) { // the bound only stops a symlink loop
			const target = readlinkSync(`${base}${cur}`);
			if (target.startsWith("/")) resolved = []; // absolute: inside the jail, not the host root
			queue = [...target.split("/").filter((s) => s !== "" && s !== "."), ...queue];
			continue;
		}
		resolved.push(seg);
	}
	return `${base}/${resolved.join("/")}`;
};
/** resolveKernel, plus every symlink on the resolution chain by the spelling the kernel visits it under: a result-store check must see a link inside the root even when the chain's final destination lies outside. */
const resolveKernelChain = (p: string, lstat: typeof lstatSync = lstatSync, readlink: typeof readlinkSync = readlinkSync): { hops: string[]; traversed: string[]; dest: string } => {
	if (!p.startsWith("/")) return { hops: [], traversed: [], dest: join(p) };
	const hops: string[] = [];
	// Existing ordinary directories the kernel must ENTER and then back out of via "..": the final
	// destination survives their removal, but the resolution itself then fails, exactly like a deleted
	// symlink hop. Only components whose lstat succeeded are recorded: a component that never resolves
	// breaks the path already, with or without any cleanup.
	const traversed: string[] = [];
	let resolved: string[] = [];
	let verified: boolean[] = [];
	let queue = p.split("/").filter((s) => s !== "" && s !== ".");
	let n = 0;
	while (queue.length > 0) {
		const seg = queue.shift()!;
		if (seg === "..") {
			const v = verified.pop();
			const popped = resolved.pop();
			if (v === true && popped !== undefined) traversed.push(`/${[...resolved, popped].join("/")}`);
			continue;
		}
		const cur = `/${[...resolved, seg].join("/")}`;
		let lst: ReturnType<typeof lstatSync>;
		try { lst = lstat(cur); } catch { resolved.push(seg); verified.push(false); continue; }
		if (lst.isSymbolicLink() && n++ < 40) { // the bound only stops a symlink loop
			hops.push(cur);
			const target = readlink(cur);
			if (target.startsWith("/")) { resolved = []; verified = []; }
			queue = [...target.split("/").filter((s) => s !== "" && s !== "."), ...queue];
			continue;
		}
		resolved.push(seg);
		verified.push(true);
	}
	return { hops, traversed, dest: `/${resolved.join("/")}` };
};
const resolveDest = (p: string): string => {
	if (process.platform !== "win32") return resolveKernel(p);
	const missing: string[] = [];
	let cur = p;
	for (;;) {
		try {
			if (!statSync(cur).isDirectory()) {
				// Never open a non-directory component: its resolution is its directory's resolution plus its name.
				missing.push(basename(cur));
				cur = dirname(cur);
				continue;
			}
			let out = realpathSync(cur);
			for (let i = missing.length - 1; i >= 0; i--) out = join(out, missing[i]!);
			return out;
		} catch { /* keep walking up */ }
		const parent = dirname(cur);
		if (parent === cur) return join(p); // no resolvable ancestor: a lexical normalization is all there is
		missing.push(basename(cur));
		cur = parent;
	}
};


/** Two spellings of one directory (a case-folding volume folds only the spelling, not the directory) resolve
 * differently: compare resolved spellings first, then device and inode. A missing path is never the same directory. */
const sameDirectoryIdentity = (a: string, b: string): boolean => {
	if (a === b) return true;
	try { const x = statSync(a), y = statSync(b); return x.isDirectory() && y.isDirectory() && x.dev === y.dev && x.ino === y.ino; } catch { return false; }
};
/** Two spellings of one plist file: the file itself can be gone (a registration outlives it), so compare the directory by identity and the name by spelling. */
const samePlistOrigin = (a: string, b: string): boolean => {
	// The final component is compared as a NAME and never followed: launchd can report an origin whose leaf a
	// configuration manager replaced with a symlink to the user's plist after the job loaded, and following
	// that link would treat the foreign job's origin as this plist. The directory portion still resolves, so a
	// spelling of the same directory through a link or a case variant keeps matching.
	const da = resolveDest(dirname(a)), db = resolveDest(dirname(b));
	if (!sameDirectoryIdentity(da, db)) return false;
	const la = basename(a), lb = basename(b);
	if (la === lb) return true;
	// A case-folding volume carries one plist entry under two case spellings (X.plist vs x.plist): the canon
	// spelling of an existing entry is the name its directory lists, so both spellings fold to it. On a
	// case-sensitive volume each name keeps its own spelling, and a different entry stays refused.
	return process.platform !== "win32" && canonSpelling(`${da}/${la}`) === canonSpelling(`${db}/${lb}`);
};

/** Case-insensitive volumes fold more than toLowerCase does: final sigma U+03C2 and sigma U+03C3 name the same entry. */
export const foldCase = (r: string): string => r.toLowerCase().replace(/\u03c2/g, "\u03c3");
/** The database (including its WAL and shared-memory files: the store runs in WAL mode) must never be one of the daemon's logs, the managed plist, the apply lock file, or a directory install or lock setup creates (or a missing ancestor of one), and the log directory must never be the plist path or below it or reach the managed plist: launchd appends stdout and stderr to the logs, install creates the plist's directory and publishes the plist, lock setup creates the lock directory and file, and creating any of those at a database path or the plist path would strand the daemon or corrupt its data. Missing destinations are compared through their nearest existing ancestors, existing files through the device and inode an open would follow (symlinks included), and the log directory's planned mkdir destinations through their lexical spelling, so a hard link, a symlink, a ".." spelling, or an equivalently spelled path cannot bypass the check. */
/** How a sibling's loaded state is read: `launchctl print gui/UID/LABEL`. Synchronous, and replaceable so a test never queries the real GUI domain. */
export type SiblingQuery = (label: string) => { status: number | null; stdout?: string | null };
/** Labels registered in the user's GUI domain (the `services` block of `launchctl print gui/<uid>`), or undefined when that cannot be read. */
export type LoadedLabelLister = () => string[] | undefined;
/** The service labels from a `launchctl print gui/<uid>` dump, or undefined when the dump cannot be read. */
export const parseLaunchctlServiceLabels = (stdout: string): string[] | undefined => {
	const m = /^[ \t]*services = \{\r?\n([\s\S]*?)^[ \t]*\}/m.exec(stdout);
	if (m === null) return undefined;
	const labels: string[] = [];
	for (const line of m[1]!.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		// <pid> <status> [(token)] <label>: the label is the rest of the line after the status column, spaces
		// included — a label with a space read as its last word would be looked up, missed and treated as absent.
		// A row that cannot be read at all makes the whole listing unclear, never absent.
		const l = /^\s*(?:-|\d+)\s+(?:-|-?\d+|\([^)]*\))(?:\s+\([^)]*\))?\s+(\S.*?)\s*$/.exec(line);
		if (l === null) return undefined;
		labels.push(l[1]!);
	}
	return labels;
};
const launchctlListLabels: LoadedLabelLister = () => {
	const r = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? 0}`], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
	if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
	return parseLaunchctlServiceLabels(r.stdout);
};
/** Whether two files have identical bytes, compared in fixed-size chunks through open descriptors. */
const sameBytes = (a: string, b: string): boolean => {
	// No final symlink and no blocking open, and only regular files are read: a path swapped for a FIFO or a link is a mismatch.
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const fa = openSync(a, flags);
	try {
		const fb = openSync(b, flags);
		try {
			if (!fstatSync(fa).isFile() || !fstatSync(fb).isFile()) return false;
			if (fstatSync(fa).size !== fstatSync(fb).size) return false;
			const ba = Buffer.alloc(1 << 20), bb = Buffer.alloc(1 << 20);
			for (;;) {
				const na = readSync(fa, ba, 0, ba.length, null), nb = readSync(fb, bb, 0, bb.length, null);
				if (na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false;
				if (na === 0) return true;
			}
		} finally { closeSync(fb); }
	} finally { closeSync(fa); }
};
// The timeout alone sends SIGTERM, and a child that does not exit on it would hold the apply lock for good:
// kill it outright at the deadline, like launchctlPrint does.
const launchctlSiblingQuery: SiblingQuery = (label) => spawnSync("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${label}`], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
/** launchd also loads binary property lists. Convert one to XML so its paths can be read; undefined when it cannot be converted. */
export type BinaryPlistReader = (path: string) => string | undefined;
// The timeout alone sends SIGTERM, and a child that does not exit on it would hold the apply lock for good: kill it outright at the deadline, like launchctlSiblingQuery does.
const plutilXml: BinaryPlistReader = (path) => { const r = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", path], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }); return r.status === 0 && typeof r.stdout === "string" && r.stdout.length > 0 ? r.stdout : undefined; };
/** The service-level `arguments = { ... }` block of `launchctl print`: the ProgramArguments the job was loaded with. */
/** A service-level `name = value` line of `launchctl print` (one tab or up to four spaces of indent; nested ones are deeper). */
export const loadedServiceField = (stdout: string, name: string): string | undefined => new RegExp(`^(?:\\t|[ ]{1,4})${name} = (.+)$`, "m").exec(stdout)?.[1]; // verbatim: a path may end in a space
export const loadedServiceArguments = (stdout: string): string[] | undefined => {
	const m = /^(\t|[ ]{1,4})arguments = \{\r?\n([\s\S]*?)^\1\}/m.exec(stdout);
	if (m === null) return undefined;
	const indent = m[1]!;
	// launchctl prints each argument one level deeper than the "arguments =" line: another tab for a tab, the
	// same spaces again for spaces. Remove exactly that: a value may begin with a tab or a space of its own,
	// and only the dump's indentation goes. A line without it is not this dump's argument list: refuse the
	// dump rather than reserve a shortened name.
	const itemIndent = indent === "\t" ? "\t\t" : indent + indent;
	const out: string[] = [];
	for (const l of m[2]!.split(/\r?\n/)) {
		if (l === "") continue; // the split leaves one empty piece for the newline before the closing brace
		if (!l.startsWith(itemIndent)) return undefined;
		out.push(l.slice(itemIndent.length));
	}
	return out;
};
/** The dump HAS an arguments block but a line in it lacks the item indent: the loaded arguments cannot be read. */
export const loadedServiceArgumentsUnreadable = (stdout: string): boolean => /^(\t|[ ]{1,4})arguments = \{\r?\n/m.test(stdout) && loadedServiceArguments(stdout) === undefined;
/** Bun's --cwd flag (before the entry point) moves the process directory before the script runs: Fleet's relative
 * and default --db then resolve against THAT directory, not launchd's WorkingDirectory (bun run --cwd /live ...
 * --db a.db opens /live/a.db). A flag after the entry point is the script's own argument and changes nothing. */
/** Bun's pre-entry options that consume the following token as their value (--cwd included). */
const bunValueOptions = new Set(["--cwd", "--env-file", "--preload", "--import", "--require", "--loader", "--conditions", "--define", "--tsconfig-override", "--user-agent", "--title", "--port", "--jsx", "--jsx-factory", "--jsx-fragment", "--jsx-import-source", "--target", "--packages", "--prefer", "--shell", "--dns-order", "--max-http-requests", "--main-fields", "--public-path", "--server-name", "--eval", "--print", "--origin", "-r", "-C", "-e", "-p", "-u"]);
/** The index after one pre-entry token: an --option=value is one token, an option that takes a separate value consumes the next, a boolean option stands alone. -1 when args[i] is not an option token. */
const bunOptionEnd = (args: string[], i: number): number => {
	const a = args[i]!;
	if (!a.startsWith("-")) return -1;
	if (a.includes("=")) return i + 1;
	return bunValueOptions.has(a) ? Math.min(i + 2, args.length) : i + 1;
};
/** A word launchd expands when EnableGlobbing is on: glob metacharacters, or a leading tilde (launchd globs with GLOB_TILDE, so ~ and ~user expand like a pattern). */
const globExpandable = (a: string): boolean => /[*?[]/.test(a) || a.startsWith("~");
/** The Fleet entry-point names: the source tree's cli.ts and the build's .local/build/cli.js (package.json "build"). */
const isFleetEntryName = (a: string): boolean => a === "cli.ts" || a.endsWith("/cli.ts") || a === "cli.js" || a.endsWith("/cli.js");
export const bunCwdOperand = (args: string[]): string | undefined => {
	let cwd: string | undefined;
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		// The flag's own operand is never the entry point, even when its name ends in /cli.ts (a directory may
		// be called that): skip both the two-token and the = form before looking for the script.
		if (a === "--cwd") { if (i + 1 < args.length) cwd = args[++i]; continue; }
		if (a.startsWith("--cwd=")) { cwd = a.slice("--cwd=".length); continue; }
		// Other pre-entry options are Bun's too: an --env-file value ending in /cli.ts is not the script, and it
		// must not stop the walk before a later --cwd.
		const end = bunOptionEnd(args, i);
		if (end !== -1) { i = end - 1; continue; }
		// The entry point ends Bun's flags: a later --cwd is the script's own argument.
		if (isFleetEntryName(a)) break;
	}
	return cwd;
};
/** Bun's --config=<file> selects the runtime config instead of the checkout's bunfig.toml. Only the = form
 * carries the path: a probe against Bun 1.4.5 shows the separate-token form consumes no value. */
const bunConfigOperand = (args: string[]): string | undefined => {
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		if (a.startsWith("--config=")) return a.slice("--config=".length);
		const end = bunOptionEnd(args, i);
		if (end !== -1) { i = end - 1; continue; }
		if (isFleetEntryName(a)) break; // the entry point ends Bun's flags: a later --config is the script's own
	}
	return undefined;
};
/** The Fleet entry point: the first argument after the executable that names a cli.ts or a built cli.js. A --cwd operand names a directory and is never the entry point. */
const bunEntryOperand = (args: string[]): string | undefined => {
	// Only the FIRST non-option operand after the `run` subcommand is the script: a cli-named argument later
	// in the argv is a script argument, not the entrypoint.
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		if (a === "run") continue; // the subcommand, not the script
		// Skip Bun's pre-entry options (including --cwd and its operand) before testing for the script.
		const end = bunOptionEnd(args, i);
		if (end !== -1) { i = end - 1; continue; }
		return isFleetEntryName(a) ? a : undefined; // the first operand decides; later operands are arguments
	}
	return undefined;
};
/** The script Bun runs: the first operand after the executable that no pre-entry option consumes, whatever its name (unlike bunEntryOperand, which requires a cli name). */
const bunScriptOperand = (args: string[]): string | undefined => {
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		const end = bunOptionEnd(args, i);
		if (end !== -1) { i = end - 1; continue; }
		// `bun run <script>`: the run subcommand is not the script; the operand after it (and its options) is.
		if (a === "run") continue;
		return a;
	}
	return undefined;
};
const isAbsOperand = (p: string): boolean => process.platform === "win32" ? p.startsWith("/") || /^[A-Za-z]:/.test(p) : p.startsWith("/");
/** A non-Fleet sibling's --cwd is reserved only when the executable is Bun BY NAME: the name cannot prove a
 * versioned binary is Bun, so a Fleet daemon's --cwd is always applied instead (see the reservation scans). */
const isBunExe = (exe: string | undefined): boolean => exe !== undefined && /(^|[\\/])bun(?:\.exe)?$/.test(exe);
/** Bun's module-preload options: each names a file Bun loads before the entry point, so it is as corruption-
 * sensitive as the executable and the entry script. Both the separate-value and the = forms count; the entry
 * point ends Bun's flags, so a later one is the script's own argument. */
const bunPreloadOperands = (args: string[]): string[] => {
	const out: string[] = [];
	for (let i = 1; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--preload" || a === "-r" || a === "--import" || a === "--require") { if (i + 1 < args.length) out.push(args[++i]!); continue; }
		const eq = ["--preload=", "--import=", "--require="].find((f) => a.startsWith(f));
		if (eq !== undefined) { out.push(a.slice(eq.length)); continue; }
		const end = bunOptionEnd(args, i);
		if (end !== -1) { i = end - 1; continue; }
		if (isFleetEntryName(a)) break;
	}
	return out;
};
/** Bun's module resolution for an extensionless preload operand tries these extensions (`--preload
 * ./setup` loads ./setup.ts): every file Bun can load for the operand is as corruption-sensitive as the
 * literal spelling, so the whole candidate set joins the protected inventory. An operand that already
 * names an extension loads exactly that file. */
const BUN_PRELOAD_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const bunPreloadCandidates = (resolved: string): string[] =>
	extname(resolved) === "" ? [resolved, ...BUN_PRELOAD_EXTENSIONS.map((e) => `${resolved}${e}`)] : [resolved];
/** The directory Fleet actually starts in: the --cwd operand when present (an absolute one wins; a relative one
 * resolves against the job's working directory). Spelled, not resolved: a jailed caller maps it through the root,
 * a physical caller's base is resolved already. launchd starts a job without WorkingDirectory in /. */
const effBunCwd = (args: string[], wd: string | undefined): string | undefined => {
	const c = bunCwdOperand(args);
	if (c === undefined) return wd;
	// Bun normalizes its --cwd operand (".", "..") BEFORE chdir and without following symlinks: --cwd
	// /state/link/.. enters /state, not the link's target. Fold the operand lexically here; callers then
	// resolve the result through the filesystem, so a plain --cwd /state/link still lands in the target.
	// WorkingDirectory and the log paths keep launchd's kernel order (resolveDest, links first).
	if (isAbsOperand(c)) return process.platform === "win32" ? c : lexicalResolve(c);
	// Bun joins a relative operand with the process working directory (which launchd sets to WorkingDirectory)
	// and normalizes the RESULT: --cwd ../live from /state/team enters /state/live, not /state/team/live.
	return process.platform === "win32" ? `${wd ?? "/"}/${c}` : lexicalResolve(`${wd ?? "/"}/${c}`);
};
/** Spell every existing component of an absolute path the way its directory lists it. A component reached through another
 * volume's case rules (a case-sensitive mount below a case-insensitive parent: `/mnt/FLEET` and `/mnt/Fleet`) is the
 * same entry under two spellings, and a plain string compare cannot tell: matching by device and inode can. A name that the directory
 * lists as written is left alone, so distinct case spellings on a case-sensitive volume stay distinct; components that do not
 * exist yet keep their own spelling. POSIX only. */
export const canonSpelling = (p: string, fs: { lstat: (p: string) => { dev: number | bigint; ino: number | bigint }; readdir: (p: string) => string[] } = { lstat: (x) => lstatSync(x), readdir: (x) => readdirSync(x) }): string => {
	if (process.platform === "win32" || !p.startsWith("/")) return p;
	const out: string[] = [];
	let cur = "";
	let exists = true;
	for (const part0 of p.split("/")) {
		if (part0 === "") continue;
		let part = part0;
		if (exists) {
			const cand = `${cur}/${part}`;
			let st: { dev: number | bigint; ino: number | bigint } | undefined;
			try { st = fs.lstat(cand); } catch { st = undefined; }
			if (st === undefined) exists = false;
			else {
				let names: string[] = [];
				try { names = fs.readdir(cur === "" ? "/" : cur); } catch { /* unreadable: keep the spelling */ }
				if (names.length > 0 && !names.includes(part)) {
					const alt = names.find((n) => foldCase(n.normalize("NFC")) === foldCase(part.normalize("NFC")) && (() => { try { const o = fs.lstat(`${cur}/${n}`); return o.dev === st!.dev && o.ino === st!.ino; } catch { return false; } })());
					if (alt !== undefined) part = alt;
				}
			}
		}
		out.push(part);
		cur = `${cur}/${part}`;
	}
	return `/${out.join("/")}`;
};
/** The nearest existing ancestor of a path: that ancestor's volume decides the name rules for the walk. */
const nearestExistingDir = (p: string): string | undefined => {
	for (let d = p; ;) {
		try { if (statSync(d).isDirectory()) return d; } catch { /* keep walking up */ }
		const parent = dirname(d);
		if (parent === d) return undefined;
		d = parent;
	}
};
/** Whether the volume holding dir folds case, probed read-only: a case-swapped spelling of an existing
 * directory's name reaching the same directory proves folding. A spelling through a MISSING component has
 * no inode to prove it, so missing entries compare under these rules by name, never by identity. */
const volumeFoldsCase = (dir: string | undefined): boolean => {
	if (dir === undefined) return false;
	const base = basename(dir);
	const swapped = base.replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())); // one pass: chained replaces would undo each other and leave an all-lowercase name unchanged
	if (swapped === base) { const parent = dirname(dir); return parent !== dir && volumeFoldsCase(parent); }
	try {
		const a = statSync(dir), b = statSync(join(dirname(dir), swapped));
		return a.dev === b.dev && a.ino === b.ino;
	} catch { return false; }
};
/** The name comparison of the volume holding dir: NFC on darwin, case-folded only when that volume folds
 * case. Never folded or left raw by platform alone. */
const volumeNameNorm = (dir: string): ((s: string) => string) => {
	const folds = volumeFoldsCase(nearestExistingDir(dir));
	return (s) => {
		const r = process.platform === "darwin" ? s.normalize("NFC") : s;
		return folds ? foldCase(r) : r;
	};
};
export const assertDbSeparateFromLogs = (db: string, logDir: string, plistDest?: string, lockFile?: string, mayProbe = false, removingPlist = false, query: SiblingQuery = launchctlSiblingQuery, readBinary: BinaryPlistReader = plutilXml, hooks?: { afterProbeCreate?: (probe: string) => void; readLoaded?: boolean; listLoaded?: LoadedLabelLister; collectStorage?: (files: string[], resultRoots: string[]) => void; lockDestinationsOnly?: boolean; lockChainOnly?: boolean; lstatSync?: typeof lstatSync }): void => {
	// The jail walk's lookups go through the hookable lstat so tests can inject an inspection failure that a
	// mode-000 directory cannot guarantee (root and CAP_DAC_OVERRIDE bypass it).
	const jailResolve = (root: string, pp: string): string => resolveJailed(root, pp, hooks?.lstatSync ?? lstatSync);
	// One preflight pass asks launchd about each listed job once: the answers (and the listing) are reused by the pre-scan and the sibling fallback.
	const usesRealLauncher = query === launchctlSiblingQuery;
	const rawQuery = query;
	const queryCache = new Map<string, ReturnType<SiblingQuery>>();
	query = (label: string) => { let r = queryCache.get(label); if (r === undefined) { r = rawQuery(label); queryCache.set(label, r); } return r; };
	let listCache: { labels: string[] | undefined } | undefined;
	const listOnce = (lister: LoadedLabelLister): string[] | undefined => { if (listCache === undefined) listCache = { labels: lister() }; return listCache.labels; };
	// A missing leaf cannot be resolved itself; resolve the nearest existing ancestor instead, which also
	// normalizes "." and resolves symlinked directories above the missing parts. An existing component that
	// does not resolve to a directory is never realpathed, whether it is the leaf or an ancestor of missing
	// parts: on macOS Bun 1.3.x implements realpathSync as open(O_RDONLY) + F_GETPATH without O_NONBLOCK
	// (Bun 1.4.4 asks getattrlist instead), so realpathing a writerless FIFO named by --log-dir or sitting
	// above the log files would block while the apply lock is held, before the FIFO could be refused. Such
	// a component cannot contain the remaining parts anyway; its resolution is its directory's resolution
	// plus its name. statSync follows symlinks (a symlink to a directory still resolves through realpath)
	// and only reads metadata, so it never blocks; a symlinked file's target is compared through dev/ino.
	// The kernel resolves a path per component: a ".." right of a symlinked component backs out of the link's
	// TARGET, not its name (mkdir "link/../x" with link -> /state/real/child creates /state/real/x), while
	// realpathSync folds ".." lexically against the previous name. Resolve the way the kernel does: lstat each
	// component, splice a symlink's target into the walk, and pop the resolved prefix on "..". Only metadata is
	// read, so no component is ever opened (a writerless FIFO cannot block this walk).
	// APFS is case-insensitive by default: spellings that differ only in case name the same entry, and a
	// spelling through a MISSING component has no inode to prove it (the database at /state/DAEMON.OUT.LOG
	// against the log /state/new/../daemon.out.log while "new" is missing). Probe the volumes the paths live
	// on: if a case-swapped spelling of an existing directory's name reaches the same directory, that volume
	// folds case and every spelling comparison below must fold too. Distinct names on a case-sensitive volume
	// stay valid.
	// The directory's own name is looked up in its PARENT, which can be another volume (a mount point
	// sits on the root volume): probe inside the directory itself too, with a case-swapped child
	// name, so the answer comes from the volume that holds the files. An existing child needs no side effect;
	// an empty directory gets a short-lived probe file when the user can write there.
	const swapCase = (n: string): string => n.replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
	const sameEntry = (a: string, b: string): boolean => { try { const x = lstatSync(a), y = lstatSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; } };
	let probeLeft: string | undefined;
	// undefined: the directory itself could not be probed (unreadable, or no probe file could be created).
	const dirFolds = (dir: string | undefined): boolean | undefined => {
		if (dir === undefined) return false;
		try {
			const names = readdirSync(dir);
			const child = names.find((n) => swapCase(n) !== n);
			if (child !== undefined) {
				// Only one spelling listed: the other name resolves to this entry exactly when the volume folds.
				// Both spellings listed: they can be two hard links to one inode on a case-sensitive volume, and a
				// device/inode match cannot tell that from folding — inconclusive, so fall through to the exclusive
				// probe (or report unknown when no probe may be created).
				if (!names.includes(swapCase(child))) return sameEntry(`${dir}/${child}`, `${dir}/${swapCase(child)}`);
				if (!mayProbe) return undefined;
			}
		} catch { return undefined; }
		if (!mayProbe) return false; // the pre-lock pass never writes: only the locked passes may create a probe file
		// An unguessable name, so no other writer can put a file of its own under it: cleanup then never meets an entry that is not ours
		// and never has to move anything aside. The exclusive open fails rather than reuse an existing entry.
		const probeName = `.gjc-case-probe-${randomBytes(12).toString("hex")}`;
		const probe = `${dir}/${probeName}`;
		let fd: number | undefined;
		let created: { dev: number | bigint; ino: number | bigint } | undefined;
		try {
			fd = openSync(probe, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
			const made = fstatSync(fd);
			created = { dev: made.dev, ino: made.ino };
			hooks?.afterProbeCreate?.(probe);
			return sameEntry(probe, `${dir}/${swapCase(probeName)}`);
		} catch { return undefined; } finally {
			if (fd !== undefined) {
				closeSync(fd);
				// Delete the entry only while it is still the file this call created; a replacement is left alone.
				try {
					const now = lstatSync(probe);
					if (created !== undefined && now.dev === created.dev && now.ino === created.ino) rmSync(probe, { force: true }); // only the probe this check created is removed; a replaced or pre-existing entry stays
					else if (created === undefined) probeLeft = probe; // the creation was never observed: an entry at the probe path is not provably ours, so report it instead of deleting it
				} catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") probeLeft = probe; }
			}
		}
	};
	const dirFoldsCase = (dir: string | undefined): boolean => dirFolds(dir) ?? false;
	const logBase = nearestExistingDir(logDir), dbBase = nearestExistingDir(db);
	// The log directory's own rules decide, like the database's below: a mount point's name is looked up in
	// its parent, which can be a different volume with other rules. Only an inconclusive directory probe
	// falls back to the parent lookup.
	const logFolds = dirFolds(logBase) ?? volumeFoldsCase(logBase);
	// The database's own directory decides: a mount point's name is looked up in its parent, which can be a
	// different volume with other rules. Only a directory that cannot be probed falls back to the parent lookup.
	const dbFolds = dirFolds(dbBase) ?? volumeFoldsCase(dbBase);
	const foldsCase = logFolds || dbFolds;
	if (probeLeft !== undefined) throw new Error(`case_probe_not_removed: ${probeLeft} could not be removed; delete it by hand (it sits in the nearest existing ancestor when the database or log directory does not exist yet)`);
	// APFS (and HFS+) also compare names normalization-insensitively on every volume: NFC and NFD spellings of
	// one name reach the same entry, and a spelling through a missing component has no inode to prove it
	// (APFS_INCOMPAT_NORMALIZATION_INSENSITIVE, Apple File System Reference). Fold to NFC on the target
	// platform; Linux compares bytes, so distinct normalizations stay valid there.
	// Use per-volume case rules: a case-insensitive log volume must not make distinct database names
	// equivalent on a case-sensitive database volume.
	const norm = (s: string): string => {
		let r = process.platform === "darwin" ? s.normalize("NFC") : s;
		if (foldsCase) r = foldCase(r);
		return r;
	};
	const normDb = (s: string): string => {
		let r = canonSpelling(s);
		if (process.platform === "darwin") r = r.normalize("NFC");
		if (dbFolds) r = foldCase(r);
		return r;
	};
	// The plist is published into LaunchAgents, whose volume can fold case even when the database volume does not:
	// compare a sibling database against the plist path under either rule. Read-only: it never creates a probe file.
	const plistFolds = ((): boolean => {
		if (plistDest === undefined) return false;
		const base = nearestExistingDir(dirname(plistDest));
		if (base === undefined) return false;
		try {
			const names = readdirSync(base);
			const child = names.find((n) => swapCase(n) !== n);
			// Read-only, so no exclusive probe exists here: when both spellings are listed they can be two hard
			// links to one inode on a case-sensitive volume — inconclusive, so fall back to the parent lookup.
			if (child !== undefined && !names.includes(swapCase(child))) return sameEntry(`${base}/${child}`, `${base}/${swapCase(child)}`);
		} catch { /* fall back to the parent lookup */ }
		return volumeFoldsCase(base);
	})();
	// The managed plist lives in LaunchAgents, whose lookup rules decide whether names differing only by case are the same entry.
	const normAgents = (s: string): string => { let r = canonSpelling(s); if (process.platform === "darwin") r = r.normalize("NFC"); if (plistFolds) r = foldCase(r); return r; };
	const normPlist = (s: string): string => { let r = canonSpelling(s); if (process.platform === "darwin") r = r.normalize("NFC"); if (dbFolds || plistFolds) r = foldCase(r); return r; };
	const dbReal = resolveDest(db);
	// The store runs in WAL mode (src/store/core.ts): committed data lives in <db>-wal and its index in
	// <db>-shm, so the database's identity is all three files. A log that reaches one of them gets daemon
	// output appended by launchd, and a corrupt WAL can lose committed transactions.
	const dbFiles = [dbReal, `${dbReal}-wal`, `${dbReal}-shm`, `${dbReal}-journal`]; // SQLite's rollback journal when WAL is not active
	const resultsKey = norm(resolveDest(`${db}.results`)); // ResultStore keeps its content-addressed blobs under <db>.results; appending to one breaks every read of it
	// The same root through the on-disk spelling: a mount or directory case alias (a path reached through a
	// case-folding parent while this volume does not fold) names the same entry under another spelling.
	const resultsKeyC = norm(canonSpelling(resolveDest(`${db}.results`)));
	const dbResultsKey = normDb(resolveDest(`${db}.results`)); // the result directory sits on the database volume
	const dbTargets = [db, `${db}-wal`, `${db}-shm`, `${db}-journal`].map((p) => { try { return statSync(p); } catch { return undefined; } }); // what the daemon would open
	const dests: [tag: string, path: string][] = [["log:daemon.out.log", `${logDir}/daemon.out.log`], ["log:daemon.err.log", `${logDir}/daemon.err.log`]]; // the same textual suffixes renderPlist publishes, so the check matches the plist
	if (plistDest !== undefined) dests.push(["plist", plistDest]); // install publishes the plist: the database must not be that file
	if (lockFile !== undefined) dests.push(["apply_lock", lockFile]); // the apply lock is created before this check runs: the database must not be that file either
	const plistReal = plistDest === undefined ? undefined : resolveDest(plistDest);
	const plistTarget = plistDest === undefined ? undefined : (() => { try { return statSync(plistDest); } catch { return undefined; } })();
	for (const [tag, dest] of dests) {
		const destReal = resolveDest(dest);
		// The destination is a file apply creates: the database must neither be that file nor sit below it.
		// Creating the file first would make the database's parent unopenable: the store cannot mkdir through a file.
		const destKey = norm(destReal);
		// Existing ancestors are compared through their on-disk spelling (a mount or directory case alias names the same entry); leaves keep theirs.
		const destKeyC = norm(canonSpelling(destReal));
		if (dbFiles.some((f) => { const k = norm(f), kc = norm(canonSpelling(f)); return k === destKey || k.startsWith(`${destKey}/`) || kc === destKeyC || kc.startsWith(`${destKeyC}/`); })) throw new Error(`db_overlaps_${tag}`);
		if (tag.startsWith("log:") && (destKey === resultsKey || destKey.startsWith(`${resultsKey}/`) || destKeyC === resultsKeyC || destKeyC.startsWith(`${resultsKeyC}/`))) throw new Error(`results_overlaps_${tag}`);
		// lstat would compare the symlink itself; the daemon's and launchd's opens follow it, so compare the entries the opens reach.
		const target = (() => { try { return statSync(dest); } catch { return undefined; } })();
		if (target !== undefined && dbTargets.some((t) => t !== undefined && t.dev === target.dev && t.ino === target.ino)) throw new Error(`db_overlaps_${tag}`);
		// launchd appends to the logs: a log that reaches the managed plist corrupts it, and the next install or
		// uninstall then rejects the appended text. Replacing the plist does not move a symlink's destination.
		if (tag.startsWith("log:") && plistReal !== undefined) {
			if (resolveDest(dest) === plistReal) throw new Error(`log_overlaps_plist:${tag.slice(4)}`);
			if (target !== undefined && plistTarget !== undefined && target.dev === plistTarget.dev && target.ino === plistTarget.ino) throw new Error(`log_overlaps_plist:${tag.slice(4)}`);
		}
		// A log that reaches ANOTHER agent's plist corrupts that agent: launchd appends this agent's output
		// to it, and the appended text makes the plist unreadable to the helper, so a later uninstall of the
		// other agent refuses before stopping it. Scan the same LaunchAgents directory for existing plists.
		if (tag.startsWith("log:") && plistDest !== undefined) {
			const agentsDir = dirname(plistDest);
			let siblings: string[] = [];
			try { siblings = readdirSync(agentsDir).filter((n) => foldCase(n).endsWith(".plist") && !samePlistOrigin(`${agentsDir}/${n}`, plistDest)); } catch (error) {
				// Only ENOENT means "no other plists": a listing failure leaves sibling plists unscanned.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`agents_dir_not_listable:${agentsDir}`);
			}
			for (const sib of siblings) {
				const sibPath = `${agentsDir}/${sib}`;
				const sibReal = resolveDest(sibPath);
				if (resolveDest(dest) === sibReal) throw new Error(`log_overlaps_plist:${tag.slice(4)}`);
				const sibTarget = (() => { try { return statSync(sibPath); } catch { return undefined; } })();
				if (target !== undefined && sibTarget !== undefined && target.dev === sibTarget.dev && target.ino === sibTarget.ino) throw new Error(`log_overlaps_plist:${tag.slice(4)}`);
			}
		}
	}
	// The reverse direction: the new database must not overlap an existing agent's logs. Agent A's empty,
	// writable daemon.err.log can be passed as agent B's --db and pass every preflight above; when A later
	// writes to stderr, launchd appends text to B's SQLite file. Parse each sibling plist for its log paths.
	// Sibling sidecar, result-store, and log paths collected for the planned-mkdir guard below: a log
	// directory created on the way to its destination must not land on any of these sibling paths.
	const sibSidecarPaths: string[] = [];
	const sibResultStorePaths: string[] = [];
	const sibLogPaths: string[] = [];
	const sibWorkDirs = new Set<string>(); // sibling working directories, from the files and the loaded definitions
	const sibWorkDirRaws: string[] = []; // the same directories as SPELLED (unjailed only, plus jail roots, which are host paths): the result-root check needs their symlink hops, which the resolved set no longer shows
	const sibDbSpelled: string[] = []; // sibling database paths as SPELLED (unjailed only): a chain through the proposed result root loses its link to results gc even though the resolved file survives
	const sibLogSpelled: string[] = []; // sibling log destinations as SPELLED (unjailed only): launchd reopens the configured path on every start, and a link hop inside the proposed result root dies with results gc
	const ownStorage: { db: string; files: string[]; results: string }[] = []; // the selected label's previous and loaded databases, for the proposed database's own overlap check
	const prevLogPaths: string[] = []; // the previous plist's own log destinations: reserved against planned directories only (a reinstall may reuse the files)
	if (plistDest !== undefined) {
		const agentsDir = dirname(plistDest);
		let siblings: string[] = [];
		// Exclude the selected plist by filesystem identity, not spelling: on a case-folding volume the
		// directory can list it under another case (X.plist for x.plist), and a spelled compare would scan the
		// agent's own file as a sibling and refuse its database as overlapping itself.
		try { siblings = readdirSync(agentsDir).filter((n) => foldCase(n).endsWith(".plist") && !samePlistOrigin(`${agentsDir}/${n}`, plistDest)); } catch (error) {
			// Only ENOENT means "no other plists": a listing failure leaves sibling plists unscanned.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`agents_dir_not_listable:${agentsDir}`);
		}
		// A job can stay registered after its plist file is gone. Under the same strictness as the loaded-state reads, find the registrations
		// whose plist lives in this directory but is no longer listed, and scan them through a stand-in plist that carries only the Label.
		const virtualPlists = new Map<string, string>();
		// EVERY registration loaded from a plist in this directory, listed on disk or not: a file's Label can have been
		// edited after an earlier load, so several jobs can be running from one file, each with its own destinations.
		const loadedRegsByFile = new Map<string, { label: string; stdout: string }[]>();
		// Registrations loaded from a plist OUTSIDE this directory: no sibling for plist replacement or a
		// job stop, but their loaded log destinations are live across the GUI domain and are reserved below.
		const outsideLoaded: { label: string; stdout: string }[] = [];
		if (mayProbe || (hooks?.readLoaded === true && lockFile !== undefined && !existsSync(lockFile))) {
			const lister = hooks?.listLoaded ?? (usesRealLauncher ? launchctlListLabels : undefined);
			const labels = lister === undefined ? [] : listOnce(lister);
			if (labels === undefined) throw new Error(`sibling_state_unclear:${agentsDir}`);
			const agentsReal = resolveDest(agentsDir);
			for (const label of labels) {
				const pr = query(label);
				if (pr.status === 113) continue; // confirmed absent
				if (pr.status !== 0) throw new Error(`sibling_state_unclear:${label}`);
				const lp = loadedServicePath(pr.stdout ?? "");
				if (lp === undefined) continue;
				const lpReal = resolveDest(lp);
				const name = basename(lpReal);
				const inAgentsDir = sameDirectoryIdentity(dirname(lpReal), agentsReal);
				if (inAgentsDir) { const regs = loadedRegsByFile.get(name) ?? []; regs.push({ label, stdout: pr.stdout ?? "" }); loadedRegsByFile.set(name, regs); }
				// The selected plist's own file is exempt only while the job is loaded from THIS file under the selected label (an ordinary same-database reinstall). A job
				// loaded from that file under another label, after the file was edited, still holds its old database, sidecars and results: reserve them. The same
				// label loaded from ANOTHER directory's file is a different job, and the exemption does not reach it.
				if (inAgentsDir && name === basename(plistDest) && label === basename(plistDest, ".plist")) continue;
				// A registration whose plist lives outside this directory (another home under a command-local HOME
				// override shares the GUI domain) is not scanned as a sibling, but its loaded log destinations stay reserved.
				if (!inAgentsDir) { outsideLoaded.push({ label, stdout: pr.stdout ?? "" }); continue; }
				if (siblings.includes(name)) continue;
				const esc = label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
				virtualPlists.set(name, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${esc}</string></dict></plist>`);
			}
			siblings = [...siblings, ...virtualPlists.keys()];
		}
		const isRel = (p: string) => !p.startsWith("/") && !/^[A-Za-z]:/.test(p);
		// Every destination a sibling (its file or its loaded definition) appends to is reserved against the
		// proposed database, logs, result store and plist. Outside-origin loaded registrations below use it too.
		const reserveSiblingLogEntries = (entries: { path: string; wd: string | undefined; jail?: string }[]): void => {
				for (const { path: sibLogPath, wd: logWd, jail: logJail } of entries) {
					// launchd opens relative log paths after changing to WorkingDirectory. On POSIX only a leading
					// / is absolute; a letter-colon prefix (l:ogs/...) is a relative filename. On Windows a drive
					// letter is absolute. Inside a jail the whole destination resolves under the root instead.
					const sibLogIsRel = process.platform === "win32" ? isRel(sibLogPath) : !sibLogPath.startsWith("/");
					const sibLogAbs = logJail !== undefined ? jailResolve(logJail, sibLogIsRel ? `${logWd ?? ""}/${sibLogPath}` : sibLogPath) : sibLogIsRel ? `${logWd ?? "/"}/${sibLogPath}` : sibLogPath;
					const sibLogReal = logJail !== undefined ? sibLogAbs : resolveDest(sibLogAbs);
					sibLogPaths.push(sibLogReal);
					if (logJail === undefined && process.platform !== "win32") sibLogSpelled.push(sibLogAbs);
					// Two agents appending to one log file make every diagnostic ambiguous: refuse a new log that is the
					// sibling's log by resolved path or, for existing files, by device and inode.
					for (const [ltag, ldest] of dests) {
						// The lock pre-check passes a placeholder log directory that is never created: a sibling log under it is no conflict.
						if (!ltag.startsWith("log:") || removingPlist) continue;
						// Compare on the canonical spelling too: an aliased parent (a path reached through a case-folding
						// parent on a volume that does not fold) names the same file under another spelling.
						const ldReal = resolveDest(ldest);
						const same = norm(ldReal) === norm(sibLogReal) || norm(canonSpelling(ldReal)) === norm(canonSpelling(sibLogReal));
						const a = (() => { try { return statSync(ldest); } catch { return undefined; } })();
						const b = (() => { try { return statSync(sibLogAbs); } catch { return undefined; } })();
						if (same || (a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino)) throw new Error(`log_shared_with_sibling:${sibLogPath}`);
						// A new log file that is an ancestor of the sibling's log path would be created as a regular file where
						// the sibling needs a directory (separator-bounded, so distinct files in one directory stay valid).
						if (norm(sibLogReal).startsWith(`${norm(ldReal)}/`) || norm(canonSpelling(sibLogReal)).startsWith(`${norm(canonSpelling(ldReal))}/`)) throw new Error(`log_overlaps_sibling_log_dir:${sibLogPath}`);
					}
					// Check ancestor in both directions: a database below the sibling's log file collides directly,
					// and a database above it blocks the sibling's log directory when the log is absent.
					if (!hooks?.lockDestinationsOnly && dbFiles.some((f) => { const k = norm(f), kc = norm(canonSpelling(f)), l = norm(sibLogReal), lc = norm(canonSpelling(sibLogReal)); return k === l || k.startsWith(`${l}/`) || l.startsWith(`${k}/`) || kc === lc || kc.startsWith(`${lc}/`) || lc.startsWith(`${kc}/`); })) throw new Error(`db_overlaps_log:${sibLogPath}`);
					// The sibling's log destination must not be the new result directory or below it: the sibling
					// creates a regular file there, and the new daemon then cannot store externalised results.
					{ const k = norm(sibLogReal), kc = norm(canonSpelling(sibLogReal)); if (!hooks?.lockDestinationsOnly && (k === resultsKey || k.startsWith(`${resultsKey}/`) || kc === resultsKeyC || kc.startsWith(`${resultsKeyC}/`))) throw new Error(`results_overlaps_sibling_log:${sibLogPath}`); }
					// A sibling's log destination must not name the managed plist: launchd would append the sibling's
					// output to the plist file, damaging it for the next install or uninstall.
					if (!removingPlist && plistReal !== undefined && (normAgents(sibLogReal) === normAgents(plistReal) || normAgents(sibLogReal).startsWith(`${normAgents(plistReal)}/`))) throw new Error(`sibling_log_overlaps_plist:${sibLogPath}`);
					const sibLogTarget = (() => { try { return statSync(sibLogAbs); } catch { return undefined; } })();
					if (!hooks?.lockDestinationsOnly && sibLogTarget !== undefined && dbTargets.some((t) => t !== undefined && t.dev === sibLogTarget.dev && t.ino === sibLogTarget.ino)) throw new Error(`db_overlaps_log:${sibLogPath}`);
					// Rotated logs: a sibling's log renamed to <path>.<suffix> (e.g., daemon.err.log.1) is still
					// held open by the running sibling. Refuse a database at any such rotated path. Use norm() for
					// case-insensitive filesystems: DAEMON.ERR.LOG.1 names the same file as daemon.err.log.1.
					const sibLogDir = norm(canonSpelling(dirname(sibLogReal)));
					const sibLogBase = norm(basename(sibLogReal));
					if (!hooks?.lockDestinationsOnly) for (const dbFile of dbFiles) {
						const dbDir = norm(canonSpelling(dirname(dbFile)));
						const dbBase = norm(basename(dbFile));
						if (dbDir === sibLogDir && dbBase.startsWith(`${sibLogBase}.`)) throw new Error(`db_overlaps_rotated_log:${dbFile}`);
					}
				}
		};
		// The daemon uses the LAST --db when the argument repeats (src/cli.ts assigns on each occurrence).
		// Shared by a sibling's loaded registration and an outside-origin one below.
		const sibDbFromArgs = (args: string[], wd: string | undefined): string | undefined => {
			if (!(args.some((a) => a === "daemon") && args.some((a) => a === "run"))) return undefined;
			const i = args.lastIndexOf("--db");
			// The default is RELATIVE to the working directory: returning it as a relative path sends it through
			// the relative --db branch, which resolves the physical in-jail working directory first (a ".." or a
			// symlink in WorkingDirectory lands where the process lands). Explicit absolute --db is unchanged.
			if (i >= 0 && i + 1 < args.length) return args[i + 1]!;
			return process.platform === "win32" ? `${wd ?? ""}/.local/fleet.sqlite` : ".local/fleet.sqlite";
		};
		// Reserve a loaded registration's database, SQLite sidecars and result store against the proposed
		// database, result directory and plist. Shared by a sibling's candidates and an outside-origin
		// registration's loaded --db.
		const reserveSiblingDbPaths = (candidates: { path: string; wd: string | undefined; jail?: string }[]): void => {
			for (const { path: sibDbPath, wd: sibDbWd, jail: dbJail } of candidates) {
				// Fleet's CLI resolves --db with path.resolve() (lexical), not the kernel walk. Resolve the
				// sibling's WorkingDirectory first, then apply the same lexical resolution to --db before
				// deriving sidecar and result paths. The process resolves from its PHYSICAL directory: for a
				// jailed sibling that directory is resolved under the root first, so a symlinked working
				// directory and a ".." in --db land where the process lands.
				const sibDbIsRel = process.platform === "win32" ? isRel(sibDbPath) : !sibDbPath.startsWith("/"); // POSIX: only a leading / is absolute
				const sibDbJoined = sibDbIsRel ? join(sibDbWd ?? "/", sibDbPath) : sibDbPath; // launchd starts a job without WorkingDirectory in /
				// Fleet applies path.resolve() to --db: a trailing slash or "." segments do not change the file, so derive every
				// sibling path (sidecars, result store) from the resolved spelling. Win32 keeps its own drive-letter rules.
				let sibDbAbs = process.platform === "win32" ? sibDbJoined : lexicalResolve(sibDbJoined);
				if (dbJail !== undefined && sibDbIsRel && process.platform !== "win32") {
					// The same normalized base resolveJailed walks from: a root of "/" strips to "", and slicing
					// by the UNSTRIPPED length would drop the leading slash and make the path installer-relative.
					const dbJailBase = resolveDest(dbJail).replace(/\/+$/, "");
					const inJailWd = jailResolve(dbJail, sibDbWd ?? "/").slice(dbJailBase.length);
					sibDbAbs = lexicalResolve(`${inJailWd}/${sibDbPath}`); // in-jail absolute: ".." cannot climb past the root
				}
				// A jailed sibling (RootDirectory) runs with its filesystem root moved: its --db, absolute or resolved against
				// the working directory, names a path INSIDE the jail, so the database, sidecars and result store live on the
				// host under the root. Map through the root before reserving or comparing, like the log destinations above.
				// A jailed candidate's every component resolves under the root (resolveJailed): a symlink inside the jail,
				// an absolute target included, is followed from the root, and an uninspectable component refuses the install
				// rather than reserving a guess. For the file's own definition the unjailed spelling is not the sibling's
				// file: the mapping replaces, it does not add.
				const sibDbHost = dbJail === undefined ? sibDbAbs : `${dbJail}${sibDbAbs}`;
				const sibDbReal = dbJail === undefined ? resolveDest(sibDbAbs) : jailResolve(dbJail, sibDbAbs);
				if (dbJail === undefined && process.platform !== "win32") sibDbSpelled.push(sibDbAbs);
				// Result-store conflict: B's database must not be A's result-store path.
				const sibResultsPath = `${sibDbHost}.results`;
				const sibResultsReal = dbJail === undefined ? resolveDest(sibResultsPath) : jailResolve(dbJail, `${sibDbAbs}.results`);
				const sibResultsKey = normDb(sibResultsReal);
				if (!hooks?.lockDestinationsOnly && dbFiles.some((f) => { const k = normDb(f); return k === sibResultsKey || k.startsWith(`${sibResultsKey}/`); })) throw new Error(`db_overlaps_sibling_results:${sibResultsPath}`);
				// Reverse result-store conflict: B's result directory must not land on A's database or sidecars.
				// If B externalises first it creates a directory where A needs a file; if A starts first its file
				// blocks B's result store.
				const sibDbAndSidecars = [sibDbReal, `${sibDbReal}-wal`, `${sibDbReal}-shm`, `${sibDbReal}-journal`];
				sibSidecarPaths.push(...sibDbAndSidecars);
				sibResultStorePaths.push(sibResultsReal);
				if (!hooks?.lockDestinationsOnly) for (const sibFile of sibDbAndSidecars) {
					const sibKey = normDb(sibFile);
					if (dbResultsKey === sibKey || dbResultsKey.startsWith(`${sibKey}/`) || sibKey.startsWith(`${dbResultsKey}/`)) throw new Error(`results_overlaps_sibling_db:${sibFile}`);
				}
				// The plist B publishes must not land on A's database or a sidecar: A cannot open XML as SQLite.
				if (!removingPlist && plistReal !== undefined && sibDbAndSidecars.some((f) => { const k = normPlist(f), pk = normPlist(plistReal); return pk === k || pk.startsWith(`${k}/`) || k.startsWith(`${pk}/`); })) throw new Error(`plist_overlaps_sibling_db:${sibDbHost}`);
				// Sidecar conflict: B's database files must not equal, sit below, or contain A's database or
				// sidecar paths. Equality covers the direct collision; the two startsWith directions cover a
				// store that would create a directory where A needs a file, or a file where A needs a directory.
				if (!hooks?.lockDestinationsOnly) for (const sibFile of sibDbAndSidecars) {
					const sibKey = normDb(sibFile);
					for (const dbFile of dbFiles) {
						const dbKey = normDb(dbFile);
						if (dbKey === sibKey || dbKey.startsWith(`${sibKey}/`) || sibKey.startsWith(`${dbKey}/`)) throw new Error(`db_overlaps_sibling_sidecar:${sibFile}`);
					}
				}
			}
		};
		for (const sib of siblings) {
			const sibPath = `${agentsDir}/${sib}`;
			// Read without blocking on a writerless FIFO; readRegularFileWithMode opens with O_NONBLOCK and
			// verifies the opened descriptor is a regular file before reading.
			let sibContent: string | Buffer;
			try {
				const sibBytes = virtualPlists.has(sib) ? Buffer.from(virtualPlists.get(sib)!) : readRegularFileWithMode(sibPath).bytes;
				if (sibBytes.subarray(0, 6).toString("latin1") === "bplist") {
					// A binary plist hides its log and database paths from the XML scan: convert it, or refuse. The converter
					// reports every failure alike: a file that vanished between the read and the conversion takes the same
					// path as one gone before the read; one still there is genuinely unreadable.
					const converted = readBinary(sibPath);
					if (converted === undefined) { lstatSync(sibPath); throw new Error(`sibling_plist_unreadable:${sib}`); }
					sibContent = converted;
				} else sibContent = sibBytes;
			} catch (e) {
				if ((e as Error).message.startsWith("sibling_plist_unreadable:")) throw e;
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`sibling_plist_unreadable:${sib}`);
				// Listed, then gone before the read: a registration can still hold what the file said. Reserve the cached
				// loaded definition for this origin (its log destinations included), so the SQLite probe that runs after
				// this scan never opens or creates sidecars where the loaded job writes. A registration whose loaded plist
				// no longer resolves back to this file cannot be verified: refuse. Nothing holding it: a vanished file is gone.
				const held = loadedRegsByFile.get(sib);
				if (held === undefined) continue;
				const heldPath = loadedServicePath(held[0]!.stdout);
				if (heldPath === undefined || !samePlistOrigin(heldPath, sibPath)) throw new Error(`sibling_state_unclear:${held[0]!.label}`);
				sibContent = loadedStandIn(held[0]!.label, held[0]!.stdout);
			}
			// Extract StandardOutPath and StandardErrorPath from the plist XML. The regex accepts <string> and
			// <string > (whitespace before the closing bracket). Decode XML entities exactly once: &amp; must
			// be decoded LAST so that &amp;lt; becomes &lt; (the original path), not < (double-decoded).
			let sibRoot = plistRoot(sibContent);
			// A destination that cannot be read is never treated as absent. The lock pre-check of an uninstall scans the plist being removed too, which may well be the broken one.
			if (sibRoot === undefined) {
				if (!removingPlist) throw new Error(`sibling_plist_unreadable:${sib}`);
				// While lock setup is about to create the lock directory, a registered job may still need that path as its database even though its file cannot be
				// parsed: reserve what launchd holds for it through a stand-in that carries only its Label. An existing lock adds no check for other plists.
				const heldLabel = hooks?.readLoaded === true && lockFile !== undefined && !existsSync(lockFile) ? loadedRegsByFile.get(sib)?.[0]?.label : undefined;
				if (heldLabel === undefined) continue;
				const esc = heldLabel.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
				sibRoot = plistRoot(`<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${esc}</string></dict></plist>`);
				if (sibRoot === undefined) continue;
			}
			const decodeXml = (s: string) => s; // the strict parser already decoded each value once
			// A sibling that launchd has loaded from a DIFFERENT plist path still writes to the loaded
			// definition's log destinations. The on-disk plist alone is not sufficient. If the sibling is
			// loaded and the loaded plist path differs from this on-disk path, refuse: the on-disk content
			// does not reflect what the sibling actually uses.
			let sibLabelForErrors = sib;
			const loadedSibs: { args: string[] | undefined; argsUnreadable: boolean; wd: string | undefined; logs: string[]; label: string; rootDir: string | undefined; exe: string | undefined }[] = [];
			const labelMatch = rootStr(sibRoot, "Label", sib);
			// The locked passes treat an unclear answer as a refusal. The read-only lock pre-check does too when lock setup is about to create
			// the lock directory (a registered sibling may need that path as a database file); where nothing would be created, an unclear answer is ignored.
			const strict = mayProbe || (hooks?.readLoaded === true && lockFile !== undefined && !existsSync(lockFile));
			const readLoaded = mayProbe || hooks?.readLoaded === true;
			const appliedLabels = new Set<string>(); // each registration is reserved once, however many paths lead to it
			const applyLoaded = (label: string, stdout: string): void => {
				if (appliedLabels.has(label)) return;
				appliedLabels.add(label);
				// The same pathname does not prove the same content: the plist can be edited without a reload. Reserve what
				// the loaded job will use as well as what the file on disk says.
				const rec: { args: string[] | undefined; argsUnreadable: boolean; wd: string | undefined; logs: string[]; label: string; rootDir: string | undefined; exe: string | undefined } = { args: loadedServiceArguments(stdout), argsUnreadable: loadedServiceArgumentsUnreadable(stdout), wd: undefined, logs: [], label, rootDir: loadedServiceField(stdout, "root directory"), exe: loadedServiceField(stdout, "program") };
				const loadedWdRaw = loadedServiceField(stdout, "working directory");
				for (const field of ["stdout path", "stderr path"]) { const v = loadedServiceField(stdout, field); if (v !== undefined) rec.logs.push(v); }
				rec.wd = loadedWdRaw === undefined ? undefined : process.platform === "win32" ? loadedWdRaw : resolveDest(loadedWdRaw);
				loadedSibs.push(rec);
			};
			if (readLoaded) {
				// A plist whose Label is missing or unreadable here can still be what a registered job was loaded from: it goes straight to the search by plist path.
				const sibLabel = labelMatch !== null ? decodeXml(labelMatch[1]) : sib;
				sibLabelForErrors = sibLabel;
				const printed = labelMatch !== null ? query(sibLabel) : { status: 113, stdout: "" };
				const loadedPath = printed.status === 0 ? loadedServicePath(printed.stdout ?? "") : undefined;
				if (printed.status === 0 && loadedPath === undefined && strict) throw new Error(`sibling_state_unclear:${sibLabel}`);
				const loadedIsSib = printed.status === 0 && loadedPath !== undefined && samePlistOrigin(loadedPath, sibPath);
				if (printed.status === 0 && loadedPath !== undefined && !loadedIsSib && mayProbe) throw new Error(`sibling_plist_changed:${sibLabel}`);
				if (loadedIsSib) {
					applyLoaded(sibLabel, printed.stdout ?? "");
				} else if (printed.status !== 0 && printed.status !== 113 && strict) { // 113 = not in domain (confirmed absence); anything else is unclear
					throw new Error(`sibling_state_unclear:${sibLabel}`);
				} else if (printed.status === 113 && strict) {
					// Nothing is registered under the label the file names now, but the file may have been edited (Label included) after the job was
					// loaded: look for a registration whose plist is this very file. Without a lister (a test query) there is nothing else to find.
					const lister = hooks?.listLoaded ?? (usesRealLauncher ? launchctlListLabels : () => []);
					const labels = listOnce(lister);
					if (labels === undefined) throw new Error(`sibling_state_unclear:${sibLabel}`);
					for (const other of labels) {
						if (other === sibLabel) continue;
						const pr = query(other);
						if (pr.status === 113) continue; // confirmed absent
						if (pr.status !== 0) throw new Error(`sibling_state_unclear:${other}`);
						const lp = loadedServicePath(pr.stdout ?? "");
						if (lp !== undefined && samePlistOrigin(lp, sibPath)) applyLoaded(other, pr.stdout ?? "");
					}
				}
				// The file's Label can have been edited after another job was loaded from this same file, and that job keeps running
				// with its loaded definition while the file now names a different label: reserve the destinations of EVERY registration
				// whose origin is this plist, not just the label the file names now. The pre-scan cached them all (already-applied ones
				// are skipped); a read-only pass cached nothing and finds nothing more.
				for (const reg of loadedRegsByFile.get(sib) ?? []) {
					const regPath = loadedServicePath(reg.stdout);
					if (regPath === undefined || !samePlistOrigin(regPath, sibPath)) continue; // re-pointed elsewhere: it holds nothing of this file
					applyLoaded(reg.label, reg.stdout);
				}
			}
			// Resolve a sibling's WorkingDirectory first: launchd starts the job there, and both log paths
			// and a relative --db resolve against it.
			const wdMatch = rootStr(sibRoot, "WorkingDirectory", sib);
			// launchd chdir()s into WorkingDirectory, and the kernel follows symlinks and ".." there: resolve it the same
			// way once, before any relative path is joined to it. Win32 keeps its own rules.
			const sibWorkDirRaw = wdMatch === null ? undefined : decodeXml(wdMatch[1]);
			const sibWorkDir = sibWorkDirRaw === undefined || process.platform === "win32" ? sibWorkDirRaw : resolveDest(sibWorkDirRaw);
			const outMatch = rootStr(sibRoot, "StandardOutPath", sib);
			const errMatch = rootStr(sibRoot, "StandardErrorPath", sib);
			// A jailed sibling (RootDirectory) opens every log destination inside its root: an absolute path below the
			// root, a relative one below the working directory in the jail. The bare entries reserve what a job loaded
			// before the root was set still writes to; the jailed entries carry the root, and resolveJailed walks every
			// component under it, so a symlink inside the jail is followed from the root, not the host.
			const rootDirMatch = rootStr(sibRoot, "RootDirectory", sib);
			const jailRoot = rootDirMatch === null || process.platform === "win32" ? undefined : normalizeRootDir(rootDirMatch[1]);
			// The jail root itself is a directory the sibling needs on its next start, even when the plist names no
			// working directory or log destinations: a results gc that deletes it strands the sibling. Reserve it
			// like a working directory (jail roots outside the proposed result store stay valid).
			if (jailRoot !== undefined) { sibWorkDirs.add(resolveDest(jailRoot)); sibWorkDirRaws.push(jailRoot); } // the root is a HOST path: its spelled chain's hops face the same results gc as a working directory's
			// The sibling's working directory is a directory the job needs on its next start: reserve it against
			// planned file destinations. A jailed sibling's directory lives under its root (a relative one resolves
			// against it as spelled, like the log destinations); the loaded job's directory is reserved too.
			if (sibWorkDirRaw !== undefined) { sibWorkDirs.add(jailRoot === undefined ? sibWorkDir! : jailResolve(jailRoot, sibWorkDirRaw)); if (jailRoot === undefined) sibWorkDirRaws.push(sibWorkDirRaw); }
			for (const rec of loadedSibs) if (rec.wd !== undefined) { sibWorkDirs.add(rec.wd); if (jailRoot !== undefined) sibWorkDirs.add(jailResolve(jailRoot, rec.wd)); }
			// The directory Bun enters through --cwd is needed on the next start as well: reserve it like the
			// working directory (through the jail root for a jailed sibling). An absolute --cwd needs no base;
			// a relative one resolves against the loaded working directory, so without one it cannot be reserved
			// (the file's directory is reserved from the file below).
			for (const rec of loadedSibs) { if (rec.args === undefined || !((rec.args.includes("daemon") && rec.args.includes("run")) || isBunExe(rec.exe ?? rec.args[0]))) continue; const cwdOp = bunCwdOperand(rec.args); if (cwdOp === undefined || (rec.wd === undefined && !isAbsOperand(cwdOp))) continue; const effDir = effBunCwd(rec.args, rec.wd)!; sibWorkDirs.add(process.platform === "win32" ? effDir : resolveDest(effDir)); if (jailRoot === undefined) sibWorkDirRaws.push(effDir); if (jailRoot !== undefined) sibWorkDirs.add(jailResolve(jailRoot, effDir)); }
			// The loaded job keeps the log destinations it was loaded with, even after an ordinary edit of the plist file: reserve those too.
			// A jailed sibling's own file destinations are reserved inside the root only: a sibling that is absent can
			// start only from the current file, which names the root, so it cannot write to the unjailed path.
			const logEntries: { path: string; wd: string | undefined; jail?: string }[] = [];
			for (const match of [outMatch, errMatch]) if (match !== null) {
				const lp = decodeXml(match[1]);
				if (jailRoot === undefined) logEntries.push({ path: lp, wd: sibWorkDir });
				else logEntries.push({ path: lp, wd: sibWorkDirRaw, jail: jailRoot }); // inside the jail the working directory resolves as spelled
			}
			for (const rec of loadedSibs) for (const lp of rec.logs) {
				if (!logEntries.some((e) => e.path === lp && e.wd === rec.wd && e.jail === undefined)) logEntries.push({ path: lp, wd: rec.wd });
				if (jailRoot !== undefined) logEntries.push({ path: lp, wd: rec.wd, jail: jailRoot });
			}
			reserveSiblingLogEntries(logEntries);
			// Result-store and sidecar conflicts: agent A's database at /state/a.db reserves /state/a.db.results
				// for its ResultStore, and its WAL/SHM/journal sidecars must not be used as another agent's database.
				// Read --db from the parsed ProgramArguments array: collect its <string> values in order (accepting
				// <array> and <array >) and take the value right after "--db", like the plist itself encodes it.
				const argsMatch = rootArr(sibRoot, "ProgramArguments", sib);
				const sibArgs = argsMatch === null ? [] : argsMatch.map((x) => decodeXml(x));
				// launchd expands ProgramArguments glob patterns before EVERY launch when the plist sets EnableGlobbing
				// (launchd.plist.5), and it expands EVERY entry — command, options and operands alike: a glob anywhere can
				// turn into a different command word, a new option, or several words that shift every later position, so
				// no parsed command or operand (an absolute --db included) is stable. Nothing in such a sibling's storage
				// can be reserved: refuse the install. Literal arguments stay accepted, globbing enabled or not.
				const globArgs = (args: string[] | undefined): boolean => args !== undefined && args.some((arg) => globExpandable(arg));
				// The loaded registration keeps the EnableGlobbing state it was loaded with, and launchctl print does
				// not report it: an edit that disables globbing on disk without a reload changes nothing for the
				// running job. A glob in the LOADED arguments is therefore refused whatever the file's flag says.
				if ((rootBool(sibRoot, "EnableGlobbing", sib) === true && globArgs(sibArgs)) || loadedSibs.some((rec) => globArgs(rec.args))) throw new Error(`sibling_db_glob_uncertain:${sibLabelForErrors}`);
				// A jailed sibling with a live registration refuses the install. The plist's RootDirectory describes only
				// the next load; the loaded job keeps the root it was registered with. A RootDirectory-only edit of the
				// file after the load changes none of the other readable fields, but a launchctl print that reports a
				// root directory still proves the jail: reserving under the file's root (or under no root at all, once
				// the file drops the key) would leave the jail's database, sidecars and result store unprotected.
				if ((jailRoot !== undefined && loadedSibs.length > 0) || loadedSibs.some((rec) => rec.rootDir !== undefined)) throw new Error(`sibling_state_unclear:${sibLabelForErrors}`);
				// Only infer Fleet's database defaults for a sibling whose ProgramArguments invokes the Fleet
				// daemon. Two bare tokens are not enough: /bin/echo daemon run never opens .local/fleet.sqlite,
				// and reserving it would refuse a Fleet agent that selects that database. Require a Fleet entry
				// point (argv[0] can be the entry itself when it is cli-named) or a Bun executable.
				const sibProgramM = rootStr(sibRoot, "Program", sib);
				const sibExe = sibProgramM === null ? sibArgs[0] : sibProgramM[1];
				const isFleetDaemon = sibArgs.includes("daemon") && sibArgs.includes("run") && (isFleetEntryName(sibArgs[0] ?? "") || isBunExe(sibExe) || bunEntryOperand(sibArgs) !== undefined);
				// The daemon uses the LAST --db when the argument repeats (src/cli.ts assigns on each occurrence).
				const sibDbIndex = sibArgs.lastIndexOf("--db");
				// The loaded job resolves its own arguments against its own loaded working directory, which an edit of the plist
				// file does not change. A relative loaded database whose working directory cannot be established is refused.
				const sibDbCandidates: { path: string; wd: string | undefined; jail?: string }[] = [];
				// The file's definition runs jailed: its database lives under the root and its working directory resolves as
				// spelled, inside the jail. A loaded registration predates any edit of the file, and launchctl print does not
				// report the root it was registered with, so its storage is reserved under the root AND at the bare spelling:
				// one of the two is what the running job uses. A root that was itself replaced is nowhere on disk any more;
				// an edit that shows in the arguments, working directory or logs is refused above instead.
				// Bun's --cwd moves where the file's relative or default --db lands: reserve the EFFECTIVE directory.
				// The daemon resolves a relative --db from the PHYSICAL directory Bun enters: resolve the effective
				// directory first (a symlinked --cwd included), then fold a ".." in --db lexically from there.
				// A Fleet daemon runs under Bun whatever the executable is named (a versioned bun-1.3 included), so
				// its --cwd always moves where the database lands.
				// Bun joins a relative --cwd with the PHYSICAL working directory and normalizes the result: with
				// WorkingDirectory /state/link (a link to /data/team), --cwd ../live enters /data/live. Resolve the
				// spelled directory first so the fold lands where the process lands. An absolute --cwd ignores the
				// working directory either way.
				// A jailed sibling starts in the physical directory INSIDE its root: resolve the working directory
				// under the root before folding a relative --cwd, so a symlinked in-jail directory backs ".." out of
				// the link's target, where the process lands. An absolute --cwd (or none) never uses the base.
				const sibCwdOp = bunCwdOperand(sibArgs);
				const diskWdBase = process.platform === "win32" || sibWorkDirRaw === undefined || sibCwdOp === undefined || isAbsOperand(sibCwdOp) ? sibWorkDirRaw
					: jailRoot === undefined ? resolveDest(sibWorkDirRaw)
					: jailResolve(jailRoot, sibWorkDirRaw).slice(resolveDest(jailRoot).replace(/\/+$/, "").length) || "/";
				const diskWdRawEff = effBunCwd(sibArgs, diskWdBase);
				const diskWdEff = jailRoot !== undefined || diskWdRawEff === undefined || process.platform === "win32" ? diskWdRawEff : resolveDest(diskWdRawEff);
				const diskDb = !isFleetDaemon ? undefined : sibDbFromArgs(sibArgs, diskWdEff);
				if (diskDb !== undefined) sibDbCandidates.push(jailRoot === undefined ? { path: diskDb, wd: diskWdEff } : { path: diskDb, wd: diskWdEff, jail: jailRoot });
				// The directory Bun enters through --cwd is needed on the next start too: reserve it like the working directory.
				// The --cwd directory itself is reserved for a Fleet daemon (any executable name) and for a sibling
				// whose executable is Bun by name; /bin/echo --cwd <dir> moves nothing and reserves nothing.
				if ((isFleetDaemon || isBunExe(sibExe)) && bunCwdOperand(sibArgs) !== undefined && diskWdRawEff !== undefined) { sibWorkDirs.add(jailRoot === undefined ? diskWdEff! : jailResolve(jailRoot, diskWdRawEff)); if (jailRoot === undefined) sibWorkDirRaws.push(diskWdRawEff); }
				for (const rec of loadedSibs) {
					// A present-but-unreadable arguments block means the loaded database cannot be established: refuse
					// rather than reserve nothing. A job loaded with no arguments block has no database to reserve.
					if (rec.args === undefined) { if (rec.argsUnreadable) throw new Error(`sibling_state_unclear:${rec.label}`); continue; }
					let loadedWd = rec.wd ?? (sibWorkDirRaw === undefined ? undefined : "unknown");
					// The loaded --cwd decides too: an absolute operand establishes the directory even when the loaded
					// working directory is unknown; a relative one cannot be established without it.
					const cwdOp = ((rec.args.includes("daemon") && rec.args.includes("run")) || isBunExe(rec.exe ?? rec.args[0])) ? bunCwdOperand(rec.args) : undefined;
					if (cwdOp !== undefined) {
						// Bun folds the operand lexically first (a ".." never crosses into a symlink's target),
						// then the kernel walk resolves links: state/link/.. enters state, not link's target.
						if (isAbsOperand(cwdOp)) loadedWd = process.platform === "win32" ? cwdOp : lexicalResolve(cwdOp);
						else if (loadedWd !== "unknown") loadedWd = process.platform === "win32" ? `${loadedWd ?? "/"}/${cwdOp}` : lexicalResolve(`${loadedWd ?? "/"}/${cwdOp}`);
					}
					// The daemon resolves a relative --db from the PHYSICAL directory Bun enters: resolve the
					// effective directory (a symlinked --cwd included) before folding any ".." in --db.
					if (loadedWd !== "unknown" && loadedWd !== undefined && process.platform !== "win32") loadedWd = resolveDest(loadedWd);
					// The loaded definition gets the same Fleet test as the file's: an unrelated job that merely
					// carries the tokens (a loaded /bin/echo daemon run) has no Fleet database to reserve.
					const loadedFleet = rec.args.includes("daemon") && rec.args.includes("run") && (isFleetEntryName(rec.args[0] ?? "") || isBunExe(rec.exe ?? rec.args[0]) || bunEntryOperand(rec.args) !== undefined);
					if (loadedFleet && loadedWd === "unknown" && (rec.args.lastIndexOf("--db") < 0 || !rec.args[rec.args.lastIndexOf("--db") + 1]!.startsWith("/"))) throw new Error(`sibling_state_unclear:${sibLabelForErrors}`);
					const loadedDb = !loadedFleet ? undefined : sibDbFromArgs(rec.args, loadedWd === "unknown" ? undefined : loadedWd);
					if (loadedDb === undefined) continue;
					const candWd = loadedWd === "unknown" ? undefined : loadedWd;
					if (!sibDbCandidates.some((c) => c.path === loadedDb && c.wd === candWd && c.jail === undefined)) sibDbCandidates.push({ path: loadedDb, wd: candWd });
				}
				reserveSiblingDbPaths(sibDbCandidates);
		}
		// A registration loaded from a plist outside this directory keeps writing to its loaded stdout and
		// stderr (a command-local HOME override registers another home's agents under the same UID, and the
		// shared apply lock does not move those destinations): a database, log, result store or plist that
		// lands where such a job writes is damaged on its next write. Distinct destinations still pass.
		for (const reg of outsideLoaded) {
			const regWdRaw = loadedServiceField(reg.stdout, "working directory");
			let regWd = regWdRaw === undefined || process.platform === "win32" ? regWdRaw : resolveDest(regWdRaw);
			const regLogs: { path: string; wd: string | undefined }[] = [];
			for (const field of ["stdout path", "stderr path"] as const) {
				const v = loadedServiceField(reg.stdout, field);
				if (v !== undefined) regLogs.push({ path: v, wd: regWd });
			}
			reserveSiblingLogEntries(regLogs);
			// Its loaded working directory is a directory the job needs on its next start, like a local
			// sibling's: reserve it against planned destinations and the proposed result root whatever the
			// command turns out to be (the Fleet filter below decides only the database reservation).
			if (regWd !== undefined) { sibWorkDirs.add(regWd); if (regWdRaw !== undefined) sibWorkDirRaws.push(regWdRaw); }
			// Its loaded database is reserved too: an agent registered under a command-local HOME override
			// keeps its --db live in the same GUI domain, and a database accepted where that file or one of
			// its SQLite sidecars belongs is claimed by two stores at once. The loaded Fleet storage resolver
			// applies exactly as for a sibling's loaded registration; replacing plists or stopping jobs still
			// requires the origin check above.
			const regArgs = loadedServiceArguments(reg.stdout);
			if (regArgs === undefined) { if (loadedServiceArgumentsUnreadable(reg.stdout)) throw new Error(`sibling_state_unclear:${reg.label}`); continue; }
			const regExe = loadedServiceField(reg.stdout, "program");
			const regFleet = regArgs.includes("daemon") && regArgs.includes("run") && (isFleetEntryName(regArgs[0] ?? "") || isBunExe(regExe ?? regArgs[0]) || bunEntryOperand(regArgs) !== undefined);
			if (!regFleet) continue;
			// A jailed registration resolves its database under its root, and a print reports only the current
			// definition's root: refuse rather than reserve a guess, like a jailed sibling with a live registration.
			if (loadedServiceField(reg.stdout, "root directory") !== undefined && process.platform !== "win32") throw new Error(`sibling_state_unclear:${reg.label}`);
			// Bun's --cwd moves where a relative or default --db lands: fold an absolute operand outright, a
			// relative one against the loaded working directory, as for a sibling's loaded registration.
			const regCwdOp = bunCwdOperand(regArgs);
			if (regCwdOp !== undefined) {
				if (isAbsOperand(regCwdOp)) regWd = process.platform === "win32" ? regCwdOp : lexicalResolve(regCwdOp);
				else if (regWd !== undefined) regWd = process.platform === "win32" ? `${regWd}/${regCwdOp}` : lexicalResolve(`${regWd}/${regCwdOp}`);
			}
			if (regWd !== undefined && process.platform !== "win32") regWd = resolveDest(regWd);
			const regDbIdx = regArgs.lastIndexOf("--db");
			const regDbAbs = regDbIdx >= 0 && regDbIdx + 1 < regArgs.length && (process.platform === "win32" ? !isRel(regArgs[regDbIdx + 1]!) : regArgs[regDbIdx + 1]!.startsWith("/"));
			if (regWd === undefined && !regDbAbs) throw new Error(`sibling_state_unclear:${reg.label}`); // a relative or default database whose working directory is unknown cannot be reserved
			const regDb = sibDbFromArgs(regArgs, regWd);
			if (regDb === undefined) continue;
			reserveSiblingDbPaths([{ path: regDb, wd: regWd }]);
		}
	}
	// A reinstall under the same label stops the old job first, but its database, sidecars and result store stay where they are: the new
	// log destinations must not reach them either (a log that is a symlink to the old database would get startup output appended to it).
	// Only the log-destination and planned-directory guards use these paths, so reinstalling with the same database and separate logs still works.
	if (plistDest !== undefined && !removingPlist) {
		try {
			const bytes = readRegularFileWithMode(plistDest).bytes;
			const prevXml = bytes.subarray(0, 6).toString("latin1") === "bplist" ? readBinary(plistDest) : bytes;
			const prevRoot = prevXml === undefined ? undefined : plistRoot(prevXml);
			const prevArgsRaw = prevRoot === undefined ? null : rootArr(prevRoot, "ProgramArguments", "previous");
			if (prevXml !== undefined && prevRoot !== undefined && prevArgsRaw !== null) {
				const un = (x: string) => x; // already decoded by the strict parser
				const prevArgs = prevArgsRaw.map(un);
				// EnableGlobbing expands every entry (see the sibling scan): a glob anywhere in the previous plist's
				// arguments makes its command and operands unstable, so its storage cannot be reserved. Refuse before
				// classifying the job.
				if (rootBool(prevRoot, "EnableGlobbing", "previous") === true && prevArgs.some((arg) => globExpandable(arg))) throw new Error(`previous_db_glob_uncertain:${basename(plistDest, ".plist")}`);
				if (prevArgs.includes("daemon") && prevArgs.includes("run")) {
					const wdRaw = rootStr(prevRoot, "WorkingDirectory", "previous");
					// A previous RootDirectory moved the old job's filesystem root: its database, sidecars, result store
					// and log destinations lived under the root, so map them through it like a sibling's before reserving
					// them. A relative --db resolved against the PHYSICAL in-jail working directory first.
					const prevRootDir = rootStr(prevRoot, "RootDirectory", "previous");
					const prevJail = prevRootDir === null || process.platform === "win32" ? undefined : normalizeRootDir(prevRootDir[1]);
					let prevWdRaw = wdRaw === null ? undefined : un(wdRaw[1]);
					let prevWd = prevJail !== undefined ? prevWdRaw : (prevWdRaw === undefined ? undefined : (process.platform === "win32" ? prevWdRaw : resolveDest(prevWdRaw)));
					// launchd opens the log destinations from its WorkingDirectory; Bun's --cwd moves only where the
					// database resolves. Keep the launchd directory for the log loop below.
					const prevLogWdRaw = prevWdRaw, prevLogWd = prevWd;
					// Bun's --cwd moved the old job's directory before Fleet opened its database: the previous
					// relative or default --db resolved against it, not launchd's WorkingDirectory.
					const prevCwdOp = bunCwdOperand(prevArgs);
					if (prevCwdOp !== undefined) {
						// Bun joins a relative --cwd with the PHYSICAL working directory and normalizes the result, exactly
						// like the sibling scan: with WorkingDirectory /state/link (a link to /data/team), --cwd ../live
						// enters /data/live. Resolve the spelled directory first so the fold lands where the process
						// landed. An absolute --cwd ignores the base. A jailed job starts in the physical directory INSIDE
						// its root: resolve the working directory under the root first, so a symlinked in-jail directory
						// backs ".." out of the link's target (skipped for an absolute operand, which never uses the base).
						const prevCwdBase = process.platform === "win32" || prevWdRaw === undefined || isAbsOperand(prevCwdOp) ? prevWdRaw
							: prevJail === undefined ? resolveDest(prevWdRaw)
							: jailResolve(prevJail, prevWdRaw).slice(resolveDest(prevJail).replace(/\/+$/, "").length) || "/";
						prevWdRaw = effBunCwd(prevArgs, prevCwdBase);
						prevWd = prevJail !== undefined ? prevWdRaw : (prevWdRaw === undefined ? undefined : (process.platform === "win32" ? prevWdRaw : resolveDest(prevWdRaw)));
					}
					const i = prevArgs.lastIndexOf("--db");
					// The default is relative to the working directory (see the sibling scan): it takes the relative
					// branch so a jailed working directory resolves physically inside the root first.
					const prevDb = i >= 0 && i + 1 < prevArgs.length ? prevArgs[i + 1]! : (process.platform === "win32" ? `${prevWd ?? ""}/.local/fleet.sqlite` : ".local/fleet.sqlite");
					let prevReal: string;
					let prevResults: string;
					if (prevJail !== undefined && process.platform !== "win32") {
						let prevAbsJ: string;
						if (prevDb.startsWith("/")) prevAbsJ = lexicalResolve(prevDb);
						else {
							const base = resolveDest(prevJail).replace(/\/+$/, ""); // the same normalized base resolveJailed walks from
							const inJailWd = jailResolve(prevJail, prevWdRaw ?? "/").slice(base.length);
							prevAbsJ = lexicalResolve(`${inJailWd}/${prevDb}`); // in-jail absolute: ".." cannot climb past the root
						}
						prevReal = jailResolve(prevJail, prevAbsJ);
						prevResults = jailResolve(prevJail, `${prevAbsJ}.results`);
					} else {
						const prevAbs = process.platform === "win32" || prevDb.startsWith("/") ? prevDb : join(prevWd ?? "/", prevDb);
						prevReal = resolveDest(process.platform === "win32" ? prevAbs : lexicalResolve(prevAbs));
						prevResults = resolveDest(`${prevReal}.results`);
					}
					sibSidecarPaths.push(prevReal, `${prevReal}-wal`, `${prevReal}-shm`, `${prevReal}-journal`);
					sibResultStorePaths.push(prevResults);
					ownStorage.push({ db: prevReal, files: [`${prevReal}-wal`, `${prevReal}-shm`, `${prevReal}-journal`], results: prevResults });
					for (const key of ["StandardOutPath", "StandardErrorPath"]) {
						const lm = rootStr(prevRoot, key, "previous");
						if (lm === null) continue;
						const lpath = un(lm[1]);
						if (prevJail !== undefined && process.platform !== "win32") {
							prevLogPaths.push(jailResolve(prevJail, lpath.startsWith("/") ? lpath : `${prevLogWdRaw ?? ""}/${lpath}`));
						} else {
							const labs = process.platform === "win32" ? lpath : lpath.startsWith("/") ? lpath : `${prevLogWd ?? "/"}/${lpath}`;
							prevLogPaths.push(resolveDest(labs)); // not lexicalResolve first: a ".." right of a symlinked component backs out of the link's target
						}
					}
				}
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("previous_db_glob_uncertain:")) throw error;
			/* no previous plist, or one that cannot be read: nothing of the old configuration to protect */
		}
	}
	// The selected label's LOADED job keeps the database it was loaded with, even when the plist file on disk names another: reserve it too.
	if (plistDest !== undefined && !removingPlist && mayProbe) {
		const printed = query(basename(plistDest, ".plist"));
		if (printed.status !== 0 && printed.status !== 113) throw new Error(`sibling_state_unclear:${basename(plistDest, ".plist")}`);
		if (printed.status === 0) {
			const lp = loadedServicePath(printed.stdout ?? "");
			if (lp === undefined) throw new Error(`sibling_state_unclear:${basename(plistDest, ".plist")}`);
			if (!samePlistOrigin(lp, plistDest)) throw new Error(`sibling_plist_changed:${basename(plistDest, ".plist")}`); // a foreign job holds this label: refuse before any log directory exists
			// The loaded job runs in a jail: its database and sidecars live under the reported root, so the bare
			// spellings reserve nothing, and letting log setup create directories at them plants paths a later
			// refusal does not remove. Refuse first, like the sibling branch does for a reported loaded jail.
			if (loadedServiceField(printed.stdout ?? "", "root directory") !== undefined) throw new Error(`sibling_state_unclear:${basename(plistDest, ".plist")}`);
			{
				const lArgs = loadedServiceArguments(printed.stdout ?? "");
				// A present-but-unreadable arguments block leaves this label's loaded database unestablished: refuse.
				if (lArgs === undefined && loadedServiceArgumentsUnreadable(printed.stdout ?? "")) throw new Error(`sibling_state_unclear:${basename(plistDest, ".plist")}`);
				const lWdRaw = loadedServiceField(printed.stdout ?? "", "working directory");
				// The loaded EnableGlobbing state is unreadable: a glob anywhere in the loaded arguments may still be
				// expanded by the registration, making its command and operands unstable — refuse before classifying.
				if (lArgs !== undefined && lArgs.some((arg) => globExpandable(arg))) throw new Error(`previous_db_glob_uncertain:${basename(plistDest, ".plist")}`);
				if (lArgs !== undefined && lArgs.includes("daemon") && lArgs.includes("run")) {
					const lWd = lWdRaw === undefined ? undefined : process.platform === "win32" ? lWdRaw : resolveDest(lWdRaw);
					// Bun's --cwd moves where the loaded job's relative or default --db lands. The daemon resolves a
					// relative --db from the PHYSICAL directory Bun enters: resolve it (a symlinked --cwd included)
					// before folding any ".." in --db.
					const lWdEff0 = effBunCwd(lArgs, lWd);
					const lWdEff = lWdEff0 === undefined || process.platform === "win32" ? lWdEff0 : resolveDest(lWdEff0);
					const i = lArgs.lastIndexOf("--db");
					const lDb = i >= 0 && i + 1 < lArgs.length ? lArgs[i + 1]! : `${lWdEff ?? ""}/.local/fleet.sqlite`;
					const lAbs = process.platform === "win32" || lDb.startsWith("/") ? lDb : join(lWdEff ?? "/", lDb);
					const lReal = resolveDest(process.platform === "win32" ? lAbs : lexicalResolve(lAbs));
					sibSidecarPaths.push(lReal, `${lReal}-wal`, `${lReal}-shm`, `${lReal}-journal`);
					sibResultStorePaths.push(resolveDest(`${lReal}.results`));
					ownStorage.push({ db: lReal, files: [`${lReal}-wal`, `${lReal}-shm`, `${lReal}-journal`], results: resolveDest(`${lReal}.results`) });
					// The loaded job keeps the log destinations it was loaded with, even after the plist file was edited: reserve them against planned directories.
					for (const field of ["stdout path", "stderr path"]) {
						const v = loadedServiceField(printed.stdout ?? "", field);
						if (v === undefined) continue;
						const vAbs = process.platform === "win32" || v.startsWith("/") ? v : `${lWd ?? "/"}/${v}`;
						prevLogPaths.push(resolveDest(vAbs));
					}
				}
			}
		}
	}
	// A sibling's WorkingDirectory is a directory that job needs on its next start: a planned FILE at that path, or
	// above it where the file would block creating the directory, strands the sibling. A file inside the working
	// directory conflicts with nothing, and a directory creation at the path stays valid.
	if (sibWorkDirs.size > 0) {
		const wdKeys = [...sibWorkDirs].map((wd) => norm(canonSpelling(resolveDest(wd))));
		const fileDests: [tag: string, path: string][] = [...dests];
		if (!hooks?.lockDestinationsOnly) for (const f of dbFiles) fileDests.push(["db", f]);
		for (const [tag, f] of fileDests) {
			if ((tag.startsWith("log:") || tag === "plist") && (removingPlist || hooks?.lockDestinationsOnly)) continue; // the lock pre-check's placeholders are never created
			const k = norm(canonSpelling(resolveDest(f)));
			if (wdKeys.some((wk) => k === wk || wk.startsWith(`${k}/`))) throw new Error(`dest_blocks_sibling_workdir:${f}`);
		}
	}
	// A working directory inside the proposed result root dies with the next results gc: reserve it against the
	// root too. Working directories outside the root, and ordinary files inside them, stay valid.
	if (!removingPlist && !hooks?.lockDestinationsOnly) {
		const wdInRoot = [...sibWorkDirs].find((wd) => { const wk = norm(canonSpelling(resolveDest(wd))); return wk === resultsKey || wk.startsWith(`${resultsKey}/`) || wk === resultsKeyC || wk.startsWith(`${resultsKeyC}/`); });
		if (wdInRoot !== undefined) throw new Error(`results_contains_sibling_workdir:${wdInRoot}`);
		// The resolved directory is only where the chain ENDS: a WorkingDirectory that reaches it through a
		// symlink hop inside the proposed result root keeps its destination across results gc, but launchd can
		// no longer enter it through the configured path once gc deletes the link. Check the spelled chains'
		// hops against the same root; chains staying outside stay valid.
		if (process.platform !== "win32") {
			for (const wd of sibWorkDirRaws) {
				const wdChain = resolveKernelChain(wd);
				if (wdChain.hops.length >= 40) throw new Error(`sibling_workdir_chain_unresolved:${wd}`);
				const hopInRoot = wdChain.hops.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (hopInRoot !== undefined) throw new Error(`results_contains_sibling_workdir_link:${hopInRoot}`);
				const wdTransit = wdChain.traversed.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (wdTransit !== undefined) throw new Error(`results_contains_sibling_workdir_transit:${wdTransit}`);
			}
			// A sibling's SPELLED database path is exposed the same way: its resolved file survives results gc,
			// but a link hop inside the proposed result root is deleted, and the sibling cannot reopen its
			// database through the configured path on its next start.
			for (const sp of sibDbSpelled) {
				const spChain = resolveKernelChain(sp);
				if (spChain.hops.length >= 40) throw new Error(`sibling_db_chain_unresolved:${sp}`);
				const hopInRoot = spChain.hops.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (hopInRoot !== undefined) throw new Error(`results_contains_sibling_db_link:${hopInRoot}`);
				const spTransit = spChain.traversed.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (spTransit !== undefined) throw new Error(`results_contains_sibling_db_transit:${spTransit}`);
			}
			// A sibling's SPELLED log destination is exposed the same way: the file survives results gc, but a
			// link hop inside the proposed result root is deleted and launchd cannot reopen the log through the
			// configured path when the sibling starts. Chains staying outside the root stay valid.
			for (const lp of sibLogSpelled) {
				const lpChain = resolveKernelChain(lp);
				if (lpChain.hops.length >= 40) throw new Error(`sibling_log_chain_unresolved:${lp}`);
				const hopInRoot = lpChain.hops.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (hopInRoot !== undefined) throw new Error(`results_contains_sibling_log_link:${hopInRoot}`);
				const lpTransit = lpChain.traversed.find((h) => { const hk = norm(canonSpelling(h)); return hk === resultsKey || hk.startsWith(`${resultsKey}/`) || hk === resultsKeyC || hk.startsWith(`${resultsKeyC}/`); });
				if (lpTransit !== undefined) throw new Error(`results_contains_sibling_log_transit:${lpTransit}`);
			}
		}
	}
	// The proposed database (or one of its sidecars) must not be a sidecar slot or result path of the database this label ran before: the old agent
	// reopening its database would find another file where SQLite expects its WAL. The same database is fine.
	for (const o of ownStorage) {
		if (norm(canonSpelling(dbReal)) === norm(canonSpelling(o.db))) continue;
		const mainKey = norm(canonSpelling(o.db)); // a proposed WAL/SHM/journal path (or anything below it) on the previous main file would make SQLite reuse that file
		const slots = new Set(o.files.map((f) => norm(canonSpelling(f))));
		const rk = norm(canonSpelling(o.results));
		const nrk = norm(canonSpelling(`${dbReal}.results`)); // the proposed result directory: gc deletes whole digest directories below it
		const oldKeys = [o.db, ...o.files].map((f) => norm(canonSpelling(f)));
		const newKeys = dbFiles.map((f) => norm(canonSpelling(f)));
		if (oldKeys.some((k) => k === nrk || k.startsWith(`${nrk}/`))) throw new Error(`results_overlaps_previous_db:${o.db}`);
		if (oldKeys.some((k) => newKeys.some((n) => k.startsWith(`${n}/`)))) throw new Error(`db_above_previous_storage:${o.db}`); // the new file would sit where the old database needs a directory
		if (dbFiles.some((f) => { const k = norm(canonSpelling(f)); return k === mainKey || k.startsWith(`${mainKey}/`) || slots.has(k) || [...slots].some((sl) => k.startsWith(`${sl}/`)) || k === rk || k.startsWith(`${rk}/`); })) throw new Error(`db_overlaps_previous_storage:${o.db}`);
	}
	// The configured --db reaches its file through a symlink chain, and the resolved-location checks above see only
	// where the chain ENDS. A chain that passes through a sibling's reserved result root still resolves outside it:
	// the next results gc of that sibling deletes the digest directory holding the link, and this daemon cannot reopen
	// its database. resolveKernelChain follows each link the way the kernel does and reports every hop, so a link FILE
	// inside a reserved root refuses even when the chain's destination lies outside; chains staying outside stay valid.
	if (process.platform !== "win32" && (!hooks?.lockDestinationsOnly || lockFile !== undefined)) {
		// The database's own result root is checked the same way: results gc removes unreferenced digest
		// directories, so a chain hop inside one is deleted by the next `results gc --apply` even when no
		// sibling reserves anything, and the daemon cannot reopen its database on restart.
		const rootKeys = new Set([...sibResultStorePaths, resolveDest(`${db}.results`)].map((r) => normDb(r)));
		const inRoot = (p: string): boolean => { const k = normDb(p); return [...rootKeys].some((rk) => k === rk || k.startsWith(`${rk}/`)); };
		if (!hooks?.lockDestinationsOnly) {
			const chain = resolveKernelChain(db);
			// The helper stops following links at the kernel's 40-link bound without an error: a chain there is half-followed.
			if (chain.hops.length >= 40) throw new Error(`db_chain_unresolved:${db}`);
			for (const hop of chain.hops) if (inRoot(hop)) throw new Error(`db_chain_through_sibling_results:${hop}`);
			// The configured log directory is exposed the same way: a symlink anywhere in its resolution chain that
			// lives in a reserved result root is deleted by the next results gc, and launchd cannot reopen the logs on
			// restart. Chains staying outside stay valid.
			const logChain = resolveKernelChain(logDir);
			if (logChain.hops.length >= 40) throw new Error(`log_chain_unresolved:${logDir}`);
			for (const hop of logChain.hops) if (inRoot(hop)) throw new Error(`log_chain_through_sibling_results:${hop}`);
		}
		// The apply lock is exposed the same way, for install and for uninstall's lock-only precheck alike: results
		// gc removes unreferenced entries under a result root, and a lock file it deletes mid-apply lets a second
		// apply lock a fresh file and run alongside the first (a HOME inside the result store would place it there).
		if (lockFile !== undefined) {
			const lockChain = resolveKernelChain(lockFile);
			if (lockChain.hops.length >= 40) throw new Error(`apply_lock_chain_unresolved:${lockFile}`);
			if (inRoot(lockChain.dest)) throw new Error(`apply_lock_chain_through_results:${lockChain.dest}`);
			for (const hop of lockChain.hops) if (inRoot(hop)) throw new Error(`apply_lock_chain_through_results:${hop}`);
		}
	}
	// The caller can hold the sibling storage paths against the log files themselves (device and inode of the opened descriptor).
	hooks?.collectStorage?.([...sibSidecarPaths], [...sibResultStorePaths]);
	// The log directory must not be a database file's path or below it: creating it would make the file a directory.
	const logDirReal = resolveDest(logDir);
	const logDirKey = norm(logDirReal);
	if (dbFiles.some((f) => { const k = norm(f); return logDirKey === k || logDirKey.startsWith(`${k}/`); })) throw new Error("db_overlaps_log_dir");
	// ensureDirWritable creates the missing components of logDir top-down, and a ".." spelling can make one of
	// them a database file's path (logDir = "/state/fleet.db/../logs" creates /state/fleet.db as a directory).
	// Compare every planned mkdir destination before any of them is created. A ".." that passes only through
	// existing directories plans no such creation and stays valid.
	{
		// mkdir passes each path to the syscall unnormalized, which resolves ".." per component: a ".." right of a
		// symlinked component backs out of the symlink's TARGET, not its name ("/state/alias/../x" with alias ->
		// /state/real/child reaches /state/real/x, never /state/x). So keep every planned destination in its raw
		// spelling and compare it three ways: raw, its lexical fold, and its resolution through existing ancestors.
		const planned: string[] = [];
		for (let d = logDir; ;) {
			let exists = true;
			try { statSync(d); } catch { exists = false; }
			if (exists) break;
			planned.push(d);
			const parent = dirname(d);
			if (parent === d) break;
			d = parent;
		}
		// Existing ancestors are compared through their spelling on disk (a case alias of a mount or directory names the same entry), the
		// leaf keeps its own spelling, so distinct names on a case-sensitive volume stay distinct.
		const normC = (x: string): string => norm(canonSpelling(x));
		const dbSpellings = new Set([...dbFiles, join(db), `${join(db)}-wal`, `${join(db)}-shm`].map(normC));
		// On POSIX only the kernel-resolved form is what creation reaches: the lexical fold can name a directory
		// the syscall never touches (a ".." right of a symlink), and refusing that spelling would reject a valid
		// install. On Windows the Win32 layer folds ".." lexically, so there the folded spelling IS what creation
		// reaches and all three forms are compared.
		const reaches = (spellings: Set<string>, p: string) =>
			process.platform === "win32"
				? spellings.has(normC(p)) || spellings.has(normC(join(p))) || spellings.has(normC(resolveDest(p)))
				: spellings.has(normC(resolveDest(p)));
		for (const p of planned) if (reaches(dbSpellings, p)) throw new Error("db_overlaps_log_dir");
		// A planned directory on a sibling's WAL, SHM, journal, result-store, or log path would be created as
		// a directory, blocking the sibling from opening its sidecar, storing results, or writing its log.
		const sibSpellings = new Set([...sibSidecarPaths, ...sibResultStorePaths, ...sibLogPaths, ...prevLogPaths].map(normC));
		for (const p of planned) if (reaches(sibSpellings, p)) throw new Error("log_dir_overlaps_sibling_sidecar");
		// The two log files themselves: checkLogFiles creates each as a regular file. A planned directory on a log
		// slot ("--log-dir /state/logs/daemon.out.log/.." plans daemon.out.log as a directory) would collide with it,
		// and a log file that is an ancestor of a sibling's database, sidecar or result directory would sit where the
		// sibling needs a directory. Separate files in the same directory stay valid.
		const logSlots = new Set(["daemon.out.log", "daemon.err.log"].map((n) => normC(resolveDest(`${logDir}/${n}`))));
		for (const p of planned) if (reaches(logSlots, p)) throw new Error("log_dir_overlaps_log_file");
		// An existing log file that is one of a sibling's SQLite files (a hard link, or another spelling of the path).
		for (const n of ["daemon.out.log", "daemon.err.log"]) {
			const logStat = (() => { try { return statSync(`${logDir}/${n}`); } catch { return undefined; } })();
			if (logStat === undefined) continue;
			for (const f of sibSidecarPaths) {
				const st = (() => { try { return statSync(f); } catch { return undefined; } })();
				if (st !== undefined && st.dev === logStat.dev && st.ino === logStat.ino) throw new Error(`log_file_overlaps_sibling_storage:${basename(f)}`);
			}
		}
		for (const slot of logSlots) for (const f of [...sibSidecarPaths, ...sibResultStorePaths]) if (normC(f) === slot || normC(f).startsWith(`${slot}/`)) throw new Error(`log_file_overlaps_sibling_storage:${basename(f)}`);
		// A planned directory inside the result store (a digest directory reached through ".." spellings) would be
		// created empty, and ResultStore.put then skips publishing that digest and fails for good.
		{ const rk = normC(resultsKey); for (const p of planned) { const k = normC(resolveDest(p)); if (k === rk || k.startsWith(`${rk}/`)) throw new Error("log_dir_overlaps_results"); } }
		// A lexical ".." does not spare the components it cancels: the kernel resolves the spelled log path
		// left to right on every start, so /state/fleet.db.results/H/../../logs still needs the digest
		// directory H, and results gc removes an unreferenced one. Walk the configured directory in kernel
		// order and refuse a spelling that enters a result-root entry a later ".." backs out of. The root
		// itself stays valid (gc keeps it while the database lives), and a log directory that lives under
		// an entry keeps depending on it, which the chain and planned-creation checks above already refuse.
		if (process.platform !== "win32" && !hooks?.lockDestinationsOnly) {
			const walkRoots = [...new Set([...sibResultStorePaths, resolveDest(`${db}.results`)].map((r) => normDb(r)))];
			const finalKey = normDb(resolveKernelChain(logDir).dest);
			let walked = "/";
			for (const seg of logDir.split("/")) {
				if (seg === "" || seg === ".") continue;
				if (seg === "..") { walked = dirname(walked); continue; }
				walked = resolveKernelChain(walked === "/" ? `/${seg}` : `${walked}/${seg}`).dest;
				const wk = normDb(walked);
				if (walkRoots.some((rk) => wk.startsWith(`${rk}/`)) && !(finalKey === wk || finalKey.startsWith(`${wk}/`))) throw new Error(`log_dir_through_sibling_results:${walked}`);
			}
		}
		// The same holds for a sibling's result store: a planned directory at or below its root (separator-bounded, so a neighbour
		// such as <db>.results-archive stays valid) would be created before the sibling stores the digest it names.
		for (const p of planned) { const k = normC(resolveDest(p)); for (const r of sibResultStorePaths) { const rk = normC(r); if (k === rk || k.startsWith(`${rk}/`)) throw new Error("log_dir_overlaps_sibling_results"); } }
		if (plistDest !== undefined && plistReal !== undefined) {
			// A ".." spelling can also route the walk through the managed plist's own path
			// ("$LaunchAgents/x.plist/../logs"): mkdir would create the plist path as a directory, which every
			// later install then rejects as target_not_regular_file. Refuse before anything is created.
			const plistSpellings = new Set([plistReal, join(plistDest)].map(normC));
			for (const p of planned) if (reaches(plistSpellings, p)) throw new Error("log_dir_overlaps_plist");
			// The guard above protects only the selected label's slot. A log directory at or below ANOTHER label's
			// absent plist pathname ("$LaunchAgents/com.other.plist/logs") creates a directory there, blocking that
			// label's later installation without any concurrent writer. Refuse any planned destination whose first
			// component below the LaunchAgents directory is a .plist slot other than the managed one.
			// Canonicalize the existing ancestors on both sides before the prefix compare: a volume reachable
			// under two spellings (a case-sensitive /r/mount also spelled /r/MOUNT through a folding parent)
			// otherwise lets a database or log under the second spelling occupy another label's absent plist
			// slot, and the inode checks cannot help because that slot does not exist yet. Distinct leaf names
			// stay distinct: the slot compare keeps the leaf's own spelling on a case-sensitive volume.
			const agentsKey = norm(canonSpelling(resolveDest(dirname(plistDest))));
			const ownSlot = norm(basename(plistDest));
			for (const p of planned) {
				const k = norm(canonSpelling(resolveDest(p)));
				if (!k.startsWith(`${agentsKey}/`)) continue;
				const slot = k.slice(agentsKey.length + 1).split("/")[0]!;
				// launchctl's loader accepts a *.plist name case-insensitively (the sibling scan folds the suffix):
				// a B.PLIST slot on a case-sensitive volume blocks that label's install the same way.
				if (slot !== ownSlot && foldCase(slot).endsWith(".plist")) throw new Error(`log_dir_overlaps_sibling_plist:${slot}`);
			}
			// A database at another label's plist slot would block that label's later installation.
			for (const dbFile of dbFiles) {
				const k = norm(canonSpelling(resolveDest(dbFile)));
				if (!k.startsWith(`${agentsKey}/`)) continue;
				const slot = k.slice(agentsKey.length + 1).split("/")[0]!;
				if (slot !== ownSlot && foldCase(slot).endsWith(".plist")) throw new Error(`db_overlaps_sibling_plist:${slot}`);
			}
		}
	}
	if (plistDest !== undefined && plistReal !== undefined) {
		// installService creates the plist's directory: no database file's path may be that directory (or a
		// missing ancestor of it), or install would create the path as a directory the daemon cannot open.
		const plistDirReal = resolveDest(dirname(plistDest));
		const plistDirKey = norm(plistDirReal);
		if (dbFiles.some((f) => { const k = norm(f); return plistDirKey === k || plistDirKey.startsWith(`${k}/`); })) throw new Error("db_overlaps_plist_dir");
		// The log directory must not be the plist path or below it: creating it would leave a directory where
		// installService publishes the plist, which every later install then rejects as target_not_regular_file.
		if (logDirKey === norm(plistReal) || logDirKey.startsWith(`${norm(plistReal)}/`)) throw new Error("log_dir_overlaps_plist");
	}
	if (lockFile !== undefined && !hooks?.lockChainOnly) {
		// withApplyLock creates the lock directory before this check runs: no database file's path may be that
		// directory (or a missing ancestor of it), or lock setup would create the path as a directory. The
		// lockChainOnly pass skips these destination comparisons: the lock already exists, so nothing is created.
		const lockDirReal = resolveDest(dirname(lockFile));
		const lockDirKey = norm(lockDirReal);
		if (dbFiles.some((f) => { const k = norm(f); return lockDirKey === k || lockDirKey.startsWith(`${k}/`); })) throw new Error("db_overlaps_lock_dir");
		// A sibling agent's database (or sidecar) is just as unable to survive lock setup: refuse when the lock
		// directory or the lock file would occupy it. A sibling database inside the lock directory stays allowed.
		const lockFileKey = norm(resolveDest(lockFile));
		if ([...sibSidecarPaths, ...sibLogPaths].some((f) => { const k = norm(f); return lockDirKey === k || lockDirKey.startsWith(`${k}/`) || lockFileKey === k || k.startsWith(`${lockFileKey}/`); })) throw new Error("sibling_db_overlaps_lock_dir");
	}
};

/** The store opens the database with its WAL and shared-memory sidecars and refuses any of the three that is not a regular, unshared local file (src/store/core.ts: UNSAFE_DB_PATH, "Database files must be regular unshared local files"). Check the same invariant here, before apply creates anything, so install never bootstraps a daemon whose store cannot open: a directory, a symlink, or a hard-linked (nlink > 1) file at any of the three paths is refused, and an existing file the GUI user cannot write or does not own is refused because the store opens it read-write and chmods it at startup. A missing path is fine; the database is created there. */
export const assertDbFilesUsable = (db: string, cap = 2, probeFormat = true): void => {
	// ResultStore refuses a <db>.results that is not a plain directory (src/result-store.ts), and only once results
	// are enabled and a blob is stored: refuse it now instead of failing after install reported success. Also check
	// that the GUI user can search the directory and create staging subdirectories (ResultStore.put uses mkdtempSync
	// inside it): a mode-0500 directory passes lstatSync but fails on first blob store.
	// Inspect once: ENOENT means missing; any other inspection error (EIO, EACCES, ...) establishes nothing
	// about the directory and is reported, not treated as absence or as a successful check. ENOTDIR means a
	// parent of the database is a file: the ancestor walk below refuses that as db_dir_not_creatable.
	let anyMissing = false;
	let rs: ReturnType<typeof lstatSync> | undefined;
	try { rs = lstatSync(`${db}.results`); }
	catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === "ENOENT" || code === "ENOTDIR") anyMissing = true; else throw new Error(`db_results_unreadable:${code ?? (error as Error).message}`); }
	if (rs !== undefined) {
		if (rs.isSymbolicLink() || !rs.isDirectory()) throw new Error("db_results_not_directory");
		try { accessSync(`${db}.results`, constants.R_OK | constants.W_OK | constants.X_OK); } catch { throw new Error("db_results_not_writable"); }
	}
	// A missing <db>.results directory also needs a writable parent for creation.
	for (const p of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) {
		let st: ReturnType<typeof lstatSync> | undefined;
		try { st = lstatSync(p); } catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") { anyMissing = true; continue; }
			if (code === "ENOTDIR") { anyMissing = true; break; } // a file sits where a parent directory must be: the ancestor walk below refuses it
			throw new Error("db_not_inspectable");
		}
		if (st !== undefined) {
			if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("db_not_regular_file");
			// StoreCore opens the database read-write and chmods it to 0o600 at startup (src/store/core.ts), and
			// chmod needs ownership: a database the GUI user cannot write, or one owned by another account, would
			// install into a daemon that fails every start while launchd restarts it.
			try { accessSync(p, constants.R_OK | constants.W_OK); } catch { throw new Error("db_not_writable"); }
			const uid = process.getuid?.();
			if (uid !== undefined && uid !== 0 && st.uid !== uid) throw new Error("db_not_owned");
		}
	}
	if (probeFormat) assertDbFormatUsable(db, cap);
	if (!anyMissing) return;
	// The store creates whatever is missing (the database, its sidecars, and missing parents) at open time, so
	// install over an uncreatable path would register a daemon that fails at startup while launchd restarts it.
	// The nearest existing ancestor must be a directory the GUI user can search and create in.
	for (let anc = dirname(db); ;) {
		let st: ReturnType<typeof statSync>;
		try { st = statSync(anc); } catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				// ENOENT also names a dangling symlink: mkdir cannot create through it (EEXIST), so the store fails at startup.
				if (code === "ENOENT") { try { if (lstatSync(anc).isSymbolicLink()) throw new Error("db_dir_not_creatable"); } catch (e) { if ((e as Error).message === "db_dir_not_creatable") throw e; } }
				const parent = dirname(anc); if (parent === anc) return; anc = parent; continue;
			}
			throw new Error("db_not_inspectable");
		}
		if (!st.isDirectory()) throw new Error("db_dir_not_creatable"); // a file sits where a parent directory must be
		try { accessSync(anc, constants.W_OK | constants.X_OK); } catch { throw new Error("db_dir_not_writable"); }
		return;
	}
};

/** Opens an existing database read-only and checks its format. Separate from the file checks because a read-only open of a WAL database can create -wal and -shm files: install runs it only after the overlap checks have passed. */
export const assertDbFormatUsable = (db: string, cap = 2, open: (path: string, readonly: boolean) => Database = (path, readonly) => new Database(path, { readonly }), afterCopy?: () => void, afterFinalSidecarCheck?: () => void, lstat: typeof lstatSync = lstatSync, afterLastSidecarCheck?: () => void, stat: typeof statSync = statSync): void => {
	// Verify the SQLite format when the database file itself exists (sidecars may still be missing).
	// StoreCore inspectFormat (src/store/core.ts) expects a known user_version with Fleet's application_id,
	// or a fresh file (user_version=0, application_id=0) with only node-health sidecar tables. An unrelated
	// SQLite database would install successfully but fail on every daemon start.
	// Sidecar inspection for the probe fallback: only ENOENT proves absence. Any other error (an unreadable
	// directory, a link loop, an I/O error) leaves the WAL's contents unknown: refuse rather than probe a copy
	// that may miss committed changes.
	const sidecarState = (p: string): "absent" | "empty" | "content" => {
		try { return stat(p).size > 0 ? "content" : "empty"; }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
			throw new Error(`db_probe_failed:${p} could not be inspected (${(error as NodeJS.ErrnoException).code}); fix the file and run install again`);
		}
	};
	const hasContent = (p: string): boolean => sidecarState(p) === "content";
	const isAbsent = (p: string): boolean => sidecarState(p) === "absent";
	const probeFormat = (path: string, readonly: boolean): void => {
		const probe = open(path, readonly);
		try {
			// Read version and application_id in one snapshot (like StoreCore at src/store/core.ts:510)
			// so a concurrent first initialization cannot produce an incoherent pair.
			let header: { user_version: number; application_id: number };
			let tables: { name: string }[];
			try {
				// One deferred read transaction: every format read below sees the same committed snapshot, so a
				// migration committing between the header read and the fleet_meta read cannot produce a transient
				// mismatch (StoreCore inspects the same way at src/store/core.ts:193).
				probe.query("BEGIN DEFERRED").run();
				header = probe.query<{ user_version: number; application_id: number }, []>(
					"SELECT (SELECT user_version FROM pragma_user_version) AS user_version, (SELECT application_id FROM pragma_application_id) AS application_id",
				).get()!;
				tables = probe.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all()
					.filter((t) => !t.name.startsWith("sqlite_")); // a LIKE 'sqlite_%' pattern would also hide user tables like sqliteNotes: in LIKE, _ matches any one character
			} catch (queryError) {
				// SQLite confirms this file is not a database. Refuse before publishing the plist.
				const message = (queryError as Error).message;
				if (message.includes("not a database")) throw new Error(`db_not_sqlite:${message}`);
				// A read-only connection cannot open a cleanly closed WAL database whose -wal/-shm files are gone (macOS
				// reports "unable to open database file"). The installer must not create them beside the database, so the
				// fallback probes a private copy of the main file: with no -wal and no hot -journal the main file is the
				// whole database, and the copy answers the same questions, including the stored cap.
				if (readonly && (message.includes("unable to open database file") || message.includes("attempt to write a readonly database")) && isAbsent(`${db}-journal`) && !hasContent(`${db}-wal`)) {
					const tmp = mkdtempSync(join(tmpdir(), "gjc-probe-"));
					try {
						// A writer that commits, checkpoints and closes during the byte comparisons changes the
						// main file and then loses its WAL: a comparison that already passed those bytes and the
						// sidecar checks both miss it. Compare the metadata from before the copy at the end.
						const dbMeta = (p: string): string => { try { const s = statSync(p); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return "gone"; } };
						const metaBefore = dbMeta(db);
						// The database can be replaced by a FIFO between the checks above and this copy: a plain
						// open (copyFileSync included) blocks on a writerless FIFO while the apply lock is held.
						// Open nonblocking and refuse anything that is not a regular file at the descriptor.
						const probeFd = openSync(db, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
						try {
							if (!fstatSync(probeFd).isFile()) throw new Error(`db_not_regular:${db}`);
							// Copy in bounded chunks: a healthy database can exceed what one buffer may allocate.
							const probeOut = openSync(`${tmp}/probe.db`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
							try {
								const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
								for (;;) { const n = readSync(probeFd, chunk, 0, chunk.length, null); if (n === 0) break; writeSync(probeOut, chunk, 0, n); }
							} finally { closeSync(probeOut); }
						} finally { closeSync(probeFd); }
						afterCopy?.();
						// A writer that holds the database open can commit to the WAL during the copy; SQLite keeps that out of the main file, so the
						// copy would read an older state (and an older cap). Look again, and refuse rather than judge a stale copy.
						if (!isAbsent(`${db}-journal`) || hasContent(`${db}-wal`)) throw new Error(`db_probe_failed:${db} changed while it was being checked (a write-ahead log appeared); stop the process that holds it open and run install again`);
						// A writer that opened, initialized and closed the database during the copy leaves no sidecar behind: the live main file differs from the copy.
						if (!sameBytes(db, `${tmp}/probe.db`)) throw new Error(`db_probe_failed:${db} changed while it was being checked; run install again`);
						probeFormat(`${tmp}/probe.db`, false);
						const sidecars = (): boolean => !isAbsent(`${db}-journal`) || hasContent(`${db}-wal`);
						if (sidecars()) throw new Error(`db_probe_failed:${db} changed while it was being checked; run install again`);
						afterFinalSidecarCheck?.();
						if (!sameBytes(db, `${tmp}/probe.db`)) throw new Error(`db_probe_failed:${db} changed while it was being checked; run install again`);
						afterLastSidecarCheck?.();
						if (dbMeta(db) !== metaBefore) throw new Error(`db_probe_failed:${db} changed while it was being checked; run install again`);
						// A commit that stays in the WAL during the comparison leaves the main file unchanged: look at the sidecars again afterwards.
						if (sidecars()) throw new Error(`db_probe_failed:${db} changed while it was being checked (a write-ahead log appeared); run install again`);
						// A writer that initialises, checkpoints and closes after the sidecar check leaves no sidecar
						// behind: the main file's state is the last thing observed, and it must still be what the copy validated.
						if (dbMeta(db) !== metaBefore) throw new Error(`db_probe_failed:${db} changed while it was being checked; run install again`);
						return;
					} finally { rmSync(tmp, { recursive: true, force: true }); }
				}
				// Any other failure (a hot rollback journal, a lock held by a running daemon) is not a format verdict.
				// The installer stays read-only and does not roll anything back: say how to recover.
				throw new Error(`db_probe_failed:${message}; the database could not be read without writing. If a daemon crashed mid-write, open it once with the daemon (or stop the process holding it) so SQLite can recover, then retry install`);
			}
			if (header.user_version === 0) {
				if (header.application_id !== 0) throw new Error("db_unrelated_sqlite");
				if (!tables.every((t) => NODE_HEALTH_TABLE.test(t.name))) throw new Error("db_unrelated_sqlite");
				// CREATE TABLE IF NOT EXISTS leaves an existing VIEW of the same name in place, and the startup
				// trigger over it then fails: a version-zero database carrying a view that blocks a startup
				// table installs successfully but can never start. Other views stay valid, like an empty file.
				const startupTables = new Set(["nodes", "tasks", "operations", "receipts", "audit", "fleet_meta", "resource_return_leases", "resource_return_node_blocks", "fleet_features"]);
				// SQLite shares one schema namespace across tables, views and indexes: CREATE TABLE IF NOT EXISTS
				// tasks also fails with "there is already an index named tasks", and the store rolls back and never
				// starts. CREATE INDEX IF NOT EXISTS audit_global_kind, however, skips an existing INDEX of that
				// name (verified against bun:sqlite): only a view or table occupying it blocks startup. So an index
				// is checked against the startup TABLE names, a view against those and the startup index name.
				// Identifier names compare ASCII case-insensitively: a view named TASKS still blocks the tasks table.
				const startupTableNames = new Set([...startupTables].map((n) => n.toLowerCase()));
				const startupNames = new Set([...startupTableNames, "audit_global_kind"]);
				const blockingSchema = probe.query<{ name: string; type: string }, []>("SELECT name, type FROM sqlite_master WHERE type IN ('view', 'index')").all().find((r) => r.type === "index" ? startupTableNames.has(r.name.toLowerCase()) : startupNames.has(r.name.toLowerCase()));
				if (blockingSchema !== undefined) throw new Error(blockingSchema.type === "index" ? `db_blocking_index:${blockingSchema.name}` : `db_blocking_view:${blockingSchema.name}`);
			} else if (header.user_version !== LEGACY_VERSION && header.user_version !== ARCHIVE_VERSION && header.user_version !== FEATURES_VERSION) {
				throw new Error("db_unrelated_sqlite");
			} else if (header.application_id !== 0x47464C54) { // "GFLT"
				throw new Error("db_unrelated_sqlite");
			}
			if (header.user_version !== 0) {
				// StoreCore runs CREATE INDEX IF NOT EXISTS audit_global_kind on EVERY startup
				// (src/store/core.ts): a VIEW or TABLE of that name fails the statement (verified against
				// bun:sqlite), and the store never starts. An existing INDEX of that name is exactly what
				// IF NOT EXISTS tolerates.
				const indexBlock = probe.query<{ name: string; type: string }, []>("SELECT name, type FROM sqlite_master WHERE type IN ('view', 'table') AND name = 'audit_global_kind' COLLATE NOCASE").all();
				if (indexBlock.length > 0) throw new Error(`db_blocking_view:${indexBlock[0]!.name}`);
			}
			// Ladder v3 and the fence table exist together or not at all.
			const features = tables.some((t) => t.name === "fleet_features");
			if (features !== (header.user_version === FEATURES_VERSION)) throw new Error("db_unrelated_sqlite");
			// StoreCore refuses a database that records a feature this build does not understand, on every start.
			if (features) {
				let names: string[];
				try { names = probe.query<{ name: unknown }, []>("SELECT name FROM fleet_features ORDER BY name").all().map((r) => String(r.name)); } catch { throw new Error("db_unrelated_sqlite"); }
				const unknown = names.filter((n) => !KNOWN_FEATURES.has(n));
				if (unknown.length > 0) throw new Error(`db_unknown_feature:${unknown.join(",")}`);
				// StoreCore also requires the row-form triggers of the result-store feature (src/store/results.ts hasResultFormTriggers).
				if (names.includes(RESULT_STORE_FEATURE)) {
					let n = 0;
					try { n = probe.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='tasks' AND name IN ('result_form_fence_insert','result_form_fence_update')").get()!.n; } catch { throw new Error("db_unrelated_sqlite"); }
					if (n !== 2) throw new Error("db_result_triggers_missing");
				}
			}
			// fleet_meta.global_cap must equal the cap the installed agent will open with, or FleetStore throws
			// SCHEMA_VERSION on every start and KeepAlive restarts it forever. StoreCore validates the
			// fleet_meta row (schema_version and cap) before any migration, so a v1 database needs the row too.
			// StoreCore (src/store/core.ts inspectFormat) also requires, from v1, the tables nodes, tasks, operations, receipts and audit, and from v1 a
			// fleet_meta row whose schema_version equals the file's user_version: a database missing them is refused on every start.
			// A present table can still lack a column the startup DDL needs: StoreCore creates an index on
			// audit(kind) WHERE task_id IS NULL and a trigger over tasks.data (src/store/core.ts:227-231).
			// The name checks below accept such a database; the daemon then fails on every start.
			// table_xinfo, not table_info: a GENERATED column is hidden from table_info (bun:sqlite marks it
			// hidden=2/3 only in xinfo), and the startup rebuild drops it from fleet_meta the same as any extra.
			// SQLite folds identifiers ASCII case-insensitively, so a column declared ID is the pinned id:
			// compare names folded, like StoreCore.assertFleetMetaColumns (src/store/core.ts).
			const colsOf = (table: string): Set<string> => new Set(probe.query<{ name: string }, []>(`SELECT name FROM pragma_table_xinfo('${table}')`).all().map((r) => r.name.toLowerCase()));
			// The "hidden" flag of table_xinfo is the only place a GENERATED column shows (2: virtual, 3: stored).
			const hiddenOf = (table: string): Map<string, number> => new Map(probe.query<{ name: string; hidden: number }, []>(`SELECT name, hidden FROM pragma_table_xinfo('${table}')`).all().map((r) => [r.name.toLowerCase(), r.hidden]));
			if (header.user_version !== 0) {
				for (const required of ["nodes", "tasks", "operations", "receipts", "audit"]) if (!tables.some((t) => t.name === required)) throw new Error(`db_missing_table:${required}`);
				for (const [table, col] of [["audit", "kind"], ["audit", "task_id"], ["tasks", "data"]] as const) if (!colsOf(table).has(col)) throw new Error(`db_missing_column:${table}.${col}`);
			}
			// StoreCore reaches the metadata table only through SQLite identifiers (statements and pragmas),
			// which match the catalog spelling ASCII case-insensitively: a FLEET_META table serves every
			// fleet_meta read and write at runtime. One folded lookup feeds both checks below; the pinned
			// startup tables keep their exact-spelling checks, like StoreCore's own probes of those names.
			const hasFleetMeta = tables.some((t) => t.name.toLowerCase() === "fleet_meta");
			if (hasFleetMeta) {
				for (const col of ["id", "schema_version", "global_cap"]) if (!colsOf("fleet_meta").has(col)) throw new Error(`db_missing_column:fleet_meta.${col}`);
				// StoreCore's startup INSERT names id, schema_version and global_cap explicitly
				// (src/store/core.ts): a GENERATED column among the three rejects the statement on every
				// writable open, installed or not. v1 never runs that insert against the existing table:
				// the migration rebuilds fleet_meta with ordinary columns first (selecting id and
				// global_cap by name and a literal schema_version), so a v1 generated pinned column is
				// rebuilt away. The check applies to v2 and v3, which keep the existing table; v1 extras
				// stay refused below, like StoreCore's assertFleetMetaColumns.
				if (header.user_version !== LEGACY_VERSION) {
					const metaHidden = hiddenOf("fleet_meta");
					for (const col of ["id", "schema_version", "global_cap"]) { const h = metaHidden.get(col); if (h !== undefined && h !== 0) throw new Error(`db_generated_column:fleet_meta.${col}`); }
				}
				// StoreCore rebuilds the v1 fleet_meta on open and refuses columns the rebuild cannot carry
				// (src/store/core.ts assertFleetMetaColumns): a v1 database with an extra column installs but
				// fails on every start. v2 keeps its table at open, so an extra nullable column stays valid.
				if (header.user_version === LEGACY_VERSION) {
					const extra = [...colsOf("fleet_meta")].filter((c) => c !== "id" && c !== "schema_version" && c !== "global_cap");
					if (extra.length > 0) throw new Error(`db_extra_column:fleet_meta.${extra.join(",")}`);
					// StoreCore's rebuild copies EVERY row of fleet_meta into the new table, whose CHECK(id=1)
					// rejects a second row (verified against bun:sqlite: an extra id=2 row fails the rebuild and
					// rolls the migration back, so the agent refuses on every start). The validated id=1 row
					// must be the only row before the rebuild is approved. v2 keeps its table: no count check.
					// A MISSING row keeps its own refusal: the id=1 validation below reports it.
					if (probe.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM fleet_meta").get()!.n > 1) throw new Error("db_meta_extra_row:fleet_meta");
					// StoreCore's v1 -> v2 migration renames fleet_meta to fleet_meta_v1: a table, view or index
					// already holding that name makes the rename fail, and the agent refuses on every start. A
					// TRIGGER of that name does not: trigger names are their own namespace and a trigger on
					// tasks survives the rebuild (verified against bun:sqlite), so counting it would refuse a
					// database the migration handles fine.
					if (probe.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'fleet_meta_v1' COLLATE NOCASE AND type IN ('table', 'view', 'index')").get()!.n !== 0) throw new Error("db_migration_name_occupied:fleet_meta_v1");
					// The migration drops the renamed fleet_meta_v1. SQLite retargets incoming foreign keys at
					// the RENAME, and the DROP then cascades them away (verified against bun:sqlite: a table
					// referencing fleet_meta(id) ON DELETE CASCADE loses its rows); with enforcement off the
					// reference is stranded on a dropped table instead. Refuse incoming references here.
					const fkRefs = probe.query<{ tbl: string }, []>(`SELECT m.name AS tbl FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) fk WHERE m.type = 'table' AND m.name <> 'fleet_meta' COLLATE NOCASE AND fk."table" = 'fleet_meta' COLLATE NOCASE`).all();
					if (fkRefs.length > 0) throw new Error(`db_fk_to_fleet_meta:${fkRefs.map((r) => r.tbl).join(",")}`);
					// The rename retargets VIEWS too (verified against bun:sqlite): a view over fleet_meta is
					// rewritten to reference fleet_meta_v1, and the DROP then breaks it with
					// "no such table: main.fleet_meta_v1". Refuse a view whose definition references the
					// table. The GLOB's token boundaries on BOTH sides keep a view or trigger merely NAMED
					// fleet_meta_* valid, and keep a view whose SQL only carries an identifier that ENDS in
					// fleet_meta (an alias such as "SELECT 1 AS old_fleet_meta", which never reads the table)
					// valid; lower() folds case like SQLite's ASCII identifier matching.
					const metaViews = probe.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'view' AND (lower(sql) GLOB '*[^a-z0-9_]fleet_meta[^a-z0-9_]*' OR lower(sql) GLOB '*[^a-z0-9_]fleet_meta')").all();
					if (metaViews.length > 0) throw new Error(`db_view_on_fleet_meta:${metaViews.map((r) => r.name).join(",")}`);
					// TRIGGERS retarget the same way (verified against bun:sqlite): a trigger on another table
					// whose body reads fleet_meta is rewritten to fleet_meta_v1 at the rename, and the DROP then
					// breaks every statement that fires it with "no such table: main.fleet_meta_v1". A trigger
					// ON fleet_meta itself survives the rebuild mechanically but is silently DISCARDED with the
					// renamed table's DROP (verified against bun:sqlite: the rebuild succeeds and the trigger is
					// gone), so refuse it up front like the body-referencing ones.
					const metaTrigs = probe.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (tbl_name = 'fleet_meta' COLLATE NOCASE OR (lower(sql) GLOB '*[^a-z0-9_]fleet_meta[^a-z0-9_]*' OR lower(sql) GLOB '*[^a-z0-9_]fleet_meta'))").all();
					if (metaTrigs.length > 0) throw new Error(`db_trigger_on_fleet_meta:${metaTrigs.map((r) => r.name).join(",")}`);
				}
				const meta = probe.query<{ schema_version: number; global_cap: number }, []>("SELECT schema_version, global_cap FROM fleet_meta WHERE id=1").get();
				if (meta && meta.global_cap !== cap) throw new Error(`db_cap_mismatch:stored=${meta.global_cap},requested=${cap}`);
				if (meta && meta.schema_version !== header.user_version) throw new Error(`db_meta_version_mismatch:meta=${meta.schema_version},file=${header.user_version}`);
			}
			if (header.user_version !== 0) {
				if (!hasFleetMeta) throw new Error("db_missing_table:fleet_meta");
				if (probe.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM fleet_meta WHERE id=1").get()!.n !== 1) throw new Error("db_meta_row_missing");
			}
			// The resource-return and daemon lease inserts name their columns (src/store/operations.ts), so a
			// KEPT resource_return_leases table tolerates an extra nullable or defaulted column. An extra NOT
			// NULL column without a default makes every lease insert skip its row (OR IGNORE swallows the
			// constraint conflict): no lease is ever written, and every start fails the same way while the
			// installer reported success. The table is kept on every versioned open (CREATE TABLE IF NOT
			// EXISTS), so the check applies whenever the table exists. GENERATED extras are computed, never
			// inserted, and stay valid.
			if (tables.some((t) => t.name.toLowerCase() === "resource_return_leases")) {
				// The inserts name node_id, token and expires: a kept table missing one of them (or holding it
				// only as a GENERATED column, which rejects every insert) accepts the install and then fails
				// the daemon's first lease read on every start. Require all three as ordinary columns.
				const leaseColumns = new Set(probe.query<{ name: string; hidden: number }, []>("SELECT name, hidden FROM pragma_table_xinfo('resource_return_leases')").all().filter((c) => c.hidden === 0).map((c) => c.name.toLowerCase()));
				for (const req of ["node_id", "token", "expires"]) if (!leaseColumns.has(req)) throw new Error(`db_missing_column:resource_return_leases.${req}`);
				for (const c of probe.query<{ name: string; notnull: number; dflt_value: string | null; hidden: number }, []>("SELECT name, [notnull], dflt_value, hidden FROM pragma_table_xinfo('resource_return_leases')").all()) {
					const n = c.name.toLowerCase();
					if (n === "node_id" || n === "token" || n === "expires" || c.hidden !== 0) continue;
					// A declared DEFAULT NULL stores the SQL TEXT "NULL", not a null field: it supplies NULL to
					// the omitted NOT NULL column and the insert skips its row exactly like a missing default.
					if (c.notnull !== 0 && (c.dflt_value === null || c.dflt_value.trim().toUpperCase() === "NULL")) throw new Error(`db_extra_notnull_column:resource_return_leases.${n}`);
				}
			}
		} finally { try { probe.query("ROLLBACK").run(); } catch { /* a failed BEGIN leaves nothing to roll back; the verdict stands */ } probe.close(); }
	};
	// Only ENOENT confirms the database is absent (ENOTDIR proves the same: a parent component is not a directory, so
	// no file can exist at the path and the ancestor walk in the caller refuses it): any other inspection error (EIO,
	// EACCES, ...) must not skip the format probe, or the install bootstraps an existing database past the check of its stored cap.
	if ((() => { try { return lstat(db); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; return undefined; } })() !== undefined) probeFormat(db, true);
};

export function renderPlist(input: LaunchdOptions): string {
	const o = validateLaunchdOptions(input);
	// Suffixes are appended textually, not with join(): normalizing ".." here would make the argv and log
	// paths diverge from the WorkingDirectory and log directory launchd resolves through symlinks.
	// --cap goes into argv only when it differs from the CLI default, so a default install's argv stays stable.
	const args = [o.bun, `${o.repo}/src/cli.ts`, "--db", o.db, ...(o.cap !== 2 ? ["--cap", String(o.cap)] : []), "daemon", "run"];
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
	<string>${xml(`${o.logDir}/daemon.out.log`)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(`${o.logDir}/daemon.err.log`)}</string>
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
	let created = false; // only a staging file this call created is removed: an occupied name was refused before it was ours
	try {
		const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? 0o644);
		created = true;
		try { writeFileSync(fd, content); } finally { closeSync(fd); }
		if (mode !== undefined) chmodSync(temp, mode);
		renameSync(temp, target);
	} catch (error) {
		if (created) rmSync(temp, { force: true });
		throw error;
	}
}

/**
 * The file name is a convention; the top-level Label says which service a plist belongs to. This is a
 * structural read over the full XML surface, not a regex over the whole file: comments, CDATA sections,
 * processing instructions and DOCTYPE/entity declarations are skipped whole (quotes and internal subsets
 * included), and tags are parsed with their attribute and whitespace variants, so no construct can smuggle
 * a fake Label past the structure tracking. Only a Label key that is a direct child of the root <dict>
 * counts, and only with a direct <string> value: a string nested in an <array> or sub-<dict> value is not
 * a Label, and a second top-level Label makes ownership ambiguous - including one spelled with a
 * character reference, since &#76;abel decodes to Label. The document must also be complete: one
 * <plist> root with every container closed by its own matching tag.
 * Anything malformed reads as "no Label", which fails closed: install and uninstall refuse the file.
 * Keys and values are compared after decoding the predefined entities and numeric character references;
 * anything else (unknown entities, bad references) fails closed.
 */
/**
 * Decode the XML predefined entities and numeric character references in a scalar's text. Returns
 * undefined for anything else (unknown entities, malformed references, out-of-range code points): a
 * parser's reading of those is not knowable here, so the safe reading is no reading at all.
 */
/** Value grammar for typed plist scalars (string and key are unconstrained); surrounding whitespace is ignored. */
const SCALAR_FORMATS: Record<string, RegExp> = {
	real: /^([+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?|nan|[+-]?inf(inity)?)$/i, // Apple also takes nan and (signed) inf/infinity
	date: /^-?\d+-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
	data: /^[A-Za-z0-9+/= \t\r\n]*$/,
};

/** Apple's parser takes a sign, then decimal or 0x-hexadecimal digits as an unsigned 64-bit magnitude:
 * overflow of UINT64_MAX is rejected for both bases, and a negative magnitude past INT64_MIN underflows.
 * A positive value between INT64_MAX and UINT64_MAX is accepted (Apple stores it as a 128-bit number).
 */
// Apple's isWhitespace (CFPropertyList.c) before an integer's sign and between the sign and the digits:
// bytes below 0x21 and 0x7F, plus the 3-byte spaces U+2000-U+200B, U+202F, U+205F and U+3000.
const APPLE_WS = "[\\x00-\\x20\\x7F\\u2000-\\u200B\\u202F\\u205F\\u3000]";
// The sign and the whitespace after it are one optional branch: two adjacent whitespace repetitions could
// split an unsigned value's whitespace prefix every way before rejecting, which is quadratic on a long prefix.
const PLIST_INTEGER = new RegExp(`^${APPLE_WS}*(?:([+-])${APPLE_WS}*)?(?:0[xX]([0-9a-fA-F]+)|([0-9]+))$`);
const isPlistInteger = (v: string): boolean => {
	const m = PLIST_INTEGER.exec(v);
	if (!m) return false;
	try {
		const n = m[2] !== undefined ? BigInt(`0x${m[2]}`) : BigInt(m[3]!);
		if (n > 0xffffffffffffffffn) return false; // magnitude beyond 64 bits: overflow in either base
		return m[1] !== "-" || n <= 1n << 63n; // negative range ends at INT64_MIN
	} catch {
		return false;
	}
};

/** XML 1.0 Char: #x9 | #xA | #xD | #x20-#xD7FF | #xE000-#xFFFD | #x10000-#x10FFFF. */
const XML_CHAR = /^[\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;

// XML whitespace is only space, tab, CR and LF. String.trim() and \s also remove U+00A0, U+FEFF and
// other Unicode spaces that are not legal between XML tokens, so the scanner never relies on them.
// XML 1.0 (fifth edition) Name grammar for a processing-instruction target, which may be non-ASCII; Apple's reader skips a PI through "?>" without checking the target. The target must be followed by whitespace or "?>".
const PI_TARGET = /<\?([:A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}][:A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}.0-9\u00B7\u0300-\u036F\u203F\u2040-]*)(?=[ \t\r\n]|\?>)/uy;
const piTarget = (text: string, at: number): string | undefined => { PI_TARGET.lastIndex = at; return PI_TARGET.exec(text)?.[1]; };
const DOCTYPE_DECL = (() => {
	const w = "[ \\t\\r\\n]", lit = `(?:"[^">\\[]*"|'[^'>\\[]*')`, pub = `(?:"[ \\r\\na-zA-Z0-9\\-'()+,./:=?;!*#@$_%]*"|'[ \\r\\na-zA-Z0-9\\-()+,./:=?;!*#@$_%]*')`;
	return new RegExp(`^<!DOCTYPE${w}+[A-Za-z_:][\\w.:-]*(?:${w}+(?:SYSTEM${w}+${lit}|PUBLIC${w}+${pub}${w}+${lit}))?${w}*(?:\\[\\]${w}*)?>$`);
})();
/**
 * The internal subset may hold only whitespace, comments, processing instructions and parameter-entity
 * references. Markup declarations (ELEMENT, ATTLIST, ENTITY, NOTATION) would need their own grammar
 * check, so a subset containing one is refused: a real plist has no internal subset at all.
 */
const validInternalSubset = (sub: string): boolean => {
	let p = 0;
	while (p < sub.length) {
		const c = sub[p]!;
		if (c === " " || c === "\t" || c === "\r" || c === "\n") { p++; continue; }
		if (sub.startsWith("<!--", p)) { const e = sub.indexOf("-->", p + 4); if (e < 0) return false; p = e + 3; continue; }
		if (sub.startsWith("<?", p)) { const e = sub.indexOf("?>", p + 2); if (e < 0) return false; p = e + 2; continue; }
		return false; // declarations and parameter-entity references (declared or not) are not validated here, so they are refused rather than trusted
	}
	return true;
};
// The real reader scans decoded characters (CFString), whose whitespace also covers U+00A0; reported by review, not in the published source.
const REAL_WS = "[\\x00-\\x20\\x7F\\u00A0\\u2000-\\u200B\\u202F\\u205F\\u3000]";
const REAL_FINITE = new RegExp(`^${REAL_WS}*[+-]?(\\d+(?:\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?$`); // the mantissa alternatives never split one digit run two ways, so a long run followed by junk is refused without repartitioning
/** Apple compares the untouched text with nan/inf spellings; only the numeric fallback skips leading whitespace. */
const realOk = (v: string): boolean => /^(nan|[+-]?inf(inity)?)$/i.test(v) || REAL_FINITE.test(v);
const xmlTrimStart = (v: string): string => v.replace(/^[ \t\r\n]+/, "");
const xmlTrim = (v: string): string => xmlTrimStart(v).replace(/[ \t\r\n]+$/, "");

const decodeEntities = (raw: string): string | undefined => {
	if (raw.includes("]]>")) return undefined; // XML forbids the literal sequence in text; "]]&gt;" is the legal spelling
	let out = "", i = 0;
	while (i < raw.length) {
		const amp = raw.indexOf("&", i);
		if (amp < 0) { out += raw.slice(i); break; }
		const semi = raw.indexOf(";", amp + 1);
		if (semi < 0) return undefined;
		const ref = raw.slice(amp + 1, semi);
		out += raw.slice(i, amp);
		if (ref === "lt") out += "<";
		else if (ref === "gt") out += ">";
		else if (ref === "amp") out += "&";
		else if (ref === "quot") out += '"';
		else if (ref === "apos") out += "'";
		else if (/^#[0-9]+$/.test(ref) || /^#x[0-9a-fA-F]+$/.test(ref)) {
			let piece: string;
			try {
				piece = String.fromCodePoint(ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10));
			} catch { return undefined; }
			// Each reference must be a legal XML Char on its own: &#xD800;&#xDC00; would otherwise
			// join into one valid supplementary character after concatenation.
			if (!XML_CHAR.test(piece)) return undefined;
			out += piece;
		} else return undefined;
		i = semi + 1;
	}
	// Literal or referenced, every character must be legal XML 1.0: controls, surrogates and
	// U+FFFE/U+FFFF make the document unreadable to a real parser, so fail closed.
	return XML_CHAR.test(out) ? out : undefined;
};

type PlistTok = { kind: "open" | "close" | "selfclose"; name: string } | { kind: "elem"; name: string; text: string; raw: string; cdata: boolean };
/** Tokens of a complete, well-formed plist (strict, like Apple's reader), or undefined for anything malformed. */
const plistTokens = (plist: string | Buffer): PlistTok[] | undefined => {
	// Apple's parser skips one leading UTF-8 BOM; anything else must start the document exactly.
	// Strict UTF-8: invalid bytes would decode to U+FFFD and pass as ordinary text, so a plist that
	// is not valid UTF-8 reads as no Label. ignoreBOM keeps the BOM so the strip below sees it.
	let text: string;
	try {
		text = (typeof plist === "string" ? plist : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plist)).replace(/^\uFEFF/, "");
	} catch { return undefined; }
	// Every character of the document, comments and CDATA included, must be a legal XML 1.0 Char:
	// a control character inside a comment makes the file malformed even though the markup is skipped.
	if (!XML_CHAR.test(text)) return undefined;
	// dict, array and plist are containers; every other element is a scalar captured whole. Open and close
	// tags carry their name so the structure check can require an exact match, not just a balanced count.
	const tokens: PlistTok[] = [];
	let firstTag = true; // the document's root element must be <plist>
	let plistOpens = 0;
	let doctypeSeen = false;
	const skipQuoted = (j: number): number => {
		const q = text[j]!;
		j++;
		while (j < text.length && text[j] !== q) j++;
		return j + 1;
	};
	let i = 0;
	while (i < text.length) {
		const lt = text.indexOf("<", i);
		// Character data is only valid inside scalar elements: anywhere else it makes the document
		// not well-formed XML (or not a plist), so fail closed. Whitespace between tags is fine.
		if (lt < 0) { if (xmlTrim(text.slice(i)) !== "") return undefined; break; }
		if (xmlTrim(text.slice(i, lt)) !== "") return undefined;
		if (text.startsWith("<!--", lt)) {
			const e = text.indexOf("-->", lt + 4);
			// XML forbids "--" inside a comment and a comment ending in "-" ("--->").
			if (e < 0 || text.slice(lt + 4, e).includes("--") || text.slice(lt + 4, e).endsWith("-")) return undefined;
			i = e + 3; continue;
		}
		// A CDATA section is character data: legal only inside a scalar (handled in the scalar reader), never
		// between tags or after the root, where it makes the document not well-formed.
		if (text.startsWith("<![CDATA[", lt)) return undefined;
		if (text.startsWith("<?", lt)) {
			// The XML declaration is legal only as the very first bytes of the document, spelled exactly
			// "<?xml"; the reserved "xml" target in any other case or position is malformed, not a
			// skipped PI. The comparison is the complete target name: xml-stylesheet and friends are
			// ordinary processing instructions a parser accepts anywhere.
			const target = piTarget(text, lt); // a PI needs a well-formed target name followed by whitespace or "?>"
			if (target === undefined) return undefined;
			if (target.toLowerCase() === "xml" && (lt !== 0 || target !== "xml")) return undefined;
			const e = text.indexOf("?>", lt + 2); if (e < 0) return undefined;
			// The declaration must follow the XML grammar: mandatory version, then optional encoding
			// and standalone in that order. <?xml?> and other shapes are malformed. The bytes were decoded
			// as UTF-8, so any other declared encoding is one this scanner cannot honor: fail closed.
			if (target === "xml" && !/^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"[Uu][Tt][Ff]-8"|'[Uu][Tt][Ff]-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>$/.test(text.slice(lt, e + 2))) return undefined;
			i = e + 2; continue;
		}
		if (text.startsWith("<!", lt)) {
			// A DOCTYPE is legal only in the prolog, before the root element, at most once; anywhere
			// else (inside the root dictionary, after the root) a parser rejects the document, so
			// fail closed instead of discarding it. tokens is still empty only in the prolog:
			// comments and PIs push nothing, so the first element opens it.
			if (tokens.length !== 0 || doctypeSeen) return undefined;
			// Only a real DOCTYPE declaration is skipped; any other <!...> (such as <!bogus>) is malformed.
			if (!/^<!DOCTYPE[ \t\r\n]/.test(text.slice(lt, lt + 10))) return undefined;
			doctypeSeen = true;
			// DOCTYPE or another declaration: skip to the closing '>' at bracket depth zero. Comments, CDATA
			// sections, processing instructions and quoted strings are opaque units everywhere, including
			// inside the internal subset: their ']', '>' or tag-shaped bytes never count as structure.
			let j = lt + 2, brackets = 0, subsetStart = -1, subsetEnd = -1;
			while (j < text.length) {
				if (text.startsWith("<!--", j)) { const e = text.indexOf("-->", j + 4); if (e < 0 || text.slice(j + 4, e).includes("--") || text.slice(j + 4, e).endsWith("-")) return undefined; j = e + 3; continue; }
				if (text.startsWith("<![CDATA[", j)) { const e = text.indexOf("]]>", j + 9); if (e < 0) return undefined; j = e + 3; continue; }
				if (text.startsWith("<?", j)) { const t2 = piTarget(text, j); if (t2 === undefined || t2.toLowerCase() === "xml") return undefined; const e = text.indexOf("?>", j + 2); if (e < 0) return undefined; j = e + 2; continue; }
				const c = text[j]!;
				if (c === '"' || c === "'") { j = skipQuoted(j); continue; }
				if (c === "[") { if (brackets === 0 && subsetStart < 0) subsetStart = j; brackets++; }
				else if (c === "]") { brackets--; if (brackets < 0) return undefined; if (brackets === 0 && subsetEnd < 0) subsetEnd = j; }
				else if (c === ">" && brackets === 0) break;
				j++;
			}
			if (j >= text.length) return undefined;
			// The declaration outside the internal subset must match the DOCTYPE grammar: a name, an optional
			// external ID, then the optional subset. A nameless or otherwise malformed one is not XML.
			if (subsetStart >= 0 && subsetEnd < 0) return undefined;
			const outer = subsetStart >= 0 ? text.slice(lt, subsetStart) + "[]" + text.slice(subsetEnd + 1, j + 1) : text.slice(lt, j + 1);
			if (!DOCTYPE_DECL.test(outer)) return undefined;
			if (subsetStart >= 0 && !validInternalSubset(text.slice(subsetStart + 1, subsetEnd))) return undefined;
			i = j + 1;
			continue;
		}
		const close = text.startsWith("</", lt);
		let j = lt + (close ? 2 : 1);
		const nameMatch = /^[A-Za-z_][\w.-]*/.exec(text.slice(j, j + 64));
		if (!nameMatch) return undefined; // a bare '<' is not XML text: malformed input, fail closed
		const name = nameMatch[0];
		j += name.length;
		const nameEnd = j;
		let selfClose = false, gt = -1;
		while (j < text.length) {
			const c = text[j]!;
			if (c === '"' || c === "'") { j = skipQuoted(j); continue; }
			if (c === ">") { gt = j; break; }
			if (c === "/" && text[j + 1] === ">") { selfClose = true; gt = j + 1; break; }
			if (c === "<") return undefined; // a tag inside a tag: malformed, fail closed
			j++;
		}
		if (gt < 0) return undefined;
		if (close && selfClose) return undefined; // </dict/> is not a valid end tag
		// The rest of the tag must be well-formed XML: only whitespace in an end tag, and only
		// name="value" or name='value' attributes (whitespace variants allowed, no '<' in values)
		// in an opening tag. A bare word like <dict invalid> is malformed, so fail closed.
		const attrText = text.slice(nameEnd, selfClose ? gt - 1 : gt);
		if (close) {
			if (!/^[ \t\r\n]*$/.test(attrText)) return undefined;
		} else {
			// Only name=quoted-value pairs (whitespace variants, no '<' in values), and no name twice:
			// XML forbids duplicate attributes even when each pair is well-formed.
			if (!/^([ \t\r\n]+[A-Za-z_][\w.:-]*[ \t\r\n]*=[ \t\r\n]*("[^"<>]*"|'[^'<>]*'))*[ \t\r\n]*$/.test(attrText)) return undefined;
			const attrNames = [...attrText.matchAll(/[ \t\r\n]+([A-Za-z_][\w.:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"[^"<>]*"|'[^'<>]*')/g)].map((m) => m[1]);
			if (new Set(attrNames).size !== attrNames.length) return undefined;
			// Attribute values are XML text too: an undefined entity or malformed reference is not well-formed.
			for (const m of attrText.matchAll(/=[ \t\r\n]*(?:"([^"<>]*)"|'([^'<>]*)')/g)) {
				if (decodeEntities((m[1] ?? m[2] ?? "").replaceAll("]]>", "]]&gt;")) === undefined) return undefined;
			}
		}
		if (firstTag) {
			firstTag = false;
			if (close || selfClose || name !== "plist") return undefined; // not a plist document: fail closed
		}
		if (close) { tokens.push({ kind: "close", name }); i = gt + 1; continue; }
		if (selfClose) { tokens.push({ kind: "selfclose", name }); i = gt + 1; continue; } // <dict/> and empty scalars hold nothing
		if (name === "plist" || name === "dict" || name === "array") {
			if (name === "plist") plistOpens++;
			tokens.push({ kind: "open", name });
			i = gt + 1;
			continue;
		}
		// a scalar element: capture its content, then require its exact close tag. Apple's parser reads
		// string content as text plus CDATA sections (comments and nested elements inside a scalar are
		// rejected there), so the scan treats <![CDATA[...]]> as opaque literal text - its bytes can
		// never look like the close tag - and any other '<' must begin the close tag itself. The close
		// tag must be exactly this name (XML allows only whitespace before '>'): a prefix match like
		// </keyBad> is a different tag and leaves the element unclosed, so fail closed.
		let decoded = "";
		let raw = "", rawCdata = false; // the undecoded text: Apple reads integer digits directly
		let p = gt + 1, closeGt = -1;
		for (;;) {
			const lt2 = text.indexOf("<", p);
			if (lt2 < 0) return undefined; // the element is never closed
			if (text.startsWith("<![CDATA[", lt2)) {
				const e = text.indexOf("]]>", lt2 + 9);
				if (e < 0) return undefined;
				const chunk = decodeEntities(text.slice(p, lt2));
				if (chunk === undefined) return undefined;
				const literal = text.slice(lt2 + 9, e);
				if (!XML_CHAR.test(literal)) return undefined; // CDATA holds literal text, but still XML 1.0 Chars
				decoded += chunk + literal;
				raw += text.slice(p, lt2); rawCdata = true;
				p = e + 3;
				continue;
			}
			if (!text.startsWith(`</${name}`, lt2)) return undefined; // markup inside a scalar is not plist content
			const afterName = lt2 + 2 + name.length;
			const g = text.indexOf(">", afterName);
			if (g < 0 || !/^[ \t\r\n]*$/.test(text.slice(afterName, g))) return undefined;
			const chunk = decodeEntities(text.slice(p, lt2));
			if (chunk === undefined) return undefined; // unknown entity or malformed reference: fail closed
			decoded += chunk;
			raw += text.slice(p, lt2);
			closeGt = g;
			break;
		}
		// Typed scalars must hold their type's value: an empty <integer> or a non-date <date> is
		// rejected by real plist parsers, so fail closed. <string> and <key> carry no constraint.
		if (name === "integer") {
			// Validated on the raw text: &#49; decodes to 1 but Apple's integer parser rejects the '&'. Apple skips
			// whitespace (Apple's isWhitespace set) before the digits and rejects it after.
			if (rawCdata || raw.includes("&") || !isPlistInteger(raw)) return undefined;
		} else {
			const format = Object.hasOwn(SCALAR_FORMATS, name) ? SCALAR_FORMATS[name] : undefined; // own keys only: <constructor> must reach the vocabulary check, not Object.prototype
			// A date is matched on its raw text, untrimmed, and a real with only leading whitespace skipped: Apple's
			// parsers reject trailing whitespace after the value.
			if (format && !(name === "date" ? format.test(raw) : name === "real" ? realOk(decoded) : format.test(xmlTrim(decoded)))) return undefined;
			// Dates and data are read straight from the raw text (Apple's parser rejects a reference such as
			// &#50;026 and a CDATA section there). <real> goes through the string reader, which decodes both.
			if ((name === "date" || name === "data") && (rawCdata || raw.includes("&"))) return undefined;
		}
		tokens.push({ kind: "elem", name, text: decoded, raw, cdata: rawCdata });
		i = closeGt + 1;
	}
	// Only a complete, well-formed plist can vouch for a Label: exactly one <plist> root holding one
	// element, every container closed by its own matching tag, and dict children in strict key/value
	// alternation - a <key> where a value belongs (or a missing value before </dict>) is malformed, and
	// anything malformed reads as no Label so both commands refuse the file.
	if (plistOpens !== 1) return undefined;
	// Only the plist vocabulary can hold a value: string, data, date, integer and real scalars, the
	// self-closing true/false, and dict/array containers. Any other element is not a plist value,
	// so the document is malformed and reads as no Label.
	const SCALARS = new Set(["string", "data", "date", "integer", "real"]);
	const EMPTY_VALUES = new Set(["true", "false", "dict", "array"]);
	const stack: { name: string; expecting: "key" | "value" | null; children: number }[] = [];
	let rootSeen = false;
	const useValue = (): boolean => {
		const top = stack[stack.length - 1];
		if (!top) return false;
		if (top.name === "plist") { top.children++; return top.children <= 1; } // one root object
		if (top.name === "array") return true;
		if (top.expecting !== "value") return false;
		top.expecting = "key";
		return true;
	};
	for (const t of tokens) {
		if (t.kind === "open") {
			if (stack.length === 0) {
				if (rootSeen || t.name !== "plist") return undefined;
				rootSeen = true;
			} else if (!useValue()) return undefined;
			stack.push({ name: t.name, expecting: t.name === "dict" ? "key" : null, children: 0 });
		} else if (t.kind === "close") {
			const top = stack.pop();
			if (!top || top.name !== t.name) return undefined;
			if (top.expecting === "value") return undefined; // a key with no value
			if (top.name === "plist" && top.children !== 1) return undefined; // a plist with no root value is not a plist
		} else if (t.kind === "selfclose") {
			if (t.name === "key") { // <key/> is an empty key to Apple's reader, valid only where a key belongs
				const top = stack[stack.length - 1];
				if (!top || top.name !== "dict" || top.expecting !== "key") return undefined;
				top.expecting = "value";
			} else if (!EMPTY_VALUES.has(t.name) || !useValue()) return undefined;
		} else if (t.name === "key") {
			const top = stack[stack.length - 1];
			if (!top || top.name !== "dict" || top.expecting !== "key") return undefined;
			top.expecting = "value";
		} else if (t.name === "true" || t.name === "false") {
			// a paired empty boolean (<true></true>) is accepted like <true/>; content is not, and an empty
			// CDATA section is content in Apple's reader, which expects the close tag right away
			const b = t as { raw: string; cdata: boolean };
			if (b.raw !== "" || b.cdata || !useValue()) return undefined;
		} else if (!SCALARS.has(t.name) || !useValue()) return undefined;
	}
	if (stack.length !== 0) return undefined;
	return tokens;
};

const topLevelLabel = (plist: string | Buffer): string | undefined => {
	const tokens = plistTokens(plist);
	if (tokens === undefined) return undefined;
	// The Label must be a direct child of the root <dict> with a direct <string> value: the token right
	// after the key has to be that string, so a nested string inside an <array> or <dict> value, a
	// self-closed or non-string value, all read as no Label.
	const level: string[] = [];
	let label: string | undefined;
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k]!;
		if (t.kind === "open") level.push(t.name);
		else if (t.kind === "close") level.pop();
		else if (t.kind === "elem" && level.length === 2 && level[0] === "plist" && level[1] === "dict" && t.name === "key" && foldCase(t.text) === "label") {
			// Text is already decoded, so a reference-spelled key (&#76;abel) is Label here too. launchd matches keys
			// case-insensitively: a second spelling is a duplicate, and a non-canonical spelling is not trusted.
			if (label !== undefined || t.text !== "Label") return undefined; // ambiguous Label: ownership is unclear, fail closed
			const v = tokens[k + 1];
			if (v?.kind !== "elem" || v.name !== "string") return undefined;
			label = v.text;
		}
	}
	return label;
};

/**
 * Publishes a completed temp file without replacing: link(2) is atomic and fails EEXIST when the path
 * already exists, so a target created between the absence check and the write is never clobbered - the
 * race a plain rename would lose. Used for a first install only; replacements go through rename.
 */
function writeFileAtomicNoClobber(target: string, content: string | Buffer, mode?: number, stagingSuffix?: string): void {
	const temp = join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${stagingSuffix ?? Math.random().toString(36).slice(2, 10)}`);
	let created = false; // only a staging file this call created is removed: an occupied name was refused before it was ours
	try {
		const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode ?? 0o644);
		created = true;
		try { writeFileSync(fd, content); } finally { closeSync(fd); }
		if (mode !== undefined) chmodSync(temp, mode);
		linkSync(temp, target);
	} catch (error) {
		if (created) rmSync(temp, { force: true });
		if (created && (error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("target_appeared_during_install"); // another writer won the race: refuse rather than replace
		throw error;
	}
	// The target is published; a failed temp cleanup must not abort the install past that point
	// (it would skip bootstrap and rollback and leave a live plist). The leftover is a dot-file
	// that launchd ignores, so cleanup is best effort.
	try { rmSync(temp, { force: true }); } catch { /* published already: keep going */ }
}

/**
 * Reads an existing plist without following symlinks and without blocking: a plain open-for-read on a
 * named pipe with no writer blocks before any byte arrives, so on POSIX the open is O_NONBLOCK|O_NOFOLLOW
 * and the descriptor must belong to a regular file before it is read. Windows has no such pipes; a plain
 * read there is already non-blocking for every file type it can see.
 */
// Bytes and permission bits come from the same open descriptor, so the mode always belongs to the content read.
type FileSnapshot = { bytes: Buffer; mode: number; dev: number; ino: number; mtimeMs: number; size: number };
export const readRegularFileWithMode = (target: string): FileSnapshot => {
	if (process.platform === "win32") { const st = statSync(target); return { bytes: readFileSync(target), mode: st.mode, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size }; }
	const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
		return { bytes: readFileSync(fd), mode: st.mode, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
	} finally {
		closeSync(fd);
	}
};
const readRegularFile = (target: string): Buffer => readRegularFileWithMode(target).bytes;

/** What `launchctl print gui/UID/LABEL` says: its exit code and, when the service is loaded, the plist path it was bootstrapped from. */
export type ServiceState = { code: number; path?: string; args?: string[] | null }; // args: the ProgramArguments the job was loaded with (undefined: the dump has no arguments block; null: the block cannot be read)
export type Printer = (domain: string) => Promise<ServiceState>;
/** The service-level `path = ...` line is the first one in the dump; nested ones (endpoints and the like) come later. */
/** A stand-in plist carrying a cached `launchctl print` definition: the file is gone, but the registration still reserves the loaded log destinations, working directory, and database arguments. Values are plain text here and are encoded once, which the strict parser decodes once. */
const loadedStandIn = (label: string, printed: string): string => {
	const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	let out = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${esc(label)}</string>`;
	const wd = loadedServiceField(printed, "working directory");
	if (wd !== undefined) out += `<key>WorkingDirectory</key><string>${esc(wd)}</string>`;
	for (const [key, field] of [["StandardOutPath", "stdout path"], ["StandardErrorPath", "stderr path"]] as const) {
		const v = loadedServiceField(printed, field);
		if (v !== undefined) out += `<key>${key}</key><string>${esc(v)}</string>`;
	}
	const args = loadedServiceArguments(printed);
	if (args !== undefined) out += `<key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>`;
	return `${out}</dict></plist>`;
};

export const loadedServicePath = (stdout: string): string | undefined => /^(?:\t|[ ]{1,4})path = (.+)$/m.exec(stdout)?.[1]?.replace(/\r$/, ""); // verbatim: trailing whitespace is part of a path
const samePlistPath = (loaded: string | undefined, target: string): boolean => {
	if (loaded === undefined) return false;
	if (loaded === target) return true;
	// A symlinked LaunchAgents parent stays allowed, but the parent is realpathed only when it resolves to
	// a directory: realpathSync would open anything else, and a FIFO would block the open on macOS Bun 1.3.x.
	try { if (loaded === join(statSync(dirname(target)).isDirectory() ? realpathSync(dirname(target)) : dirname(target), basename(target))) return true; } catch { return false; }
	// A case-folding volume can report the same directory under another case spelling: compare the parent
	// directory by identity, like sibling discovery does. A different directory stays refused.
	return samePlistOrigin(loaded, target);
};

/** True when the file carries a macOS ACL: `ls -le` lists its entries as numbered lines. Always false elsewhere, where the ACL model differs. A failed inspection throws: an unknown ACL state is not "no ACL", because a rename would then drop one silently. */
export function fileHasAcl(path: string, spawn: typeof spawnSync = spawnSync, platform: string = process.platform): boolean {
	if (platform !== "darwin") return false;
	const r = spawn("/bin/ls", ["-lde", path], { encoding: "utf8" });
	if (r.error || r.status !== 0 || typeof r.stdout !== "string") throw new Error("acl_inspection_failed");
	return /^\s+\d+: /m.test(r.stdout);
}

/** Overwrites an existing file in place so its inode, mode and ACL stay: only used when a rename would drop an ACL. The inode must still be the one that was read. */
function writeFileInPlace(target: string, content: string | Buffer, expect: { dev: number; ino: number }): void {
	const bytes = typeof content === "string" ? Buffer.from(content) : content;
	const fd = openSync(target, constants.O_WRONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.dev !== expect.dev || st.ino !== expect.ino) throw new Error("target_changed_during_install");
		if (st.nlink !== 1) throw new Error("target_has_other_links"); // an in-place write would change every other name for this file too (a hard-linked backup would get the new plist)
		for (let done = 0; done < bytes.length;) { const n = writeSync(fd, bytes, done, bytes.length - done, done); if (n <= 0) throw new Error("short_write"); done += n; } // a short write must not leave a partial plist
		ftruncateSync(fd, bytes.length);
		fsyncSync(fd);
	} finally { closeSync(fd); }
}

/**
 * One apply at a time (any label), held by the OS: an exclusive flock(2) on a stable file, kept through the
 * callback and released when the descriptor closes, including when the process dies. No owner record is read
 * to decide ownership, so there is no stale-lock takeover to race.
 */
/** Creates dir and missing parents one component at a time, giving each directory this invocation creates owner write and search access despite a restrictive umask. Existing directories keep their modes. */
export function ensureDirWritable(dir: string, leafMode = 0o755): void {
	const missing: string[] = [];
	for (let d = dir; ;) {
		let st: ReturnType<typeof statSync> | undefined;
		try { st = statSync(d); } catch { st = undefined; }
		if (st !== undefined) {
			// An existing entry that is not a directory cannot accept the entries below it: refuse it here
			// instead of failing the mkdir (or, worse, opening it) later. statSync only reads metadata.
			if (!st.isDirectory()) throw new Error(`dir_not_directory:${d}`);
			break;
		}
		missing.unshift(d);
		const parent = dirname(d);
		if (parent === d) break;
		d = parent;
	}
	for (const p of missing) {
		try {
			// Each entry is created with its final mode atomically: mkdir applies the complement of the umask, so the
			// umask is cleared synchronously with the mkdir and the wanted mode is passed in. No permission is ever
			// changed after creation, so nothing can be redirected to a swapped-in path: a symlink (chmodSync would
			// follow it) or a real directory put in the new entry's place (O_NOFOLLOW does not reject one) keeps its
			// own mode, because there is no post-creation chmod at all.
			const want = p === dir ? leafMode : 0o755;
			const oldUmask = process.umask(0o000);
			try { mkdirSync(p, { mode: want }); } finally { process.umask(oldUmask); }
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	}
}

/** Uninstall has no database of its own, but it creates the same lock directory and file before it looks at the label. Run the read-only sibling check with placeholder paths inside the lock directory, so a sibling whose database needs that path is refused before anything is created. */
export const assertLockClearOfSiblings = (lock: string, plistDest: string, query?: SiblingQuery, lockChainOnly = false): void => {
	// Lock setup creates the lock file and every missing ancestor of its directory through their spellings:
	// a stopped sibling that names one of those destinations as its executable or entrypoint (temporarily
	// absent, so the inode checks see nothing) has its slot occupied by the creation and cannot start until
	// the operator clears it. Compare the planned destinations first; an existing lock creates nothing, so
	// the same call is a no-op for the existing-lock path.
	const planned: string[] = [];
	for (let p = lock; ;) {
		let exists = true;
		try { statSync(p); } catch { exists = false; }
		if (exists) break;
		planned.push(p);
		const parent = dirname(p);
		if (parent === p) break;
		p = parent;
	}
	if (planned.length > 0) {
		const fold = process.platform === "win32" ? foldCase : volumeNameNorm(dirname(lock));
		const keys = new Set<string>();
		for (const a of siblingAgents(plistDest, plutilXml, query)) for (const p of [...(a.bun ?? []), a.entry]) keys.add(fold(resolveDest(p)));
		for (const p of planned) {
			if (keys.has(fold(resolveDest(p))) || (process.platform === "win32" && (keys.has(fold(p)) || keys.has(fold(join(p)))))) throw new Error(`lock_overlaps_protected:${p}; lock setup would occupy a sibling's executable or entrypoint path`);
		}
	}
	const dir = dirname(lock);
	// A placeholder plist slot in the same directory makes every real plist, including the one being removed, count as
	// a scanned agent: its storage is just as unable to survive lock setup.
	assertDbSeparateFromLogs(`${dir}/.gjc-no-database.db`, `${dir}/.gjc-no-logs`, `${dirname(plistDest)}/.gjc-uninstall-placeholder.plist`, lock, false, true, query, undefined, { readLoaded: true, lockDestinationsOnly: true, lockChainOnly }); // the plist is being removed, not published: sibling discovery runs, but only lock-destination comparisons apply: the placeholder database and logs are never created, so a sibling log at one of them is no conflict
};

/** Uninstall's read-only pre-check. A missing lock means lock setup must create the file and its directory, so the full lock-only sibling check runs. An existing lock needs nothing created, so the lock-destination comparisons stay skipped, but the result-root refusal still applies to it: results gc can delete the directory holding the lock mid-uninstall, and the next apply would lock a fresh file and run alongside the first callback. results gc can collect the lock only when some component of its resolved chain is a <db>.results directory, so without one no sibling's result store holds the lock and no sibling plist is read: an unreadable unrelated plist must not block the uninstall. A chain that hits the 40-link bound is half-followed, so it runs the full check instead. */
export const uninstallLockPrecheck = (lock: string, plistDest: string, query?: SiblingQuery): void => {
	if (!existsSync(lock)) { assertLockClearOfSiblings(lock, plistDest, query); return; }
	if (process.platform === "win32") return;
	const chain = resolveKernelChain(lock);
	if (chain.hops.length >= 40 || [chain.dest, ...chain.hops].some((p) => p.split("/").some((c) => foldCase(c).endsWith(".results")))) assertLockClearOfSiblings(lock, plistDest, query, true);
};

/** The database checks install runs under the apply lock, in order: file checks, overlap checks, and only then the SQLite open (which may create -wal/-shm sidecars). `probe` is injectable so a test can prove a refusal never reaches it. */
/** The database and its sidecars must not be a file an agent runs: an empty writable module under a source tree passes the empty-database check, and SQLite would initialize it in place. */
export const assertDbOutsideSources = (db: string, protection: { protectedPaths: string[]; protectedTrees: string[]; protectedTreeJails?: (string | undefined)[] }, siblingResultRoots: string[] = [], readdir: typeof readdirSync = readdirSync): void => {
	// On POSIX a backslash is a literal name character: /state/checkout\src is NOT below /state/checkout/src.
	const under = (child: string, tree: string): boolean => { const c = process.platform === "win32" ? child.replace(/\\/g, "/") : child, t = process.platform === "win32" ? tree.replace(/\\/g, "/") : tree; return c === t || c.startsWith(`${t}/`); };
	const ids = protection.protectedPaths.map((p) => { try { const x = statSync(p); return { dev: x.dev, ino: x.ino }; } catch { return undefined; } });
	const trees = protection.protectedTrees.map((t) => { try { return resolveKernel(t); } catch { return t; } });
	// A configured dependency that is temporarily absent has no inode to compare: a sibling's executable or
	// config under a missing /runtime still needs its path. Refuse a proposed database file that IS a
	// dependency path, or that sits where a directory above one must be created.
	const depSpell = (x: string): string => canonSpelling(process.platform === "darwin" ? x.normalize("NFC") : x);
	for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) {
		const fReal = (() => { try { return resolveKernel(f); } catch { return f; } })();
		for (const dep of protection.protectedPaths) {
			// Missing leaves have no inode for canonSpelling to settle: /runtime/bin/bun and /runtime/bin/BUN
			// stay distinct spellings even on a case-folding APFS that would name the same slot, and the inode
			// check has nothing to compare. Compare under the name rules of each side's resolved parent
			// volume: fold when either folds, never by platform alone, so distinct names on a case-sensitive
			// volume stay distinct.
			// Resolve the dependency too: a stopped sibling's /runtime/current/bin/bun (current -> release)
			// with the leaf temporarily absent spells differently from its resolved target, so the database
			// is refused at either spelling before the daemon creates a file where the executable is restored.
			const depReal = (() => { try { return resolveKernel(dep); } catch { return dep; } })();
			const fold = volumeFoldsCase(nearestExistingDir(dep)) || volumeFoldsCase(nearestExistingDir(f)) ? foldCase : (s: string): string => s;
			if (under(fold(depSpell(dep)), fold(depSpell(f))) || under(fold(depSpell(dep)), fold(depSpell(fReal))) || under(fold(depSpell(depReal)), fold(depSpell(f))) || under(fold(depSpell(depReal)), fold(depSpell(fReal)))) throw new Error(`db_overlaps_executable:${dep}`);
		}
	}
	// results gc deletes unreferenced hash-named entries under the result root, recursively: a source tree placed there would be deleted with it.
	// A SIBLING's result store is gc'd the same way: the new agent's executable, entry point and sources must stay out of those roots too.
	const resultRoots = [
		// The spelled root and its resolution: a database path through a symlink spells the root differently.
		{ root: `${db}.results`, srcErr: "result_root_contains_source", exeErr: "result_root_contains_executable" },
		{ root: (() => { try { return resolveKernel(`${db}.results`); } catch { return `${db}.results`; } })(), srcErr: "result_root_contains_source", exeErr: "result_root_contains_executable" },
		...siblingResultRoots.map((r) => ({ root: (() => { try { return resolveKernel(r); } catch { return r; } })(), srcErr: "sibling_result_root_contains_source", exeErr: "sibling_result_root_contains_executable" })),
	].map((r) => ({ ...r, stat: (() => { try { const s = statSync(r.root); return { dev: s.dev, ino: s.ino }; } catch { return undefined; } })() }));
	for (const { root, srcErr } of resultRoots) if (trees.some((t) => under(t, root))) throw new Error(`${srcErr}:${root}`);
	// Case-only spellings (a case-insensitive volume) name the same result root differently: compare by identity too.
	const containsPath = (root: string, rootStat: { dev: number | bigint; ino: number | bigint } | undefined, spelling: string): boolean => {
		if (under(spelling, root)) return true;
		if (rootStat === undefined) return false;
		for (let a = spelling, prev = ""; a !== prev; prev = a, a = dirname(a)) {
			let st: ReturnType<typeof statSync> | undefined;
			try { st = statSync(a); } catch { continue; }
			if (st.dev === rootStat.dev && st.ino === rootStat.ino) return true;
		}
		return false;
	};
	// results gc also deletes what a symlinked source entry reaches: a module (or a directory of modules) linked into
	// the result root's digest directories disappears with its unreferenced entry, and the installed agent can no
	// longer import it, while the tree and the entrypoint still pass every check above. A chain whose FINAL destination
	// lies outside is not safe either: an intermediate link inside the root disappears with its digest directory and
	// the chain stops resolving. Check every link on the chain, and the destination, by spelling and by identity.
	// Same walk discipline as sharesInode: cycle-safe, depth-capped, and a listing failure refuses through the caller.
	const linkIntoResultRoot = (dir: string, depth: number, visited: Map<string, number>, scan: { incomplete: boolean; pending: Set<string> }, jail?: string): void => {
		let dirKey: string;
		try { dirKey = realpathSync(dir); } catch { dirKey = dir; }
		const prev = visited.get(dirKey);
		if (prev !== undefined && prev <= depth) return; // already traversed at this depth or shallower
		if (depth > 8) { scan.pending.add(dirKey); scan.incomplete = true; return; } // the caller refuses when the scan stopped short
		visited.set(dirKey, depth);
		let names: string[];
		try { names = readdir(dir); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // a missing tree links nowhere
			throw new Error(`tree_not_listable:${dir}`);
		}
		for (const n of names) {
			const entry = `${dir}/${n}`;
			let e: ReturnType<typeof lstatSync>;
			try { e = lstatSync(entry); } catch { continue; }
			if (e.isSymbolicLink()) {
				// In a jailed tree an ABSOLUTE target resolves from the sibling's root, not the host's: re-root it
				// before resolving the chain, like the inode scan's walk, or the result-root comparison misses the module.
				let resolvedEntry = entry;
				if (jail !== undefined) {
					try { const raw = readlinkSync(entry); if (raw.startsWith("/")) resolvedEntry = resolveJailed(jail, raw); } catch { /* unreadable: resolve what the host sees */ }
				}
				let chain: ReturnType<typeof resolveKernelChain>;
				try { chain = resolveKernelChain(resolvedEntry); } catch { continue; }
				for (const hop of [...chain.hops, chain.dest]) for (const { root, stat, srcErr } of resultRoots) if (containsPath(root, stat, hop)) throw new Error(`${srcErr}:${entry}`);
				let r: ReturnType<typeof statSync> | undefined;
				try { r = statSync(resolvedEntry); } catch { /* a broken link reaches nothing */ }
				if (r !== undefined && r.isDirectory()) linkIntoResultRoot(resolvedEntry, depth + 1, visited, scan, jail); // a linked module directory: what is beneath it resolves through it
			} else if (e.isDirectory()) linkIntoResultRoot(entry, depth + 1, visited, scan, jail);
		}
		// The listing completed: clear a pending depth-cap entry for this directory (a shallower re-visit
		// through a symlink scanned it fully). Only a directory still pending keeps the scan incomplete.
		scan.pending.delete(dirKey); scan.incomplete = scan.pending.size > 0;
	};
	for (const [i, t] of protection.protectedTrees.entries()) {
		const linkScan = { incomplete: false, pending: new Set<string>() };
		linkIntoResultRoot(t, 0, new Map(), linkScan, protection.protectedTreeJails?.[i]);
		if (linkScan.incomplete) throw new Error(`tree_scan_incomplete:${t}`);
	}
	// The agent's own executables must survive that cleanup too: both the configured spelling and the resolved destination.
	for (const e of protection.protectedPaths) {
		let r = e;
		try { r = resolveKernel(e); } catch { /* keep the spelling */ }
		for (const { root, exeErr } of resultRoots) if (under(e, root) || under(r, root)) throw new Error(`${exeErr}:${e}`);
		// The endpoints are not enough: an intermediate symlink hop inside the result root dies with its digest directory at
		// the next results gc, and the configured path stops resolving even though both endpoints lie outside. Refuse a chain
		// that passes through the root, by spelling and by identity (a case-folding volume names the root differently).
		const chain = resolveKernelChain(e);
		for (const hop of [...chain.hops, chain.dest]) for (const { root, stat, exeErr } of resultRoots) if (containsPath(root, stat, hop)) throw new Error(`${exeErr}:${e}`);
		// An executable is inside the result root when one of its ancestors is the root itself, or when its resolved path is.
		for (const spelling of new Set([e, r])) {
			for (let a = dirname(spelling), prev = ""; a !== prev; prev = a, a = dirname(a)) {
				let st: ReturnType<typeof statSync> | undefined;
				try { st = statSync(a); } catch { continue; }
				for (const { stat, exeErr } of resultRoots) if (stat !== undefined && st.dev === stat.dev && st.ino === stat.ino) throw new Error(`${exeErr}:${e}`);
			}
		}
	}
	const inSources = (id: { dev: number | bigint; ino: number | bigint }): boolean => {
		// By inode, symlinked source entries included: `src/setup.ts -> /state/setup.db` is the same file as the database. A scan that stopped early cannot show separation: refuse.
		for (const [i, t] of protection.protectedTrees.entries()) {
			const scan = { incomplete: false, pending: new Set<string>() };
			// A jailed sibling's tree resolves its absolute links from the root, like the log check's scan.
			if (sharesInode(t, id, 0, new Map(), readdirSync, scan, protection.protectedTreeJails?.[i])) return true;
			if (scan.incomplete) throw new Error(`tree_scan_incomplete:${t}`);
		}
		return false;
	};
	for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) {
		let real = f;
		try { real = resolveKernel(f); } catch { /* keep the spelling */ }
		if (trees.some((t) => under(real, t))) throw new Error(`db_in_source_tree:${f}`);
		let st: ReturnType<typeof statSync> | undefined;
		try { st = statSync(f); } catch { continue; }
		if (ids.some((id) => id !== undefined && id.dev === st!.dev && id.ino === st!.ino)) throw new Error(`db_is_executable:${f}`);
		if (inSources(st)) throw new Error(`db_is_source_file:${f}`);
	}
};

/** macOS directory ACLs sit on top of the mode: an operator-owned 0755 directory can still let another
 * account add or remove entries, and launchd reopens the logs through that directory on every start. The
 * effective rights of every ACE must be established or the path is refused: only the invoking user and
 * root may hold entry-replacing rights, and an ACE that cannot be parsed is one that cannot be cleared. */
const dirAclGrantsUntrustedEntryWrite = (dir: string, spawn: typeof spawnSync, selfName: () => string): boolean => {
	const r = spawn("/bin/ls", ["-lde", dir], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
	if (r.error || r.status !== 0 || typeof r.stdout !== "string") throw new Error("acl_inspection_failed");
	const aces = [...r.stdout.matchAll(/^\s+\d+: (.+)$/gm)].map((m) => m[1]!);
	for (const ace of aces) {
		const m = /^(user|group):([^ ]+?) (?:inherited )?(allow|deny) (.+)$/.exec(ace);
		if (m === null) throw new Error("acl_inspection_failed"); // an ACE we cannot read is one we cannot clear
		const [, kind, principal, action, rights] = m;
		if (action !== "allow") continue; // a deny grants nothing
		if (!rights!.split(/[ ,]+/).some((g) => g === "delete" || g === "add_file" || g === "add_subdirectory" || g === "delete_child" || g === "writesecurity" || g === "chown")) continue; // writesecurity rewrites the ACL itself, chown retakes ownership: both are control of the entries
		if (kind === "user" && (principal === "root" || principal === selfName())) continue;
		return true;
	}
	return false;
};

/** Launchd reopens the log destinations by pathname on EVERY start, so the apply-time checks of the two
 * files say nothing about later replacement: another local principal who can replace an entry in any
 * directory the kernel consults while resolving either log filename can redirect the daemon's output over
 * any file the daemon account can write, Fleet state included, long after apply passed. That is every
 * existing component of the log directory's chain AND of both log files' chains: the lexical ancestors of
 * each spelling, the directories a symlink hop's resolution continues through, and the ancestors of the
 * final destination. A link whose ENTIRE chain is trusted stays allowed. Each existing directory must be
 * owned by this user or by root and writable by neither group nor other, the same trusted-path rule the
 * checkout and executable follow (docs/daemon.md), and on macOS must carry no ACL handing entry-replacing
 * rights to anyone else. Missing components are created by the installer's own private mkdir, so the walk
 * skips them. POSIX only: Windows has no uid/mode model for this. */
export const assertLogDirTrustedPath = (logDir: string, stat: typeof statSync = statSync, lstat: typeof lstatSync = lstatSync, readlink: typeof readlinkSync = readlinkSync, spawn: typeof spawnSync = spawnSync, platform: string = process.platform): void => {
	if (platform === "win32") return;
	const uid = process.getuid!();
	let self: string | undefined;
	const selfName = (): string => {
		if (self === undefined) {
			const who = spawn("/usr/bin/id", ["-un"], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
			const name = who.status === 0 && typeof who.stdout === "string" ? who.stdout.trim() : "";
			if (name === "") throw new Error("acl_inspection_failed"); // the invoking user cannot be established: no ACE can be cleared
			self = name;
		}
		return self;
	};
	const checked = new Set<string>();
	const check = (d: string): void => {
		if (checked.has(d)) return;
		checked.add(d);
		let st: ReturnType<typeof statSync> | undefined;
		try { st = stat(d); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; }
		if (st === undefined) return; // missing: created by the installer's own private mkdir
		if ((st.uid !== uid && st.uid !== 0) || (Number(st.mode) & 0o022) !== 0) throw new Error(`log_dir_untrusted:${d}; every directory above the logs must be owned by you or root and writable only by the owner, or another local account can redirect the daemon's output after install`);
		if (platform === "darwin" && dirAclGrantsUntrustedEntryWrite(d, spawn, selfName)) throw new Error(`log_dir_untrusted_acl:${d}; its ACL lets another account add or remove entries, and launchd reopens the logs through it on every start`);
	};
	const walkChain = (p: string, includeLeaf: boolean): void => {
		const chain = resolveKernelChain(p, lstat, readlink);
		for (const point of [p, ...chain.hops, chain.dest]) {
			for (let d = includeLeaf && point === p ? p : dirname(point), prev = ""; d !== prev; prev = d, d = dirname(d)) check(d);
		}
	};
	walkChain(logDir, true);
	walkChain(`${logDir}/daemon.out.log`, false);
	walkChain(`${logDir}/daemon.err.log`, false);
};

/** Planned log mkdir destinations must not occupy a protected file: ensureDirWritable creates the log
 * directory and every missing ancestor through its LEXICAL spelling, so a ".." leg ("--log-dir
 * /runtime/bin/bun/../fleet-logs") creates /runtime/bin/bun as a DIRECTORY when that sibling executable is
 * temporarily absent, and the append probe only ever checks the two log files. Refuse a planned destination
 * that lands on a protected path before anything is created. */
export const assertLogDirsClearOfProtected = (logDir: string, protectedPaths: string[]): void => {
	// The same walk ensureDirWritable performs: the log directory and each missing ancestor, in raw spelling.
	const planned: string[] = [];
	for (let d = logDir; ;) {
		let exists = true;
		try { statSync(d); } catch { exists = false; }
		if (exists) break;
		planned.push(d);
		const parent = dirname(d);
		if (parent === d) break;
		d = parent;
	}
	// Compare through the kernel resolution of both spellings (the house reaches() rule: on POSIX only the
	// resolved form is what creation reaches; on Windows the Win32 layer folds ".." lexically, so the raw and
	// joined spellings reach too), under the DESTINATION volume's name rules: NFC on darwin, case-folded
	// when the volume holding the directory folds case, never folded or raw by platform alone.
	const fold = process.platform === "win32" ? foldCase : volumeNameNorm(logDir);
	const keys = new Set(protectedPaths.map((p) => fold(resolveDest(p))));
	for (const p of planned) {
		if (keys.has(fold(resolveDest(p))) || (process.platform === "win32" && (keys.has(fold(p)) || keys.has(fold(join(p)))))) throw new Error(`log_dir_overlaps_protected:${p}; a directory created there would occupy a protected executable or source path`);
	}
};

/** The database file's identity for the install race checks: device, inode, size and modification times, or
 * undefined when the path is confirmed absent. Any change means the file the format probe validated is not
 * the file the daemon would open. */
export const dbInstallIdentity = (db: string, lstat: typeof lstatSync = lstatSync): string | undefined => {
	try {
		const s = lstat(db);
		// Eligibility is part of the capture, at the probe and at the pre-bootstrap re-check: assertDbFilesUsable
		// checked it earlier, but a hard link added in between changes nothing in the identity string below
		// (a ctime shift is not part of the comparison either), while the store refuses the multiply-linked
		// file with UNSAFE_DB_PATH after the job registered. Refuse here instead.
		if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1) throw new Error("db_not_regular_file");
		return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Only ENOENT reads as no identity: ENOTDIR means a parent component stopped being a directory after
		// the overlap checks, so bootstrap would fail to create the database there. Refuse instead of
		// validating an absent database.
		if (code === "ENOENT") return undefined;
		if (code === "ENOTDIR") throw new Error(`db_not_inspectable:${db}`);
		throw error;
	}
};

/** Returns the probed database's identity at the format probe (undefined = confirmed absent). The caller
 * re-checks that identity just before bootstrap: a database created or replaced after its probe never had
 * its cap and format validated for the state the daemon will open. */
export const installDbPreflight = (o: { db: string; cap?: number; logDir: string }, plistDest: string, lock: string, probe: (db: string, cap: number) => void = assertDbFormatUsable, query?: SiblingQuery): string | undefined => {
	assertDbFilesUsable(o.db, o.cap ?? 2, false); // repeat under the lock: a concurrent apply can have created a directory at this path since the pre-lock check
	assertDbSeparateFromLogs(o.db, o.logDir, plistDest, lock, true, false, query); // under the apply lock, before any service file is created or the plist is published
	const identity = dbInstallIdentity(o.db); // BEFORE the probe: a creation after this stat is caught by the caller's pre-bootstrap check even when the probe then validates the new file
	probe(o.db, o.cap ?? 2); // only now: the database overlaps nothing, so a read-only open may create its sidecars
	return identity;
};

/** First-install race: the format probe skips an absent database without recording a cap, and the apply lock
 * excludes only other applies. A Fleet process that opens the path before bootstrap creates the database with
 * its own cap, and the installed daemon refuses it on every start; one that REPLACES a probed database swaps
 * in a file whose cap and format were never checked. Refuse any change of identity since the probe instead of
 * bootstrapping onto it. Run this with nothing awaited between it and the bootstrap. */
export const assertDbSameSinceProbe = (db: string, identityAtProbe: string | undefined, lstat: typeof lstatSync = lstatSync): void => {
	const now = dbInstallIdentity(db, lstat);
	if (identityAtProbe === undefined) {
		if (now !== undefined) throw new Error(`db_created_during_install:${db}; another process created it after the format probe: check its cap and format, then run install again`);
	} else if (now !== identityAtProbe) throw new Error(`db_replaced_during_install:${db}; the database changed after its format probe: check its cap and format, then run install again`);
	// The identity string covers the main file only: apply the same single-link rule to the -wal/-shm
	// sidecars and the -journal rollback journal, or a hard-linked sidecar the store refuses on every start
	// slips past the pre-bootstrap recheck. This runs on BOTH branches: with the main file still absent a
	// restore tool can leave a directory at -wal or -journal after the probe, and StoreCore rejects it before
	// it ever creates the main database (a directory at -journal blocks the WAL-mode switch on bootstrap).
	for (const suffix of ["-wal", "-shm", "-journal"]) {
		let side;
		try { side = lstat(`${db}${suffix}`); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; continue; }
		if (!side.isFile() || side.isSymbolicLink() || side.nlink !== 1) throw new Error("db_not_regular_file");
	}
};

export async function withApplyLock<T>(lockFile: string, fn: () => Promise<T>): Promise<T> {
	ensureDirWritable(dirname(lockFile), 0o700); // the private lock directory, and any new parents it needs
	const { dlopen } = await import("bun:ffi");
	const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: ["int", "int"], returns: "int" } });
	try {
		// Never follow a symlink: chmodding through one could narrow the mode of an unrelated file the operator can open.
		let fd: number;
		// Only a lock file this call creates gets its mode set: an existing file at the path is not proven to be ours, and chmod would narrow its permissions.
		let createdLock = false;
		try {
			try { fd = openSync(lockFile, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); createdLock = true; }
			catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; fd = openSync(lockFile, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)); }
		}
		catch (error) { throw (error as NodeJS.ErrnoException).code === "ELOOP" ? new Error("apply_lock_is_symlink") : error; }
		try {
			const lockStat = fstatSync(fd);
			if (!lockStat.isFile()) throw new Error("apply_lock_not_regular");
			// A lock file this tool made has one name. Another name for the inode means the path is a hard link to some other file (a sibling's
			// database or log, say): chmod would narrow that file's mode, so refuse before touching it.
			if (lockStat.nlink > 1) throw new Error("apply_lock_is_hard_linked");
			if (createdLock) {
				// A restrictive umask must not leave a lock file the next apply cannot reopen; the inode stays.
				// The name stays even when this fails: another apply may already hold or wait on that inode, and removing the name would let a second lock file take its place.
				fchmodSync(fd, 0o600);
			}
			const LOCK_EX = 2, LOCK_NB = 4;
			if (lib.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) throw new Error("apply_in_progress");
			return await fn();
		} finally { closeSync(fd); }
	} finally { lib.close(); } // closed on every path, including a refused (for example symlinked) lock
}

/** The other name of the same daemon: the default label and the guide's dev.gjc.fleet-daemon. Installing either while the other is registered would register the daemon twice, which retries against the first one's owner lease, so both registration orders are refused. An unrelated explicit label is a deliberate choice. */
export const counterpartLabel = (label: string): string | undefined => (label === DEFAULT_LABEL ? LEGACY_LABEL : label === LEGACY_LABEL ? DEFAULT_LABEL : undefined);
/** Returns the reason to refuse, if any. */
export async function legacyRegistration(label: string, uid: number, home: string, printer: Printer): Promise<string | undefined> {
	const other = counterpartLabel(label);
	if (other === undefined) return undefined;
	try { lstatSync(plistPath(other, home)); return `${other} has a plist in LaunchAgents`; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `${other} plist could not be inspected`; }
	const state = await printer(`gui/${uid}/${other}`);
	if (state.code === 0) return `${other} is loaded`;
	if (state.code !== LAUNCHCTL_SERVICE_NOT_FOUND) return `${other} state is unclear (launchctl print exited ${state.code})`;
	return undefined;
}

/** Advisory only: after one label is uninstalled, warn when the other is still registered. A failed check must not change the uninstall's outcome, so it becomes a warning of its own. */
export async function counterpartWarning(label: string, uid: number, home: string, printer: Printer): Promise<string | undefined> {
	const other = counterpartLabel(label);
	if (other === undefined) return undefined;
	try {
		const reason = await legacyRegistration(label, uid, home, printer);
		return reason ? `${reason}; this command only removed ${label}` : undefined;
	} catch { return `the state of ${other} could not be checked`; }
}

export type InstallOptions = {
	printer?: Printer; // loaded-service lookup; without it the live registration is not consulted
	hasAcl?: (path: string) => boolean;
	signals?: { on(name: string, handler: () => void): unknown; off(name: string, handler: () => void): unknown };
	exit?: (code: number) => void;
	report?: (message: string) => void;
	testHooks?: { stagingSuffix?: string }; // tests pin the staging name instead of stubbing Math.random across an await
	/** Run after the awaited service-state query and again inside the rollback-protected block immediately
	 *  before bootstrap: the database the daemon will open must still be the one install validated (the
	 *  awaited launchctl answer is a preemption window, and the registration is the last point before
	 *  launchd hands the file to the daemon). */
	dbGuard?: () => void;
};
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

/**
 * Writes the plist, then bootstraps it. If bootstrap fails, the plist is put back as it was: the previous
 * content when one existed, otherwise removed, so a reported failure leaves nothing for launchd to start at login.
 */
export async function installService(target: string, plist: string, run: Launchctl, uid: number, inspect: typeof lstatSync = lstatSync, options: InstallOptions = {}): Promise<number> {
	ensureDirWritable(dirname(target)); // a LaunchAgents this invocation creates must accept the staged plist despite a restrictive umask
	let stat: ReturnType<typeof lstatSync> | undefined;
	try {
		stat = inspect(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // only confirmed absence counts as absent
		stat = undefined;
	}
	if (stat?.isSymbolicLink()) throw new Error("target_is_symlink");
	if (stat && !stat.isFile()) throw new Error("target_not_regular_file");
	// The proposed plist must carry a Label this scanner can confirm: writing an unreadable plist (or
	// accepting one because an unreadable existing file "matched" it) would plant a file no later
	// command can own, so refuse before any write.
	const proposed = topLevelLabel(plist);
	if (proposed === undefined) throw new Error("proposed_plist_invalid");
	const read = stat ? readRegularFileWithMode(target) : undefined;
	const previous = read?.bytes;
	if (previous !== undefined && topLevelLabel(previous) !== proposed) throw new Error("target_label_mismatch"); // another job's plist: leave it alone, like uninstall
	// A job already loaded under this label from another path belongs to someone else: never replace its configuration.
	if (options.printer) {
		const state = await options.printer(`gui/${uid}/${proposed}`);
		if (state.code === 0) { if (!samePlistPath(state.path, target)) throw new Error("label_loaded_from_another_path"); }
		else if (state.code !== LAUNCHCTL_SERVICE_NOT_FOUND) throw new Error(`service_state_unclear:${state.code}`);
	}
	options.dbGuard?.();
		// A rename publishes a new inode, which drops a file-specific ACL: keep the inode when the file has one.
	// The ACL is inspected at the publication decision below, not here: an ACL added between the first read
	// and the decision must not be dropped, and an inspection that cannot be established refuses there.
	const hasAclFn = options.hasAcl ?? fileHasAcl;
	// A first install or an interrupted one must not leave a RunAtLoad plist behind: the handlers are in
	// place before anything is published, and roll the plist back before the process exits.
	const sigs = Object.keys(SIGNAL_NUMBERS) as (keyof typeof SIGNAL_NUMBERS)[];
	const signals = options.signals ?? process;
	// The inode this install publishes: rollback must not remove or overwrite a byte-identical replacement.
	let published: { dev: number; ino: number } | undefined;
	const restore = (): string => {
		let current: FileSnapshot | undefined;
		try {
			current = existsSync(target) ? readRegularFileWithMode(target) : undefined;
		} catch {
			return "skipped (its current state could not be read)"; // cannot confirm what is there now: leave it alone
		}
		// When the published inode is known, both its identity and its bytes must match; before it is known (an
		// interrupt during the publish itself) the bytes alone decide, as before.
		if (!current?.bytes.equals(Buffer.from(plist)) || (published !== undefined && (current!.dev !== published.dev || current!.ino !== published.ino))) return "skipped (it changed after it was published)"; // another install changed or replaced it: leave it alone
		if (previous) {
			// The method follows the ACL of the inode that is there now: one added while bootstrap was pending counts. An ACL state that cannot be read leaves the inode alone.
			let aclNow: boolean;
			try { aclNow = hasAclFn(target); } catch { return "skipped (its ACL could not be inspected)"; }
			if (aclNow) writeFileInPlace(target, previous, current); // same inode: the ACL and the current mode stay
			else writeFileAtomic(target, previous, current.mode & 0o777); // restore the previous bytes; the mode is whatever the published file has now, so a later chmod is not reverted
			return "restored";
		}
		rmSync(target, { force: true });
		return "removed";
	};
	const runRestore = (): string => { try { return restore(); } catch { return "failed"; } };
	let bootstrapped = false; // once bootstrap returned 0 a job may be registered: an interrupt then must not remove the plist it would load at the next login
	const handlers = sigs.map((name) => {
		const handler = () => {
			if (bootstrapped) {
				options.report?.(`interrupted by ${name} after bootstrap returned 0: the registration was not verified; ${target} was left in place and ${proposed} may be loaded: run \`launchctl print gui/${uid}/${proposed}\` and confirm the path before you rely on or remove it`);
				(options.exit ?? ((c: number) => process.exit(c)))(128 + SIGNAL_NUMBERS[name]);
				return;
			}
			const outcome = runRestore(); // must run even when no reporter is configured: the rollback itself is not optional
			options.report?.(`interrupted by ${name}: rollback ${outcome}; a launchctl bootstrap that was already running may still register the job: wait until no launchctl bootstrap process is running (pgrep -f 'launchctl bootstrap' returns nothing), then check launchctl print gui/${uid}/${proposed} before you retry`);
			(options.exit ?? ((c: number) => process.exit(c)))(128 + SIGNAL_NUMBERS[name]);
		};
		signals.on(name, handler);
		return [name, handler] as const;
	});
	try {
		if (read) {
			// Re-read right before replacing: a plist swapped since the first read is not ours to overwrite.
			let again: FileSnapshot;
			try { again = readRegularFileWithMode(target); } catch { throw new Error("target_changed_during_install"); }
			if (again.dev !== read.dev || again.ino !== read.ino || again.mtimeMs !== read.mtimeMs || again.size !== read.size || !again.bytes.equals(read.bytes)) throw new Error("target_changed_during_install");
			if (hasAclFn(target)) {
				// The verified file carries an ACL: keep the inode (and the ACL). The ACL is inspected at
				// this decision, not when the file was first read: one added in between must not be dropped,
				// and an inspection that throws propagates, refusing a rename that could drop it.
				try { writeFileInPlace(target, plist, again); } catch (error) {
					try { writeFileInPlace(target, again.bytes, again); } catch { /* best effort: the original failure is the one reported */ } // a failed in-place write must not leave the proposed plist live
					throw error;
				}
			} else writeFileAtomic(target, plist, again.mode & 0o777); // the mode of the final snapshot: a chmod made while the printer ran is kept
		} else {
			// A first install publishes without replacing: the absence was checked before this write, and a
			// rename would silently take over a file another tool created in between, ownership unread.
			writeFileAtomicNoClobber(target, plist, undefined, options.testHooks?.stagingSuffix);
		}
		// Record the published inode so the rollback never removes or overwrites a byte-identical replacement.
		try { const pst = inspect(target); published = { dev: pst.dev, ino: pst.ino }; }
		catch (error) {
			// The publish succeeded but its identity cannot be recorded: roll back best-effort so no live RunAtLoad plist is left behind.
			const outcome = runRestore(); // runs even with no reporter configured
			options.report?.(`the published plist could not be inspected; rollback ${outcome}`);
			throw error;
		}
		let code: number;
		try {
			// The final guard runs INSIDE the rollback-protected block: a refusal after publication rolls the
			// published plist back like a bootstrap failure, or the next GUI login starts the rejected
			// configuration. The guard's error stays the reported one.
			options.dbGuard?.();
			code = await run("bootstrap", `gui/${uid}`, target);
		} catch (error) {
			const outcome = runRestore();
			if (outcome !== "restored" && outcome !== "removed") options.report?.(`install failed; rollback ${outcome}`); // the original error stays the reported one
			throw error;
		}
		if (code !== 0) { const outcome = runRestore(); if (outcome !== "restored" && outcome !== "removed") options.report?.(`bootstrap failed; rollback ${outcome}`); return code; }
		bootstrapped = true;
		// launchctl reads the plist by pathname: a writer that replaced the file after the identity check above can have launchd register a
		// different job and still get 0. Confirm launchd now holds this label from this path; when it does not, report a failed install and
		// leave the replacement alone (it is not ours to stop or delete).
		if (options.printer) {
			let state: { code: number; path?: string };
			try { state = await options.printer(`gui/${uid}/${proposed}`); }
			catch (error) {
				options.report?.(`bootstrap returned 0 but the registration could not be checked (${(error as Error).message}); ${target} stays in place and ${proposed} may be loaded: run \`launchctl print gui/${uid}/${proposed}\` and confirm the path before you rely on or remove it`);
				return 1;
			}
			// Confirmed absent: nothing is registered, so the plist this call published must not stay behind to start at the next login. The rollback
			// only touches the inode this call published; a replacement by another writer is left alone like in every other rollback.
			if (state.code === LAUNCHCTL_SERVICE_NOT_FOUND) {
				const outcome = runRestore();
				options.report?.(`bootstrap returned 0 but launchd does not hold ${proposed}; rollback ${outcome}`);
				return 1;
			}
			if (state.code !== 0 || !samePlistPath(state.path, target)) {
				options.report?.(`bootstrap returned 0 but launchd does not hold ${proposed} from ${target}: the plist may have been replaced while it was loading; inspect it and \`launchctl print gui/${uid}/${proposed}\`; nothing was stopped or removed`);
				return 1;
			}
			// launchctl print answers for the label, not for the file: a tool that removed or replaced the plist while the query ran can still
			// leave the original path in the answer. Recheck what is on disk now; nothing is stopped or removed on this path.
			let unchanged = false;
			try {
				const now = readRegularFileWithMode(target); // one descriptor for identity and bytes; never blocks on a writerless FIFO
				unchanged = published !== undefined && now.dev === published.dev && now.ino === published.ino && now.bytes.equals(Buffer.from(plist));
			} catch { unchanged = false; }
			if (!unchanged) {
				options.report?.(`bootstrap returned 0 but the plist at ${target} is missing or changed since it was published: ${proposed} may be registered but its login configuration is not verified; inspect the file and \`launchctl print gui/${uid}/${proposed}\`; nothing was stopped or removed`);
				return 1;
			}
		}
		return code;
	} finally {
		for (const [name, handler] of handlers) signals.off(name, handler);
	}
}

export type Launchctl = (...args: string[]) => Promise<number>;
/** `launchctl print` exits 113 when the service is not in the domain: confirmed absence, not a query error. */
export const LAUNCHCTL_SERVICE_NOT_FOUND = 113;
/**
 * Removes the verified plist first, then stops the service. Removing first proves the delete permission
 * before anything is stopped (a directory ACL can allow delete yet deny adding files, so W_OK says
 * nothing) and means an interruption leaves a running job that is no longer eligible at the next login,
 * never the reverse. A failed `bootout` puts the plist back. A `print` failure that is not confirmed absence
 * keeps everything and returns the failure code, so an unclear state is never reported as removed. A service
 * loaded from another path is never stopped or removed.
 */
export async function uninstallService(label: string, uid: number, run: Launchctl, remove: (path: string) => void, home = homedir(), refused: (reason: string) => void = () => {}, printer?: Printer, interrupt: { signals?: InstallOptions["signals"]; exit?: (code: number) => void } = {}, testHooks?: { readRegularFileWithMode?: typeof readRegularFileWithMode; linkSync?: typeof linkSync }): Promise<number> {
	if (!LABEL.test(label)) throw new Error("invalid_label"); // refuse traversal or separators before any path is built, same as install
	const target = plistPath(label, home);
	// Verify the plist belongs to this label before changing the service or the file (label chars need no XML
	// unescaping). Only ENOENT counts as absent: an unreadable plist means an unclear state, so refuse before
	// any print or bootout rather than severing a service whose plist we cannot inspect.
	// Identity (inode, size, mtime) and bytes come from the same open descriptor in both snapshots, so a
	// replacement between reading the bytes and recording the identity cannot be mistaken for the checked file.
	let checked: FileSnapshot | undefined; // raw bytes: decoded text can hide differences (invalid UTF-8 all reads as U+FFFD)
	try {
		checked = readRegularFileWithMode(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") checked = undefined;
		else { refused("the plist is unreadable or not a regular file"); return 1; } // keep the service and the file, report the refusal
	}
	if (checked !== undefined && topLevelLabel(checked.bytes) !== label) { refused(`the plist does not carry the Label ${label} as a well-formed top-level key`); return 1; } // mismatched Label: keep the plist, report the refusal
	const domain = `gui/${uid}/${label}`;
	const state = printer ? await printer(domain) : { code: await run("print", domain) };
	const printed = state.code;
	if (printed === 0) {
		if (printer && !samePlistPath(state.path, target)) { refused("the service is loaded from another path, so it was not stopped and the plist was not touched"); return 1; }
		if (printer && checked !== undefined) {
			// The path match alone does not prove the loaded definition is this plist's: the job may have been
			// loaded from bytes the plist no longer holds (replaced after bootstrap), and the bootout stops the
			// LOADED definition. Confirm the loaded arguments against the plist's ProgramArguments first.
			const root = plistRoot(checked.bytes);
			let plistArgs: string[] | null;
			try { plistArgs = root === undefined ? null : rootArr(root, "ProgramArguments", basename(target)); } catch { refused("the plist's ProgramArguments cannot be read, so the loaded definition cannot be confirmed; nothing was stopped or removed"); return 1; }
			const loaded = state.args;
			const same = loaded === undefined ? plistArgs === null : loaded !== null && plistArgs !== null && loaded.length === plistArgs.length && loaded.every((a, i) => a === plistArgs[i]);
			if (!same) { refused(loaded === null ? "the loaded job's arguments cannot be read, so its definition cannot be confirmed against the plist; nothing was stopped or removed" : "the loaded job's arguments do not match the plist's ProgramArguments (the plist may have been replaced after the job was loaded), so it was not stopped and the plist was not touched"); return 1; }
		}
	} else if (printed !== LAUNCHCTL_SERVICE_NOT_FOUND) {
		refused(`launchctl print exited ${printed}, so the service state is unclear; nothing was stopped or removed`);
		return printed; // state unclear: keep the plist, report the failure
	}
	// A stop with no plist on disk to put back: an interrupt leaves the stop possibly still running and nothing on disk records it, so say it.
	const stopWithoutPlist = async (): Promise<number> => {
		const sg = interrupt.signals ?? process;
		const hs = (Object.keys(SIGNAL_NUMBERS) as (keyof typeof SIGNAL_NUMBERS)[]).map((name) => {
			const handler = () => {
				refused(`interrupted by ${name}: there was no plist to put back and the stop of ${label} may still be running; wait until no launchctl bootout process is running (pgrep -f 'launchctl bootout' returns nothing), then check launchctl print gui/${uid}/${label} before you run uninstall again or register the label again`);
				(interrupt.exit ?? ((c: number) => process.exit(c)))(128 + SIGNAL_NUMBERS[name]);
			};
			sg.on(name, handler);
			return [name, handler] as const;
		});
		try { return await run("bootout", domain); }
		finally { for (const [name, handler] of hs) sg.off(name, handler); }
	};
	// Only ENOENT confirms the plist is gone: any other inspection error means the path could not be checked, and an
	// unverified path must never read as a finished uninstall.
	const loginPlistRemains = (): boolean | undefined => { try { lstatSync(target); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; return undefined; } };
	let now: FileSnapshot | undefined;
	try {
		now = readRegularFileWithMode(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") now = undefined;
		else { refused("the plist could not be re-checked after the service was queried"); return 1; } // leave it alone
	}
	if (checked === undefined) {
		// Absent at both checks: there is nothing to remove, and a plist published after the last check was
		// never verified, so it is never deleted here.
		if (now !== undefined) { refused("a plist appeared while the service was queried and was never checked"); return 1; }
		if (printed === 0) {
			// Loaded from this very path, plist already gone: stop it. A writer that does not follow this tool can publish a
			// plist at the live path while the stop runs, and that plist can start the job at the next login, so recheck the
			// path after the stop, like the outcome that removed a plist does.
			const code = await stopWithoutPlist();
			if (code !== 0) return code;
			const remainsAfterStop = loginPlistRemains();
			if (remainsAfterStop !== false) {
				refused(remainsAfterStop === true
					? `a plist was published at ${target} while the service was stopped and can start ${label} at the next login; it was left in place, so this is not a complete uninstall: inspect it`
					: `the plist at ${target} could not be checked after the service was stopped, so this is not a complete uninstall: inspect it`);
				return 1;
			}
		}
		return 0;
	}
	let backup: string | undefined;
	if (now !== undefined) {
		// Identity catches a rename (new inode); bytes catch an in-place rewrite inside one mtime tick.
		if (now.dev !== checked.dev || now.ino !== checked.ino || now.mtimeMs !== checked.mtimeMs || now.size !== checked.size || !now.bytes.equals(checked.bytes)) { refused("the plist was replaced while the service was queried; the replacement was left in place"); return 1; } // leave its replacement
		if (printed === 0) {
			// A second name for the same inode keeps the original file with its ACL and mode until the service is stopped.
			// No stop runs when the service is confirmed absent, so no recovery name is needed there, and a directory
			// that allows deleting entries but denies adding them must not block removing the plist.
			const keep = join(dirname(target), `.${basename(target)}.uninstall-${process.pid}`);
			try { linkSync(target, keep); backup = keep; } catch {
				// Without a recovery copy a failed stop could not be undone (the original and its ACL would be gone), and stopping
				// first could leave a stopped service whose plist cannot be deleted: so nothing is stopped or removed.
				refused("the directory does not allow keeping a recovery copy of the plist, so the service was not stopped and the plist was not removed");
				return 1;
			}
		}
	}
	let keepBackup = false;
	let keptWhy = ""; // the full explanation after "the plist could not be put back", for the caller that reports it
	const putBack = (): "restored" | "retained" | "none" => {
		const readFile = testHooks?.readRegularFileWithMode ?? readRegularFileWithMode;
		const link = testHooks?.linkSync ?? linkSync;
		if (now === undefined || backup === undefined) return "none";
		// The recovery name must still be the verified inode with the verified bytes: a writer holding it open could
		// have changed the contents, and another tool could have replaced the name, since verification. One descriptor
		// (O_NONBLOCK, fstat before read) supplies identity and bytes, so a replacement cannot split the two checks
		// or turn the read into a blocking open of a non-regular file.
		let snap: FileSnapshot;
		try { snap = readFile(backup!); } catch (error) {
			keepBackup = true;
			if ((error as NodeJS.ErrnoException).code === "ENOENT") { keptWhy = " (the recovery copy is missing)"; return "retained"; } // another process removed it: nothing is left to restore from, so do not claim it is kept
			keptWhy = ` (the recovery copy could not be verified); the recovery copy is kept at ${backup}`; return "retained"; // never restore bytes that could not be verified
		}
		if (snap.dev !== now.dev || snap.ino !== now.ino) { keepBackup = true; keptWhy = ` (the recovery copy was replaced while the service was being stopped); the replacement is at ${backup}`; return "retained"; }
		if (snap.size !== now.size || !snap.bytes.equals(now.bytes)) { keepBackup = true; keptWhy = ` (its contents changed while the service was being stopped); the original is kept at ${backup}`; return "retained"; }
		try { link(backup!, target); } catch (error) {
			// EEXIST means the destination is occupied, not that the original is back: only the verified inode counts as
			// restored, and a writer that relinked the original inode and then edited it changes the bytes under both
			// names, so the live bytes must still be the verified ones (same snapshot check as after a successful link).
			let live: FileSnapshot | undefined;
			if ((error as NodeJS.ErrnoException).code === "EEXIST") { try { live = readFile(target); } catch { live = undefined; } }
			if (live !== undefined && live.dev === now.dev && live.ino === now.ino) {
				if (live.size !== now.size || !live.bytes.equals(now.bytes)) { keepBackup = true; keptWhy = ` (the live plist no longer has the verified bytes); ${backup} names the same inode and was left in place`; return "retained"; }
				return "restored";
			}
			keepBackup = true; // never delete the only copy of the original
			keptWhy = `${(error as NodeJS.ErrnoException).code === "EEXIST" ? " (another plist is in its place and was left alone)" : ""}; the original is kept at ${backup}`;
			return "retained";
		}
		// The recovery name could have been replaced between the check and the link: confirm what was actually restored.
		// A mismatch means the link published unchecked bytes. Per Jerome's decision (option A), do NOT auto-delete:
		// the unchecked plist may still load at the next login, but deleting it risks removing a foreign plist in a
		// TOCTOU race. Preserve the backup and warn that an unverified plist may still be loaded.
		const warnUnverified = (reason: string): "retained" => {
			keepBackup = true;
			keptWhy = ` ${reason}; an unverified plist may still be loaded at ${target}; verify the recovery copy at ${backup} before using it`;
			return "retained";
		};
		try {
			const st2 = readFile(target);
			if (st2.dev !== now.dev || st2.ino !== now.ino || st2.size !== now.size || !st2.bytes.equals(now.bytes)) {
				return warnUnverified("(the recovery copy was replaced while it was being restored)");
			}
		} catch {
			return warnUnverified("(the restore could not be verified)");
		}
		return "restored";
	};
	// Delete the recovery name only while it is still the verified inode: another tool can replace it while the stop is
	// pending (the shared apply lock does not cover that writer), and a replacement is left in place and named.
	const removeBackup = () => {
		if (backup === undefined || now === undefined || keepBackup) return;
		// One descriptor supplies identity and bytes (O_NONBLOCK, fstat before read): a replacement cannot split the
		// two checks or turn the read into a blocking open of a non-regular file.
		let snap: FileSnapshot;
		try { snap = readRegularFileWithMode(backup); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // already gone
			keepBackup = true; refused(`the recovery copy ${backup} could not be verified or removed; delete it by hand`); return;
		}
		if (snap.dev !== now.dev || snap.ino !== now.ino) { keepBackup = true; refused(`the recovery copy ${backup} was replaced; the replacement was left in place`); return; }
		// A freed inode can be reused by a replacement, so identity alone is not enough: the bytes must still be the verified ones.
		if (snap.size !== now.size || !snap.bytes.equals(now.bytes)) { keepBackup = true; refused(`the recovery copy ${backup} changed while the service was being stopped; it was left in place`); return; }
		try { rmSync(backup, { force: true }); } catch { keepBackup = true; refused(`the recovery copy ${backup} could not be removed; delete it by hand (it sits in the nearest existing ancestor when the database or log directory does not exist yet)`); }
	};
	// An interrupt between removing the plist and the end of the stop must leave a recoverable state: the plist is put back
	// (or its recovery copy is kept and named), and the message says the stop may already have happened. With no stop
	// coming there is no recovery name, so no handlers are registered.
	const sigs = Object.keys(SIGNAL_NUMBERS) as (keyof typeof SIGNAL_NUMBERS)[];
	const signals = interrupt.signals ?? process;
	const handlers = backup === undefined ? [] : sigs.map((name) => {
		const handler = () => {
			const outcome = putBack();
			// Say what actually happened to the plist; the stop status is unknown either way.
			const restored = outcome === "retained" ? `the plist could not be put back${keptWhy}` : "the plist was put back";
			refused(`interrupted by ${name}: ${restored}; the service may or may not have been stopped; wait until no launchctl bootout process is running (pgrep -f 'launchctl bootout' returns nothing), then check launchctl print gui/${uid}/${label} and run uninstall again`);
			removeBackup(); // a cleanup failure is reported on its own, after the outcome
			(interrupt.exit ?? ((c: number) => process.exit(c)))(128 + SIGNAL_NUMBERS[name]);
		};
		signals.on(name, handler);
		return [name, handler] as const;
	});
	try {
		if (now !== undefined) {
			// Recheck the recovery copy before removing the live plist: if another process removed or replaced
			// the backup since it was created, removing the target would leave no verified copy to restore.
			if (backup !== undefined && checked !== undefined) {
				let backupNow: ReturnType<typeof readRegularFileWithMode> | undefined;
				try { backupNow = readRegularFileWithMode(backup); } catch { /* missing or unreadable */ }
				if (backupNow === undefined || backupNow.dev !== checked.dev || backupNow.ino !== checked.ino || backupNow.size !== checked.size || !backupNow.bytes.equals(checked.bytes)) {
					refused("the recovery copy was replaced or removed before the plist could be deleted; the service was not stopped and the plist was not removed");
					removeBackup();
					keepBackup = true;
					return 1;
				}
			}
			try { remove(target); } catch {
				// Report the refusal first: a recovery-name cleanup that also fails must not swallow it or let the finally block report a finished uninstall.
				refused("the plist could not be removed, so the service was not stopped");
				removeBackup();
				keepBackup = true; // no second cleanup attempt from the finally block
				return 1;
			} // delete permission proven (or refused) before anything stops
		}
		if (printed === 0) {
			// bootout stops whatever holds the label: recheck that it is still this plist's registration. Another operator can have unloaded the
			// checked job and registered the label from a different plist since the first print. The window only narrows; a foreign writer
			// that registers after this check still needs coordination outside this tool.
			if (printer) {
				let again: { code: number; path?: string } | undefined;
				let why = "";
				try { again = await printer(domain); } catch (error) { why = `could not be rechecked (${(error as Error).message})`; }
				if (again !== undefined && again.code === LAUNCHCTL_SERVICE_NOT_FOUND) { // already gone: nothing is left to stop
					const remainsAfterGone = loginPlistRemains();
					if (remainsAfterGone !== false) {
						// Not a finished uninstall, so the operator still needs the original plist and its ACL: keep the recovery copy and name it.
						keepBackup = true;
						refused(remainsAfterGone === true
							? `the job ${label} is no longer registered, but a plist was published again at ${target} and can start it at the next login; it was left in place, so this is not a complete uninstall: inspect it${backup === undefined ? "" : `; the original plist is kept at ${backup}`}`
							: `the job ${label} is no longer registered, and the plist at ${target} could not be checked, so this is not a complete uninstall: inspect it${backup === undefined ? "" : `; the original plist is kept at ${backup}`}`);
						return 1;
					}
					return 0;
				}
				// The plist is already removed here, so a case alias of its basename can no longer be proven against
				// the file on a case-folding volume: the exact path the first print verified is the same registration;
				// anything else still fails closed.
				if (again === undefined || again.code !== 0 || (again.path !== state.path && !samePlistPath(again.path, target))) {
					if (again !== undefined) why = again.code === 0 ? "is now loaded from another path" : `could not be rechecked (launchctl print exited ${again.code})`;
					const outcome = putBack();
					refused(`the registration of ${label} ${why}, so it was not stopped; ${outcome === "retained" ? `the plist could not be restored${keptWhy}` : outcome === "restored" ? "the plist was put back" : "there was no plist to put back"}; inspect launchctl print ${domain} before you run uninstall again`);
					return 1;
				}
			}
			let code: number;
			try { code = backup === undefined ? await stopWithoutPlist() : await run("bootout", domain); } catch (error) { if (putBack() === "retained") refused(`the service could not be stopped and the plist could not be restored${keptWhy}`); throw error; } // a stop that never ran leaves the service as it was
			if (code !== 0) { if (putBack() === "retained") refused(`the service could not be stopped and the plist could not be restored${keptWhy}`); return code; } // the service is still running: the plist is back as it was
		}
		// Another writer can publish a plist at the live path after this call removed it (or after it vanished before the
		// removal): report that instead of a finished uninstall (the window only narrows).
		const remainsAtEnd = loginPlistRemains();
		if (remainsAtEnd !== false) {
			// Not a finished uninstall, so the operator still needs the original plist and its ACL: keep the recovery copy and name it.
			keepBackup = true;
			refused(remainsAtEnd === true
				? (now !== undefined
					? `the plist at ${target} was published again after this uninstall removed it and can start ${label} at the next login; it was left in place, so this is not a complete uninstall: inspect it${backup === undefined ? "" : `; the original plist is kept at ${backup}`}`
					: `a plist was published at ${target} while this uninstall ran and can start ${label} at the next login; it was left in place, so this is not a complete uninstall: inspect it`)
				: `the plist at ${target} could not be checked at the end of this uninstall, so this is not a complete uninstall: inspect it${backup === undefined ? "" : `; the original plist is kept at ${backup}`}`);
			return 1;
		}
		return 0;
	} finally {
		for (const [name, handler] of handlers) signals.off(name, handler);
		// A cleanup failure is reported on its own and never replaces the outcome of the stop (its status or error).
		// No completion claim here: on a failed stop the plist is back and the command returns the stop's status.
		removeBackup();
	}
}

function parse(args: string[]) {
	const flags = new Map<string, string>();
	let apply = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--apply") apply = true;
		else if (["--bun", "--repo", "--db", "--label", "--log-dir", "--cap"].includes(a) && args[i + 1] && !flags.has(a)) flags.set(a, args[++i]!);
		else throw new Error(`unknown_or_repeated_option:${a}`);
	}
	return { flags, apply };
}

export function isExecutableFile(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.X_OK);
		return true;
	} catch { return false; }
}

async function launchctl(...args: string[]): Promise<number> {
	// Absolute path: a PATH-resolved wrapper must not decide whether a job is still registered.
	// `print` dumps service state, including `launchctl setenv` values: use `launchctlPrint`, which never shows it.
	const proc = Bun.spawn(["/bin/launchctl", ...args], { stdout: "inherit", stderr: "inherit" });
	return proc.exited;
}

/** `launchctl print`: its output stays in memory and only the loaded plist path is read from it; nothing is echoed to the terminal or logs. */
const launchctlPrint: Printer = async (domain) => {
	const proc = Bun.spawn(["/bin/launchctl", "print", domain], { stdout: "pipe", stderr: "ignore" });
	// A stalled query would hold the apply lock for good: end it after a deadline and report the state as unknown (a throw), never as absent.
	let timedOut = false;
	const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, 30_000);
	try {
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (timedOut) throw new Error("launchctl print timed out after 30 seconds");
		return { code, path: code === 0 ? loadedServicePath(stdout) : undefined, args: code === 0 ? (loadedServiceArgumentsUnreadable(stdout) ? null : loadedServiceArguments(stdout)) : undefined };
	} finally { clearTimeout(timer); }
};

// One lock for every label and every HOME: the default label and dev.gjc.fleet-daemon check each other's
// absence, so they must not run apart, and two applies by one user with different HOME values bootstrap into
// the same GUI domain (gui/$UID). An explicit home keeps the historical path for tests and tooling. A file
// held with flock(2).
// Every apply by one UID must take the SAME lock file: a path derived from TMPDIR or HOME moves with the
// caller's environment, and two applies holding different locks can both pass the counterpart-label checks.
// And a predictable name in a SHARED directory (/tmp) can be occupied by another local account before the
// first apply, refusing every install and uninstall for this UID (the symlink and hard-link checks keep the
// file safe but cannot reserve the name). The account's recorded home from the passwd database is the one
// per-user place another account cannot write to. It is read from getent/dscl, never from the environment:
// Bun 1.4.x's os.userInfo().homedir comes from homedir(), which honors $HOME (oven-sh/bun node_os.rs), so
// it cannot anchor the lock. A lookup failure refuses the apply rather than falling back to an
// env-derived path.
export const recordedHome = (spawn: typeof spawnSync = spawnSync, platform: string = process.platform, uid: number = process.getuid?.() ?? 0): string => {
	if (platform === "darwin") {
		// dscl reads the directory service: the NFSHomeDirectory of the account running this process.
		const who = spawn("/usr/bin/id", ["-un"], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
		const user = who.status === 0 && typeof who.stdout === "string" ? who.stdout.trim() : "";
		if (user !== "" && !user.includes("/") && !user.includes("\n") && !user.includes("\r")) {
			// The local node first, then the search policy: a directory-backed account (a network or AD user)
			// has no local record, and `dscl .` alone cannot resolve it. Either way the record's UniqueID must
			// match this process's uid, or a colliding short name in another domain would hand us its home.
			for (const node of [".", "/Search"]) {
				const r = spawn("/usr/bin/dscl", ["-q", node, "-read", `/Users/${user}`, "UniqueID", "NFSHomeDirectory"], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
				if (r.status !== 0 || typeof r.stdout !== "string") continue;
				const uidMatch = /^UniqueID:[ \t]*(\d+)[ \t]*$/m.exec(r.stdout);
				const m = /^NFSHomeDirectory:[ \t]*(\/[^\n\r]+?)[ \t]*$/m.exec(r.stdout);
				if (m !== null && uidMatch !== null && Number(uidMatch[1]) === uid) return m[1]!;
			}
		}
	} else {
		const r = spawn("/usr/bin/getent", ["passwd", `${uid}`], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
		const home = r.status === 0 && typeof r.stdout === "string" ? r.stdout.trimEnd().split(":")[5] : undefined;
		if (home !== undefined && home.startsWith("/") && !home.includes("\n") && !home.includes("\r")) return home;
	}
	throw new Error("apply_lock_home_unknown: the account's recorded home could not be read from the passwd database; refusing --apply rather than trusting HOME or TMPDIR");
};
export const applyLockPath = (home?: string, lookup: () => string = recordedHome) => home !== undefined || process.platform === "win32" ? join(home ?? homedir(), "Library/Application Support/gjc-fleet", "launchd-apply.lock") : join(lookup(), "Library/Application Support/gjc-fleet", "launchd-apply.lock");
const lockPath = () => applyLockPath();

export async function main(argv: string[], hooks?: { lockPath?: () => string }) {
	const [command, ...rest] = argv;
	const { flags, apply } = parse(rest);
	// uninstall identifies the job by --label alone: install-only flags would be silently ignored.
	if (command === "uninstall") for (const f of ["--bun", "--repo", "--db", "--log-dir", "--cap"]) if (flags.has(f)) throw new Error(`uninstall_does_not_accept:${f}`);
	const label = flags.get("--label") ?? DEFAULT_LABEL;
	const target = plistPath(label); // validates the label for every command, before any path use
	const options = () => validateLaunchdOptions({
		label, bun: flags.get("--bun") ?? "", repo: flags.get("--repo") ?? "", db: flags.get("--db") ?? "",
		logDir: flags.get("--log-dir") ?? defaultLogDir(label),
		...(flags.has("--cap") ? { cap: Number(flags.get("--cap")) } : {}),
	});
	if (command === "render") { process.stdout.write(renderPlist(options())); return 0; }
	if (command === "install") {
		const o = options();
		const plist = renderPlist(o);
		console.log(`${apply ? "install" : "dry run"}: write ${target}, then launchctl bootstrap gui/$UID`);
		if (!apply) { console.log("nothing written; pass --apply on the target host to install"); return 0; }
		if (process.platform !== "darwin") throw new Error("install_requires_macos");
		if (!isExecutableFile(o.bun) || !isReadableRegularFile(`${o.repo}/src/cli.ts`)) throw new Error("bun_or_repo_not_found"); // same textual append as render, so the check matches the argv
		assertDbFilesUsable(o.db, o.cap, false); // the SQLite open waits until the overlap checks pass: a refused install must not leave -wal/-shm files behind
		const uid = process.getuid!();
		const lock = (hooks?.lockPath ?? lockPath)();
		// Read-only, before the lock creates anything: a refused conflict must not leave the lock's directory or
		// file where the operator asked for the database. The same check runs again under the lock, which is the
		// authoritative one; this early pass only avoids creating paths a refusal would strand.
		assertLockClearOfSiblings(lock, target); // the lock setup must not occupy the storage of the agent being replaced either
		assertDbSeparateFromLogs(o.db, o.logDir, target, lock);
		return withApplyLock(lock, async () => {
			const legacy = await legacyRegistration(label, uid, homedir(), launchctlPrint);
			if (legacy) throw new Error(`counterpart_label_registered: ${legacy}; uninstall it first (--label ${counterpartLabel(label)} --apply) or keep using it`);
			const protection = installLogProtection(o, target, undefined, launchctlSiblingQuery);
			assertDbOutsideSources(o.db, protection);
			// The probed identity is checked again just before bootstrap: a database created or replaced after
			// the probe never had its cap and format validated for the state the daemon will open.
			const probeIdentity = installDbPreflight(o, target, lock);
			// Planned log mkdir destinations are created before the append probe, which only ever checks the two
			// log files: a sibling executable that is temporarily absent would be created as a directory.
			assertLogDirsClearOfProtected(o.logDir, protection.protectedPaths);
			// Launchd reopens the logs by pathname for the service's whole lifetime: the chain above them
			// must stay out of every other local principal's hands, not just pass today's checks.
			assertLogDirTrustedPath(o.logDir);
			ensureDirWritable(o.logDir); // the agent must be able to create its log files despite a restrictive umask
			let siblingStorage: string[] = [];
			let siblingResultRoots: string[] = [];
			assertDbSeparateFromLogs(o.db, o.logDir, target, lock, true, false, undefined, undefined, { collectStorage: (files, roots) => { siblingStorage = files; siblingResultRoots = roots; } }); // again with the log directory present: file identities hidden behind missing components can now be compared by inode
			const protectionAfterMkdir = installLogProtection(o, target, undefined, launchctlSiblingQuery);
			assertDbOutsideSources(o.db, protectionAfterMkdir, siblingResultRoots); // a sibling's result store is gc'd like the agent's own: the new agent's executable and sources must stay out of it
			checkLogFiles(o.logDir, protectionAfterMkdir.protectedPaths, `${o.db}.results`, protectionAfterMkdir.protectedTrees, o.db, undefined, siblingResultRoots, siblingStorage, protectionAfterMkdir.protectedTreeJails); // a log that is another agent's database or sidecar (by inode, read when the log is checked) is refused like the executables; a log resolving to the executable or the entrypoint would corrupt the agent itself
			// The state query inside installService awaits launchctl's answer and registration hands the file to
			// launchd: the database identity is re-checked at both points through dbGuard, so the daemon never
			// opens a different file from the one the probe validated.
			return installService(target, plist, launchctl, uid, lstatSync, { printer: launchctlPrint, report: (m) => console.error(m), dbGuard: () => assertDbSameSinceProbe(o.db, probeIdentity) });
		});
	}
	if (command === "uninstall") {
		console.log(`${apply ? "uninstall" : "dry run"}: remove ${target}, then launchctl bootout gui/$UID/${label} (the plist is put back if the stop fails)`);
		if (!apply) { console.log("nothing changed; pass --apply on the target host to uninstall"); return 0; }
		if (process.platform !== "darwin") throw new Error("uninstall_requires_macos");
		const uid = process.getuid!();
		uninstallLockPrecheck((hooks?.lockPath ?? lockPath)(), target); // read-only, before the lock creates anything; an existing lock skips the destination comparisons but keeps the result-root refusal
		return withApplyLock((hooks?.lockPath ?? lockPath)(), async () => {
			const code = await uninstallService(label, uid, launchctl, (path) => rmSync(path, { force: true }), undefined, (reason) => console.error(`uninstall refused: ${reason}`), launchctlPrint);
			if (code === 0) { const warning = await counterpartWarning(label, uid, homedir(), launchctlPrint); if (warning) console.error(`warning: ${warning}`); }
			return code;
		});
	}
	throw new Error("usage: launchd-daemon.ts render|install|uninstall ...");
}

if (import.meta.main) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
