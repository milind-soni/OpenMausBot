import { useState } from "react";

import { t } from "@/lib/i18n";
import { routineFinished, routineHeldNote, routineScheduleState, routineSignedOut } from "@/lib/routine-display";
import type { Routine } from "@/lib/routines";
import { automationHold, rowWhen } from "@/lib/team-automations";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import { openBotThread, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { PENDING_KINDS, usePending } from "../bot-panel/Pending";
import { BotRoutineEditor, useToggleRoutine } from "../bot-panel/Routines";
import { checkBackWhen } from "../CheckBackLine";
import type { BotPageContext } from "./BotPanelHome";
import { PanelRow, ROW_VALUE, RowGroup, RowNote, StillRow, SwitchRow } from "./PanelRows";

function trouble(routine: Routine): string | null {
  if (routine.pausedForFailures) return t("botPanel.automations.pausedForFailures", { count: routine.pausedForFailures.runs });
  const signedOut = routineSignedOut(routine);
  if (signedOut) return signedOut;
  if (routine.failureStreak) return routine.failureStreak === 1 ? t("botPanel.automations.failedOnce") : t("botPanel.automations.failed", { count: routine.failureStreak });
  if (routine.noStartStreak) return t("botPanel.automations.noStart");
  return routine.warning ?? null;
}

const soonestFirst = (a: Routine, b: Routine) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name);

function Pending({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch(), phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const { items, reload } = usePending(bot);
  if (Array.isArray(items) && items.length === 0) return null;
  const open = (threadId: string) => {
    if (threadId !== (bot.switchingTo ?? bot.threadId)) openBotThread(dispatch, bot, threadId, false);
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
  return (
    <RowGroup label={t("botPanel.pending.title")} data-bot-group="pending">
      {items === "error"
        ? <><RowNote wrong>{t("botPanel.pending.loadError")}</RowNote><PanelRow label={t("common.tryAgain")} opens={false} onClick={reload} /></>
        : items.map((item) => <PanelRow key={`${item.kind}-${item.id}`} label={item.text} line={t(PENDING_KINDS[item.kind].line, { when: checkBackWhen(item.at) })} onClick={() => open(item.threadId)} />)}
    </RowGroup>
  );
}

export function AutomationsPage({ bot, derived, reach }: BotPageContext) {
  const [editing, setEditing] = useState<Routine | "new" | null>(null);
  const toggle = useToggleRoutine();
  const loading = useStoreSelector((state) => state.routinesLoadState === "loading"), failed = useStoreSelector((state) => state.routinesLoadState === "error");
  const config = useStoreSelector((state) => state.config), unreadable = config?.routinesUnreadable;
  const routines = [...derived.botRoutines].sort(soonestFirst);
  if (loading && !routines.length) return null;
  return (
    <>
      <div className="flex flex-col">
        {(unreadable || failed) && <RowNote wrong>{t(unreadable ? "botPanel.automations.unreadable" : "teamApps.loadFailed")}</RowNote>}
        {routines.map((routine) => {
          const wrong = trouble(routine), finished = routineFinished(routine);
          const row = {
            label: routine.name, "data-bot-item": `routine:${routine.id}`, wrong: Boolean(wrong), onOpen: routine.readOnly ? undefined : () => setEditing(routine),
            line: wrong ?? routineHeldNote(routine) ?? automationHold(routine, bot, config) ?? rowWhen(routine.schedule),
          };
          return finished || routine.readOnly
            ? <StillRow key={routine.id} {...row}><span className={ROW_VALUE}>{routineScheduleState(routine)}</span></StillRow>
            : <SwitchRow key={routine.id} {...row} name={t("routines.toggle", { name: routine.name })} checked={routine.enabled} onChange={() => toggle(routine)} />;
        })}
        <PanelRow data-bot-action="new-automation" label={t("botPanel.automations.new")} onClick={() => setEditing("new")} />
        {!routines.length && !failed && !unreadable && <RowNote>{t("botPanel.routines.ask", { name: bot.name })}</RowNote>}
      </div>
      {reach.admin && <Pending key={bot.id} bot={bot} />}
      <BotRoutineEditor bot={bot} editing={editing} onClose={() => setEditing(null)} />
    </>
  );
}
