// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {WorkflowCopy} from "./WorkflowCopy";
const api=vi.hoisted(()=>vi.fn());
vi.mock("@/state/api",()=>({api}));
vi.mock("@/state/store-select",()=>({useStoreDispatch:()=>vi.fn()}));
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
const packet="reviewed packet",digest="a".repeat(64);
const preview={packet,digest,version:1,purpose:"summary",instructions:"Only cite evidence",examples:["Synthetic input → Sample result"],criteria:["Check evidence"],omitted:["history"],groups:[],bots:[],canInstall:false};
async function mount(id?:string){
  root=createRoot(node);
  await act(async()=>root.render(createElement(WorkflowCopy,id?{routineId:id}:{})));
  await click(id?"Copy as team draft":"Import a team draft");
}
it("previews only explicit parts and invalidates the code on edit",async()=>{
  await mount("job");
  api.mockResolvedValueOnce(preview);
  await click("Preview team draft");
  const input=JSON.parse(api.mock.calls[0]![1].body);
  expect(Object.keys(input).sort()).toEqual(["purpose","routineId","selected"]);
  expect(node.textContent).toContain("Only cite evidence");
  await click("Check sample case");
  expect(node.textContent).toContain("Sample result");
  await act(async()=>node.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  expect(node.textContent).not.toContain("Copy draft code");
});
it("requires role mapping and keeps the destination paused",async()=>{
  await mount();
  const box=node.querySelector("textarea")!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(box,packet);
    box.dispatchEvent(new Event("input",{bubbles:true}));
  });
  const bot={id:"bot",name:"Sam"};
  api.mockResolvedValueOnce({...preview,canInstall:true,audiences:{room:"authorized"},readers:{room:["Jo"]},groups:[{id:"room",name:"Product",botIds:["bot"],reviewers:[{id:"person",name:"Reviewer"}]}],bots:[bot]});
  await click("Preview team draft");
  const save=()=>[...node.querySelectorAll("button")].find(button=>button.textContent==="Save paused team draft")!;
  expect(save().disabled).toBe(true);
  for(const value of ["room","person","bot","bot","bot","bot"]){
    await act(async()=>{
      const select=[...node.querySelectorAll("select")].find(field=>!field.value)!;
      select.value=value;select.dispatchEvent(new Event("change",{bubbles:true}));
    });
  }
  expect(save().disabled).toBe(false);
  api.mockResolvedValueOnce({paused:true,id:"copy",groupId:"room",reviewerId:"person"});
  await click("Save paused team draft");
  expect(JSON.parse(api.mock.calls[1]![1].body).input).toMatchObject({packet,digest,audience:"authorized",groupId:"room",reviewerId:"person"});
  expect(node.textContent).toContain("saved and paused");
  api.mockResolvedValueOnce({passed:true,cases:1,steps:4,missing:["Report"],outputs:["Reviewed"]});
  await click("Test saved draft");
  expect(api.mock.calls[2]?.[0]).toBe("/api/workflows/test-copy");
  expect(node.textContent).toContain("Sample checks passed");
  expect(node.textContent).toContain("Reviewed");
});

it("selects an existing receipt by room without blocking another team",async()=>{
  await mount("job");
  const groups=["red","blue"].map(id=>({id,name:id,reviewers:[{id:"reviewer",name:"Sam"}],botIds:[]}));
  const installed={id:"receipt",groupId:"red",reviewerId:"reviewer",paused:true};
  api.mockResolvedValueOnce({...preview,canInstall:true,groups,installed,installs:[installed],audiences:{red:"one",blue:"two"},readers:{red:["Alice"],blue:["Bob"]}});
  await click("Preview team draft");
  const room=node.querySelectorAll("select")[1]!;
  await act(async()=>{room.value="red";room.dispatchEvent(new Event("change",{bubbles:true}))});
  expect(node.textContent).toContain("Test saved draft");
  await act(async()=>{room.value="blue";room.dispatchEvent(new Event("change",{bubbles:true}))});
  expect(node.textContent).toContain("Save paused team draft");
  expect(node.textContent).not.toContain("Test saved draft");
  expect(node.textContent).toContain("Bob");
});
