// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {RepeatSummary} from "./RepeatSummary";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
const origin={kind:"work",threadId:"thread",groupId:"g",deliveryAt:22} as const;
const view={id:"wf",revision:3,canRepeat:true};
const draft={version:1,status:"draft",input:{purpose:"Check buyers",time:"09:00",weekdays:[1,3],timeZone:"Asia/Kolkata",example:"One shortlist",boundaries:"Never send"},matches:[],changes:[],missing:[],botName:"Lead",destination:"Sales",owner:"Me",reviewer:"Me",budget:"1 run",sources:"Request",success:"Review",feedback:"Return"};
let root:ReturnType<typeof createRoot>;
async function click(label:string) {
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();
  await act(async()=>button!.click());
}
async function mount(){
  root=createRoot(node);
  await act(async()=>root.render(createElement(RepeatSummary,{origin})));
  await click("Repeat this");
}
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
it("requires a fresh preview and explicitly starts the pinned Work delivery",async()=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({...draft,version:2,status:"preview",nextRunAt:Date.now()+3600000,sample:"Two leads"})
    .mockResolvedValueOnce({...draft,version:3,status:"active",routineId:"new"});
  await mount();
  expect(node.textContent).not.toContain("Start schedule");
  await click("Preview schedule");
  expect(node.textContent).toContain("Two leads");
  expect(api).toHaveBeenCalledTimes(3);
  await click("Start schedule");
  expect(api.mock.calls[3]?.[0]).toBe("/api/workflows/wf/activate");
  expect(JSON.parse(api.mock.calls[3]![1].body)).toMatchObject({expectedRevision:3,input:{version:2,deliveryAt:22,draft:draft.input}});
  expect(node.textContent).toContain("Schedule ready");
});
it("drops private draft contents on revocation",async()=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce(draft).mockRejectedValueOnce({status:403});
  await mount();
  await click("Preview schedule");
  expect(node.textContent).not.toContain("One shortlist");
  expect(node.querySelector("textarea")).toBeNull();
});
it.each(["room","connection","engine"])("hides start and next run when blocked by %s",async reason=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce(draft).mockResolvedValueOnce({...draft,status:"preview",missing:[reason],nextRunAt:Date.now()});
  await mount();
  await click("Preview schedule");
  expect(node.textContent).not.toContain("Next run");
  expect(node.textContent).not.toContain("Start schedule");
});
it("requires explicit reuse for an exact duplicate",async()=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({...draft,version:2,status:"preview",matches:[{exact:true,routineId:"old",name:"Buyers"}],nextRunAt:Date.now()+3600000})
    .mockResolvedValueOnce({...draft,version:3,status:"active",input:{...draft.input,reuseRoutineId:"old"},routineId:"old"});
  await mount();
  await click("Preview schedule");
  expect(node.textContent).not.toContain("Start schedule");
  await click("Select schedule");
  await click("Use existing schedule");
  expect(JSON.parse(api.mock.calls[3]![1].body).input.draft.reuseRoutineId).toBe("old");
});
it("never promises a next run for a paused match",async()=>{
  api.mockResolvedValueOnce(view).mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({...draft,version:2,status:"preview",matches:[{exact:true,paused:true,routineId:"old",name:"Buyers"}],nextRunAt:Date.now()+3600000})
    .mockResolvedValueOnce({...draft,version:3,status:"active",paused:true,routineId:"old"});
  await mount();
  await click("Preview schedule");
  expect(node.textContent).toContain("Paused");
  await click("Select schedule");
  expect(node.textContent).not.toContain("Next run");
  await click("Use existing schedule");
  expect(node.textContent).toContain("remains paused");
});
