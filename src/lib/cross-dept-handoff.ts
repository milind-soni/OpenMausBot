import type { TeamMapEdge } from "@/lib/team-map";
import type { Bot, Group } from "@/state/store";

export interface CrossDeptHandoffSummary {
  from: string;
  to: string;
  state: "running" | "queued" | "waiting";
  targetBotName?: string;
}

const deptOf = (bot: Pick<Bot, "section"> | undefined | null): string => bot?.section?.trim() ?? "";

/** Canonical pair key for two department names, independent of direction. */
export const departmentPairKey = (a: string, b: string): string => (a <= b ? `${a}::${b}` : `${b}::${a}`);

/** When a live (`running` or `queued`) handoff edge crosses two different named departments, return those departments. */
export function crossDepartmentEdge(
  edge: Pick<TeamMapEdge, "sourceBotId" | "targetBotId" | "state">,
  botsById: ReadonlyMap<string, Pick<Bot, "id" | "section" | "name">>,
): CrossDeptHandoffSummary | null {
  if (edge.state === "connected") return null;
  const source = botsById.get(edge.sourceBotId);
  const target = botsById.get(edge.targetBotId);
  const from = deptOf(source);
  const to = deptOf(target);
  if (!from || !to || from === to) return null;
  return { from, to, state: edge.state, ...(target?.name ? { targetBotName: target.name } : {}) };
}

/** Active cross-department handoff states keyed by canonical department pair (`a::b`), with `running` taking priority over `queued`. */
export function activeDepartmentLinkStates(
  edges: readonly TeamMapEdge[],
  bots: readonly Pick<Bot, "id" | "section" | "name">[],
): Map<string, "running" | "queued"> {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const states = new Map<string, "running" | "queued">();
  for (const edge of edges) {
    const cross = crossDepartmentEdge(edge, byId);
    if (!cross || cross.state === "waiting") continue;
    const key = departmentPairKey(cross.from, cross.to);
    const current = states.get(key);
    if (current === "running") continue;
    states.set(key, cross.state);
  }
  return states;
}

/** Resolve any active cross-department handoff for the currently open bot chat thread. */
export function activeCrossDeptHandoffForBot(input: {
  bot: Bot;
  bots: readonly Bot[];
  edges?: readonly TeamMapEdge[];
}): CrossDeptHandoffSummary | null {
  const { bot, bots, edges = [] } = input;
  const byId = new Map(bots.map((candidate) => [candidate.id, candidate]));

  let best: CrossDeptHandoffSummary | null = null;
  for (const edge of edges) {
    if (edge.sourceBotId !== bot.id && edge.targetBotId !== bot.id) continue;
    if (edge.threadId && edge.threadId !== bot.threadId) continue;
    const cross = crossDepartmentEdge(edge, byId);
    if (!cross) continue;
    if (cross.state === "running") return cross;
    best = best ?? cross;
  }
  if (best) return best;

  const myDept = deptOf(bot);
  if (!myDept) return null;
  const currentTask = bot.tasks?.find((task) => task.threadId === bot.threadId);

  // 1. Thread delegated here from a bot in another named department and currently active.
  const opener = currentTask?.openedBy?.botId ? byId.get(currentTask.openedBy.botId) : undefined;
  const openerDept = deptOf(opener);
  if (opener && openerDept && openerDept !== myDept && (bot.busy || currentTask?.busy)) {
    return { from: openerDept, to: myDept, state: "running", targetBotName: bot.name };
  }

  // 2. Thread is actively waiting on a bot in another named department.
  const waitingTarget = currentTask?.handoff?.state === "waiting" && currentTask.handoff.waitingOn?.kind === "bot"
    ? currentTask.handoff.waitingOn.name?.trim().toLowerCase()
    : "";
  if (waitingTarget) {
    const other = bots.find((candidate) => candidate.id !== bot.id && candidate.name.trim().toLowerCase() === waitingTarget);
    const otherDept = deptOf(other);
    if (other && otherDept && otherDept !== myDept) {
      return { from: myDept, to: otherDept, state: "waiting", targetBotName: other.name };
    }
  }

  // 3. Thread is waiting for teammates and another named department's bot is currently running a delegated thread opened by this bot.
  if (bot.waitingForTeammates || currentTask?.waitingForTeammates) {
    for (const candidate of bots) {
      if (candidate.id === bot.id) continue;
      const candidateDept = deptOf(candidate);
      if (!candidateDept || candidateDept === myDept) continue;
      const delegated = candidate.tasks?.some(
        (task) => task.openedBy?.botId === bot.id && (task.busy || (candidate.threadId === task.threadId && candidate.busy)),
      );
      if (delegated) {
        return { from: myDept, to: candidateDept, state: "running", targetBotName: candidate.name };
      }
    }
  }

  return null;
}

/** Resolve any active cross-department handoff for the currently open room/group thread. */
export function activeCrossDeptHandoffForGroup(input: {
  group: Group;
  bots: readonly Bot[];
  edges?: readonly TeamMapEdge[];
}): CrossDeptHandoffSummary | null {
  const { group, bots, edges = [] } = input;
  if (group.dm) return null;
  const byId = new Map(bots.map((candidate) => [candidate.id, candidate]));

  let best: CrossDeptHandoffSummary | null = null;
  for (const edge of edges) {
    if (edge.groupId !== group.id) continue;
    if (edge.threadId && edge.threadId !== group.threadId) continue;
    const cross = crossDepartmentEdge(edge, byId);
    if (!cross) continue;
    if (cross.state === "running") return cross;
    best = best ?? cross;
  }
  if (best) return best;

  // Detect when a room owned by one department has an actively speaking bot from another named department.
  const roomDept = group.section?.trim() ?? "";
  if (!roomDept) return null;
  const activeTask = group.tasks?.find((task) => task.threadId === group.threadId);
  const busyBotId = activeTask?.busyBotId ?? group.busyBotId;
  if (busyBotId) {
    const speaker = byId.get(busyBotId);
    const speakerDept = deptOf(speaker);
    if (speaker && speakerDept && speakerDept !== roomDept) {
      return { from: roomDept, to: speakerDept, state: "running", targetBotName: speaker.name };
    }
  }
  return null;
}
