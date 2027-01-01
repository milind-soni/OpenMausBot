// The app-event triggers bots' own watches need, beside the automations': made, filtered and let go with them, since
// Composio gives both the same trigger for the same event, account and settings.
import { BrokerError, type AppTriggerBroker, type BrokerEvent, type BrokerInventory } from "./app-trigger-broker.ts";

const REFUSED_RETRY_MS = 6 * 60 * 60_000;

export interface AppEventWatch {
  botId: string;
  app: string;
  event: string;
  accountId: string;
  config: Record<string, unknown>;
  /** null: everything in this account. */
  conversations: string[] | null;
}

export interface AppEventWatches {
  wanted(): AppEventWatch[];
  /** False while `wanted` cannot be told, as when the bots cannot be read: then nothing is let go at the service. */
  known?(): boolean;
  /** Offers the same event id again when this throws, or when the server stopped before saving that it was handled. */
  receive(watch: AppEventWatch, event: { id: string; receivedAt: number; data: Record<string, unknown> }): void;
  /** Said again and again: from before now on the service tells of all that this watch wants. */
  listens?(watch: AppEventWatch): void;
  /** The account needs the person; said once until it has worked again. */
  lost(accountId: string): void;
  /** What the bot does in place of an automation that would only tell the person of each `event`; null: make it. Changes nothing.
   *  `existing`: that automation is there already. */
  watchInstead?(asker: { botId: string; threadId: string; own: boolean }, item: { app: string; event: string; account?: string; existing?: boolean }): Promise<string | null>;
}

/** What Composio makes a trigger from. */
export interface TriggerSource {
  event: string;
  accountId: string;
  config: Record<string, unknown>;
}

export interface SavedWatchTriggers {
  /** Trigger ids by source. */
  triggers: Record<string, string>;
  lost: string[];
}

export interface WatchTriggersOptions {
  watches: AppEventWatches;
  broker: AppTriggerBroker;
  saved: SavedWatchTriggers | undefined;
  now: () => number;
  /** Its bot exists and may use the account. */
  mayWatch: (watch: AppEventWatch) => boolean;
  automationListens: (triggerId: string) => boolean;
  retrySoon: () => void;
  log: (line: string) => void;
}

const sourceKey = ({ event, accountId, config }: TriggerSource) => JSON.stringify([event, accountId, config]);
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

function groupBy(watches: AppEventWatch[], keyOf: (watch: AppEventWatch) => string | undefined): Map<string, AppEventWatch[]> {
  const groups = new Map<string, AppEventWatch[]>();
  for (const watch of watches) {
    const key = keyOf(watch);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), watch]);
  }
  return groups;
}

/** Composio's Gmail new-message payload. */
function conversationOf(data: Record<string, unknown>): string | undefined {
  return [data.thread_id, data.threadId].find((id): id is string => typeof id === "string" && id !== "");
}

/** What a trigger must pass on for these watches; null is everything. */
function conversationsFor(watches: AppEventWatch[]): string[] | null {
  const lists = watches.map((watch) => watch.conversations);
  return lists.includes(null) ? null : [...new Set(lists.flatMap((list) => list ?? []))].sort();
}

export class WatchTriggers {
  private readonly options: WatchTriggersOptions;
  private readonly ids: Map<string, string>;
  private readonly lostAccounts: Set<string>;
  /** What the service confirmed each trigger passes on, since this server started. */
  private readonly filters = new Map<string, string>();
  private readonly refusedUntil = new Map<string, number>();
  /** When each account was last seen working. */
  private readonly workingAt = new Map<string, number>();
  private readonly away = new Set<string>();

  constructor(options: WatchTriggersOptions) {
    this.options = options;
    this.ids = new Map(Object.entries(options.saved?.triggers ?? {}));
    this.lostAccounts = new Set(options.saved?.lost);
  }

  saved(): SavedWatchTriggers {
    return { triggers: Object.fromEntries(this.ids), lost: [...this.lostAccounts] };
  }

  /** Something here to compare with the service: a watch, or a trigger no watch wants any more. */
  pending(): boolean {
    return this.ids.size > 0 || this.live().length > 0;
  }

