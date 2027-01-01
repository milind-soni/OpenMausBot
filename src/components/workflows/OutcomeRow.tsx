import {ReviewPolicy} from "./ReviewPolicy";
import {ResultSources} from "./JobMemory";
import { TeachResult } from "./TeachResult";
import { ResultEvidence } from "./ResultEvidence";
import { useEffect, useRef, useState } from "react";
import type { Verdict, WorkflowOrigin, WorkflowView } from "../../../shared/workflows";
import { intlLocale, t } from "@/lib/i18n";
import { openWorkflow, reviewWorkflow } from "@/lib/workflows";
import { reviewClock } from "./review-clock";

type Props = {origin:WorkflowOrigin; runId?:string; updatedAt?:number};
const option = "min-h-9 rounded-lg px-2 text-[12px] font-medium hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60";
export function OutcomeRow(props:Props) {
  return <Review key={JSON.stringify(props)} {...props} />;
}

function Review({origin,runId}:Props) {
  const [view,setView]=useState<WorkflowView>();
  const [teaching,setTeaching]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [hidden,setHidden]=useState(false);
  const clock=useRef(reviewClock(Date.now()));
  const serial=useRef(0);
  const work=origin.kind==="work";
  const result=view?.results.find(row=>!runId || row.runId===runId);
  const summary=view?.summary;
  const open=!!view;
  useEffect(()=>{
    if (!open) return;
    const pause=()=>clock.current.pause(Date.now());
    const resume=()=>{if(!document.hidden) clock.current.resume(Date.now())};
    const change=()=>document.hidden?pause():resume();
    window.addEventListener("blur",pause);
    window.addEventListener("focus",resume);
    document.addEventListener("visibilitychange",change);
    return ()=>{
      window.removeEventListener("blur",pause);
      window.removeEventListener("focus",resume);
      document.removeEventListener("visibilitychange",change);
    };
  },[open]);
  async function send(verdict?:Verdict) {
    if (busy) return;
    const request=++serial.current;
    setBusy(true);
    setError("");
    try {
      const target=origin.kind==="routine" && runId ? {...origin,runId} : origin;
      const updated=verdict && result && view ? await reviewWorkflow(view,{
        resultId:result.id,version:result.version,verdict,activeMs:clock.current.elapsed(Date.now()),
      }) : undefined;
      const next=updated && (!runId || updated.results.some(row=>row.runId===runId)) ? updated : await openWorkflow(target);
      if (request!==serial.current) return;
      setView(next);
      clock.current=reviewClock(Date.now());
      if(document.hidden) clock.current.pause(Date.now());
    } catch (e) {
      if (request!==serial.current) return;
      const status=(e as {status?:number}).status;
      setView(undefined);
      if(status===404 || status===403) setHidden(true);
      else setError(t(status===409?"workflow.stale":"workflow.error"));
    } finally { if (request===serial.current) setBusy(false); }
  }
  if (hidden) return null;
  const attend=()=>clock.current.resume(Date.now());
  const verdict=result?.verdict;
  return <div className="flex min-w-0 flex-wrap items-center gap-1 text-[12px] text-ink-secondary" aria-busy={busy}
    onKeyDown={attend} onPointerDown={attend} onPointerMove={attend}>
    <button type="button" className={option} disabled={busy} aria-expanded={open}
      onClick={()=>open?setView(undefined):void send()}>{t(open?"workflow.close":work?"workflow.history":"workflow.review")}</button>
    <span role="status">{busy?t("workflow.saving"):error || (view && !result?t("workflow.expired"):"")}</span>
    {result && (!verdict || (!work && verdict==="reversed")) && <span>{t(result.reviewRequired===false?"quality.optional":result.reviewRequired?"quality.required":"workflow.pending")}</span>}
    {verdict && (work || verdict!=="reversed") && <span>{t(verdict==="accepted"?(work?"workflow.approved":"workflow.useful"):verdict==="reversed"?"workflow.reversed":"workflow.changes")}</span>}
    {view?.canEdit && !work && result?.status==="completed" && (!verdict || verdict==="reversed" ? <>
      <button type="button" className={option} disabled={busy} onClick={()=>void send("accepted")}>{t("workflow.useful")}</button>
      <button type="button" className={option} disabled={busy} onClick={()=>void send("changes")}>{t("workflow.changes")}</button>
    </> : <button type="button" className={option} disabled={busy} onClick={()=>void send("reversed")}>{t("workflow.undo")}</button>)}
    {view && <ResultSources id={view.id}/>}
    {view && result && <ReviewPolicy key={result.id+":"+result.version} workflowId={view.id} resultId={result.id}
      onRequired={required=>setView(previous=>previous && {...previous,results:previous.results.map(row=>row.id===result.id?{...row,reviewRequired:required}:row)})}/>}
    {view && result?.evidence && <ResultEvidence key={result.id} workflowId={view.id} resultId={result.id} />}
    {work && view?.results.slice(1).map(row=>row.evidence && <div key={row.id} className="flex w-full flex-wrap items-center gap-1">
      <time>{new Date(row.at).toLocaleString(intlLocale())}</time><ResultEvidence workflowId={view.id} resultId={row.id}/>
    </div>)}
    {!work && view?.teaching && (teaching ? <TeachResult origin={origin} onClose={()=>setTeaching(false)}/> :
      <button type="button" className={option} onClick={()=>setTeaching(true)}>{t("lesson.teach")}</button>)}
    {summary && view.total>1 && <p className="w-full px-2 pb-1 tabular-nums">{[
      summary.reviewed>0 && t("workflow.first",{count:summary.firstPass,total:summary.reviewed}),
      summary.unreviewed>0 && t("workflow.unreviewed",{count:summary.unreviewed}),
      summary.activeMs>0 && t("workflow.time",{seconds:Math.round(summary.activeMs/1000)}),
      summary.costUsd!=null && t("workflow.priced",{cost:summary.costUsd.toLocaleString(intlLocale(),{style:"currency",currency:"USD",maximumFractionDigits:4}),count:summary.priced,total:view.total}),
      summary.hasGaps && t("workflow.partial"),
    ].filter(Boolean).join(" · ")}</p>}
  </div>;
}
