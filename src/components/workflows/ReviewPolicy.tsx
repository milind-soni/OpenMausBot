import { randomUuid } from "@/lib/random-uuid";
import {useEffect,useRef,useState} from "react";
import type {ReviewPlan,ReviewAction,ReviewInput} from "../../../shared/workflows";
import {api} from "@/state/api";
import {intlLocale,t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";

type Props={workflowId:string;resultId?:string;onRequired?:(value:boolean)=>void};
const button="min-h-10 rounded-lg px-2 text-[13px] font-medium hover:bg-raised aria-pressed:bg-raised disabled:opacity-50";
export function ReviewPolicy(props:Props){
  return <Policy key={JSON.stringify(props)} {...props}/>;
}
function Policy({workflowId,resultId,onRequired}:Props){
  const [plan,setPlan]=useState<ReviewPlan>();
  const [confirm,ask]=useState<"flag"|"enable">();
  const [rate,choose]=useState(0.2);
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState(false);
  const [hidden,hide]=useState(false);
  const seq=useRef(0);
  function clear(){
    ++seq.current;setPlan(undefined);ask(undefined);setBusy(false);fail(false);choose(0.2);
  }
  useEffect(()=>{
    const stop=listenLiveFrames({onMissedFrames:clear,onFrame:event=>{
      if(["hello","team.people","group","group.deleted","bot.deleted","thread.deleted"].includes(event.kind))clear();
    }});
    return ()=>{++seq.current;stop()};
  },[]);
  async function send(action?:ReviewAction){
    if(busy || (action&&!plan))return;
    const token=++seq.current;
    setBusy(true);fail(false);
    const base="/"+encodeURIComponent(workflowId)+"/";
    try{
      const input:ReviewInput|undefined=plan?{stepId:plan.stepId,fingerprint:plan.fingerprint,...(resultId?{resultId}:{}),
        ...(action==="set-review"?{auditRate:rate}:{})}:undefined;
      const next=action?await workflowPost<ReviewPlan>(base+action,{expectedRevision:plan?.revision,requestId:randomUuid(),input}):
        await api<ReviewPlan>("/api/workflows"+base+"review-policy"+(resultId?"?resultId="+encodeURIComponent(resultId):""));
      if(seq.current!==token)return;
      if(!next.fingerprint || (resultId && next.resultId!==resultId))throw Error();
      setPlan(next);ask(undefined);onRequired?.(next.required);
    }catch(e){
      if(seq.current!==token)return;
      clear();
      const status=(e as {status?:number}).status;
      if(status===403 || status===404)hide(true);else fail(true);
    }finally{if(seq.current===token)setBusy(false)}
  }
  if(hidden)return null;
  if(!plan)return <div>{error && <span role="alert">{t("quality.failed")}</span>}
    <button type="button" className={button} disabled={busy} onClick={()=>void send()}>{t(error?"quality.refresh":"quality.open")}</button></div>;
  const full=plan.mode==="full";
  return <fieldset disabled={busy} className="grid w-full min-w-0 gap-2 py-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between"><strong>{t("quality.open")}</strong>
      <button type="button" className={button} onClick={clear}>{t("lesson.close")}</button></div>
    <p>{t("quality.version",{step:plan.stepId,version:plan.revision})}</p>
    <p role="status">{t("quality.current")} · {full?t("quality.every"):t("quality.active",{rate:Math.round(plan.auditRate*100)})}</p>
    <p>{t("quality.evidence",{accepted:plan.firstPass,count:plan.reviewed})}</p>
    <p>{plan.reason}</p>
    {full && !plan.eligible && <p>{t("quality.pilot")}</p>}
    {!!plan.checks.length && <p>{t("quality.always")} · {new Intl.ListFormat(intlLocale()).format(plan.checks)}</p>}
    <p>{t("quality.limit")}</p>
    {confirm==="flag"?<>
      <p>{t("quality.confirmHelp")}</p>
      <button type="button" className={button} onClick={()=>void send("flag-review")}>{t("quality.confirm")}</button>
    </>:confirm==="enable"?<>
      <div className="flex flex-wrap gap-2">{[0.2,0.5].map(value=><button key={value} type="button" className={button} aria-pressed={rate===value} onClick={()=>choose(value)}>{t(value===0.2?"quality.sample":"quality.half")}</button>)}</div>
      <button type="button" className={button+" bg-raised"} onClick={()=>void send("set-review")}>{t("quality.apply")}</button>
    </>:<>
      {plan.canEdit && full && plan.eligible && <><p>{t("quality.offer")}</p><button type="button" className={button} onClick={()=>ask("enable")}>{t("quality.exceptions")}</button></>}
      {plan.canEdit && !full && <button type="button" className={button} onClick={()=>void send("revoke-review")}>{t("quality.every")}</button>}
      {plan.canFlag && resultId && <button type="button" className={button} onClick={()=>ask("flag")}>{t("quality.flag")}</button>}
    </>}
    {confirm && <button type="button" className={button} onClick={()=>ask(undefined)}>{t("common.cancel")}</button>}
  </fieldset>;
}
