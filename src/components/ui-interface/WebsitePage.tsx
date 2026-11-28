import { useEffect, useState, type FormEvent } from "react";
import { ExternalLink, Pencil, RotateCw } from "lucide-react";

import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api } from "@/state/api";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { websiteUrl } from "../../../shared/website-url";

export function WebsitePage({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const ownerOrAdmin = useOwnerOrAdmin();
  const canEdit = ownerOrAdmin || bot.yourAccess === "edit";
  const url = websiteUrl(bot.uiInterfaceWebsiteUrl);
  const [editing, setEditing] = useState(!url);
  const [draft, setDraft] = useState(url ?? "");
  const [invalid, setInvalid] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [refusedUrl, setRefusedUrl] = useState<string>();

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<{ framing?: string }>(`/api/web-panels/framing?url=${encodeURIComponent(url)}&origin=${encodeURIComponent(window.location.origin)}`, { background: true, signal: controller.signal })
      .then(({ framing }) => setRefusedUrl(framing === "blocked" ? url : undefined), () => undefined);
    return () => controller.abort();
  }, [url, reloads]);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const next = websiteUrl(draft);
    if (!next || new URL(next).origin === window.location.origin) {
      setInvalid(true);
      return;
    }
    dispatch({ type: "updateBot", botId: bot.id, patch: { uiInterfaceWebsiteUrl: next } });
    setInvalid(false);
    setEditing(false);
  };
  const open = () => { if (url) void openExternalLink(url).catch(() => undefined); };

  return (
    <div data-ui-interface-layout="website" className="flex h-full min-h-0 flex-col bg-app">
      {editing || !url ? (
        <div className="flex flex-1 items-center justify-center p-6">
          {canEdit ? (
            <form onSubmit={save} className="flex w-full max-w-md flex-col gap-3">
              <label htmlFor="website-address" className="text-[13px] font-medium text-ink">{t("botPanel.uiInterface.websiteAddress")}</label>
              <input id="website-address" type="url" value={draft} onChange={(event) => { setDraft(event.target.value); setInvalid(false); }} className="h-9 w-full rounded-lg border border-hairline bg-inset px-3 text-[13px] text-ink focus:border-focus" aria-invalid={invalid} aria-describedby="website-help" />
              <p id="website-help" className="text-[13px] text-ink-secondary">{t("botPanel.uiInterface.websiteHelp")}</p>
              {invalid && <p role="alert" className="text-[13px] text-danger">{t("botPanel.uiInterface.websiteInvalid")}</p>}
              <div className="flex gap-2">
                <button type="submit" className="ui-button ui-button-primary">{t("common.save")}</button>
                {url && <button type="button" className="ui-button" onClick={() => { setDraft(url); setEditing(false); setInvalid(false); }}>{t("common.cancel")}</button>}
              </div>
            </form>
          ) : <p className="text-[13px] text-ink-secondary">{t("botPanel.uiInterface.websiteAdd")}</p>}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 px-4 py-2">
            <span className="min-w-0 flex-1 truncate text-[13px] text-ink-secondary">{new URL(url).host}</span>
            {canEdit && <button type="button" className="ui-icon-button" aria-label={t("botPanel.uiInterface.websiteEdit")} title={t("botPanel.uiInterface.websiteEdit")} onClick={() => { setDraft(url); setEditing(true); }}><Pencil size={16} aria-hidden="true" /></button>}
            <button type="button" className="ui-icon-button" aria-label={t("webPanels.page.reload")} title={t("webPanels.page.reload")} onClick={() => setReloads((n) => n + 1)}><RotateCw size={16} aria-hidden="true" /></button>
            <button type="button" className="ui-button" onClick={open}><ExternalLink size={14} aria-hidden="true" />{t("webPanels.page.openInBrowser")}</button>
          </div>
          {refusedUrl === url || new URL(url).origin === window.location.origin ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-[14px] font-medium text-ink">{t("webPanels.page.cantEmbed")}</p>
              <p className="text-[13px] text-ink-secondary">{t("webPanels.page.cantEmbedBody")}</p>
              <button type="button" className="ui-button ui-button-primary" onClick={open}>{t("webPanels.page.openInBrowser")}</button>
            </div>
          ) : <iframe key={`${url}:${reloads}`} src={url} title={t("botPanel.uiInterface.website")} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'" className="min-h-0 w-full flex-1 border-0 bg-app" />}
        </>
      )}
    </div>
  );
}
