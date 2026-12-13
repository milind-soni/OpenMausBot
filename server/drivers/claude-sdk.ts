// The official Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`), driving the person's own installed `claude`.
// Its bundled Claude Code binaries are never installed (pnpm-workspace.yaml): every query names the installed CLI as
// `pathToClaudeCodeExecutable` and is started through `spawnClaudeCodeProcess`, so OpenMausBot's own spawn (bot box,
// engine home, process group) applies. The packaged app loads the SDK from the native module tree outside ASAR,
// unmodified with its LICENSE.md (scripts/prepare-duckdb.mjs).
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import type { Options, Query, SDKMessage, SDKUserMessage, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

import { nativeRequire } from "../data/engine.ts";
import { killCliTree, spawnCli, type CliOwner, type CliSpawnOptions } from "../procs.ts";

export type { Options as ClaudeQueryOptions, Query as ClaudeQuery, SDKMessage, SDKUserMessage };
export type ClaudeSdkModule = typeof ClaudeSdk;

export const CLAUDE_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
/** A new session's title (the SDK's `title`). Without one the CLI names the session itself from each turn's message, a model
 * call of its own (`generate_session_title`, Claude Code 2.1.337), while OpenMausBot names its conversations already. */
export const CLAUDE_SESSION_TITLE = "OpenMausBot";

let loading: Promise<ClaudeSdkModule> | null = null;

/** The staged copy in the packaged app, else this checkout's node_modules. */
export function loadClaudeSdk(): Promise<ClaudeSdkModule> {
  loading ??= (async () => {
    let entry: string;
    try {
      entry = nativeRequire().resolve(CLAUDE_SDK_PACKAGE);
    } catch {
      entry = createRequire(import.meta.url).resolve(CLAUDE_SDK_PACKAGE);
    }
    return (await import(pathToFileURL(entry).href)) as ClaudeSdkModule;
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

const SCRIPT_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts"];

/** The SDK runs a script path through `node`/`bun` and passes it as the first argument; the CLI's own flags follow it.
 * Each `--flag=value` becomes `--flag value`, as OpenMausBot has always started the CLI (Claude Code's commander reads both
 * alike); a value that starts with "-" keeps the `=` form, the one it cannot misread as a flag. */
export function cliArgsFromSdk(spawn: Pick<SpawnOptions, "args">, executable: string): string[] {
  const at = SCRIPT_EXTENSIONS.some((extension) => executable.endsWith(extension)) ? spawn.args.indexOf(executable) : -1;
  return (at === -1 ? spawn.args : spawn.args.slice(at + 1)).flatMap((arg) => {
    const equals = arg.indexOf("=");
    if (!arg.startsWith("--") || equals < 3) return [arg];
    const value = arg.slice(equals + 1);
    return value.startsWith("-") ? [arg] : [arg.slice(0, equals), value];
  });
}

export type ClaudeChild = ChildProcessByStdio<Writable, Readable, Readable>;

/** `spawnClaudeCodeProcess` for one query: OpenMausBot's spawnCli with the SDK's argv and environment. */
export function claudeSpawner(input: {
  cli: string;
  executable: string;
  options: Omit<CliSpawnOptions, "env" | "cwd" | "stdio">;
  owner?: CliOwner;
  onSpawn?: (child: ClaudeChild) => void;
}): (spawn: SpawnOptions) => ClaudeChild {
  return (spawn) => {
    const child = spawnCli(input.cli, cliArgsFromSdk(spawn, input.executable), {
      ...input.options,
      cwd: spawn.cwd,
      env: spawn.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    }, input.owner);
    input.onSpawn?.(child);
    return child;
  };
}

/** Streaming input for a long-lived query: each pushed message is written to the CLI's stdin in order. */
export class ClaudeInput implements AsyncIterable<SDKUserMessage> {
  #queue: SDKUserMessage[] = [];
  #waiting: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  #ended = false;

  push(message: SDKUserMessage): boolean {
    if (this.#ended) return false;
    if (this.#waiting) {
      const resolve = this.#waiting;
      this.#waiting = null;
      resolve({ value: message, done: false });
    } else this.#queue.push(message);
    return true;
  }

  end(): void {
    this.#ended = true;
    this.#waiting?.({ value: undefined, done: true });
    this.#waiting = null;
  }

  get ended(): boolean {
    return this.#ended;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const message = this.#queue.shift();
        if (message) return Promise.resolve({ value: message, done: false });
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.#waiting = resolve; });
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

export interface ClaudeOnceResult {
  /** The CLI's `result` message, or null when it ended without one. */
  result: Record<string, unknown> | null;
  /** Every message the query yielded before its result. */
  messages: SDKMessage[];
  stderr: string;
  code: number | null;
  error?: string;
}

/**
 * One prompt as its own short-lived query: the background calls (titles, reviews), the keep-warm ping and the warm
 * summary. Never throws.
 * `timeoutMs` and `signal` stop the process tree.
 */
export async function runClaudeOnce(input: {
  cli: string;
  executable: string;
  prompt: string;
  options: Options;
  spawn: Omit<CliSpawnOptions, "env" | "cwd" | "stdio">;
  owner?: CliOwner;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  timedOut?: string;
  aborted?: string;
}): Promise<ClaudeOnceResult> {
  let sdk: ClaudeSdkModule;
  try {
    sdk = await loadClaudeSdk();
  } catch (error) {
    return { result: null, messages: [], stderr: "", code: null, error: `the Claude Agent SDK could not load: ${(error as Error).message}` };
  }
  let child: ClaudeChild | null = null;
  let stderr = "";
  let code: number | null = null;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  const abort = new AbortController();
  let failure: string | undefined;
  const stop = (why: string) => {
    failure ??= why;
    abort.abort();
    if (child) void killCliTree(child);
  };
  const timer = setTimeout(() => stop(input.timedOut ?? "timed out"), input.timeoutMs);
  timer.unref?.();
  const onAbort = () => stop(input.aborted ?? "aborted");
  if (input.signal?.aborted) onAbort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const messages: SDKMessage[] = [];
  let result: Record<string, unknown> | null = null;
  let size = 0;
  const prompt = new ClaudeInput();
  try {
    const q = withoutCanUseToolShadowedWarning(() => sdk.query({
      prompt,
      options: {
        ...input.options,
        abortController: abort,
        pathToClaudeCodeExecutable: input.executable,
        spawnClaudeCodeProcess: claudeSpawner({
          cli: input.cli, executable: input.executable, options: input.spawn, owner: input.owner,
          onSpawn: (spawned) => {
            child = spawned;
            spawned.once("close", (exit) => { code = exit; markClosed(); });
            spawned.once("error", () => markClosed());
            spawned.stderr.setEncoding("utf8");
            spawned.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
          },
        }),
      },
    }));
    prompt.push({ type: "user", message: { role: "user", content: input.prompt }, parent_tool_use_id: null });
    for await (const message of q) {
      size += JSON.stringify(message).length;
      if (input.maxOutputBytes !== undefined && size > input.maxOutputBytes) {
        stop("output exceeded the limit");
        break;
      }
      if (message.type === "result") {
        result = message as unknown as Record<string, unknown>;
        break;
      }
      messages.push(message);
    }
    prompt.end();
    q.close();
  } catch (error) {
    if (!failure && !result) failure = (error as Error).message;
  } finally {
    prompt.end();
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
  if (child && (child as ClaudeChild).exitCode === null) {
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3_000))]);
    if ((child as ClaudeChild).exitCode === null) void killCliTree(child);
  }
  return { result, messages, stderr, code, ...(failure && !result ? { error: failure } : {}) };
}

/** query() warns when canUseTool meets bypassPermissions or pre-allowed tools; a turn installs it in every mode on
 * purpose (questions work in Full access too). */
export function withoutCanUseToolShadowedWarning<T>(run: () => T): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options !== null && (options as { code?: unknown }).code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return;
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** A query whose prompt never yields: the CLI starts, answers `initialize` (account, models, commands) and sends no
 * request to Anthropic. The caller closes it. */
export function neverYields(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
        if (signal.aborted) resolve({ value: undefined, done: true });
        else signal.addEventListener("abort", () => resolve({ value: undefined, done: true }), { once: true });
      }),
    }),
  };
}

export type { Query };
