import { cloudEntry } from "@/lib/cloud-entry";
import { buyOfferAllowed, type CloudPlanView } from "@/lib/cloud-plan";
import { t } from "@/lib/i18n";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { localDesktopPage } from "./onboarding/WelcomeGate";
import { useCloudOffered } from "./automations/cloud-offered";
import { useCloudPlan } from "./ProIntroduction";

export type SchedulePlace = { kind: "cloud" } | { kind: "server" } | { kind: "local"; next: "add-cloud" | "open-cloud" | null };

export function schedulePlace({ cloudHome, local, plan, ready, offersAllowed }: {
  cloudHome: boolean; local: boolean; plan: CloudPlanView | null; ready: boolean; offersAllowed: boolean;
}): SchedulePlace {
  if (cloudHome) return { kind: "cloud" };
  if (!local) return { kind: "server" };
  if (plan?.kind === "paid") return { kind: "local", next: ready ? "open-cloud" : null };
  return { kind: "local", next: plan && offersAllowed && buyOfferAllowed(plan) ? "add-cloud" : null };
}

export function RoutineScheduleNote() {
  const cloudHome = useStoreSelector((s) => s.config?.cloudHome === true);
  const dispatch = useStoreDispatch();
  const plan = useCloudPlan();
  const offered = useCloudOffered(plan);
  const local = localDesktopPage() && window.ogb?.remoteClient?.active !== true;
  const place = schedulePlace({ cloudHome, local, plan: plan?.view ?? null,
    ready: plan?.account?.machine?.status === "ready", offersAllowed: offered });
  const link = "text-left underline underline-offset-2 hover:text-ink";
  const openCloud = () => { if (window.confirm(t("routines.scheduleNote.leave"))) void window.ogb?.cloudAccount?.connectHome().catch(() => {}); };
  return <p data-routine-schedule-note={place.kind === "local" ? place.next ?? "local" : place.kind} className="text-[11px] leading-relaxed text-ink-secondary">
    {place.kind === "cloud" ? t("routines.scheduleNote.cloud") : place.kind === "server" ? t("routines.scheduleNote.server") : <>
      {t("routines.scheduleNote.local")}
      {place.next === "add-cloud" && <> <button type="button" ref={cloudEntry.routines} className={link} onClick={() => dispatch({ type: "openCloudAdd", source: "app_routines" })}>{t("routines.scheduleNote.addCloud")}</button></>}
      {place.next === "open-cloud" && <> {t("routines.scheduleNote.openCloud")} <button type="button" className={link} onClick={openCloud}>{t("cloudHome.connect")}</button></>}
    </>}
  </p>;
}
