import type { LiveHandoffEdge } from "../coordinator.ts";
import { lastRowAt as defaultLastRowAt } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface TeamMapRouteDeps {
  store: Pick<Store, "bots" | "groups">;
  visibleFor: (auth: RequestAuth) => { bot(id: string): boolean; group(id: string): boolean };
  lastRowAt?: (threadId: string) => number | undefined;
  liveEdges: () => readonly LiveHandoffEdge[];
}

export function createTeamMapRoutes(deps: TeamMapRouteDeps): RouteHandler {
  const { store, visibleFor, liveEdges } = deps;
  const lastRowAt = deps.lastRowAt ?? defaultLastRowAt;
  return async ({ res, path, method, auth, json }) => {
    if (method !== "GET" || path !== "/api/team-map") return PASS;
    // Prompts and replies never leave their transcripts: this projection carries only ids, relationships, labels and timestamps.
    const visible = visibleFor(auth);
    const mapped = new Set(store.bots.filter((bot) => !bot.hidden && visible.bot(bot.id)).map((bot) => bot.id));
    const collaborations = store.groups
      .filter(
        (group) =>
          group.dm === true &&
          group.memberIds.length === 2 &&
          group.memberIds.every((botId) => mapped.has(botId)),
      )
      .map((group) => ({
        groupId: group.id,
        botIds: [group.memberIds[0], group.memberIds[1]] as [string, string],
        lastAt: lastRowAt(group.threadId) ?? group.createdAt,
      }))
      .sort((a, b) => b.lastAt - a.lastAt);
    const handoffs = liveEdges()
      .filter((edge) =>
        mapped.has(edge.sourceBotId)
        && mapped.has(edge.targetBotId)
        && (!edge.groupId || visible.group(edge.groupId)));
    const links = (state: "queued" | "running") =>
      handoffs.flatMap(({ state: edgeState, ...link }) => edgeState === state ? [link] : []);
    return json(res, 200, {
      collaborations,
      queued: links("queued"),
      running: links("running"),
    });
  };
}
