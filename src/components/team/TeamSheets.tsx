import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { openTeamSheet, useTeamSheet } from "@/lib/team-sheets";
import { api, openBot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ArchivedBotsPanel } from "../ArchivedBotsPanel";
import { onArchiveNotice, type ArchiveNotice } from "../bot-archive";
import { ImportDialog } from "../lazy-screens";
import { CreateGroupDialog, ShareConversationSheet, ShareSheet } from "../lazy-views";

const close = () => openTeamSheet(null);

/** The dialogs a team's screens open, and the corner notice that offers Undo; the app mounts it once. */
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
      setNotice({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };
  const restoreBot = notice?.restoreBot, undo = notice?.undo ?? (restoreBot ? () => void restore(restoreBot) : undefined);
  const about = sheet && "botId" in sheet ? bots.find((bot) => bot.id === sheet.botId) : undefined;
  return (
    <>
      {about && sheet?.kind === "share" && <ShareSheet key={about.id} bot={about} onClose={close} />}
      {about && sheet?.kind === "conversation" && <ShareConversationSheet key={sheet.threadId} bot={about} threadId={sheet.threadId} onClose={close} />}
      {sheet?.kind === "group" && <CreateGroupDialog onClose={close} />}
      {sheet?.kind === "archived" && <ArchivedBotsPanel bots={bots.filter((bot) => bot.hidden && !bot.movedTo)} onClose={close} onRestored={(text) => setNotice({ error: false, text })} />}
      {importUrl !== null && <ImportDialog initialUrl={importUrl || undefined} onClose={() => setImportUrl(null)} onAdded={(text) => { setImportUrl(null); setNotice({ error: false, text }); }} />}
      {notice && createPortal(
        <div role="status" className={cn("popover-surface fixed bottom-4 left-1/2 z-[60] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-full border border-hairline/50 bg-menu py-2 ps-4 pe-2 text-[14px] leading-5 shadow-lg", notice.error ? "text-danger" : "text-ink", !undo && "pe-4")}>
          <span className="min-w-0 truncate">{notice.text}</span>
          {undo && <button type="button" onClick={() => { setNotice(null); undo(); }} className="ui-button ui-button-sm shrink-0 rounded-full">{t("common.undo")}</button>}
        </div>, document.body,
      )}
    </>
  );
}
