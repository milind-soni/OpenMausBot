// App-event automations: the store (DATA_DIR/app-triggers.json), their copies on the connected-apps service kept in
// step without the person (reconciliation), and the long-poll that turns each queued event into a routine run. One
// path on desktop, headless and Cloud: Composio posts to the service, this server collects from it.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  APP_FILTER_MAX,
  GMAIL_APP,
  gmailSearchQuery,
  type AppEventAttempt,
  type AppEventOutcome,
  type AppTrigger,
  type AppTriggerFilter,
  type AppTriggerService,
  type AppTriggersSnapshot,
} from "../shared/app-triggers.ts";
import { givenLabel } from "../shared/connector-account-link.ts";
import { appLabel } from "./app-event-catalog.ts";
import { eventBlock, eventPreview, eventPrompt, matchesFilter, mergeEventBlock } from "./app-events.ts";
import { ACCOUNT_NOT_ALLOWED, accountFor, accountProblem, accountStands, switchAccount, WorkingAccounts, type ConnectedApps, type TriggerAccount } from "./app-trigger-accounts.ts";
import { BrokerError, type AppTriggerBroker, type BrokerEvent, type BrokerInventory, type BrokerTriggerType } from "./app-trigger-broker.ts";
import { countTooMany, noteDrops, renewCopy } from "./app-trigger-drops.ts";
import { AppTriggerError } from "./app-trigger-error.ts";
import { fileSchema, filterSchema, type StoredTrigger } from "./app-trigger-file.ts";
import { WatchTriggers, type AppEventWatches } from "./app-trigger-watches.ts";
import { retryDelay } from "./retry-after.ts";
import { readTriggerFile, writeTriggerFile } from "./trigger-storage.ts";
import type { EventRouter } from "./routine-events.ts";
import { instructionsUpdateRefusal } from "./automation-instructions.ts";
import { DATA_DIR } from "./config.ts";
import type { RoutineRunOn } from "./routines.ts";

export type { AppEventWatch, AppEventWatches } from "./app-trigger-watches.ts";

export const DEFAULT_MAX_PENDING_RUNS = 3;
const MAX_ATTEMPTS = 2_000;
const MAX_DELETED = 50;
const RESTORE_WINDOW_MS = 7 * 24 * 60 * 60_000;
const POLL_WAIT_S = 25;
const IDLE_CHECK_MS = 30_000;
const POISON_TRIES = 5;
/** Reconciliation also reads the service's per-trigger drop counts, so it runs more often while events can arrive. */
const RECONCILE_ACTIVE_MS = 15 * 60_000;
const RECONCILE_IDLE_MS = 60 * 60_000;
const RETRY_SOON_MS = 60_000;
const NAME_MAX = 80;
const PROMPT_MAX = 20_000;

type Frame = { kind: "app-trigger"; botId: string; trigger: AppTrigger } | { kind: "app-trigger.deleted"; triggerId: string }
  | { kind: "app-trigger.attempt"; botId: string; attempt: AppEventAttempt } | { kind: "app-trigger.service"; service: AppTriggerService };

export interface AppTriggerManagerOptions {
  router?: EventRouter;
  file?: string;
  now?: () => number;
  broker: AppTriggerBroker;
  /** Whether app events can work here at all, and why not. Checked on every loop, since access arrives late. */
  service: () => { available: true } | { available: false; reason: "self-hosted" | "unavailable" | "off" };
  /** All of the person's connected accounts; throws while they are not known. */
  connectedApps: () => Promise<ConnectedApps>;
  canChooseEventThread?: (botId: string, threadId: string) => boolean;
  botState: (botId: string) => "ready" | "busy" | "missing";
  /** The service says this account expired, and it was not seen working since. Called once for that event, after the automations on it are marked. */
  accountExpired?: (accountId: string) => void;
  /** The account ids of an app a bot may use, from its Access settings; undefined when it may use every account. */
  accountLimit?: (botId: string, app: string) => string[] | undefined;
  runs: {
    enqueue(input: { webhookId: string; webhookName: string; prompt: string; botId: string; runOn: RoutineRunOn; deliveryId: string; receivedAt: number; eventSource: "app"; sameConversation?: boolean; resultsThreadId?: string }): { id: string };
    merge(triggerId: string, eventId: string, sameConversation: boolean, merge: (prompt: string) => string | null, resultsThreadId?: string): { id: string } | null;
    receipt(triggerId: string, eventId: string): { id: string } | null;
    pending(triggerId: string): number;
    cancelQueued(triggerId: string, message: string): void;
  };
  /** The bots' own watches, whose triggers live beside the automations'. */
  watches?: AppEventWatches;
  emit?: (frame: Frame) => void;
  log?: (line: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface AppTriggerInput {
  automationId?: string;
  botId: string;
  name: string;
  prompt: string;
  app: string;
  event: string;
  account?: string;
  filter?: AppTriggerFilter;
  config?: Record<string, unknown>;
  runOn?: RoutineRunOn;
  enabled?: boolean;
  verificationPending?: boolean;
  sourceThreadId?: string;
  sameConversation?: boolean;
  /** Another server's automation, made here under its own id. */
  id?: string;
}

export interface AppTriggerPatch {
  preferredThreadId?: string | null;
  name?: string;
  prompt?: string;
  runOn?: RoutineRunOn;
  filter?: AppTriggerFilter | null;
  config?: Record<string, unknown>;
  /** Another connected account of the same app, by id or label. */
  account?: string;
  enabled?: boolean;
  sameConversation?: boolean;
  /** Undo: the config exactly as it was saved, filter already folded in. */
  restoreConfig?: Record<string, unknown>;
  /** Undo: the account it was on, working or not. */
  restoreAccount?: TriggerAccount;
}

const QUEUED_RUN_REFUSED = "Its bot may no longer use this account, so this event's run did not start";

function cleanFilter(filter: AppTriggerFilter | null | undefined): AppTriggerFilter | undefined {
  if (!filter) return undefined;
  const parsed = filterSchema.safeParse(filter);
  if (!parsed.success) throw new AppTriggerError(`The filter takes from, subject, label and text, each at most ${APP_FILTER_MAX} characters.`);
  const kept = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value)) as AppTriggerFilter;
  return Object.keys(kept).length ? kept : undefined;
}

