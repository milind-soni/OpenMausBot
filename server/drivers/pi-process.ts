// One `pi --mode rpc` process and its JSONL stream. Request waiters and line framing belong to the process, so a process
// kept for a conversation's next turn (pi-warm.ts) carries them over; each turn attaches to it while it runs.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { rmSync } from "node:fs";

import { killCliTree } from "../procs.ts";
import { appendNative } from "./native.ts";
import { decodePiFrame, PiRpcChunks, piLineReader, piNativeLogMessage } from "./pi-rpc.ts";
import type { PiUsage } from "./pi-usage.ts";
import type { SessionSlashCommand } from "../../shared/runtime-events.ts";

const PROCESS_REQUESTS: ReadonlySet<string> = new Set(["get_commands"]);

/** pi answered success:false: an explicit refusal from a live runtime, not a transport failure. */
export class PiRpcRefusalError extends Error {}

export interface PiEvent {
  type: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  assistantMessageEvent?: { type?: string; delta?: string };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
  message?: { role?: string; stopReason?: string; errorMessage?: string; usage?: PiUsage };
  usage?: PiUsage;
  isTerminal?: boolean;
  willRetry?: boolean;
  agentInvoked?: boolean;
  status?: string;
  error?: { message?: string };
  id?: string;
  method?: string;
  options?: unknown[];
  title?: string;
}

/** What the turn that owns a process hears from it. */
export interface PiTurnLink {
  frame(event: PiEvent): void;
  error(error: NodeJS.ErrnoException): void;
  close(): void;
}

/** Lines the OpenMausBot extension writes when a tool server could not be mounted: a process missing tools is not kept. */
const MOUNT_FAILURE = "[openmausbot-pi-mcp] ";
const FAILED_SERVER = /^\[openmausbot-pi-mcp\] ([a-z][a-z0-9_-]*) did not start: /;

