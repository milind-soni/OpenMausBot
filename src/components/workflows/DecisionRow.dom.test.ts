// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import {Decisions} from "./DecisionRow";
const api=vi.hoisted(()=>vi.fn());
const open=vi.hoisted(()=>vi.fn());
const live=vi.hoisted(()=>({frame:vi.fn()}));
vi.mock("@/state/api",()=>({api}));
vi.mock("@/lib/live-events",()=>({listenLiveFrames:({onFrame}:{onFrame:typeof live.frame})=>{live.frame=onFrame;return ()=>{}}}));
vi.mock("./DecisionLink",()=>({DecisionLink:({title,onResolved}:{title:string;onResolved:()=>void})=>createElement("button",{onClick:()=>{open(title);onResolved()}},title)}));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const row={id:"item",version:"v1",kind:"question",title:"Choose owner",botId:"b",threadId:"t"};
afterEach(async()=>{await act(async()=>root.unmount());api.mockReset();open.mockReset()});
async function mount(decisions:unknown[]){
  api.mockResolvedValueOnce({decisions});
  root=createRoot(node);
  await act(async()=>root.render(createElement(Decisions)));
}
async function click(label:string){
  const button=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(button).toBeDefined();await act(async()=>button!.click());
}
it("hides an empty projection and remains compatible with older hosts",async()=>{
  await mount([]);expect(node.textContent).toBe("");
});
it("caps the list and clears decisions on permission loss",async()=>{
  await mount([row,...[2,3,4].map(id=>({...row,id:String(id),title:"Choice "+id}))]);
  expect(node.textContent).toContain(row.title);expect(node.textContent).not.toContain("Choice 4");
  api.mockRejectedValueOnce({status:403});
  await act(async()=>live.frame({kind:"team.people"}));
  expect(node.textContent).not.toContain(row.title);
});
it("snoozes one version for the viewer and refreshes the list",async()=>{
  await mount([row]);
  api.mockResolvedValueOnce({ok:true}).mockResolvedValueOnce({decisions:[]});
  await click("In an hour");
  expect(api.mock.calls[1]?.[0]).toBe("/api/workflows/snooze-decision");
  expect(JSON.parse(api.mock.calls[1]![1].body)).toMatchObject({input:{id:row.id,version:row.version}});
  expect(node.textContent).toBe("");
});
it("names a missing reviewer without offering an approval action",async()=>{
  await mount([{...row,kind:"review",blocked:true,title:"New campaign"}]);
  expect(node.textContent).toContain("Ask a team admin to restore reviewer access");
  expect(node.textContent).not.toContain("Review delivery");
  expect(node.textContent).not.toContain("Approve");
});

it("removes a resolved decision immediately when the editor reports success",async()=>{
  await mount([{...row,kind:"source",workflowId:"quote"}]);
  api.mockResolvedValueOnce({decisions:[]});
  await click(row.title);
  expect(node.textContent).toBe("");
});
