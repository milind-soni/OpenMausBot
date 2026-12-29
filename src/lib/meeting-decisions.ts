// Whose Jev can pick a meeting's speaker on this computer, and what a person with neither a key nor a plan is offered.
import type { LocaleKey } from "@/locales";
import type { ConfigStatus } from "@/state/store";
import { buyOfferAllowed, type CloudAccountState, type CloudPlanView } from "./cloud-plan";

export interface MeetingDecisionsView {
  line: LocaleKey;
  /** The switch can be used: a key or a plan is here. */
  ready?: true;
  addKey?: true;
  /** buy: Cloud's plans for someone without one. manage: their own plan's page. */
  plans?: "buy" | "manage";
  signIn?: true;
}

type Plan = { view: CloudPlanView; account: Pick<CloudAccountState, "entitlement"> | null } | null;

/** Cloud gives meeting decisions to paid Pro and Max only. An account that names no tier is an early Pro one. */
function planIncludesMeetings(plan: NonNullable<Plan>): boolean {
  const tier = plan.account?.entitlement?.tier ?? "pro";
  return plan.view.kind === "paid" && !plan.view.trial && (tier === "pro" || tier === "max");
}

/** Null where meetings don't run (Team Cloud, a shared workspace), with every decision turned off, or with an older server. */
export function meetingDecisionsView(config: ConfigStatus | null, plan: Plan): MeetingDecisionsView | null {
  const meetings = config?.decider?.meetings;
  if (!meetings || config.team || config.hostedWorkspace) return null;
  // The page of a Cloud isn't told that Cloud's plan, so it names the plans that include this.
  if (meetings.by === "plan" && config.cloudHome) return { ready: true, line: "decider.meetings.byCloud", addKey: true };
  if (meetings.by === "plan") return { ready: true, line: "decider.meetings.byPlan" };
  if (meetings.by === "key") return config.decider?.enabled ? { ready: true, line: "decider.meetings.byKey" } : { line: "decider.meetings.masterOff" };

  if (plan?.view.kind === "paid") {
    if (!planIncludesMeetings(plan)) return { line: "decider.meetings.otherPlan", addKey: true, plans: "manage" };
    return meetings.refused ? { line: "decider.meetings.unavailable", addKey: true } : { line: "decider.meetings.connecting" };
  }
  if (plan?.view.kind === "reauth") return { line: "decider.meetings.ownOrPlan", addKey: true, signIn: true };
  if (plan && buyOfferAllowed(plan.view)) {
    return { line: "decider.meetings.ownOrPlan", addKey: true, plans: "buy", ...(plan.view.kind === "signed-out" ? { signIn: true as const } : {}) };
  }
  return { line: "decider.meetings.own", addKey: true };
}

const TIP_KEY = "omb-meeting-jev-tip";
/** Stands in where this page cannot write its storage. */
let answeredHere = false;

export function meetingTipAnswered(): boolean {
  if (answeredHere) return true;
  try { return globalThis.localStorage?.getItem(TIP_KEY) === "1"; } catch { return true; }
}

export function answerMeetingTip(): void {
  answeredHere = true;
  try { globalThis.localStorage?.setItem(TIP_KEY, "1"); } catch { /* answeredHere holds for this session */ }
}
