import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { JobContext, JobFact } from "../../shared/workflows.ts";
import { layerId, memberAudience } from "../audience.ts";
import { createTeamMemorySaves } from "../host/team-memory-saves.ts";
import { readMemoryDoc, writeMemoryDoc } from "../memory-store.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowRoutes } from "../routes/workflows.ts";
import { changeEmptySection, ensureSections } from "../section-context.ts";
import { TeamMemory } from "../team-memory.ts";
import { searchMemoryFiles, workspaceDir } from "../workspace.ts";
import { prepareExecution } from "./evidence.ts";
import { createWorkflowStore, type WorkflowScope } from "./store.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const actor = "p_" + "a".repeat(22);
const auth = { kind: "loopback", scopes: ["admin"], desktopViewer: true } as const;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "job-memory-"));
  const store = createWorkflowStore(join(dir, "workflows.sqlite"));
  const teamMemory = new TeamMemory(join(dir, "team-memory.json"));
  const saves = createTeamMemorySaves({ dataDir: dir });
  const botId = randomUUID();
  const layer = layerId(botId, memberAudience(actor));
  const section = randomUUID();
  const state = { visible: true, enabled: true, editable: true, section, beforeWrite: () => {} };
  cleanups.push(() => {
    store.close();
    for (const path of [dir,workspaceDir(layer),workspaceDir(botId)]) rmSync(path,{recursive:true,force:true});
  });
  function bind(routineId: string, groupId?: string) {
    const scope: WorkflowScope = { tenant:"team", actor, audience: groupId ?
      {kind:"room",groupId} : {kind:"private",personKey:actor} };
    const binding = store.bind(scope,{kind:"routine",routineId},{owner:actor,botId});
    return {scope,binding};
  }
  const mine = bind("private");
  const room = bind("shared","one");
  const other = bind("other","two");
  const route = createWorkflowRoutes({
    store:()=>store, tenant:"team", usage:async()=>{throw Error("usage unavailable");},
    resolve: (_,origin) => {
      if (origin.kind !== "routine" || !state.visible || origin.routineId === "other") return;
      const {scope} = origin.routineId === "private" ? mine : room;
      const runs = Array.from({length:55},(_,i)=>({routineId:origin.routineId,id:"batch-"+i,
        createdAt:Date.now()-86400000*(55-i),botId,status:"completed" as const}));
      return {scope,botId,canEdit:state.editable,source:{kind:"routine",runs},
        memory:{title:"Heron",botId,section:state.section,enabled:state.enabled,team:true,admin:true,
          teamMemory,saves,guard(write:()=>void) { state.beforeWrite(); write(); }}};
    },
  });
  const call = (path:string,body?:unknown) => callRoute(route,{auth,method:body?"POST":"GET",path:"/api/workflows"+path,body});
  async function context(job=mine,query="") {
    const result = await call("/"+job.binding.id+"/context?query="+encodeURIComponent(query));
    expect(result.status).toBe(200);
    return result.body as unknown as JobContext;
  }
  const change = (fact:JobFact,requestId:string,text?:string) => call("/"+mine.binding.id+"/change-memory",
    {requestId,expectedRevision:1,input:{id:fact.id,revision:fact.revision,action:text?"correct":"forget",...(text && {text})}});
  return {state,store,layer,botId,teamMemory,saves,mine,room,other,call,context,change};
}

it("resolves source before listing, matching or counting private and shared memories",async()=>{
  const f = fixture();
  writeMemoryDoc(f.layer,"MEMORY.md","- 2026-01-02 · Heron owner marker");
  f.saves.add({botId:f.botId,person:actor,name:"Sam",text:"Heron team marker"});
  expect((await f.call("?botId="+f.botId)).body.workflows).toHaveLength(2);
  expect((await f.call("?section="+f.state.section)).body.workflows).toMatchObject([{id:f.room.binding.id}]);
  expect(JSON.stringify(await f.context(f.mine,"Heron"))).toContain("owner marker");
  const shared = JSON.stringify(await f.context(f.room,"Heron"));
  expect(shared).toContain("team marker");
  expect(shared).not.toContain("owner marker");
  expect((await f.call("/"+f.other.binding.id+"/context?query=Heron")).status).toBe(404);
  expect((await f.context(f.mine,"batch-0")).previous).toMatchObject([{runId:"batch-0"}]);
  f.state.enabled = false;
  expect(await f.context()).toMatchObject({always:[],lessons:[],memoryOff:true});
});

