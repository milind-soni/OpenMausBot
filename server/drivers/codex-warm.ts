import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { findCliCandidates } from "../env-path.ts";
import { captureCliTree, killCliTree } from "../procs.ts";
import { keepStopping } from "./codex-process.ts";
import { codexLoginStamp, knownCodexAccount, refreshCodexAccount } from "./codex-login.ts";
import { mcpStartupTracker, type McpStartupTracker } from "./codex-mcp-startup.ts";
import type { CodexAccount } from "./codex-identity.ts";
import { appendNative } from "./native.ts";
import { armIdleClose, engineIdleMs, sessionIdlePolicy, stopIdleClose } from "./session-idle.ts";

/** Codex 0.160.1 lists a table's entries (its plugins, its MCP servers) in a different order from one `config/read` to the
 * next, so tables are compared with their keys in order. */
const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, ordered(entry)]))
    : value;
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(ordered(value)) ?? "").digest("hex");

/** A fingerprint of the effective configuration `config/read` returned, one per top-level setting. */
export function codexConfigDigest(config: unknown): string {
  const settings = config && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : { config };
  return JSON.stringify({ config: ordered(Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, digest(value)]))) });
}

export interface CodexUsageTotal {
  input: number;
  output: number;
  cachedInput: number;
}

/** What the turn that owns an app-server hears from it. */
export interface CodexTurnLink {
  message(message: any): void;
  error(error: Error): void;
  close(code: number | null, signal: NodeJS.Signals | null): void;
}

/** One `codex app-server` process and its NDJSON stream. Request ids and line framing belong to the process, so they
 * outlive the turn that started it. */
export class CodexConnection {
  nextId = 1;
  /** `config/read` replies, which carry the person's configuration. */
  readonly sensitiveResponseIds = new Set<number>();
  stderr = "";
  /** Only stderr after the last protocol message can explain an exit. */
  stderrSinceOutput = "";
  /** The native thread's running token total (codex-cli 0.160.1 counts per app-server process). */
  usageTotal: CodexUsageTotal | undefined;
  /** The native thread this process has loaded. */
  nativeThreadId: string | null = null;
  mcpStartup?: McpStartupTracker;
  /** Called once when the process exits with no turn attached. */
  exitedIdle: (() => void) | null = null;
  private link: CodexTurnLink | null = null;
  private pending: string[] = [];
  private carried = "";
  private readonly asked = new Map<number, (result: unknown) => void>();
  private queued: string[] | null = null;
  readonly child: ChildProcessWithoutNullStreams;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.read(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
      this.stderrSinceOutput = (this.stderrSinceOutput + chunk).slice(-2048);
    });
    child.on("error", (error) => this.link?.error(error));
    child.on("close", (code, signal) => this.link?.close(code, signal));
    child.once("exit", () => { if (!this.link) this.exitedIdle?.(); });
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  beginThread(): void {
    this.nativeThreadId = null;
    this.mcpStartup = mcpStartupTracker(this.child, () => this.nativeThreadId);
  }

  bindThread(returned: unknown, requested: unknown): string | null {
    const id = typeof returned === "string" && returned ? returned : requested;
    this.nativeThreadId = typeof id === "string" && id ? id : null;
    return this.nativeThreadId;
  }

  attach(link: CodexTurnLink): void {
    this.link = link;
    this.stderr = "";
    this.stderrSinceOutput = "";
  }

  detach(): void {
    this.link = null;
  }

  /** A request of the connection's own, answered whether or not a turn is attached. Resolves undefined on an error
   * reply; never resolves if the process exits first. */
  ask(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    if (method === "config/read") this.sensitiveResponseIds.add(id);
    return new Promise((resolve) => {
      this.asked.set(id, resolve);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  write(message: unknown): void {
    const line = JSON.stringify(message) + "\n";
    if (this.queued) {
      this.queued.push(line);
      return;
    }
    try {
      this.child.stdin.write(line);
    } catch {}
  }

  batch<T>(fn: () => T): T {
    if (this.queued) return fn();
    const lines: string[] = [];
    this.queued = lines;
    try {
      return fn();
    } finally {
      this.queued = null;
      if (lines.length) {
        try { this.child.stdin.write(lines.join("")); } catch {}
      }
    }
  }

  // V8 (Node 24) flattens an appended string before each search, so searching the whole line costs quadratic time.
  private read(input: string): void {
    const chunk = this.carried ? this.carried + input : input;
    this.carried = "";
    let start = 0, newline: number, finished = false;
    try {
      while ((newline = chunk.indexOf("\n", start)) !== -1) {
        const tail = chunk.slice(start, newline);
        const line = this.pending.length ? this.pending.join("") + tail : tail;
        this.pending = [];
        start = newline + 1;
        if (!line.trim()) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.stderrSinceOutput = "";
        if (message?.id === undefined && message?.method === "mcpServer/startupStatus/updated"
          && !this.mcpStartup?.record(message.params)) continue;
        const answer = message?.id !== undefined && !message.method ? this.asked.get(message.id) : undefined;
        if (answer) {
          this.asked.delete(message.id);
          answer(message.result);
        } else if (this.link) this.link.message(message);
        else this.absorb(message);
      }
      finished = true;
    } finally {
      const rest = start < chunk.length ? (start ? chunk.slice(start) : chunk) : "";
      if (!finished) this.carried = rest;
      else if (rest) this.pending.push(rest);
    }
  }

  /** For a message no turn answers for: a request from the app-server is refused, and the token total of this connection's thread
   * is kept. True when the message was one of those. */
  absorb(message: any): boolean {
    if (message?.id !== undefined && message.method) {
      this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "No OpenMausBot turn is running on this thread." } });
      return true;
    }
    const total = message?.method === "thread/tokenUsage/updated" && message.params?.threadId === this.nativeThreadId
      ? message.params.tokenUsage?.total : null;
    if (total) this.usageTotal = { input: total.inputTokens ?? 0, output: total.outputTokens ?? 0, cachedInput: total.cachedInputTokens ?? 0 };
    return Boolean(total);
  }
}

