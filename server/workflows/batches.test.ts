import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BatchItem, BatchView } from "../../shared/workflows.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { batch, type BatchAccess } from "./batches.ts";
import { leadPrompt } from "./lead-sample.ts";
import { createWorkflowStore } from "./store.ts";

const cleanups:(()=>void)[]=[];
afterEach(()=>{ for(const close of cleanups.splice(0)) close(); });
const items:BatchItem[]=[
  {key:"Company",kind:"direct"},{key:"Agency",kind:"agency"},{key:"Unclear",kind:"unknown"},{key:"Blocked",kind:"excluded"},
];
const origin={kind:"routine",routineId:"daily"} as const;
function deferred(){
  let resolve!:(label:string)=>void;
  const promise=new Promise<string>(done=>{ resolve=done; });
  return {promise,resolve};
}
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"workflow-batch-"));
  const path=join(dir,"workflows.sqlite");
  let time=10000;
  const store=createWorkflowStore(path,()=>time);
  cleanups.push(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const access:BatchAccess={scope:{tenant:"personal",actor:"local",audience:{kind:"private",personKey:"local"}},
    origin,canEdit:true,botId:"bot",material:"pinned",busy:false};
  const resolve=()=>access;
  const read=()=>batch(store,resolve,"batch");
  const start=(requestId="a",slots:1|2=1)=>({requestId,fingerprint:read().fingerprint,items,slots});
  const command=(requestId:string)=>({requestId,fingerprint:read().fingerprint,batchId:read().batch!.id});
  const advance=(ms:number)=>{ time+=ms; };
  return {store,access,resolve,read,start,command,advance};
}

it("requires measured serial wait and preserves order at two slots, including out-of-order completion",async()=>{
  const f=fixture();
  const run=vi.fn(async(kind:BatchItem["kind"])=>{
    f.advance(10);
    return {direct:"keep",agency:"downrank",excluded:"exclude",unknown:"ask"}[kind];
  });
  expect(()=>batch(f.store,f.resolve,"start-batch",f.start("x",2),run)).toThrow(/changed/i);
  const input=f.start();
  const first=batch(f.store,f.resolve,"start-batch",input,run);
  expect(first).toMatchObject({canStop:true,canStart:false,batch:{slots:1,reservedUsd:0,state:"running"}});
  expect(batch(f.store,f.resolve,"start-batch",input,run)).toEqual(first);
  expect(()=>batch(f.store,f.resolve,"start-batch",{...input,items:items.slice(1)},run)).toThrow();
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("complete"));
  expect(run).toHaveBeenCalledTimes(4);
  const serial=f.read();
  expect(serial.parallel).toBe(true);
  expect(serial.batch!.runMs).toBe(40);
  expect(serial.batch!.waitMs).toBeGreaterThan(0);
  expect(()=>batch(f.store,f.resolve,"start-batch",{...input,requestId:"stale"},run)).toThrow();
  const release=deferred();
  batch(f.store,f.resolve,"start-batch",f.start("second",2),kind=>kind==="direct"?release.promise:run(kind));
  await vi.waitFor(()=>expect(f.read().batch!.rows.map(r=>r.state)).toEqual(["running","done","done","done"]));
  release.resolve("keep");
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("complete"));
  expect(f.read().batch?.rows.map(r=>r.label)).toEqual(serial.batch?.rows.map(r=>r.label));
});

it("keeps global execution at two workers and refuses competing parents for the same bot",async()=>{
  const jobs=[fixture(),fixture(),fixture()];
  const gate=deferred();
  const run=vi.fn(()=>gate.promise);
  for(const f of jobs) batch(f.store,f.resolve,"start-batch",f.start(),run);
  await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(2));
  const first=jobs[0]!;
  const other=()=>({...first.access,origin:{...origin,routineId:"second"}});
  const fingerprint=batch(first.store,other,"batch").fingerprint;
  expect(()=>batch(first.store,other,"start-batch",{requestId:"other",fingerprint,items},run)).toThrow();
  expect(jobs[2]!.read().batch?.rows.every(row=>row.state==="queued")).toBe(true);
  gate.resolve("keep");
  await vi.waitFor(()=>expect(jobs.every(f=>f.read().batch?.state==="complete")).toBe(true));
  expect(jobs.every(f=>!f.read().parallel)).toBe(true);
});

