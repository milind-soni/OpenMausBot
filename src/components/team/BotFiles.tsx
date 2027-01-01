import { useMemo, useState, type ReactNode } from "react";

import { t } from "@/lib/i18n";
import { usePageOpener } from "@/lib/page-open";
import { shortPath } from "@/lib/short-path";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { useOpenWorkingFolder } from "@/lib/working-folder";
import { openBotThread, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { AttachedFileChip } from "../AttachmentPreview";
import { AllBotsLibrary } from "../bot-panel/AllBotsLibrary";
import { allLibraryItems, libraryItems } from "../bot-panel/library-items";
import { LibraryThumbnail } from "../bot-panel/LibraryThumbnail";
import { useBotLibrary } from "../bot-panel/use-bot-library";
import { useWorkingFolder } from "../bot-settings/AccessSection";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, ROW_BUTTON, ROW_VALUE, RowGroup, RowNote, StillRow } from "./PanelRows";

const SHOWN = 20;
const fileName = (path: string) => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
/** A file in the look of a row: its picture or type, its name, and what can be done with it. */
const FILE_ROW = "-ms-px w-full max-w-none sm:max-w-none min-h-11 rounded-xl border-0 bg-transparent text-[15px] leading-5 hover:bg-ink/[0.045]";

export function useMadeByBot(bot: Bot) {
  const remote = useBotLibrary(bot), local = useMemo(() => libraryItems(bot), [bot]);
  return useMemo(() => allLibraryItems(bot, local, remote), [bot, local, remote]);
}

function FirstRows({ label, rows }: { label: string; rows: ReactNode[] }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  return <RowGroup label={label}>{all ? rows : rows.slice(0, SHOWN)}{!all && rows.length > SHOWN && <PanelRow label={t("botPanel.library.showAll")} opens={false} onClick={() => setAll(true)} />}</RowGroup>;
}

function Folder({ bot }: { bot: Bot }) {
  const { save, saving, error } = useWorkingFolder(bot);
  const opening = useOpenWorkingFolder(bot);
  return (
    <RowGroup label={t("computer.files.folder")} data-bot-group="folder">
      <StillRow label={shortPath(bot.cwd!, undefined)}>
        {opening.shown && (
          <button type="button" data-bot-action="open-folder" title={bot.cwd} disabled={opening.opening} onClick={() => void opening.open()} className={ROW_BUTTON}>{t("botPanel.files.openFolder")}</button>
        )}
        <button type="button" disabled={saving} onClick={() => void save(null)} className={ROW_BUTTON}>{t("botPanel.files.ownFolder")}</button>
      </StillRow>
      {(opening.problem || error) && <RowNote wrong>{opening.problem || error}</RowNote>}
    </RowGroup>
  );
}

export function FilesPage({ bot, reach }: BotPageContext) {
  const dispatch = useStoreDispatch(), openPage = usePageOpener(), phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const { pages, apps, shared, unshared } = useMadeByBot(bot);
  const bots = useStoreSelector((state) => state.bots), listed = bots.filter((each) => !each.hidden);
  const [everyBot, setEveryBot] = useState(false);
  const showInChat = (threadId: string, messageId: string) => {
    if (threadId !== bot.threadId) openBotThread(dispatch, bot, threadId, false);
    dispatch({ type: "focusMessage", threadId, messageId });
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
  return (
    <>
      <FirstRows label={t("botPanel.library.pages")} rows={pages.map((page) => <PanelRow key={page.url} label={page.title} onClick={() => openPage(page.url)} />)} />
      <FirstRows label={t("botPanel.library.apps")} rows={apps.map((app) => <PanelRow key={`${app.threadId}:${app.messageId}`} label={app.title} onClick={() => showInChat(app.threadId, app.messageId)} />)} />
      <FirstRows label={t("botPanel.library.files")} rows={[
        ...shared.map((item) => {
          const message = { threadId: item.threadId, messageId: item.messageId };
          return <AttachedFileChip key={`${item.threadId}:${item.messageId}:${item.file.path}`} file={item.file} message={message} linked={item.file.linked} className={FILE_ROW} icon={<LibraryThumbnail file={item.file} message={message} />} />;
        }),
        ...unshared.map((path) => <StillRow key={path} label={fileName(path)}><span className={ROW_VALUE}>{t("computer.files.notShared")}</span></StillRow>),
      ]} />
      {reach.admin && bot.cwd && <Folder bot={bot} />}
      {listed.length > 1 && <PanelRow data-bot-action="all-bots" label={t("botPanel.library.allBots")} onClick={() => setEveryBot(true)} />}
      {everyBot && <AllBotsLibrary bots={listed} onClose={() => setEveryBot(false)} />}
    </>
  );
}
