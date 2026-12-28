import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SetupAction, SetupDraft, SetupMutation } from "../../shared/workflows.ts";
import type { Board } from "../board/host.ts";
import { VisibleSet } from "../bot-visibility.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import type { RoutineRouteDeps } from "../routes/routines.ts";
import { RoutineManager } from "../routines.ts";
import type { Store } from "../store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const clean of cleanup.splice(0)) clean(); });
const auth = {kind:"loopback",scopes:["admin","client"],desktopViewer:true} as const;
const message = {kind:"message", threadId:"thread", botId:"bot", messageId:"answer"} as const;
const work = {kind:"work", threadId:"thread", groupId:"room", deliveryAt:100} as const;

async function fixture(team = false, shared = false) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-setup-"));
  const user = {id:"ask",role:"user",kind:"text",text:"/setup Summarize leads"};
  const answer = {id:"answer",role:"bot",kind:"text",text:"One direct employer",at:Date.now(),
    requestMessageId:user.id,turnTerminal:true,turnSucceeded:true};
  const boardItem = { ...work, createdBy:{kind:"person",id:"A",name:"Alex"}, title:"Summarize leads",
    state:"done",updatedAt:101,handoff:{phase:"approved",target:{kind:"bot",id:"bot"},
      deliveries:[{by:"bot",at:100,text:answer.text}]}};
  const task = {threadId:"thread",title:"Private",askedAt:1};
  const room = {id:"room",name:"Leads",memberIds:["bot"]};
  const setupDriver=vi.fn(()=>"claudeAgent");
  const startGoal=vi.fn(async()=>{});
  const bot = {id:"bot",name:"Analyst"};
  const visible = new VisibleSet([], [], {kind:"all"});
  const routes = workflowState(dir,team);
  const manager = new RoutineManager({ file:join(dir,"routines.json"),botState:()=>"ready",goalState:()=>"ready",
    startGoal,createGoalTask:()=>({threadId:"goal"}),createTask:()=>({threadId:"run"}),startTurn:async()=>{throw Error("live run")},isResultsThread:()=>true });
  cleanup.push(()=>{routes.close();manager.close();rmSync(dir,{recursive:true,force:true});});
  const setupApps = vi.fn(async ():Promise<string[]> => []);
  let actor="A";
  const routineRoutes:RoutineRouteDeps = {
    routines:()=>manager, visibleFor:()=>visible, hiddenRoutineTarget:()=>null,
    teamRoutines:{bodyRefusal:()=>null,justMe:(_,body)=>body},standIns:()=>new Map(),
    ownHomeOwner:()=>true,routineLending:()=>false,
    routineModelChecks:{check:()=>({ok:false,status:400,error:"no model"}),bot:()=>null,engineSwitchNeedsAsk:()=>false},
    withRoutineWriter:(_,fn)=>fn(),actorKey:()=>actor,cloudHome:team,cloudTeam:team,
    cloudOwnerKey:null,cloudOutsideKey:"outside",cloudNobodyKey:"nobody",
    cloudOwnerSession:()=>false,cloudOwnerPerson:()=>false,ownerOrAdmin:()=>true,cloudRoutineAuthors:null,
    phonesRoutineAuthors:null,phonesRoutineEdited:()=>{},moveFrozen:()=>false,botsWorking:()=>false,
    recordOwnerStartedRun:()=>{},
  };
  const handler = routes.routes({routineRoutes,setupApps,setupDriver,actor:()=>actor,
    store:{bot:()=>bot,botByThread:()=>bot,activePath:()=>[user,answer],messagesFor:()=>[user,answer],
      taskByThread:()=>task,
      group:()=>room,groupTaskByThread:()=>({})} as unknown as Store,
    board:{onChange:()=>{},get:()=>boardItem} as unknown as Board, routines:()=>manager, visible:()=>visible,
    home:r=>team && !r.groupId ? r.resultsThreadId==="thread"?"A":"B" : null,
    privateTo:id=>team&&!shared?id==="thread"?"A":"B":null, shared:()=>false,confined:()=>false,lessonSkills:()=>[]});
  const origin = shared ? work : message;
  const post = (path:string,body:unknown)=>callRoute(handler,{method:"POST",auth,path:"/api/workflows"+path,body});
  const view = await post("",{origin});
  expect(view.status).toBe(200);
  let seq=0;
  const call = (action:SetupAction,input:SetupMutation={},requestId="r"+ ++seq)=>
    post("/"+view.body.id+"/"+action,{requestId,expectedRevision:1,input:{...(shared && {deliveryAt:100}),...input}});
  async function draft() {
    const loaded=await call("draft-setup");
    expect(loaded.status).toBe(200);
    return loaded.body as unknown as SetupDraft;
  }
  const preview = async (purpose="Summarize leads",boundaries="Draft only")=>{
    const initial=await draft();
    const result=await call("try-setup",{version:initial.version,draft:{...initial.input,purpose,
      time:"09:00",timeZone:"America/New_York",weekdays:[1],boundaries}});
    expect(result.status).toBe(200);
    return result.body as unknown as SetupDraft;
  };
  return {manager,task,room,setupDriver,startGoal,view,call,preview,draft,visible,routes,setupApps,routineRoutes,boardItem,
    actAs(person:string){actor=person;}};
}

