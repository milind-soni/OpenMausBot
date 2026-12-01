import { useEffect, useState } from "react";

import { api, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import {
  VIDEO_DAILY_USD_DEFAULT, VIDEO_DAILY_USD_LIMIT, VIDEO_DEFAULT_MODELS, VIDEO_MAX_PER_TURN_DEFAULT, VIDEO_MAX_PER_TURN_LIMIT, VIDEO_PROVIDERS,
  type VideoModelList, type VideoProvider, type VideoProviderTest,
} from "../../shared/video-generation";
import { saveCredential } from "./keys/key-save";
import { SETTINGS_INLINE_INPUT, SETTINGS_INPUT, SettingRow, SettingsField, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { Select } from "./Select";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const PROVIDER_LABEL: Record<VideoProvider, string> = { openrouter: "OpenRouter" };
const KEY_URL: Record<VideoProvider, string> = { openrouter: "https://openrouter.ai/keys" };

/** A fixed sentence per verdict: the provider's own body never reaches the page. */
function videoTestText(result: VideoProviderTest): { ok: boolean; text: string } {
  if (result.ok) return result.freeTier ? { ok: false, text: t("videoGen.test.noCredit") } : { ok: true, text: t("videoGen.test.ok") };
  if (result.reason === "model_missing") return { ok: false, text: t("imageGen.test.modelMissing", { model: result.model }) };
  if (result.reason === "rejected") return { ok: false, text: t("imageGen.test.rejected") };
  if (result.reason === "unreachable") return { ok: false, text: t("imageGen.test.unreachable") };
  if (result.reason === "no_key") return { ok: false, text: t("imageGen.key.missing") };
  return { ok: false, text: t("imageGen.test.unexpected") };
}

const noDot = <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />;

export function VideoGenerationSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const status = state.config?.videoGen;
  const provider = status?.provider ?? "openrouter";
  const model = status?.model ?? VIDEO_DEFAULT_MODELS[provider];
  const ready = status?.ready === true;
  const [models, setModels] = useState<VideoModelList | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cap, setCap] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; text: string; model: string } | null>(null);
  const verdict = tested?.model === model ? tested : null;
  const disabled = saving || !state.config;

  useEffect(() => {
    let cancelled = false;
    const builtin: VideoModelList = { source: "builtin", models: [] };
    api<VideoModelList>("/api/videos/models").then(
      (list) => { if (!cancelled) setModels(Array.isArray(list?.models) ? list : builtin); },
      () => { if (!cancelled) setModels(builtin); },
    );
    return () => { cancelled = true; };
  }, []);

  const run = async (work: () => Promise<ConfigStatus>) => {
    setSaving(true);
    setError(null);
    setTested(null);
    try {
      dispatch({ type: "configStatus", config: await work() });
      setKey("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const save = (videoGen: object) => run(() => api("/api/config", { method: "PUT", body: JSON.stringify({ videoGen }) }));
  const saveKey = (value: string) => run(() => saveCredential(provider, value, false));
  const commitCap = () => {
    if (cap === null) return;
    const dollars = Number(cap);
    setCap(null);
    if (Number.isFinite(dollars) && dollars >= 1 && dollars <= VIDEO_DAILY_USD_LIMIT && dollars !== status?.dailyUsd) void save({ dailyUsd: dollars });
  };
  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      setTested({ ...videoTestText(await api<VideoProviderTest>("/api/videos/test", { method: "POST" })), model });
    } catch (cause) {
      setTested({ ok: false, text: cause instanceof Error ? cause.message : String(cause), model });
    } finally {
      setTesting(false);
    }
  };

  const choices = models?.models ?? [];
  const price = choices.find((choice) => choice.id === model)?.usdPerSecond;
  const usd = (amount: number) => `$${amount.toFixed(2)}`;
  return (
    <>
      <SettingsGroup label={t("settings.ai.videos")} block="videos" description={t("videoGen.intro")}
        footnote={<span role="status" data-testid="video-gen-status" className="inline-flex items-center">
          {ready ? <StatusDot tone="success" /> : noDot}
          {ready ? t("videoGen.status.ready", { provider: PROVIDER_LABEL[provider] }) : t("videoGen.status.notReady")}
        </span>}>
        <SettingsRows selectWidth={200}>
          <SettingRow title={t("videoGen.provider.label")} subtitle={ready ? t("videoGen.provider.help") : t("imageGen.slot.needsKey")}>
            <Select data-testid="video-gen-provider" value={provider} onChange={(event) => void save({ provider: event.target.value })} disabled={disabled} aria-label={t("videoGen.provider.label")}>
              {VIDEO_PROVIDERS.map((option) => <option key={option} value={option}>{PROVIDER_LABEL[option]}</option>)}
            </Select>
          </SettingRow>
          <SettingRow title={t("decider.model.label")} subtitle={models?.source === "builtin" ? t("decider.model.builtinNote") : price == null ? t("videoGen.model.help") : t("videoGen.model.price", { price: usd(price) })}>
            <Select data-testid="video-gen-model" value={model} onChange={(event) => void save({ model: event.target.value })} disabled={disabled} aria-label={t("decider.model.label")}>
              {!choices.some((choice) => choice.id === model) && <option value={model}>{model}</option>}
              {choices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.usdPerSecond === null ? choice.name : t("videoGen.model.priced", { name: choice.name, price: usd(choice.usdPerSecond) })}
                </option>
              ))}
            </Select>
          </SettingRow>
          <SettingRow title={t("videoGen.maxPerTurn.label")} subtitle={t("videoGen.maxPerTurn.help")}>
            <Select data-testid="video-gen-max" value={String(status?.maxPerTurn ?? VIDEO_MAX_PER_TURN_DEFAULT)} onChange={(event) => void save({ maxPerTurn: Number(event.target.value) })} disabled={disabled} aria-label={t("videoGen.maxPerTurn.label")}>
              {Array.from({ length: VIDEO_MAX_PER_TURN_LIMIT }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count}</option>)}
            </Select>
          </SettingRow>
          <SettingRow title={t("videoGen.dailyUsd.label")} subtitle={t("videoGen.dailyUsd.help")}>
            <span className="text-[13px] text-ink-secondary" aria-hidden="true">$</span>
            <input
              data-testid="video-gen-daily"
              type="number" inputMode="decimal" min={1} max={VIDEO_DAILY_USD_LIMIT} step={1}
              value={cap ?? String(status?.dailyUsd ?? VIDEO_DAILY_USD_DEFAULT)}
              onChange={(event) => setCap(event.target.value)}
              onBlur={commitCap}
              onKeyDown={(event) => event.key === "Enter" && commitCap()}
              disabled={disabled}
              aria-label={t("videoGen.dailyUsd.label")}
              className={SETTINGS_INLINE_INPUT}
            />
          </SettingRow>
        </SettingsRows>
      </SettingsGroup>

      <SettingsGroup label={PROVIDER_LABEL[provider]} block={`videos-${provider}`}>
        <SettingsRows>
          <div className="flex flex-col gap-2 px-4 pb-4 pt-3" data-video-key-form="">
            <SettingsField label={t("imageGen.key.label")} hint={<span className="flex flex-col gap-1">
              <span role="status" className="flex items-center">{ready ? <StatusDot tone="success" /> : noDot}{t(ready ? "imageGen.key.saved" : "imageGen.key.missing")}</span>
              {verdict && <span role="status" className={verdict.ok ? "text-ink-secondary" : "text-danger"}>{verdict.text}</span>}
              {error && <span role="alert" className="text-danger">{error}</span>}
            </span>}>
              <input
                type="password"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && key.trim() && void saveKey(key.trim())}
                disabled={saving}
                placeholder={ready ? t("keys.replace") : t("keys.row.pasteKey")}
                aria-label={t("imageGen.key.openrouter")}
                autoComplete="off"
                spellCheck={false}
                className={SETTINGS_INPUT}
              />
            </SettingsField>
            <p className="text-[13px] leading-[18px] text-ink-secondary">
              {t("imageGen.key.sharedOpenrouter")}{" "}
              <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "connections" })}
                className="cursor-pointer text-accent-text hover:underline">{t("imageGen.key.manage")}</button>{" "}
              <a href={KEY_URL[provider]} target="_blank" rel="noreferrer" className="text-accent-text hover:underline focus-visible:underline">{t("imageGen.key.get")}</a>
            </p>
            <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
              {ready && <button type="button" onClick={() => void saveKey("")} disabled={saving} data-danger="" className="settings-quiet mr-auto -ms-1.5 cursor-pointer">{t("keys.removeKey")}</button>}
              {ready && <button type="button" onClick={() => void test()} disabled={testing || saving} className="ui-button ui-button-md cursor-pointer rounded-full">{testing ? t("keys.testing") : t("keys.test")}</button>}
              <button type="button" onClick={() => void saveKey(key.trim())} disabled={saving || !key.trim()} className="ui-button ui-button-md cursor-pointer rounded-full">
                {saving ? t("settings.threads.saving") : t("common.save")}
              </button>
            </div>
          </div>
        </SettingsRows>
      </SettingsGroup>
    </>
  );
}
