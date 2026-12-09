import { t } from "@/lib/i18n";
import { EffortRow, ModelPicker } from "../ModelPicker";
import { Select } from "../Select";
import { BotEditorStore, useStore, type Bot, type ModelSelection } from "@/state/store";

export function sameRoutineModel(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.instanceId === b.instanceId && a.model === b.model && a.effort === b.effort && a.variant === b.variant;
}

export function RoutineModelPicker({ bot, value, onChange }: {
  bot?: Bot;
  value: ModelSelection | null;
  onChange: (selection: ModelSelection | null) => void;
}) {
  const parent = useStore();
  if (!bot) return null;
  // Treat this as a draft: choosing a model doesn't edit the bot or a live thread.
  // The existing routine API still checks the bot’s actual permissions on save.
  const id = `routine-model-${bot.id}`;
  const draft: Bot = { ...bot, id, threadId: id, tasks: [], busy: false, approvalMode: "ask", autoApprove: false,
    modelSelection: value ?? bot.modelSelection };
  const scoped: ReturnType<typeof useStore> = { ...parent,
    state: { ...parent.state, bots: [draft, ...parent.state.bots] },
    flushBotPatches: async () => draft,
    dispatch: action => {
      if (action.type === "setModel" && action.botId === id) onChange(action.selection);
      else if (action.type === "toggleAppSettings" || action.type === "error") parent.dispatch(action);
    },
  };
  return <div className="space-y-2 rounded-xl border border-hairline/40 bg-inset/40 px-3 py-3" data-routine-model>
    <label className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink">
      <span>{t("routines.model.label")}</span>
      <Select aria-label={t("routines.model.control")} value={value ? "specific" : "default"}
        onChange={event => onChange(event.target.value === "default" ? null : { ...bot.modelSelection })}>
        <option value="default">{t("routines.model.default")}</option>
        <option value="specific">{t("routines.model.specific")}</option>
      </Select>
    </label>
    {value ? <BotEditorStore value={scoped}>
      <ModelPicker bot={draft} contained />
      <EffortRow bot={draft} compact label={<span className="text-[12px] text-ink-secondary">{t("botSettings.simple.thinking")}</span>} />
    </BotEditorStore> : null}
    <p className="text-[11px] leading-relaxed text-ink-secondary">{value
      ? t("routines.model.permissions")
      : t("routines.model.follows")}</p>
  </div>;
}
