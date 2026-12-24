import { useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { useCopyFeedback } from "@/lib/copy-text";
import { botUnreadThreadIds, markBotRead } from "@/lib/folder-read";
import { useShowThreads } from "@/lib/thread-preferences";
import { api, type Bot } from "@/state/store";
import { announceArchiveNotice, archivableInstead, archiveBotWithNotice } from "../bot-archive";
import { moveBotsToSection } from "../bot-sections";
import { currentArchivableBot, type BotConfirmKind } from "../Sidebar";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useStoreRef } from "@/state/store-ref";

export function useBotActions(bot: Bot) {
  const state = useStoreSelector((s) => ({ deletingBots: s.deletingBots }), sameFields), store = useStoreRef(), dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const [confirm, setConfirm] = useState<BotConfirmKind | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const readInFlight = useRef(false);
  const copy = useCopyFeedback(bot.threadId);

  const visibleBotCount = useStoreSelector((s) => s.bots.filter((candidate) => !candidate.hidden).length);
  const archiveHint = bot.chiefOfStaff
    ? t("sidebar.bot.archiveBlockedChief")
    : visibleBotCount <= 1
      ? t("sidebar.bot.archiveBlockedLast")
      : undefined;

  const togglePin = () => dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } });
  const duplicate = () => dispatch({ type: "duplicateBot", botId: bot.id });

  const markAllRead = async () => {
    if (readInFlight.current) return;
    readInFlight.current = true;
    setReading(true);
    setReadError(null);
    try {
      await markBotRead(bot, api, (updated) => dispatch({ type: "botPatched", bot: updated }));
    } catch (error) {
      const guidance = t("sidebar.bot.markAllReadFailed");
      setReadError(error instanceof Error ? `${guidance} ${error.message}` : guidance);
    } finally {
      readInFlight.current = false;
      setReading(false);
    }
  };

  // The sidebar's own archive path: its corner notice says "Archived" with Undo, or why it failed. The delete dialog's
  // Archive instead may also archive a Chief of Staff, which the menu's Archive never does.
  const archive = async (id: string, archivable = currentArchivableBot) => {
    const { bots, selectedId } = store.state();
    const current = archivable(bots, id);
    if (!current) return;
    await archiveBotWithNotice(current, {
      bots,
      selectedId,
      dispatch,
      showThreads,
      notify: (notice) => {
        // With no sidebar on screen (the calendar), a failure still has to be said somewhere.
        if (!announceArchiveNotice(notice) && notice?.error) dispatch({ type: "error", message: notice.text });
      },
    });
  };

  const requestArchive = () => {
    // Archiving is undone from the sidebar's notice, so it asks nothing first.
    if (!currentArchivableBot(store.state().bots, bot.id)) return;
    dispatch({ type: "toggleSettings", open: false });
    void archive(bot.id);
  };

  const confirmed = () => {
    const kind = confirm;
    setConfirm(null);
    if (!kind) return;
    dispatch({ type: "toggleSettings", open: false });
    if (kind === "archive") void archive(bot.id);
    else dispatch({ type: "deleteBot", botId: bot.id });
  };

  const archiveInstead = (other: Pick<Bot, "id">) => {
    setConfirm(null);
    dispatch({ type: "toggleSettings", open: false });
    void archive(other.id, archivableInstead);
  };

  const moveToTeam = (section: string) => {
    if ((bot.section?.trim() ?? "") !== section) moveBotsToSection(dispatch, [bot.id], section);
  };

  return {
    togglePin,
    duplicate,
    copyId: copy.copy,
    copyState: copy.state,
    markAllRead: () => void markAllRead(),
    reading,
    readError,
    hasUnread: botUnreadThreadIds(bot).length > 0,
    archiveBlocked: archiveHint !== undefined,
    archiveHint,
    requestArchive,
    requestDelete: () => setConfirm("delete"),
    confirm,
    cancelConfirm: () => setConfirm(null),
    confirmed,
    archiveInstead,
    deleting: state.deletingBots[bot.id] === true,
    moveToTeam,
  };
}