it("bounds retries of a failed classifier and ignores a duplicate retry receipt",async()=>{
  const f=fixture();
  const run=vi.fn(async()=>{throw Error("worker exited");});
  const start={...f.start(),items:items.slice(0,1)};
  batch(f.store,f.resolve,"start-batch",start,run);
  for(const key of ["first","last"]) {
    await vi.waitFor(()=>expect(f.read().canRetry).toBe(true));
    const retry=f.command(key);
    batch(f.store,f.resolve,"retry-failed",retry,run);
    batch(f.store,f.resolve,"retry-failed",retry,run);
  }
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("failed"));
  expect(f.read().canRetry).toBe(false);
  expect(run).toHaveBeenCalledTimes(3);
  expect(()=>batch(f.store,f.resolve,"retry-failed",f.command("extra"),run)).toThrow();
});

it("rejects duplicates and oversized UTF-8 inputs before any reservation",()=>{
  const f=fixture();
  for(const rows of [[items[0]!,{key:" company ",kind:"agency" as const}],Array(21).fill(items[0]),
    Array.from({length:10},(_,i)=>({key:"界".repeat(60)+i,kind:"direct" as const}))]) {
    expect(()=>batch(f.store,f.resolve,"start-batch",{...f.start(),items:rows})).toThrow();
  }
  expect(f.read().batch).toBeUndefined();
});

it("stops queued items, invalidates the running lease and never retries stopped rows",async()=>{
  const f=fixture(),gate=deferred();
  batch(f.store,f.resolve,"start-batch",f.start(),()=>gate.promise);
  await vi.waitFor(()=>expect(f.read().batch?.rows[0]?.state).toBe("running"));
  const stop=f.command("stop");
  batch(f.store,f.resolve,"stop-batch",stop);
  gate.resolve("keep");
  await new Promise(resolve=>setImmediate(resolve));
  expect(batch(f.store,f.resolve,"stop-batch",stop)).toMatchObject({canRetry:false,batch:{state:"stopped"}});
  expect(f.read().batch!.rows.every(r=>r.state==="stopped" && !r.label)).toBe(true);
  expect(()=>batch(f.store,f.resolve,"retry-failed",f.command("bad"))).toThrow();
});

it("recovers expired leases after reopening, preserving successful children and rejecting stale settlements",async()=>{
  const f=fixture(),gate=deferred();
  batch(f.store,f.resolve,"start-batch",f.start(),async kind=>kind==="direct"?"keep":gate.promise);
  await vi.waitFor(()=>expect(f.read().batch?.rows[1]?.state).toBe("running"));
  const ids=f.read().batch!.rows.map(row=>row.id);
  f.store.close();
  f.advance(600000);
  expect(f.read()).toMatchObject({canRetry:true,batch:{state:"partial"}});
  const run=vi.fn(async()=>"downrank");
  batch(f.store,f.resolve,"retry-failed",f.command("again"),run);
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("complete"));
  gate.resolve("keep");
  await new Promise(resolve=>setImmediate(resolve));
  expect(run).toHaveBeenCalledTimes(3);
  expect(f.read().batch!.rows.map(row=>row.id)).toEqual(ids);
  expect(f.read().batch!.rows[1]!.label).toBe("downrank");
});

