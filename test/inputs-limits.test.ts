import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson } from "../src/core";
import {
	authorizeInput,
	checkInputPathSet,
	INPUT_PATH_BUDGETS,
	validateInputPackage,
	type InputPackage,
} from "../src/inputs";
import { sha256 } from "../src/workspace";

// Synthetic in-memory Git objects (SHA-1 object format): no Git process, no filesystem.
const LIMIT = 16 * 1024 * 1024;
const FILES = 1024;
type GitObject = NonNullable<InputPackage["objects"]>[number];
type Change = InputPackage["changes"][number];
type TreeEntry = { mode: "100644" | "40000"; name: string; oid: string };

function code(run: () => unknown): string {
	try {
		run();
		return "ok";
	} catch (error) {
		return (error as Error).message;
	}
}
function object(type: GitObject["type"], bytes: Buffer): GitObject {
	return {
		oid: createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest("hex"),
		type,
		size: bytes.length,
		sha256: sha256(bytes),
		contentBase64: bytes.toString("base64"),
	};
}
function tree(entries: TreeEntry[], oidBytes = 20): GitObject {
	// Git orders tree entries by raw name bytes, with directories compared as `name/`.
	const sorted = [...entries].sort((a, b) =>
		Buffer.compare(Buffer.from(a.name + (a.mode === "40000" ? "/" : "")), Buffer.from(b.name + (b.mode === "40000" ? "/" : ""))),
	);
	return object(
		"tree",
		Buffer.concat(
			sorted.flatMap((e) => [
				Buffer.from(`${e.mode} ${e.name}\0`),
				Buffer.from(e.oid, "hex").subarray(0, oidBytes),
			]),
		),
	);
}
function commit(treeOid: string): GitObject {
	return object("commit", Buffer.from(`tree ${treeOid}\n\nsynthetic boundary fixture\n`));
}
function add(path: string, bytes: Buffer): Change {
	return {
		path,
		before: null,
		after: { sha256: sha256(bytes), mode: 100644, bytes: bytes.length, contentBase64: bytes.toString("base64") },
	};
}
function pack(
	changes: Change[],
	objects?: GitObject[],
	baseCommit = objects?.find((o) => o.type === "commit")?.oid ?? "a".repeat(40),
	repoId = "synthetic-repo",
): InputPackage {
	const payload = {
		schemaVersion: 1 as const,
		repoId,
		baseCommit,
		changes,
		...(objects === undefined ? {} : { objects }),
	};
	return { ...payload, digest: sha256(canonicalJson(payload)) };
}
/** Commit + root tree; `extra` objects are appended after the closure. */
function closureOf(root: TreeEntry[], subtrees: GitObject[] = [], extra: GitObject[] = []): GitObject[] {
	const top = tree(root);
	return [commit(top.oid), top, ...subtrees, ...extra];
}