export class PiProcess {
  /** The session file the process has open; null until pi named it. */
  sessionFile: string | null = null;
  sessionId: string | null = null;
  /** The model pi confirmed it runs, as provider/id. */
  model: string | null = null;
  /** The team roster the process's system prompt or a later note gave it (prompt-split.ts withRosterNote). */
  roster = "";
  /** Pi's own slash commands, once the process has listed them. */
  commands: Promise<SessionSlashCommand[]> = Promise.resolve([]);
  /** Turns that have used the process. A prestarted one no turn has taken yet has none. */
  turns = 0;
  /** Launched to resume a session rather than start one. */
  resumed = false;
  /** Started ahead of any message (the adapter's prestart): when, and how long it waits. */
  spare: { at: number; ms: number } | null = null;
  /** A tool server failed to mount, so the next turn starts a process that tries again. */
  mcpFailed = false;
  /** The servers its mount-failure lines name. */
  readonly failedServers = new Set<string>();
  stderr = "";
  /** Called once when the process exits with no turn attached. */
  exitedIdle: (() => void) | null = null;
  private link: PiTurnLink | null = null;
  private readonly waiters = new Map<string, { resolve: (data: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private ended: Promise<boolean> | null = null;
  private ending = false;

  readonly child: ChildProcessWithoutNullStreams;
  readonly threadId: string;
  /** What the process was launched with (pi-launch.ts): a later turn takes it only under the same contract. */
  readonly contract: string;
  /** The 0600 folder of its private files (MCP config, system prompt, tool-selection receipt), removed when it ends. */
  readonly privateDir: string;

  constructor(child: ChildProcessWithoutNullStreams, threadId: string, contract: string, privateDir: string) {
    this.child = child;
    this.threadId = threadId;
    this.contract = contract;
    this.privateDir = privateDir;
    const chunks = new PiRpcChunks();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", piLineReader((line) => {
      const frame = decodePiFrame(line, chunks);
      if (frame) this.receive(frame as unknown as PiEvent);
    }));
    child.stderr.setEncoding("utf8");
    const readStderrLine = piLineReader((line) => {
      const server = FAILED_SERVER.exec(line)?.[1];
      if (server) this.failedServers.add(server);
    });
    child.stderr.on("data", (chunk: string) => {
      if (chunk.includes(MOUNT_FAILURE)) this.mcpFailed = true;
      readStderrLine(chunk);
      this.stderr = (this.stderr + chunk).slice(-4096);
    });
    child.stdin.on("error", () => this.rejectWaiters(new Error("pi stdin closed")));
    child.on("error", (error) => this.link?.error(error));
    child.on("close", () => {
      this.rejectWaiters(new Error("pi process exited before replying"));
      if (this.link) this.link.close();
      else this.exitedIdle?.();
    });
  }

  get alive(): boolean {
    return this.ended === null && !this.ending && this.child.exitCode === null && this.child.signalCode === null && !this.child.stdin.destroyed;
  }

  attach(link: PiTurnLink): void {
    this.link = link;
  }

  detach(): void {
    this.link = null;
  }

  send(frame: Record<string, unknown>): void {
    appendNative(this.threadId, { dir: "out", source: "pi.rpc", msg: piNativeLogMessage(frame) });
    this.child.stdin.write(JSON.stringify(frame) + "\n");
  }

  /** Sends `frame` and waits for pi's answer to it, matched by `key` (the frame's id) or, for a runtime that does not echo
   * ids, by command. */
  request(command: string, frame: Record<string, unknown>, timeoutMs = 20_000, key = command): Promise<unknown> {
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMs === Infinity ? undefined : setTimeout(() => {
        this.waiters.delete(key);
        reject(new Error(`pi ${command} timed out`));
      }, timeoutMs);
      timer?.unref?.();
      this.waiters.set(key, { resolve, reject, timer });
    });
    this.send(frame);
    return answer;
  }

  /** `turnOnly`: a turn ended, so the requests that outlive it (the process's own, such as `get_commands`) keep waiting. */
  rejectWaiters(error: Error, turnOnly = false): void {
    for (const [key, waiter] of this.waiters) {
      if (turnOnly && PROCESS_REQUESTS.has(key)) continue;
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.waiters.delete(key);
    }
  }

  /** Ends the whole tree (pi's tools and MCP servers can outlive it) and, once it is gone, its private files. The TERM grace
   * lets pi end the detached tool processes it started; a CLI that ignores TERM is killed after it. */
  end(): Promise<boolean> {
    this.ending = true;
    if (this.ended) return this.ended;
    try {
      this.child.stdin.end();
    } catch {}
    const ending = killCliTree(this.child).then((stopped) => {
      if (stopped) {
        try {
          rmSync(this.privateDir, { recursive: true, force: true });
        } catch {}
      } else if (this.ended === ending) this.ended = null; // unconfirmed: a later end tries again
      return stopped;
    });
    this.ended = ending;
    return ending;
  }

  private receive(event: PiEvent): void {
    appendNative(this.threadId, { dir: "in", source: "pi.rpc", msg: event });
    if (event.type === "response") {
      const key = typeof event.id === "string" && this.waiters.has(event.id) ? event.id : event.command;
      const waiter = key ? this.waiters.get(key) : undefined;
      if (waiter && key) {
        this.waiters.delete(key);
        clearTimeout(waiter.timer);
        if (event.success) waiter.resolve(event.data);
        else waiter.reject(new PiRpcRefusalError(`pi ${event.command} failed`));
      }
    }
    if (this.link) {
      try {
        this.link.frame(event);
      } catch {}
    } else if (event.type === "extension_ui_request" && typeof event.id === "string"
      && (event.method === "select" || event.method === "confirm" || event.method === "input")) {
      // Nothing can answer a dialog between turns.
      try {
        this.send({ type: "extension_ui_response", id: event.id, cancelled: true });
      } catch {}
    }
  }
}
