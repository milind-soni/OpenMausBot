// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {CampaignReview} from "./CampaignReview";
const live=vi.hoisted(()=>({frame:vi.fn()}));
vi.mock("@/lib/live-events",()=>({listenLiveFrames:({onFrame}:{onFrame:typeof live.frame})=>{live.frame=onFrame;return ()=>{}}}));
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
const target={botId:"growth"};
const base={canEdit:true,fingerprint:"v1",concepts:[],rows:[],warnings:[],coverage:null,unmatched:0,multiTouch:0,immature:0};
const row={campaign:"test",creative:"poster",currency:"USD",spend:300,signups:4,activated:3,retained:3,cac:100,recommendation:"Test again"};
async function mount(data:unknown=base){
  api.mockResolvedValueOnce(data);
  root=createRoot(node);await act(async()=>root.render(createElement(CampaignReview,{target})));
  await click("Campaign review");
}
async function type(field:string,value:string){
  const el=[...node.querySelectorAll("textarea,input")].find(n=>n.getAttribute("aria-label")===field)!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(el.tagName==="INPUT"?HTMLInputElement.prototype:HTMLTextAreaElement.prototype,"value")!.set!.call(el,value);
    el.dispatchEvent(new Event("input",{bubbles:true}));
  });
}
it("keeps spend and retained counts visible when unit cost is unknown",async()=>{
  await mount({...base,canEdit:false,rows:[{...row,cac:null}],warnings:["Needs a mature cohort"]});
  expect(node.textContent).toContain("Needs a mature cohort");
  expect(node.textContent).toContain("300");
  expect(node.textContent).not.toContain("Infinity");
  expect(node.querySelector("textarea")).toBeNull();
});
it("sends a bounded proposal and maps only a shortlisted concept",async()=>{
  const concept={id:"proof",title:"Proof",hypothesis:"Less time",conversion:"Activated",stop:"Stop at cap"};
  await mount();await type("Audience and problem","Agency intake");await type("Desired outcome","Activation");
  await type("Budget per concept","300");
  api.mockResolvedValueOnce({...base,concepts:[concept],budget:300,currency:"USD",fingerprint:"v2"});
  await click("Draft three concepts");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({target,problem:"Agency intake",budget:300,currency:"USD"});
  await type("Creative ID · Proof","creative-7");
  api.mockRejectedValueOnce({status:403});
  await click("Save shortlist");
  expect(JSON.parse(api.mock.calls[2]![1].body)).toMatchObject({assignments:[{id:"proof",creative:"creative-7"}],fingerprint:"v2"});
  expect(node.textContent).not.toContain("Proof");
});
it("drops CSV text once imported and shows the retained unit cost",async()=>{
  await mount();
  await type("Spend CSV","sample export");await type("Outcomes CSV","customer-pseudonym");
  api.mockResolvedValueOnce({...base,coverage:1,rows:[row]});
  await click("Analyze CSVs");
  expect(api.mock.calls[1]![0]).toBe("/api/workflows/import-cohort");
  expect(node.textContent).toContain("100");
  expect(node.textContent).not.toContain("customer-pseudonym");
  expect([...node.querySelectorAll("textarea")].every(el=>!el.value.includes("customer-pseudonym"))).toBe(true);
});

it("keeps drafts during read receipts and clears them if a member is removed",async()=>{
  api.mockResolvedValueOnce(base);
  root=createRoot(node);await act(async()=>root.render(createElement(CampaignReview,{target:{groupId:"room",threadId:"review"},members:["bot"]})));
  await click("Campaign review");
  await type("Audience and problem","Teams need better reports");
  const group={id:"room",threadId:"review",memberIds:["bot"]};
  await act(async()=>{live.frame({kind:"group",group:{...group,unread:true}});live.frame({kind:"group",group:{id:"unrelated"}})});
  expect(node.querySelector("input")?.value).toBe("Teams need better reports");
  await act(async()=>{live.frame({kind:"group",group:{...group,memberIds:[]}})});
  expect(node.querySelector("input")).toBeNull();
});
