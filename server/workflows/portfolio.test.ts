import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutomationFile } from "../automation-storage.ts";
import { workflowState } from "../host/workflows.ts";
import { createRoutineRoutes, type RoutineRouteDeps } from "../routes/routines.ts";
import { callRoute } from "../routes/call-route.ts";
import { RoutineManager, type RoutineRun } from "../routines.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { readOutcomes, reconcile, recordOutcome } from "./outcomes.ts";
import { createWorkflowStore, type WorkflowScope } from "./store.ts";
import { keepWeekly, merge, previewMerge, toggleWeekly, weeklyReview, type PortfolioAccess, type PortfolioSource } from "./portfolio.ts";

const now = Date.UTC(2026,8,15,12), day = 86400000;
const scope:WorkflowScope = {tenant:"team",actor:"a",audience:{kind:"private",personKey:"a"}};
let dir:string, manager:RoutineManager, access:PortfolioAccess, clock:number;
beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),"weekly-"));
  clock=now-10*day;
  manager=new RoutineManager({file:join(dir,"routines.json"),now:()=>clock,botState:()=>"ready",
    startTurn:async()=>{},createTask:()=>({threadId:"test"})});
  access={tenant:scope.tenant,actor:scope.actor,store:createWorkflowStore(join(dir,"workflows.sqlite"),()=>now),
    jobs:[],usage:[],manager,update:(routine,enabled,request)=>manager.update(routine.id,{enabled},request)};
});
afterEach(()=>{
  vi.restoreAllMocks();
  access.store.close();
  rmSync(dir,{recursive:true,force:true});
});
function add(name:string, verdict?:"accepted"|"rejected"|"changes", audience=scope.audience) {
  clock=now-10*day;
  const routine=manager.create({name,prompt:"Draft the quarterly report",botId:"bot",sameConversation:false,
    schedule:{type:"daily",time:"10:00",weekdays:[0,1,2,3,4,5,6]}});
  const current={...scope,audience};
  const binding=access.store.bind(current,{kind:"routine",routineId:routine.id},{owner:"a",botId:"bot"});
  const runs:RoutineRun[]=Array.from({length:4},(_,i)=>{
    const at=now-(i+1)*day;
    return {id:routine.id+i,routineId:routine.id,botId:"bot",routineName:name,routineRevision:routine.updatedAt,
      scheduledFor:at,createdAt:at,finishedAt:at,status:"completed",manual:false,target:"bot",runOn:routine.runOn};
  });
  reconcile(access.store,current,binding,{kind:"routine",runs});
  if (verdict) for(const result of readOutcomes(access.store,current,binding).results) {
    recordOutcome(access.store,current,binding,{requestId:result.id,expectedRevision:1,
      input:{resultId:result.id,version:1,verdict,activeMs:60000}});
  }
  const job:PortfolioSource={scope:current,routine,binding,runs,owner:"Alex",canEdit:true,department:"d",sources:[]};
  access.jobs.push(job);
  clock=now;
  return job;
}
function view() {
  for (const job of access.jobs) job.routine=manager.routineById(job.routine.id)!;
  return weeklyReview(access,now-7*day);
}
function pair(){
  const a=add("Daily","accepted"), b=add("Daily","rejected");
  const input={keepId:a.routine.id,pauseId:b.routine.id};
  expect(view().pairs).toMatchObject([input]);
  const preview=previewMerge(access,input);
  expect(preview.allowed).toBe(true);
  return {...input,fingerprint:preview.fingerprint,requestId:"merge"};
}
it("distinguishes a quiet check, missing reviews, infrequent schedules and rejected work",()=>{
  const monitor=add("Watcher"), unknown=add("No reviews"), occasional=add("Holiday"), waste=add("Draft","rejected");
  monitor.runs[0]!.report={state:"quiet"};
  occasional.routine.schedule={type:"once",at:now+day};
  expect(weeklyReview(access,now-7*day)).toMatchObject({jobs:[
    {status:"monitor",accepted:0},{status:"unknown",reviewed:0},{status:"seasonal"},{status:"review",reviewed:4,activeMs:240000}
  ],pairs:[]});
  const command={id:waste.routine.id,expectedRevision:waste.routine.updatedAt,requestId:"keep"};
  expect(keepWeekly(access,command)).toEqual({ok:true});
  expect(keepWeekly(access,command)).toEqual({ok:true});
  expect(view().jobs.find(job=>job.id===waste.routine.id)?.status).not.toBe("review");
  expect(unknown.routine.enabled).toBe(true);
});
it("does not combine scopes, unreviewed cycles, changed definitions or busy jobs",()=>{
  const a=add("Private","rejected");
  add("Room","rejected",{kind:"room",groupId:"room"});
  const b=add("Similar","rejected");
  b.runs[0]!.manual=true;
  expect(view().pairs).toEqual([]);
  b.runs[0]!.manual=false;
  b.routine.prompt+=" with extra sources";
  expect(weeklyReview(access,now-7*day).pairs).toEqual([]);
  a.runs[0]!.status="running";
  expect(view().pairs).toEqual([]);
});
it("allocates each priced trace once and reflects a reversed review",()=>{
  const a=add("Primary","accepted"), b=add("Copy");
  const row:UsageRow={at:new Date(now-day).toISOString(),botId:"bot",botName:"",threadId:"parent",instanceId:"s",
    driverKind:"",model:"m",input:1,output:1,turnId:"turn",billing:"metered",costUsd:1,
    trigger:{kind:"routine",runId:a.runs[0]!.id,routineId:a.routine.id}};
  const child:UsageRow={...row,threadId:"child",parent:{threadId:"parent",turnId:"turn"},costUsd:2,
    trigger:{kind:"routine",runId:b.runs[0]!.id,routineId:b.routine.id}};
  access.usage=[child,row,row];
  const result=readOutcomes(access.store,scope,a.binding).results[0]!;
  recordOutcome(access.store,scope,a.binding,{requestId:"undo",expectedRevision:1,input:{resultId:result.id,version:1,verdict:"reversed"}});
  expect(view().jobs).toMatchObject([{costUsd:3,accepted:3,reviewed:3},{costUsd:null}]);
});
it("keeps both schedules intact on write failure and rejects stale confirmation",()=>{
  const command=pair(), originals=manager.listRoutines();
  const update=vi.spyOn(access,"update");
  vi.spyOn(AutomationFile.prototype,"write").mockImplementationOnce(()=>{throw new Error("Disk full")});
  expect(()=>merge(access,command)).toThrow();
  expect(manager.listRoutines()).toEqual(originals);
  manager.update(command.keepId,{name:"Changed"});
  view();
  expect(()=>merge(access,{...command,requestId:"again"})).toThrow(expect.objectContaining({status:409}));
  expect(update).toHaveBeenCalledTimes(1);
});
it("pauses only the redundant schedule, retains history, replays once and refuses undo after edits",()=>{
  const command=pair(), original=manager.routineById(command.keepId);
  const receipt=merge(access,command);
  expect(manager.routineById(command.keepId)).toEqual(original);
  expect(view()).toMatchObject({jobs:[{enabled:true,runs:4},{enabled:false,runs:4}],undos:[receipt]});
  expect(merge(access,command)).toEqual(receipt);
  manager.update(command.pauseId,{name:"Edited"});
  expect(view().undos).toEqual([]);
  expect(()=>merge(access,{requestId:"undo",undoId:receipt.id})).toThrow(expect.objectContaining({status:409}));
  expect(manager.routineById(command.pauseId)?.enabled).toBe(false);
});
it("recovers a committed pause after an interrupted receipt and undoes exactly once",()=>{
  const command=pair();
  vi.spyOn(access.store,"completeEffect").mockImplementationOnce(()=>{throw new Error("Crash")});
  expect(()=>merge(access,command)).toThrow();
  access.store.close();
  manager.reconcileRoutineRequestReceipts([]);
  const after=view();
  expect(after.undos).toHaveLength(1);
  const undo={requestId:"restore",undoId:after.undos[0]!.id};
  expect(merge(access,undo).undone).toBe(true);
  expect(view()).toMatchObject({jobs:[{enabled:true},{enabled:true}],undos:[]});
  expect(merge(access,undo).undone).toBe(true);
});
it("says that a schedule whose app is signed out needs a look, and never offers it for a pause meanwhile",()=>{
  const job=add("Inbox","rejected"), id=job.routine.id;
  expect(view().jobs).toMatchObject([{status:"review",blockers:[]}]);
  manager.setSignedOut(id,{app:"gmail",name:"Gmail"});
  expect(view().jobs).toMatchObject([{status:"unknown",blockers:["Check sources or access"],canEdit:true}]);
  manager.clearSignedOut(id, "gmail", true);
  expect(view().jobs).toMatchObject([{status:"review",blockers:[]}]);
});
it("turns a schedule on again though its app was signed out while it was off",()=>{
  const job=add("Inbox","rejected"), id=job.routine.id;
  toggleWeekly(access,id,job.routine.updatedAt,false);
  const revision=view().jobs[0]!.resumeRevision!;
  expect(revision).toBe(manager.routineById(id)!.updatedAt);
  manager.setSignedOut(id,{app:"gmail",name:"Gmail"});
  expect(view().jobs[0]!.resumeRevision).toBe(revision);
  expect(toggleWeekly(access,id,revision,true)).toMatchObject({enabled:true});
});
function teamFixture(){
  const a=add("Personal draft","changes"), b=add("Personal draft","changes");
  const room=add("Room draft","accepted",{kind:"room",groupId:"room"});
  vi.spyOn(manager,"listRuns").mockImplementation(()=>[...a.runs,...b.runs,...room.runs]);
  vi.spyOn(manager,"listRoutines").mockImplementation(()=>[manager.routineById(a.routine.id)!,manager.routineById(b.routine.id)!,
    {...manager.routineById(room.routine.id)!,groupId:"room",target:"room-goal"}]);
  vi.spyOn(Date,"now").mockReturnValue(now);
  const state=workflowState(dir,true);
  const permission={actor:"a",editable:true,manages:true,pending:false};
  const visible={everything:true,hides:()=>false,thread:()=>true,bot:()=>true,group:()=>true,
    level:()=>permission.editable?"edit":"view",mayChangeRoutine:()=>true};
  const routineRoutes={
      visibleFor:()=>visible,routines:()=>manager,weeklyChange:state.weeklyChange,
      moveFrozen:()=>false,hiddenRoutineTarget:()=>null,standIns:()=>new Map(),ownHomeOwner:()=>true,
      teamRoutines:{bodyRefusal:()=>null,justMe:(_:unknown,body:unknown)=>body},routineLending:()=>false,
      cloudOwnerSession:()=>false,withRoutineWriter:(_:string,run:()=>void)=>run(),phonesRoutineEdited:()=>{},
  } as unknown as RoutineRouteDeps;
  const route=state.routes({
    routines:()=>manager,actor:()=>permission.actor,visible:()=>visible,home:(r:{groupId?:string})=>r.groupId?null:"a",
    reviewers:()=>["a","admin"].map(id=>({id,name:id,visible})),managesGroup:()=>permission.manages,
    store:{bot:()=>({id:"bot",name:"Helper"}),group:()=>({id:"room",memberIds:["bot"]})},
    confined:()=>false,privateTo:()=>null,shared:()=>false,
    jobMemory:{enabled:()=>false},board:{onChange:()=>{},list:()=>permission.pending?[{threadId:"work",state:"ready"}]:[]},
    routineRoutes,
  } as unknown as Parameters<typeof state.routes>[0]);
  const patch=(job:PortfolioSource,enabled:boolean,expectedRevision=job.routine.updatedAt)=>
    callRoute(createRoutineRoutes(routineRoutes),{method:"PATCH",path:"/api/routines/"+job.routine.id,
      auth:{kind:"loopback",desktopViewer:true,scopes:["client"]},body:{enabled,expectedRevision}});
  const call=(path:string,body?:unknown)=>callRoute(route,{method:body?"POST":"GET",path:"/api/workflows/"+path,
    auth:{kind:"loopback",desktopViewer:true,scopes:["client"]},body});
  return {a,b,room,call,patch,state,permission};
}
it("rechecks private ownership and actor eligibility at every route, including replay",async()=>{
  const {a,b,call,state,permission}=teamFixture();
  try {
    expect((await call("weekly")).body).toMatchObject({jobs:[
      {name:"Personal draft",canEdit:true,status:"review"},{name:"Personal draft"},{name:"Room draft"}]});
    const input={keepId:b.routine.id,pauseId:a.routine.id};
    expect((await call("preview-merge",{...input,actor:"a"})).status).toBe(422);
    const preview=await call("preview-merge",input);
    expect(preview.body.allowed).toBe(true);
    const apply={...input,requestId:"request",fingerprint:preview.body.fingerprint};
    permission.editable=false;
    expect((await call("merge",apply)).status).toBe(403);
    permission.editable=true;
    expect((await call("merge",apply)).status).toBe(200);
    expect(manager.routineById(input.pauseId)?.enabled).toBe(false);
    permission.actor="admin";
    expect((await call("weekly")).body).toMatchObject({jobs:[{name:"Room draft",canEdit:false}],pairs:[],undos:[]});
    expect((await call("merge",apply)).status).toBe(404);
    permission.actor="departed";
    expect((await call("weekly")).status).toBe(404);
  } finally {state.close();}
});

