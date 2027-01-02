import { EffortRow, ModelPicker } from "../ModelPicker";
import { PlacedModelPill } from "../PlacedModelPill";
import { isPlaceId } from "@/lib/place-chat";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { type Bot, type InstanceInfo } from "@/state/store";
import { useBotEditor } from "./BotEditorContext";
import { ProposalStatus } from "./ProposalStatus";
import { CheckWorkSetting } from "./CheckWorkSetting";
import { ThreadModelsLine } from "../ThreadModelsLine";
import { modelName } from "@/lib/simple-model-menu";
import { t } from "@/lib/i18n";
import { Select } from "../Select";
import { BackupReasoning } from "../BackupReasoning";
import { backupNote } from "@/lib/engine-rail";
import { customSignInBlocked } from "../../../shared/engine-sign-in";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { MAX_CONCURRENT_BOT_THREADS } from "../../../shared/bot-threads";
import { allowsImageInput } from "../../../shared/image-input";

export function ModelSection({ bot, defaultsMode = false }: { bot: Bot; defaultsMode?: boolean }) {
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances }), sameFields), dispatch = useStoreDispatch();
  const { draft } = useBotEditor();
  const modelVariants = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.capabilities?.modelVariants;
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl bg-card p-4">
        {isPlaceId(bot.id) ? <PlacedModelPill bot={bot} /> : <ModelPicker
          bot={bot}
          contained
          label={
            <div>
              <div className="text-[15px] font-medium text-ink">{t("model.section.default")}</div>
              <div className="mt-0.5 text-[13px] text-ink-secondary">
                {draft ? t("model.section.starting") : t("model.section.threads")}
              </div>
              <ProposalStatus bot={bot} kind="chief" />
            </div>
          }
        />}
        {!draft && <ThreadModelsLine bot={bot} className="mt-3" />}
        {!draft && bot.newThreadModel && (
          <div data-new-thread-model className="mt-3 text-[13px] text-ink-secondary">
            {t("model.section.newThreads", { model: modelName(state.instances.find((instance) => instance.instanceId === bot.newThreadModel!.instanceId),
              bot.newThreadModel.model, bot.newThreadModel.variant) })}
          </div>
        )}
        {!draft && <div className="mt-3 text-[13px] text-ink-secondary">{t("model.section.installationDefault")}</div>}
      </div>

      <EffortRow
        allowPersistent={!defaultsMode}
        bot={bot}
        className="rounded-xl bg-card p-4"
        label={
          <div>
            <div className="text-[15px] font-medium text-ink">{modelVariants ? t("model.simple.reasoning") : t("model.section.effort")}</div>
            {/* Codex applies a level to the whole thread and cannot take one back, so this says what the app sends, not where the engine ends up. */}
            <div className="mt-0.5 text-[13px] text-ink-secondary">
              {modelVariants ? (draft ? t("model.section.startingReasoning") : t("model.section.threads")) : t(bot.modelSelection.effort ? "model.section.effortHelp" : "model.section.effortHelpDefault")}
            </div>
            <ProposalStatus bot={bot} kind="chief" />
          </div>
        }
      />
      {!draft && <ImageModelRow bot={bot} />}
      {!draft && <CheckWorkSetting bot={bot} />}
      {!draft && <FallbackChain bot={bot} onChange={(fallback) => dispatch({ type: "updateBot", botId: bot.id, patch: { fallback } })} />}
      {!draft && !isPlaceId(bot.id) && state.config?.cacheKeepWarm && (
        <KeepWarmRow bot={bot} workspaceOn={state.config.cacheKeepWarm.enabled}
          onChange={(cacheKeepWarm) => dispatch({ type: "updateBot", botId: bot.id, patch: { cacheKeepWarm } })} />
      )}
      {!draft && state.config?.threads && state.config.cloudStarter !== true && (
        <ThreadLimitRow bot={bot} settings={state.config.threads.maxConcurrentPerBot}
          onChange={(maxThreads) => dispatch({ type: "updateBot", botId: bot.id, patch: { maxThreads } })} />
      )}
    </div>
  );
}

