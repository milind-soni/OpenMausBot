import type { Board } from "../board/host.ts";
import { routineBots } from "../routine-lanes.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import type { Store } from "../store.ts";
import type { Execution } from "../workflows/evidence.ts";
import type { WorkflowScope, WorkflowStore } from "../workflows/store.ts";

export interface ExecutionHost {
  board: Pick<Board, "get">;
  store: Pick<Store, "activePath" | "group" | "groupTaskByThread" | "botByThread">;
  routines(): Pick<RoutineManager, "listRoutines" | "runById">;
  home(routine: Routine): string | null;
  privateTo(threadId: string): string | null;
  shared(threadId: string): boolean;
  confined(threadId: string): boolean;
}

export interface Turn {
  botId: string;
  threadId: string;
  runId?: string;
  groupId?: string;
  requestMessageId?: string;
  person?: string | null;
}

export function privateThread(host: ExecutionHost, team: boolean, threadId: string, actor: string) {
  return !host.confined(threadId) && !host.shared(threadId) && (!team || actor === host.privateTo(threadId));
}

export function privateRoutine(host: ExecutionHost, team: boolean, routine: Routine, actor: string) {
  return !routine.groupId && routine.target === "bot" && routineBots(routine).length === 1 &&
    (!team || host.home(routine) === actor) && [routine.sourceThreadId, routine.resultsThreadId]
      .every(thread => !thread || privateThread(host, team, thread, actor));
}

export function executionFor(host: ExecutionHost, store: WorkflowStore, team: boolean, turn: Turn): Execution | undefined {
  const { threadId, botId, groupId, runId, requestMessageId } = turn;
  if (host.confined(threadId)) return;
  const tenant = team ? "team" : "personal";
  const personal = (actor: string): WorkflowScope => ({ tenant, actor, audience: { kind: "private", personKey: actor } });
  if (groupId) {
    if (!team || runId) return;
    const room = host.store.group(groupId);
    if (!room || room.dm || !room.memberIds.includes(botId) || !host.store.groupTaskByThread(groupId, threadId)) return;
    const scope: WorkflowScope = { tenant, actor: "system", audience: { kind: "room", groupId } };
    const binding = store.find(scope, { kind: "work", groupId, threadId });
    if (!binding?.owner) return;
    const item = host.board.get(threadId);
    const target = item?.handoff?.target;
    if (!item?.handoff || item.groupId !== groupId || item.state !== "working" ||
        item.holder?.botId !== botId || target?.kind !== "bot" || target.id !== botId) return;
    return { binding, scope, botId, threadId, key: JSON.stringify([item.handoff.deliveries.length + 1, botId]),
      holderSince: item.holder.since };
  }
  if (host.store.botByThread(threadId)?.id !== botId) return;
  if (runId) {
    const run = host.routines().runById(runId);
    if (!run || run.threadId !== threadId || run.botId !== botId || run.groupId || run.target !== "bot" ||
        run.status !== "running") return;
    const routine = host.routines().listRoutines().find(r => r.id === run.routineId);
    if (!routine || routine.botId !== botId) return;
    const owner = team ? host.home(routine) : "local";
    if (!owner || !privateRoutine(host, team, routine, owner) ||
        ![threadId, run.resultsThreadId, run.sourceThreadId].every(id => !id || privateThread(host, team, id, owner))) return;
    const scope = personal(owner);
    const binding = store.find(scope, { kind: "routine", routineId: run.routineId });
    if (binding?.owner === owner && binding.botId === botId) return { binding, scope, botId, threadId, key: runId };
    return;
  }
  const actor = team ? turn.person : "local";
  if (!requestMessageId || !actor || !privateThread(host, team, threadId, actor)) return;
  const scope = personal(actor);
  const rules = store.messageRules(scope, botId, threadId);
  if (!rules.size) return;
  const lines = host.store.activePath(threadId);
  const index = lines.findIndex(line => line.id === requestMessageId);
  const request = lines[index];
  if (!request || request.role !== "user" || request.kind !== "text" || request.relayed || request.via === "api" ||
      request.peerAsk || request.automated || request.from || request.aside || request.threadPost) return;
  const message = lines.slice(0, index).findLast(line => line.kind === "text" && line.role === "bot" &&
    (!request.replyToId || line.id === request.replyToId) && rules.has(line.id));
  if (!message) return;
  const binding = store.get(scope, rules.get(message.id)!);
  if (binding?.owner === actor) return { binding, scope, botId, threadId, key: requestMessageId };
}
