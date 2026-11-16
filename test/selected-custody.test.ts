import { afterEach, expect, spyOn, test } from "bun:test";
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Fleet, validateResult } from "../src/fleet";
import { FleetStore } from "../src/store";
import { collectResult, prepareWorkspace, sha256, validateSelectedOutputs } from "../src/workspace";
import { digest, observationDigest } from "../src/core";
import { exportResult } from "../src/result-export";
import { repositoryFixture } from "./fixtures/coordinator";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
 const f = await repositoryFixture("s-");
 cleanups.push(() => rm(f.dir, { recursive: true, force: true }));
 const identity = await prepareWorkspace({ taskId: "task", attemptId: "attempt", nodeId: "local", inputDigest: sha256("input"), repo: f.repo, baseCommit: f.baseCommit, workspaceRoot: f.workspaceRoot });
 return { ...f, identity };
}

test("exact selector rejects glob, traversal, duplicate, excluded and non-file names", () => {
 for (const value of [[], ["../x"], ["/x"], ["x\\y"], ["*.txt"], ["[ab].txt"], ["{a,b}"], ["a", "A"], ["a/"], ["a/./b"], [".git/config"], [".fleet-identity.json"], [".env"], ["CON"], ["a "]]) {
  expect(() => validateSelectedOutputs(value)).toThrow();
 }
 expect(() => validateSelectedOutputs(Array.from({length:1025}, (_, i) => `${i}`))).toThrow();
 expect(validateSelectedOutputs(["b.txt", "a.txt"])).toEqual(["a.txt", "b.txt"]);
});

test("selected custody bypasses large tracked diff and linked scratch, while absence keeps full collection strict", async () => {
 const f = await fixture();
 await writeFile(join(f.identity.path, "tracked.txt"), "large changed line\n".repeat(350000));
 await writeFile(join(f.identity.path, "answer.txt"), "selected bytes\n");
 await writeFile(join(f.identity.path, "deleted.txt"), "selected tracked bytes\n");
 await writeFile(join(f.identity.path, "scratch-source"), "scratch");
 await link(join(f.identity.path, "scratch-source"), join(f.identity.path, "scratch-hardlink"));
 await symlink(f.repo, join(f.identity.path, "scratch-junction"), process.platform === "win32" ? "junction" : "dir");
 const selected = await collectResult(f.identity, [], ["answer.txt", "deleted.txt"]);
 expect(selected.custody).toEqual({kind:"selected", paths:["answer.txt", "deleted.txt"], selectionDigest:digest(["answer.txt", "deleted.txt"])});
 expect(selected.patch).toContain("+selected tracked bytes");
 expect(selected.patch).not.toContain("large changed line");
 expect(selected.files.map(f => f.path)).toEqual(["answer.txt", "deleted.txt"]);
 expect(Buffer.from(selected.files[0].contentBase64, "base64").toString()).toBe("selected bytes\n");
 validateResult(f.identity, JSON.parse(JSON.stringify(selected)));
 await expect(collectResult(f.identity, [])).rejects.toThrow();
 for (const path of ["tracked.txt", "scratch-hardlink", "scratch-junction/tracked.txt", "missing.txt", "scratch-junction"]) {
  await expect(collectResult(f.identity, [], [path])).rejects.toThrow();
 }
 const wrong = structuredClone(selected);
 wrong.custody!.paths = ["answer.txt"];
 expect(() => validateResult(f.identity, wrong)).toThrow();
 const wrongKind = structuredClone(selected); (wrongKind.custody as any).kind = "full";
 expect(() => validateResult(f.identity, wrongKind)).toThrow();
}, 120000);

