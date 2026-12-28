import { randomUuid } from "@/lib/random-uuid";
import { RuleComparison } from "./RuleComparison";
import { useEffect, useRef, useState } from "react";
import type { LessonInput, LessonView, RuleVersion, RuleDraft, WorkflowOrigin, WorkflowView } from "../../../shared/workflows";
import { t } from "@/lib/i18n";
import { copyText } from "@/lib/copy-text";
import { openWorkflow, workflowPost } from "@/lib/workflows";

type Props = {origin:WorkflowOrigin;feedback?:string;answer?:string;onClose?:()=>void};
const option="rounded-lg px-3 py-2 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
const field="mt-1 block w-full rounded-lg border border-hairline bg-inset px-3 py-2 text-[14px] text-ink";
const fields=["when","doThis","except","reason"] as const;
export function TeachResult(props:Props) {
  if (props.origin.kind==="work") return <WorkTeaching {...props}/>;
  return <Editor {...props}/>;
}
function WorkTeaching(props:Props) {
  const [job,setJob]=useState<WorkflowView>();
  const [open,setOpen]=useState(false);
  const generation=useRef(0);
  const origin=props.origin;
  const key=JSON.stringify(origin);
  useEffect(()=>{

    const refresh=()=>{
      const id=++generation.current;
      void openWorkflow(JSON.parse(key)).then(value=>{if(generation.current===id)setJob(value)},()=>{if(generation.current===id)setJob(undefined)});
    };
    refresh();
    window.addEventListener("focus",refresh);
    window.addEventListener("online",refresh);
    return ()=>{++generation.current;window.removeEventListener("focus",refresh);window.removeEventListener("online",refresh)};
  },[key]);
  if (!job?.teaching || (job.teaching==="history" && !job.lessons?.length)) return null;
  if (!open) return <button type="button" className={option} onClick={()=>setOpen(true)}>
    {t(job.teaching==="suggest"?"lesson.suggest":job.teaching==="history"?"lesson.earlier":"lesson.future")}
  </button>;
  const changed=(saved:LessonView)=>{
    if (!saved.id) return;
    ++generation.current;
    setJob(current=>{
      if (!current || current.id!==job.id) return current;
      const other=current.lessons?.filter(item=>item.id!==saved.id)??[];
      return {...current,lessons:saved.status==="discarded"?other:[saved,...other]};
    });
  };
  return <Editor key={job.id+job.teaching} {...props} initial={job} changed={changed} adopted={rule=>setJob({...job,revision:rule.revision,rule})} onClose={()=>setOpen(false)} onLost={()=>setJob(undefined)}/>;
}
function Editor({origin,feedback,answer,onClose,initial,onLost,changed,adopted}:Props & {adopted?:(rule:RuleVersion)=>void;changed?:(saved:LessonView)=>void;initial?:WorkflowView;onLost?:()=>void}) {
  const work=origin.kind==="work";
  const historyOnly=initial?.teaching==="history";
  const [view,setView]=useState<WorkflowView|undefined>(initial);
  const earlier=(initial??view)?.lessons;
  const [draft,setDraft]=useState<RuleDraft>({when:t("lesson.defaultWhen"),doThis:feedback??"",reason:feedback?t("lesson.defaultReason"):""});
  const [history,setHistory]=useState(historyOnly);
  const [lesson,setLesson]=useState<LessonView>();
  const [replacement,setReplacement]=useState<string>();
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false);
  const request=useRef<{key:string;id:string}|undefined>(undefined);
  const locked=useRef(false);
  const close=()=>{setHistory(false);setLesson(undefined);setView(undefined);setNotice("");onClose?.()};
  async function submit(mode:"preview"|"save"|"discard") {
    setHistory(false);
    if (locked.current) return;
    locked.current=true;
    setBusy(true);
    setNotice("");
    try {
      const bound=view??await openWorkflow(origin);
      setView(bound);
      const input:LessonInput|{lessonId:string}=mode==="discard"?{lessonId:lesson!.id!}:{
        draft,mode,...(mode==="save"?{previewToken:lesson?.previewToken}:{}),...(origin.kind==="work"?{deliveryAt:origin.deliveryAt,shared:mode==="save"}:{}),
      };
      const key=JSON.stringify(input);
      if(request.current?.key!==key) request.current={key,id:randomUuid()};
      const saved=await workflowPost<LessonView>("/"+bound.id+"/"+(mode==="discard"?"discard-lesson":"lessons"),{
        expectedRevision:bound.revision,requestId:request.current.id,input,
      });
      request.current=undefined;
      changed?.(saved);
      setDraft(saved.draft);
      setLesson(saved);
      if (saved.status==="discarded") setView(undefined);
    } catch (error) {
      const status=(error as {status?:number}).status;
      if(status===403 || status===404){onLost?.();close();return}
      if(status===409) {setView(undefined);setLesson(undefined);request.current=undefined}
      setNotice(t(work?"lesson.returned":status===409?"lesson.stale":"lesson.failed"));
    } finally {locked.current=false;setBusy(false)}
  }

  return <section className="my-2 min-w-0 space-y-2 rounded-xl border border-hairline p-3 text-[13px] text-ink-secondary"
    aria-label={t("lesson.teach")} onKeyDown={e=>{if(e.key==="Escape" && !e.nativeEvent.isComposing){e.stopPropagation();close()}}}>
    <div className="flex items-center justify-between gap-2">
      <strong className="font-medium text-ink">{t(work?"lesson.future":"lesson.teach")}</strong>
      <button type="button" className={option} onClick={close}>{t("lesson.close")}</button>
    </div>
    {replacement!==undefined ? <>
      <label>{t("lesson.replacement")}<textarea className={field} dir="auto" rows={5} value={replacement} onChange={e=>setReplacement(e.target.value)} /></label>
      <button type="button" className={option} disabled={!replacement.trim()} onClick={async()=>setNotice(t(await copyText(replacement)==="copied"?"lesson.copied":"lesson.failed"))}>{t("lesson.copy")}</button>
    </> : lesson?.status==="discarded" ? <p>{t("lesson.discarded")}</p> : <>
      <p>{t(work?"lesson.room":"lesson.private")}</p>
      {!lesson ? <fieldset disabled={busy} className="min-w-0 space-y-2">
        {!historyOnly && <button type="button" className={option} onClick={async()=>{
          if(initial){setHistory(true);return}
          setBusy(true);
          try {
            setView(await openWorkflow(origin));
            setHistory(true);
          } catch {setNotice(t("lesson.failed"))}
          finally {setBusy(false)}
        }}>{t("lesson.earlier")}</button>}
        {history && <div>{earlier?.length ? earlier.map(saved=><button key={saved.id} type="button" className={option}
          onClick={()=>{setLesson(saved);setDraft(saved.draft);setHistory(false)}}>{saved.draft.doThis}</button>) : t("lesson.none")}</div>}
        {!historyOnly && <>
        {fields.map(key=><label className="block" key={key}>{t(`lesson.${key}`)}
          <textarea rows={key==="doThis"?2:1} dir="auto" className={field} maxLength={2000} value={draft[key]??""}
            onChange={event=>setDraft({...draft,[key]:event.target.value})}/>
        </label>)}
        <button type="button" className={option} disabled={!draft.when.trim()||!draft.reason.trim()||!draft.doThis.trim()} onClick={()=>void submit("preview")}>{t("lesson.preview")}</button>
        {answer && <button type="button" className={option} onClick={()=>setReplacement(answer)}>{t("lesson.once")}</button>}
        </>}
      </fieldset> : <>
        {lesson.destination && <p>{lesson.destination}</p>}
        {lesson.warnings.includes("redacted") && <p>{t("lesson.redacted")}</p>}
        <dl className="space-y-1">{fields.map(key=>lesson.draft[key] && <div key={key}>
          <dt>{t(`lesson.${key}`)}</dt><dd dir="auto" className="whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{lesson.draft[key]}</dd>
        </div>)}</dl>
        {lesson.status==="preview" ? <>
          <button type="button" className={option} disabled={busy} onClick={()=>setLesson(undefined)}>{t("lesson.edit")}</button>
          <button type="button" className={option} disabled={busy} onClick={()=>void submit("save")}>{t(work&&!lesson.canApply?"lesson.suggest":"lesson.save")}</button>
        </> : <>
          <p>{t(lesson.status==="suggested"?"lesson.suggested":"lesson.saved")}</p>
          {lesson.canApply && !historyOnly && lesson.id && view?.rule?.activeLessonId!==lesson.id &&
            <button className={option} type="button" onClick={()=>{setLesson(undefined);setView(undefined);setNotice("")}}>{t("lesson.edit")}</button>}
          {lesson.canApply && lesson.id && view && (!historyOnly || view.rule?.activeLessonId===lesson.id) && <RuleComparison key={lesson.id} job={view} lessonId={lesson.id}
            onLost={()=>{onLost?.();close()}} onRule={rule=>{adopted?.(rule);setView({...view,revision:rule.revision,rule})}} />}
          {lesson.id && view?.rule?.activeLessonId!==lesson.id && <button type="button" className={option} disabled={busy} onClick={()=>void submit("discard")}>{t("lesson.discard")}</button>}
        </>}
      </>}
    </>}
    <p role="status">{busy?t("workflow.saving"):notice}</p>
  </section>;
}
