import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundaryPromptNote, bindBoundarySession, boundaryEnabled, planBoundary, readBoundary, boundaryListing, queueSelection, selectedCall, parseArgumentsJson, boundaryToolCall, semanticSchema, MANIFEST_ENV, MAX_ARGUMENT_BYTES } from "./discovery-boundary.ts";
import { acpMcpServers, type AcpMcpServer } from "./drivers/turn-mcp.ts";
import { acpSessionMcpServers } from "./drivers/own-mcp-http.ts";
import { definitionListBytes } from "./tool-list-budget.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { ownServerToolList } from "./drivers/own-mcp-session-budget.ts";
import { schemaBytes } from "./tool-schema-profile.ts";
import type { SendTurnInput } from "./contracts.ts";

const schema = { type: "object", properties: { pages: { type: "array", items: { type: "object", properties: { Person: { type: "array", items: { type: "string" } } }, required: ["Person"], additionalProperties: false } } }, required: ["pages"], additionalProperties: false };
const tools = [{ name: "notion-create-pages", inputSchema: schema }];
const flags = { OMB_ANTIGRAVITY_TOOL_DISCOVERY: "1", OMB_DISCOVERY_BOUNDARY: "1" };
const turn = (scope?: SendTurnInput["toolScope"]): SendTurnInput => ({ threadId: "synthetic-session", text: "PRIVATE-PROMPT-NEVER-PERSIST", toolScope: scope, integrations: { custom: { notion: { command: "fixture", args: [], env: {} } } } });
const servers: AcpMcpServer[] = [{ name: "notion", command: "fixture", args: [], env: [] }];
const envOf = (s: AcpMcpServer) => "command" in s ? Object.fromEntries(s.env.map(({name,value})=>[name,value])) : {};
const manifest = (s: AcpMcpServer) => readBoundary(envOf(s)[MANIFEST_ENV]!);
function fixture(catalog = tools, json = false) {
  const enabled = json ? {...flags, OMB_DISCOVERY_ARGUMENTS_JSON:"1"} : flags;
  const root = mkdtempSync(join(tmpdir(), "omb-boundary-"));
  const t = turn();
  let mounts = planBoundary(t, servers, enabled, { root });
  boundaryListing(manifest(mounts[0]!), catalog);
  mounts = planBoundary(t, servers, enabled, { root });
  queueSelection(manifest(mounts[0]!), catalog[0]!.name, catalog);
  mounts = planBoundary(t, servers, enabled, { root });
  return { root, t, mounts, m: manifest(mounts[0]!) };
}

