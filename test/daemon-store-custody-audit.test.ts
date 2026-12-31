import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetError, observationDigest } from "../src/core";
import { FleetDaemon, observationKind } from "../src/daemon";
import { DIAGNOSTIC_TEXT, failureDiagnostic, normalizeDiagnostic } from "../src/diagnostic";
import { Fleet } from "../src/fleet";
import { DAEMON_LEASE_KEY, DAEMON_STATUS_LIMIT, FleetStore, type SchedulingRow } from "../src/store";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

function settledTask(store: FleetStore, dir: string, key = "audit-custody") {
	store.putNode({
		id: "node-1",
		os: process.platform,
		arch: process.arch,
		roots: { repo: dir },
		workspaceRoot: dir,
		enabled: true,
		draining: false,
		reachable: true,
		sdkReady: true,
		modelReady: true,
		models: ["model"],
		operations: ["write"],
		transport: { command: process.execPath, args: [] },
	});
	const task = store.reserve(
		store.submit({
			schemaVersion: 1,
			key,
			caller: "audit",
			repoId: "repo",
			baseCommit: "a".repeat(40),
			prompt: "Synthetic audit fixture",
			required: {},
		}).id,
	);
	store.recordSession(task.id, "session-audit");
	store.recordTurn(task.id, "turn-audit");
	const body = {
		sessionId: "session-audit",
		turnId: "turn-audit",
		status: "completed_unverified" as const,
		terminal: true,
		evidence: { native: "settled" },
	};
	store.observe(task.id, { ...body, eventId: "ev-settled", digest: observationDigest(body) });
	return task;
}

test("saveResult on a disposed task with a custody binding refuses with ARCHIVED_TASK before checking selector conflict", () => {
	const dir = makeDir("audit-disposed-custody-");
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	try {
		const task = settledTask(store, dir);
		store.bindResultCustody(task.id, ["answer.txt"]);
		// Mark the task disposed (simulating a concurrent disposition before a late result save arrives).
		const raw = new Database(path);
		try {
			const row = raw.query<{ data: string }, [string]>("SELECT data FROM tasks WHERE id = ?").get(task.id)!;
			const parsed = JSON.parse(row.data);
			parsed.phase = "archived";
			parsed.held = false;
			parsed.disposition = { kind: "discarded", reason: "audit test", actor: "operator", at: "2026-01-01T00:00:00.000Z" };
			raw.query("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(parsed), task.id);
		} finally {
			raw.close();
		}
		expect(() => store.saveResult(task.id, { custody: { paths: ["other.txt"] }, fixture: "late" }))
			.toThrow(expect.objectContaining({ code: "ARCHIVED_TASK" }));
		expect(store.task(task.id)?.resultManifest).toBeUndefined();
	} finally {
		store.close();
	}
});

test("StoreCore refuses a hard-linked or symlinked -journal sidecar with UNSAFE_DB_PATH", () => {
	const dir = makeDir("audit-journal-sidecar-");
	const dbPath = join(dir, "fleet.sqlite");
	const decoy = join(dir, "decoy.journal");
	writeFileSync(decoy, "not a journal");
	linkSync(decoy, `${dbPath}-journal`);
	expect(() => new FleetStore(dbPath)).toThrow(expect.objectContaining({ code: "UNSAFE_DB_PATH" }));
	rmSync(`${dbPath}-journal`, { force: true });

	// Symlink check when platform allows file symlinks (Windows may require Developer Mode / elevation).
	let linked = false;
	try {
		symlinkSync(decoy, `${dbPath}-journal`);
		linked = true;
	} catch {
		linked = false;
	}
	if (linked) {
		expect(() => new FleetStore(dbPath)).toThrow(expect.objectContaining({ code: "UNSAFE_DB_PATH" }));
	}
});

test("daemonLease tolerates malformed, non-object, and array JSON tokens without throwing", () => {
	const dir = makeDir("audit-daemon-lease-parse-");
	const path = join(dir, "fleet.sqlite");
	const store = new FleetStore(path);
	try {
		const raw = new Database(path);
		try {
			for (const token of ["not-json", "null", "[]", "123", JSON.stringify({ owner: "x", pid: "bad" })]) {
				raw.query("INSERT OR REPLACE INTO resource_return_leases (node_id, token, expires) VALUES (?, ?, ?)").run(
					DAEMON_LEASE_KEY,
					token,
					9_999_999_999_999,
				);
				expect(store.daemonLease()).toEqual({
					holder: { owner: token, pid: 0, host: "", startedAt: "" },
					expires: 9_999_999_999_999,
				});
			}
		} finally {
			raw.close();
		}
	} finally {
		store.close();
	}
});

test("daemon lease enforces status byte budget, bounded holder fields, and clock-rollback retirement", () => {
	const dir = makeDir("audit-daemon-lease-bounds-");
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		const owner = { owner: "owner-1", pid: 42, host: "host.invalid", startedAt: "2026-01-01T00:00:00.000Z" };
		expect(() => store.claimDaemonLease({ ...owner, pid: 0 }, 5_000)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => store.claimDaemonLease(owner, 999)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => store.claimDaemonLease(owner, 600_001)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));

		expect(store.claimDaemonLease(owner, 5_000, undefined, () => 10_000)).toBe(true);
		const huge = { blob: "x".repeat(DAEMON_STATUS_LIMIT + 1024) };
		expect(() => store.renewDaemonLease(owner.owner, 5_000, huge, () => 11_000)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		// Failed renewal must leave the active lease intact.
		expect(store.daemonStatus(11_000)).toMatchObject({ alive: true, owner: owner.owner });

		// Renew at exact expiry retires the lease durably even if wall clock moves backward.
		expect(store.renewDaemonLease(owner.owner, 5_000, { ok: true }, () => 15_000)).toBe(false);
		expect(store.daemonStatus(10_500)).toMatchObject({ alive: false, owner: owner.owner });
		expect(store.releaseDaemonLease(owner.owner)).toBe(false);
		expect(store.daemonLease()?.retired).toBe(true);
	} finally {
		store.close();
	}
});

