import { useCallback, useEffect, useState } from "react";
import type { LocaleKey } from "@/locales";
import type { VoiceAction, VoiceModelView, VoiceState } from "../../shared/point-and-ask";
import { t } from "@/lib/i18n";
import { storageSize } from "@/lib/storage-report";
import { Select } from "./Select";
import { SettingRow } from "./SettingsPrimitives";

const NAMES: Record<VoiceModelView["id"], LocaleKey> = {
  "whisper-base": "settings.voice.model.whisperBase",
  "whisper-small": "settings.voice.model.whisperSmall",
  "whisper-medium": "settings.voice.model.whisperMedium",
  "whisper-large": "settings.voice.model.whisperLarge",
  "parakeet-v3": "settings.voice.model.parakeet",
};
/** The model Install sets up when none is: the measured default (electron/voice-models.mjs DEFAULT_VOICE_MODEL). */
const DEFAULT_ID: VoiceModelView["id"] = "whisper-base";
const SYSTEM = "system";
const POLL_MS = 500;

export const voiceModelName = (id: VoiceModelView["id"]) => t(NAMES[id]);

function detail(model: VoiceModelView): string {
  const languages = t(model.languages === "many" ? "settings.voice.languagesMany" : "settings.voice.languagesEuropean");
  const credit = model.engine === "parakeet" ? ` · ${t("settings.voice.parakeetCredit")}` : "";
  return `${storageSize(model.bytes)} · ${languages}${credit}`;
}

/** One model's Install, its progress and Cancel, or Delete. */
function ModelControl({ model, act }: { model: VoiceModelView; act: (action: VoiceAction, id?: string | null) => void }) {
  const name = voiceModelName(model.id);
  if (model.installing) {
    const percent = Math.min(100, Math.floor((model.installing.done / Math.max(1, model.installing.total)) * 100));
    return (
      <span className="flex items-center gap-2">
        <progress data-voice-progress={model.id} max={100} value={percent} aria-label={t("settings.voice.installingAria", { name })} className="h-1.5 w-20 accent-accent" />
        <span className="w-9 text-end text-[13px] tabular-nums text-ink-secondary">{t("settings.voice.percent", { percent })}</span>
        <button type="button" className="ui-button" data-voice-cancel={model.id} onClick={() => act("cancel", model.id)}>{t("settings.voice.cancel")}</button>
      </span>
    );
  }
  return model.installed
    ? <button type="button" className="ui-button" data-voice-remove={model.id} aria-label={t("settings.voice.removeAria", { name })} onClick={() => act("remove", model.id)}>{t("settings.voice.remove")}</button>
    : <button type="button" className="ui-button" data-voice-install={model.id} aria-label={t("settings.voice.installAria", { name })} onClick={() => act("install", model.id)}>
        {t(model.error ? "settings.voice.retry" : "settings.voice.install")}
      </button>;
}

/** The local models that hear every mic in the app, and what is said while pointing with Show and tell. Simple shows
 * the one in use, or Install for the default; Advanced lists them all, with which one every mic hears with. Nothing
 * downloads until Install is pressed. */
export function LocalVoiceModels({ advanced = false }: { advanced?: boolean }) {
  const bridge = window.ogb?.pointAndAsk;
  const [state, setState] = useState<VoiceState | null>(null);
  const read = useCallback(() => bridge?.voice?.("state").then(setState, () => {}), [bridge]);
  useEffect(() => { void read(); }, [read]);
  const installing = state?.models.some((model) => model.installing) ?? false;
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(timer);
  }, [installing, read]);
  if (!bridge?.voice || !state) return null;
  const act = (action: VoiceAction, id?: string | null) => void bridge.voice?.(action, id).then((next) => next && setState(next), () => {});

  if (!state.available) {
    return <SettingRow title={t("settings.voice.models")} subtitle={t("settings.voice.unavailable")}>{null}</SettingRow>;
  }
  const inUse = state.models.find((model) => model.id === state.inUse);
  const installed = state.models.filter((model) => model.installed);
  const linked = state.external && t("settings.voice.external", { engine: state.external === "whisper" ? "WhisperKit" : "Parakeet v3" });
  if (!advanced) {
    if (linked) return <SettingRow title={t("settings.voice.models")} subtitle={linked}>{null}</SettingRow>;
    const shown = inUse ?? state.models.find((model) => model.installing) ?? state.models.find((model) => model.id === DEFAULT_ID)!;
    return (
      <SettingRow title={t("settings.voice.models")} subtitle={inUse ? t("settings.voice.inUseLine", { name: voiceModelName(inUse.id) }) : t("settings.voice.offLine", { size: storageSize(state.models.find((model) => model.id === DEFAULT_ID)?.bytes ?? 0) })}>
        {inUse ? <span className="text-[13px] text-ink-secondary">{voiceModelName(inUse.id)}</span> : <ModelControl model={shown} act={act} />}
      </SettingRow>
    );
  }
  return (
    <>
      <SettingRow title={t("settings.voice.engine")} subtitle={t("settings.voice.chooseLine")}>
        <Select size="sm" className="w-full max-w-[200px]" data-voice-in-use="" aria-label={t("settings.voice.inUseAria")} value={linked ? "external" : state.inUse ?? SYSTEM}
          onChange={(event) => act("use", event.target.value === SYSTEM ? null : event.target.value)}>
          {linked && <option value="external" disabled>{linked}</option>}
          <option value={SYSTEM}>{t("settings.voice.system")}</option>
          {installed.map((model) => <option key={model.id} value={model.id}>{voiceModelName(model.id)}</option>)}
        </Select>
      </SettingRow>
      <SettingRow title={t("native.voice.folder")} message={state.invalidFolder ? <div role="alert" className="text-danger">{t("settings.voice.invalidFolder")}</div> : null}>
        <button type="button" className="ui-button" disabled={installing} data-voice-link="" onClick={() => act("link")}>{t("computerSharing.chooseFolder")}</button>
      </SettingRow>
      {state.models.map((model) => (
        <SettingRow key={model.id} title={voiceModelName(model.id)} subtitle={detail(model)} tag={model.id === state.inUse ? t("settings.voice.inUse") : undefined}
          message={model.error ? <div role="alert" className="text-danger">{t("settings.voice.failed")}</div> : null}>
          <ModelControl model={model} act={act} />
        </SettingRow>
      ))}
    </>
  );
}
