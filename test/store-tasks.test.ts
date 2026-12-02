import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore } from "../src/store";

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

test("a JSON-null resultExternal is no external result: the listing classifies it like the subject linkage", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-listing-null-external-"));
	const path = join(dir, "fleet.db");
	const store = new FleetStore(path);
	try {
		const add = (key: string) => store.submit({
			schemaVersion: 1, key, caller: "fixture", repoId: "repo",
			baseCommit: "a".repeat(40), prompt: "test", required: {},
		}).id;
		const nullExternal = add("null-external");
		const nullExternalInline = add("null-external-inline");
		const external = add("external");
		const db = new Database(path);
		try {
			db.query("UPDATE tasks SET data=json_set(data, '$.resultExternal', json('null')) WHERE id=?").run(nullExternal);
			db.query("UPDATE tasks SET data=json_set(data, '$.resultManifest', json('{\"files\":[]}'), '$.resultExternal', json('null')) WHERE id=?").run(nullExternalInline);
			db.query("UPDATE tasks SET data=json_set(data, '$.resultExternal', json('{\"skeleton\":{\"files\":[]},\"digest\":\"d\"}')) WHERE id=?").run(external);
		} finally {
			db.close();
		}
		const byId = new Map(store.taskListing().map((row) => [row.state.id, row.result]));
		expect(byId.get(nullExternal)).toBeUndefined();
		expect(byId.get(nullExternalInline)).toMatchObject({ stored: "inline", files: 0 });
		expect(typeof (byId.get(nullExternalInline) as { digest?: unknown })?.digest).toBe("string");
		expect(byId.get(external)).toMatchObject({ stored: "external", digest: "d", files: 0 });
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
