import { useEffect, useState } from "react";
import { GitBranch, Wrench } from "lucide-react";
import { api, formatTime } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";
import { BotAvatar } from "./Avatar";
import { cn } from "@/lib/cn";
import { MIN_QUERY, type SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { readAheadIntent } from "@/state/use-thread-prefetch";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";

const DEBOUNCE_MS = 250;

export function SearchResults({ query, onLanded }: { query: string; onLanded: () => void }) {
  const bots = useStoreSelector((state) => state.bots);
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const q = query.trim();

  useEffect(() => {
    if (q.length < MIN_QUERY) {
      setHits(null);
      setError(null);
      return;
    }
    setHits(null);
    setError(null);
    let alive = true;
    const t = setTimeout(() => {
      api(`/api/search?q=${encodeURIComponent(q)}&limit=40`)
        .then((r: { hits: SearchHit[] }) => alive && (setHits(r.hits), setError(null)))
        .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, retry]);

  if (q.length < MIN_QUERY) return null;

  const land = async (hit: SearchHit) => {
    try {
      await landOnSearchHit(hit, store.state(), store.dispatch, showThreads);
      onLanded();
    } catch (e) {
      store.dispatch({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div className="mt-2 border-t border-hairline/40 pt-2">
      <div role="status" aria-atomic="true" className="px-3 pb-1 text-[12px] font-medium text-ink-secondary">
        {hits ? t("search.messagesCount", { count: `${hits.length}${hits.length === 40 ? "+" : ""}` }) : t("search.messages")}
      </div>
      {error && <div role="status" className="flex flex-wrap items-center gap-2 px-3 py-2 text-[13px] text-danger">
        <span className="min-w-0 break-words">{t("search.failed", { error })}</span>
        <button type="button" className="ui-button ui-button-sm" onClick={(event) => {
          event.currentTarget.closest("aside")?.querySelector<HTMLInputElement>("[data-sidebar-search]")?.focus();
          setRetry((value) => value + 1);
        }}>{t("common.tryAgain")}</button>
      </div>}
      {!hits && !error && <div role="status" className="px-3 py-3 text-[13px] text-ink-secondary">{t("chat.find.searching")}</div>}
      {hits && hits.length === 0 && !error && <div className="px-3 py-3 text-[13px] text-ink-secondary">{t("search.noMatch", { query: q })}</div>}
      {hits?.map((hit) => {
        const bot = hit.botId ? bots.find((b) => b.id === hit.botId) : undefined;
        const before = hit.snippet.slice(0, hit.matchStart);
        const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
        const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
        return (
          <button
            type="button"
            key={`${hit.threadId}:${hit.messageId}`}
            onClick={() => void land(hit)} {...(hit.botId && !showThreads ? readAheadIntent(hit.botId, hit.threadId) : {})}
            className="flex w-full items-start gap-2.5 rounded-md px-3 py-2 text-start hover:bg-ink/[0.06] focus-visible:bg-ink/[0.06]"
          >
            {bot ? (
              <BotAvatar bot={bot} state="idle" size={26} animated={false} />
            ) : (
              <span className="flex size-[26px] shrink-0 items-center justify-center rounded-full bg-raised text-[11px] text-ink-secondary">#</span>
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-1.5 text-[12px] text-ink-secondary">
                <span title={hit.from ?? hit.name} className="truncate font-medium text-ink">{hit.from ?? hit.name}</span>
                {hit.task ? <span title={hit.task} className="truncate">· {hit.task}</span> : null}
                <span className="ms-auto shrink-0 tabular-nums">{formatTime(hit.at)}</span>
              </span>
              <span dir="auto" className={cn("mt-0.5 line-clamp-2 text-[13px] leading-snug", hit.role === "user" ? "text-ink" : "text-ink-secondary")}>
                {hit.kind === "activity" && <Wrench size={14} aria-hidden="true" className="me-1 inline text-ink-secondary" />}
                {before}
                <mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>
                {after}
              </span>
              {!hit.onActivePath && (
                <span className="mt-0.5 flex items-center gap-1 text-[12px] text-ink-secondary">
                  <GitBranch size={14} aria-hidden="true" /> {t("search.otherVersion")}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