  triggerIds(): Set<string> {
    if (!this.known()) return new Set(this.ids.values());
    return new Set(this.live().flatMap((watch) => this.ids.get(sourceKey(watch)) ?? []));
  }

  /** Forgets what the service no longer has, so it is made again. */
  forgetMissing(bindings: Map<string, BrokerInventory["triggers"][number]>): void {
    const missing = (triggerId: string) => !bindings.has(triggerId) || bindings.get(triggerId)?.remote?.state === "missing";
    for (const triggerId of this.filters.keys()) if (missing(triggerId)) this.filters.delete(triggerId);
    for (const [key, triggerId] of this.ids) if (missing(triggerId)) this.ids.delete(key);
  }

  /** Forgets the triggers the service removed. One this pass neither wanted nor tried to remove was made after the
   *  inventory was read, so a pass soon removes it. */
  forgetReleased(removed: ReadonlySet<string>, considered: ReadonlySet<string>): void {
    for (const [key, triggerId] of this.ids) {
      if (removed.has(triggerId)) this.ids.delete(key);
      else if (!considered.has(triggerId)) this.options.retrySoon();
    }
  }

  /** Asks again for what the service refused. */
  retryRefused(): void {
    this.refusedUntil.clear();
  }

  /** A create that failed in passing may still have been applied, to a trigger its answer would have named. */
  createFailed(error: unknown): void {
    if (!(error instanceof BrokerError) || error.transient) this.filters.clear();
  }

  /** A create without conversations: the service passes on everything. */
  opened(triggerId: string): void {
    this.filters.set(triggerId, JSON.stringify(null));
  }

  /** Before an automation listens on a trigger: it must get every event. Throws until the service agreed. */
  async widen(triggerId: string, source: TriggerSource): Promise<void> {
    const made = await this.follow(triggerId, source, null);
    if (made !== triggerId) throw new BrokerError(`${triggerId} is gone from the connected-apps service`, 0);
  }

  /** Makes the triggers the watches need and matches what each one passes on. `accountActive` is null when the
   *  accounts, read at `readAt`, do not list it. */
  async reconcile(bindings: Map<string, BrokerInventory["triggers"][number]>, readAt: number, accountActive: (app: string, accountId: string) => boolean | null): Promise<void> {
    if (!this.known()) return;
    const live = this.live();
    for (const accountId of this.lostAccounts) if (!live.some((watch) => watch.accountId === accountId)) this.lostAccounts.delete(accountId);
    const working: AppEventWatch[] = [];
    for (const watch of live) {
      const active = accountActive(watch.app, watch.accountId);
      if (active === false) this.quietly(() => this.lose(watch.accountId));
      else working.push(watch);
      if (!active) {
        this.away.add(watch.accountId);
        continue;
      }
      this.lostAccounts.delete(watch.accountId);
      this.workingAt.set(watch.accountId, readAt);
      if (this.away.delete(watch.accountId)) this.retryRefused();
    }
    // What the service cannot do now only the hourly check covers.
    for (const [key, watches] of groupBy(working, sourceKey)) if (!this.ids.has(key)) await this.open(key, watches, bindings);
    for (const [triggerId, watches] of groupBy(working, (watch) => this.ids.get(sourceKey(watch)))) await this.match(triggerId, watches);
  }

  /** Last in a pass, once the triggers are on; `off`: those that could not be switched on. */
  tellListening(off: ReadonlySet<string>): void {
    for (const [triggerId, watches] of groupBy(this.live(), (watch) => this.ids.get(sourceKey(watch)))) {
      if (off.has(triggerId)) continue;
      const passesOn = this.filters.get(triggerId);
      if (passesOn !== JSON.stringify(null) && passesOn !== JSON.stringify(conversationsFor(watches))) continue;
      for (const watch of watches) this.quietly(() => this.options.watches.listens?.(watch));
    }
  }

