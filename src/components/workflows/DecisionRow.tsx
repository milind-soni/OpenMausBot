import { randomUuid } from "@/lib/random-uuid";
import {useCallback,useEffect,useRef,useState} from "react";
import type {DecisionRow as Decision} from "../../../shared/workflows";
import {api} from "@/state/api";
import {intlLocale,t} from "@/lib/i18n";
import {workflowPost} from "@/lib/workflows";
import {listenLiveFrames} from "@/lib/live-events";
import {DecisionLink} from "./DecisionLink";

const labels={review:"decisions.review",source:"decisions.source",dependency:"decisions.dependency",question:"decisions.question"} as const;
export function Decisions(){
  const [items,setItems]=useState<Decision[]>([]);
  const [failed,setFailed]=useState(false);
  const [busy,setBusy]=useState(false);
  const seq=useRef(0);
  const refresh=useCallback(async(snooze?:Decision)=>{
    const current=++seq.current;
    let error=false;
    if(snooze){
      setBusy(true);
      const {id,version}=snooze;
      try{
        await workflowPost("/snooze-decision",{requestId:randomUuid(),input:{id,version,until:Date.now()+3600000}});
      }catch{error=true}
      if(seq.current!==current)return;
    }
    try{
      const page=await api<{decisions:Decision[]}>("/api/workflows/decisions");
      if(seq.current===current){
        setItems(page.decisions.slice(0,3));
        setFailed(error);
      }
    }catch{if(seq.current===current)setItems([])}
    finally{if(seq.current===current)setBusy(false)}
  },[]);
  useEffect(()=>{
    void refresh();
    function clear(){setItems([]);void refresh()}
    const stop=listenLiveFrames({
      onFrame:frame=>{
        if(["hello","team.people","group","group.deleted","bot.deleted","thread.deleted"].includes(frame.kind))clear();
        else if(["board.item","routine.run","message.patch"].includes(frame.kind) || (frame.kind==="runtime" && (frame.event.type==="request.opened" || frame.event.type==="request.resolved")))schedule();
      },
      onMissedFrames:clear,
    });
    let pending:ReturnType<typeof setTimeout>|undefined;
    function schedule(){
      if(pending)return;
      pending=setTimeout(()=>{pending=undefined;void refresh()},450);
    }
    const interval=setInterval(()=>void refresh(),60000);
    window.addEventListener("focus",clear);
    return ()=>{seq.current++;clearTimeout(pending);clearInterval(interval);stop();window.removeEventListener("focus",clear)};
  },[refresh]);
  if(!items.length)return null;
  return <section className="min-w-0 px-2 py-2 text-[13px] text-ink-secondary [overflow-wrap:anywhere]" aria-busy={busy}>
    <h3 className="font-medium text-ink">{t("decisions.title")}</h3>
    {failed && <p role="alert">{t("decisions.error")}</p>}
    {items.map(row=><div key={row.id+row.version} className="border-b border-hairline py-1">
      <DecisionLink {...row} onResolved={()=>void refresh()}/>
      <div className="flex flex-wrap items-center justify-between gap-x-1">
        <span>{[t(row.blocked?"decisions.blocked":labels[row.kind]),row.owner,row.backup && t("decisions.backup")+" "+row.backup,
          row.dueAt && new Date(row.dueAt).toLocaleString(intlLocale(),{dateStyle:"short",timeStyle:"short"})].filter(Boolean).join(" · ")}</span>
        <button type="button" disabled={busy} onClick={()=>void refresh(row)} className="min-h-10 rounded-lg px-2 hover:bg-raised">{t("decisions.snooze")}</button>
      </div>
    </div>)}
  </section>;
}
