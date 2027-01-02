import { track } from "./analytics";
import type { CloudAddRequest, CloudWebHop } from "./cloud-add-web";
import { allow } from "./analytics-allowlist";
import { CLOUD_SOURCES, cloudPlanView, sharedTrialDays, type CloudAccountState, type CloudAddView, type CloudCheckoutOutcome } from "./cloud-plan";

type Stage = CloudAddView["kind"] | "email" | "code" | "done";
type Step = "compared" | "entered" | "screen" | "plan_selected" | "signin_requested" | "code_requested" | "code_resent" | "code_sent" | "code_submitted"
  | "signed_in" | "browser_requested" | "checkout_requested" | "checkout_opened" | "checkout_reopened" | "change_plan"
  | "retry" | "back" | "blocked" | "closed" | "activated" | "ready" | "open_requested" | "open_failed" | "opened" | "web_handoff";
type Context = { placement?: NonNullable<CloudAddRequest["cue"]>["kind"]; source: CloudAddRequest["source"]; via: "desktop" | CloudWebHop["via"]; intent: "signin" | "buy"; plan?: string; trial?: boolean };
const PLANS = ["starter", "personal", "pro", "max", "team"] as const;
const REASONS = ["invalid-email", "check-email", "mail-unavailable", "rate-limited", "failed", "wrong-code", "expired", "signup-closed", "device-limit", "sso", "two-factor", "browser",
  "saved", "saved-wait", "connecting", "busy", "signed-in", "code-expired", "signin-ended", "preparing", "terms", "unreachable", "conflict", "web_failed", "reopen_failed"] as const;
type Details = { stage?: Stage; reason?: string; signed_in?: boolean; late?: boolean; slow?: boolean };

function report(context: Context, step: Step, details: Details = {}) {
  track("cloud_funnel", {
    source: allow(context.source, CLOUD_SOURCES), via: context.via, intent: context.intent, step,
    ...(context.placement && { placement: allow(context.placement, ["chat_result", "phone_paired"]) }),
    ...(context.plan && { plan: allow(context.plan, PLANS) }), ...(context.trial !== undefined && { trial: context.trial }),
    ...details, ...(details.reason && { reason: allow(details.reason, REASONS) }),
  });
}

export function webFunnel(request: CloudAddRequest, hop: CloudWebHop) {
  const context: Context = { source: request.source, placement: request.cue?.kind, via: hop.via, intent: request.signIn ? "signin" : "buy", ...(hop.plan && { plan: hop.plan }) };
  report(context, "entered");
  return (success: boolean) => success ? report(context, "web_handoff") : report(context, "blocked", { reason: "web_failed" });
}

export function createCloudFunnel() {
  let entry: Context | undefined;
  let dialog: Context | undefined;
  let stage: Stage | undefined;
  let lastScreen: string | undefined;
  let pending: { context: Context; plan: string; browser: boolean; opened: boolean; activated: boolean } | undefined;

  function event(step: Step, details?: Details) {
    if (dialog) report(dialog, step, { ...(stage && { stage }), ...details });
  }

  function observe(state: CloudAccountState) {
    if (!pending) return;
    const checkout = state.checkout;
    if (!checkout || checkout.plan !== pending.plan) {
      if (state.status === "signed-out" || state.status === "connected") pending = undefined;
      return;
    }
    const account = cloudPlanView(state);
    if (pending.browser) {
      if (account.kind !== "free") return;
      pending.browser = false;
      report(pending.context, "signed_in");
    }
    if (!pending.opened && (checkout.link || state.offer?.checkout?.plan === pending.plan)) {
      pending.opened = true;
      report(pending.context, "checkout_opened");
    }
    if (account.kind !== "paid" || (state.entitlement?.tier && state.entitlement.tier !== pending.plan)) return;
    if (!pending.activated) {
      pending.activated = true;
      pending.context = { ...pending.context, trial: Boolean(account.trial) };
      report(pending.context, "activated");
    }
    if (state.machine?.status === "ready") {
      report(pending.context, "ready");
      pending = undefined;
    }
  }

  return {
    enter(request: CloudAddRequest | null) {
      if (!request) { entry = undefined; dialog = undefined; return; }
      if (dialog) return;
      entry = { source: request.source, placement: request.cue?.kind, via: "desktop", intent: request.signIn ? "signin" : "buy" };
      dialog = entry;
      stage = undefined;
      lastScreen = undefined;
      event("entered");
    },
    screen(view: CloudAddView) {
      if (!entry || !dialog) return;
      stage = view.kind === "sign-in" ? view.phase.step : view.kind;
      const details: Details = {};
      if (view.kind === "offer") {
        dialog = { ...entry, intent: "buy" };
        if (sharedTrialDays(view.offer)) dialog.trial = true;
        else if (view.offer.plans.every(plan => !plan.trialDays)) dialog.trial = false;
        details.signed_in = !view.signedOut;
        if (view.notice) details.reason = view.notice;
      }
      if (view.kind === "error") details.reason = view.reason;
      if (view.kind === "unreachable") details.reason = "unreachable";
      if (view.kind === "sign-in") {
        if (!view.phase.intent) dialog = { ...entry, intent: "signin" };
        if (view.phase.step !== "done" && view.phase.problem) details.reason = view.phase.problem;
      }
      if (view.kind === "waiting") {
        details.late = view.late;
        if (pending?.plan === view.plan) dialog = pending.context;
      }
      if (view.kind === "starting") details.slow = view.slow;
      const key = JSON.stringify([stage, details, dialog.trial]);
      if (lastScreen === key) return;
      lastScreen = key;
      event("screen", details);
    },
    select(plan: string, trial: boolean) {
      if (!dialog) return;
      dialog = { ...dialog, intent: "buy", plan, trial };
      event("plan_selected");
    },
    signin() {
      if (!dialog) return;
      dialog = { source: dialog.source, placement: dialog.placement, via: "desktop", intent: "signin" };
      event("signin_requested");
    },
    checkout(plan: string, trial: boolean) {
      if (!dialog) return;
      const context = { ...dialog, plan, trial };
      report(context, "checkout_requested");
      return (outcome: CloudCheckoutOutcome, state?: CloudAccountState) => {
        if (outcome !== "opened" && outcome !== "signing-in") { report(context, "blocked", { reason: outcome }); return; }
        pending = { context, plan, browser: outcome === "signing-in", opened: outcome === "opened", activated: false };
        if (outcome === "opened") report(context, "checkout_opened");
        if (state) observe(state);
      };
    },
    observe,
    event,
  };
}
