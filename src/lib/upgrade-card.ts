// Display only: the card in a chat that names a limit the chat just met and the plan that lifts it. It never changes a
// plan or a limit: its Upgrade is the usual one (the preview, then the person's confirmation).
import { track } from "@/lib/analytics";
import { cloudPlanLabel, usd } from "@/lib/cloud-plan";
import { activeLocale, t } from "@/lib/i18n";
import type { OnboardingStatus } from "@/lib/onboarding";
import { hasBiggerPlan, meterPercent, nextPlan, type CloudOfferPlan, type CloudRoom, type CloudUsage } from "@/lib/usage-meter";
import type { Message } from "@/state/store";
import type { RoomWaitCode } from "../../shared/room-wait";

export const UPGRADE_CARD_KINDS = ["wait", "memory", "cpu", "hours", "credit", "voice", "disk"] as const;
export type UpgradeCardKind = (typeof UPGRADE_CARD_KINDS)[number];

/** When the card shows and how often: the one place to change it. */
export const UPGRADE_CARD_RULES = {
  /** A person's own message has waited this long for room. */
  waitMs: 60_000,
  /** The disk is this full, of the most the plan grows it to. */
  diskPercent: 90,
  /** This much of the month's voice replies is used. Never waited for at 100%: a reply that would pass the end is refused,
   * so the meter stops a little short of it. */
  voicePercent: 90,
  /** A stopped turn, or one out of hours, counts for this long after it happened. */
  freshMs: 24 * 60 * 60_000,
  /** Shown at most once in this long per kind, on this Cloud. The disk card: once per billing period. */
  everyMs: 24 * 60 * 60_000,
  /** Hidden by the person: not again for this long, for that kind. The disk card: nor in that billing period. */
  hiddenMs: 7 * 24 * 60 * 60_000,
  /** A mark older than this is dropped from the record with the next save, so the marks never fill it. */
  keepMs: 35 * 24 * 60 * 60_000,
} as const;

/** Where its Upgrade started, on the Cloud's funnel: one per kind the installed apps' main knows. It refuses any other
 * source, so the kinds added since (credit, voice) use the included use's own. */
export const upgradeCardSource = (kind: UpgradeCardKind) => kind === "credit" || kind === "voice" ? "app_usage" as const : `upgrade_card_${kind}` as const;
export type UpgradeCardSource = ReturnType<typeof upgradeCardSource>;

export type UpgradeCardAction = "shown" | "clicked" | "dismissed";
export function reportUpgradeCard(action: UpgradeCardAction, kind: UpgradeCardKind): void {
  track("upgrade_card", { action, kind });
}

/** A Cloud's wait for memory. A plan's turns at once (`server.planTurns.wait`) is another limit, which its own line and the
 * bot limit popup already speak for. */
const CLOUD_WAITS: readonly RoomWaitCode[] = ["server.memory.wait"];
const MEMORY_STOPS: readonly string[] = [
  "chat.notice.memoryReclaimedBrowser", "chat.notice.memoryReclaimedTask", "chat.notice.memoryReclaimedOnly",
  "chat.notice.memoryReclaimedBrowserDetail", "chat.notice.memoryReclaimedTaskDetail", "chat.notice.memoryReclaimedOnlyDetail",
];
const CPU_STOPS: readonly string[] = ["chat.notice.cloudBusyStart", "chat.notice.cloudOutOfCpu"];

/** A limit this chat met: its kind, and what names this very moment (the row, or the disk's month). */
export interface LimitMoment { kind: UpgradeCardKind; key: string; /** A wait: when it reaches UPGRADE_CARD_RULES.waitMs, if it hasn't. */ dueAt?: number }

type Row = Pick<Message, "id" | "role" | "kind" | "at" | "tool" | "automated">;

function stoppedKind(tool: NonNullable<Row["tool"]>): UpgradeCardKind | null {
  if (tool.ok !== false) return null;
  // The Cloud's own included Claude credit, never a person's own Claude or ChatGPT limit: those rows carry no such mark.
  if (tool.trialCredit === "used_up") return "credit";
  // A free trial's hours come with its first payment, whatever the plan: no bigger plan gives more of them today.
  if (tool.place?.state === "cc-no-hours") return tool.place.params.trial ? null : "hours";
  if (tool.nameCode && MEMORY_STOPS.includes(tool.nameCode)) return "memory";
  return tool.nameCode && CPU_STOPS.includes(tool.nameCode) ? "cpu" : null;
}

