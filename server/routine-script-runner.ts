// Runs one routine script in a worker thread of its own (routine-script.worker.ts). Security invariant: the server's
// thread never runs the program and never waits on it past its limit. Each run's memory (the heap and the typed arrays
// outside it) is capped, a run has at most 8 tool calls going at once and 500 in all, every call is checked here again
// against the tools the person approved (the slug that really runs, for an app), and at most 4 scripts run at once
// across all routines: the others wait for a turn within their own time limit.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import { appRefusal } from "./routine-script-globals.ts";
import { boundedOutput, readResult, SCRIPT_MEMORY_MB, SCRIPT_TIMEOUT_MS, type ScriptInput, type ScriptOutcome, type ScriptTools } from "./routine-script.ts";
import type { WorkerCall, WorkerEnd, WorkerReply, WorkerStart } from "./routine-script.worker.ts";
import { appFrame } from "./skill-burger/executors.ts";

/** Tool calls one run may have going at once; later ones wait for one to end. */
export const SCRIPT_CALLS_AT_ONCE = 8;
/** Tool calls one run may make in all. */
export const SCRIPT_CALLS_PER_RUN = 500;
/** Scripts that may run at once across all routines. */
export const SCRIPTS_AT_ONCE = 4;
/** What the program's thread may hand back, console lines and the returned value together; each is then held to its own
 * limit (32 KB of output, 64 KB of state), so one long console line is cut, not lost. */
const RESULT_BYTES = 1024 * 1024;
const MEMORY_BYTES = SCRIPT_MEMORY_MB * 1024 * 1024;
const MEMORY_CHECK_MS = 100;

const outOfTime = (ms: number) => `The script ran out of time (${ms / 1000} s).`;
const TOO_MUCH_MEMORY = `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.`;
const NO_TURN = "Too many automation scripts were running at once, so this one did not get a turn in time. It runs again at its next check.";
const TOO_MANY_CALLS = `A routine script makes at most ${SCRIPT_CALLS_PER_RUN} tool calls in one run.`;

let scriptsRunning = 0;
const waitingForTurn: Array<() => void> = [];

/** A turn among the scripts that run at once, or null when none came within `ms`; call the release once done. */
function turn(ms: number): Promise<(() => void) | null> {
  const release = () => {
    scriptsRunning--;
    waitingForTurn.shift()?.();
  };
  if (scriptsRunning < SCRIPTS_AT_ONCE) {
    scriptsRunning++;
    return Promise.resolve(release);
  }
  return new Promise((resolve) => {
    const start = () => {
      clearTimeout(timer);
      scriptsRunning++;
      resolve(release);
    };
    const timer = setTimeout(() => {
      const at = waitingForTurn.indexOf(start);
      if (at >= 0) waitingForTurn.splice(at, 1);
      resolve(null);
    }, ms);
    waitingForTurn.push(start);
  });
}

/** The worker's file: the source beside this one, or the bundle's built copy. */
function workerFile(): URL {
  const source = new URL("./routine-script.worker.ts", import.meta.url);
  return existsSync(source) ? source : new URL("./routine-script.worker.js", import.meta.url);
}

type AppInput = { app: string; tool: string; args: Record<string, unknown>; account?: string };

function slugThatRuns(tool: string): string {
  try {
    return appFrame(tool, {}, undefined, 0).slug;
  } catch {
    return tool;
  }
}

/** Why the call may not run, checked here on the server's thread whatever the program's thread let through. */
export function callRefusal(uses: ReadonlySet<string>, call: Pick<WorkerCall, "tool" | "input">): string | null {
  if (call.tool === "app") {
    const input = (call.input ?? {}) as Partial<AppInput>;
    if (typeof input.app !== "string" || typeof input.tool !== "string") return "tools.app needs the app and the tool.";
    // The slug that really runs: a plain tool's name (gmail.search_emails) becomes its connected-app slug.
    const runs = slugThatRuns(input.tool);
    return appRefusal(uses, input.app, runs);
  }
  return uses.has(call.tool) ? null : `This script was approved without ${call.tool}.`;
}

