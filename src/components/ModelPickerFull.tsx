import { useState } from "react";
import { Check, KeyRound, Loader2, Plus, Search } from "lucide-react";
import { api, type Bot, type InstanceInfo } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useShowInstances } from "@/state/use-show-instances";
import { engineDisplayName, isClaudeAccount, SIGN_IN_FAMILY_LABEL, signInFamily, splitEngineRail, type SignInFamily } from "@/lib/engine-rail";
import { modelOptionLabel } from "@/lib/model-label";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { InstanceProviderMark, PresetProviderMark } from "./ProviderIcons";
import { hasSavedApiKey, needsCli, needsSignIn } from "./EngineSetup";
import { MENU_META, MENU_ROW } from "./menu-recipe";
import { Select } from "./Select";

type ModelOption = InstanceInfo["models"]["options"][number];

export function engineStatus(instance: InstanceInfo): string {
  if (needsCli(instance)) return t("model.setupRequired");
  if (needsSignIn(instance)) return t("model.signInRequired");
  return instance.snapshot.version ?? t("model.ready");
}

export function apiKeysLabel(instances: InstanceInfo[]): string {
  return t(instances.some(hasSavedApiKey) ? "model.addOrChangeApiKeys" : "model.addApiKeys");
}

export function ModelRow({ option, current, defaultId, botModel = false, onPick }: {
  option: ModelOption;
  current: boolean;
  defaultId: string;
  botModel?: boolean;
  onPick: () => void;
}) {
  const needsUpdate = option.needsCliUpdate !== undefined;
  const blocked = option.orgBlocked === true || needsUpdate;
  const reason = needsUpdate ? t("chat.claudeUpdate.offer") : t("model.orgBlocked");
  const meta = needsUpdate ? t("engines.updateClaude") : blocked ? reason : [option.provider, option.id === defaultId ? t("model.effort.default") : undefined].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      data-menu-row
      data-current-model={current || undefined}
      data-org-blocked={blocked || undefined}
      disabled={blocked}
      aria-pressed={current}
      aria-label={blocked ? `${option.label} · ${reason}` : undefined}
      title={blocked ? reason : option.provider ? t("model.provider", { name: option.provider }) : undefined}
      onClick={onPick}
      className={MENU_ROW}
    >
      <span className="min-w-0 flex-1 truncate">{modelOptionLabel(option)}</span>
      {botModel && <span data-bot-model className="shrink-0 text-[12px] leading-4 text-ink-tertiary">{t("model.botModelTag")}</span>}
      {meta && <span className={MENU_META}>{meta}</span>}
      {option.loaded && (
        <span className="flex shrink-0 items-center gap-1 text-[12px] leading-4 text-ink-tertiary">
          <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
          {t("model.loadedNow")}
        </span>
      )}
      {current && <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />}
    </button>
  );
}

export function FollowBotModelRow({ name, model, follows, onPick }: { name: string; model: string; follows: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      data-follow-bot-model
      data-menu-row
      aria-pressed={follows}
      onClick={onPick}
      className="flex h-9 w-full shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-ink/10 px-3.5 text-left text-[13px] leading-[18px] text-ink hover:bg-ink/[0.06] focus:bg-ink/[0.06]"
    >
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium">{t("model.useBotModel", { name })}</span>
        <span className="truncate text-[12px] leading-4 text-ink-tertiary">{model}</span>
      </span>
      {follows && <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />}
    </button>
  );
}

export function ModelSearch({ value, onChange, local }: { value: string; onChange: (value: string) => void; local: boolean }) {
  return (
    <div className="group/search flex h-9 shrink-0 items-center gap-2 border-b-[0.5px] border-ink/10 px-3.5">
      <Search size={16} className="shrink-0 text-ink-tertiary group-focus-within/search:text-ink-secondary" aria-hidden="true" />
      <input
        data-menu-search
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={t("model.search")}
        aria-label={local ? t("model.searchLocal") : t("model.search")}
        className="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] text-ink outline-none placeholder:text-ink-tertiary"
      />
    </div>
  );
}

