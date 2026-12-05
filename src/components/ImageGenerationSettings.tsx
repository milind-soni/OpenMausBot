import { useEffect, useState } from "react";

import { api, type ConfigStatus } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { IMAGE_COMPLEXITIES, IMAGE_DEFAULT_MODELS, IMAGE_MAX_PER_TURN_DEFAULT, IMAGE_MODEL_CHOICES, IMAGE_PROVIDERS, normalizeImageGenerationUrl, supportsImageComplexity, type ImageComplexity, type ImageProvider, type ImageProviderTest } from "../../shared/image-generation";
import { CONNECTION_NAME, MediaConnectionCard } from "./MediaConnectionCard";
import { imageEngineLines } from "./image-engine-lines";
import { LearnMore, SETTINGS_INLINE_INPUT, SETTINGS_INPUT, SettingRow, SettingsField, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { Select } from "./Select";
import { productName } from "@/lib/brand";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const PROVIDER_LABEL: Record<ImageProvider, string> = { ...CONNECTION_NAME, higgsfield: "Higgsfield", chatgpt: "ChatGPT sign-in", custom: "Custom" };
/** A key saved for images alone, from before a provider's connection covered them. It is used until it is removed. */
const SEPARATE_KEYS = {
  openai: { credential: "openaiImageApiKey", patch: { imageGen: { key: "" } }, saved: (status: ImageGenStatus | undefined) => status?.openaiConfigured === true },
  gemini: { credential: "geminiImageApiKey", patch: { imageGen: { geminiKey: "" } }, saved: (status: ImageGenStatus | undefined) => status?.geminiConfigured === true },
} as const;

type Slot = "primary" | "fallback";
type ModelChoice = { id: string; name: string; group: "recommended" | "more" };
type LiveImageModels = { source: "openrouter" | "modelgo" | "builtin"; models: ModelChoice[] };
/** The providers whose models Settings reads from them: OpenRouter's image catalog, and the models a ModelGo key may call. */
const LIVE_LISTS = { openrouter: "/api/images/openrouter-models", modelgo: "/api/images/modelgo-models" } as const;
type LiveProvider = keyof typeof LIVE_LISTS;
type LiveLists = Partial<Record<LiveProvider, LiveImageModels>>;
const liveProvider = (provider: ImageProvider | null): provider is LiveProvider => provider === "openrouter" || provider === "modelgo";
const OTHER_MODEL = "\u0000other";
const AUTO = "\u0000auto";
const CONNECTIONS: readonly ConnectionProvider[] = ["openai", "gemini", "openrouter", "xai", "modelgo"];

/** A fixed sentence per verdict: the vendor's own body never reaches the page. */
function imageTestText(provider: ImageProvider, result: ImageProviderTest): { ok: boolean; text: string } {
  if (result.ok) {
    if (result.freeTier) return { ok: false, text: t("imageGen.test.noCredit") };
    return { ok: true, text: t(provider === "openrouter" ? "imageGen.test.okOpenrouter" : provider === "modelgo" ? "imageGen.test.okModelgo" : "imageGen.test.ok") };
  }
  if (result.reason === "model_missing") {
    return { ok: false, text: provider === "openrouter" ? t("imageGen.test.modelMissing", { model: result.model }) : t("videoGen.test.modelMissing", { provider: PROVIDER_LABEL[provider], model: result.model }) };
  }
  if (result.reason === "protocol_missing") return { ok: false, text: t("imageGen.test.protocolMissing", { model: result.model, app: productName() }) };
  if (result.reason === "rejected") return { ok: false, text: t("imageGen.test.rejected") };
  if (result.reason === "unreachable") return { ok: false, text: t("imageGen.test.unreachable") };
  if (result.reason === "no_key") return { ok: false, text: t("imageGen.key.missing") };
  if (result.reason === "no_url") return { ok: false, text: t("imageGen.test.noUrl") };
  if (result.reason === "not_connected") return { ok: false, text: t("imageGen.higgsfield.notConnected") };
  return { ok: false, text: t("imageGen.test.unexpected") };
}
type ImageGenStatus = NonNullable<ConfigStatus["imageGen"]>;

type ConnectionProvider = Exclude<ImageProvider, "higgsfield" | "chatgpt" | "custom">;

export function ImageGenerationSettings() {
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances }), sameFields), dispatch = useStoreDispatch();
  const status = state.config?.imageGen;
  const primary = status?.primary ?? { provider: status?.provider ?? "openai", model: status?.model ?? IMAGE_DEFAULT_MODELS.openai, configured: status?.configured === true };
  const auto = status?.auto === true;
  const fallback = auto ? null : status?.fallback ?? null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveModels, setLiveModels] = useState<LiveLists>({});
  const [more, setMore] = useState(false);
  const unread = [auto ? null : primary.provider, fallback?.provider ?? null].filter(liveProvider).filter((provider) => !liveModels[provider]).sort().join(" ");

  useEffect(() => {
    if (!unread) return;
    let cancelled = false;
    for (const provider of unread.split(" ") as LiveProvider[]) {
      const keep = (list: LiveImageModels) => { if (!cancelled) setLiveModels((lists) => ({ ...lists, [provider]: list })); };
      api<LiveImageModels>(LIVE_LISTS[provider]).then(
        (list) => keep(Array.isArray(list?.models) ? list : { source: "builtin", models: [] }),
        () => keep({ source: "builtin", models: [] }),
      );
    }
    return () => { cancelled = true; };
  }, [unread]);

  const save = async (patch: object) => {
    setSaving(true);
    setError(null);
    try {
      const next: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify(patch) });
      dispatch({ type: "configStatus", config: next });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const chooseProvider = (slot: Slot, value: string) => {
    if (value === AUTO) return void save({ imageGen: { primary: null, provider: null } });
    if (slot === "fallback" && value === "") return void save({ imageGen: { fallback: null } });
    const provider = value as ImageProvider;
    const hidesBackup = slot === "primary" && fallback?.provider === provider;
    return void save({ imageGen: { [slot]: { provider }, ...(hidesBackup ? { fallback: null } : {}) } });
  };

  const providers = auto ? CONNECTIONS : [primary.provider, ...(fallback ? [fallback.provider] : [])].filter((provider, index, all) => all.indexOf(provider) === index);

  const signInOnly = primary.provider === "chatgpt";
  const statusText = status?.ready
    ? auto && !signInOnly ? t("imageGen.status.auto") : primary.configured
      ? t("imageGen.status.ready", { provider: PROVIDER_LABEL[primary.provider] })
      : t("imageGen.status.backupOnly", { provider: PROVIDER_LABEL[fallback!.provider] })
    : signInOnly && !auto ? t("imageGen.status.needsChatgpt") : t("media.status.notReady");
  return (
    <>
      <SettingsGroup label={t("settings.ai.images")} block="images"
        description={<>{t("imageGen.introShort")}{" "}<LearnMore onClick={() => setMore((open) => !open)} /></>}
        footnote={<span role="status" data-testid="image-gen-status" className="inline-flex items-center">
          {status?.ready ? <StatusDot tone={auto || primary.configured ? "success" : "warning"} /> : <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />}
          {statusText}
        </span>}>
        {more && <p data-image-gen-more="" className="px-4 text-[12px] leading-4 text-ink-secondary">{t("imageGen.intro")}</p>}
        {imageEngineLines(state.instances, status?.ready === true).map((line) => <p key={line} data-image-gen-engine="" className="px-4 text-[12px] leading-4 text-ink-secondary">{line}</p>)}
        <SettingsRows selectWidth={200}>
          <SlotRow
            slot="primary" provider={auto ? null : primary.provider} model={primary.model} configured={primary.configured} liveModels={liveModels} auto={auto}
            disabled={saving || !state.config} onProvider={chooseProvider} onModel={(model) => void save({ imageGen: { primary: { provider: primary.provider, model } } })}
          />
          {!auto && <SlotRow
            slot="fallback" provider={fallback?.provider ?? null} model={fallback?.model ?? ""} configured={fallback?.configured === true} exclude={primary.provider} liveModels={liveModels}
            disabled={saving || !state.config} onProvider={chooseProvider} onModel={(model) => fallback && void save({ imageGen: { fallback: { provider: fallback.provider, model } } })}
          />}
          <SettingRow title={t("imageGen.maxPerTurn.label")} subtitle={t("imageGen.maxPerTurn.help")} message={error ? <span role="alert" className="text-danger">{error}</span> : undefined}>
            <Select
              data-testid="image-gen-max"
              value={String(status?.maxPerTurn ?? IMAGE_MAX_PER_TURN_DEFAULT)}
              onChange={(event) => void save({ imageGen: { maxPerTurn: Number(event.target.value) } })}
              disabled={saving || !state.config}
              aria-label={t("imageGen.maxPerTurn.label")}
            >
              {Array.from({ length: 10 }, (_, index) => index + 1).map((count) => <option key={count} value={count}>{count}</option>)}
            </Select>
          </SettingRow>
          {[primary, fallback].some((slot) => slot?.provider === "chatgpt") && (
            <SettingRow title={t("imageGen.chatgptQuality.label")} subtitle={t("imageGen.chatgptQuality.help")}>
              <Select
                data-testid="image-gen-chatgpt-quality"
                value={status?.chatgptQuality ?? "medium"}
                onChange={(event) => void save({ imageGen: { chatgptQuality: event.target.value as ImageComplexity } })}
                disabled={saving || !state.config}
                aria-label={t("imageGen.chatgptQuality.label")}
              >
                {IMAGE_COMPLEXITIES.map((level) => <option key={level} value={level}>{t(`imageGen.complexity.${level}` as LocaleKey)}</option>)}
              </Select>
            </SettingRow>
          )}
          {!auto && [primary, fallback].some((slot) => slot && supportsImageComplexity(slot)) && (
            <SettingRow title={t("imageGen.complexity.label")} subtitle={t("imageGen.complexity.help")}>
              <Select
                data-testid="image-gen-complexity"
                value={status?.complexity ?? "high"}
                onChange={(event) => void save({ imageGen: { complexity: event.target.value as ImageComplexity } })}
                disabled={saving || !state.config}
                aria-label={t("imageGen.complexity.label")}
              >
                {IMAGE_COMPLEXITIES.map((level) => <option key={level} value={level}>{t(`imageGen.complexity.${level}` as LocaleKey)}</option>)}
              </Select>
            </SettingRow>
          )}
        </SettingsRows>
      </SettingsGroup>

      {providers.map((provider) => provider === "higgsfield"
        ? <HiggsfieldCard key={provider} connected={[primary, fallback].some((slot) => slot?.provider === provider && slot.configured)} />
        : provider === "chatgpt" ? <ChatGptCard key={provider} connected={[primary, fallback].some((slot) => slot?.provider === provider && slot.configured)} />
        : provider === "custom" ? <CustomEndpointCard key={provider} status={status} />
        : <ConnectionCard key={provider} provider={provider} status={status} />)}
    </>
  );
}

