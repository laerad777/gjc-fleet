import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	assignWindowsShards,
	discoverTestFiles,
	parseShardArgs,
	parseShardManifest,
	WINDOWS_SHARD_COUNT,
} from "../scripts/windows-test-shards";
import type { InputPackage } from "../src/inputs";
import { readAnchored, readAnchoredFile } from "../src/safe-reader";
import {
	terminateWindowsTree,
	type WindowsProcessSnapshotEntry,
	type WindowsProcessTreeApi,
} from "../src/windows-process-tree";
import {
	canonicalWindowsPath,
	readWindowsAnchoredFile,
	type WindowsFileApi,
	type WindowsFileInfo,
} from "../src/windows-reader";
import { writeWindowsInput, type WindowsWriteApi } from "../src/windows-writer";
import {
	checkPreparation,
	gitAdminWorktreePath,
	isPathInsideRoot,
	parseRuleText,
	requireCommandLine,
	requireResolvedRoot,
	run,
	safeRelative,
	sha256,
	WINDOWS_COMMAND_LINE_LIMIT,
	windowsCommandLineLength,
} from "../src/workspace";
import { repositoryFixture } from "./fixtures/coordinator";

const tempDirs: string[] = [];
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

const RESERVED_DEVICE_NAMES = [
	"CON",
	"PRN",
	"AUX",
	"NUL",
	"con",
	"nul.txt",
	"CON .txt",
	"AUX   .log",
	"COM1",
	"COM2",
	"COM3",
	"COM4",
	"COM5",
	"COM6",
	"COM7",
	"COM8",
	"COM9",
	"LPT1",
	"LPT2",
	"LPT3",
	"LPT4",
	"LPT5",
	"LPT6",
	"LPT7",
	"LPT8",
	"LPT9",
	"COM\u00b9",
	"COM\u00b2",
	"COM\u00b3",
	"LPT\u00b9",
	"LPT\u00b2",
	"LPT\u00b3",
	"CONIN$",
	"CONOUT$",
	"conin$.txt",
	"conout$ .log",
] as const;

