import { useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { voiceModelName } from "./LocalVoiceModels";
import { SIMPLE_CARD, SettingsGroup, SettingsTag } from "./SettingsPrimitives";
import { whoDoesWhat, type AiJob, type AiJobRow, type WhoDoesWhatInput } from "./who-does-what";

const JOB: Record<AiJob, LocaleKey> = {
  chat: "settings.ai.who.chat", routing: "settings.ai.who.routing", calls: "settings.ai.who.calls", dictation: "settings.ai.who.dictation",
  readAloud: "settings.ai.who.readAloud", images: "settings.ai.who.images", video: "settings.ai.who.video",
};
const SCOPE: Partial<Record<AiJobRow["scope"], LocaleKey>> = { bot: "settings.ai.who.perBot", device: "settings.ai.who.thisComputer" };
const STATE: Record<Exclude<AiJobRow["state"], "ready">, LocaleKey> = { auto: "settings.ai.who.auto", off: "settings.ai.who.off", notSet: "settings.ai.notSetUp" };

/** The speech-to-text model this computer hears with: undefined where the app can't ask (a browser). */
function useLocalVoice(): string | null | undefined {
  const bridge = window.ogb?.pointAndAsk?.voice;
  const [name, setName] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge("state").then((state) => {
      if (cancelled) return;
      const inUse = state?.available ? state.models.find((model) => model.id === state.inUse) : undefined;
      setName(inUse ? voiceModelName(inUse.id) : null);
    }, () => {});
    return () => { cancelled = true; };
  }, [bridge]);
  return name;
}

const CELL = "px-4 py-2.5 align-top text-[13px] leading-[18px]";

/** One table of every AI job: the provider and exact model that does it, read from the settings that choose them. */
export function WhoDoesWhat() {
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances }), sameFields);
  const botFacts = useStoreSelector((s) => JSON.stringify(s.bots.map(({ name, modelSelection, voice, liveOverride }) => ({ name, modelSelection, voice, liveOverride }))));
  const bots = useMemo(() => JSON.parse(botFacts) as WhoDoesWhatInput["bots"], [botFacts]);
  const localVoice = useLocalVoice();
  const rows = whoDoesWhat({ config: state.config, instances: state.instances, bots, localVoice });
  const list = (names: string[]) => new Intl.ListFormat(activeLocale(), { type: "conjunction" }).format(names);
  return (
    <SettingsGroup label={t("settings.ai.who.title")} description={t("settings.ai.who.line")} block="who-does-what">
      <div data-settings-rows="" className={cn(SIMPLE_CARD, "overflow-hidden")}>
        <table data-who-does-what="" className="w-full table-fixed border-collapse text-start">
          <thead>
            <tr className="text-[12px] leading-4 text-ink-secondary">
              <th scope="col" className="w-[34%] px-4 pb-1.5 pt-3 text-start font-medium">{t("settings.ai.who.job")}</th>
              <th scope="col" className="w-[30%] px-4 pb-1.5 pt-3 text-start font-medium">{t("settings.ai.who.provider")}</th>
              <th scope="col" className="px-4 pb-1.5 pt-3 text-start font-medium">{t("settings.ai.who.model")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const scope = SCOPE[row.scope];
              const provider = row.state === "ready" ? row.provider : t(STATE[row.state]);
              const model = row.state === "ready" ? row.model ?? t("settings.ai.who.default") : row.state === "auto" ? t("settings.ai.who.auto") : "";
              const others = row.overrides.length ? t("settings.ai.who.overrides", { names: list(row.overrides) }) : "";
              return (
                <tr key={row.job} data-who-job={row.job} data-who-state={row.state} className="border-t-[0.5px] border-[var(--settings-edge,var(--color-hairline))]">
                  <th scope="row" className={cn(CELL, "text-start font-normal text-ink")}>
                    <div className="break-words">{t(JOB[row.job])}</div>
                    {scope && <div className="mt-0.5 whitespace-nowrap"><SettingsTag>{t(scope)}</SettingsTag></div>}
                  </th>
                  <td className={cn(CELL, row.state === "ready" ? "text-ink" : "text-ink-secondary")}>
                    <div className="truncate" title={provider ?? undefined}>{provider}</div>
                    {others && <div data-who-overrides="" className="mt-0.5 line-clamp-2 break-words text-[12px] leading-4 text-ink-secondary" title={others}>{others}</div>}
                  </td>
                  <td className={cn(CELL, "text-ink-secondary")}>
                    <div className={cn("truncate", row.model && "font-mono text-[12px] text-ink")} title={model || undefined}>{model}</div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </SettingsGroup>
  );
}
