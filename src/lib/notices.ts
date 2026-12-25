import { hintSeen, hintSeenPatch, type OnboardingStatus } from "@/lib/onboarding";
import { lacksRuns } from "@/state/left-out-runs";

/** "MausBot is better with your team": once per person whom What's new has nothing for (a Team Cloud's members), on every
 * surface but a branded build or an organization's desktop. On a Team Cloud its record is each person's (TEAM_PERSONAL_HINTS). */
export const TEAMS_NOTICE = "teams-2026-11b";
/** What's new (src/lib/whats-new.ts whatsNewCarousel): each person sees it once, as the launch's notice. A new id shows it
 * once more. Seeing it counts as seeing the earlier ones, the Teams popup and the sponsor's first card (never its card of
 * MODELGO_CARD_NOTICE). On a Team Cloud its record is each person's. */
export const WHATS_NEW_NOTICE = "whats-new-2026-12";
/** The What's new before it, with Apps, Publish, the Cloud and Team. */
export const PREVIOUS_WHATS_NEW_NOTICE = "whats-new-2026-11c";
/** The one before that, with the new Cloud, Team and the sponsor's slides. */
export const OLDER_WHATS_NEW_NOTICE = "whats-new-2026-11b";
/** The first What's new, with the new Cloud and Team only. */
export const EARLIER_WHATS_NEW_NOTICE = "whats-new-2026-11";
export const UPDATES_CONSENT_NOTICE = "updates-consent";
/** New in Team mode (src/lib/team-news.ts): once per person on a Team Cloud, never in What's new's own launch. On a Team
 * Cloud its record is each person's. */
export const TEAM_NEWS_NOTICE = "team-news-2026-12";
/** The Simple mode popup, once per browser (simple-mode-prompt.ts keeps whether it was closed). */
export const SIMPLE_MODE_NOTICE = "simple-mode-prompt";
export const CLOUD_INTRO = "cloud-trial-intro-v1";
export const CLOUD_TRIAL_NOTICE = "cloud-trial-notice";
export const CLOUD_NOTICE = "cloud-notice";
export const STAR_NOTICE = "github-star-dismissed";
/** Bots on this computer and on another place of the person's (two-places.ts): dismissed per place, by main. */
export const TWO_PLACES_NOTICE = "two-places";
/** "This computer and My Cloud together" is on by default now: once per person on this computer (main keeps that). */
export const TOGETHER_NOTICE = "together-default";
export const PRODUCT_HUNT_NOTICE = "product-hunt-launch-2026-10";
export const PRODUCT_HUNT_URL = "https://www.producthunt.com/products/mausbot";
export const PRODUCT_HUNT_UNTIL = Date.UTC(2026, 10, 1);
/** The Move from Grok Bot popup: each person sees it once, first of all, after their welcome. */
export const GROK_MOVE_NOTICE = "grok-move-2026-11";
/** The sponsor's first card for ModelGo, later a slide of What's new 2026-11b: kept as seen with What's new, and listed in Announcements. */
export const MODELGO_OFFER_NOTICE = "modelgo-offer-2026-11";
/** What seeing What's new counts as seen with it: the ones before it, the Teams popup and the sponsor's first card. */
export const WHATS_NEW_COVERS = [PREVIOUS_WHATS_NEW_NOTICE, OLDER_WHATS_NEW_NOTICE, EARLIER_WHATS_NEW_NOTICE, TEAMS_NOTICE, MODELGO_OFFER_NOTICE] as const;
/** The sponsor's card for ModelGo, once more on its own: each person sees it once (on a Team Cloud, each Owner and Admin),
 * wherever ModelGo may be offered and it is not set up yet, after What's new and every notice to act on, before the star.
 * Only closing or using it counts it as seen. Counted on modelgo_offer with MODELGO_CARD_CAMPAIGN. */