/**
 * The limit the chat's latest turn met, from rows the server marks by code (never by their words): a turn stopped for
 * memory, one the Cloud was too busy to start, one out of cloud desktop hours or of the plan's Claude credit; or the person's own message still waiting
 * for room (`busy` and `waitingForRoom`, its wait row the last thing in the chat). A wait under the minute answers with
 * `dueAt` and no card yet; one whose card is already up (`shownWait`, its row) stays the moment once its turn has started.
 */
export function chatLimitMoment(messages: readonly Row[], input: { now: number; busy: boolean; waitingForRoom: boolean; shownWait?: string | null }): LimitMoment | null {
  const asked = messages.findLastIndex((message) => message.role === "user");
  const turn = messages.slice(asked + 1);
  for (const row of turn.toReversed()) {
    const kind = row.kind === "activity" && row.tool ? stoppedKind(row.tool) : null;
    if (kind) return input.now - row.at <= UPGRADE_CARD_RULES.freshMs ? { kind, key: row.id } : null;
  }
  const wait = turn.findLast((row) => row.kind === "activity" && (CLOUD_WAITS as readonly string[]).includes(row.tool?.nameCode ?? ""));
  if (!wait) return null;
  if (wait.id === input.shownWait) return { kind: "wait", key: wait.id };
  const own = asked >= 0 && !messages[asked]!.automated && turn.every((row) => row.kind === "activity");
  if (!own || wait !== turn.at(-1) || !input.busy || !input.waitingForRoom) return null;
  const dueAt = wait.at + UPGRADE_CARD_RULES.waitMs;
  return { kind: "wait", key: wait.id, ...(input.now < dueAt ? { dueAt } : {}) };
}

/** The disk at UPGRADE_CARD_RULES.diskPercent or more of the most the plan grows it to: a state of the Cloud, not a row. */
export function diskMoment(usage: CloudUsage | null | undefined): LimitMoment | null {
  const storage = usage?.meters.find((meter) => meter.kind === "storage");
  if (!storage || !(storage.max > 0) || (storage.used / storage.max) * 100 < UPGRADE_CARD_RULES.diskPercent) return null;
  return { kind: "disk", key: `disk:${usage!.resetsAt}` };
}

/** The month's included voice at UPGRADE_CARD_RULES.voicePercent or more: a state of the Cloud, as the disk is. */
export function voiceMoment(usage: CloudUsage | null | undefined): LimitMoment | null {
  const voice = usage?.meters.find((meter) => meter.kind === "voice");
  return voice && voice.max > 0 && meterPercent(voice) >= UPGRADE_CARD_RULES.voicePercent ? { kind: "voice", key: `voice:${usage!.resetsAt}` } : null;
}

/** The kinds whose cause stands for the whole billing period, so their card is shown once in it. */
export const standingKind = (kind: UpgradeCardKind): boolean => kind === "disk" || kind === "voice";

type Mark = "s" | "x";
const prefix = (kind: UpgradeCardKind, mark: Mark) => `upc-${kind}-${mark}`;
/** The marks every upgrade card leaves in the workspace record, each with its time (epoch ms): `upc-<kind>-s<at>` shown,
 * `upc-<kind>-x<at>` hidden. One of each per kind, replaced. */
export const UPGRADE_CARD_HINT = /^upc-([a-z]+)-([sx])(\d+)$/;

/** Every card's marks in a record: which kind, shown or hidden, and when. */
export function upgradeCardMarks(record: OnboardingStatus | undefined): Array<{ kind: string; mark: Mark; at: number }> {
  return (record?.hintsSeen ?? []).flatMap((hint) => {
    const found = UPGRADE_CARD_HINT.exec(hint), at = Number(found?.[3]);
    return found && Number.isSafeInteger(at) ? [{ kind: found[1]!, mark: found[2] as Mark, at }] : [];
  });
}

/** A mark dated after now (a clock that was ahead when it was made) counts as made now: it never rests a card for longer
 * than its rule. */
const marked = (record: OnboardingStatus | undefined, kind: UpgradeCardKind, mark: Mark, now: number): number | null => {
  const times = upgradeCardMarks(record).filter((entry) => entry.kind === kind && entry.mark === mark).map((entry) => Math.min(entry.at, now));
  return times.length ? Math.max(...times) : null;
};

const DATED = /^(upc-[a-z]+-[sx]|cloud-popup-s)(\d+)$/;
/** A prompt's mark dated after `now` as one dated `now`; any other entry as it is. */
const clamped = (hint: string, now: number): string => {
  const found = DATED.exec(hint);
  return found && Number(found[2]) > now ? `${found[1]}${now}` : hint;
};

/** The record with every prompt's mark that is dated after now (the card's, and the Cloud popup's) dated now instead, so the
 * rest it started ends when its rule says; null when none is. */
