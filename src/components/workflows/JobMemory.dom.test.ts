// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {JobMemory} from "./JobMemory";
const api=vi.hoisted(()=>vi.fn());
vi.mock("./JobSource",()=>({JobSource:()=>null}));
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const job={id:"one",revision:3,origin:{kind:"routine",routineId:"daily"},title:"Sales",audience:{kind:"private",personKey:"me"}};
const item={id:"i",kind:"note",text:"Visible only here",revision:"v1",canForget:true,canCorrect:true};
const context={...job,always:[item],lessons:[],previous:[],truncated:false,memoryOff:false};
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
async function click(label:string){
  const btn=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(btn).toBeDefined();
  await act(async()=>btn!.click());
}
async function show(){
  api.mockResolvedValueOnce({workflows:[job]}).mockResolvedValueOnce(context);
  root=createRoot(node);
  await act(async()=>root.render(createElement(JobMemory,{botId:"b"})));
  await click("Memory by job");
  await click("Sales");
}
it("drops cached text after a denial and closes on bot change",async()=>{
  await show();
  expect(node.textContent).toContain(item.text);
  api.mockRejectedValueOnce({status:403});
  await click("Search");
  expect(node.textContent).not.toContain(item.text);
  await act(async()=>root.render(createElement(JobMemory,{botId:"other"})));
  expect(node.textContent).not.toContain("Sales");
});
it("forgets only after confirmation and reloads the authorized source",async()=>{
  await show();
  await click("Forget");
  expect(api).toHaveBeenCalledTimes(2);
  api.mockResolvedValueOnce({ok:true}).mockResolvedValueOnce({...context,always:[]});
  await click("Confirm removal");
  expect(api.mock.calls[2]?.[0]).toBe("/api/workflows/one/change-memory");
  expect(JSON.parse(api.mock.calls[2]![1].body)).toMatchObject({expectedRevision:3,input:{action:"forget",id:"i",revision:"v1"}});
  expect(node.textContent).not.toContain(item.text);
});
it("keeps a read-only record free of edit controls",async()=>{
  await show();
  api.mockResolvedValueOnce({...context,always:[{...item,canForget:false,canCorrect:false}]});
  await click("Search");
  expect(node.textContent).not.toContain("Forget");
  expect(node.textContent).not.toContain("Correct");
});
const stream=vi.hoisted(()=>({frame:vi.fn<(event:{kind:string})=>void>() as (event:{kind:string})=>void}));
vi.mock("@/lib/live-events",()=>({listenLiveFrames:({onFrame}:{onFrame:typeof stream.frame})=>{
  stream.frame=onFrame;
  return ()=>{};
}}));
it("clears a visible job when membership changes",async()=>{
  await show();
  await act(async()=>stream.frame({kind:"team.people"}));
  expect(node.textContent).not.toContain(item.text);
});

it("never labels room notes as private",async()=>{
  await show();
  api.mockResolvedValueOnce({...context,audience:{kind:"room",groupId:"g"}});
  await click("Search");
  expect(node.textContent).toContain("Shared with this room");
  expect(node.textContent).not.toContain("Private note");
});

it("rechecks a choice before use and clears both values on a stale answer",async()=>{
  const field={field:"price",version:"ver",status:"disputed",canEdit:true,steps:["quote"],
    candidates:[{value:"USD 10",id:"a",revision:"rev",source:"Orders"},{value:"EUR 10",id:"b",revision:"r2",source:"Billing"}]};
  await show();
  api.mockResolvedValueOnce({...context,authorities:[field]});
  await click("Search");
  await click("USD 10");
  api.mockRejectedValueOnce({status:409});
  await click("Use once");
  expect(api.mock.calls[3]?.[0]).toBe("/api/workflows/one/resolve-source");
  expect(JSON.parse(api.mock.calls[3]![1].body)).toMatchObject({expectedRevision:3,input:{id:"a",revision:"rev",scope:"once",version:"ver"}});
  expect(node.textContent).not.toContain("USD 10");
  expect(node.textContent).not.toContain("EUR 10");
});