export const MODELGO_CARD_NOTICE = "modelgo-offer-2026-12";
export const MODELGO_CARD_CAMPAIGN = "2026-12";
/** AdPlug, a partner: its corner card, once per person, wherever promotional messages are on, after What's new and every
 * notice to act on, ahead of the sponsor's card, so one launch shows one of them. Only closing or using it counts it as seen;
 * nothing else does, the sponsor's card included. Counted on adplug_offer. */
export const ADPLUG_CARD_NOTICE = "adplug-offer-2026-12";
/** Hindsight, a partner: its corner card offering long-term memory, once per person, to an admin who has used a bot and has
 * not turned Hindsight on, wherever promotional messages are on, after AdPlug's. Only closing or using it counts it as seen.
 * Counted on hindsight_offer. */
export const HINDSIGHT_CARD_NOTICE = "hindsight-offer-2026-12";
/** The MausBot Cloud popup (src/lib/cloud-offer-popup.ts): once per desktop, to someone on this computer's page with no Cloud
 * plan, the first time the window is quiet after this update, ahead of What's new and every other offer. Get MausBot Cloud,
 * Not now, the X and Escape count it seen; a new id shows it once more. */
export const CLOUD_OFFER_NOTICE = "cloud-offer-2026-12";
/** Update MausBot on your phone: once per phone with an older app after this computer's secure link ended. */
export const PHONE_UPDATE_NOTICE = "phone-app-update";
/** A card from the project's announcements file (src/lib/announcements.ts keeps which ones each person saw, and allows one a
 * launch): after every notice someone must act on and every built-in offer, and it may follow the launch's notice once that
 * is closed, after the product-updates question. */
export const ANNOUNCEMENT_NOTICE = "announcement";

/**
 * Every notice, in the order a launch asks them: one launch shows one notice first, the first one due, and only FOLLOWERS may
 * come after it there. The rest wait for later launches, in this order.
 */
export const NOTICES = [
  TEAMS_NOTICE,
  GROK_MOVE_NOTICE,
  PHONE_UPDATE_NOTICE,
  CLOUD_OFFER_NOTICE,
  WHATS_NEW_NOTICE,
  TEAM_NEWS_NOTICE,
  SIMPLE_MODE_NOTICE,
  UPDATES_CONSENT_NOTICE,
  TWO_PLACES_NOTICE,
  PRODUCT_HUNT_NOTICE,
  CLOUD_INTRO,
  CLOUD_TRIAL_NOTICE,
  CLOUD_NOTICE,
  TOGETHER_NOTICE,
  ADPLUG_CARD_NOTICE,
  HINDSIGHT_CARD_NOTICE,
  MODELGO_CARD_NOTICE,
  ANNOUNCEMENT_NOTICE,
  STAR_NOTICE,
] as const;

export type NoticeId = (typeof NOTICES)[number];

export type NoticeFacts = Record<NoticeId, boolean | null>;

/** What may still come in a launch another notice took: the product-updates question and a card from the announcements
 * file, which everyone is to see on the first launch they may show in. Each in its place in NOTICES. */
export const FOLLOWERS: readonly NoticeId[] = [UPDATES_CONSENT_NOTICE, ANNOUNCEMENT_NOTICE];
/** The followers that are cards of their own: they never go ahead of a notice to act on, nor replace a card still up. */
const FOLLOWING_CARDS: readonly NoticeId[] = [ANNOUNCEMENT_NOTICE];
/** Notices the person has to act on. An announcement card never goes ahead of one, even one left for a later launch: it
 * waits for that launch and follows it there. */
export const MUST_ACT: readonly NoticeId[] = [GROK_MOVE_NOTICE, PHONE_UPDATE_NOTICE, CLOUD_TRIAL_NOTICE, CLOUD_NOTICE];

/** `launch`: the notice this launch already showed (launchNotice), the only one besides FOLLOWERS that may show again in it.
 * `closed`: that notice was closed in this page, so it doesn't come back however its facts read. The following cards follow
 * only once the launch's notice is gone, so two cards never share the corner. */
