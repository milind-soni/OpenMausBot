import { AutomationFile, readAutomationMain, withAutomationState } from "./automation-storage.ts";
import { threadVerdict, type ThreadWaitState, type ThreadWaitTarget } from "./wait-thread.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { WAIT_HOURS, type WaitKind } from "../shared/waits.ts";
import { chatNotice } from "./chat-notices.ts";
import { DATA_DIR } from "./config.ts";
import { startDueTimer, type DueTimer } from "./due-timer.ts";
import {
  expandHome,
  fetchPageText,
  fileChanged,
  fileStamp,
  listProcesses,
  pageSays,
  processRunning,
  type FileStamp,
  type PageResult,
  type ProcessEntry,
} from "./wait-probes.ts";

export const WAIT_LIMITS = { perBot: 10, total: 50, perAssignment: 1 } as const;
export const WAIT_TICK_MS = 5_000, URL_CHECK_MS = 60_000, URL_BACKOFF_MAX_MS = 15 * 60_000;
/** A follow-up that cannot start is tried again on this cadence, this many times, and then the person is told it never
 * ran: a refused enqueue is a pause, a usage cap or a closed run, none of which asking the condition again would fix. */
export const FOLLOW_UP_RETRY_MS = 60_000, FOLLOW_UP_TRIES = 5;
/** A sleeping Cloud wakes this often while a wait is open, to check it; checks pause in between. */
export const WAIT_WAKE_MS = 30 * 60_000;
export const NO_PROCESS_LIST = "This computer can't list its programs, so a program wait can't work here. Wait for a file or a page instead.";

export type NewWaitCondition =
  | ThreadWaitTarget
  | { kind: "url_contains" | "url_missing"; url: string; text: string }
  | { kind: "file_exists" | "file_missing" | "file_changed"; path: string }
  | { kind: "process_running" | "process_gone"; process: string }
  | { kind: "bot_idle"; botId: string; botName: string }
  | { kind: "thread_idle"; threadId: string; title: string };
export type WaitCondition =
  | ThreadWaitTarget
  | { kind: "url_contains"; url: string; text: string }
  /** `sawText`: a check found the text, so its going counts (a page its scripts draw reads bare from the start). */
  | { kind: "url_missing"; url: string; text: string; sawText: boolean }
  | { kind: "file_exists" | "file_missing"; path: string }
  | { kind: "file_changed"; path: string; before: FileStamp | null }
  | { kind: "process_running" | "process_gone"; process: string }
  | { kind: "bot_idle"; botId: string; botName: string; sawBusy: boolean }
  | { kind: "thread_idle"; threadId: string; title: string };
/** Whose turn set a wait: "owner" where only the Cloud's owner had spoken, "person" any other person's own request. */
export type WaitSetBy = "owner" | "person";
export interface WaitNotice { status: "fired" | "expired" | "stopped"; text: string }
export interface WaitRecord {
  id: string; botId: string; threadId: string; label: string; condition: WaitCondition; followUp?: string; automationId?: string;
  assignmentId?: string;
  /** Security invariant: harness-set only, from the records of the turn that set it (wait-host.ts waitSetBy). Absent, on an
   * older record or a turn that proved nothing, its follow-up counts as an outside event's run. */
  setBy?: WaitSetBy;
  /** Security invariant: harness-set only. The turn that set it could use the person's lent computer on a server of
   * their own (index.ts checkBackLends), so its follow-up may too (routine-lending.ts). */
  lends?: true;
  /** Harness-set only: the SDK tenant the turn that set it worked for, which its follow-up works for too. */
  tenant?: string;
  createdAt: number; expiresAt: number; nextCheckAt: number; errors: number; cardMessageId?: string;
  /** Decided and saved first; posted once its chat is free. */
  ending?: WaitNotice;
  /** A fired wait whose follow-up could not start: when the next attempt is due, and how many have failed. Kept with the
   * decided result, so the retry never asks the condition again. */
  followUpRetryAt?: number; followUpTries?: number;
}
export interface NewWait {
  botId: string; threadId: string; label: string; condition: NewWaitCondition; followUp?: string; automationId?: string; hours?: number; assignmentId?: string;
  /** Asked again right before the wait is stored, after the checks `create` awaits; a refusal text stores nothing, so work stopped meanwhile leaves no wait behind. Never saved. */
  stillAllowed?: () => string | null;
  /** Read once, as the wait is stored, so what reached the chat during the checks `create` awaits counts. Never saved as given. */
  setBy?: () => WaitSetBy | undefined;
  /** Read once, as the wait is stored: the turn could use the person's lent computer on a server of their own. */
  lends?: () => boolean;
  /** Read once, as the wait is stored: the SDK tenant the turn works for. */
  tenant?: () => string | undefined;
}
export type CreateWaitResult =
  | { state: "created"; wait: WaitRecord; note?: string }
  | { state: "already"; text: string }
  | { state: "refused"; status: 400 | 403 | 409; error: string };