it("prefills only the selected answer, saves without launching, and previews the local time across DST", async()=>{
  vi.spyOn(Date,"now").mockReturnValue(Date.parse("2027-03-12T15:00:00Z"));
  const f=await fixture();
  expect(f.view.body.canRepeat).toBe(true);
  const initial=await f.draft();
  expect(initial.input).toMatchObject({purpose:"Summarize leads",example:"One direct employer"});
  const save={version:initial.version,draft:{...initial.input,boundaries:"No sends"}};
  expect((await f.call("draft-setup",save,"save")).status).toBe(200);
  f.routes.close();
  expect((await f.draft()).input.boundaries).toBe("No sends");
  expect((await f.call("draft-setup",save,"save")).body.version).toBe(2);
  expect((await f.call("draft-setup",save)).status).toBe(409);
  expect((await f.call("draft-setup",{},"save")).status).toBe(409);
  const preview=await f.preview();
  expect(preview.nextRunAt).toBe(Date.parse("2027-03-15T13:00:00Z"));
  expect(preview.sample).toContain("One direct employer");
  expect(f.manager.listRoutines()).toHaveLength(0);
  expect(f.setupApps).not.toHaveBeenCalled();
});

it("resumes one paused installation after a failed enable, without replaying a later manual pause",async()=>{
  const f=await fixture(true);
  const {version,input:draft}=await f.preview();
  const start={version,draft};
  const update=vi.spyOn(f.manager,"update").mockImplementationOnce(()=>{ throw Error("lost connection"); });
  expect((await f.call("activate",start,"go")).status).toBe(503);
  expect(f.manager.listRoutines()).toMatchObject([{enabled:false,resultsThreadId:"thread"}]);
  f.routes.close();
  const recovered=await f.draft();
  expect(recovered.matches).toEqual([]);
  expect(recovered.status).toBe("preview");
  const active=await f.call("activate",{version:recovered.version,draft:recovered.input},"retry");
  expect(active.body.status).toBe("active");
  const id=String(active.body.routineId);
  expect(f.manager.listRoutines()).toMatchObject([{id,enabled:true}]);
  f.manager.update(id,{enabled:false});
  expect((await f.call("activate",start,"retry")).body.routineId).toBe(id);
  expect(update).toHaveBeenCalledTimes(3);
  expect(f.manager.listRoutines()).toMatchObject([{id,enabled:false}]);
});