function SlotRow({ slot, provider, model, configured, exclude, liveModels, disabled, onProvider, onModel, auto = false }: {
  slot: Slot;
  /** The base offers Automatic, and it is on. */
  auto?: boolean;
  provider: ImageProvider | null;
  model: string;
  configured: boolean;
  exclude?: ImageProvider;
  liveModels: LiveLists;
  disabled: boolean;
  onProvider: (slot: Slot, value: string) => void;
  onModel: (model: string) => void;
}) {
  const chatgptOffered = useStoreSelector((current) => current.config?.imageGen?.chatgptSignIn === true);
  const label = t(slot === "primary" ? "imageGen.primary.label" : "imageGen.fallback.label");
  return (
    <>
      <SettingRow
        title={label}
        subtitle={auto ? t(chatgptOffered ? "imageGen.auto.help" : "media.auto.help") : provider && !configured ? t(provider === "custom" ? "imageGen.slot.needsConnection" : provider === "higgsfield" ? "imageGen.slot.needsHiggsfield" : provider === "chatgpt" ? "imageGen.slot.needsChatgpt" : "media.slot.needsConnection") : t(slot === "primary" ? "imageGen.primary.help" : "imageGen.fallback.help")}
      >
        <Select
          data-testid={`image-gen-${slot}`}
          value={auto ? AUTO : provider ?? ""}
          onChange={(event) => onProvider(slot, event.target.value)}
          disabled={disabled}
          aria-label={label}
        >
          {slot === "primary" && <option value={AUTO}>{t("media.auto")}</option>}
          {slot === "fallback" && <option value="">{t("imageGen.fallback.none")}</option>}
          {IMAGE_PROVIDERS.filter((option) => option !== exclude && (option !== "chatgpt" || chatgptOffered || provider === "chatgpt")).map((option) => <option key={option} value={option}>{PROVIDER_LABEL[option]}</option>)}
        </Select>
      </SettingRow>
      {provider && <ModelRow slot={slot} slotLabel={label} provider={provider} model={model} list={liveProvider(provider) ? liveModels[provider] : undefined} disabled={disabled} onModel={onModel} />}
    </>
  );
}

