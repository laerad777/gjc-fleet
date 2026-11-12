import { afterEach, describe, expect, test } from "bun:test";
import {
	access,
	chmod,
	link,
	mkdir,
	readFile,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	collectResult,
	prepareWorkspace,
	readOwnedFile,
	run,
	safeRelative,
	sha256,
	testWorkspace,
} from "../src/workspace";
import { validateResult } from "../src/fleet";
import { nodeOperation, oneShot } from "../src/node";
import type { NodeConfig } from "../src/contracts";
import { repositoryFixture } from "./fixtures/coordinator";

const directories: string[] = [];
async function fixture() {
	const f = await repositoryFixture("fleet-workspace-owned-");
	directories.push(f.dir);
	const input = {
		taskId: "task",
		attemptId: "attempt",
		nodeId: "node",
		inputDigest: sha256("input"),
		repo: f.repo,
		baseCommit: f.baseCommit,
		workspaceRoot: f.workspaceRoot,
	};
	return { ...f, input };
}
afterEach(async () => {
	for (const dir of directories.splice(0))
		await rm(dir, { recursive: true, force: true });
});

describe("real task-owned Git workspaces (not live GJC proof)", () => {
	test("runtime-owned untracked .gjc state is never read or exported as a result", async () => {
		const f = await fixture();
		const identity = await prepareWorkspace(f.input);
		await mkdir(join(identity.path, ".gjc", "state"), { recursive: true });
		await writeFile(
			join(identity.path, ".gjc", "state", "private-runtime"),
			"CONTROLLED_PRIVATE_RUNTIME",
		);
		await writeFile(join(identity.path, "result.txt"), "actual result\n");
		const manifest = await collectResult(identity, []);
		expect(manifest.files.map((file) => file.path)).toEqual(["result.txt"]);
		expect(JSON.stringify(manifest)).not.toContain(
			"CONTROLLED_PRIVATE_RUNTIME",
		);
	});
	test.skipIf(process.platform === "win32")(
		"checkout is private before files materialize even below an existing shared parent",
		async () => {
			const f = await fixture();
			await mkdir(f.workspaceRoot, { mode: 0o755 });
			await chmod(f.workspaceRoot, 0o755);
			const identity = await prepareWorkspace(f.input);
			expect((await stat(identity.path)).mode & 0o777).toBe(0o700);
		},
	);
	test("local Git replacement refs cannot change the declared exact input commit", async () => {
		const f = await fixture();
		await writeFile(
			join(f.repo, "tracked.txt"),
			"replacement must not become input\n",
		);
		await f.git("add", "tracked.txt");
		await f.git("commit", "-m", "task-owned replacement fixture");
		const replacement = await f.git("rev-parse", "HEAD");
		await f.git("replace", f.baseCommit, replacement);
		const identity = await prepareWorkspace(f.input);
		expect(await readFile(join(identity.path, "tracked.txt"), "utf8")).toBe(
			"base bytes\n",
		);
	});
	test("preparation cannot run repository-controlled checkout hooks", async () => {
		const f = await fixture();
		const marker = join(f.dir, "hook-must-not-run");
		for (const dir of [
			join(f.repo, ".git", "hooks"),
			join(f.repo, ".fleet-disabled-hooks"),
		]) {
			await mkdir(dir, { recursive: true });
			const hook = join(dir, "post-checkout");
			await writeFile(hook, '#!/bin/sh\nprintf bad > "' + marker + '"\n');
			await chmod(hook, 0o755);
		}
		await prepareWorkspace(f.input);
		await expect(access(marker)).rejects.toThrow();
	});
	test("workspace Git ignores ambient global and injected filters without changing their configuration", async () => {
		const f = await fixture();
		const globalFile = join(f.dir, "global.gitconfig");
		const config =
			'[filter "ambient"]\n\tsmudge = must-not-execute\n\trequired = true\n';
		await writeFile(globalFile, config);
		const script = `const {prepareWorkspace}=await import(${JSON.stringify(new URL("../src/workspace.ts", import.meta.url).href)});console.log(JSON.stringify(await prepareWorkspace(${JSON.stringify(f.input)})));`;
		const result = await run(
			[process.execPath, "--eval", script],
			f.dir,
			1024 * 1024,
			{
				GIT_CONFIG_GLOBAL: globalFile,
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "filter.injected.smudge",
				GIT_CONFIG_VALUE_0: "also-must-not-execute",
			},
		);
		expect(result.exit).toBe(0);
		const identity = JSON.parse(result.stdout);
		expect(await readFile(join(identity.path, "tracked.txt"), "utf8")).toBe(
			"base bytes\n",
		);
		expect(await readFile(globalFile, "utf8")).toBe(config);
		await f.git("config", "--local", "filter.local.smudge", "must-not-execute");
		await expect(
			prepareWorkspace({ ...f.input, attemptId: "local-filter" }),
		).rejects.toThrow("checkout_filters_not_authorized");
	});
	test.skipIf(process.platform === "win32")(
		"a task-created FIFO is refused instead of blocking the synchronous reader (POSIX FIFO cannot exist in a Windows disk worktree)",
		async () => {
			const f = await fixture();
			const identity = await prepareWorkspace(f.input);
			const path = join(identity.path, "fifo");
			expect((await run(["mkfifo", path], f.dir)).exit).toBe(0);
			await expect(readOwnedFile(identity.path, "fifo")).rejects.toThrow(
				"unsafe_artifact",
			);
		},
	);
	test("checks out the exact older commit detached without touching a dirty user sentinel", async () => {
		const f = await fixture();
		await writeFile(join(f.repo, "tracked.txt"), "newer committed bytes\n");
		await f.git("add", "--", "tracked.txt");
		await f.git("commit", "-m", "task-owned newer fixture");
		const upstreamHead = await f.git("rev-parse", "HEAD");
		await writeFile(join(f.repo, "tracked.txt"), "DIRTY USER SENTINEL\n");
		await writeFile(
			join(f.repo, "untracked-user.txt"),
			"never move or delete\n",
		);
		const before = await f.git("status", "--porcelain=v1");
		const identity = await prepareWorkspace(f.input);
		expect(identity.baseCommit).toBe(f.baseCommit);
		expect(identity.path).toBe(join(f.workspaceRoot, "task-attempt"));
		expect(await readFile(join(identity.path, "tracked.txt"), "utf8")).toBe(
			"base bytes\n",
		);
		const head = await run(["git", "rev-parse", "HEAD"], identity.path);
		const detached = await run(
			["git", "symbolic-ref", "-q", "HEAD"],
			identity.path,
		);
		expect(head.stdout.trim()).toBe(f.baseCommit);
		expect(detached.exit).toBe(1);
		expect(await f.git("rev-parse", "HEAD")).toBe(upstreamHead);
		expect(await f.git("status", "--porcelain=v1")).toBe(before);
		expect(await readFile(join(f.repo, "tracked.txt"), "utf8")).toBe(
			"DIRTY USER SENTINEL\n",
		);
		expect(await readFile(join(f.repo, "untracked-user.txt"), "utf8")).toBe(
			"never move or delete\n",
		);
		await expect(prepareWorkspace(f.input)).rejects.toThrow(
			"workspace_exists_conflict",
		);
	});

	test("rejects tracked secret .env before creating any checkout", async () => {
		const f = await fixture();
		await writeFile(
			join(f.repo, ".env"),
			"CONTROLLED_FIXTURE_SECRET=not-a-real-secret\n",
		);
		await f.git("add", "--", ".env");
		await f.git("commit", "-m", "task-owned excluded fixture");
		const baseCommit = await f.git("rev-parse", "HEAD");
		const worktrees = await f.git("worktree", "list", "--porcelain");
		await expect(prepareWorkspace({ ...f.input, baseCommit })).rejects.toThrow(
			"excluded_input:.env",
		);
		await expect(access(f.workspaceRoot)).rejects.toThrow();
		expect(await f.git("worktree", "list", "--porcelain")).toBe(worktrees);
	});

	test("rejects case-colliding and reserved tree names without depending on host filename behavior", async () => {
		const f = await fixture();
		const blob = await f.git("rev-parse", f.baseCommit + ":tracked.txt");
		for (const names of [
			["Upper.txt", "upper.txt"],
			["Upper/one.txt", "upper/two.txt"],
			["CON.txt"],
			["safe:stream"],
			["trailing."],
		]) {
			await f.git("read-tree", f.baseCommit);
			for (const name of names)
				await f.git(
					"-c",
					"core.protectNTFS=false",
					"update-index",
					"--add",
					"--cacheinfo",
					`100644,${blob},${name}`,
				);
			const tree = await f.git("write-tree");
			const commit = await f.git(
				"commit-tree",
				tree,
				"-p",
				f.baseCommit,
				"-m",
				"task-owned hostile tree",
			);
			await expect(
				prepareWorkspace({ ...f.input, baseCommit: commit }),
			).rejects.toThrow(
				names.length === 2 ? "case_collision" : "unsafe_relative_path",
			);
			await expect(access(f.workspaceRoot)).rejects.toThrow();
		}
	});

	test("rejects symlink, hardlink and nested symlink-parent artifacts", async () => {
		const f = await fixture();
		const identity = await prepareWorkspace(f.input);
		const outside = join(f.dir, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "secret.txt"), "OUTSIDE CONTROLLED SENTINEL");
		await symlink(
			join(outside, "secret.txt"),
			join(identity.path, "symbolic.txt"),
		);
		await expect(
			readOwnedFile(identity.path, "symbolic.txt"),
		).rejects.toThrow();
		await expect(collectResult(identity, [])).rejects.toThrow();
		await unlink(join(identity.path, "symbolic.txt"));
		await link(join(outside, "secret.txt"), join(identity.path, "hard.txt"));
		const hardlinkError =
			process.platform === "win32"
				? "unsafe_windows_artifact"
				: "unsafe_artifact";
		await expect(readOwnedFile(identity.path, "hard.txt")).rejects.toThrow(
			hardlinkError,
		);
		await expect(collectResult(identity, [])).rejects.toThrow(hardlinkError);
		await unlink(join(identity.path, "hard.txt"));
		await mkdir(join(identity.path, "nested"));
		await symlink(outside, join(identity.path, "nested", "escape"));
		await expect(
			readOwnedFile(identity.path, "nested/escape/secret.txt"),
		).rejects.toThrow(
			process.platform === "win32"
				? "unsafe_windows_artifact"
				: "unsafe_artifact_parent",
		);
		expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe(
			"OUTSIDE CONTROLLED SENTINEL",
		);
	});

	test("rejects traversal, Windows ADS/device names, ambiguous trailing names and control bytes", () => {
		for (const path of [
			"",
			"../x",
			"a/../x",
			"./x",
			"/absolute",
			"a//b",
			"a\\b",
			"C:/x",
			"file:stream",
			"file?.txt",
			"file*.txt",
			"file|stream",
			'file"quote',
			"CON",
			"con.txt",
			"aux",
			"NUL.json",
			"PRN",
			"COM1.log",
			"lPt9",
			"dir/COM9.txt",
			"end.",
			"end ",
			"a/./b",
			"a\0b",
			"a\nb",
		]) {
			expect(() => safeRelative(path)).toThrow("unsafe_relative_path");
		}
		expect(safeRelative("src/console.ts")).toBe("src/console.ts");
		expect(safeRelative("src/COM10.txt")).toBe("src/COM10.txt");
	});

	test("real argv output/exits and binary bytes, untracked files and deletions round-trip through the node adapter", async () => {
		const f = await fixture();
		const node: NodeConfig = {
			id: "node",
			os: process.platform,
			arch: process.arch,
			roots: { repo: f.repo + "/" },
			workspaceRoot: f.workspaceRoot,
			maxConcurrency: 1,
			enabled: true,
			draining: false,
			reachable: true,
			sdkReady: true,
			modelReady: true,
			models: [],
			operations: [],
			transport: { command: process.execPath, args: [] },
		};
		const identity = await prepareWorkspace(f.input);
		const binary = Buffer.from([0, 255, 128, 10, 13, 1]);
		await expect(
			nodeOperation(
				{ ...node, os: process.platform === "win32" ? "linux" : "win32" },
				{ action: "collect", identity },
			),
		).rejects.toThrow("node_refused:identity_mismatch:identity");
		await expect(
			nodeOperation(
				{ ...node, arch: process.arch === "arm64" ? "x64" : "arm64" },
				{ action: "collect", identity },
			),
		).rejects.toThrow("node_refused:identity_mismatch:identity");
		await writeFile(join(identity.path, "tracked.txt"), "changed tracked\n");
		await writeFile(join(identity.path, "untracked.bin"), binary);
		await unlink(join(identity.path, "deleted.txt"));
		const argv = [
			process.execPath,
			"--eval",
			'process.stdout.write(JSON.stringify({cwd:process.cwd(),arg:process.argv[1]}));process.stderr.write("controlled stderr\\n");process.exit(7)',
			"literal ; $(not-a-shell) argument",
		];
		const evidence = await testWorkspace(identity, argv);
		expect(evidence.argv).toEqual(argv);
		expect(evidence.exit).toBe(7);
		expect(JSON.parse(evidence.stdout)).toEqual({
			cwd: identity.path,
			arg: argv[3],
		});
		expect(evidence.stderr).toBe("controlled stderr\n");
		expect(evidence.stdoutDigest).toBe(sha256(evidence.stdout));
		expect(evidence.stderrDigest).toBe(sha256(evidence.stderr));
		expect(Date.parse(evidence.endedAt)).toBeGreaterThanOrEqual(
			Date.parse(evidence.startedAt),
		);
		const config = join(f.dir, "node.json");
		await writeFile(config, JSON.stringify(node));
		const manifest = await oneShot(
			process.execPath,
			[fileURLToPath(new URL("../src/node.ts", import.meta.url)), config],
			{ action: "collect", identity, tests: [evidence] },
		);
		expect(() => validateResult(identity, manifest)).not.toThrow();
		expect(manifest.status).toBe("tests_failed");
		expect(manifest.outputHead).toBe(f.baseCommit);
		expect(manifest.patch).toContain("changed tracked");
		expect(manifest.patch).toContain("deleted file mode");
		expect(manifest.patchDigest).toBe(sha256(manifest.patch));
		expect(manifest.files.map((file: any) => file.path).sort()).toEqual([
			"deleted.txt",
			"tracked.txt",
			"untracked.bin",
		]);
		for (const file of manifest.files) {
			const bytes = Buffer.from(file.contentBase64, "base64");
			expect(bytes.length).toBe(file.bytes);
			expect(sha256(bytes)).toBe(file.sha256);
		}
		const added = manifest.files.find(
			(file: any) => file.path === "untracked.bin",
		);
		expect(Buffer.from(added.contentBase64, "base64")).toEqual(binary);
		expect(
			manifest.files.find((file: any) => file.path === "deleted.txt"),
		).toMatchObject({
			deleted: true,
			bytes: 0,
			contentBase64: "",
			sha256: sha256(""),
		});
		const success = (await nodeOperation(node, {
			action: "test",
			identity,
			argv: [
				process.execPath,
				"--eval",
				'console.log("actual passing command")',
			],
		})) as Awaited<ReturnType<typeof testWorkspace>>;
		expect(success.exit).toBe(0);
		expect(success.stdout).toBe("actual passing command\n");
		expect((await collectResult(identity, [success])).status).toBe("verified");
		expect((await collectResult(identity, [])).status).toBe("not_run");
	});

	test("validateResult rejects cross-task identity, patch/file/test digest tampering and case aliases", async () => {
		const f = await fixture();
		const identity = await prepareWorkspace(f.input);
		await writeFile(join(identity.path, "result.txt"), "real collected bytes");
		const evidence = await testWorkspace(identity, [
			process.execPath,
			"--eval",
			'console.log("evidence")',
		]);
		const manifest = await collectResult(identity, [evidence]);
		expect(() => validateResult(identity, manifest)).not.toThrow();
		for (const mutate of [
			(m: any) => {
				m.identity.taskId = "other-task";
			},
			(m: any) => {
				m.identity.attemptId = "other-attempt";
			},
			(m: any) => {
				m.patch += "tampered";
			},
			(m: any) => {
				m.files[0].contentBase64 = Buffer.from("tampered").toString("base64");
			},
			(m: any) => {
				m.files[0].sha256 = "0".repeat(64);
			},
			(m: any) => {
				m.tests[0].stdout += "tampered";
			},
			(m: any) => {
				m.tests[0].cwd = f.repo;
			},
			(m: any) => {
				m.files.push({ ...m.files[0], path: "RESULT.TXT" });
			},
			(m: any) => {
				m.files[0].path = "result.txt:stream";
			},
			(m: any) => {
				m.status = "tests_failed";
			},
		]) {
			const altered = structuredClone(manifest);
			mutate(altered);
			expect(() => validateResult(identity, altered)).toThrow();
		}
	});
});