/** The trigger config Composio gets: the fields the event type takes, with Gmail's plain filter as its search. */
function triggerConfig(type: BrokerTriggerType, config: Record<string, unknown>, filter: AppTriggerFilter | undefined): Record<string, unknown> {
  const properties = (type.config.properties ?? {}) as Record<string, { default?: unknown }>;
  const known = Object.keys(properties);
  const unknown = Object.keys(config).filter((key) => known.length > 0 && !known.includes(key));
  if (unknown.length) throw new AppTriggerError(`${type.name} has no setting ${unknown.join(", ")}. Its settings are: ${known.join(", ") || "none"}.`);
  const next: Record<string, unknown> = { ...config };
  if (type.toolkit === GMAIL_APP && filter) {
    const query = [typeof next.query === "string" ? next.query.trim() : "", gmailSearchQuery(filter)].filter(Boolean).join(" ");
    if (query) next.query = query;
  }
  const required = Array.isArray(type.config.required) ? type.config.required.filter((key): key is string => typeof key === "string") : [];
  const missing = required.filter((key) => next[key] === undefined && properties[key]?.default === undefined);
  if (missing.length) throw new AppTriggerError(`${type.name} needs ${missing.join(", ")} in its settings (event_config).`);
  return next;
}

function publicTrigger(stored: StoredTrigger): AppTrigger {
  const { drops: _drops, ...trigger } = stored;
  return structuredClone(trigger);
}

export class AppTriggerManager {
  private readonly file: string;
  private readonly now: () => number;
  private readonly options: AppTriggerManagerOptions;
  private triggers: StoredTrigger[] = [];
  private attemptLog: AppEventAttempt[] = [];
  private deleted: Array<{ at: number; trigger: StoredTrigger }> = [];
  private pollerId = randomBytes(16).toString("base64url");
  private cursor = 0;
  private unreadable = false;
  private usage: { plan: "desktop" | "cloud"; eventsPerDay: number; eventsToday: number } | null = null;
  private serial: Promise<unknown> = Promise.resolve();
  private failures = new Map<string, number>();
  /** The halves of the event at the front of the queue that are dealt with, while its other half is retried. */
  private settled = new Set<string>();
  private readonly watches: WatchTriggers | null;
  private readonly working = new WorkingAccounts();
  private stopped = true;
  private abort = new AbortController();
  private nextReconcileAt = 0;
  private loop: Promise<void> | null = null;
  private runVersion = 0;
  /** A deleted automation's service copy could not be removed yet; reconciliation removes it. */
  private releasePending = false;

