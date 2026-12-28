import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CampaignReport } from "../../shared/workflows.ts";
import { workflowState } from "../host/workflows.ts";
import { callRoute } from "../routes/call-route.ts";
import { createWorkflowStore } from "./store.ts";

const cleanups: (()=>void)[] = [];
afterEach(()=>{ for (const close of cleanups.splice(0)) close(); });
const draft = {problem:"Small agencies lose track of approvals",outcome:"Accept a first job",budget:300,currency:"USD"};
const spend = "snapshot,campaign,creative,date,currency,spend\n";
const customers = "customer,campaign,creative,signup,accepted,paid,retained\n";
const line = "private-export,sprint,first,2025-01-01,USD,300";
const active = "sprint,first,2025-01-01,2025-01-08,2025-01-31,2025-01-31";
const valid = {spendCsv:spend+line+"\n"+line,outcomesCsv:customers+["secret-customer","b","c","b"].map(key=>key+","+active).join("\n"),
  asOf:"2025-01-31"};
const work = {groupId:"room",threadId:"brief"};
const bot = {botId:"bot"};
const read = "compare-campaigns", propose = "propose-experiment", upload = "import-cohort";

function fixture(team=false) {
  const dir=mkdtempSync(join(tmpdir(),"campaigns-"));
  const path=join(dir,"workflows.sqlite");
  const host=workflowState(dir,team);
  cleanups.push(()=>{host.close();rmSync(dir,{recursive:true,force:true});});
  const state={actor:"owner",level:"edit",live:true,visible:true,private:false,confined:false,frozen:false,hidden:false};
  const item={...work,createdAt:1,updatedAt:2,state:"done",createdBy:{kind:"person",id:"owner",name:"Owner"},
    title:"Sensitive support title",handoff:{review:true,phase:"approved",target:{kind:"bot",id:"bot"},
      deliveries:[{by:"bot",at:1,reviewer:"Owner",text:"Raw support transcript"}]}};
  const visible={bot:()=>state.visible,group:()=>true,thread:()=>true,member:true,level:()=>state.level};
  const external=vi.fn(()=>{ throw Error("unexpected external action"); });
  const route=host.routes({
    actor:()=>state.actor, visible:()=>visible, reviewers:()=>state.live?["owner","reader"].map(id=>({id,visible})):[],
    privateTo:()=>state.private?"another":null,confined:()=>state.confined,shared:()=>false,
    store:{bot:(id:string)=>id==="bot"?{id,createdAt:1,hidden:state.hidden}:undefined,
      group:()=>({id:"room",memberIds:["bot"]}),groupTaskByThread:()=>({threadId:"brief"}),activePath:external},
    routineRoutes:{moveFrozen:()=>state.frozen},board:{get:()=>item,onChange:()=>()=>{},move:external,create:external},
    setupApps:external,compareModel:external,
  } as unknown as Parameters<typeof host.routes>[0]);
  const auth={kind:"loopback",scopes:["client"],companionDevice:"phone"} as const;
  const call=(action:string,input:object={})=>callRoute(route,{method:"POST",auth,path:"/api/workflows/"+action,
    body:{target:team?work:bot,...input}});
  const ok=async(action:string,input:object={})=>{
    const response=await call(action,input);
    expect(response.status,JSON.stringify(response.body)).toBe(200);
    return response.body as unknown as CampaignReport;
  };
  const begin=async()=>ok(propose,{...(await version("draft")),...draft});
  const version=async(requestId:string)=>({requestId,fingerprint:(await ok(read)).fingerprint});
  async function mapped(ids=["first"]) {
    const report=await begin();
    return ok(propose,{requestId:"map",fingerprint:report.fingerprint,
      assignments:ids.map((creative,i)=>({creative,id:report.concepts[i].id}))});
  }
  return {host,state,item,path,external,call,ok,begin,version,mapped};
}