function ModelRow({ slot, slotLabel, provider, model, list, disabled, onModel }: {
  slot: Slot;
  slotLabel: string;
  provider: ImageProvider;
  model: string;
  /** The provider's own list, once read; absent for a provider with a fixed one. */
  list?: LiveImageModels;
  disabled: boolean;
  onModel: (model: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const live = list && list.source !== "builtin" ? list.models : null;
  const choices: ModelChoice[] = live ?? IMAGE_MODEL_CHOICES[provider].map((choice) => ({ ...choice, group: "recommended" }));
  const typing = draft !== null || choices.length === 0;
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft.trim() && draft.trim() !== model) onModel(draft.trim());
  };
  const pick = (value: string) => {
    if (value === OTHER_MODEL) return setDraft(model);
    setDraft(null);
    onModel(value);
  };
  return (
    <SettingRow
      title={t("decider.model.label")}
      subtitle={list?.source === "builtin" ? t("media.model.builtinNote", { provider: PROVIDER_LABEL[provider] }) : undefined}
    >
      <div className="flex flex-wrap items-center justify-end gap-2">
        {choices.length > 0 && (
          <Select
            data-testid={`image-gen-${slot}-model`}
            value={typing ? OTHER_MODEL : model}
            onChange={(event) => pick(event.target.value)}
            disabled={disabled}
            aria-label={t("imageGen.model.label", { slot: slotLabel })}
          >
            {model && !choices.some((choice) => choice.id === model) && <option value={model}>{model}</option>}
            {(["recommended", "more"] as const).map((group) => {
              const inGroup = choices.filter((choice) => choice.group === group);
              return inGroup.length > 0 && (
                <optgroup key={group} label={t(group === "recommended" ? "decider.model.recommended" : "decider.model.more")}>
                  {inGroup.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
                </optgroup>
              );
            })}
            <option value={OTHER_MODEL}>{t("imageGen.model.other")}</option>
          </Select>
        )}
        {typing && (
          <input
            value={draft ?? model}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => event.key === "Enter" && commit()}
            disabled={disabled}
            placeholder={IMAGE_DEFAULT_MODELS[provider] || t("imageGen.model.placeholder")}
            aria-label={t("imageGen.model.idLabel", { slot: slotLabel })}
            autoComplete="off"
            spellCheck={false}
            className={cn(SETTINGS_INLINE_INPUT, "w-[200px] text-left")}
          />
        )}
      </div>
    </SettingRow>
  );
}

