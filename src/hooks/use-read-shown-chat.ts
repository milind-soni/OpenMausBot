import { useEffect, useRef } from "react";
import { shownChatIsUnread } from "@/lib/shown-chat-unread";
import { useSplitScreenStore } from "@/lib/split-screen-store";
import { markVisibleForkPanelRead, shownChatHeldUnread } from "@/state/read-visible";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSource } from "@/state/store-select";

/** Replies that reached the shown chat while the window was in the background stay unread; once the window has focus
 * again, that chat is read through `select`, which also puts the "New" divider above them and keeps a thread or fork
 * open beside it. A chat the person marked unread stays so when nothing newer reached it. */
export function useReadShownChatOnFocus(finderOpen = false): void {
  const store = useStoreRef(), { getState } = useStoreSource();
  const covered = useRef(finderOpen);
  const latest = useRef({ store, getState });
  latest.current = { store, getState };
  useEffect(() => {
    const readShownChat = () => {
      // Not `store.state()`, which is the state last drawn: a link may just have opened another chat as the Skills window closed.
      const state = latest.current.getState();
      const { selectedId, newChat } = state;
      if (!state.skillsFinder && !useSplitScreenStore.getState().isActive()) {
        if (selectedId && newChat?.botId !== selectedId && shownChatIsUnread(state) && !shownChatHeldUnread(state)) {
          latest.current.store.dispatch({ type: "select", id: selectedId, keepPanel: true });
        }
        markVisibleForkPanelRead(state, true);
      }
    };
    if (covered.current && !finderOpen && document.hasFocus()) readShownChat();
    covered.current = finderOpen;
    window.addEventListener("focus", readShownChat);
    return () => window.removeEventListener("focus", readShownChat);
  }, [finderOpen]);
}
