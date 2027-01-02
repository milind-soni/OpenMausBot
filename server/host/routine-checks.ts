import type { ServerText } from "../../shared/server-text.ts";
// A routine's checks: plain code that reads Calendar and Gmail and other routines' runs on each tick, with no AI. What
// needs no judgement goes to the brief straight away; what needs judgement goes to one run, and the cursors move only
// once that run's answer is kept. State is ids and times only, one entry per routine, in routine-checks.json.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { READ_APPS, SourceError, type AppAccounts, type CalendarEvent, type ConnectedReads, type EmailHeader, type MailApp, type ReadApp, type ReadSession } from "../connected-reads.ts";
import type { Routine, RoutineCheckResult, RoutineChecks, RoutineRun } from "../routines.ts";
import type { RoutineCheck } from "../../shared/routines.ts";
import type { CheckHold } from "../routine-check-pacing.ts";
import type { SleepReads } from "../routine-due.ts";
import {
  clashes, emailSince, fingerprint, keepNewest, LOOKAHEAD_MS, mailToRead, mergeMeetings, nextMeetingDue, planMail, planMeetings, pruneMeetings, type MeetingRecord,
} from "./check-plan.ts";
import { checkedPrompt, watchPrompt, type CheckItems } from "./check-prompts.ts";
import type { InboxTriage } from "./inbox-triage.ts";

const MINUTE = 60_000;
const CHECK_MS = 15 * MINUTE;
const MAX_JUDGED = 1_000;
const MAIL_READ_LIMIT = 100;
/** Reads on at most, for what a bot let go of below what was settled before. */
const MAIL_READS_BACK = 10;
/** A run that took items and was never heard of again gives them back after this long. */
const PENDING_MS = 3 * 60 * MINUTE;
/** A read that keeps failing is tried again after 15 minutes doubled each time, at most 2 hours. */
const READ_RETRY_MS = 15 * MINUTE;
const READ_RETRY_MAX_MS = 2 * 60 * MINUTE;
/** A connection still pending this long after one was started here is taken for an abandoned sign-in. */
export const SIGN_IN_OPEN_MS = 30 * MINUTE;
/** With none of its apps connected, a routine looks at the connected apps again after this long: every fourth 15-minute
 * check, one that comes a little early included. */
const LOOK_AGAIN_MS = 55 * MINUTE;
export const CHECKS_FILE = "routine-checks.json";

const at = z.number().finite().nonnegative();
const id = z.string().min(1).max(512);
const accountId = z.string().min(1).max(128);
/** A connected account per app, by id. */
const accountsSchema = z.object({ gmail: accountId.optional(), outlook: accountId.optional(), googlecalendar: accountId.optional() });
/** Per app, up to when its mail is settled, where a bot that watches the account has yet to tell some from before the cursor. */
const handedSchema = z.object({ gmail: at.optional(), outlook: at.optional() });
const pendingSchema = z.object({
  at,
  mailCursor: at.optional(), mail: z.array(id).max(200), prep: z.array(id).max(50), runsCursor: at.optional(),
  /** The threads a draft may answer, each to its own sender: the run's emails, nothing else. */
  replies: z.array(z.object({ threadId: id, to: z.string().max(320) })).max(200),
  drafted: z.array(id).max(200).optional(),
  /** The account each app's calls in the run must name: the one its checks read, where the app has another. */
  accounts: accountsSchema.optional(),
  /** Those accounts' aliases, which a call may name instead of the id. */
  aliases: z.object({ gmail: z.string().max(128).optional(), outlook: z.string().max(128).optional(), googlecalendar: z.string().max(128).optional() }).optional(),
  /** The Gmail address of the account the run's mail was read from. */
  address: z.string().max(320).optional(),
});
const failureSchema = z.object({ since: at, count: z.number().int().min(1), signedOut: z.boolean().optional(), lastAt: at });
const routineStateSchema = z.object({
  mailCursor: at.optional(),
  judged: z.array(id).max(MAX_JUDGED).optional(),
  meetings: z.record(id, z.object({ start: at, fingerprint: z.string().max(64), prepStartedAt: at.optional(), preppedAt: at.optional(), remindedAt: at.optional() })).optional(),
  runsCursor: at.optional(),
  address: z.string().max(320).optional(),
  /** The Gmail account `address` was read from: another account in use reads it again. */
  addressAccount: accountId.optional(),
  /** The account each app was last read as: the checks keep reading it while it is there. */
  accounts: accountsSchema.optional(),
  /** Of those, the ones the last reads named, in an app with another account; an app with one names none. */
  named: accountsSchema.optional(),
  pending: z.record(id, pendingSchema).optional(),
  handed: handedSchema.optional(),
  failures: z.object({ gmail: failureSchema.optional(), outlook: failureSchema.optional(), googlecalendar: failureSchema.optional() }).optional(),
});
const fileSchema = z.object({ version: z.literal(1), routines: z.record(id, routineStateSchema) });
type RoutineState = z.infer<typeof routineStateSchema>;
type Pending = z.infer<typeof pendingSchema>;

