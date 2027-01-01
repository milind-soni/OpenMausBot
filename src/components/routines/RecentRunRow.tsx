import { OutcomeRow } from "@/components/workflows/OutcomeRow";
import { CheckCircle2, CircleAlert, Laptop, Loader2, XCircle } from "lucide-react";

import { cn } from "@/lib/cn";
import { intlLocale, t } from "@/lib/i18n";
import { isRoutineProblemRun, type RoutineRun } from "@/lib/routines";
import { partlyDone, routineRunLabel } from "@/lib/routine-display";
import { durationLabel, niceTime } from "@/lib/schedule-label";

function runDuration(run: RoutineRun): string | null {
  if (run.startedAt == null || run.finishedAt == null || run.finishedAt < run.startedAt) return null;
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return durationLabel(Math.round(seconds / 60));
}

export function RecentRunRow({ run, current, onOpen }: { run: RoutineRun; current: boolean; onOpen: () => void }) {
  const at = run.startedAt ?? run.scheduledFor;
  const duration = runDuration(run);
  const ok = run.status === "completed" && (!run.goalStatus || run.goalStatus === "completed");
  const problem = isRoutineProblemRun(run) || run.goalStatus === "failed" || run.goalStatus === "blocked";
  const active = ["queued", "running", "waiting"].includes(run.status);
  return (
    <>
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${t("routines.openRun", { name: run.routineName, status: routineRunLabel(run) })}${run.useLentComputer ? ` · ${t("routines.lentComputer.run")}` : ""}`}
      aria-current={current || undefined}
      className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-raised", current && "bg-raised")}
    >
      {ok
        ? <CheckCircle2 size={14} className="shrink-0 text-success" aria-hidden="true" />
        : problem
          ? partlyDone(run) ? <CircleAlert size={14} className="shrink-0 text-warning" aria-hidden="true" /> : <XCircle size={14} className="shrink-0 text-danger" aria-hidden="true" />
          : active
            ? <Loader2 size={14} className="shrink-0 animate-spin text-accent" aria-hidden="true" />
            : <CircleAlert size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />}
      {run.useLentComputer && <Laptop size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />}
      <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{new Date(at).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" })}</span>
      <span className="shrink-0 text-[11px] tabular-nums text-ink-secondary">{niceTime(at)}{duration ? ` · ${duration}` : ""}</span>
    </button>
    {current && run.status === "completed" && <OutcomeRow origin={{ kind: "routine", routineId: run.routineId }} runId={run.id} />}
    </>
  );
}
