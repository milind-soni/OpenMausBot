import type { ModelSelection, TextGenerationUsage } from "../contracts.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { isReadAndDraftEngine } from "../read-and-draft.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineRunVisible } from "../bot-visibility.ts";
import { routineEdits, type RoutineRouteDeps } from "../routes/routines.ts";
import type { WorkflowDeps } from "../routes/workflows.ts";
import { workflowCompareModel, type SideJobs } from "../side-jobs.ts";
import { hashText } from "../skill-ownership/sections.ts";
import { sourceStep } from "../workflows/authority.ts";
import { leadPrompt } from "../workflows/lead-sample.ts";
import { safeIdentity, type Candidate } from "../workflows/model-sample.ts";
import type { ModelAccess } from "../workflows/models.ts";
import { reviewStep } from "../workflows/setup.ts";
import { canonical, WorkflowError } from "../workflows/store.ts";
import type { DecisionHost } from "./workflow-decisions.ts";

export interface ModelHost {
  registry:Pick<ProviderRegistry,"instances"|"lastSnapshot">;
  sideJobs:SideJobs;
  givesWay(own:ModelSelection,bot:ModelSelection):unknown;
  askedBy(auth:RequestAuth):string|undefined;
}

function stale():never { throw new WorkflowError(409,"Model or automation unavailable. Refresh and try again."); }

export function modelAccess(host:DecisionHost & {routineRoutes:RoutineRouteDeps;everyBotRules?():string},
  models:ModelHost, auth:RequestAuth, id:string, resolved:ReturnType<WorkflowDeps["resolve"]>):ModelAccess|undefined {
  if(!resolved?.evidenceAllowed || resolved.source.kind!=="routine" || resolved.scope.audience.kind!=="private") return;
  const {scope,source}=resolved;
  const manager=host.routines(), routes=host.routineRoutes;
  const routine=manager.listRoutines().find(r=>r.id===id);
  const visible=host.visible(auth),bot=routine && host.store.bot(routine.botId);
  if(!routine || !bot || bot.hidden || bot.movedTo || !routineRunVisible(routine,visible) ||
    (routes.cloudTeam && !host.reviewers?.().some(p=>p.id===scope.actor && p.visible.level(bot.id)==="edit"))) return;
  if(!resolved.canEdit || visible.level(bot.id)!=="edit" || routes.moveFrozen() || routes.authorBarred?.(id))
    throw new WorkflowError(403,"Model changes require edit access.");
  const classification="Classify hiring leads. Keep direct employers. Downrank agencies recruiting for clients. Ask if unclear. Exclude listed accounts.";
  const direct=routine.prompt===leadPrompt("direct") || routine.prompt===classification;
  const current=routine.modelSelection??bot.modelSelection;
  const engines=models.registry.instances();
  const sampleOnly=engines.some(e=>e.instanceId===current.instanceId && e.driverKind==="codex");
  if(!direct || sourceStep(routine.name+" "+routine.prompt) ||
    bot.soul?.trim() || host.everyBotRules?.().trim()) return;
  const edits=routineEdits(routes,auth,visible,manager);
  if(sampleOnly) {
    // Codex can classify the built-in examples without executing or changing the automation.
    if(routine.runOn!=="maus" || routine.target!=="bot" || routine.botIds || routine.groupId ||
        routine.script || routine.checks || routine.deliver || routine.computer || routine.useLentComputer ||
        routine.attachments?.length || routine.continuity || !["daily","cron","interval"].includes(routine.schedule.type)) return;
  } else if(!reviewStep({...routine,prompt:classification})) return;
  const candidate=(selection:ModelSelection):Candidate|undefined=>{
    const {instanceId,model,effort}=selection;
    if(!safeIdentity(instanceId) || !safeIdentity(model) ||
      (sampleOnly ? !/^gpt-[0-9][a-z0-9.-]*$/.test(model) : !/^claude-(?:haiku|sonnet|opus|fable)-[1-9]\d?-\d{1,2}(?:-20\d{6})?$/.test(model))) return;
    const instance=engines.find(engine=>engine.instanceId===instanceId);
    if(!instance || !instance.enabled || instance.modelsUnconfirmed ||
      selection.variant || effort==="persistent" || models.givesWay(selection,bot.modelSelection)) return;
    if(sampleOnly ? instanceId!==current.instanceId || instance.driverKind!=="codex" || !instance.generateComparisonText
        : !isReadAndDraftEngine(instance.driverKind)) return;
    const state=models.registry.lastSnapshot(instanceId);
    if(state?.state!=="available" || !state.authenticated || state.unverified) return;
    const option=instance.models.options.find(entry=>entry.id===model);
    if((!option && instance.models.default!==model) || option?.orgBlocked || option?.needsCliUpdate ||
      edits.routineBodyRefusal({botId:bot.id,modelSelection:selection},routine)) return;
    const usage:TextGenerationUsage[]=[];
    const writer=workflowCompareModel(models.sideJobs,bot.id,{modelSelection:selection,
      askedBy:models.askedBy(auth),comparisonUsage:row=>usage.push(row)});
    if(!writer) return;
    const provider=sampleOnly?"Codex":option?.provider && safeIdentity(option.provider)?option.provider:"Claude";
    const choice={instanceId,model,provider,...(effort && {effort})};
    const providerVersion=state.version?.match(/^v?(\d+(?:\.\d+){0,3})(?:\s|$)/)?.[1];
    const version=hashText(canonical([choice,...(sampleOnly?["samples-only"]:[]),state.version,state.account,state.billing,writer.fingerprint]));
    return {choice,sampleOnly,version,providerVersion,writer,usage,metered:state.billing==="metered"};
  };
  const baseline=candidate(current)??stale();
  const alternatives=engines.flatMap(({instanceId,models:catalog})=>
    [...new Set([catalog.default,...catalog.options.map(option=>option.id)])].flatMap(model=>
      !model || (instanceId===current.instanceId && model===current.model) ? [] : candidate({instanceId,model})??[])).slice(0,128);
  const material=hashText(canonical([routine.id,routine.botId,routine.prompt,routine.createdAt,bot.modelSelection,
    bot.soul,bot.toolScope,bot.approvalMode,bot.toolsOff,bot.mcpServers,host.everyBotRules?.()]));
  const busy=manager.checkInProgress(id) || source.runs.some(run=>["running","waiting","queued"].includes(run.status));
  return {scope,routine,manager,baseline,alternatives,material,busy,candidate,
    update(selection,commit) {
      const body={modelSelection:selection};
      if(sampleOnly || busy || routes.moveFrozen() || routes.authorBarred?.(id) || !visible.mayChangeRoutine(routine) ||
        edits.routineBodyRefusal({...body,botId:bot.id},routine)) stale();
      return edits.update(id,body,routine,commit);
    }};
}