/** What a check found that needs no AI, for a routine that delivers to the brief. */
export interface CheckReport {
  routine: Routine;
  at: number;
  /** The person's meetings in the next 36 hours, each once; undefined when Calendar was not read. */
  meetings?: CalendarEvent[];
  clashes?: Array<[CalendarEvent, CalendarEvent]>;
  /** Meetings starting within 10 minutes, each reported once. */
  remind?: CalendarEvent[];
  /** Other routines' runs that finished since the last check. */
  runs?: RoutineRun[];
  /** Apps that could not be read, and whether reconnecting fixes it. */
  trouble?: ReadTrouble[];
  /** New emails that wait for a later run, or true when there were more than one check reads. */
  waiting?: number | true;
  /** Mail and meetings that need an AI this bot's engine cannot fence, so they were not sorted. */
  unfenced?: boolean;
  /** The helper models sort the mail here, whatever the engine: only meeting prep needs a fenced AI. */
  helpersSort?: boolean;
  /** Whether Gmail is connected, and the person's address once read: the add-a-key suggestion's cue. */
  gmail?: { connected: boolean; address?: string };
  /** Emails the helper models picked for the brief, with a why built in plain code. */
  picked?: Array<{ email: EmailHeader; why: string; whyText?: ServerText; needsReply: boolean }>;
  /** The reads of this check, for the brief's own follow-ups (a reply already sent). */
  session?: ReadSession;
}

/** One app's connected accounts here: the active ones newest first, every one in any state, those of them that are signed
 * out, those of these that are known to have worked, and the bot's own limit. */
export interface AccountsHere { active: readonly string[]; listed: readonly string[]; signedOut?: readonly string[]; worked?: readonly string[]; allowed?: readonly string[]; aliases?: Readonly<Record<string, string>> }
const NO_ACCOUNTS: AccountsHere = { active: [], listed: [] };
const mayUse = (here: AccountsHere, accounts: readonly string[]): readonly string[] => (here.allowed ? accounts.filter((one) => here.allowed!.includes(one)) : accounts);
/** One read of the connected apps list: whether each read app is connected, or "pending" while it is being connected and
 * cannot be read yet, and the accounts each has, as a bot may use them. */
export interface ConnectedLook { apps: Partial<Record<ReadApp, boolean | "pending">>; accounts(botId: string): Partial<Record<ReadApp, AccountsHere>> }

/** The account a check reads in one app. The routine's own choice while it is active here and the bot may use it; else the
 * one these checks read last, while the bot may still use it; else the newest one it may use. A choice that names no
 * account here at all came with a move or a restore, and counts as none. One that is here but not active, or that the bot
 * may not use, is "refused": nothing else is read in its place. `here` null: the lookup failed, so the choice or the last
 * account is named as it is, never left to whichever account the connected apps would pick. `strict`: the app has another
 * account a run could name instead, so the run is held to this one. */
export function pickAccount(here: AccountsHere | null, chosen: string | undefined, last: string | undefined): { id: string; strict: boolean } | "refused" | undefined {
  if (!here) return chosen !== undefined ? { id: chosen, strict: true } : last !== undefined ? { id: last, strict: true } : undefined;
  const usable = mayUse(here, here.active);
  if (chosen !== undefined && here.listed.includes(chosen)) return usable.includes(chosen) ? { id: chosen, strict: true } : "refused";
  const id = (last !== undefined && usable.includes(last) ? last : usable[0]) ?? here.allowed?.[0];
  return id === undefined ? undefined : { id, strict: usable.length > 1 || here.allowed !== undefined };
}

/** The apps that serve each check: one of them is enough. */
const SERVED_BY: ReadonlyArray<readonly [RoutineCheck, readonly ReadApp[]]> = [["calendar", ["googlecalendar"]], ["mail", ["gmail", "outlook"]]];

/** The apps a routine's checks can't read because the person is signed out of them: the account the routine is set to read;
 * the one it read last, while its bot may read no other; or, where no app serves a check, each of its apps that is signed
 * out. An app that was never connected, or is being connected now, is not among them. */
function signedOutReads(routine: Pick<Routine, "botId" | "checks" | "accounts">, look: ConnectedLook, last: AppAccounts, mayRead: (app: ReadApp) => boolean): ReadTrouble[] {
  const accounts = look.accounts(routine.botId);
  return SERVED_BY.filter(([check]) => routine.checks?.includes(check)).flatMap(([, apps]) => {
    const found = apps.filter(mayRead).map((app) => {
      const here = accounts[app] ?? NO_ACCOUNTS, chosen = here.listed.find((one) => one === routine.accounts?.[app]);
      const needs = chosen !== undefined ? [chosen] : mayUse(here, here.active).length ? [] : mayUse(here, here.listed);
      const out = look.apps[app] === "pending" ? [] : needs.filter((one) => here.signedOut?.includes(one));
      return { app, chosen, out: out.some((one) => here.worked?.includes(one)), own: out.some((one) => one === chosen || one === last[app]), serves: Boolean(look.apps[app]) && !out.length };
    });
    const own = found.filter((one) => one.own);
    return (own.length || found.some((one) => one.serves) ? own : found.filter((one) => one.out))
      .map(({ app, chosen }) => ({ app, signedOut: true, ended: true as const, ...(chosen !== undefined ? { chosen: true } : {}) }));
  });
}