export function futureMarksPatch(record: OnboardingStatus | undefined, now: number): { onboarding: { hintsSeen: string[] } } | null {
  const before = record?.hintsSeen ?? [], after = before.map((hint) => clamped(hint, now));
  return after.some((hint, index) => hint !== before[index]) ? { onboarding: { hintsSeen: [...new Set(after)] } } : null;
}

/** A free trial is running: the plan's snapshot says so, or the usage's trial end is still ahead. One that has ended, or an
 * old end date left on a paying account's record, is no trial. */
export function trialRunning(trial: { state: string } | null | undefined, usage: Pick<CloudUsage, "trialEndsAt"> | null | undefined, now: number): boolean {
  return (trial !== null && trial !== undefined && trial.state !== "ended") || (usage?.trialEndsAt !== undefined && usage.trialEndsAt > now);
}

/** When the billing period that ends at `resetsAt` began: a month before it. */
export function periodStart(resetsAt: number): number {
  const end = new Date(resetsAt);
  return Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, end.getUTCDate(), end.getUTCHours(), end.getUTCMinutes());
}

/**
 * Why this kind rests now: the person hid it within the week, or it was shown within the day (elapsed time, never
 * calendar days); null when it may show. `period`: the billing period's start, for the disk card, whose cause is a standing
 * state: shown or hidden once in a period, it rests until the next.
 */
export function upgradeCardRest(record: OnboardingStatus | undefined, kind: UpgradeCardKind, now: number, period?: number): "hidden" | "shown" | null {
  const hidden = marked(record, kind, "x", now), shown = marked(record, kind, "s", now);
  const within = (at: number | null, ms: number) => at !== null && (now - at < ms || (period !== undefined && at >= period));
  if (within(hidden, UPGRADE_CARD_RULES.hiddenMs)) return "hidden";
  return within(shown, UPGRADE_CARD_RULES.everyMs) ? "shown" : null;
}

const mine = (hint: string) => UPGRADE_CARD_HINT.test(hint);

/** The record with this kind marked shown or hidden now, in place of its older mark, and without any card's mark that is
 * too old to matter; null when the same mark was made within the last minute. */
export function upgradeCardPatch(record: OnboardingStatus | undefined, kind: UpgradeCardKind, mark: Mark, now: number): { onboarding: { hintsSeen: string[] } } | null {
  const before = record?.hintsSeen ?? [], last = marked(record, kind, mark, now);
  if (last !== null && now - last < 60_000) return null;
  const kept = before.filter((entry) => !entry.startsWith(prefix(kind, mark)) && !(mine(entry) && now - Number(UPGRADE_CARD_HINT.exec(entry)![3]) > UPGRADE_CARD_RULES.keepMs));
  return { onboarding: { hintsSeen: [...kept, `${prefix(kind, mark)}${now}`] } };
}

const LOCAL_KEY = "openmausbot.upgradeCards.v1";
function marksHere(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "[]");
    const marks = Array.isArray(kept) ? kept.filter((hint): hint is string => typeof hint === "string" && mine(hint)).slice(-20) : [];
    const now = Date.now(), dated = marks.map((hint) => clamped(hint, now));
    if (dated.some((hint, index) => hint !== marks[index])) localStorage.setItem(LOCAL_KEY, JSON.stringify(dated));
    return dated;
  } catch { return []; }
}

/** The same mark in this page's own storage, made with every save: a save the server refuses (a full record, no connection)
 * must not bring the card back at every look. */
export function rememberUpgradeCardHere(kind: UpgradeCardKind, mark: Mark, now: number): void {
  try { localStorage.setItem(LOCAL_KEY, JSON.stringify([...marksHere().filter((hint) => !hint.startsWith(prefix(kind, mark))), `${prefix(kind, mark)}${now}`])); } catch { /* Kept by the record alone. */ }
}

/** The record as the card's rest reads it: with this page's own marks beside it. */
export function withUpgradeCardsHere(record: OnboardingStatus | undefined): OnboardingStatus | undefined {
  const here = marksHere();
  return record && here.length ? { ...record, hintsSeen: [...record.hintsSeen, ...here] } : record;
}

/** What a plan counts out each month, which the sidebar's room card never speaks for. */
const PLAN_ALLOWANCES: readonly UpgradeCardKind[] = ["hours", "credit", "voice"];

const number = (value: number, digits = 0) => new Intl.NumberFormat(activeLocale(), { maximumFractionDigits: digits }).format(value);
const gb = (mb: number) => number(mb / 1024, 1);