  /** The watches' half of an event. Every watch is offered it before one's failure is thrown. */
  receive(event: BrokerEvent): void {
    const reached = this.live().filter((watch) => event.kind === "account_expired"
      ? watch.accountId === event.event.data?.connected_account_id
      : event.triggerId !== null && this.ids.get(sourceKey(watch)) === event.triggerId);
    if (event.kind === "account_expired" || event.kind === "trigger_disabled") {
      for (const watch of reached) {
        const reconnected = event.kind === "account_expired" && event.receivedAt < (this.workingAt.get(watch.accountId) ?? 0);
        if (!reconnected) this.lose(watch.accountId);
      }
      return;
    }
    if (event.kind === "test") return;
    const data = event.event.data ?? {};
    const conversation = conversationOf(data);
    const failures: unknown[] = [];
    for (const watch of reached) {
      if (watch.conversations && !(conversation && watch.conversations.includes(conversation))) continue;
      try {
        this.options.watches.receive(watch, { id: event.id, receivedAt: event.receivedAt, data });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  private known(): boolean {
    return this.options.watches.known?.() ?? true;
  }

  private live(): AppEventWatch[] {
    return this.options.watches.wanted().filter(this.options.mayWatch);
  }

  private lose(accountId: string): void {
    if (this.lostAccounts.has(accountId)) return;
    this.options.watches.lost(accountId);
    this.lostAccounts.add(accountId);
  }

  /** A watch's own error must not stop the automations' reconciliation. */
  private quietly(work: () => void): void {
    try {
      work();
    } catch (error) {
      this.options.log(`a watch could not be told: ${text(error)}`);
    }
  }

  private async open(key: string, watches: AppEventWatch[], bindings: ReadonlyMap<string, unknown>): Promise<void> {
    const conversations = conversationsFor(watches);
    if ((this.refusedUntil.get(this.refusalKey(key, conversations)) ?? 0) > this.options.now()) return;
    try {
      this.ids.set(key, await this.create(watches[0]!, conversations, (triggerId) => bindings.has(triggerId) || this.filters.has(triggerId)));
    } catch (error) {
      this.failed([key], conversations, error);
    }
  }

  private async match(triggerId: string, watches: AppEventWatch[]): Promise<void> {
    const conversations = this.options.automationListens(triggerId) ? null : conversationsFor(watches);
    const keys = [...new Set(watches.map(sourceKey))];
    try {
      const made = await this.follow(triggerId, watches[0]!, conversations);
      for (const key of keys) this.ids.set(key, made);
    } catch (error) {
      this.failed(keys, conversations, error);
    }
  }

  private async follow(triggerId: string, source: TriggerSource, conversations: string[] | null): Promise<string> {
    const filter = JSON.stringify(conversations);
    if (this.filters.get(triggerId) === filter) return triggerId;
    // A call that fails may still have been applied.
    this.filters.delete(triggerId);
    if (await this.options.broker.follow(triggerId, conversations) === "done") {
      this.filters.set(triggerId, filter);
      return triggerId;
    }
    // Also the answer for a trigger the service lost, so only a refused create proves that it cannot follow.
    const made = await this.create(source, conversations, () => true);
    if (this.filters.get(made) !== filter) this.options.retrySoon();
    return made;
  }

  private async create(source: TriggerSource, conversations: string[] | null, existed: (triggerId: string) => boolean): Promise<string> {
    const { broker } = this.options;
    const input = { slug: source.event, connectedAccountId: source.accountId, config: source.config };
    const made = await broker.create(conversations ? { ...input, conversations } : input).catch((error: unknown) => {
      // The list there has no room for these too: opened, it can be given this one instead.
      if (conversations && error instanceof BrokerError && error.status === 409) return broker.create(input);
      throw error;
    }).catch((error: unknown) => {
      this.createFailed(error);
      throw error;
    });
    if (!conversations || !made.followOnly) this.opened(made.triggerId);
    else if (existed(made.triggerId)) this.filters.delete(made.triggerId);
    else this.filters.set(made.triggerId, JSON.stringify(conversations));
    return made.triggerId;
  }

  private refusalKey(key: string, conversations: string[] | null): string {
    return `${conversations ? "follow" : "all"} ${key}`;
  }

  private failed(keys: string[], conversations: string[] | null, error: unknown): void {
    this.options.log(`could not watch ${keys.join(", ")}: ${text(error)}`);
    if (!(error instanceof BrokerError) || error.transient) return this.options.retrySoon();
    for (const key of keys) {
      this.ids.delete(key);
      this.refusedUntil.set(this.refusalKey(key, conversations), this.options.now() + REFUSED_RETRY_MS);
    }
  }
}