export interface RoutineChecksDeps {
  dataDir: string;
  reads: ConnectedReads;
  /** Null while connected apps are not set up here. */
  look(): Promise<ConnectedLook | null>;
  now?: () => number;
  /** Connected apps are on for this bot and its app switches let it read this app. */
  mayRead(botId: string, app: ReadApp): boolean;
  /** The AI this routine's run works on refuses every tool outside a run's allowlist, so a read-and-draft run is safe on it. */
  fenced(routine: Routine): boolean;
  timeZone(): string | undefined;
  /** Every routine's runs, newest last. */
  runs(): RoutineRun[];
  /** The person's recent dismissals of mail from these senders, newest first. */
  dismissedFrom(): string[];
  report(report: CheckReport): void | Promise<void>;
  /** The helper models' inbox triage (server/host/inbox-triage.ts); absent or not ready means an AI run sorts mail. */
  inbox?: Pick<InboxTriage, "ready" | "triage">;
  /** Emails a routine's checks had sorted: by a run whose answer was kept, or by the helper models. */
  sorted?(routineId: string, count: number): void;
  /** Counts each connection started or removed here, or seen to have changed. */
  connectionChanges?(): number;
  /** When this process last started a connection of its own; null when it has not. */
  connectionStartedAt?(): number | null;
  /** Since when a bot tells this account's new mail itself (Infinity: none does now), and up to when none is left for one to tell; null: nothing is. */
  watched?(app: MailApp, accountId: string): { since: number; done: number } | null;
  /** Whether a bot that watches or follows took this email, also under another id its account had before it was connected again. */
  takenByWatch?(app: MailApp, id: string): boolean;
  /** Gives a bot the answers in the conversations it follows, before this sorts them: `takenByWatch` says which it took. */
  toFollower?(app: MailApp, accountId: string, emails: readonly EmailHeader[]): void;
  /** When this Cloud home last woke from a sleep; null when it has not, or never sleeps. */
  sleptUntil?(): number | null;
}

