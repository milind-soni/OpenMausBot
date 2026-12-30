import { randomUuid } from "@/lib/random-uuid";
import {SourceChoice} from "./SourceChoice";
import {listenLiveFrames} from "@/lib/live-events";
import {JobSource} from "./JobSource";
import {useEffect,useRef,useState} from "react";
import type {JobChoice,JobContext,JobFact,JobMemoryChange,SourceChange} from "../../../shared/workflows";
import {intlLocale,t} from "@/lib/i18n";
import {api} from "@/state/api";
import {workflowPost} from "@/lib/workflows";
import {ResultEvidence} from "./ResultEvidence";

const labels={note:"job.note",rule:"job.rule",constraint:"job.constraint",department:"job.department","team-save":"job.team"} as const;
const button="min-h-10 rounded-lg px-2 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
const field="min-w-0 flex-1 rounded-lg border border-hairline bg-inset p-2 text-ink";
type Target={botId:string}|{section:string};
export function JobMemory(target:Target & {reload?:()=>void}){
  const filter:Record<string,string>="botId" in target?{botId:target.botId}:{section:target.section};
  const query=new URLSearchParams(filter).toString();
  return <Panel key={query} query={query} reload={target.reload}/>;
}
export function ResultSources({id,onResolved}:{id:string;onResolved?:()=>void}){
  return <Panel key={id} direct={id} query="" reload={onResolved}/>;
}
function Panel({query,reload,direct}:{direct?:string;query:string;reload?:()=>void}){
  const [jobs,setJobs]=useState<JobChoice[]>();
  const [job,setJob]=useState<JobContext>();
  const [search,setSearch]=useState("");
  const [submitted,setSubmitted]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  const seq=useRef(0);
  useEffect(()=>()=>{seq.current++},[]);
  function reset(){
    seq.current++;setJob(undefined);setJobs(undefined);setSearch("");setSubmitted("");setError(false);setBusy(false);
  }
  useEffect(()=>listenLiveFrames({
    onFrame:frame=>{
      if(["team.people","hello","group","group.deleted","bot.deleted","thread.deleted"].includes(frame.kind)) reset();
    },
    onMissedFrames:reset,
  }),[]);
  useEffect(()=>{
    if(!job)return;
    const token=seq.current;
    async function recheck(){
      if(!job || token!==seq.current)return;
      try{
        const fresh=await api<JobContext>("/api/workflows/"+encodeURIComponent(job.id)+"/context?query="+encodeURIComponent(submitted));
        if(token===seq.current && JSON.stringify(job)!==JSON.stringify(fresh))reset();
      }catch{if(token===seq.current)reset()}
    }
    const timer=window.setInterval(recheck,30000);
    window.addEventListener("focus",recheck);
    return ()=>{window.clearInterval(timer);window.removeEventListener("focus",recheck)};
  },[job,submitted]);
  async function show(id?:string,term="",change?:JobMemoryChange|SourceChange){
    const token=++seq.current;
    setBusy(true);setError(false);setJob(undefined);setJobs(undefined);
    try{
      if(!id){
        const page=await api<{workflows:JobChoice[]}>("/api/workflows?"+query);
        if(token===seq.current) setJobs(page.workflows);
        return;
      }
      const path="/"+encodeURIComponent(id);
      if(change && job){
        const suffix="field" in change?(change.action==="clear"?"/clear-source":"/resolve-source"):"/change-memory";
        await workflowPost(path+suffix,{input:change,expectedRevision:job.revision,requestId:randomUuid()});
        reload?.();
        if(token!==seq.current)return;
      }
      const fresh=await api<JobContext>("/api/workflows"+path+"/context?query="+encodeURIComponent(term));
      if(token===seq.current && fresh.id===id){setJob(fresh);setSearch(term);setSubmitted(term)}
    }catch{if(token===seq.current)setError(true)}
    finally{if(token===seq.current)setBusy(false)}
  }
  if(!jobs && !job && !busy && !error) return <button type="button" className={button+" self-start text-ink-secondary"} onClick={()=>void show(direct)}>{t(direct?"source.open":"job.open")}</button>;
  const empty=job && !job.authorities?.length && !job.always.length && !job.lessons.length && !job.previous.length;
  const fact=(item:JobFact)=><Fact shared={job?.audience.kind==="room"} key={item.id+item.revision} item={item} change={change=>void show(job!.id,submitted,change)}/>;
  return <section className="grid min-w-0 gap-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    <div className="flex flex-wrap items-center justify-between"><strong className="text-ink">{job?.title??t("job.choose")}</strong>
      <button type="button" className={button} onClick={reset}>{t("lesson.close")}</button></div>
    {error && <p role="alert">{t("job.error")}</p>}
    {busy && <p role="status">…</p>}
    {jobs && !jobs.length && <p>{t("job.empty")}</p>}
    {jobs?.map(choice=><div className="flex flex-wrap items-center justify-between" key={choice.id}>
      <button type="button" className={button} onClick={()=>void show(choice.id)}>{choice.title}</button>
      <span>{t(choice.audience.kind==="private"?"job.private":choice.audience.kind==="department"?"job.department":"job.room")}</span>
    </div>)}
    {direct && job && <>
      {job.authorities?.map(data=><SourceChoice key={data.field+data.version} data={data} change={value=>void show(job.id,"",value)}/>)}
      {!job.authorities?.length && <p>{t("source.hint")}</p>}
    </>}
    {!direct && job && <>
      <JobSource job={job}/>
      <button type="button" className={button+" justify-self-start"} onClick={()=>void show()}>{t("job.choose")}</button>
      <div className="flex gap-1"><input aria-label={t("job.prompt")} className={field} placeholder={t("job.prompt")} value={search}
        maxLength={100} onChange={e=>setSearch(e.target.value)} onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing){e.preventDefault();void show(job.id,search)}}}/>
        <button className={button} type="button" onClick={()=>void show(job.id,search)}>{t("job.search")}</button>
      </div>
      {job.authorities?.map(data=><SourceChoice key={data.field+data.version} data={data} change={value=>void show(job.id,submitted,value)}/>)}
      {job.memoryOff && <p>{t("job.off")}</p>}
      {empty && <p>{t(submitted?"job.noMatches":"job.empty")}</p>}
      {!!job.always.length && <><h4 className="font-medium text-ink">{t("job.always")}</h4>{job.always.map(fact)}</>}
      {!!job.previous.length && <><h4 className="font-medium text-ink">{t("job.previous")}</h4>{job.previous.map(r=><div key={r.id} className="flex flex-wrap items-center gap-1">
        <time>{new Date(r.at).toLocaleString(intlLocale())}</time> · {r.status}
        {r.evidence && <ResultEvidence onUndo={()=>void show(job.id,submitted)} resultId={r.id} workflowId={job.id}/>}
      </div>)}</>}
      {!!job.lessons.length && <><h4 className="font-medium text-ink">{t("job.lessons")}</h4>{job.lessons.map(fact)}</>}
      {job.truncated && <p>{t("job.truncated")}</p>}
    </>}
  </section>;
}
function Fact({item,change,shared}:{shared:boolean;item:JobFact;change:(input:JobMemoryChange)=>void}){
  const [mode,setMode]=useState<JobMemoryChange["action"]>();
  const [value,setValue]=useState(item.text);
  return <div className="rounded-lg bg-inset px-3 py-2">
    <p>{[t(shared && item.kind==="note"?"job.room":labels[item.kind]),item.section,item.document,item.at && new Date(item.at).toLocaleDateString(intlLocale())].filter(Boolean).join(" · ")}</p>
    {mode==="correct"?<textarea aria-label={t("job.correct")} className={field+" w-full"} rows={3} value={value} onChange={e=>setValue(e.target.value)}/>:<p className="whitespace-pre-wrap text-ink">{item.text}</p>}
    {mode==="forget" && <p>{t("job.warning")}</p>}
    <div className="flex flex-wrap gap-1">{mode?<><button type="button" className={button} disabled={mode==="correct" && !value.trim()}
      onClick={()=>change({action:mode,id:item.id,revision:item.revision,...(mode==="correct"?{text:value.trim()}:{})})}>{t(mode==="forget"?"job.confirm":"job.save")}</button>
      <button type="button" className={button} onClick={()=>{setMode(undefined);setValue(item.text)}}>{t("job.stop")}</button></>:<>
      {item.canCorrect && <button type="button" className={button} onClick={()=>setMode("correct")}>{t("job.correct")}</button>}
      {item.canForget && <button type="button" className={button} onClick={()=>setMode("forget")}>{t("job.forget")}</button>}
    </>}</div>
  </div>;
}