test("diagnostics classify CUSTODY_FIRST, CUSTODY_UNKNOWN, and STORE_CLOSED while masking secret error messages and avoiding traps", () => {
	const secret = "password=SuperSecretToken_ghp_9988776655 /Users/alice/.ssh/id_ed25519";
	for (const code of ["CUSTODY_FIRST", "CUSTODY_UNKNOWN", "STORE_CLOSED"] as const) {
		const err = new FleetError(code, `refused: ${secret}`);
		const diag = failureDiagnostic(err, { source: "Store.transaction", phase: "record" });
		const expectedCode = `fleet:${code.toLowerCase()}`;
		expect(diag.errorClass).toBe("FleetError");
		expect(diag.code).toBe(expectedCode);
		expect(diag.message).toBe(DIAGNOSTIC_TEXT.get(expectedCode)!);
		const serialized = JSON.stringify(diag);
		expect(serialized).not.toContain("SuperSecretToken");
		expect(serialized).not.toContain("alice");
		expect(serialized).not.toContain("id_ed25519");
		expect(normalizeDiagnostic(diag)).toEqual(diag);
	}

	// Getter-based `code` and Proxy errors must never execute user code or leak secrets.
	let getterCalled = false;
	const getterErr = new FleetError("STORE_CLOSED", secret);
	Object.defineProperty(getterErr, "code", {
		get() {
			getterCalled = true;
			return "STORE_CLOSED";
		},
		enumerable: true,
		configurable: true,
	});
	const getterDiag = failureDiagnostic(getterErr, { source: "Store.transaction", phase: "record" });
	expect(getterCalled).toBe(false);
	expect(getterDiag.code).toBe("unclassified");

	let proxyTrapped = false;
	const proxyErr = new Proxy(new FleetError("STORE_CLOSED", secret), {
		getPrototypeOf() {
			proxyTrapped = true;
			return FleetError.prototype;
		},
	});
	const proxyDiag = failureDiagnostic(proxyErr, { source: "Store.transaction", phase: "record" });
	expect(proxyTrapped).toBe(false);
	expect(proxyDiag.errorClass).toBe("unclassified");
	expect(proxyDiag.code).toBe("unclassified");
});

test("FleetDaemon option validation, observationKind guards, and status size bounding", async () => {
	const dir = makeDir("audit-daemon-bounds-");
	const store = new FleetStore(join(dir, "fleet.sqlite"));
	try {
		const fleet = new Fleet(store);
		expect(() => new FleetDaemon(fleet, { queueLimit: 0 })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => new FleetDaemon(fleet, { queueLimit: 101 })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => new FleetDaemon(fleet, { leaseMs: 999 })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => new FleetDaemon(fleet, { cycleMs: 20_000, leaseMs: 30_000 })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
		expect(() => new FleetDaemon(fleet, { returnPaceMs: 5_001 })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));

		const baseRow: SchedulingRow = {
			id: "t1",
			phase: "active",
			nodeId: "n1",
			attemptId: "a1",
			sessionId: "s1",
			turnId: "u1",
			held: true,
			executionTerminal: false,
			lateReceipt: false,
			resultStored: false,
			workspace: true,
			sdkTransport: true,
		};
		expect(observationKind(baseRow, 1_000)).toBe("poll");
		expect(observationKind({ ...baseRow, phase: "archived" }, 1_000)).toBeUndefined();
		expect(observationKind({ ...baseRow, approvalContract: "v1" }, 1_000)).toBeUndefined();
		expect(observationKind({ ...baseRow, phase: "blocked_unknown", reason: "effect_outcome_unknown" }, 1_000)).toBeUndefined();
		expect(observationKind({ ...baseRow, phase: "blocked_unknown", reason: "observation_unavailable_original_attempt_held" }, 1_000)).toBe("poll");

		// Status stays strictly within DAEMON_STATUS_LIMIT even with many node lanes.
		const d = new FleetDaemon(fleet);
		for (let i = 0; i < 250; i++) {
			store.putNode({
				id: `node-${String(i).padStart(3, "0")}-${"z".repeat(40)}`,
				os: "linux",
				arch: "x64",
				roots: { repo: dir },
				workspaceRoot: dir,
				enabled: true,
				draining: false,
				reachable: true,
				sdkReady: true,
				modelReady: true,
				models: ["m"],
				operations: ["read"],
				transport: { command: process.execPath, args: [] },
			});
		}
		await d.cycle();
		const serialized = JSON.stringify(d.status());
		expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(DAEMON_STATUS_LIMIT - 1024);
	} finally {
		store.close();
	}
});
