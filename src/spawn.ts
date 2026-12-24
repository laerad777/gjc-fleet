import { dlopen, FFIType, type Library } from "bun:ffi";
import {
	spawn as nodeSpawn,
	type ChildProcessWithoutNullStreams,
	type SpawnOptions,
} from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { createWindowsJob, terminateWindowsTree, type WindowsJob } from "./windows-process-tree";

/**
 * The single process-start choke point.
 *
 * Bun (libuv) resolves a bare program name on Windows in the spawn working
 * directory (or the parent's, when none is given) BEFORE PATH, so starting
 * `git` with a worker-controlled tree as cwd runs a planted git.exe/.cmd/.bat.
 * Every process this package starts goes through `resolveProgram`, which only
 * ever returns an absolute path found in a trusted PATH entry:
 * - never the working directory (no implicit `.`; empty/relative entries skipped);
 * - never a PATH entry equal to the spawn working directory;
 * - never a directory inside, or aliasing, a caller-declared worker-controlled
 *   root, nor a file whose real path lies inside one. Aliases are compared by
 *   long, case-normalized real path (symlinks, junctions, 8.3 names) and by
 *   filesystem identity of every ancestor (UNC/admin-share forms);
 * - on Windows, never a UNC, device-namespace or drive/root-relative entry.
 */

const WIN = process.platform === "win32";
/** Executable suffixes Bun's own Windows lookup tries, in its order. */
const WIN_SUFFIXES = [".exe", ".cmd", ".bat"];
/**
 * Bare name Fleet Git resolves. On Windows this is `git.exe` only so a trusted
 * PATH directory that holds only `git.cmd`/`git.bat` cannot win ahead of a later
 * `git.exe` (general `resolveProgram` still searches `.exe`/`.cmd`/`.bat`).
 */
export const FLEET_GIT_NAME = WIN ? "git.exe" : "git";
export const NULL_DEVICE = WIN ? "NUL" : "/dev/null";

export class UntrustedProgramError extends Error {
	readonly code = "EACCES";
	constructor(program: string) {
		super("untrusted_program_path:" + program);
	}
}

function notFound(program: string): Error {
	// Same message, code and errno Bun.spawn uses for an unresolvable bare name.
	return Object.assign(
		new Error(`Executable not found in $PATH: "${program}"`),
		{ code: "ENOENT", errno: WIN ? -4058 : -2, path: program },
	);
}

/** Absolute in the strict sense: drive-absolute on Windows (no UNC, device, root- or drive-relative). */
function strictlyAbsolute(path: string): boolean {
	return WIN ? /^[A-Za-z]:[\\/]/.test(path) : posix.isAbsolute(path);
}
function hasSeparator(path: string): boolean {
	return path.includes("/") || (WIN && path.includes("\\"));
}

