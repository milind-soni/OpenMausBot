import { mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAcpDriver } from "./core.ts";
import { recordEvents } from "../../testing/events.ts";
import { acpMcpServers, type AcpMcpServer } from "../turn-mcp.ts";
import { boundaryListing, queueSelection, readBoundary, MANIFEST_ENV, semanticSchema } from "../../discovery-boundary.ts";
import type { SendTurnInput } from "../../contracts.ts";
import realTools from "../../testing/fixtures/notion-boundary-tools.json" with { type: "json" };

const flags={OMB_ANTIGRAVITY_TOOL_DISCOVERY:"1",OMB_DISCOVERY_BOUNDARY:"1",OMB_DISCOVERY_ARGUMENTS_JSON:"1"};
const envOf=(s:AcpMcpServer)=>"command"in s?Object.fromEntries(s.env.map(({name,value})=>[name,value])):{};
const get=(s:AcpMcpServer)=>readBoundary(envOf(s)[MANIFEST_ENV]!);
const cli=new URL("../../testing/fake-acp-cli.ts",import.meta.url).pathname;

it.each(["typed","json"])("production approval binds %s selection to original arguments once across persisted session boundaries",async(mode)=>{
 const root=mkdtempSync(join(tmpdir(),"omb-boundary-approval-")),answer=join(root,"answer"),dump=join(root,"spawn.json");
 const threadId=`boundary-approval-${mode}`;const rpc=join(root,"rpc.ndjson");
 const input:SendTurnInput={threadId,cwd:root,text:"Fixture only",approvalMode:"ask",integrations:{custom:{notion:{command:"fixture-only",args:[],env:{}}}}};
 const schema=mode==="json"?realTools.find(x=>x.name==="notion-create-pages")!.inputSchema:{type:"object",properties:{pages:{type:"array",items:{type:"object",properties:{Person:{type:"array",items:{type:"string"}}},required:["Person"],additionalProperties:false}}},required:["pages"],additionalProperties:false};
 const tools=[{name:"notion-create-pages",inputSchema:semanticSchema(schema)}];
 let mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});boundaryListing(get(mounts[0]!),tools);
 mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});queueSelection(get(mounts[0]!),"notion-create-pages",tools);
 mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});const m=get(mounts[0]!);expect(m.selected).toHaveLength(1);expect(m.selected[0]!.json).toBe(mode==="json");
 const args=mode==="json"?{pages:[{properties:{title:"Synthetic",Person:["a","b"]}},{properties:{Person:[]}}]}:{pages:[{Person:["a","b"]},{Person:[]}]};
 const raw={ServerName:"notion",ToolName:m.selected[0]!.alias,Arguments:mode==="json"?{arguments_json:JSON.stringify(args)}:args};
 const call={toolCallId:"selected-fixture",name:"call_mcp_tool",title:`MCP Tool ${m.selected[0]!.alias}`,kind:"execute",rawInput:raw,args:raw};
 const driver=createAcpDriver({driverKind:"antigravityAgent",displayName:"Boundary fixture",defaultCli:cli,nativeSource:"boundary-fixture.acp",loginNote:"unused",models:{default:"fixture",options:[{id:"fixture",label:"Fixture"}]},spawnArgs:()=>[],pickAuthMethod:()=>null,authFailure:"continue",isAuthenticated:()=>true,restartOnMcpChange:true});
 for(let restart=0;restart<2;restart++){
  const instance=await driver.create({instanceId:`boundary-${mode}`,displayName:"Fixture",enabled:true,config:driver.defaultConfig(),environment:{...flags,FAKE_ACP_MODE:"permission",FAKE_ACP_PERMISSION_TOOL_CALL:JSON.stringify(call),FAKE_ACP_PERMISSION_ANSWER:answer,FAKE_ACP_ALLOW_ALWAYS:"1",FAKE_ACP_DUMP:dump,FAKE_ACP_DUMP_PROMPT:"1",FAKE_ACP_RPC_APPEND_FILE:rpc}});
  const events=recordEvents(instance.adapter);
  try{
   const{turnId}=await instance.adapter.sendTurn({...input,...(restart?{resumeCursor:"fake-acp-session"}:{})});
   const request=await events.until(e=>["request.opened","turn.completed"].includes(e.type)&&e.turnId===turnId);
   if(request.type!=="request.opened")throw Error("Expected selected action approval");
   expect(request).toMatchObject({type:"request.opened",tool:"mcp__notion__notion-create-pages",requiresExplicitApproval:true});expect(request.allowSession).not.toBe(true);
   expect(request.summary).toContain('"Person"');expect(request.summary).not.toContain("arguments_json");
   const mounted=JSON.parse(readFileSync(dump+".mcp.json","utf8"));expect(get(mounted[0]).selected).toEqual(m.selected);
   await instance.adapter.respondToRequest(threadId,request.requestId!,{behavior:"allow",always:true});await events.until(e=>e.type==="turn.completed"&&e.turnId===turnId);expect(readFileSync(answer,"utf8")).toBe("allow-once");
   const prompt=JSON.parse(readFileSync(dump+".prompt.json","utf8"));
   const note=prompt.find((x:{text?:string})=>x.text?.startsWith("Selected MCP transports"));
   expect(note.text).toContain(mode==="json"?'pass ONLY {"arguments_json"':'do not use arguments_json');
  }finally{events.stop();await instance.dispose()}
 }
});


