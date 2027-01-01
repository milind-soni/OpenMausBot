import {WorkflowCopy} from "@/components/workflows/WorkflowCopy";
import { ExampleRun } from "@/components/workflows/ExampleRun";
import { useState, type ReactNode } from "react";
import { Clock, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { routineFinished, routineScheduleState, routineSignedOut } from "@/lib/routine-display";
import type { Routine } from "@/lib/routines";
import { scheduleLabel } from "@/lib/schedule-label";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { RoutineEditor } from "../RoutinesPage";
import { RoutineList } from "../routines/RoutineList";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import type { SimplePageId } from "./page-registry";
import { BotSwitch, headerIconButtonCls, labelIconButtonCls, ListHeading, NoteRow, panelCardSurfaceCls, RowIcon, rowCls, ShowMoreRow } from "./rows";

const ROUTINES_SHOWN = 3;

type Editing = Routine | "new" | null;

export function BotRoutineEditor({ bot, editing, onClose }: { bot: Bot; editing: Editing; onClose: () => void }) {
  if (!editing) return null;
  return <RoutineEditor key={bot.id} routine={editing === "new" ? undefined : editing} bots={[bot]} lockedBotId={bot.id} routinesOnly={isPlaceId(bot.id)} onClose={onClose} />;
}

export function useToggleRoutine() {
  const dispatch = useStoreDispatch();
  return (routine: Routine) => dispatch({ type: "updateRoutine", routineId: routine.id, patch: { enabled: !routine.enabled } });
}

function RoutinesSurface({ children }: { children: ReactNode }) {
  const advanced = useAdvancedMode();
  return <div data-panel-card-surface="" className={cn("py-1", panelCardSurfaceCls(advanced))}>{children}</div>;
}

function RoutineLines({ bot, routines, onEdit }: { bot: Bot; routines: readonly Routine[]; onEdit: (routine: Routine) => void }) {
  const toggle = useToggleRoutine();
  return routines.map((routine) => (
    <div key={routine.id} data-panel-routine={routine.id} className={cn(rowCls, "min-h-0 py-2 hover:bg-ink/[0.03]")}>
      <button type="button" onClick={() => onEdit(routine)} className="-my-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1 text-start">
        <RowIcon icon={Clock} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-ink-secondary" title={`${routine.name} · ${scheduleLabel(routine.schedule)}`}>
            <span className="text-[14px] font-medium text-ink">{routine.name}</span>
            {" · "}{scheduleLabel(routine.schedule)}
          </span>
          {routineSignedOut(routine) && <span className="block text-[13px] text-danger">{routineSignedOut(routine)}</span>}
          {!!routine.failureStreak && <span className="block text-[13px] text-danger">{t("routines.failureStreak", { count: routine.failureStreak })}</span>}
        </span>
      </button>
      {routineFinished(routine)
        ? <span className="shrink-0 text-[12px] text-ink-tertiary">{routineScheduleState(routine)}</span>
        : <BotSwitch color={bot.color} checked={routine.enabled} aria-label={t("routines.toggle", { name: routine.name })} onClick={() => toggle(routine)} />}
    </div>
  ));
}

function useRoutinesFailure() {
  return useStoreSelector((s) => s.config?.routinesUnreadable ? "unreadable" as const : s.routinesLoadState === "error" ? "error" as const : null);
}

export function RoutinesCard({ bot, routines, onOpen }: { bot: Bot; routines: readonly Routine[]; onOpen: (page: SimplePageId) => void }) {
  const [editing, setEditing] = useState<Editing>(null);
  const failure = useRoutinesFailure();
  const title = t("botSettings.simple.routines");
  const newRoutine = t("routines.newRoutine");
  const add = (
    <button type="button" data-panel-action="new-routine" aria-label={newRoutine} title={newRoutine} onClick={() => setEditing("new")} className={labelIconButtonCls}>
      <Plus size={14} aria-hidden="true" />
    </button>
  );
  return (
    <section data-panel-card="routines" aria-label={title}>
      {routines.length === 0 && failure ? <>
        <ListHeading>{title}</ListHeading>
        <RoutinesSurface>
          <div role="alert" data-panel-routines-failed={failure} className="px-3.5 py-2 text-[13px] leading-[1.35] text-danger">
            {t(failure === "unreadable" ? "routines.unreadable" : "routines.loadError")}
          </div>
          <ShowMoreRow data-panel-page="routines" onClick={() => onOpen("routines")} />
        </RoutinesSurface>
      </> : routines.length === 0 ? (
        <div data-panel-routines-empty="" className="mx-3.5 flex min-h-6 items-center justify-between gap-3">
          <span className="min-w-0 truncate text-[13px] text-ink-secondary">{t("botPanel.routines.none")}</span>
          <div className="-me-1 flex shrink-0">{add}</div>
        </div>
      ) : <>
        <ListHeading action={add}>{title}</ListHeading>
        <RoutinesSurface>
          <RoutineLines bot={bot} routines={routines.slice(0, ROUTINES_SHOWN)} onEdit={setEditing} />
          <ShowMoreRow data-panel-page="routines" onClick={() => onOpen("routines")} />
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
  const state = useStoreSelector((s) => ({ config: s.config, routineRuns: s.routineRuns, routinesLoadState: s.routinesLoadState }), sameFields), dispatch = useStoreDispatch();
  const toggle = useToggleRoutine();
  const routines = derived.botRoutines;
  const [editing, setEditing] = useState<Editing>(null);
  const loading = state.routinesLoadState === "loading" && routines.length === 0;
  const failed = state.routinesLoadState === "error" || Boolean(state.config?.routinesUnreadable);
  return (
    <>
      <ExampleRun team={!!state.config?.team} botId={bot.id}/>
      <WorkflowCopy routines={routines.map(({id,name})=>({id,name}))}/>
      {routines.length === 0 && !loading && !failed
        ? <RoutinesSurface><NoteRow>{t("botPanel.routines.emptyHint")}</NoteRow></RoutinesSurface>
        : <RoutineList
            routines={[...routines]}
            runs={state.routineRuns}
            pausedBots={state.config?.pausedBots}
            heldBots={state.config?.heldBots}
            loading={loading}
            error={state.routinesLoadState === "error"}
            unreadable={state.config?.routinesUnreadable}
            onOpen={setEditing}
            onLogs={isPlaceId(bot.id) ? undefined : (routine) => dispatch({ type: "showRoutines", section: "history", botId: bot.id, routineId: routine.id })}
            onToggle={toggle}
          />}
      <p className="mx-1 text-[13px] leading-normal text-ink-secondary">{t("botPanel.routines.ask", { name: bot.name })}</p>
      <BotRoutineEditor bot={bot} editing={adding ? "new" : editing} onClose={() => { setEditing(null); onAdding?.(false); }} />
    </>
  );
}
