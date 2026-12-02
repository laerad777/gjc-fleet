import { expect, test } from "bun:test";
import { Database, SQLiteError } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskInput } from "../src/contracts";
import { FleetError } from "../src/core";
import { FleetStore } from "../src/store";

// Edge cases of the task index: the tasks table keyed by UNIQUE(caller, request_key).
const storeModule = new URL("../src/store.ts", import.meta.url).href;

function input(key: string, caller = "index-edge-caller", prompt = "synthetic index edge prompt"): TaskInput {
	return { schemaVersion: 1, key, caller, repoId: "index-edge-repo", baseCommit: "a".repeat(40), prompt, required: {} };
}

function withDir(body: (dir: string) => void | Promise<void>): () => Promise<void> {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), "fleet-index-edge-"));
		try {
			await body(dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function refusal(action: () => unknown): FleetError {
	try {
		action();
	} catch (error) {
		expect(error).toBeInstanceOf(FleetError);
		return error as FleetError;
	}
	throw new Error("expected a refusal");
}

/** Raw index rows, read with a separate read-only connection. */
function indexRows(path: string): { caller: string; request_key: string }[] {
	const db = new Database(path, { readonly: true });
	try {
		return db.query<{ caller: string; request_key: string }, []>("SELECT caller, request_key FROM tasks ORDER BY rowid").all();
	} finally {
		db.close();
	}
}

test("an empty index answers every query with nothing, including after a read-only reopen", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	writeFileSync(path, "");
	const store = new FleetStore(path);
	try {
		expect(store.tasks()).toEqual([]);
		expect(store.taskStates()).toEqual([]);
		expect(store.task("00000000-0000-4000-8000-000000000000")).toBeUndefined();
	} finally {
		store.close();
	}
	const reader = new FleetStore(path, 2, { readOnly: true });
	try {
		expect(reader.tasks()).toEqual([]);
	} finally {
		reader.close();
	}
}));

test("a single entry round-trips exactly through a close and a read-only reopen", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	let created;
	try {
		created = store.submit(input("only"));
		expect(store.tasks()).toEqual([created]);
		expect(store.task(created.id)).toEqual(created);
	} finally {
		store.close();
	}
	const reader = new FleetStore(path, 2, { readOnly: true });
	try {
		expect(reader.tasks()).toEqual([created]);
		expect(reader.task(created.id)?.input).toEqual(input("only"));
	} finally {
		reader.close();
	}
}));

test("duplicate keys: identical input reuses the task, a different input is refused, another caller is a separate entry", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	try {
		const first = store.submit(input("dup"));
		expect(store.submit(input("dup")).id).toBe(first.id);
		expect(refusal(() => store.submit(input("dup", undefined, "a different prompt"))).code).toBe("KEY_CONFLICT");
		const other = store.submit(input("dup", "another-caller"));
		expect(other.id).not.toBe(first.id);
		expect(store.task(first.id)).toEqual(first);
		expect(indexRows(path)).toEqual([
			{ caller: "index-edge-caller", request_key: "dup" },
			{ caller: "another-caller", request_key: "dup" },
		]);
	} finally {
		store.close();
	}
}));

test("unicode keys are exact identities: NFC, NFD and astral spellings stay distinct and round-trip byte for byte", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	try {
		const keys = ["caf\u00e9", "cafe\u0301", "key-\u{1F600}", "\uD55C\uAE00"];
		const ids = keys.map((key) => store.submit(input(key)).id);
		expect(new Set(ids).size).toBe(keys.length);
		keys.forEach((key, index) => expect(store.submit(input(key)).id).toBe(ids[index]!));
		expect(indexRows(path).map((row) => row.request_key)).toEqual(keys);
		expect(store.tasks().map((task) => task.input.key)).toEqual(keys);
	} finally {
		store.close();
	}
}));

test("a key or caller with a lone surrogate is refused before it can alias another entry in the index", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	try {
		// SQLite stores TEXT as UTF-8, which cannot hold a lone surrogate: both would be written as U+FFFD
		// and so share one index entry with each other and with the literal U+FFFD key.
		const replacement = store.submit(input("x\uFFFD"));
		for (const bad of [input("x\uD800"), input("x\uDBFF"), input("x\uDC00"), input("k", "caller-\uD800")])
			expect(refusal(() => store.submit(bad)).code).toBe("INVALID_INPUT");
		expect(store.submit(input("x\uFFFD")).id).toBe(replacement.id);
		expect(store.tasks()).toEqual([replacement]);
		expect(indexRows(path)).toEqual([{ caller: "index-edge-caller", request_key: "x\uFFFD" }]);
	} finally {
		store.close();
	}
}));

