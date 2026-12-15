import { cloudEntry } from "@/lib/cloud-entry";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { t } from "@/lib/i18n";
import { MISSED_RUNS_NOTICE, MISSED_RUNS_SOURCE, missedRunsCount, reportMissedRuns } from "@/lib/missed-runs";
import { dismissNotice, noticeSeen } from "@/lib/notices";
import type { CloudSource } from "@/lib/cloud-plan";
import type { Routine, RoutineRun } from "@/lib/routines";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useCloudPlan } from "../ProIntroduction";
import { useCloudOffered } from "./cloud-offered";

/** Counted shown once a launch, however often the page is opened or re-drawn. */
let shownThisLaunch = false;
/** Not now pressed on this page: both lines hide at once, before the saved record comes back (or if it never does). */
let closedHere = false;
const closedWatchers = new Set<() => void>();
const readClosed = () => closedHere;
const watchClosed = (watch: () => void) => { closedWatchers.add(watch); return () => { closedWatchers.delete(watch); }; };
export function resetMissedRunsLineForTest(): void { shownThisLaunch = false; closedHere = false; }

type RunsFacts = { runs: readonly RoutineRun[]; routines: readonly Routine[]; bots: readonly { id: string; computer?: string }[] };
const LINK = "text-left underline underline-offset-2 hover:text-ink";

/** The Automations page's Cloud lines, only where the Cloud popup's own gates would offer a Cloud (useCloudOffered).
 * `missed`: scheduled runs this computer missed in the last 7 days while it was asleep or the app was closed, 0 when there
 * are none or the lines are not for this person. Not now on the missed-runs line hides both for good. */
function useCloudLines({ runs, routines, bots }: RunsFacts) {
  const { config } = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const dispatch = useStoreDispatch();
  const plan = useCloudPlan();
  const offered = useCloudOffered(plan);
  const closed = useSyncExternalStore(watchClosed, readClosed, readClosed);
  const record = config?.onboarding;
  const open = offered && !closed && !noticeSeen(record, MISSED_RUNS_NOTICE);
  const missed = useMemo(() => open ? missedRunsCount({ runs, routines, bots, now: Date.now() }) : 0, [open, runs, routines, bots]);
  const addCloud = (source: CloudSource) => dispatch({ type: "openCloudAdd", source });
  const notNow = () => {
    closedHere = true;
    for (const watch of Array.from(closedWatchers)) watch();
    const patch = dismissNotice(record, MISSED_RUNS_NOTICE);
    if (patch) void api("/api/config", { method: "PUT", body: JSON.stringify(patch) }).then((next) => dispatch({ type: "configStatus", config: next })).catch(() => {});
  };
  return { open, missed, addCloud, notNow };
}

/** Under the Automations list: how many scheduled runs this computer missed, and that a Cloud runs automations while it
 * is off. Someone who already has a Cloud is not shown it. */
export function MissedRunsLine(facts: RunsFacts) {
  const { missed: count, addCloud, notNow } = useCloudLines(facts);
  const visible = count > 0;
  useEffect(() => {
    if (!visible || shownThisLaunch) return;
    shownThisLaunch = true;
    reportMissedRuns("shown");
  }, [visible]);
  if (!visible) return null;
  return <p data-missed-runs-line="" className="mt-3 px-1 text-[11px] leading-relaxed text-ink-secondary">
    {count === 1 ? t("automations.missedRuns.one") : t("automations.missedRuns.many", { count })} {t("automations.missedRuns.cloud")}{" "}
    <button type="button" ref={cloudEntry.missedRuns} data-missed-runs-add="" className={LINK} onClick={() => { reportMissedRuns("clicked"); addCloud(MISSED_RUNS_SOURCE); }}>{t("automations.missedRuns.addCloud")}</button>
    {" "}<button type="button" data-missed-runs-not-now="" className={`${LINK} ml-2`} onClick={() => { reportMissedRuns("dismissed"); notNow(); }}>{t("automations.missedRuns.notNow")}</button>
  </p>;
}

/** Beside the keep-awake switch: that a Cloud keeps running while this computer is off, for the same people as the
 * missed-runs line and only while that line is not showing. It has no Not now of its own: the missed-runs line's hides it
 * too. */
export function KeepAwakeCloudLine(facts: RunsFacts) {
  const { open, missed, addCloud } = useCloudLines(facts);
  if (!open || missed > 0) return null;
  return <p data-keep-awake-cloud-line="" className="mt-0.5 text-[11px] leading-relaxed text-ink-secondary">
    {t("automations.wakeCloud")}{" "}
    <button type="button" ref={cloudEntry.routines} data-keep-awake-cloud-add="" className={LINK} onClick={() => addCloud("app_routines")}>{t("automations.missedRuns.addCloud")}</button>
  </p>;
}
