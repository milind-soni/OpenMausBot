import { randomUuid } from "@/lib/random-uuid";
import {useEffect,useRef,useState} from "react";
import type {ModelChoice,ModelReport,ModelScore} from "../../../shared/workflows";
import {intlLocale,t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";

const button="min-h-10 max-w-full rounded-lg px-2 text-start text-[13px] font-medium text-ink hover:bg-raised disabled:opacity-50";
const name=(c:ModelChoice)=>[c.provider,c.model,c.instanceId,c.effort].filter(Boolean).join(" · ");
const usd=(n:number)=>n.toLocaleString(intlLocale(),{style:"currency",currency:"USD",maximumFractionDigits:6});
function Score({score:s}:{score:ModelScore}){
  return <div className="min-w-0 border-t border-hairline pt-2 tabular-nums">
    <strong className="text-ink">{name(s.choice)}{s.version?" · CLI "+s.version:""}{s.actualModel?" → "+s.actualModel:""}</strong>
    <p>{t("modelTest.score",{accepted:s.accepted,total:s.total,retries:s.retries,failures:s.failures})}</p>
    <p>{t("modelTest.time",{median:s.medianMs,p90:s.p90Ms})}</p>
    {s.tokens!==null && <p>{t("modelTest.tokens",{count:s.tokens})}</p>}
    <p>{s.costUsd===null?t("weekly.noCost"):t("weekly.estimated",{cost:usd(s.costUsd)})}</p>
    {s.perAcceptedUsd!==null && <p>{t("modelTest.unit",{cost:usd(s.perAcceptedUsd)})}</p>}
    <details><summary className="cursor-pointer py-2">{t("modelTest.cases")}</summary>
      {s.cases.map(row=><p key={row.id}>{row.passed?"✓":"×"} {row.id} · {t("modelTest.result",{expected:row.expected,actual:row.actual})}</p>)}</details>
  </div>;
}
type Props={routineId:string;onChanged?:(selection:ModelChoice|null)=>void};
export function ModelComparison({routineId,onChanged}:Props){
  const [report,set]=useState<ModelReport>();
  const [status,say]=useState("");
  const [busy,lock]=useState(false);
  const [hidden,hide]=useState(false);
  const epoch=useRef(0);
  const alt=report?.alternative??report?.alternatives[0];
  function clear(){epoch.current++;lock(false);set(undefined);say("")}
  useEffect(()=>{
    clear();hide(false);
    const stop=listenLiveFrames({onMissedFrames:clear,onFrame:e=>{if(["hello","team.people","group","group.deleted","bot.deleted"].includes(e.kind))clear()}});
    return ()=>{epoch.current++;stop()};
  },[routineId]);
  async function send(action:"preview"|"run"|"apply"|"undo",alternative?:ModelChoice){
    if(busy)return;
    const token=++epoch.current;
    lock(true);say(action==="run"?t("modelTest.running"):"");
    try{
      const change=action==="apply"||action==="undo";
      const payload={routineId,...(action==="preview"?{}:{fingerprint:report?.fingerprint,requestId:randomUuid()})};
      const next=await workflowPost<ModelReport>(change?"/use-model":"/compare-models",change?{...payload,undo:action==="undo"}:{...payload,alternative},150000);
      if(epoch.current!==token)return;
      if(next.routineId!==routineId)throw Error();
      set(next);
      if(change && next.override!==undefined)onChanged?.(next.override);
      say(change?t("modelTest.applied"):"");
    }catch(error){
      if(token!==epoch.current)return;
      set(undefined);
      if((error as {status?:number}).status===404 && action==="preview")hide(true);
      else say(t("modelTest.block"));
    }finally{if(token===epoch.current)lock(false)}
  }
  if(hidden)return null;
  return <section className="min-w-0 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    {status && <p role="status">{status}</p>}
    {!report?<button type="button" disabled={busy} className={button} onClick={()=>void send("preview")}>{t("modelTest.open")}</button>:
    <fieldset className="grid min-w-0 gap-2" disabled={busy}>
      <p className="font-medium text-ink">{t("modelTest.current",{model:name(report.current)})}</p>
      {report.alternatives.map(choice=><button type="button" className={button+" aria-pressed:bg-raised"} aria-pressed={alt && name(alt)===name(choice)}
        key={name(choice)} onClick={()=>void send("preview",choice)}>{t("modelTest.alt",{model:name(choice)})}</button>)}
      <p>{t("modelTest.scope",{count:report.caseCount})}</p>
      <p>{report.estimatedUsd===null?t("weekly.noCost"):t("modelTest.est",{cost:usd(report.estimatedUsd)})}</p>
      {report.canRun && alt && <button type="button" className={button} onClick={()=>void send("run",alt)}>{t("modelTest.run")}</button>}
      {report.results && <div className="grid min-w-0 gap-2 @container">{report.results.map(s=><Score key={name(s.choice)} score={s}/>)}</div>}
      <p>{report.recommend && alt?t("modelTest.suggest",{model:name(alt)}):t("modelTest.no")} · {report.reason}</p>
      {(report.canApply || report.canUndo) && <p>{t("modelTest.future")}</p>}
      {report.canApply && report.recommend && <button type="button" className={button} onClick={()=>void send("apply")}>{t("modelTest.use")}</button>}
      {report.canUndo && <button type="button" className={button} onClick={()=>void send("undo")}>{t("modelTest.undo")}</button>}
      <button type="button" className={button} onClick={clear}>{t("lesson.close")}</button>
    </fieldset>}
  </section>;
}
