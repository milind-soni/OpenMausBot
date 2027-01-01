// Automations as a person reads them: one plain sentence, one status word, "last ran" and "next". Built from the
// store's schedules (routines), webhooks and runs, so the Automations page, its panel and the chat card never disagree.
import { cronPresetText, cronText } from "@/lib/cron-text";
import { clockOptions } from "@/lib/clock-time";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ROUTINE_HANDOFF_WAIT, isCountedSkip, isRoutineProblemRun, runsByRoutine, type Routine, type RoutineRun, type RoutineSchedule, type RoutineScript, type RoutineScriptRun } from "@/lib/routines";
import type { WebhookAttempt, WebhookTrigger } from "@/lib/webhooks";
import type { AppTrigger } from "@/lib/app-triggers";
import { appProblem, appStatusParts, appWhen, skippedToday } from "@/lib/app-automations";
import { limitResetWhen } from "@/lib/limit-resets";
import { routineLineText } from "@/lib/activity-text";
import { partlyDone, pausedAfterFiringNote, routineSignedOut } from "@/lib/routine-display";
import { plainPreviewText } from "@/lib/plain-preview";
import type { OptionCardData } from "@/state/store";

export type AutomationKind = "schedule" | "webhook" | "app";

export interface Automation {
  kind: AutomationKind;
  id: string;
  name: string;
  botId: string;
  instructions: string;
  enabled: boolean;
  readOnly?: boolean;
  /** The server would refuse this person a change or a delete. */
  mayChange?: false;
  schedule?: RoutineSchedule;
  eventTypes?: string[];
  /** kind "app": what it watches, its problem and what it skipped. */
  appTrigger?: AppTrigger;
  nextRunAt: number | null;
  /** This automation's runs, newest first. */
  runs: RoutineRun[];
  /** A routine with checks: when they last found nothing new, and why they cannot read an app. */
  checkedAt?: number;
  checkTrouble?: string;
  checkTroubleCode?: string;
  /** Connected apps it needs that are signed out. */
  signedOut?: Routine["signedOut"];
  /** Plain code reads these before any run. */
  checks?: Routine["checks"];
  /** Its runs read and draft only. */
  readsAndDrafts?: boolean;
  /** Its runs may use the computer the person lends this server. */
  useLentComputer?: true;
  /** When it paused itself after a scheduled report fired. */
  pausedAfterFiringAt?: number;
  /** Its newest runs in a row whose cloud desktop did not start, while its scheduled runs are spaced out for it. */
  noStartStreak?: number;
  /** Runs this program on each check before any AI run, and what it did last. */
  script?: RoutineScript;
  scriptRun?: RoutineScriptRun;
}

const runTime = (run: RoutineRun) => run.startedAt ?? run.scheduledFor ?? run.createdAt;
const newestFirst = (left: RoutineRun, right: RoutineRun) => runTime(right) - runTime(left);