/** The Codex login a process started with, by account rather than by token: Codex rewrites auth.json when it renews
 * a token (codex-cli 0.160.1), and that is no reason to start again. The account is Codex's own `account/read` answer for the
 * file as it is (`stamp`); an API key it does not tell apart, nor an answer not yet had, so those stand for the file itself. */
export function codexLoginIdentity(stamp: string | null, account: CodexAccount | null | undefined): string | null {
  if (stamp === null) return null;
  return account?.type === "chatgpt"
    ? digest({ type: account.type, email: account.email, user: account.user, account: account.account, workspace: account.workspace, plan: account.plan })
    : digest({ type: account === undefined ? null : account?.type ?? "none", stamp });
}

/** Which copy of the CLI a launch runs: an update in place replaces the file. */
function cliIdentity(cli: string, path: string | undefined): string {
  const at = findCliCandidates(cli, path ?? "")[0] ?? cli;
  try {
    const { mtimeMs, size } = statSync(at);
    return `${at}:${mtimeMs}:${size}`;
  } catch {
    return at;
  }
}

export interface CodexIdentityInputs {
  cli: string;
  env: { CODEX_HOME?: string; HOME?: string; USERPROFILE?: string; PATH?: string };
  ownLogin: boolean;
}

export const codexIdentityInputs = (cli: string, env: Record<string, string | undefined>, ownLogin: boolean): CodexIdentityInputs => ({
  cli, ownLogin, env: { CODEX_HOME: env.CODEX_HOME, HOME: env.HOME, USERPROFILE: env.USERPROFILE, PATH: env.PATH },
});

function configFileDigest(env: CodexIdentityInputs["env"]): string | null {
  try {
    return digest(readFileSync(join(env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".codex"), "config.toml"), "utf8"));
  } catch {
    return null;
  }
}

/** By what Codex last said about the file there now: `refreshCodexAccount` first, or a login it was not asked about yet stands
 * for its file. */
export const codexOwnLogin = (ownLogin: boolean, env: CodexIdentityInputs["env"]): string | null =>
  ownLogin ? codexLoginIdentity(codexLoginStamp(env), knownCodexAccount(env)) : null;

/** `codexOwnLogin` after asking Codex about a file that changed since it last answered. */
export async function codexOwnLoginNow(cli: string, ownLogin: boolean, env: CodexIdentityInputs["env"]): Promise<string | null> {
  if (ownLogin) await refreshCodexAccount(cli, env);
  return codexOwnLogin(ownLogin, env);
}

export function codexOutsideIdentity(inputs: CodexIdentityInputs): { config: string | null; cli: string; login: string | null } {
  return { config: configFileDigest(inputs.env), cli: cliIdentity(inputs.cli, inputs.env.PATH), login: codexOwnLogin(inputs.ownLogin, inputs.env) };
}

/** Everything an app-server is given when it starts and when its thread starts. A kept process serves a later turn only
 * when all of it is unchanged. Values are hashed: arguments and environment carry credentials. */
