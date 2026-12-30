// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {RuleComparison} from "./RuleComparison";
import {workflowReviewCases,type WorkflowView} from "../../../shared/workflows";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const job={id:"job",revision:1,origin:{kind:"work",threadId:"t",groupId:"room"}} as WorkflowView;
const trial={id:"compare",lessonId:"lesson",revision:1,complete:true,canApply:true,model:"fixed",costUsd:null,
  results:workflowReviewCases.map(({id,expected},i)=>({id,before:i===0?"keep":expected??"ask",after:expected??"ask",status:i===0?"fixed":"unchanged"}))};
async function click(label:string) {
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();
  await act(async()=>button!.click());
}
async function mount(){
  root=createRoot(node);
  await act(async()=>root.render(createElement(RuleComparison,{job,lessonId:"lesson",onRule:vi.fn()})));
  await click("Try on examples");
  expect(node.querySelector("textarea")).toBeNull();
  await click("Run comparison");
}
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
it("shows the preserved buyer and fixed agency, then applies and undoes the reviewed comparison",async()=>{
  api.mockResolvedValueOnce(trial).mockResolvedValueOnce({revision:2,activeLessonId:"lesson"}).mockResolvedValueOnce({revision:3,activeLessonId:null});
  await mount();
  expect(node.textContent).toContain("Fixed");
  expect(node.textContent).toContain("internal team");
  expect(node.textContent).not.toContain("$");
  await click("Use this rule");
  expect(JSON.parse(api.mock.calls[1][1].body)).toMatchObject({expectedRevision:1,input:{lessonId:"lesson",comparisonId:"compare"}});
  await click("Undo rule");
  expect(JSON.parse(api.mock.calls[2][1].body)).toMatchObject({expectedRevision:2,input:{lessonId:"lesson"}});
});
it("does not promote incomplete runs",async()=>{
  api.mockResolvedValue({...trial,complete:false,canApply:false});
  await mount();
  expect(node.textContent).not.toContain("Use this rule");
  expect(node.textContent).toContain("Incomplete");
});
it("drops a stale result after a conflict",async()=>{
  api.mockResolvedValueOnce(trial).mockRejectedValueOnce({status:409});
  await mount();
  await click("Use this rule");
  expect(node.textContent).not.toContain("Use this rule");
  expect(node.textContent).toContain("changed");
});
