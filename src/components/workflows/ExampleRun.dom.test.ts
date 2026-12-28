// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {ExampleRun} from "./ExampleRun";
import {leadSample} from "../../../shared/workflows";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
async function click(label:string){
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();
  await act(async()=>button!.click());
}
async function mount(team=false){
  root=createRoot(node);
  await act(async()=>root.render(createElement(ExampleRun,{team})));
  await click("Try Lead shortlist");
}
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
it("computes changes from the actual before and after while protecting exclusions",()=>{
  expect(leadSample("direct").map(c=>c.after)).toEqual(["downrank","keep","ask","exclude"]);
  for(const rule of ["baseline","direct","keyword"] as const){
    for(const c of leadSample(rule)) expect(c.status==="changed").toBe(c.before!==c.after);
    expect(leadSample(rule)[3]?.after).toBe("exclude");
  }
});
it("the example, comparison, reset and close work offline without writing",async()=>{
  await mount();
  expect(node.querySelectorAll("li")).toHaveLength(4);
  await click("Match keywords only");
  expect(node.textContent).toContain("Changed this result");
  await click("Reset example");
  await click("Close");
  expect(api).not.toHaveBeenCalled();
});
it("requires explicit installation after a server-authorized preview",async()=>{
  api.mockResolvedValueOnce({team:false,canInstall:true,bots:[{id:"one",name:"Sales"}],fingerprint:"v1",missingConnections:[],footprint:"paused-routine"})
    .mockResolvedValueOnce({id:"receipt",paused:true,routineId:"r"});
  await mount();
  await click("Use my data");
  expect(api).toHaveBeenCalledTimes(1);
  await click("Create paused schedule");
  expect(api.mock.calls[1]?.[0]).toBe("/api/workflows/install-example");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({expectedRevision:1,input:{fingerprint:"v1",botId:"one"}});
  expect(node.textContent).toContain("Schedule saved paused");
});
it("offers only an owner description without install authority",async()=>{
  api.mockResolvedValueOnce({team:true,canInstall:false,bots:[],groups:[],missingConnections:[],footprint:"draft-kit"});
  await mount(true);
  await click("Use my data");
  expect(node.textContent).toContain("Copy for owner");
  expect(node.textContent).not.toContain("Save team draft");
});
