import { randomUuid } from "@/lib/random-uuid";
import {useStoreDispatch} from "@/state/store-select";
import {useEffect,useRef,useState} from "react";
import {copyPurposes,copyParts,sampleRoles,type CopyCheck,type CopyPart,type CopyPurpose,type ExampleTeam,type PortableDraft} from "../../../shared/workflows";
import {copyText} from "@/lib/copy-text";
import {t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";
import {Pick,roleKeys} from "./ExampleRun";

type Props={routineId?:string;routines?:{id:string;name:string}[]};
const button="min-h-10 rounded-lg px-2 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
const empty={researcher:"",qualifier:"",writer:"",reviewer:""};
export function WorkflowCopy(props:Props){
  const [open,setOpen]=useState(false);
  const label=t(props.routineId||props.routines?"portable.open":"portable.import");
  if(props.routines && !props.routines.length)return null;
  if(!open)return <button type="button" className={button} onClick={()=>setOpen(true)}>{label}</button>;
  return <section className="grid min-w-0 gap-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">
    <div className="flex items-center justify-between"><strong>{label}</strong>
      <button type="button" className={button} onClick={()=>setOpen(false)}>{t("lesson.close")}</button></div>
    <Panel key={props.routineId??"select"} {...props}/>
  </section>;
}
function Panel({routineId,routines}:Props){
  const source=!!(routineId||routines);
  const [job,select]=useState(routineId??"");
  const [purpose,choose]=useState<CopyPurpose>("summary");
  const [selected,pick]=useState<CopyPart[]>(["examples","criteria"]);
  const [packet,paste]=useState("");
  const [view,show]=useState<PortableDraft>();
  const [checked,check]=useState(false);
  const [tested,record]=useState<CopyCheck>();
  const [room,setRoom]=useState(""),[person,setPerson]=useState("");
  const [assignments,assign]=useState(empty);
  const [notice,say]=useState("");
  const [busy,setBusy]=useState(false);
  const seq=useRef(0);
  const group=view?.groups.find(g=>g.id===room);
  const bots=view?.bots.filter(b=>group?.botIds.includes(b.id))??[];
  const ready=view?.audiences?.[room] && group?.reviewers.some(r=>r.id===person) && sampleRoles.every(role=>bots.some(b=>b.id===assignments[role]));
  function clearMapping(id=""){record(undefined);setRoom(id);setPerson("");assign(empty)}
  function clear(){
    seq.current++;setBusy(false);check(false);show(undefined);say("");clearMapping();
  }
  useEffect(()=>{
    const stop=listenLiveFrames({onMissedFrames:clear,onFrame:e=>{if(["team.people","group","group.deleted","bot.deleted","hello"].includes(e.kind))clear()}});
    return ()=>{seq.current++;stop()};
  },[]);
  async function send(save=false){
    if(busy || (save && (!ready||!view?.canInstall)))return;
    const token=++seq.current;
    setBusy(true);say("");
    try{
      if(save && view){
        const target:ExampleTeam={groupId:room,reviewerId:person,assignments};
        const receipt=await workflowPost<PortableDraft["installed"]>("/import-copy",{expectedRevision:1,requestId:randomUuid(),input:{...target,audience:view.audiences[room],packet:view.packet,digest:view.digest}});
        if(!receipt?.paused || receipt.groupId!==room)throw Error();
        if(token===seq.current)show({...view,installs:[...(view.installs??[]),receipt]});
      }else{
        const next=await workflowPost<PortableDraft>("/prepare-copy",source?{routineId:job,purpose,selected}:{packet:packet.trim()});
        if(token!==seq.current)return;
        if(next.version!==1 || !next.packet || !next.digest)throw Error();
        clearMapping();check(false);show(next);
      }
    }catch{if(token===seq.current){clear();say(t("portable.failed"))}}
    finally{if(token===seq.current)setBusy(false)}
  }
  const receipt=view?.installs?.find(item=>item.groupId===room);
  async function test(){
    if(!view || !receipt || busy)return;
    const token=++seq.current;
    setBusy(true);say("");
    try{
      const answer=await workflowPost<CopyCheck>("/test-copy",{packet:view.packet,id:receipt.id});
      if(token===seq.current)record(answer);
    }catch{if(token===seq.current){clear();say(t("portable.failed"))}}
    finally{if(token===seq.current)setBusy(false)}
  }
  const audience=view?.groups.find(g=>g.id===(receipt?.groupId??room));
  return <>
    <fieldset className="grid min-w-0 gap-2" disabled={busy}>
      {source?<><p>{t("portable.help")}</p>
        {routines && <Pick label={t("portable.pick")} value={job} options={routines} choose={id=>{clear();select(id)}}/>}
        <Pick label={t("portable.purpose")} value={purpose} options={copyPurposes.map(id=>({id,name:t(`portable.${id}`)}))}
          choose={id=>{clear();choose(id as CopyPurpose)}}/>
        {copyParts.map(key=><label key={key} className="flex min-h-9 items-center gap-2">
          <input type="checkbox" checked={selected.includes(key)} onChange={e=>{clear();pick(e.target.checked?[...selected,key]:selected.filter(part=>part!==key))}}/>{t(`portable.${key}`)}</label>)}
      </>:<textarea dir="ltr" className="min-h-24 w-full rounded-lg border border-hairline bg-inset p-2" aria-label={t("portable.paste")} placeholder={t("portable.paste")} value={packet} maxLength={32768} onChange={e=>{clear();paste(e.target.value)}}/>}
      {!view && <button type="button" className={button} disabled={source?!job:!packet.trim()} onClick={()=>void send()}>{t("portable.preview")}</button>}
    </fieldset>
    {view && <>
      <p className="whitespace-pre-wrap text-ink">{view.instructions}</p>
      {view.schedule && <p>{t("portable.schedule")} · {view.schedule}</p>}
      {view.criteria.map(line=><p key={line}>{line}</p>)}
      {!!view.examples.length && <><button type="button" className={button} onClick={()=>check(true)}>{t(checked?"portable.checked":"portable.test")}</button>
        {view.examples.map(line=><p key={line}>{checked?line:line.split(" → ")[0]}</p>)}</>}
      <p>{t("portable.omitted")} · {view.omitted.join(", ")}</p>
      {source && <><p>{t("portable.transfer")}</p><button type="button" className={button} onClick={async()=>say(t(await copyText(view.packet)==="copied"?"lesson.copied":"lesson.failed"))}>{t("portable.copy")}</button></>}
      {view.canInstall && <fieldset disabled={busy} className="grid min-w-0 gap-2">
        <Pick label={t("sample.room")} value={room} options={view.groups} choose={clearMapping}/>
        {group && <p>{t("portable.readers")} · {view.readers[room]?.join(", ")}</p>}
      </fieldset>}
      {receipt?<div role="status"><strong>{t("portable.saved")}</strong><p>{audience?.name} · {audience?.reviewers.find(r=>r.id===receipt.reviewerId)?.name}</p>
        {sampleRoles.map(role=><p key={role}>{t(roleKeys[role])} · {view.bots.find(b=>b.id===receipt.assignments?.[role])?.name}</p>)}
        {view.examples.length?<button type="button" className={button} disabled={busy} onClick={()=>void test()}>{t("portable.testSaved")}</button>:<p>{t("portable.testNeeded")}</p>}
        {tested && <><p>{t(tested.passed?"portable.pass":"portable.checkFailed")}</p>
          <p>{t("portable.checkSummary",{steps:tested.steps,count:tested.cases})}</p>
          {tested.outputs.map((line,i)=><p key={view.examples[i]??line}>{view.examples[i]?.split(" → ")[0]} → {line}</p>)}
          <p>{tested.missing.join(", ")}</p></>}
        <Connections/>
      </div>:
        view.canInstall?<fieldset className="grid min-w-0 gap-2" disabled={busy}>

          {group && <><Pick label={t("sample.person")} value={person} options={group.reviewers} choose={setPerson}/>
            {sampleRoles.map(role=><Pick key={role} label={t(roleKeys[role])} value={assignments[role]} options={bots} choose={id=>assign({...assignments,[role]:id})}/>)}
</>}
          <button type="button" className={button+" bg-raised"} disabled={!ready} onClick={()=>void send(true)}>{t("portable.save")}</button>
        </fieldset>:!source && <p>{t("portable.missing")}</p>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </>;
}

function Connections(){
  const dispatch=useStoreDispatch();
  return <button type="button" className={button} onClick={()=>dispatch({type:"toggleAppSettings",open:true,section:"connections"})}>{t("portable.accounts")}</button>;
}