it("does not replay accepted prompts or selected completed writes after a provider failure",async()=>{
 const root=mkdtempSync(join(tmpdir(),"omb-boundary-history-"));
 const failure=join(root,"failure.json"),updates=join(root,"updates.json"),rpc=join(root,"rpc.ndjson");
 const input:SendTurnInput={threadId:"selected-history",cwd:root,text:"Fixture batch",integrations:{custom:{notion:{command:"fixture-only",args:[],env:{}}}}};
 const tools=[{name:"notion-create-pages",inputSchema:{type:"object",properties:{Person:{type:"array",items:{type:"string"}}},required:["Person"],additionalProperties:false}}];
 let mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});boundaryListing(get(mounts[0]!),tools);
 mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});queueSelection(get(mounts[0]!),"notion-create-pages",tools);
 mounts=acpMcpServers({...input},{engine:"antigravityAgent",env:flags});const m=get(mounts[0]!);
 const rawInput={ServerName:"notion",ToolName:m.selected[0]!.alias,Arguments:{Person:["fixture-a","fixture-b"]}};
 writeFileSync(failure,JSON.stringify({code:-32603,message:"Internal error"}));
 writeFileSync(updates,JSON.stringify([0,1,2].flatMap(i=>[
  {update:{toolCallId:`selected-${i}`,name:"call_mcp_tool",title:`MCP Tool ${m.selected[0]!.alias}`,kind:"execute",rawInput,sessionUpdate:"tool_call",status:"in_progress"}},
  {update:{toolCallId:`selected-${i}`,name:"call_mcp_tool",title:`MCP Tool ${m.selected[0]!.alias}`,kind:"execute",rawInput,sessionUpdate:"tool_call_update",status:"completed",rawOutput:{text:"fixture result"}}},
 ])));
 const driver=createAcpDriver({driverKind:"antigravityAgent",displayName:"History fixture",defaultCli:cli,nativeSource:"boundary-fixture.acp",loginNote:"unused",models:{default:"fixture",options:[{id:"fixture",label:"Fixture"}]},spawnArgs:()=>[],pickAuthMethod:()=>null,authFailure:"continue",isAuthenticated:()=>true,restartOnMcpChange:true});
 const instance=await driver.create({instanceId:"selected-history",displayName:"Fixture",enabled:true,config:driver.defaultConfig(),environment:{...flags,FAKE_ACP_RPC_FAILURE_FILE:failure,FAKE_ACP_RPC_FAILURE_AFTER_USAGE:"1",FAKE_ACP_UPDATES_FILE:updates,FAKE_ACP_RPC_APPEND_FILE:rpc,FAKE_ACP_TEXT_REPLY:"Fixture continuation"}});
 const events=recordEvents(instance.adapter);
 try{
  const first=await instance.adapter.sendTurn({...input});expect(await events.until(e=>e.type==="turn.completed"&&e.turnId===first.turnId)).toMatchObject({ok:false});
  const calls=()=>readFileSync(rpc,"utf8").trim().split("\n").map(l=>JSON.parse(l));expect(calls().filter(x=>x.method==="session/prompt")).toHaveLength(1);
  expect(events.events.filter(e=>e.type==="item.completed"&&e.itemType==="tool")).toHaveLength(3);
  unlinkSync(failure);writeFileSync(updates,"[]");
  const second=await instance.adapter.sendTurn({...input,text:"Requested continuation",resumeCursor:"fake-acp-session"});expect(await events.until(e=>e.type==="turn.completed"&&e.turnId===second.turnId)).toMatchObject({ok:true});
  expect(calls().filter(x=>x.method==="session/prompt")).toHaveLength(2);expect(events.events.filter(e=>e.type==="item.completed"&&e.itemType==="tool")).toHaveLength(3);
 }finally{events.stop();await instance.dispose()}
});
