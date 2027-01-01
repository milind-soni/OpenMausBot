import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AuthorityResult, JobContext, SourceChange } from "../../shared/workflows.ts";
import { layerId, roomAudience } from "../audience.ts";
import { createBoard } from "../board/host.ts";
import { workflowState } from "../host/workflows.ts";
import { reviewSource } from "../host/workflow-review.ts";
import type { BotRecord } from "../store.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { createTeamMemorySaves } from "../host/team-memory-saves.ts";
import { readMemoryDoc, writeMemoryDoc } from "../memory-store.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowRoutes } from "../routes/workflows.ts";
import { ensureSections, writeSectionContext } from "../section-context.ts";
import { TeamMemory } from "../team-memory.ts";
import { workspaceDir } from "../workspace.ts";
import type { MemoryAccess } from "./context-facts.ts";
import { prepareExecution } from "./evidence.ts";
import { createWorkflowStore, type WorkflowScope } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(team = false) {
  const dir = mkdtempSync(join(tmpdir(),"authority-"));
  let now = Date.now()+30_000;
  const store = createWorkflowStore(join(dir,"workflows.sqlite"),()=>now);
  const botId = randomUUID(), section = randomUUID();
  const layer = team ? layerId(botId,roomAudience("room")) : botId;
  const teamMemory = new TeamMemory(join(dir,"team-memory.json"));
  const memory:MemoryAccess = {botId, section, team, admin:true, enabled:true, teamMemory,
    title:"Quote", saves:createTeamMemorySaves({dataDir:dir}),guard:write=>write()};
  const scope: WorkflowScope = {tenant:"here",actor:"editor",audience:team ?
    {kind:"room",groupId:"room"} : {kind:"private",personKey:"editor"}};
  const binding = store.bind(scope,{kind:"routine",routineId:"one"},{owner:"editor",botId});
  const access = {scope,memory,canEdit:true,source:{kind:"routine" as const,runs:[]}};
  const route = createWorkflowRoutes({tenant:scope.tenant,resolve:()=>access,store:()=>store,usage:async()=>[]});
  const auth = {kind:"loopback",scopes:["admin"],desktopViewer:true} as const;
  const call = (path:string,body?:unknown,id=binding.id) => callRoute(route,{auth,
    method:body?"POST":"GET",path:"/api/workflows/"+id+"/"+path,body});
  const price = async (id=binding.id) => {
    const reply = await call("context",undefined,id);
    expect(reply.status).toBe(200);
    const field = (reply.body as unknown as JobContext).authorities?.find(row=>row.field==="price");
    expect(field).toBeDefined();
    return field!;
  };
  const change = (view:AuthorityResult,input:Partial<SourceChange>,requestId:string=randomUUID()) =>
    call(input.action==="clear"?"clear-source":"resolve-source",
      {requestId,expectedRevision:1,input:{field:view.field,version:view.version,action:"resolve",...input}});
  const choose = (view:AuthorityResult,index:number,scope:SourceChange["scope"]="job",expiresAt?:number) => {
    const {id,revision}=view.candidates[index];
    return {id,revision,scope,expiresAt};
  };
  const prepare = (step="quote",key="run") => prepareExecution(store,()=>({scope,binding,botId,threadId:"thread",memory,step,key}));
  function department(key:string,detail:string) {
    ensureSections([section]);
    const proposal = teamMemory.propose(section,{key,kind:"decision",name:key,detail},
      {botId,botName:"Scout",threadId:"private",at:now});
    teamMemory.resolve(section,proposal.entry.id,"accept",proposal.entry.revision);
    return proposal.entry.id;
  }
  cleanups.push(()=>{
    store.close();
    for (const path of [dir,workspaceDir(layer),workspaceDir(botId)]) rmSync(path,{recursive:true,force:true});
  });
  return {store,layer,memory,access,price,change,choose,prepare,department,scope,binding,botId,section,now,
    advance:(ms:number)=>{now+=ms;},write:(text:string,file="MEMORY.md")=>writeMemoryDoc(layer,file,text)};
}

it("compares units exactly and holds only quote while different currencies disagree",async()=>{
  const f=fixture();
  f.write("- price: USD 010.00\n- price: 10 USD");
  expect(await f.price()).toMatchObject({status:"resolved",steps:["quote"]});
  f.write("- price: USD 10\n- price: EUR 10");
  expect(await f.price()).toMatchObject({status:"disputed"});
  expect(()=>f.prepare().dispatch()).toThrow();
  f.prepare("research").dispatch();
});

