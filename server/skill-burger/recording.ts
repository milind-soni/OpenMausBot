// A person's live demonstration, attached to the browser their pane shows. The recorder watches the browser over its
// own DevTools connection, the same separate client the dialog watch uses, so it never widens what the bot's driver may
// send. Every page target gets its own recorder; the traces are merged on stop and normalized by the caller.
import { BrowserRecorder, type RecorderSession } from "../browser/cdp/record.ts";
import type { Params } from "../browser/cdp/connection.ts";
import { connectCdp, type Cdp, type CdpEvent, type CdpListeners } from "../browser-sites.ts";
import { normalizeTrace, type RecordedEvent, type RecordedTrace } from "../../shared/skill-burger/record.ts";

type Connect = (url: string, timeoutMs: number, listeners: CdpListeners) => Promise<Cdp>;

interface Waiter {
  session: string;
  method: string;
  listener: (params: Params) => void;
}

function pageSession(message: CdpEvent): string | null {
  if (message.method !== "Target.attachedToTarget") return null;
  const info = message.params?.targetInfo as { type?: unknown } | undefined;
  const session = message.params?.sessionId;
  return info?.type === "page" && typeof session === "string" ? session : null;
}

export class RecordingWatch {
  readonly startedAt: number;
  readonly #connect: Connect;
  #cdp: Cdp | null = null;
  #recorders = new Map<string, BrowserRecorder>();
  #retired: BrowserRecorder[] = [];
  #waiters = new Set<Waiter>();
  #detachListeners = new Map<string, Set<() => void>>();
  #starts = new Set<Promise<void>>();
  #closed = false;

  constructor(options: { startedAt?: number; connect?: Connect } = {}) {
    this.startedAt = options.startedAt ?? Date.now();
    this.#connect = options.connect ?? connectCdp;
  }

  async start(url: string): Promise<this> {
    let cdp: Cdp;
    try {
      cdp = await this.#connect(url, 10_000, { event: (message) => this.#event(message), closed: () => { this.#closed = true; } });
    } catch (error) {
      throw error instanceof Error ? error : new Error("The browser did not share a recording connection.");
    }
    if (this.#closed) {
      cdp.close();
      return this;
    }
    this.#cdp = cdp;
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    return this;
  }

