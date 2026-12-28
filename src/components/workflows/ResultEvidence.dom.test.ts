// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {expect,it,afterEach,afterAll,vi} from "vitest";
import {ResultEvidence} from "./ResultEvidence";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
async function show(){
  root=createRoot(node);
  await act(async()=>root.render(createElement(ResultEvidence,{workflowId:"job",resultId:"today"})));
  await act(async()=>node.querySelector("button")!.click());
}
it.each([["available","Available for this run"],["checked","Check failed"],["changed","Changed this result"]])("reports %s separately",async(status,label)=>{
  api.mockResolvedValue({id:"job",revision:3,results:[{id:"today",evidence:{revision:2,status,check:status==="checked"?"failed":undefined,canUndo:false}}]});
  await show();
  expect(node.textContent).toContain(label);
  expect(node.textContent).toContain("2");
  expect(node.textContent).not.toContain("Undo");
});
it("suppresses details after access loss",async()=>{
  api.mockRejectedValue({status:403,message:"private title"});
  await show();
  expect(node.textContent).not.toContain("private");
});

it("opens the exact version behind a report copy",async()=>{
  api.mockResolvedValue({id:"job",results:[{runId:"old",evidence:{revision:2,status:"available",rule:{doThis:"old rule"}}},{runId:"new",evidence:{revision:3,status:"available",rule:{doThis:"wrong rule"}}}]});
  root=createRoot(node);
  await act(async()=>root.render(createElement(ResultEvidence,{routineId:"daily",runId:"old"})));
  await act(async()=>node.querySelector("button")!.click());
  const version=[...node.querySelectorAll("button")].find(button=>button.textContent==="Version 2");
  await act(async()=>version!.click());
  expect(node.textContent).toContain("old rule");
  expect(node.textContent).not.toContain("wrong rule");
});
it("authorizes the exact version again before revealing text",async()=>{
  api.mockResolvedValueOnce({id:"job",results:[{id:"today",evidence:{revision:2,status:"available",rule:{doThis:"hidden"}}}]}).mockRejectedValueOnce({status:403});
  await show();
  await act(async()=>node.querySelector("button")!.click());
  expect(node.textContent).not.toContain("hidden");
  expect(api.mock.calls[1]?.[0]).toBe("/api/workflows/job/results?resultId=today");
});