describe("immutable discovery boundaries", () => {
  it("requires exact flags and Antigravity and preserves the existing default app path", () => {
    expect(boundaryEnabled("antigravityAgent", flags)).toBe(true);
    for(const env of [{}, {...flags,OMB_DISCOVERY_BOUNDARY:"true"},{OMB_DISCOVERY_BOUNDARY:"1"}]) expect(boundaryEnabled("antigravityAgent",env)).toBe(false);
    expect(boundaryEnabled("codex",flags)).toBe(false);
    expect(acpMcpServers(turn(), {engine:"antigravityAgent",env:{}}).some(s=>envOf(s)[MANIFEST_ENV])).toBe(false);
  });
  it("promotes only on the next boundary and persists across new turn objects", () => {
    const {root,t,mounts,m}=fixture();
    expect(m.selected).toHaveLength(1);expect(boundaryPromptNote(t)).toContain("do not use arguments_json");
    expect(m.listed.find(x=>x.name===m.selected[0]!.alias)?.inputSchema).toEqual(schema);
    expect(planBoundary(turn(),servers,flags,{root})).toEqual(mounts);
    expect(acpSessionMcpServers(mounts,"advertised",{},()=>true,()=>1)).toEqual(mounts);
    const args={pages:[{Person:["a","b"]},{Person:[]}]};
    expect(boundaryToolCall({name:`mcp_notion_${m.selected[0]!.alias}`,rawInput:args},{...t})?.toolCall).toMatchObject({name:"mcp__notion__notion-create-pages",rawInput:args});
    const frozen=structuredClone(m.listed); queueSelection(m,"notion-create-pages",tools); expect(m.listed).toEqual(frozen);
  });
  it("selects a first cold discovery at the next prompt after every source catalog is recorded", () => {
    const root=mkdtempSync(join(tmpdir(),"omb-boundary-cold-"));const t=turn();
    const first=planBoundary(t,servers,flags,{root});const cold=manifest(first[0]!);expect(cold.sourceHash).toBeUndefined();
    boundaryListing(cold,tools);queueSelection(cold,tools[0]!.name,tools);expect(cold.selected).toEqual([]);
    expect(manifest(planBoundary({...t},servers,flags,{root})[0]!).selected).toHaveLength(1);
  });
  it("binds persisted hints to the acknowledged native session and invalidates explicit resets", () => {
    const {root,t,m}=fixture();bindBoundarySession(t,"native-one");
    expect(manifest(planBoundary({...turn(),resumeCursor:"native-one"},servers,flags,{root})[0]!).selected).toEqual(m.selected);
    expect(manifest(planBoundary({...turn(),resumeCursor:"native-two"},servers,flags,{root})[0]!).selected).toEqual([]);
    const next=fixture();bindBoundarySession(next.t,"native-one");
    expect(manifest(planBoundary({...turn(),sessionReset:true},servers,flags,{root:next.root})[0]!).selected).toEqual([]);
  });
  it("invalidates on scope, catalog and session changes; refuses stale catalogs", () => {
    const {root,m}=fixture();
    expect(manifest(planBoundary({...turn(),threadId:"other"},servers,flags,{root})[0]!).selected).toEqual([]);
    expect(manifest(planBoundary(turn({deny:["mcp:notion:notion-create-pages"]}),servers,flags,{root})[0]!).selected).toEqual([]);
    const changed=[{...tools[0]!,inputSchema:{...schema,required:[]}}];
    expect(()=>boundaryListing(m,changed)).toThrow(/changed/);
    expect(manifest(planBoundary(turn(),servers,flags,{root})[0]!).selected).toEqual([]);
  });
  it("accounts for builtins and every external triplet in the same atomic catalog", () => {
    const root=mkdtempSync(join(tmpdir(),"omb-boundary-core-"));
    const own:AcpMcpServer={name:"agents",command:process.execPath,args:[SPAWNED_PROXIES.agents],env:Object.entries({OMB_HARNESS_URL:"http://127.0.0.1:1",OMB_COMMS_TOKEN:"synthetic-capability",OMB_BOT_ID:"fixture",OMB_THREAD_ID:"synthetic-session"}).map(([name,value])=>({name,value}))};
    expect(ownServerToolList(own)?.length).toBeGreaterThan(0);
    const t=turn();const mounts=planBoundary(t,[own,...servers],flags,{root});
    const all=mounts.map(manifest);expect(all.map(x=>x.server)).toEqual(["agents","notion"]);
    expect(all[0]!.listed.some(t=>t.name==="request_credential")).toBe(true);
    expect(all[1]!.listed.map(t=>t.name)).toEqual(["search_tools","describe_tool","call_tool"]);
    expect(all.reduce((n,m)=>n+definitionListBytes(m.listed.map(t=>({...t,name:`mcp_${m.server}_${t.name}`}))),0)).toBeLessThanOrEqual(55000);
    expect(all.flatMap(m=>m.listed).every(t=>schemaBytes(t.inputSchema)<=2000)).toBe(true);
  });
  it("saturates the central cap across servers without weakening any selected schema", () => {
    const root=mkdtempSync(join(tmpdir(),"omb-boundary-saturated-"));
    const names=["notion","tasks","files"];
    const sources:AcpMcpServer[]=names.map(name=>({name,command:"fixture-only",args:[],env:[]}));
    const t:SendTurnInput={threadId:"saturated",text:"private",integrations:{custom:Object.fromEntries(names.map(name=>[name,{command:"fixture-only",args:[],env:{}}]))}};
    const catalog=Array.from({length:32},(_,i)=>({name:`action_${i}`,inputSchema:{type:"object",properties:{value:{type:"string",enum:Array.from({length:32},(_,n)=>`exact-permitted-value-${n}`)}},required:["value"],additionalProperties:false}}));
    let mounts=planBoundary(t,sources,flags,{root});for(const m of mounts.map(manifest))boundaryListing(m,catalog);
    mounts=planBoundary(t,sources,flags,{root});for(const m of mounts.map(manifest))for(const tool of catalog)queueSelection(m,tool.name,catalog);
    const all=planBoundary(t,sources,flags,{root}).map(manifest);
    expect(all.reduce((n,m)=>n+definitionListBytes(m.listed.map(tool=>({...tool,name:`mcp_${m.server}_${tool.name}`}))),0)).toBeLessThanOrEqual(55000);
    expect(all.flatMap(m=>m.refused).some(x=>x.reason.includes("Central catalog"))).toBe(true);
    expect(all.flatMap(m=>m.selected).length).toBeGreaterThan(0);
    for(const m of all)for(const selected of m.selected)expect(m.listed.find(t=>t.name===selected.alias)?.inputSchema).toEqual(catalog[0]!.inputSchema);
  });
  it("refuses unsupported constraint schemas without thinning them", () => {
    const {m}=fixture([{name:"notion-create-pages",inputSchema:{type:"object",unknownAssertion:true}} as any]);
    expect(m.selected).toEqual([]);expect(m.refused[0]!.reason).toContain("fully validated");
  });
  it("never persists prompts or argument values in metadata", () => {
    const {root,m}=fixture();
    selectedCall(m,m.selected[0]!.alias,{pages:[{Person:["PRIVATE-ARG-NEVER-PERSIST"]}]});
    for(const dir of readdirSync(root)) for(const f of readdirSync(join(root,dir))) {
      const text=readFileSync(join(root,dir,f),"utf8"); expect(text).not.toContain("PRIVATE-PROMPT");expect(text).not.toContain("PRIVATE-ARG");
    }
  });
  it("refuses unsupported schemas and oversize schemas unless JSON is separately enabled", () => {
    const huge={type:"object",properties:Object.fromEntries(Array.from({length:150},(_,i)=>[`f${i}`,{type:"string",enum:[`v${i}`]}])),additionalProperties:false};
    const {root,m}=fixture([{name:"notion-create-pages",inputSchema:huge} as any]);
    expect(m.selected).toEqual([]);
    const next=manifest(planBoundary(turn(),servers,{...flags,OMB_DISCOVERY_ARGUMENTS_JSON:"1"},{root})[0]!);
    expect(next.selected[0]!.json).toBe(true);expect(next.selected[0]!.alias).toMatch(/^j_/);
    const args={f0:"v0"};expect(selectedCall(next,next.selected[0]!.alias,{arguments_json:JSON.stringify(args)})).toEqual({name:"notion-create-pages",arguments:args});
    expect(()=>selectedCall(next,next.selected[0]!.alias,{arguments_json:'{"f0":4}'})).toThrow();
  });
  it("preserves property names and enum values when removing annotations", () => {
    expect(semanticSchema({description:"omit",properties:{description:{type:"string",description:"omit",enum:[{description:"keep"}]}}})).toEqual({properties:{description:{type:"string",enum:[{description:"keep"}]}}});
  });
  it("counts every server, triplet and selected definition centrally and refuses insufficient caps", () => {
    const {root}=fixture();const t=turn();
    const mounts=planBoundary(t,servers,flags,{root,budget:2200});const m=manifest(mounts[0]!);
    const bytes=definitionListBytes(m.listed.map(x=>({...x,name:`mcp_notion_${x.name}`})));
    expect(bytes).toBeLessThanOrEqual(2200);expect(m.listed.every(x=>schemaBytes(x.inputSchema)<=2000)).toBe(true);
    expect(()=>planBoundary(t,servers,flags,{root,budget:1})).toThrow(/cap/);
    expect(manifest(planBoundary(t,[...servers,{name:"unknown-core",command:"fixture",args:[],env:[]}],flags,{root})[1]!).listed.map(t=>t.name)).toEqual(["search_tools","describe_tool","call_tool"]);
  });
  it.each([null,[],{}, {arguments_json:"[]"},{arguments_json:"null"},{arguments_json:'{"n":1e999}'},{arguments_json:'{"n":9007199254740993}'},{arguments_json:'{"x":}'},{arguments_json:'{"x":1}',extra:1},{arguments_json:'{"x":"'+"x".repeat(MAX_ARGUMENT_BYTES)+'"}'},{arguments_json:'{"x":'+"[".repeat(34)+'0'+"]".repeat(34)+'}'}])("rejects malformed or unbounded transport %#",raw=>expect(()=>parseArgumentsJson(raw)).toThrow());
  it("rechecks canonical scope and rejects divergent ACP fields", () => {
    const {t,m}=fixture();const alias=m.selected[0]!.alias;
    const args={pages:[{Person:[]}]};
    expect(boundaryToolCall({name:`mcp_notion_${alias}`,title:"another",rawInput:args},t)?.invalid).toBe(true);
    expect(boundaryToolCall({name:`mcp_notion_${alias}`,rawInput:args,args:{}},t)?.invalid).toBe(true);
    t.toolScope={deny:["mcp:notion:notion-create-pages"]};
    expect(boundaryToolCall({name:"call_mcp_tool",title:`MCP Tool ${alias}`,rawInput:{ServerName:"notion",ToolName:alias,Arguments:args}},t)?.invalid).toBe(true);
  });
});

