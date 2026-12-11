import { acpMcpServers } from "./drivers/turn-mcp.ts";
import { ownServerToolList } from "./drivers/own-mcp-session-budget.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import type { AcpMcpServer } from "./drivers/turn-mcp.ts";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPTURE_RECORD_ENV, CAPTURE_TURN, bindCaptureSession, captureMounts, captureRecordList, completeCapture, markCaptureTurn } from "./discovery-capture.ts";
import { discoveryPilotAdmission, PILOT_ENV, withDiscoveryPilot, discoveryPilotStatus } from "./discovery-pilot.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
const tools=[{name:"example",description:"Exact schema",inputSchema:{type:"object",properties:{people:{type:"array",items:{type:"string"}}}}}];
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"capture-test-"));
 const turn={botId:"traveler",threadId:"fresh",text:"PRIVATE TURN SENTINEL",integrations:{agents:{command:"node",args:[],env:{OMB_COMMS_TOKEN:"SECRET SENTINEL"}}}} as SendTurnInput;
 markCaptureTurn(turn,Date.now()+60_000);
 const mounted=captureMounts(turn,[{name:"notion",command:"/never-launch",args:["SECRET SENTINEL"],env:[{name:"SECRET_TOKEN",value:"SECRET SENTINEL"}]}],{},root) as Array<Extract<AcpMcpServer,{command:string}>>;
 const path=mounted[0].env.find(e=>e.name===CAPTURE_RECORD_ENV)!.value;
 return{root,turn,mounted,path};
}
describe("exact metadata-only capture",()=>{
 it("is absent by default and isolates bot/thread/generation hashes",()=>{
  const s=[{name:"notion",command:"no",args:[],env:[]}];expect(captureMounts({threadId:"x",text:""},s,{})).toBe(s);
  const a=fixture(),b=fixture();expect(a.path).not.toBe(b.path);
  expect(()=>completeCapture(a.turn)).toThrow("incomplete");
  captureRecordList(a.path,tools);expect(()=>completeCapture(b.turn)).toThrow("incomplete");
 });
 it("persists only whitelisted metadata, binds first list/native hash and refuses drift",()=>{
  const f=fixture();captureRecordList(f.path,tools);bindCaptureSession(f.turn,"PRIVATE NATIVE SESSION");
  expect(completeCapture(f.turn)).toMatchObject({mounts:1,originalTools:1});
  const session=join(f.root,readdirSync(f.root).find(n=>n.length===64)!);
  const all=readdirSync(session).map(n=>readFileSync(join(session,n),'utf8')).join('');
  for(const bad of ["SECRET SENTINEL","PRIVATE TURN SENTINEL","PRIVATE NATIVE SESSION","/never-launch","SECRET_TOKEN"])expect(all).not.toContain(bad);
  captureRecordList(f.path,tools);
  expect(()=>captureRecordList(f.path,[{...tools[0],name:"changed"}])).toThrow("drift");
  expect(()=>captureRecordList(f.path,[...tools,...tools])).toThrow("Invalid");
 });
 it("refuses constructor/list mismatch and metadata over quota",()=>{
  const f=fixture(),m=f.mounted[0];
  const other={...f.turn,threadId:"new"};markCaptureTurn(other,Date.now()+60_000);
  const mounts=captureMounts(other,[{name:"notion",command:"no",args:[],env:[]}],{notion:tools},f.root) as Array<Extract<AcpMcpServer,{command:string}>>;
  const path=mounts[0].env.find(e=>e.name===CAPTURE_RECORD_ENV)!.value;
  expect(()=>captureRecordList(path,[{...tools[0],name:"wrong"}])).toThrow("mismatch");
  expect(()=>captureRecordList(f.path,[{...tools[0],description:"x".repeat(4*1024*1024)}])).toThrow("bound");expect(m.name).toBe("notion");
 });
 it("admits only the exact cold capture target, never a prestart/resume, with loaded readback",async()=>{
  const target={botId:"traveler",threadId:"fresh",expiresAt:Date.now()+60_000,mode:"capture"};
  const env={[PILOT_ENV]:JSON.stringify(target)};
  expect(()=>discoveryPilotAdmission("antigravityAgent",env,{botId:"wrong",threadId:"fresh"})).toThrow();
  let saw=false;const instance={driverKind:"antigravityAgent",adapter:{hasSession:()=>false,sendTurn:async(t:SendTurnInput)=>{saw=Boolean((t as unknown as Record<symbol,unknown>)[CAPTURE_TURN]);return{turnId:"capture"}},prestart:{start:async()=>true}}} as unknown as ProviderInstance;
  withDiscoveryPilot(instance,env);expect(discoveryPilotStatus(instance)?.capture.enabled).toBe(true);
  await instance.adapter.sendTurn({botId:"traveler",threadId:"fresh",text:""});expect(saw).toBe(true);
  await expect(instance.adapter.sendTurn({botId:"traveler",threadId:"fresh",text:"",resumeCursor:"old"})).rejects.toThrow();
  await expect(instance.adapter.prestart!.start({botId:"traveler",threadId:"fresh",text:""})).rejects.toThrow();
 });
 it("actual gate records first-list and strips markers; every execute is rejected before backend",async()=>{
  const f=fixture(),backend=join(f.root,"backend.mjs"),events=join(f.root,"events");
  writeFileSync(backend,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';for await(const l of createInterface({input:process.stdin})){const m=JSON.parse(l);if(!('id'in m))continue;let result={};if(m.method==='initialize'){appendFileSync(process.env.EVENTS,JSON.stringify({marker:process.env.OMB_DISCOVERY_CAPTURE_RECORD??null})+'\\n');result={protocolVersion:'2024-11-05',capabilities:{tools:{}}}}if(m.method==='tools/list')result={tools:${JSON.stringify(tools)}};if(m.method==='tools/call')appendFileSync(process.env.EVENTS,'FORWARDED');process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')}`);
  const descriptor=f.mounted[0],env=Object.fromEntries(descriptor.env.map(e=>[e.name,e.value]));env.OMB_GATE_UPSTREAM=JSON.stringify({command:process.execPath,args:[backend],env:{EVENTS:events}});
  const child=spawn(descriptor.command,descriptor.args,{env:{...process.env,...env},stdio:['pipe','pipe','pipe']});child.stderr.resume();
  const pending=new Map<number,(m:Record<string,unknown>)=>void>();let id=0;
  createInterface({input:child.stdout}).on('line',l=>{const m=JSON.parse(l);pending.get(m.id)?.(m)});
  const request=(method:string,params={})=>new Promise<Record<string,unknown>>((resolve,reject)=>{const n=++id;const timer=setTimeout(()=>reject(Error('RPC timeout')),10000);pending.set(n,m=>{clearTimeout(timer);pending.delete(n);resolve(m)});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n')});
  try{
   await request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
   await request('tools/list');expect(completeCapture(f.turn).originalTools).toBe(1);
   const denied=await request('tools/call',{name:'example',arguments:{people:['a']}});expect(denied.error).toBeDefined();
   expect(readFileSync(events,'utf8')).not.toContain('FORWARDED');expect(JSON.parse(readFileSync(events,'utf8').trim()).marker).toBeNull();
  }finally{child.kill('SIGTERM');}
 },15000);
});

it("captures the exact agents constructor before scope wrapping, with scoped declarations only",()=>{
 const agents={command:process.execPath,args:[SPAWNED_PROXIES.agents],env:{OMB_HARNESS_URL:"http://127.0.0.1:1",OMB_COMMS_TOKEN:"NEVER PERSIST TOKEN",OMB_BOT_ID:"scoped",OMB_THREAD_ID:"fresh"}};
 const turn:SendTurnInput={botId:"scoped",threadId:"fresh",text:"never",toolScope:{deny:["mcp:agents:memory_update"]},integrations:{agents}};
 markCaptureTurn(turn,Date.now()+60_000);
 const mounts=acpMcpServers(turn,{engine:"antigravityAgent",env:{}});
 const mount=mounts[0] as Extract<AcpMcpServer,{command:string}>;
 const path=mount.env.find(e=>e.name===CAPTURE_RECORD_ENV)!.value;
 const record=JSON.parse(readFileSync(path,"utf8"));expect(record.constructorSchemaHash).toMatch(/^[a-f0-9]{64}$/);
 const expected=ownServerToolList({name:"agents",...agents,env:Object.entries(agents.env).map(([name,value])=>({name,value}))})!.filter(t=>t.name!=="memory_update");
 captureRecordList(path,expected);expect(completeCapture(turn).originalTools).toBe(expected.length);
 expect(JSON.stringify(JSON.parse(readFileSync(path,"utf8")))).not.toContain("NEVER PERSIST TOKEN");
});
