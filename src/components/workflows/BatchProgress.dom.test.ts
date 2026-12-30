// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {BatchProgress} from "./BatchProgress";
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
const origin={kind:"routine",routineId:"daily"} as const;
const view={fingerprint:"plan",canStart:true,canRetry:false,canStop:false,parallel:true,reason:"",limit:20};
const rows=[{key:"Beta",id:"2",kind:"agency",state:"done",label:"downrank",waitMs:5,runMs:8},{key:"Acme",id:"1",kind:"direct",state:"failed",waitMs:6,runMs:3}];
const batch={id:"batch",state:"partial",slots:2,waitMs:11,runMs:11,reservedUsd:0,rows};
async function mount(data:unknown=view){
  api.mockResolvedValueOnce(data);
  root=createRoot(node);await act(async()=>root.render(createElement(BatchProgress,{origin})));
  await click("Process a lead list");
}
async function paste(text:string){
  const area=node.querySelector("textarea")!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(area,text);
    area.dispatchEvent(new Event("input",{bubbles:true}));
  });
}
it("previews separate local items and defaults to one worker",async()=>{
  await mount();
  await paste("Beta,agency\nAcme,direct");
  api.mockResolvedValueOnce({...view,batch,canRetry:true});
  await click("Start batch");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({origin,fingerprint:"plan",slots:1,items:[{key:"Beta",kind:"agency"},{key:"Acme",kind:"direct"}]});
  expect(node.textContent!.indexOf("Beta")).toBeLessThan(node.textContent!.indexOf("Acme"));
  api.mockRejectedValueOnce({status:403});
  await click("Retry failed items");
  expect(api.mock.calls[2]![0]).toBe("/api/workflows/retry-failed");
  expect(JSON.parse(api.mock.calls[2]![1].body)).not.toHaveProperty("items");
  expect(node.textContent).not.toContain("Beta");
});
it("prevents unsupported input from leaving the client",async()=>{
  await mount({...view,parallel:false});
  await paste("Account,send email");
  expect(node.querySelector("textarea")).not.toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
  expect(node.textContent).not.toContain("Use two workers");
});
it("lets a viewer inspect partial work without controls",async()=>{
  await mount({...view,batch,canStart:false});
  expect(node.textContent).toContain("Beta");
  expect(node.querySelector("textarea")).toBeNull();
  expect(node.textContent).not.toContain("Retry failed items");
});
