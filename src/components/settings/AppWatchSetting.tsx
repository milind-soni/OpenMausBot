import { Play, Square } from "lucide-react";
import { useEffect, useState } from "react";

import { t, tFromServer } from "@/lib/i18n";
import { api, ApiError, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { WatchList, WatchRow } from "../../../shared/app-watch";
import { BotAvatar } from "../Avatar";
import { SettingRow, SettingsEmptyRow, Switch } from "../SettingsPrimitives";

const keyOf = (row: WatchRow) => `${row.botId} ${row.app} ${row.accountId}`;

/** Why the server refused, in this app's language: a watch's lines are the server's own `watch.card.*` strings. */
function refusal(cause: unknown): string {
  if (!(cause instanceof Error)) return t("settings.features.error");
  const { errorKey, errorParams } = (cause instanceof ApiError ? cause.body : undefined) ?? {};
  return typeof errorKey === "string" && errorKey.startsWith("watch.card.") ? tFromServer(errorKey, cause.message, errorParams as Record<string, string> | undefined) : cause.message;
}

/** Whether bots may watch apps, and under it who watches what; shown where the server lists the switch. */
export function AppWatchSetting() {
  const value = useStoreSelector((s) => s.config?.features?.appWatch);
  const bots = useStoreSelector((s) => s.bots);
  const dispatch = useStoreDispatch();
  const [list, setList] = useState<WatchList | null>(null);
  const [saving, setSaving] = useState(false);
  /** `at`: the row it belongs to; "" is the switch. */
  const [failed, setFailed] = useState<{ at: string; text: string } | null>(null);
  const on = value === "on";
  useEffect(() => {
    setList(null);
    if (!on) return;
    let gone = false;
    api<WatchList>("/api/app-watch").then((next) => { if (!gone) setList(next); }, (cause) => { if (!gone) setFailed({ at: "", text: refusal(cause) }); });
    return () => { gone = true; };
  }, [on]);
  if (value === undefined) return null;

  const send = async (at: string, work: () => Promise<void>) => {
    if (saving) return;
    setSaving(true);
    setFailed(null);
    try {
      await work();
    } catch (cause) {
      setFailed({ at, text: refusal(cause) });
    } finally {
      setSaving(false);
    }
  };
  const flip = () => send("", async () => {
    const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ features: { appWatch: on ? "off" : "on" } }) });
    dispatch({ type: "configStatus", config });
  });
  const said = (at: string) => (failed?.at === at ? <p role="alert" className="text-danger">{failed.text}</p> : null);
  const row = (one: WatchRow, id?: string) => {
    const bot = bots.find((bot) => bot.id === one.botId), at = keyOf(one);
    if (!bot) return null;
    const label = t(id ? "settings.features.appWatchStop" : "settings.features.appWatchStart", { bot: bot.name, account: one.account }), Icon = id ? Square : Play;
    const press = () => send(at, async () => setList(await api<WatchList>(id ? `/api/app-watch/${id}/stop` : "/api/app-watch",
      id ? { method: "POST" } : { method: "POST", body: JSON.stringify({ botId: one.botId, app: one.app, accountId: one.accountId }) })));
    return (
      <SettingRow key={at} title={bot.name} leading={<BotAvatar bot={bot} size={32} />} message={said(at)}
        subtitle={t(id ? "settings.features.appWatchOn" : "settings.features.appWatchCan", { account: one.account })}>
        <button type="button" className="ui-icon-button ui-button-ghost shrink-0 touch:min-h-10 touch:min-w-10" aria-label={label} title={label} disabled={saving} onClick={() => void press()}><Icon size={16} aria-hidden="true" /></button>
      </SettingRow>
    );
  };
  return (
    <>
      <SettingRow title={t("settings.features.appWatch")} subtitle={t("settings.features.appWatchLine")} message={said("")}>
        <Switch checked={on} aria-label={t("settings.features.appWatch")} disabled={saving} onClick={() => void flip()} className="disabled:cursor-wait disabled:opacity-50" />
      </SettingRow>
      {on && list && (
        <>
          {list.watches.map((one) => row(one, one.id))}
          {list.canWatch.map((one) => row(one))}
          {!list.watches.length && !list.canWatch.length && <SettingsEmptyRow>{t("settings.features.appWatchEmpty")}</SettingsEmptyRow>}
        </>
      )}
    </>
  );
}
