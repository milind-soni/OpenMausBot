import {useState} from "react";
import type {AuthorityResult,SourceChange} from "../../../shared/workflows";
import {intlLocale,t} from "@/lib/i18n";

const status={resolved:"source.resolved",expired:"source.expired",missing:"source.missing",disputed:"source.disputed"} as const;
const button="min-h-10 rounded-lg px-2 text-start text-ink hover:bg-raised [overflow-wrap:anywhere]";
export function SourceChoice({data,change}:{data:AuthorityResult;change:(input:SourceChange)=>void}){
  const [id,pick]=useState<string>();
  const [limit,setLimit]=useState(false);
  const selected=data.candidates.find(c=>c.id===id);
  const base={field:data.field,version:data.version};
  const edit=data.canEdit && data.scope!=="policy";
  function resolve(scope:NonNullable<SourceChange["scope"]>){
    if(selected)change({...base,action:"resolve",scope,id:selected.id,revision:selected.revision,
      ...(limit && scope!=="once"?{expiresAt:Date.now()+30*86400000}:{})});
  }
  return <section className="grid min-w-0 gap-1 border-t border-hairline py-2" aria-label={data.field}>
    <h4 className="font-medium text-ink">{data.field} · {t(data.scope==="policy"?"source.policy":status[data.status])}</h4>
    {!!data.steps.length && <p>{data.status==="resolved"?null:t("source.hold")+" · "}{data.steps.join(", ")}</p>}
    {!!data.expiresAt && <p>{t("source.until")} · {new Date(data.expiresAt).toLocaleDateString(intlLocale())}</p>}
    {data.candidates.map(c=><div key={c.id} className="flex min-w-0 flex-wrap items-center gap-1">
      {edit?<button type="button" aria-pressed={id===c.id} className={button+" aria-pressed:bg-raised"} onClick={()=>pick(c.id)}>{c.value}</button>:<span>{c.value}</span>}
      <span>{[c.source,c.at && new Date(c.at).toLocaleDateString(intlLocale()),data.winner===c.id && t("source.active")].filter(Boolean).join(" · ")}</span>
    </div>)}
    {edit && selected && <>
      <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={limit} onChange={e=>setLimit(e.target.checked)}/>{t("source.review")}</label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={button} onClick={()=>resolve("once")}>{t("source.once")}</button>
        <button type="button" className={button} onClick={()=>resolve("job")}>{t("source.job")}</button>
        {data.canDepartment && selected.department && <button type="button" className={button} onClick={()=>resolve("department")}>{t("source.department")}</button>}
      </div>
    </>}
    {data.flagged?<p>{t("source.flagged")}</p>:data.canFlag && <button type="button" className={button} onClick={()=>change({...base,action:"flag"})}>{t("source.flag")}</button>}
    {data.canUndo && <button type="button" className={button} onClick={()=>change({...base,action:"clear"})}>{t("source.undo")}</button>}
  </section>;
}
