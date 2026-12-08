import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore } from "../src/store";

const holder = (owner: string) => ({
	owner, pid: 1, host: "fixture.invalid", startedAt: new Date(1_000).toISOString(),
});

test.each(["renew", "claim"] as const)("writer-observed daemon expiry is durable (%s)", (operation) => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-daemon-retirement-"));
	const path = join(dir, "fleet.sqlite");
	const initial = holder("initial");
	const successor = holder("successor");
	const ttl = 1_000;
	const start = () => 1_000;
	const expiry = () => 2_000;
	let store = new FleetStore(path);
	try {
		expect(store.claimDaemonLease(initial, ttl, undefined, start)).toBe(true);
		expect(operation === "renew"
			? store.renewDaemonLease(initial.owner, ttl, null, expiry)
			: store.claimDaemonLease(initial, ttl, undefined, expiry)).toBe(false);
		expect(store.releaseDaemonLease(initial.owner)).toBe(false);
		store.close();
		store = new FleetStore(path);
		expect(store.daemonStatus(start())).toMatchObject({ owner: initial.owner, alive: false });
		expect(store.renewDaemonLease(initial.owner, ttl, null, start)).toBe(false);
		expect(store.claimDaemonLease(initial, ttl, undefined, start)).toBe(false);
		expect(store.claimDaemonLease(successor, ttl, undefined, start)).toBe(true);
		expect(store.renewDaemonLease(initial.owner, ttl, null, start)).toBe(false);
		expect(store.releaseDaemonLease(initial.owner)).toBe(false);
		expect(store.renewDaemonLease(successor.owner, ttl, null, start)).toBe(true);
		expect(store.releaseDaemonLease(successor.owner)).toBe(true);
		expect(store.daemonStatus(start())).toBeUndefined();
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lease inserts tolerate an extra nullable lease-table column", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-lease-column-"));
	const path = join(dir, "fleet.sqlite");
	let store = new FleetStore(path);
	store.close();
	// A database whose resource_return_leases table predates the current build can carry an extra
	// nullable column; the table is kept on every open. Positional INSERTs would fail their arity on
	// every start: the inserts name their columns so the lease is written.
	const db = new Database(path);
	try { db.exec("ALTER TABLE resource_return_leases ADD COLUMN note TEXT"); } finally { db.close(); }
	store = new FleetStore(path);
	try {
		expect(store.claimResourceReturnNode("node", "token")).toBe(true);
		expect(store.claimDaemonLease(holder("daemon"), 1_000, undefined, () => 1_000)).toBe(true);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