/** Bun on macOS may open the leaf O_RDONLY for realpath, even for a directory that only needs search permission. */
function searchableDirectoryPath(path: string): string | undefined {
	const parent = dirname(path);
	if (parent === path) return;
	try {
		// Don't infer a target for an unresolved symlink. Verify the same directory
		// before and after resolving its parent, including any ancestor aliases.
		const original = lstatSync(path, { bigint: true });
		if (!original.isDirectory()) return;
		accessSync(path, constants.X_OK);
		const candidate = join(canonical(parent), basename(path));
		const located = lstatSync(candidate, { bigint: true });
		if (located.isDirectory() && located.dev === original.dev && located.ino === original.ino) return candidate;
	} catch (error: any) {
		if (error?.code !== "EACCES" && error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
	}
}

/** Long, case-normalized real path; a missing tail is appended to the real path of its longest existing prefix. */
function canonical(path: string): string {
	let head = resolve(path);
	const tail: string[] = [];
	for (;;) {
		try {
			const full = join(realpathSync.native(head), ...tail);
			return WIN ? full.toLowerCase() : full;
		} catch (error: any) {
			if (!WIN && error?.code === "EACCES") {
				const directory = searchableDirectoryPath(head);
				if (directory !== undefined) return join(directory, ...tail);
			}
			if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
			const parent = dirname(head);
			if (parent === head) {
				const full = join(head, ...tail);
				return WIN ? full.toLowerCase() : full;
			}
			tail.unshift(basename(head));
			head = parent;
		}
	}
}
function identity(path: string): string | undefined {
	try {
		const s = statSync(path, { bigint: true });
		return `${s.dev}:${s.ino}`;
	} catch {
		return undefined;
	}
}
function within(child: string, parent: string): boolean {
	const sep = WIN ? "\\" : "/";
	return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

interface Root {
	path: string;
	id?: string;
}
function roots(paths: readonly string[]): Root[] {
	return paths.map((p) => {
		const path = canonical(p);
		return { path, id: identity(path) };
	});
}
/** Canonical path plus the filesystem identity of every existing ancestor (itself included). */
interface Location {
	path: string;
	ids: Set<string>;
}
function locate(path: string): Location {
	const canon = canonical(path);
	const ids = new Set<string>();
	for (let p = canon; ; p = dirname(p)) {
		const id = identity(p);
		if (id) ids.add(id);
		if (dirname(p) === p) return { path: canon, ids };
	}
}
/** True when the location is, or is inside, any root: by canonical path or by identity of any ancestor. */
function inside(location: Location, list: Root[]): boolean {
	return list.some((r) => within(location.path, r.path) || (r.id !== undefined && location.ids.has(r.id)));
}

function pathEntries(): string[] {
	const raw = process.env.PATH ?? "";
	return raw
		.split(WIN ? ";" : ":")
		.map((e) => (WIN ? e.replace(/^"(.*)"$/, "$1") : e))
		.filter((e) => e && strictlyAbsolute(e));
}
function executableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		if (!WIN) accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Cached locations of trusted-PATH directories (operator-controlled, so stable for the process). */
const locationCache = new Map<string, Location>();
function cachedLocation(path: string): Location {
	let location = locationCache.get(path);
	if (!location) locationCache.set(path, (location = locate(path)));
	return location;
}
interface Candidate {
	file: string;
	/** PATH entry that held the file when the snapshot was taken (operator-controlled). */
	dir: Location;
}
/**
 * Cache: PATH snapshot + program name -> candidate path strings in lookup order.
 * Cached `realpath` results are never reused: each resolve re-reads the file and
 * re-checks the trust boundary (a PATH entry can become a symlink into an
 * untrusted tree after the snapshot).
 */
const candidateCache = new Map<string, Candidate[]>();
function candidates(program: string): Candidate[] {
	const key = (process.env.PATH ?? "") + "\0" + program;
	const cached = candidateCache.get(key);
	if (cached) return cached;
	const names =
		WIN && !WIN_SUFFIXES.includes(win32.extname(program).toLowerCase())
			? WIN_SUFFIXES.map((s) => program + s)
			: [program];
	const found: Candidate[] = [];
	for (const dir of pathEntries())
		for (const name of names) {
			const file = (WIN ? win32 : posix).join(dir, name);
			if (!executableFile(file)) continue;
			found.push({ file, dir: cachedLocation(dir) });
		}
	candidateCache.set(key, found);
	return found;
}

export interface TrustContext {
	/** Working directory the child will get; the parent's cwd when undefined. */
	cwd?: string;
	/** Worker-controlled trees (workspaces, source/import repositories, candidate roots). */
	untrusted?: readonly string[];
}

/**
 * Absolute program path from the trusted PATH only. A program given with a
 * path must be absolute and outside every untrusted root. A missing absolute
 * path is returned unchanged so the spawn reports Bun's own ENOENT.
 */
export function resolveProgram(program: string, context: TrustContext = {}): string {
	if (typeof program !== "string" || !program || program.includes("\0"))
		throw new Error("invalid_argv");
	const untrusted = roots(context.untrusted ?? []);
	if (hasSeparator(program) || strictlyAbsolute(program)) {
		if (!strictlyAbsolute(program)) throw new UntrustedProgramError(program);
		let real: string;
		try {
			real = realpathSync.native(program);
		} catch {
			return program;
		}
		if (inside(locate(dirname(program)), untrusted) || inside(locate(real), untrusted))
			throw new UntrustedProgramError(program);
		return program;
	}
	const cwd = canonical(context.cwd ?? process.cwd());
	for (const { file, dir } of candidates(program)) {
		// Fresh existence + realpath + trust check every call; never trust a cached real location.
		if (!executableFile(file) || dir.path === cwd || inside(dir, untrusted)) continue;
		let real: string;
		try {
			real = realpathSync.native(file);
		} catch {
			continue;
		}
		if (inside(locate(dirname(file)), untrusted) || inside(locate(real), untrusted)) continue;
		return file;
	}
	throw notFound(program);
}

/**
 * PATH for children: only strictly absolute entries outside every untrusted root.
 * Each entry is re-located on every call (never `cachedLocation`): a PATH directory
 * can become a symlink/junction into an untrusted tree after the process-start snapshot,
 * the same way `resolveProgram` re-checks program realpaths at resolve time.
 */
export function trustedPathValue(context: TrustContext = {}): string {
	const untrusted = roots(context.untrusted ?? []);
	const kept: string[] = [];
	for (const entry of pathEntries()) {
		let location: Location;
		try {
			location = locate(entry);
		} catch (error: any) {
			if (error?.code === "EACCES") continue;
			throw error;
		}
		if (inside(location, untrusted)) continue;
		if (!WIN) {
			try {
				// Only directories need search permission; do not check file execute or list/read access.
				if (statSync(location.path).isDirectory()) accessSync(location.path, constants.X_OK);
			} catch (error: any) {
				if (error?.code === "EACCES") continue;
				if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
			}
		}
		kept.push(entry);
	}
	return kept.join(WIN ? ";" : ":");
}

/** Bun.spawn options plus worker-controlled trees for `resolveProgram`. */
export type TrustedSpawnOptions<
	In extends Bun.SpawnOptions.Writable = Bun.SpawnOptions.Writable,
	Out extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
	Err extends Bun.SpawnOptions.Readable = Bun.SpawnOptions.Readable,
> = Bun.SpawnOptions.OptionsObject<In, Out, Err> & {
	untrusted?: readonly string[];
};

/**
 * A started child, owned until disposed: `forceKillTree`, a deadline and (POSIX) a signal that ends
 * this process also reach what it started. Disposing ends nothing. A child that leaves nothing
 * behind when it exits is released without it.
 */
export type Owned<T> = T & Disposable;

/**
 * Bun.spawn with argv[0] resolved by `resolveProgram`; cwd and env are passed through unchanged.
 * The child is owned (`Owned`); without an explicit `detached` it leads a process group where
 * `leadsProcessGroup` says so. Together with the functions below, the one place a child is started.
 */
export function spawnTrusted<
	const In extends Bun.SpawnOptions.Writable = "ignore",
	const Out extends Bun.SpawnOptions.Readable = "pipe",
	const Err extends Bun.SpawnOptions.Readable = "pipe",
>(
	argv: string[],
	options: TrustedSpawnOptions<In, Out, Err>,
): Owned<Bun.Subprocess<In, Out, Err>> {
	if (!Array.isArray(argv) || !argv.length) throw new Error("invalid_argv");
	const { untrusted, detached = leadsProcessGroup(argv[0]!), ...rest } = options;
	const program = resolveProgram(argv[0]!, {
		cwd: typeof rest.cwd === "string" ? rest.cwd : undefined,
		untrusted,
	});
	armOwnedGroupSignals();
	const child = Bun.spawn([program, ...argv.slice(1)], { ...rest, detached });
	return own(child, !WIN && detached, child.exited);
}

/** node:child_process spawn with the command resolved by `resolveProgram` (process-group callers); owned. */
export function spawnTrustedNode(
	command: string,
	args: string[],
	options: SpawnOptions & { untrusted?: readonly string[] },
): Owned<ChildProcessWithoutNullStreams> {
	const { untrusted, detached = leadsProcessGroup(command), ...rest } = options;
	const cwd = typeof rest.cwd === "string" ? rest.cwd : rest.cwd?.toString();
	armOwnedGroupSignals();
	const child = nodeSpawn(
		resolveProgram(command, { cwd, untrusted }),
		args,
		{ ...rest, detached },
	) as ChildProcessWithoutNullStreams;
	// A child that could not start reports `error` only and has no pid: nothing was owned.
	return own(child, !WIN && detached, new Promise((resolve) => child.once("exit", resolve)));
}

/** True when the transport program is OpenSSH (bare, absolute, or `.exe`). */
export function isSshTransportCommand(command: string): boolean {
	// Normalize Windows separators so basename works on every host.
	const base = basename(command.replace(/\\/g, "/")).toLowerCase();
	return base === "ssh" || base === "ssh.exe";
}

/** What process-tree teardown needs of a started child. */
export interface KillableChild {
	readonly pid?: number;
	readonly exitCode?: number | null;
	readonly signalCode?: NodeJS.Signals | number | null;
	kill(signal?: NodeJS.Signals | number): void;
}

/** In-flight taskkill per child: repeated teardown of one child starts at most one. */
const endingTrees = new WeakMap<KillableChild, Promise<void>>();
/** Windows job of each owned child (`ownProcessGroup`). */
const ownedJobs = new WeakMap<KillableChild, WindowsJob>();
/**
 * Windows only: force-end a child and every descendant. Windows never ends children with their
 * parent, and a launcher root (Git's `cmd\git.exe`, a `.cmd` shim run by cmd.exe) killed alone
 * leaves the real program running and holding the inherited pipes.
 *
 * An owned child is ended at once through its job, which also reaches the descendants of an exited
 * root; undefined then. Any other live child is ended with `taskkill /T /F`, which walks live parent
 * links, so this must run before the root is killed. Settles when taskkill ends or cannot start;
 * undefined when there is no tree to end (other platforms, an exited root, no pid).
 */
export function endWindowsTree(child: KillableChild): Promise<void> | undefined {
	if (!WIN || typeof child.pid !== "number") return undefined;
	const running = child.exitCode === null && !child.signalCode;
	const job = ownedJobs.get(child);
	if (job) {
		// A descendant started before the job was assigned is outside it; the live root still leads there.
		if (running) {
			try {
				terminateWindowsTree(child.pid);
			} catch {
				/* the job below is still ended */
			}
		}
		job.terminate();
		return undefined;
	}
	if (!running) return undefined;
	const ending = endingTrees.get(child);
	if (ending) return ending;
	const { promise, resolve } = Promise.withResolvers<void>();
	endingTrees.set(child, promise);
	try {
		const killer = nodeSpawn(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
			["/PID", String(child.pid), "/T", "/F"],
			{ stdio: "ignore", windowsHide: true },
		);
		killer.once("error", () => resolve());
		killer.once("exit", () => resolve());
	} catch {
		resolve();
	}
	return promise;
}

/** How long ssh gets after SIGTERM to turn terminal echo back on before SIGKILL. */
const TERMINAL_RESTORE_MS = 500;
/** How long a child with process groups of its own gets to end them before SIGKILL. */
const NESTED_GRACE_MS = 2000;
/**
 * How long it has at least, also once the child itself has exited: behind a wrapper shell that did
 * not `exec`, the wrapper goes on SIGTERM while the helper is still ending what it started.
 */
const NESTED_FLOOR_MS = 200;
/** How long ssh is given to leave the terminal before this process does. */
const SSH_EXIT_MS = 50;
/** POSIX: the children that get SIGTERM before SIGKILL, each with how long it then has. */
const graces = new WeakMap<KillableChild, number>();
/** POSIX: sent SIGTERM with SIGKILL still to come, which this process sends if it ends first. */
const ending = new Set<KillableChild>();
/** Each owned child's end (`own`). */
const exits = new WeakMap<KillableChild, Promise<unknown>>();

/** `child` starts process groups of its own, which a SIGKILL of its group does not reach. */
export function endsItsOwn(child: KillableChild): void {
	if (!WIN && !graces.has(child)) graces.set(child, NESTED_GRACE_MS);
}

function signalWithGroup(child: KillableChild, signal: NodeJS.Signals): void {
	signalProcessGroup(child, signal);
	try {
		child.kill(signal);
	} catch {
		/* already gone */
	}
}

/**
 * POSIX: SIGTERM now; SIGKILL when the child has exited, for what it left, or after `grace`. A child
 * with groups of its own gets NESTED_FLOOR_MS even if it exits sooner.
 */
function endAfterGrace(child: KillableChild, grace: number): void {
	if (ending.has(child)) return;
	ending.add(child);
	signalWithGroup(child, "SIGTERM");
	const kill = () => {
		clearTimeout(hard);
		if (ending.delete(child)) signalWithGroup(child, "SIGKILL");
	};
	const hard = setTimeout(kill, grace);
	const floor = grace === NESTED_GRACE_MS ? Bun.sleep(NESTED_FLOOR_MS) : undefined;
	void Promise.all([exits.get(child), floor]).then(kill);
}

/**
 * SIGKILL the child and what it started: its POSIX process group, on Windows its job or tree, which
 * is ended first (`endWindowsTree`). Never awaited. On POSIX a running child with a grace (ssh, and
 * what `endsItsOwn`) gets SIGTERM first and SIGKILL only if it stays.
 */
export function forceKillTree(child: KillableChild): void {
	// SIGTERM is out and `endAfterGrace` sends SIGKILL: a second call must not bring it forward.
	if (ending.has(child)) return;
	const grace = graces.get(child);
	if (grace !== undefined && child.exitCode === null && !child.signalCode) return endAfterGrace(child, grace);
	signalProcessGroup(child, "SIGKILL");
	const kill = () => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	};
	const tree = endWindowsTree(child);
	if (tree) void tree.then(kill);
	else kill();
}

/**
 * POSIX only: signal the whole process group of a child started with `detached`. Descendants
 * stay in that group after the root exits, so this also ends the ones the root left behind.
 */
export function signalProcessGroup(child: KillableChild, signal: NodeJS.Signals): void {
	if (WIN || typeof child.pid !== "number") return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		/* no process left in the group */
	}
}

