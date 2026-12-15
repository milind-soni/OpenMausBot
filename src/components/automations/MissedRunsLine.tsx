import { useEffect, useMemo, useState } from "react";

import { t } from "@/lib/i18n";
import { MISSED_RUNS_NOTICE, MISSED_RUNS_SOURCE, missedRunsCount, reportMissedRuns } from "@/lib/missed-runs";
import { dismissNotice, noticeSeen } from "@/lib/notices";
import type { Routine, RoutineRun } from "@/lib/routines";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useCloudPlan } from "../ProIntroduction";
import { useCloudOffered } from "./cloud-offered";

/** Counted shown once a launch, however often the page is opened or re-drawn. */
let shownThisLaunch = false;
export function resetMissedRunsLineForTest(): void { shownThisLaunch = false; }

/** Under the Automations list, on this computer's own page only: how many scheduled runs it missed in the last 7 days while
 * it was asleep or the app was closed, and that a Cloud runs automations while it is off. Only where the Cloud popup's own
 * gates would offer a Cloud (cloudOfferFor: a packaged, unbranded desktop with no organization or team, Promotional messages
 * on, no Cloud plan yet); Not now hides it for good. Someone who already has a Cloud is not shown it. */
export function MissedRunsLine({ runs, routines, bots }: { runs: readonly RoutineRun[]; routines: readonly Routine[]; bots: readonly { id: string; computer?: string }[] }) {
  const { config } = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const dispatch = useStoreDispatch();
  const plan = useCloudPlan();
  const offered = useCloudOffered(plan);
  const [closed, setClosed] = useState(false);
  const record = config?.onboarding;
  const dismissed = closed || noticeSeen(record, MISSED_RUNS_NOTICE);
  const count = useMemo(() => offered && !dismissed ? missedRunsCount({ runs, routines, bots, now: Date.now() }) : 0, [offered, dismissed, runs, routines, bots]);
  const visible = offered && !dismissed && count > 0;
  useEffect(() => {
    if (!visible || shownThisLaunch) return;
    shownThisLaunch = true;
    reportMissedRuns("shown");
  }, [visible]);
  if (!visible) return null;
  const link = "text-left underline underline-offset-2 hover:text-ink";
  const notNow = () => {
    setClosed(true);
    reportMissedRuns("dismissed");
    const patch = dismissNotice(record, MISSED_RUNS_NOTICE);
    if (patch) void api("/api/config", { method: "PUT", body: JSON.stringify(patch) }).then((next) => dispatch({ type: "configStatus", config: next })).catch(() => {});
  };
  return <p data-missed-runs-line="" className="mt-3 px-1 text-[11px] leading-relaxed text-ink-secondary">
    {count === 1 ? t("automations.missedRuns.one") : t("automations.missedRuns.many", { count })} {t("automations.missedRuns.cloud")}{" "}
    <button type="button" data-missed-runs-add="" className={link} onClick={() => { reportMissedRuns("clicked"); dispatch({ type: "openCloudAdd", source: MISSED_RUNS_SOURCE }); }}>{t("automations.missedRuns.addCloud")}</button>
    {" "}<button type="button" data-missed-runs-not-now="" className={`${link} ml-2`} onClick={notNow}>{t("automations.missedRuns.notNow")}</button>
  </p>;
}
