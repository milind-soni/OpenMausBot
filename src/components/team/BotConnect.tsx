import { useEffect, useState } from "react";

import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { api, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { BOT_API_KEY_PLACEHOLDER, botApiCurl } from "../../../shared/bot-api";
import { callsLine, useBotApi, type BotApiView } from "../bot-settings/BotApiCard";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, RowNote, SwitchRow } from "./PanelRows";

const useWebhookCount = (bot: Bot) => useStoreSelector((state) => state.webhooks.filter((webhook) => webhook.botId === bot.id).length);

/** Whether something outside already talks to the bot: only then does a team see the page for it here. */
export function useConnected(bot: Bot, asks: boolean): boolean {
  const webhooks = useWebhookCount(bot), [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!asks) return;
    let live = true;
    api<BotApiView>(`/api/bots/${bot.id}/bot-api`, { background: true }).then((view) => { if (live) setEnabled(view.enabled === true); }, () => {});
    return () => { live = false; };
  }, [bot.id, asks]);
  return webhooks > 0 || enabled;
}

export function ConnectPage({ bot }: BotPageContext) {
  const dispatch = useStoreDispatch(), webhooks = useWebhookCount(bot);
  const { view, freshKey, confirmingNewKey, setConfirmingNewKey, busy, error, toggle, newKey, actAsOwner } = useBotApi(bot);
  const command = view ? botApiCurl(view.url, freshKey ?? BOT_API_KEY_PLACEHOLDER) : "", { state: copied, copy } = useCopyFeedback(command);
  if (!view && !error) return null;
  const manages = view?.canManage === true && !view.tenantBound;
  return (
    <>
      <div className="flex flex-col">
        {view && <SwitchRow data-bot-item="api" label={t("botApi.switch")} line={view.enabled ? callsLine(view) : undefined} checked={view.enabled} disabled={!manages || busy} onChange={() => void toggle()} />}
        {view?.enabled && (view.mayActAsOwner || view.actsAsOwner) && <SwitchRow label={t("botApi.asOwner")} checked={view.actsAsOwner === true} disabled={busy || !manages} onChange={() => void actAsOwner()} />}
        {view?.enabled && !view.tenantBound && <>
          <code data-bot-api-command="" className="mx-[9px] my-1.5 whitespace-pre-wrap break-all font-mono text-[13px] leading-5 text-ink-secondary">{command}</code>
          {freshKey && <RowNote>{t("botPanel.connect.keyOnce")}</RowNote>}
          <PanelRow data-bot-action="copy-api" label={t(copied === "copied" ? "botApi.copied" : copied === "failed" ? "botApi.copyFailed" : "botPanel.connect.copy")} opens={false} onClick={copy} />
          {manages && !confirmingNewKey && <PanelRow data-bot-action="new-key" label={t("botApi.newKey")} opens={false} disabled={busy} onClick={() => setConfirmingNewKey(true)} />}
          {confirmingNewKey && <><RowNote>{t("botPanel.connect.newKey")}</RowNote><PanelRow data-bot-action="replace-key" label={t("botApi.replace")} danger opens={false} disabled={busy} onClick={() => void newKey()} /><PanelRow label={t("common.cancel")} opens={false} onClick={() => setConfirmingNewKey(false)} /></>}
        </>}
        {error && <RowNote wrong>{error}</RowNote>}
      </div>
      {webhooks > 0 && <PanelRow data-bot-action="webhooks" label={t("botPanel.page.webhooks")} value={webhooks} onClick={() => dispatch({ type: "showRoutines", view: "list" })} />}
    </>
  );
}
