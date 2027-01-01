import type {JobChoice} from "../../../shared/workflows";
import {useStoreRef} from "@/state/store-ref";
import {openThread} from "@/state/thread-navigation";
import {useShowThreads} from "@/lib/thread-preferences";
import {t} from "@/lib/i18n";
export function JobSource({job}:{job:JobChoice}){
  const store=useStoreRef(),threads=useShowThreads();
  function open(){
    const source=job.origin;
    if(source.kind==="routine"){
      store.dispatch({type:"showRoutines",section:"history",routineId:source.routineId});
      return;
    }
    if(openThread(store.dispatch,{botId:source.kind==="work"?source.groupId:source.botId,threadId:source.threadId},store.state(),threads) && source.kind==="message"){
      store.dispatch({type:"focusMessage",threadId:source.threadId,messageId:source.messageId});
    }
  }
  return <button type="button" className="min-h-10 rounded-lg px-2 font-medium hover:bg-raised" onClick={open}>{t("job.available")}</button>;
}
