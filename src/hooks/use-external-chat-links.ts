import { useEffect, useRef, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { personOfNotice } from "@/lib/notify";
import { useShowThreads } from "@/lib/thread-preferences";
import { parseThreadRefUrl, takeThreadLinkFromLocation } from "@/lib/thread-refs";
import { noteAskedChat } from "@/state/launch-chat";
import { onceLoaded } from "@/state/left-out-runs";
import { openThread, type Action, type AppState, type ThreadTarget } from "@/state/store";

type ExternalLinkSource = AppState | { hydrated?: boolean; read: () => AppState };
const readState = (source: ExternalLinkSource): AppState => ("read" in source ? source.read() : source);

/** Whether nothing lies over the chats any more. The Skills window is asked to make way once for each link or notification:
 * unsaved text keeps it open until the person closes it, and asking at every draw would take the focus back to that text. */
function useWayClear(dismissFinder?: () => void): (state: AppState, wanted: string | ThreadTarget) => boolean {
  const asked = useRef<string | ThreadTarget | null>(null);
  return (state, wanted) => {
    const covered = Boolean(state.skillsFinder && dismissFinder);
    if (covered && asked.current !== wanted) dismissFinder?.();
    asked.current = covered ? wanted : null;
    return !covered;
  };
}

export function useExternalChatLinks(source: ExternalLinkSource, dispatch: (action: Action) => void, dismissFinder?: () => void): void {
  const [link, setLink] = useState<string | null>(null);
  const wayClear = useWayClear(dismissFinder);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => {
    const fromAddress = takeThreadLinkFromLocation();
    if (fromAddress) setLink(fromAddress);
    return window.ogb?.onChatLink?.(setLink);
  }, []);
  useEffect(() => {
    if (!link || !hydrated) return;
    const state = readState(source);
    if (!wayClear(state, link)) return;
    setLink(null);
    if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
    if (state.shortcutsOpen) dispatch({ type: "toggleShortcuts", open: false });
    // The link may name a run the first list left out.
    onceLoaded(dispatch, state, parseThreadRefUrl(link) ?? undefined, () => {
      if (openChatLink(dispatch, link, readState(source), showThreads)) noteAskedChat();
    });
  }, [link, hydrated, source, showThreads, dispatch, dismissFinder]);
}

/** A click on a notification main showed brought this page up, maybe a page just loaded for it. */
export function useDesktopNotificationOpens(source: ExternalLinkSource, dispatch: (action: Action) => void, dismissFinder?: () => void): void {
  const [target, setTarget] = useState<ThreadTarget | null>(null);
  const wayClear = useWayClear(dismissFinder);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => window.ogb?.desktopNotifications?.onOpen(setTarget), []);
  useEffect(() => window.ogb?.desktopNotifications?.onDeny?.(({ threadId, requestId, messageId }) => {
    dispatch({ type: "decideRequest", threadId, requestId, notificationMessageId: messageId, behavior: "deny", message: "Denied by the user." });
  }), [dispatch]);
  useEffect(() => {
    if (!target || !hydrated) return;
    const state = readState(source), person = personOfNotice(target);
    if (!wayClear(state, target)) return;
    setTarget(null);
    if (person) dispatch({ type: "showDirect", peer: person });
    if (person || openThread(dispatch, target, state, showThreads) || state.bots.some((bot) => bot.id === target.botId)) noteAskedChat();
  }, [target, hydrated, source, showThreads, dispatch, dismissFinder]);
}
