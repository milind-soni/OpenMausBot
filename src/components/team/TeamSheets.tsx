import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { openTeamSheet, useTeamSheet } from "@/lib/team-sheets";
import { api, openBot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { onArchiveNotice, type ArchiveNotice } from "../bot-archive";
import { ImportDialog, lazyScreen } from "../lazy-screens";
import { CreateGroupDialog, ShareConversationSheet, ShareSheet } from "../lazy-views";
import { DeleteForGood } from "./DeleteSheet";
import { DIALOG_SECONDARY } from "./look";
import { failureOf } from "./TeamPageRow";

const ArchivedBotsSheet = lazyScreen("ArchivedBotsSheet", async () => (await import("./ArchivedBotsSheet")).ArchivedBotsSheet);
const close = () => openTeamSheet(null);
const wordsOf = ({ text, cause }: ArchiveNotice) => (cause === undefined ? text : failureOf(cause, t("teamFiles.error.failed"), () => {}).text);

export function TeamSheets() {
  const sheet = useTeamSheet();
  const dispatch = useStoreDispatch();
  const bots = useStoreSelector((state) => state.bots);
  const [notice, setNotice] = useState<ArchiveNotice | null>(null);
  const [importUrl, setImportUrl] = useState<string | null>(null);
  useEffect(() => onArchiveNotice(setNotice), []);
  useEffect(() => window.ogb?.onPackageInstall?.(setImportUrl), []);
  useEffect(() => close, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const restore = async (bot: { id: string; name: string }) => {
    try {
      const response = await api(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ hidden: false }) });
      dispatch({ type: "botPatched", bot: response.bot });
      openBot(dispatch, response.bot, false);
      setNotice({ error: false, text: t("sidebar.archived.restored", { name: bot.name }) });
    } catch (cause) {
      setNotice({ error: true, text: String(cause), cause });
    }
  };
  const restoreBot = notice?.restoreBot, undo = notice?.undo ?? (restoreBot ? () => void restore(restoreBot) : undefined);
  const about = sheet && "botId" in sheet ? bots.find((bot) => bot.id === sheet.botId) : undefined;
  return (
    <>
      {about && sheet?.kind === "share" && <ShareSheet key={about.id} bot={about} onClose={close} />}
      {about && sheet?.kind === "conversation" && <ShareConversationSheet key={sheet.threadId} bot={about} threadId={sheet.threadId} onClose={close} />}
      {sheet?.kind === "group" && <CreateGroupDialog onClose={close} />}
      {sheet?.kind === "archived" && <ArchivedBotsSheet bots={bots.filter((bot) => bot.hidden && !bot.movedTo)} onRestore={restore} onClose={close} />}
      {sheet?.kind === "delete" && <DeleteForGood key={sheet.id} id={sheet.id} onClose={close} />}
      {importUrl !== null && <ImportDialog initialUrl={importUrl || undefined} onClose={() => setImportUrl(null)} onAdded={(text) => { setImportUrl(null); setNotice({ error: false, text }); }} />}
      {notice && createPortal(
        <div role="status" className={cn("popover-surface fixed bottom-[calc(4.25rem_+_env(safe-area-inset-bottom,0px))] left-1/2 z-[60] flex min-h-11 max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-full border border-hairline/50 bg-menu py-1.5 ps-4 text-[15px] leading-5 shadow-lg", notice.error ? "text-danger" : "text-ink", undo ? "pe-1.5" : "pe-4")}>
          <span className="min-w-0 truncate">{wordsOf(notice)}</span>
          {undo && <button type="button" onClick={() => { setNotice(null); undo(); }} className={DIALOG_SECONDARY}>{t("common.undo")}</button>}
        </div>, document.body,
      )}
    </>
  );
}
