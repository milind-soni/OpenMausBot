import { useState, type ReactNode } from "react";
import { Clock, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { routineFinished, routineScheduleState } from "@/lib/routine-display";
import type { Routine } from "@/lib/routines";
import { scheduleLabel } from "@/lib/schedule-label";
import type { Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { RoutineEditor } from "../RoutinesPage";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import type { SimplePageId } from "./page-registry";
import { BotSwitch, headerIconButtonCls, labelIconButtonCls, ListHeading, NoteRow, panelCardSurfaceCls, RowIcon, rowCls, RowText, ShowMoreRow } from "./rows";

const ROUTINES_SHOWN = 3;

type Editing = Routine | "new" | null;

function BotRoutineEditor({ bot, editing, onClose }: { bot: Bot; editing: Editing; onClose: () => void }) {
  if (!editing) return null;
  return <RoutineEditor key={bot.id} routine={editing === "new" ? undefined : editing} bots={[bot]} lockedBotId={bot.id} onClose={onClose} />;
}

function useToggleRoutine() {
  const dispatch = useStoreDispatch();
  return (routine: Routine) => dispatch({ type: "updateRoutine", routineId: routine.id, patch: { enabled: !routine.enabled } });
}

function RoutineRows({ bot, routines, onEdit }: { bot: Bot; routines: readonly Routine[]; onEdit: (routine: Routine) => void }) {
  const toggle = useToggleRoutine();
  return routines.map((routine) => (
    <div key={routine.id} data-panel-routine={routine.id} className={cn(rowCls, "min-h-0 py-2")}>
      <button type="button" onClick={() => onEdit(routine)} className="-my-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-[8px] py-1 text-start">
        <RowIcon icon={Clock} />
        <RowText
          title={<span className="block truncate">{routine.name}</span>}
          hint={<>
            <span className="block truncate">{scheduleLabel(routine.schedule)}</span>
            {!!routine.failureStreak && <span className="block text-danger">{t("routines.failureStreak", { count: routine.failureStreak })}</span>}
          </>}
        />
      </button>
      {routineFinished(routine)
        ? <span className="shrink-0 text-[12px] text-ink-tertiary">{routineScheduleState(routine)}</span>
        : <BotSwitch color={bot.color} checked={routine.enabled} aria-label={t("routines.toggle", { name: routine.name })} onClick={() => toggle(routine)} />}
    </div>
  ));
}

function RoutinesSurface({ children }: { children: ReactNode }) {
  const advanced = useAdvancedMode();
  return <div data-panel-card-surface="" className={cn("py-1", panelCardSurfaceCls(advanced))}>{children}</div>;
}

function RoutineLines({ bot, routines, onEdit }: { bot: Bot; routines: readonly Routine[]; onEdit: (routine: Routine) => void }) {
  const toggle = useToggleRoutine();
  return routines.map((routine) => (
    <div key={routine.id} data-panel-routine={routine.id} className={cn(rowCls, "min-h-0 py-2")}>
      <button type="button" onClick={() => onEdit(routine)} className="-my-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-[8px] py-1 text-start">
        <RowIcon icon={Clock} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-ink-secondary" title={`${routine.name} · ${scheduleLabel(routine.schedule)}`}>
            <span className="text-[14px] font-medium text-ink">{routine.name}</span>
            {" · "}{scheduleLabel(routine.schedule)}
          </span>
          {!!routine.failureStreak && <span className="block text-[13px] text-danger">{t("routines.failureStreak", { count: routine.failureStreak })}</span>}
        </span>
      </button>
      {routineFinished(routine)
        ? <span className="shrink-0 text-[12px] text-ink-tertiary">{routineScheduleState(routine)}</span>
        : <BotSwitch color={bot.color} checked={routine.enabled} aria-label={t("routines.toggle", { name: routine.name })} onClick={() => toggle(routine)} />}
    </div>
  ));
}

export function RoutinesCard({ bot, routines, onOpen }: { bot: Bot; routines: readonly Routine[]; onOpen: (page: SimplePageId) => void }) {
  const [editing, setEditing] = useState<Editing>(null);
  const title = t("botSettings.simple.routines");
  const newRoutine = t("routines.newRoutine");
  const add = (
    <button type="button" data-panel-action="new-routine" aria-label={newRoutine} title={newRoutine} onClick={() => setEditing("new")} className={labelIconButtonCls}>
      <Plus size={14} aria-hidden="true" />
    </button>
  );
  return (
    <section data-panel-card="routines" aria-label={title}>
      {routines.length === 0 ? (
        <div data-panel-routines-empty="" className="mx-3.5 flex min-h-6 items-center justify-between gap-3">
          <span className="min-w-0 truncate text-[13px] text-ink-secondary">{t("botPanel.routines.none")}</span>
          <div className="-me-1 flex shrink-0">{add}</div>
        </div>
      ) : <>
        <ListHeading action={add}>{title}</ListHeading>
        <RoutinesSurface>
          <RoutineLines bot={bot} routines={routines.slice(0, ROUTINES_SHOWN)} onEdit={setEditing} />
          {routines.length > ROUTINES_SHOWN && <ShowMoreRow data-panel-page="routines" onClick={() => onOpen("routines")} />}
        </RoutinesSurface>
      </>}
      <BotRoutineEditor bot={bot} editing={editing} onClose={() => setEditing(null)} />
    </section>
  );
}

export function NewRoutineButton({ onClick }: { onClick: () => void }) {
  const label = t("routines.newRoutine");
  return (
    <button type="button" data-panel-action="new-routine" aria-label={label} title={label} onClick={onClick} className={headerIconButtonCls}>
      <Plus size={16} aria-hidden="true" />
    </button>
  );
}

export function RoutinesPage({ bot, derived, adding = false, onAdding }: {
  bot: Bot;
  derived: ReturnType<typeof useBotSettingsDerived>;
  adding?: boolean;
  onAdding?: (open: boolean) => void;
}) {
  const state = useStoreSelector((s) => ({ config: s.config, routinesLoadState: s.routinesLoadState }), sameFields);
  const routines = derived.botRoutines;
  const [editing, setEditing] = useState<Editing>(null);
  const loading = state.routinesLoadState === "loading" && routines.length === 0;
  return (
    <>
      <RoutinesSurface>
        {state.routinesLoadState === "error" && <NoteRow tone="warn">{t("routines.loadError")}</NoteRow>}
        {state.config?.routinesUnreadable && <NoteRow tone="warn">{t("routines.unreadable")}</NoteRow>}
        {loading ? <NoteRow>{t("routines.loading")}</NoteRow>
          : routines.length === 0 ? <NoteRow>{t("botPanel.routines.emptyHint")}</NoteRow>
          : <RoutineRows bot={bot} routines={routines} onEdit={setEditing} />}
      </RoutinesSurface>
      <p className="mx-1 text-[13px] leading-normal text-ink-secondary">{t("botPanel.routines.ask", { name: bot.name })}</p>
      <BotRoutineEditor bot={bot} editing={adding ? "new" : editing} onClose={() => { setEditing(null); onAdding?.(false); }} />
    </>
  );
}