/** What the next plan has, in the Admin's own numbers, beside what this plan has. */
export interface PlanStep {
  tier: string; amount: number;
  memoryMb?: { from: number; to: number }; cpus?: { from: number; to: number }; computerHours?: { from: number; to: number };
  diskGb?: { from: number; to: number }; computers?: { from: number; to: number };
  voiceCharacters?: { from: number; to: number };
  /** Claude credit in US dollars, every month: never a plan's that comes only in the first month. */
  creditUsd?: { from: number; to: number };
}

/**
 * The next plan up and each allowance it raises: from the Admin's catalog (`plans`) when it lists both plans, else the
 * memory and disk the room offer names. Nothing here is a guess: an allowance with no number on both sides is left out,
 * and so is one the next plan doesn't raise.
 */
export function planStep(usage: CloudUsage | null | undefined, plans: readonly CloudOfferPlan[] | null | undefined, room?: CloudRoom | null): PlanStep | null {
  const next = usage ? nextPlan(usage) : null;
  if (!usage || !next) return null;
  const step: PlanStep = { tier: next.tier, amount: next.amount };
  const to = plans?.find((plan) => plan.tier === next.tier)?.allowances, from = plans?.find((plan) => plan.tier === usage.tier)?.allowances;
  const raise = (key: Exclude<keyof PlanStep, "tier" | "amount">, before: number | undefined, after: number | undefined) => {
    if (before !== undefined && after !== undefined && after > before) step[key] = { from: before, to: after };
  };
  const offered = room?.plan?.tier === next.tier ? room.plan : null;
  raise("memoryMb", from?.memoryMb ?? offered?.fromMemoryMb, to?.memoryMb ?? offered?.memoryMb);
  raise("cpus", from?.cpus, to?.cpus);
  raise("computers", from?.computers, to?.computers);
  raise("computerHours", from?.computerHours ?? usage.meters.find((meter) => meter.kind === "computerHours")?.max, to?.computerHours);
  raise("voiceCharacters", from?.voiceCharacters, to?.voiceCharacters);
  if (from && to && !to.claudeCreditFirstMonthOnly) raise("creditUsd", from.claudeCreditUsdPerMonth ?? 0, to.claudeCreditUsdPerMonth);
  raise("diskGb", from?.maxDiskGb ?? offered?.fromDiskGb ?? usage.meters.find((meter) => meter.kind === "storage")?.max, to?.maxDiskGb ?? offered?.diskGb);
  return step;
}

/** The plan's price as the room card says it: a month, and that today costs only the rest of this one. Never said to
 * someone in a free trial, who sees neither prompt. */
export function planPriceLine(amount: number): string {
  return t("roomCard.price", { price: usd(amount / 100) });
}

function offerLine(kind: UpgradeCardKind, step: PlanStep): string | null {
  const plan = cloudPlanLabel(step.tier);
  if (kind === "hours") return step.computerHours ? t("upgradeCard.offer.hours", { plan, hours: number(step.computerHours.to) }) : null;
  if (kind === "disk") return step.diskGb ? t("upgradeCard.offer.disk", { plan, gb: number(step.diskGb.to) }) : null;
  if (kind === "credit") return step.creditUsd ? t("upgradeCard.offer.credit", { plan, amount: usd(step.creditUsd.to) }) : null;
  // About a thousand characters of speech a minute, as the plans' own cards count it.
  if (kind === "voice") return step.voiceCharacters ? t("upgradeCard.offer.voice", { plan, minutes: number(step.voiceCharacters.to / 1000) }) : null;
  if (kind === "cpu" && !step.cpus) return null;
  if (!step.memoryMb) return null;
  return step.cpus ? t("upgradeCard.offer.room", { plan, memory: gb(step.memoryMb.to), cpus: number(step.cpus.to) })
    : t("upgradeCard.offer.memory", { plan, memory: gb(step.memoryMb.to) });
}

function causeLine(kind: UpgradeCardKind, usage: CloudUsage): string {
  if (kind === "voice") return t("upgradeCard.cause.voice", { percent: String(meterPercent(usage.meters.find((meter) => meter.kind === "voice")!)) });
  if (kind !== "disk") return t(`upgradeCard.cause.${kind}`);
  const storage = usage.meters.find((meter) => meter.kind === "storage")!;
  return t("upgradeCard.cause.disk", { percent: String(meterPercent(storage)), used: number(Math.min(storage.used, storage.max), 1), max: number(storage.max) });
}

export interface UpgradeCardView {
  kind: UpgradeCardKind; key: string; tier: string;
  /** What just happened, in plain words. */
  cause: string;
  /** What the next plan has that answers it, in the Admin's numbers. */
  offer: string;
  price: string;
  action: string;
  /** In a browser: its button opens this page (the Plan page with its Upgrade sheet), for there is no app to upgrade in. */
  url?: string;
}

