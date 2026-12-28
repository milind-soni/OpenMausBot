import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ReviewPlan, Verdict, WorkflowResult } from "../../shared/workflows.ts";
import { workflowState } from "../host/workflows.ts";
import { selected } from "./review-policy.ts";
import { callRoute } from "../routes/call-route.ts";
import type { RoutineRun } from "../routines.ts";

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const close of disposals.splice(0)) close();
  vi.useRealTimers();
});

async function fixture(work = false) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-review-"));
  const host = workflowState(dir, work);
  disposals.push(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });
  const modelSelection = { instanceId: "fake", model: "first" };
  const grants:Record<string,unknown>={};
  const state = { rules:"", actor: work ? "owner" : "local", editable: true, visible: true, level: "edit" };
  const routine = {
    id: "daily", name: "Lead review", prompt: "Classify this lead. Reply keep, downrank, ask or exclude.",
    target: "bot", botId: "bot", runOn: "maus", schedule: { type: "cron" },
    createdAt: Date.now() - 100, updatedAt: Date.now() - 100, access: "read-and-draft" as string | undefined,
  };
  const runs: RoutineRun[] = [];
  const item = { groupId: "room", threadId: "task", createdBy: {kind:"person",id:"owner"}, state:"working",
    handoff: {phase:"review",review:true, target:{kind:"bot",id:"bot"},
      deliveries:[{at:Date.now(),text:"private answer",by:"bot"}]} };
  const route = host.routes({
    routineRoutes: { moveFrozen: () => false }, everyBotRules:()=>state.rules,
    board: { get: () => item, onChange: () => () => {} },
    store: { bot: () => ({id:"bot", modelSelection,...grants}), botByThread: () => ({ id: "bot" }),
      group: () => ({id:"room", memberIds:["bot"]}), groupTaskByThread: () => ({}), activePath: () => [] },
    routines: () => ({ listRoutines: () => [routine], listRuns: () => runs, runById: (id:string) => runs.find(run=>run.id===id) }),
    privateTo: () => null, home: () => null, actor: () => state.actor, setupDriver: () => "claudeAgent",
    shared: () => false, confined: () => false, lessonSkills: () => [],
    visible: () => ({ everything:true, mayChangeRoutine: () => state.editable, hides: () => false,
      thread: () => state.visible, group: () => state.visible, bot: () => true, level: () => state.level }),
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth = {kind:"loopback", scopes:["admin"], desktopViewer:true} as const;
  const origin = work ? {kind:"work",groupId:"room",threadId:"task"} : {kind:"routine",routineId:"daily"};
  const bound = await callRoute(route, {method:"POST",path:"/api/workflows",body:{origin},auth});
  expect(bound.status).toBe(200);
  const path = "/api/workflows/" + bound.body.id;
  let request = 0;
  const get = (action: string) => callRoute(route, {method:"GET", path:path+"/"+action,auth});
  const post = (action: string,input: unknown,requestId = "command-"+(++request)) =>
    callRoute(route, {method:"POST",path:path+"/"+action,auth,body:{requestId,expectedRevision:1,input}});
  async function plan(resultId?: string) {
    const response = await get("review-policy"+(resultId ? "?resultId="+resultId : ""));
    expect(response.status).toBe(200);
    return response.body as unknown as ReviewPlan;
  }
  const change = (p:ReviewPlan, action = "set-review", requestId?:string) => post(action, {
    stepId:p.stepId,fingerprint:p.fingerprint,resultId:p.resultId,...(action==="set-review" && {auditRate:0.2}),
  },requestId);
  function deliver(output = "keep", dispatch = true) {
    const id = "attempt-" + runs.length;
    const threadId = "thread-" + runs.length;
    const run = {id, threadId, status:"running", routineId:"daily", target:"bot", botId:"bot",runOn:"maus",
      prompt:routine.prompt,access:routine.access,routineRevision:routine.updatedAt,createdAt:Date.now(),startedAt:Date.now()} as RoutineRun;
    runs.push(run);
    if (dispatch) host.beforeTurn({threadId,botId:"bot",runId:id,...modelSelection}).dispatch();
    Object.assign(run,{status:"completed",finishedAt:Date.now(),output});
    host.emitted({kind:"routine.run",run});
    return id;
  }
  async function results() {
    return (await get("results")).body.results as WorkflowResult[];
  }
  async function review(id:string, verdict: Verdict) {
    const reply = await post("outcomes",{resultId:id,version:1,verdict});
    expect(reply.status).toBe(200);
  }
  async function train() {
    for (let i=0;i<30;i++) deliver();
    const rows = await results();
    for (const row of rows.slice(0,29)) await review(row.id,"accepted");
    expect(await plan()).toMatchObject({mode:"full",eligible:false,reviewed:29});
    await review(rows[29].id,"changes");
    expect(await plan()).toMatchObject({stepId:"classification",mode:"full",eligible:true,reviewed:30,firstPass:29});
    return rows[0].id;
  }
  const servicePost = (resultId:string) => callRoute(route, {method:"POST",path:path+"/outcomes",
    auth:{kind:"loopback",scopes:["admin"]},body:{requestId:"machine",expectedRevision:1,input:{resultId,version:1,verdict:"accepted"}}});
  return {plan,change,post,get,deliver,results,review,train,modelSelection,routine,state,item,runs,servicePost,grants};
}

it("offers review only after 30 human reviews, samples only future results and restores full review after a reversal", async () => {
  const f = await fixture();
  const old = await f.train();
  const offer = await f.plan();
  expect((await f.change(offer,"set-review","set")).status).toBe(200);
  expect((await f.change(offer,"set-review","set")).status).toBe(200);
  expect((await f.change(offer)).status).toBe(409);
  expect(await f.plan(old)).toMatchObject({required:true});
  for(let i=0;i<10;i++) f.deliver(i%2 ? "keep" : "exclude");
  const special = ["ask","conflicted","", "invalid", "keep or exclude"].map(text=>f.deliver(text));
  const rows = (await f.results()).filter(r=>!r.verdict);
  for (const r of rows.filter(r=>special.includes(r.runId!))) expect(r.reviewRequired).toBe(true);
  expect(rows).toHaveLength(15);
  for (const row of rows.filter(r=>!special.includes(r.runId!))) {
    const excluded = Number(row.runId!.split("-")[1])%2===0;
    expect(row.reviewRequired).toBe(selected(row.id,excluded,0.2));
  }
  const original = await f.plan(rows[0].id);
  expect(await f.plan(rows[0].id)).toEqual(original);
  expect(await f.results()).toEqual(await f.results());
  await f.review(old,"reversed");
  expect(await f.plan()).toMatchObject({mode:"full",eligible:false,reason:expect.stringMatching(/revers/i)});
  expect((await f.results()).some(r=>r.reviewRequired===false)).toBe(false);
});

it("ignores unverified runs and disallows client supplied assertions, invalid rates and unsafe routines", async () => {
  const f = await fixture();
  const runId = f.deliver("keep",false);
  await f.review((await f.results()).find(r=>r.runId===runId)!.id,"accepted");
  const other = f.deliver();
  expect((await f.servicePost((await f.results()).find(r=>r.runId===other)!.id)).status).toBe(200);
  const p = await f.plan();
  expect(p).toMatchObject({eligible:false,reviewed:0});
  expect((await f.change(p)).status).toBe(403);
  const input = {stepId:p.stepId,fingerprint:p.fingerprint};
  expect((await f.post("set-review",{...input,eligible:true})).status).toBe(422);
  expect((await f.post("set-review",{...input,auditRate:0})).status).toBe(422);
  expect((await f.get("review-policy?resultId=foreign")).status).toBe(404);
  f.routine.prompt = "Draft and send a purchase order";
  expect(await f.plan()).toMatchObject({mode:"full",eligible:false,required:true,canEdit:false});
  f.routine.access = undefined;
  f.routine.prompt = "Summarize the last report";
  expect(await f.plan()).toMatchObject({mode:"full",eligible:false,required:true});
});

it.each(["model","tools","permission","expired","output","rules","composio","connectorTools","toolsOff"] as const)("invalidates delegated review on %s changes", async reason=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f = await fixture();
  await f.train();
  const response = await f.change(await f.plan());
  expect(response.body.mode).toBe("exceptions");
  if (reason==="rules") f.state.rules="Check new buyers first";
  if (reason==="composio") f.grants.composio=false;
  if (reason==="connectorTools") f.grants.connectorTools={};
  if (reason==="toolsOff") f.grants.toolsOff=["pages"];
  if (reason==="output") f.runs[0].output="ask";
  if (reason==="model") f.modelSelection.model = "second";
  if (reason==="permission") {
    const active=await f.plan();
    f.state.editable = false;
    expect((await f.change(active,"revoke-review")).status).toBe(403);
  }
  if (reason==="tools") f.routine.access = undefined;
  if (reason==="expired") vi.advanceTimersByTime(31*86_400_000);
  expect(await f.plan()).toMatchObject({mode:"full",eligible:false,required:true});
  f.modelSelection.model="first";
  f.routine.access="read-and-draft";
  f.state.editable=true;
  expect((await f.plan()).mode).toBe("full");
});

