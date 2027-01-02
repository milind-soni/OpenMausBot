import { useEffect, useRef } from "react";
import { useUnsentSendsShown } from "@/lib/drafts";
import { reopenUnsentNewChat } from "./new-chat";
import { launchNavigation } from "./read-visible";
import type { Action, AppState } from "./store";
import { botOpensTo, openBot } from "./thread-navigation";

let asked = 0;
/** A click on a notification or a link opened a chat or page. */
export const noteAskedChat = () => { asked += 1; };

/** Once, as the page starts on a bot: puts back the blank chat whose message was never sent, else moves to the
 * conversation the bot opens to. Whose messages those are may be known only later; by then a person who has moved on
 * stays where they are, and so does one whose notification or link opened a chat. */
export function useLaunchChat(state: AppState, showThreads: boolean, dispatch: (action: Action) => void): void {
  const unsentShown = useUnsentSendsShown();
  const askedBefore = useRef(asked);
  const launch = useRef<{ openedOn: string; settled: boolean } | null>(null);
  useEffect(() => {
    if (!state.hydrated || !state.config || launch.current?.settled || asked !== askedBefore.current) return;
    const first = !launch.current;
    if (!first && !unsentShown) return;
    launch.current = { openedOn: launch.current?.openedOn ?? state.selectedId, settled: unsentShown };
    const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
    if (!bot || bot.id !== launch.current.openedOn || state.activeView !== "chat" || state.skillsFinder) return;
    launchNavigation(() => {
      if (!state.newChat && reopenUnsentNewChat(dispatch, bot)) return;
      if (first && botOpensTo(bot, showThreads) !== bot.threadId) openBot(dispatch, bot, showThreads);
    });
  }, [state.hydrated, state.config, state.bots, state.selectedId, state.activeView, state.skillsFinder, state.newChat, showThreads, unsentShown, dispatch]);
}