it("drafts three experiments offline, requires a human shortlist for mapping and keeps independent CSV evidence",async()=>{
  const f=fixture();
  await f.ok(upload,{...valid,...await f.version("csv")});
  const initial=await f.begin();
  expect(initial.rows[0].cac).toBe(100);
  expect(initial.concepts).toHaveLength(3);
  expect(new Set(initial.concepts.map(c=>c.hypothesis)).size).toBe(3);
  for(const c of initial.concepts) {
    expect(c.conversion).toContain(draft.outcome);
    expect(c.stop).toContain("300");
    expect(c.creative).toBeUndefined();
  }
  const v=await f.version("map");
  const [a,b]=initial.concepts.map(c=>c.id);
  const choice={id:a,creative:"first"};
  for(const assignments of [[{...choice,id:"other"}],[choice,choice],[choice,{...choice,id:b}],[choice,{...choice,creative:"other"}]]) {
    expect((await f.call(propose,{...v,assignments})).status).toBe(422);
  }
  const selected=await f.ok(propose,{...v,assignments:[choice]});
  expect(selected.concepts[0].creative).toBe("first");
  const updated=await f.ok(propose,{...await f.version("change"),assignments:[{id:b,creative:"other"}]});
  expect(updated.rows).toEqual(initial.rows);
  expect(updated.warnings.join(" ")).toMatch(/no spend/i);
  expect(f.external).not.toHaveBeenCalled();
});

it("deduplicates snapshots and customers, persists only aggregates, and rejects conflicting receipts or stale writes",async()=>{
  const f=fixture();
  const report=await f.mapped();
  const request={...valid,requestId:"csv",fingerprint:report.fingerprint};
  const result=await f.ok(upload,request);
  expect(result).toMatchObject({coverage:1,unmatched:0,multiTouch:0,immature:0,warnings:[],
    rows:[{spend:300,signups:3,activated:3,retained:3,cac:100}]});
  expect(result.rows[0].recommendation).toMatch(/test/i);
  expect(JSON.stringify(result)).not.toMatch(/secret-customer|private-export/);
  f.host.close();
  expect(readFileSync(f.path,"utf8")).not.toMatch(/secret-customer|private-export|customer,campaign/);
  copyFileSync(f.path,f.path+".backup");
  expect(await f.ok(upload,request)).toEqual(result);
  expect((await f.call(upload,{...request,requestId:"stale"})).status).toBe(409);
  expect((await f.call(upload,{...request,outcomesCsv:customers})).status).toBe(409);
  expect((await f.ok(upload,{...valid,...await f.version("duplicate")})).rows).toEqual(result.rows);
  f.host.forget(bot);
  expect((await f.ok(read)).rows).toEqual([]);
  f.host.close();
  copyFileSync(f.path+".backup",f.path);
  expect(await f.ok(read)).toEqual(result);
});

it("excludes ambiguous acquisitions, incomplete joins and out-of-window signups from coverage",async()=>{
  const f=fixture();
  await f.mapped();
  const outcomesCsv=customers+["a,"+active,"b,"+active,"b,"+active.replace("first","second"),","+active,
    "c,"+active.replace("first",""),"d,"+active.replace("01-01","01-02")].join("\n");
  const report=await f.ok(upload,{...valid,...await f.version("csv"),outcomesCsv});
  expect(report).toMatchObject({coverage:0.2,unmatched:3,multiTouch:1,rows:[{signups:1,retained:1,cac:null}]});
  expect(report.warnings.join(" ")).toMatch(/coverage/i);
});

it("requires day-30 paid activity and counts activation through the seventh day only",async()=>{
  const f=fixture();
  await f.mapped();
  const outcomesCsv=customers+["a,sprint,first,2025-01-01,2025-01-09,2025-02-01,2025-01-31",
    "b,sprint,first,2025-01-01,,,2025-01-31","c,sprint,first,2025-01-01,2025-01-08,2025-01-02,2025-02-01"].join("\n");
  const report=await f.ok(upload,{...valid,...await f.version("csv"),asOf:"2025-02-01",outcomesCsv});
  expect(report.rows[0]).toMatchObject({signups:3,activated:1,retained:0,cac:null});
  expect(report.rows[0].recommendation).not.toMatch(/scale/i);
});