it("preserves requested Work review and permits visible members to flag serious problems without editing policy", async ()=>{
  const f = await fixture(true);
  f.state.actor="other";
  f.state.level="view";
  const id = (await f.results())[0].id;
  const plan = await f.plan(id);
  expect(plan).toMatchObject({canEdit:false,canFlag:true,required:true,mode:"full",eligible:false});
  expect((await f.change(plan)).status).toBe(403);
  const flag=await f.change(plan,"flag-review","flag");
  expect(flag.status).toBe(200);
  expect(flag.body.reason).toMatch(/flag|serious/i);
  expect(JSON.stringify(flag.body)).not.toContain("private answer");
  expect((await f.change(plan,"flag-review","flag")).status).toBe(200);
  expect(f.item.handoff.phase).toBe("review");
  expect((await f.results())[0].verdict).toBeUndefined();
  f.state.visible=false;
  expect((await f.change(plan,"flag-review","flag")).status).toBe(404);
});

it("chooses independent, repeatable audit sets at both allowed rates",()=>{
  const ids=Array.from({length:1000},(_,i)=>String(i));
  const bucket=(excluded:boolean,rate:number)=>ids.filter(id=>selected(id,excluded,rate));
  for (const rate of [0.2,0.5]) {
    const regular=bucket(false,rate);
    expect(regular).toEqual(bucket(false,rate));
    expect(regular).not.toEqual(bucket(true,rate));
    expect(Math.abs(regular.length/ids.length-rate)).toBeLessThan(0.05);
  }
});