export interface WaitProbes { page(url: string): Promise<PageResult>; stamp(path: string): Promise<FileStamp | null>; processes(): Promise<ProcessEntry[]> }
export interface WaitManagerOptions {
  file?: string; now?: () => number; probes?: Partial<WaitProbes>;
  sourceAlive(botId: string, threadId: string): boolean;
  /** Undefined once that bot no longer exists. */
  botBusy(botId: string): boolean | undefined;
  threadState?(target: ThreadWaitTarget, sourceThreadId: string): ThreadWaitState;
  /** Whether a turn runs or work is queued in `threadId`, as the bot that waits from `watcher` may see it. Undefined once
   * that thread is deleted or archived, or that bot can no longer see it. */
  watchedThreadBusy(watcher: { botId: string; threadId: string }, threadId: string): boolean | undefined;
  /** False while a turn runs in the chat: try again next tick. */
  post(wait: WaitRecord, notice: WaitNotice): boolean;
  followUp(wait: WaitRecord): void;
  showCard(wait: WaitRecord): string | undefined;
  settleCard(wait: WaitRecord, how: "fired" | "expired" | "cancelled"): void;
  /** The wait left the list: it was posted, cancelled, or its bot went. Whatever it held may go on. */
  ended?(wait: WaitRecord): void;
}

const stampSchema = z.object({ size: z.number(), mtimeMs: z.number() });
const conditionSchema = z.union([
  z.object({ kind: z.literal("thread_settled"), botId: z.string(), threadId: z.string(), messageId: z.string(), outcome: z.enum(["settled", "succeeded"]), match: z.enum(["any", "all"]).optional(), others: z.array(z.object({ botId: z.string(), threadId: z.string(), messageId: z.string() })).max(9).optional() }),
  z.object({ kind: z.literal("url_contains"), url: z.string(), text: z.string() }),
  z.object({ kind: z.literal("url_missing"), url: z.string(), text: z.string(), sawText: z.boolean() }),
  z.object({ kind: z.enum(["file_exists", "file_missing"]), path: z.string() }),
  z.object({ kind: z.literal("file_changed"), path: z.string(), before: stampSchema.nullable() }),
  z.object({ kind: z.enum(["process_running", "process_gone"]), process: z.string() }),
  z.object({ kind: z.literal("bot_idle"), botId: z.string(), botName: z.string(), sawBusy: z.boolean() }),
  z.object({ kind: z.literal("thread_idle"), threadId: z.string(), title: z.string() }),
]);
const recordSchema = z.object({
  id: z.string(),
  botId: z.string(),
  threadId: z.string(),
  label: z.string(),
  condition: conditionSchema,
  followUp: z.string().optional(),
  automationId: z.string().optional(),
  assignmentId: z.string().optional(),
  setBy: z.enum(["owner", "person"]).optional().catch(undefined),
  lends: z.literal(true).optional().catch(undefined),
  tenant: z.string().optional().catch(undefined),
  createdAt: z.number(),
  expiresAt: z.number(),
  nextCheckAt: z.number(),
  errors: z.number(),
  cardMessageId: z.string().optional(),
  ending: z.object({ status: z.enum(["fired", "expired", "stopped"]), text: z.string() }).optional(),
  followUpRetryAt: z.number().optional(),
  followUpTries: z.number().optional(),
});
const fileSchema = z.object({ version: z.literal(1), waits: z.array(z.unknown()) });

