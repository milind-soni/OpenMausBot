// The bots' exchanges and self-subthreads for the person's request: a line over the message box while they work; an ended one leaves it.
import { use, useState } from "react";
import { ArrowLeftRight, Square } from "lucide-react";
import { BotAvatar, InitialsAvatar } from "./Avatar";
import { ELEVATED_FLOAT, ELEVATED_TINT } from "./elevated";
import { OpenExchangeContext } from "./HandoffExchange";
import { exchangeEnded, type BotExchangeEntry } from "@/lib/bot-exchanges";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { BotExchangesContext } from "@/lib/use-bot-exchanges";
import { formatDuration } from "@/lib/usage-trace";
import { ApiError } from "@/state/api";
import { openThread, type Bot } from "@/state/store";
import { useOptionalStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";

const MAX_VISIBLE = 3;

const took = (entry: BotExchangeEntry, now = Date.now()) =>
  formatDuration(Math.max(1, Math.round(((entry.finishedAt ?? now) - entry.createdAt) / 1_000)) * 1_000);

function lineState(entry: BotExchangeEntry): string {
  if (entry.state === "asking") return t("chat.botExchange.asking");
  return entry.state === "needs-you" ? t("chat.botExchange.needsYou") : t("chat.botExchange.working");
}

export function BotExchangeLine() {
  const { exchanges: all } = use(BotExchangesContext);
  const open = use(OpenExchangeContext);
  const store = useOptionalStoreRef();
  const showThreads = useShowThreads();
  const bots = useStoreSelector((state) => state.bots);
  const [expanded, setExpanded] = useState(false);
  const exchanges = all
    .filter((entry) => !exchangeEnded(entry.state))
    .sort((a, b) => Number(b.state === "needs-you") - Number(a.state === "needs-you") || a.createdAt - b.createdAt);
  if (!open || !exchanges.length) return null;
  const collapsible = exchanges.length > MAX_VISIBLE;
  const visible = expanded || !collapsible ? exchanges : exchanges.slice(0, MAX_VISIBLE);
  const hidden = exchanges.length - visible.length;
  const botOf = (id: string | undefined) => id ? bots.find((candidate) => candidate.id === id) : undefined;
  const toggleButton = collapsible ? (
    <button
      type="button"
      data-bot-exchange-toggle
      aria-expanded={expanded}
      onClick={() => setExpanded((openNow) => !openNow)}
      className={cn(
        "pointer-events-auto flex h-8 shrink-0 items-center rounded-full px-3 text-[13px] leading-[18px] font-medium text-ink-secondary hover:text-ink",
        ELEVATED_FLOAT, ELEVATED_TINT,
      )}
    >
      {expanded ? t("chat.showLess") : t("chat.run.more", { count: hidden })}
    </button>
  ) : null;
  return (
    <div
      role="status"
      data-bot-exchange-line
      data-expanded={expanded && collapsible ? "true" : undefined}
      className="pointer-events-none mx-5 mb-2 flex justify-center"
    >
      <div
        className={cn(
          "flex max-w-full items-center gap-2",
          expanded && collapsible ? "flex-wrap justify-center" : "flex-nowrap",
        )}
      >
        <div
          data-bot-exchange-track
          onWheel={(event) => {
            const row = event.currentTarget;
            if (event.ctrlKey || event.deltaX || row.scrollWidth <= row.clientWidth) return;
            const before = row.scrollLeft;
            row.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? row.clientWidth : 1);
            if (row.scrollLeft !== before) event.stopPropagation();
          }}
          className={cn(
            "pointer-events-auto flex min-w-0 items-center gap-2",
            expanded && collapsible
              ? "flex-wrap justify-center"
              : "flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          )}
        >
          {visible.map((entry) => {
            const state = lineState(entry);
            if (entry.kind === "self") {
              const bot = botOf(entry.bot.botId);
              const title = entry.title ?? entry.bot.name;
              const label = t("chat.openThread", { title });
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-bot-exchange={entry.id}
                  data-exchange-kind="self"
                  data-state={entry.state}
                  aria-label={`${label} · ${state}`}
                  title={`${title} · ${state}`}
                  onClick={() => {
                    if (store) openThread(store.dispatch, { botId: entry.bot.botId, threadId: entry.threadId }, store.state(), showThreads);
                  }}
                  className={cn("pointer-events-auto flex h-8 shrink-0 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-1.5 pe-3 text-[13px] leading-[18px] text-ink",
                    ELEVATED_FLOAT, ELEVATED_TINT)}
                >
                  <Face bot={bot} name={entry.bot.name} />
                  <span dir="auto" className="min-w-0 max-w-[200px] truncate font-medium">{title}</span>
                  <span aria-hidden="true" className="shrink-0 text-ink-tertiary">·</span>
                  <span className={cn("shrink-0 tabular-nums", entry.state === "needs-you" ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
                </button>
              );
            }
            const asker = botOf(entry.asker.botId), helper = botOf(entry.helper.botId);
            const label = t("chat.botExchange.open", { asker: entry.asker.name, helper: entry.helper.name });
            return (
              <button
                key={entry.id}
                type="button"
                data-bot-exchange={entry.id}
                data-exchange-kind="handoff"
                data-state={entry.state}
                aria-label={`${label} · ${state}`}
                title={`${entry.asker.name} ⇄ ${entry.helper.name} · ${state}`}
                onClick={() => open({
                  id: entry.id, threadId: entry.threadId,
                  asker: { botId: entry.asker.botId ?? "", name: entry.asker.name, color: asker?.color },
                  helper: { botId: entry.helper.botId, name: entry.helper.name, color: helper?.color },
                })}
                className={cn("pointer-events-auto flex h-8 shrink-0 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-1.5 pe-3 text-[13px] leading-[18px] text-ink",
                  ELEVATED_FLOAT, ELEVATED_TINT)}
              >
                <Face bot={asker} name={entry.asker.name} />
                <span dir="auto" className="min-w-0 max-w-[160px] truncate font-medium">{entry.asker.name}</span>
                <ArrowLeftRight size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
                <Face bot={helper} name={entry.helper.name} />
                <span dir="auto" className="min-w-0 max-w-[160px] truncate font-medium">{entry.helper.name}</span>
                <span aria-hidden="true" className="shrink-0 text-ink-tertiary">·</span>
                <span className={cn("shrink-0 tabular-nums", entry.state === "needs-you" ? "font-medium text-ink" : "text-ink-secondary")}>{state}</span>
              </button>
            );
          })}
        </div>
        {toggleButton}
      </div>
    </div>
  );
}

function Face({ bot, name }: { bot: Bot | undefined; name: string }) {
  if (bot) return <BotAvatar bot={bot} state="happy" size={20} animated={false} />;
  return <InitialsAvatar initials={name.slice(0, 1).toUpperCase()} size={20} />;
}

function statusText(entry: BotExchangeEntry): string {
  const names = entry.kind === "handoff"
    ? { asker: entry.asker.name, helper: entry.helper.name }
    : { asker: entry.bot.name, helper: entry.title ?? entry.bot.name };
  switch (entry.state) {
    case "asking": return t("chat.botExchange.status.asking", names);
    case "working": return t("chat.botExchange.status.working", names);
    case "needs-you": return t("chat.botExchange.status.needsYou", names);
    case "answered": return t("chat.botExchange.status.answered", { ...names, duration: took(entry) });
    case "stopped": return t("chat.botExchange.status.stopped", { duration: took(entry) });
    case "expired": return t("chat.botExchange.status.expired", { duration: took(entry) });
    case "failed": return t("chat.botExchange.status.failed", names);
  }
}

/** Under an opened exchange: how it stands, and Stop while the helper still works on it. */
export function BotExchangeStatus({ id }: { id: string }) {
  const { exchanges, stop } = use(BotExchangesContext);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entry = exchanges.find((candidate) => candidate.id === id);
  if (!entry) return null;
  const stoppable = !exchangeEnded(entry.state);
  const stopNow = async () => {
    setStopping(true);
    setError(null);
    try {
      await stop(entry.id);
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0;
      setError(status === 403 ? t("chat.botExchange.notYours") : status === 404 ? t("chat.botExchange.gone") : t("chat.botExchange.stopFailed"));
    } finally {
      setStopping(false);
    }
  };
  return (
    <div data-bot-exchange-status={entry.state} className="chat-column mx-auto flex w-full items-center gap-3 px-4 pb-4 pt-2">
      <div className="min-w-0 flex-1">
        <p role="status" dir="auto" className="truncate text-[13px] leading-[18px] text-ink-secondary" title={statusText(entry)}>{statusText(entry)}</p>
        {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      </div>
      {stoppable && (
        <button type="button" data-bot-exchange-stop onClick={stopNow} disabled={stopping}
          className="ui-button ui-button-pill shrink-0">
          <Square size={12} aria-hidden="true" className="fill-current" />
          {stopping ? t("chat.botExchange.stopping") : t("chat.stop")}
        </button>
      )}
    </div>
  );
}
