import { useRef } from "react";
import { ChevronsUpDown, Plus, X } from "lucide-react";

import { useAiSwitchPanelThread } from "@/lib/ai-switch";
import { cn } from "@/lib/cn";
import { configuredModelInstances } from "@/lib/engine-rail";
import { t } from "@/lib/i18n";
import { modelLabel } from "@/lib/model-label";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { currentTaskBot, type Bot, type ModelSelection } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { resolveTaskRouting, type TaskRoutingDefaults, type TaskRoutingTier, type TaskTierName } from "../../../shared/model-routing";
import { offeredEffortLevels, type EffortLevel } from "../../../shared/wire";
import { BackupChooser, MAX_BACKUPS, useBackups } from "../bot-panel/BackupAis";
import { variantChoices, variantLabel } from "../model-picker-reasoning";
import { effortLabel, ModelPicker } from "../ModelPicker";
import { ModelTriggerLook } from "../ModelPickerTrigger";
import { InstanceProviderMark } from "../ProviderIcons";
import type { BotPageContext } from "./BotPanelHome";
import type { BotReach } from "./BotPages";
import { PanelRow, MenuRow, ROW_BUTTON, ROW_VALUE, RowGroup, RowNote, StillRow, SwitchRow, type Choice } from "./PanelRows";
import { ownConversationOpen } from "./conversations";
import { COLUMN_ROW } from "./look";

/** Whose model this person's page is about: the bot's own; for a member, the conversation's they have open, which is
 * all the server lets them change there; null where they may change neither. */
export function useModelOf(bot: Bot, reach: BotReach): { shown: Bot; threadId?: string } | null {
  const member = useOwnerOrAdmin() === false;
  if (member && ownConversationOpen(bot)) return { shown: currentTaskBot(bot), threadId: bot.threadId };
  return member && reach.level !== "edit" ? null : { shown: bot };
}

export function useModelName(selection: ModelSelection): string {
  const instance = useStoreSelector((state) => state.instances.find((candidate) => candidate.instanceId === selection.instanceId));
  return modelLabel(instance, selection.model);
}

const End = () => <ChevronsUpDown size={16} aria-hidden="true" className="-ms-1.5 shrink-0 text-ink-tertiary" />;

function PickerRow({ bot, threadId }: { bot: Bot; threadId?: string }) {
  const asked = useAiSwitchPanelThread(bot.id), thread = asked ?? threadId;
  return (
    <ModelTriggerLook.Provider value={({ active, name, attention, ...button }) => (
      <button {...button} className={cn(COLUMN_ROW, "aria-expanded:bg-ink/[0.045]")}>
        <span className="min-w-24 flex-1">
          <span className="block">{t("model.simple.model")}</span>
          {attention && <span className="block text-[14px] text-warning">{attention}</span>}
        </span>
        {active && <InstanceProviderMark instance={active} size={16} subtle />}
        <span className={cn(ROW_VALUE, "-ms-1.5 max-w-[65%]")}>{name}</span>
        <End />
      </button>
    )}>
      <ModelPicker key={thread ?? "bot"} bot={thread ? currentTaskBot(bot, thread) : bot} contained setsBotModel threadId={thread} />
    </ModelTriggerLook.Provider>
  );
}