describe("input package counts: exact-at passes, one over fails with a stable code", () => {
	test("changed files: 1024 pass, 1025 is input_file_limit", () => {
		const changes = Array.from({ length: FILES + 1 }, (_, i) => add(`f${i}`, Buffer.from(`c${i}`)));
		expect(code(() => validateInputPackage(pack(changes.slice(0, FILES))))).toBe("ok");
		expect(code(() => validateInputPackage(pack(changes)))).toBe("input_file_limit");
	});

	test("base files: 1024 committed blobs pass, 1025 is input_file_limit", () => {
		const blobs = Array.from({ length: FILES + 1 }, (_, i) => object("blob", Buffer.from(`b${i}`)));
		const entries = blobs.map((b, i): TreeEntry => ({ mode: "100644", name: `f${i}`, oid: b.oid }));
		const at = closureOf(entries.slice(0, FILES), blobs.slice(0, FILES));
		expect(code(() => validateInputPackage(pack([], at)))).toBe("ok");
		expect(code(() => validateInputPackage(pack([], closureOf(entries, blobs))))).toBe("input_file_limit");
	});

	test("objects 3074, tree entries 3072 and files 1024 all at once pass; one more object or tree entry fails", () => {
		// 1024 chains d<i>/e/f with distinct blobs: 1 commit + 1 root + 2048 trees + 1024 blobs = 3074 objects,
		// 3072 tree paths and 1024 files: every closure budget exactly at its bound.
		const subtrees: GitObject[] = [];
		const root: TreeEntry[] = [];
		const inner: GitObject[] = [];
		for (let i = 0; i < FILES; i++) {
			const blob = object("blob", Buffer.from(`chain ${i}`));
			const e = tree([{ mode: "100644", name: "f", oid: blob.oid }]);
			const d = tree([{ mode: "40000", name: "e", oid: e.oid }]);
			subtrees.push(d, e, blob);
			inner.push(e);
			root.push({ mode: "40000", name: `d${i}`, oid: d.oid });
		}
		const at = closureOf(root, subtrees);
		expect(at.length).toBe(FILES * 3 + 2);
		expect(code(() => validateInputPackage(pack([], at)))).toBe("ok");

		const extraObject = closureOf(root, subtrees, [object("blob", Buffer.from("unused"))]);
		expect(code(() => validateInputPackage(pack([], extraObject)))).toBe("input_object_limit");

		// Same 3074 objects; one more root entry reusing an existing subtree makes 3073 tree paths.
		const reused = closureOf([...root, { mode: "40000", name: "z", oid: inner[0]!.oid }], subtrees);
		expect(reused.length).toBe(FILES * 3 + 2);
		expect(code(() => validateInputPackage(pack([], reused)))).toBe("input_tree_entry_limit");
	});

	test("one tree with 3072 entries passes, 3073 is input_tree_entry_limit", () => {
		const empty = tree([]);
		const entries = Array.from({ length: FILES * 3 + 1 }, (_, i): TreeEntry => ({ mode: "40000", name: `d${i}`, oid: empty.oid }));
		expect(code(() => validateInputPackage(pack([], closureOf(entries.slice(0, FILES * 3), [empty]))))).toBe("ok");
		expect(code(() => validateInputPackage(pack([], closureOf(entries, [empty]))))).toBe("input_tree_entry_limit");
	});

	test("tree depth: 255 nested directories pass, 256 is tree_cycle_or_depth_limit", () => {
		const chain = (dirs: number) => {
			const blob = object("blob", Buffer.from("deep"));
			const objects: GitObject[] = [blob];
			let child: TreeEntry = { mode: "100644", name: "f", oid: blob.oid };
			for (let i = 0; i < dirs; i++) {
				const t = tree([child]);
				objects.push(t);
				child = { mode: "40000", name: "a", oid: t.oid };
			}
			return closureOf([child], objects);
		};
		expect(INPUT_PATH_BUDGETS.components).toBe(256);
		expect(code(() => validateInputPackage(pack([], chain(255))))).toBe("ok");
		expect(code(() => validateInputPackage(pack([], chain(256))))).toBe("tree_cycle_or_depth_limit");
	});
});

