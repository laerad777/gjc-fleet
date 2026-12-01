import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore } from "../src/store";
import { digest } from "../src/core";

test("a result listing distinguishes absent manifests from stored falsy legacy values", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-listing-test-"));
	const path = join(dir, "fleet.db");
	const store = new FleetStore(path);
	try {
		const add = (key: string) => store.submit({
			schemaVersion: 1, key, caller: "fixture", repoId: "repo",
			baseCommit: "a".repeat(40), prompt: "test", required: {},
		}).id;
		const missing = add("absent");
		const legacy = [null, false, 0, ""].map((value, i) => ({ value, id: add("legacy-" + i) }));
		const db = new Database(path);
		try {
			const update = db.query("UPDATE tasks SET data=json_set(data, '$.resultManifest', json(?)) WHERE id=?");
			for (const { id, value } of legacy) update.run(JSON.stringify(value), id);
		} finally {
			db.close();
		}
		const listing = store.taskListing();
		expect(listing.map(({ state }) => state.id)).toEqual([missing, ...legacy.map(({ id }) => id)]);
		expect(listing.map(({ result }) => result)).toEqual([
			undefined, ...legacy.map(({ value }) => ({ stored: "inline" as const, value })),
		]);
		expect(listing.every(({ state }) => !Object.hasOwn(state, "resultManifest"))).toBe(true);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("listing preserves order and digest provenance across batches of pre-audit results", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-listing-test-"));
	const path = join(dir, "fleet.db");
	const store = new FleetStore(path);
	try {
		const db = new Database(path);
		const expected: { id: string; hash: string }[] = [];
		const input = { schemaVersion: 1 as const, key: "listing", caller: "fixture", repoId: "repo", baseCommit: "a".repeat(40), prompt: "test", required: {} };
		const common = { input, inputDigest: digest(input), held: false };
		try {
			const add = db.query("INSERT INTO tasks VALUES (?, 'fixture', ?, 'input', ?)");
			const event = db.query("INSERT INTO audit(task_id,kind,at,data) VALUES (?,'result_saved','fixture',?)");
			db.transaction(() => {
				for (let i = 0; i < 170; i++) {
					const id = `task-${170 - i}`;
					const manifest = { status: "ok", files: [id], tests: [] };
					add.run(id, id, JSON.stringify({ ...common, id, phase: "completed_unverified", resultManifest: manifest }));
					const hash = i % 10 === 0 ? `recorded-${i}` : digest(manifest);
					if (i % 10 === 0) event.run(id, JSON.stringify({ digest: hash }));
					expected.push({ id, hash });
				}
			})();
		} finally { db.close(); }
		expect(store.taskListing()).toEqual(expected.map(({ id, hash }) => ({
			state: { ...common, id, phase: "completed_unverified" },
			result: { stored: "inline", digest: hash, status: "ok", files: 1, tests: 0 },
		})));
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
