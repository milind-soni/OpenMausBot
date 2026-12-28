import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { DecisionRow } from "../../shared/workflows.ts";
import { createBoard } from "../board/host.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { Store } from "../store.ts";
import type { TodaySources } from "../today.ts";
import { createTeamMemorySaves } from "../host/team-memory-saves.ts";
import { TeamMemory } from "../team-memory.ts";
import { writeMemoryDoc } from "../memory-store.ts";
import { workspaceDir } from "../workspace.ts";
import type { RoutineRun } from "../routines.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture(team = true) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-decisions-"));
  const host = workflowState(dir, team);
  const store = new Store(() => ({ instanceId:"claude", model:"fake" }));
  const bot = store.createBot({name:"Scout"});
  const room = {id:"room", memberIds:[bot.id]};
  const board = createBoard({dataDir:dir, alive:()=>true, roomBots:()=>room.memberIds});
  const parked: TodaySources["parked"][number][] = [];
  const runs: RoutineRun[] = [];
  const routine = {id:"daily", name:"Quote", botId:bot.id, target:"bot", resultsThreadId:bot.threadId};
  const state = { actor:team ? "ada" : "local", shared:false, denied:"", readOnly:false, people:["ada","ben","cyd","dee"] };
  const visible = (id:string) => ({
    member:id==="ada" || id==="ben", everything:true, bot:()=>true, level:()=>"edit",
    thread:(thread:string)=>state.denied!==id && (thread!==bot.threadId || !team || id==="ada"),
    group:()=>state.denied!==id, mayChangeRoutine:()=>true, hides:()=>false,
  });
  const routes = host.routes({
    actor:()=>state.actor, board, visible:()=>({...visible(state.actor),level:()=>state.readOnly?"view":"edit"}), reviewers:()=>state.people.map(id=>({id,name:id.toUpperCase(),visible:visible(id)})),
    store:{ bots:store.bots, groups:[], groupByThread:()=>undefined, group:()=>room, groupTaskByThread:()=>({}), bot:()=>bot,
      activePathBackTo:()=>[], taskByThread:()=>({title:"Daily"}), botByThread:()=>bot },
    privateTo:(thread:string)=>team && thread===bot.threadId ? "ada" : null,
    askedPerson:()=>"ada", parked:()=>parked, shared:()=>state.shared, confined:()=>false, home:()=>team ? "ada" : null,
    jobMemory:{teamMemory:new TeamMemory(join(dir,"memory.json")),saves:createTeamMemorySaves({dataDir:dir}),enabled:()=>true},
    routineRoutes:{moveFrozen:()=>false}, routines:()=>({listRoutines:()=>[routine],listRuns:()=>runs}),
    lessonSkills:()=>[],
  } as unknown as Parameters<typeof host.routes>[0]);
  cleanup.push(()=>{host.close(); for(const path of [dir,workspaceDir(bot.id)]) rmSync(path,{recursive:true,force:true});});
  const call = (path:string, body?:unknown) => callRoute(routes,{path:"/api/workflows"+path,method:body?"POST":"GET",body,
    auth:{kind:"loopback",desktopViewer:true,scopes:visible(state.actor).member?["client"]:["client","admin"]}});
  async function read(query="") {
    const response=await call("/decisions"+query);
    expect(response.status).toBe(200);
    return response.body.decisions as DecisionRow[];
  }
  function review(threadId:string,dueAt:number) {
    board.create({groupId:room.id,threadId,title:"Review "+threadId,createdBy:{kind:"person",id:"ada",name:"ADA"},
      forBotId:bot.id,handoff:{target:{kind:"bot",id:bot.id},phase:"assigned",review:true,dueAt,deliveries:[]}});
    board.move(threadId,{move:"take",botId:bot.id},{kind:"dispatcher"});
    return board.move(threadId,{move:"done",result:"private delivery"},{kind:"bot",botId:bot.id});
  }
  return {host,bot,board,read,review,call,state,parked,runs};
}

