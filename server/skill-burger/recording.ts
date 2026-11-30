// A person's live demonstration, attached to the browser their pane shows. The recorder watches the browser over its
// own DevTools connection, the same separate client the dialog watch uses, so it never widens what the bot's driver may
// send. Every page target gets its own recorder; the traces are merged on stop and normalized by the caller.
import { BrowserRecorder, type RecorderSession } from "./browser-recorder.ts";
import type { Params } from "../browser/cdp/connection.ts";
import { connectCdp, type Cdp, type CdpEvent, type CdpListeners } from "../browser-sites.ts";
import { normalizeTrace, type RecordedEvent, type RecordedTrace } from "../../shared/skill-burger/record.ts";
import { randomUUID } from "node:crypto";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";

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
    this.#closed = true;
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
    if (this.#closed) return;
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
  start(botId: string, threadId: string, url: string, owner?: string, target?: RecordingTarget): Promise<{ startedAt: number } | { error: string; status: number }>;
  stop(botId: string, threadId: string): Promise<RecordedTrace | { error: string; status: number }>;
  cancel(botId: string, threadId: string): Promise<boolean>;
  /** Stops every recording a session started, so signing that session out does not leave a browser watched. */
  cancelSession(owner: string): Promise<number>;
}

export interface RecordingTarget {
  session: string;
  isCurrent(): boolean;
}

/** Live recordings by conversation: one at a time, in memory, and dropped when the browser or the app goes. */
export function createRecordings(options: { connect?: Connect; now?: () => number; resources?: Pick<TurnResources, "claim" | "releaseOne"> } = {}) {
  type Recording = {
    watch: RecordingWatch;
    owner: string | undefined;
    target: RecordingTarget | undefined;
    claim: TurnOwner;
    starting: boolean;
    cancelled: boolean;
    stopping?: Promise<RecordedTrace>;
  };
  const watching = new Map<string, Recording>();
  const key = (botId: string, threadId: string) => `${botId}\n${threadId}`;
  const finish = (id: string, recording: Recording) => {
    recording.stopping ??= recording.watch.stop().finally(() => {
      if (recording.target) options.resources?.releaseOne(`browser:${recording.target.session}`, recording.claim);
      if (!recording.starting && watching.get(id) === recording) watching.delete(id);
    });
    return recording.stopping;
  };
  const discard = (id: string, recording: Recording) => {
    recording.cancelled = true;
    return finish(id, recording).catch(() => undefined);
  };
  return {
    async start(botId: string, threadId: string, url: string, owner?: string, target?: RecordingTarget) {
      const id = key(botId, threadId);
      if (watching.has(id)) return { error: "This conversation is already recording.", status: 409 };
      if (target && !target.isCurrent()) return { error: "Recording access changed. Open the conversation again.", status: 409 };
      const watch = new RecordingWatch({ ...(options.connect ? { connect: options.connect } : {}), ...(options.now ? { startedAt: options.now() } : {}) });
      const recording: Recording = { watch, owner, target, claim: { threadId: `recording:${threadId}`, generation: randomUUID() }, starting: true, cancelled: false };
      watching.set(id, recording);
      if (target && options.resources && !options.resources.claim(`browser:${target.session}`, recording.claim)) {
        watching.delete(id);
        return { error: "This browser is in use. Stop its browser work before recording.", status: 409 };
      }
      try {
        await watch.start(url);
      } catch {
        recording.starting = false;
        await discard(id, recording);
        if (watching.get(id) === recording) watching.delete(id);
        return { error: "The browser did not share a recording connection. Open its panel and try again.", status: 503 };
      }
      recording.starting = false;
      if (recording.cancelled || (target && !target.isCurrent())) {
        await discard(id, recording);
        if (watching.get(id) === recording) watching.delete(id);
        return { error: "The recording was cancelled.", status: 409 };
      }
      return { startedAt: watch.startedAt };
    },
    async stop(botId: string, threadId: string) {
      const id = key(botId, threadId);
      const recording = watching.get(id);
      if (!recording) return { error: "This conversation is not recording.", status: 409 };
      if (recording.starting || recording.cancelled || (recording.target && !recording.target.isCurrent())) {
        await discard(id, recording);
        return { error: "The recording was cancelled.", status: 409 };
      }
      const trace = await finish(id, recording);
      return recording.cancelled || (recording.target && !recording.target.isCurrent())
        ? { error: "The recording was cancelled.", status: 409 } : trace;
    },
    async cancel(botId: string, threadId: string) {
      const id = key(botId, threadId);
      const recording = watching.get(id);
      if (!recording || recording.cancelled) return false;
      await discard(id, recording);
      return true;
    },
    async cancelSession(owner: string) {
      const stopped: Promise<unknown>[] = [];
      for (const [id, recording] of watching) {
        if (recording.owner !== owner || recording.cancelled) continue;
        stopped.push(discard(id, recording));
      }
      await Promise.all(stopped);
      return stopped.length;
    },
    recheck(): void {
      for (const [id, recording] of watching) {
        if (!recording.cancelled && recording.target && !recording.target.isCurrent()) void discard(id, recording);
      }
    },
    working(session: string): boolean {
      return [...watching.values()].some((recording) => recording.target?.session === session && !recording.cancelled);
    },
  };
}
