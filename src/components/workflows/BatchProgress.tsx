import { randomUuid } from "@/lib/random-uuid";
import {useEffect,useRef,useState} from "react";
import {parseLeadBatch,type BatchAction,type BatchRequest,type BatchView,type WorkflowOrigin} from "../../../shared/workflows";
import {t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";

const button="min-h-10 rounded-lg px-2 text-start font-medium text-ink hover:bg-raised disabled:opacity-50";
export function BatchProgress({origin}:{origin:WorkflowOrigin}){
  return <Panel key={JSON.stringify(origin)} origin={origin}/>;
}
function Panel({origin}:{origin:WorkflowOrigin}){
  const [view,set]=useState<BatchView>();
  const [text,write]=useState("");
  const [two,parallel]=useState(false);
  const [busy,lock]=useState(false);
  const [hidden,hide]=useState(false);
  const [failed,fail]=useState(false);
  const seq=useRef(0);
  const batch=view?.batch;
  const items=parseLeadBatch(text,view?.limit??0);
  const slots=two && view?.parallel?2:1;
  function clear(){
    seq.current++;lock(false);set(undefined);write("");parallel(false);fail(false);
  }
  useEffect(()=>{
    const stop=listenLiveFrames({onMissedFrames:clear,onFrame:e=>{if(["hello","team.people","group","group.deleted","bot.deleted"].includes(e.kind))clear()}});
    return ()=>{seq.current++;stop()};
  },[]);
  useEffect(()=>{
    if(batch?.state!=="running"||busy)return;
    const timer=setTimeout(()=>void send("batch"),1000);
    return ()=>clearTimeout(timer);
  },[view,busy]);
  async function send(action:BatchAction){
    if(busy || (action==="start-batch" && !items))return;
    const token=++seq.current;
    const payload:BatchRequest=action==="batch"?{origin}:{origin,requestId:randomUuid(),fingerprint:view?.fingerprint,
      ...(action==="start-batch"?{items,slots}:{batchId:batch?.id})};
    fail(false);lock(true);
    try{
      const next=await workflowPost<BatchView>("/"+action,payload);
      if(token!==seq.current)return;
      set(next);
      if(action!=="batch"){write("");parallel(false)}
    }catch(e){
      if(token!==seq.current)return;
      clear();
      if((e as {status?:number}).status===404 && !view)hide(true);
      else fail(true);
    }finally{if(token===seq.current)lock(false)}
  }
  if(hidden)return null;
  return <section className="my-1 min-w-0 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    {failed && <p role="status">{t("batch.block")}</p>}
    {!view?<button className={button} type="button" disabled={busy} onClick={()=>void send("batch")}>{t("batch.open")}</button>:
      <div className="grid min-w-0 gap-2 rounded-xl border border-hairline p-3">
        <div className="flex items-center justify-between gap-1"><strong>{t("batch.open")}</strong>
          <button className={button} type="button" onClick={clear}>{t("lesson.close")}</button></div>
        <p>{t("batch.local")}</p>
        {origin.kind==="work" && <p>{t("batch.shared")}</p>}
        {view.reason==="serial" || view.reason==="review" || view.reason==="busy"?<p>{t(`batch.${view.reason}`)}</p>:null}
        {batch && <>
          <p role="status" className="font-medium text-ink">{t(`batch.${batch.state}`)} · {t("batch.progress",{done:batch.rows.filter(r=>r.state==="done").length,total:batch.rows.length})}</p>
          <p>{t("batch.time",{wait:batch.waitMs,run:batch.runMs})}</p>
          <ol className="max-h-60 overflow-y-auto tabular-nums">{batch.rows.map((row,i)=>
            <li className="border-t border-hairline py-1" key={row.id}>{i+1}. {row.key} · {row.label==="keep"||row.label==="downrank"||row.label==="ask"||row.label==="exclude"?t(`batch.${row.label}`):t(`batch.${row.state}`)}
              <p className="text-[12px]">{t("batch.time",{wait:row.waitMs,run:row.runMs})}</p></li>)}</ol>
          {view.canStop && <button className={button} type="button" disabled={busy} onClick={()=>void send("stop-batch")}>{t("batch.stop")}</button>}
          {view.canRetry && <button className={button} type="button" disabled={busy} onClick={()=>void send("retry-failed")}>{t("batch.retry")}</button>}
        </>}
        {view.canStart && <fieldset className="grid min-w-0 gap-2" disabled={busy}>
          {batch && <strong>{t("batch.new")}</strong>}
          <label>{t("batch.format")}
            <textarea className="mt-2 block min-h-24 w-full rounded-lg border border-hairline bg-app p-2 text-ink" maxLength={4096} value={text} placeholder={t("batch.example")} onChange={e=>write(e.currentTarget.value)}/>
          </label>
          {text && !items && <span role="alert">{t("batch.invalid",{limit:view.limit})}</span>}
          {view.parallel && <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={two} onChange={e=>parallel(e.currentTarget.checked)}/>{t("batch.two")}</label>}
          <p>{slots===1?t("batch.one",{count:items?.length??0}):t("batch.count",{count:items?.length??0,slots})}</p>
          <button className={button} disabled={!items} type="button" onClick={()=>void send("start-batch")}>{t("batch.start")}</button>
        </fieldset>}
      </div>}
  </section>;
}