it.each(["canEdit","material","busy"] as const)("rechecks %s before settlement and halts remaining rows",async key=>{
  const f=fixture();
  const run=vi.fn(async()=>{
    Object.assign(f.access,{[key]:key==="material"?"changed":key==="busy"});
    return "keep";
  });
  batch(f.store,f.resolve,"start-batch",f.start(),run);
  await vi.waitFor(()=>expect(run).toHaveBeenCalledTimes(1));
  Object.assign(f.access,{canEdit:true,material:"pinned",busy:false});
  expect(f.read().batch!.rows.every(row=>row.state==="stopped")).toBe(true);
});

function routes(team=false) {
  const dir=mkdtempSync(join(tmpdir(),"workflow-batch-"));
  const host=workflowState(dir,team);
  cleanups.push(()=>{host.close();rmSync(dir,{recursive:true,force:true});});
  const state={member:true,idle:true,level:"edit",person:"owner",private:false};
  const routine={id:"daily",botId:"bot",name:"Lead shortlist",prompt:leadPrompt("direct"),access:"read-and-draft",
    target:"bot",runOn:"maus",schedule:{type:"cron"},createdAt:1,updatedAt:2};
  const item={groupId:"room",threadId:"thread",state:"ready",title:"Lead shortlist",updatedAt:2,
    createdBy:{kind:"person",id:"owner"},forPerson:{key:"owner"},handoff:{phase:"review",review:true,
      target:{kind:"bot",id:"bot"},deliveries:[{at:1,by:"bot",text:"unrelated confidential content"}]}};
  const visible={everything:true,member:true,bot:()=>true,thread:()=>true,group:()=>true,hides:()=>false,
    mayChangeRoutine:()=>true,level:()=>state.level};
  const route=host.routes({
    board:{get:()=>item,onChange:()=>()=>{}},store:{bot:()=>({id:"bot"}),group:()=>({id:"room",memberIds:["bot"]}),
      groupTaskByThread:()=>({})},routines:()=>({listRoutines:()=>[routine],listRuns:()=>[],checkInProgress:()=>false}),
    reviewers:()=>state.member?[{id:state.person,visible}]:[],actor:()=>state.person,
    privateTo:()=>state.private?"owner":null,shared:()=>false,confined:()=>false,visible:()=>visible,
    home:()=>null,routineRoutes:{moveFrozen:()=>false},batchIdle:()=>state.idle,
  } as unknown as Parameters<typeof host.routes>[0]);
  const source=team?{kind:"work",groupId:"room",threadId:"thread"}:origin;
  const post=(action="batch",body:object={})=>callRoute(route,{method:"POST",path:"/api/workflows/"+action,
    auth:{kind:"loopback",desktopViewer:true,scopes:["admin"]},body:{origin:source,...body}});
  const read=async()=>{
    const response=await post();
    expect(response.status).toBe(200);
    return response.body as unknown as BatchView;
  };
  return {read,post,state,item,routine};
}

it("hides a reassigned Work delivery and blocks a stale request after a board edit",async()=>{
  const f=routes(true);
  const input={requestId:"run",fingerprint:(await f.read()).fingerprint,items};
  f.state.idle=false;
  expect((await f.read()).canStart).toBe(false);
  expect((await f.post("start-batch",input)).status).toBe(409);
  f.state.idle=true;
  f.item.updatedAt++;
  expect((await f.post("start-batch",input)).status).toBe(409);
  f.state.person="other";
  expect((await f.post()).status).toBe(404);
  f.state.person="owner";
  f.item.handoff.target.id="other";
  expect((await f.post()).status).toBe(404);
});

