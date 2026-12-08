import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { observationDigest } from "../src/core";
import { FleetStore } from "../src/store";

function withStore(body: (store: FleetStore) => void) {
	const dir = mkdtempSync(join(tmpdir(), "store-custody-binding-"));
	try {
		const store = new FleetStore(join(dir, "fleet.sqlite"));
		try {
			body(store);
		} finally {
			store.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function taskFixture(store: FleetStore, auto = false, key = "custody") {
	const root = tmpdir();
	store.putNode({
		id: "fixture", os: process.platform, arch: process.arch, roots: { repo: root }, workspaceRoot: root,
		enabled: true, draining: false, reachable: true, sdkReady: true, modelReady: true,
		models: ["model"], operations: ["write"], transport: { command: process.execPath, args: [] },
	});
	const selected = ["answer.txt"];
	const task = store.reserve(store.submit({
		schemaVersion: 1, key, caller: "fixture", repoId: "repo", baseCommit: "a".repeat(40),
		prompt: "Synthetic custody fixture", required: {}, ...(auto ? { autoCustody: { paths: selected } } : {}),
	}).id);
	const sessionId = `session-fixture-${key}`;
	const turnId = `turn-fixture-${key}`;
	store.recordSession(task.id, sessionId);
	store.recordTurn(task.id, turnId);
	const settle = () => {
		const body = {
			sessionId, turnId, status: "completed_unverified" as const, terminal: true, evidence: { native: "fixture" },
		};
		store.observe(task.id, { ...body, eventId: `settled-fixture-${key}`, digest: observationDigest(body) });
	};
	return { id: task.id, attemptId: task.attemptId!, selected, settle };
}

test("direct custody binds only a settled attempt and is immutable before any result is saved", () => withStore((store) => {
	const { id, attemptId, selected, settle } = taskFixture(store);
	const request = { attemptId, paths: selected };
	expect(() => store.bindResultCustody(id, selected)).toThrow(expect.objectContaining({ code: "RESULT_NOT_READY" }));
	expect(store.task(id)?.resultCustodyRequest).toBeUndefined();
	settle();
	store.bindResultCustody(id, selected);
	store.bindResultCustody(id, [...selected]);
	expect(() => store.bindResultCustody(id, null)).toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(() => store.bindResultCustody(id, ["other.txt"])).toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(() => store.saveResult(id, { custody: { paths: ["other.txt"] } }))
		.toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(store.task(id)?.resultManifest).toBeUndefined();
	const manifest = { custody: { paths: selected }, fixture: "answer" };
	expect(store.saveResult(id, manifest).resultManifest).toEqual(manifest);
	expect(store.task(id)?.resultCustodyRequest).toEqual(request);
	const bindingEvents = store.events(id).filter((event) => event.kind === "result_custody_bound");
	expect(bindingEvents).toHaveLength(1);
	expect(bindingEvents[0]?.data).toMatchObject(request);
}));

test("direct custody cannot replace a cached full result or its selection", () => withStore((store) => {
	const { id, selected, settle } = taskFixture(store);
	const manifest = { fixture: "full result" };
	settle();
	store.saveResult(id, manifest);
	expect(() => store.bindResultCustody(id, selected)).toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(store.task(id)?.resultCustodyRequest).toBeUndefined();
	store.bindResultCustody(id, null);
	expect(store.task(id)?.resultCustodyRequest?.paths).toBeNull();
	expect(store.task(id)?.resultManifest).toEqual(manifest);
}));

test("direct custody cannot displace the automatic submission selector", () => withStore((store) => {
	const { id, attemptId, selected, settle } = taskFixture(store, true);
	settle();
	expect(() => store.bindResultCustody(id, null)).toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(() => store.bindResultCustody(id, ["other.txt"])).toThrow(expect.objectContaining({ code: "RESULT_CONFLICT" }));
	expect(store.task(id)?.resultCustodyRequest).toBeUndefined();
	store.bindResultCustody(id, selected);
	expect(store.task(id)?.resultCustodyRequest).toEqual({ attemptId, paths: selected });
	expect(store.task(id)?.input.autoCustody).toEqual({ paths: selected });
	expect(store.task(id)?.resultManifest).toBeUndefined();
	expect(store.getOperation(id, "auto-custody")).toBeUndefined();
}));

test("direct custody requires sorted canonical exact paths, like the submission selector", () => withStore((store) => {
	const { id, attemptId, selected, settle } = taskFixture(store);
	settle();
	const invalid: unknown[] = [
		["b.txt", "a.txt"],
		["answer.txt", "answer.txt"],
		[],
		["../answer.txt"],
		["answer.txt", 1],
		["a".repeat(0)],
	];
	for (const paths of invalid)
		expect(() => store.bindResultCustody(id, paths as string[])).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
	expect(store.task(id)?.resultCustodyRequest).toBeUndefined();
	store.bindResultCustody(id, selected);
	expect(store.task(id)?.resultCustodyRequest).toEqual({ attemptId, paths: selected });
}));

test("custody admission refuses a database the format step would reject before the claim commits", () => {
	// The store was already claimed for externalisation (the first result save will run the v2 to v3 step)
	// and the v2 fleet_meta gained a column the step's pinned projection does not accept: custody admission
	// runs the same format check the save would and refuses BEFORE the claim commits.
	const dir = mkdtempSync(join(tmpdir(), "store-custody-preflight-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		let fx!: ReturnType<typeof taskFixture>;
		try {
			fx = taskFixture(store);
			fx.settle();
			store.enableResultStore({ actor: "test", reason: "preflight check" });
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(() => store.bindResultCustody(fx.id, fx.selected)).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
			expect(store.task(fx.id)?.resultCustodyRequest).toBeUndefined();
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a switch refused on an unsteppable database keeps an in-flight custody claim savable", () => {
	// The claim commits inline while the switch is off (an off switch admits inline results, so no format
	// probe runs). If `results enable` could then commit on a database the v2 to v3 step rejects, the
	// in-flight save would throw SCHEMA_VERSION after the claim and roll the receipt back, stranding the
	// claim even after a later disable. enableResultStore refuses up front instead: the switch stays off,
	// the claim saves inline on the first try, and the retry replays the same inline manifest.
	const dir = mkdtempSync(join(tmpdir(), "store-custody-enable-race-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		let fx!: ReturnType<typeof taskFixture>;
		try {
			fx = taskFixture(store);
			fx.settle();
			store.bindResultCustody(fx.id, fx.selected);
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(() => store.enableResultStore({ actor: "test", reason: "enable during the claim" })).toThrow(
				expect.objectContaining({ code: "SCHEMA_VERSION" }),
			);
			expect(store.resultStoreStatus().externalisation).toBe("off");
			const manifest = { custody: { paths: fx.selected }, fixture: "answer" };
			expect(store.saveResult(fx.id, manifest).resultManifest).toEqual(manifest);
			store.bindResultCustody(fx.id, [...fx.selected]); // the retry rebinds the same selection
			expect(store.task(fx.id)?.resultManifest).toEqual(manifest);
		} finally { store.close(); }
		// The refused enable committed nothing: no switch table, the ladder stays at v2, the column intact.
		const probe = new Database(path, { readonly: true });
		try {
			expect(probe.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
			expect(probe.query("SELECT name FROM sqlite_master WHERE name='result_externalisation'").get()).toBeNull();
			expect(probe.query("SELECT note FROM fleet_meta WHERE id=1").get()).toEqual({ note: null });
		} finally { probe.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("selector custody replay of an already saved inline result skips the format step", () => {
	// The result was saved inline before externalisation was enabled, so collecting it with a selector
	// replays the retained manifest and takes no v2 to v3 step: the pre-check must not fire on the replay,
	// and encodeTask returns the unchanged inline row before its own check.
	const dir = mkdtempSync(join(tmpdir(), "store-custody-replay-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		let fx!: ReturnType<typeof taskFixture>;
		try {
			fx = taskFixture(store);
			fx.settle();
			store.bindResultCustody(fx.id, fx.selected);
			store.saveResult(fx.id, { custody: { paths: fx.selected } });
			store.enableResultStore({ actor: "test", reason: "after the inline save" });
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			store.bindResultCustody(fx.id, [...fx.selected]); // the replay binds the same selection
			expect(store.task(fx.id)?.resultCustodyRequest?.paths).toEqual(fx.selected);
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fresh-result admission refuses a database the format step would reject, before worker effects", () => {
	// The unselected path never binds custody, so without the admission probe the first format check would
	// be encodeTask's, after the worker ran and its receipt was recorded. The admission probe runs the same
	// demands up front; a compatible database, a fenced store and an off switch stay silent.
	const dir = mkdtempSync(join(tmpdir(), "store-admission-preflight-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		try {
			store.enableResultStore({ actor: "test", reason: "admission preflight" });
			expect(() => store.assertFreshResultAdmission()).not.toThrow(); // a compatible v2 database stays open
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(() => store.assertFreshResultAdmission()).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
		} finally { store.close(); }
		// Switch off: inline results only, there is nothing to probe.
		const offStore = new FleetStore(join(dir, "off.sqlite"));
		try { expect(() => offStore.assertFreshResultAdmission()).not.toThrow(); } finally { offStore.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fresh-result admission refuses an occupied fleet_meta_v2 name or an incoming foreign key", () => {
	// The v2 -> v3 step rebuilds fleet_meta through the staging name fleet_meta_v2: the rename fails only
	// after encodeTask published blobs, and SQLite retargets incoming foreign keys at the rename so the
	// drop cascades the dependent rows away. The shared preflight refuses both up front; the step repeats
	// the checks under the write lock. A trigger of the staging name and an unrelated extension table stay
	// valid (trigger names are their own namespace).
	const dir = mkdtempSync(join(tmpdir(), "store-admission-staging-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		try { store.enableResultStore({ actor: "test", reason: "staging preflight" }); } finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("CREATE TABLE fleet_meta_v2 (id INTEGER)"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(() => store.assertFreshResultAdmission()).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
			expect(store.resultFormatRefusal()).toBe("SCHEMA_VERSION");
		} finally { store.close(); }
		const raw2 = new Database(path);
		try { raw2.run("DROP TABLE fleet_meta_v2"); raw2.run("CREATE TRIGGER fleet_meta_v2 AFTER INSERT ON tasks BEGIN SELECT 1; END"); } finally { raw2.close(); }
		store = new FleetStore(path);
		try { expect(() => store.assertFreshResultAdmission()).not.toThrow(); } finally { store.close(); } // a trigger of that name does not block the rename

		const fkPath = join(dir, "fk.sqlite");
		let fkStore = new FleetStore(fkPath);
		try { fkStore.enableResultStore({ actor: "test", reason: "foreign key preflight" }); } finally { fkStore.close(); }
		const raw3 = new Database(fkPath);
		try { raw3.run("CREATE TABLE ext (mid INTEGER REFERENCES fleet_meta(id) ON DELETE CASCADE)"); } finally { raw3.close(); }
		fkStore = new FleetStore(fkPath);
		try {
			expect(() => fkStore.assertFreshResultAdmission()).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
			expect(fkStore.resultFormatRefusal()).toBe("SCHEMA_VERSION");
		} finally { fkStore.close(); }
		const raw4 = new Database(fkPath);
		try { raw4.run("DROP TABLE ext"); raw4.run("CREATE TABLE ext (note TEXT)"); } finally { raw4.close(); } // an unrelated extension table stays valid
		fkStore = new FleetStore(fkPath);
		try { expect(() => fkStore.assertFreshResultAdmission()).not.toThrow(); } finally { fkStore.close(); }

		// The v2 -> v3 step's CREATE TABLE fleet_features is refused by any table, view or index already
		// holding that name, and it runs only after encodeTask published the blobs: the preflight refuses the
		// occupation first. A TRIGGER of that name is a different namespace and stays valid.
		const ffPath = join(dir, "ff.sqlite");
		let ffStore = new FleetStore(ffPath);
		try { ffStore.enableResultStore({ actor: "test", reason: "features preflight" }); } finally { ffStore.close(); }
		const raw5 = new Database(ffPath);
		try { raw5.run("CREATE VIEW fleet_features AS SELECT 1 AS name"); } finally { raw5.close(); }
		ffStore = new FleetStore(ffPath);
		try {
			expect(() => ffStore.assertFreshResultAdmission()).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
			expect(ffStore.resultFormatRefusal()).toBe("SCHEMA_VERSION");
		} finally { ffStore.close(); }
		const raw6 = new Database(ffPath);
		try { raw6.run("DROP VIEW fleet_features"); raw6.run("CREATE TRIGGER fleet_features AFTER INSERT ON tasks BEGIN SELECT 1; END"); } finally { raw6.close(); }
		ffStore = new FleetStore(ffPath);
		try { expect(() => ffStore.assertFreshResultAdmission()).not.toThrow(); } finally { ffStore.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a fresh custody claim refuses a database the format step rejects even with the switch off", () => {
	// The strand sequence: a claim committed while the switch is off, then the switch armed on a database
	// the v2 -> v3 step rejects, then the final save refusing after the durable claim (disarming neither
	// clears the claim nor authorizes a replay). The claim now refuses up front, switch on or off, so the
	// sequence can never start; a compatible database still binds with the switch off.
	const dir = mkdtempSync(join(tmpdir(), "store-custody-strand-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		try {
			const fx = taskFixture(store);
			fx.settle();
			store.bindResultCustody(fx.id, fx.selected); // a compatible database binds with the switch off
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			const fx = taskFixture(store, true, "custody-strand"); // a fresh task: the first block's claim is a different row
			fx.settle();
			expect(() => store.bindResultCustody(fx.id, fx.selected)).toThrow(expect.objectContaining({ code: "SCHEMA_VERSION" }));
			expect(store.task(fx.id)?.resultCustodyRequest).toBeUndefined(); // no durable claim left behind
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a foreground selected collection binds on a step-rejecting database while the switch is off", () => {
	// The claim-time format check scopes to the transitions that can take the v2 -> v3 step: an armed switch
	// or an automatic custody claim. A foreground selected collection with the switch off saves inline, so a
	// database the step rejects still binds it; only an automatic claim on the same database refuses.
	const dir = mkdtempSync(join(tmpdir(), "store-custody-scope-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		let fx: ReturnType<typeof taskFixture>;
		try {
			fx = taskFixture(store);
			fx.settle();
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(() => store.bindResultCustody(fx.id, fx.selected)).not.toThrow(); // inline collection, no claim to strand
			expect(store.task(fx.id)?.resultCustodyRequest).toEqual({ attemptId: expect.any(String), paths: ["answer.txt"] });
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the format-step refusal probe reports the claim-time refusal as a code without throwing", () => {
	// The daemon's task-local eligibility check reads this instead of learning the refusal from a failed
	// claim (a failed claim reads as a failed node call and backs the whole lane off). A compatible armed
	// database, a fenced store and an off switch report no refusal.
	const dir = mkdtempSync(join(tmpdir(), "store-format-refusal-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		try {
			expect(store.resultFormatRefusal()).toBeUndefined(); // a compatible off-switch database can claim
			store.enableResultStore({ actor: "test", reason: "refusal probe" });
			expect(store.resultFormatRefusal()).toBeUndefined(); // a compatible armed database can claim
		} finally { store.close(); }
		const raw = new Database(path);
		try { raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT"); } finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(store.resultFormatRefusal()).toBe("SCHEMA_VERSION"); // the claim-time refusal, as a code
			// The custody claim checks eligibility whether or not the switch is armed, so the probe reports
			// the refusal with the switch off too: the daemon must not schedule custody into the rejection.
			store.disableResultStore({ actor: "test", reason: "probe with the switch off" });
			expect(store.resultFormatRefusal()).toBe("SCHEMA_VERSION");
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the fresh-result admission probe reads its version and fence table from one snapshot", () => {
	// A commit landing between the ladder-version read and the fence-table read once turned a valid upgrade
	// into SCHEMA_VERSION: each check ran in its own snapshot. The probe now runs inside one deferred read
	// transaction, reusing the caller's transaction when there is one.
	const dir = mkdtempSync(join(tmpdir(), "store-admission-snapshot-"));
	try {
		const path = join(dir, "fleet.sqlite");
		class ProbeStore extends FleetStore {
			recording = false;
			seen: boolean[] = [];
			protected userVersion(): number { if (this.recording) this.seen.push(this.db.inTransaction); return super.userVersion(); }
			protected hasFeatureTable(): boolean { if (this.recording) this.seen.push(this.db.inTransaction); return super.hasFeatureTable(); }
			runDeferred(fn: () => void): void { this.db.transaction(fn).deferred(); }
		}
		const store = new ProbeStore(path);
		try {
			store.enableResultStore({ actor: "test", reason: "snapshot probe" });
			store.recording = true;
			expect(() => store.assertFreshResultAdmission()).not.toThrow();
			expect(store.seen.length).toBeGreaterThan(0);
			expect(store.seen.every((inTx) => inTx)).toBe(true);
			// Inside the caller's transaction the probe reuses it: same snapshot, no nested savepoint.
			store.seen = [];
			store.runDeferred(() => store.assertFreshResultAdmission());
			expect(store.seen.length).toBeGreaterThan(0);
			expect(store.seen.every((inTx) => inTx)).toBe(true);
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an archived task's fresh collection stays inline and skips the admission probe", () => {
	// encodeTask keeps an archived row's result inline, so neither admission check runs the format probe
	// for it, even on a database the step would reject.
	const dir = mkdtempSync(join(tmpdir(), "store-admission-archived-"));
	try {
		const path = join(dir, "fleet.sqlite");
		let store = new FleetStore(path);
		let fx!: ReturnType<typeof taskFixture>;
		try {
			fx = taskFixture(store);
			fx.settle();
			store.enableResultStore({ actor: "test", reason: "archived admission" });
		} finally { store.close(); }
		const raw = new Database(path);
		try {
			raw.run("ALTER TABLE fleet_meta ADD COLUMN note TEXT");
			const row = raw.query("SELECT data FROM tasks WHERE id = ?").get(fx.id) as { data: string };
			raw.query("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.data), phase: "archived" }), fx.id);
		} finally { raw.close(); }
		store = new FleetStore(path);
		try {
			expect(store.task(fx.id)?.phase).toBe("archived");
			store.bindResultCustody(fx.id, fx.selected); // no SCHEMA_VERSION: the archived path stays inline
			expect(store.task(fx.id)?.resultCustodyRequest?.paths).toEqual(fx.selected);
		} finally { store.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