test("very large entries: identity and prompt limits are exact byte bounds and the largest entry round-trips", withDir((dir) => {
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	const largestKey = "\u00e9".repeat(128); // 256 UTF-8 bytes
	const largestPrompt = "\uD55C".repeat(87381) + "p"; // 3 * 87381 + 1 = 262144 bytes
	expect(Buffer.byteLength(largestKey)).toBe(256);
	expect(Buffer.byteLength(largestPrompt)).toBe(256 * 1024);
	let largest;
	try {
		largest = store.submit(input(largestKey, undefined, largestPrompt));
		expect(refusal(() => store.submit(input(largestKey + "x"))).code).toBe("INVALID_INPUT");
		expect(refusal(() => store.submit(input("over", undefined, largestPrompt + "p"))).code).toBe("INVALID_INPUT");
		expect(store.tasks()).toEqual([largest]);
	} finally {
		store.close();
	}
	const reader = new FleetStore(path, 2, { readOnly: true });
	try {
		expect(reader.task(largest.id)?.input.prompt).toBe(largestPrompt);
		expect(reader.task(largest.id)?.input.key).toBe(largestKey);
	} finally {
		reader.close();
	}
}));

test("concurrent writer processes on one index converge on one entry per caller/key", withDir(async (dir) => {
	const path = join(dir, "fleet.sqlite");
	new FleetStore(path).close();
	const writers = 3;
	const perWriter = 20;
	// Each writer is a separate Bun process running this --eval source; it can only load the store by URL.
	const program = (writer: number) => `
		const { FleetStore } = await import(${JSON.stringify(storeModule)});
		const store = new FleetStore(${JSON.stringify(path)});
		const input = (key) => ({ schemaVersion: 1, key, caller: "index-edge-caller", repoId: "index-edge-repo", baseCommit: "${"a".repeat(40)}", prompt: "synthetic index edge prompt", required: {} });
		const shared = [];
		const own = [];
		for (let i = 0; i < ${perWriter}; i++) {
			shared.push(store.submit(input("shared-" + (i % 4))).id);
			own.push(store.submit(input("writer-${writer}-" + i)).id);
		}
		store.close();
		process.stdout.write(JSON.stringify({ shared, own }));
	`;
	const children = Array.from({ length: writers }, (_, writer) =>
		Bun.spawn([process.execPath, "--eval", program(writer)], { stdout: "pipe", stderr: "pipe" }),
	);
	const outputs = await Promise.all(children.map(async (child) => {
		const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		return JSON.parse(stdout) as { shared: string[]; own: string[] };
	}));
	const store = new FleetStore(path, 2, { readOnly: true });
	try {
		const tasks = store.tasks();
		expect(tasks).toHaveLength(4 + writers * perWriter);
		const byKey = new Map(tasks.map((task) => [task.input.key, task.id]));
		expect(byKey.size).toBe(tasks.length);
		for (const output of outputs) {
			output.shared.forEach((id, i) => expect(id).toBe(byKey.get(`shared-${i % 4}`)!));
			expect(new Set(output.own).size).toBe(perWriter);
		}
	} finally {
		store.close();
	}
}), 60000);

test("a corrupt or truncated index file is an explicit SQLite error and is never rewritten", withDir((dir) => {
	const good = join(dir, "good.sqlite");
	const store = new FleetStore(good);
	try {
		for (let i = 0; i < 40; i++) store.submit(input(`entry-${i}`, undefined, "x".repeat(4096)));
	} finally {
		store.close();
	}
	const size = statSync(good).size;
	expect(size).toBeGreaterThan(64 * 1024);
	const cases: [string, (path: string) => void, string][] = [
		["garbage", (path) => writeFileSync(path, "synthetic bytes that are not a database\n".repeat(200)), "SQLITE_NOTADB"],
		["header only", (path) => { copyFileSync(good, path); truncateSync(path, 100); }, "SQLITE_CORRUPT"],
		["first page", (path) => { copyFileSync(good, path); truncateSync(path, 4096); }, "SQLITE_CORRUPT"],
		["half", (path) => { copyFileSync(good, path); truncateSync(path, Math.floor(size / 8192) * 4096); }, "SQLITE_CORRUPT"],
		["last page missing", (path) => { copyFileSync(good, path); truncateSync(path, size - 4096); }, "SQLITE_CORRUPT"],
	];
	for (const [name, damage, code] of cases) {
		const path = join(dir, `${name.replaceAll(" ", "-")}.sqlite`);
		damage(path);
		const bytes = readFileSync(path);
		for (const options of [{}, { readOnly: true }]) {
			let failure: unknown;
			try {
				new FleetStore(path, 2, options).close();
			} catch (error) {
				failure = error;
			}
			expect({ name, options, error: failure instanceof SQLiteError ? failure.code : String(failure) }).toEqual({ name, options, error: code });
			expect(readFileSync(path).equals(bytes)).toBe(true);
		}
	}
	// A WAL-format header lets SQLite create its -wal/-shm sidecars while opening, but no frame is ever written.
	for (const file of readdirSync(dir).filter((file) => file.endsWith("-wal"))) expect({ file, bytes: statSync(join(dir, file)).size }).toEqual({ file, bytes: 0 });
}));
