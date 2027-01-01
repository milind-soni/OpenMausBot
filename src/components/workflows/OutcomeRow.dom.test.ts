// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { reviewClock } from "./review-clock";
it("only counts attended review time",()=>{
 const clock=reviewClock(100);
 clock.pause(1100);
 clock.resume(5000);
 expect(clock.elapsed(6000)).toBe(2000);
 expect(clock.elapsed(95000)).toBe(61000);
});

import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterEach,afterAll,vi} from "vitest";
import {OutcomeRow} from "./OutcomeRow";
const api = vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const origin={kind:"routine",routineId:"job"} as const;
const result={id:"result",version:1,runId:"today",status:"completed"};
const view={id:"wf",origin,revision:1,canEdit:true,total:2,results:[result],
  summary:{accepted:0,reviewed:0,firstPass:0,unreviewed:2,activeMs:0,priced:0,costUsd:null}};
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
async function mount(props:Parameters<typeof OutcomeRow>[0]) {
  root=createRoot(node);
  await act(async()=>root.render(createElement(OutcomeRow,props)));
}
async function click(label:string) {
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();
  await act(async()=>button!.click());
}
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
it("rates only the selected completed run and can undo acceptance",async()=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce({...view,results:[{...result,verdict:"accepted"}]}).mockResolvedValueOnce(view);
  await mount({origin,runId:"today"});
  expect(api).not.toHaveBeenCalled();
  expect(node.textContent).not.toMatch(/Useful|Needs changes|Teach this/);
  await click("Review result");
  expect(node.textContent).toContain("Unreviewed");
  expect(node.textContent).not.toContain("$");
  await click("Useful");
  expect(JSON.parse(api.mock.calls[1][1].body)).toMatchObject({expectedRevision:1,input:{resultId:"result",version:1,verdict:"accepted"}});
  await click("Undo");
  expect(JSON.parse(api.mock.calls[2][1].body).input.verdict).toBe("reversed");
});
it("requests an older run again when it falls outside the review response page",async()=>{
  const selected={...view,total:55};
  const newer=Array.from({length:50},(_,i)=>({...result,id:"result-"+i,runId:"run-"+i}));
  api.mockResolvedValueOnce(selected).mockResolvedValueOnce({...selected,results:newer})
    .mockResolvedValueOnce({...selected,results:[{...result,verdict:"accepted"}]});
  await mount({origin,runId:result.runId});
  await click("Review result");
  await click("Useful");
  expect(node.textContent).toContain("Undo");
  const reads=api.mock.calls.filter(([path])=>path==="/api/workflows");
  expect(reads.map(([,request])=>JSON.parse(request.body))).toEqual(Array(2).fill({origin:{...origin,runId:result.runId}}));
});
it("uses the board decision without a second prompt",async()=>{
  api.mockResolvedValue({...view,canEdit:false,results:[{...result,verdict:"accepted"}]});
  await mount({origin:{kind:"work",threadId:"t",groupId:"g"}});
  expect(api).not.toHaveBeenCalled();
  expect(node.textContent).not.toMatch(/Useful|Needs changes|Teach this/);
  await click("Review history");
  expect(node.textContent).toContain("Approved");
  expect(node.textContent).not.toMatch(/Useful|Undo/);
});
it("clears review controls on permission loss",async()=>{
  api.mockResolvedValueOnce(view).mockRejectedValueOnce({status:403});
  await mount({origin,runId:"today"});
  await click("Review result");
  await click("Needs changes");
  expect(node.textContent).not.toContain("Useful");
});
