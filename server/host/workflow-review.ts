import { createHash } from "node:crypto";
import { isReadAndDraftEngine } from "../read-and-draft.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import type { BotRecord } from "../store.ts";
import { sourcePlan, sourceStep } from "../workflows/authority.ts";
import type { MemoryAccess } from "../workflows/context-facts.ts";
import type { ReviewSource } from "../workflows/review-policy.ts";
import { reviewStep } from "../workflows/setup.ts";
import type { WorkflowBinding, WorkflowScope, WorkflowStore } from "../workflows/store.ts";
import type { Turn } from "./workflow-execution.ts";

export function reviewSource(store: WorkflowStore, scope: WorkflowScope, binding: WorkflowBinding,
  routine: Routine, bot: BotRecord | null | undefined, driver: string | undefined, everyBotRules: string | undefined,
  memory?: MemoryAccess,
  executing?: {turn:Turn;run:RoutineRun}): ReviewSource {
  const stepId = reviewStep(routine);
  const full = {stepId:stepId ?? "result"};
  if (everyBotRules===undefined || !stepId || !bot || bot.hidden || bot.movedTo || bot.id!==binding.botId ||
      scope.audience.kind!=="private" || scope.actor!==binding.owner || !isReadAndDraftEngine(driver) ||
      !bot.modelSelection?.model || !bot.modelSelection.instanceId || routine.modelSelection) return full;
  if (executing) {
    const {turn,run}=executing;
    const sameRevision = run.routineRevision===routine.updatedAt ||
      (run.manual && run.routineRevision===undefined && run.createdAt>=routine.updatedAt);
    if (turn.model!==bot.modelSelection.model || turn.instanceId!==bot.modelSelection.instanceId ||
        run.routineId!==routine.id || run.access!=="read-and-draft" || !sameRevision ||
        run.prompt!==routine.prompt || run.sourceThreadId!==routine.sourceThreadId || run.checkKey!==undefined || run.deliver || run.eventSource ||
        run.triggerSource==="webhook" || run.useLentComputer || run.sameConversation || run.computer ||
        run.attachments?.length || run.runOn!==routine.runOn) return full;
  }
  const step=routine.name+" "+routine.prompt;
  try {
    if (sourceStep(step) && !memory) return full;
    const sources = memory && sourcePlan({store,scope,memory,canEdit:false,attempt:executing?.run.id},binding,step);
    if (sources?.once.length) return full;
    const rule = store.rule(scope,binding.id);
    const material=createHash("sha256").update(JSON.stringify([stepId,routine.id,routine.updatedAt,step,
      routine.sourceThreadId,routine.resultsThreadId,scope.audience,binding.owner,binding.revision,rule.ruleFingerprint,
      rule.skillDigest,sources?.digest,bot.id,bot.soul,bot.section,bot.modelSelection,driver,bot.toolScope,
      everyBotRules,bot.replyStyle,bot.composio,bot.connectorTools,bot.toolsOff,bot.mcpServers,
      bot.connectorScopes,bot.approvalMode,routine.access])).digest("hex");
    return {stepId,material};
  } catch { return full; }
}
