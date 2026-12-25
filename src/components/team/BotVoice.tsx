import { callCapabilityHelp } from "@/lib/call-capability";
import { effectiveCallMode, setCallMode, useCallMode, type CallMode } from "@/lib/call-mode";
import { t } from "@/lib/i18n";
import { requestNotificationPermission } from "@/lib/notify";
import { missingListenKey, speechBridge } from "@/lib/speech";
import { useStoreSelector } from "@/state/store-select";
import type { ReplyStyle } from "../../../shared/reply-style";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import type { BotPageContext } from "./BotPanelHome";
import { ChoiceRows, RowGroup, SwitchRow, type Choice } from "./BotRow";

export function VoicePage({ bot, derived }: BotPageContext) {
  const { capabilities, ready } = useDesktopCapabilities(), config = useStoreSelector((state) => state.config);
  const listens = !ready || capabilities.dictation.available, mode = effectiveCallMode(useCallMode(), { turnsCanRun: listens, canLive: true });
  const missing = listens ? undefined : callCapabilityHelp(capabilities, Boolean(speechBridge(config)?.speechStart), missingListenKey(capabilities, config))?.label;
  const styles: Choice<ReplyStyle>[] = [
    { value: "default", label: t("botSettings.replyStyle.default"), line: t("botPanel.voice.full") },
    { value: "conversational", label: t("botSettings.replyStyle.conversational"), line: t("botPanel.voice.short") },
  ];
  const calls: Choice<CallMode>[] = [
    { value: "turns", label: t("call.mode.turns"), line: missing ?? t("botPanel.voice.turns"), disabled: !listens },
    { value: "live", label: t("call.mode.live"), line: t("botPanel.voice.live") },
  ];
  const notify = () => {
    if (!bot.notifications) void requestNotificationPermission();
    derived.patch({ notifications: !bot.notifications });
  };
  return (
    <>
      <RowGroup label={t("botSettings.replyStyle.title")}>
        <ChoiceRows data-bot-choices="reply" name={t("botSettings.replyStyle.title")} value={bot.replyStyle ?? "default"} choices={styles} onChoose={(replyStyle) => derived.patch({ replyStyle })} />
      </RowGroup>
      <RowGroup label={t("botPanel.voice.calls")}>
        <ChoiceRows data-bot-choices="calls" name={t("botPanel.voice.calls")} value={mode} choices={calls} onChoose={setCallMode} />
      </RowGroup>
      <SwitchRow data-bot-item="notifications" label={t("voice.notifications.title")} checked={bot.notifications} onChange={notify} />
    </>
  );
}