it("separates young and mixed-currency cohorts and flags missing or ambiguous mappings",async()=>{
  const f=fixture();
  await f.mapped(["first","missing"]);
  const result=await f.ok(upload,{...valid,...await f.version("young"),asOf:"2025-01-30",
    outcomesCsv:customers+"a,sprint,first,2025-01-01,,,\n"});
  expect(result.immature).toBe(1);
  expect(result.rows[0].cac).toBeNull();
  expect(result.warnings.join(" ")).toMatch(/missing|no spend/i);
  for(const [extra,warning] of [[line.replace("USD","EUR"),/currenc/i],[line.replace("sprint","autumn"),/campaign/i]] as const) {
    const mixed=await f.ok(upload,{...valid,...await f.version(extra),spendCsv:spend+line+"\n"+extra});
    expect(mixed.warnings.join(" ")).toMatch(warning);
    expect(mixed.rows).toHaveLength(2);
    expect(mixed.rows.every(r=>r.cac===null && !/scale/i.test(r.recommendation))).toBe(true);
  }
});

it("validates strictly and keeps the previous snapshot on failure",async()=>{
  const f=fixture();
  const report=await f.mapped();
  for(const patch of [{audience:"team"},{asOf:"2099-01-01"},{asOf:"2025-02-29"},{outcomesCsv:customers+"a,"+active.replace("01-08","02-01")},
    {spendCsv:spend+line.replace("300","NaN")},{spendCsv:spend+line.replace("private-export","")},
    {spendCsv:spend+line+"\n"+line.replace("300","200")},{spendCsv:spend+line.replace("300","-1")},
    {outcomesCsv:customers+"a@example.com,"+active},{spendCsv:'"bad header'},{spendCsv:"x".repeat(400001)}]) {
    const result=await f.call(upload,{...valid,requestId:"csv",fingerprint:report.fingerprint,...patch});
    expect(result.status).toBe(422);
    expect(JSON.stringify(result)).not.toMatch(/secret-customer|private-export|example.com/);
  }
  expect(await f.ok(read)).toEqual(report);
});

it("isolates private drafts by actor and rejects lost bot access even on replay",async()=>{
  const f=fixture(true);
  const request={target:bot,...draft,requestId:"private",fingerprint:(await f.ok(read,{target:bot})).fingerprint};
  await f.ok(propose,request);
  f.state.actor="reader";
  expect((await f.ok(read,{target:bot})).concepts).toHaveLength(0);
  f.state.actor="owner";
  f.state.level="view";
  expect((await f.call(propose,request)).status).toBe(403);
  f.state.level="edit";
  f.state.visible=false;
  expect((await f.call(propose,request)).status).toBe(404);
  f.state.visible=true;
  f.host.forget({personKey:"owner"});
  expect((await f.ok(read,{target:bot})).concepts).toHaveLength(0);
});

it("pins a reviewed Work delivery, authorizes readers separately and never reads support text",async()=>{
  const f=fixture(true);
  const chosen=await f.mapped();
  const request={...valid,requestId:"csv",fingerprint:chosen.fingerprint};
  await f.ok(upload,request);
  f.state.actor="reader";
  const report=await f.ok(read);
  expect(report).toMatchObject({canEdit:false,rows:[{cac:100}]});
  expect(JSON.stringify(report)).not.toMatch(/support|secret-customer/i);
  expect((await f.call(upload,request)).status).toBe(403);
  f.state.actor="owner";
  for(const patch of [{private:true},{confined:true},{live:false},{hidden:true},{visible:false}]) {
    const before={...f.state};
    Object.assign(f.state,patch);
    expect((await f.call(read)).status).toBe(404);
    expect((await f.call(upload,request)).status).toBe(404);
    Object.assign(f.state,before);
  }
  f.item.handoff.phase="returned";
  expect((await f.call(read)).status).toBe(404);
  f.item.handoff.phase="approved";
  f.item.updatedAt++;
  expect((await f.call(upload,request)).status).toBe(409);
  expect((await f.ok(read)).rows).toHaveLength(0);
  f.item.updatedAt--;
  f.host.forget({threadId:"brief"});
  expect((await f.ok(read)).concepts).toHaveLength(0);
  expect(f.external).not.toHaveBeenCalled();
});