it("ranks by due time before limiting, filters before the cap, and routes one reminder to a current backup",async()=>{
  const f=fixture(), now=Date.now(), send=vi.fn();
  for(const due of [10,4,9,1]) f.review("work"+due,now+due*60000);
  const rows=await f.read();
  expect(rows.map(r=>r.threadId)).toEqual(["work1","work4","work9"]);
  expect(rows[0]).toMatchObject({kind:"review",owner:"ADA",backup:"CYD",dueAt:now+60000});
  expect((await f.read("?threadId=work10"))[0].threadId).toBe("work10");
  expect(await f.read()).toEqual(rows);
  expect(f.host.reviewReminders(now,send)).toBe(now+60000);
  expect(send).not.toHaveBeenCalled();
  f.state.denied="cyd";
  f.host.reviewReminders(now+60000,send);
  f.host.reviewReminders(now+60000,send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("work1","dee","Review work1");
  f.state.actor="ben";
  expect(await f.read()).toEqual([]);
  f.state.people=["ben","cyd","dee"];
  f.state.actor="dee";
  expect((await f.read())[0]).toMatchObject({owner:"DEE"});
});

it("hides the review if the current client can read the room but no longer write there",async()=>{
  const f=fixture();
  f.review("work",Date.now()-1);
  const [row]=await f.read();
  f.state.readOnly=true;
  expect(await f.read()).toEqual([]);
  expect((await f.call("/snooze-decision",{requestId:"late",input:{id:row.id,version:row.version,until:Date.now()+5000}})).status).toBe(404);
});

it("leaves settlement to Work, rejects a non-reviewer and suppresses a solved reminder even on wake",async()=>{
  const f=fixture(), item=f.review("work",Date.now()+60000), send=vi.fn();
  const [row]=await f.read();
  const approve=(person:string)=>f.board.patch(item.threadId,{work:{action:"approve",expectedAt:Number(row.version),
    actor:{person,name:person,admin:false}}},{kind:"person",person});
  expect(()=>approve("ben")).toThrow();
  const devices=await Promise.allSettled(["phone","desktop"].map(async()=>approve("ada")));
  expect(devices.filter(d=>d.status==="fulfilled")).toHaveLength(1);
  expect(await f.read()).toEqual([]);
  f.host.reviewReminders(Date.now()+120000,send);
  expect(send).not.toHaveBeenCalled();
});

it("keeps snooze private to a viewer and revision, rechecks access before replay, rejects conflicting requests",async()=>{
  const f=fixture();
  f.review("work",Date.now()-1);
  const [{id,version}]=await f.read();
  const input={id,version,until:Date.now()+60000};
  const snooze=(patch={},requestId="phone")=>f.call("/snooze-decision",{requestId,input:{...input,...patch}});
  expect((await snooze()).body).toEqual({ok:true});
  expect((await snooze()).status).toBe(200);
  expect((await snooze({until:input.until+1})).status).toBe(409);
  expect(await f.read()).toEqual([]);
  f.state.actor="cyd";
  expect(await f.read()).toHaveLength(1);
  f.state.actor="ada";
  f.state.denied="ada";
  expect((await snooze()).status).toBe(404);
  f.state.denied="";
  f.board.patch("work",{title:"Updated"},{kind:"person",person:"ada"});
  expect((await f.read())[0].title).toBe("Updated");
  expect((await snooze({},"another")).status).toBe(409);
});

it("shows a parked private question only to its owner and drops it when answered",async()=>{
  const f=fixture();
  f.parked.push({botId:f.bot.id,threadId:f.bot.threadId,id:"ask",createdAt:Date.now(),question:"Private choice?"});
  expect(await f.read()).toMatchObject([{kind:"question",title:"Private choice?"}]);
  f.state.actor="cyd";
  expect(await f.read()).toEqual([]);
  f.state.actor="ada";
  f.parked.length=0;
  expect(await f.read()).toEqual([]);
});

it("keeps existing untargetable asks and prevents private questions from crossing a shared brief",()=>{
  const f=fixture(false);
  const question={kind:"question" as const,id:"one",botId:f.bot.id,threadId:"shared",at:Date.now(),text:"Here?"};
  f.state.shared=true;
  const projection=f.host.briefDecisions("shared",[question,{...question,id:"two",threadId:"private",text:"Private?"}],Date.now());
  expect(projection?.decisions).toEqual([]);
  expect(projection?.otherNeeds).toEqual([question]);
});

it("projects current linked failures and unresolved fields without exposing stored values",async()=>{
  const f=fixture(false);
  const run: RoutineRun = {id:"bad",botId:f.bot.id,routineId:"daily",routineName:"Quote",threadId:f.bot.threadId,
    target:"bot",manual:false,runOn:"maus",createdAt:Date.now(),scheduledFor:Date.now(),status:"failed",error:"secret error"};
  f.runs.push(run);
  expect(await f.read()).toEqual([]);
  const result=await f.call("",{origin:{kind:"routine",routineId:"daily"}});
  expect(result.status).toBe(200);
  expect(await f.read()).toMatchObject([{kind:"dependency",workflowId:result.body.id,routineId:"daily"}]);
  f.runs.push({...run,id:"ok",createdAt:run.createdAt+1,status:"completed"});
  expect(await f.read()).toEqual([]);
  writeMemoryDoc(f.bot.id,"MEMORY.md","- price: USD 50\n- price: EUR 30");
  const rows=await f.read();
  expect(rows).toMatchObject([{kind:"source",workflowId:result.body.id}]);
  expect(JSON.stringify(rows)).not.toMatch(/USD|EUR|secret/);
  expect(f.host.briefDecisions(f.bot.threadId,[],Date.now())?.decisions).toEqual(rows);
  f.state.shared=true;
  expect(f.host.briefDecisions(f.bot.threadId,[],Date.now())?.decisions).toEqual([]);
  f.state.shared=false;
  writeMemoryDoc(f.bot.id,"MEMORY.md","- price: USD 50");
  expect(await f.read()).toEqual([]);
});
