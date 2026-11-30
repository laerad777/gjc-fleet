import {test,expect} from 'bun:test';
import {fixture} from './archive.test';
import {FleetStore as OldStore} from '../../base/src/store';
import {Database} from 'bun:sqlite';
import {copyFileSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
test('independent: caller file cannot override live transport; digest and command bound',async()=>{
 const f=fixture(); const forged=join(f.dir,'forged.json');writeFileSync(forged,JSON.stringify(f.list));
 f.list.result.sessions=[{sessionId:'unrelated',live:true,locator:{cwd:'/prefix/'+f.task.id,worktreeRoot:'/other'}}];f.save();
 await expect(f.fleet.archive(f.task.id,{notes:JSON.parse(readFileSync(forged,'utf8'))})).rejects.toThrow();expect(f.store.task(f.task.id)?.held).toBe(true);
 f.list.result.sessions=[];f.save();await f.fleet.archive(f.task.id,{notes:{file:forged}});
 const event:any=f.store.events(f.task.id).find(e=>e.kind==='archived');
 const raw=readFileSync(join(f.dir,'response.json'),'utf8')+'\n';
 expect(JSON.stringify(event)).toContain(createHash('sha256').update(raw).digest('hex'));expect(JSON.stringify(event)).toContain('sdk.ts');expect(JSON.stringify(event)).toContain('capturedAt');expect(JSON.stringify(event)).toContain('node');
});
test('independent: actual previous writer cannot open migrated archived COPY',async()=>{
 const f=fixture();await f.archive();f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');const p=join(f.dir,'migrated-copy.sqlite');copyFileSync(f.path,p);
 expect(()=>{const old=new OldStore(p,2);old.markUnknown(f.task.id,'older writer');old.close();}).toThrow();
 const check=new Database(p,{readonly:true});try{expect(JSON.parse((check.query('SELECT data FROM tasks WHERE id=?').get(f.task.id) as any).data).phase).toBe('archived');}finally{check.close();}
});
