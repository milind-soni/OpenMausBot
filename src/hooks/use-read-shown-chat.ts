import { useEffect, useRef } from "react";
import { shownChatIsUnread } from "@/lib/shown-chat-unread";
import { shownChatHeldUnread } from "@/state/read-visible";
import { useStoreRef } from "@/state/store-ref";

/** Replies that reached the shown chat while the window was in the background stay unread; once the window has focus
 * again, that chat is read through `select`, which also puts the "New" divider above them and keeps a thread or fork
 * open beside it. A chat the person marked unread stays so when nothing newer reached it. */
export function useReadShownChatOnFocus(finderOpen = false): void {
  const store = useStoreRef();
  const covered = useRef(finderOpen);
  const latest = useRef(store);
  latest.current = store;
  useEffect(() => {
    const readShownChat = () => {
      const state = latest.current.state();
      const { selectedId, newChat } = state;
      if (!state.skillsFinder && selectedId && newChat?.botId !== selectedId && shownChatIsUnread(state) && !shownChatHeldUnread(state)) {
        latest.current.dispatch({ type: "select", id: selectedId, keepPanel: true });
      }
    };
    if (covered.current && !finderOpen && document.hasFocus()) readShownChat();
    covered.current = finderOpen;
    window.addEventListener("focus", readShownChat);
    return () => window.removeEventListener("focus", readShownChat);
  }, [finderOpen]);
}