it("compares like-for-like exports and declines cross-window recommendations",async()=>{
  const f=fixture();
  const spendCsv='\uFEFFcampaign,creative,snapshot,date,currency,spend\r\n"sprint, one",first,ref,2025-01-01,USD,200.25\r\n'+
    '"sprint, one",first,second-export,2025-01-01,USD,200.25\r\nsprint,second,ref,2025-01-01,USD,300.10';
  const outcomesCsv=customers+"a,"+active.replace("sprint",'"sprint, one"')+"\nb,"+active.replace("first","second");
  const results=await f.ok(upload,{...await f.version("two"),spendCsv,outcomesCsv,asOf:"2025-02-01"});
  expect(results.rows).toMatchObject([{cac:200.25,recommendation:expect.stringMatching(/test again/i)},
    {cac:300.1,recommendation:expect.stringMatching(/hold/i)}]);
  const changed=await f.ok(upload,{...await f.version("dates"),outcomesCsv,asOf:"2025-02-01",
    spendCsv:spendCsv+"\nsprint,second,ref,2025-01-02,USD,20"});
  expect(changed.warnings.join(" ")).toMatch(/same spend dates/i);
  expect(changed.rows.every(row=>row.cac===null)).toBe(true);
});

it("rejects unsafe brief fields and credentials included as creative IDs",async()=>{
  const f=fixture(true);
  const version=await f.version("unsafe");
  for (const problem of ["A customer at hello@example.org","See https://example.org","Team\nPrivate"]) {
    expect((await f.call(propose,{...version,...draft,problem})).status).toBe(422);
  }
  const token="ghp_"+"X".repeat(30);
  expect((await f.call(upload,{...version,...valid,spendCsv:spend+line.replace("first",token)})).status).toBe(422);
  expect((await f.ok(read)).rows).toEqual([]);
});

it("blocks reused command IDs in both directions and clears requests with their source",async()=>{
  const f=fixture();
  await f.begin();
  const store=createWorkflowStore(f.path);
  const scope={tenant:"personal",actor:"owner",audience:{kind:"private",personKey:"owner"}} as const;
  const bind=(requestId:string)=>store.bind(scope,{kind:"routine",routineId:"work"},{owner:"owner",requestId});
  try {
    expect(()=>bind("draft")).toThrow(expect.objectContaining({status:409}));
    bind("bound");
    expect((await f.call(upload,{...valid,...await f.version("bound")})).status).toBe(409);
    f.host.forget(bot);
    expect(store.db.prepare("SELECT * FROM workflow_campaign_requests").all()).toEqual([]);
  } finally { store.close(); }
});

it.each(["415-555-0123","draft /Users/alex/private","a@example.org"])("rejects private details in campaign labels and mappings: %s",async label=>{
  const f=fixture(true);
  const initial=await f.begin();
  const version=await f.version("invalid");
  const assignments=[{id:initial.concepts[0].id,creative:label}];
  expect((await f.call(propose,{...version,assignments})).status).toBe(422);
  for (const field of ["sprint","first"]) {
    const response=await f.call(upload,{...valid,...version,spendCsv:spend+line.replace(field,label)});
    expect(response.status).toBe(422);
    expect(JSON.stringify(response)).not.toContain(label);
    expect((await f.call(upload,{...valid,...version,outcomesCsv:customers+"a,"+active.replace(field,label)})).status).toBe(422);
  }
  expect(await f.ok(read)).toEqual(initial);
});

it("ranks only eligible rows after the human shortlist changes",async()=>{
  const f=fixture();
  const initial=await f.begin();
  const spendCsv=spend+[line,line.replace("sprint","other"),line.replace("first","second").replace("300","500")].join("\n");
  const outcomesCsv=customers+["a,"+active,"b,"+active.replace("sprint","other"),"c,"+active.replace("first","second")].join("\n");
  const report=await f.ok(upload,{...await f.version("csv"),asOf:valid.asOf,spendCsv,outcomesCsv});
  expect(report.rows[2].recommendation).toMatch(/hold/i);
  const assignments=[{id:initial.concepts[0].id,creative:"first"}];
  const filtered=await f.ok(propose,{...await f.version("map"),assignments});
  expect(filtered.rows).toMatchObject([{cac:null},{cac:null},{cac:500,recommendation:expect.stringMatching(/test again/i)}]);
  expect(await f.ok(read)).toEqual(filtered);
  const restored=await f.ok(propose,{...await f.version("remap"),assignments:[{id:assignments[0].id,creative:"second"}]});
  expect(restored.rows).toEqual(report.rows);
});