for (const mutation of ["bytes", "missing", "directory", "hardlink", "oversize"] as const) {
 test(`selected custody refuses ${mutation} mutation during final asynchronous HEAD check`, async () => {
  const f = await fixture();
  const path = join(f.identity.path, "answer.txt");
  await writeFile(path, "report");
  const spawn = Bun.spawn;
  let headChecks = 0;
  let mutated = false;
  const hook = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: any) => {
   const child = spawn(argv, options);
   if (argv.includes("rev-parse") && argv.includes("HEAD") && ++headChecks === 2) {
    // The real final Git process has started; collection is still awaiting its result.
    if (mutation === "bytes") writeFileSync(path, "CHANGED DURING COLLECTION");
    else if (mutation === "oversize") writeFileSync(path, Buffer.alloc(4 * 1024 * 1024 + 1));
    else {
     unlinkSync(path);
     if (mutation === "directory") mkdirSync(path);
     if (mutation === "hardlink") linkSync(join(f.identity.path, "tracked.txt"), path);
    }
    mutated = true;
   }
   return child;
  }) as typeof Bun.spawn);
  try {
   await expect(collectResult(f.identity, [], ["answer.txt"])).rejects.toThrow();
   expect(headChecks).toBe(2);
   expect(mutated).toBe(true);
  } finally { hook.mockRestore(); }
 }, 120000);
}

test("selected files retain per-file, aggregate and directory safety limits", async () => {
 const f = await fixture();
 await mkdir(join(f.identity.path, "directory"));
 await expect(collectResult(f.identity, [], ["directory"])).rejects.toThrow();
 const paths = ["a", "b", "c", "d", "e"];
 for (const path of paths) await writeFile(join(f.identity.path, path), Buffer.alloc(4 * 1024 * 1024));
 await expect(collectResult(f.identity, [], paths)).rejects.toThrow("artifact_total_limit");
 await writeFile(join(f.identity.path, "large"), Buffer.alloc(4 * 1024 * 1024 + 1));
 await expect(collectResult(f.identity, [], ["large"])).rejects.toThrow();
}, 120000);

async function taskFixture(transport = false) {
 const f = await repositoryFixture("t-");
 cleanups.push(() => rm(f.dir, { recursive:true, force:true }));
 const db = join(f.dir, "private.sqlite");
 let store = new FleetStore(db);
 const state = join(f.dir, "controlled.json");
 await writeFile(state, JSON.stringify({calls:[]}));
 const config = join(f.dir,"node.json");
 const node = {id:"local", os:process.platform, arch:process.arch, roots:{repo:f.repo}, workspaceRoot:f.workspaceRoot, enabled:true, draining:false, reachable:true, sdkReady:true, modelReady:true, models:[], operations:[], transport:{command:process.execPath, args:[join(import.meta.dir,"fixtures/coordinator.ts"),state]}, ...(transport ? {workspaceTransport:{command:process.execPath,args:[join(import.meta.dir,"../src/node.ts"),config]}} : {})};
 await writeFile(config, JSON.stringify(node));
 store.putNode(node);
 let fleet = new Fleet(store, {localNodeId:"local"});
 cleanups.push(async () => { await fleet.close(); store.close(); });
 const task = await fleet.start(fleet.submit({schemaVersion:1,key:"selected",caller:"controlled",repoId:"repo",baseCommit:f.baseCommit,prompt:"Controlled selected custody",required:{}}).id);
 const body = {sessionId:task.sessionId!,turnId:task.turnId!,status:"completed_unverified" as const,terminal:true,evidence:{controlled:true}};
 store.observe(task.id,{...body,eventId:"settled",digest:observationDigest(body)});
 const workspace = (task.workspace as any).path;
 await writeFile(join(workspace,"answer.txt"),"durable selected bytes\n");
 await writeFile(join(workspace,"other.txt"),"other\n");
 const reopen = async () => { await fleet.close(); store.close(); store = new FleetStore(db); fleet = new Fleet(store,{localNodeId:"local"}); };
 return {...f,db,task,workspace,reopen,get store(){return store;},get fleet(){return fleet;}};
}