it("requires preview of the same input and rechecks author rights and missing apps",async()=>{
  const f=await fixture(true);
  const {version,input:draft}=await f.preview("Summarize leads in Gmail");
  expect((await f.call("activate",{version,draft:{...draft,purpose:"Changed"}})).status).toBe(409);
  expect((await f.call("activate",{version,draft})).body.missing).toEqual(["connection"]);
  f.setupApps.mockImplementation(async()=>{vi.spyOn(f.visible,"level").mockReturnValue("view");return ["gmail"];});
  expect((await f.call("activate",{version,draft})).status).toBe(403);
  expect(f.manager.listRoutines()).toHaveLength(0);
});

it("confines matches to one audience and requires explicit exact reuse",async()=>{
  const f=await fixture(true);
  const {version,input:draft}=await f.preview();
  const base={botId:"bot", schedule:{type:"cron",expression:"0 9 * * 1",timeZone:draft.timeZone} as const,
    access:"read-and-draft" as const,sameConversation:false,resultsThreadId:"thread"};
  const other=f.manager.create({...base,name:"private marker",prompt:draft.purpose,resultsThreadId:"other"});
  const existing=f.manager.create({...base,enabled:false,name:"Daily",prompt:draft.purpose+"\n\nBoundaries: "+draft.boundaries+"\nQuality example (reference only): "+JSON.stringify(draft.example)});
  const ready=await f.preview();
  expect(ready.matches).toMatchObject([{routineId:existing.id,exact:true,paused:true}]);
  expect(ready.nextRunAt).toBeUndefined();
  expect(JSON.stringify(ready)).not.toContain(other.name);
  expect((await f.call("activate",{version,draft})).status).toBe(409);
  expect((await f.call("activate",{version:ready.version,draft})).status).toBe(409);
  expect((await f.call("activate",{version:ready.version,draft:{...draft,reuseRoutineId:other.id}})).status).toBe(409);
  const linked=await f.call("activate",{version:ready.version,draft:{...draft,reuseRoutineId:existing.id}});
  expect(linked.body).toMatchObject({routineId:existing.id,paused:true});
  expect(linked.body.nextRunAt).toBeUndefined();
  expect((await f.draft()).paused).toBe(true);
  expect(f.manager.routineHeld(existing.id)?.enabled).toBe(false);
  expect(f.manager.listRoutines()).toHaveLength(2);
});

it("pins an approved Work delivery, keeps drafts private and refuses a changed target",async()=>{
  const f=await fixture(true,true);
  const {version,input:draft}=await f.preview();
  f.actAs("B");
  expect((await f.draft()).input.boundaries).toBe("");
  f.actAs("A");
  expect((await f.call("activate",{version,draft,deliveryAt:99})).status).toBe(409);
  expect((await f.call("activate",{version,draft})).status).toBe(422);
  expect(f.manager.listRoutines()).toHaveLength(0);
  f.room.name="Renamed";
  f.boardItem.createdBy.name="New name";
  expect((await f.draft()).version).toBe(version);
  f.room.memberIds.push("another");
  expect((await f.call("try-setup",{version,draft})).status).toBe(409);
  const fresh=await f.draft();
  expect(fresh.input.boundaries).toBe("");
  expect(fresh.version).toBeGreaterThan(version);
  expect((await f.call("try-setup",{version,draft})).status).toBe(409);
  const newer=await f.preview("Private draft marker");
  expect(newer.missing).toContain("room");
  f.boardItem.handoff.deliveries.push({at:200,by:"bot",text:"New sample"});
  expect((await f.call("draft-setup")).status).toBe(409);
  const delivery=await f.call("draft-setup",{deliveryAt:200});
  expect(delivery.body).toMatchObject({status:"draft",input:{example:"New sample",boundaries:""}});
  expect(JSON.stringify(delivery.body)).not.toContain("Private draft marker");
});

it("recovers a reservation before create but never recreates a deleted staged routine",async()=>{
  const f=await fixture();
  const {version,input:draft}=await f.preview();
  const start={version,draft};
  const create=vi.spyOn(f.manager,"create").mockImplementationOnce(()=>{ throw Error("offline"); });
  expect((await f.call("activate",start,"go")).status).toBe(503);
  f.routes.close();
  vi.spyOn(f.manager,"update").mockImplementationOnce(()=>{throw Error("offline");});
  expect((await f.call("activate",start,"go")).status).toBe(503);
  expect(create.mock.calls[0][2]).toBe(create.mock.calls[1][2]);
  f.manager.remove(f.manager.listRoutines()[0].id);
  expect((await f.call("activate",start,"go")).status).toBe(409);
  expect(f.manager.listRoutines()).toHaveLength(0);
});

