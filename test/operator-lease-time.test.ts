import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { leaseLive } from "../src/operator-commands";

const expiresAt = 10_000;
const holders = [
	{ host: hostname(), pid: process.pid },
	{ host: `${hostname()}.fixture.invalid`, pid: process.pid },
];

test("a live local or remote lease is valid before, but not at or after expiry", () => {
	for (const holder of holders) {
		const lease = { ...holder, expiresAt };
		expect(leaseLive(lease, expiresAt - 1)).toBe(true);
		expect(leaseLive(lease, expiresAt)).toBe(false);
		expect(leaseLive(lease, expiresAt + 1)).toBe(false);
	}
});

test("a backward wall-clock jump is evaluated against the persisted expiry, not the previous read", () => {
	for (const holder of holders) {
		const lease = { ...holder, expiresAt };
		expect(leaseLive(lease, expiresAt + 100)).toBe(false);
		expect(leaseLive(lease, expiresAt - 100)).toBe(true);
		expect(leaseLive(lease, expiresAt)).toBe(false);
		expect(lease).toEqual({ ...holder, expiresAt });
	}
});

test("a remote lease does not consult its PID on this host", () => {
	let pidReads = 0;
	const remote = {
		host: holders[1]!.host,
		expiresAt,
		get pid(): number {
			pidReads += 1;
			return process.pid;
		},
	};
	expect(leaseLive(remote, expiresAt - 1)).toBe(true);
	expect(leaseLive(remote, expiresAt)).toBe(false);
	expect(pidReads).toBe(0);
});
