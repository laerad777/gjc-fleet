import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { FleetStore } from "../src/store";
import { getDashboardState } from "../src/dashboard";
import { resourceReasons, workspaceDisk } from "../src/admission";
import { headroom } from "./admission-fixture";
import type { VerificationDisposition } from "../src/contracts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
export function verificationFixture() {
 const root = mkdtempSync(join(tmpdir(), "fleet-verification-relation-"));
 const path = join(root, "fleet.sqlite");
 const store = new FleetStore(path);
 const input = { schemaVersion: 1 as const, caller: "fixture", repoId: "repo", baseCommit: "a".repeat(40), prompt: "original", required: {} };
 const original = store.submit({ ...input, key: "original" });
 const verifier = store.submit({ ...input, key: "verifier" });
 const binding = { originalId: original.id, originalInputDigest: original.inputDigest, candidateDigest: "b".repeat(64), scope: "local-tests-only", implementationSession: "implementation-session" };
 cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
 return { root, path, store, original, verifier, binding };
}
function evidence(binding: ReturnType<typeof verificationFixture>["binding"]): VerificationDisposition {
 return { binding, tests: [{ argv: ["npm", "run", "test"], exit: 0, stdoutDigest: "c".repeat(64), stderrDigest: "d".repeat(64) }], independentReview: { session: "different-fleet-session", candidateDigest: binding.candidateDigest, scope: binding.scope, verdict: "clean", receiptDigest: "e".repeat(64) }, status: "covered" };
}

test("relationship and evidence persist in SQLite, audit once, never settle original or verifier", () => {
 const f = verificationFixture();
 const before = f.store.task(f.original.id);
 f.store.linkVerification(f.verifier.id, f.binding);
 f.store.linkVerification(f.verifier.id, { ...f.binding });
 const receipt = evidence(f.binding);
 f.store.recordVerificationDisposition(f.verifier.id, receipt);
 f.store.recordVerificationDisposition(f.verifier.id, receipt);
 expect(f.store.task(f.original.id)).toEqual(before);
 expect(f.store.task(f.verifier.id)).toMatchObject({ phase: "queued", held: false, verification: f.binding, verificationDisposition: receipt });
 expect(f.store.events(f.verifier.id).filter(e => e.kind === "verification_linked")).toHaveLength(1);
 expect(f.store.events(f.verifier.id).filter(e => e.kind === "verification_disposition")).toHaveLength(1);
 const sql = new Database(f.path, { readonly: true });
 try { expect(JSON.parse((sql.query("SELECT data FROM tasks WHERE id=?").get(f.verifier.id) as any).data).verificationDisposition).toEqual(receipt); } finally { sql.close(); }
 const reader = new FleetStore(f.path, 2, { readOnly: true });
 try {
  expect(reader.task(f.verifier.id)?.verificationDisposition).toEqual(receipt);
  expect(() => reader.linkVerification(f.verifier.id, f.binding)).toThrow("read-only");
  expect(() => reader.recordVerificationDisposition(f.verifier.id, receipt)).toThrow("read-only");
 } finally { reader.close(); }
 expect(() => f.store.recordVerificationDisposition(f.verifier.id, { ...receipt, status: "unknown" })).toThrow();
});

test("conflicting candidate, parent cycles, self review and incomplete or failed evidence cannot close backlog", () => {
 const f = verificationFixture();
 expect(() => f.store.linkVerification(f.original.id, { ...f.binding, originalId: f.original.id })).toThrow();
 expect(() => f.store.linkVerification(f.verifier.id, { ...f.binding, originalInputDigest: "bad" })).toThrow();
 f.store.linkVerification(f.verifier.id, f.binding);
 expect(() => f.store.linkVerification(f.verifier.id, { ...f.binding, candidateDigest: "c".repeat(64) })).toThrow("immutable");
 expect(() => f.store.linkVerification(f.original.id, { ...f.binding, originalId: f.verifier.id })).toThrow();
 const good = evidence(f.binding);
 for (const bad of [
  { ...good, binding: { ...f.binding, scope: "different" } },
  { ...good, independentReview: { ...good.independentReview, session: f.binding.implementationSession } },
  { ...good, independentReview: { ...good.independentReview, candidateDigest: "f".repeat(64) } },
  { ...good, independentReview: { ...good.independentReview, scope: "other" } },
  { ...good, tests: [] },
  { ...good, tests: [{ ...good.tests[0], exit: 1 }] },
  { ...good, independentReview: { ...good.independentReview, verdict: "unknown" as const } },
 ]) expect(() => f.store.recordVerificationDisposition(f.verifier.id, bad)).toThrow();
 const failed = { ...good, tests: [{ ...good.tests[0], exit: 1 }], status: "failed" as const };
 f.store.recordVerificationDisposition(f.verifier.id, failed);
 expect(f.store.task(f.verifier.id)?.verificationDisposition?.status).toBe("failed");
 expect(f.store.task(f.original.id)?.result).toBeUndefined();
});

