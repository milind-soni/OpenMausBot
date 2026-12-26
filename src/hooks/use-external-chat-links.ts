import { useEffect, useState } from "react";
import { openChatLink } from "@/components/ThreadRefs";
import { personOfNotice } from "@/lib/notify";
import { useShowThreads } from "@/lib/thread-preferences";
import { parseThreadRefUrl, takeThreadLinkFromLocation } from "@/lib/thread-refs";
import { onceLoaded } from "@/state/left-out-runs";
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
    // The link may name a run the first list left out.
    onceLoaded(dispatch, state, parseThreadRefUrl(link) ?? undefined, () => openChatLink(dispatch, link, readState(source), showThreads));
  }, [link, hydrated, source, showThreads, dispatch]);
}

/** A click on a notification main showed brought this page up, maybe a page just loaded for it. */
export function useDesktopNotificationOpens(source: ExternalLinkSource, dispatch: (action: Action) => void): void {
  const [target, setTarget] = useState<ThreadTarget | null>(null);
  const showThreads = useShowThreads();
  const hydrated = source.hydrated === true;
  useEffect(() => window.ogb?.desktopNotifications?.onOpen(setTarget), []);
  useEffect(() => window.ogb?.desktopNotifications?.onDeny?.(({ threadId, requestId, messageId }) => {
    dispatch({ type: "decideRequest", threadId, requestId, notificationMessageId: messageId, behavior: "deny", message: "Denied by the user." });
  }), [dispatch]);
  useEffect(() => {
    if (!target || !hydrated) return;
    const state = readState(source), person = personOfNotice(target);
    setTarget(null);
    if (person) dispatch({ type: "showDirect", peer: person });
    else openThread(dispatch, target, state, showThreads);
  }, [target, hydrated, source, showThreads, dispatch]);
}