export type RailProvider = {
  instance: InstanceInfo;
  target: InstanceInfo;
  label: string;
  selected: boolean;
};

export function railProviders(instances: InstanceInfo[], selectedInstance: InstanceInfo | undefined,
  claudeInstance: InstanceInfo | undefined, openaiInstance: InstanceInfo | undefined) {
  const firstOf: Record<SignInFamily, InstanceInfo | undefined> = {
    claude: instances.find((instance) => isClaudeAccount(instance) && instance.claudeAccount?.isDefault)
      ?? instances.find(isClaudeAccount),
    openai: instances.find((instance) => signInFamily(instance) === "openai"),
  };
  const opensOn: Record<SignInFamily, InstanceInfo | undefined> = { claude: claudeInstance, openai: openaiInstance };
  const providers = instances.filter((instance) => {
    const family = signInFamily(instance);
    return !family || instance === firstOf[family];
  });
  const entry = (instance: InstanceInfo): RailProvider => {
    const family = signInFamily(instance);
    return {
      instance,
      target: family ? opensOn[family] ?? instance : instance,
      label: family ? SIGN_IN_FAMILY_LABEL[family] : engineDisplayName(instance),
      selected: family ? signInFamily(selectedInstance) === family : instance.instanceId === selectedInstance?.instanceId,
    };
  };
  const { subscription, api, custom } = splitEngineRail(providers);
  return { subscription: subscription.map(entry), api: api.map(entry), custom: custom.map(entry) };
}

const RAIL_LABEL = "pb-0.5 text-center text-[11px] leading-[14px] text-ink-tertiary";

export function ModelEngineRail({ instances, selectedInstance, claudeInstance, openaiInstance, onSelect, onAddApiKeys, onSetUpGlm, glmSetup }: {
  instances: InstanceInfo[];
  selectedInstance?: InstanceInfo;
  claudeInstance?: InstanceInfo;
  openaiInstance?: InstanceInfo;
  onSelect: (instance: InstanceInfo) => void;
  onAddApiKeys?: () => void;
  onSetUpGlm?: () => void;
  glmSetup?: boolean;
}) {
  const { subscription, api, custom: local } = railProviders(instances, selectedInstance, claudeInstance, openaiInstance);
  const railButton = ({ instance, target, selected, label }: RailProvider) => {
    const attention = needsCli(target) || needsSignIn(target) || Boolean(target.snapshot.update);
    const managedBy = target.policy ? t("policy.managedBy", { organization: target.policy.organizationName }) : undefined;
    return (
      <button
        type="button"
        key={instance.instanceId}
        onClick={() => onSelect(target)}
        aria-label={managedBy ? `${label} · ${managedBy}` : label}
        aria-pressed={selected}
        title={`${label} · ${managedBy ?? engineStatus(target)}`}
        className={cn(
          "group relative flex size-9 shrink-0 items-center justify-center rounded-[8px]",
          selected ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]",
          managedBy && "opacity-40",
        )}
      >
        <InstanceProviderMark instance={target} size={18} subtle={!selected} />
        {target.access === "api" && (
          <span data-rail-key-badge className="absolute bottom-0 left-0 flex size-3.5 items-center justify-center rounded-full bg-menu text-ink-secondary">
            <KeyRound size={9} aria-hidden="true" />
          </span>
        )}
        {attention && <span className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-menu" />}
      </button>
    );
  };
  return (
    <div className="flex w-14 shrink-0 flex-col gap-1 overflow-y-auto border-r-[0.5px] border-ink/10 p-2">
      {subscription.length > 0 && <div className={cn(RAIL_LABEL, "pt-0.5")}>{t("model.rail.cloud")}</div>}
      {subscription.map(railButton)}
      {(api.length > 0 || onAddApiKeys || onSetUpGlm) && <div className={cn(RAIL_LABEL, subscription.length > 0 ? "pt-2" : "pt-0.5")}>{t("model.rail.apiKeys")}</div>}
      {api.map(railButton)}
      {onSetUpGlm && (
        <button type="button" data-model-glm-setup onClick={onSetUpGlm} aria-pressed={glmSetup}
          aria-label={t("apiInstances.glmSetup")} title={t("apiInstances.glmSetup")}
          className={cn("flex size-9 shrink-0 items-center justify-center rounded-[8px] text-ink", glmSetup ? "bg-ink/[0.08]" : "hover:bg-ink/[0.06]")}>
          <PresetProviderMark preset="zai" size={18} />
        </button>
      )}
      {onAddApiKeys && (
        <button
          type="button"
          data-rail-add-api-key
          onClick={onAddApiKeys}
          aria-label={apiKeysLabel(instances)}
          title={apiKeysLabel(instances)}
          className="flex size-9 shrink-0 items-center justify-center rounded-[8px] border border-dashed border-ink/20 text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink"
        >
          <Plus size={16} aria-hidden="true" />
        </button>
      )}
      {local.length > 0 && <div className={cn(RAIL_LABEL, "pt-2")}>{t("model.rail.local")}</div>}
      {local.map(railButton)}
    </div>
  );
}

