import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetStore as BaseStore } from '../../corrected-baseline/src/store';
import { FleetStore } from '../src/store';

function setup() {
 const dir = mkdtempSync(join(tmpdir(), 'archive-review-rejection-'));
 const original = join(dir, 'old.sqlite');
 const copy = join(dir, 'copy.sqlite');
 const base = new BaseStore(original, 2);
 const task = base.submit({schemaVersion:1,key:'review',caller:'review',repoId:'repo',baseCommit:'a'.repeat(40),prompt:'review',required:{}});
 base.close();
 Object.assign(task, {phase:'blocked_unknown',nodeId:'node',sessionId:'live-original',attemptId:'attempt-original',held:true,reason:'retained reason'});
 const db = new Database(original);
 db.query('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify(task), task.id);
 db.close();
 copyFileSync(original, copy);
 const store = new FleetStore(copy, 2);
 const evidence:any = {capturedAt:new Date().toISOString(),nodeId:'node',sessionList:{ok:true,result:{version:2,source:'broker',scope:'all',selection:{scope:'all'},warnings:[],sessions:[]}}};
 return {dir,copy,store,task,evidence,close(){store.close();rmSync(dir,{recursive:true,force:true});}};
}
test('reviewer F1: invented fresh empty evidence cannot archive or release', () => {
 const f=setup(); try {
  expect(()=>f.store.archive(f.task.id,f.evidence)).toThrow();
  expect(f.store.task(f.task.id)?.phase).toBe('blocked_unknown');
  expect(f.store.task(f.task.id)?.held).toBe(true);
 } finally {f.close();}
});
test('reviewer F2: omitted row and evidence node ids cannot compare equal', () => {
 const f=setup(); try {
  const db=new Database(f.copy);const row={...f.task};delete row.nodeId;
  db.query('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify(row),row.id);db.close();
  delete f.evidence.nodeId;
  expect(()=>f.store.archive(row.id,f.evidence)).toThrow();
  expect(f.store.task(row.id)?.held).toBe(true);
 } finally {f.close();}
});
test('reviewer F3: copied old-shape DB migrates and fences pre-archive writer', () => {
 const f=setup(); try {
  expect(f.store.task(f.task.id)?.reason).toBe('retained reason');
  expect(()=>{const old=new BaseStore(f.copy,2);old.close();}).toThrow();
 } finally {f.close();}
});