export function nextNotice(facts: NoticeFacts, seen: (id: NoticeId) => boolean, launch: NoticeId | null = null, closed = false): NoticeId | null {
  const launchUp = launch !== null && !closed && !seen(launch) && facts[launch] !== false;
  let held = false;
  for (const id of NOTICES) {
    if (seen(id)) continue;
    if ((closed || (launch !== null && id !== launch)) && !FOLLOWERS.includes(id)) {
      if (id !== launch && MUST_ACT.includes(id) && facts[id] !== false) held = true;
      continue;
    }
    if (FOLLOWING_CARDS.includes(id) && id !== launch && (held || launchUp)) continue;
    if (facts[id] === null) return null;
    if (facts[id]) return id;
  }
  return null;
}

const LAUNCH_KEY = "omb.launch.notice";
// Where browser storage is blocked, this page's memory stands in for it, so a claim still holds for the page.
let launchMemory: NoticeId | null = null;
const isNotice = (id: unknown): id is NoticeId => (NOTICES as readonly unknown[]).includes(id);

/** The first notice this launch showed, kept for the window's session, so a reload is the same launch. */
export function launchNotice(): NoticeId | null {
  try {
    const id = sessionStorage.getItem(LAUNCH_KEY);
    if (isNotice(id)) return id;
  } catch {}
  return launchMemory;
}

/** The first claim of a launch holds; a later one changes nothing. */
export function markLaunchNotice(id: NoticeId): void {
  if (launchNotice()) return;
  try {
    sessionStorage.setItem(LAUNCH_KEY, id);
  } catch {
    launchMemory = id;
  }
}

const stored = (id: string): string | null => { try { return localStorage.getItem(id); } catch { return null; } };
const store = (id: string, value: string) => { try { localStorage.setItem(id, value); } catch {} };

export function noticeSeen(record: OnboardingStatus | undefined, id: string): boolean {
  return hintSeen(record, id) || stored(id) === "1";
}

export function dismissNotice(record: OnboardingStatus | undefined, id: string): { onboarding: { hintsSeen: string[] } } | null {
  store(id, "1");
  return hintSeenPatch(record, id);
}

/** Someone new to this place (a first run, a teammate's first welcome) has no news to catch up on: What's new and all it
 * covers count as seen in this browser and on this desktop. Returns the ids, for the caller's own save of the record. */
export function skipWhatsNew(): string[] {
  const ids = [WHATS_NEW_NOTICE, ...WHATS_NEW_COVERS];
  const desktop = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.desktopNotices;
  for (const id of ids) {
    store(id, "1");
    void desktop?.seen(id).catch(() => {});
  }
  return ids;
}

/** Per phone, so one paired later with an older app brings the card back once; config keeps hints of at most 60 characters. */
export const phoneUpdateHint = (deviceId: string) => `${PHONE_UPDATE_NOTICE}:${deviceId.slice(0, 8)}`;

export function dismissNotices(record: OnboardingStatus | undefined, ids: readonly string[]): { onboarding: { hintsSeen: string[] } } | null {
  const before = record?.hintsSeen ?? [];
  for (const id of ids) store(id, "1");
  const added = [...new Set(ids)].filter(id => !before.includes(id));
  return added.length ? { onboarding: { hintsSeen: [...before, ...added] } } : null;
}