export function providerUsedBy(bots: Bot[], instanceId: string): number {
  return bots.filter((candidate) => candidate.modelSelection.instanceId === instanceId
    || candidate.fallback?.some((backup) => backup.instanceId === instanceId)).length;
}

/** Hide requests are keyed by provider and held by the picker, so a pending hide or its error stays with its own provider when the user navigates. */
export function useProviderHides() {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const mark = (instanceId: string, on: boolean) => setBusy((previous) => {
    const next = new Set(previous);
    if (on) next.add(instanceId); else next.delete(instanceId);
    return next;
  });
  const report = (instanceId: string, message: string | null) => setErrors((previous) => {
    const next = { ...previous };
    if (message) next[instanceId] = message; else delete next[instanceId];
    return next;
  });
  return { busy, errors, mark, report };
}

export function ModelProviderHideButton({ instance, hides, onHidden }: {
  instance: InstanceInfo;
  hides: ReturnType<typeof useProviderHides>;
  onHidden: (hiddenId: string, instances: InstanceInfo[]) => void;
}) {
  const showInstances = useShowInstances();
  const id = instance.instanceId;
  // Subscribes to the count alone, so another bot's turn does not redraw the picker.
  const usedBy = useStoreSelector((s) => providerUsedBy(s.bots, id));
  const busy = hides.busy.has(id);
  const hide = () => {
    if (busy || usedBy > 0) return;
    hides.mark(id, true);
    hides.report(id, null);
    void api(`/api/instances/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ hidden: true }) })
      .then(async (answer) => {
        await showInstances(answer).catch(() => {});
        const instances = (answer as { instances?: InstanceInfo[] }).instances;
        if (Array.isArray(instances)) onHidden(id, instances);
      })
      .catch((cause) => hides.report(id, cause instanceof Error ? cause.message : String(cause)))
      .finally(() => hides.mark(id, false));
  };
  const blocked = usedBy > 0;
  return (
    <button
      type="button"
      data-hide-provider={instance.instanceId}
      onClick={hide}
      disabled={busy || blocked}
      title={blocked ? t("accounts.inUse", { count: String(usedBy) }) : t("model.hideProviderHint")}
      className="shrink-0 rounded-md px-2 text-[12px] leading-4 text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
    >
      {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : t("engines.hide")}
    </button>
  );
}

export function ClaudeAccountSelect({ accounts, selectedId, onSelect }: {
  accounts: InstanceInfo[];
  selectedId: string;
  onSelect: (instance: InstanceInfo) => void;
}) {
  return (
    <label className="mt-2 flex min-w-0 items-center gap-2 text-[12px] leading-4 text-ink-secondary">
      <span>{t("model.account")}:</span>
      <Select size="sm" variant="quiet" className="flex-1"
        aria-label={t("model.account")}
        value={selectedId}
        onChange={(event) => {
          const account = accounts.find((instance) => instance.instanceId === event.target.value);
          if (account) onSelect(account);
        }}
      >
        {accounts.map((account) => <option key={account.instanceId} value={account.instanceId}>{engineDisplayName(account)}</option>)}
      </Select>
    </label>
  );
}
