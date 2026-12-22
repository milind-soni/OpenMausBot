import { useMemo } from "react";
import { t } from "@/lib/i18n";
import { EffortRow, ModelPicker } from "../ModelPicker";
import { Select } from "../Select";
import { BotEditorStore, type AppState, type Bot, type ModelSelection } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import { StoreRefContext } from "@/state/store-ref-context";
import { useStoreSource } from "@/state/store-select";

export function sameRoutineModel(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.instanceId === b.instanceId && a.model === b.model && a.effort === b.effort && a.variant === b.variant;
}

export function RoutineModelPicker({ bot, value, onChange }: {
  bot?: Bot;
  value: ModelSelection | null;
  onChange: (selection: ModelSelection | null) => void;
}) {
  const parent = useStoreSource();
  const draft = useMemo<Bot | null>(() => {
    if (!bot) return null;
    const id = `routine-model-${bot.id}`;
    return { ...bot, id, threadId: id, tasks: [], busy: false, approvalMode: "ask", autoApprove: false,
      modelSelection: value ?? bot.modelSelection };
  }, [bot, value]);
  // ModelPicker and EffortRow already select their rendered state. Project the
  // draft into that source so provider/model refreshes remain live without
  // making this form subscribe to the entire store or edit a live bot.
  const scoped = useMemo<StoreSource | null>(() => {
    if (!draft) return null;
    let base: AppState | undefined, projected: AppState | undefined;
    return { ...parent,
      getState: () => {
        const latest = parent.getState();
        if (latest !== base || !projected) {
          base = latest;
          projected = { ...latest, bots: [draft, ...latest.bots] };
        }
        return projected;
      },
      flushBotPatches: async () => draft,
      dispatch: action => {
        if (action.type === "setModel" && action.botId === draft.id) onChange(action.selection);
        else if (action.type === "toggleAppSettings" || action.type === "error") parent.dispatch(action);
      },
    };
  }, [parent, draft, onChange]);
  if (!bot || !draft || !scoped) return null;
  return <div className="space-y-2 rounded-xl border border-hairline/40 bg-inset/40 px-3 py-3" data-routine-model>
    <label className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink">
      <span>{t("routines.model.label")}</span>
      <Select aria-label={t("routines.model.control")} value={value ? "specific" : "default"}
        onChange={event => {
          if (event.target.value === "default") return onChange(null);
          const selection = { ...bot.modelSelection };
          if (selection.effort === "persistent") delete selection.effort;
          onChange(selection);
        }}>
        <option value="default">{t("routines.model.default")}</option>
        <option value="specific">{t("routines.model.specific")}</option>
      </Select>
    </label>
    {value ? <BotEditorStore value={{ ...scoped, state: scoped.getState() }}>
      <StoreSourceContext.Provider value={scoped}>
        <StoreRefContext.Provider value={{ dispatch: scoped.dispatch, state: scoped.getState }}>
          <ModelPicker bot={draft} contained />
          <EffortRow bot={draft} allowPersistent={false} compact label={<span className="text-[12px] text-ink-secondary">{t("botSettings.simple.thinking")}</span>} />
        </StoreRefContext.Provider>
      </StoreSourceContext.Provider>
    </BotEditorStore> : null}
    <p className="text-[11px] leading-relaxed text-ink-secondary">{value
      ? t("routines.model.permissions")
      : t("routines.model.follows")}</p>
  </div>;
}