function HiggsfieldCard({ connected }: { connected: boolean }) {
  const dispatch = useStoreDispatch();
  return (
    <SettingsGroup label={PROVIDER_LABEL.higgsfield} block="images-higgsfield">
      <SettingsRows>
        <div className="flex flex-col gap-2 px-4 pb-4 pt-3" data-image-higgsfield="">
          <span role="status" className="flex items-center text-[13px] leading-[18px] text-ink-secondary">
            {connected ? <StatusDot tone="success" /> : <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />}
            {t(connected ? "imageGen.higgsfield.connected" : "imageGen.higgsfield.notConnected")}
          </span>
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("imageGen.higgsfield.help", { app: productName() })}</p>
          <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
            <button type="button" onClick={() => dispatch({ type: "togglePlugins", open: true, surface: "apps" })} className="ui-button ui-button-md cursor-pointer rounded-full">
              {t("imageGen.higgsfield.open")}
            </button>
          </div>
        </div>
      </SettingsRows>
    </SettingsGroup>
  );
}

function ChatGptCard({ connected }: { connected: boolean }) {
  return (
    <SettingsGroup label={PROVIDER_LABEL.chatgpt} block="images-chatgpt">
      <SettingsRows>
        <div className="flex flex-col gap-2 px-4 pb-4 pt-3" data-image-chatgpt="">
          <span role="status" className="flex items-center text-[13px] leading-[18px] text-ink-secondary">
            {connected ? <StatusDot tone="success" /> : <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />}
            {t(connected ? "imageGen.chatgpt.connected" : "imageGen.chatgpt.notConnected")}
          </span>
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("imageGen.chatgpt.help", { app: productName() })}</p>
        </div>
      </SettingsRows>
    </SettingsGroup>
  );
}

async function testProvider(provider: ImageProvider) {
  return imageTestText(provider, await api<ImageProviderTest>("/api/images/test", { method: "POST", body: JSON.stringify({ provider }) }));
}

function ConnectionCard({ provider, status }: { provider: ConnectionProvider; status: ImageGenStatus | undefined }) {
  const dispatch = useStoreDispatch();
  const separate = provider === "openai" || provider === "gemini" ? SEPARATE_KEYS[provider] : null;
  const separateKey = separate?.saved(status) && {
    remove: async () => {
      const next: ConfigStatus = await (window.ogb?.setCredential
        ? window.ogb.setCredential(separate.credential, "")
        : api("/api/config", { method: "PUT", body: JSON.stringify(separate.patch) }));
      dispatch({ type: "configStatus", config: next });
    },
  };
  // OpenRouter's and ModelGo's verdicts also cover the models they checked; once those change it no longer applies. Others check only the key.
  const scope = provider === "openrouter" || provider === "modelgo" ? [status?.primary, status?.fallback].filter((slot) => slot?.provider === provider).map((slot) => slot?.model).join(" ") : "";
  return (
    <MediaConnectionCard
      connection={provider} block={`images-${provider}`} connected={status?.connections?.[provider] === true} scope={scope}
      {...(separateKey ? { separateKey } : {})} test={() => testProvider(provider)}
    />
  );
}

