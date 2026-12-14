import { cloudEntry } from "@/lib/cloud-entry";
import { useEffect, useMemo, useState } from "react";

import { brandStatus } from "@/lib/brand";
import { cloudOfferFor } from "@/lib/cloud-offer-popup";
import { promotionsEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
import { MISSED_RUNS_NOTICE, MISSED_RUNS_SOURCE, missedRunsCount, reportMissedRuns } from "@/lib/missed-runs";
import { dismissNotice, noticeSeen } from "@/lib/notices";
import type { Routine, RoutineRun } from "@/lib/routines";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useDesktopNotices } from "../desktop-notices";
import { localDesktopPage } from "../onboarding/WelcomeGate";
import { useCloudPlan } from "../ProIntroduction";

/** null while main reads whether an organization runs this desktop. */
function useOrganization(): boolean | null {
  const bridge = window.ogb?.organization;
  const [organization, setOrganization] = useState<boolean | null>(bridge ? null : false);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const read = (next: { status: string; organization?: unknown }) => { if (active) setOrganization(next.status !== "signed-out" && Boolean(next.organization)); };
    const unsubscribe = bridge.onState(read);
    void bridge.state().then(read, () => { if (active) setOrganization(false); });
    return () => { active = false; unsubscribe(); };
  }, [bridge]);
  return organization;
}

/** Counted shown once a launch, however often the page is opened or re-drawn. */
let shownThisLaunch = false;
export function resetMissedRunsLineForTest(): void { shownThisLaunch = false; }

/** Under the Automations list, on this computer's own page only: how many scheduled runs it missed in the last 7 days while
 * it was asleep or the app was closed, and that a Cloud runs automations while it is off. Only where the Cloud popup's own
 * gates would offer a Cloud (cloudOfferFor: a packaged, unbranded desktop with no organization or team, Promotional messages
 * on, no Cloud plan yet); Not now hides it for good. Someone who already has a Cloud is not shown it. */
export function MissedRunsLine({ runs, routines, bots }: { runs: readonly RoutineRun[]; routines: readonly Routine[]; bots: readonly { id: string; computer?: string }[] }) {
  const { config, configLoaded } = useStoreSelector((s) => ({ config: s.config, configLoaded: s.config !== null }), sameFields);
  const dispatch = useStoreDispatch();
  const remote = window.ogb?.remoteClient?.active === true;
  const here = localDesktopPage() && !remote && Boolean(window.ogb?.cloudAccount) && config?.cloudHome !== true;
  const desktop = here ? window.ogb?.desktopNotices : undefined;
  const desktopState = useDesktopNotices(desktop);
  const organization = useOrganization();
  const plan = useCloudPlan();
  const [closed, setClosed] = useState(false);
  const record = config?.onboarding;
  const offered = here && configLoaded && cloudOfferFor({
    here, sold: !desktop ? false : desktopState ? desktopState.cloud : null, branded: brandStatus().source === "file", organization,
    team: Boolean(config?.team), promotions: promotionsEnabled(config), account: plan?.account ?? null,
  }) === true;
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
    <button type="button" ref={cloudEntry.missedRuns} data-missed-runs-add="" className={link} onClick={() => { reportMissedRuns("clicked"); dispatch({ type: "openCloudAdd", source: MISSED_RUNS_SOURCE }); }}>{t("automations.missedRuns.addCloud")}</button>
    {" "}<button type="button" data-missed-runs-not-now="" className={`${link} ml-2`} onClick={notNow}>{t("automations.missedRuns.notNow")}</button>
  </p>;
}
