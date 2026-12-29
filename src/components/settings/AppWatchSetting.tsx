import { useEffect, useState } from "react";

import { t, tFromServer } from "@/lib/i18n";
import { api, ApiError, type ConfigStatus } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { WatchList, WatchRow } from "../../../shared/app-watch";
import { BotAvatar } from "../Avatar";
import { SettingRow, SettingsEmptyRow, SettingsFoldRow, Switch } from "../SettingsPrimitives";

/** More that could be watched than this stand behind a row that opens them. */
const SHOWN_MAX = 3;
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
  /** Why the list could not be read. */
  const [unread, setUnread] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  /** `at`: the row it belongs to; "" is the switch. */
  const [failed, setFailed] = useState<{ at: string; text: string } | null>(null);
  const [more, setMore] = useState(false);
  const on = value === "on";
  useEffect(() => {
    setList(null);
    setUnread(null);
    if (!on) return;
    let gone = false;
    api<WatchList>("/api/app-watch").then((next) => { if (!gone) setList(next); }, (cause) => { if (!gone) setUnread(refusal(cause)); });
    return () => { gone = true; };
  }, [on, attempt]);
  if (value === undefined) return null;

  const send = async (at: string, work: () => Promise<void>) => {
    if (saving) return;
    setSaving(true);
    setFailed(null);
    try {
      await work();
    } catch (cause) {
      // Refused, so the list was out of date; its row may be gone, but not why.
      const next = cause instanceof ApiError && cause.status === 409 ? await api<WatchList>("/api/app-watch").catch(() => null) : null;
      if (next) setList(next);
      setFailed({ at: next && ![...next.watches, ...next.canWatch].some((one) => keyOf(one) === at) ? "" : at, text: refusal(cause) });
    } finally {
      setSaving(false);
    }
  };
  const flip = () => send("", async () => {
    const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ features: { appWatch: on ? "off" : "on" } }) });
    dispatch({ type: "configStatus", config });
  });
  const said = (at: string) => (failed?.at === at ? <p role="alert" className="text-danger">{failed.text}</p> : null);
  const row = (one: WatchRow & { id?: string }) => {
    const { id } = one, bot = bots.find((bot) => bot.id === one.botId), at = keyOf(one);
    if (!bot) return null;
    const press = () => send(at, async () => {
      setList(await api<WatchList>(id ? `/api/app-watch/${id}/stop` : "/api/app-watch",
        id ? { method: "POST" } : { method: "POST", body: JSON.stringify({ botId: one.botId, app: one.app, accountId: one.accountId }) }));
      // Its row is now one of those that may stand folded, and it has the focus.
      if (id) setMore(true);
    });
    return (
      <SettingRow key={at} title={bot.name} leading={<BotAvatar bot={bot} size={32} />} message={said(at)}
        subtitle={t(id ? "settings.features.appWatchOn" : "settings.features.appWatchCan", { account: one.account })}>
        {/* Not disabled meanwhile: that would take the keyboard focus away. */}
        <Switch checked={Boolean(id)} aria-label={t("settings.features.appWatchName", { bot: bot.name, account: one.account })} aria-disabled={saving || undefined} onClick={() => void press()} className="aria-disabled:cursor-wait aria-disabled:opacity-50" />
      </SettingRow>
    );
  };
  const many = (list?.canWatch.length ?? 0) > SHOWN_MAX;
  const problem = unread ?? (list?.unchecked ? t("watch.card.offerUnchecked") : null);
  return (
    <>
      <SettingRow title={t("settings.features.appWatch")} subtitle={t("settings.features.appWatchLine")} message={said("")}>
        <Switch checked={on} aria-label={t("settings.features.appWatch")} disabled={saving} onClick={() => void flip()} className="disabled:cursor-wait disabled:opacity-50" />
      </SettingRow>
      {on && !list && !unread && <SettingsEmptyRow><span role="status">{t("home.loading")}</span></SettingsEmptyRow>}
      {/* One list, so that a row that moves between its parts keeps the keyboard focus. */}
      {on && list && [
        ...list.watches.map(row),
        many && <SettingsFoldRow key="more" id="app-watch-more" title={t(list.watches.length ? "settings.features.appWatchMore" : "settings.features.appWatchFirst")} open={more} onToggle={() => setMore(!more)} />,
        ...(many && !more ? [] : list.canWatch.map(row)),
      ]}
      {on && problem && (
        <SettingsEmptyRow>
          <span className="flex w-full flex-wrap items-center justify-between gap-3">
            <span role="alert" className="min-w-0 flex-1 text-danger">{problem}</span>
            {/* A list read before a Start or Stop is done would show the old one after it. */}
            <button type="button" className="ui-button ui-button-sm aria-disabled:cursor-wait aria-disabled:opacity-50" aria-disabled={saving || undefined} onClick={() => { if (!saving) setAttempt((count) => count + 1); }}>{t("common.tryAgain")}</button>
          </span>
        </SettingsEmptyRow>
      )}
      {on && list && !problem && !list.watches.length && !list.canWatch.length && <SettingsEmptyRow>{t("settings.features.appWatchEmpty")}</SettingsEmptyRow>}
    </>
  );
}
