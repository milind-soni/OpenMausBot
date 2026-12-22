// Runs one routine script in a worker thread of its own (routine-script.worker.ts). Security invariant: the server's
// thread never runs the program and never waits on it past its limit. Each run's memory (the heap and the typed arrays
// outside it) is capped, a run has at most 8 tool calls going at once and 500 in all, every call is checked here again
// against the tools the person approved (the slug that really runs, and for an app the toolkit that slug belongs to by
// the connected apps' list), and at most 4 scripts run at once across all routines, 3 of one bot's: the others wait
// for a turn, which always comes since every run ends at its own limit.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { appRefusal } from "./routine-script-globals.ts";
import { boundedOutput, readResult, SCRIPT_MEMORY_MB, SCRIPT_TIMEOUT_MS, type ScriptInput, type ScriptOutcome, type ScriptTools } from "./routine-script.ts";
import type { WorkerCall, WorkerEnd, WorkerReply, WorkerStart, WorkerStarted } from "./routine-script.worker.ts";
import { appFrame } from "./skill-burger/executors.ts";

/** Tool calls one run may have going at once; later ones wait for one to end. */
export const SCRIPT_CALLS_AT_ONCE = 8;
/** Tool calls one run may make in all. */
export const SCRIPT_CALLS_PER_RUN = 500;
/** Scripts that may run at once across all routines. */
export const SCRIPTS_AT_ONCE = 4;
/** Scripts one bot may run at once, so another bot's script always finds a turn. */
export const SCRIPTS_PER_BOT = 3;
/** What the program's thread may hand back, console lines and the returned value together; each is then held to its own
 * limit (32 KB of output, 64 KB of state), so one long console line is cut, not lost. */
const RESULT_BYTES = 1024 * 1024;
const MEMORY_BYTES = SCRIPT_MEMORY_MB * 1024 * 1024;
const MEMORY_CHECK_MS = 100;

const outOfTime = (ms: number) => `The script ran out of time (${ms / 1000} s).`;
const THREAD_START_MS = 30_000;
const NOT_STARTED = `The script could not run: its thread did not start within ${THREAD_START_MS / 1000} s.`;
const TOO_MUCH_MEMORY = `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.`;
const TOO_MANY_CALLS = `A routine script makes at most ${SCRIPT_CALLS_PER_RUN} tool calls in one run.`;

let scriptsRunning = 0;
const runningFor = new Map<string, number>();
const waitingForTurn: Array<{ owner: string; start: () => void }> = [];

const mayStart = (owner: string) => scriptsRunning < SCRIPTS_AT_ONCE && (runningFor.get(owner) ?? 0) < SCRIPTS_PER_BOT;

function begin(owner: string): () => void {
  scriptsRunning++;
  runningFor.set(owner, (runningFor.get(owner) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scriptsRunning--;
    const left = (runningFor.get(owner) ?? 1) - 1;
    if (left > 0) runningFor.set(owner, left);
    else runningFor.delete(owner);
    // The first ones waiting that may start now, in the order they came; one whose bot holds its share waits on.
    for (let at = 0; at < waitingForTurn.length && scriptsRunning < SCRIPTS_AT_ONCE;) {
      const next = waitingForTurn[at]!;
      if (!mayStart(next.owner)) { at++; continue; }
      waitingForTurn.splice(at, 1);
      next.start();
    }
  };
}

/** A turn among the scripts that run at once; call the release once done. Not getting one at once is no failure: the
 * script waits, however long the runs ahead of it take, and its routine keeps its state. */
function turn(owner: string): Promise<() => void> {
  if (mayStart(owner)) return Promise.resolve(begin(owner));
  return new Promise((resolve) => waitingForTurn.push({ owner, start: () => resolve(begin(owner)) }));
}

/** The worker's file: the source beside this one, or the bundle's built copy. */
function workerFile(): URL {
  const source = new URL("./routine-script.worker.ts", import.meta.url);
  return existsSync(source) ? source : new URL("./routine-script.worker.js", import.meta.url);
}

type AppInput = { app: string; tool: string; args: Record<string, unknown>; account?: string; timeoutMs?: number };
type FetchInput = { url: string; method: string; headers: Record<string, string>; body?: string; timeoutMs?: number };

/** The largest delay AbortSignal.timeout schedules; bigger values wrap and fire at once. */
const MAX_CALL_TIMEOUT_MS = 2_147_483_647;

const callTimeoutMs = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.max(1, Math.floor(value)), MAX_CALL_TIMEOUT_MS);
};

type CallDeadline = { own: AbortSignal; limit: AbortSignal; timedOut: Error };

