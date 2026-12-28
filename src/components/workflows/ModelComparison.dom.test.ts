// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {ModelComparison} from "./ModelComparison";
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
const current={instanceId:"base",model:"A",provider:"First"};
const alternative={instanceId:"other",model:"B",provider:"Second"};
const report={routineId:"daily",current,alternatives:[alternative],caseCount:20,fingerprint:"v1",estimatedUsd:null,canRun:true,canApply:false,canUndo:false,recommend:false,reason:"No advantage"};
async function mount(data:unknown=report){
  api.mockResolvedValueOnce(data);
  root=createRoot(node);await act(async()=>root.render(createElement(ModelComparison,{routineId:"daily"})));
  await click("Compare on examples");
}
it("previews the pair without spending and never switches on incomplete evidence",async()=>{
  await mount();
  expect(JSON.parse(api.mock.calls[0]![1].body)).toEqual({routineId:"daily"});
  expect(node.textContent).toContain("Second");
  expect(node.textContent).not.toContain("Use for this automation");
  expect(node.textContent).toContain("Cost unavailable");
  api.mockResolvedValueOnce(report);
  await click("Run comparison");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({alternative,fingerprint:"v1"});
});
it("requires an explicit recommendation and clears the report on permission loss",async()=>{
  await mount({...report,canApply:true,recommend:true});
  api.mockRejectedValueOnce({status:403});
  await click("Use for this automation");
  expect(node.textContent).not.toContain("Second");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({routineId:"daily",fingerprint:"v1",undo:false});
});
it("does not run for a viewer or accept a mismatched result",async()=>{
  await mount({...report,canRun:false,routineId:"other"});
  expect(node.textContent).not.toContain("Second");
  expect(node.textContent).not.toContain("Run comparison");
});