test("unknown review is retained, SQLite failure rolls back disposition and audit", () => {
 const f = verificationFixture();
 f.store.linkVerification(f.verifier.id, f.binding);
 const unknown = { ...evidence(f.binding), tests: [], status: "unknown" as const, independentReview: { ...evidence(f.binding).independentReview, verdict: "unknown" as const } };
 const sql = new Database(f.path);
 try {
  sql.exec("CREATE TRIGGER reject_disposition BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'controlled_failure'); END;");
  expect(() => f.store.recordVerificationDisposition(f.verifier.id, unknown)).toThrow("controlled_failure");
  expect(f.store.task(f.verifier.id)?.verificationDisposition).toBeUndefined();
  expect(f.store.events(f.verifier.id).filter(e => e.kind === "verification_disposition")).toHaveLength(0);
  sql.exec("DROP TRIGGER reject_disposition");
  f.store.recordVerificationDisposition(f.verifier.id, unknown);
  expect(f.store.task(f.verifier.id)?.verificationDisposition?.status).toBe("unknown");
 } finally { sql.close(); }
});

test("only explicitly linked verifier is excluded from original unverified count; unknown originals remain", () => {
 const f = verificationFixture();
 const sql = new Database(f.path);
 try {
  for (const task of [f.original, f.verifier]) sql.query("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify({ ...task, phase: "completed_unverified", result: { status: "completed_unverified", executionTerminal: true, verified: false, evidence: { fixture: true } } }), task.id);
  expect(getDashboardState(f.store).pipeline.outcome.unverified).toBe(2);
  f.store.linkVerification(f.verifier.id, f.binding);
  const state = getDashboardState(f.store);
  expect(state.pipeline.outcome.unverified).toBe(1);
  expect(state.summary.verificationJobs).toBe(1);
  expect(state.tasks).toHaveLength(2);
  expect(state.tasks.find(t => t.id === f.verifier.id)?.verification).toEqual(f.binding);
  sql.query("UPDATE tasks SET data=? WHERE id=?").run(JSON.stringify({ ...f.original, phase: "blocked_unknown", held: true }), f.original.id);
  expect(getDashboardState(f.store).pipeline.outcome.troubled).toBe(1);
  expect(getDashboardState(f.store).summary.heldTasks).toBe(1);
 } finally { sql.close(); }
});

test("drive-letter disk behavior matches volumes without bypassing admission", () => {
 const now = Date.now();
 const base = headroom(["local"], 1).samples.get("local")!;
 const disk = { path: "C:\\", total: 1024 ** 4, used: 0 };
 expect(workspaceDisk("c:\\owned\\work", [disk])).toEqual(disk);
 expect(workspaceDisk("D:\\owned", [disk])).toBeUndefined();
 expect(resourceReasons("C:\\owned", { ...base, at: now, disks: [{ ...disk, path: "/" }] }, 0, now)).toContain("workspace_disk_unknown");
 expect(resourceReasons("C:\\owned", { ...base, at: now, disks: [disk] }, 0, now)).toEqual([]);
 expect(resourceReasons("C:\\owned", { ...base, at: now, disks: [{ ...disk, used: disk.total }] }, 0, now)).toContain("disk_low");
 expect(resourceReasons(process.cwd(), base, 0, now)).toEqual([]);
 if (process.platform === "win32") expect(workspaceDisk(process.cwd(), base.disks!)?.path).toBe(parse(process.cwd()).root);
});
