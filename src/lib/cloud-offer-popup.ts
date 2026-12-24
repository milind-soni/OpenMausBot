import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { CloudOffer } from "../../electron/cloud-home.mjs";
import { CLOUD_TEAM_TIERS } from "../../electron/cloud-team-plan.mjs";
import { track } from "@/lib/analytics";
import { buyOfferAllowed, cloudPlanView, usd } from "@/lib/cloud-plan";
import { t } from "@/lib/i18n";
import { CLOUD_OFFER_NOTICE } from "@/lib/notices";
import { whatsNewAudience } from "@/lib/whats-new";

/** The popup's campaign, on its events: its notice id, which a later campaign replaces to show it once more. */
export const CLOUD_OFFER_CAMPAIGN = CLOUD_OFFER_NOTICE;
/** Where its Get MausBot Cloud starts a checkout, on the Cloud's funnel. */
export const CLOUD_OFFER_SOURCE = "update_popup";
/** How long the window has to be quiet (nothing else on screen, no bot working) before it shows. */
export const CLOUD_OFFER_IDLE_MS = 4_000;

export type CloudOfferAction = "shown" | "clicked" | "dismissed" | "never";

/** `variant`: only where the popup comes back (src/lib/cloud-popup.ts): what MausBot Cloud is, or what the next plan adds. */
export function reportCloudOffer(action: CloudOfferAction, variant?: "cloud" | "upgrade"): void {
  track("cloud_offer_popup", { action, campaign: CLOUD_OFFER_CAMPAIGN, ...(variant ? { variant } : {}) });
}

/** What decides whether this person is offered MausBot Cloud: none of them is the person's own data. */
export interface CloudOfferFacts {
  /** This computer's own page in the desktop app with its Cloud sign-in: never a Cloud's page, a server's, or client mode. */
  here: boolean;
  /** This desktop sells MausBot Cloud (main's `cloudOffered`); null until main has said. */
  sold: boolean | null;
  branded: boolean;
  /** An organization runs this desktop; null while that is read. */
  organization: boolean | null;
  /** This page is a Team Cloud's. */
  team: boolean;
  /** Settings → Features → Promotional messages. */
  promotions: boolean;
  /** This desktop's Cloud sign-in, as main last told it; null before it has. */
  account: CloudAccountState | null;
}

/**
 * Whether the popup is for this person: true for someone with no MausBot Cloud plan (signed out, or signed in with no
 * plan, no team and nothing being bought), false for everyone else, and null while that isn't known yet. A plan whose
 * state can't be checked now (an Admin that can't be reached, a sign-in to renew) is false, so nothing is counted seen
 * and a later launch asks again.
 */
export function cloudOfferFor(facts: CloudOfferFacts): boolean | null {
  if (!facts.here || facts.branded || facts.team || !facts.promotions || facts.sold === false || facts.organization === true) return false;
  if (facts.sold === null || facts.organization === null) return null;
  const audience = whatsNewAudience(facts.account);
  if (audience === null) return null;
  return audience === "none" && buyOfferAllowed(cloudPlanView(facts.account));
}

/** Signed in to an account that had a plan of its own before (a Cloud of its own on its list, ended, or a plan last
 * verified): a first-month-only credit isn't theirs to promise. Signed out, nothing is known against it. */
function hadPlan(account: CloudAccountState | null | undefined): boolean {
  if (!account || account.status === "signed-out") return false;
  return Boolean(account.lastPlan) || (account.clouds ?? []).some(cloud => cloud.teamId === null);
}

export interface CloudOfferView {
  /** "Plans from $15 a month", from the cheapest plan sold to one person; null without an offer. */
  price: string | null;
  /** The first month comes with Claude credit: that cheapest plan includes some (a first-month-only credit not for an
   * account that had a plan before), or the trial does. */
  credit: boolean;
}

/** The popup's price lines, only from the offer the Admin gives: no offer, no price. */
export function cloudOfferView(offer: CloudOffer | null | undefined, account: CloudAccountState | null = null): CloudOfferView {
  const plans = (offer?.plans ?? []).filter(plan => !CLOUD_TEAM_TIERS.includes(plan.tier));
  if (!offer || plans.length === 0) return { price: null, credit: false };
  const cheapest = plans.reduce((low, plan) => (plan.amount < low.amount ? plan : low));
  return {
    price: t("cloudOffer.price", { price: usd(cheapest.amount / 100) }),
    credit: ((cheapest.allowances?.claudeCreditUsdPerMonth ?? 0) > 0 && !(cheapest.allowances?.claudeCreditFirstMonthOnly && hadPlan(account)))
      || (Boolean(cheapest.trialDays) && (offer.creditUsd ?? 0) > 0),
  };
}
