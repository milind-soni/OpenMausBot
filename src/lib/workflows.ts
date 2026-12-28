import { randomUuid } from "./random-uuid";
import type { OutcomeInput, WorkflowOrigin, WorkflowView } from "../../shared/workflows";
import { api } from "@/state/api";

export function workflowPost<T>(path:string, body:unknown, timeoutMs?:number) {
  return api<T>("/api/workflows"+path,{method:"POST",timeoutMs,body:JSON.stringify(body)});
}
export function openWorkflow(origin:WorkflowOrigin) {
  return workflowPost<WorkflowView>("",{origin});
}
export function reviewWorkflow(view:WorkflowView,input:OutcomeInput) {
  return workflowPost<WorkflowView>("/"+view.id+"/outcomes",{requestId:randomUuid(),expectedRevision:view.revision,input});
}
