// One run of a routine's script, in a worker thread of its own (routine-script.ts starts it): a program that never
// yields, a regular expression that backtracks for hours or an allocation loop holds this thread only, and the server
// ends it at its limit. Each tool call is carried to the server's thread, which runs it through the bot's own doors.
import { parentPort } from "node:worker_threads";
import { Runtime, type Json } from "psychoscript";

import type { RoutineScriptJson } from "../shared/routines.ts";
import { scriptGlobals, type ScriptBindings, type ScriptTools } from "./routine-script-globals.ts";

/** What the server sends to start the run. */
export interface WorkerStart extends ScriptBindings {
  code: string;
  timeoutMs: number;
  resultBytes: number;
}

/** A tool call carried to the server, and its answer. */
export type WorkerCall = { call: number; tool: "app" | "shell" | "browser" | "fetch"; input: unknown; name?: string };
export type WorkerReply = { reply: number; ok: true; value: unknown } | { reply: number; ok: false; error: string };

/** Sent once the start reaches the thread, before the program runs: the run's limit is counted from `started`, the
 * process's monotonic clock (`process.hrtime.bigint()`, shared by its threads) at that moment. */
export type WorkerStarted = { started: bigint };

/** How the program ended, as plain data. */
export type WorkerEnd =
  | { end: "returned"; value: unknown; logs: string[] }
  | { end: "failed"; kind: string; message: string; line?: number; logs: string[] }
  | { end: "waiting"; logs: string[] }
  | { end: "thrown"; message: string };

const port = parentPort!;
let calls = 0;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

port.on("message", (message: WorkerStart | WorkerReply) => {
  if ("reply" in message) {
    const call = waiting.get(message.reply);
    waiting.delete(message.reply);
    if (!call) return;
    if (message.ok) call.resolve(message.value);
    else call.reject(new Error(message.error));
    return;
  }
  void run(message);
});

function ask(tool: WorkerCall["tool"], input: unknown, name?: string): Promise<unknown> {
  const call = ++calls;
  return new Promise((resolve, reject) => {
    waiting.set(call, { resolve, reject });
    port.postMessage({ call, tool, input, ...(name ? { name } : {}) } satisfies WorkerCall);
  });
}

/** The server's tools as the program's globals reach them; the server holds the signal that stops them. */
const carried: ScriptTools = {
  app: ({ signal: _signal, ...input }) => ask("app", input),
  shell: async ({ signal: _signal, ...input }) => await ask("shell", input) as { ok: boolean; output: string },
  browser: (name, args) => ask("browser", [...args], name),
  fetch: async ({ signal: _signal, ...input }) => await ask("fetch", input) as { status: number; headers: Record<string, string>; body: string },
};

async function run(start: WorkerStart): Promise<void> {
  port.postMessage({ started: process.hrtime.bigint() } satisfies WorkerStarted);
  const abort = new AbortController();
  const runtime = Runtime.make({
    limits: { timeoutMs: start.timeoutMs + 1_000, maxOutputBytes: start.resultBytes },
    globals: () => scriptGlobals({ uses: start.uses, tools: carried }, abort.signal),
  });
  const bindings: Record<string, RoutineScriptJson> = { state: start.state, now: start.now, runs: start.runs, args: start.args ?? null, event: start.event ?? null };
  let end: WorkerEnd;
  try {
    const outcome = await runtime.execute(start.code, { signal: abort.signal, bindings: { ...bindings, input: bindings } as Record<string, Json> });
    const logs = "logs" in outcome && Array.isArray(outcome.logs) ? outcome.logs.map(String) : [];
    if (outcome.ok === true) end = { end: "returned", value: outcome.value, logs };
    else if (outcome.ok === false) end = { end: "failed", kind: outcome.error.kind, message: outcome.error.message, ...(outcome.error.location ? { line: outcome.error.location.line } : {}), logs };
    else end = { end: "waiting", logs };
  } catch (error) {
    end = { end: "thrown", message: error instanceof Error ? error.message : String(error) };
  }
  port.postMessage(end);
}