export function localDay(now: number): string {
  const date = new Date(now), two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

const INTRO_DAYS = `${CLOUD_INTRO}:days`;
const introDayHint = (count: number) => `${CLOUD_INTRO}:day-${count}`;
const recordedDays = (record: OnboardingStatus | undefined) => Math.max(0, ...(record?.hintsSeen ?? [])
  .map(id => id.startsWith(`${CLOUD_INTRO}:day-`) ? Number(id.slice(`${CLOUD_INTRO}:day-`.length)) : 0)
  .filter(count => Number.isSafeInteger(count)));
export const OLD_PRO_DISMISSALS = ["pro-introduction-dismissed-v2", "pro-introduction-dismissed-v3"] as const;
const MAX_INTRO_DAYS = 3;

function introDays(): string[] {
  try {
    const parsed: unknown = JSON.parse(stored(INTRO_DAYS) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((day): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)).slice(-MAX_INTRO_DAYS) : [];
  } catch { return []; }
}

export function introStage(record: OnboardingStatus | undefined, now: number): "due" | "shown-today" | "done" {
  if (noticeSeen(record, CLOUD_INTRO)) return "done";
  const days = introDays();
  if (days.includes(localDay(now))) return "shown-today";
  const counted = Math.max(days.length, recordedDays(record));
  const limit = OLD_PRO_DISMISSALS.some(id => noticeSeen(record, id)) ? 1 : MAX_INTRO_DAYS;
  return counted >= limit ? "done" : "due";
}

export function introShown(record: OnboardingStatus | undefined, now: number): { onboarding: { hintsSeen: string[] } } | null {
  const days = introDays(), today = localDay(now);
  if (days.includes(today)) return null;
  const next = [...days, today].slice(-MAX_INTRO_DAYS);
  store(INTRO_DAYS, JSON.stringify(next));
  return hintSeenPatch(record, introDayHint(Math.min(Math.max(recordedDays(record) + 1, next.length), MAX_INTRO_DAYS)));
}

/** The line atop a workspace of this computer's own: closed for good with its ✕, else shown on HOME_LINE_DAYS days at most
 * and for HOME_LINE_SPAN_DAYS from the first. Kept in the workspace's own config, so each workspace has its own. */
export const HOME_LINE_NOTICE = "home-line-profile";
const HOME_LINE_DAYS = 3, HOME_LINE_SPAN_DAYS = 7;
const homeLineDayHint = (day: string) => `${HOME_LINE_NOTICE}:day-${day}`;
const homeLineDays = (record: OnboardingStatus | undefined) => (record?.hintsSeen ?? [])
  .filter(id => id.startsWith(`${HOME_LINE_NOTICE}:day-`)).map(id => id.slice(`${HOME_LINE_NOTICE}:day-`.length))
  .filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day)).sort();
const dayNumber = (day: string) => { const [year, month, date] = day.split("-").map(Number); return Math.round(new Date(year!, month! - 1, date!).getTime() / 86_400_000); };

export function homeLineStage(record: OnboardingStatus | undefined, now: number): "due" | "done" {
  if (hintSeen(record, HOME_LINE_NOTICE)) return "done";
  const days = homeLineDays(record), today = localDay(now);
  if (days.includes(today)) return "due";
  if (days.length >= HOME_LINE_DAYS) return "done";
  return days.length && dayNumber(today) - dayNumber(days[0]!) >= HOME_LINE_SPAN_DAYS ? "done" : "due";
}

/** Today counted among the line's days: the patch to save, or null when today is counted already or the line is done. */
export function homeLineShown(record: OnboardingStatus | undefined, now: number): { onboarding: { hintsSeen: string[] } } | null {
  return homeLineStage(record, now) === "due" ? hintSeenPatch(record, homeLineDayHint(localDay(now))) : null;
}

export const LAUNCHED_AT = Date.now();

export function usedBefore(
  bots: ReadonlyArray<{ tasks?: ReadonlyArray<{ createdAt?: number; usage?: { turns: number }; routineRunId?: string }>; threadCounts?: { runs: number } }>,
  launchedAt = LAUNCHED_AT,
): boolean {
  return bots.some(bot => lacksRuns(bot) || bot.tasks?.some(task => (task.createdAt ?? Infinity) < launchedAt && (task.usage?.turns ?? 0) > 0));
}
