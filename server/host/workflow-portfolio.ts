import { routineRunVisible } from "../bot-visibility.ts";
import { isOpen } from "../board/state.ts";
import type { RequestAuth } from "../request-auth.ts";
import { runsByRoutine } from "../routine-list.ts";
import { routineEdits, type RoutineRouteDeps } from "../routes/routines.ts";
import type { WorkflowDeps } from "../routes/workflows.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { sectionMemoryKey } from "../section-context.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { sourcePlan, sourceStep } from "../workflows/authority.ts";
import { decisionKey } from "../workflows/decisions.ts";
import { reconcile } from "../workflows/outcomes.ts";
import type { PortfolioAccess, PortfolioSource } from "../workflows/portfolio.ts";
import { WorkflowError, type WorkflowStore } from "../workflows/store.ts";
import type { DecisionHost } from "./workflow-decisions.ts";
import { privateThread } from "./workflow-execution.ts";

export type RoutineSnapshot = {routine:Routine; runs:RoutineRun[]};
type Host = DecisionHost & {routineRoutes:RoutineRouteDeps; everyBotRules?():string};
export function portfolioAccess(host:Host, auth:RequestAuth, team:boolean, actor:string, tenant:string,
  store:WorkflowStore, exists:boolean, usage:readonly UsageRow[],
  resolve:(snapshot:RoutineSnapshot)=>ReturnType<WorkflowDeps["resolve"]>, recover:NonNullable<WorkflowDeps["recover"]>, onlyId?:string
):PortfolioAccess|undefined {
  const people=team ? host.reviewers?.() : undefined;
  if (team && !people?.some(person=>person.id===actor)) return;
  const visible=host.visible(auth);
  const manager=host.routines(), routes=host.routineRoutes;
  const edits=routineEdits(routes,auth,visible,manager);
  const jobs:PortfolioSource[]=[];
  const access:PortfolioAccess={tenant,actor,store,jobs,manager,
    usage:usage.filter(row=>visible.bot(row.botId) && visible.thread(row.threadId)),
    update(routine,enabled,request) {
      const current=manager.routineById(routine.id);
      if (!current || current.updatedAt!==routine.updatedAt || current.enabled===enabled ||
          routes.moveFrozen() || routes.authorBarred?.(routine.id) || !visible.mayChangeRoutine(current) ||
          edits.routineBodyRefusal(current,current)) throw new WorkflowError(409,"Schedule changed");
      return edits.update(current.id,{enabled},current,request);
    }};
  if (!exists) return access;
  const linked=store.db.prepare(`SELECT id,json_extract(origin,'$.routineId') routine FROM workflows
    WHERE tenant=? AND json_extract(origin,'$.kind')='routine' AND
    (json_extract(audience,'$.personKey')=? OR json_extract(audience,'$.kind')='room') ORDER BY rowid`).all(tenant,actor);
  if (!linked.length) return access;
  const routines=new Map(manager.listRoutines().map(r=>[r.id,r]));
  const histories=runsByRoutine(manager.listRuns());
  for (const ref of linked) {
    if (onlyId && ref.routine!==onlyId) continue;
    const routine=routines.get(String(ref.routine));
    if (!routine || !routineRunVisible(routine,visible)) continue;
    const runs=histories.get(routine.id) ?? [];
    const resolved=resolve({routine,runs});
    if (!resolved || resolved.source.kind!=="routine") continue;
    const {scope,memory}=resolved;
    const room=scope.audience.kind==="room" ? host.store.group(scope.audience.groupId) : undefined;
    if (room ? !memory || room.dm || !visible.group(room.id) : !resolved.evidenceAllowed) continue;
    const bot=host.store.bot(routine.botId);
    if (!bot || bot.hidden || bot.movedTo || !visible.bot(bot.id)) continue;
    const safe=(id?:string)=>!id || (visible.thread(id) && (room
      ? !host.privateTo(id) && !host.confined(id) : privateThread(host,team,id,actor)));
    if (runs.some(run=>!safe(run.threadId) || !safe(run.resultsThreadId) || !safe(run.sourceThreadId) ||
      (run.report?.state==="posted" && !safe(run.report.threadId)))) continue;
    const binding=store.get(scope,String(ref.id));
    if (!binding || binding.botId!==bot.id) continue;
    const owner=team ? people?.find(person=>person.id===binding.owner)?.name : binding.owner===actor ? "You" : undefined;
    const canEdit=!!owner && actor===binding.owner && resolved.canEdit && !routes.moveFrozen() &&
      !routes.authorBarred?.(routine.id) && visible.level(bot.id)==="edit" &&
      (!room || (host.managesGroup?.(auth,room)===true && room.memberIds.every(id=>visible.level(id)==="edit"))) &&
      !edits.routineBodyRefusal({...routine},routine);
    const pending=!!room && host.board.list({groupId:room.id}).some(item=>isOpen(item.state) && visible.thread(item.threadId));
    const step=routine.name+" "+routine.prompt;
    let plan:ReturnType<typeof sourcePlan>, blocked=sourceStep(step) && !memory;
    try {
      if (memory) plan=sourcePlan({store,scope,memory,canEdit},binding,step);
      if (plan?.once.length) blocked=true;
    } catch { blocked=true; }
    const rule=store.rule(scope,binding.id);
    const policy=store.db.prepare("SELECT auditRate FROM workflow_review_policy WHERE workflowId=?").get(binding.id);
    if (policy?.auditRate || rule.activeLessonId) blocked=true;
    const readers=room && people?.filter(person=>person.visible.group(room.id)).map(person=>person.id).sort();
    const material=decisionKey(plan?.digest,room?.memberIds,readers,rule.ruleFingerprint,rule.modelFingerprint,
      bot.modelSelection,bot.soul,bot.toolScope,bot.approvalMode,bot.toolsOff,bot.mcpServers,host.everyBotRules?.());
    if (!onlyId) {
      const current=reconcile(store,scope,binding,{...resolved.source,partial:true});
      recover(auth,scope,binding,current);
    }
    jobs.push({scope,routine,binding,runs,owner:owner ?? "",canEdit,material,blocked,pending,
      department:bot.section || undefined,departmentKey:bot.section ? sectionMemoryKey(bot.section) : undefined,sources:plan?.fields ?? []});
  }
  return access;
}