export function ImageModelRow({ bot }: { bot: Bot }) {
  const { instances } = useStoreSelector((s) => ({ instances: s.instances }), sameFields), dispatch = useStoreDispatch();
  const usable = instances
    .filter((instance) => instance.capabilities?.images === true && instance.capabilities?.nativeImageInput === true)
    .map((instance) => ({ instance, options: instance.models.options.filter(allowsImageInput) }))
    .filter(({ options }) => options.length > 0);
  const saved = bot.imageModelSelection;
  const value = saved ? `${saved.instanceId}\u0000${saved.model}` : "";
  const savedUsable = !saved || usable.some(({ instance, options }) => instance.instanceId === saved.instanceId && options.some((model) => model.id === saved.model));
  const choose = (next: string) => {
    if (!next) return void dispatch({ type: "updateBot", botId: bot.id, patch: { imageModelSelection: null } });
    const [instanceId, model] = next.split("\u0000");
    if (instanceId && model) dispatch({ type: "updateBot", botId: bot.id, patch: { imageModelSelection: { instanceId, model } } });
  };
  return (
    <div className="rounded-xl bg-card p-4" data-image-model>
      <label htmlFor="bot-image-model" className="text-[15px] font-medium text-ink">{t("model.imageRoute.title")}</label>
      <div className="mt-0.5 text-[13px] text-ink-secondary">{t("model.imageRoute.help")}</div>
      <Select id="bot-image-model" className="mt-3 max-w-full" value={value} onChange={(event) => choose(event.target.value)}>
        <option value="">{t("model.imageRoute.same")}</option>
        {saved && !savedUsable && (
          <option value={value} disabled>
            {t("model.imageRoute.unavailable", { model: modelName(instances.find((instance) => instance.instanceId === saved.instanceId), saved.model, saved.variant) })}
          </option>
        )}
        {usable.map(({ instance, options }) => (
          <optgroup key={instance.instanceId} label={instance.displayName || instance.driverKind}>
            {options.map((option) => (
              <option key={option.id} value={`${instance.instanceId}\u0000${option.id}`}>{option.label || option.id}</option>
            ))}
          </optgroup>
        ))}
      </Select>
      {usable.length === 0 && <p className="mt-2 text-[13px] text-ink-secondary">{t("model.imageRoute.none")}</p>}
    </div>
  );
}

export function ThreadLimitRow({ bot, settings, onChange }: { bot: Bot; settings: number; onChange: (value: number | null) => void }) {
  return (
    <div className="rounded-xl bg-card p-4" data-thread-limit>
      <label htmlFor="bot-thread-limit" className="text-[15px] font-medium text-ink">{t("settings.threads.title")}</label>
      <div className="mt-0.5 text-[13px] text-ink-secondary">{t("settings.threads.short")}</div>
      <Select className="mt-3 max-w-full" id="bot-thread-limit" value={bot.maxThreads ? String(bot.maxThreads) : ""}
        onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}>
        <option value="">{t("bot.threads.follow", { count: settings })}</option>
        {Array.from({ length: MAX_CONCURRENT_BOT_THREADS }, (_, i) => i + 1).map((limit) => <option key={limit} value={limit}>{limit}</option>)}
      </Select>
    </div>
  );
}

function KeepWarmRow({ bot, workspaceOn, onChange }: { bot: Bot; workspaceOn: boolean; onChange: (value: boolean | null) => void }) {
  const value = bot.cacheKeepWarm === true ? "on" : bot.cacheKeepWarm === false ? "off" : "follow";
  return (
    <div className="rounded-xl bg-card p-4">
      <label htmlFor="bot-cache-keepwarm" className="text-[15px] font-medium text-ink">{t("bot.keepWarm.title")}</label>
      <div className="mt-0.5 text-[13px] text-ink-secondary">{t("bot.keepWarm.help")}</div>
      <Select className="mt-3 max-w-full" id="bot-cache-keepwarm" value={value}
        onChange={(event) => onChange(event.target.value === "on" ? true : event.target.value === "off" ? false : null)}>
        <option value="follow">{t("bot.keepWarm.follow", { state: t(workspaceOn ? "bot.keepWarm.on" : "bot.keepWarm.off") })}</option>
        <option value="on">{t("bot.keepWarm.on")}</option>
        <option value="off">{t("bot.keepWarm.off")}</option>
      </Select>
    </div>
  );
}