it("keeps evicted results and verdicts while showing only the current visible runs",async()=>{
  const {a,b,call,state}=teamFixture();
  try {
    const removed=a.runs.pop()!;
    expect((await call("weekly")).body.jobs).toMatchObject([{runs:3,reviewed:3},{},{}]);
    await call("preview-merge",{keepId:b.routine.id,pauseId:a.routine.id});
    expect(readOutcomes(access.store,scope,a.binding).results.find(row=>row.runId===removed.id))
      .toMatchObject({verdict:"changes",activeMs:60000});
  } finally {state.close();}
});

it("makes conditional PATCH recheck membership, room ownership, pending work and reports",async()=>{
  const {room,patch,state,permission,call}=teamFixture();
  try {
    permission.actor="admin";
    expect((await patch(room,false)).status).toBe(403);
    permission.actor="departed";
    expect((await patch(room,false)).status).toBe(404);
    permission.actor="a";
    permission.manages=false;
    expect((await patch(room,false)).status).toBe(403);
    permission.manages=true;
    permission.editable=false;
    expect((await patch(room,false)).status).toBe(403);
    permission.editable=true;
    permission.pending=true;
    expect((await patch(room,false)).status).toBe(409);
    permission.pending=false;
    room.runs[0]!.report={state:"pending"};
    expect((await patch(room,false)).status).toBe(409);
    delete room.runs[0]!.report;
    expect(manager.routineById(room.routine.id)?.enabled).toBe(true);
    const paused=await patch(room,false);
    expect(paused.status).toBe(200);
    expect((await patch(room,true)).status).toBe(409);
    const version=manager.routineById(room.routine.id)!.updatedAt;
    state.close();
    expect((await call("weekly")).body.jobs).toMatchObject([{},{},{resumeRevision:version}]);
    permission.manages=false;
    expect((await patch(room,true,version)).status).toBe(403);
    permission.manages=true;
    expect((await patch(room,true,version)).status).toBe(200);
  } finally {state.close();}
});