describe("input package sizes: exact-at passes, one over fails with a stable code", () => {
	test("decoded bytes: one 16 MiB file passes; 16 MiB + 1 alone or split across files is input_byte_limit", () => {
		const big = Buffer.alloc(LIMIT, 0x61);
		expect(code(() => validateInputPackage(pack([add("big", big)])))).toBe("ok");
		const over = Buffer.alloc(LIMIT + 1, 0x61);
		expect(code(() => validateInputPackage(pack([add("big", over)])))).toBe("input_byte_limit");
		const half = big.subarray(0, LIMIT / 2);
		const halfPlus = over.subarray(0, LIMIT / 2 + 1);
		expect(code(() => validateInputPackage(pack([add("a", half), add("b", half)])))).toBe("ok");
		expect(code(() => validateInputPackage(pack([add("a", half), add("b", halfPlus)])))).toBe("input_byte_limit");
	});

	test("change bytes and base object bytes share one 16 MiB budget", () => {
		const blob = object("blob", Buffer.from("base"));
		const objects = closureOf([{ mode: "100644", name: "base.txt", oid: blob.oid }], [blob]);
		const objectBytes = objects.reduce((sum, o) => sum + o.size, 0);
		const room = Buffer.alloc(LIMIT - objectBytes + 1, 0x62);
		expect(code(() => validateInputPackage(pack([add("new", room.subarray(0, room.length - 1))], objects)))).toBe("ok");
		expect(code(() => validateInputPackage(pack([add("new", room)], objects)))).toBe("input_byte_limit");
	});

	test("encoded content: base64 at the 16 MiB cap length is checked for digest, one char over is input_byte_limit", () => {
		const cap = Math.ceil(LIMIT / 3) * 4;
		const change = add("x", Buffer.from("x"));
		change.after!.contentBase64 = "A".repeat(cap);
		expect(code(() => validateInputPackage(pack([change])))).toBe("content_digest_mismatch");
		change.after!.contentBase64 = "A".repeat(cap + 1);
		expect(code(() => validateInputPackage(pack([change])))).toBe("input_byte_limit");
	});

	test("declared sizes and encodings: negative, fractional, mismatched and non-canonical fail with stable codes", () => {
		const variant = (edit: (after: NonNullable<Change["after"]>) => void) => {
			const change = add("x", Buffer.from("a"));
			edit(change.after!);
			return code(() => validateInputPackage(pack([change])));
		};
		expect(variant(() => {})).toBe("ok");
		expect(variant((a) => (a.bytes = -1))).toBe("input_byte_limit");
		expect(variant((a) => (a.bytes = LIMIT + 1))).toBe("input_byte_limit");
		expect(variant((a) => (a.bytes = 0.5))).toBe("invalid_content");
		expect(variant((a) => (a.bytes = 2))).toBe("content_digest_mismatch");
		expect(variant((a) => (a.contentBase64 = "YQ"))).toBe("content_digest_mismatch");
		expect(variant((a) => (a.contentBase64 = 1 as never))).toBe("invalid_content");
	});

	test("UTF-8 path bytes: multibyte paths at 4096 bytes pass, one more character is input_path_limit", () => {
		expect(INPUT_PATH_BUDGETS.bytes).toBe(4096);
		for (const [ch, width] of [["\u00e9", 2], ["\u{1f600}", 4]] as const) {
			const at = ch.repeat(4096 / width);
			expect(Buffer.byteLength(at, "utf8")).toBe(4096);
			expect(code(() => checkInputPathSet([at]))).toBe("ok");
			expect(code(() => checkInputPathSet([at + ch]))).toBe("input_path_limit");
			expect(code(() => validateInputPackage(pack([add(at + ch, Buffer.from("p"))])))).toBe("input_path_limit");
		}
	});

	test("repoId 512 characters pass, 513 is invalid_input_package; authorization reference 4096 passes, 4097 is invalid_authorization", () => {
		const change = add("x", Buffer.from("r"));
		expect(code(() => validateInputPackage(pack([change], undefined, undefined, "r".repeat(512))))).toBe("ok");
		expect(code(() => validateInputPackage(pack([change], undefined, undefined, "r".repeat(513))))).toBe("invalid_input_package");
		expect(code(() => validateInputPackage(pack([change], undefined, undefined, " \t")))).toBe("invalid_input_package");
		const pkg = pack([change]);
		expect(code(() => authorizeInput(pkg, pkg.digest, "o".repeat(4096)))).toBe("ok");
		expect(code(() => authorizeInput(pkg, pkg.digest, "o".repeat(4097)))).toBe("invalid_authorization");
		expect(code(() => authorizeInput(pkg, pkg.digest, " \n"))).toBe("explicit_authorization_required");
	});
});

