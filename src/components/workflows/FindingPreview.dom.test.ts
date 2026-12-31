// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {FindingPreview} from "./FindingPreview";
const api=vi.hoisted(()=>vi.fn());
const events=vi.hoisted(()=>({frame:(_event:unknown)=>{}}));
vi.mock("@/lib/live-events",()=>({listenLiveFrames:({onFrame}:{onFrame:typeof events.frame})=>{events.frame=onFrame;return ()=>{}}}));
vi.mock("@/state/api",()=>({api}));
vi.mock("../team/WorkRoomSelect",()=>({WorkRoomSelect:({onPick}:{onPick:(id:string)=>void})=>createElement("button",{onClick:()=>onPick("product")},"Pick product")}));
vi.mock("./FindingReceipt",()=>({FindingReceipt:()=>null,seedFollowUp:()=>{}}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const origin={kind:"work",threadId:"t",groupId:"sales",deliveryAt:5} as const;
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const room={kind:"room",id:"product",title:"Product",audience:"All product members",allowed:true};
const preview={destinations:[room],canShare:false,fingerprint:"initial"};
afterEach(async()=>{await act(async()=>root.unmount());api.mockReset()});
async function click(label:string){
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();await act(async()=>button!.click());
}
async function mount(){
  api.mockResolvedValueOnce({id:"job",revision:2,origin}).mockResolvedValueOnce(preview);
  root=createRoot(node);await act(async()=>root.render(createElement(FindingPreview,{origin})));
  await click("Make follow-up");
}
async function edit(){
  const box=node.querySelector("textarea")!;
  expect(box.value).toBe("");
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(box,"Explain pricing before checkout");
    box.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await click("Pick product");
  api.mockResolvedValueOnce({...preview,canShare:true,fingerprint:"approved"});
  await click("Review follow-up");
}
it("begins blank and requires an audience preview before sharing",async()=>{
  await mount();await edit();
  expect(node.textContent).toContain(room.audience);
  expect(api).toHaveBeenCalledTimes(3);
  api.mockResolvedValueOnce({deliveries:[{destinationId:"product",status:"created",kind:"room",threadId:"new"}]});
  await click("Create follow-up");
  const request=JSON.parse(api.mock.calls[3]![1].body);
  expect(request.input).toEqual({excerpt:"Explain pricing before checkout",destinations:["product"],fingerprint:"approved"});
  expect(request.expectedRevision).toBe(2);
  expect(api.mock.calls[3]?.[0]).toBe("/api/workflows/job/share-finding");
});
it("editing invalidates approval and a refusal leaves only the human draft",async()=>{
  await mount();await edit();await click("Edit draft");
  expect(node.textContent).not.toContain("Create follow-up");
  api.mockRejectedValueOnce({status:403});
  await click("Review follow-up");
  expect(node.querySelector("textarea")?.value).toBe("Explain pricing before checkout");
  expect(node.textContent).not.toContain(room.audience);
});
it("keeps a valid receipt across the group frame caused by creating Work",async()=>{
  await mount();await edit();
  const rows=[{destinationId:"product",status:"created",kind:"room",threadId:"new"}];
  api.mockImplementationOnce(async()=>{events.frame({kind:"group",group:{id:"product"}});return {deliveries:rows}})
     .mockResolvedValueOnce({...preview,destinations:[{...room,allowed:false}],deliveries:rows});
  await click("Create follow-up");
  expect(node.textContent).toContain("Done");
  expect(node.querySelector("[role=alert]")).toBeNull();
  api.mockRejectedValueOnce(new Error("gone"));
  await act(async()=>events.frame({kind:"group",group:{id:"product"}}));
  expect(node.textContent).not.toContain("Done");
  expect(node.textContent).not.toContain(room.audience);
});