it.each([false,true])("runs the isolated local classifier without changing Work or returning source text (team %s)",async team=>{
  const f=routes(team),before=structuredClone(f.item);
  const initial=await f.read();
  const input={requestId:"run",fingerprint:initial.fingerprint,items};
  expect((await f.post("start-batch",{...input,reservedUsd:99})).status).toBe(422);
  expect((await f.post("start-batch",input)).status).toBe(200);
  await vi.waitFor(async()=>expect((await f.read()).batch?.state).toBe("complete"),{timeout:5000});
  expect((await f.read()).batch?.rows.map(r=>r.label)).toEqual(["keep","downrank","ask","exclude"]);
  expect(f.item).toEqual(before);
  expect(JSON.stringify(await f.read())).not.toContain("confidential");
  if(team) {
    f.state.level="view";
    expect((await f.read()).canStart).toBe(false);
    expect((await f.post("start-batch",input)).status).toBe(403);
    f.state.member=false;
    expect((await f.post()).status).toBe(404);
    f.state.member=true;
    f.state.private=true;
    expect((await f.post()).status).toBe(404);
  } else {
    f.routine.prompt=leadPrompt("keyword");
    expect((await f.post()).status).toBe(404);
  }
});

function workFixture() {
  const f=fixture();
  const scope={tenant:"team",actor:"reviewer",audience:{kind:"room",groupId:"team-room"}} as const;
  const source={kind:"work",groupId:"team-room",threadId:"team-thread"} as const;
  const access={...f.access,scope,origin:source,deliveryKey:"first"};
  const resolve=()=>access;
  const read=()=>batch(f.store,resolve,"batch");
  return {store:f.store,scope,source,resolve,read};
}

it("rolls back an unbound Work start on invalid budgets, stale versions and unsupported parallelism",async()=>{
  const f=workFixture();
  const input={requestId:"start",fingerprint:f.read().fingerprint,items};
  const oversized=Array.from({length:10},(_,i)=>({key:"界".repeat(60)+i,kind:"direct" as const}));
  for(const attempt of [{...input,items:oversized},{...input,fingerprint:"stale"},{...input,slots:2 as const}]) {
    expect(()=>batch(f.store,f.resolve,"start-batch",attempt)).toThrow();
    expect(f.store.find(f.scope,f.source)).toBeUndefined();
    expect(f.store.db.prepare("SELECT count(*) AS n FROM workflow_commands").get()).toEqual({n:0});
  }
  batch(f.store,f.resolve,"start-batch",input,async()=>"keep");
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("complete"));
  expect(f.store.find(f.scope,f.source)?.botId).toBeUndefined();
  expect(f.store.db.prepare("SELECT botId FROM workflow_batches").get()).toEqual({botId:"bot"});
  f.store.forget("team",{botId:"bot"});
  expect(f.store.find(f.scope,f.source)).toBeDefined();
  expect(f.read().batch).toBeUndefined();
});

it("lets an authorized reviewer use Work after an unrelated viewer leaves",()=>{
  const f=workFixture();
  f.store.bind({...f.scope,actor:"viewer"},f.source,{owner:"viewer"});
  f.store.forget("team",{personKey:"viewer"});
  expect(f.read().canStart).toBe(true);
});

it("purges the original reviewer's Work input after an admin retries failed items",async()=>{
  const f=workFixture();
  f.store.bind(f.scope,f.source,{owner:"admin"});
  const start={requestId:"start",fingerprint:f.read().fingerprint,items};
  batch(f.store,f.resolve,"start-batch",start,async()=>{throw Error("interrupted");});
  await vi.waitFor(()=>expect(f.read().canRetry).toBe(true));
  const admin=()=>({...f.resolve(),scope:{...f.scope,actor:"admin"}});
  const before=batch(f.store,admin,"batch");
  batch(f.store,admin,"retry-failed",{requestId:"retry",batchId:before.batch!.id,fingerprint:before.fingerprint},async()=>"keep");
  await vi.waitFor(()=>expect(f.read().batch?.state).toBe("complete"));
  expect(f.store.db.prepare("SELECT actor FROM workflow_commands WHERE requestId='retry'").get()).toEqual({actor:"admin"});
  f.store.forget("team",{personKey:"reviewer"});
  expect(batch(f.store,admin,"batch").batch).toBeUndefined();
  expect(f.store.db.prepare("SELECT count(*) AS n FROM workflow_batch_items").get()).toEqual({n:0});
});