const ACTIVE = new Set(["queued", "running", "waiting"]);
const appName: Record<ReadApp, string> = { gmail: "Gmail", outlook: "Outlook", googlecalendar: "Google Calendar" };
const addressOf = (from: string): string => (/<([^<>\s]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();

/** A read that failed; `severalAccounts` when it named one of the app's several connected accounts, `chosen` when the
 * account the routine was set to read can't be read here. */
export interface ReadTrouble { app: ReadApp; signedOut: boolean; severalAccounts?: boolean; chosen?: boolean; ended?: true }
/** Why an account a routine was set to read is not read: reconnecting it, or letting the bot use it, fixes that. */
const CHOSEN_UNREADABLE = "the account this routine reads is not connected here, or its bot may not use it";

export function troubleSentence(trouble: ReadonlyArray<ReadTrouble>): string | undefined {
  if (!trouble.length) return undefined;
  const names = trouble.map((one) => appName[one.app]).join(" or ");
  if (trouble.some((one) => one.chosen)) return `Couldn't read ${names}. The account this routine reads isn't connected, or its bot may not use it. Reconnect it in Connected apps, or choose another account in the routine.`;
  if (trouble.some((one) => one.signedOut)) return `Couldn't read ${names}. Reconnect it in Connected apps.`;
  if (trouble.some((one) => one.severalAccounts)) return `Couldn't read ${names}. Several accounts are connected, so I read the newest one; check or reconnect it in Connected apps.`;
  return `Couldn't read ${names}. I'll try again soon.`;
}

export function createRoutineChecks(deps: RoutineChecksDeps): RoutineChecks & {
  /** Keeps a run's items: its answer was read, so every email and meeting it was given is settled, sorted or prepared
   * or not, and none is handed out again. */
  commit(key: string): void;
  /** The run with this key may write a draft answering this thread, to this address, once. */
  mayDraft(key: string, threadId: string, to: string | undefined): boolean;
  drafted(key: string, threadId: string): void;
  /** What this routine's checks did with this email: "settled", or "held" by a run whose answer may still not come. */
  has(routineId: string, id: string): "settled" | "held" | undefined;
  /** The account this routine's checks last read this app as. */
  readAs(routineId: string, app: ReadApp): string | undefined;
  /** The person signed in to an app again, which made account `to` of it: what was read, or is held by a run, as `from` goes on as that one. */
  accountReplaced(app: ReadApp, from: string, to: string): void;
  /** The emails and meetings a run was handed, while it holds them, without the emails a bot took meanwhile. */
  items(key: string): { mail: EmailHeader[]; prep: Array<{ key: string; event: CalendarEvent }> } | null;
  pendingKeys(): string[];
  forget(routineId: string): void;
  /** The person's own Gmail address, once a check has read it. */
  address(): string | undefined;
  /** The Gmail address of the routine whose run has this key. */
  addressOf(key: string): string | undefined;
  /** The account each app's calls in the run with this key must name; null when it holds no items. */
  accountsOf(key: string): AppAccounts | null;
  /** Those accounts' aliases, which a call may name instead. */
  aliasesOf(key: string): AppAccounts | null;
  /** The account each app with several was last read as by this routine's checks, so later reads for it name the same. */
  inUse(routineId: string): AppAccounts;
  sleepReads(routine: Routine): SleepReads;
} {
  const file = join(deps.dataDir, CHECKS_FILE);
  const now = deps.now ?? Date.now;
  let state: z.infer<typeof fileSchema> = { version: 1, routines: {} };
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) state = parsed.data;
    else console.warn(`checks: ${file} is not a checks file; starting fresh`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`checks: ${file} is unreadable; starting fresh`);
  }
  /** The headers and events a pending run was handed, while this process holds them: the state keeps only their ids. */
  const handed = new Map<string, {
    mail: EmailHeader[]; prep: Array<{ key: string; event: CalendarEvent }>;
    /** Without what a bot took meanwhile. */
    ours(emails: readonly EmailHeader[]): EmailHeader[];
    /** The cursor moved past this check: what a bot has yet to tell is read again. */
    keepBack(): void;
  }>();
  const changes = (): number => deps.connectionChanges?.() ?? 0;
  /** The last look at the connected apps, when it began, and the connection changes counted before it did. */
  let lookedUp: (ConnectedLook & { at: number; changes: number }) | undefined;
  /** The apps each routine's own last look settled as connected or not; none after a look that failed. */
  const lookedFor = new Map<string, ReadApp[]>();

  let unsaved = false;
  const save = (): void => {
    try {
      writeFileAtomic(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      unsaved = false;
    } catch (error) {
      unsaved = true;
      console.warn(`checks: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const of = (routineId: string): RoutineState => (state.routines[routineId] ??= {});
  const ownerOf = (key: string): [string, Pending] | null => {
    for (const [routineId, entry] of Object.entries(state.routines)) {
      const pending = entry.pending?.[key];
      if (pending) return [routineId, pending];
    }
    return null;
  };

  function release(key: string): void {
    const owner = ownerOf(key);
    handed.delete(key);
    if (!owner) return;
    const entry = of(owner[0]);
    for (const meeting of owner[1].prep) if (entry.meetings?.[meeting]) delete entry.meetings[meeting]!.prepStartedAt;
    delete entry.pending![key];
    save();
  }

  function commit(key: string): void {
    const owner = ownerOf(key), given = handed.get(key);
    handed.delete(key);
    if (!owner) return;
    const [routineId, pending] = owner;
    const entry = of(routineId);
    if (pending.replies.length) deps.sorted?.(routineId, pending.replies.length);
    const ours = given?.ours(given.mail), taken = new Set(given?.mail.filter((email) => !ours!.includes(email)).map((email) => email.id));
    if (pending.mailCursor !== undefined) {
      entry.mailCursor = Math.max(entry.mailCursor ?? 0, pending.mailCursor);
      given?.keepBack();
    }
    if (pending.runsCursor !== undefined) entry.runsCursor = Math.max(entry.runsCursor ?? 0, pending.runsCursor);
    entry.judged = keepNewest([...new Set([...(entry.judged ?? []), ...pending.mail.filter((one) => !taken.has(one))])], MAX_JUDGED);
    for (const meeting of pending.prep) {
      const record = entry.meetings?.[meeting];
      if (!record) continue;
      delete record.prepStartedAt;
      record.preppedAt = now();
    }
    delete entry.pending![key];
    save();
  }

  /** A read that failed counts toward its app's failure streak, so the brief says so once and reads back off. */
  function failed(entry: RoutineState, app: ReadApp, error: unknown, chosen = false): ReadTrouble {
    const signedOut = error instanceof SourceError && error.signedOut;
    const severalAccounts = error instanceof SourceError && error.severalAccounts;
    const previous = entry.failures?.[app];
    entry.failures = { ...entry.failures, [app]: { since: previous?.since ?? now(), count: (previous?.count ?? 0) + 1, lastAt: now(), ...(signedOut ? { signedOut } : {}) } };
    console.warn(`checks: could not read ${appName[app]}: ${error instanceof Error ? error.message : String(error)}`);
    return { app, signedOut, ...(severalAccounts ? { severalAccounts } : {}), ...(chosen ? { chosen } : {}) };
  }
  const readsBackOff = (entry: RoutineState, app: ReadApp): boolean => {
    const failure = entry.failures?.[app];
    return failure !== undefined && now() < failure.lastAt + Math.min(READ_RETRY_MAX_MS, READ_RETRY_MS * 2 ** (failure.count - 1));
  };
  const clearFailures = (entry: RoutineState, app: ReadApp): void => {
    if (entry.failures?.[app]) delete entry.failures[app];
  };

  const checksApp = (routine: Routine, app: ReadApp): boolean => Boolean(routine.checks?.includes(app === "googlecalendar" ? "calendar" : "mail"));
  const readableApps = (routine: Routine): ReadApp[] => READ_APPS.filter((app) => checksApp(routine, app) && deps.mayRead(routine.botId, app));

  /** The connected apps for a whole check: one read of the list, or the last look while it stands: nothing this routine
   * can read was connected then, nothing here can have changed that since, and it is under LOOK_AGAIN_MS old. Null: the
   * read failed, or connected apps are not set up here. */
  async function lookFor(routine: Routine, manual: boolean, at: number): Promise<ConnectedLook | null> {
    const readable = readableApps(routine), last = lookedUp, before = changes();
    const signInsOver = (deps.connectionStartedAt?.() ?? -Infinity) + SIGN_IN_OPEN_MS;
    const stands = last !== undefined && last.changes === before && last.at >= Math.max(signInsOver, deps.sleptUntil?.() ?? 0)
      && Math.abs(at - last.at) < LOOK_AGAIN_MS
      && readable.every((app) => last.apps[app] !== true && lookedFor.get(routine.id)?.includes(app));
    if (stands && !manual) return last;
    const look = await deps.look().catch(() => null);
    if (look) lookedUp = { ...look, at, changes: before };
    // An app gone since the look before is not settled yet: the service's list may have come up short.
    lookedFor.set(routine.id, look ? readable.filter((app) => last?.apps[app] !== true) : []);
    return look;
  }

  async function check(routine: Routine, context: { manual: boolean; hold?: CheckHold }): Promise<RoutineCheckResult> {
    const checks = routine.checks ?? [];
    const entry = of(routine.id);
    const at = now();
    for (const [key, pending] of Object.entries(entry.pending ?? {})) {
      const run = deps.runs().find((candidate) => candidate.checkKey === key);
      if (run && ["pending", "partial", "unknown", "needs_input"].includes(run.businessResult ?? "")) commit(key);
      else if ((run && !ACTIVE.has(run.status)) || (!run && at - pending.at > PENDING_MS)) release(key);
    }
    // The first check fixes where mail is watched from, so mail a failed read or run gave back is read again.
    if (checks.includes("mail")) entry.mailCursor ??= emailSince({ now: at });
    const brief = routine.deliver === "brief";
    const aiAllowed = !context.hold && (routine.access !== "read-and-draft" || deps.fenced(routine));
    const report: CheckReport = { routine, at };
    const trouble: ReadTrouble[] = [];
    const read: RoutineCheck[] = [];
    // Mail the helper models left unsorted on an engine that cannot fence: the quiet line must not say it was checked.
    let unjudged = false;
    const items: CheckItems = { mail: [], prep: [], runs: [] };
    const pending: Omit<Pending, "at"> = { mail: [], prep: [], replies: [] };
    const held = new Set(Object.values(entry.pending ?? {}).flatMap((one) => [...one.mail, ...one.prep]));
    // Mail a run held when this check began keeps the cursor back, so a failed run's mail is read again.
    const heldMail = Object.values(entry.pending ?? {}).some((one) => one.mail.length > 0);
    let wakeAt: number | undefined;
    let ours = (emails: readonly EmailHeader[]): EmailHeader[] => [...emails], keepBack = (): void => {};
    const look = checks.includes("calendar") || checks.includes("mail") ? await lookFor(routine, context.manual, at) : null;
    const apps = look?.apps ?? null;
    // Each app reads one account, the same one tick after tick: the routine's choice, else the one read last.
    const here = look?.accounts(routine.botId) ?? null;
    const picked: AppAccounts = {}, named: AppAccounts = {}, only: AppAccounts = {}, refused = new Set<ReadApp>();
    for (const app of READ_APPS) {
      const chosen = routine.accounts?.[app];
      const pick = pickAccount(here ? here[app] ?? NO_ACCOUNTS : null, chosen, entry.accounts?.[app]);
      if (pick === "refused") {
        // Nothing reads it, and a run or the brief that reaches for it still names it, so its calls fail rather than
        // read another account.
        refused.add(app);
        named[app] = chosen!;
        entry.named = { ...entry.named, [app]: chosen! };
      } else if (pick) {
        picked[app] = pick.id;
        if (pick.strict) named[app] = pick.id;
        // Limited to an account the list leaves out, it names none: Composio refuses such a read while the app has several.
        else if (chosen === undefined) only[app] = pick.id;
      }
    }
    // A run is held only to the accounts of the apps its checks read: a calendar check says nothing of which Gmail the
    // person's own instructions mean.
    const runAccounts: AppAccounts = Object.fromEntries(Object.entries(named).filter(([app]) => checksApp(routine, app as ReadApp)));
    const runAliases: AppAccounts = Object.fromEntries(Object.entries(runAccounts).flatMap(([app, id]) => {
      const alias = here?.[app as ReadApp]?.aliases?.[id!];
      return alias ? [[app, alias]] : [];
    }));
    const used = (app: ReadApp): void => {
      if (picked[app] === undefined) return;
      entry.accounts = { ...entry.accounts, [app]: picked[app] };
      const { [app]: _was, ...others } = entry.named ?? {};
      entry.named = named[app] !== undefined ? { ...others, [app]: named[app] } : others;
    };
    // An only account is named too, so one connected while the read waits can't take its place.
    const session = deps.reads.session(routine.botId, only.gmail === undefined ? named : { gmail: only.gmail, ...named }, look ? only : undefined);
    report.session = session;
    if (look) trouble.push(...signedOutReads(routine, look, entry.accounts ?? {}, (app) => deps.mayRead(routine.botId, app)));
    for (const { app } of trouble) clearFailures(entry, app);
    const mayCheck = (app: ReadApp): boolean => apps?.[app] === true && deps.mayRead(routine.botId, app) && (context.manual || !readsBackOff(entry, app));
    const inTrouble = (app: ReadApp): boolean => trouble.some((one) => one.app === app);
    for (const app of refused) {
      if (checksApp(routine, app) && mayCheck(app) && !inTrouble(app)) trouble.push(failed(entry, app, new SourceError(app, CHOSEN_UNREADABLE), true));
    }
    const readable = (app: ReadApp): boolean => mayCheck(app) && !refused.has(app) && !inTrouble(app);
    // The person's own address is the Gmail account's: another account in use reads it again.
    let checkAddress = entry.address;
    if (readable("gmail") && (checkAddress === undefined || entry.addressAccount !== picked.gmail)) {
      delete entry.address;
      checkAddress = undefined;
      try {
        checkAddress = await session.address();
        entry.address = checkAddress;
        if (picked.gmail !== undefined) entry.addressAccount = picked.gmail;
        else delete entry.addressAccount;
      } catch (error) { trouble.push(failed(entry, "gmail", error)); }
    }

    if (checks.includes("calendar") && readable("googlecalendar")) {
      try {
        const meetings = mergeMeetings(await session.events(at - 60 * MINUTE, at + LOOKAHEAD_MS), checkAddress);
        clearFailures(entry, "googlecalendar");
        used("googlecalendar");
        read.push("calendar");
        entry.meetings = pruneMeetings(entry.meetings ?? {}, at);
        const records = entry.meetings;
        const jobs = planMeetings({ now: at, events: meetings, meetings: records, checkMs: CHECK_MS });
        const record = (event: CalendarEvent): MeetingRecord => (records[event.id] ??= { start: event.start, fingerprint: "" });
        for (const job of jobs) {
          const kept = record(job.event);
          if (kept.start !== job.event.start) Object.assign(kept, { start: job.event.start, preppedAt: undefined, remindedAt: undefined });
        }
        if (brief) {
          report.meetings = meetings;
          report.clashes = clashes(meetings, { now: at, timeZone: deps.timeZone() });
          report.remind = jobs.filter((job) => job.kind === "remind").map((job) => job.event);
          for (const event of report.remind) record(event).remindedAt = at;
        }
        for (const job of jobs) {
          if (job.kind !== "prep" || held.has(job.event.id)) continue;
          if (!aiAllowed) {
            if (!context.hold) report.unfenced = true;
            continue;
          }
          items.prep.push({ key: job.event.id, event: job.event, short: job.short });
          Object.assign(record(job.event), { prepStartedAt: at, fingerprint: fingerprint(job.event), start: job.event.start });
          pending.prep.push(job.event.id);
        }
        wakeAt = nextMeetingDue({ now: at, events: meetings, meetings: records });
      } catch (error) {
        trouble.push(failed(entry, "googlecalendar", error));
      }
    }

    if (checks.includes("mail")) {
      // The brief leaves the mail a bot watches to that bot. A routine the person made for their mail reads it all the same.
      const leftToBot = new Set<ReadApp>();
      const ended = (app: ReadApp) => trouble.some((one) => one.ended && one.app === app);
      for (const app of ["gmail", "outlook"] as const) if (ended(app)) entry.handed = { ...entry.handed, [app]: entry.handed?.[app] ?? entry.mailCursor };
      const accountOf = (app: MailApp) => (brief ? picked[app] : undefined);
      // The cursor never passes mail a bot has yet to tell, whatever becomes of its watch while the check reads and sorts.
      const untold: NonNullable<RoutineState["handed"]> = {};
      const watchedNow = (app: MailApp) => {
        const account = accountOf(app), watched = account === undefined ? null : deps.watched?.(app, account) ?? null;
        if (watched && watched.done < at) untold[app] = Math.min(untold[app] ?? at, watched.done);
        return watched;
      };
      ours = (emails) => {
        if (readGmail) watchedNow("gmail");
        if (readOutlook) watchedNow("outlook");
        return emails.filter(({ app = "gmail", id }) => accountOf(app) === undefined || !deps.takenByWatch?.(app, id));
      };
      const partOf = (app: MailApp) => {
        const watched = watchedNow(app);
        const part = mailToRead({ now: at, emailCursor: entry.mailCursor, handed: entry.handed?.[app], watchedSince: watched?.since });
        if (part || !watched) return part;
        leftToBot.add(app);
        entry.handed = { ...entry.handed, [app]: watched.done };
        return null;
      };
      const gmailPart = readable("gmail") ? partOf("gmail") : null;
      const outlookPart = readable("outlook") && typeof session.outlookEmails === "function" ? partOf("outlook") : null;
      const readGmail = gmailPart !== null, readOutlook = outlookPart !== null;
      keepBack = () => {
        if (!entry.handed && !Object.keys(untold).length) return;
        for (const app of [...(readGmail ? ["gmail" as const] : []), ...(readOutlook ? ["outlook" as const] : [])]) {
          // A later check that got further kept back what was a bot's then.
          const least = Math.min(untold[app] ?? Infinity, entry.mailCursor! > at ? entry.handed?.[app] ?? Infinity : Infinity);
          entry.handed = { ...entry.handed, [app]: least === Infinity ? undefined : least };
        }
      };
      /** Where a bot had yet to tell some, the mail since then may be more than one read takes. Below what was settled
       * before, only that is left: nothing while the bot still has it, and else all of it is read, once. */
      const readBack = async (app: MailApp, since: number, read: (until?: number) => Promise<{ emails: EmailHeader[]; more: boolean }>) => {
        let { emails, more } = await read(), until = Infinity;
        const settled = entry.handed?.[app] === undefined ? -Infinity : entry.mailCursor!;
        for (let reads = 0; more && reads < MAIL_READS_BACK && Math.min(...emails.map((email) => email.at)) <= settled; reads += 1) {
          if ((untold[app] ?? Infinity) <= since) return { emails, more: false };
          until = Math.min(until - 1_000, ...emails.map((email) => email.at));
          const older = await read(until);
          emails = [...emails, ...older.emails];
          more = older.more;
        }
        return { emails, more };
      };
      if (readGmail || readOutlook) {
        const found: EmailHeader[] = [];
        let more = false;
        let mailRead = false;
        let mailFailed = trouble.some((one) => one.app !== "googlecalendar" && !one.ended);
        if (gmailPart) {
          try {
            const gmail = await readBack("gmail", gmailPart.since, (until) => session.emails(gmailPart.since, MAIL_READ_LIMIT, until));
            clearFailures(entry, "gmail");
            used("gmail");
            found.push(...gmail.emails.filter((email) => email.at < gmailPart.until));
            more = more || gmail.more;
            mailRead = true;
          } catch (error) {
            trouble.push(failed(entry, "gmail", error));
            mailFailed = true;
          }
        }
        if (outlookPart) {
          try {
            const outlook = await readBack("outlook", outlookPart.since, (until) => session.outlookEmails!(outlookPart.since, MAIL_READ_LIMIT, until));
            clearFailures(entry, "outlook");
            used("outlook");
            found.push(...outlook.emails.filter((email) => email.at < outlookPart.until));
            more = more || outlook.more;
            mailRead = true;
          } catch (error) {
            trouble.push(failed(entry, "outlook", error));
            mailFailed = true;
          }
        }
        const skippedMail = (apps?.gmail === true && deps.mayRead(routine.botId, "gmail") && !readGmail && !leftToBot.has("gmail") && !ended("gmail"))
          || (apps?.outlook === true && deps.mayRead(routine.botId, "outlook") && typeof session.outlookEmails === "function" && !readOutlook && !leftToBot.has("outlook") && !ended("outlook"));
        if (mailRead) {
          read.push("mail");
          const judged = new Set([...(entry.judged ?? []), ...held]);
          for (const app of ["gmail", "outlook"] as const) {
            const account = accountOf(app);
            if (account !== undefined) deps.toFollower?.(app, account, found.filter((email) => (email.app ?? "gmail") === app && !judged.has(email.id)));
          }
          const emails = [...new Map(ours(found).map((email) => [email.id, email])).values()].sort((a, b) => b.at - a.at);
          const plan = planMail({ now: at, emails, judged });
          const waiting = plan.waiting.length;
          const advanced = waiting || more || mailFailed || skippedMail || heldMail ? undefined : at;
          const helpers = brief && deps.inbox?.ready() === true;
          if (helpers) report.helpersSort = true;
          const sorting = helpers && plan.batch.length ? await deps.inbox!.triage(plan.batch, deps.dismissedFrom()) : null;
          const batch = ours(plan.batch), quiet = ours(plan.quiet);
          const unsorted = sorting ? batch.filter((email) => sorting.unsorted.includes(email.id)) : batch;
          if (sorting) {
            report.picked = sorting.picks.flatMap((pick) => {
              const email = batch.find((one) => one.id === pick.id);
              return email ? [{ email, why: pick.why, ...(pick.whyText ? { whyText: pick.whyText } : {}), needsReply: pick.needsReply }] : [];
            });
            const sorted = batch.filter((email) => !unsorted.includes(email));
            entry.judged = keepNewest([...new Set([...(entry.judged ?? []), ...sorted.map((email) => email.id), ...quiet.map((email) => email.id)])], MAX_JUDGED);
            if (sorted.length) deps.sorted?.(routine.id, sorted.length);
            if (advanced !== undefined && !unsorted.length) entry.mailCursor = advanced;
          }
          if (helpers && unsorted.length && !aiAllowed) {
            if (!context.hold) unjudged = true;
          } else if (unsorted.length && aiAllowed) {
            items.mail = unsorted;
            pending.mail = [...unsorted.map((email) => email.id), ...quiet.map((email) => email.id)];
            // The only draft a fenced run may write is a Gmail one, so an Outlook email gets no reply slot.
            pending.replies = unsorted.filter((email) => email.app !== "outlook").map((email) => ({ threadId: email.threadId, to: addressOf(email.from) }));
            if (advanced !== undefined) pending.mailCursor = advanced;
          } else if (!sorting) {
            if (batch.length && !context.hold) report.unfenced = true;
            const sorted = batch.length && context.hold ? [] : [...batch, ...quiet];
            entry.judged = keepNewest([...new Set([...(entry.judged ?? []), ...sorted.map((email) => email.id)])], MAX_JUDGED);
            if (advanced !== undefined && !(batch.length && context.hold)) entry.mailCursor = advanced;
          }
          // All of it is settled up to now, but what a bot has yet to tell.
          if (advanced !== undefined && entry.mailCursor === advanced) keepBack();
          if (brief && (waiting || more)) report.waiting = more ? true : waiting;
        }
      }
    }

    if (checks.includes("runs")) {
      read.push("runs");
      const since = entry.runsCursor ?? routine.createdAt;
      const finished = deps.runs().filter((run) => run.routineId !== routine.id && run.finishedAt !== undefined && run.finishedAt > since && ["completed", "failed", "missed"].includes(run.status));
      if (brief) {
        report.runs = finished;
        entry.runsCursor = at;
      } else if (finished.length && aiAllowed) {
        items.runs = finished;
        pending.runsCursor = at;
      } else if (!finished.length) entry.runsCursor = at;
    }

    if (apps) report.gmail = { connected: apps.gmail === true, ...(checkAddress ? { address: checkAddress } : {}) };
    if (trouble.length) report.trouble = trouble;
    let run: RoutineCheckResult["run"];
    const work = brief ? items.mail.length + items.prep.length : items.mail.length + items.prep.length + items.runs.length;
    if (work > 0) {
      const key = `chk-${randomUUID()}`;
      entry.pending = { ...entry.pending, [key]: { at, ...pending, ...(Object.keys(runAccounts).length ? { accounts: runAccounts } : {}), ...(Object.keys(runAliases).length ? { aliases: runAliases } : {}), ...(checkAddress ? { address: checkAddress } : {}) } };
      handed.set(key, { mail: items.mail, prep: items.prep.map(({ key: meeting, event }) => ({ key: meeting, event })), ours, keepBack });
      run = {
        key,
        prompt: brief
          ? watchPrompt({ instructions: routine.prompt, items, timeZone: deps.timeZone(), dismissedFrom: deps.dismissedFrom(), accounts: runAccounts })
          : checkedPrompt({ instructions: routine.prompt, items, timeZone: deps.timeZone(), accounts: runAccounts }),
      };
    }
    save();
    if (brief) await deps.report(report);
    const sentence = troubleSentence(trouble);
    return { ...(run ? { run } : {}), ...(sentence ? { trouble: sentence } : {}), ...(wakeAt !== undefined ? { wakeAt } : {}), ...(read.length && !report.unfenced && !unjudged ? { read } : {}) };
  }

  function settled(run: RoutineRun): void {
    const key = run.checkKey;
    if (!key || !ownerOf(key)) return;
    if (["pending", "partial", "unknown", "needs_input"].includes(run.businessResult ?? "")) { commit(key); return; }
    if (run.status !== "completed") release(key);
    else if (run.deliver !== "brief") commit(key);
  }

  /** "connected" when a mail or calendar app it checks, that its bot may read, is connected, or pending within SIGN_IN_OPEN_MS
   * of a connection started here. Not known (no lookup yet, or a connection changed since) counts as connected, so the home
   * wakes and its next check finds out. */
  function sleepReads(routine: Routine): SleepReads {
    const apps = readableApps(routine);
    if (!apps.length) return routine.checks?.includes("runs") ? "local" : "nothing";
    if (!lookedUp || lookedUp.changes !== changes()) return "connected";
    const started = deps.connectionStartedAt?.() ?? null;
    const signingIn = started !== null && now() - started < SIGN_IN_OPEN_MS;
    return apps.some((app) => lookedUp!.apps[app] === true || (signingIn && lookedUp!.apps[app] === "pending")) ? "connected" : "unconnected";
  }

  return {
    check, release, settled, commit, sleepReads,
    mayDraft(key, threadId, to) {
      const pending = ownerOf(key)?.[1];
      const target = pending?.replies.find((reply) => reply.threadId === threadId);
      return Boolean(target && !pending!.drafted?.includes(threadId) && (to === undefined || to.trim().toLowerCase() === target.to));
    },
    drafted(key, threadId) {
      const pending = ownerOf(key)?.[1];
      if (!pending) return;
      pending.drafted = [...new Set([...(pending.drafted ?? []), threadId])];
      save();
    },
    has: (routineId, id) => {
      const entry = state.routines[routineId];
      if (entry?.judged?.includes(id)) return "settled";
      return Object.values(entry?.pending ?? {}).some((one) => one.mail.includes(id)) ? "held" : undefined;
    },
    readAs: (routineId, app) => state.routines[routineId]?.accounts?.[app],
    accountReplaced(app, from, to) {
      lookedUp = undefined;
      let changed = false;
      for (const entry of Object.values(state.routines)) {
        for (const accounts of [entry.accounts, entry.named, ...Object.values(entry.pending ?? {}).map((one) => one.accounts)]) {
          if (accounts?.[app] !== from) continue;
          accounts[app] = to;
          clearFailures(entry, app);
          changed = true;
        }
      }
      if (changed || unsaved) save();
      if (unsaved) throw new Error("the checks' new account is not saved");
    },
    items(key) {
      const given = handed.get(key);
      return given ? { mail: given.ours(given.mail), prep: given.prep } : null;
    },
    accountsOf: (key) => ownerOf(key)?.[1].accounts ?? null,
    aliasesOf: (key) => ownerOf(key)?.[1].aliases ?? null,
    inUse: (routineId) => ({ ...state.routines[routineId]?.named }),
    address: () => Object.values(state.routines).find((entry) => entry.address)?.address,
    addressOf: (key) => ownerOf(key)?.[1].address,
    pendingKeys: () => Object.values(state.routines).flatMap((entry) => Object.keys(entry.pending ?? {})),
    forget(routineId) {
      if (!state.routines[routineId]) return;
      delete state.routines[routineId];
      save();
    },
  };
}