describe("malformed identifiers and entries fail with stable codes", () => {
	test("baseCommit and digest must be exact lowercase hex of a supported width", () => {
		const change = add("x", Buffer.from("h"));
		for (const base of ["a".repeat(40), "a".repeat(64)])
			expect(code(() => validateInputPackage(pack([change], undefined, base)))).toBe("ok");
		for (const base of ["a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "A".repeat(40), "g".repeat(40), ""])
			expect(code(() => validateInputPackage(pack([change], undefined, base)))).toBe("invalid_input_package");
		const upper = pack([change]);
		upper.digest = upper.digest.toUpperCase();
		expect(code(() => validateInputPackage(upper))).toBe("invalid_input_package");
		const wrong = pack([change]);
		wrong.digest = (wrong.digest[0] === "0" ? "1" : "0") + wrong.digest.slice(1);
		expect(code(() => validateInputPackage(wrong))).toBe("input_digest_mismatch");
	});

	test("file metadata: malformed sha256 or non-Git modes are invalid_file_metadata", () => {
		const variant = (edit: (after: NonNullable<Change["after"]>) => void) => {
			const change = add("x", Buffer.from("m"));
			edit(change.after!);
			return code(() => validateInputPackage(pack([change])));
		};
		expect(variant((a) => (a.mode = 100755))).toBe("ok");
		expect(variant((a) => (a.sha256 = a.sha256.slice(1)))).toBe("invalid_file_metadata");
		expect(variant((a) => (a.sha256 = a.sha256.toUpperCase()))).toBe("invalid_file_metadata");
		expect(variant((a) => (a.mode = 0o644 as never))).toBe("invalid_file_metadata");
		expect(variant((a) => (a.mode = "100644" as never))).toBe("invalid_file_metadata");
		expect(variant((a) => (a.mode = 100664 as never))).toBe("invalid_file_metadata");
	});

	test("object ids: wrong width, case, type or digest fail before closure with stable codes", () => {
		const blob = object("blob", Buffer.from("object id"));
		const variant = (edit: (o: GitObject) => void) => {
			const list = structuredClone(closureOf([{ mode: "100644", name: "f", oid: blob.oid }], [blob]));
			edit(list.find((o) => o.type === "blob")!);
			return code(() => validateInputPackage(pack([], list)));
		};
		expect(variant(() => {})).toBe("ok");
		expect(variant((o) => (o.oid = o.oid.toUpperCase()))).toBe("invalid_object");
		expect(variant((o) => (o.oid = o.oid.slice(1)))).toBe("invalid_object");
		expect(variant((o) => (o.oid = o.oid + "0"))).toBe("invalid_object");
		expect(variant((o) => (o.oid = o.oid.padEnd(64, "0")))).toBe("invalid_object");
		expect(variant((o) => (o.oid = 7 as never))).toBe("invalid_object");
		expect(variant((o) => (o.type = "tag" as never))).toBe("invalid_object");
		expect(variant((o) => (o.oid = (o.oid[0] === "0" ? "1" : "0") + o.oid.slice(1)))).toBe("git_object_digest_mismatch");
	});

	test("object graph: baseCommit naming a tree, a dangling entry, an uppercase commit tree line and a truncated tree id fail with stable codes", () => {
		const blob = object("blob", Buffer.from("graph"));
		const entries: TreeEntry[] = [{ mode: "100644", name: "f", oid: blob.oid }];
		const objects = closureOf(entries, [blob]);
		expect(code(() => validateInputPackage(pack([], objects, objects[1]!.oid)))).toBe("missing_or_wrong_object");
		expect(code(() => validateInputPackage(pack([], closureOf(entries))))).toBe("missing_or_wrong_object");
		const top = tree(entries);
		const upper = object("commit", Buffer.from(`tree ${top.oid.toUpperCase()}\n\nsynthetic\n`));
		expect(code(() => validateInputPackage(pack([], [upper, top, blob])))).toBe("invalid_commit");
		const truncated = tree(entries, 19);
		expect(code(() => validateInputPackage(pack([], [commit(truncated.oid), truncated, blob])))).toBe("invalid_tree");
	});

	test("non-object change and object entries are rejected with error codes, never engine TypeErrors", () => {
		const base = { schemaVersion: 1, repoId: "synthetic-repo", baseCommit: "a".repeat(40) };
		const outcome = (fields: object) => {
			const payload = { ...base, ...fields };
			try {
				validateInputPackage({ ...payload, digest: sha256(canonicalJson(payload)) } as InputPackage);
				return "ok";
			} catch (error) {
				return `${(error as Error).constructor.name}:${(error as Error).message}`;
			}
		};
		for (const entry of [null, 5, "x", []])
			expect(outcome({ changes: [entry] })).toBe("Error:invalid_path");
		expect(outcome({ changes: [], objects: [null] })).toBe("Error:invalid_input_shape");
	});
});