export function FallbackChain({ bot, onChange }: { bot: Bot; onChange: (fallback: Bot["fallback"]) => void }) {
  const state = useStoreSelector((s) => ({ instances: s.instances }), sameFields);
  const chain = bot.fallback ?? [];
  // Backups may share an account with the main AI or each other, never a model.
  const taken = (instanceId: string, model: string, except?: number) =>
    (bot.modelSelection.instanceId === instanceId && bot.modelSelection.model === model)
    || chain.some((entry, at) => at !== except && entry.instanceId === instanceId && entry.model === model);
  const offeredBy = (instance: InstanceInfo | undefined) => {
    if (!instance || customSignInBlocked(instance)) return [];
    return instance.models.options.filter((model) => !model.orgBlocked && !model.needsCliUpdate && (instance.snapshot.authenticated !== false || model.custom));
  };
  // The default too must be one the account offers now: not blocked, and signed in unless it is a custom model.
  const defaultOffered = (instance: InstanceInfo) => {
    if (customSignInBlocked(instance)) return false;
    const listed = instance.models.options.find((model) => model.id === instance.models.default);
    return listed ? offeredBy(instance).includes(listed) : instance.snapshot.authenticated !== false;
  };
  const freeModel = (instance: InstanceInfo) => [...(defaultOffered(instance) ? [instance.models.default] : []), ...offeredBy(instance).map((model) => model.id)]
    .find((model) => model.trim() && !taken(instance.instanceId, model));
  const available = state.instances.filter((instance) =>
    instance.snapshot.state === "available" && Boolean(instance.models.default.trim()) && freeModel(instance) !== undefined);
  const nameOf = (instanceId: string) => state.instances.find((instance) => instance.instanceId === instanceId)?.displayName ?? instanceId;
  const main = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const backupLabel = (instance: InstanceInfo) => {
    const note = backupNote(main, instance);
    return note ? `${instance.displayName} · ${note}` : instance.displayName;
  };
  const modelsOf = (entry: NonNullable<Bot["fallback"]>[number], index: number) => {
    const offered = offeredBy(state.instances.find((candidate) => candidate.instanceId === entry.instanceId))
      .filter((model) => !taken(entry.instanceId, model.id, index));
    return offered.some((model) => model.id === entry.model) ? offered : [{ id: entry.model, label: entry.model }, ...offered];
  };

  const add = (instanceId: string) => {
    const instance = available.find((candidate) => candidate.instanceId === instanceId);
    const model = instance && freeModel(instance);
    if (!model || chain.length >= 5) return;
    onChange([...chain, { instanceId, model }]);
  };

  return (
    <div className="rounded-xl bg-card p-4">
      <div className="text-[15px] font-medium text-ink">{t("model.fallback.title")}</div>
      <div className="mt-0.5 text-[13px] text-ink-secondary">
        {t("model.fallback.uses")}
      </div>
      {chain.length > 0 && (
        <ol className="mt-3 flex flex-col gap-1">
          {chain.map((entry, index) => (
            <li key={index} className="flex items-center gap-2 rounded-lg bg-inset px-3 py-1.5 text-[13px]">
              <span className="w-4 shrink-0 tabular-nums text-ink-secondary">{index + 1}.</span>
              <span className="min-w-0 flex-1 truncate text-ink">{nameOf(entry.instanceId)}</span>
              <Select size="sm" className="max-w-[45%] shrink-0" value={entry.model}
                aria-label={t("model.fallback.model", { name: nameOf(entry.instanceId) })}
                onChange={(event) => onChange(chain.map((candidate, at) => at === index ? { instanceId: candidate.instanceId, model: event.target.value } : candidate))}>
                {modelsOf(entry, index).map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
              </Select>
              <BackupReasoning instance={state.instances.find((instance) => instance.instanceId === entry.instanceId)} selection={entry}
                onChange={(next) => onChange(chain.map((candidate, at) => at === index ? next : candidate))} />
              <button
                type="button"
                onClick={() => onChange(chain.filter((_, at) => at !== index))}
                aria-label={t("model.fallback.remove", { name: nameOf(entry.instanceId) })}
                className="shrink-0 rounded p-0.5 text-ink-secondary hover:text-ink"
              >
                <X size={13} />
              </button>
            </li>
          ))}
        </ol>
      )}
      {chain.length < 5 && (
        <div className={cn("flex items-center gap-2", chain.length > 0 ? "mt-2" : "mt-3")}>
          <Select size="sm"
            value=""
            onChange={(event) => add(event.target.value)}
            aria-label={t("model.fallback.add")}
            disabled={available.length === 0}
          >
            <option value="">{available.length === 0 ? t("model.fallback.none") : t("model.fallback.addOption")}</option>
            {available.map((instance) => (
              <option key={instance.instanceId} value={instance.instanceId}>
                {backupLabel(instance)}
              </option>
            ))}
          </Select>
        </div>
      )}
    </div>
  );
}
