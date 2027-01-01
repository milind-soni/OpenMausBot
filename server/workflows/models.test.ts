import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { backgroundTextResult } from "../drivers/claude-background.ts";
import { leadPrompt } from "./lead-sample.ts";
import { afterEach, expect, it } from "vitest";
import type { ModelReport } from "../../shared/workflows.ts";
import type { ModelSelection, ProviderSnapshot } from "../contracts.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { createSideJobs, type SideJobInstance } from "../side-jobs.ts";
import { RoutineManager, type RoutineRequestCommit } from "../routines.ts";

const disposals: (() => void)[] = [];
afterEach(() => { for (const close of disposals.splice(0)) close(); });

function fixture(team=false,first="claude-sonnet-5-5",second="claude-haiku-5-5") {
  const dir=mkdtempSync(join(tmpdir(),"workflow-models-"));
  const host=workflowState(dir,team);
  disposals.push(()=>{ host.close(); rmSync(dir,{recursive:true,force:true}); });
  const state={edit:true, level:"edit", actor:"owner", blocked:"",falseKeep:false,unavailable:false, lose:false,
    invalid:false, fallback:false, retry:false, missingCost:false, cap:false, lostReceipt:false, after:()=>{}};
  const current={instanceId:"first", model:first};
  const alternative={instanceId:"second", model:second};
  const bot={id:"bot", name:"Lead",threadId:"main",modelSelection:{...current}};
  const routine={id:"lead",name:"Leads private-marker",target:"bot",botId:"bot",access:"read-and-draft",
    runOn:"maus",createdAt:1,updatedAt:2,schedule:{type:"cron"},modelSelection:undefined as ModelSelection|undefined,
    prompt:"Classify hiring leads. Keep direct employers. Downrank agencies recruiting for clients. Ask if unclear. Exclude listed accounts."};
  const calls:{model:string;prompt:string}[]=[];
  const booked:string[]=[];
  const snapshot:ProviderSnapshot={state:"available",authenticated:true,billing:"metered",version:"1"};
  const engines=[current,alternative].map(({instanceId,model},i):SideJobInstance=>({
    instanceId,driverKind:"claudeAgent",enabled:true,adapter:{capabilities:{}},models:{default:model,options:[{id:model,label:model}]},
    async generateText(prompt,options) {
      if (!options?.requireModel || options.model!==model || options.fallback) throw Error("not pinned");
      calls.push({model,prompt});
      options.onUsage?.({model:i && state.fallback ? "other" : model,input:10,output:5,
        costUsd:state.missingCost ? undefined : i ? 0.01 : 0.2});
      state.after();
      if (i && state.retry) { state.retry=false; return "invalid"; }
      if (i && state.invalid) return "invalid";
      const {examples}=JSON.parse(prompt.split("\n").at(-1)!) as {examples:string[]};
      return JSON.stringify(examples.map(text=>text.startsWith("Excluded account:") ? "exclude" :
        text.includes("for a client") ? (state.falseKeep ? i ? "keep" : "ask" : "downrank") : text.includes("unclear") ? "ask" :
        i && state.lose ? "downrank" : "keep"));
    },
  }));
  const sideJobs=createSideJobs({
    bot:()=>bot,instance:id=>engines.find(e=>e.instanceId===id),refusal:()=>undefined,
    helper:()=>({instanceId:"first"}),smallModels:{refused:()=>new Set(),remember(){}},
    modelAllowed:s=>s.instanceId!==state.blocked,
    assertWithinBudget(){if(state.cap) throw Object.assign(Error(),{code:"spend_cap",status:409,resetsAt:200});},
    book:row=>booked.push(row.instanceId),
  });
  const openScheduler=()=>new RoutineManager({file:join(dir,"routines.json"),now:()=>routine.updatedAt,
    botState:()=>"ready",createTask:()=>null,startTurn:async()=>{}});
  let scheduler=openScheduler();
  scheduler.create({botId:bot.id,name:routine.name,prompt:routine.prompt,schedule:{type:"daily",time:"09:00",weekdays:[1]}},
    undefined,routine.id);
  disposals.unshift(()=>scheduler.close());
  function restart() {
    host.close();
    scheduler.close();
    scheduler=openScheduler();
    scheduler.reconcileRoutineRequestReceipts([]);
    const loaded=scheduler.listRoutines()[0];
    routine.updatedAt=loaded.updatedAt;
    routine.modelSelection=loaded.modelSelection;
  }
  const manager={
    listRoutines:()=>[{...routine}],listRuns:()=>[],checkInProgress:()=>false,
    routineRequestReceipt:(id:string)=>scheduler.routineRequestReceipt(id),
    forgetRoutineRequestReceipt:(r:RoutineRequestCommit)=>scheduler.forgetRoutineRequestReceipt(r),
    update(id:string,body:{modelSelection:ModelSelection|null},commit:RoutineRequestCommit & {action:"update"}) {
      const saved=scheduler.update(id,body,commit)!;
      routine.modelSelection=saved.modelSelection;
      routine.updatedAt=saved.updatedAt;
      if(state.lostReceipt) throw Error("interrupted after scheduler commit");
      return {...routine};
    },
  };
  const route=host.routes({
    board:{onChange:()=>()=>{}}, store:{bot:()=>bot},routines:()=>manager,
    modelComparison:{registry:{instances:()=>engines,lastSnapshot:()=>snapshot},sideJobs,givesWay:()=>false,askedBy:()=>undefined},
    reviewers:()=>[{id:"owner",visible:{level:()=>"edit"}}],setupDriver:()=>"claudeAgent",everyBotRules:()=>"",privateTo:()=>null,home:()=>team?"owner":null,
    actor:()=>state.actor,shared:()=>false,confined:()=>false,lessonSkills:()=>[],
    visible:()=>({everything:true,mayChangeRoutine:()=>state.edit,hides:()=>false,
      thread:()=>true,group:()=>false,bot:()=>true,level:()=>state.level}),
    routineRoutes:{moveFrozen:()=>false,standIns:()=>new Map(),hiddenRoutineTarget:()=>null,ownHomeOwner:()=>true,
      routineLending:()=>false,cloudTeam:team,cloudOwnerKey:null,cloudOwnerSession:()=>false,
      teamRoutines:{bodyRefusal:()=>null,justMe:(_:unknown,body:unknown)=>body},
      routineModelChecks:{check:(selection:ModelSelection)=>({ok:!state.unavailable,selection}),bot:()=>bot,engineSwitchNeedsAsk:()=>false},
      withRoutineWriter:(_:unknown,call:()=>unknown)=>call(),phonesRoutineEdited:()=>{}},
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth={kind:"loopback",scopes:["admin"],desktopViewer:true} as const;
  const post=(body:object,action="compare-models")=>callRoute(route,{method:"POST",path:"/api/workflows/"+action,
    body:{routineId:"lead",...body},auth});
  async function preview() {
    const response=await post({});
    expect(response.status).toBe(200);
    return response.body as unknown as ModelReport;
  }
  const run=(p:ModelReport,requestId="run")=>post({alternative:p.alternative,fingerprint:p.fingerprint,requestId});
  async function compare() {
    const response=await run(await preview());
    expect(response.status).toBe(200);
    return response.body as unknown as ModelReport;
  }
  const use=(p:ModelReport,undo=false)=>post({fingerprint:p.fingerprint,requestId:undo?"undo":"apply",undo},"use-model");
  return {dir,state,routine,bot,current,alternative,snapshot,calls,booked,post,preview,run,compare,use,restart,engines};
}

it("previews without billing and runs identical synthetic batches once per confirmed pair",async()=>{
  const f=fixture();
  const preview=await f.preview();
  expect(preview).toMatchObject({caseCount:20,canRun:true,canApply:false,alternative:f.alternative});
  expect(f.calls).toHaveLength(0);
  const [a,b]=await Promise.all([f.run(preview),f.run(preview,"another")]);
  expect([a.status,b.status].sort()).toEqual([200,409]);
  const report=(a.status===200?a:b).body;
  expect(report).toMatchObject({canApply:true,recommend:true,results:[{accepted:20},{accepted:20}]});
  expect(f.calls).toHaveLength(8);
  expect(f.booked).toHaveLength(8);
  const prompts=(model:string)=>f.calls.filter(c=>c.model===model).map(c=>c.prompt);
  expect(prompts(f.current.model)).toEqual(prompts(f.alternative.model));
  for (const {prompt} of f.calls) {
    const {examples} = JSON.parse(prompt.split("\n").at(-1)!);
    expect(prompt).toContain(`Classify all ${examples.length} entries in that array`);
    expect(prompt).toContain(`exactly ${examples.length} lowercase strings`);
  }
  expect(JSON.stringify(f.calls)).not.toContain("private-marker");
  expect((await f.run(preview,a.status===200?"run":"another")).body).toEqual(report);
  expect(f.calls).toHaveLength(8);
  expect((await f.preview()).results).toEqual(report.results);
});

it.each(["lose","invalid","fallback","missingCost"] as const)("declines an unsafe or incomplete comparison (%s)",async key=>{
  const f=fixture();
  f.state[key]=true;
  const report=await f.compare();
  expect(report).toMatchObject({canApply:false,recommend:false});
  if(key==="invalid") expect(report.results?.[1]).toMatchObject({accepted:0,perAcceptedUsd:null});
  if(key==="fallback") {
    expect(report.results?.[1].actualModel).toBe("other");
    expect(f.calls).toHaveLength(2);
  }
  if(key==="missingCost") expect(report.results?.[1].costUsd).toBeNull();
  expect((await f.use(report)).status).toBe(409);
});

it("counts the discarded attempt and never converts a subscription to per-acceptance dollars",async()=>{
  const f=fixture();
  f.state.retry=true;
  const report=await f.compare();
  expect(report.results?.[1]).toMatchObject({accepted:20,failures:1,retries:1,tokens:75,costUsd:0.05,perAcceptedUsd:0.0025});
  const sub=fixture();
  sub.snapshot.billing="subscription";
  const plan=await sub.compare();
  expect(plan).toMatchObject({estimatedUsd:null,recommend:false});
  expect(plan.results?.[1]).toMatchObject({costUsd:null,perAcceptedUsd:null,tokens:60});
});

it("rejects unapproved or stale selections and rechecks editor access before another call",async()=>{
  const f=fixture(true);
  const preview=await f.preview();
  expect((await f.post({alternative:{...preview.alternative,model:"unknown"}})).status).toBe(409);
  expect((await f.post({fingerprint:preview.fingerprint})).status).toBe(422);
  f.state.blocked="second";
  expect((await f.run(preview)).status).toBe(409);
  f.state.blocked="";
  f.state.level="chat";
  expect((await f.run(preview)).status).toBe(403);
  f.state.level="edit";
  f.state.actor="admin";
  expect((await f.post({})).status).toBe(404);
  f.state.actor="owner";
  expect(f.calls).toHaveLength(0);
  f.state.after=()=>{f.state.edit=false;};
  expect((await f.run(preview)).status).toBe(403);
  expect(f.calls).toHaveLength(1);
});

it("requires the current policy, version and a fresh lead classification routine",async()=>{
  const f=fixture();
  const report=await f.compare();
  f.snapshot.version="2";
  expect((await f.use(report)).status).toBe(409);
  f.snapshot.version="1";
  f.state.unavailable=true;
  expect((await f.use(report)).status).not.toBe(200);
  f.state.unavailable=false;
  f.routine.prompt="Send new leads a welcome email";
  expect((await f.post({})).status).not.toBe(200);
  expect(f.routine.modelSelection).toBeUndefined();
});

it("propagates a blocked budget and never tries another provider",async()=>{
  const f=fixture();
  f.state.cap=true;
  expect(await f.run(await f.preview())).toMatchObject({status:409,body:{code:"spend_cap"}});
  expect(f.calls).toHaveLength(0);
});

it("recovers a model receipt after startup pruning and undoes only this routine",async()=>{
  const f=fixture();
  const report=await f.compare();
  f.state.lostReceipt=true;
  expect((await f.use(report)).status).toBe(503);
  f.state.lostReceipt=false;
  f.restart();
  const applied=await f.use(report);
  expect(applied).toMatchObject({status:200,body:{canUndo:true,override:f.alternative}});
  expect(f.routine.updatedAt).toBe(3);
  expect(f.routine.modelSelection).toEqual(f.alternative);
  expect(f.bot.modelSelection).toEqual(f.current);
  const view=await f.preview();
  expect(view.canUndo).toBe(true);
  expect(await f.use(view,true)).toMatchObject({status:200,body:{override:null,canUndo:false}});
  expect(f.routine.modelSelection).toBeUndefined();
  expect(f.bot.modelSelection).toEqual(f.current);
  expect((await f.use(report)).status).toBe(409);
  expect(f.routine.updatedAt).toBe(4);
});

it.each(["Classify sales leads. Reply keep, downrank, ask or exclude.",
  "Classify hiring leads. Keep all agency jobs. Downrank direct employers. Ask or exclude.",
  "Classify hiring leads. Reply yes or no."])("doesn't apply a direct-employer rubric to %s",async prompt=>{
  const f=fixture();
  f.routine.prompt=prompt;
  expect((await f.post({})).status).toBe(404);
  expect(f.calls).toHaveLength(0);
});

it("checks the actual version, rejects stale undo and restores an existing effort override",async()=>{
  const f=fixture();
  f.routine.modelSelection={...f.current,effort:"medium"};
  const result=await f.compare();
  expect(result.results?.[1].version).toBe("1");
  const response=await f.use(result);
  expect(response.body.canUndo).toBe(true);
  const applied=await f.preview();
  f.routine.updatedAt++;
  expect((await f.use(applied,true)).status).toBe(409);
  f.routine.updatedAt--;
  expect(await f.use(applied,true)).toMatchObject({status:200,body:{override:{...f.current,effort:"medium"}}});
  expect(f.routine.modelSelection).toEqual({...f.current,effort:"medium"});
});

it("invalidates a matching report on policy loss before apply or undo",async()=>{
  const f=fixture();
  const result=await f.compare();
  f.state.blocked="second";
  expect((await f.use(result)).status).toBe(409);
  f.state.blocked="";
  expect((await f.use(result)).status).toBe(200);
  const next=await f.preview();
  f.state.blocked="first";
  expect((await f.use(next,true)).status).toBe(409);
  expect(f.routine.modelSelection).toEqual(f.alternative);
});

it("resets sampling on the installed direct-employer routine and advances its revision",async()=>{
  const f=fixture();
  f.routine.prompt=leadPrompt("direct");
  const report=await f.compare();
  const db=new DatabaseSync(join(f.dir,"workflows.sqlite"));
  try {
    db.exec(`INSERT INTO workflow_review_policy(workflowId,stepId,material,cohort,version,auditRate)
      SELECT id,'classification','old','prior',1,0.2 FROM workflows`);
    expect((await f.use(report)).status).toBe(200);
    expect(db.prepare("SELECT auditRate,version FROM workflow_review_policy").get()).toEqual({auditRate:null,version:2});
    expect(db.prepare("SELECT revision FROM workflows").get()).toEqual({revision:2});
  } finally {db.close();}
});

it("doesn't treat missing or mixed CLI usage as proof of the requested model",()=>{
  for(const modelUsage of [undefined,{first:{},second:{}}]) {
    const seen:boolean[]=[];
    backgroundTextResult({result:{modelUsage,result:"ok"},messages:[],stderr:"",code:0},
      "first",usage=>seen.push(!!usage.modelUnconfirmed),true);
    expect(seen).toEqual([true]);
  }
});

it("refuses custom constraints, other scope facts, and an active workflow rule",async()=>{
  const f=fixture();
  const original=f.routine.prompt;
  for(const prompt of [original+" Only consider banks.",leadPrompt("direct")+"\nUse a different policy."]) {
    f.routine.prompt=prompt;
    expect((await f.post({})).status).toBe(404);
  }
  f.routine.prompt=original;
  f.routine.name="Hiring eligibility policy";
  expect((await f.post({})).status).toBe(404);
  f.routine.name="Leads";
  const report=await f.compare();
  const db=new DatabaseSync(join(f.dir,"workflows.sqlite"));
  try {
    db.exec(`INSERT INTO workflow_rules(workflowId,revision,lessonId,draft,botId,previousRevision)
      SELECT id,revision,'active','{"doThis":"Keep only banks."}',botId,1 FROM workflows`);
    expect((await f.use(report)).status).toBe(409);
    expect((await f.post({})).status).toBe(409);
    expect(f.routine.modelSelection).toBeUndefined();
  } finally {db.close();}
});

it.each(["auto","claude-opus-5","claude-sonnet-latest","latest","unknown","claude-haiku-5-5-latest"])(
  "doesn't accept %s as an identified release even with the CLI version",async model=>{
    const f=fixture(false,"claude-sonnet-5-5",model);
    expect((await f.preview()).canRun).toBe(false);
    const other=fixture(false,model);
    expect((await other.post({})).status).toBe(409);
  });

it("refuses any false keep even if the baseline missed that lead too",async()=>{
  const f=fixture();
  f.state.falseKeep=true;
  expect(await f.compare()).toMatchObject({canApply:false,recommend:false});
});

it.each(["routine","provider"])("retires a recovered write superseded by a later %s change",async key=>{
  const f=fixture();
  const report=await f.compare();
  const db=new DatabaseSync(join(f.dir,"workflows.sqlite"));
  try {
    db.exec(`INSERT INTO workflow_review_policy(workflowId,stepId,material,cohort,version,auditRate)
      SELECT id,'classification','old','prior',1,0.2 FROM workflows`);
    f.state.lostReceipt=true;
    expect((await f.use(report)).status).toBe(503);
    f.state.lostReceipt=false;
    if(key==="routine") f.routine.updatedAt++;
    else f.snapshot.version="2";
    expect(await f.preview()).toMatchObject({canUndo:false,canRun:true});
    expect(db.prepare("SELECT auditRate FROM workflow_review_policy").get()).toEqual({auditRate:null});
    expect(db.prepare("SELECT status FROM workflow_commands WHERE operation='use-model'").get()).toEqual({status:"complete"});
    expect((await f.use(report)).status).toBe(409);
    expect(f.routine.modelSelection).toEqual(f.alternative);
  } finally {db.close();}
});

it("benchmarks private Codex jobs on fixed examples without granting a model change",async()=>{
  const f=fixture(true,"gpt-5.1","gpt-5.2");
  const engine=f.engines[0];
  Object.assign(engine,{driverKind:"codex"});
  Object.assign(f.routine,{access:undefined,sameConversation:true,schedule:{type:"daily"}});
  expect((await f.post({})).status).not.toBe(200);
  engine.generateComparisonText=(prompt,options)=>{
    const selected=f.engines.find(e=>e.models.default===options?.model);
    if(!selected?.generateText) throw Error("Unexpected model");
    return selected.generateText(prompt,options);
  };
  engine.models.options.push({id:"gpt-5.2",label:"Second"});
  const report=await f.compare();
  expect(report).toMatchObject({canApply:false,recommend:false,results:[{accepted:20},{accepted:20}]});
  expect(report.reason).toContain("Model switching is disabled");
  expect(f.calls.filter(call=>call.model==="gpt-5.1")).toHaveLength(4);
  expect(f.calls.filter(call=>call.model==="gpt-5.2")).toHaveLength(4);
  expect((await f.use(report)).status).not.toBe(200);
  expect(f.routine.modelSelection).toBeUndefined();
  f.routine.prompt+=" Check private files.";
  expect((await f.post({})).status).toBe(404);
});
