import { useEffect, useRef, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { notificationAnswerAction } from "@/lib/notification-answer";
import { useShowThreads } from "@/lib/thread-preferences";
import { takeThreadLinkFromLocation } from "@/lib/thread-refs";
import { openThread, type Action, type AppState, type ThreadTarget } from "@/state/store";

type ExternalLinkSource = AppState | { hydrated?: boolean; read: () => AppState };
const readState = (source: ExternalLinkSource): AppState => ("read" in source ? source.read() : source);

export function useExternalChatLinks(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const [link, setLink] = useState<string | null>(null);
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
    setLink(null);
    if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
    if (state.shortcutsOpen) dispatch({ type: "toggleShortcuts", open: false });
    openChatLink(dispatch, link, state, showThreads);
  }, [link, hydrated, source, showThreads, dispatch]);
}

/** A click on a notification main showed brought this page up, maybe a page just loaded for it. */
export function useDesktopNotificationOpens(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const [target, setTarget] = useState<ThreadTarget | null>(null);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => window.ogb?.desktopNotifications?.onOpen(setTarget), []);
  useEffect(() => {
    if (!target || !hydrated) return;
    const state = readState(source);
    setTarget(null);
    openThread(dispatch, target, state, showThreads);
  }, [target, hydrated, source, showThreads, dispatch]);
}

/** A tap on Allow or Deny on a notification main showed: answered here, as the card would be. */
export function useDesktopNotificationAnswers(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const showThreads = useShowThreads();
  const latest = useRef({ source, showThreads });
  latest.current = { source, showThreads };
  useEffect(() => window.ogb?.desktopNotifications?.onAnswer?.((answer) => {
    const openHere = () => { openThread(dispatch, { botId: answer.botId, threadId: answer.threadId }, readState(latest.current.source), latest.current.showThreads); };
    const raise = window.ogb?.desktopNotifications?.unanswered;
    const openCard = () => { if (!raise) return openHere(); void raise(answer.requestId).then((raised) => { if (!raised) openHere(); }, openHere); };
    const action = notificationAnswerAction(answer, openCard);
    if (action) dispatch(action);
  }), [dispatch]);
}
