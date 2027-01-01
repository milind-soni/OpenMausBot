import { randomUuid } from "@/lib/random-uuid";
import { Select } from "../Select";
import {WorkRoomSelect} from "../team/WorkRoomSelect";
import {useEffect,useRef,useState} from "react";
import type {FindingDelivery,FindingInput,FindingPreview as Preview,WorkflowOrigin,WorkflowView} from "../../../shared/workflows";
import {t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {openWorkflow,workflowPost} from "@/lib/workflows";
import {FindingReceipt,seedFollowUp} from "./FindingReceipt";

type Props={origin:WorkflowOrigin;onClose?:()=>void};
const button="min-h-10 rounded-lg px-2 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
export function FindingPreview(props:Props){
  return <Editor key={JSON.stringify(props.origin)} {...props}/>;
}
function Editor({origin,onClose}:Props){
  const [opened,setOpened]=useState(!!onClose);
  const [job,setJob]=useState<WorkflowView>();
  const [view,setView]=useState<Preview>();
  const [receipts,setReceipts]=useState<FindingDelivery[]>();
  const [text,setText]=useState("");
  const [selected,pick]=useState<string[]>([]);
  const [reason,choose]=useState("");
  const [ready,review]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState(false);
  const [initial]=useState(!!onClose);
  const [update,refresh]=useState(0);
  const seen=useRef(0);
  const seq=useRef(0);
  const request=useRef("");
  const input:FindingInput={excerpt:text.trim(),destinations:selected,...(reason?{reason}:{})};

  function reset(){
    seq.current++;setJob(undefined);setView(undefined);review(false);setBusy(false);pick([]);choose("");setReceipts(undefined);
  }
  function close(){
    reset();setText("");fail(false);setOpened(false);onClose?.();
  }
  useEffect(()=>{
    if(initial)void send("load");
    return ()=>{seq.current++};
  },[]);
  useEffect(()=>{
    if(!opened)return;
    const clear=()=>{reset();fail(true)};
    return listenLiveFrames({onMissedFrames:clear,onFrame:event=>{
      if(event.kind==="group" && origin.kind==="work"){refresh(value=>value+1);return}
      if(["team.people","hello","group.deleted","bot.deleted","thread.deleted"].includes(event.kind))clear();
    }});
  },[opened,origin.kind]);
  // A new Work thread also emits a room update. Verify the audience after the write settles.
  useEffect(()=>{
    if(!view || !job || busy || seen.current===update)return;
    seen.current=update;
    const token=seq.current;
    const clear=()=>{if(token===seq.current){reset();fail(true)}};
    void workflowPost<Preview>("/"+encodeURIComponent(job.id)+"/prepare-finding",{
      expectedRevision:job.revision,requestId:randomUuid(),input:ready?input:{destinations:[],excerpt:""},
    }).then(next=>{
      if(token!==seq.current || seen.current!==update)return;
      if((ready && next.fingerprint!==view.fingerprint) ||
          receipts?.some(row=>row.threadId && !next.deliveries?.some(d=>d.threadId===row.threadId)) ||
          (!receipts && selected.some(id=>!next.destinations.some(d=>d.id===id && d.allowed))))clear();
      else setView(next);
    }).catch(clear);
  },[busy,job,update,view]);
  async function send(action:"load"|"review"|"share"){
    if(busy)return;
    const token=++seq.current;
    setOpened(true);setBusy(true);fail(false);
    try{
      const live=action==="load"?await openWorkflow(origin):job;
      if(!live || seq.current!==token)return;
      const path="/"+encodeURIComponent(live.id);
      const expectedRevision=live.revision;
      if(action==="share"){
        if(!view?.canShare || !ready || !request.current)return;
        const result=await workflowPost<{deliveries:FindingDelivery[]}>(path+"/share-finding",{
          expectedRevision,requestId:request.current,input:{...input,fingerprint:view.fingerprint},
        });
        if(token!==seq.current)return;
        result.deliveries.forEach(row=>seedFollowUp(row,input.excerpt));
        setReceipts(result.deliveries);review(false);
        return;
      }
      const next=await workflowPost<Preview>(path+"/prepare-finding",{
        expectedRevision,requestId:randomUuid(),input:action==="load"?{destinations:[],excerpt:""}:input,
      });
      if(seq.current!==token)return;
      const valid=selected.every(id=>next.destinations.some(d=>d.id===id && d.allowed));
      setView(next);setJob(live);
      if(action==="review" && next.canShare && next.fingerprint && valid){
        request.current=randomUuid();review(true);
      }else if(action==="review"){
        pick(selected.filter(id=>next.destinations.some(d=>d.id===id && d.allowed)));fail(true);
      }
    }catch{if(token===seq.current){reset();fail(true)}}
    finally{if(token===seq.current)setBusy(false)}
  }
  if(!opened)return <button type="button" className={button} onClick={()=>void send("load")}>{t("finding.open")}</button>;
  const done=!!receipts?.length && receipts.every(row=>row.status!=="blocked");
  return <section className="grid min-w-0 gap-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    <div className="flex flex-wrap items-center justify-between"><strong>{t("finding.open")}</strong>
      <button type="button" className={button} disabled={busy} onClick={close}>{t(done?"finding.done":"lesson.close")}</button></div>
    {(receipts??view?.deliveries)?.map(row=><FindingReceipt key={row.threadId??row.destinationId} row={row} title={view?.destinations.find(d=>d.id===row.destinationId)?.title}/>)}
    {error && <p role="alert">{t(view?"finding.blocked":"finding.error")}</p>}
    {!done && <>
      <p>{t(origin.kind==="work"?"finding.work":"finding.private")}</p>
      {ready?<p className="whitespace-pre-wrap text-ink">{input.excerpt}</p>:
        <textarea className="min-h-24 w-full rounded-lg border border-hairline bg-inset p-2 text-ink" aria-label={t("finding.text")} placeholder={t("finding.text")} maxLength={1000} value={text} disabled={busy} onChange={e=>setText(e.target.value)}/>}
      {view && !ready && !!view.reasons?.length && <Select className="w-full" aria-label={t("finding.reason")} disabled={busy} value={reason} onChange={e=>choose(e.target.value)}>
        <option value="">{t("finding.reason")}</option>{view.reasons.map(code=><option key={code}>{code}</option>)}</Select>}
      {view && <fieldset className="min-w-0" disabled={busy}>
        <legend>{t("finding.destination")}</legend>
        {!view.destinations.length && <p>{t("finding.none")}</p>}
        {!ready && origin.kind==="work" && !!view.destinations.length && <WorkRoomSelect value="" className="w-full"
          disabled={busy || selected.length>=10} choices={view.destinations.filter(d=>!selected.includes(d.id))}
          onPick={id=>pick([...selected,id])}/>}
        {view.destinations.filter(d=>selected.includes(d.id) || (!ready && origin.kind!=="work")).map(d=><label className="flex min-h-10 items-center gap-2" key={d.id}>
          {!ready && <input type="checkbox" checked={selected.includes(d.id)} disabled={!d.allowed || (selected.length>=10 && !selected.includes(d.id))}
            onChange={e=>pick(e.target.checked?[...selected,d.id]:selected.filter(id=>id!==d.id))}/>}
          <span><strong>{d.title}</strong> · {d.audience}{d.assignee && <><br/>{t("inbox.work.who")} {d.assignee}</>}</span>
        </label>)}
      </fieldset>}
      {ready?<div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy} onClick={()=>review(false)}>{t("finding.edit")}</button>
        <button type="button" className={button} disabled={busy} onClick={()=>void send("share")}>{t("finding.confirm")}</button>
      </div>:view?<button type="button" className={button} disabled={busy || !selected.length || !input.excerpt} onClick={()=>void send("review")}>{t("finding.review")}</button>:
        !busy && <button type="button" className={button} onClick={()=>void send("load")}>{t("finding.reload")}</button>}
    </>}
  </section>;
}
