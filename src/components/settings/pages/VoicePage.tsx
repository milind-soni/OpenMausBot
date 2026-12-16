import { t } from "@/lib/i18n";
import { LocalVoiceModels } from "../../LocalVoiceModels";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { useSettingsShell } from "../settings-shell";

/** Speech to text on this Mac: the local models every mic in the app, and Show and tell, hear with. */
export function VoicePage() {
  const { ctx } = useSettingsShell();
  return (
    <SettingsGroup label={t("settings.voice.group")} block="voice" description={t("settings.voice.groupLine")}>
      <SettingsRows selectWidth={208}><LocalVoiceModels advanced={ctx.advanced} /></SettingsRows>
    </SettingsGroup>
  );
}
