import { useEffect, useState } from "react";

import { api, type ConfigStatus } from "@/state/store";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import {
  VIDEO_DAILY_USD_DEFAULT, VIDEO_DAILY_USD_LIMIT, VIDEO_DEFAULT_MODELS, VIDEO_MAX_PER_TURN_DEFAULT, VIDEO_MAX_PER_TURN_LIMIT, VIDEO_PROVIDERS,
  type VideoModelList, type VideoProvider, type VideoProviderTest,
} from "../../shared/video-generation";
import { CONNECTION_NAME, MediaConnectionCard } from "./MediaConnectionCard";
import { SETTINGS_INLINE_INPUT, SettingRow, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { Select } from "./Select";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const PROVIDER_LABEL: Record<VideoProvider, string> = CONNECTION_NAME;

/** A fixed sentence per verdict: the provider's own body never reaches the page. */
function videoTestText(provider: VideoProvider, result: VideoProviderTest): { ok: boolean; text: string } {
  if (result.ok) return result.freeTier ? { ok: false, text: t("videoGen.test.noCredit") } : { ok: true, text: t("videoGen.test.ok", { provider: PROVIDER_LABEL[provider] }) };
  if (result.reason === "model_missing") return { ok: false, text: t("videoGen.test.modelMissing", { provider: PROVIDER_LABEL[provider], model: result.model }) };
  if (result.reason === "protocol_missing") return { ok: false, text: t("videoGen.test.protocolMissing", { model: result.model, app: productName() }) };
  if (result.reason === "rejected") return { ok: false, text: t("imageGen.test.rejected") };
  if (result.reason === "unreachable") return { ok: false, text: t("imageGen.test.unreachable") };
  if (result.reason === "no_key") return { ok: false, text: t("imageGen.key.missing") };
  return { ok: false, text: t("imageGen.test.unexpected") };
}

const AUTO = "\u0000auto";
const noDot = <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />;

export function VideoGenerationSettings() {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields), dispatch = useStoreDispatch();
  const status = state.config?.videoGen;
  const provider = status?.provider ?? "openrouter";
  const model = status?.model ?? VIDEO_DEFAULT_MODELS[provider];
  const ready = status?.ready === true;
  const auto = status?.auto === true;
  const [models, setModels] = useState<VideoModelList | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cap, setCap] = useState<string | null>(null);
  const disabled = saving || !state.config;

  // Each provider has its own models, so the list is read again when the provider changes.
  useEffect(() => {
    let cancelled = false;
    const builtin: VideoModelList = { source: "builtin", models: [] };
    api<VideoModelList>("/api/videos/models").then(
      (list) => { if (!cancelled) setModels(Array.isArray(list?.models) ? list : builtin); },
      () => { if (!cancelled) setModels(builtin); },
    );
    return () => { cancelled = true; };
  }, [provider]);

  const save = async (videoGen: object) => {
    setSaving(true);
    setError(null);
    try {
      const next: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ videoGen }) });
      dispatch({ type: "configStatus", config: next });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const commitCap = () => {
    if (cap === null) return;
    const dollars = Number(cap);
    setCap(null);
    if (Number.isFinite(dollars) && dollars >= 1 && dollars <= VIDEO_DAILY_USD_LIMIT && dollars !== status?.dailyUsd) void save({ dailyUsd: dollars });
  };
  const test = async (each: VideoProvider) => videoTestText(each, await api<VideoProviderTest>("/api/videos/test", { method: "POST", ...(auto ? { body: JSON.stringify({ provider: each }) } : {}) }));

  const choices = models?.models ?? [];
  const price = choices.find((choice) => choice.id === model)?.usdPerSecond;
  const usd = (amount: number) => `$${amount.toFixed(2)}`;
  return (
    <>
      <SettingsGroup label={t("settings.ai.videos")} block="videos" description={t("videoGen.intro")}
        footnote={<span role="status" data-testid="video-gen-status" className="inline-flex items-center">
          {ready ? <StatusDot tone="success" /> : noDot}
          {ready ? auto ? t("videoGen.status.auto") : t("videoGen.status.ready", { provider: PROVIDER_LABEL[provider] }) : t("media.status.notReady")}
        </span>}>
        <SettingsRows selectWidth={200}>
          <SettingRow title={t("videoGen.provider.label")} subtitle={auto ? t("media.auto.help") : ready ? t("videoGen.provider.help") : t("media.slot.needsConnection")}
            message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
            {/* The model saved for one provider is not another's: a new provider starts on its own default. */}
            <Select data-testid="video-gen-provider" value={auto ? AUTO : provider} disabled={disabled} aria-label={t("videoGen.provider.label")}
              onChange={(event) => void save(event.target.value === AUTO ? { provider: null, model: null } : { provider: event.target.value, model: "" })}>
              <option value={AUTO}>{t("media.auto")}</option>
              {VIDEO_PROVIDERS.map((option) => <option key={option} value={option}>{PROVIDER_LABEL[option]}</option>)}
            </Select>
          </SettingRow>
          {!auto && <SettingRow title={t("decider.model.label")} subtitle={models?.source === "builtin" ? t("media.model.builtinNote", { provider: PROVIDER_LABEL[provider] }) : price == null ? t("videoGen.model.help") : t("videoGen.model.price", { price: usd(price) })}>
            <Select data-testid="video-gen-model" value={model} onChange={(event) => void save({ provider, model: event.target.value })} disabled={disabled} aria-label={t("decider.model.label")}>
              {!choices.some((choice) => choice.id === model) && <option value={model}>{model}</option>}
              {choices.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.usdPerSecond === null ? choice.name : t("videoGen.model.priced", { name: choice.name, price: usd(choice.usdPerSecond) })}
                </option>
              ))}
            </Select>
          </SettingRow>}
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

      {(auto ? VIDEO_PROVIDERS : [provider]).map((each) => (
        <MediaConnectionCard key={each} connection={each} block={`videos-${each}`} connected={status?.connections?.[each] === true} scope={auto ? "" : model} test={() => test(each)} />
      ))}
    </>
  );
}
