import { randomUuid } from "@/lib/random-uuid";
import {ModelComparison} from "./ModelComparison";
import {useEffect,useRef,useState} from "react";
import type {MergePreview,WeeklyJob,WeeklyView} from "../../../shared/workflows";
import {api} from "@/state/api";
import {useStoreDispatch} from "@/state/store-select";
import {intlLocale,t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";

type Props={departments?:boolean;ids?:string[]};
const button="min-h-10 rounded-lg px-2 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
type Action={kind:"load"}|{kind:"pause"|"resume"|"keep";job:WeeklyJob}|{kind:"preview";keepId:string;pauseId:string}|{kind:"merge";preview:MergePreview}|{kind:"undo";id:string};

function total(jobs:WeeklyJob[]){
  const counts=jobs.reduce((a,j)=>({runs:a.runs+j.runs,accepted:a.accepted+j.accepted,reviewed:a.reviewed+j.reviewed}),{runs:0,accepted:0,reviewed:0});
  return t(counts.runs===1?"weekly.singleRun":"weekly.total",counts);
}
function History({job}:{job:WeeklyJob}){
  const dispatch=useStoreDispatch();
  return <button type="button" className={button+" text-start text-ink"} onClick={()=>dispatch({type:"showRoutines",section:"history",routineId:job.id})}>{job.name}</button>;
}
export function WeeklyResults(props:Props){
  const [open,setOpen]=useState(false);
  if(!open)return <button type="button" className={button+" text-ink-secondary"} onClick={()=>setOpen(true)}>{t("weekly.open")}</button>;
  return <Panel {...props} close={()=>setOpen(false)}/>;
}
function Panel({departments,ids,close}:Props & {close:()=>void}){
  const [view,set]=useState<WeeklyView>();
  const [pause,ask]=useState<string>();
  const [preview,show]=useState<MergePreview>();
  const [busy,lock]=useState(false);
  const [notice,say]=useState("");
  const seq=useRef(0);
  const visible=view?.jobs.filter(j=>!ids||ids.includes(j.id))??[];
  const jobs=visible.map(job=>{
    const peers=visible.filter(other=>other.name===job.name && other.id!==job.id);
    if(!peers.length)return job;
    const suffix=job.id.slice(-8);
    return {...job,name:job.name+" · "+(peers.some(other=>other.id.slice(-8)===suffix)?job.id:suffix)};
  });
  const sections=new Map(jobs.filter(job=>job.department).map(job=>[job.departmentKey??job.department,job.department]));
  const byId=new Map(jobs.map(job=>[job.id,job]));
  const date=(value:number)=>new Date(value).toLocaleDateString(intlLocale(),{month:"short",day:"numeric"});
  function reset(){
    seq.current++;lock(false);set(undefined);ask(undefined);show(undefined);say(t("weekly.blocked"));
  }
  useEffect(()=>{
    void send({kind:"load"});
    const stop=listenLiveFrames({onMissedFrames:reset,onFrame:e=>{if(["hello","team.people","group","group.deleted","bot.deleted"].includes(e.kind))reset()}});
    return ()=>{seq.current++;stop()};
  },[]);
  async function send(action:Action){
    if(busy)return;
    const token=++seq.current;
    lock(true);say("");show(undefined);ask(undefined);
    const requestId=randomUuid();
    try{
      if(action.kind==="preview"){
        const {keepId,pauseId}=action;
        const next=await workflowPost<MergePreview>("/preview-merge",{keepId,pauseId});
        if(token===seq.current && next.keepId===keepId && next.pauseId===pauseId)show(next);
        return;
      }
      if(action.kind==="keep")await workflowPost("/keep-weekly",{id:action.job.id,expectedRevision:action.job.revision,requestId});
      if(action.kind==="pause" || action.kind==="resume"){
        const {id,revision}=action.job,enabled=action.kind==="resume";
        const {routine}=await api<{routine:{id:string;enabled:boolean;updatedAt:number}}>("/api/routines/"+encodeURIComponent(id),{
          method:"PATCH",body:JSON.stringify({enabled,expectedRevision:revision}),
        });
        if(routine.id!==id||routine.enabled!==enabled)throw Error();
      }
      if(action.kind==="merge"){
        const {keepId,pauseId,fingerprint}=action.preview;
        await workflowPost("/merge",{requestId,keepId,pauseId,fingerprint});
      }
      if(action.kind==="undo")await workflowPost("/merge",{requestId,undoId:action.id});
      const next=await api<WeeklyView>("/api/workflows/weekly");
      if(token!==seq.current)return;
      set(next);
      if(action.kind!=="load")say(t(action.kind==="pause"?"weekly.paused":"weekly.saved"));
    }catch(e){
      if(token===seq.current){
        reset();
        if((e as {status?:number}).status===404)say(t("weekly.unavailable"));
      }
    }finally{if(token===seq.current)lock(false)}
  }
  return <section className="max-h-[55dvh] min-w-0 overflow-y-auto px-2 py-1 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    <div className="flex flex-wrap items-center justify-between gap-1"><strong>{t("weekly.open")}</strong>
      <button type="button" disabled={busy} className={button} onClick={()=>void send({kind:"load"})}>{t("weekly.refresh")}</button>
      <button type="button" disabled={busy} className={button} onClick={close}>{t("lesson.close")}</button></div>
    {notice && <p role="status">{notice}</p>}
    {view && <fieldset className="grid min-w-0 gap-2" disabled={busy}>
      <p>{t("weekly.range",{start:date(view.start),end:date(view.end)})}</p>
      <p className="font-medium tabular-nums text-ink">{jobs.length?total(jobs):t("weekly.empty")}</p>
      {departments && [...sections].map(([key,name])=>name && <p key={key}>{name} · {total(jobs.filter(job=>(job.departmentKey??job.department)===key))}</p>)}
      {jobs.map(job=><div className="min-w-0 border-t border-hairline py-2" key={job.id}>
        <History job={job}/> · {t(`weekly.${job.status}`)}
        <p>{t("weekly.owner",{name:job.owner})}{job.department?" · "+job.department:""}</p>
        <p>{job.objective}</p><p>{total([job])}</p>
        <p>{t("weekly.time",{minutes:Math.round(job.activeMs/6000)/10,outcomes:job.downstream})}</p>
        <p>{job.costUsd===null?t("weekly.noCost"):t("weekly.estimated",{cost:job.costUsd.toLocaleString(intlLocale(),{style:"currency",currency:"USD",maximumFractionDigits:4})})}</p>
        <p>{job.reason}</p>{job.blockers.map(line=><p key={line}>{line}</p>)}
        {job.canEdit && job.botId && <ModelComparison routineId={job.id}/>}
        {job.canEdit && job.enabled && job.status==="review" && (pause===job.id?<div>
          <button type="button" className={button} onClick={()=>void send({kind:"pause",job})}>{t("weekly.pauseConfirm")}</button>
          <button type="button" className={button} onClick={()=>ask(undefined)}>{t("common.cancel")}</button></div>:<div>
          <button type="button" className={button} onClick={()=>void send({kind:"keep",job})}>{t("weekly.keep")}</button>
          <button type="button" className={button} onClick={()=>{show(undefined);ask(job.id)}}>{t("weekly.pause")}</button></div>)}
        {!job.enabled && job.canEdit && job.resumeRevision===job.revision && <button type="button" className={button} onClick={()=>void send({kind:"resume",job})}>{t("weekly.resume")}</button>}
      </div>)}
      {view.pairs.map(({keepId,pauseId,reason})=>{
        const a=byId.get(keepId),b=byId.get(pauseId);
        if(!a?.canEdit || !b?.canEdit)return null;
        const match=preview && [a.id,b.id].includes(preview.keepId) && [a.id,b.id].includes(preview.pauseId);
        return <div key={a.id+"-"+b.id} className="border-t border-hairline py-2">
          <strong>{t("weekly.duplicate")} · {a.name} / {b.name}</strong><p>{reason}</p>
          {match?<><p>{t("weekly.survivor",{name:byId.get(preview.keepId)?.name??""})}</p><p>{t("weekly.redundant",{name:byId.get(preview.pauseId)?.name??""})}</p>
            {preview.details.map(line=><p key={line}>{line}</p>)}
            <p>{t(preview.allowed?"weekly.caution":"weekly.refused")}</p>
            {preview.allowed && <button type="button" className={button} onClick={()=>void send({kind:"merge",preview})}>{t("weekly.merge")}</button>}
            <button type="button" className={button} onClick={()=>show(undefined)}>{t("common.cancel")}</button></>:
            [a,b].map(job=><button key={job.id} type="button" className={button} onClick={()=>void send({kind:"preview",keepId:job.id,pauseId:job===a?b.id:a.id})}>{t("weekly.preview",{name:job.name})}</button>)}
        </div>;
      })}
      {view.undos.map(item=>!item.undone && byId.has(item.keepId) && byId.has(item.pauseId) && <div key={item.id}>
        {byId.get(item.keepId)?.name} / {byId.get(item.pauseId)?.name}
        <button type="button" className={button} onClick={()=>void send({kind:"undo",id:item.id})}>{t("weekly.undo")}</button></div>)}
    </fieldset>}
  </section>;
}
