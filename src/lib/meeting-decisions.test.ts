import { describe, expect, it } from "vitest";
import type { ConfigStatus } from "@/state/store";
import type { CloudPlanView } from "./cloud-plan";
import { meetingDecisionsView } from "./meeting-decisions";

type Meetings = NonNullable<NonNullable<ConfigStatus["decider"]>["meetings"]>;
const config = (meetings: Meetings | undefined, extra: Partial<ConfigStatus> = {}, enabled = false) => ({
  decider: { provider: "jev", configured: false, enabled, jobs: { roomRouting: true }, ...(meetings ? { meetings } : {}) }, ...extra,
}) as ConfigStatus;
const plan = (view: CloudPlanView, tier?: string) => ({
  view, account: view.kind === "paid" ? { entitlement: { plan: "pro" as const, status: "active" as const, expiresAt: null, version: 1, ...(tier ? { tier } : {}) } } : null,
});
const paid = (tier?: string, trial?: true) => plan({ kind: "paid", label: "Pro", checking: false, ...(trial ? { trial } : {}) }, tier);
const nothing = config({ enabled: false });

describe("whose Jev decides in a meeting", () => {
  it("says a plan or a key is here, with nothing to buy or add", () => {
    expect(meetingDecisionsView(config({ by: "plan", enabled: false }), paid("max"))).toEqual({ ready: true, line: "decider.meetings.byPlan" });
    expect(meetingDecisionsView(config({ by: "key", enabled: true }, {}, true), null)).toEqual({ ready: true, line: "decider.meetings.byKey" });
    expect(meetingDecisionsView(config({ by: "key", enabled: false }), null)).toEqual({ line: "decider.meetings.masterOff" });
  });

  it("offers a key or a plan to someone with neither", () => {
    expect(meetingDecisionsView(nothing, plan({ kind: "signed-out" }))).toEqual({ line: "decider.meetings.ownOrPlan", addKey: true, plans: "buy", signIn: true });
    expect(meetingDecisionsView(nothing, plan({ kind: "free" }))).toEqual({ line: "decider.meetings.ownOrPlan", addKey: true, plans: "buy" });
    expect(meetingDecisionsView(nothing, plan({ kind: "reauth", label: "Pro", reason: "expired" }))).toEqual({ line: "decider.meetings.ownOrPlan", addKey: true, signIn: true });
  });

  it("sells no plan to an invited teammate, to an account it can't read, or in a browser", () => {
    for (const where of [plan({ kind: "free", invited: true }), plan({ kind: "unknown" }), plan({ kind: "purchase", label: "Pro" }), null]) {
      expect(meetingDecisionsView(nothing, where)).toEqual({ line: "decider.meetings.own", addKey: true });
    }
  });

  it("tells a plan without it from one that includes it", () => {
    for (const other of [paid("starter"), paid("personal"), paid("pro", true)]) {
      expect(meetingDecisionsView(nothing, other)).toEqual({ line: "decider.meetings.otherPlan", addKey: true, plans: "manage" });
    }
    for (const included of [paid("pro"), paid("max"), paid()]) {
      expect(meetingDecisionsView(nothing, included)).toEqual({ line: "decider.meetings.connecting" });
      expect(meetingDecisionsView(config({ enabled: false, refused: true }), included)).toEqual({ line: "decider.meetings.unavailable", addKey: true });
    }
  });

  it("offers the switch on My Cloud, naming the plans that include it, since its page can't tell which one it has", () => {
    expect(meetingDecisionsView(config({ by: "plan", enabled: false }, { cloudHome: true }), null)).toEqual({ ready: true, line: "decider.meetings.byCloud", addKey: true });
    expect(meetingDecisionsView(config({ by: "key", enabled: true }, { cloudHome: true }, true), null)).toEqual({ ready: true, line: "decider.meetings.byKey" });
  });

  it("is left out where meetings don't run and with an older server", () => {
    expect(meetingDecisionsView(config({ by: "plan", enabled: false }, { cloudHome: true, team: { id: "team", name: "Team" } }), null)).toBeNull();
    expect(meetingDecisionsView(config({ by: "plan", enabled: false }, { hostedWorkspace: true }), null)).toBeNull();
    expect(meetingDecisionsView(config(undefined), null)).toBeNull();
    expect(meetingDecisionsView(null, null)).toBeNull();
  });
});
