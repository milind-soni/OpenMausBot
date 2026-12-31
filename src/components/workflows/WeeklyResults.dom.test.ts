// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {WeeklyResults} from "./WeeklyResults";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/store-select",()=>({useStoreDispatch:()=>vi.fn()}));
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
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
const job={id:"a",name:"Alpha",enabled:true,owner:"Avery",revision:7,runs:5,reviewed:4,accepted:0,activeMs:0,downstream:0,costUsd:null,status:"review",reason:"Four returns",canEdit:true,blockers:[]};
const base={start:1,end:1000,jobs:[job,{...job,id:"b",name:"Beta",revision:8}],pairs:[{keepId:"a",pauseId:"b",reason:"Same schedule"}],undos:[]};
async function mount(data:unknown=base){
  api.mockResolvedValueOnce(data);
  root=createRoot(node);await act(async()=>root.render(createElement(WeeklyResults)));
  await click("Weekly results");
}
it("keeps quiet monitors and read-only jobs out of retirement controls",async()=>{
  await mount({...base,jobs:[{...job,status:"monitor"},{...job,id:"b",canEdit:false}],pairs:[]});
  expect(node.textContent).toContain("Monitoring");
  expect(node.textContent).not.toContain("Pause automation");
  expect(node.textContent).not.toContain("preview");
});
it("requires a second tap and uses the returned revision for undo",async()=>{
  await mount();await click("Pause automation");
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce({routine:{id:"a",enabled:false,updatedAt:9}})
    .mockResolvedValueOnce({...base,jobs:[{...job,enabled:false,revision:9,resumeRevision:9}],pairs:[]});
  await click("Confirm pause");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toEqual({enabled:false,expectedRevision:7});
  api.mockRejectedValueOnce({status:409});
  await click("Undo pause");
  expect(JSON.parse(api.mock.calls[3]![1].body)).toEqual({enabled:true,expectedRevision:9});
  expect(node.textContent).not.toContain("Avery");
});
it("previews both schedules before any merge, then restores from the receipt",async()=>{
  await mount();
  const preview={keepId:"a",pauseId:"b",fingerprint:"approved",details:["No pending Work"],allowed:true};
  api.mockResolvedValueOnce(preview);
  await click("Keep Alpha and preview");
  expect(node.textContent).toContain("No pending Work");
  expect(api).toHaveBeenCalledTimes(2);
  const receipt={id:"op",keepId:"a",pauseId:"b",undone:false};
  api.mockResolvedValueOnce(receipt).mockResolvedValueOnce({...base,pairs:[],undos:[receipt]});
  await click("Keep one schedule");
  expect(JSON.parse(api.mock.calls[2]![1].body)).toMatchObject({keepId:"a",pauseId:"b",fingerprint:"approved"});
  api.mockResolvedValueOnce({...receipt,undone:true}).mockResolvedValueOnce(base);
  await click("Undo consolidation");
  expect(JSON.parse(api.mock.calls[4]![1].body)).toMatchObject({undoId:"op"});
});
it("distinguishes identically named candidates and recovers only a current undo after reopening",async()=>{
  await mount({...base,jobs:[job,{...job,id:"b"},{...job,id:"c",name:"C",enabled:false,resumeRevision:7},{...job,id:"d",name:"D",enabled:false,resumeRevision:6}]});
  expect(node.textContent).toContain("Keep Alpha · b and preview");
  expect([...node.querySelectorAll("button")].filter(b=>b.textContent==="Undo pause")).toHaveLength(1);
});
it("shows a single run in both the summary and the job",async()=>{
  await mount({...base,jobs:[{...job,runs:1,reviewed:1,accepted:1}],pairs:[]});
  expect(node.textContent?.match(/1 accepted · 1 reviewed · 1 run/g)).toHaveLength(2);
  expect(node.textContent).not.toContain("1 runs");
});
