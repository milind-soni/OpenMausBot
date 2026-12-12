import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { landOnSearchHit } from "@/lib/focus-message";
import { t } from "@/lib/i18n";
import { imeComposing } from "@/lib/send-key";
import type { SearchHit } from "@/lib/search-hit";
import { useShowThreads } from "@/lib/thread-preferences";
import { api } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";

export function ChatFindBar({ threadId, onClose, inForkPanel = false }: { threadId: string; onClose: () => void; inForkPanel?: boolean }) {
  const storeRef = useStoreRef();
  const dispatch = storeRef.dispatch;
  const showThreads = useShowThreads();
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const requestRef = useRef(0);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const close = () => {
    onClose();
    if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus({ preventScroll: true });
  };

  useEffect(() => {
    const trimmed = query.trim();
    const request = ++requestRef.current;
    setFailed(false);
    if (!trimmed) {
      setHits([]);
      setIndex(0);
      setLoading(false);
      return;
    }
    setHits([]);
    setIndex(0);
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api(`/api/search?q=${encodeURIComponent(trimmed)}&limit=100&threadId=${encodeURIComponent(threadId)}`)
        .then((body) => {
          if (request !== requestRef.current) return;
          setHits(Array.isArray(body?.hits) ? body.hits : []);
          setIndex(0);
        })
        .catch(() => {
          if (request !== requestRef.current) return;
          setHits([]);
          setFailed(true);
        })
        .finally(() => {
          if (request === requestRef.current) setLoading(false);
        });
    }, 180);
    return () => { window.clearTimeout(timer); requestRef.current++; };
  }, [query, threadId, retry]);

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
    if (loading || !hits.length) return;
    land((index + delta + hits.length) % hits.length);
  };

  useEffect(() => {
    if (hits[0]) land(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits]);

  return (
    <div className="w-full px-3 pb-2 sm:px-5" onKeyDown={(event) => {
      if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-hairline bg-panel p-1 focus-within:border-focus">
        <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-2 ps-2">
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
                close();
              } else if (event.key === "Enter") {
                event.preventDefault();
                move(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder={t("chat.find.placeholder")}
            aria-label={t("chat.find.placeholder")}
            className="h-8 min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary"
          />
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          <span role="status" aria-atomic="true" className="min-w-[58px] px-1 text-end text-[12px] tabular-nums text-ink-secondary">
            {loading
              ? t("chat.find.searching")
              : query.trim() && !failed
                ? hits.length
                  ? t("chat.find.position", { index: index + 1, count: hits.length })
                  : t("chat.find.noResults")
                : ""}
          </span>
          <button
            type="button"
            onClick={() => move(-1)}
            disabled={loading || !hits.length}
            aria-label={t("chat.find.previous")}
            title={t("chat.find.previous")}
            className="ui-icon-button ui-button-ghost shrink-0 touch:min-h-10 touch:min-w-10"
          >
            <ChevronUp size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => move(1)}
            disabled={loading || !hits.length}
            aria-label={t("chat.find.next")}
            title={t("chat.find.next")}
            className="ui-icon-button ui-button-ghost shrink-0 touch:min-h-10 touch:min-w-10"
          >
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={close}
            aria-label={t("chat.find.close")}
            title={t("chat.find.close")}
            className="ui-icon-button ui-button-ghost shrink-0 touch:min-h-10 touch:min-w-10"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      {failed && <div role="status" className="flex flex-wrap items-center gap-2 px-2 pt-2 text-[13px] text-danger">
        <span>{t("chat.find.failed")}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={() => setRetry((value) => value + 1)}>{t("common.tryAgain")}</button>
      </div>}
    </div>
  );
}
