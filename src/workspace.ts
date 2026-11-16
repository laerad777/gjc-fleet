import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readAnchored, readAnchoredFile } from "./safe-reader";
import { canonicalJson, REVIEW_BRANCH } from "./core";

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
/** Exact portable relative regular-file names, never globs or aliases. Ordering is canonical. */
export function validateSelectedOutputs(value: unknown): string[] {
	if (!Array.isArray(value) || !value.length || value.length > 1024) throw new Error("invalid_selected_outputs");
	const seen = new Set<string>();
	for (const path of value) {
		if (typeof path !== "string") throw new Error("invalid_selected_outputs");
		safeRelative(path);
		if (/[\[\]{}]/.test(path) || excluded(path) || path.toLowerCase() === ".fleet-identity.json" || seen.has(path.toLowerCase())) throw new Error("invalid_selected_outputs");
		seen.add(path.toLowerCase());
	}
	return [...value].sort();
}
export async function run(
	argv: string[],
	cwd: string,
	maxBytes = 4 * 1024 * 1024,
	env?: Record<string, string | undefined>,
	stdin?: string,
): Promise<{ argv: string[]; exit: number; stdout: string; stderr: string }> {
	if (
		!argv.length ||
		argv.some((x) => typeof x !== "string" || x.includes("\0"))
	)
		throw new Error("invalid_argv");
	const child = Bun.spawn(argv, {
		cwd,
		...(env ? { env: { ...process.env, ...env } } : {}),
		stdin: stdin === undefined ? "ignore" : Buffer.from(stdin, "utf8"),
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
	stdin?: string,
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
		stdin,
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
	/** Work-unit role task (R7): the base tree must not track anything under fleet-review/. */
	reviewDirAbsent?: true;
	/** Work-unit review task: the ref named exactly `refs/heads/<reviewBranch>` must point at `baseCommit`. */
	reviewBranch?: string;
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
	if (input.reviewBranch !== undefined) {
		if (!REVIEW_BRANCH.test(input.reviewBranch)) throw new Error("invalid_identity");
		// Exact, case-sensitive refname from the ref listing (loose and packed alike): rev-parse would resolve a
		// case variant through a case-insensitive file system.
		const wanted = "refs/heads/" + input.reviewBranch + " " + input.baseCommit;
		// Only the named ref (and refs under it) is listed, never every branch, so the output cap is never reached.
		const refs = await git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/" + input.reviewBranch], trees);
		if (!refs.split("\n").includes(wanted)) throw new Error("review_branch_mismatch");
	}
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
		if (input.reviewDirAbsent && name.split("/")[0]!.normalize("NFC").toLowerCase() === "fleet-review")
			throw new Error("role_base_has_review_dir");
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
	/** Absent means full-workspace custody. Selected custody scopes the diff and bytes to these files. */
	custody?: { kind: "selected"; paths: string[]; selectionDigest: string };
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
/**
 * Work-unit review evidence, never part of a result manifest (the node's `provenance` action). Deny by default:
 * any git failure (including "not an ancestor") is false. True only when this workspace's HEAD is still `head`,
 * `head` is a proper descendant of baseCommit, and EVERY commit in baseCommit..head is unreachable from every
 * ref (`refs/*`), from the HEAD and the per-worktree refs (`refs/worktree/*`, `refs/bisect/*`, …) of every
 * other worktree of the repository, and from the reflogs of the repository's refs and main-worktree HEAD. A
 * commit that nothing ever referenced (or that only another linked worktree's reflog names, or that was
 * imported without a ref, such as FETCH_HEAD) cannot be told apart from a new one.
 * The other worktrees are the admin entries of the common dir (a directory listing, never a capped git output),
 * passed to git as `^worktrees/<name>/HEAD` on stdin (never argv): their number is not bounded by either limit.
 * Their per-worktree refs are always loose files under `<entry>/refs/` (a directory listing too), passed the
 * same way as `^worktrees/<name>/<ref>`.
 * This workspace must be a linked worktree of the repository, and the repository root must be its main worktree
 * (not itself a linked worktree); anything else is false.
 */
/** The loose refs under one admin entry's `refs/` (per-worktree refs are never packed); none when it has no `refs/`. */
async function perWorktreeRefs(entry: string, dir = "refs"): Promise<string[]> {
	let entries;
	try {
		entries = await readdir(`${entry}/${dir}`, { withFileTypes: true });
	} catch (e: any) {
		// Only a missing top-level refs/ means "no per-worktree refs"; anything else fails the proof (false).
		if (dir === "refs" && e?.code === "ENOENT") return [];
		throw e;
	}
	const refs: string[] = [];
	for (const e of entries) {
		const name = `${dir}/${e.name}`;
		if (e.isDirectory()) refs.push(...(await perWorktreeRefs(entry, name)));
		else refs.push(name);
	}
	return refs;
}
export async function outputHeadCreated(identity: WorkspaceIdentity, head: string): Promise<boolean> {
	if (typeof head !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) || head === identity.baseCommit) return false;
	try {
		const trees = workspaceTrees(identity);
		if ((await git(identity.path, ["rev-parse", "HEAD"], trees)) !== head) return false;
		await git(identity.path, ["merge-base", "--is-ancestor", identity.baseCommit, head], trees);
		// Both paths from git itself, in one path form: this workspace's admin entry must be <common>/worktrees/<name>.
		const [ownDir, ownCommon, extra] = (await git(identity.path, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], trees)).split("\n");
		// The repository root must be the main worktree (its git dir is the common dir): ^HEAD, --single-worktree
		// --reflog and the admin entries below cover only that layout. A linked-worktree root is false.
		const [repoDir, common, repoExtra] = (await git(identity.repo, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], trees)).split("\n");
		if (repoExtra !== undefined || !common || repoDir !== common) return false;
		const admin = `${common}/worktrees/`;
		if (extra !== undefined || ownCommon !== common || !ownDir?.startsWith(admin)) return false;
		const own = ownDir.slice(admin.length);
		if (!own || own.includes("/")) return false;
		const others = (await readdir(admin, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== own).map((e) => e.name);
		if (others.some((name) => /[\r\n]/.test(name))) return false;
		const otherRefs: string[] = [];
		for (const name of others) for (const ref of await perWorktreeRefs(admin + name)) otherRefs.push(`worktrees/${name}/${ref}`);
		if (otherRefs.some((ref) => /[\r\n]/.test(ref))) return false;
		const range = await git(identity.repo, ["rev-list", "--count", head, "--not", identity.baseCommit], trees);
		// Run in the repository itself: --single-worktree keeps this workspace's own HEAD reflog out of --reflog.
		// ^HEAD there is the main worktree's HEAD; every other linked worktree's HEAD and per-worktree refs come on stdin.
		const negatives = ["^HEAD", ...others.map((name) => `^worktrees/${name}/HEAD`), ...otherRefs.map((ref) => `^${ref}`)].join("\n") + "\n";
		const outside = await git(identity.repo, ["rev-list", "--count", "--single-worktree", "--stdin", head, "--not", identity.baseCommit, "--glob=refs/*", "--reflog"], trees, negatives);
		return /^[1-9][0-9]*$/.test(range) && outside === range;
	} catch {
		return false;
	}
}
export async function collectResult(
	identity: WorkspaceIdentity,
	tests: TestEvidence[],
	selectedOutputs?: string[],
): Promise<ResultManifest> {
	const selection = selectedOutputs === undefined ? undefined : validateSelectedOutputs(selectedOutputs);
	const marker = JSON.parse(
		(await readOwnedFile(identity.path, ".fleet-identity.json")).toString(),
	);
	if (canonicalJson(marker) !== canonicalJson(identity))
		throw new Error("workspace_identity_mismatch");
	const trees = workspaceTrees(identity);
	const head = await git(identity.path, ["rev-parse", "HEAD"], trees);
	// Branch before any workspace diff or enumeration. Only explicitly named regular files enter custody.
	if (selection) {
		let total = 0;
		const files: ResultManifest["files"] = selection.map(path => {
			const { bytes, mode } = readAnchoredFile(identity.path, path.split("/"), 4 * 1024 * 1024);
			total += bytes.length;
			if (total > 16 * 1024 * 1024) throw new Error("artifact_total_limit");
			return { path, bytes: bytes.length, sha256: sha256(bytes), contentBase64: bytes.toString("base64"), deleted: false, mode, type: "regular" };
		});
		// One bounded diff, with literal pathspecs; never enumerate unrelated workspace outputs.
		const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--binary", identity.baseCommit, "--", ...selection.map(path => ":(literal)" + path)];
		const patch = await git(identity.path, diffArgs, trees);
		if (await git(identity.path, ["rev-parse", "HEAD"], trees) !== head || await git(identity.path, diffArgs, trees) !== patch) throw new Error("result_changed_during_collection");
		// Close custody after all asynchronous Git checks; untracked bytes are absent from the diff.
		for (const file of files) {
			const reread = readAnchoredFile(identity.path, file.path.split("/"), 4 * 1024 * 1024);
			if (reread.mode !== file.mode || sha256(reread.bytes) !== file.sha256) throw new Error("result_changed_during_collection");
		}
		return {
			schemaVersion: 1, identity, outputHead: head,
			custody: { kind: "selected", paths: selection, selectionDigest: sha256(canonicalJson(selection)) },
			producer: { platform: process.platform, arch: process.arch, bun: Bun.version },
			patch, patchDigest: sha256(patch), files, tests,
			status: !tests.length ? "not_run" : tests.every(t => t.exit === 0) ? "verified" : "tests_failed",
		};
	}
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
