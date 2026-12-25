import { Check, TriangleAlert } from "lucide-react";

import { AUTOMATION_FIX_LABEL, runAwaitingAnswer, type Automation, type AutomationStatus } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { useAllAutomationActions } from "./app-actions";
import { useStoreDispatch } from "@/state/store-select";

/** A warning sign for Needs you, a quiet check for Done and a grey dot for Paused. Working and a run that didn't finish
 * keep an empty space: the switch says it is on, and the red chip says it failed. */
export function StatusMark({ status, className }: { status: AutomationStatus; className?: string }) {
  if (status.state === "needs-you") return <TriangleAlert size={15} aria-hidden="true" className={cn("shrink-0 text-warning", className)} />;
  if (status.state === "done" && !status.unfinished) return <Check size={14} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary", className)} />;
  return <span aria-hidden="true" data-status-mark={status.state} className={cn("size-2.5 shrink-0 rounded-full", status.state === "paused" && "bg-ink-tertiary/60", className)} />;
}

/** What fixes what "Needs you" names, and what it is called; null when nothing here does. `onEdit` opens the automation's form. */
export function useFix(actions: ReturnType<typeof useAllAutomationActions>) {
  const dispatch = useStoreDispatch();
  return (automation: Automation, status: AutomationStatus, onEdit?: () => void): { label: string; run: () => void } | null => {
    const fix = status.state === "needs-you" ? status.fix : undefined;
    if (!fix || (fix === "edit" && !onEdit) || (automation.readOnly && (fix === "edit" || fix === "run"))) return null;
    return { label: t(AUTOMATION_FIX_LABEL[fix]), run: () => {
      if (fix === "answer") actions.openRun(automation, runAwaitingAnswer(automation.runs));
      else if (fix === "sign-in") actions.openRun(automation, automation.runs.find((run) => run.status !== "queued"));
      else if (fix === "usage") dispatch({ type: "toggleAppSettings", open: true, section: "usage" });
      else if (fix === "edit") onEdit?.();
      else if (fix === "reconnect") dispatch({ type: "togglePlugins", open: true, surface: "apps" });
      else void actions.runNow(automation);
    } };
  };
}

/** The one button that fixes what "Needs you" names; a run that waits on the person can also be cancelled. */
export function FixButton({ automation, status, actions, onEdit, className }: {
  automation: Automation;
  status: AutomationStatus;
  actions: ReturnType<typeof useAllAutomationActions>;
  onEdit: () => void;
  className?: string;
}) {
  const fix = useFix(actions)(automation, status, onEdit);
  if (!fix) return null;
  const waiting = status.fix === "answer" ? runAwaitingAnswer(automation.runs) : undefined;
  return (
    <>
      <button type="button" onClick={fix.run} disabled={Boolean(actions.busy)} className={cn("shrink-0 rounded-lg bg-warning/15 px-2.5 py-1 text-[12px] font-medium text-warning hover:bg-warning/25 disabled:opacity-50", className)}>
        {fix.label}
      </button>
      {waiting && !automation.readOnly && (
        <button type="button" data-automation-cancel-run onClick={() => void actions.cancelRun(automation, waiting)} disabled={Boolean(actions.busy)} className={cn("shrink-0 rounded-lg px-2.5 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50", className)}>
          {t("routines.drawer.cancelRun")}
        </button>
      )}
    </>
  );
}
