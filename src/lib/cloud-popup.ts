// When the MausBot Cloud popup comes, and comes back: to someone with no Cloud plan on this computer's page (what the Cloud
// is, cloud-offer-popup.ts), and to someone who pays for a plan below the top one, on their own Cloud's page (what the next
// plan adds, in the Admin's numbers). Display only: its buttons open the usual Add a Cloud dialog and the usual upgrade.
import { cloudPlanLabel } from "@/lib/cloud-plan";
import { activeLocale, t } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import { planPriceLine, planStep, UPGRADE_CARD_HINT } from "@/lib/upgrade-card";
import { meterPercent, NEAR_LIMIT_PERCENT, type CloudOfferPlan, type CloudRoom, type CloudUsage } from "@/lib/usage-meter";

/** When the popup shows and how often: the one place to change it. */
export const CLOUD_POPUP_RULES = {
  /** No plan: first shown no sooner than this day of using the app (the first day is 1). */
  firstUseDay: 3,
  /** A plan: first shown after a limit was met, or this many days of using the Cloud. */
  planDays: 7,
  /** Then at most once in this many full days. */
  everyDays: 14,
} as const;

/** Where its buttons start, on the Cloud's funnel: the checkout of someone with no plan, and an upgrade. */
export const CLOUD_POPUP_SOURCE = "cloud_popup";
export const UPGRADE_POPUP_SOURCE = "upgrade_popup";

/** In the workspace record: "Don't show again", and the day it was last shown (`cloud-popup-s<day>`, one entry, replaced). */
export const CLOUD_POPUP_OFF = "cloud-popup-off";
const SHOWN = "cloud-popup-s";
const DAY_MS = 24 * 60 * 60_000;
const day = (at: number) => Math.floor(at / DAY_MS);

function lastShown(record: OnboardingStatus | undefined): number | null {
  const days = (record?.hintsSeen ?? []).filter((hint) => hint.startsWith(SHOWN)).map((hint) => Number(hint.slice(SHOWN.length))).filter((value) => Number.isSafeInteger(value));
  return days.length ? Math.max(...days) : null;
}

/** The record with the popup shown today (and, with `off`, never again), `also` kept with it: one save, so two never race. */
export function cloudPopupPatch(record: OnboardingStatus | undefined, now: number, options: { off?: boolean; also?: readonly string[] } = {}): { onboarding: { hintsSeen: string[] } } | null {
  const before = record?.hintsSeen ?? [];
  const wanted = [`${SHOWN}${day(now)}`, ...(options.off ? [CLOUD_POPUP_OFF] : []), ...(options.also ?? [])];
  if (wanted.every((hint) => before.includes(hint))) return null;
  return { onboarding: { hintsSeen: [...new Set([...before.filter((hint) => !hint.startsWith(SHOWN)), ...wanted])] } };
}

const LOCAL_KEY = "openmausbot.cloudPopup.v1";

/** The same two marks in this page's own storage, written with every save: a save the server refuses (a full record, no
 * connection) must not bring the popup back at every launch. */
export function rememberCloudPopupHere(now: number, off = false): void {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify({ shown: day(now), off: off || readHere().off })); } catch { /* Kept by the record alone. */ }
}

function readHere(): { shown: number | null; off: boolean } {
  try {
    const kept = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "null") as { shown?: unknown; off?: unknown } | null;
    return { shown: Number.isSafeInteger(kept?.shown) ? kept!.shown as number : null, off: kept?.off === true };
  } catch { return { shown: null, off: false }; }
}

/** The record as the popup's rest reads it: with what this page's own storage says beside it. */
export function withCloudPopupHere(record: OnboardingStatus | undefined): OnboardingStatus | undefined {
  const here = readHere();
  if (!record || (here.shown === null && !here.off)) return record;
  return { ...record, hintsSeen: [...record.hintsSeen, ...(here.shown === null ? [] : [`${SHOWN}${here.shown}`]), ...(here.off ? [CLOUD_POPUP_OFF] : [])] };
}

/** The earliest sign of this person using the app here: when their welcome finished, or their oldest conversation. */
export function firstUsedAt(record: OnboardingStatus | undefined, bots: ReadonlyArray<{ tasks?: ReadonlyArray<{ createdAt?: number }> }>): number | null {
  const welcomed = Date.parse(record?.completedAt ?? "");
  const times = [welcomed, ...bots.flatMap((bot) => (bot.tasks ?? []).map((task) => task.createdAt ?? NaN))].filter((value) => Number.isFinite(value) && value > 0);
  return times.length ? Math.min(...times) : null;
}

