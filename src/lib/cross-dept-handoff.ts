import type { TeamMapEdge } from "@/lib/team-map";
import type { Bot } from "@/state/store";

export interface CrossDeptHandoffSummary {
  from: string;
  to: string;
  state: "running" | "queued";
}

const deptOf = (bot: Pick<Bot, "section"> | undefined | null): string => bot?.section?.trim() ?? "";

/** Canonical pair key for two department names, independent of direction. */
export const departmentPairKey = (a: string, b: string): string => (a <= b ? `${a}::${b}` : `${b}::${a}`);

/** When a live (`running` or `queued`) handoff edge crosses two different named departments, return those departments. */
export function crossDepartmentEdge(
  edge: Pick<TeamMapEdge, "sourceBotId" | "targetBotId" | "state">,
  botsById: ReadonlyMap<string, Pick<Bot, "id" | "section">>,
): CrossDeptHandoffSummary | null {
  if (edge.state === "connected") return null;
  const from = deptOf(botsById.get(edge.sourceBotId));
  const to = deptOf(botsById.get(edge.targetBotId));
  if (!from || !to || from === to) return null;
  return { from, to, state: edge.state };
}

/** The live cross-department handoff on each department pair (`a::b`), a running one before a queued one. */
export function activeDepartmentLinks(
  edges: readonly TeamMapEdge[],
  bots: readonly Pick<Bot, "id" | "section">[],
): Map<string, CrossDeptHandoffSummary> {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const live = new Map<string, CrossDeptHandoffSummary>();
  for (const edge of edges) {
    const cross = crossDepartmentEdge(edge, byId);
    if (!cross) continue;
    const key = departmentPairKey(cross.from, cross.to);
    if (live.get(key)?.state === "running") continue;
    live.set(key, cross);
  }
  return live;
}