export function describeCondition(condition: NewWaitCondition | WaitCondition): string {
  switch (condition.kind) {
    case "url_contains": return `${condition.url} says “${condition.text}”`;
    case "url_missing": return `${condition.url} no longer says “${condition.text}”`;
    case "file_exists": return `${condition.path} exists`;
    case "file_missing": return `${condition.path} is gone`;
    case "file_changed": return `${condition.path} changes`;
    case "process_running": return `${condition.process} is running`;
    case "process_gone": return `${condition.process} has stopped`;
    case "thread_settled": return condition.others?.length ? [condition.match ?? "all", "of", condition.others.length + 1, "requests", condition.outcome].join(" ") : `request ${condition.messageId} in thread ${condition.threadId} ${condition.outcome === "succeeded" ? "succeeds" : "settles"}`;
    case "bot_idle": return `${condition.botName} finishes its work`;
    case "thread_idle": return `#${condition.title} is idle`;
  }
}

function firedDetail(condition: WaitCondition): string {
  switch (condition.kind) {
    case "url_contains": return `${condition.url} now says “${condition.text}”.`;
    case "url_missing": return `${condition.url} no longer says “${condition.text}”.`;
    case "file_exists": return `${condition.path} is there now.`;
    case "file_missing": return `${condition.path} is gone.`;
    case "file_changed": return `${condition.path} changed.`;
    case "process_running": return `${condition.process} is running.`;
    case "process_gone": return `${condition.process} stopped.`;
    case "thread_settled": return `Request ${condition.messageId} settled.`;
    case "bot_idle": return `${condition.botName} finished.`;
    case "thread_idle": return `#${condition.title} finished.`;
  }
}

