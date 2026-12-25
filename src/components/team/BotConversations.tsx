import { useState } from "react";
import { Check, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import type { Bot, Task } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ownChatStarted } from "@/state/team-chats";
import { sideOfThread, teamsBot, teamThreadOf } from "@/state/team-side";
import { formatUpdatedAt, stampClock, threadRecency, threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { openTabId } from "../thread-tabs";
import { chatMenuPlaces, conversationName } from "./ChatMenu";
import { COLUMN_ROW, ROW_VALUE } from "./BotRow";
import { FIELD } from "./look";

const SEARCH_FROM = 11;

/** Every conversation this person has with the bot, the newest first: the ones the chat's menu lists, then the rest,
 * closed and put away ones too. */
export function ownConversations(bot: Bot): Task[] {
  const open = openTabId(bot), team = teamsBot(bot), sharedId = teamThreadOf(bot);
  const mine = (task: Task) => sideOfThread(bot, task.threadId) === "me" || (ownChatStarted(task.threadId) && !task.sharedChat) || (!team && task.threadId === sharedId);
  const listed = (task: Task) => task.threadId === open
    || (!task.routineRunId && (Boolean(bot.defaultBot) || Boolean(task.openedBy) || threadRecency(task) > task.createdAt));
  return (bot.tasks ?? []).filter((task) => mine(task) && listed(task)).sort((a, b) => threadRecency(b) - threadRecency(a));
}

/** Whether there is a conversation the chat's menu does not list. */
export function hasOlderConversations(bot: Bot): boolean {
  const open = openTabId(bot), listed = new Set(chatMenuPlaces(bot).own.map((task) => task.threadId));
  return ownConversations(bot).some((task) => task.threadId !== open && !listed.has(task.threadId));
}

export function BotConversations({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const [query, setQuery] = useState("");
  const own = ownConversations(bot), wanted = query.trim().toLowerCase(), open = openTabId(bot);
  const sharedId = teamsBot(bot) ? teamThreadOf(bot) : null, shared = bot.tasks?.find((task) => task.threadId === sharedId);
  const all = [...own.map((task) => ({ task, label: conversationName(task), others: task.shared === true })), ...(shared ? [{ task: shared, label: t("task.sharedChat"), others: true }] : [])];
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