it("rejects different prompt headers and any missing, denied, partial or ungraded cycles",()=>{
  const a=add("London","changes"), b=add("Paris","changes");
  expect(view().pairs).toEqual([]);
  b.routine.name=a.routine.name;
  const weekly=()=>weeklyReview(access,now-7*day).pairs;
  expect(weekly()).toHaveLength(1);
  const extra={...b.runs[0]!,id:"extra",createdAt:now-5000,finishedAt:now-5000,scheduledFor:now-5000};
  b.runs.push(extra);
  for (const status of ["missed","completed"] as const) {
    extra.status=status;
    reconcile(access.store,scope,b.binding,{kind:"routine",runs:b.runs});
    expect(weekly()).toEqual([]);
  }
  b.runs.pop();
  expect(weekly()).toEqual([]);
  access.store.db.prepare("DELETE FROM workflow_results WHERE runId='extra'").run();
  expect(weekly()).toHaveLength(1);
  b.runs[1]!.denials=["denied"];
  expect(weekly()).toEqual([]);
  delete b.runs[1]!.denials;
  b.runs[1]!.partial=true;
  expect(weekly()).toEqual([]);
});

it("keeps a week with missing accepted evidence or an interrupted run out of retirement suggestions",()=>{
  const a=add("Report","rejected");
  const extra={...a.runs[0]!,id:"extra",createdAt:now-5000,finishedAt:now-5000,scheduledFor:now-5000};
  a.runs.push({...extra,status:"missed"});
  expect(view().jobs[0]?.status).toBe("unknown");
  a.runs.pop();
  reconcile(access.store,scope,a.binding,{kind:"routine",runs:[extra],partial:true});
  const row=readOutcomes(access.store,scope,a.binding).results[0]!;
  recordOutcome(access.store,scope,a.binding,{requestId:"extra",expectedRevision:1,
    input:{resultId:row.id,version:1,verdict:"accepted"}});
  expect(view().jobs[0]).toMatchObject({status:"unknown",accepted:0,reviewed:4});
});

