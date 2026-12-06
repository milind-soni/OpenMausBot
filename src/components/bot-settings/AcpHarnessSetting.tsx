import { useId } from "react";
import { t } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { useLinkedFieldFocus } from "../bot-panel/panel-link";
import { ChatManagementHelp } from "./ChatManagementHelp";
import { Select } from "../Select";

export function AcpHarnessSetting({ bot, engine }: { bot: Bot; engine?: InstanceInfo }) {
  const id = useId();
  useLinkedFieldFocus(bot.id, "acp-harness", id);
  const dispatch = useStoreDispatch();
  const mode = bot.acpHarness ?? "mausbot";
  if (mode !== "agent" && !engine?.capabilities?.agentHarness) return null;
  const name = engine?.displayName || bot.modelSelection.instanceId;
  return (
    <div data-panel-row="acp-harness" className="flex flex-col items-start gap-1">
      <ChatManagementHelp name={name}>
        <label id={id + "-label"} htmlFor={id} className="text-[13px] font-medium text-ink">{t("botPanel.chatManagement")}</label>
      </ChatManagementHelp>
      <Select id={id} aria-labelledby={id + "-label"} aria-describedby={id + "-hint"} size="sm" className="max-w-full" value={mode} disabled={bot.busy}
        onChange={(event) => dispatch({ type: "updateBot", botId: bot.id, patch: { acpHarness: event.target.value === "agent" ? "agent" : "mausbot" } })}>
        <option value="mausbot">{t("botPanel.chatManagement.shared", { name })}</option>
        <option value="agent">{t("botPanel.chatManagement.agent", { name })}</option>
      </Select>
      <p id={id + "-hint"} className="text-[12px] leading-4 text-ink-tertiary">
        {t(bot.busy ? "botPanel.chatManagement.busy" : "botPanel.chatManagement.hint")}
      </p>
    </div>
  );
}
