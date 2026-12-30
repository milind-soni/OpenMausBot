import { useEffect, useState } from "react";
import { api } from "@/state/api";

export interface SidebarLink {
  sourceBotId: string;
  targetBotId: string;
  threadId: string;
  summary: string;
}

export interface SidebarLinksSnapshot {
  links: SidebarLink[];
}

/** How often the sidebar asks which bots are handing work to each other; the same cadence as the team map. */
export const SIDEBAR_LINKS_POLL_MS = 3_000;

function isLink(value: unknown): value is SidebarLink {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.sourceBotId === "string" && typeof row.targetBotId === "string"
    && typeof row.threadId === "string" && typeof row.summary === "string";
}

/** One link per pair: the newest hand-off wins, so two bots show one line rather than a pile of them. */
export function sidebarLinkPairs(links: readonly SidebarLink[]): SidebarLink[] {
  const byPair = new Map<string, SidebarLink>();
  for (const link of links) {
    if (link.sourceBotId === link.targetBotId) continue;
    const key = [link.sourceBotId, link.targetBotId].sort().join(":");
    if (!byPair.has(key)) byPair.set(key, link);
  }
  return [...byPair.values()];
}

/** The open hand-offs between visible bots, refreshed while the sidebar is on screen. A failed read keeps the last links, so
 * one missed poll does not make the lines blink out. */
export function useSidebarLinks(enabled: boolean): SidebarLink[] {
  const [links, setLinks] = useState<SidebarLink[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const read = async (background: boolean) => {
      try {
        const answer = await api<SidebarLinksSnapshot>("/api/sidebar-links", background ? { background, signal: abort.signal } : { signal: abort.signal });
        if (!stopped && answer && Array.isArray(answer.links)) setLinks(answer.links.filter(isLink));
      } catch {
        // The sidebar lines are a quiet hint: a refused or missed read leaves the previous ones until the next poll.
      }
    };
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await read(true);
        schedule();
      }, SIDEBAR_LINKS_POLL_MS);
    };
    void read(false).finally(schedule);
    return () => {
      stopped = true;
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled]);
  return links;
}