/**
 * POSIX only: whether a child of `command` gets its own process group, with `detached`. That also
 * starts a new session, which has no controlling terminal, so `ssh` stays in this one: it has to
 * be able to ask for a passphrase. Ending `ssh` itself closes the pipes of what it started.
 */
export function leadsProcessGroup(command: string): boolean {
	return !WIN && !isSshTransportCommand(command);
}

/** What ssh writes when it wanted to ask something and has no terminal. */
const SSH_NEEDED_TERMINAL = /read_passphrase: can't open \/dev\/tty|Host key verification failed|Permission denied \([a-z,-]*publickey/;
let sshHinted = false;
/** A wrapper around ssh runs without a terminal: say why, once, without repeating its output. */
export function hintSshPrompt(command: string, stderr: string): void {
	if (sshHinted || !leadsProcessGroup(command) || !SSH_NEEDED_TERMINAL.test(stderr)) return;
	sshHinted = true;
	console.error(`fleet: ${basename(command)} runs without a terminal, so ssh behind it cannot ask for a passphrase or host key; load the key into ssh-agent and accept the host key once`);
}

/** POSIX: the owned children (`ownProcessGroup`), each with whether it leads a group. */
const ownedGroups = new Map<KillableChild, boolean>();
/** What a terminal or a supervisor ends this process with. */
const OWNED_GROUP_SIGNALS = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;
const libcSymbols = {
	sigaction: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	waitid: { args: [FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
} as const;
let libc: Library<typeof libcSymbols>["symbols"] | undefined;
/**
 * POSIX only: whether this process ignores the signal, as `nohup` or a script's `command &` start
 * it. A listener would undo that, and Bun does not restore it when the listener is removed.
 */
function signalIgnored(signal: NodeJS.Signals): boolean {
	libc ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", libcSymbols).symbols;
	// struct sigaction, at most 152 bytes, begins with the handler; SIG_IGN is 1.
	const current = new BigUint64Array(32);
	libc.sigaction(osConstants.signals[signal], null, current);
	return current[0] === 1n;
}
/** waitid's `WNOHANG | WEXITED | WNOWAIT`: ask without waiting and leave an ended child to Bun. */
const WAIT_PEEK = 1 | 4 | (process.platform === "darwin" ? 0x20 : 0x01000000);
/** POSIX: whether the child has not ended, asked without the event loop. */
function stillRuns(child: KillableChild): boolean {
	if (typeof child.pid !== "number") return false;
	// siginfo_t, at most 128 bytes: si_signo, si_errno, si_code.
	const info = new Int32Array(32);
	// 1 is P_PID. A failure means the child is already reaped. A child exists only after
	// armOwnedGroupSignals, which has loaded libc.
	if (libc!.waitid(1, child.pid, info, WAIT_PEEK) !== 0) return false;
	// si_code stays 0 while it runs; 1-3 are exited, killed and dumped. macOS also reports a stop here.
	return info[2]! < 1 || info[2]! > 3;
}
function endOwnedGroups(): void {
	// A child already sent SIGTERM is given its moment too.
	let wait = ending.size ? NESTED_GRACE_MS : 0;
	const signalled = [...ending];
	for (const [child, leadsGroup] of ownedGroups) {
		if (!leadsGroup) {
			if (child.exitCode !== null || child.signalCode) continue;
			// SIGTERM, not SIGKILL: ssh turns terminal echo back on if it was asking for a passphrase.
			// It cannot once the shell has taken the terminal back, so this process waits below.
			child.kill("SIGTERM");
			signalled.push(child);
			wait = Math.max(wait, SSH_EXIT_MS);
		} else if (graces.has(child) && child.exitCode === null && !child.signalCode) {
			signalProcessGroup(child, "SIGTERM");
			signalled.push(child);
			wait = NESTED_GRACE_MS;
		}
	}
	// Synchronous: this process ends right after, by signal or by `exit`. It waits while a child it
	// signalled runs, and NESTED_FLOOR_MS at least when a helper is among them.
	const start = performance.now();
	const floor = start + (signalled.some((child) => graces.get(child) === NESTED_GRACE_MS) ? NESTED_FLOOR_MS : 0);
	const until = start + wait;
	for (let now = start; now < until && (now < floor || signalled.some(stillRuns)); now = performance.now()) Bun.sleepSync(5);
	for (const [child, leadsGroup] of ownedGroups) if (leadsGroup) signalProcessGroup(child, "SIGKILL");
	for (const child of ending) signalWithGroup(child, "SIGKILL");
}
function onOwnedGroupSignal(signal: NodeJS.Signals): void {
	// Another listener decides whether this process ends; if it does, `exit` ends the groups.
	if (process.listenerCount(signal) > 1) return;
	endOwnedGroups();
	disownGroups();
	// Without a listener the signal has its default effect again: end this process, by signal.
	process.kill(process.pid, signal);
}
function disownGroups(): void {
	ownedGroups.clear();
	process.off("exit", endOwnedGroups);
	for (const signal of OWNED_GROUP_SIGNALS) process.off(signal, onOwnedGroupSignal);
}
/**
 * POSIX only, once, and before a child is started: a signal that arrives between the start and
 * `ownProcessGroup` must find the listener, and one that arrives as the last call settles (a terminal
 * ends ssh and this process together) is dispatched later. So the listeners stay.
 */
function armOwnedGroupSignals(): void {
	if (WIN || process.listeners("exit").includes(endOwnedGroups)) return;
	process.on("exit", endOwnedGroups);
	// First in line, so a `once` listener still counts when ours runs.
	for (const signal of OWNED_GROUP_SIGNALS)
		if (!signalIgnored(signal)) process.prependListener(signal, onOwnedGroupSignal);
}
/**
 * The one owner of what a just-started child starts; returns its release. Never call it twice for
 * one child.
 *
 * Windows: put the child in a job object, so `endWindowsTree`/`forceKillTree` also reach the
 * descendants of an exited root.
 *
 * POSIX: tie the child to this process. A `detached` one leads a group outside the terminal's
 * session, so neither Ctrl-C nor a hangup reaches it, and nothing would enforce its deadline once
 * this process is gone. One without a group of its own (`leadsProcessGroup`) gets no signal sent
 * to this process alone.
 */
function ownProcessGroup(child: KillableChild, leadsGroup: boolean): () => void {
	if (WIN) {
		const job = typeof child.pid === "number" && child.exitCode === null ? createWindowsJob(child.pid) : undefined;
		if (job) ownedJobs.set(child, job);
		return () => {
			if (ownedJobs.delete(child)) job!.close();
		};
	}
	ownedGroups.set(child, leadsGroup);
	return () => {
		ownedGroups.delete(child);
	};
}

/** Whether an exited child left something that ownership can still end. */
function leftBehind(child: KillableChild, leadsGroup: boolean): boolean {
	if (WIN) return ownedJobs.get(child)?.empty() === false;
	if (!leadsGroup || typeof child.pid !== "number") return false;
	try {
		process.kill(-child.pid, 0);
		return true;
	} catch (error) {
		// EPERM: the group exists, with a member this process may not signal.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function own<T extends KillableChild>(child: T, leadsGroup: boolean, exited: Promise<unknown>): Owned<T> {
	exits.set(child, exited);
	// ssh: it shares this terminal and may be asking for a passphrase with echo off.
	if (!WIN && !leadsGroup) graces.set(child, TERMINAL_RESTORE_MS);
	const release = ownProcessGroup(child, leadsGroup);
	// Nothing left to end: release now, so a call that never disposes holds nothing.
	void exited.then(() => {
		if (!leftBehind(child, leadsGroup)) release();
	});
	return Object.assign(child, { [Symbol.dispose]: release });
}

/**
 * Environment for every Git child. Starts from nothing (callers that merge it
 * into process.env get every inherited GIT_* variable cleared):
 * PATH = trusted PATH (strictly absolute entries outside repo/untrusted);
 * HOME = repo (unchanged: keeps the user's home files out; with no global
 * config Git still reads <repo>/.config/git/{ignore,attributes}, which only
 * select files/attributes and cannot start a program); on Windows SystemRoot,
 * WINDIR, TEMP, TMP; GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=NUL|/dev/null,
 * GIT_NO_REPLACE_OBJECTS=1, GIT_NO_LAZY_FETCH=1, GIT_TERMINAL_PROMPT=0,
 * GIT_OPTIONAL_LOCKS=0, GIT_EDITOR=: and GIT_SEQUENCE_EDITOR=: (":" is Git's
 * built-in no-op editor; outranks core.editor/sequence.editor). Never edits
 * system, user or repository config.
 */
export function isolatedGitEnvironment(
	repo: string,
	untrusted: readonly string[] = [],
): Record<string, string | undefined> {
	return {
		...Object.fromEntries(
			Object.keys(process.env)
				.filter((key) => /^GIT_/i.test(key))
				.map((key) => [key, undefined]),
		),
		PATH: trustedPathValue({ untrusted: [repo, ...untrusted] }),
		HOME: repo,
		...(WIN
			? {
					SystemRoot: process.env.SystemRoot,
					WINDIR: process.env.WINDIR,
					TEMP: process.env.TEMP,
					TMP: process.env.TMP,
				}
			: {}),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: NULL_DEVICE,
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_NO_LAZY_FETCH: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_EDITOR: ":",
		GIT_SEQUENCE_EDITOR: ":",
	};
}

/**
 * Options in front of every Git command: no hooks, no fsmonitor, no untracked
 * cache, no pager, no transport (so no ssh/sshCommand, proxy, credential helper
 * or upload-pack hook), and long paths on Windows.
 */
export const GIT_HARDENING: readonly string[] = [
	...(WIN ? ["-c", "core.longpaths=true"] : []),
	"--no-pager",
	"-c",
	"core.hooksPath=" + NULL_DEVICE,
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"protocol.allow=never",
];

export interface GitSpawnOptions {
	stdin?: "ignore" | Buffer | Uint8Array;
	stderr?: "pipe" | "ignore";
	/** Worker-controlled trees besides `repo` itself. */
	untrusted?: readonly string[];
	/** Extra top-level options, e.g. --literal-pathspecs. */
	flags?: readonly string[];
	/** Explicit absolute git (onboarding's configured paths.git); otherwise resolved from trusted PATH. */
	program?: string;
}

function gitArgv(repo: string, args: string[], options: GitSpawnOptions = {}) {
	const target = resolve(repo);
	const untrusted = [target, ...(options.untrusted ?? [])];
	const git = resolveProgram(options.program ?? FLEET_GIT_NAME, { untrusted });
	return {
		target,
		git,
		argv: [git, ...GIT_HARDENING, ...(options.flags ?? []), "-C", target, ...args] as string[],
		cwd: dirname(git),
		env: isolatedGitEnvironment(target, options.untrusted),
	};
}

/**
 * Start Git against `repo` via `-C <absolute repo>`, from a working directory
 * outside every worker-controlled tree (the trusted directory holding git).
 */
export function spawnGit(repo: string, args: string[], options: GitSpawnOptions = {}) {
	const prepared = gitArgv(repo, args, options);
	armOwnedGroupSignals();
	const child = Bun.spawn(prepared.argv, {
		// Never the repository: the trusted directory holding git (checked above).
		cwd: prepared.cwd,
		env: prepared.env,
		stdin: options.stdin ?? "ignore",
		stdout: "pipe",
		stderr: options.stderr ?? "pipe",
		detached: !WIN,
	});
	return own(child, !WIN, child.exited);
}

/**
 * Synchronous counterpart of `spawnGit` for scripts that must stay sync
 * (`export-public`, `privacy-scan`). Same absolute-git / cwd / hardening rules.
 */
export function spawnGitSync(repo: string, args: string[], options: GitSpawnOptions = {}) {
	const prepared = gitArgv(repo, args, options);
	return Bun.spawnSync(prepared.argv, {
		cwd: prepared.cwd,
		env: prepared.env,
		stdin: options.stdin ?? "ignore",
		stdout: "pipe",
		stderr: options.stderr ?? "pipe",
	});
}
