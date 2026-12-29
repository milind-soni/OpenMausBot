import { randomUuid } from "@/lib/random-uuid";
import { useEffect, useRef, useState } from "react";
import type { SetupAction, SetupDraft, SetupInput, SetupMutation, WorkflowOrigin, WorkflowView } from "../../../shared/workflows";
import { intlLocale, t } from "@/lib/i18n";
import { openWorkflow, workflowPost } from "@/lib/workflows";

type Props={origin:WorkflowOrigin;onClose?:()=>void};
const button="min-h-10 rounded-lg px-3 py-2 text-[13px] font-medium hover:bg-raised disabled:opacity-60";
const field="mt-1 block w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-[14px] text-ink";
export function RepeatSummary(props:Props){
  return <Setup {...props} key={JSON.stringify(props.origin)}/>;
}
function Setup({origin,onClose}:Props){
  const [open,setOpen]=useState(!!onClose);
  const [job,setJob]=useState<WorkflowView>();
  const [draft,setDraft]=useState<SetupDraft>();
  const [editing,setEditing]=useState(true);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const serial=useRef(0);
  const [initial]=useState(!!onClose);
  const [source]=useState(origin);
  useEffect(()=>{
    if(initial) void send("draft-setup",true);
    return ()=>{serial.current++};
    // Reopening or changing the selected delivery remounts this editor.
  },[initial,source]);
  async function send(action:SetupAction,load=false){
    if(busy) return;
    const seq=++serial.current;
    setOpen(true);setBusy(true);setNote("");
    try{
      const bound=load?await openWorkflow(source):job;
      if(seq!==serial.current) return;
      if(!bound?.canRepeat) throw Error();
      const input:SetupMutation={...(!load && draft?{version:draft.version,draft:draft.input}:{}),
        ...(source.kind==="work"?{deliveryAt:source.deliveryAt}:{})};
      const result=await workflowPost<SetupDraft>("/"+bound.id+"/"+action,{input,requestId:randomUuid(),expectedRevision:bound.revision});
      if(seq!==serial.current) return;
      setJob(bound);
      setDraft({...result,input:{...result.input,timeZone:result.input.timeZone||Intl.DateTimeFormat().resolvedOptions().timeZone}});
      setEditing(result.status==="draft" || result.missing.some(code=>!["engine","room","connection"].includes(code)));
      if(!load && action==="draft-setup") setNote(t("repeat.saved"));
      else if(result.missing.includes("room")) setNote(t("repeat.room"));
      else if(result.missing.includes("engine")) setNote(t("repeat.engine"));
      else if(!load && result.missing.length) setNote(t(result.missing.includes("connection")?"repeat.connection":"repeat.missing"));
    }catch{
      if(seq===serial.current){setDraft(undefined);setJob(undefined);setNote(t("repeat.error"))}
    }finally{if(seq===serial.current) setBusy(false)}
  }
  if(!open) return <button type="button" className={button} onClick={()=>void send("draft-setup",true)}>{t("repeat.open")}</button>;
  const value=draft?.input;
  const patch=(next:Partial<SetupInput>)=>{
    if(!draft) return;
    const input={...draft.input,...next};
    if(!("reuseRoutineId" in next)) delete input.reuseRoutineId;
    setDraft({...draft,input});setNote("");
  };
  const active=draft?.status==="active";
  const paused=draft?.matches.some(m=>m.exact && m.paused && (!value?.reuseRoutineId || m.routineId===value.reuseRoutineId));
  return <section className="grid min-w-0 gap-2 rounded-xl bg-panel p-3 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-label={t("repeat.open")} aria-busy={busy}>
    <strong className="font-medium text-ink">{t("repeat.open")}{draft?" · "+draft.botName:""}</strong>
    {draft && value && (active?<p>{t(draft.paused?"repeat.linkedPaused":value.reuseRoutineId?"repeat.reused":"repeat.ready")}</p>:<>
      {editing?<fieldset disabled={busy} className="grid min-w-0 gap-3">
        {(["purpose","example","boundaries"] as const).map(k=><label key={k}>{t(k==="purpose"?"repeat.purpose":k==="example"?"repeat.example":"repeat.boundaries")}
          <textarea className={field} rows={2} maxLength={2000} value={value[k]} onChange={e=>patch({[k]:e.target.value})}/></label>)}
        <div>{t("repeat.schedule")}</div>
        <div className="flex flex-wrap gap-1">{[1,2,3,4,5,6,0].map(day=>{
          const chosen=value.weekdays.includes(day);
          return <button type="button" key={day} className={button+" aria-pressed:bg-raised aria-pressed:text-ink"} aria-pressed={chosen}
            onClick={()=>patch({weekdays:chosen?value.weekdays.filter(d=>d!==day):[...value.weekdays,day]})}>
            {new Date(2024,0,7+day).toLocaleDateString(intlLocale(),{weekday:"short"})}</button>;
        })}</div>
        <div className="grid grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)] gap-2">
          <label>{t("repeat.time")}<input type="time" className={field} value={value.time} onChange={e=>patch({time:e.target.value})}/></label>
          <label>{t("repeat.zone")}<input className={field} value={value.timeZone} onChange={e=>patch({timeZone:e.target.value})}/></label>
        </div>
      </fieldset>:<>
        <p className="text-ink">{value.purpose}</p>
        <p>{value.boundaries}</p>
        {draft.sample && <p className="max-h-48 overflow-auto whitespace-pre-wrap">{draft.sample}</p>}
        <p>{t("repeat.none")}</p>
        <dl>{[
          [t("repeat.destination"),draft.destination],[t("repeat.source"),draft.sources==="existing"?t("repeat.existing"):draft.sources],
          [t("repeat.owner"),draft.owner==="you"?t("repeat.you"):draft.owner],[t("repeat.reviewer"),draft.reviewer==="you"?t("repeat.you"):draft.reviewer],
          [t("repeat.feedback"),t(draft.feedback==="work"?"repeat.work":"repeat.chat")],
          [t("repeat.success"),draft.success==="example"?t("repeat.quality"):draft.success],[t("repeat.budget"),draft.budget==="existing"?t("repeat.limit"):draft.budget]
        ].map(([label,text])=><div key={label} className="flex flex-wrap justify-between gap-x-2"><dt>{label}</dt><dd className="text-ink">{text}</dd></div>)}</dl>
        <p>{value.weekdays.map(day=>new Date(2024,0,7+day).toLocaleDateString(intlLocale(),{weekday:"short"})).join(", ")} · {value.time} · {value.timeZone}</p>
        {!paused && !draft.missing.length && draft.nextRunAt && <p>{t("repeat.next",{when:new Date(draft.nextRunAt).toLocaleString(intlLocale(),{timeZone:value.timeZone})})}</p>}
        {draft.matches.length>0 && <div><p>{t("repeat.similar")}</p>{draft.matches.map(m=><div key={m.routineId}>{m.name}{m.paused?" · "+t("repeat.paused"):""}
          {m.exact && <button type="button" className={button} disabled={busy} aria-pressed={value.reuseRoutineId===m.routineId} onClick={()=>patch({reuseRoutineId:m.routineId})}>{value.reuseRoutineId===m.routineId?"✓ ":""}{t("repeat.choose")}</button>}</div>)}
</div>}
      </>}
    </>)}
    <p role="status">{busy?"…":note}</p>
    <div className="flex flex-wrap gap-1">
      {draft && !active && (editing?<><button type="button" className={button} disabled={busy} onClick={()=>void send("draft-setup")}>{t("lesson.save")}</button>
        <button type="button" className={button} disabled={busy} onClick={()=>void send("try-setup")}>{t("repeat.preview")}</button></>:<>
        <button type="button" className={button} disabled={busy} onClick={()=>setEditing(true)}>{t("lesson.edit")}</button>
        {(!!draft.nextRunAt || !!draft.input.reuseRoutineId) && (!draft.matches.some(m=>m.exact) || !!draft.input.reuseRoutineId) && !draft.missing.length && <button type="button" disabled={busy} className={button+" bg-raised text-ink"} onClick={()=>void send("activate")}>{t(draft.input.reuseRoutineId?"repeat.reuse":"repeat.start")}</button>}</>)}
      <button type="button" className={button} onClick={()=>{serial.current++;setOpen(false);setBusy(false);setJob(undefined);setDraft(undefined);onClose?.()}}>{t("lesson.close")}</button>
    </div>
  </section>;
}