it("never starts a job requiring a tool the scheduled reader cannot use",async()=>{
  const f=await fixture();
  const {version,input:draft,missing}=await f.preview("Look in Slack for leads");
  expect(missing).toContain("connection");
  expect((await f.call("activate",{version,draft})).body.missing).toContain("connection");
  expect(f.setupApps).not.toHaveBeenCalled();
  expect(f.manager.listRoutines()).toHaveLength(0);
});

it("refreshes titles without losing an active receipt or activating twice", async()=>{
  const f=await fixture();
  const {version,input:draft}=await f.preview();
  const started=await f.call("activate",{version,draft},"activate");
  expect(started.status).toBe(200);
  f.task.title="Updated title";
  expect(await f.draft()).toMatchObject({status:"active",routineId:started.body.routineId,destination:f.task.title});
  expect((await f.call("activate",{version,draft},"activate")).status).toBe(200);
  expect(f.manager.listRoutines()).toHaveLength(1);
});

it("checks boundary-only sources and the actual engine after connection lookup", async()=>{
  const f=await fixture();
  const {version,input:draft,sources}=await f.preview("Summarize leads","Use only Gmail");
  expect(sources).toBe("Gmail");
  expect((await f.call("activate",{version,draft})).body.missing).toContain("connection");
  f.setupApps.mockImplementation(async()=>{f.setupDriver.mockReturnValue("unfenced");return ["gmail"];});
  expect((await f.call("activate",{version,draft})).status).toBe(422);
  expect((await f.draft()).missing).toContain("engine");
  expect(f.manager.listRoutines()).toHaveLength(0);
});

it("refuses a schedule that fails ordinary write authority",async()=>{
  const f=await fixture(true);
  const {version,input:draft}=await f.preview();
  f.routineRoutes.teamRoutines.bodyRefusal=()=>({status:403,error:"barred"});
  expect((await f.call("activate",{version,draft})).status).toBe(403);
  expect(f.manager.listRoutines()).toHaveLength(0);
});

it("blocks older read-and-draft room jobs before handing off to the unfenced group runner",async()=>{
  const f=await fixture(true,true);
  const routine=f.manager.create({botId:"bot",target:"room-goal",groupId:"room",name:"Brief",prompt:"Brief",
    schedule:{type:"daily",time:"09:00",weekdays:[1]},access:"read-and-draft"});
  const run=f.manager.runNow(routine.id)!;
  await f.manager.tick();
  expect(f.startGoal).not.toHaveBeenCalled();
  expect(f.manager.runById(run.id)?.status).toBe("failed");
});

it("requires affirmative sources even when the same boundary prohibits other apps",async()=>{
  const f=await fixture();
  const {version,input:draft,sources,missing}=await f.preview("Summarize leads","Never post to Slack. Use only Gmail. Don’t send via Outlook.");
  expect(sources).toBe("Gmail");
  expect(missing).toEqual([]);
  expect((await f.call("activate",{version,draft})).body.missing).toEqual(["connection"]);
  f.setupApps.mockResolvedValue(["gmail"]);
  expect((await f.call("activate",{version,draft})).body.status).toBe("active");
  expect(f.manager.listRoutines()).toMatchObject([{access:"read-and-draft",prompt:expect.stringContaining("Never post to Slack")}]);
});

it("keeps affirmative uses of a prohibited destination in the source check",async()=>{
  const f=await fixture();
  const result=await f.preview("Read Slack and summarize leads","Do not post to Slack. Use only Gmail.");
  expect(result.sources).toBe("Slack, Gmail");
  expect(result.missing).toContain("connection");
});