/** With `bots`, an automation whose bot no longer exists is left out: it can never run, so it is never shown. */
export function automationsFrom(sources: { routines: readonly Routine[]; webhooks: readonly WebhookTrigger[]; appTriggers?: readonly AppTrigger[]; runs: readonly RoutineRun[]; bots?: readonly { id: string }[] }): Automation[] {
  const count = sources.routines.length + sources.webhooks.length + (sources.appTriggers?.length ?? 0);
  const groups = count > 1 ? runsByRoutine(sources.runs) : null;
  const runsOf = (id: string) => (groups ? groups.get(id) ?? [] : sources.runs.filter((run) => run.routineId === id)).sort(newestFirst);
  const botIds = sources.bots && new Set(sources.bots.map((bot) => bot.id));
  return [
    ...sources.routines.map((routine): Automation => ({
      kind: "schedule", id: routine.id, name: routine.name, botId: routine.botId, instructions: routine.prompt, enabled: routine.enabled,
      ...(routine.readOnly ? { readOnly: true } : {}), ...(routine.mayChange === false ? { mayChange: false as const } : {}), schedule: routine.schedule, nextRunAt: routine.enabled ? routine.nextRunAt : null, runs: runsOf(routine.id),
      ...(routine.checkedAt !== undefined ? { checkedAt: routine.checkedAt } : {}), ...(routine.checkTrouble ? { checkTrouble: routine.checkTrouble, ...(routine.checkTroubleCode ? { checkTroubleCode: routine.checkTroubleCode } : {}) } : {}),
      ...(routine.signedOut ? { signedOut: routine.signedOut } : {}), ...(routine.checks ? { checks: routine.checks } : {}),
      ...(routine.access === "read-and-draft" ? { readsAndDrafts: true } : {}), ...(routine.noStartStreak ? { noStartStreak: routine.noStartStreak } : {}),
      ...(routine.useLentComputer ? { useLentComputer: true as const } : {}),
      ...(routine.pausedAfterFiringAt != null ? { pausedAfterFiringAt: routine.pausedAfterFiringAt } : {}),
      ...(routine.script ? { script: routine.script, ...(routine.scriptRun ? { scriptRun: routine.scriptRun } : {}) } : {}),
    })),
    ...sources.webhooks.map((webhook): Automation => ({
      kind: "webhook", id: webhook.id, name: webhook.name, botId: webhook.botId, instructions: webhook.prompt, enabled: webhook.enabled,
      eventTypes: webhook.eventTypes, nextRunAt: null, runs: runsOf(webhook.id),
    })),
    ...(sources.appTriggers ?? []).map((trigger): Automation => ({
      kind: "app", id: trigger.id, name: trigger.name, botId: trigger.botId, instructions: trigger.prompt, enabled: trigger.enabled,
      appTrigger: trigger, nextRunAt: null, runs: runsOf(trigger.id),
    })),
  ].filter((automation) => !botIds || botIds.has(automation.botId));
}

/** An unseen failed or missed run the person can clear: it belongs to an automation in `automations`, and opening that
 * automation marks it seen. A run whose automation or bot was deleted has nothing to open, so it never asks for attention. */
export function hasUnseenProblemRun(automations: readonly Automation[]): boolean {
  return automations.some((automation) => automation.runs.some((run) => isRoutineProblemRun(run) && !run.seenAt));
}

export function automationFor(ref: { kind: AutomationKind; id: string }, sources: Parameters<typeof automationsFrom>[0]): Automation | null {
  return automationsFrom({
    routines: ref.kind === "schedule" ? sources.routines.filter((routine) => routine.id === ref.id) : [],
    webhooks: ref.kind === "webhook" ? sources.webhooks.filter((webhook) => webhook.id === ref.id) : [],
    appTriggers: ref.kind === "app" ? (sources.appTriggers ?? []).filter((trigger) => trigger.id === ref.id) : [],
    runs: sources.runs,
    bots: sources.bots,
  })[0] ?? null;
}

/** The automation a chat card made: a create that applied on its own. Its id never changes, so the card follows it. */
export function cardAutomation(card: OptionCardData): { kind: AutomationKind; id: string } | null {
  if (!card.autoApplied || card.answered !== "allow" || card.held) return null;
  const routine = card.routineRequest;
  if (routine?.operation.action === "create" && routine.resultId) return { kind: "schedule", id: routine.resultId };
  const webhook = card.webhookRequest;
  if (webhook?.operation.action === "create" && webhook.resultId) return { kind: "webhook", id: webhook.resultId };
  const app = card.appTriggerRequest;
  if (app?.operation.action === "create" && app.resultId) return { kind: "app", id: app.resultId };
  return null;
}

// ---- Times: "today 9:02 AM", "yesterday", "Mon 9:00 AM", "next Monday 9:00 AM" ----

const DAY_MS = 24 * 60 * 60_000;
const startOfDay = (at: number) => { const day = new Date(at); day.setHours(0, 0, 0, 0); return day.getTime(); };
const locale = () => activeLocale();

/** 9 AM on the hour, 9:30 AM otherwise, in the person's language. */
export function clock(at: number, dropZeroMinutes = false): string {
  const date = new Date(at);
  return date.toLocaleTimeString(locale(), clockOptions(locale(), dropZeroMinutes && date.getMinutes() === 0));
}

/** When something last happened: "today 9:02 AM", "yesterday", "Mon 9:00 AM", or "Oct 3". */
export function lastWhen(at: number, now = Date.now()): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days <= 0) return t("automations.time.today", { time: clock(at) });
  if (days === 1) return t("automations.time.yesterday");
  if (days < 7) return t("automations.time.dayAt", { day: new Date(at).toLocaleDateString(locale(), { weekday: "short" }), time: clock(at) });
  return new Date(at).toLocaleDateString(locale(), { month: "short", day: "numeric" });
}

