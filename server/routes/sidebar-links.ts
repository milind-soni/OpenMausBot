import { redactSecretsInText } from "../../shared/redact.ts";
import type { SidebarHandoffLink } from "../coordinator.ts";
import { oneLine } from "../host/text-clip.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const SUMMARY_MAX = 140;

export interface SidebarLinksRouteDeps {
  store: Pick<Store, "bots">;
  visibleFor: (auth: RequestAuth) => { bot(id: string): boolean; group(id: string): boolean; thread(threadId: string): boolean };
  liveLinks: () => readonly SidebarHandoffLink[];
}

/** A hand-off's brief, safe for a one-line card: secrets masked and the rest cut on one line. */
export function handoffSummary(brief: string, botId?: string): string {
  return oneLine(redactSecretsInText(brief, botId), SUMMARY_MAX);
}

export function createSidebarLinksRoutes(deps: SidebarLinksRouteDeps): RouteHandler {
  const { store, visibleFor, liveLinks } = deps;
  return async ({ res, path, method, auth, json }) => {
    if (method !== "GET" || path !== "/api/sidebar-links") return PASS;
    // Only visible bots and conversations, and only a masked one-line summary: never the raw brief.
    const visible = visibleFor(auth);
    const mapped = new Set(store.bots.filter((bot) => !bot.hidden && visible.bot(bot.id)).map((bot) => bot.id));
    const links = liveLinks()
      .filter((link) =>
        mapped.has(link.sourceBotId)
        && mapped.has(link.targetBotId)
        && (!link.groupId || visible.group(link.groupId))
        && visible.thread(link.threadId))
      .map((link) => ({
        sourceBotId: link.sourceBotId,
        targetBotId: link.targetBotId,
        threadId: link.threadId,
        summary: handoffSummary(link.brief, link.sourceBotId),
      }));
    return json(res, 200, { links });
  };
}