function goneDetail(condition: WaitCondition): string | undefined {
  switch (condition.kind) {
    case "bot_idle": return `${condition.botName} no longer exists.`;
    case "thread_idle": return `#${condition.title} was archived or deleted, or is out of reach.`;
    default: return undefined;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

export function waitList(waits: readonly WaitRecord[]): string {
  return waits
    .map((w) => `- ${w.id} · ${w.label} · until ${describeCondition(w.condition)} · made ${iso(w.createdAt)} · stops ${iso(w.expiresAt)}${w.followUp ? ` · follow_up: ${w.followUp}` : ""}`)
    .join("\n");
}

const isPage = (condition: NewWaitCondition | WaitCondition) => condition.kind === "url_contains" || condition.kind === "url_missing";

function interval(kind: WaitKind, errors: number): number {
  if (kind !== "url_contains" && kind !== "url_missing") return WAIT_TICK_MS;
  return Math.min(URL_CHECK_MS * 2 ** errors, URL_BACKOFF_MAX_MS);
}

function cloneWait(wait: WaitRecord): WaitRecord {
  return structuredClone(wait);
}

type Watcher = { botId: string; threadId: string };
type Verdict = { met: boolean; stopped?: string; detail?: string; gone?: boolean; unlisted?: boolean; page?: { ok: true } | { ok: false; refused: boolean; error: string } };

export class WaitManager {
  private readonly file: string;
  private readonly disk: AutomationFile;
  private unreadable = false;
  private readonly now: () => number;
  private readonly probes: WaitProbes;
  private readonly options: WaitManagerOptions;
  private waits: WaitRecord[] = [];
  private timer: DueTimer | null = null;
  private running = false;
  private stopped = false;
  private ticking = false;
  private pageTail: Promise<unknown> = Promise.resolve();
  private pagesQueued = 0;

  constructor(options: WaitManagerOptions) {
    this.options = options;
    this.file = options.file ?? join(DATA_DIR, "waits.json");
    this.disk = new AutomationFile(this.file, "waits");
    this.now = options.now ?? Date.now;
    this.probes = {
      page: (url) => fetchPageText(url),
      stamp: (path) => fileStamp(expandHome(path, homedir())),
      processes: () => listProcesses(),
      ...options.probes,
    };
    try {
      const parsed = fileSchema.safeParse(withAutomationState(this.file, JSON.parse(readAutomationMain(this.file, "waits")), ["waits"]));
      if (!parsed.success) throw new Error("Invalid saved waits");
      this.waits = parsed.success
        ? parsed.data.waits.flatMap((candidate) => {
            const record = recordSchema.safeParse(candidate);
            return record.success ? [record.data as WaitRecord] : [];
          })
        : [];
    } catch (error) {
      this.waits = []; this.unreadable = (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /**
   * Makes a wait once its first check shows the condition is not met yet. Limits are checked before
   * and after that check. The work that asked for the wait must still be authorized after the probe,
   * before returning an already-met result or persisting a wait.
   */
  async create(input: NewWait): Promise<CreateWaitResult> {
    const full = this.limitRefusal(input);
    if (full) return full;
    const condition = await this.startingCondition(input.condition);
    const verdict = condition.kind === "thread_settled" ? this.threadResult(condition, input.threadId) : await this.probe(condition, undefined, input);
    if (verdict.stopped) return { state: "refused", status: 409, error: verdict.stopped };
    if (verdict.gone) return { state: "refused", status: 400, error: `${goneDetail(condition)} ${condition.kind === "thread_idle" ? "Use a thread id from list_threads." : "Use a name or id from list_bots."}` };
    if (verdict.unlisted) return { state: "refused", status: 400, error: NO_PROCESS_LIST };
    if (verdict.page && !verdict.page.ok && verdict.page.refused) return { state: "refused", status: 400, error: verdict.page.error };
    const ended = input.stillAllowed?.();
    if (ended) return { state: "refused", status: 403, error: ended };
    if (verdict.met && !input.automationId) return { state: "already", text: `${verdict.detail ?? describeCondition(condition)} already. Nothing was set up: tell the person now.` };
    const crowded = this.limitRefusal(input);
    if (crowded) return crowded;
    const now = this.now();
    const setBy = input.setBy?.(), lends = input.lends?.() === true, tenant = input.tenant?.();
    const wait: WaitRecord = {
      id: randomUUID(),
      botId: input.botId,
      threadId: input.threadId,
      label: input.label,
      condition,
      ...(verdict.met && input.automationId ? { ending: { status: "fired" as const, text: `${input.label}: done. ${verdict.detail ?? firedDetail(condition)}` } } : {}),
      ...(input.followUp ? { followUp: input.followUp } : {}),
      ...(input.automationId ? { automationId: input.automationId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      ...(setBy ? { setBy } : {}),
      ...(lends ? { lends: true as const } : {}),
      ...(tenant ? { tenant } : {}),
      createdAt: now,
      expiresAt: now + (input.hours ?? WAIT_HOURS.default) * 3_600_000,
      nextCheckAt: condition.kind === "thread_settled" ? now + (input.hours ?? WAIT_HOURS.default) * 3_600_000 : now + interval(condition.kind, 0),
      errors: 0,
    };
    this.commit(() => this.waits.push(wait));
    if (wait.followUp || wait.automationId) {
      let cardMessageId: string | undefined;
      try {
        cardMessageId = this.options.showCard(wait as WaitRecord & { followUp: string });
      } catch (error) {
        // The card is how the person cancels this wait, so a call whose card cannot be written must leave nothing
        // behind: the tool call fails and the model asks again, instead of a wait nobody can see. When that cleanup
        // also fails, the caller still needs the reason the card could not be written.
        try {
          this.commit(() => { this.waits = this.waits.filter((w) => w !== wait); });
        } catch (cleanupError) {
          console.error(`wait ${wait.id}: could not take the wait back out`, cleanupError);
        }
        throw error;
      }
      if (cardMessageId) {
        try { this.commit(() => { wait.cardMessageId = cardMessageId; }); } catch (error) { console.error(`wait ${wait.id}: could not store the card id`, error); }
      }
    }
    const note = verdict.page && !verdict.page.ok
      ? `The page could not be read just now (${verdict.page.error}); checks go on every minute and slow down while it keeps failing.`
      : condition.kind === "url_missing" && !condition.sawText
        ? `The page does not say “${condition.text}” now, as a plain check reads it (without running its scripts), so this fires only once it says it and then stops. It may be gone already, or shown only by the page's scripts: tell the person.`
        : undefined;
    return { state: "created", wait: cloneWait(wait), ...(note ? { note } : {}) };
  }

  private limitRefusal({ botId, threadId, assignmentId }: Pick<NewWait, "botId" | "threadId" | "assignmentId">): CreateWaitResult | null {
    const handed = assignmentId ? this.waits.filter((w) => w.assignmentId === assignmentId && !w.ending) : [];
    if (handed.length >= WAIT_LIMITS.perAssignment) {
      return { state: "refused", status: 409, error: `Work handed to you keeps one wait at a time, and this work already has one:\n${waitList(handed)}\nFinish this turn; it tells you here when it happens.` };
    }
    const mine = this.waits.filter((w) => w.botId === botId && !w.ending);
    if (mine.length >= WAIT_LIMITS.perBot) {
      const here = mine.filter((w) => w.threadId === threadId), others = mine.length - here.length;
      const full = `You already keep ${WAIT_LIMITS.perBot} waits, the most one bot may`;
      const error = here.length
        ? `${full}. In this chat:\n${waitList(here)}${others ? `\n${others} more in other chats.` : ""}\nCancel one with cancel_wait first.`
        : `${full}, all in other chats. Ask the person to stop one in the chat it was made in.`;
      return { state: "refused", status: 409, error };
    }
    if (this.waits.length >= WAIT_LIMITS.total) {
      return { state: "refused", status: 409, error: `This computer already keeps ${WAIT_LIMITS.total} waits, the most it holds. Ask the person which ones to stop.` };
    }
    return null;
  }

  private async startingCondition(condition: NewWaitCondition): Promise<WaitCondition> {
    switch (condition.kind) {
      case "file_changed": return { ...condition, before: await this.probes.stamp(condition.path) };
      case "file_exists":
      case "file_missing": return { kind: condition.kind, path: condition.path };
      case "bot_idle": return { ...condition, sawBusy: false };
      case "url_contains": return { kind: "url_contains", url: condition.url, text: condition.text };
      case "url_missing": return { kind: "url_missing", url: condition.url, text: condition.text, sawText: false };
      default: return { ...condition };
    }
  }

  list(botId: string): WaitRecord[] {
    return this.waits.filter((w) => w.botId === botId && !w.ending).map(cloneWait);
  }

  /** Every wait, those ended but not yet posted too. */
  all(): WaitRecord[] {
    return this.waits.map(cloneWait);
  }

  cancel(id: string, botId: string): WaitRecord | null {
    const wait = this.waits.find((w) => w.id === id && w.botId === botId);
    if (!wait) return null;
    this.commit(() => { this.waits = this.waits.filter((w) => w !== wait); });
    if (wait.cardMessageId) this.safely(() => this.options.settleCard(wait, "cancelled"));
    this.ended(wait);
    return cloneWait(wait);
  }

  owners(): string[] {
    return [...new Set(this.waits.map((w) => w.botId))];
  }

  /** When a sleeping Cloud should wake to check: WAIT_WAKE_MS on while a wait is open, never a page's next minute (the
   * home would never sleep), null with none open. */
  nextWakeAt(): number | null {
    return this.waits.filter(w => !w.ending).reduce<number | null>((at, wait) => Math.min(at ?? Infinity, wait.condition.kind === "thread_settled" ? wait.expiresAt : this.now() + WAIT_WAKE_MS), null);
  }

  removeForBot(botId: string): number {
    const gone = this.waits.filter((w) => w.botId === botId);
    if (!gone.length) return 0;
    this.commit(() => { this.waits = this.waits.filter((w) => w.botId !== botId); });
    for (const wait of gone) this.ended(wait);
    return gone.length;
  }

  noteBotBusy(botId: string): void {
    const pending = this.waits.filter((w) => !w.ending && w.condition.kind === "bot_idle" && w.condition.botId === botId && !w.condition.sawBusy);
    if (!pending.length) return;
    this.commit(() => {
      for (const w of pending) if (w.condition.kind === "bot_idle") w.condition.sawBusy = true;
    });
  }

  noteThreadChanged(threadId: string): void {
    let changed = false;
    for (const wait of this.waits) {
      const target = wait.condition;
      if (wait.ending || target.kind !== "thread_settled") continue;
      if (target.threadId !== threadId && !target.others?.some(other => other.threadId === threadId)) continue;
      wait.nextCheckAt = this.now();
      changed = true;
    }
    if (changed) this.timer?.poke();
  }

  /** True while a tick decides and posts; its checks, a slow page among them, run before that. */
  get isTicking(): boolean { return this.ticking; }

  start(): void {
    this.stopped = false;
    for (const wait of this.waits) if (wait.condition.kind === "thread_settled" && !wait.ending) wait.nextCheckAt = this.now();
    if (this.timer) return;
    this.timer = startDueTimer({
      run: () => this.tick(),
      next: () => this.waits.reduce<number | null>((at, w) => Math.min(at ?? Infinity, w.ending ? (w.followUpRetryAt ?? this.now()) : Math.min(w.nextCheckAt, w.expiresAt)), null),
      now: this.now,
      retryMs: WAIT_TICK_MS,
      onError: (error) => console.error("wait tick failed", error),
    });
  }

  stop(): void {
    this.stopped = true;
    this.timer?.stop();
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const alive = this.waits.filter((w) => this.options.sourceAlive(w.botId, w.threadId));
      if (alive.length !== this.waits.length) {
        this.waits = alive;
        this.save();
      }
      const now = this.now();
      const due = this.waits.filter((w) => !w.ending && now >= w.nextCheckAt);
      const verdicts = new Map<WaitRecord, Verdict>();
      let processes: Promise<ProcessEntry[]> | undefined;
      const readProcesses = () => (processes ??= this.probes.processes());
      const pages = this.pagesQueued > 0 ? [] : due.filter((w) => isPage(w.condition));
      const chain = async () => {
        for (const w of pages) verdicts.set(w, await this.probe(w.condition, readProcesses, w));
      };
      await Promise.all([
        chain(),
        ...due.filter((w) => w.condition.kind !== "thread_settled" && !isPage(w.condition)).map(async (w) => { verdicts.set(w, await this.probe(w.condition, readProcesses, w)); }),
      ]);
      if (this.stopped) return;
      const at = this.now();
      for (const wait of this.waits) {
        if (!wait.ending && wait.condition.kind === "thread_settled" && wait.nextCheckAt <= at)
          verdicts.set(wait, this.threadResult(wait.condition, wait.threadId));
      }
      this.settle(at, verdicts);
    } finally {
      this.running = false;
    }
  }

  private settle(now: number, verdicts: ReadonlyMap<WaitRecord, Verdict>): void {
    this.ticking = true;
    try {
      const before = this.waits.map(cloneWait);
      let decided = false;
      for (const wait of this.waits.slice()) {
        if (wait.ending) continue;
        const verdict = verdicts.get(wait);
        const expired = now >= wait.expiresAt;
        if (!verdict) {
          if (expired && now < wait.nextCheckAt) {
            wait.ending = this.expiredNotice(wait);
            decided = true;
          }
          continue;
        }
        if (expired && wait.condition.kind === "thread_settled") wait.ending = this.expiredNotice(wait);
        else if (verdict.met) wait.ending = { status: "fired", text: `${wait.label}: done. ${verdict.detail ?? firedDetail(wait.condition)}` };
        else if (verdict.stopped) wait.ending = { status: "stopped", text: `Stopped waiting for ${wait.label}: ${verdict.stopped}` };
        else if (verdict.gone && goneDetail(wait.condition)) wait.ending = { status: "stopped", text: `Stopped waiting for ${wait.label}: ${goneDetail(wait.condition)}` };
        else if (expired) wait.ending = this.expiredNotice(wait);
        else {
          wait.errors = verdict.page && !verdict.page.ok ? wait.errors + 1 : 0;
          wait.nextCheckAt = wait.condition.kind === "thread_settled" ? wait.expiresAt : now + interval(wait.condition.kind, wait.errors);
          decided = true;
          continue;
        }
        decided = true;
      }
      if (decided) {
        try { this.save(); }
        catch (error) {
          this.waits.forEach((wait, index) => { for (const key of Object.keys(wait)) delete (wait as unknown as Record<string, unknown>)[key]; Object.assign(wait, before[index]); });
          throw error;
        }
      }

      for (const wait of this.waits.slice()) {
        if (!wait.ending) continue;
        // A fired wait whose follow-up could not start is parked until its next attempt. The result is already decided,
        // so the condition is not asked again: a file that went away in between cannot lose the work.
        if (wait.followUpRetryAt !== undefined && now < wait.followUpRetryAt) continue;
        let posted = false;
        try { posted = this.options.post(wait, wait.ending); } catch (error) { console.error(`wait ${wait.id}: could not post`, error); }
        if (!posted) continue;
        const status = wait.ending.status;
        if (status === "fired" && (wait.followUp || wait.automationId)) {
          const outcome = this.startFollowUp(wait, now);
          if (outcome === "retry") continue;
          if (outcome === "gaveup") { this.followUpLost(wait); continue; }
        }
        this.commit(() => { this.waits = this.waits.filter((w) => w !== wait); });
        if (wait.cardMessageId) this.safely(() => this.options.settleCard(wait, status === "fired" ? "fired" : "expired"));
        this.ended(wait);
      }
    } finally {
      this.ticking = false;
    }
  }

  private expiredNotice(wait: WaitRecord): WaitNotice {
    const n = Math.round((wait.expiresAt - wait.createdAt) / 3_600_000);
    return { status: "expired", text: `Stopped waiting for ${wait.label} after ${n} hour${n === 1 ? "" : "s"}.` };
  }

  private runPage(url: string): Promise<PageResult> {
    this.pagesQueued++;
    const run = this.pageTail.then(() => this.probes.page(url));
    this.pageTail = run.then(() => undefined, () => undefined).then(() => { this.pagesQueued--; });
    return run;
  }

  private threadResult(condition: ThreadWaitTarget, source: string): Verdict {
    return threadVerdict(condition, target => this.options.threadState?.(target, source) ?? "missing");
  }

  private async probe(condition: WaitCondition, processes: (() => Promise<ProcessEntry[]>) | undefined, watcher: Watcher): Promise<Verdict> {
    switch (condition.kind) {
      case "thread_settled": return this.threadResult(condition, watcher.threadId);
      case "url_contains":
      case "url_missing": {
        const page = await this.runPage(condition.url);
        if (!page.ok) return { met: false, page };
        const says = pageSays(page.text, condition.text);
        if (condition.kind === "url_contains") return { met: says, page: { ok: true } };
        if (says) condition.sawText = true;
        return { met: condition.sawText && !says, page: { ok: true } };
      }
      case "file_exists": return { met: (await this.probes.stamp(condition.path)) !== null };
      case "file_missing": return { met: (await this.probes.stamp(condition.path)) === null };
      case "file_changed": return { met: fileChanged(condition.before, await this.probes.stamp(condition.path)) };
      case "process_running":
      case "process_gone": {
        try {
          const running = processRunning(await (processes ?? (() => this.probes.processes()))(), condition.process);
          return { met: condition.kind === "process_running" ? running : !running };
        } catch {
          return { met: false, unlisted: true };
        }
      }
      case "bot_idle": {
        const busy = this.options.botBusy(condition.botId);
        if (busy === undefined) return { met: false, gone: true };
        if (busy) { condition.sawBusy = true; return { met: false }; }
        return { met: condition.sawBusy };
      }
      case "thread_idle": {
        const busy = this.options.watchedThreadBusy({ botId: watcher.botId, threadId: watcher.threadId }, condition.threadId);
        return busy === undefined ? { met: false, gone: true } : { met: !busy };
      }
    }
  }

  private safely(run: () => void): void {
    try { run(); } catch (error) { console.error("wait: callback failed", error); }
  }

  /** Starts a fired wait's follow-up. A refused enqueue is not the end of the work: the wait stays with its decided
   * result and the next attempt is scheduled, so the retry does not depend on the condition still holding. */
  private startFollowUp(wait: WaitRecord, now: number): "started" | "retry" | "gaveup" {
    try {
      this.options.followUp(wait as WaitRecord & { followUp: string });
      return "started";
    } catch (error) {
      console.error(`wait ${wait.id}: could not start the follow-up`, error);
      wait.followUpTries = (wait.followUpTries ?? 0) + 1;
      if (wait.followUpTries >= FOLLOW_UP_TRIES) return "gaveup";
      wait.followUpRetryAt = now + FOLLOW_UP_RETRY_MS;
      try { this.commit(() => {}); } catch (saveError) { console.error(`wait ${wait.id}: could not store its retry`, saveError); }
      return "retry";
    }
  }

  /** The follow-up never started: say so once, in a notice of its own, then let the wait go. The "fired" notice already
   * went out under that status, and the host posts one notice per wait id and status, so this one needs another. */
  private followUpLost(wait: WaitRecord): void {
    try {
      this.options.post(wait, { status: "stopped", text: chatNotice("chat.notice.waitFollowUpLost", { label: wait.label }) });
    } catch (error) {
      console.error(`wait ${wait.id}: could not post`, error);
    }
    this.commit(() => { this.waits = this.waits.filter((w) => w !== wait); });
    if (wait.cardMessageId) this.safely(() => this.options.settleCard(wait, "expired"));
    this.ended(wait);
  }

  private ended(wait: WaitRecord): void {
    const ended = this.options.ended;
    if (ended) this.safely(() => ended(cloneWait(wait)));
  }

  private commit(mutate: () => void): void {
    const before = this.waits.map(cloneWait);
    const identity = this.waits.slice();
    try {
      mutate();
      this.save();
      this.timer?.poke();
    } catch (error) {
      identity.forEach((w, i) => {
        for (const key of Object.keys(w)) delete (w as unknown as Record<string, unknown>)[key];
        Object.assign(w, before[i]);
      });
      this.waits = identity;
      throw error;
    }
  }

  private save(): void {
    if (this.unreadable) throw new Error("Saved waits could not be read; repair them before changing waits");
    mkdirSync(dirname(this.file), { recursive: true });
    this.disk.write({ version: 1, waits: this.waits });
  }
}
