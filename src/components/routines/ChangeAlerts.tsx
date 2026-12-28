import { createContext, lazy, Suspense, useCallback, useState, type ReactNode } from "react";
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
  const [editor, setEditor] = useState<{ threadId: string; sources: string[] } | null>(null);
  if (editor && editor.threadId !== bot.threadId) setEditor(null);
  const open = useCallback((sources: string[]) => setEditor({ threadId: bot.threadId, sources }), [bot.threadId]);
  const [toast, showToast] = useUndoToast();
  const task = bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
  const available = enabled && Boolean(bot.threadId) && !isPlaceId(bot.id) && !task?.routineRunId && !task?.archivedAt && !task?.closedBy && schedulableBots([bot], team).length > 0;
  return <ChangeAlertContext value={available ? open : null}>
    {children}
    {available && editor && editor.threadId === bot.threadId && createPortal(
      <Suspense fallback={null}>
        <ChangeAlertEditor bot={bot} sources={editor.sources} onClose={() => setEditor(null)} onSaved={(routine) => {
          dispatch({ type: "routinePatched", routine });
          setEditor(null);
          showToast({ text: t("changeAlert.saved"), undo: () => dispatch({ type: "updateRoutine", routineId: routine.id, patch: { enabled: false } }) });
        }} />
      </Suspense>, document.body)}
    {toast && <UndoToast toast={toast} onDone={() => showToast(null)} />}
  </ChangeAlertContext>;
}