describe("windows-process-tree: snapshot, PID recycling, and handle cleanup", () => {
	function fakeProcessApi(config: {
		snapshotTime: bigint;
		entries: WindowsProcessSnapshotEntry[];
		createdByPid: Record<number, bigint>;
		onTerminate?: (handle: bigint) => void;
		onClose?: (handle: bigint) => void;
		snapshotError?: Error;
	}) {
		let nextHandle = 100n;
		const handleToPid = new Map<bigint, number>();
		const terminated: number[] = [];
		const closed: bigint[] = [];
		let snapshotCalls = 0;
		const api: WindowsProcessTreeApi = {
			snapshot() {
				snapshotCalls++;
				if (config.snapshotError) throw config.snapshotError;
				return { snapshotTime: config.snapshotTime, entries: config.entries };
			},
			open(pid) {
				const created = config.createdByPid[pid];
				if (created === undefined) return undefined;
				const handle = ++nextHandle;
				handleToPid.set(handle, pid);
				return { handle, created };
			},
			terminate(handle) {
				if (config.onTerminate) config.onTerminate(handle);
				terminated.push(handleToPid.get(handle)!);
				return true;
			},
			close(handle) {
				closed.push(handle);
				if (config.onClose) config.onClose(handle);
			},
		};
		return { api, terminated, closed, handleToPid, snapshotCalls: () => snapshotCalls };
	}

	test("rejects invalid PIDs before snapshotting", () => {
		const f = fakeProcessApi({ snapshotTime: 1000n, entries: [], createdByPid: {} });
		for (const badPid of [0, -1, -42, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
			expect(terminateWindowsTree(badPid, f.api)).toBe(false);
		}
		expect(f.snapshotCalls()).toBe(0);
		expect(f.terminated).toEqual([]);
	});

	test("returns false and closes handle when root PID is missing or recycled after snapshot", () => {
		const missing = fakeProcessApi({
			snapshotTime: 500n,
			entries: [{ pid: 20, parentPid: 10 }],
			createdByPid: { 20: 400n },
		});
		expect(terminateWindowsTree(10, missing.api)).toBe(false);
		expect(missing.terminated).toEqual([]);
		expect(missing.closed).toEqual([]);

		const recycledRoot = fakeProcessApi({
			snapshotTime: 500n,
			entries: [{ pid: 20, parentPid: 10 }],
			createdByPid: { 10: 501n, 20: 400n },
		});
		expect(terminateWindowsTree(10, recycledRoot.api)).toBe(false);
		expect(recycledRoot.terminated).toEqual([]);
		expect(recycledRoot.closed).toHaveLength(1);
	});

	test("terminates root first then valid descendants while skipping recycled PIDs, self-parents, and cycles", () => {
		const f = fakeProcessApi({
			snapshotTime: 1000n,
			entries: [
				{ pid: 10, parentPid: 10 }, // self-parent ignored
				{ pid: 0, parentPid: 10 }, // pid 0 ignored
				{ pid: 20, parentPid: 10 }, // valid child
				{ pid: 21, parentPid: 10 }, // older than parent -> recycled parent PID
				{ pid: 22, parentPid: 10 }, // newer than snapshot -> recycled child PID
				{ pid: 30, parentPid: 20 }, // valid grandchild
				{ pid: 31, parentPid: 21 }, // child of skipped recycled PID -> must not be touched
				{ pid: 10, parentPid: 30 }, // cycle back to root -> must not loop
			],
			createdByPid: {
				10: 200n,
				20: 300n,
				21: 150n,
				22: 1001n,
				30: 400n,
				31: 500n,
			},
		});
		expect(terminateWindowsTree(10, f.api)).toBe(true);
		expect(f.terminated).toEqual([10, 20, 30]);
		// Handles opened: 10, 20, 21 (closed immediately), 22 (closed immediately), 30 -> all 5 closed.
		expect(f.closed).toHaveLength(5);
	});

	test("closes every opened handle even when terminate or close throws, without masking primary errors", () => {
		let failCloseOnce = true;
		const f1 = fakeProcessApi({
			snapshotTime: 1000n,
			entries: [{ pid: 20, parentPid: 10 }],
			createdByPid: { 10: 100n, 20: 200n },
			onTerminate() {
				throw new Error("terminate_boom");
			},
			onClose() {
				if (failCloseOnce) {
					failCloseOnce = false;
					throw new Error("close_secondary");
				}
			},
		});
		expect(() => terminateWindowsTree(10, f1.api)).toThrow("terminate_boom");
		expect(f1.closed).toHaveLength(2);

		let failCloseAfterSuccess = true;
		const f2 = fakeProcessApi({
			snapshotTime: 1000n,
			entries: [{ pid: 20, parentPid: 10 }],
			createdByPid: { 10: 100n, 20: 200n },
			onClose() {
				if (failCloseAfterSuccess) {
					failCloseAfterSuccess = false;
					throw new Error("close_after_success");
				}
			},
		});
		expect(() => terminateWindowsTree(10, f2.api)).toThrow("close_after_success");
		expect(f2.terminated).toEqual([10, 20]);
		expect(f2.closed).toHaveLength(2);

		const snapErr = fakeProcessApi({
			snapshotTime: 1000n,
			entries: [],
			createdByPid: {},
			snapshotError: new Error("windows_process_snapshot_refused"),
		});
		expect(() => terminateWindowsTree(10, snapErr.api)).toThrow("windows_process_snapshot_refused");
	});

	test.skipIf(process.platform !== "win32")(
		"real Windows process tree termination ends parent and grandchild promptly",
		async () => {
			const dir = makeTempDir("fleet-wpt-native-");
			const pidFile = join(dir, "grandchild.pid");
			const script = join(dir, "grandchild.js");
			writeFileSync(
				script,
				`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
			);
			const shim = join(dir, "launcher.cmd");
			writeFileSync(shim, `@"${process.execPath}" "${script}"\r\n`);
			const child = Bun.spawn([shim], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			let grandchildPid = 0;
			try {
				for (let i = 0; i < 200 && !existsSync(pidFile); i++) await Bun.sleep(25);
				grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
				expect(grandchildPid).toBeGreaterThan(0);
				expect(terminateWindowsTree(child.pid)).toBe(true);
				await child.exited;
				const deadline = Date.now() + 3000;
				let alive = true;
				while (alive && Date.now() < deadline) {
					try {
						process.kill(grandchildPid, 0);
						await Bun.sleep(25);
					} catch {
						alive = false;
					}
				}
				expect(alive).toBe(false);
				expect(terminateWindowsTree(0)).toBe(false);
			} finally {
				try {
					child.kill("SIGKILL");
				} catch {}
				if (grandchildPid) {
					try {
						process.kill(grandchildPid, "SIGKILL");
					} catch {}
				}
			}
		},
		15_000,
	);
});

describe("windows-reader and safe-reader: Windows paths, reserved names, surrogates, and binary fidelity", () => {
	test("canonicalWindowsPath preserves drive roots and rejects UNC, device-namespace, drive-relative, NUL, and lone surrogates", () => {
		expect(canonicalWindowsPath("C:\\")).toBe("C:\\");
		expect(canonicalWindowsPath("\\\\?\\C:\\")).toBe("C:\\");
		expect(canonicalWindowsPath("C:\\tasks\\owned\\")).toBe("C:\\tasks\\owned");
		expect(canonicalWindowsPath("\\\\?\\C:\\tasks\\owned")).toBe("C:\\tasks\\owned");

		for (const bad of [
			"",
			"relative\\path",
			"C:",
			"C:relative\\file.txt",
			"C:/forward/slash",
			"\\\\server\\share\\file.txt",
			"\\\\?\\UNC\\server\\share\\file.txt",
			"\\\\.\\C:\\tasks\\owned",
			"/etc/passwd",
			"C:\\tasks\\owned\0",
			"C:\\tasks\\\uD800",
			"C:\\tasks\\\uDC00",
		]) {
			expect(() => canonicalWindowsPath(bad)).toThrow("windows_local_drive_required");
		}
	});

	test("readWindowsAnchoredFile supports drive root C:\\ and rejects reserved names, surrogates, and >255-char parts", () => {
		const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xb0, 0xa1, 0x00]);
		const closed: bigint[] = [];
		const baseInfo: WindowsFileInfo = {
			attributes: 0,
			volume: 7,
			fileId: "id-1",
			size: bytes.length,
			links: 1,
			writeTime: "t0",
			mode: 0o644,
		};
		const api: WindowsFileApi = {
			open(_path, dir) {
				return dir ? 1n : 2n;
			},
			info(h) {
				return h === 1n ? { ...baseInfo, attributes: 0x10, size: 0 } : baseInfo;
			},
			path(h) {
				return h === 1n ? "\\\\?\\C:\\" : "\\\\?\\C:\\result.bin";
			},
			read() {
				return bytes;
			},
			close(h) {
				closed.push(h);
			},
		};
		expect(readWindowsAnchoredFile("C:\\", ["result.bin"], 1024, api)).toEqual({
			bytes,
			mode: 0o644,
		});
		expect(closed).toEqual([2n, 1n]);

		const neverOpen: WindowsFileApi = {
			open() {
				throw new Error("must_not_open");
			},
			info() {
				throw new Error("must_not_info");
			},
			path() {
				throw new Error("must_not_path");
			},
			read() {
				throw new Error("must_not_read");
			},
			close() {},
		};
		for (const badPart of [
			...RESERVED_DEVICE_NAMES,
			"",
			".",
			"..",
			"a.",
			"a ",
			"a:stream",
			"a\x01b",
			"a\x7fb",
			"\uD800",
			"\uDC00",
			"a".repeat(256),
		]) {
			expect(() => readWindowsAnchoredFile("C:\\tasks\\owned", [badPart], 1024, neverOpen)).toThrow(
				"unsafe_artifact_path",
			);
		}
		expect(() => readWindowsAnchoredFile("C:\\tasks\\owned", ["a.txt"], -1, neverOpen)).toThrow(
			"unsafe_artifact_path",
		);
		expect(() =>
			readWindowsAnchoredFile("C:\\tasks\\owned", ["a.txt"], 16 * 1024 * 1024 + 1, neverOpen),
		).toThrow("unsafe_artifact_path");
	});

	test("readWindowsAnchoredFile closes every handle when an earlier close throws without masking primary read errors", () => {
		const closed: bigint[] = [];
		const baseInfo: WindowsFileInfo = {
			attributes: 0,
			volume: 1,
			fileId: "f1",
			size: 4,
			links: 1,
			writeTime: "t0",
			mode: 0o644,
		};
		const api: WindowsFileApi = {
			open(_p, dir) {
				return dir ? 10n : 20n;
			},
			info(h) {
				return h === 10n ? { ...baseInfo, attributes: 0x10, size: 0 } : baseInfo;
			},
			path(h) {
				return h === 10n ? "\\\\?\\C:\\tasks\\owned" : "\\\\?\\C:\\tasks\\owned\\a.txt";
			},
			read() {
				throw new Error("read_primary_failure");
			},
			close(h) {
				closed.push(h);
				if (h === 20n) throw new Error("close_secondary_failure");
			},
		};
		expect(() => readWindowsAnchoredFile("C:\\tasks\\owned", ["a.txt"], 1024, api)).toThrow(
			"read_primary_failure",
		);
		expect(closed).toEqual([20n, 10n]);

		const closed2: bigint[] = [];
		const api2: WindowsFileApi = {
			...api,
			read() {
				return Buffer.from("abcd");
			},
			close(h) {
				closed2.push(h);
				if (h === 20n) throw new Error("close_after_read");
			},
		};
		expect(() => readWindowsAnchoredFile("C:\\tasks\\owned", ["a.txt"], 1024, api2)).toThrow(
			"close_after_read",
		);
		expect(closed2).toEqual([20n, 10n]);
	});

	test("safe-reader rejects NUL bytes, unpaired surrogates, and invalid limits before OS calls", () => {
		for (const [root, parts, limit] of [
			["", ["a.txt"], 64],
			["C:\\root\0", ["a.txt"], 64],
			["C:\\root\\\uD800", ["a.txt"], 64],
			["C:\\root", [], 64],
			["C:\\root", ["\uD800"], 64],
			["C:\\root", ["\uDC00"], 64],
			["C:\\root", ["a\0b"], 64],
			["C:\\root", ["a.txt"], -1],
			["C:\\root", ["a.txt"], Number.NaN],
		] as [string, string[], number][]) {
			expect(() => readAnchoredFile(root, parts, limit)).toThrow("unsafe_artifact_path");
		}
	});

	test.skipIf(process.platform !== "win32")(
		"real Windows anchored reader preserves UTF-8 BOM, CRLF, CP949 raw bytes, NUL bytes, and long paths (>=248 chars)",
		() => {
			const root = makeTempDir("fleet-win-enc-");
			// UTF-8 BOM + Korean UTF-8 + CRLF + raw CP949 '가' (0xB0 0xA1) + NUL byte
			const payload = Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from("한글\r\n", "utf8"),
				Buffer.from([0xb0, 0xa1, 0x00, 0xff]),
			]);
			writeFileSync(join(root, "mixed.bin"), payload);
			expect(readAnchored(root, ["mixed.bin"], 1024)).toEqual(payload);

			// Path >= 248 chars (hits legacy directory MAX_PATH - 12 boundary)
			const parts = ["d".repeat(110), "e".repeat(110), "leaf.bin"];
			const full = join(root, ...parts);
			expect(full.length).toBeGreaterThanOrEqual(248);
			mkdirSync(join(root, parts[0]!, parts[1]!), { recursive: true });
			writeFileSync(full, payload);
			expect(readAnchoredFile(root, parts, 1024).bytes).toEqual(payload);
		},
	);
});

describe("windows-writer: root validation, reserved names, BOM/CRLF/CP949 bytes, and NFC case folding", () => {
	const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
	const afterEntry = (data: Buffer) => ({
		sha256: sha(data),
		mode: 100644 as const,
		bytes: data.length,
		contentBase64: data.toString("base64"),
	});

	function writerFixture(rootPath: string) {
		let next = 0n;
		const handles = new Map<bigint, { path: string; bytes: Buffer; info: WindowsFileInfo }>();
		const nodes = new Map<string, { path: string; bytes: Buffer; info: WindowsFileInfo }>();
		const joinChild = (p: string, name: string) => (p.endsWith("\\") ? p + name : p + "\\" + name);
		const add = (path: string, bytes = Buffer.alloc(0), dir = false) => {
			const node = {
				path,
				bytes,
				info: {
					attributes: dir ? 0x10 : 0,
					volume: 1,
					fileId: path,
					size: bytes.length,
					links: 1,
					writeTime: "t0",
					mode: 0o644,
				},
			};
			nodes.set(path, node);
			return node;
		};
		add(rootPath, Buffer.alloc(0), true);
		const hold = (node: { path: string; bytes: Buffer; info: WindowsFileInfo }) => {
			const h = ++next;
			handles.set(h, node);
			return h;
		};
		const get = (h: bigint) => {
			const n = handles.get(h);
			if (!n) throw new Error("invalid_fake_handle");
			return n;
		};
		const api: WindowsWriteApi = {
			open(p) {
				const normalized = p.startsWith("\\\\?\\") ? p.slice(4) : p;
				const n = nodes.get(normalized);
				if (!n) throw new Error("missing_root");
				return hold(n);
			},
			info: (h) => ({ ...get(h).info }),
			path: (h) => "\\\\?\\" + get(h).path,
			read: (h) => Buffer.from(get(h).bytes),
			close(h) {
				get(h);
				handles.delete(h);
			},
			relative(parent, name, kind) {
				const path = joinChild(get(parent).path, name);
				const existing = nodes.get(path);
				if (kind === "create" || kind === "mkdir") {
					if (existing) throw new Error("exclusive_create");
					return hold(add(path, Buffer.alloc(0), kind === "mkdir"));
				}
				return existing ? hold(existing) : null;
			},
			names(parent) {
				const base = get(parent).path;
				const prefix = base.endsWith("\\") ? base : base + "\\";
				return [...nodes.keys()]
					.filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("\\"))
					.map((p) => p.slice(prefix.length));
			},
			write(h, bytes) {
				const n = get(h);
				n.bytes = Buffer.from(bytes);
				n.info.size = bytes.length;
			},
			flush() {},
			publish(h, parent, name, replace) {
				const n = get(h);
				const target = joinChild(get(parent).path, name);
				if (!replace && nodes.has(target)) throw new Error("no_clobber");
				nodes.delete(n.path);
				n.path = target;
				nodes.set(target, n);
			},
			remove(h) {
				nodes.delete(get(h).path);
			},
		};
		return { api, nodes, handles };
	}

	test("rejects UNC, extended-UNC, device-namespace, drive-relative, forward-slash, traversal, and surrogate roots", () => {
		const validChange: InputPackage["changes"] = [
			{ path: "ok.txt", before: null, after: afterEntry(Buffer.from("ok")) },
		];
		const neverApi = {} as WindowsWriteApi;
		for (const badRoot of [
			"\\\\server\\share\\dir",
			"\\\\?\\UNC\\server\\share\\dir",
			"\\\\.\\C:\\tasks\\owned",
			"C:relative",
			"C:/tasks/owned",
			"C:\\tasks\\..\\owned",
			"C:\\tasks\\owned\0",
			"C:\\tasks\\\uD800",
		]) {
			expect(() => writeWindowsInput(badRoot, validChange, neverApi)).toThrow("unsafe_windows_root");
		}
	});

	test("writes exact BOM/CRLF/CP949 binary bytes under extended-length and drive-root anchors", () => {
		const rawBytes = Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0d, 0x0a, 0xb0, 0xa1, 0x00]);
		const f1 = writerFixture("C:\\tasks\\owned");
		writeWindowsInput(
			"\\\\?\\C:\\tasks\\owned",
			[{ path: "sub/data.bin", before: null, after: afterEntry(rawBytes) }],
			f1.api,
		);
		expect(f1.nodes.get("C:\\tasks\\owned\\sub\\data.bin")!.bytes).toEqual(rawBytes);
		expect(f1.handles.size).toBe(0);

		const f2 = writerFixture("C:\\");
		writeWindowsInput(
			"C:\\",
			[{ path: "root-file.bin", before: null, after: afterEntry(rawBytes) }],
			f2.api,
		);
		expect(f2.nodes.get("C:\\root-file.bin")!.bytes).toEqual(rawBytes);
		expect(f2.handles.size).toBe(0);
	});

	test("rejects full Windows reserved device list and Unicode case-folding collisions", () => {
		const empty = afterEntry(Buffer.alloc(0));
		const f = writerFixture("C:\\tasks\\owned");
		for (const bad of RESERVED_DEVICE_NAMES) {
			expect(() =>
				writeWindowsInput("C:\\tasks\\owned", [{ path: bad, before: null, after: empty }], f.api),
			).toThrow("unsafe_windows_component");
		}
		expect(() =>
			writeWindowsInput(
				"C:\\tasks\\owned",
				[
					{ path: "straße.txt", before: null, after: empty },
					{ path: "STRASSE.txt", before: null, after: empty },
				],
				f.api,
			),
		).toThrow("case_normalization_collision");
	});
});

describe("workspace: Windows paths, BOM/CP949 ignore rules, command line limits, and process capture", () => {
	test("safeRelative, requireResolvedRoot, and gitAdminWorktreePath reject Windows hazards and lone surrogates", () => {
		for (const bad of [
			...RESERVED_DEVICE_NAMES,
			"dir/COM9.log",
			"dir/LPT1 .txt",
			"C:relative.txt",
			"C:/abs.txt",
			"C:\\abs.txt",
			"\\\\server\\share\\a.txt",
			"//server/share/a.txt",
			"\\\\?\\C:\\a.txt",
			"../escape",
			"a/../b",
			"a/./b",
			"trail.",
			"trail ",
			"bad:stream",
			"\uD800",
			"dir/\uDC00",
		]) {
			expect(() => safeRelative(bad)).toThrow("unsafe_relative_path");
		}
		expect(safeRelative("valid/한글-file.txt")).toBe("valid/한글-file.txt");

		const validRoot = resolve("/repos/fleet");
		expect(() => requireResolvedRoot(validRoot + "\0", "repo")).toThrow("unresolved_path_root:repo");
		expect(() => requireResolvedRoot(validRoot + "\uD800", "repo")).toThrow("unresolved_path_root:repo");

		for (const badBasename of ["", ".", "..", "a/b", "a\\b", "CON", "NUL.txt", "COM1", "bad:x", "a.", "a ", "a\0b", "\uD800"]) {
			expect(() => gitAdminWorktreePath(validRoot, badBasename)).toThrow("invalid_worktree_basename");
		}
	});

	test("isPathInsideRoot handles Windows case-insensitivity, extended-length prefix, and sibling prefixes", () => {
		expect(isPathInsideRoot("c:\\tasks\\ws\\rules.ignore", "C:\\Tasks\\WS", "win32")).toBe(true);
		expect(isPathInsideRoot("\\\\?\\C:\\Tasks\\WS\\rules.ignore", "C:\\Tasks\\WS", "win32")).toBe(true);
		expect(isPathInsideRoot("C:\\Tasks\\WS\\rules.ignore", "\\\\?\\c:\\tasks\\ws\\", "win32")).toBe(true);
		expect(isPathInsideRoot("C:/Tasks/WS/rules.ignore", "C:\\Tasks\\WS", "win32")).toBe(true);
		expect(isPathInsideRoot("C:\\Tasks\\WS", "c:\\tasks\\ws", "win32")).toBe(true);
		expect(isPathInsideRoot("C:\\file.txt", "C:\\", "win32")).toBe(true);
		expect(isPathInsideRoot("C:\\Tasks\\WS-sibling\\rules.ignore", "C:\\Tasks\\WS", "win32")).toBe(false);
		expect(isPathInsideRoot("D:\\Tasks\\WS\\rules.ignore", "C:\\Tasks\\WS", "win32")).toBe(false);

		expect(isPathInsideRoot("/tmp/ws/rules", "/tmp/ws", "linux")).toBe(true);
		expect(isPathInsideRoot("/tmp/WS/rules", "/tmp/ws", "linux")).toBe(false);
		expect(isPathInsideRoot("/tmp/ws-sibling/rules", "/tmp/ws", "linux")).toBe(false);
	});

	test("parseRuleText strips UTF-8 BOM and recognizes comment-only CRLF files as empty", () => {
		expect(parseRuleText("\uFEFF# comment only\r\n   \r\n# second\r\n")).toBe("");
		expect(parseRuleText("\uFEFF")).toBe("");
		expect(parseRuleText("\uFEFF*.secret\r\n")).toBe("*.secret\r\n");
		expect(parseRuleText("\uFEFF# comment\r\n한글.log\r\n")).toBe("# comment\r\n한글.log\r\n");
		expect(parseRuleText("# comment\n\n")).toBe("");
	});

	test("checkPreparation handles BOM comment-only info/exclude and refuses CP949/invalid UTF-8 info/exclude", async () => {
		const f = await repositoryFixture("fleet-rules-enc-");
		tempDirs.push(f.dir);
		const infoExclude = join(f.repo, ".git", "info", "exclude");
		await mkdir(join(f.repo, ".git", "info"), { recursive: true });

		// UTF-8 BOM + comment-only CRLF -> treated as no rules
		await writeFile(infoExclude, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# default\r\n")]));
		const checkedBom = await checkPreparation({
			taskId: "t1",
			attemptId: "a1",
			nodeId: "n1",
			inputDigest: sha256("in"),
			repo: f.repo,
			baseCommit: f.baseCommit,
			workspaceRoot: f.workspaceRoot,
		});
		expect(checkedBom.sourceFacts.rules.info_exclude).toBe("");

		// Raw CP949 bytes (0xB0 0xA1 = '가') -> fails closed rather than silently corrupting with U+FFFD
		await writeFile(infoExclude, Buffer.from([0xb0, 0xa1, 0x2e, 0x6c, 0x6f, 0x67, 0x0d, 0x0a]));
		await expect(
			checkPreparation({
				taskId: "t1",
				attemptId: "a2",
				nodeId: "n1",
				inputDigest: sha256("in"),
				repo: f.repo,
				baseCommit: f.baseCommit,
				workspaceRoot: f.workspaceRoot,
			}),
		).rejects.toThrow("ignore_rules_unresolved");
	});

	test("windowsCommandLineLength and requireCommandLine match libuv quoting and 32,767 UTF-16 limit", () => {
		expect(windowsCommandLineLength([])).toBe(0);
		expect(windowsCommandLineLength(["git"])).toBe(4);
		expect(windowsCommandLineLength(["git", ""])).toBe(7);
		expect(windowsCommandLineLength(["git", "a b"])).toBe(10);
		expect(windowsCommandLineLength(["git", "a b\\"])).toBe(12);
		expect(windowsCommandLineLength(["git", 'a\\"b'])).toBe(13);

		const exact = ["x", "a".repeat(WINDOWS_COMMAND_LINE_LIMIT - 3)];
		expect(windowsCommandLineLength(exact)).toBe(WINDOWS_COMMAND_LINE_LIMIT);
		expect(() => requireCommandLine(exact, "win32")).not.toThrow();

		const over = ["x", "a".repeat(WINDOWS_COMMAND_LINE_LIMIT - 2)];
		expect(windowsCommandLineLength(over)).toBe(WINDOWS_COMMAND_LINE_LIMIT + 1);
		expect(() => requireCommandLine(over, "win32")).toThrow("command_line_limit");
		expect(() => requireCommandLine(over, "linux")).not.toThrow();
	});

	test("run captures multi-byte UTF-8 across chunks, preserves BOM/CRLF, decodes CP949 safely, and enforces maxBytes", async () => {
		const dir = makeTempDir("fleet-run-enc-");
		// Emit UTF-8 BOM + split multi-byte Korean character across two writes + CRLF + CP949 stderr
		const script = [
			`const bom = Buffer.from([0xef, 0xbb, 0xbf]);`,
			`const ko = Buffer.from("가나다\\r\\n", "utf8");`,
			`process.stdout.write(Buffer.concat([bom, ko.subarray(0, 2)]));`,
			`setTimeout(() => {`,
			`  process.stdout.write(ko.subarray(2));`,
			`  process.stderr.write(Buffer.from([0xb0, 0xa1, 0x0d, 0x0a]));`,
			`}, 15);`,
		].join(" ");
		const res = await run([process.execPath, "-e", script], dir, 4096, undefined, 10_000, undefined, undefined, []);
		expect(res.exit).toBe(0);
		expect(res.stdout).toBe("\uFEFF가나다\r\n");
		// CP949 bytes decode lossily to U+FFFD without throwing
		expect(res.stderr).toContain("\uFFFD");
		expect(res.stderr.endsWith("\r\n")).toBe(true);

		// Output limit enforcement
		await expect(
			run(
				[process.execPath, "-e", `process.stdout.write(Buffer.alloc(2048, 0x41))`],
				dir,
				512,
				undefined,
				10_000,
				undefined,
				undefined,
				[],
			),
		).rejects.toThrow("command_output_limit");
	});
});

describe("windows-test-shards: manifest parsing, deterministic assignment, and CLI validation", () => {
	test("parseShardManifest handles CRLF, comments, extra whitespace, and blank lines", () => {
		const raw = "\r\n// Shard 1\r\n a.test.ts \r\n\r\n\r\n// Shard 2\r\ntest/b.test.ts\r\n";
		expect(parseShardManifest(raw)).toEqual([["test/a.test.ts"], ["test/b.test.ts"]]);
	});

	test("assignWindowsShards covers every test once, reports stale and newcomers deterministically, and rejects duplicates", () => {
		const manifest = "// Shard 1\na.test.ts\nstale.test.ts\n\n// Shard 2\nb.test.ts\n";
		const first = assignWindowsShards(["test/a.test.ts", "test/b.test.ts", "test/new.test.ts"], manifest, 2);
		const second = assignWindowsShards(["test/new.test.ts", "test/b.test.ts", "test/a.test.ts"], manifest, 2);
		expect(first).toEqual(second);
		expect(first.stale).toEqual(["test/stale.test.ts"]);
		expect(first.newcomers).toHaveLength(1);
		expect(first.newcomers[0]!.file).toBe("test/new.test.ts");
		expect([1, 2]).toContain(first.newcomers[0]!.shard);
		expect(first.shards.flat().sort()).toEqual(["test/a.test.ts", "test/b.test.ts", "test/new.test.ts"]);

		const dupManifest = "// Shard 1\na.test.ts\n\n// Shard 2\na.test.ts\n";
		expect(() => assignWindowsShards(["test/a.test.ts"], dupManifest, 2)).toThrow("Invalid Windows shard manifest");
		expect(() => assignWindowsShards(["test/a.test.ts"], manifest, 3)).toThrow("Invalid Windows shard manifest");
	});

	test("parseShardArgs validates shard numbers and flags strictly", () => {
		expect(parseShardArgs(["1"])).toEqual({ shardNumber: 1, listOnly: false });
		expect(parseShardArgs(["10", "--list"])).toEqual({ shardNumber: 10, listOnly: true });
		for (const bad of [[], ["0"], ["01"], ["-1"], ["11"], ["1.5"], ["abc"], ["1", "--bad"], ["1", "--list", "extra"]]) {
			expect(() => parseShardArgs(bad)).toThrow("Usage:");
		}
	});

	test("live repository shard assignment covers every discovered test file exactly once with no empty shards", () => {
		const discovered = discoverTestFiles();
		const assigned = assignWindowsShards(discovered);
		expect(assigned.shards).toHaveLength(WINDOWS_SHARD_COUNT);
		for (const shard of assigned.shards) expect(shard.length).toBeGreaterThan(0);
		const flat = assigned.shards.flat();
		expect(new Set(flat).size).toBe(flat.length);
		expect(flat.sort()).toEqual(discovered);
	});
});
