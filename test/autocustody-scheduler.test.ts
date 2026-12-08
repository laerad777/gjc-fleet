import { expect, spyOn, test } from "bun:test";
import { FleetDaemon } from "../src/daemon";

function probe() {
 let reads = 0;
 let refusal: string | undefined = "original_session_authority_missing";
 const store = { getOperation: () => undefined, autoCustodyRefusal: () => { reads++; return refusal; }, recordDaemonNote: () => false };
 const d = new FleetDaemon({ store } as any) as any;
 const custody = { id: "fresh", nodeId: "node", attemptId: "a", autoCustody: true, phase: "completed_unverified", executionTerminal: true };
 return { d, custody, reads: () => reads, allow: () => { refusal = undefined; } };
}

test("100 sustained fresh custody slots eventually service an overdue observation", async () => {
 const p = probe(); p.allow();
 const active = { id: "active", nodeId: "node", attemptId: "active-attempt", sessionId: "session", turnId: "turn", phase: "active" };
 p.d.visits.set("active", { lastAt: 1, dueAt: 0, interval: 1, errors: new Set() });
 p.d.fleet.automaticCustody = async () => {};
 p.d.finishCall = () => {};
 let observations = 0;
 let now = 1000;
 const clock = spyOn(Date, "now").mockImplementation(() => now);
 try { for (let slot = 0; slot < 100; slot++, now++) {
  p.d.index = [active, { ...p.custody, id: `fresh-${slot}` }];
  const work = p.d.next("node", Date.now());
  if (work.kind === "observe") {
   observations++;
   p.d.visits.get("active").lastAt = Date.now();
  } else await p.d.collectCustody({ id: "node" }, work.row);
 } } finally { clock.mockRestore(); }
 expect(observations).toBe(50);
});

test("unchanged refused scans bound reads, expiry and projection changes recheck", () => {
 const p = probe();
 p.d.index = [p.custody];
 for (let i = 0; i < 100; i++) p.d.next("node", 1000);
 expect(p.reads()).toBe(1);
 p.allow();
 expect(p.d.next("node", 1000)).toBeUndefined();
 expect(p.d.next("node", 1000 + 60_000)?.kind).toBe("custody");
 p.d.index = [{ ...p.custody, turnId: "changed-receipt" }];
 expect(p.d.next("node", 1001)?.kind).toBe("custody");
 expect(p.reads()).toBe(3);
});

test("a format refusal stays task-local: no custody call, no lane backoff, recheck after the window", () => {
 let refusal: string | undefined = "SCHEMA_VERSION";
 const store = { getOperation: () => undefined, autoCustodyRefusal: () => undefined, resultFormatRefusal: () => refusal, recordDaemonNote: () => false };
 const d = new FleetDaemon({ store } as any) as any;
 const custody = { id: "fresh", nodeId: "node", attemptId: "a", autoCustody: true, phase: "completed_unverified", executionTerminal: true };
 d.index = [custody];
 expect(d.next("node", 1000)).toBeUndefined(); // refused before any node call
 expect(d.lane("node").failures).toBe(0); // the healthy node's lane stays out of backoff
 refusal = undefined;
 expect(d.next("node", 1000)).toBeUndefined(); // the cached refusal holds within the observation window
 expect(d.next("node", 1000 + 60_000)?.kind).toBe("custody"); // a fixed format is picked up after the window
});

test("change feed invalidates unchanged projection for receipt and cross-task ownership changes", () => {
 for (const changedId of ["fresh", "another-task-owning-the-session"]) {
  const p = probe();
  let changed: string[] = [];
  Object.assign(p.d.store, {
   schedulingCursor: () => ({ audit: 1, rowid: 1 }),
   schedulingIndex: () => [p.custody],
   schedulingChanges: () => changed,
  });
  p.d.refreshIndex(1000);
  expect(p.d.next("node",1000)).toBeUndefined();
  p.allow();
  p.d.refreshIndex(1001);
  expect(p.d.next("node",1001)).toBeUndefined();
  changed = [changedId];
  p.d.refreshIndex(1002);
  expect(p.d.next("node",1002)?.kind).toBe("custody");
  expect(p.reads()).toBe(2);
 }
});

test("custody call uses the injected scheduler clock for its age and call duration", async () => {
 let now = 5000;
 const store = { getOperation: () => undefined, autoCustodyRefusal: () => undefined, recordDaemonNote: () => false };
 const d = new FleetDaemon({ store } as any, { now: () => now }) as any;
 d.fleet.automaticCustody = async () => { now += 7; };
 const lane = d.lane("node");
 lane.gate.tryAcquire("custody");
 await d.collectCustody(lane, { id: "fresh", nodeId: "node", attemptId: "a", autoCustody: true });
 expect(d.custodyLastAt.get("node")).toBe(5000);
 expect(lane.lastCallMs).toBe(7);
});

test("a pre-contact store refusal stays task-local: no lane failure, lane released", async () => {
 for (const code of ["AUTO_CUSTODY_REFUSED", "SCHEMA_VERSION"]) {
  const noted: string[] = [];
  const store = { getOperation: () => undefined, autoCustodyRefusal: () => undefined, recordDaemonNote: (_id: string, note: string) => { noted.push(note); return true; } };
  const d = new FleetDaemon({ store } as any) as any;
  d.fleet.automaticCustody = async () => { const e: any = new Error("refused before node contact"); e.code = code; e.custodyPreContact = true; throw e; };
  const lane = d.lane("node");
  lane.gate.tryAcquire("custody");
  lane.failures = 2; // a genuine earlier streak: a no-contact refusal must not reset OR extend it
  await d.collectCustody(lane, { id: "fresh", nodeId: "node", attemptId: "a", autoCustody: true });
  expect(lane.failures).toBe(2); // not backed off further for a problem no node has
  expect(lane.calls).toBe(0); // and not counted as a successful node call either
  expect(lane.gate.holder).toBeUndefined(); // the lane gate is released for later work
  expect(noted.some((n) => n.includes("custody_refused_" + code.toLowerCase()))).toBe(true);
 }
});

test("the same codes without the pre-contact phase tag are failed node calls", async () => {
 // The save-time eligibility recheck throws the same codes AFTER the claim committed and the node was
 // contacted: a genuine failed call whose claim cannot be replayed, so the lane backs off and the note
 // asks for operator recovery.
 for (const code of ["AUTO_CUSTODY_REFUSED", "SCHEMA_VERSION"]) {
  const noted: string[] = [];
  const store = { getOperation: () => undefined, autoCustodyRefusal: () => undefined, recordDaemonNote: (_id: string, note: string) => { noted.push(note); return true; } };
  const d = new FleetDaemon({ store } as any) as any;
  d.fleet.automaticCustody = async () => { const e: any = new Error("refused at the save-time recheck"); e.code = code; throw e; };
  const lane = d.lane("node");
  lane.gate.tryAcquire("custody");
  lane.failures = 2;
  await d.collectCustody(lane, { id: "fresh", nodeId: "node", attemptId: "a", autoCustody: true });
  expect(lane.failures).toBe(3);
  expect(noted.some((n) => n.includes("custody_failed_" + code + "_operator_recovery_required"))).toBe(true);
 }
});
