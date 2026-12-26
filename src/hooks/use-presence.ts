import { useEffect, useRef } from "react";
import { useLanguageChoice } from "@/lib/language-preference";
import { composerKey, duePing, dueTyping, openTarget, presenceBody, shownLanguage } from "@/lib/presence-client";
import { useShowThreads } from "@/lib/thread-preferences";
import { existingThreadTarget } from "@/lib/thread-target";
import { onceLoaded } from "@/state/left-out-runs";
import { openThread } from "@/state/thread-navigation";
import { api, type Action, type AppState } from "@/state/store";

const ACTIVITY = ["focus", "pointerdown", "keydown"] as const;

type PresenceSource = AppState | { hydrated?: boolean; language?: string; read: () => AppState };
const readState = (source: PresenceSource): AppState => ("read" in source ? source.read() : source);

function selection(state: AppState): string {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const threadId = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId;
  return `${state.selectedId}\n${threadId ?? ""}\n${state.newChat?.session ?? ""}`;
}

/** The bot conversation open in front of the person, if one is: none while the bot's blank chat covers it. */
export function openChat(state: Pick<AppState, "bots" | "selectedId" | "newChat">): string | undefined {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  return bot && state.newChat?.botId !== bot.id ? bot.switchingTo ?? bot.threadId : undefined;
}

/** The bot whose blank chat is open in front of the person, if one is. */
export function openBlankChat(state: Pick<AppState, "selectedId" | "newChat">): string | undefined {
  return state.newChat && state.newChat.botId === state.selectedId ? state.newChat.botId : undefined;
}

/** Tells the server the person is here and which chat they have open, and opens the chat the answer names: the brief the
 * Chief posted for this arrival. */
export function usePresence(source: PresenceSource, dispatch: (action: Action) => void): void {
  const showThreads = useShowThreads();
  const lastPing = useRef<number | null>(null);
  const lastTyping = useRef<{ threadId: string; at: number } | null>(null);
  const language = shownLanguage("read" in source ? source.language : source.config?.language, useLanguageChoice());
  const latest = useRef({ source, dispatch, showThreads, language });
  latest.current = { source, dispatch, showThreads, language };
  const sentLanguage = useRef(language);
  const pingNow = useRef<() => void>(() => {});
  useEffect(() => {
    if (!source.hydrated) return;
    const ping = (force = false, typing = false) => {
      const now = Date.now();
      if (!force && !duePing(lastPing.current, now)) return;
      lastPing.current = now;
      const current = readState(latest.current.source);
      const sentFrom = selection(current);
      sentLanguage.current = latest.current.language;
      const chat = openChat(current);
      if (typing && chat) lastTyping.current = { threadId: chat, at: now };
      const body = presenceBody(Intl.DateTimeFormat().resolvedOptions().timeZone, sentLanguage.current, chat, typing);
      void api("/api/presence/active", { method: "POST", body: JSON.stringify(body) }).then((answer) => {
        const wanted = openTarget(answer);
        onceLoaded(latest.current.dispatch, readState(latest.current.source), wanted ?? undefined, () => {
          const live = latest.current;
          const liveState = readState(live.source);
          const target = existingThreadTarget(wanted, liveState);
          if (target && !liveState.newChat && selection(liveState) === sentFrom) openThread(live.dispatch, target, liveState, live.showThreads);
        });
      }, () => {});
    };
    const onActivity = (event: Event) => {
      const current = composerKey(event) ? readState(latest.current.source) : undefined;
      const blank = current ? openBlankChat(current) : undefined;
      if (blank) latest.current.dispatch({ type: "prepareNewChat", botId: blank });
      const chat = current ? openChat(current) : undefined;
      if (chat && dueTyping(lastTyping.current, chat, Date.now())) ping(true, true);
      else ping();
    };
    const onVisible = () => { if (document.visibilityState === "visible") ping(); };
    pingNow.current = () => ping(true);
    onVisible();
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      pingNow.current = () => {};
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [source.hydrated]);
  useEffect(() => {
    if (language !== sentLanguage.current) pingNow.current();
  }, [language]);
}