export interface UpgradeCardFacts {
  /** The server's switch for these cards, and the place's own for promotional messages. */
  on: boolean;
  /** This page is the person's own Cloud, in the desktop app, with its plan read (never a team's, a server's or a browser's). */
  ownCloud: boolean;
  usage: CloudUsage | null | undefined;
  /** The catalog as main read it: null while it loads or where this desktop shows no prompts (nothing is shown), an empty
   * list when it couldn't be read (the room offer's numbers stand in). */
  plans: readonly CloudOfferPlan[] | null | undefined;
  room?: CloudRoom | null;
  moment: LimitMoment | null;
  record: OnboardingStatus | undefined;
  /** The moment this page is already showing a card for (its `key`): it stays up though the record now says shown today. */
  showing?: string | null;
  /** The sidebar's own cards, which say the same thing: its room card's cause, its usage card's meters (for the disk card,
   * only what is on screen now); and whether the person hid its usage card for this period, which the disk card honours. */
  sidebar?: { room?: "memory" | "disk" | null; meters?: readonly string[]; usageHidden?: boolean };
  /** A free trial is on: neither prompt is for someone who has not paid yet. */
  trial?: boolean;
  now: number;
}

/**
 * The card, or null: switched off; not the person's own Cloud with its plan read; a free trial; the catalog not read yet; no
 * limit met; the top plan or one the app can't move up from (no upgrade button without a plan to name); the next plan
 * doesn't raise what ran short, or its numbers aren't known; this kind hidden within the week or shown within the day (the
 * disk card: within this billing period, or with the sidebar's usage card hidden for it); or the sidebar is saying the same
 * thing now.
 */
export function upgradeCardView(facts: UpgradeCardFacts): UpgradeCardView | null {
  const { moment, usage } = facts;
  if (!facts.on || !facts.ownCloud || !usage || !moment || moment.dueAt !== undefined || !facts.plans) return null;
  if (facts.trial || trialRunning(null, usage, facts.now)) return null;
  const step = planStep(usage, facts.plans, facts.room);
  const offer = step && offerLine(moment.kind, step);
  if (!step || !offer) return null;
  const rest = upgradeCardRest(facts.record, moment.kind, facts.now, standingKind(moment.kind) ? periodStart(usage.resetsAt) : undefined);
  if (rest === "hidden" || (rest === "shown" && facts.showing !== moment.key)) return null;
  const sidebar = facts.sidebar ?? {};
  if (moment.kind === "disk" ? sidebar.room === "disk" || sidebar.usageHidden || sidebar.meters?.includes("storage") : !PLAN_ALLOWANCES.includes(moment.kind) && sidebar.room === "memory") return null;
  return {
    kind: moment.kind, key: moment.key, tier: step.tier, cause: causeLine(moment.kind, usage), offer,
    price: planPriceLine(step.amount), action: t("usageMeter.upgradeToShort", { plan: cloudPlanLabel(step.tier) }),
  };
}

export interface BrowserUpgradeCardFacts {
  on: boolean;
  /** This Cloud's plan, as its server was last told. */
  plan: string | undefined;
  moment: LimitMoment | null;
  record: OnboardingStatus | undefined;
  showing?: string | null;
  /** A free trial is running, as its server was last told: undefined while nobody said, and then nothing is shown. */
  trial: boolean | undefined;
  url: string;
  now: number;
}

/**
 * The same card in a browser on the person's own Cloud, where no app can read the plan's numbers or change it: what just
 * happened, and the Plan page, which shows each bigger plan with its price. Only for a limit every bigger plan raises
 * (memory, CPUs, cloud desktop hours), on a plan that has one above it and is known not to be in a free trial. The same rests as in the app.
 */
export function browserUpgradeCardView(facts: BrowserUpgradeCardFacts): UpgradeCardView | null {
  const { moment } = facts;
  if (!facts.on || facts.trial !== false || !hasBiggerPlan(facts.plan) || !moment || moment.dueAt !== undefined || standingKind(moment.kind) || moment.kind === "credit") return null;
  const rest = upgradeCardRest(facts.record, moment.kind, facts.now);
  if (rest === "hidden" || (rest === "shown" && facts.showing !== moment.key)) return null;
  return { kind: moment.kind, key: moment.key, tier: "", cause: t(`upgradeCard.cause.${moment.kind}` as "upgradeCard.cause.memory"), offer: t("upgradeCard.offer.bigger"), price: "", action: t("usageMeter.upgrade"), url: facts.url };
}