/** A picture service of the person's own: its address and, when it asks for one, a key that goes nowhere else. */
function CustomEndpointCard({ status }: { status: ImageGenStatus | undefined }) {
  const dispatch = useStoreDispatch();
  const [value, setValue] = useState("");
  const [url, setUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [verdict, setVerdict] = useState<{ ok: boolean; text: string } | null>(null);
  const configured = status?.customKeyConfigured === true;
  const customUrl = url ?? status?.customUrl ?? "";

  const run = async (work: () => Promise<ConfigStatus>) => {
    setSaving(true);
    setError(null);
    setVerdict(null);
    try {
      dispatch({ type: "configStatus", config: await work() });
      setValue("");
      setUrl(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const saveKey = (key: string) => run(async () => window.ogb?.setCredential
    ? window.ogb.setCredential("customImageApiKey", key)
    : api("/api/config", { method: "PUT", body: JSON.stringify({ imageGen: { customApiKey: key } }) }));
  const saveUrl = () => run(async () => {
    const normalized = customUrl.trim() ? normalizeImageGenerationUrl(customUrl.trim()) : "";
    return api("/api/config", { method: "PUT", body: JSON.stringify({ imageGen: { customUrl: normalized } }) });
  });

  const test = async () => {
    setTesting(true);
    setVerdict(null);
    try {
      setVerdict(await testProvider("custom"));
    } catch (cause) {
      setVerdict({ ok: false, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setTesting(false);
    }
  };

  // The provider fold's key form (§6.5), in a card of its own: the fields, the key's status under it, one line of help,
  // then the buttons right-aligned 8 below. No divider inside: it is one form.
  return (
    <SettingsGroup label={PROVIDER_LABEL.custom} block="images-custom">
      <SettingsRows>
        <div className="flex flex-col gap-2 px-4 pb-4 pt-3" data-image-key-form="">
          <SettingsField label={t("imageGen.custom.url")}>
            <input
              type="url"
              value={customUrl}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void saveUrl()}
              onBlur={() => url !== null && void saveUrl()}
              disabled={saving}
              placeholder="http://127.0.0.1:4000/v1"
              autoComplete="off"
              className={SETTINGS_INPUT}
            />
          </SettingsField>
          <SettingsField label={t("imageGen.key.label")} hint={<span className="flex flex-col gap-1">
            <span role="status" className="flex items-center">{configured ? <StatusDot tone="success" /> : <span aria-hidden="true" className="mr-1.5 inline-block size-1.5 rounded-full bg-ink/20" />}{t(configured ? "imageGen.key.saved" : "imageGen.key.optional")}</span>
            {verdict && <span role="status" className={verdict.ok ? "text-ink-secondary" : "text-danger"}>{verdict.text}</span>}
            {error && <span role="alert" className="text-danger">{error}</span>}
          </span>}>
            <input
              type="password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && value.trim() && void saveKey(value.trim())}
              disabled={saving}
              placeholder={configured ? t("keys.replace") : t("keys.row.pasteKey")}
              aria-label={t("imageGen.key.custom")}
              autoComplete="off"
              spellCheck={false}
              className={SETTINGS_INPUT}
            />
          </SettingsField>
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("imageGen.custom.help", { app: productName() })}</p>
          <div className="flex items-center justify-end gap-2" data-settings-form-foot="">
            {configured && <button type="button" onClick={() => void saveKey("")} disabled={saving} data-danger="" className="settings-quiet mr-auto -ms-1.5 cursor-pointer">{t("keys.removeKey")}</button>}
            {configured && <button type="button" onClick={() => void test()} disabled={testing || saving} className="ui-button ui-button-md cursor-pointer rounded-full">{testing ? t("keys.testing") : t("keys.test")}</button>}
            <button type="button" onClick={() => void saveKey(value.trim())} disabled={saving || !value.trim()} className="ui-button ui-button-md cursor-pointer rounded-full">
              {saving ? t("settings.threads.saving") : t("common.save")}
            </button>
          </div>
        </div>
      </SettingsRows>
    </SettingsGroup>
  );
}
