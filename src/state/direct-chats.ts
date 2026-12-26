import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { listenLiveFrames } from "@/lib/live-events";
import { showDirectNotification } from "@/lib/notify";
import { nameFromEmail } from "../../shared/bot-owner";
import type { DirectChat } from "../../shared/direct-messages";
import { api } from "./api";
import { StoreRefContext, type StoreRef } from "./store-ref-context";
import { currentTeamPeople } from "./team-people";

export const DIRECT_PATH = "/api/team/direct";

/** Runs `refresh` now, and again whenever a direct message or the team's people may have changed, while the page shows.
 * `always`: now, and on a message, whether it shows or not. */
export function useDirectUpdates(refresh: () => void, always = false): void {
  useEffect(() => {
    const load = () => { if (!document.hidden) refresh(); };
    const now = always ? refresh : load;
    const stop = listenLiveFrames({
      onFrame: (frame) => {
        if (frame.kind === "team.direct") now();
        else if (frame.kind === "hello" || frame.kind === "team.people") load();
      },
      onMissedFrames: load,
    });
    now();
    document.addEventListener("visibilitychange", load);
    window.addEventListener("focus", load);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener("focus", load);
    };
  }, [refresh, always]);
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

type Heard = ReadonlyMap<string, number>;

/** Has the system say what colleagues wrote since `heard`, except in the chat the person is looking at. */
function sayNews(news: readonly DirectChat[], heard: Heard, { state, dispatch }: StoreRef): void {
  const { activeView, pluginsOpen, skillsFinder, directPeer } = state(), covered = pluginsOpen || Boolean(skillsFinder);
  for (const { email, at, unread, last } of news) {
    if (!unread || !last || last.mine || at <= (heard.get(email) ?? 0)) continue;
    const from = currentTeamPeople()?.people.find((person) => person.email === email) ?? { email, name: nameFromEmail(email) };
    showDirectNotification(from, last.text, activeView === "direct" && !covered && directPeer === email, () => dispatch({ type: "showDirect", peer: email }));
  }
}

/** Keeps those conversations read while `on`, and tells the person of a new message; the app mounts it once. A failed read
 * keeps what was there. True once the first read is over. */
export function useDirectChatsLoader(on: boolean): boolean {
  const store = useContext(StoreRefContext);
  const latest = useRef(0), heard = useRef<Heard | null>(null), [read, setRead] = useState(false);
  const load = useCallback(() => {
    if (!on) return;
    const request = ++latest.current;
    void api<{ chats?: DirectChat[] }>(DIRECT_PATH, { background: true })
      .then((answer) => {
        if (request !== latest.current || !Array.isArray(answer.chats)) return;
        const before = heard.current;
        heard.current = new Map(answer.chats.map((chat) => [chat.email, chat.at]));
        setDirectChats(answer.chats);
        if (before && store) sayNews(answer.chats, before, store);
      })
      .catch(() => {})
      .finally(() => setRead(true));
  }, [on, store]);
  useDirectUpdates(load, true);
  useEffect(() => {
    if (on) return;
    latest.current++;
    heard.current = null;
    if (chats.length) setDirectChats(NONE);
  }, [on]);
  return read;
}
