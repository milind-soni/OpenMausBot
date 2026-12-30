// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {ReviewPolicy} from "./ReviewPolicy";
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
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
const plan={mode:"full",stepId:"classification",revision:2,required:true,checks:["Uncertain results"],reason:"Eligible",firstPass:29,reviewed:30,
  fingerprint:"version",resultId:"result",canEdit:true,eligible:true,canFlag:true,auditRate:1};
async function mount(overrides={}){
  api.mockResolvedValueOnce({...plan,...overrides});
  root=createRoot(node);
  await act(async()=>root.render(createElement(ReviewPolicy,{workflowId:"job",resultId:"result"})));
  await click("Review settings");
}
it("keeps measurement until qualified and confirms opt-in, then restores full checks",async()=>{
  await mount();
  expect(node.textContent).toContain("29 of 30");
  expect(node.textContent).toContain("Uncertain results");
  await click("Review exceptions");
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce({...plan,mode:"sampled",auditRate:0.2});
  await click("Apply to future results");
  expect(api.mock.calls[1]?.[0]).toBe("/api/workflows/job/set-review");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({expectedRevision:2,input:{stepId:"classification",fingerprint:"version",auditRate:0.2}});
  api.mockResolvedValueOnce(plan);
  await click("Review every result");
  expect(api.mock.calls[2]?.[0]).toBe("/api/workflows/job/revoke-review");
});
it("never offers lighter checks after 29 reviews",async()=>{
  await mount({eligible:false,reviewed:29});
  expect(node.textContent).not.toContain("Review exceptions");
});
it("lets a viewer flag the exact result but cannot opt in, and drops stale evidence on refusal",async()=>{
  await mount({canEdit:false});
  expect(node.textContent).not.toContain("Review exceptions");
  await click("Flag a serious issue");
  api.mockRejectedValueOnce({status:403});
  await click("Flag and restore full review");
  expect(JSON.parse(api.mock.calls[1]![1].body).input.resultId).toBe("result");
  expect(node.textContent).not.toContain("Uncertain results");
});