  constructor(options: AppTriggerManagerOptions) {
    this.options = options;
    this.file = options.file ?? join(DATA_DIR, "app-triggers.json");
    this.now = options.now ?? Date.now;
    let watched: z.output<typeof fileSchema>["watched"];
    try {
      const parsed = fileSchema.safeParse(readTriggerFile(this.file, "triggers"));
      if (!parsed.success) throw parsed.error;
      this.pollerId = parsed.data.pollerId;
      this.cursor = parsed.data.cursor;
      this.triggers = parsed.data.triggers;
      this.attemptLog = parsed.data.attempts.slice(-MAX_ATTEMPTS);
      this.deleted = parsed.data.deleted.filter((entry) => entry.at >= this.now() - RESTORE_WINDOW_MS);
      watched = parsed.data.watched;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.unreadable = true;
        console.error(`app triggers: ignoring unreadable ${this.file}: ${error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : "unreadable"}`);
      }
    }
    this.watches = options.watches && !this.unreadable ? new WatchTriggers({
      watches: options.watches, broker: options.broker, saved: watched, now: this.now,
      mayWatch: (watch) => options.botState(watch.botId) !== "missing" && this.botMayUse(watch.botId, watch.app, watch.accountId),
      automationListens: (triggerId) => this.bound(triggerId).some((trigger) => this.listens(trigger)),
      workedAfter: (accountId, at) => this.working.workedAfter(accountId, at),
      retrySoon: () => this.retrySoon(),
      log: (line) => this.log(line),
    }) : null;
  }

  list(): AppTrigger[] {
    return this.triggers.map(publicTrigger);
  }

  get(id: string): AppTrigger | null {
    const stored = this.triggers.find((trigger) => trigger.id === id);
    return stored ? publicTrigger(stored) : null;
  }

  attempts(): AppEventAttempt[] {
    return this.attemptLog.map((attempt) => ({ ...attempt }));
  }

  service(): AppTriggerService {
    const service = this.options.service();
    if (!service.available) return { available: false, reason: service.reason };
    return { available: true, changesAccount: true, ...this.usage };
  }

  snapshot(): AppTriggersSnapshot {
    return { triggers: this.list(), attempts: this.attempts(), service: this.service() };
  }

  /** All of the person's connected accounts; refuses while they are not known. */
  async connectedApps(): Promise<ConnectedApps> {
    const readAt = this.now();
    try {
      const apps = await this.options.connectedApps();
      this.working.note(apps, readAt);
      return apps;
    } catch (error) {
      this.log(`the connected apps could not be read: ${error instanceof Error ? error.message : String(error)}`);
      throw new AppTriggerError("Connected apps could not be checked just now. Try again in a minute.", 503);
    }
  }

  /** Validated against the event type and the person's connected accounts, then saved and copied to the service. A
   *  service that cannot be reached leaves it pending; reconciliation finishes it. */
  async create(input: AppTriggerInput): Promise<AppTrigger> {
    this.assertWritable();
    this.assertAvailable();
    const name = input.name.trim().slice(0, NAME_MAX);
    const prompt = input.prompt.trim();
    if (!name) throw new AppTriggerError("An automation needs a name.");
    if (prompt.length > PROMPT_MAX) throw new AppTriggerError(`Instructions can be at most ${PROMPT_MAX} characters.`);
    if (this.options.botState(input.botId) === "missing") throw new AppTriggerError("That bot no longer exists.", 404);
    const app = input.app.trim().toLowerCase();
    const type = await this.remote(() => this.options.broker.triggerType(input.event.trim()));
    if (!type) throw new AppTriggerError(`${input.event} is not an event OpenMausBot can watch. Call trigger_info action=events to see the events this app offers.`, 404);
    if (type.toolkit !== app) throw new AppTriggerError(`${type.slug} is a ${appLabel(type.toolkit)} event, not ${appLabel(app)}.`);
    const account = await this.resolveAccount(input.botId, app, input.account);
    const filter = cleanFilter(input.filter);
    const config = triggerConfig(type, input.config ?? {}, filter);
    const now = this.now();
    if (input.automationId !== undefined) {
      if (!this.options.router || !z.string().uuid().safeParse(input.automationId).success || input.sameConversation) throw new AppTriggerError("Invalid app event code route");
      if (!input.id) this.options.router.check(input.automationId, input.botId);
    }
    const trigger: StoredTrigger = {
      ...(input.automationId ? { automationId: input.automationId } : {}),
      id: input.id ?? randomUUID(), name, prompt, botId: input.botId, runOn: input.runOn ?? "maus", enabled: input.enabled ?? true,
      ...(input.enabled === false && input.verificationPending === true ? { verificationPending: true } : {}),
      app, appName: appLabel(app), event: type.slug, eventName: type.name || type.slug, delivery: type.type === "poll" ? "poll" : "instant",
      accountId: account.id, ...(givenLabel(account.alias) ? { accountLabel: account.alias } : {}), config, ...(filter ? { filter } : {}),
      remote: { state: "pending" }, ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
      ...(input.sameConversation ? { sameConversation: true } : {}),
      received: 0, filtered: 0, createdAt: now, updatedAt: now,
    };
    await this.exclusive(async () => {
      if (this.triggers.some((candidate) => candidate.id === trigger.id)) throw new AppTriggerError("An automation with this id already exists.", 409);
      const duplicate = this.triggers.find((trigger) => trigger.enabled && trigger.botId === input.botId && trigger.event === type.slug &&
        trigger.accountId === account.id && trigger.automationId === input.automationId && trigger.prompt === prompt && JSON.stringify(trigger.config) === JSON.stringify(config));
      if (duplicate) throw new AppTriggerError(`The same automation already exists (${duplicate.id}). Use trigger_info to review it, then change that one instead.`, 409);
      try {
        await this.bind(trigger);
        await this.applyEnabled(trigger.remote.triggerId, trigger.enabled);
      } catch (error) {
        // Composio refused this config: nothing to save. Anything else is retried by reconciliation.
        if (error instanceof BrokerError && !error.transient && error.status !== 403) throw new AppTriggerError(error.message, 400);
        this.markRemoteFailure(trigger, error);
      }
      this.triggers.unshift(trigger);
      this.save();
    });
    this.emitTrigger(trigger);
    this.wake();
    return publicTrigger(trigger);
  }

  /** Another server's automation under its own id, against the same connected account: a new one starts switched off;
   * one already here keeps its switch and takes the rest. */
  async adopt(record: AppTrigger): Promise<AppTrigger> {
    const config = Object.fromEntries(Object.entries(record.config).filter(([key, value]) => value !== undefined && !(record.app === GMAIL_APP && key === "query")));
    if (this.triggers.some((candidate) => candidate.id === record.id)) {
      return (await this.update(record.id, { name: record.name, prompt: record.prompt, runOn: record.runOn, filter: record.filter ?? null, config,
        sameConversation: record.sameConversation === true }))!;
    }
    try {
      return await this.create({ id: record.id, automationId: record.automationId, botId: record.botId, name: record.name, prompt: record.prompt, app: record.app, event: record.event, account: record.accountId,
        ...(record.filter ? { filter: record.filter } : {}), config, runOn: record.runOn, enabled: false, ...(record.sourceThreadId ? { sourceThreadId: record.sourceThreadId } : {}),
        ...(record.sameConversation ? { sameConversation: true } : {}) });
    } catch (error) {
      // Another copy of the same move may have completed while this one validated its account and event.
      if (error instanceof AppTriggerError && error.status === 409 && this.triggers.some((candidate) => candidate.id === record.id)) {
        return (await this.update(record.id, { name: record.name, prompt: record.prompt, runOn: record.runOn, filter: record.filter ?? null, config,
          sameConversation: record.sameConversation === true }))!;
      }
      throw error;
    }
  }

  async update(id: string, patch: AppTriggerPatch, options: { protectInstructions?: boolean } = {}): Promise<AppTrigger | null> {
    this.assertWritable();
    const trigger = this.triggers.find((candidate) => candidate.id === id);
    if (!trigger) return null;
    const newName = patch.name?.trim().slice(0, NAME_MAX);
    if (newName === "") throw new AppTriggerError("An automation needs a name.");
    if (patch.prompt !== undefined && patch.prompt.trim().length > PROMPT_MAX) throw new AppTriggerError(`Instructions can be at most ${PROMPT_MAX} characters.`);
    const newFilter = cleanFilter(patch.filter);
    const reconfigure = patch.filter !== undefined || patch.config !== undefined || patch.restoreConfig !== undefined;
    let type: BrokerTriggerType | null = null;
    if (reconfigure && !patch.restoreConfig) {
      this.assertAvailable();
      type = await this.remote(() => this.options.broker.triggerType(trigger.event));
      if (!type) throw new AppTriggerError(`${trigger.eventName} can no longer be watched; delete this automation.`, 410);
    }
    const wanted = patch.account?.trim();
    const account = patch.restoreAccount ?? (wanted && wanted !== trigger.accountId ? await this.resolveAccount(trigger.botId, trigger.app, wanted) : undefined);
    const found = await this.exclusive(async () => {
      // What the patch leaves as it is, is read only here: while the service was asked, another edit can have been saved,
      // or the automation deleted.
      if (!this.triggers.includes(trigger)) return false;
      const filter = patch.filter === undefined ? trigger.filter : newFilter;
      let config = patch.restoreConfig ?? trigger.config;
      if (type) {
        const base = patch.config ?? (trigger.app === GMAIL_APP ? { ...trigger.config, query: undefined } : trigger.config);
        config = triggerConfig(type, Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined)), filter);
      }
      if (trigger.verificationPending && patch.enabled === true) {
        throw new AppTriggerError("Run Test in Automations and wait for the test event before turning this automation on.", 409);
      }
      if (options.protectInstructions) {
        const refusal = instructionsUpdateRefusal(trigger.prompt, patch.prompt);
        if (refusal) throw new AppTriggerError(refusal, 409);
      }
      if (patch.preferredThreadId && !this.options.canChooseEventThread?.(trigger.botId, patch.preferredThreadId)) throw new AppTriggerError("Choose an available conversation belonging to this bot");
      if (patch.preferredThreadId) trigger.preferredThreadId = patch.preferredThreadId;
      else if (patch.preferredThreadId === null) delete trigger.preferredThreadId;
      const previous = trigger.remote.triggerId;
      const source = () => JSON.stringify([trigger.accountId, trigger.config]);
      const previousSource = source();
      if (account && account.id !== trigger.accountId) switchAccount(trigger, account);
      Object.assign(trigger, {
        name: newName ?? trigger.name,
        prompt: patch.prompt === undefined ? trigger.prompt : patch.prompt.trim(),
        runOn: patch.runOn ?? trigger.runOn,
        enabled: patch.enabled ?? trigger.enabled,
        config,
        updatedAt: this.now(),
      });
      if (filter) trigger.filter = filter;
      else delete trigger.filter;
      if (patch.sameConversation === true) trigger.sameConversation = true;
      else if (patch.sameConversation === false) delete trigger.sameConversation;
      if (patch.enabled === false) this.options.runs.cancelQueued(trigger.id, "The automation was paused before this event's run started");
      try {
        if ((reconfigure && !previous) || source() !== previousSource) {
          renewCopy(trigger);
          await this.bind(trigger);
          await this.release(previous);
        }
        if (Object.keys(patch).some((key) => key !== "preferredThreadId")) await this.applyEnabled(trigger.remote.triggerId);
      } catch (error) {
        this.markRemoteFailure(trigger, error);
      }
      this.save();
      return true;
    });
    if (!found) return null;
    this.emitTrigger(trigger);
    this.wake();
    return publicTrigger(trigger);
  }

  /** The person signed `from` in again, which made another connected account, `to`. Every automation on `from` whose bot
   *  may use `to` goes on with it, and so does a deleted one that can still be brought back. Answers the ids it moved,
   *  without the deleted ones. Reconciliation removes the copies on `from`, and finishes what the service could not be
   *  reached for. Throws when it was not saved: then nothing is moved, and it is to be tried again. */
  accountReplaced(app: string, from: string, to: TriggerAccount): Promise<string[]> {
    return this.exclusive(async () => {
      this.assertWritable();
      const goesOn = (trigger: StoredTrigger) => trigger.app === app && trigger.accountId === from && this.botMayUse(trigger.botId, app, to.id);
      const moved = this.triggers.filter(goesOn), deleted = this.deleted.map((entry) => entry.trigger).filter(goesOn);
      if (from === to.id || moved.length + deleted.length === 0) return [];
      const before = [...moved, ...deleted].map((trigger) => ({ trigger, was: { ...trigger } }));
      for (const { trigger } of before) switchAccount(trigger, to);
      try { this.save(); }
      catch (error) {
        for (const { trigger, was } of before) { delete trigger.accountLabel; Object.assign(trigger, was); }
        throw error;
      }
      for (const trigger of moved) this.emitTrigger(trigger);
      for (const trigger of moved) {
        try { await this.bind(trigger); await this.applyEnabled(trigger.remote.triggerId); }
        catch (error) {
          this.markRemoteFailure(trigger, error);
          if (trigger.remote.state === "pending") break;
        }
      }
      this.save();
      for (const trigger of moved) this.emitTrigger(trigger);
      this.reconcileNext();
      return moved.map((trigger) => trigger.id);
    });
  }

  private resultsThreadId(trigger: AppTrigger): string | undefined {
    const id = trigger.preferredThreadId ?? trigger.lastReportedThreadId;
    return id && this.options.canChooseEventThread?.(trigger.botId, id) ? id : undefined;
  }

  rememberReport(id: string, botId: string, threadId: string): void {
    const trigger = this.triggers.find((item) => item.id === id && item.botId === botId);
    if (!trigger || trigger.lastReportedThreadId === threadId) return;
    trigger.lastReportedThreadId = threadId;
    this.save();
    this.emitTrigger(trigger);
  }

  async remove(id: string): Promise<boolean> {
    this.assertWritable();
    const trigger = this.triggers.find((candidate) => candidate.id === id);
    if (!trigger) return false;
    await this.exclusive(async () => {
      this.triggers = this.triggers.filter((candidate) => candidate !== trigger);
      this.deleted = [...this.deleted.filter((entry) => entry.at >= this.now() - RESTORE_WINDOW_MS && entry.trigger.id !== id),
        { at: this.now(), trigger: structuredClone(trigger) }].slice(-MAX_DELETED);
      this.options.runs.cancelQueued(id, "The automation was deleted before this event's run started");
      this.save();
      try {
        await this.release(trigger.remote.triggerId);
      } catch (error) {
        this.log(`could not remove ${trigger.remote.triggerId ?? id} from the connected-apps service yet: ${String(error)}`);
        this.releasePending = true;
        this.nextReconcileAt = this.now();
      }
    });
    this.options.emit?.({ kind: "app-trigger.deleted", triggerId: id });
    return true;
  }

  /** Brings back one deleted in the last week, with its settings; the service copy is made again. */
  async restore(id: string): Promise<AppTrigger | null> {
    this.assertWritable();
    return this.exclusive(async () => {
      const entry = this.deleted.find((candidate) => candidate.trigger.id === id && candidate.at >= this.now() - RESTORE_WINDOW_MS);
      if (!entry || this.triggers.some((trigger) => trigger.id === id)) return null;
      if (this.options.botState(entry.trigger.botId) === "missing") throw new AppTriggerError("The assigned bot no longer exists.", 410);
      if (!this.botMayUse(entry.trigger.botId, entry.trigger.app, entry.trigger.accountId)) throw new AppTriggerError(ACCOUNT_NOT_ALLOWED, 403);
      const trigger: StoredTrigger = { ...structuredClone(entry.trigger), remote: { state: "pending" }, updatedAt: this.now() };
      try { await this.bind(trigger); await this.applyEnabled(trigger.remote.triggerId, trigger.enabled); }
      catch (error) { this.markRemoteFailure(trigger, error); }
      this.deleted = this.deleted.filter((candidate) => candidate !== entry);
      this.triggers.unshift(trigger);
      this.save();
      this.emitTrigger(trigger);
      this.wake();
      return publicTrigger(trigger);
    });
  }

  /** Why a queued run of this automation may not start now, checked as it starts: its bot lost the account since the event came in. */
  runRefusal(id: string): string | null {
    const trigger = this.triggers.find((candidate) => candidate.id === id);
    return trigger && !this.botMayUse(trigger.botId, trigger.app, trigger.accountId) ? QUEUED_RUN_REFUSED : null;
  }

  /** A test event marked as one, sent through the service's real queue when the automation has its copy there. */
  async runNow(id: string): Promise<{ via: "service" | "here"; runId?: string } | null> {
    const trigger = this.triggers.find((candidate) => candidate.id === id);
    if (!trigger) return null;
    if (!this.botMayUse(trigger.botId, trigger.app, trigger.accountId)) throw new AppTriggerError(ACCOUNT_NOT_ALLOWED, 403);
    const data = { omb_test: true, note: "A test run started from OpenMausBot." };
    if (trigger.remote.triggerId && trigger.remote.state === "active" && this.options.service().available) {
      try {
        await this.options.broker.testEvent(trigger.remote.triggerId, data);
        this.wake();
        return { via: "service" };
      } catch (error) {
        if (!(error instanceof BrokerError) || !error.transient) throw new AppTriggerError(error instanceof Error ? error.message : String(error), 502);
      }
    }
    const eventId = `test_${randomUUID()}`;
    const run = trigger.automationId ? this.route(trigger, eventId, data, true) : this.options.runs.enqueue({
      webhookId: trigger.id, webhookName: trigger.name, botId: trigger.botId, runOn: trigger.runOn, deliveryId: eventId, receivedAt: this.now(),
      eventSource: "app", resultsThreadId: this.resultsThreadId(trigger), sameConversation: trigger.sameConversation, prompt: eventPrompt(trigger.prompt, eventBlock(trigger, { id: eventId, receivedAt: this.now(), test: true, data })),
    });
    // A test that only ran here says nothing about the service's delivery, so the flag stays until `handle` sees the
    // service's own test event.
    return { via: "here", runId: run.id };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.abort = new AbortController();
    this.nextReconcileAt = 0;
    this.loop = this.run(++this.runVersion).catch((error) => this.log(`app events stopped: ${error instanceof Error ? error.message : String(error)}`));
  }

  async stop(): Promise<void> {
    const loop = this.loop;
    this.stopped = true;
    this.runVersion += 1;
    this.abort.abort();
    await loop;
    if (this.loop === loop) this.loop = null;
  }

  /** Cuts the current wait short: a trigger changed, or access to the service arrived. */
  wake(): void {
    const previous = this.abort;
    this.abort = new AbortController();
    previous.abort();
  }

  /** The bots' watches changed: their triggers are matched now. */
  watchesChanged(): void {
    this.watches?.retryRefused();
    this.reconcileNext();
  }

  private reconcileNext(): void {
    this.nextReconcileAt = this.now();
    this.wake();
  }

  /** Compares every automation with the service's copy and fixes what differs: a missing copy is made, one nobody
   *  wants is deleted, and on/off is matched. Idempotent; the person is never asked to set anything up again. */
  reconcile(): Promise<void> {
    return this.exclusive(() => this.reconcileNow());
  }

  /** Handles one batch in order. The cursor (the service's ack) moves only after the runs and this file are saved:
   *  a crash before that brings the same events back, and each event's run receipt stops a second run. */
  receive(events: BrokerEvent[], cursor: number): void {
    let next = this.cursor;
    try {
      for (const event of events) {
        const failures = [
          ...this.settle("automations", event, () => this.handle(event), (reason) => {
            for (const trigger of this.bound(event.triggerId)) this.record(trigger, event, "rejected", { reason });
          }),
          ...this.settle("watches", event, () => this.watches?.receive(event), (reason) => this.log(`a watch missed ${event.id}: ${reason}`)),
        ];
        if (failures.length) throw failures[0];
        this.settled.clear();
        next = event.seq;
      }
      next = Math.max(next, cursor);
    } finally {
      this.save({ cursor: next });
      this.cursor = next;
    }
  }

  /** One half of an event, tried apart from the other so neither loses it or repeats it for the other's failure.
   *  Answers what it threw, or nothing once it is dealt with. */
  private settle(half: "automations" | "watches", event: BrokerEvent, work: () => void, giveUp: (reason: string) => void): unknown[] {
    const key = `${half} ${event.id}`;
    if (this.settled.has(key)) return [];
    try {
      work();
    } catch (error) {
      const tries = (this.failures.get(key) ?? 0) + 1;
      this.failures.set(key, tries);
      if (tries < POISON_TRIES) return [error];
      giveUp(`Could not be handled: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
    }
    this.failures.delete(key);
    this.settled.add(key);
    return [];
  }

  private route(trigger: StoredTrigger, deliveryId: string, payload: unknown, test: boolean) {
    if (!trigger.automationId || !this.options.router) throw new AppTriggerError("Code routing unavailable", 503);
    return this.options.router.deliver(trigger.automationId, { source: "app", triggerId: trigger.id, botId: trigger.botId, deliveryId },
      { triggerId: trigger.id, deliveryId, app: trigger.app, name: trigger.event, payload, test });
  }

  private handle(event: BrokerEvent): void {
    if (event.kind === "account_expired") {
      const accountId = event.event.data?.connected_account_id;
      if (typeof accountId !== "string" || this.working.workedAfter(accountId, event.receivedAt)) return;
      for (const trigger of this.triggers) if (trigger.accountId === accountId) this.needsReconnect(trigger);
      this.tellExpired(accountId);
      return;
    }
    if (event.kind === "trigger_disabled") {
      for (const trigger of this.bound(event.triggerId)) if (!this.working.workedAfter(trigger.accountId, event.receivedAt)) this.needsReconnect(trigger);
      return;
    }
    const data = event.event.data ?? {};
    const onlyForWatches = event.kind === "message" && this.onlyForWatches(event.triggerId);
    for (const trigger of this.bound(event.triggerId)) {
      if (!trigger.enabled && event.kind !== "test") {
        if (!onlyForWatches) this.record(trigger, event, "skipped", { reason: "paused" });
        continue;
      }
      if (this.options.botState(trigger.botId) === "missing") {
        this.record(trigger, event, "rejected", { reason: "its bot was deleted" });
        continue;
      }
      if (!this.botMayUse(trigger.botId, trigger.app, trigger.accountId)) {
        if (!onlyForWatches) this.record(trigger, event, "rejected", { reason: "its bot may no longer use this account" });
        continue;
      }
      if (!matchesFilter(trigger.app, trigger.filter, data)) {
        trigger.filtered += 1;
        this.record(trigger, event, "filtered", { reason: "did not match the filter" });
        continue;
      }
      const seen = this.options.runs.receipt(trigger.id, event.id);
      if (seen) {
        this.record(trigger, event, "duplicate", { runId: seen.id });
        continue;
      }
      const block = trigger.automationId ? "" : eventBlock(trigger, { id: event.id, receivedAt: event.receivedAt, test: event.kind === "test", data });
      const resultsThreadId = this.resultsThreadId(trigger);
      const joined = trigger.automationId ? null : this.options.runs.merge(trigger.id, event.id, trigger.sameConversation === true, (prompt) => mergeEventBlock(prompt, block), resultsThreadId);
      let runId = joined?.id;
      if (!runId) {
        if (this.options.runs.pending(trigger.id) >= DEFAULT_MAX_PENDING_RUNS) {
          countTooMany(trigger, this.now());
          this.record(trigger, event, "skipped", { reason: `it already had ${DEFAULT_MAX_PENDING_RUNS} runs waiting` });
          continue;
        }
        if (trigger.automationId) {
          try { runId = this.route(trigger, event.id, data, event.kind === "test").id; }
          catch (error) {
            const status = (error as {status?: number}).status;
            if (status === 429 || !status || status >= 500) throw error;
            this.record(trigger, event, "rejected", { reason: "Event or code automation unavailable" });
            continue;
          }
        } else runId = this.options.runs.enqueue({
          webhookId: trigger.id, webhookName: trigger.name, prompt: eventPrompt(trigger.prompt, block), botId: trigger.botId,
          runOn: trigger.runOn, deliveryId: event.id, receivedAt: event.receivedAt, eventSource: "app",
          resultsThreadId, sameConversation: trigger.sameConversation,
        }).id;
      }
      trigger.received += 1;
      trigger.lastEventAt = event.receivedAt;
      trigger.lastRunId = runId;
      if (event.kind === "test" && trigger.verificationPending) {
        delete trigger.verificationPending;
        trigger.updatedAt = this.now();
      }
      if (trigger.problem?.kind === "reconnect" && event.kind === "message") delete trigger.problem;
      this.record(trigger, event, joined ? "joined" : "started", { runId });
    }
  }

  private async run(version: number): Promise<void> {
    let failures = 0, droppedSince: number | null = null;
    while (!this.stopped && version === this.runVersion) {
      const signal = this.abort.signal;
      try {
        if (this.options.service().available && this.now() >= this.nextReconcileAt && (this.triggers.length > 0 || this.releasePending || this.watches?.pending())) {
          this.nextReconcileAt = this.now() + (this.pollable() || this.watches?.pending() ? RECONCILE_ACTIVE_MS : RECONCILE_IDLE_MS);
          await this.reconcile().catch((error) => {
            this.nextReconcileAt = this.now() + Math.min(RECONCILE_ACTIVE_MS, 30_000 * 2 ** Math.min(failures, 5));
            this.log(`reconciliation failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        if (this.stopped || version !== this.runVersion) break;
        if (!this.pollable()) {
          await this.sleep(IDLE_CHECK_MS, signal);
          continue;
        }
        await this.pollOnce(signal);
        failures = 0;
        droppedSince = null;
      } catch (error) {
        if (this.stopped || version !== this.runVersion) break;
        if (signal.aborted) continue;
        droppedSince = error instanceof BrokerError && error.linkFailed ? droppedSince ?? this.now() : null;
        failures += 1;
        const retry = error instanceof BrokerError && (error.status === 409 || error.transient) && error.retryAfterS ? error.retryAfterS * 1000 : 0;
        await this.sleep(retry || retryDelay(failures, droppedSince === null ? null : this.now() - droppedSince), this.abort.signal);
      }
    }
  }

  /** One long-poll: acks everything handled so far (the cursor) and handles what comes back. */
  async pollOnce(signal?: AbortSignal, waitS = POLL_WAIT_S): Promise<number> {
    const { events, cursor } = await this.options.broker.poll({ after: this.cursor, waitS, poller: this.pollerId, signal });
    if (signal?.aborted) return 0;
    if (events.length || cursor > this.cursor) this.receive(events, cursor);
    return events.length;
  }

  private pollable(): boolean {
    return this.options.service().available
      && (this.triggers.some((trigger) => trigger.remote.triggerId && (trigger.enabled || trigger.verificationPending)) || Boolean(this.watches?.triggerIds().size));
  }

  private async reconcileNow(): Promise<void> {
    if (!this.options.service().available) return;
    const inventory = await this.options.broker.inventory();
    this.usage = { plan: inventory.limits.plan, eventsPerDay: inventory.limits.eventsPerDay, eventsToday: inventory.usage.eventsToday };
    const accounts = await this.connectedApps().catch(() => null);
    const bindings = new Map(inventory.triggers.map((binding) => [binding.triggerId, binding]));
    this.watches?.forgetMissing(bindings);
    const changed = new Set<StoredTrigger>();
    for (const trigger of this.triggers) {
      const before = JSON.stringify(trigger);
      try {
        await this.reconcileOne(trigger, bindings, accounts);
      } catch (error) {
        this.markRemoteFailure(trigger, error);
      }
      noteDrops(trigger, trigger.remote.triggerId ? bindings.get(trigger.remote.triggerId)?.dropped : undefined, this.now());
      if (JSON.stringify(trigger) !== before) changed.add(trigger);
    }
    await this.watches?.reconcile(bindings, (app, accountId) => {
      const stands = accounts && accountStands(accounts, app, accountId);
      return stands === "works" ? true : stands === "signed-out" ? false : null;
    });
    const wanted = new Set(this.triggers.map((trigger) => trigger.remote.triggerId).filter((id): id is string => Boolean(id)));
    for (const triggerId of this.watches?.triggerIds() ?? []) wanted.add(triggerId);
    const off = new Set<string>();
    for (const triggerId of wanted) {
      const binding = bindings.get(triggerId);
      const desired = this.wantsEnabled(triggerId);
      if (binding && (binding.enabled !== desired || (desired && binding.remote?.state === "disabled"))) {
        await this.options.broker.setEnabled(triggerId, desired).catch((error) => {
          off.add(triggerId);
          this.log(`could not switch ${triggerId}: ${String(error)}`);
        });
      }
    }
    this.watches?.tellListening(off);
    const orphans = [...inventory.triggers.map((binding) => binding.triggerId), ...(inventory.unbound ?? []).map((instance) => instance.triggerId)]
      .filter((triggerId) => !wanted.has(triggerId));
    const removed = new Set(orphans);
    let allRemoved = true;
    for (const triggerId of new Set(orphans)) {
      await this.options.broker.remove(triggerId).catch((error) => {
        allRemoved = false;
        removed.delete(triggerId);
        this.log(`could not remove ${triggerId}: ${String(error)}`);
      });
    }
    if (allRemoved && inventory.unbound !== null) this.releasePending = false;
    this.watches?.forgetReleased(removed, new Set([...wanted, ...orphans]));
    this.save();
    for (const trigger of changed) this.emitTrigger(trigger);
    this.options.emit?.({ kind: "app-trigger.service", service: this.service() });
  }

  private async reconcileOne(trigger: StoredTrigger, bindings: Map<string, BrokerInventory["triggers"][number]>, accounts: ConnectedApps | null): Promise<void> {
    // Its bot is gone: paused here, so Composio stops sending what no one would run.
    if (trigger.enabled && this.options.botState(trigger.botId) === "missing") trigger.enabled = false;
    const allowed = this.botMayUse(trigger.botId, trigger.app, trigger.accountId);
    if (!allowed) this.options.runs.cancelQueued(trigger.id, QUEUED_RUN_REFUSED);
    const stands = accounts && accountStands(accounts, trigger.app, trigger.accountId);
    if (accounts && (stands === "gone" || stands === "signed-out")) {
      trigger.problem = accountProblem(accounts, trigger, (accountId) => this.botMayUse(trigger.botId, trigger.app, accountId), this.now());
      return;
    }
    if (stands === "works" && trigger.problem?.kind === "reconnect") delete trigger.problem;
    const binding = trigger.remote.triggerId ? bindings.get(trigger.remote.triggerId) : undefined;
    if (!binding || binding.remote?.state === "missing") {
      trigger.remote = { state: "pending" };
      await this.bind(trigger);
      if (!trigger.enabled && trigger.remote.triggerId) await this.options.broker.setEnabled(trigger.remote.triggerId, this.wantsEnabled(trigger.remote.triggerId));
      return;
    }
    if (this.listens(trigger)) await this.watches?.widen(binding.triggerId, trigger);
    trigger.remote = { triggerId: binding.triggerId, state: "active", syncedAt: this.now() };
    // Kept, not re-stamped, while the account stays off the bot's list, so each pass does not announce it again.
    if (trigger.problem?.kind === "error" && (allowed || trigger.problem.text !== ACCOUNT_NOT_ALLOWED)) delete trigger.problem;
    if (!allowed && !trigger.problem) trigger.problem = { kind: "error", text: ACCOUNT_NOT_ALLOWED, at: this.now() };
  }

  private botMayUse(botId: string, app: string, accountId: string): boolean {
    return this.options.accountLimit?.(botId, app)?.includes(accountId) ?? true;
  }

  private async resolveAccount(botId: string, app: string, wanted: string | undefined): Promise<TriggerAccount> {
    this.assertAvailable();
    return accountFor(await this.connectedApps(), app, wanted, (accountId) => this.botMayUse(botId, app, accountId));
  }

  private async bind(trigger: StoredTrigger): Promise<void> {
    if (this.serviceOutOfReach()) return;
    const { triggerId } = await this.options.broker.create({ slug: trigger.event, connectedAccountId: trigger.accountId, config: trigger.config }).catch((error: unknown) => {
      this.watches?.createFailed(error);
      throw error;
    });
    this.watches?.opened(triggerId);
    trigger.remote = { triggerId, state: "active", syncedAt: this.now() };
    if (trigger.problem?.kind === "error") delete trigger.problem;
  }

  /** Several automations with the same settings share one service copy; it goes only when the last one does. */
  private async release(triggerId: string | undefined): Promise<void> {
    if (!triggerId) return;
    if (this.bound(triggerId).length || this.watches?.triggerIds().has(triggerId)) {
      await this.applyEnabled(triggerId);
      return;
    }
    if (this.serviceOutOfReach()) {
      this.releasePending = true;
      return;
    }
    await this.options.broker.remove(triggerId);
  }

  /** A new or restored automation is not in this.triggers yet when its binding is configured. */
  private async applyEnabled(triggerId: string | undefined, alsoEnabled = false): Promise<void> {
    if (!triggerId || this.serviceOutOfReach()) return;
    const listening = this.bound(triggerId).find((trigger) => this.listens(trigger));
    if (listening) await this.watches?.widen(triggerId, listening);
    else if (this.watches?.triggerIds().has(triggerId)) this.reconcileNext();
    await this.options.broker.setEnabled(triggerId, alsoEnabled || this.wantsEnabled(triggerId));
  }

  /** The owner's own key, or the service switched off. A service merely not reached yet still gets its calls and retries. */
  private serviceOutOfReach(): boolean {
    const service = this.options.service();
    return !service.available && service.reason !== "unavailable";
  }

  private wantsEnabled(triggerId: string): boolean {
    return this.bound(triggerId).some((trigger) => this.listens(trigger)) || Boolean(this.watches?.triggerIds().has(triggerId));
  }

  private onlyForWatches(triggerId: string | null): boolean {
    return triggerId !== null && Boolean(this.watches?.triggerIds().has(triggerId)) && !this.bound(triggerId).some((trigger) => this.listens(trigger));
  }

  private listens(trigger: StoredTrigger): boolean {
    return trigger.enabled && this.botMayUse(trigger.botId, trigger.app, trigger.accountId);
  }

  private retrySoon(): void {
    this.nextReconcileAt = Math.min(this.nextReconcileAt || Infinity, this.now() + RETRY_SOON_MS);
  }

  private markRemoteFailure(trigger: StoredTrigger, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof BrokerError && error.status === 403) {
      if (trigger.problem?.kind !== "reconnect") trigger.problem = { kind: "reconnect", at: this.now() };
      trigger.remote = { ...trigger.remote, state: "error", error: message };
    } else if (error instanceof BrokerError && !error.transient) {
      trigger.problem = { kind: "error", text: message.slice(0, 300), at: this.now() };
      trigger.remote = { ...trigger.remote, state: "error", error: message };
    } else {
      trigger.remote = { ...trigger.remote, state: "pending", error: message };
      this.retrySoon();
    }
  }

  private needsReconnect(trigger: StoredTrigger): void {
    if (trigger.problem?.kind === "reconnect") return;
    trigger.problem = { kind: "reconnect", at: this.now() };
    this.emitTrigger(trigger);
  }

  /** A listener's own error must not bring the event back. */
  private tellExpired(accountId: string): void {
    try {
      this.options.accountExpired?.(accountId);
    } catch (error) {
      this.log(`could not tell that ${accountId} expired: ${String(error)}`);
    }
  }

  private bound(triggerId: string | null): StoredTrigger[] {
    return triggerId ? this.triggers.filter((trigger) => trigger.remote.triggerId === triggerId) : [];
  }

  private record(trigger: StoredTrigger, event: BrokerEvent, outcome: AppEventOutcome, details: { reason?: string; runId?: string } = {}): void {
    const preview = eventPreview(event.event.data ?? {});
    const attempt: AppEventAttempt = {
      id: randomUUID(), triggerId: trigger.id, eventId: event.id.slice(0, 200), at: event.receivedAt, outcome,
      ...(details.reason ? { reason: details.reason } : {}), ...(details.runId ? { runId: details.runId } : {}), ...(preview ? { preview } : {}),
    };
    this.attemptLog.push(attempt);
    if (this.attemptLog.length > MAX_ATTEMPTS) this.attemptLog.splice(0, this.attemptLog.length - MAX_ATTEMPTS);
    this.options.emit?.({ kind: "app-trigger.attempt", botId: trigger.botId, attempt: { ...attempt } });
    this.emitTrigger(trigger);
  }

  private async remote<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BrokerError) throw new AppTriggerError(error.transient ? `The connected-apps service could not be reached (${error.message}). Try again in a minute.` : error.message, error.transient ? 503 : 400);
      throw error;
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.serial.then(work, work);
    this.serial = next.catch(() => undefined);
    return next;
  }

  private assertAvailable(): void {
    const service = this.options.service();
    if (service.available) return;
    throw new AppTriggerError(service.reason === "self-hosted"
      ? "App events need OpenMausBot's connected apps. This server uses its own Composio key, so it cannot watch apps yet: use a schedule that checks the app, or a webhook."
      : "Connected apps are not set up here, so app events are unavailable.", 409);
  }

  private assertWritable(): void {
    if (this.unreadable) throw new AppTriggerError("Saved app automations could not be read. Repair app-triggers.json before changing them.", 503);
  }

  private emitTrigger(trigger: StoredTrigger): void {
    this.options.emit?.({ kind: "app-trigger", botId: trigger.botId, trigger: publicTrigger(trigger) });
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (this.options.sleep) return this.options.sleep(ms, signal);
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  private log(line: string): void {
    (this.options.log ?? ((text) => console.warn(`app events: ${text}`)))(line);
  }

  private save(overrides: { cursor?: number } = {}): void {
    if (this.unreadable) return;
    mkdirSync(dirname(this.file), { recursive: true });
    writeTriggerFile(this.file, "triggers", {
      version: 1, pollerId: this.pollerId, cursor: overrides.cursor ?? this.cursor, triggers: this.triggers, attempts: this.attemptLog, deleted: this.deleted,
      ...(this.watches ? { watched: this.watches.saved() } : {}),
    } satisfies z.input<typeof fileSchema>);
  }
}

