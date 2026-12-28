import { randomUuid } from "@/lib/random-uuid";
import { Select } from "../Select";
import { useRef, useState } from "react";
import { workflowReviewCases, type CaseLabel, type Comparison, type ReviewCase, type RuleVersion, type WorkflowView } from "../../../shared/workflows";
import { t, intlLocale } from "@/lib/i18n";
import { workflowPost } from "@/lib/workflows";

type Props={job:WorkflowView;lessonId:string;onLost?:()=>void;onRule:(rule:RuleVersion)=>void};
const option="min-h-10 rounded-lg px-3 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
const labels=["keep","downrank","ask","exclude"] as const;
const label=(choice:CaseLabel|null)=>choice?t(`compare.${choice}`):"—";
export function RuleComparison({job,lessonId,onRule,onLost}:Props) {
  const [show,setShow]=useState(false);
  const [cases,setCases]=useState<readonly ReviewCase[]>(workflowReviewCases);
  const [trial,setTrial]=useState<Comparison>();
  const [version,setVersion]=useState(job.rule);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [lost,setLost]=useState(false);
  const sending=useRef(false);
  const request=useRef<{key:string;id:string}|undefined>(undefined);
  const active=version?.activeLessonId===lessonId;
  const shared=job.origin.kind==="work";
  const revise=(next:readonly ReviewCase[])=>{setCases(next);setTrial(undefined);setError("")};
  async function send(action:"compare"|"apply-lesson"|"undo-lesson") {
    if(sending.current) return;
    sending.current=true;
    setBusy(true);
    setError("");
    const revision=version?.revision??job.revision;
    const input={lessonId,...(action==="compare"?{cases}:action==="apply-lesson"?{comparisonId:trial?.id}:{})};
    const key=JSON.stringify([action,revision,input]);
    if(request.current?.key!==key)request.current={key,id:randomUuid()};
    try {
      const body={expectedRevision:revision,requestId:request.current.id,input};
      const path="/"+job.id+"/"+action;
      if(action==="compare") {
        setTrial(undefined);
        setTrial(await workflowPost<Comparison>(path,body,75000));
      } else {
        const rule=await workflowPost<RuleVersion>(path,body);
        setVersion(rule);
        onRule(rule);
        setTrial(undefined);
        setShow(false);
      }
      request.current=undefined;
    } catch (e) {
      const status=(e as {status?:number}).status;
      if(status===403||status===404) { setLost(true); onLost?.(); }
      if(status===409){request.current=undefined;setTrial(undefined)}
      setError(t(status===409?"compare.stale":"compare.error"));
    } finally {sending.current=false;setBusy(false)}
  }
  if(lost) return null;
  return <div className="my-2 min-w-0 space-y-2">
    {active ? <>
      <p>{t("compare.active",{revision:version!.revision})}</p>
      <button className={option} type="button" disabled={busy} onClick={()=>void send("undo-lesson")}>{t("compare.undo")}</button>
    </> : !show ? <button className={option} type="button" onClick={()=>setShow(true)}>{t("compare.try")}</button> :
      <fieldset className="min-w-0 space-y-2" disabled={busy}>
        <p>{t(shared?"compare.shared":"compare.private")}</p>
        {cases.map((row,index)=>{
          const result=trial?.results.find(value=>value.id===row.id);
          const update=(patch:Partial<ReviewCase>)=>revise(cases.map(c=>c.id===row.id?{...c,...patch}:c));
          return <div key={row.id} className="space-y-1 border-t border-hairline py-2">
            {shared?<p className="text-ink">{row.input}</p>:<>
              <textarea rows={2} className="w-full rounded-lg bg-inset p-2 text-ink" maxLength={1000} value={row.input}
                aria-label={t("compare.example",{number:index+1})} onChange={e=>update({input:e.target.value})} />
              <Select aria-label={t("compare.expected")} className="max-w-full" value={row.expected??""}
                onChange={e=>update({expected:(e.target.value||undefined) as CaseLabel|undefined})}>
                <option value="">{t("compare.unlabelled")}</option>
                {labels.map(choice=><option key={choice} value={choice}>{label(choice)}</option>)}
              </Select>
              {cases.length>1 && <button type="button" className={option} onClick={()=>revise(cases.filter(c=>c!==row))}>{t("compare.remove")}</button>}
            </>}
            {result && <div className="flex flex-wrap gap-x-3">
              <span>{t("compare.before")} {label(result.before)}</span>
              <span>{t("compare.after")} {label(result.after)}</span>
              <strong className={result.status==="regressed"?"text-danger":"text-ink"}>{t(`compare.${result.status}`)}</strong>
            </div>}
          </div>;
        })}
        {!shared && cases.length<20 && <button type="button" className={option} onClick={()=>revise([...cases,{id:randomUuid(),input:""}])}>{t("compare.add")}</button>}
        <button type="button" className={option} disabled={cases.some(c=>!c.input.trim())} onClick={()=>void send("compare")}>{t("compare.run")}</button>
        {trial && <>
          {!trial.complete && <p>{t("compare.incomplete")}</p>}
          <p className="break-words">{trial.model}{trial.costUsd!=null && " · "+trial.costUsd.toLocaleString(intlLocale(),{style:"currency",currency:"USD",maximumFractionDigits:5})}</p>
          {trial.complete && trial.canApply && <button type="button" className={option} onClick={()=>void send("apply-lesson")}>{t("compare.use")}</button>}
        </>}
      </fieldset>}
    <p role="status">{busy?t("workflow.saving"):error}</p>
  </div>;
}