/** When something happens next: "today 9:00 AM", "tomorrow 9:00 AM", "Monday 9:00 AM", or "Oct 23". */
export function nextWhen(at: number, now = Date.now()): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days <= 0) return t("automations.time.today", { time: clock(at) });
  if (days === 1) return t("automations.time.tomorrow", { time: clock(at) });
  if (days < 7) return t("automations.time.dayAt", { day: new Date(at).toLocaleDateString(locale(), { weekday: "long" }), time: clock(at) });
  return new Date(at).toLocaleDateString(locale(), { month: "short", day: "numeric" });
}

export const capital = (text: string) => text.charAt(0).toLocaleUpperCase(locale()) + text.slice(1);

// ---- The sentence ----

const atClock = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  const day = new Date();
  day.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  return clock(day.getTime(), true);
};
const dayName = (day: number, style: "long" | "short") => new Date(2026, 0, 4 + day).toLocaleDateString(locale(), { weekday: style });

/** "Every weekday at 9 AM", "Every Monday at 5 PM", "Every 30 minutes", "On Monday, October 19 at 9 AM", or in the short style "On Mon, Oct 19 at 9 AM". */
export function plainWhen(schedule: RoutineSchedule, style: "long" | "short" = "long"): string {
  if (schedule.type === "limit_reset") return limitResetWhen(schedule);
  if (schedule.type === "once") {
    return t("automations.when.once", { date: new Date(schedule.at).toLocaleDateString(locale(), { weekday: style, month: style, day: "numeric" }), time: clock(schedule.at, true) });
  }
  if (schedule.type === "event") return t("routines.eventSchedule");
  if (schedule.type === "cron") {
    // "Every 2 minutes" is a cron step: an interval runs at most every 5 minutes, so a bot asked for less writes this.
    const minutes = /^\*\/([1-5]?\d) \* \* \* \*$/.exec(schedule.expression.trim())?.[1];
    if (minutes && Number(minutes) >= 2) return t("automations.when.everyMinutes", { count: Number(minutes) });
    return cronPresetText(schedule) ? cronText(schedule) : t("automations.when.custom");
  }
  if (schedule.type === "interval") {
    const minutes = schedule.everyMinutes;
    let when = minutes === 60 ? t("automations.when.everyHour")
      : minutes % 60 === 0 ? t("automations.when.everyHours", { count: minutes / 60 })
        : t("automations.when.everyMinutes", { count: minutes });
    if (schedule.weekdays?.join(",") === "1,2,3,4,5") when = t("automations.when.onWeekdays", { when });
    if (schedule.window) when = t("automations.when.between", { when, start: atClock(schedule.window.start), end: atClock(schedule.window.end) });
    return when;
  }
  const time = atClock(schedule.time);
  const days = schedule.weekdays;
  if (days.length === 7) return t("automations.when.everyDay", { time });
  if (days.join(",") === "1,2,3,4,5") return t("automations.when.everyWeekday", { time });
  const names = days.map((day) => dayName(day, days.length === 1 ? "long" : "short"));
  return t("automations.when.everyDays", { days: new Intl.ListFormat(locale(), { type: "conjunction" }).format(names), time });
}

const IRREGULAR: Record<string, string> = { have: "has", do: "does", go: "goes", be: "is" };
const NOT_A_VERB = new Set(["if", "when", "whenever", "every", "each", "please", "the", "a", "an", "you", "i", "we", "my", "our", "your", "this", "that", "on", "at", "for", "after", "before"]);
const PHRASE_CHARS = 60;
const COMMON_VERBS = "add|archive|book|check|create|draft|email|file|flag|forward|label|list|message|move|notify|open|ping|post|reply|report|review|save|schedule|send|share|summarize|tell|update|write";

function thirdPerson(verb: string): string {
  const lower = verb.toLowerCase();
  if (IRREGULAR[lower]) return IRREGULAR[lower]!;
  if (/(s|sh|ch|x|z|o)$/.test(lower)) return `${lower}es`;
  if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
}

/** "SMS the team", "CRM: …", "HubSpot deals…": a capital after a word's first letter makes it a name, never a verb, and
 * it keeps its case ("e2E-…" and "smses the team" otherwise). */