it("serializes editor decisions, retries the same command and checks expiry through delivery",async()=>{
  const f=fixture(true);
  const text="- price: USD 10\n- price: EUR 10";
  f.write(text);
  const before=await f.price();
  const pick=f.choose(before,0,"job",f.now+1000);
  expect((await f.change(before,pick,"save")).status).toBe(200);
  expect((await f.change(before,pick,"save")).status).toBe(200);
  f.scope.actor="other";
  expect((await f.change(before,f.choose(before,1))).status).toBe(409);
  const ready=f.prepare();
  expect(ready.prompt).toContain("USD 10");
  expect(ready.prompt).not.toContain("EUR 10");
  ready.dispatch();
  ready.checkDelivery();
  f.advance(1001);
  expect(()=>ready.checkDelivery()).toThrow();
  expect(()=>f.prepare("quote","later").dispatch()).toThrow();
  f.prepare("research","other").dispatch();
  expect(readMemoryDoc(f.layer,"MEMORY.md").text).toBe(text);
});

it("uses a choice on one attempt even after restart, rejecting an in-flight change",async()=>{
  const f=fixture();
  f.write("- price: USD 10\n- price: EUR 10");
  const view=await f.price();
  expect((await f.change(view,f.choose(view,0,"once"))).status).toBe(200);
  const ready=f.prepare();
  ready.dispatch();
  f.store.close();
  expect(f.prepare().prompt).toBe(ready.prompt);
  expect(()=>f.prepare("quote","next").dispatch()).toThrow();
  f.write("- price: USD 99\n- price: EUR 10");
  expect(()=>ready.checkDelivery()).toThrow();
});

it("restores only a still-authorized previous binding and never silently switches on revocation",async()=>{
  const f=fixture();
  f.write("- price: USD 10");
  f.write("- price: EUR 10","memory/eu.md");
  for (const i of [0,1]) {
    const current=await f.price();
    expect((await f.change(current,f.choose(current,i))).status).toBe(200);
  }
  expect((await f.change(await f.price(),{action:"clear"})).status).toBe(200);
  const restored=await f.price();
  expect(restored.winner).toBe(restored.candidates[0].id);
  expect((await f.change(restored,f.choose(restored,1))).status).toBe(200);
  f.write("");
  expect((await f.change(await f.price(),{action:"clear"})).status).toBe(409);
  f.write("","memory/eu.md");
  expect(await f.price()).toMatchObject({status:"missing"});
  expect(()=>f.prepare().dispatch()).toThrow();
});

it("uses accepted department revisions across jobs, withholds restricted details and honors mandatory policy",async()=>{
  const f=fixture(true);
  f.write("- price: USD 10");
  f.department("price","EUR 91");
  const view=await f.price();
  expect(view.canDepartment).toBe(true);
  expect((await f.change(view,f.choose(view,0,"department"))).status).toBe(403);
  expect((await f.change(view,f.choose(view,1,"department"))).status).toBe(200);
  const second=f.store.bind(f.scope,{kind:"routine",routineId:"second"},{owner:"editor",botId:f.botId});
  expect(await f.price(second.id)).toMatchObject({scope:"department",winner:view.candidates[1].id});
  const instructions=f.prepare().prompt;
  expect(instructions).toContain('"selection":"department"');
  expect(instructions).toContain("EUR 91");
  expect(instructions).not.toContain("USD 10");
  f.access.canEdit=false;
  f.memory.admin=false;
  const hidden=await f.price();
  expect(JSON.stringify(hidden)).not.toContain("EUR 91");
  expect(hidden.canEdit).toBe(false);
  expect((await f.change(hidden,f.choose(view,0))).status).toBe(403);
  expect((await f.change(hidden,{action:"flag"})).status).toBe(200);
  f.access.canEdit=true;
  f.memory.admin=true;
  expect((await f.price()).flagged).toBe(true);
  f.department("price","EUR 92");
  expect(await f.price()).toMatchObject({status:"missing"});
  writeSectionContext(f.section,"mandatory price: GBP 12");
  expect(await f.price()).toMatchObject({scope:"policy",status:"resolved",canEdit:false});
  expect(f.prepare().prompt).toContain("GBP 12");
});

