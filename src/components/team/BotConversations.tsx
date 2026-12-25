import { useState } from "react";
import { Check, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import type { Bot, Task } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { formatUpdatedAt, stampClock, threadRecency, threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { openTabId } from "../thread-tabs";
import { ROW_VALUE } from "./BotRow";
import { botConversations, conversationKind, conversationName } from "./conversations";
import { COLUMN_ROW, FIELD } from "./look";

const SEARCH_FROM = 11;

/** Every conversation with the bot this person can open: the ones its chat's menu lists, then the rest. */
export function BotConversations({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase(), open = openTabId(bot);
  const all = botConversations(bot).map((task) => {
    const everyone = conversationKind(bot, task) === "everyone";
    return { task, label: everyone ? t("task.sharedChat") : conversationName(task), others: everyone || task.shared === true };
  });
  const shown = all.filter(({ label }) => label.toLowerCase().includes(wanted));
  const go = (task: Task) => {
    if (task.threadId !== open) dispatch({ type: "switchTask", botId: bot.id, threadId: task.threadId });
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
  return (
    <>
      {all.length >= SEARCH_FROM && (
        <input type="search" value={query} dir={query ? "auto" : undefined} onChange={(event) => setQuery(event.target.value)} aria-label={t("botPanel.conversations.search")} placeholder={t("botPanel.conversations.search")}
          onKeyDown={(event) => { if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); } }}
          className={cn(FIELD, "mx-[9px] mb-3 w-[calc(100%-18px)]")} />
      )}
      <ul>
        {shown.map(({ task, label, others }) => {
          const at = threadRecency(task), stamp = stampClock(at, now), current = task.threadId === open;
          return (
            <li key={task.threadId}>
              <button type="button" data-conversation={task.threadId} aria-current={current || undefined} title={label} onClick={() => go(task)} className={COLUMN_ROW}>
                {others && <Users size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
                <span dir="auto" className="min-w-0 flex-1 truncate">{label}</span>
                {current ? <Check size={16} aria-hidden="true" className="shrink-0" />
                  : at > 0 && <time dateTime={new Date(at).toISOString()} className={cn(ROW_VALUE, "text-[13px]")}>{stamp === undefined ? formatUpdatedAt(at) : threadUpdatedLabel(at, stamp)}</time>}
              </button>
            </li>
          );
        })}
      </ul>
      {shown.length === 0 && <p className="px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("task.noMatch", { query: query.trim() })}</p>}
    </>
  );
}