it("corrects and forgets live notes without retaining a snippet or repeating an edit",async()=>{
  const f = fixture();
  writeMemoryDoc(f.layer,"memory/archive.md","- 2026-01-02 · Heron rollout Monday\n- 2026-01-03 · Other fact\n");
  const [note] = (await f.context(f.mine,"2026-01-02")).lessons;
  expect(note.text).toBe("Heron rollout Monday");
  expect((await f.change(note,"save","Heron rollout Friday")).status).toBe(200);
  expect((await f.change(note,"save","Heron rollout Friday")).status).toBe(200);
  expect((await f.change(note,"save","conflict")).status).toBe(409);
  expect((await f.change(note,"stale")).status).toBe(409);
  const [changed] = (await f.context(f.mine,"Heron rollout")).lessons;
  expect(changed.text).toContain("Friday");
  expect(searchMemoryFiles(f.layer,"Heron")).toHaveLength(1);
  expect((await f.change(changed,"remove")).status).toBe(200);
  expect(searchMemoryFiles(f.layer,"Heron")).toEqual([]);
  expect((await f.context(f.mine,"Heron rollout")).lessons).toEqual([]);
  expect(readMemoryDoc(f.layer,"memory/archive.md").text).toContain("Other fact");
  expect(JSON.stringify(f.store.db.prepare("SELECT * FROM workflow_commands").all())).not.toContain("Heron");
});

it("rechecks source and editor authority inside a delayed memory write",async()=>{
  const f = fixture();
  writeMemoryDoc(f.layer,"MEMORY.md","- 2026-01-02 · Heron marker");
  const [fact] = (await f.context()).always;
  f.state.beforeWrite = () => { f.state.visible=false; };
  expect((await f.change(fact,"revoked")).status).toBe(404);
  expect(readMemoryDoc(f.layer,"MEMORY.md").text).toContain("marker");
});

it("retains accepted facts across a department rename and bounds team bytes separately from note characters",async()=>{
  const f = fixture();
  ensureSections([f.state.section]);
  const source = {botId:f.botId,botName:"Scout",threadId:"hidden-source",at:Date.now(),quote:"private quote"};
  for(let i=0;i<6;i++) {
    const proposal=f.teamMemory.propose(f.state.section,{kind:"term",name:"Heron "+i,detail:"語".repeat(592)},source);
    f.teamMemory.resolve(f.state.section,proposal.entry.id,"accept");
  }
  f.teamMemory.propose(f.state.section,{kind:"term",name:"pending",detail:"pending-marker"},source);
  writeMemoryDoc(f.layer,"MEMORY.md","- 2026-01-02 · "+"🦆".repeat(4100));
  const first=await f.context();
  const facts=first.always.filter(fact=>fact.kind==="department");
  expect(facts.length).toBeGreaterThan(0);
  expect(Buffer.byteLength(facts.map(fact=>fact.text).join(""))).toBeLessThanOrEqual(6000);
  expect(first.always.filter(fact=>fact.kind==="note").map(f=>f.text).join("").length).toBeLessThanOrEqual(6000);
  expect(first.truncated).toBe(true);
  expect(JSON.stringify(first)).not.toMatch(/private quote|pending-marker|hidden-source/);
  const next=randomUUID();
  changeEmptySection(f.state.section,next);
  f.state.section=next;
  expect((await f.context()).always.some(fact=>fact.id===facts[0].id)).toBe(true);
  expect((await f.change(facts[0],"correct-dept","Revised")).status).toBe(200);
  const [revised] = (await f.context(f.mine,"Revised")).always;
  expect(revised.text).toBe("Revised");
  expect((await f.change(revised,"forget-dept")).status).toBe(200);
  expect((await f.context(f.mine,"Revised")).always).toEqual([]);
});

it("holds dispatch when a required skill disappears or an exclusion conflicts, independently of optional recall",()=>{
  const f=fixture();
  const {scope,binding}=f.mine;
  const {id}=binding;
  const draft=JSON.stringify({when:"Heron",doThis:"publish this",reason:"recent"});
  f.store.db.prepare("UPDATE workflows SET revision=2 WHERE id=?").run(id);
  f.store.db.prepare("INSERT INTO workflow_revisions(workflowId,revision,createdAt) VALUES(?,2,?)").run(id,Date.now());
  f.store.db.prepare("INSERT INTO workflow_lessons(id,workflowId,revision,actor,botId,destination,baseDigest,draft,status,createdAt) VALUES('lesson',?,1,?,?,'review','digest',?,'saved',?)")
    .run(id,actor,f.botId,draft,Date.now());
  f.store.db.prepare("INSERT INTO workflow_rules VALUES(?,2,'lesson',?,?,1)").run(id,draft,f.botId);
  const skill={name:"review",description:"",sha256:"digest",mustList:["Never use publish"]};
  let skills=[skill];
  const prepare=()=>prepareExecution(f.store,()=>({scope,binding,botId:f.botId,threadId:"thread",key:"run",skills:()=>skills}));
  expect(()=>prepare().dispatch()).toThrow();
  skill.mustList=["Never use approve"];
  const ready=prepare();
  skills=[];
  expect(()=>ready.dispatch()).toThrow();
  expect(f.store.db.prepare("SELECT * FROM workflow_uses").all()).toHaveLength(0);
});
