import { expect, test } from "bun:test";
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
