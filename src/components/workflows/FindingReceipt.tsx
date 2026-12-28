import type {FindingDelivery} from "../../../shared/workflows";
import {t} from "@/lib/i18n";
import {seedEmptyComposerDraft} from "@/lib/drafts";
import {openInboxWork} from "@/state/inbox";
import {useShowThreads} from "@/lib/thread-preferences";
import {useStoreRef} from "@/state/store-ref";
import {openThread} from "@/state/thread-navigation";

export function FindingReceipt({row,title}:{row:FindingDelivery;title?:string}){
  const store=useStoreRef(),threads=useShowThreads();
  const {threadId,destinationId}=row;
  function jump(){
    if(!threadId)return;
    if(row.kind==="room"){openInboxWork({threadId});return}
    openThread(store.dispatch,{botId:destinationId,threadId},store.state(),threads);
  }
  return <div className="flex flex-wrap items-center gap-2" role="status">
    {title} · {t(row.status==="blocked"?"finding.blocked":row.draftable && row.status!=="blocked"?"finding.created":"finding.existing")}
    {threadId && row.status!=="blocked" && <button type="button" className="min-h-10 rounded-lg px-2 hover:bg-raised" onClick={jump}>{t("finding.view")}</button>}
  </div>;
}
export function seedFollowUp(row:FindingDelivery,text:string){
  if(row.kind==="bot" && row.draftable && row.status!=="blocked" && row.threadId) seedEmptyComposerDraft("bot:"+row.destinationId+":"+row.threadId,text);
}
