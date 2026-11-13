import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readAnchored, readAnchoredFile } from "./safe-reader";
import { canonicalJson } from "./core";

export const sha256 = (data: string | Uint8Array) =>
	createHash("sha256").update(data).digest("hex");
export function safeRelative(path: string): string {
	if (
		!path ||
		isAbsolute(path) ||
		path.includes("\\") ||
		/[<>:"|?*]/.test(path) ||
		/[\x00-\x1f\x7f]/.test(path) ||
		path
			.split("/")
			.some(
				(p) =>
					p === ".." ||
					p === "." ||
					!p ||
					/[. ]$/.test(p) ||
					/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p),
			)
	)
		throw new Error("unsafe_relative_path");
	return path;
}
export function excluded(path: string): boolean {
	return path
		.split("/")
		.some((p) =>
			/^(\.env.*|\.ssh|\.gjc|\.git|node_modules|\.cache|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|ecdsa|ed25519)(\.pub)?|credentials?(\.(json|ya?ml|toml|db))?|secrets?\.(json|ya?ml|toml)|tokens?\.(json|db)|auth\.(json|db)|.*\.(pem|key|p12))$/i.test(
				p,
			),
		);
}
export async function run(
	argv: string[],
	cwd: string,
	maxBytes = 4 * 1024 * 1024,
	env?: Record<string, string | undefined>,
): Promise<{ argv: string[]; exit: number; stdout: string; stderr: string }> {
	if (
		!argv.length ||
		argv.some((x) => typeof x !== "string" || x.includes("\0"))
	)
		throw new Error("invalid_argv");
	const child = Bun.spawn(argv, {
		cwd,
		...(env ? { env: { ...process.env, ...env } } : {}),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const readers = [child.stdout.getReader(), child.stderr.getReader()];
	const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
		let size = 0;
		const chunks: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > maxBytes) throw new Error("command_output_limit");
			chunks.push(value);
		}
		return Buffer.concat(chunks).toString("utf8");
	};
	try {
		const [stdout, stderr, exit] = await Promise.all([
			read(readers[0]!),
			read(readers[1]!),
			child.exited,
		]);
		return { argv, exit, stdout, stderr };
	} catch (error) {
		child.kill("SIGKILL");
		// A locked reader over a pipe that still holds unread bytes keeps Bun's event loop alive on
		// POSIX, so the calling process would never exit. Release both pipe ends explicitly.
		for (const reader of readers) reader.cancel().catch(() => {});
		throw error;
	}
}
/** Per-invocation Git isolation; never edits system, user, or repository config. */
export function isolatedGitEnvironment(
	repo: string,
): Record<string, string | undefined> {
	return {
		...Object.fromEntries(
			Object.keys(process.env)
				.filter((key) => /^GIT_/i.test(key))
				.map((key) => [key, undefined]),
		),
		PATH: process.env.PATH,
		HOME: repo,
		...(process.platform === "win32"
			? {
					SystemRoot: process.env.SystemRoot,
					WINDIR: process.env.WINDIR,
					TEMP: process.env.TEMP,
					TMP: process.env.TMP,
				}
			: {}),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_NO_LAZY_FETCH: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
	};
}
/**
 * The one Git program every Fleet Git command runs, resolved on every call (never cached, so a Git
 * upgrade or removal is seen by the next call): the first regular file named `git` (`git.exe` on
 * Windows) in an absolute PATH entry (on Windows only drive-letter entries such as `C:\…`; UNC and
 * `\\?\` entries are never searched) that this user may execute. It is returned, and run, under
 * that PATH name, so a symlinked launcher that dispatches on its invoked name still runs as `git`.
 * Never the start directory, an empty or relative PATH entry, PATHEXT, or a `.cmd`/`.bat` (cmd.exe
 * would run it). Refused, so it never runs, when its final path lies inside the final path of any of
 * `untrusted`: the trees the caller is about to run Git in or for (repository, task workspace,
 * workspace root).
 */