export function codexSpawnContract(parts: {
  cli: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  cwd: string;
  box: unknown;
  thread: unknown;
  login: string | null;
}): string {
  return JSON.stringify({
    config: configFileDigest(parts.env),
    cli: cliIdentity(parts.cli, parts.env.PATH),
    args: digest(parts.args),
    cwd: parts.cwd,
    box: digest(parts.box),
    thread: digest(parts.thread),
    login: parts.login,
    env: Object.fromEntries(Object.entries(parts.env).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, value]) => [name, digest(value)])),
  });
}

/** The names of what changed between two contracts, never the values. */
export function codexContractDiff(previous: string, next: string): string[] {
  let before: Record<string, unknown>, after: Record<string, unknown>;
  try {
    before = JSON.parse(previous);
    after = JSON.parse(next);
  } catch {
    return [];
  }
  const changed: string[] = [];
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
    const was = before[field], now = after[field];
    if (!was || !now || typeof was !== "object" || typeof now !== "object") {
      changed.push(field);
      continue;
    }
    const old = was as Record<string, unknown>, current = now as Record<string, unknown>;
    for (const name of new Set([...Object.keys(old), ...Object.keys(current)])) if (old[name] !== current[name]) changed.push(`${field}:${name}`);
  }
  return changed;
}

/** A process kept after a completed turn, with what its next turn needs to carry on. */
export interface KeptCodex<Carried> {
  connection: CodexConnection;
  contract: string;
  nativeThreadId: string;
  /** The effective configuration the process reported when its last turn ended. Codex 0.160.1 adds its plugins and
   * their MCP servers some time after it starts, so what it reports at start is not what it reports later. */
  configDigest: string;
  cwd: string;
  identity: CodexIdentityInputs;
  provider: string | null;
  model: string | null;
  carried: Carried;
}

export interface CodexLease<Carried> {
  readonly session: KeptCodex<Carried>;
  readonly settled: Promise<void>;
  readonly invalidated: boolean;
  release(): Promise<void>;
  discard(why: string): Promise<void>;
}

/** `OMB_CODEX_SESSION_KEEP=0` ends every app-server with its turn. */
const keepEnabled = (): boolean => process.env.OMB_CODEX_SESSION_KEEP !== "0";

/**
 * One provider account's kept app-servers, one per conversation (per-chat in session-idle.ts): a completed turn leaves
 * its process up for the conversation's next turn, which then starts no process, MCP servers or native thread.
 * Security invariant: a kept process is never handed to another conversation, and never to a turn whose contract differs.
 */
