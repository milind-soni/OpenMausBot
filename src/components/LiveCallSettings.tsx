import { useCallback, useId, useState } from "react";

import {
  GEMINI_LIVE_MODEL_OPTIONS, GEMINI_LIVE_VOICE_OPTIONS, geminiLiveModel, geminiLiveVoice, LIVE_HISTORY_MIN, LIVE_STANDBY_IDLE_SECONDS_DEFAULT, LIVE_VOICE_OPTIONS,
  liveHistoryCaps, resolveLiveHistoryLimits,
} from "../../shared/live-call";
import { intlLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { liveDisclosure, liveKeyCopy, liveKeyFormKey } from "@/lib/call-mode";
import { api, useStore, type Bot, type ConfigStatus } from "@/state/store";
import type { LiveHistoryLimits, LiveSettings } from "../../shared/wire";
import { LiveKeySetup } from "./LiveKeySetup";
import { LiveProviderSettings } from "./LiveProviderSettings";
import { BotLiveVoiceSelect } from "./BotLiveVoiceSelect";
import { KeysLink } from "./keys/KeysLink";
import { Select } from "./Select";

const IDLE_CHOICES = [1, 2, 3, 5, 10, 15, 30, 60];
const STANDBY_CHOICES = [5, 10, 15, 20, 30, 45, 60];
const HISTORY_MESSAGE_CHOICES = [0, 4, 8, 16, 32, 64, 100, 128, 200];
const HISTORY_MESSAGE_CHAR_CHOICES = [200, 400, 600, 1_000, 2_000, 4_000, 8_000, 12_000];
const HISTORY_TOTAL_CHAR_CHOICES = [1_000, 3_000, 6_000, 12_000, 20_000, 24_000, 40_000, 60_000];

function limitChoices(choices: number[], current: number, min: number, max: number): number[] {
  const allowed = choices.filter((value) => value >= min && value <= max);
  if (current >= min && current <= max && !allowed.includes(current)) allowed.push(current);
  return allowed.sort((a, b) => a - b);
}

/** With `bot`, the bot on the call: it can have a voice of its own, and the other voice is the default for every other bot. */
export function LiveCallSettings({ bot, onClose }: { bot?: Pick<Bot, "id" | "name" | "liveVoice" | "liveOverride">; onClose: () => void }) {
  const { state, dispatch } = useStore();
  const advanced = useAdvancedMode();
  const live: LiveSettings = state.config?.live ?? { configured: false, voice: "", readTypedReplies: true, idleMinutes: 5 };
  const [saving, setSaving] = useState(false);
  const [changingKey, setChangingKey] = useState(false);
  const [keySaving, setKeySaving] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typedHintId = useId();
  const standbyHintId = useId();
  // Stable, so this callback ref runs once when the popover mounts, not on every save.
  const focusOnOpen = useCallback((dialog: HTMLDivElement | null) => {
    dialog?.querySelector<HTMLElement>("select, input, button")?.focus();
  }, []);
  const azure = live.provider === "azure";
  const custom = live.provider === "custom";
  const fish = live.provider === "fish";
  const gemini = live.provider === "gemini";
  const elevenlabs = live.provider === "elevenlabs";
  const botProvider = bot?.liveOverride?.provider ?? live.provider;
  const openai = (live.provider ?? "openai") === "openai";
  const copy = liveKeyCopy(live.provider);
  const hasKey = live.keySource === (fish ? "fishAudio" : gemini ? "gemini" : elevenlabs ? "elevenlabs" : "live");
  // Gemini has its own voices, kept apart from the GPT-Live one.
  const voiceOptions = gemini ? GEMINI_LIVE_VOICE_OPTIONS : LIVE_VOICE_OPTIONS;
  const voice = gemini ? geminiLiveVoice(live.geminiVoice) : live.voice || "marin";
  const known = voiceOptions.some((option) => option.id === voice);
  const geminiModel = geminiLiveModel(live.geminiModel);
  const knownGeminiModel = GEMINI_LIVE_MODEL_OPTIONS.some((option) => option.id === geminiModel);

  const save = async (patch: Partial<Pick<LiveSettings, "voice" | "geminiVoice" | "geminiModel" | "readTypedReplies" | "idleMinutes" | "standby" | "standbyIdleSeconds" | keyof LiveHistoryLimits>>) => {
    setSaving(true);
    setError(null);
    try {
      const body = await api<{ live: LiveSettings }>("/api/live/settings", { method: "PATCH", body: JSON.stringify(patch) });
      if (state.config) dispatch({ type: "configStatus", config: { ...state.config, live: body.live } });
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const removeKey = async () => {
    setSaving(true);
    setError(null);
    try {
      const status: ConfigStatus = window.ogb?.setCredential
        ? await window.ogb.setCredential("openaiLiveKey", "")
        : await api("/api/config", { method: "PUT", body: JSON.stringify({ live: { key: "" } }) });
      dispatch({ type: "configStatus", config: status });
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : String(removeError));
    } finally {
      setSaving(false);
    }
  };

  const historyCaps = liveHistoryCaps(live.provider);
  const historyLimits = resolveLiveHistoryLimits(live, live.provider);
  const historyRows: Array<{
    key: keyof LiveHistoryLimits;
    label: "call.live.historyMessages" | "call.live.historyMessageChars" | "call.live.historyTotalChars";
    options: number[];
    value: number;
  }> = [
    {
      key: "historyMessages",
      label: "call.live.historyMessages",
      options: limitChoices(HISTORY_MESSAGE_CHOICES, historyLimits.historyMessages, LIVE_HISTORY_MIN.historyMessages, historyCaps.maxMessages),
      value: historyLimits.historyMessages,
    },
    {
      key: "historyMessageChars",
      label: "call.live.historyMessageChars",
      options: limitChoices(HISTORY_MESSAGE_CHAR_CHOICES, historyLimits.historyMessageChars, LIVE_HISTORY_MIN.historyMessageChars, historyCaps.maxMessageChars),
      value: historyLimits.historyMessageChars,
    },
    {
      key: "historyTotalChars",
      label: "call.live.historyTotalChars",
      options: limitChoices(HISTORY_TOTAL_CHAR_CHOICES, historyLimits.historyTotalChars, LIVE_HISTORY_MIN.historyTotalChars, historyCaps.maxTotalChars),
      value: historyLimits.historyTotalChars,
    },
  ];
  const historyHintId = useId();

  return (
    <div
      ref={focusOnOpen}
      role="dialog"
      tabIndex={-1}
      aria-label={t("call.live.settings")}
      className="flex w-[300px] max-w-[90vw] flex-col gap-3 rounded-xl border border-hairline bg-panel p-3 text-[13px] text-ink shadow-lg"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
    >
      <LiveProviderSettings locked={keySaving} onSaving={setProviderSaving} />
      {/* Fish Audio and ElevenLabs calls speak in their agent's own voice. */}
      {bot && botProvider !== "fish" && botProvider !== "elevenlabs" && (
        <BotLiveVoiceSelect bot={bot} gemini={botProvider === "gemini"} onChange={(liveVoice) => dispatch({ type: "updateBot", botId: bot.id, patch: { liveVoice } })} />
      )}
      {!fish && !elevenlabs && <>
      <label className="flex items-center justify-between gap-2">
        <span className="text-ink-secondary">{t(bot ? "call.live.defaultVoice" : "call.live.voice")}</span>
        <Select
          size="sm"
          value={voice}
          disabled={saving}
          onChange={(event) => void save(gemini ? { geminiVoice: event.target.value } : { voice: event.target.value })}
        >
          {!known && <option value={voice}>{voice}</option>}
          {voiceOptions.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
        </Select>
      </label>
      <div className="-mt-2 text-[12px] text-ink-tertiary">{t("call.live.voiceNext")}</div>
      {gemini && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-ink-secondary">{t("call.live.geminiModel")}</span>
          <Select
            size="sm"
            value={geminiModel}
            disabled={saving}
            onChange={(event) => void save({ geminiModel: event.target.value })}
          >
            {!knownGeminiModel && <option value={geminiModel}>{geminiModel}</option>}
            {GEMINI_LIVE_MODEL_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
          </Select>
        </label>
      )}
      </>}
      <label className="flex items-center justify-between gap-2">
        <span className="text-ink-secondary">{t("call.live.readTyped")}</span>
        <input
          type="checkbox"
          checked={live.readTypedReplies}
          disabled={saving}
          aria-describedby={typedHintId}
          onChange={(event) => void save({ readTypedReplies: event.target.checked })}
        />
      </label>
      <div id={typedHintId} className="-mt-2 text-[12px] text-ink-tertiary">{t("call.live.readTypedHint")}</div>
      <label className="flex items-center justify-between gap-2">
        <span className="text-ink-secondary">{t("call.live.idle")}</span>
        <Select
          size="sm"
          value={live.idleMinutes}
          disabled={saving}
          onChange={(event) => void save({ idleMinutes: Number(event.target.value) })}
        >
          {[...new Set([...IDLE_CHOICES, live.idleMinutes])].sort((a, b) => a - b).map((minutes) => (
            <option key={minutes} value={minutes}>{minutes}</option>
          ))}
        </Select>
      </label>
      {openai && <>
        <label className="flex items-center justify-between gap-2">
          <span className="text-ink-secondary">{t("call.live.standby")}</span>
          <input
            type="checkbox"
            checked={live.standby === true}
            disabled={saving}
            aria-describedby={standbyHintId}
            onChange={(event) => void save({ standby: event.target.checked, ...(event.target.checked ? { standbyIdleSeconds: live.standbyIdleSeconds ?? LIVE_STANDBY_IDLE_SECONDS_DEFAULT } : {}) })}
          />
        </label>
        <div id={standbyHintId} className="-mt-2 text-[12px] text-ink-tertiary">{t("call.live.standbyHint")}</div>
        {advanced && live.standby === true && <label className="flex items-center justify-between gap-2">
          <span className="text-ink-secondary">{t("call.live.standbyTimeout")}</span>
          <Select
            size="sm"
            value={live.standbyIdleSeconds ?? LIVE_STANDBY_IDLE_SECONDS_DEFAULT}
            disabled={saving}
            onChange={(event) => void save({ standbyIdleSeconds: Number(event.target.value) })}
          >
            {[...new Set([...STANDBY_CHOICES, live.standbyIdleSeconds ?? LIVE_STANDBY_IDLE_SECONDS_DEFAULT])].sort((a, b) => a - b).map((seconds) => (
              <option key={seconds} value={seconds}>{seconds}s</option>
            ))}
          </Select>
        </label>}
      </>}
      {advanced && <>
      {historyRows.map((row) => (
        <label key={row.key} className="flex items-center justify-between gap-2">
          <span className="text-ink-secondary">{t(row.label)}</span>
          <Select
            size="sm"
            value={row.value}
            disabled={saving}
            aria-describedby={historyHintId}
            onChange={(event) => void save({ [row.key]: Number(event.target.value) })}
          >
            {row.options.map((count) => (
              <option key={count} value={count}>{count.toLocaleString(intlLocale())}</option>
            ))}
          </Select>
        </label>
      ))}
      <div id={historyHintId} className="-mt-2 text-[12px] text-ink-tertiary">
        {t("call.live.historyHint", {
          messages: historyCaps.maxMessages.toLocaleString(intlLocale()),
          messageChars: historyCaps.maxMessageChars.toLocaleString(intlLocale()),
          totalChars: historyCaps.maxTotalChars.toLocaleString(intlLocale()),
        })}
      </div>
      </>}
      <div className="flex items-center justify-between gap-2 border-t border-hairline/60 pt-2">
        <span className="text-ink-secondary">{t(copy.key)}</span>
        <span className="flex gap-2">
          <button type="button" className="text-accent hover:underline" onClick={() => setChangingKey((open) => !open)}>
            {t("call.live.keyChange")}
          </button>
          {live.keySource === "live" && (
            <button type="button" className="text-danger hover:underline" disabled={saving} onClick={() => void removeKey()}>
              {t("call.live.keyRemove")}
            </button>
          )}
        </span>
      </div>
      {!hasKey && (azure || custom || fish || gemini || elevenlabs) && <div className="-mt-2 text-[12px] text-ink-tertiary">{t(copy.missing)}</div>}
      {live.keySource !== "live" && !azure && !custom && !fish && !gemini && !elevenlabs && (
        <div className="-mt-2 text-[12px] text-ink-tertiary">{t(live.keySource === "openai" ? "call.live.keyFromApiKeys" : "call.live.needsKey")} <KeysLink id="openai" purpose="liveCalls" /></div>
      )}
      {/* Keyed by provider and endpoint: a key typed for one is never saved for another. */}
      {changingKey && <LiveKeySetup key={liveKeyFormKey(state.config?.live)} compact locked={providerSaving} onSaving={setKeySaving} onSaved={() => setChangingKey(false)} />}
      <div className="text-[12px] text-ink-tertiary">{liveDisclosure({ cloudHome: state.config?.cloudHome === true, azure, custom, fish, gemini, elevenlabs })} {t(copy.cost)}</div>
      {error && <div className="text-[12px] text-danger">{error}</div>}
    </div>
  );
}