/** A call's own deadline, on top of the run's stop: at it the call's signal aborts and the program is told the call
 * timed out, while the run goes on; the run's remaining time still bounds the call. Made when the queue takes the
 * call, so the wait behind other calls counts against it. */
function callDeadline(label: string, timeoutMs: number | undefined, signal: AbortSignal): CallDeadline | undefined {
  if (timeoutMs === undefined) return undefined;
  const own = AbortSignal.timeout(timeoutMs);
  return { own, limit: AbortSignal.any([signal, own]), timedOut: new Error(`${label} timed out after ${timeoutMs} ms`) };
}

function deadlineRun(deadline: CallDeadline, run: (signal: AbortSignal) => Promise<unknown>): Promise<unknown> {
  if (deadline.own.aborted) return Promise.reject(deadline.timedOut);
  return new Promise((resolve, reject) => {
    const done = () => deadline.limit.removeEventListener("abort", onAbort);
    const onAbort = () => {
      done();
      reject(deadline.own.aborted ? deadline.timedOut : deadline.limit.reason);
    };
    deadline.limit.addEventListener("abort", onAbort, { once: true });
    run(deadline.limit).then(
      (value) => { done(); resolve(value); },
      (error: unknown) => { done(); reject(error); },
    );
  });
}

function slugThatRuns(tool: string): string {
  try {
    return appFrame(tool, {}, undefined, 0).slug;
  } catch {
    return tool;
  }
}

/** Why the call may not run, checked here on the server's thread whatever the program's thread let through; `known`,
 * the connected apps' toolkits, tells which app a slug belongs to. */
export function callRefusal(uses: ReadonlySet<string>, call: Pick<WorkerCall, "tool" | "input">, known: readonly string[] = []): string | null {
  if (call.tool === "app") {
    const input = (call.input ?? {}) as Partial<AppInput>;
    if (typeof input.app !== "string" || typeof input.tool !== "string") return "tools.app needs the app and the tool.";
    // The slug that really runs: a plain tool's name (gmail.search_emails) becomes its connected-app slug.
    return appRefusal(uses, input.app, input.tool, known) ?? appRefusal(uses, input.app, slugThatRuns(input.tool), known);
  }
  return uses.has(call.tool) ? null : `This script was approved without ${call.tool}.`;
}

/** One tool call the program made, run here on the server's thread through the bot's own doors. An app call is checked
 * first against the connected apps' toolkits (`toolkits`), so approving zoho never lets ZOHO_MAIL_* run. */
async function runCall(tools: ScriptTools, call: WorkerCall, signal: AbortSignal, deadline: CallDeadline | undefined, uses: ReadonlySet<string>, toolkits: () => Promise<readonly string[]>): Promise<unknown> {
  const input = (call.input ?? {}) as Record<string, unknown>;
  if (call.tool === "app") {
    const run = async (limit: AbortSignal) => {
      /* Discovery is the call's own wait: it sits inside the deadline so a stalled read can't hold the run, and a
       * read that outlives the deadline never reaches the app's host. */
      const known = await toolkits().catch((error: unknown) => {
        throw new Error(`Could not tell which app ${String(input.tool)} belongs to: ${error instanceof Error ? error.message : String(error)}`);
      });
      const refused = callRefusal(uses, call, known);
      if (refused) throw new Error(refused);
      limit.throwIfAborted();
      return tools.app({ ...(input as AppInput), signal: limit });
    };
    return deadline ? deadlineRun(deadline, run) : run(signal);
  }
  if (call.tool === "shell") return tools.shell({ ...(input as { command: string; cwd?: string; where?: "vm" }), signal });
  if (call.tool === "fetch") {
    const run = (limit: AbortSignal) => tools.fetch({ ...(input as FetchInput), signal: limit });
    return deadline ? deadlineRun(deadline, run) : run(signal);
  }
  return tools.browser(call.name ?? "", Array.isArray(call.input) ? call.input : [], signal);
}

/** How the worker's end reads as the run's outcome. */
function outcomeOf(end: WorkerEnd, timeoutMs: number): ScriptOutcome {
  if (end.end === "thrown") return { ok: false, error: `The script could not run: ${end.message}` };
  const logs = end.logs.length ? boundedOutput(end.logs.join("\n")) : undefined;
  const withLogs = logs ? { output: logs } : {};
  if (end.end === "returned") {
    const read = readResult(end.value);
    return typeof read === "string" ? { ok: false, error: read, ...withLogs } : { ...read, ...withLogs };
  }
  if (end.end === "failed") {
    const where = end.line ? ` (line ${end.line})` : "";
    const message = end.kind === "TimeoutExceeded" ? outOfTime(timeoutMs) : `${end.message.split("\n    at ")[0]!.replace(/^Error: /u, "")}${where}`;
    return { ok: false, error: message, ...withLogs };
  }
  return { ok: false, error: "The script stopped: it cannot wait outside a tool call.", ...withLogs };
}

