import {FindingPreview} from "./FindingPreview";
import { RepeatSummary } from "./RepeatSummary";
import { ResultEvidence } from "./ResultEvidence";
import { TeachResult } from "./TeachResult";
import type { Message } from "@/state/store";

export type AnswerAction="finding"|"why"|"teach"|"repeat";
type Props={action:AnswerAction;message:Message;botId:string;threadId:string;answer:string;onClose:()=>void};
export function AnswerWorkflow({action,message,botId,threadId,answer,onClose}:Props){
  const origin={kind:"message",botId,threadId,messageId:message.id} as const;
  if(action==="finding")return <FindingPreview origin={origin} onClose={onClose}/>;
  if(action==="repeat") return <RepeatSummary origin={origin} onClose={onClose}/>;
  if(action==="teach") return <TeachResult origin={origin} answer={answer} onClose={onClose}/>;
  const run=message.automation;
  return <ResultEvidence {...(run?{routineId:run.routineId,runId:run.runId}:{threadId,messageId:message.id})} onClose={onClose}/>;
}
