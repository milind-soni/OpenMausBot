// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {TeachResult} from "./TeachResult";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const origin={kind:"work",threadId:"thread",groupId:"g",deliveryAt:22} as const;
const preview={previewToken:"fingerprint",draft:{when:"Screening",doThis:"Use direct buyers",reason:"Exclude agencies"},audience:{kind:"room",groupId:"g"},canApply:false,status:"preview",warnings:["redacted"]};
async function click(label:string) {
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();
  await act(async()=>button!.click());
}
async function mount(){
  root=createRoot(node);
  await act(async()=>root.render(createElement(TeachResult,{origin,feedback:"Avoid Alice's leads"})));
}
afterEach(async()=>{await act(async()=>root?.unmount());api.mockReset()});
it("keeps a returned Teams correction out of the rule editor until the reviewer asks",async()=>{
  api.mockResolvedValue({id:"job",revision:1,teaching:"edit"});
  await mount();
  expect(node.querySelector("textarea")).toBeNull();
  expect(node.textContent).not.toContain("Preview rule");
  await click("Use for future work");
  expect(node.textContent).toContain("Preview rule");
  expect(api.mock.calls.map(([path])=>path)).toEqual(["/api/workflows"]);
});
it("shows only the sanitized preview for confirmation, then submits a suggestion once",async()=>{
  api.mockResolvedValueOnce({id:"job",revision:1,teaching:"suggest"}).mockResolvedValueOnce(preview).mockResolvedValueOnce({...preview,id:"lesson",status:"suggested"});
  await mount();
  await click("Suggest a rule");
  await click("Preview rule");
  expect(node.textContent).not.toContain("Alice");
  expect(node.textContent).toContain("Use direct buyers");
  await click("Suggest a rule");
  expect(JSON.parse(api.mock.calls[2][1].body).input).toMatchObject({shared:true,mode:"save",previewToken:"fingerprint",deliveryAt:22,draft:preview.draft});
  expect(node.textContent).toContain("Suggestion saved");
});
it("preserves the existing return when saving fails",async()=>{
  api.mockResolvedValueOnce({id:"job",revision:1,teaching:"suggest"}).mockRejectedValueOnce({status:409});
  await mount();
  await click("Suggest a rule");
  await click("Preview rule");
  expect(node.textContent).toContain("Feedback was sent");
  expect(api).toHaveBeenCalledTimes(2);
});
it("opens a saved draft after reloading without sharing the source feedback",async()=>{
  api.mockResolvedValueOnce({id:"job",revision:1,teaching:"suggest",lessons:[{...preview,id:"saved",status:"suggested"}]});
  await mount();
  await click("Suggest a rule");
  await click("Saved drafts");
  await click("Use direct buyers");
  expect(node.textContent).toContain("Suggestion saved");
  expect(api).toHaveBeenCalledTimes(1);
});
it("keeps a one-time answer entirely local",async()=>{
  root=createRoot(node);
  await act(async()=>root.render(createElement(TeachResult,{origin:{kind:"message",botId:"b",threadId:"t",messageId:"m"},answer:"Draft"})));
  await click("Just this time");
  expect(node.querySelector("textarea")?.value).toBe("Draft");
  expect(api).not.toHaveBeenCalled();
});
it("shows no editor for a read-only viewer",async()=>{
  api.mockResolvedValue({id:"job",revision:1});
  await mount();
  expect(node.textContent).toBe("");
});
it("allows only history when the item has since moved on",async()=>{
  api.mockResolvedValue({id:"job",revision:1,teaching:"history",lessons:[{...preview,id:"saved",status:"saved"}]});
  await mount();
  await click("Saved drafts");
  expect(node.textContent).not.toContain("Preview rule");
  await click("Use direct buyers");
  expect(node.textContent).toContain("Discard");
});
it("drops a late preview after closing",async()=>{
  let finish!:(value:unknown)=>void;
  api.mockResolvedValueOnce({id:"job",revision:1,teaching:"edit"}).mockReturnValueOnce(new Promise(resolve=>finish=resolve));
  await mount();
  await click("Use for future work");
  await click("Preview rule");
  await click("Close");
  await act(async()=>finish(preview));
  expect(node.textContent).not.toContain("Use direct buyers");
});
it("keeps edits on focus and reflects saved and discarded drafts immediately",async()=>{
  const job={id:"job",revision:1,teaching:"edit"};
  api.mockResolvedValueOnce(job).mockResolvedValueOnce(job).mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({...preview,id:"new",status:"saved"})
    .mockResolvedValueOnce({...preview,id:"new",status:"discarded"});
  await mount();
  await click("Use for future work");
  const editor=node.querySelector("textarea");
  await act(async()=>{window.dispatchEvent(new Event("focus"))});
  expect(node.querySelector("textarea")).toBe(editor);
  await click("Preview rule");
  await click("Suggest a rule");
  await click("Close");
  await click("Use for future work");
  await click("Saved drafts");
  await click("Use direct buyers");
  await click("Discard");
  await click("Close");
  await click("Use for future work");
  await click("Saved drafts");
  expect(node.textContent).toContain("No saved drafts yet.");
});