export function codexWarmSessions<Carried>(instanceId: string) {
  const policy = sessionIdlePolicy("CODEX");
  interface Entry { session: KeptCodex<Carried>; idleTimer: ReturnType<typeof setTimeout> | null; reread: Promise<void> }
  const kept = new Map<string, Entry>();
  const heldUntil = new Map<string, number>();
  interface Loan { session: KeptCodex<Carried>; invalidated: boolean; ending?: Promise<void> }
  const lent = new Map<string, Loan>();
  const stopping = new Set<Promise<unknown>>();
  const lentEndings = new Set<Promise<void>>();
  let closing = 0;
  const idleKey = (threadId: string) => `${instanceId}\0${threadId}`;
  const arm = (threadId: string, entry: Entry): void => {
    stopIdleClose(idleKey(threadId), entry.idleTimer);
    const hold = heldUntil.get(threadId) ?? 0;
    const delay = Math.max(engineIdleMs(threadId, policy), hold - Date.now() + policy.minimumMs);
    entry.idleTimer = armIdleClose(idleKey(threadId), delay, {
      close: () => void close(threadId, "idle"),
      idle: () => kept.get(threadId) === entry,
      held: () => (heldUntil.get(threadId) ?? 0) > Date.now(),
      threadId,
      policy,
    });
  };

  const forget = (threadId: string, why: string, contractChanged?: string[]) => {
    heldUntil.delete(threadId);
    const entry = kept.get(threadId);
    if (!entry) return null;
    kept.delete(threadId);
    stopIdleClose(idleKey(threadId), entry.idleTimer);
    appendNative(threadId, { dir: "out", source: "codex.session", msg: { close: why, ...(contractChanged?.length ? { contractChanged } : {}) } });
    return entry.session;
  };

  /** Ends the whole tree: an app-server's MCP servers and shells can outlive it. */
  const end = async (session: KeptCodex<Carried>): Promise<boolean> => {
    const stopped = killCliTree(session.connection.child);
    stopping.add(stopped);
    try {
      return await stopped;
    } finally {
      stopping.delete(stopped);
    }
  };

  /** A lent process's one full ending, shared by whoever ends it: the first attempt, then retries while it is not gone. */
  const endLoan = (loan: Loan): Promise<void> => {
    if (loan.ending) return loan.ending;
    const ending = (async () => {
      if (!await end(loan.session)) await keepStopping(() => killCliTree(loan.session.connection.child), () => true);
    })();
    loan.ending = ending;
    lentEndings.add(ending);
    void ending.finally(() => lentEndings.delete(ending));
    return ending;
  };

  const close = async (threadId: string, why: string, contractChanged?: string[]): Promise<void> => {
    const loan = lent.get(threadId);
    if (loan) {
      if (!loan.invalidated) {
        loan.invalidated = true;
        appendNative(threadId, { dir: "out", source: "codex.session", msg: { close: why } });
      }
      await endLoan(loan);
    }
    const session = forget(threadId, why, contractChanged);
    if (session) await end(session);
  };

  const place = (threadId: string, session: KeptCodex<Carried>, reread: Promise<void>): void => {
    const { connection } = session;
    connection.detach();
    connection.nativeThreadId = session.nativeThreadId;
    const entry: Entry = { session, reread, idleTimer: null };
    kept.set(threadId, entry);
    arm(threadId, entry);
    connection.exitedIdle = () => {
      if (kept.get(threadId) === entry && forget(threadId, "exited while idle")) void end(session);
    };
  };

  return {
    /** Keeps a process whose turn completed. False when it is not kept: the caller ends it. */
    keep(threadId: string, session: KeptCodex<Carried>): boolean {
      const { connection } = session;
      captureCliTree(connection.child);
      if (!keepEnabled() || !connection.alive || kept.has(threadId) || lent.has(threadId)) return false;
      connection.detach();
      const reread = connection.ask("config/read", { cwd: session.cwd, includeLayers: false }).then((result) => {
        const config = (result as { config?: unknown } | undefined)?.config;
        if (config !== undefined) session.configDigest = codexConfigDigest(config);
      });
      place(threadId, session, reread);
      return true;
    },

    /** The conversation's kept process when it can serve this turn. Any other one is ended: `retired` resolves once
     * it has exited. */
    take(threadId: string, contract: string, nativeThreadId: string | null): KeptCodex<Carried> | null {
      const entry = kept.get(threadId);
      if (!entry) return null;
      const { session } = entry;
      if (session.connection.alive && session.contract === contract && session.nativeThreadId === nativeThreadId) {
        kept.delete(threadId);
        heldUntil.delete(threadId);
        stopIdleClose(idleKey(threadId), entry.idleTimer);
        return session;
      }
      const changed = codexContractDiff(session.contract, contract);
      void close(threadId, changed.length ? "spawn contract changed" : "another native session", changed);
      return null;
    },

    lend(threadId: string, nativeThreadId: string): CodexLease<Carried> | null {
      const entry = kept.get(threadId);
      if (!entry || closing > 0 || !entry.session.connection.alive || entry.session.nativeThreadId !== nativeThreadId) return null;
      kept.delete(threadId);
      stopIdleClose(idleKey(threadId), entry.idleTimer);
      const { session } = entry;
      const loan = { session, invalidated: false };
      lent.set(threadId, loan);
      const give = () => { if (lent.get(threadId) === loan) lent.delete(threadId); };
      return {
        session,
        settled: entry.reread,
        get invalidated() { return loan.invalidated; },
        async release() {
          give();
          if (loan.invalidated) return;
          if (!keepEnabled() || !session.connection.alive || kept.has(threadId) || closing > 0) {
            await end(session);
            return;
          }
          place(threadId, session, Promise.resolve());
        },
        async discard(why) {
          give();
          loan.invalidated = true;
          appendNative(threadId, { dir: "out", source: "codex.session", msg: { close: why } });
          await endLoan(loan);
        },
      };
    },

    close,

    holdUntil(threadId: string, until: number | null): void {
      if (until === null || until <= Date.now() || (!kept.has(threadId) && !lent.has(threadId))) heldUntil.delete(threadId);
      else heldUntil.set(threadId, until);
      const entry = kept.get(threadId);
      if (entry) arm(threadId, entry);
    },

    /** The first termination attempt of every ending has settled, so a new process may load a native thread. A lent
     * process's retries are not waited for here: `closeAll` and the lease's `discard` wait for those. */
    async retired(): Promise<void> {
      await Promise.all(stopping);
    },

    async closeAll(why: string): Promise<void> {
      closing++;
      try {
        await Promise.all([...[...new Set([...kept.keys(), ...lent.keys()])].map((threadId) => close(threadId, why)), ...stopping, ...lentEndings]);
      } finally {
        closing--;
      }
    },

    has: (threadId: string): boolean => kept.has(threadId),
    pid: (threadId: string): number | undefined => kept.get(threadId)?.session.connection.child.pid,
  };
}
