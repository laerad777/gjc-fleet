import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetStore, operatorRunPayload } from "../src/store";
import { node, reserveOn } from "./fixtures/daemon";

test("operator heartbeat cannot acquire, revive, release or overwrite a successor's claim", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-operator-renewal-"));
	const path = join(dir, "state.sqlite");
	const store = new FleetStore(path);
	try {
		store.putNode(node("node", dir));
		const task = reserveOn(store, "node", "heartbeat");
		const run = store.claimOperation(task.id, "operator-run", operatorRunPayload(task))!;
		const deadline = Date.now() + 60_000;
		const lease = { owner: "first", pid: process.pid, host: "fixture-host", expiresAt: deadline };
		const nextLease = { ...lease, expiresAt: deadline + 60_000 };
		const heartbeat = (time: number) => store.renewOperatorRun(task.id, run.id, nextLease, () => time);
		expect(heartbeat(deadline - 1)).toBe(false);
		expect(store.leaseOperatorRun(task.id, run.id, lease, () => false)).toBe(true);
		expect(heartbeat(deadline - 1)).toBe(true);
		expect(store.getOperation(task.id, "operator-run")?.lease).toEqual(nextLease);
		expect(heartbeat(nextLease.expiresAt)).toBe(false);

		const other = new FleetStore(path);
		try {
			expect(other.getOperation(task.id, "operator-run")?.lease).toBeUndefined();
			expect(heartbeat(deadline)).toBe(false);
			const successor = { ...nextLease, owner: "next" };
			expect(other.leaseOperatorRun(task.id, run.id, successor, () => false)).toBe(true);
			expect(heartbeat(successor.expiresAt + 1)).toBe(false);
			store.releaseOperatorRun(task.id, run.id, "first");
			expect(other.getOperation(task.id, "operator-run")).toMatchObject({ id: run.id, digest: run.digest, lease: successor });
			expect(other.getOperation(task.id, "operator-run")?.receipt).toBeUndefined();
		} finally {
			other.close();
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("explicit acquisition retires its own expired lease and competes anew on retry", () => {
	const dir = mkdtempSync(join(tmpdir(), "fleet-operator-acquisition-"));
	const store = new FleetStore(join(dir, "state.sqlite"));
	const start = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(start);
	try {
		store.putNode(node("node", dir));
		const task = reserveOn(store, "node", "acquisition");
		const run = store.claimOperation(task.id, "operator-run", operatorRunPayload(task))!;
		const deadline = start + 60_000;
		const first = { owner: "first", pid: process.pid, host: "fixture-host", expiresAt: deadline };
		const acquire = (lease: typeof first) => store.leaseOperatorRun(task.id, run.id, lease, () => false);
		expect(acquire(first)).toBe(true);
		clock.mockReturnValue(deadline);
		const retry = { ...first, expiresAt: deadline + 60_000 };
		expect(acquire(retry)).toBe(false);
		expect(store.getOperation(task.id, "operator-run")?.lease).toBeUndefined();
		const successor = { ...retry, owner: "next" };
		expect(acquire(successor)).toBe(true);
		expect(acquire(retry)).toBe(false);
		expect(store.getOperation(task.id, "operator-run")?.lease).toEqual(successor);
	} finally {
		clock.mockRestore();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