export function gitProgram(untrusted: string[]): string {
	const windows = process.platform === "win32";
	let git: string | undefined;
	let final: string | undefined;
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		if (!(windows ? /^[a-zA-Z]:[\\/]/.test(entry) : entry.startsWith("/")))
			continue;
		const candidate = join(entry, windows ? "git.exe" : "git");
		if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
		try {
			accessSync(candidate, constants.X_OK);
		} catch (e: any) {
			// Not executable by this user: skipped, exactly as the PATH lookup skips it.
			if (e.code !== "EACCES") throw e;
			continue;
		}
		git = candidate;
		final = realpathSync.native(candidate);
		break;
	}
	if (!git || !final) throw new Error("git_unavailable");
	for (const tree of untrusted) {
		if (!existsSync(tree)) continue;
		const inside = relative(realpathSync.native(tree), final);
		if (!inside || (inside !== ".." && !inside.startsWith(".." + sep) && !isAbsolute(inside)))
			throw new Error("git_untrusted_location");
	}
	return git;
}
/** The trees a worker can write to or name for a task workspace: its own, its siblings', the source repository. */
export function workspaceTrees(identity: WorkspaceIdentity): string[] {
	return [identity.path, dirname(identity.path), identity.repo];
}
async function git(
	repo: string,
	args: string[],
	untrusted: string[],
): Promise<string> {
	const r = await run(
		[
			gitProgram([repo, ...untrusted]),
			...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
			"-c",
			"core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
			"-c",
			"core.fsmonitor=false",
			"-C",
			repo,
			...args,
		],
		repo,
		4 * 1024 * 1024,
		isolatedGitEnvironment(repo),
	);
	if (r.exit !== 0) throw new Error("git_failed");
	return args[0] === "diff" ? r.stdout : r.stdout.trimEnd();
}
export interface WorkspaceIdentity {
	schemaVersion: 1;
	taskId: string;
	attemptId: string;
	nodeId: string;
	inputDigest: string;
	inputPackageDigest?: string;
	repo: string;
	baseCommit: string;
	path: string;
}
export interface PreparationInput {
	taskId: string;
	attemptId: string;
	nodeId: string;
	inputDigest: string;
	inputPackageDigest?: string;
	repo: string;
	baseCommit: string;
	workspaceRoot: string;
}
const checked = Symbol("checkedPreparation");
/** A preparation that passed checkPreparation; `repo` is canonical. */
export type CheckedPreparation = PreparationInput & { readonly [checked]: true };
export async function prepareWorkspace(
	input: PreparationInput,
): Promise<WorkspaceIdentity> {
	return materializeWorkspace(await checkPreparation(input));
}
/**
 * Every check prepareWorkspace makes before its first effect, and nothing else. It reads only the
 * request, the repository configuration and the committed tree of `baseCommit`: never the
 * working tree, so ignored or untracked content of the source checkout (installed dependencies,
 * symlinks, nested or linked checkouts) cannot change its outcome, exactly as it cannot change
 * what preparation materializes. Read-only: Git runs with optional locks, hooks, fsmonitor and
 * lazy fetch disabled and no directory is created.
 */