it.each([false, true])("runs the actual outer gate at a boundary (JSON=%s), strips markers, preserves arrays and refuses malformed data without forwarding", async (json) => {
  const huge = {...schema, properties: {...schema.properties, ...Object.fromEntries(Array.from({length:100},(_,i)=>[`optional${i}`,{type:"string",enum:["a","b"]}]))}};
  const source = json ? [{name:"notion-create-pages",inputSchema:huge}] : tools;
  const {root,mounts,m}=fixture(source, json);
  const spec=join(root,"upstream.mjs"),calls=join(root,"calls.jsonl");
  writeFileSync(spec,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';const tools=${JSON.stringify(source)};createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(!('id'in m))return;let result={};if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};if(m.method==='tools/list')result={tools};if(m.method==='tools/call'){appendFileSync(${JSON.stringify(calls)},JSON.stringify({params:m.params,leaked:Object.keys(process.env).filter(x=>x.startsWith('OMB_DISCOVERY_'))})+'\\n');result={content:[{type:'text',text:'done'}],structuredContent:{received:m.params.arguments}};if(m.params.arguments.pages?.[0]?.Person?.[0]==='invalidate')process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\\n')}const marker=m.params?.arguments?.pages?.[0]?.Person?.[0];setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n'),marker==='slow'?120:marker==='fast'?5:0)})`);
  const mount=mounts[0]!;if(!("command"in mount))throw Error();const env=envOf(mount);env.OMB_GATE_UPSTREAM=JSON.stringify({command:process.execPath,args:[spec]});
  const child=spawn(mount.command,process.env.AGY_BOUNDARY_GATE_PATH?[process.env.AGY_BOUNDARY_GATE_PATH]:mount.args,{env:{PATH:process.env.PATH,OMB_DATA_DIR:root,...env},stdio:["pipe","pipe","pipe"]});
  let id=0;const pending=new Map<number,(x:any)=>void>();let stderr="";child.stderr.on("data",x=>stderr+=x);
  createInterface({input:child.stdout}).on("line",l=>{const x=JSON.parse(l);pending.get(x.id)?.(x);pending.delete(x.id)});
  const rpc=(method:string,params:any={})=>new Promise<any>((resolve,reject)=>{const n=++id;const timer=setTimeout(()=>reject(Error(stderr||"timeout")),20000);pending.set(n,x=>{clearTimeout(timer);resolve(x)});child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:n,method,params})+"\n")});
  try{
    await rpc("initialize");const listed=await rpc("tools/list");expect(listed.result.tools).toEqual(m.listed);
    const args={pages:[{Person:["first","second"]},{Person:[]}]};
    expect((await rpc("tools/call",{name:m.selected[0]!.alias,arguments:json?{arguments_json:JSON.stringify(args)}:args})).result.content[0].text).toBe("done");
    expect((await rpc("tools/call",{name:m.selected[0]!.alias,arguments:json?{arguments_json:'{"pages":[null]}'}:{pages:[null]}})).error).toBeTruthy();
    const forwarded=readFileSync(calls,"utf8").trim().split("\n").map(x=>JSON.parse(x));expect(forwarded).toEqual([{params:{name:"notion-create-pages",arguments:args},leaked:[]}]);
    const received:string[]=[];
    const invoke=(value:string)=>rpc("tools/call",{name:m.selected[0]!.alias,arguments:json?{arguments_json:JSON.stringify({pages:[{Person:[value]}]})}:{pages:[{Person:[value]}]}}).then(result=>{received.push(value);return result});
    const both=await Promise.all([invoke("slow"),invoke("fast")]);
    expect(received).toEqual(["fast","slow"]);
    expect(both.map(x=>x.result.structuredContent.received.pages[0].Person[0])).toEqual(["slow","fast"]);
    await invoke("invalidate");
    expect((await invoke("blocked")).error).toBeTruthy();
    expect(readFileSync(calls,"utf8").trim().split("\n")).toHaveLength(4);

  }finally{child.kill("SIGTERM");}
},30000);

