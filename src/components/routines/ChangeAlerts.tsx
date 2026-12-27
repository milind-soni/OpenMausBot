import { createContext, lazy, Suspense, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isPlaceId } from "@/lib/place-chat";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { schedulableBots, useTeamPeople } from "@/state/team-people";
import { UndoToast, useUndoToast } from "../UndoToast";

const ChangeAlertEditor = lazy(() => import("./ChangeAlertEditor"));
export const ChangeAlertContext = createContext<((sources: string[]) => void) | null>(null);

export function ChangeAlerts({ bot, enabled, children }: { bot: Bot; enabled: boolean; children: ReactNode }) {
  const team = useTeamPeople();
  const dispatch = useStoreDispatch();
  const [sources, setSources] = useState<string[] | null>(null);
  const [toast, showToast] = useUndoToast();
  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  const available = enabled && !isPlaceId(bot.id) && !task?.routineRunId && !task?.archivedAt && !task?.closedBy && schedulableBots([bot], team).length > 0;
  return <ChangeAlertContext value={available ? setSources : null}>
    {children}
    {available && sources && createPortal(
      <Suspense fallback={null}>
        <ChangeAlertEditor bot={bot} sources={sources} onClose={() => setSources(null)} onSaved={(routine) => {
          dispatch({ type: "routinePatched", routine });
          setSources(null);
          showToast({ text: t("changeAlert.saved"), undo: () => dispatch({ type: "updateRoutine", routineId: routine.id, patch: { enabled: false } }) });
        }} />
      </Suspense>, document.body)}
    <UndoToast toast={toast} onDone={() => showToast(null)} />
  </ChangeAlertContext>;
}
