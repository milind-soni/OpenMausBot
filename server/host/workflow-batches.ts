import type { WorkflowOrigin } from "../../shared/workflows.ts";
import { routineRunVisible } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RoutineRouteDeps } from "../routes/routines.ts";
import type { WorkflowDeps } from "../routes/workflows.ts";
import { hashText } from "../skill-ownership/sections.ts";
import type { BatchAccess } from "../workflows/batches.ts";
import { leadPrompt } from "../workflows/lead-sample.ts";
import { workDeliveryKey } from "../workflows/outcomes.ts";
import { reviewStep } from "../workflows/setup.ts";
import { canonical } from "../workflows/store.ts";
import type { DecisionHost } from "./workflow-decisions.ts";

export interface BatchHost {
  batchIdle?(botId:string,groupId:string,threadId:string):boolean;
}

export function batchAccess(host:DecisionHost & BatchHost & {routineRoutes:RoutineRouteDeps},
  team:boolean,auth:RequestAuth,origin:WorkflowOrigin,resolved:ReturnType<WorkflowDeps["resolve"]>):BatchAccess|undefined {
  if(!resolved?.evidenceAllowed || host.routineRoutes.moveFrozen()) return;
  const {scope,source}=resolved;
  const visible=host.visible(auth);
  const current=team?host.reviewers?.().find(person=>person.id===scope.actor)?.visible:visible;
  if(!current) return;
  const views=[visible,current];
  if(origin.kind==="routine" && source.kind==="routine" && scope.audience.kind==="private") {
    const manager=host.routines();
    const routine=manager.listRoutines().find(r=>r.id===origin.routineId);
    if(!routine || routine.prompt!==leadPrompt("direct") || !reviewStep({...routine,prompt:"Classify hiring leads."}) ||
      host.routineRoutes.authorBarred?.(routine.id) || views.some(v=>!routineRunVisible(routine,v))) return;
    const botId=routine.botId,bot=host.store.bot(botId);
    if(!bot || bot.hidden || bot.movedTo || views.some(v=>!v.bot(botId))) return;
    const canEdit=resolved.canEdit && views.every(v=>v.mayChangeRoutine(routine) && v.level(botId)==="edit");
    const material=hashText(canonical([routine.createdAt,routine.updatedAt,routine.prompt,bot.createdAt]));
    const busy=!!bot.busy || !!bot.approvalGrant || manager.checkInProgress(routine.id) ||
      source.runs.some(run=>["running","waiting","queued"].includes(run.status));
    return {scope,origin,canEdit,botId,material,busy};
  }
  if(!team || origin.kind!=="work" || source.kind!=="work" || scope.audience.kind!=="room") return;
  const {item}=source;
  const {groupId,threadId}=origin;
  const flow=item.handoff;
  const delivery=flow?.deliveries.at(-1);
  if(!flow?.review || flow.phase!=="review" || flow.target.kind!=="bot" || item.state!=="ready" ||
    !delivery || delivery.by!==flow.target.id || delivery.reviewer!=null || item.createdBy.kind!=="person" ||
    item.forPerson?.key!==item.createdBy.id || host.privateTo(threadId) || host.confined(threadId)) return;
  const botId=flow.target.id,bot=host.store.bot(botId),room=host.store.group(groupId);
  if(!bot || bot.hidden || bot.movedTo || !room || room.dm || !room.memberIds.includes(botId) ||
    views.some(v=>!v.thread(threadId) || !v.group(groupId) || !v.bot(botId))) return;
  const admin=auth.scopes.includes("admin") && views.every(v=>!v.member);
  if(!admin && item.createdBy.id!==scope.actor) return;
  const canEdit=views.every(v=>room.memberIds.every(id=>["chat","edit"].includes(v.level(id))));
  const material=hashText(canonical([item.createdAt,item.updatedAt,item.createdBy.id,bot.createdAt,[...room.memberIds].sort()]));
  const busy=!host.batchIdle?.(botId,groupId,threadId);
  return {scope,origin,canEdit,botId,material,deliveryKey:workDeliveryKey(item,flow.deliveries.length-1),busy};
}
