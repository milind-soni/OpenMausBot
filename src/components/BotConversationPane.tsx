import { PanelLeft, X } from "lucide-react";
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { setConversationsDismissed, useConversationListFit, useConversationsDismissed } from "@/lib/bot-conversations-pane";
import { activeLocale, t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { saveFeature, useFeature } from "@/lib/use-feature";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { openBotThread, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { isArchived, mainThreadFirst, orderedThreadList, SidebarThreadRow, stampClock, threadRecency, threadRowActions, useRelativeNow } from "./SidebarThreadRow";

/** Left slot of the main chat header: brings back the bot's dismissed conversation list beside any Advanced controls. */
export function ChatHeaderStart({ botId, simple, style, children }: { botId: string; simple: boolean; style?: CSSProperties; children?: ReactNode }) {
  const botTwoPane = useFeature("botTwoPane");
  const dismissed = useConversationsDismissed();
  const fit = useConversationListFit();
  const showReopen = botTwoPane && dismissed && fit && !isPlaceId(botId);
  if (!showReopen && !children) return null;
  if (!showReopen) return children;
  const button = (
    <button
      type="button"
      data-open-conversations
      style={children ? undefined : style}
      onClick={() => setConversationsDismissed(false)}
      aria-label={t("chat.openConversations")}
      title={t("chat.openConversations")}
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:text-ink",
        simple ? cn(ELEVATED_FLOAT, ELEVATED_HOVER) : "transition-colors duration-[120ms] hover:bg-ink/[0.06] active:bg-ink/[0.08] motion-reduce:transition-none",
      )}
    >
      <PanelLeft size={16} aria-hidden="true" />
    </button>
  );
  return children ? <div className="flex min-w-0 items-center gap-2" style={style}>{button}{children}</div> : button;
}

/** A bot's conversations in a list beside its chat, as a room shows its threads. A row moves the chat to that
 * conversation; its menu opens one beside the chat that is already open. `blankChat`: the chat shows the bot's blank
 * new chat, which stands in for the conversation the bot still has open. `onDismiss`: the person closed the list
 * without changing the place's setting, so whoever lays the list out takes it off screen. */
export function BotConversationPane({ bot, blankChat = false, onDismiss }: { bot: Bot; blankChat?: boolean; onDismiss: () => void }) {
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const [error, setError] = useState("");
  const [hiding, setHiding] = useState(false);
  const ownerOrAdmin = useOwnerOrAdmin();
  const actions = useMemo(() => threadRowActions(bot.id, dispatch), [bot.id, dispatch]);
  const tasks = mainThreadFirst(orderedThreadList((bot.tasks ?? [{ threadId: bot.threadId, title: t("task.newShort"), createdAt: 0 }])
    .filter((task) => !task.routineRunId && (task.threadId === bot.threadId || (!isArchived(task) && !task.closedBy)))), bot.mainThreadId);
  const hide = async () => {
    if (hiding) return;
    // Only an owner or admin may change the place's setting: for anyone else, or while that is still being looked up,
    // the list goes for this person, and comes back with the next load.
    if (ownerOrAdmin !== true) { onDismiss(); return; }
    setHiding(true);
    setError("");
    try {
      dispatch({ type: "configStatus", config: await saveFeature("botTwoPane", false) });
    } catch {
      setError(t("settings.features.error"));
    } finally {
      setHiding(false);
    }
  };
  return (
    <aside data-bot-conversations={bot.id} aria-label={t("chat.conversationsList")}
      className="flex h-full w-[280px] shrink-0 flex-col border-e-[0.5px] border-edge bg-panel">
      <header className="flex h-9 shrink-0 items-center gap-2 ps-4 pe-2">
        <h2 className="min-w-0 flex-1 truncate text-[13px] leading-[18px] text-ink-secondary">{t("chat.conversationsList")}</h2>
        <button type="button" className="ui-icon-button shrink-0 text-ink-secondary" aria-label={t("chat.hideConversations")} title={t("chat.hideConversations")}
          disabled={hiding} onClick={() => void hide()}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      {error && <p role="alert" className="px-4 pb-2 text-[12px] leading-4 text-danger">{error}</p>}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {tasks.map((task) => (
          <SidebarThreadRow key={task.threadId} task={task} ownerId={bot.id} current={!blankChat && task.threadId === bot.threadId}
            main={task.threadId === bot.mainThreadId} folders={bot.projects} now={stampClock(threadRecency(task), now)} locale={activeLocale()}
            onSelect={(row) => { if (row.threadId !== bot.threadId) openBotThread(dispatch, bot, row.threadId, false); else if (blankChat) dispatch({ type: "select", id: bot.id }); }} {...actions} />
        ))}
      </div>
    </aside>
  );
}
