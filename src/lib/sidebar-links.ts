import { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "@/state/api";
import type { PlaceKey } from "../../shared/place-ids";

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

/** Rewrites linked bot addresses (`link-<peer>-<bot>`) to the row id (`cloud:<bot>`, `computer:<bot>`, `s<peer>:<bot>`)
 * the sidebar draws for that bot, leaving other ids unchanged. */
export function resolveSidebarLinks(links: readonly SidebarLink[], addressToRowId: ReadonlyMap<string, string>): SidebarLink[] {
  if (addressToRowId.size === 0) return [...links];
  return links.map((link) => {
    const sourceBotId = addressToRowId.get(link.sourceBotId) ?? link.sourceBotId;
    const targetBotId = addressToRowId.get(link.targetBotId) ?? link.targetBotId;
    return sourceBotId === link.sourceBotId && targetBotId === link.targetBotId ? link : { ...link, sourceBotId, targetBotId };
  });
}

/** One link per pair: the newest hand-off wins, so two bots show one line rather than a pile of them. */
export function sidebarLinkPairs(links: readonly SidebarLink[]): SidebarLink[] {
  const byPair = new Map<string, SidebarLink>();
  for (const link of links) {
    if (link.sourceBotId === link.targetBotId) continue;
    const key = [link.sourceBotId, link.targetBotId].sort().join("\u0000");
    if (!byPair.has(key)) byPair.set(key, link);
  }
  return [...byPair.values()];
}

/** The open hand-offs between visible bots, refreshed while the sidebar is on screen. When a bot of another place is
 * open in place (`activePlace`), its place's open hand-offs are polled in the background too so hand-offs on that place
 * draw between its rows. A failed read keeps the last local links, so one missed poll does not make the lines blink out. */
export function useSidebarLinks(enabled: boolean, activePlace: PlaceKey | null = null): SidebarLink[] {
  const [localLinks, setLocalLinks] = useState<SidebarLink[]>([]);
  const [placeLinks, setPlaceLinks] = useState<SidebarLink[]>([]);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const read = async (background: boolean) => {
      try {
        const answer = await api<SidebarLinksSnapshot>("/api/sidebar-links", background ? { background, signal: abort.signal } : { signal: abort.signal });
        if (!stopped && answer && Array.isArray(answer.links)) setLocalLinks(answer.links.filter(isLink));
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

  useEffect(() => {
    setPlaceLinks([]);
    if (!enabled || !activePlace) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let missingCount = 0;
    const path = `/api/places/${activePlace}/sidebar-links`;
    const read = async () => {
      try {
        const answer = await api<SidebarLinksSnapshot>(path, { background: true, signal: abort.signal });
        missingCount = 0;
        if (!stopped && answer && Array.isArray(answer.links)) setPlaceLinks(answer.links.filter(isLink));
      } catch (error) {
        if (stopped) return;
        if (error instanceof ApiError && error.status === 404) {
          missingCount += 1;
          setPlaceLinks([]);
          // An older place without /api/sidebar-links answers 404 repeatedly; stop after one retry (which also covers
          // the moment before main has registered the opened bot).
          if (missingCount >= 2) stopped = true;
        }
      }
    };
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await read();
        schedule();
      }, SIDEBAR_LINKS_POLL_MS);
    };
    void read().finally(schedule);
    return () => {
      stopped = true;
      abort.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, activePlace]);

  return useMemo(() => (placeLinks.length ? [...localLinks, ...placeLinks] : localLinks), [localLinks, placeLinks]);
}