const localDayNumber = (at: number) => { const date = new Date(at); return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS); };

export interface CloudPopupTiming {
  record: OnboardingStatus | undefined;
  now: number;
  /** No plan: firstUsedAt. A plan: when the Cloud ran its first turn. Null when nothing says. */
  since: number | null;
  /** The one-time popup of an earlier release was seen here, and nothing says when. */
  seenBefore?: boolean;
  /** A plan only: a limit was met, so it need not wait for CLOUD_POPUP_RULES.planDays. */
  limitMet?: boolean;
}

/**
 * Whether the popup rests now, and why: `off` (Don't show again), `shown` (within CLOUD_POPUP_RULES.everyDays), `adopt`
 * (seen in an earlier release with no day kept: the caller records today, so it comes back after the full rest), `early`
 * (not yet the day it may first show), or null when it is due.
 */
export function cloudPopupRest(timing: CloudPopupTiming, audience: "none" | "plan"): "off" | "shown" | "adopt" | "early" | null {
  const { record, now } = timing;
  if (record?.hintsSeen.includes(CLOUD_POPUP_OFF)) return "off";
  const shown = lastShown(record);
  // Only the day is kept, so the rest runs a day longer rather than an hour short.
  if (shown !== null) return day(now) - shown <= CLOUD_POPUP_RULES.everyDays ? "shown" : null;
  if (timing.seenBefore) return "adopt";
  if (audience === "plan" && timing.limitMet) return null;
  if (timing.since === null) return "early";
  const days = localDayNumber(now) - localDayNumber(timing.since);
  return days < (audience === "plan" ? CLOUD_POPUP_RULES.planDays : CLOUD_POPUP_RULES.firstUseDay - 1) ? "early" : null;
}

/** A limit of the plan was met on this Cloud: a chat's upgrade card was shown, the Admin says it is short on room, or an
 * allowance is at 80% or more. */
export function planLimitMet(record: OnboardingStatus | undefined, usage: CloudUsage, room: CloudRoom | null | undefined): boolean {
  return Boolean(room) || (record?.hintsSeen ?? []).some((hint) => UPGRADE_CARD_HINT.test(hint)) || usage.meters.some((meter) => meterPercent(meter) >= NEAR_LIMIT_PERCENT);
}

export interface UpgradePopupView {
  tier: string;
  title: string;
  /** What the next plan raises, each with the Admin's number. */
  points: string[];
  price: string;
  action: string;
}

const number = (value: number, digits = 0) => new Intl.NumberFormat(activeLocale(), { maximumFractionDigits: digits }).format(value);

/**
 * What the next plan adds over this one, for the popup: null on the top plan, where the app can't move plans itself, or
 * when the Admin's catalog doesn't say what the next plan raises (nothing is claimed without its number).
 */
export function upgradePopupView(usage: CloudUsage | null | undefined, plans: readonly CloudOfferPlan[] | null | undefined, room?: CloudRoom | null, now?: number): UpgradePopupView | null {
  const step = planStep(usage, plans, room);
  if (!usage || !step) return null;
  const memory = step.memoryMb ? number(step.memoryMb.to / 1024, 1) : null;
  const points = [
    memory && step.cpus ? t("cloudPopup.upgrade.room", { memory, cpus: number(step.cpus.to) }) : memory ? t("cloudPopup.upgrade.memory", { memory }) : null,
    step.computers ? t("cloudPopup.upgrade.computers", { count: number(step.computers.to) }) : null,
    step.computerHours ? t("cloudPopup.upgrade.hours", { hours: number(step.computerHours.to) }) : null,
    step.diskGb ? t("cloudPopup.upgrade.storage", { gb: number(step.diskGb.to) }) : null,
  ].filter((point): point is string => point !== null);
  if (!points.length) return null;
  const plan = cloudPlanLabel(step.tier);
  return { tier: step.tier, title: t("cloudPopup.upgrade.title", { plan }), points, price: planPriceLine(step.amount, usage, now), action: t("usageMeter.upgradeToShort", { plan }) };
}