/** A member's pick for the bot itself: the menu above always writes the open conversation too, which is not theirs. */
function BotsOwnPickerRow({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch(), name = useModelName(bot.modelSelection);
  if (bot.busy) return <StillRow label={t("model.simple.model")}><span className={ROW_VALUE}>{name}</span></StillRow>;
  return (
    <BackupChooser main bot={bot} current={bot.modelSelection} exclude={new Set()} label={`${t("model.simple.model")}: ${name}`} className={COLUMN_ROW}
      onPick={(selection) => dispatch({ type: "setModel", botId: bot.id, selection })}>
      <span className="min-w-24 flex-1">{t("model.simple.model")}</span>
      <span className={cn(ROW_VALUE, "max-w-[65%]")}>{name}</span>
      <End />
    </BackupChooser>
  );
}

const DEFAULT = "";

function ReasoningRow({ bot, threadId }: { bot: Bot; threadId?: string }) {
  const dispatch = useStoreDispatch();
  const instances = useStoreSelector((state) => state.instances), modelVariantSessions = useStoreSelector((state) => state.modelVariantSessions);
  const { effort, variant, ...model } = bot.modelSelection;
  const instance = instances.find((candidate) => candidate.instanceId === model.instanceId);
  const variants = variantChoices({ instances, modelVariantSessions }, bot.modelSelection, threadId ?? bot.threadId);
  const choices: Choice<string>[] = variants
    ? variants.options.map((option) => ({ value: option.id, label: variantLabel(option, instance?.driverKind) }))
    : offeredEffortLevels(instance, model.model).map((level) => ({ value: level, label: effortLabel(level) }));
  if (!choices.length) return null;
  const choose = (value: string) => dispatch({ type: "setModel", botId: bot.id, threadId, selection: value === DEFAULT ? model : variants ? { ...model, variant: value } : { ...model, effort: value as EffortLevel } });
  return <MenuRow label={t("model.simple.reasoning")} value={(variants ? variant : effort) ?? DEFAULT} onChoose={choose} choices={[{ value: DEFAULT, label: t("model.effort.default") }, ...choices]} />;
}

function Backups({ bot, onChange }: { bot: Bot; onChange: (fallback: NonNullable<Bot["fallback"]>) => void }) {
  const { chain, others, describe } = useBackups(bot);
  const add = useRef<HTMLButtonElement>(null);
  return (
    <RowGroup label={t("botPanel.backups.title")} data-bot-group="backups">
      <RowNote>{t("botPanel.backups.when")}</RowNote>
      {chain.map((entry, index) => {
        const { instance, name, short, problem } = describe(entry);
        return (
          <StillRow key={index} label={short} data-bot-item={`backup:${entry.instanceId}`} icon={instance ? <InstanceProviderMark instance={instance} size={16} subtle /> : <span />}
            line={!instance ? t("model.simple.unavailable") : problem ? t("botPanel.backups.incompatible") : undefined} wrong={!instance || Boolean(problem)}>
            <button type="button" aria-label={t("botPanel.backups.remove", { model: name })} className={ROW_BUTTON}
              onClick={() => { onChange(chain.filter((_, at) => at !== index)); add.current?.focus({ preventScroll: true }); }}><X size={16} aria-hidden="true" /></button>
          </StillRow>
        );
      })}
      {chain.length < MAX_BACKUPS && (
        <BackupChooser bot={bot} current={null} exclude={others(null)} onPick={(picked) => onChange([...chain, picked])} label={t("model.fallback.add")} buttonRef={add} className={COLUMN_ROW}>
          {chain.length > 0 && <span className="flex w-7 shrink-0 justify-center"><Plus size={16} aria-hidden="true" className="text-ink-secondary" /></span>}
          <span className="min-w-0 flex-1 truncate">{t("model.fallback.add")}</span>
        </BackupChooser>
      )}
    </RowGroup>
  );
}

const sameModel = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const TASK_TIERS = [["free", "botPanel.model.taskRouting.free"], ["daily", "botPanel.model.taskRouting.daily"], ["advanced", "botPanel.model.taskRouting.advanced"]] as const;

function TaskRoutingRows({ bot, derived }: { bot: Bot; derived: BotPageContext["derived"] }) {
  const defaults = useStoreSelector((state) => state.config?.taskRoutingDefaults);
  const resolved = resolveTaskRouting(bot, defaults);
  const followsAuto = typeof bot.taskRouting !== "boolean";
  return (
    <>
      <div className="flex min-w-0 items-center">
        <SwitchRow data-bot-item="task-routing" label={t("botPanel.model.taskRouting")} line={t("botPanel.model.taskRoutingLine")} checked={resolved.enabled} onChange={() => derived.patch({ taskRouting: !resolved.enabled })} />
        {!followsAuto && <button type="button" aria-label={t("botPanel.model.taskRoutingFollowAuto")} className={ROW_BUTTON} onClick={() => derived.patch({ taskRouting: null })}>{t("botPanel.model.taskRoutingFollowAuto")}</button>}
      </div>
      {resolved.enabled && TASK_TIERS.map(([tier, key]) => <TaskRoutingTierRow key={tier} bot={bot} derived={derived} tier={tier} labelKey={key} defaults={defaults} />)}
    </>
  );
}

function TaskRoutingTierRow({ bot, derived, tier, labelKey, defaults }: {
  bot: Bot; derived: BotPageContext["derived"]; tier: TaskTierName; labelKey: (typeof TASK_TIERS)[number][1]; defaults: TaskRoutingDefaults | undefined;
}) {
  const stored = bot.taskRoutingTiers?.[tier];
  const following = stored == null;
  const off = stored === false;
  const custom = stored && typeof stored === "object" ? stored : null;
  const fallback = defaults?.[tier] ?? null;
  const shown = custom ?? (following ? fallback : null);
  const name = useModelName(shown ?? { instanceId: "", model: "" });
  const value = off ? t("botPanel.model.taskRoutingOff") : following ? t("botPanel.model.taskRoutingAppDefault", { model: shown ? name : t("botPanel.model.taskRoutingEmpty") }) : name;
  const setTier = (next: TaskRoutingTier | null) => derived.patch({ taskRoutingTiers: { ...bot.taskRoutingTiers, [tier]: next } });
  return (
    <div className="flex min-w-0 items-center">
      <BackupChooser bot={bot} current={shown} exclude={new Set()} label={t(labelKey)} className={cn(COLUMN_ROW, "min-w-0 flex-1")} onPick={(selection) => setTier(selection)}>
        <span className="min-w-24 flex-1">{t(labelKey)}</span>
        <span className={cn(ROW_VALUE, "max-w-[65%]")}>{value}</span>
        <End />
      </BackupChooser>
      {!off && <button type="button" aria-label={t("botPanel.model.taskRoutingTurnOff", { tier: t(labelKey) })} className={ROW_BUTTON} onClick={() => setTier(false)}>{t("botPanel.model.taskRoutingOff")}</button>}
      {!following && <button type="button" aria-label={t("botPanel.model.taskRoutingFollow", { tier: t(labelKey) })} className={ROW_BUTTON} onClick={() => setTier(null)}>{t("botPanel.model.taskRoutingUseDefault")}</button>}
    </div>
  );
}

export function ModelPage({ bot, derived, reach }: BotPageContext) {
  const dispatch = useStoreDispatch(), member = useOwnerOrAdmin() === false;
  const subject = useModelOf(bot, reach);
  const otherAi = useStoreSelector((state) => configuredModelInstances(state.instances).some((instance) => instance.instanceId !== bot.modelSelection.instanceId));
  if (!subject) return null;
  const { shown, threadId } = subject, edits = reach.level === "edit";
  return (
    <>
      <div className="flex flex-col">
        {threadId && <RowNote>{t("botPanel.thisConversation")}</RowNote>}
        {member && !threadId ? <BotsOwnPickerRow bot={bot} /> : <PickerRow bot={shown} threadId={threadId} />}
        <ReasoningRow bot={shown} threadId={threadId} />
        {edits && !threadId && <TaskRoutingRows bot={bot} derived={derived} />}
        {shown.busy && <RowNote>{t("botPanel.model.wait", { name: bot.name })}</RowNote>}
        {edits && threadId && !shown.busy && !sameModel(shown.modelSelection, bot.modelSelection) && (
          <PanelRow data-bot-action="model-everywhere" label={t("botPanel.model.everywhere")} opens={false} onClick={() => dispatch({ type: "setModel", botId: bot.id, selection: shown.modelSelection })} />
        )}
      </div>
      {edits && (otherAi || Boolean(bot.fallback?.length)) && <Backups bot={bot} onChange={(fallback) => derived.patch({ fallback })} />}
    </>
  );
}
