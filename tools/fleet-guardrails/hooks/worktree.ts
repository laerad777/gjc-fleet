import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { localEnvironment } from "./gate.ts";
import { sha256 } from "./integrity.ts";

function git(cwd: string, ...args: string[]): Buffer {
	const run = spawnSync("git", ["--no-optional-locks", "--no-lazy-fetch", "-c", "core.fsmonitor=false",
		"-c", "protocol.allow=never", "-c", "core.hooksPath=", ...args], {
		cwd, env: { ...localEnvironment(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
			GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
		maxBuffer: 64 * 1024 * 1024, timeout: 30_000, killSignal: "SIGKILL", windowsHide: true,
	});
	if (run.error || run.status !== 0) throw new Error(`local Git could not complete ${args[0]}`);
	return run.stdout;
}

function inside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return !path || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function inspect(root: string) {
	const status = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none");
	const head = git(root, "rev-parse", "--verify", "HEAD").toString().trim();
	const unpushed = git(root, "rev-list", "HEAD", "--not", "--remotes").toString().trim();
	return { status, head, unpushed };
}

function addDirty(root: string, status: Buffer, entries: Record<string, Buffer>): void {
	const records = status.toString("utf8");
	if (!Buffer.from(records).equals(status)) throw new Error("cannot archive non-UTF-8 path names");
	let total = 0;
	for (const row of records.split("\0").filter(Boolean)) {
		const name = row.slice(3).replace(/\/$/, "");
		const parts = name.split("/");
		if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || /[\\:\r\n]/.test(part))) {
			throw new Error("unsafe snapshot path");
		}
		const file = join(root, ...parts);
		// Check each ancestor before accepting file bytes. An ignored directory is
		// deliberately refused: a Git status summary is not a complete inventory.
		let current = root;
		try {
			for (const part of parts) {
				current = join(current, part);
				if (lstatSync(current).isSymbolicLink() || realpathSync(current) !== current) throw new Error("snapshot refuses symlink or junction paths");
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" && row.slice(0, 2).includes("D")) continue;
			throw error;
		}
		const stat = lstatSync(file);
		if (!stat.isFile() || (total += stat.size) > 64 * 1024 * 1024) throw new Error("snapshot refuses directories, special files, or more than 64 MiB of dirty files");
		entries[`files/${name}`] = readFileSync(file);
	}
}

function writeVerified(path: string, bytes: Buffer): string {
	const expected = sha256(bytes);
	writeFileSync(path, bytes, { flag: "wx", mode: 0o600, flush: true });
	if (sha256(readFileSync(path)) !== expected) throw new Error("snapshot checksum verification failed");
	return expected;
}

// Preflight only. This tool does not own the slot's writer lease or remove anything.
export async function protectWorktree(worktree: string, archiveDir: string) {
	const root = realpathSync(resolve(worktree));
	const archive = realpathSync(resolve(archiveDir));
	if (inside(root, archive)) throw new Error("archive directory must be outside the worktree");
	const top = git(root, "rev-parse", "--show-toplevel").toString().trimEnd();
	if (realpathSync(top) !== root) throw new Error("expected the worktree root");
	const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").toString().trimEnd();
	if (inside(realpathSync(common), archive)) throw new Error("archive directory must be outside Git metadata");
	const configKeys = git(root, "config", "--null", "--name-only", "--list").toString().split("\0");
	if (configKeys.some((key) => /^filter\..*\.(?:clean|smudge|process|required)$/i.test(key))) {
		throw new Error("snapshot refuses repositories with configured content filters");
	}
	const index = git(root, "ls-files", "-v", "--stage", "-z").toString().split("\0");
	if (index.some((entry) => /^[a-zS] /.test(entry) || /^. 160000 /.test(entry))) {
		throw new Error("snapshot refuses hidden index entries or indexed submodules");
	}
	// Lock snapshot attempts for this checkout in the caller's archive directory.
	// The caller must separately stop writers for the full preflight/removal interval.
	const lock = join(archive, `.worktree-${sha256(Buffer.from(root))}.lock`);
	mkdirSync(lock, { mode: 0o700 });
	try {
		const before = inspect(root);
		if (!before.status.length && !before.unpushed) return { outcome: "clean" as const };
		const snapshot = mkdtempSync(join(archive, "worktree-"));
		try {
			const files: Record<string, Buffer> = Object.create(null);
			files["status.z"] = before.status;
			files["index.patch"] = git(root, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--");
			addDirty(root, before.status, files);
			const checksums: Record<string, string> = {};
			checksums["dirty.tar"] = writeVerified(join(snapshot, "dirty.tar"), Buffer.from(await new Bun.Archive(files).bytes()));
			if (before.unpushed) {
				const bundle = join(snapshot, "unpushed.bundle");
				git(root, "bundle", "create", bundle, "HEAD");
				git(root, "bundle", "verify", bundle);
				const advertised = git(root, "bundle", "list-heads", bundle, "HEAD").toString().trim();
				if (advertised !== `${before.head} HEAD`) throw new Error("snapshot bundle HEAD verification failed");
				checksums["unpushed.bundle"] = sha256(readFileSync(bundle));
			}
			const after = inspect(root);
			const afterFiles: Record<string, Buffer> = Object.create(null);
			addDirty(root, after.status, afterFiles);
			if (before.head !== after.head || before.unpushed !== after.unpushed || !after.status.equals(before.status) ||
				!git(root, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--").equals(files["index.patch"]!) ||
				Object.entries(afterFiles).some(([name, bytes]) => !bytes.equals(files[name]!)) ||
				Object.keys(afterFiles).length + 2 !== Object.keys(files).length) throw new Error("worktree changed during snapshot");
			writeVerified(join(snapshot, "snapshot.json"), Buffer.from(`${JSON.stringify({ head: before.head, checksums })}\n`));
			return { outcome: "snapshot-verified" as const, snapshot, checksums };
		} catch (error) {
			rmSync(snapshot, { recursive: true, force: true });
			throw error;
		}
	} finally { rmdirSync(lock); }
}
