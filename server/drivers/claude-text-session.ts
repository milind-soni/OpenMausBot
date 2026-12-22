import type { TextGenerationUsage, TextSession, TextSessionAsk } from "../contracts.ts";
import { killCliTree, type CliOwner, type CliSpawnOptions } from "../procs.ts";
import { ClaudeInput, claudeSpawner, loadClaudeSdk, withoutCanUseToolShadowedWarning, type ClaudeChild, type ClaudeQuery, type ClaudeQueryOptions } from "./claude-sdk.ts";

export interface ClaudeTextLaunch {
  cli: string;
  executable: string;
  options: ClaudeQueryOptions;
  spawn: Omit<CliSpawnOptions, "env" | "cwd" | "stdio">;
  owner?: CliOwner;
  /** Removes whatever the launch made (its empty working folder). */
  dispose?: () => void;
}

/** An interrupted answer ends with its own `result`; a CLI that sends none this long after the interrupt is stuck. */
const INTERRUPT_GRACE_MS = 2_000;
const ASK_TIMEOUT_MS = 60_000;

type Pending = {
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  onDelta?: (text: string) => void;
  text: string;
  stopped?: Error;
};

/** `promise`, or a rejection with the signal's reason once `signal` aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** One long-lived `claude` process with no tools, fed a message per `ask`. `launch` runs once, at the first ask. */
export function openClaudeTextSession(input: { launch: () => Promise<ClaudeTextLaunch>; model: string; onUsage?: (usage: TextGenerationUsage) => void }): TextSession {
  const prompt = new ClaudeInput();
  let closed = false;
  let child: ClaudeChild | null = null;
  let query: ClaudeQuery | null = null;
  let launched: ClaudeTextLaunch | null = null;
  let pending: Pending | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let starting: Promise<void> | null = null;
  let billed = 0;

  const fail = (error: Error) => {
    const waiting = pending;
    pending = null;
    waiting?.reject(waiting.stopped ?? error);
  };

  const shut = (why: string) => {
    if (closed) return;
    closed = true;
    prompt.end();
    try { query?.close(); } catch {}
    if (child && child.exitCode === null) void killCliTree(child);
    try { launched?.dispose?.(); } catch {}
    fail(new Error(why));
  };

  const settle = (result: Record<string, unknown>) => {
    const usage = result.usage as Record<string, unknown> | undefined;
    const total = count(result.total_cost_usd);
    const cachedInput = count(usage?.cache_read_input_tokens);
    const inputs = [count(usage?.input_tokens), cachedInput, count(usage?.cache_creation_input_tokens)].filter((value): value is number => value !== undefined);
    input.onUsage?.({
      model: input.model,
      input: inputs.length ? inputs.reduce((sum, value) => sum + value, 0) : undefined,
      output: count(usage?.output_tokens),
      cachedInput,
      // A long-lived query reports its running total.
      costUsd: total === undefined ? undefined : Math.max(0, total - billed),
    });
    if (total !== undefined) billed = total;
    const waiting = pending;
    pending = null;
    if (!waiting) return;
    if (waiting.stopped) return waiting.reject(waiting.stopped);
    if (result.is_error === true) return waiting.reject(new Error(typeof result.result === "string" && result.result.trim() ? result.result : "Claude text session failed"));
    waiting.resolve((typeof result.result === "string" && result.result.trim() ? result.result : waiting.text).trim());
  };

  const read = async (running: ClaudeQuery) => {
    try {
      for await (const message of running) {
        if (message.type === "stream_event") {
          const event = message.event as { type?: string; delta?: { type?: string; text?: string } };
          if (message.parent_tool_use_id == null && event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text && pending && !pending.stopped) {
            pending.text += event.delta.text;
            pending.onDelta?.(event.delta.text);
          }
        } else if (message.type === "result") settle(message as unknown as Record<string, unknown>);
      }
      shut("the Claude text session ended");
    } catch (error) {
      shut(error instanceof Error ? error.message : String(error));
    }
  };

  const start = () => starting ??= (async () => {
    const [sdk, launch] = await Promise.all([loadClaudeSdk(), input.launch()]);
    launched = launch;
    if (closed) {
      try { launch.dispose?.(); } catch {}
      throw new Error("the Claude text session is closed");
    }
    query = withoutCanUseToolShadowedWarning(() => sdk.query({
      prompt,
      options: {
        ...launch.options,
        includePartialMessages: true,
        pathToClaudeCodeExecutable: launch.executable,
        spawnClaudeCodeProcess: claudeSpawner({
          cli: launch.cli, executable: launch.executable, options: launch.spawn, owner: launch.owner,
          onSpawn: (spawned) => {
            child = spawned;
            spawned.stderr.resume();
            spawned.once("close", () => shut("the Claude text session ended"));
            spawned.once("error", (error) => shut(error.message));
          },
        }),
      },
    }));
    void read(query);
  })().catch((error: unknown) => {
    shut(error instanceof Error ? error.message : String(error));
    throw error;
  });

  const ask = async (text: string, options: TextSessionAsk = {}): Promise<string> => {
    if (closed) throw new Error("the Claude text session is closed");
    options.signal?.throwIfAborted();
    // A question given up meanwhile ends alone: the session goes on starting for the next one.
    await (options.signal ? untilAborted(start(), options.signal) : start());
    options.signal?.throwIfAborted();
    if (closed) throw new Error("the Claude text session is closed");
    return new Promise<string>((resolve, reject) => {
      const mine: Pending = { resolve, reject, onDelta: options.onDelta, text: "" };
      let grace: ReturnType<typeof setTimeout> | undefined;
      const stop = (error: Error) => {
        if (pending !== mine || mine.stopped) return;
        mine.stopped = error;
        void query?.interrupt().catch(() => {});
        grace = setTimeout(() => { if (pending === mine) shut("the Claude text session did not stop"); }, INTERRUPT_GRACE_MS);
        grace.unref?.();
      };
      const onAbort = () => stop(options.signal!.reason instanceof Error ? options.signal!.reason : new DOMException("aborted", "AbortError"));
      const timer = setTimeout(() => stop(new DOMException("the Claude text session timed out", "TimeoutError")), options.timeoutMs ?? ASK_TIMEOUT_MS);
      timer.unref?.();
      const done = () => {
        clearTimeout(timer);
        clearTimeout(grace);
        options.signal?.removeEventListener("abort", onAbort);
      };
      mine.resolve = (value) => { done(); resolve(value); };
      mine.reject = (error) => { done(); reject(error); };
      pending = mine;
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (!prompt.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null })) fail(new Error("the Claude text session is closed"));
    });
  };

  return {
    ask: (text, options) => {
      const next = chain.then(() => ask(text, options));
      chain = next.catch(() => {});
      return next;
    },
    get closed() { return closed; },
    close: () => shut("the Claude text session was closed"),
  };
}