it("holds a quote at submission and approval, and releases streaming guards on the next turn", async()=>{
  const f=fixture(true);
  const dir=mkdtempSync(join(tmpdir(),"authority-board-"));
  const host=workflowState(dir,true);
  const board=createBoard({dataDir:dir,alive:()=>true,roomBots:()=>[f.botId]});
  cleanups.push(()=>{host.close();rmSync(dir,{recursive:true,force:true});});
  const threadId="work",groupId="room",botId=f.botId;
  const person={kind:"person" as const,id:"editor",name:"Editor"};
  board.create({threadId,groupId,title:"Quote",createdBy:person,forBotId:botId,
    handoff:{target:{kind:"bot",id:botId},review:true,phase:"assigned",deliveries:[]}},()=>threadId);
  const visible={bot:()=>true,group:()=>true,thread:()=>true,level:()=>"edit",member:false};
  let maker=false;
  const routes=host.routes({
    board,actor:()=>person.id,visible:()=>visible,reviewers:()=>[{id:person.id,visible}],
    privateTo:()=>null,shared:()=>true,confined:()=>false,managesGroup:()=>!visible.member || maker,groupMadeBy:()=>maker,
    jobMemory:{teamMemory:f.memory.teamMemory,saves:f.memory.saves,enabled:()=>true},
    routineRoutes:{moveFrozen:()=>false},lessonSkills:()=>[],
    store:{bot:()=>({id:botId,name:"Scout",section:f.section}),group:()=>({id:groupId,memberIds:[botId]}),
      groupTaskByThread:()=>({}),activePath:()=>[]},
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth={kind:"loopback",scopes:["admin"],desktopViewer:true} as const;
  const response=await callRoute(routes,{auth,path:"/api/workflows",method:"POST",body:{origin:{kind:"work",threadId,groupId}}});
  expect(response.status).toBe(200);
  board.move(threadId,{move:"take",botId},{kind:"dispatcher"});
  f.write("- price: USD 10");
  const path="/api/workflows/"+response.body.id;
  async function pick() {
    const context=await callRoute(routes,{auth,path:path+"/context",method:"GET"});
    const [price]=(context.body as unknown as JobContext).authorities!;
    const body={requestId:randomUUID(),expectedRevision:1,
      input:{field:price.field,version:price.version,action:"resolve",...f.choose(price,0)}};
    expect((await callRoute(routes,{auth,path:path+"/resolve-source",method:"POST",body})).status).toBe(200);
  }
  await pick();
  const turn=host.beforeTurn({botId,threadId,groupId});
  turn.dispatch();
  expect(host.allowOutput(threadId,true)).toBe(false);
  expect(host.allowOutput(threadId)).toBe(true);
  const done=()=>board.move(threadId,{move:"done",result:"USD 10"},{kind:"bot",botId});
  f.write("- price: GBP 11");
  expect(host.allowOutput(threadId)).toBe(false);
  host.endTurn(threadId);
  expect(host.allowOutput(threadId,true)).toBe(true);
  expect(done).toThrow(/source/i);
  await pick();
  expect(done).toThrow(/source/i);
  const replacement=host.beforeTurn({botId,threadId,groupId});
  expect(replacement.prompt).toContain("GBP 11");
  replacement.dispatch();
  expect(()=>turn.checkDelivery()).toThrow();
  visible.member=true;
  expect(host.allowOutput(threadId)).toBe(false);
  expect(done).toThrow(/source/i);
  maker=true;
  expect(host.allowOutput(threadId)).toBe(true);
  const submitted=board.move(threadId,{move:"done",result:"GBP 11"},{kind:"bot",botId});
  expect(submitted.handoff?.phase).toBe("review");
  f.write("- price: EUR 12");
  await pick();
  host.beforeTurn({botId,threadId,groupId}).dispatch();
  expect(()=>board.patch(threadId,{work:{action:"approve",actor:{person:person.id,name:person.name,admin:false},
    expectedAt:submitted.updatedAt}},{kind:"person",person:person.id})).toThrow(/source/i);
});

it("still holds a room routine for disputed sources after the first reader leaves",()=>{
  const f=fixture(true);
  const dir=mkdtempSync(join(tmpdir(),"authority-room-"));
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const host=workflowState(dir,true);
  cleanups.push(()=>{host.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const botId=f.botId,groupId="room",threadId="run";
  const routine={id:"one",groupId,botId,name:"Quote",prompt:"Check the price"};
  const run={threadId,id:"attempt",routineId:routine.id,groupId,status:"running",botId};
  const origin={kind:"routine",routineId:routine.id} as const;
  const scope={...f.scope,tenant:"team",actor:"viewer"};
  const binding=store.bind(scope,origin,{owner:scope.actor,botId});
  host.forget({personKey:scope.actor});
  expect(store.bind({...scope,actor:"editor"},origin,{owner:"editor",botId})).toMatchObject({id:binding.id,owner:null});
  host.routes({
    board:{onChange:()=>{}},confined:()=>false,privateTo:()=>null,
    routines:()=>({listRoutines:()=>[routine],runById:()=>run}),
    jobMemory:{teamMemory:f.memory.teamMemory,saves:f.memory.saves,enabled:()=>true},
    store:{bot:()=>({id:botId,name:"Scout",section:f.section}),group:()=>({id:groupId,memberIds:[botId]}),
      groupTaskByThread:()=>({})},
  } as unknown as Parameters<typeof host.routes>[0]);
  const turn={botId,threadId,groupId,runId:run.id};
  f.write("- price: USD 10\n- price: EUR 12");
  expect(()=>host.beforeTurn(turn)).toThrow(/source/i);
  f.write("- price: USD 10");
  expect(host.beforeTurn(turn).prompt).toContain("USD 10");
  expect(host.beforeTurn({...turn,groupId:"other"}).prompt).toBe("");
});

it("checks a personal routine report again after its execution thread ends",()=>{
  const f=fixture();
  const dir=mkdtempSync(join(tmpdir(),"authority-report-"));
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const host=workflowState(dir,false);
  cleanups.push(()=>{host.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const routine={id:"one",target:"bot",botId:f.botId,name:"Quote"};
  const run={threadId:"run",id:"attempt",routineId:routine.id,target:"bot",status:"running",botId:f.botId};
  store.bind({tenant:"personal",actor:"local",audience:{kind:"private",personKey:"local"}},
    {kind:"routine",routineId:routine.id},{owner:"local",botId:f.botId});
  host.routes({
    board:{onChange:()=>{}},shared:()=>false,confined:()=>false,privateTo:()=>null,
    routines:()=>({listRoutines:()=>[routine],runById:()=>run}),
    jobMemory:{teamMemory:f.memory.teamMemory,saves:f.memory.saves,enabled:()=>true},
    store:{bot:()=>({id:f.botId,name:"Scout",section:f.section}),botByThread:()=>({id:f.botId})},
  } as unknown as Parameters<typeof host.routes>[0]);
  f.write("- price: USD 10");
  host.beforeTurn({botId:f.botId,threadId:run.threadId,runId:run.id}).dispatch();
  host.endTurn(run.threadId);
  run.status="completed";
  expect(host.allowReport(run as RoutineRun)).toBe(true);
  f.write("- price: GBP 11");
  expect(host.allowReport(run as RoutineRun)).toBe(false);
});

it("holds expired and future-dated notes and rejects forged or delayed choices",async()=>{
  const f=fixture();
  f.write("- 2020-01-01 · price: USD 10 · until 2020-01-31\n- 2099-01-01 · price: EUR 12");
  expect(await f.price()).toMatchObject({status:"expired",candidates:[]});
  expect(()=>f.prepare().dispatch()).toThrow();
  f.write("- price: USD 10\n- price: EUR 12");
  const view=await f.price();
  const pick=f.choose(view,0);
  expect((await f.change(view,{...pick,revision:"stale"})).status).toBe(409);
  expect((await f.change(view,{...pick,scope:"department"})).status).toBe(403);
  f.memory.guard=write=>{ f.access.canEdit=false;write(); };
  expect((await f.change(view,pick)).status).toBe(403);
});

it("keeps removed editors, personal saves and notes outside room recall from supplying a price",async()=>{
  const f=fixture(true);
  f.memory.saves.add({botId:f.botId,person:"editor",name:"Editor",text:"price: USD 10"});
  f.department("price","EUR 12");
  const view=await f.price();
  expect(view.candidates.map(row=>row.value)).toEqual(["EUR 12"]);
  const chosen=f.choose(view,0,"department");
  expect((await f.change(view,chosen)).status).toBe(200);
  f.memory.admin=false;
  f.memory.roomRecall=true;
  expect(f.prepare().prompt).toContain("EUR 12");
  expect(f.prepare().prompt).not.toContain("USD 10");
  f.memory.resolverActive=()=>false;
  expect(()=>f.prepare()).toThrow();
  f.memory.resolverActive=()=>true;
  f.memory.teamMemory.promptSelection=()=>({text:"",loadedIds:[],total:1});
  expect(()=>f.prepare()).toThrow();
  f.memory.admin=true;
  f.memory.roomRecall=false;
  const refreshed=await f.price();
  expect(refreshed.candidates).toEqual([]);
  expect((await f.change(refreshed,chosen)).status).toBe(409);
});

it("holds the first matching reply on a private job without a rule or prior source decision",()=>{
  const f=fixture();
  const dir=mkdtempSync(join(tmpdir(),"authority-reply-"));
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const host=workflowState(dir,false);
  cleanups.push(()=>{host.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const threadId="private";
  store.bind({tenant:"personal",actor:"local",audience:{kind:"private",personKey:"local"}},
    {kind:"message",botId:f.botId,threadId,messageId:"first"},{owner:"local",botId:f.botId});
  host.routes({
    board:{onChange:()=>{}},shared:()=>false,confined:()=>false,privateTo:()=>null,
    jobMemory:{teamMemory:f.memory.teamMemory,saves:f.memory.saves,enabled:()=>true},
    store:{bot:()=>({id:f.botId,name:"Scout",section:f.section}),botByThread:()=>({id:f.botId}),
      activePath:()=>[{id:"first",role:"bot",kind:"text"},{id:"next",role:"user",kind:"text"}],taskByThread:()=>null},
  } as unknown as Parameters<typeof host.routes>[0]);
  f.write("- price: USD 10\n- price: EUR 12");
  const turn={botId:f.botId,threadId,requestMessageId:"next"};
  expect(()=>host.beforeTurn({...turn,step:"Quote this"})).toThrow();
  host.beforeTurn({...turn,step:"Research prospects"}).dispatch();
});

it("refreshes both unsubmitted Work records on retake even if the board change was missed",()=>{
  const f=fixture(true);
  const threadId="retaken",botId=f.botId;
  const binding=f.store.bind(f.scope,{kind:"work",groupId:"room",threadId},{owner:"editor"});
  const key=JSON.stringify([1,botId]);
  let holderSince=10;
  const prepare=()=>prepareExecution(f.store,()=>({scope:f.scope,binding,threadId,botId,key,
    memory:f.memory,step:"quote",holderSince}));
  f.write("- price: USD 10");
  const old=prepare();
  old.dispatch();
  f.write("- price: EUR 12");
  expect(()=>old.checkDelivery()).toThrow();
  holderSince=20;
  const fresh=prepare();
  expect(fresh.prompt).toContain("EUR 12");
  fresh.dispatch();
  fresh.checkDelivery();
  expect(()=>old.dispatch()).toThrow();
  expect(f.store.db.prepare("SELECT holderSince FROM workflow_uses WHERE workflowId=?").all(binding.id))
    .toEqual([{holderSince}]);
  expect(f.store.db.prepare("SELECT attempt FROM workflow_source_uses WHERE workflowId=?").all(binding.id))
    .toEqual([{attempt:key}]);
});

it("keeps a one-time source override out of the underlying job's review evidence after dispatch",async()=>{
  const f=fixture();
  f.write("- price: USD 10\n- price: EUR 10");
  const first=await f.price();
  expect((await f.change(first,f.choose(first,0))).status).toBe(200);
  const routine={id:"one",target:"bot",botId:f.botId,name:"Quote",prompt:"Classify the price",
    schedule:{type:"cron"},runOn:"maus",access:"read-and-draft",updatedAt:10} as Routine;
  const modelSelection={instanceId:"engine",model:"model"};
  const bot={id:f.botId,modelSelection} as BotRecord;
  const source=(id:string)=>reviewSource(f.store,f.scope,f.binding,routine,bot,"claudeAgent","",f.memory,{
    turn:{botId:f.botId,threadId:"thread",runId:id,...modelSelection},
    run:{id,routineId:routine.id,prompt:routine.prompt,routineRevision:10,access:routine.access,runOn:routine.runOn} as RoutineRun,
  });
  const baseline=source("first");
  expect(baseline.material).toBeDefined();
  const second=await f.price();
  expect((await f.change(second,f.choose(second,1,"once"))).status).toBe(200);
  const once=f.prepare("quote","once");
  expect(once.prompt).toContain("EUR 10");
  once.dispatch();
  expect(source("once").material).toBeUndefined();
  expect(source("next")).toEqual(baseline);
});
