import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchiveEvidence, Phase, TaskRecord } from "../src/contracts";
import { FleetStore } from "../src/store";
import { Fleet } from "../src/fleet";
import { getDashboardState, startDashboardServer, renderDashboardHtml } from "../src/dashboard";
import { runInNewContext } from "node:vm";

const owned: Array<{ store: FleetStore; db: Database; dir: string }> = [];
test("dashboard API and executed page render archived history collapsed with original reason", async () => {
 const {store,task,evidence} = fixture("blocked_unknown");
 store.archive(task.id,evidence);
 const server = startDashboardServer(store,0,"127.0.0.1",{probeNodes:false});
 try {
  const response = await fetch(`http://127.0.0.1:${server.port}/api/state`);
  expect(response.status).toBe(200);
  const state = await response.json() as any;
  expect(state.tasks).toEqual([]);
  expect(state.archivedTasks[0].archivedFrom.reason).toBe(task.reason);
  const elements = new Map<string,any>();
  const element = (id:string) => {
   if (!elements.has(id)) elements.set(id,{innerHTML:"",textContent:"",className:"",lastElementChild:{textContent:""},classList:{add(){},remove(){}},addEventListener(){}});
   return elements.get(id);
  };
  const html = renderDashboardHtml();
  const script = html.slice(html.indexOf("<script>")+8,html.indexOf("</script>"));
  runInNewContext(script,{
   document:{getElementById:element,querySelector:()=>element("main"),body:element("body")},
   fetch:async()=>({ok:true,json:async()=>state}),
   WebSocket:class {},location:{protocol:"http:",host:"localhost"},setInterval(){},setTimeout(){},
  });
  await new Promise(resolve => setImmediate(resolve));
  const rendered = element("tasks").innerHTML;
  expect(rendered).toContain('class="fold" data-fold="archived"');
  expect(rendered).not.toContain('class="fold open" data-fold="archived"');
  expect(rendered).toContain("보관된 작업 1건");
  expect(rendered).toContain("original unknown");
 } finally { server.stop(true); }
});
afterEach(() => {
 for (const {store, db, dir} of owned.splice(0)) { db.close(); store.close(); rmSync(dir, {recursive:true, force:true}); }
});
function fixture(phase: Phase, held = true) {
 const dir = mkdtempSync(join(tmpdir(), "fleet-archive-"));
 const path = join(dir, "fleet.sqlite");
 const store = new FleetStore(path, 2);
 const db = new Database(path);
 owned.push({store, db, dir});
 const task: TaskRecord = {id:"task-original", input:{schemaVersion:1,key:"key",caller:"test",repoId:"repo",baseCommit:"a".repeat(40),prompt:"archive test",required:{}}, inputDigest:"digest", nodeId:"node",attemptId:"attempt-original",sessionId:"session-original",phase,held,reason:"original unknown",workspace:{path:"/owned/task-original-attempt-original"},result:{status:"failed",evidence:{original:true},executionTerminal:false,verified:false}};
 db.query("INSERT INTO tasks VALUES (?,?,?,?,?)").run(task.id,"test","key","digest",JSON.stringify(task));
 db.query("INSERT INTO operations VALUES (?,?,?,?,?)").run("op",task.id,task.attemptId!,"create",JSON.stringify({id:"op",payload:{original:true}}));
 db.query("INSERT INTO audit (task_id,kind,at,data) VALUES (?,?,?,?)").run(task.id,"submitted",new Date().toISOString(),JSON.stringify({original:true}));
 const evidence: ArchiveEvidence = {capturedAt:new Date().toISOString(),nodeId:"node",sessionList:{ok:true,result:{version:2,source:"broker",scope:"all",selection:{scope:"all"},warnings:[],sessions:[]}}};
 return {store,db,task,evidence};
}
for (const phase of ["blocked_unknown","cancel_unknown","failed"] as const) test(`archives ${phase}, preserves history and is idempotent`, () => {
 const {store,db,task,evidence} = fixture(phase);
 const originalEvents = store.events(task.id);
 const originalOperations = db.query("SELECT * FROM operations").all();
 const before = getDashboardState(store);
 expect(before.summary.failedTasks).toBe(1);
 expect(before.summary.heldTasks).toBe(1);
 expect(before.pipeline.stages[0]!.reached).toBe(1);
 const archived = new Fleet(store).archive(task.id,evidence,"tester");
 expect(archived.phase).toBe("archived"); expect(archived.held).toBe(false);
 expect(archived.archivedFrom).toEqual({phase,reason:task.reason,result:task.result});
 expect(archived.result).toEqual(task.result); expect(archived.reason).toBe(task.reason);
 expect(archived.archiveActor).toBe("tester"); expect(archived.archiveEvidenceDigest).toHaveLength(64);
 expect(db.query("SELECT * FROM operations").all()).toHaveLength(1);
 const events = store.events(task.id);
 expect(events.slice(0,originalEvents.length)).toEqual(originalEvents);
 expect(db.query("SELECT * FROM operations").all()).toEqual(originalOperations);
 expect(db.query("SELECT * FROM tasks").all()).toHaveLength(1);
 expect(events.filter(e => e.kind === "archived")).toHaveLength(1);
 expect(events.filter(e => e.kind === "released")).toHaveLength(1);
 expect(store.archive(task.id,evidence,"tester")).toEqual(archived);
 expect(store.events(task.id)).toEqual(events);
 expect(() => store.archive(task.id,{...evidence,nodeId:"other"},"tester")).toThrow("Archive identity");
 const state = getDashboardState(store);
 expect(state.tasks).toHaveLength(0); expect(state.archivedTasks).toHaveLength(1);
 expect(state.summary.failedTasks).toBe(0);
 expect(state.summary.heldTasks).toBe(0);
 expect(state.summary.totalTasks).toBe(1);
 expect(state.archivedTasks[0]!.archivedFrom?.reason).toBe(task.reason);
 expect(state.pipeline.stages.every(s => s.reached === 0)).toBe(true);
});
for (const phase of ["queued","preparing","dispatching","active","approval_required","completed_unverified","succeeded","cancelled"] as const) test(`rejects archive from ${phase}`, () => {
 const {store,task,evidence} = fixture(phase);
 expect(() => store.archive(task.id,evidence)).toThrow("Only unknown or failed");
 expect(store.task(task.id)?.phase).toBe(phase);
});
test("unheld failed archive does not release twice", () => {
 const {store,task,evidence} = fixture("failed",false);
 store.archive(task.id,evidence);
 expect(store.events(task.id).filter(e => e.kind === "released")).toHaveLength(0);
});
for (const identity of ["session","cwd","attempt","stateRoot","topCwd"]) test(`rejects live original matched by ${identity}`, () => {
 const {store,task,evidence} = fixture("blocked_unknown");
 (evidence.sessionList as any).result.sessions = [{sessionId:identity === "session" ? task.sessionId : "other",live:true,locator:{cwd:identity === "cwd" ? (task.workspace as any).path : "/other",worktreeRoot:identity === "attempt" ? `/owned/${task.attemptId}` : "/other"}}];
 const session = (evidence.sessionList as any).result.sessions[0];
 if (identity === "stateRoot") session.locator.stateRoot = `/owned/${task.id}/state`;
 if (identity === "topCwd") session.cwd = `/owned/${task.attemptId}`;
 expect(() => store.archive(task.id,evidence)).toThrow("still live");
 expect(store.task(task.id)?.held).toBe(true);
});
test("explicit dead session is not live even with stale active activity", () => {
 const {store,task,evidence} = fixture("blocked_unknown");
 (evidence.sessionList as any).result.sessions = [{sessionId:task.sessionId,live:false,locator:{cwd:"/other",worktreeRoot:"/other"},activity:{state:"active"}}];
 expect(store.archive(task.id,evidence).phase).toBe("archived");
});
for (const mutation of ["stale","future","node","warnings","scope","missingLive","pagination","partial"]) test(`rejects incomplete evidence: ${mutation}`, () => {
 const {store,task,evidence} = fixture("blocked_unknown");
 const list = (evidence.sessionList as any).result;
 if (mutation === "stale") evidence.capturedAt = new Date(Date.now()-300001).toISOString();
 if (mutation === "future") evidence.capturedAt = new Date(Date.now()+60000).toISOString();
 if (mutation === "node") evidence.nodeId = "wrong";
 if (mutation === "warnings") list.warnings = ["partial"];
 if (mutation === "scope") list.scope = "cwd";
 if (mutation === "pagination") list.nextCursor = "more";
 if (mutation === "partial") list.complete = false;
 if (mutation === "missingLive") list.sessions = [{sessionId:task.sessionId,locator:{cwd:"/owned",worktreeRoot:"/owned"}}];
 expect(() => store.archive(task.id,evidence)).toThrow();
 expect(store.task(task.id)?.phase).toBe("blocked_unknown");
});
test("CLI archives from evidence file and read-only refuses mutation", async () => {
 const {store,task,evidence} = fixture("failed");
 const dir = owned[owned.length-1]!.dir;
 const evidencePath = join(dir,"evidence.json");
 writeFileSync(evidencePath,JSON.stringify(evidence));
 const argv = [process.execPath,join(import.meta.dir,"../src/cli.ts"),"--db",join(dir,"fleet.sqlite")];
 const readonly = Bun.spawn([...argv,"--read-only","task","archive",task.id,"--evidence",evidencePath],{stdout:"pipe",stderr:"pipe"});
 expect(await readonly.exited).toBe(1);
 expect(store.task(task.id)?.phase).toBe("failed");
 const child = Bun.spawn([...argv,"task","archive",task.id,"--evidence",evidencePath],{stdout:"pipe",stderr:"pipe"});
 const output = await new Response(child.stdout).text();
 expect(await child.exited).toBe(0);
 expect(JSON.parse(output).phase).toBe("archived");
 expect(store.task(task.id)?.phase).toBe("archived");
});
