import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, symlinkSync, linkSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { writeMetadata, readMetadata, METADATA_LIMITS, withMetadataLock } from './discovery-metadata-store.ts';
const create = () => { const root = mkdtempSync(join(tmpdir(), 'metadata-quota-')); const dir=join(root, 'a'.repeat(64)); return {root,dir,path:join(dir,'b'.repeat(64)+'.json')}; };
describe('bounded discovery metadata admission', () => {
  it('reuses stable files and enforces the catalog generation bound without deleting bindings/inflight snapshots', () => {
    const {dir,path}=create(); writeMetadata(path, {tools:[]});
    const binding=join(dir,'native-session.json'); writeMetadata(binding,{sessionHash:'active'});
    for(let i=0;i<200;i++)writeMetadata(path,{tools:[]});
    for(let i=0;i<METADATA_LIMITS.generationsPerSession;i++)writeMetadata(join(dir,i.toString(16).padStart(64,'0')+'.catalog.json'),{manifests:[],active:true});
    const before=readdirSync(dir);expect(()=>writeMetadata(join(dir,'f'.repeat(64)+'.catalog.json'),{})).toThrow(/quota/);
    expect(readdirSync(dir)).toEqual(before);expect(readMetadata(binding)).toEqual({sessionHash:'active'});
  });
  it('bounds total bytes and preserves all accepted files on failure', () => {
    const {dir}=create();const value='x'.repeat(2*1024*1024);
    let accepted=0;let refused=false;
    for(let i=0;i<40;i++){try{writeMetadata(join(dir,i.toString(16).padStart(64,'0')+'.json'),{value});accepted++;}catch(e){expect(String(e)).toContain('quota');refused=true;break;}}
    expect(refused).toBe(true);expect(accepted).toBeLessThan(32);expect(readdirSync(dir)).toHaveLength(accepted);
  });
  it('refuses corrupt metadata, symlinks, hard-link ambiguity and busy writers without following or sweeping unrelated data', () => {
    const {root,dir,path}=create();writeMetadata(path,{});const outside=join(root,'human.txt');writeFileSync(outside,'untouched');
    writeFileSync(path,'{bad');expect(()=>readMetadata(path)).toThrow(/Corrupt/);
    symlinkSync(outside,join(dir,'e'.repeat(64)+'.json'));expect(()=>writeMetadata(path,{})).toThrow(/Unsafe/);
    expect(readFileSync(outside,'utf8')).toBe('untouched');expect(()=>withMetadataLock(path,()=>writeMetadata(path,{}))).toThrow(/busy/);
  });
  it('serializes concurrent actual server-process writers and atomically preserves every committed value', async () => {
    const {dir,path}=create();writeMetadata(path,{});
    const module=resolve('server/discovery-metadata-store.ts');
    const run=(index:number)=>new Promise<number|null>((resolve,reject)=>{
      const code=`import {writeMetadata} from ${JSON.stringify(module)}; for(let i=0;i<16;i++)writeMetadata(${JSON.stringify(join(dir,'c'.repeat(64)+'.json'))},{writer:${index},index:i,padding:'x'.repeat(1000)});`;
      const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code],{stdio:['ignore','ignore','pipe']});let err='';child.stderr.on('data',x=>err+=x);child.on('error',reject);child.on('exit',c=>c===0?resolve(c):reject(Error(err)));
    });
    expect(await Promise.all([run(1),run(2),run(3)])).toEqual([0,0,0]);
    expect(readMetadata(join(dir,'c'.repeat(64)+'.json'))).toMatchObject({index:15});
  });
});
it('bounds session directories too, refusing new namespaces before creating them', () => {
  const {root}=create();
  for(let i=0;i<METADATA_LIMITS.sessions;i++)writeMetadata(join(root,i.toString(16).padStart(64,'0'),'native-session.json'),{sessionHash:'fixture'});
  const before=readdirSync(root);
  expect(()=>writeMetadata(join(root,'f'.repeat(64),'native-session.json'),{})).toThrow(/quota/);
  expect(readdirSync(root)).toEqual(before);
});

it('refuses hard-linked metadata without changing either link', () => {
 const {root,dir,path}=create();writeMetadata(path,{active:true});
 linkSync(path,join(root,'external-link'));
 expect(()=>writeMetadata(join(dir,'d'.repeat(64)+'.json'),{})).toThrow(/Unsafe/);
 expect(()=>readMetadata(path)).toThrow(/Corrupt/);
 expect(JSON.parse(readFileSync(path,'utf8'))).toEqual({active:true});
});
it('refuses file-count saturation on restart without removing or rewriting a committed file', () => {
 const {dir,path}=create();writeMetadata(path,{active:true});
 for(let i=0;i<METADATA_LIMITS.files-1;i++)writeFileSync(join(dir,i.toString(16).padStart(64,'0')+'.json'),'{}');
 const before=readFileSync(path,'utf8');
 expect(()=>writeMetadata(path,{active:false})).toThrow(/quota/);
 expect(readFileSync(path,'utf8')).toBe(before);expect(readdirSync(dir)).toHaveLength(METADATA_LIMITS.files);
});
