import {expect,it} from "vitest";
import {callRoute} from "./call-route.ts";
import {createWorkflowRoutes} from "./workflows.ts";
const auth={kind:"loopback",scopes:["admin"],desktopViewer:true} as const;
const route=createWorkflowRoutes({resolve:()=>undefined,store:()=>{throw new Error("hidden source opened database")},tenant:"local",usage:async()=>[]});
it("never binds an invisible origin",async()=>{
 expect((await callRoute(route,{auth,method:"POST",path:"/api/workflows",body:{origin:{kind:"routine",routineId:"r"}}})).status).toBe(404);
});
it("rejects injected audience or malformed origins",async()=>{
 expect((await callRoute(route,{auth,method:"POST",path:"/api/workflows",body:{origin:{kind:"routine",routineId:"r"},audience:"team"}})).status).toBe(422);
});
it("never permits unfiltered enumeration",async()=>{
 expect((await callRoute(route,{auth,method:"GET",path:"/api/workflows"})).status).toBe(422);
});

import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createWorkflowStore} from "../workflows/store.ts";
import type {WorkflowView} from "../../shared/workflows.ts";
it("binds one recurring job, limits history, rechecks authority after I/O and rejects stale ratings",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"reviews-"));
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const scope={tenant:"local",actor:"one",audience:{kind:"private",personKey:"one"}} as const;
  const origin={kind:"routine",routineId:"job"} as const;
  let visible=true, revoke=false;
  const source={kind:"routine",runs:[{id:"r",routineId:"job",botId:"b",status:"completed",createdAt:Date.now()}]} as const;
  const handler=createWorkflowRoutes({resolve:()=>visible?{scope,canEdit:true,source}:undefined,
    store:()=>store,tenant:"local",usage:async()=>{if(revoke) visible=false;return []}});
  const call=(path:string,body?:unknown)=>callRoute(handler,{method:body?"POST":"GET",auth,path:"/api/workflows"+path,body});
  try {
    const bound=await call("",{origin});
    expect(bound.status).toBe(200);
    const view=bound.body as unknown as WorkflowView;
    expect((await call("",{origin:{...origin,runId:"r"}})).body.id).toBe(view.id);
    expect((await call("?routineId=job")).body.workflows).toHaveLength(1);
    expect((await call("/"+view.id+"/results?limit=51")).status).toBe(422);
    const mutation={expectedRevision:1,requestId:"q",input:{resultId:view.results[0].id,version:1,verdict:"accepted"}};
    const path="/"+view.id+"/outcomes";
    expect((await call(path,{...mutation,expectedRevision:2})).status).toBe(409);
    expect((await call(path,mutation)).body.summary).toMatchObject({accepted:1});
    expect((await call(path,mutation)).body.summary).toMatchObject({accepted:1});
    revoke=true;
    expect((await call(path,mutation)).status).toBe(404);
    expect((await call("?routineId=job")).body.workflows).toEqual([]);
  } finally { store.close();rmSync(dir,{recursive:true,force:true}); }
});
it("keeps the usage ledger off client-scoped sessions",async()=>{
  let read=false;
  const denied=createWorkflowRoutes({tenant:"local",resolve:()=>({scope:{actor:"a",tenant:"local",audience:{kind:"private",personKey:"a"}},canEdit:false,
    source:{kind:"routine",runs:[]},seesUsage:()=>true}),store:()=>{throw Error("unavailable")}, usage:async()=>{read=true;return []}});
  await callRoute(denied,{auth:{kind:"loopback",scopes:["client"],companionDevice:"phone"},method:"POST",path:"/api/workflows",body:{origin:{kind:"routine",routineId:"r"}}});
  expect(read).toBe(false);
});

it("looks up an authorized historical run or result before slicing the first page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workflow-filter-"));
  const store = createWorkflowStore(join(dir, "workflows.sqlite"));
  const scope = { tenant: "local", actor: "one", audience: { kind: "private", personKey: "one" } } as const;
  const origin = { kind: "routine", routineId: "daily" } as const;
  const runs = Array.from({ length: 55 }, (_, index) => ({
    id: "run-" + index, routineId: "daily", botId: "bot", status: "completed" as const, createdAt: Date.now() + index,
  }));
  const handler = createWorkflowRoutes({ resolve: () => ({ scope, canEdit: true, source: { kind: "routine", runs } }),
    store: () => store, tenant: scope.tenant, usage: async () => [] });
  try {
    const bound = await callRoute(handler, { method: "POST", path: "/api/workflows", auth,
      body: { origin: { ...origin, runId: "run-0" } } });
    const view = bound.body as unknown as WorkflowView;
    expect(view).toMatchObject({ total: 55, results: [{ runId: "run-0" }], summary: { unreviewed: 55 } });
    const get = async (query: string) => (await callRoute(handler, { method: "GET",
      path: "/api/workflows/" + view.id + "/results" + query, auth })).body;
    expect(await get("?runId=run-0&limit=1")).toMatchObject({ total: 1, results: view.results });
    expect((await get("?resultId=" + view.results[0].id)).results).toEqual(view.results);
    expect((await get("?resultId=unknown")).results).toEqual([]);
    expect((await get("")).results).toHaveLength(50);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