it("allows a fully reviewed week after 90-day retention removed old history",()=>{
  const a=add("Report","rejected");
  add("Report","rejected");
  const old={...a.runs[0]!,id:"old",createdAt:now-100*day,finishedAt:now-100*day,scheduledFor:now-100*day};
  reconcile(access.store,scope,a.binding,{kind:"routine",runs:[old,...a.runs]});
  expect(readOutcomes(access.store,scope,a.binding).summary.hasGaps).toBe(true);
  expect(view().pairs).toHaveLength(1);
});

it("recovers standalone pause and lets the owner retry a failed resume after reconnect",()=>{
  const a=add("Weekly","changes"), id=a.routine.id;
  vi.spyOn(access.store,"completeEffect").mockImplementationOnce(()=>{throw new Error("Crash")});
  expect(()=>toggleWeekly(access,id,a.routine.updatedAt,false)).toThrow();
  const paused=manager.routineById(id)!.updatedAt;
  access.store.close();
  manager.reconcileRoutineRequestReceipts([]);
  expect(view().jobs[0]?.resumeRevision).toBe(paused);
  vi.spyOn(AutomationFile.prototype,"write").mockImplementationOnce(()=>{throw new Error("Disk full")});
  expect(()=>toggleWeekly(access,id,paused,true)).toThrow();
  expect(view().jobs[0]?.resumeRevision).toBe(paused);
  expect(toggleWeekly(access,id,paused,true).enabled).toBe(true);
  expect(view().jobs[0]?.resumeRevision).toBeUndefined();
});
it("requires four distinct scheduled cycles for each duplicate even with four completed reviews",()=>{
  const a=add("Shortlist","changes"), b=add("Shortlist","changes");
  const last=b.runs[3]!;
  const fourth=last.scheduledFor;
  last.scheduledFor=b.runs[2]!.scheduledFor;
  expect(view().pairs).toEqual([]);
  expect(view().jobs[1].status).not.toBe("review");
  last.scheduledFor=fourth;
  expect(view().pairs).toMatchObject([{keepId:a.routine.id,pauseId:b.routine.id}]);
  expect(view().jobs[1]).toMatchObject({status:"review",reviewed:4,accepted:0});
});