export async function checkPreparation(
	input: PreparationInput,
): Promise<CheckedPreparation> {
	for (const id of [input.taskId, input.attemptId, input.nodeId])
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("invalid_identity");
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.baseCommit))
		throw new Error("exact_commit_required");
	if (!/^[a-f0-9]{64}$/.test(input.inputDigest))
		throw new Error("input_digest_required");
	if (
		input.inputPackageDigest !== undefined &&
		!/^[a-f0-9]{64}$/.test(input.inputPackageDigest)
	)
		throw new Error("input_package_digest_required");
	const repo = await realpath(input.repo);
	if (repo !== resolve(input.repo))
		throw new Error("repository_symlink_forbidden");
	const trees = [input.workspaceRoot];
	if (
		(await realpath(
			await git(repo, ["rev-parse", "--show-toplevel"], trees),
		)) !== repo
	)
		throw new Error("repository_root_required");
	if (
		(await git(repo, ["rev-parse", input.baseCommit + "^{commit}"], trees)) !==
		input.baseCommit
	)
		throw new Error("base_commit_mismatch");
	// No checkout filters, fsmonitor or hooks may run during source preparation.
	const filters = await run(
		[
			gitProgram([repo, ...trees]),
			"-C",
			repo,
			"config",
			"--get-regexp",
			"^filter[.]",
		],
		repo,
		4 * 1024 * 1024,
		isolatedGitEnvironment(repo),
	);
	if (filters.exit !== 1 || filters.stdout)
		throw new Error("checkout_filters_not_authorized");
	const tree = await git(
		repo,
		["ls-tree", "-rz", "--full-tree", input.baseCommit],
		trees,
	);
	const names = new Map<string, string>();
	const leaves = new Set<string>();
	for (const row of tree.split("\0").filter(Boolean)) {
		const tab = row.indexOf("\t");
		const name = safeRelative(row.slice(tab + 1));
		if (name === ".fleet-identity.json")
			throw new Error("reserved_identity_path");
		if (excluded(name)) throw new Error("excluded_input:" + name);
		if (leaves.has(name)) throw new Error("case_collision");
		leaves.add(name);
		const components = name.split("/");
		for (let length = 1; length <= components.length; length++) {
			const prefix = components.slice(0, length).join("/");
			const lower = prefix.normalize("NFC").toLowerCase();
			if (names.has(lower) && names.get(lower) !== prefix)
				throw new Error("case_collision");
			names.set(lower, prefix);
		}
		// A committed gitlink (submodule) is a nested repository preparation cannot materialize.
		if (row.startsWith("160000 ")) throw new Error("nested_repository");
		if (!row.startsWith("100644 ") && !row.startsWith("100755 "))
			throw new Error("unsupported_tree_entry:" + name);
	}
	return { ...input, repo, [checked]: true };
}
/** The effectful half of prepareWorkspace; only accepts the result of checkPreparation. */
export async function materializeWorkspace(
	input: CheckedPreparation,
): Promise<WorkspaceIdentity> {
	if (input[checked] !== true) throw new Error("unchecked_preparation");
	const repo = input.repo;
	await mkdir(input.workspaceRoot, { recursive: true, mode: 0o700 });
	const root = await realpath(input.workspaceRoot);
	if (root !== resolve(input.workspaceRoot))
		throw new Error("workspace_root_symlink_forbidden");
	const path = join(root, input.taskId + "-" + input.attemptId);
	try {
		await lstat(path);
		throw new Error("workspace_exists_conflict");
	} catch (e: any) {
		if (e.code !== "ENOENT") throw e;
	}
	// Git for Windows derives its administrative directory from the first
	// checkout basename. Keep that identity short, then use Git's supported move
	// so the final public task/attempt path remains unchanged. No retry/fallback:
	// both paths are new, exclusively owned preparation directories.
	const checkout =
		process.platform === "win32"
			? join(
					root,
					".fleet-prepare-" +
						sha256(input.taskId + "\0" + input.attemptId).slice(0, 24),
				)
			: path;
	await mkdir(checkout, { mode: 0o700 });
	await git(
		repo,
		["worktree", "add", "--detach", checkout, input.baseCommit],
		[root],
	);
	if (checkout !== path)
		await git(repo, ["worktree", "move", checkout, path], [root]);
	if ((await git(path, ["rev-parse", "HEAD"], [root, repo])) !== input.baseCommit)
		throw new Error("prepared_head_mismatch");
	const identity: WorkspaceIdentity = {
		schemaVersion: 1,
		taskId: input.taskId,
		attemptId: input.attemptId,
		nodeId: input.nodeId,
		inputDigest: input.inputDigest,
		...(input.inputPackageDigest
			? { inputPackageDigest: input.inputPackageDigest }
			: {}),
		repo,
		baseCommit: input.baseCommit,
		path,
	};
	await writeFile(
		join(path, ".fleet-identity.json"),
		JSON.stringify(identity),
		{ flag: "wx", mode: 0o600 },
	);
	return identity;
}
export async function readOwnedFile(
	root: string,
	file: string,
	limit = 4 * 1024 * 1024,
): Promise<Buffer> {
	safeRelative(file);
	if (excluded(file)) throw new Error("excluded_artifact");
	await lstat(join(root, file));
	return readAnchored(root, file.split("/"), limit);
}
export interface TestEvidence {
	argv: string[];
	cwd: string;
	exit: number;
	stdout: string;
	stderr: string;
	stdoutDigest: string;
	stderrDigest: string;
	startedAt: string;
	endedAt: string;
}
export interface ResultManifest {
	schemaVersion: 1;
	identity: WorkspaceIdentity;
	outputHead: string;
	producer: { platform: string; arch: string; bun: string };
	patch: string;
	patchDigest: string;
	files: {
		path: string;
		bytes: number;
		sha256: string;
		contentBase64: string;
		deleted: boolean;
		mode: number;
		type: "regular" | "deleted";
	}[];
	tests: TestEvidence[];
	status: "verified" | "tests_failed" | "not_run";
}
export async function collectResult(
	identity: WorkspaceIdentity,
	tests: TestEvidence[],
): Promise<ResultManifest> {
	const marker = JSON.parse(
		(await readOwnedFile(identity.path, ".fleet-identity.json")).toString(),
	);
	if (canonicalJson(marker) !== canonicalJson(identity))
		throw new Error("workspace_identity_mismatch");
	const trees = workspaceTrees(identity);
	const head = await git(identity.path, ["rev-parse", "HEAD"], trees);
	// Binary diff is bounded by run(); truncated command output is never accepted.
	const patch = await git(identity.path, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--binary",
		identity.baseCommit,
		"--",
		".",
		":(exclude).fleet-identity.json",
	], trees);
	const tracked = await git(identity.path, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--name-only",
		"-z",
		identity.baseCommit,
	], trees);
	const untracked = await git(identity.path, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"--exclude=.gjc/",
		"-z",
	], trees);
	const deleted = new Set(
		(
			await git(identity.path, [
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--diff-filter=D",
				"--name-only",
				"-z",
				identity.baseCommit,
			], trees)
		).split("\0"),
	);
	const files: ResultManifest["files"] = [];
	const names = [
		...new Set(
			[...tracked.split("\0"), ...untracked.split("\0")].filter(
				(p) => p && p !== ".fleet-identity.json",
			),
		),
	];
	if (names.length > 1024) throw new Error("artifact_count_limit");
	let total = 0;
	for (const path of names) {
		safeRelative(path);
		if (excluded(path)) throw new Error("excluded_result:" + path);
		try {
			await lstat(join(identity.path, path));
			const { bytes, mode } = readAnchoredFile(
				identity.path,
				path.split("/"),
				4 * 1024 * 1024,
			);
			total += bytes.length;
			if (total > 16 * 1024 * 1024) throw new Error("artifact_total_limit");
			files.push({
				path,
				bytes: bytes.length,
				sha256: sha256(bytes),
				contentBase64: bytes.toString("base64"),
				deleted: false,
				mode,
				type: "regular",
			});
		} catch (e: any) {
			if (e.code !== "ENOENT" || !deleted.has(path)) throw e;
			files.push({
				path,
				bytes: 0,
				sha256: sha256(""),
				contentBase64: "",
				deleted: true,
				mode: 0,
				type: "deleted",
			});
		}
	}
	if (
		(await git(identity.path, ["rev-parse", "HEAD"], trees)) !== head ||
		(await git(identity.path, [
			"diff",
			"--no-ext-diff",
			"--no-textconv",
			"--binary",
			identity.baseCommit,
			"--",
			".",
			":(exclude).fleet-identity.json",
		], trees)) !== patch ||
		(await git(identity.path, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"--exclude=.gjc/",
			"-z",
		], trees)) !== untracked
	)
		throw new Error("result_changed_during_collection");
	return {
		schemaVersion: 1,
		identity,
		outputHead: head,
		producer: {
			platform: process.platform,
			arch: process.arch,
			bun: Bun.version,
		},
		patch,
		patchDigest: sha256(patch),
		files,
		tests,
		status: !tests.length
			? "not_run"
			: tests.every((t) => t.exit === 0)
				? "verified"
				: "tests_failed",
	};
}
export async function testWorkspace(
	identity: WorkspaceIdentity,
	argv: string[],
): Promise<TestEvidence> {
	const marker = JSON.parse(
		(await readOwnedFile(identity.path, ".fleet-identity.json")).toString(),
	);
	if (canonicalJson(marker) !== canonicalJson(identity))
		throw new Error("workspace_identity_mismatch");
	const startedAt = new Date().toISOString();
	const r = await run(argv, identity.path);
	return {
		...r,
		cwd: identity.path,
		stdoutDigest: sha256(r.stdout),
		stderrDigest: sha256(r.stderr),
		startedAt,
		endedAt: new Date().toISOString(),
	};
}
