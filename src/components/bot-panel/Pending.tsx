import { Clock, Hourglass } from "lucide-react";
import { useEffect, useState } from "react";

import type { BotPendingItem } from "../../../shared/bot-pending";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { api, openBotThread, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { checkBackWhen } from "../CheckBackLine";
import { ListHeading, panelCardSurfaceCls, RowIcon, rowCls, RowText } from "./rows";

export const PENDING_KINDS = {
  checkBack: { icon: Clock, line: "chat.checkBack.pending" },
  wait: { icon: Hourglass, line: "botPanel.pending.waitUntil" },
} as const;

export function usePending(bot: Bot): { items: BotPendingItem[] | "error"; reload: () => void } {
  const [items, setItems] = useState<BotPendingItem[] | "error">([]);
  const [attempt, setAttempt] = useState(0);
  // bot.busy stays true while any conversation works, so one starting or ending under another needs its own key.
  const working = (bot.tasks ?? []).filter((task) => task.busy || task.activity === "working").map((task) => task.threadId).join();
  useEffect(() => {
    let current = true;
    api<{ items?: BotPendingItem[] }>(`/api/bots/${encodeURIComponent(bot.id)}/pending`, { background: true })
      .then((body) => { if (current) setItems(body.items ?? []); }, () => { if (current) setItems("error"); });
    return () => { current = false; };
  }, [bot.id, bot.busy, working, attempt]);
  return { items, reload: () => setAttempt((n) => n + 1) };
}

export function PendingCard({ bot }: { bot: Bot }) {
  const { items, reload } = usePending(bot);
  const advanced = useAdvancedMode();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const dispatch = useStoreDispatch();
  if (Array.isArray(items) && items.length === 0) return null;
  const title = t("botPanel.pending.title");
  const open = (threadId: string) => {
    if (threadId !== (bot.switchingTo ?? bot.threadId)) openBotThread(dispatch, bot, threadId, false);
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
  return (
    <section data-panel-card="pending" aria-label={title}>
      <ListHeading>{title}</ListHeading>
      <div data-panel-card-surface="" className={cn("py-1", panelCardSurfaceCls(advanced))}>
        {items === "error"
          ? <div role="alert" className="px-3.5 py-2 text-[13px] leading-[1.35] text-danger">
            {t("botPanel.pending.loadError")}{" "}
            <button type="button" data-panel-pending-retry="" className="cursor-pointer text-accent-text hover:underline focus-visible:underline" onClick={reload}>{t("common.tryAgain")}</button>
          </div>
          : items.map((item) => {
            const when = checkBackWhen(item.at);
            const chat = bot.tasks?.find((task) => task.threadId === item.threadId)?.title;
            const kind = PENDING_KINDS[item.kind];
            const detail = [t(kind.line, { when }), chat].filter(Boolean).join(" · ");
            return (
              <button key={`${item.kind}-${item.id}`} type="button" data-panel-pending={item.kind} onClick={() => open(item.threadId)}
                className={cn(rowCls, "min-h-0 w-full py-2 text-start hover:bg-ink/[0.03]")}>
                <RowIcon icon={kind.icon} />
                <RowText title={<span className="block truncate" title={item.text}>{item.text}</span>} hint={<span className="block truncate">{detail}</span>} />
              </button>
            );
          })}
      </div>
    </section>
  );
}
