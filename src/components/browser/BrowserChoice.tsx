import { useState } from "react";
import { api, type Bot, type BotAnnouncement, type BrowserProfile, type ConfigStatus } from "@/state/store";
import { sameFields, useStoreActions, useStoreSelector } from "@/state/store-select";
import { browserProfilesMutation, newBrowserProfileId } from "@/lib/browser-profiles";
import { t } from "@/lib/i18n";
import { Segmented } from "../bot-panel/rows";

type Where = "builtIn" | "myChrome";

/**
 * One click between the built-in browser and the person's own Chrome through MausBot, shown once MausBot is connected
 * (or the bot already uses it). My Chrome puts the bot on the first My Chrome (MausBot) profile, making one if there is
 * none; Built-in puts it back on its own browser.
 */
export function BrowserChoice({ bot }: { bot: Bot }) {
  const state = useStoreSelector((s) => ({ config: s.config, bots: s.bots }), sameFields);
  const { dispatch, flushBotPatches } = useStoreActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = state.bots?.find((candidate) => candidate.id === bot.id) ?? bot;
  const profiles = state.config?.browserProfiles ?? [];
  const mausbot = state.config?.browserEngine?.mausbot;
  const onChrome = profiles.some((profile) => profile.id === current.browserProfile && profile.browser === "mausbot");
  if (!mausbot || (!mausbot.connected && !onChrome)) return null;

  const choose = async (where: Where) => {
    if (busy || (where === "myChrome") === onChrome) return;
    setBusy(true);
    setError("");
    try {
      let profileId: string | null = null;
      if (where === "myChrome") {
        let target: BrowserProfile | undefined = profiles.find((profile) => profile.browser === "mausbot");
        if (!target) {
          target = { id: newBrowserProfileId(), name: t("settings.profiles.myChromeMausBot"), browser: "mausbot" };
          const config: ConfigStatus = await api("/api/config", { method: "PATCH", body: JSON.stringify(browserProfilesMutation(profiles, [...profiles, target])) });
          dispatch({ type: "configStatus", config });
        }
        profileId = target.id;
      }
      // Drain coalesced settings edits first, so an older queued patch cannot put the bot back on its previous browser.
      await flushBotPatches(current.id);
      const result: { bot: BotAnnouncement } = await api(`/api/bots/${encodeURIComponent(current.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ browserProfile: profileId }),
      });
      dispatch({ type: "botPatched", bot: result.bot });
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t("browser.choice.failed"));
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || current.busy === true;
  const tooltip = current.busy ? t("settings.profiles.stopToSwitch") : undefined;
  return (
    <div data-browser-choice={onChrome ? "myChrome" : "builtIn"} className="mb-3 flex flex-col gap-2 rounded-xl bg-card px-3 py-2.5">
      <div className="text-[13px] font-medium text-ink">{t("browser.choice.label", { name: current.name })}</div>
      <Segmented<Where>
        label={t("browser.choice.label", { name: current.name })}
        attr="data-browser-choice-option"
        value={onChrome ? "myChrome" : "builtIn"}
        onChange={(where) => void choose(where)}
        options={[
          { value: "builtIn", label: t("browser.choice.builtIn"), disabled: locked, tooltip },
          { value: "myChrome", label: t("browser.choice.myChrome"), disabled: locked, tooltip },
        ]}
      />
      {!onChrome && <p className="text-[12px] leading-4 text-ink-secondary">{t("browser.choice.connectedHint", { name: current.name })}</p>}
      {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
    </div>
  );
}
