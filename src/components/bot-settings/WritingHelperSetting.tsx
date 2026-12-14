import { helperModelAllowed } from "../../../shared/wire";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import { relayLink } from "@/lib/relay-server";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { Card, SwitchRow } from "../bot-panel/rows";
import { SettingRow, Switch } from "../SettingsPrimitives";

export function WritingHelperSetting({ bot, simple = false }: { bot: Bot; simple?: boolean }) {
  const dispatch = useStoreDispatch();
  const allowed = useOwnerOrAdmin();
  if (allowed !== true || isPlaceId(bot.id) || globalThis.window?.ogb?.remoteClient?.active || relayLink()) return null;

  const title = t("botSettings.writingHelper.title");
  const help = t("botSettings.writingHelper.help");
  const checked = helperModelAllowed(bot);
  const toggle = () => dispatch({ type: "updateBot", botId: bot.id, patch: { helperModel: !checked } });
  if (simple) return <Card><SwitchRow title={title} hint={help} color={bot.color} checked={checked} onChange={toggle} /></Card>;
  return (
    <SettingRow title={title} subtitle={help} className="rounded-xl bg-card py-4">
      <Switch aria-label={title} checked={checked} onClick={toggle} />
    </SettingRow>
  );
}