  /** Waits for the recorders of the pages attached so far, so a test can act right after a page arrives. */
  async settled(): Promise<void> {
    while (this.#starts.size) await Promise.all(this.#starts);
  }

  async stop(): Promise<RecordedTrace> {
    const recorders = [...this.#recorders.values(), ...this.#retired];
    this.#recorders.clear();
    this.#retired = [];
    const events: RecordedEvent[] = [];
    for (const recorder of recorders) events.push(...recorder.events);
    // A DevTools session's binding and page script go with the connection, so closing is the cleanup.
    this.#cdp?.close();
    this.#cdp = null;
    this.#waiters.clear();
    this.#detachListeners.clear();
    await Promise.all(recorders.map((recorder) => recorder.stop().catch(() => undefined)));
    return normalizeTrace({ startedAt: this.startedAt, endedAt: Date.now(), events });
  }

  #event(message: CdpEvent): void {
    const page = pageSession(message);
    if (page) {
      this.#record(page);
      return;
    }
    if (message.method === "Target.detachedFromTarget") {
      const session = message.params?.sessionId;
      if (typeof session === "string") this.#retire(session);
      return;
    }
    if (typeof message.method !== "string" || typeof message.sessionId !== "string") return;
    for (const waiter of this.#waiters) {
      if (waiter.session === message.sessionId && waiter.method === message.method) waiter.listener(message.params ?? {});
    }
  }

  #record(sessionId: string): void {
    if (this.#closed || this.#recorders.has(sessionId)) return;
    const recorder = new BrowserRecorder({ session: this.#session(sessionId) });
    this.#recorders.set(sessionId, recorder);
    let pending: Promise<void>;
    pending = recorder.start().then(() => undefined, () => {
      if (this.#recorders.get(sessionId) === recorder) this.#recorders.delete(sessionId);
    }).finally(() => this.#starts.delete(pending));
    this.#starts.add(pending);
  }

  #retire(sessionId: string): void {
    const recorder = this.#recorders.get(sessionId);
    if (recorder) {
      this.#recorders.delete(sessionId);
      this.#retired.push(recorder);
    }
    for (const listener of this.#detachListeners.get(sessionId) ?? []) listener();
    this.#detachListeners.delete(sessionId);
    for (const waiter of this.#waiters) if (waiter.session === sessionId) this.#waiters.delete(waiter);
  }

  #session(sessionId: string): RecorderSession {
    const cdp = () => {
      if (!this.#cdp) throw new Error("The recording connection is closed.");
      return this.#cdp;
    };
    return {
      send: <T = Params>(method: string, params: Params = {}) => Promise.resolve().then(() => cdp().send(method, params, sessionId)) as unknown as Promise<T>,
      on: (method, listener) => {
        const waiter: Waiter = { session: sessionId, method, listener };
        this.#waiters.add(waiter);
        return () => { this.#waiters.delete(waiter); };
      },
      onDetach: (listener) => {
        const set = this.#detachListeners.get(sessionId) ?? new Set();
        set.add(listener);
        this.#detachListeners.set(sessionId, set);
        return () => set.delete(listener);
      },
    };
  }
}

export interface SkillBurgerRecordings {
  start(botId: string, threadId: string, url: string, owner?: string): Promise<{ startedAt: number } | { error: string; status: number }>;
  stop(botId: string, threadId: string): Promise<RecordedTrace | { error: string; status: number }>;
  cancel(botId: string, threadId: string): Promise<boolean>;
  /** Stops every recording a session started, so signing that session out does not leave a browser watched. */
  cancelSession(owner: string): Promise<number>;
}

/** Live recordings by conversation: one at a time, in memory, and dropped when the browser or the app goes. */
export function createRecordings(options: { connect?: Connect; now?: () => number } = {}): SkillBurgerRecordings {
  const watching = new Map<string, RecordingWatch>();
  const starting = new Set<string>();
  const cancelled = new Set<string>();
  const owners = new Map<string, string>();
  const key = (botId: string, threadId: string) => `${botId}\n${threadId}`;
  return {
    async start(botId, threadId, url, owner) {
      const id = key(botId, threadId);
      if (watching.has(id) || starting.has(id)) return { error: "This conversation is already recording.", status: 409 };
      starting.add(id);
      if (owner) owners.set(id, owner);
      const watch = new RecordingWatch({ ...(options.connect ? { connect: options.connect } : {}), ...(options.now ? { startedAt: options.now() } : {}) });
      try {
        await watch.start(url);
      } catch {
        starting.delete(id);
        owners.delete(id);
        await watch.stop().catch(() => undefined);
        return { error: "The browser did not share a recording connection. Open its panel and try again.", status: 503 };
      }
      starting.delete(id);
      if (cancelled.delete(id)) {
        owners.delete(id);
        await watch.stop().catch(() => undefined);
        return { error: "The recording was cancelled.", status: 409 };
      }
      watching.set(id, watch);
      return { startedAt: watch.startedAt };
    },
    async stop(botId, threadId) {
      const id = key(botId, threadId);
      const watch = watching.get(id);
      if (!watch) return { error: "This conversation is not recording.", status: 409 };
      watching.delete(id);
      owners.delete(id);
      return watch.stop();
    },
    async cancel(botId, threadId) {
      const id = key(botId, threadId);
      const watch = watching.get(id);
      if (watch) {
        watching.delete(id);
        owners.delete(id);
        await watch.stop().catch(() => undefined);
        return true;
      }
      if (!starting.has(id)) return false;
      cancelled.add(id);
      return true;
    },
    async cancelSession(owner) {
      let stopped = 0;
      for (const [id, watch] of [...watching]) {
        if (owners.get(id) !== owner) continue;
        watching.delete(id);
        owners.delete(id);
        await watch.stop().catch(() => undefined);
        stopped += 1;
      }
      for (const id of [...starting]) {
        if (owners.get(id) !== owner) continue;
        cancelled.add(id);
        stopped += 1;
      }
      return stopped;
    },
  };
}
