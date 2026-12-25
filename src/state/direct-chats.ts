import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { listenLiveFrames } from "@/lib/live-events";
import type { DirectChat } from "../../shared/direct-messages";
import { api } from "./api";

export const DIRECT_PATH = "/api/team/direct";

/** Runs `refresh` now, and again whenever a direct message or the team's people may have changed, while the page shows. */
export function useDirectUpdates(refresh: () => void): void {
  useEffect(() => {
    const load = () => { if (!document.hidden) refresh(); };
    const stop = listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "team.direct" || frame.kind === "hello" || frame.kind === "team.people") load(); },
      onMissedFrames: load,
    });
    load();
    document.addEventListener("visibilitychange", load);
    window.addEventListener("focus", load);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener("focus", load);
    };
  }, [refresh]);
}

const NONE: readonly DirectChat[] = [];
let chats = NONE;
const listeners = new Set<() => void>();

export function setDirectChats(next: readonly DirectChat[]): void {
  chats = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const current = () => chats;

export function useDirectChats(): readonly DirectChat[] {
  return useSyncExternalStore(subscribe, current, current);
}

/** Keeps those conversations read while `on`; the app mounts it once. A failed read keeps what was there. True once the
 * first read is over. */
export function useDirectChatsLoader(on: boolean): boolean {
  const latest = useRef(0), [read, setRead] = useState(false);
  const load = useCallback(() => {
    if (!on) return;
    const request = ++latest.current;
    void api<{ chats?: DirectChat[] }>(DIRECT_PATH, { background: true })
      .then((answer) => { if (request === latest.current && Array.isArray(answer.chats)) setDirectChats(answer.chats); })
      .catch(() => {})
      .finally(() => setRead(true));
  }, [on]);
  useDirectUpdates(load);
  useEffect(() => {
    if (on) return;
    latest.current++;
    if (chats.length) setDirectChats(NONE);
  }, [on]);
  return read;
}