it("retains the owner's full review choice on replay and records a serious issue without approving it", async ()=>{
  const f = await fixture();
  const old = await f.train();
  const {stepId,fingerprint} = await f.plan();
  const enable=()=>f.post("set-review",{stepId,fingerprint,auditRate:0.5},"enable");
  expect((await enable()).body).toMatchObject({mode:"sampled",auditRate:0.5});
  expect((await f.change(await f.plan(),"revoke-review")).body.mode).toBe("full");
  expect((await enable()).body.mode).toBe("full");
  expect((await f.change(await f.plan())).body.mode).toBe("exceptions");
  expect((await f.change(await f.plan(old),"flag-review")).body).toMatchObject({
    mode:"full",canFlag:false,eligible:false,reason:expect.stringMatching(/serious/i),
  });
  expect((await f.results()).find(r=>r.id===old)!.verdict).toBe("accepted");
});

it.each([
  ["Summarize the available reports.", "The sources disagree."],
  ["Draft a reply for internal review.", "I don’t know the answer."],
])("keeps freeform text under full review after 30 acceptances for %s", async (prompt, conflict) => {
  const f = await fixture();
  f.routine.prompt=prompt;
  for (let i=0;i<30;i++) f.deliver("The report is available.");
  for (const row of await f.results()) await f.review(row.id,"accepted");
  const plan=await f.plan();
  expect(plan).toMatchObject({mode:"full",required:true,eligible:false,canEdit:false});
  expect((await f.change(plan)).status).toBe(403);
  const runId=f.deliver(conflict);
  const result=(await f.results()).find(row=>row.runId===runId)!;
  expect(await f.plan(result.id)).toMatchObject({mode:"full",required:true});
});
