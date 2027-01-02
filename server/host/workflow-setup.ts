import { botMayWatchApp } from "../../shared/app-triggers.ts";
import { canUseMcpServer } from "../../shared/tool-scope.ts";
import { hasHiddenRoutineBots, routineRunVisible, type VisibleSet } from "../bot-visibility.ts";
import { isReadAndDraftEngine, readAppOf } from "../read-and-draft.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineEdits, type RoutineRouteDeps } from "../routes/routines.ts";
import type { Store } from "../store.ts";
import type { SetupTarget } from "../workflows/setup.ts";
import { WorkflowError } from "../workflows/store.ts";
import { privateRoutine, type ExecutionHost } from "./workflow-execution.ts";

type Source = Pick<SetupTarget, "botId"|"threadId"|"purpose"|"example"|"scope"|"deliveryAt"|"reviewer"|"reviewerKey"|"audienceMembers">;
export type SetupHost = ExecutionHost & {
  store: Store;
  routineRoutes: RoutineRouteDeps;
  setupApps(): Promise<string[]>;
  setupDriver(botId: string): string | undefined;
};

export function setupTarget(host: SetupHost, auth: RequestAuth, visible: VisibleSet, source: Source): SetupTarget | undefined {
  const deps = host.routineRoutes;
  if (!deps || deps.moveFrozen() || !source.example.trim()) return;
  const { scope, botId, threadId } = source;
  const { audience } = scope;
  const bot = host.store.bot(botId);
  if (!bot || bot.hidden || bot.movedTo || !visible.bot(botId)) return;
  const task = audience.kind === "private" ? host.store.taskByThread(botId,threadId) : undefined;
  if (audience.kind === "private" && (!task || task.closedBy || task.archivedAt || task.routineRunId)) return;
  const room = audience.kind === "room" ? host.store.group(audience.groupId) : undefined;
  if (audience.kind === "room" && (!room || !room.memberIds.includes(botId) || host.privateTo(threadId))) return;
  const manager = deps.routines();
  const edits = routineEdits(deps, auth, visible, manager);
  return {
    ...source, botName: bot.name, destination: room?.name ?? task?.title ?? bot.name,
    connections: host.setupApps, fenced: isReadAndDraftEngine(host.setupDriver(botId)),
    occupied: id => !!manager.routineHeld(id),
    permits: slug => !!readAppOf(slug+"_") && botMayWatchApp(bot,slug) && canUseMcpServer(bot.toolScope,"composio"),
    routines: () => manager.listRoutines().filter(r =>
      r.botId === botId && !hasHiddenRoutineBots(r,visible) && routineRunVisible(r,visible) &&
      visible.mayChangeRoutine(r) && !deps.authorBarred?.(r.id) && (room
        ? r.groupId === room.id && host.home(r) === null && !r.resultsThreadId && (!r.sourceThreadId || r.sourceThreadId === threadId)
        : privateRoutine(host,deps.cloudTeam,r,scope.actor))),
    check(body,current) {
      const refused = edits.routineBodyRefusal(body,current);
      if (refused) throw new WorkflowError(refused.status, "Schedule unavailable.");
    },
    create: edits.create, enable: routine => edits.update(routine.id,{enabled:true},routine),
  };
}
