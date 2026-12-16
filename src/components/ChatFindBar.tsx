import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { landOnSearchHit } from "@/lib/focus-message";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import { useMessageSearch } from "@/hooks/use-message-search";
import { useShowThreads } from "@/lib/thread-preferences";
import { api } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";

export function ChatFindBar({ threadId, onClose, inForkPanel = false }: { threadId: string; onClose: () => void; inForkPanel?: boolean }) {
  const storeRef = useStoreRef();
  const dispatch = storeRef.dispatch;
  const showThreads = useShowThreads();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const { hits, loading, failed, retry } = useMessageSearch(query.trim(), 100, 180, threadId);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const land = (next: number) => {
    const hit = hits[next];
    if (!hit) return;
    setIndex(next);
    const currentState = storeRef.state();
    const panel = currentState.forkPanel;
    const landing = inForkPanel
      ? (async () => {
        if (panel?.threadId !== hit.threadId) throw new Error(t("chat.find.unavailable"));
        if (panel.kind === "bot" && !hit.onActivePath) {
          const branch = await api(`/api/bots/${panel.ownerId}/active-branch`, {
            method: "POST",
            body: JSON.stringify({ messageId: hit.messageId, threadId: hit.threadId }),
          });
          if (branch?.activeLeafId) dispatch({ type: "forkPanelActive", threadId: hit.threadId, activeLeafId: branch.activeLeafId });
        }
        dispatch({ type: "focusMessage", threadId: hit.threadId, messageId: hit.messageId,
          matchText: hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength) });
      })()
      : landOnSearchHit(hit, currentState, dispatch, showThreads);
    void landing.catch((error) =>
      dispatch({ type: "error", message: error instanceof Error ? error.message : t("chat.find.unavailable") }),
    );
  };
  const move = (delta: number) => {
    if (!hits.length) return;
    land((index + delta + hits.length) % hits.length);
  };

  useEffect(() => {
    if (hits[0]) land(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits]);

  return (
    <div className="w-full px-2 sm:px-5 pb-2">
      <div className="flex items-center gap-1.5 rounded-xl border border-hairline/50 bg-panel px-2 py-1.5 shadow-sm focus-within:border-focus">
        <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <input
          ref={inputRef}
          dir="auto"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (failed) retry();
              else move(event.shiftKey ? -1 : 1);
            }
          }}
          placeholder={t("chat.find.placeholder")}
          aria-label={t("chat.find.placeholder")}
          className="min-w-0 flex-1 bg-transparent px-1 text-[13px] text-ink outline-none placeholder:text-ink-tertiary"
        />
        {failed ? (
          <>
            <span className="sr-only" role="status">{t("chat.find.failed")}</span>
            <button type="button" title={t("chat.find.failed")} onClick={() => { retry(); inputRef.current?.focus(); }} className="ui-button ui-button-sm">
              {t("chat.retry")}
            </button>
          </>
        ) : (
          <span role="status" className="max-w-[32%] truncate text-end text-[12px] tabular-nums text-ink-secondary">
            {loading
              ? t("chat.find.searching")
              : query.trim()
                ? hits.length
                  ? t("chat.find.position", { index: index + 1, count: hits.length })
                  : t("chat.find.noResults")
                : ""}
          </span>
        )}
        <button
          type="button"
          onClick={() => move(-1)}
          disabled={!hits.length}
          aria-label={t("chat.find.previous")}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
        >
          <ChevronUp size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => move(1)}
          disabled={!hits.length}
          aria-label={t("chat.find.next")}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("chat.find.close")}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