/** One tool call the program made, run here on the server's thread through the bot's own doors. */
async function runCall(tools: ScriptTools, call: WorkerCall, signal: AbortSignal): Promise<unknown> {
  const input = (call.input ?? {}) as Record<string, unknown>;
  if (call.tool === "app") return tools.app({ ...(input as AppInput), signal });
  if (call.tool === "shell") return tools.shell({ ...(input as { command: string; cwd?: string; where?: "vm" }), signal });
  if (call.tool === "fetch") return tools.fetch({ ...(input as { url: string; method: string; headers: Record<string, string>; body?: string }), signal });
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
  const queued: WorkerCall[] = [];
  let going = 0, made = 0;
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
      const call = queued.shift()!;
      going++;
      runCall(input.tools, call, signal).then(
        (value) => ({ reply: call.call, ok: true as const, value }),
        (error: unknown) => ({ reply: call.call, ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      ).then(answer).catch(() => {}).finally(() => {
        going--;
        next();
      });
    }
  };
  return (call: WorkerCall) => {
    const refused = ++made > SCRIPT_CALLS_PER_RUN ? TOO_MANY_CALLS : callRefusal(uses, call);
    if (refused) return answer({ reply: call.call, ok: false, error: refused });
    queued.push(call);
    next();
  };
}

/** Ends the run when its thread holds more than the cap, typed arrays and other memory outside the heap included. */
function watchMemory(worker: Worker, over: () => void): () => void {
  if (typeof worker.getHeapStatistics !== "function") return () => {};
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    worker.getHeapStatistics().then((heap) => {
      if (heap.used_heap_size + heap.external_memory > MEMORY_BYTES) over();
    }, () => {}).finally(() => {
      checking = false;
    });
  }, MEMORY_CHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Runs a program once, in a thread of its own. It never takes longer than its limit, whatever the program does or a
 * tool it called ignores the stop, and never holds the server's thread. */
export async function runScript(input: ScriptInput): Promise<ScriptOutcome> {
  const timeoutMs = input.timeoutMs ?? SCRIPT_TIMEOUT_MS;
  const release = await turn(timeoutMs);
  if (!release) return { ok: false, error: NO_TURN };
  const abort = new AbortController();
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWatching = () => {};
  const ended = new Promise<ScriptOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: outOfTime(timeoutMs) }), timeoutMs);
    try {
      // Not the parent's flags (no test loader or inspector port); its heap is capped.
      worker = new Worker(workerFile(), { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: SCRIPT_MEMORY_MB, maxYoungGenerationSizeMb: 16 } });
    } catch (error) {
      resolve({ ok: false, error: `The script could not run: ${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    const running = worker;
    stopWatching = watchMemory(running, () => resolve({ ok: false, error: TOO_MUCH_MEMORY }));
    const call = callQueue(input, running, abort.signal);
    running.on("message", (message: WorkerCall | WorkerEnd) => ("end" in message ? resolve(outcomeOf(message, timeoutMs)) : call(message)));
    running.on("error", (error: Error & { code?: string }) => resolve({ ok: false, error: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? TOO_MUCH_MEMORY : `The script could not run: ${error.message}` }));
    running.on("exit", () => resolve({ ok: false, error: "The script could not run: its thread stopped." }));
    running.postMessage({ code: input.code, ...(input.args === undefined ? {} : { args: input.args }), uses: [...input.uses], state: input.state, now: input.now, runs: input.runs, timeoutMs, resultBytes: RESULT_BYTES } satisfies WorkerStart);
  });
  const outcome = await ended;
  clearTimeout(timer);
  stopWatching();
  abort.abort();
  void worker?.terminate();
  release();
  try {
    input.tools.close?.();
  } catch {
    // The run ended either way.
  }
  return outcome;
}
