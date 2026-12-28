import { randomUuid } from "@/lib/random-uuid";
import { Select } from "../Select";
import {useEffect,useRef,useState} from "react";
import {leadSample,sampleRoles,type SampleRule,type SampleView,type SampleRole,type ExampleReceipt,type ExampleInstall} from "../../../shared/workflows";
import {t} from "@/lib/i18n";
import {workflowPost} from "@/lib/workflows";
import {copyText} from "@/lib/copy-text";

const button="min-h-10 rounded-lg px-3 py-2 text-[13px] font-medium hover:bg-raised aria-pressed:bg-raised aria-pressed:text-ink disabled:opacity-50";
export const roleKeys={researcher:"sample.researcher",qualifier:"sample.qualifier",writer:"sample.writer",reviewer:"sample.reviewer"} as const;
const reasonKeys={agency:"sample.whyAgent",ambiguous:"sample.whyUnknown",direct:"sample.whyBuyer",excluded:"sample.whyExcluded",matched:"sample.whyMatch"} as const;
const labels={keep:"compare.keep",downrank:"compare.downrank",ask:"compare.ask",exclude:"compare.exclude"} as const;
const info={slug:"lead-shortlist",version:1} as const;
type Props={team?:boolean;botId?:string};
export function ExampleRun({team=false,botId}:Props){
  const [open,setOpen]=useState(false);
  return open?<Demo key={String(team)+botId} team={team} botId={botId} close={()=>setOpen(false)}/>:
    <button type="button" className={button+" self-start text-ink-secondary"} onClick={()=>setOpen(true)}>{t("sample.try")}</button>;
}
function Demo({team,botId,close}:Props & {close:()=>void}){
  const [rule,setRule]=useState<SampleRule>("direct");
  const [view,setView]=useState<SampleView>();
  const [loading,setLoading]=useState(false);
  const [problem,setProblem]=useState(false);
  const seq=useRef(0);
  useEffect(()=>()=>{seq.current++},[]);
  function change(next:SampleRule){seq.current++;setView(undefined);setProblem(false);setLoading(false);setRule(next)}
  async function prepare(){
    const token=++seq.current;
    setLoading(true);setProblem(false);
    try{
      const preview=await workflowPost<SampleView>("/try-example",{...info,rule});
      if(token===seq.current) setView(preview);
    }catch{if(token===seq.current)setProblem(true)}
    finally{if(token===seq.current)setLoading(false)}
  }
  return <section aria-label={t("sample.try")} className="my-2 grid min-w-0 gap-3 rounded-xl bg-panel p-3 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
    <p>{t("sample.intro")}</p>
    {team && <p>{sampleRoles.map(r=>t(roleKeys[r])).join(" · ")}</p>}
    <div className="flex flex-wrap gap-1">{(["direct","keyword","baseline"] as const).map(k=><button type="button" className={button} key={k} aria-pressed={rule===k}
      onClick={()=>change(k)}>{t(k==="direct"?"sample.direct":k==="keyword"?"sample.keyword":"sample.baseline")}</button>)}</div>
    <ol className="divide-y divide-hairline">{leadSample(rule).map(c=><li key={c.id} className="grid gap-1 py-2">
      <p className="text-ink">{c.input}</p>
      <p>{t(labels[c.before])} → <strong>{t(labels[c.after])}</strong> · {t(c.status==="changed"?"evidence.changed":"evidence.checked")}</p>
      <p>{t(c.reason==="matched" && rule==="keyword"?"sample.whyKeyword":reasonKeys[c.reason])}
        {c.expected!==c.after && <> {t("compare.expected")} · {t(labels[c.expected])}</>}</p>
    </li>)}</ol>
    {problem && <p role="alert">{t("sample.error")}</p>}
    {view && <Install view={view} botId={botId} rule={rule} failed={()=>{setView(undefined);setProblem(true)}}/>}
    <div className="flex flex-wrap gap-1">
      {!view && <button type="button" className={button+" bg-raised text-ink"} disabled={loading} onClick={()=>void prepare()}>{t("sample.use")}</button>}
      <button type="button" className={button} onClick={()=>change("direct")}>{t("sample.reset")}</button>
      <button type="button" className={button} onClick={close}>{t("lesson.close")}</button>
    </div>
  </section>;
}
type Option={id:string;name:string};
export function Pick({label,value,options,choose}:{label:string;value:string;options:Option[];choose:(id:string)=>void}){
  return <label className="grid min-w-0 gap-1">{label}<Select value={value} onChange={event=>choose(event.target.value)} className="w-full">
    {!value && <option value="">—</option>}{options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</Select></label>;
}
function Install({view:initial,botId,rule,failed}:{view:SampleView;botId?:string;rule:SampleRule;failed:()=>void}){
  const [view,setView]=useState(initial);
  const [receipt,setReceipt]=useState<ExampleReceipt|undefined>(initial.installed);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [bot,setBot]=useState(view.bots.some(b=>b.id===botId)?botId!:view.bots[0]?.id??"");
  const [room,setRoom]=useState("");
  const [reviewer,setReviewer]=useState("");
  const [assign,setAssign]=useState<Record<SampleRole,string>>({researcher:"",qualifier:"",writer:"",reviewer:""});
  const group=view.groups?.find(g=>g.id===room);
  const options=view.bots.filter(b=>group?.botIds.includes(b.id));
  const ready=view.team?group?.reviewers.some(r=>r.id===reviewer) && sampleRoles.every(role=>options.some(b=>b.id===assign[role])):!!bot;
  const serial=useRef(0);
  useEffect(()=>()=>{serial.current++},[]);
  async function edit(){
    const token=++serial.current;
    setBusy(true);
    try{
      const fresh=await workflowPost<SampleView>("/try-example",{...info,rule});
      if(token!==serial.current) return;
      const saved=fresh.installed;
      if(!fresh.canInstall || !fresh.team || !saved?.assignments || !saved.groupId || !saved.reviewerId) return failed();
      setView(fresh);setRoom(saved.groupId);setReviewer(saved.reviewerId);setAssign(saved.assignments);setReceipt(undefined);
    }catch{if(token===serial.current)failed()}
    finally{if(token===serial.current)setBusy(false)}
  }
  async function save(){
    if(!ready||busy||!view.canInstall) return;
    const token=++serial.current;
    setBusy(true);
    const input:ExampleInstall={...info,rule,fingerprint:view.fingerprint,...(view.team?{groupId:room,reviewerId:reviewer,assignments:assign}:
      {botId:bot,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone})};
    try{
      const next=await workflowPost<ExampleReceipt>("/install-example",{input,requestId:randomUuid(),expectedRevision:1});
      if(token===serial.current) setReceipt(next);
    }catch{if(token===serial.current)failed()}
    finally{if(token===serial.current)setBusy(false)}
  }
  if(receipt) return <div role="status"><strong>{t(view.team?"sample.saved":"sample.paused")}</strong>
    {receipt.groupId && <p>{view.groups.find(g=>g.id===receipt.groupId)?.name} · {view.groups.find(g=>g.id===receipt.groupId)?.reviewers.find(r=>r.id===receipt.reviewerId)?.name}</p>}
    {receipt.assignments && <button type="button" className={button} disabled={busy} onClick={()=>void edit()}>{t("lesson.edit")}</button>}
    {receipt.assignments && sampleRoles.map(role=><p key={role}>{t(roleKeys[role])} · {view.bots.find(b=>b.id===receipt.assignments?.[role])?.name}</p>)}</div>;
  if(!view.canInstall && !view.team) return <p>{t("repeat.engine")}</p>;
  if(!view.canInstall) return <div><p>{t("sample.description")}</p><button type="button" className={button} onClick={async()=>setNotice(t(await copyText(t("sample.description"))==="copied"?"lesson.copied":"lesson.failed"))}>{t("sample.copy")}</button><p role="status">{notice}</p></div>;
  return <fieldset className="grid min-w-0 gap-2" disabled={busy}>
    <p>{t(view.team?"sample.team":"sample.personal")} {t("sample.source")}</p>
    {view.team?<><Pick label={t("sample.room")} value={room} options={view.groups} choose={id=>{setRoom(id);setReviewer("");setAssign({researcher:"",qualifier:"",writer:"",reviewer:""})}}/>
      {group && <><Pick label={t("sample.person")} value={reviewer} options={group.reviewers} choose={setReviewer}/>
        {sampleRoles.map(role=><Pick key={role} label={t(roleKeys[role])} value={assign[role]} options={options} choose={id=>setAssign({...assign,[role]:id})}/>)}</>}</>:
      <Pick label={t("sample.bot")} value={bot} options={view.bots} choose={setBot}/>}
    <button type="button" className={button+" bg-raised text-ink"} disabled={!ready || busy} onClick={()=>void save()}>{t(view.team?"sample.teamSave":"sample.personalSave")}</button>
  </fieldset>;
}
