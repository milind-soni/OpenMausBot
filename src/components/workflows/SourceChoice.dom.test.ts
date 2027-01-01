// @vitest-environment happy-dom
import {act,createElement} from "react";
import {createRoot} from "react-dom/client";
import {afterAll,afterEach,expect,it,vi} from "vitest";
import type {AuthorityResult} from "../../../shared/workflows";
import {SourceChoice} from "./SourceChoice";
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
afterAll(()=>vi.unstubAllGlobals());
const node=document.createElement("div");
let root:ReturnType<typeof createRoot>;
const change=vi.fn();
const field:AuthorityResult={field:"price",status:"disputed",version:"v2",steps:["quote"],canEdit:true,canFlag:false,canUndo:false,canDepartment:true,
  candidates:[{id:"a",revision:"v1",source:"Notes",value:"USD 10"},{id:"b",revision:"v4",source:"Finance",value:"EUR 10",department:true}]};
afterEach(async()=>{await act(async()=>root?.unmount());change.mockClear()});
async function show(data:AuthorityResult){
  root=createRoot(node);
  await act(async()=>root.render(createElement(SourceChoice,{data,change})));
}
async function click(label:string){
  const btn=[...node.querySelectorAll("button")].find(b=>b.textContent===label);
  expect(btn).toBeDefined();await act(async()=>btn!.click());
}
it("requires an explicit source and binds its exact version to the selected job",async()=>{
  await show(field);
  expect(node.textContent).toContain("quote");
  expect(node.textContent).not.toContain("Use for this job");
  await click("USD 10");
  expect(node.textContent).not.toContain("Use for department");
  await click("EUR 10");
  await click("Use for this job");
  expect(change).toHaveBeenCalledWith({field:"price",version:"v2",action:"resolve",scope:"job",id:"b",revision:"v4"});
});
it("lets a viewer flag without settling the dispute",async()=>{
  await show({...field,canEdit:false,canFlag:true});
  expect(node.textContent).not.toContain("Use once");
  await click("Flag discrepancy");
  expect(change).toHaveBeenCalledWith({field:"price",version:"v2",action:"flag"});
});
it("shows the current source and supports undo without selecting another",async()=>{
  await show({...field,winner:"b",status:"resolved",canUndo:true});
  await click("Undo choice");
  expect(change).toHaveBeenCalledWith({field:"price",version:"v2",action:"clear"});
});
