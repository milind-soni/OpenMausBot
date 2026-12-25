import { X } from "lucide-react";

import { simpleApprovalName } from "@/lib/approval-mode-options";
import { grantDetails } from "@/lib/always-allowed";
import { t } from "@/lib/i18n";
import { threadApprovalModes } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { ApprovalMode } from "../../../shared/approval-mode";
import { grantLabel } from "../GrantDetails";
import type { BotPageContext } from "./BotPanelHome";
import { ChoiceRows, ROW_BUTTON, RowGroup, StillRow } from "./PanelRows";

/** Whether the bot asks before it acts, in the panel's words; a level only Advanced sets keeps its own. */
export const approvalWords = (mode: ApprovalMode): string =>
  mode === "ask" ? t("botPanel.approvals.ask") : mode === "full" ? t("botPanel.approvals.never") : simpleApprovalName(mode);

export function ApprovalsPage({ bot, derived }: BotPageContext) {
  const dispatch = useStoreDispatch(), instances = useStoreSelector((state) => state.instances), hosted = useStoreSelector((state) => state.config?.hostedWorkspace === true);
  const mode = derived.approvalMode, allowed = bot.alwaysAllow ?? [];
  const chats = threadApprovalModes(bot), everywhere = !chats.includes("custom");
  const ids = instances.map((instance) => instance.instanceId), aiName = (id: string) => instances.find((instance) => instance.instanceId === id)?.displayName;
  // Custom holds rules written on the owner's computer, and the server lets only that app leave it, a conversation's too.
  const offered: ApprovalMode[] = mode === "custom" ? ["custom"] : ["ask", ...(hosted && mode !== "full" ? [] : ["full" as const]), ...(mode === "ask" || mode === "full" ? [] : [mode])];
  return (
    <>
      <ChoiceRows data-bot-choices="approval" name={t("botSettings.simple.beforeActs", { name: bot.name })} value={mode} choices={offered.map((value) => ({ value, label: approvalWords(value) }))} again={mode === "ask" && everywhere && chats.some((each) => each !== "ask")}
        onChoose={(approvalMode) => dispatch({ type: "updateBot", botId: bot.id, patch: { approvalMode, ...(everywhere ? { applyToAllThreads: true } : {}) } })} />
      {allowed.length > 0 && (
        <RowGroup label={t("botAccess.always.title")} data-bot-group="always">
          {allowed.map((entry) => {
            const grant = grantDetails(entry, ids);
            return (
              <StillRow key={entry} label={grant.title} line={grant.kind === "tool" ? `${grant.server} · ${aiName(grant.instance) ?? grant.instance}` : undefined}>
                <button type="button" aria-label={t("botAccess.always.remove", { entry: grantLabel(entry, aiName, ids) })} onClick={() => derived.patch({ alwaysAllow: allowed.filter((key) => key !== entry) })} className={ROW_BUTTON}><X size={16} aria-hidden="true" /></button>
              </StillRow>
            );
          })}
        </RowGroup>
      )}
    </>
  );
}
