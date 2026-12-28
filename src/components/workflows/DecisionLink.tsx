import type {DecisionRow} from "../../../shared/workflows";
import {useShowThreads} from "@/lib/thread-preferences";
import {closeInbox,openInboxWork} from "@/state/inbox";
import {useStoreRef} from "@/state/store-ref";
import {openThread} from "@/state/thread-navigation";
import {ResultSources} from "./JobMemory";

export function DecisionLink(row:DecisionRow & {onResolved:()=>void}){
  if(row.kind==="source" && row.workflowId) return <><span className="block text-ink">{row.title}</span><ResultSources id={row.workflowId} onResolved={row.onResolved}/></>;
  return <Open {...row}/>;
}
function Open(row:DecisionRow){
  const store=useStoreRef(),threads=useShowThreads();
  function jump(){
    if(row.kind==="review" && row.threadId){
      openInboxWork({threadId:row.threadId,fromMyWork:true});
    }else if(row.routineId){
      closeInbox();
      store.dispatch({type:"showRoutines",section:"history",routineId:row.routineId});
    }else if(row.threadId && (row.groupId || row.botId)){
      const opened=openThread(store.dispatch,{threadId:row.threadId,botId:row.groupId ?? row.botId!},store.state(),threads);
      if(opened)closeInbox();
    }
  }
  return <button type="button" className="block min-h-10 w-full text-start font-medium text-ink hover:underline" onClick={jump}>{row.title}</button>;
}