const keepsCase = (word: string) => /\p{Lu}/u.test(word.slice(1));

/** What the bot does, as a short phrase: the first clause of its instructions, addressed to the person. */
/** Words a bot may leave at the end of its instructions that a person never says: "…a reply to the email in the event data". */
const TECHNICAL_TAIL = /\s+(?:in|from|of|inside)\s+(?:the\s+)?(?:(?:incoming|webhook|trigger|app)\s+)?(?:event(?:'s)?(?:\s+(?:data|payload|body))?|payload|webhook(?:\s+(?:data|body|payload|call))?|trigger(?:\s+(?:data|payload))?)$/i;

export function doesPhrase(instructions: string, english = activeLocale().startsWith("en")): string {
  let clause = instructions.replace(/^\s*please\s+/i, "").split(/[.:;!?]+(?=\s|$)|\n|\s[—–-]\s/)[0]?.trim().replace(TECHNICAL_TAIL, "") ?? "";
  if (!clause) return t("automations.does.default");
  if (english) {
    // Not inside an address: "my.example.com" stays as it is.
    clause = clause.replace(/\S+/g, (word) => /[.:@][\p{L}\p{N}]|:\/\//u.test(word) ? word
      : word.replace(/\bme\b/gi, "you").replace(/\bmy\b/gi, "your").replace(/\bmine\b/gi, "yours").replace(/\bI\b/g, "you"));
    const [first = "", ...rest] = clause.split(/\s+/);
    clause = keepsCase(first) ? clause : /^[A-Za-z]+$/.test(first) && !NOT_A_VERB.has(first.toLowerCase())
      // "Summarize the inbox and post the top three" → "summarizes the inbox and posts the top three".
      ? [thirdPerson(first), ...rest].join(" ").replace(new RegExp(`\\b(and|then) (${COMMON_VERBS})\\b`, "g"), (_match, joiner: string, verb: string) => `${joiner} ${thirdPerson(verb)}`)
      : clause.charAt(0).toLowerCase() + clause.slice(1);
  } else if (!keepsCase(clause.split(/\s/)[0] ?? "")) {
    clause = clause.charAt(0).toLocaleLowerCase(locale()) + clause.slice(1);
  }
  if (clause.length <= PHRASE_CHARS) return clause;
  const cut = clause.slice(0, PHRASE_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : PHRASE_CHARS).trimEnd()}…`;
}

const GENERIC = new Set(["lead", "leads", "trigger", "triggers", "webhook", "webhooks", "hook", "hooks", "event", "events", "call", "calls", "request", "requests", "message", "messages", "notification", "notifications", "update", "updates"]);

const SOURCE_WORD = /\b(form|forms|app|site|website|store|shop|crm|inbox|sheet|zapier|typeform|tally|jotform|stripe|github|gitlab|shopify|hubspot|salesforce|slack|gmail|calendar|notion|airtable|webflow|wordpress|n8n|ifttt|make)\b/i;

/** Who sends: "your sales form" from a name like "Sales form leads", or "another app". */
export function sourcePhrase(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  while (words.length && GENERIC.has(words.at(-1)!.toLowerCase())) words.pop();
  while (words.length && GENERIC.has(words[0]!.toLowerCase())) words.shift();
  // Only a name that says where things come from ("sales form", "Shopify") reads well after "your".
  if (!words.length || words.length > 4 || words.some((word) => /\d/.test(word)) || !SOURCE_WORD.test(words.join(" "))) return t("automations.source.other");
  if (words.length > 1 && /^[A-Z][a-z]+$/.test(words[0]!)) words[0] = words[0]!.toLowerCase();
  return t("automations.source.named", { name: words.join(" ") });
}

/** "Every weekday at 9 AM, Scout sends you a summary of your inbox"; "When your sales form sends something, Scout drafts…". */
export function automationSentence(automation: Pick<Automation, "kind" | "name" | "instructions" | "schedule" | "appTrigger">, botName: string): string {
  const does = doesPhrase(automation.instructions);
  if (automation.kind === "app" && automation.appTrigger) return t("automations.sentence.appEvent", { when: appWhen(automation.appTrigger), bot: botName, does });
  if (automation.kind === "schedule" && automation.schedule) {
    return t("automations.sentence.schedule", { when: plainWhen(automation.schedule), bot: botName, does });
  }
  return t("automations.sentence.app", { source: sourcePhrase(automation.name), bot: botName, does });
}

// ---- Status: Working / Paused / Needs you ----

export type AutomationFix = "answer" | "sign-in" | "usage" | "edit" | "run" | "reconnect";
export interface AutomationStatus {
  /** Done: a one-time automation whose time has passed. It has nothing left to turn on; Edit gives it a new time. */
  state: "working" | "paused" | "needs-you" | "done";
  /** Done, but its last run failed, was missed or was stopped: the word is "Didn't finish", never "Done". */
  unfinished?: true;
  /** Needs you: one plain sentence, and the one button that fixes it. */
  reason?: string;
  fix?: AutomationFix;
}

const isProblem = (run: RoutineRun) => run.status === "failed" || run.status === "missed";
/** The automation's newest run that started or was due to: not one still queued, nor a row that only counts skipped occurrences. */
export const latestRun = (automation: Pick<Automation, "runs">): RoutineRun | undefined => automation.runs.find((run) => run.status !== "queued" && !isCountedSkip(run));
const SIGNED_OUT = /sign(ed)?[ -]?(in|out)\b|log(ged)?[ -]?(in|out)\b|unauthori[sz]ed|\b401\b|not authenticated|authentication (failed|required)|(token|session|credential)s? (has |have )?expired|expired (token|session|credential)|invalid api key|reconnect/i;
const OUT_OF_CREDIT = /credit|quota|billing|payment|insufficient|out of tokens|usage limit|rate.?limit|\b429\b|limit (reached|exceeded)|plan limit/i;
const OUT_OF_TIME = /run limit|time limit|timed out|minute limit/i;
/** What the server says of a run whose checks could not read an app that is signed out. */
const UNREAD_APP = /^Couldn't read (.+?)\. .*in Connected apps\b/;

function ownerFix(run: RoutineRun): { reason: string; fix: AutomationFix } | null {
  const unread = UNREAD_APP.exec(run.error ?? "")?.[1];
  if (unread) return { reason: t("automations.reason.reconnect", { app: unread }), fix: "reconnect" };
  const error = `${run.error ?? ""} ${run.goalStatus === "limit-reached" ? "run limit" : ""}`;
  if (SIGNED_OUT.test(error)) return { reason: t("automations.reason.signIn"), fix: "sign-in" };
  if (OUT_OF_TIME.test(error)) return { reason: t("automations.reason.timeLimit"), fix: "edit" };
  if (OUT_OF_CREDIT.test(error)) return { reason: t("automations.reason.usage"), fix: "usage" };
  return null;
}

/** A bot's waiting run that waits only on work it handed to teammates: nothing is asked of the person. */
export const waitsOnTeammates = (run: Pick<RoutineRun, "target" | "attention">) => run.target === "bot" && run.attention === ROUTINE_HANDOFF_WAIT;

/** The run whose question the person should answer: the newest run, looking past runs that only wait on teammates. */
export function runAwaitingAnswer(runs: readonly RoutineRun[]): RoutineRun | undefined {
  const run = runs.find((candidate) => candidate.status !== "cancelled" && candidate.status !== "queued" && !(candidate.status === "waiting" && waitsOnTeammates(candidate)));
  return run?.status === "waiting" ? run : undefined;
}

/** A run that failed at its automation's checks, before its bot had anything to do. While what stopped it stands, the
 * automation's `checkTrouble` says so. */
const failedAtChecks = (run: RoutineRun) => run.status === "failed" && !run.threadId && !run.checkKey;

/** Done when a one-time automation's time has passed, Paused when switched off. Needs you when its last run waits on the
 * person, its app needs reconnecting, failed for a reason only the person can fix, or failed twice running. A run that
 * failed and then recovered is Working. */
export function automationStatus(automation: Pick<Automation, "enabled" | "runs"> & Partial<Pick<Automation, "schedule" | "appTrigger" | "checkTrouble" | "checkTroubleCode" | "checks" | "signedOut" | "script" | "scriptRun" | "pausedAfterFiringAt">>, now = Date.now()): AutomationStatus {
  if (!automation.enabled) {
    if (!isDone(automation, now)) return { state: "paused", ...(automation.pausedAfterFiringAt != null ? { reason: pausedAfterFiringNote(automation.pausedAfterFiringAt) } : {}) };
    const last = latestRun(automation);
    return last && (isProblem(last) || last.status === "cancelled") ? { state: "done", unfinished: true } : { state: "done" };
  }
  const signedOut = routineSignedOut(automation);
  if (signedOut) return { state: "needs-you", reason: signedOut, fix: "reconnect" };
  const app = automation.appTrigger && appProblem(automation.appTrigger);
  if (app) return { state: "needs-you", ...app };
  if (automation.checkTrouble) return { state: "needs-you", reason: routineLineText(automation.checkTroubleCode, automation.checkTrouble), fix: SIGNED_OUT.test(automation.checkTrouble) ? "reconnect" : "run" };
  const checksFirst = Boolean(automation.checks?.length || automation.script);
  const settled = automation.runs.filter((run) => run.status !== "cancelled" && run.status !== "queued" && !isCountedSkip(run) && !(checksFirst && failedAtChecks(run)));
  const latest = settled[0];
  if (runAwaitingAnswer(settled)) return { state: "needs-you", reason: t("automations.reason.answer"), fix: "answer" };
  if (latest && isProblem(latest)) {
    const owner = ownerFix(latest);
    if (owner) return { state: "needs-you", ...owner };
    let streak = 0;
    for (const run of settled) { if (!isProblem(run)) break; streak += 1; }
    if (streak >= 2) return { state: "needs-you", reason: t("automations.reason.repeated", { count: streak }), fix: "run" };
  }
  return { state: "working" };
}

/** A one-time automation whose time has passed, or one whose script ended it: turning it back on would have nothing to do. */
export const isDone = (automation: Partial<Pick<Automation, "schedule" | "scriptRun">>, now = Date.now()) =>
  automation.scriptRun?.outcome === "done" ||
  (automation.schedule?.type === "once" && automation.schedule.at <= now) ||
  (automation.schedule?.type === "limit_reset" && automation.schedule.repeat === "once" && automation.schedule.at !== null && automation.schedule.at <= now);

const STATUS_WORD: Record<AutomationStatus["state"], LocaleKey> = {
  working: "automations.status.working", paused: "automations.status.paused", "needs-you": "automations.status.needsYou", done: "automations.status.done",
};
/** The one status word a card shows: "On", "Paused", "Needs you", "Done" or "Didn't finish". */
export const statusWord = (status: AutomationStatus): string => t(status.unfinished ? "automations.status.unfinished" : STATUS_WORD[status.state]);

const RANK = { "needs-you": 0, working: 1, paused: 2, done: 3 } as const;

/** Needs you first, then Working, then Paused, then Done; within each, the soonest next run, then by name. */
export function orderAutomations<T extends Automation>(automations: readonly T[]): T[] {
  return automations
    .map((automation) => ({ automation, rank: RANK[automationStatus(automation).state] }))
    .sort((left, right) => left.rank - right.rank
      || (left.automation.nextRunAt ?? Infinity) - (right.automation.nextRunAt ?? Infinity)
      || left.automation.name.localeCompare(right.automation.name))
    .map(({ automation }) => automation);
}

/** Its time has come and it has not started: it waits for its bot, and has no next time to tell. */
export const isDue = (automation: Pick<Automation, "nextRunAt">, now = Date.now()): boolean => automation.nextRunAt != null && automation.nextRunAt <= now;

/** Before an automation has ever run, what a person wants to know is when it first will: "First run Monday 9:00 AM". */
export function firstRunLine(automation: Automation, now = Date.now()): string | null {
  if (automation.nextRunAt == null || isDue(automation, now) || automation.appTrigger || automation.checkedAt !== undefined) return null;
  if (automationStatus(automation, now).state !== "working" || automation.runs.some((run) => run.status !== "queued")) return null;
  return t("automations.firstRun", { when: nextWhen(automation.nextRunAt, now) });
}

/** The grey line under a sentence: "On · last ran today 9:02 AM · next Monday 9:00 AM", or "First run Monday 9:00 AM".
 * `word: false` leaves the status word out, for a card that shows it as a chip. */
export function statusLine(automation: Automation, now = Date.now(), word = true): string {
  const first = firstRunLine(automation, now);
  if (first) return automation.readsAndDrafts ? `${first} · ${t("automations.readsAndDrafts")}` : first;
  const latest = latestRun(automation);
  const parts = word ? [statusWord(automationStatus(automation, now))] : [];
  if (latest?.status === "running") parts.push(t("automations.runningNow"));
  else if (automation.checkedAt !== undefined && (!latest || automation.checkedAt >= (latest.finishedAt ?? runTime(latest)))) parts.push(t("automations.checkedNothingNew", { when: lastWhen(automation.checkedAt, now) }));
  else if (latest) parts.push(`${t("automations.lastRan", { when: lastWhen(runTime(latest), now) })}${partlyDone(latest) ? " !" : isProblem(latest) ? " ✗" : ""}`);
  else if (!automation.appTrigger) parts.push(t("automations.notRunYet"));
  if (automation.appTrigger) parts.push(...appStatusParts(automation.appTrigger, Boolean(latest)), ...[skippedToday(automation.appTrigger, now) ?? []].flat());
  if (automation.nextRunAt != null && !isDue(automation, now)) parts.push(t("automations.next", { when: nextWhen(automation.nextRunAt, now) }));
  if (automation.script) parts.push(t("automations.script.tag"));
  if (automation.readsAndDrafts) parts.push(t("automations.readsAndDrafts"));
  else if (automation.enabled && automation.schedule?.type === "limit_reset") parts.push(t("automations.limit.timeUnknown"));
  return parts.join(" · ");
}

export function quietText(run: RoutineRun): string | undefined {
  if (run.report?.state !== "quiet") return undefined;
  return t(run.report.postedElsewhere ? "automations.run.postedElsewhere" : "automations.run.nothingNew");
}

/** One recent run in plain words: "Today 9:02 AM", a mark, and its one-line result or reason. */
export function runLine(run: RoutineRun, now = Date.now()): { when: string; mark: "✓" | "✗" | "…" | "!"; text: string } {
  const firstLine = (text: string | undefined) => (text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const short = (text: string) => (text.length > 110 ? `${text.slice(0, 109).trimEnd()}…` : text);
  const when = capital(lastWhen(runTime(run), now));
  if (run.status === "completed") {
    if (partlyDone(run)) {
      const reason = short(firstLine(run.error && routineLineText(run.errorCode, run.error, run.errorParams)));
      return { when, mark: "!", text: t("automations.run.partial", { reason }) };
    }
    return { when, mark: "✓", text: quietText(run) ?? (short(plainPreviewText(firstLine(run.output)) || plainPreviewText(run.output ?? "")) || t("automations.run.done")) };
  }
  if (run.status === "waiting") return waitsOnTeammates(run) ? { when, mark: "…", text: t("automations.run.waitingOnTeam") } : { when, mark: "!", text: t("automations.reason.answer") };
  if (run.status === "running" || run.status === "queued") return { when, mark: "…", text: t("automations.runningNow") };
  if (run.status === "cancelled") {
    const reason = short(firstLine(run.error && routineLineText(run.errorCode, run.error, run.errorParams)));
    return { when, mark: "✗", text: reason ? t("automations.run.stoppedBecause", { reason }) : t("automations.run.stopped") };
  }
  const reason = short(firstLine(run.error && routineLineText(run.errorCode, run.error, run.errorParams)));
  if (partlyDone(run)) return { when, mark: "!", text: t("automations.run.partial", { reason }) };
  return { when, mark: "✗", text: short(ownerFix(run)?.reason ?? (reason || t("automations.run.failed"))) };
}

export const AUTOMATION_FIX_LABEL: Record<AutomationFix, LocaleKey> = {
  answer: "automations.fix.answer",
  "sign-in": "automations.fix.signIn",
  usage: "automations.fix.usage",
  edit: "automations.fix.edit",
  run: "automations.fix.run",
  reconnect: "automations.fix.reconnect",
};

export const CALLS_SHOWN = 30;
export const CALL_PREVIEW_CHARS = 240;

export interface WebhookCall {
  id: string;
  at: number;
  /** ✓ when it was taken in, ✗ when it was turned away or skipped. */
  ok: boolean;
  reason: string;
  /** The payload's first characters; empty when nothing trustworthy was received (a wrong secret, say). */
  preview: string;
}

/** One incoming call in plain words: why it was taken in, turned away or skipped. */
function callReason(attempt: WebhookAttempt): { ok: boolean; reason: string } {
  if (attempt.outcome === "accepted") return { ok: true, reason: t("automations.calls.received") };
  if (attempt.outcome === "captured") return { ok: true, reason: t("automations.calls.test") };
  if (attempt.outcome === "duplicate") return { ok: false, reason: t("automations.calls.duplicate") };
  if (attempt.outcome === "ignored") return { ok: false, reason: attempt.eventName ? t("automations.calls.skipped", { kind: attempt.eventName }) : t("automations.calls.noKind") };
  const repeats = Number(/\((\d+) requests\)/.exec(attempt.reason ?? "")?.[1] ?? 1);
  if (attempt.statusCode === 401) return { ok: false, reason: repeats > 1 ? t("automations.calls.wrongSecretTimes", { count: repeats }) : t("automations.calls.wrongSecret") };
  if (attempt.statusCode === 409) return { ok: false, reason: t("automations.calls.paused") };
  if (attempt.statusCode === 410) return { ok: false, reason: t("automations.calls.botGone") };
  if (attempt.statusCode === 429) return { ok: false, reason: /rate limit/i.test(attempt.reason ?? "") ? t("automations.calls.tooFast") : t("automations.calls.tooMany") };
  if (attempt.statusCode === 413) return { ok: false, reason: t("automations.calls.tooLarge") };
  if (attempt.statusCode === 400) return { ok: false, reason: t("automations.calls.unreadable") };
  return { ok: false, reason: t("automations.calls.refused") };
}

/** The last calls another app made to this automation, newest first, including the ones turned away. */
export function webhookCalls(webhookId: string, attempts: readonly WebhookAttempt[]): WebhookCall[] {
  return attempts.filter((attempt) => attempt.webhookId === webhookId)
    .sort((left, right) => right.receivedAt - left.receivedAt)
    .slice(0, CALLS_SHOWN)
    .map((attempt) => ({ id: attempt.id, at: attempt.receivedAt, ...callReason(attempt), preview: (attempt.preview ?? "").slice(0, CALL_PREVIEW_CHARS) }));
}

/** The newest payload it accepted, so instructions can name its real fields. A turned-away call never counts. */
export function lastReceived(webhook: Pick<WebhookTrigger, "id" | "verificationSample">, attempts: readonly WebhookAttempt[]): { at: number; preview: string } | null {
  const latest = attempts.filter((attempt) => attempt.webhookId === webhook.id && attempt.outcome !== "rejected" && attempt.preview)
    .reduce<WebhookAttempt | null>((newest, attempt) => (!newest || attempt.receivedAt > newest.receivedAt ? attempt : newest), null);
  if (latest) return { at: latest.receivedAt, preview: latest.preview! };
  return webhook.verificationSample?.preview ? { at: webhook.verificationSample.receivedAt, preview: webhook.verificationSample.preview } : null;
}

/** Under an automation's name: when it runs and which bot runs it, or its whole sentence when it waits on an app. */
export function automationSubtitle(automation: Automation, botName: string): string {
  return automation.kind === "schedule" && automation.schedule
    ? `${plainWhen(automation.schedule)} · ${botName}`
    : automationSentence(automation, botName);
}

/** The tools a script uses, in plain words. */
export function scriptUsesText(uses: readonly string[]): string {
  if (!uses.length) return t("automations.script.usesNone");
  const words = uses.map((use) => use === "app:*" ? t("automations.script.use.anyApp") : use.startsWith("app:") ? use.slice(4)
    : use === "shell" ? t("automations.script.use.shell") : use === "browser" ? t("automations.script.use.browser") : use === "fetch" ? t("automations.script.use.fetch") : use);
  return t("automations.script.uses", { uses: words.join(", ") });
}

/** What a script did at its last check, in one line. */
export function scriptRunText(run: RoutineScriptRun | undefined, now = Date.now()): string {
  if (!run) return t("automations.script.never");
  const when = lastWhen(run.at, now);
  if (run.outcome === "failed") return t("automations.script.last.failed", { when, count: run.failures });
  if (run.outcome === "done") return t("automations.script.last.done", { when });
  return t(run.outcome === "sent" ? "automations.script.last.sent" : run.outcome === "held" ? "automations.script.last.held" : "automations.script.last.quiet", { when });
}