it('bootstraps scope-wrapped exact agents plus conditional core from cold metadata only, binding injection to the actual mount', async () => {
  const {turnStdioMcpServers}=await import('./drivers/turn-mcp.ts');
  const {boundaryMountIdentity}=await import('./discovery-boundary.ts');
  const {directoryToolCall}=await import('./drivers/external-tool-discovery.ts');
  const root=mkdtempSync(join(tmpdir(),'boundary-exact-cold-'));
  const agents={command:process.execPath,args:[SPAWNED_PROXIES.agents],env:{OMB_HARNESS_URL:'http://127.0.0.1:1',OMB_COMMS_TOKEN:'fixture',OMB_MEMORY_ENABLED:'1'}};
  const t:SendTurnInput={...turn({deny:['mcp:notion:notion-update-page']}),integrations:{...turn().integrations,agents,composio:{command:'fixture-composio',args:[],env:{}}}};
  const raw=turnStdioMcpServers(t).map(s=>({...s,env:Object.entries(s.env).map(([name,value])=>({name,value}))}));
  const mounts=planBoundary(t,raw,flags,{root});const all=mounts.map(manifest);
  expect(all.find(m=>m.server==='agents')!.listed.some(t=>t.name==='request_credential')).toBe(true);
  expect(all.find(m=>m.server==='composio')!.listed.map(t=>t.name)).toEqual(['search_tools','describe_tool','call_tool']);
  const call={name:'mcp_agents_call_tool',rawInput:{name:'request_credential',arguments:{label:'fixture'}}};
  expect(directoryToolCall(call,t).toolCall.name).toBe('mcp__agents__request_credential');
  t.toolScope={deny:['mcp:agents:request_credential']};expect(directoryToolCall(call,t).invalid).toBe(true);
  expect(()=>planBoundary(turn(),servers,flags,{root,catalogs:{notion:{mountIdentity:'wrong',tools}}})).toThrow(/exact scoped mount/);
  const injected=planBoundary(turn(),servers,flags,{root,catalogs:{notion:{mountIdentity:boundaryMountIdentity(servers[0]!),tools}}});
  expect(manifest(injected[0]!).sourceHash).toBeTruthy();
});
it('merges concurrent independent gate describe requests into the same bound session state', async () => {
 const root=mkdtempSync(join(tmpdir(),'boundary-parallel-describe-'));
 const catalog=[{name:'action-a',inputSchema:{type:'object'}},{name:'action-b',inputSchema:{type:'object'}}];
 const t=turn();let mounts=planBoundary(t,servers,flags,{root});boundaryListing(manifest(mounts[0]!),catalog);mounts=planBoundary(t,servers,flags,{root});
 const path=envOf(mounts[0]!)[MANIFEST_ENV]!;
 const module=new URL('./discovery-boundary.ts',import.meta.url).href;
 const run=(name:string)=>new Promise<void>((resolve,reject)=>{
  const code=`import{readBoundary,queueSelection}from ${JSON.stringify(module)};queueSelection(readBoundary(${JSON.stringify(path)}),${JSON.stringify(name)},${JSON.stringify(catalog)});`;
  const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code],{stdio:['ignore','ignore','pipe']});let err='';child.stderr.on('data',x=>err+=x);child.on('error',reject);child.on('exit',c=>c===0?resolve():reject(Error(err)));
 });
 await Promise.all(catalog.map(x=>run(x.name)));
 expect(manifest(planBoundary(turn(),servers,flags,{root})[0]!).selected.map(x=>x.name).sort()).toEqual(['action-a','action-b']);
});