test("CLI through real node transport stores selected identity and refuses changed or absent cached selector across reopen", async () => {
 const f = await taskFixture(true);
 await writeFile(join(f.workspace,"tracked.txt"), "large\n".repeat(1000000));
 const child = Bun.spawn([process.execPath,join(import.meta.dir,"../src/cli.ts"),"--db",f.db,"--local-node-id","local","result",f.task.id,"--select","answer.txt"], {cwd:join(import.meta.dir,".."),stdout:"pipe",stderr:"pipe"});
 const [stdout,stderr,exit] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 expect({stderr,exit}).toEqual({stderr:"",exit:0});
 const receipt = JSON.parse(stdout);
 expect(receipt.custody.kind).toBe("selected");
 expect(receipt.identity.taskId).toBe(f.task.id);
 expect(receipt.identity.attemptId).toBe(f.task.attemptId);
 const manifestDigest = digest(receipt);
 const listing = Bun.spawn([process.execPath,join(import.meta.dir,"../src/cli.ts"),"--db",f.db,"tasks"], {cwd:join(import.meta.dir,".."),stdout:"pipe",stderr:"pipe"});
 const [listingText, listingError, listingExit] = await Promise.all([new Response(listing.stdout).text(),new Response(listing.stderr).text(),listing.exited]);
 expect({listingError,listingExit}).toEqual({listingError:"",listingExit:0});
 expect(JSON.parse(listingText).find((t:any) => t.id === f.task.id).resultManifest.custody).toEqual(receipt.custody);
 await f.reopen();
 expect(f.store.task(f.task.id)?.resultCustodyRequest).toEqual({attemptId:f.task.attemptId,paths:["answer.txt"]});
 expect(digest(await f.fleet.result(f.task.id,undefined,["answer.txt"]))).toBe(manifestDigest);
 for (const selection of [undefined,["other.txt"]]) await expect(f.fleet.result(f.task.id,undefined,selection)).rejects.toMatchObject({code:"RESULT_CONFLICT"});
 const exported = await exportResult(f.fleet,f.task.id,join(f.dir,"exported"));
 expect(exported.custody).toEqual(receipt.custody);
 expect(exported.manifestDigest).toBe(manifestDigest);
 expect(await readFile(join(f.dir,"exported","answer.txt"),"utf8")).toBe("durable selected bytes\n");
 const argv = [process.execPath,"--eval","console.log('selected artifact test')"];
 const upgraded = await f.fleet.result(f.task.id,argv,["answer.txt"]);
 expect(upgraded.status).toBe("verified");
 expect(upgraded.custody).toEqual(receipt.custody);
},120000);

test("failed collection durably fences a different selector before retry, and rejects mismatched node reply", async () => {
 const f = await taskFixture();
 await expect(f.fleet.result(f.task.id,undefined,["missing.txt"])).rejects.toThrow();
 await f.reopen();
 await expect(f.fleet.result(f.task.id,undefined,["answer.txt"])).rejects.toMatchObject({code:"RESULT_CONFLICT"});
 await writeFile(join(f.workspace,"missing.txt"),"now present");
 const original = (f.fleet as any).node.bind(f.fleet);
 (f.fleet as any).node = async (task:unknown,request:any) => request.action === "collect" ? original(task,{...request,selectedOutputs:["answer.txt"]}) : original(task,request);
 await expect(f.fleet.result(f.task.id,undefined,["missing.txt"])).rejects.toMatchObject({code:"RESULT_BINDING"});
 expect(f.store.task(f.task.id)?.resultManifest).toBeUndefined();
 (f.fleet as any).node = original;
 expect((await f.fleet.result(f.task.id,undefined,["missing.txt"])).files[0].path).toBe("missing.txt");
},120000);

test("a stored full-workspace result cannot be replaced by selected custody", async () => {
 const f = await taskFixture();
 const full = await f.fleet.result(f.task.id);
 await f.reopen();
 await expect(f.fleet.result(f.task.id,undefined,["answer.txt"])).rejects.toMatchObject({code:"RESULT_CONFLICT"});
 expect(await f.fleet.result(f.task.id)).toEqual(full);
 expect(f.store.task(f.task.id)?.resultCustodyRequest).toBeUndefined();
},120000);