/** The program's tool calls, run at most SCRIPT_CALLS_AT_ONCE at a time and SCRIPT_CALLS_PER_RUN in all. */
function callQueue(input: ScriptInput, worker: Worker, signal: AbortSignal) {
  const uses = new Set(input.uses);
  let known: Promise<readonly string[]> | undefined;
  const toolkits = () => (known ??= input.tools.toolkits ? input.tools.toolkits() : Promise.resolve([]));
  const queued: { call: WorkerCall; deadline?: CallDeadline; expire?: () => void }[] = [];
  /** Calls the program made and is still waiting on, by id; nothing the call carries is kept, so the hard-timeout
   * diagnostic names the tool family and the wait only — never a URL, arguments or a result. */
  const pending = new Map<number, { tool: WorkerCall["tool"]; at: number }>();
  let going = 0, made = 0, finished = 0;
  const answer = (reply: WorkerReply) => {
    if (signal.aborted) return;
    try {
      worker.postMessage(reply);
    } catch (error) {
      // A value that can't cross to the program's thread fails the call at once instead of leaving it waiting.
      const failed: WorkerReply = { reply: reply.reply, ok: false, error: `The tool's answer could not be handed to the script: ${error instanceof Error ? error.message : String(error)}` };
      try {
        worker.postMessage(failed);
      } catch {
        // The thread has ended.
      }
    }
  };
  const next = () => {
    while (going < SCRIPT_CALLS_AT_ONCE && queued.length && !signal.aborted) {
      const entry = queued.shift()!;
      const { call, deadline } = entry;
      if (deadline && entry.expire) deadline.own.removeEventListener("abort", entry.expire);
      going++;
      runCall(input.tools, call, signal, deadline, uses, toolkits).then(
        (value) => ({ reply: call.call, ok: true as const, value }),
        (error: unknown) => ({ reply: call.call, ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      ).then(answer).catch(() => {}).finally(() => {
        going--;
        pending.delete(call.call);
        finished++;
        next();
      });
    }
  };
  return {
    call(call: WorkerCall) {
      const refused = ++made > SCRIPT_CALLS_PER_RUN ? TOO_MANY_CALLS : callRefusal(uses, call);
      if (refused) {
        finished++;
        return answer({ reply: call.call, ok: false, error: refused });
      }
      pending.set(call.call, { tool: call.tool, at: Date.now() });
      const input = (call.input ?? {}) as Record<string, unknown>;
      const ms = call.tool === "app" || call.tool === "fetch" ? callTimeoutMs(input.timeoutMs) : undefined;
      const deadline = callDeadline(call.tool === "app" ? "tools.app" : "fetch", ms, signal);
      const entry: (typeof queued)[number] = { call };
      if (deadline) {
        entry.deadline = deadline;
        entry.expire = () => {
          const at = queued.indexOf(entry);
          if (at === -1) return;
          queued.splice(at, 1);
          pending.delete(call.call);
          finished++;
          answer({ reply: call.call, ok: false, error: deadline.timedOut.message });
          next();
        };
        deadline.own.addEventListener("abort", entry.expire, { once: true });
      }
      queued.push(entry);
      next();
    },
    /** The run ended: queued calls drop their deadline listeners and payloads, so nothing still queued keeps the
     *  run reachable through a far-future timeout signal. */
    drain() {
      for (const entry of queued) {
        if (entry.deadline && entry.expire) entry.deadline.own.removeEventListener("abort", entry.expire);
      }
      queued.length = 0;
    },
    /** What the program's calls were doing when the run's own limit hit, bounded to a few lines. */
    diagnostics(): string | undefined {
      if (finished === 0 && pending.size === 0) return undefined;
      const parts = [`tool calls: ${finished} finished`];
      if (pending.size) {
        const waiting = [...pending.values()].slice(0, 3).map(({ tool, at }) => `${tool} ${Date.now() - at} ms`);
        parts.push(`${pending.size} pending (${waiting.join(", ")}${pending.size > waiting.length ? ", …" : ""})`);
      }
      return parts.join(", ");
    },
  };
}

let unmeasured = false;

/** Said once: where the runtime can't measure one thread's memory, a run is held to the process's growth instead. */
function processGrowth(why: string): () => Promise<number> {
  if (!unmeasured) {
    unmeasured = true;
    console.warn(`[routines] a script's own memory can't be measured here (${why}), so a run is held to the server's memory growth while it runs instead`);
  }
  const start = process.memoryUsage.rss();
  return () => Promise.resolve(process.memoryUsage.rss() - start);
}

/** Ends the run when its thread holds more than the cap, typed arrays and other memory outside the heap included. Never
 * skipped: without worker.getHeapStatistics (it came in Node 24), or when it fails, the process's growth since the run
 * began is the measure, which counts every thread's, so a run beside another's large one may be the one stopped. A check
 * still going when the run ends or its thread exits fails ("Worker instance not running"): that says nothing about the
 * runtime, so it is let go. Exported for tests. */
export function watchMemory(worker: Worker, over: () => void): () => void {
  let measure = typeof worker.getHeapStatistics === "function"
    ? () => worker.getHeapStatistics().then((heap) => heap.used_heap_size + heap.external_memory)
    : processGrowth("no worker.getHeapStatistics");
  let checking = false, ended = false;
  worker.once("exit", () => {
    ended = true;
  });
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    measure().then((bytes) => {
      if (bytes > MEMORY_BYTES) over();
    }, (error: unknown) => {
      if (ended) return;
      measure = processGrowth(`worker.getHeapStatistics failed: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => {
      checking = false;
    });
  }, MEMORY_CHECK_MS);
  timer.unref?.();
  return () => {
    ended = true;
    clearInterval(timer);
  };
}

/** Runs a program once, in a thread of its own. It never takes longer than its limit once its thread is running,
 * whatever the program does or a tool it called ignores the stop, and never holds the server's thread. The thread's own
 * start is bounded apart, so a loaded host is not charged to the script. */
export async function runScript(input: ScriptInput): Promise<ScriptOutcome> {
  const timeoutMs = input.timeoutMs ?? SCRIPT_TIMEOUT_MS;
  const release = await turn(input.owner ?? "");
  const abort = new AbortController();
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWatching = () => {};
  let drainQueue: () => void = () => {};
  try {
    return await new Promise<ScriptOutcome>((settle) => {
      // A thread can hand over several messages at once; none is handled once the run has its outcome.
      let done = false;
      const resolve = (outcome: ScriptOutcome) => {
        done = true;
        settle(outcome);
      };
      let describe: () => string | undefined = () => undefined;
      let started = false;
      // Timers run before the poll phase that delivers a worker's messages, so a start already queued when this fires
      // is only seen on the next turn of the loop.
      timer = setTimeout(() => setImmediate(() => {
        if (!started) resolve({ ok: false, error: NOT_STARTED });
      }), THREAD_START_MS);
      const spawned = process.hrtime.bigint();
      const expire = () => {
        const output = describe();
        resolve({ ok: false, error: outOfTime(timeoutMs), ...(output === undefined ? {} : { output }) });
      };
      const startClock = (at: bigint) => {
        if (abort.signal.aborted) return;
        started = true;
        clearTimeout(timer);
        if (at - spawned > BigInt(THREAD_START_MS) * 1_000_000n) return resolve({ ok: false, error: NOT_STARTED });
        const left = timeoutMs - Number((process.hrtime.bigint() - at) / 1_000_000n);
        if (left <= 0) return expire();
        timer = setTimeout(expire, left);
      };
      try {
        // Not the parent's flags (no test loader or inspector port); its heap is capped.
        worker = new Worker(workerFile(), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: SCRIPT_MEMORY_MB, maxYoungGenerationSizeMb: 16 } });
        const running = worker;
        stopWatching = watchMemory(running, () => resolve({ ok: false, error: TOO_MUCH_MEMORY }));
        const queue = callQueue(input, running, abort.signal);
        describe = queue.diagnostics;
        drainQueue = queue.drain;
        running.on("message", (message: WorkerCall | WorkerEnd | WorkerStarted) => {
          if (done) return;
          if ("started" in message) startClock(message.started);
          else if ("end" in message) resolve(outcomeOf(message, timeoutMs));
          else queue.call(message);
        });
        running.on("error", (error: Error & { code?: string }) => resolve({ ok: false, error: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? TOO_MUCH_MEMORY : `The script could not run: ${error.message}` }));
        running.on("exit", () => resolve({ ok: false, error: "The script could not run: its thread stopped." }));
        running.postMessage({ code: input.code, ...(input.args === undefined ? {} : { args: input.args }), uses: [...input.uses], state: input.state, now: input.now, runs: input.runs, event: input.event, timeoutMs, resultBytes: RESULT_BYTES } satisfies WorkerStart);
      } catch (error) {
        resolve({ ok: false, error: `The script could not run: ${error instanceof Error ? error.message : String(error)}` });
      }
    });
  } finally {
    clearTimeout(timer);
    stopWatching();
    abort.abort();
    drainQueue();
    void worker?.terminate();
    // Whatever happened, the turn goes to the next one waiting.
    release();
    try {
      input.tools.close?.();
    } catch {
      // The run ended either way.
    }
  }
}
