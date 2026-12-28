import { randomUuid } from "@/lib/random-uuid";
import { useEffect, useState } from "react";
import type { EvidenceView, WorkflowResults } from "../../../shared/workflows";
import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { openWorkflow, workflowPost } from "@/lib/workflows";

type Props={routineId:string;runId:string;onClose?:()=>void}|{workflowId:string;resultId:string;onUndo?:()=>void}|{threadId:string;messageId:string;onClose:()=>void};
type Receipt={id:string;evidence:EvidenceView};
const option="rounded-lg px-2 py-2 text-[13px] font-medium hover:bg-raised disabled:opacity-60";
async function read(props:Props):Promise<Receipt|undefined>{
  if("routineId" in props){
    const view=await openWorkflow({kind:"routine",routineId:props.routineId,runId:props.runId});
    const evidence=view.results.find(row=>row.runId===props.runId)?.evidence;
    return evidence?{id:view.id,evidence}:undefined;
  }
  const query="messageId" in props?new URLSearchParams({threadId:props.threadId,messageId:props.messageId}):undefined;
  const id="workflowId" in props?props.workflowId:(await api<{workflows:{id:string}[]}>("/api/workflows?"+query)).workflows[0]?.id;
  if(!id) return;
  const page=await api<WorkflowResults>("/api/workflows/"+encodeURIComponent(id)+"/results"+("messageId" in props?"?messageId="+encodeURIComponent(props.messageId):"?resultId="+encodeURIComponent(props.resultId)));
  const evidence=page.results.find(row=>"resultId" in props?row.id===props.resultId:row.messageId===props.messageId)?.evidence;
  if(evidence) return {id,evidence};
}

export function ResultEvidence(props:Props) {
  const [open,setOpen]=useState("onClose" in props && !!props.onClose);
  if(!open) return <button type="button" className={option} onClick={()=>setOpen(true)}>{t("evidence.why")}</button>;
  return <Details target={props} close={"onClose" in props && props.onClose?props.onClose:()=>setOpen(false)}/>;
}
function Details({target,close}:{target:Props;close:()=>void}){
  const [receipt,setReceipt]=useState<Receipt>();
  const [state,setState]=useState<"loading"|"empty"|"ready"|"busy"|"undone">("loading");
  const [version,showVersion]=useState(false);
  const [initial]=useState(target);
  useEffect(()=>{
    let current=true;
    void read(initial).catch(()=>undefined).then(value=>{
      if(current){setReceipt(value);setState(value?"ready":"empty")}
    });
    return ()=>{current=false};
  },[initial]);
  const evidence=receipt?.evidence;
  async function expand(){
    if(version){showVersion(false);return}
    if(!receipt || state==="busy") return;
    const old=state;
    setState("busy");
    const fresh=await read(initial).catch(()=>undefined);
    if(!fresh || fresh.id!==receipt.id || fresh.evidence.revision!==receipt.evidence.revision){
      setReceipt(undefined);setState("empty");return;
    }
    setReceipt(fresh);showVersion(true);setState(old);
  }
  async function undo(){
    if(!receipt || !evidence?.canUndo || !evidence.lessonId || state!=="ready") return;
    setState("busy");
    try {
      await workflowPost("/"+receipt.id+"/undo-lesson",{requestId:randomUuid(),expectedRevision:evidence.revision,input:{lessonId:evidence.lessonId}});
      setState("undone");
      if("onUndo" in target)target.onUndo?.();
    } catch {setReceipt(undefined);setState("empty")}
  }
  return <div className="w-full min-w-0 break-words px-2 text-[13px]" aria-live="polite">
    {state==="loading"?"…":state==="empty"?t("evidence.empty"):null}
    {evidence && <>
      <p className="font-medium text-ink">{t(evidence.check==="failed"?"evidence.failed":evidence.status==="changed"?"evidence.changed":evidence.status==="checked"?"evidence.checked":"evidence.available")} · <button type="button" className={option} aria-expanded={version} disabled={state==="busy"} onClick={()=>void expand()}>{t("evidence.version",{revision:evidence.revision})}</button></p>
      {version && evidence.rule && <p>{[evidence.rule.when,evidence.rule.doThis,evidence.rule.except && t("lesson.except")+" "+evidence.rule.except,evidence.rule.reason].filter(Boolean).join(" · ")}</p>}
      {evidence.source && <p>{t(evidence.source.kind==="message"?"evidence.message":evidence.source.kind==="work"?"evidence.work":"evidence.routine")}</p>}
      {state==="undone"?t("evidence.undone"):evidence.canUndo && evidence.lessonId && <button type="button" className={option} disabled={state==="busy"} onClick={()=>void undo()}>{t("compare.undo")}</button>}
    </>}
    <button type="button" className={option} onClick={close}>{t("lesson.close")}</button>
  </div>;
}
