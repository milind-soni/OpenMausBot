import { randomUuid } from "@/lib/random-uuid";
import {useEffect,useRef,useState} from "react";
import {campaignHeaders,campaignFields,reviewBrief,type CampaignAction,type CampaignReport,type CampaignRequest,type CampaignTarget} from "../../../shared/workflows";
import {intlLocale,t} from "@/lib/i18n";
import {listenLiveFrames} from "@/lib/live-events";
import {workflowPost} from "@/lib/workflows";
import {openInboxWork} from "@/state/inbox";

const button="min-h-10 rounded-lg px-2 text-start text-[13px] font-medium text-ink hover:bg-raised disabled:opacity-50";
const input="block min-h-10 min-w-0 w-full rounded-lg border border-hairline bg-app p-2 text-ink";
type Props={target:CampaignTarget;members?:string[]};
function Report({report:r}:{report:CampaignReport}){
  const amount=(value:number,currency:string)=>currency+" "+value.toLocaleString(intlLocale(),{maximumFractionDigits:4});
  if(!r.rows.length && !r.warnings.length)return <p>{t("cohort.empty")}</p>;
  const max=Math.max(1,...r.rows.map(row=>row.spend));
  const singleCurrency=r.rows.every(item=>item.currency===r.rows[0]?.currency);
  return <div className="grid min-w-0 gap-1 tabular-nums">
    <strong className="text-ink">{t("cohort.results")}</strong>
    {r.asOf && <p>{t("cohort.recency",{date:r.asOf})}</p>}
    {r.coverage!==null && <p>{t("cohort.coverage",{percent:Math.round(1000*r.coverage)/10})}</p>}
    <p>{t("cohort.missing",{unmatched:r.unmatched,multi:r.multiTouch,immature:r.immature})}</p>
    {r.warnings.map(w=><p key={w} className="font-medium text-ink">{w}</p>)}
    {r.rows.map(row=><article className="min-w-0 border-t border-hairline py-2" key={JSON.stringify([row.campaign,row.creative,row.currency])}>
      <strong className="text-ink">{row.campaign} · {row.creative}</strong>
      <p>{t("cohort.total",{amount:amount(row.spend,row.currency)})}</p>
      {singleCurrency && <div className="my-1 h-1 rounded-full bg-raised" aria-hidden="true"><div className="h-full rounded-full bg-accent" style={{width:(row.spend/max*100)+"%"}}/></div>}
      <p>{t("cohort.counts",{signups:row.signups,activated:row.activated,retained:row.retained})}</p>
      <p>{row.cac===null?t("cohort.na"):t("cohort.cac",{amount:amount(row.cac,row.currency)})}</p>
      <p className="font-medium text-ink">{row.recommendation}</p>
    </article>)}
  </div>;
}
export function CampaignReview(props:Props){
  return <Panel key={JSON.stringify(props)} {...props}/>;
}
function Panel({target,members}:Props){
  const [report,set]=useState<CampaignReport>();
  const [draft,edit]=useState(()=>campaignFields());
  const [busy,lock]=useState(false),[notice,say]=useState(""),[hidden,hide]=useState(false);
  const epoch=useRef(0);
  const room="groupId" in target;
  function clear(){
    epoch.current++;set(undefined);edit(campaignFields());lock(false);say("");
  }
  useEffect(()=>{
    const stop=listenLiveFrames({onMissedFrames:clear,onFrame:e=>{if(e.kind==="hello" || e.kind==="team.people")clear();
      if(e.kind==="bot.deleted" && ("botId" in target?target.botId===e.botId:members?.includes(e.botId)))clear();
      if(!("groupId" in target))return;
      if(e.kind==="group.deleted" && e.groupId===target.groupId)clear();
      if(e.kind==="group" && e.group.id===target.groupId){
        const g=e.group;
        const visible=g.threadId===target.threadId || g.tasks?.some(task=>task.threadId===target.threadId);
        if(!visible || !members || members.length!==g.memberIds.length || members.some(id=>!g.memberIds.includes(id)))clear();
      }}});
    return ()=>{epoch.current++;stop()};
  },[]);
  async function send(action:CampaignAction,fields:Omit<CampaignRequest,"target">={}){
    if(busy)return;
    const token=++epoch.current;
    lock(true);say("");
    try{
      const next=await workflowPost<CampaignReport>("/"+action,report?
        {target,requestId:randomUuid(),fingerprint:report.fingerprint,...fields}:{target});
      if(token!==epoch.current)return;
      set(next);
      edit(old=>action==="import-cohort"?{...old,spendCsv:"",outcomesCsv:""}:({...campaignFields(next),...(action==="propose-experiment"?{spendCsv:old.spendCsv,outcomesCsv:old.outcomesCsv,asOf:old.asOf}:{})}));
      if(report)say(t("cohort.saved"));
    }catch(e){
      if(token!==epoch.current)return;
      const status=(e as {status?:number}).status;
      if(status===422 || status===413){
        const details=(e as {body?:{error?:unknown}}).body?.error;
        say(status===422 && typeof details==="string"?details:t("cohort.invalid"));return;
      }
      clear();
      if(!report && status===404)hide(true);
      else say(t("cohort.block"));
    }finally{if(token===epoch.current)lock(false)}
  }
  if(hidden)return null;
  const shortlistChanged=report?.concepts.some(c=>(c.creative??"")!==(draft.creatives[c.id]??"").trim());
  const assignments=Object.entries(draft.creatives).map(([id,c])=>({id,creative:c.trim()})).filter(v=>v.creative);
  function field(key:"problem"|"outcome"|"currency"|"budget"|"asOf",label:string,maxLength=500){
    return <label className="block min-w-0">{label}<input className={input} aria-label={label} maxLength={maxLength} value={draft[key]}
      onChange={e=>edit({...draft,[key]:e.target.value})}/></label>;
  }
  const {problem,outcome,budget,currency,spendCsv,outcomesCsv,asOf}=draft;
  const ready=problem.trim()&&outcome.trim()&&Number(budget)>0&&Number(budget)<=1e9&&/^[a-z]{3}$/i.test(currency);
  return <section className="max-h-[55dvh] min-w-0 shrink-0 overflow-y-auto px-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    {notice && <p role="status">{notice}</p>}
    {!report?<button type="button" className={button} disabled={busy} onClick={()=>void send("compare-campaigns")}>{t("cohort.open")}</button>:
      <fieldset className="grid min-w-0 gap-2 py-2" disabled={busy}>
        <div className="flex items-center justify-between gap-2"><strong className="text-ink">{t("cohort.open")}</strong>
          <button type="button" className={button} onClick={clear}>{t("lesson.close")}</button></div>
        <p>{t(room?"cohort.shared":"cohort.private")}</p><p>{t("cohort.scope")}</p>
        <Report report={report}/>
        <strong className="mt-1 text-ink">{t("cohort.draftTitle")}</strong>
        {report.canEdit?<details open={!report.concepts.length}><summary className="cursor-pointer py-2">{t(report.concepts.length?"cohort.replace":"cohort.problem")}</summary>
          {field("problem",t("cohort.problem"))}{field("outcome",t("cohort.outcome"))}
          <div className="grid min-w-0 grid-cols-2 gap-2">{field("budget",t("cohort.budget"),16)}{field("currency",t("cohort.currency"),3)}</div>
          <button type="button" className={button} disabled={!ready} onClick={()=>void send("propose-experiment",{problem:problem.trim(),outcome:outcome.trim(),budget:Number(budget),currency:currency.toUpperCase()})}>{t("cohort.draft")}</button>
        </details>:null}
        {!!report.concepts.length && <>
          <p>{report.problem} · {report.outcome}</p><p>{t("cohort.budget")} · {report.currency} {report.budget}</p>
          {report.canEdit && <p>{t("cohort.map")}</p>}
          {report.concepts.map(c=><article className="min-w-0 border-t border-hairline py-2" key={c.id}>
            <strong className="text-ink">{c.title}</strong><p>{c.hypothesis}</p><p>{c.conversion}</p><p>{c.stop}</p>
            {report.canEdit?<input aria-label={t("cohort.creative",{title:c.title})} placeholder={t("cohort.creative",{title:c.title})} maxLength={128} className={input}
              value={draft.creatives[c.id]??""} onChange={e=>edit({...draft,creatives:{...draft.creatives,[c.id]:e.target.value}})}/>:c.creative}
          </article>)}
          {report.canEdit && <button type="button" className={button} disabled={!assignments.length} onClick={()=>void send("propose-experiment",{assignments})}>{t("cohort.save")}</button>}
          {report.canEdit && room && <button type="button" className={button}
            disabled={shortlistChanged} onClick={()=>openInboxWork({groupId:target.groupId,text:t("cohort.approve")+"\n"+reviewBrief(report)})}>{t("cohort.copy")}</button>}
        </>}
        {report.canEdit && <>
          <strong className="mt-1 text-ink">{t("cohort.analysis")}</strong>
          <p>{t("cohort.method")}</p><p>{t("cohort.help")}</p>
          {field("asOf",t("cohort.asOf"),10)}
          {(["spendCsv","outcomesCsv"] as const).map(key=>{
            const label=t(key==="spendCsv"?"cohort.spend":"cohort.outcomes");
            return <div className="min-w-0" key={key}>
              <strong>{label}</strong><p className="select-text font-mono text-[12px]">{campaignHeaders[key]}</p>
              <input className="my-1 w-full min-w-0" type="file" accept=".csv,text/csv" aria-label={t("cohort.file")+" · "+label}
                onChange={async e=>{
                  const file=e.currentTarget.files?.[0],token=epoch.current;
                  e.currentTarget.value="";
                  if(!file)return;
                  const text=file.size<=1600000?await file.text().catch(()=>""):"";
                  if(token!==epoch.current)return;
                  const valid=text.length>0 && text.length<=400000;
                  say(valid?"":t("cohort.invalid"));edit(old=>({...old,[key]:valid?text:""}));
                }}/>
              <textarea className={input+" min-h-20"} spellCheck={false} autoComplete="off" aria-label={label} value={draft[key]} onChange={e=>edit({...draft,[key]:e.target.value})}/>
            </div>;
          })}
          <button className={button} type="button" disabled={!spendCsv.trim()||!outcomesCsv.trim()||!asOf||spendCsv.length>400000||outcomesCsv.length>400000}
            onClick={()=>void send("import-cohort",{spendCsv,outcomesCsv,asOf})}>{t("cohort.analyze")}</button>
        </>}
      </fieldset>}
  </section>;
}
