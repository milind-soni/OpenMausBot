// A routine's script: a JavaScript program run on each tick with no AI. It calls the bot's tools and returns nothing to
// stay quiet, or { state?, done?, send? }: `state` is kept for the next run, `done: true` ends the routine, and
// `send: { prompt }` starts one ordinary AI run of the routine. Programs run in psychoscript's confined VM, in a worker
// thread of their own (routine-script.worker.ts), and reach only the globals given there.
//
// Security invariant: the tools a program calls are read from its code when it is saved (scanScript), shown to the
// person, and only those are handed to a run (runScript). A program that names a tool the scan cannot list (`tools[x]`,
// `const t = tools`), asks the AI, or calls a routine-changing tool is refused when it is saved. A run never holds the
// server's thread: it ends at its limit whatever the program does, and its memory is capped.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { Runtime } from "psychoscript";

import type { RoutineScriptJson } from "../shared/routines.ts";
import { NEVER, NO_AI, type ScriptTools } from "./routine-script-globals.ts";
import type { WorkerCall, WorkerEnd, WorkerReply, WorkerStart } from "./routine-script.worker.ts";

export const SCRIPT_TIMEOUT_MS = 30_000;
export const SCRIPT_OUTPUT_BYTES = 32 * 1024;
export const SCRIPT_CODE_BYTES = 32 * 1024;
export const SCRIPT_STATE_BYTES = 64 * 1024;
export const SCRIPT_ARGS_BYTES = 8 * 1024;
/** The most of a send's text the woken run is given. */
export const SEND_CHARS = 8_000;
/** The tools one script may list. */
export const SCRIPT_USES_MAX = 100;
/** The memory a run's thread may use. */
export const SCRIPT_MEMORY_MB = 128;
/** A command a script runs is stopped before the script's own limit. */
export const SHELL_TIMEOUT_MS = 25_000;
/** What the program's thread may hand back, console lines and the returned value together; each is then held to its own
 * limit here (32 KB of output, 64 KB of state), so one long console line is cut, not lost. */
const RESULT_BYTES = 1024 * 1024;

export { SCRIPT_API } from "./routine-script-api.ts";
export { BROWSER_FUNCTIONS, type BrowserStep, type ScriptTools } from "./routine-script-globals.ts";

const FAMILIES = new Set(["app", "shell", "browser"]);
const ROUTINE_TOOLS = new Set(["trigger", "trigger_info", "delete_trigger", "schedule_routine", "manage_routine"]);
const NO_ROUTINES = "A routine script cannot create, change, pause or delete routines.";
const NAMED = "Call tools by name, as tools.app(...), tools.shell(...) or tools.browser.open(...), so the ones it uses can be listed for approval.";

/** A script as a person or a bot gives it, before it is checked (routine-input.ts). */
export interface RoutineScriptInput { code: string; args?: unknown }

export type ScriptScan = { ok: true; uses: string[] } | { ok: false; error: string };

type Node = { type: string; [key: string]: unknown };
const isNode = (value: unknown): value is Node => Boolean(value) && typeof value === "object" && typeof (value as { type?: unknown }).type === "string";
const literal = (node: unknown): string | undefined => {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions) && node.expressions.length === 0) {
    const quasi = (node.quasis as Array<{ value?: { cooked?: string } }>)[0];
    return quasi?.value?.cooked;
  }
  return undefined;
};
const propertyName = (member: Node): string | undefined =>
  member.computed ? literal(member.property) : isNode(member.property) && member.property.type === "Identifier" ? String(member.property.name) : undefined;

function walk(node: Node, parent: Node | null, visit: (node: Node, parent: Node | null) => void): void {
  visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "range") continue;
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walk(item, node, visit);
    } else if (isNode(value)) walk(value, node, visit);
  }
}

const compiler = Runtime.make();

/** The tools a program uses, as the person approves them: `app:<slug>` (or `app:*` when the app is not written out),
 * `shell`, `browser` and `fetch`. Or why the program can't be a routine's script. */
export function scanScript(code: string): ScriptScan {
  if (!code.trim()) return { ok: false, error: "The script is empty." };
  if (Buffer.byteLength(code) > SCRIPT_CODE_BYTES) return { ok: false, error: `A script holds at most ${SCRIPT_CODE_BYTES / 1024} KB of code.` };
  const compiled = compiler.compile(code);
  if (!compiled.ok) return { ok: false, error: `The script does not parse: ${compiled.error.message}` };
  const globals = new Set(compiled.value.globals);
  if ([...NEVER].some((name) => globals.has(name))) return { ok: false, error: NO_AI };
  const uses = new Set<string>();
  if (globals.has("fetch")) uses.add("fetch");
  let problem: string | undefined;
  if (globals.has("tools")) {
    const root = compiled.value.ast as unknown as Node;
    walk(root, null, (node, parent) => {
      if (problem || node.type !== "Identifier" || node.name !== "tools") return;
      if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) return;
      if (parent?.type === "Property" && parent.key === node && !parent.computed) return;
      problem = toolUse(node, parent, root, uses);
    });
  }
  if (problem) return { ok: false, error: problem };
  if (uses.size > SCRIPT_USES_MAX) return { ok: false, error: `A script uses at most ${SCRIPT_USES_MAX} tools; this one names ${uses.size}.` };
  return { ok: true, uses: [...uses].sort() };
}

/** Adds the tool `tools.<family>` names at `parent` to `uses`, or says why the program can't name it that way. */
function toolUse(node: Node, parent: Node | null, root: Node, uses: Set<string>): string | undefined {
  if (parent?.type !== "MemberExpression" || parent.object !== node) return NAMED;
  const family = propertyName(parent);
  if (!family || !FAMILIES.has(family)) return family ? `tools.${family} is not a tool a routine script has. ${NAMED}` : NAMED;
  if (family === "shell" || family === "browser") {
    uses.add(family);
    return undefined;
  }
  const call = findCall(parent, root);
  const first = call ? literal(call.arguments[0]) : undefined;
  const tool = call ? literal(call.arguments[1]) : undefined;
  if (tool && ROUTINE_TOOLS.has(tool.toLowerCase())) return NO_ROUTINES;
  uses.add(`${family}:${first ? first.toLowerCase() : "*"}`);
  return undefined;
}

/** The call whose callee is `member`, if the program calls it right there. */
function findCall(member: Node, root: Node): (Node & { arguments: unknown[] }) | undefined {
  let found: (Node & { arguments: unknown[] }) | undefined;
  walk(root, null, (node) => {
    if (!found && node.type === "CallExpression" && node.callee === member) found = node as Node & { arguments: unknown[] };
  });
  return found;
}

export const scriptSha256 = (code: string): string => createHash("sha256").update(code).digest("hex");

/** A JSON value within `bytes`, or why not. */
export function jsonWithin(value: unknown, bytes: number, what: string): { ok: true; value: RoutineScriptJson } | { ok: false; error: string } {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) return { ok: false, error: `${what} must be JSON.` };
  if (Buffer.byteLength(text) > bytes) return { ok: false, error: `${what} holds at most ${bytes / 1024} KB.` };
  return { ok: true, value: JSON.parse(text) as RoutineScriptJson };
}

export interface ScriptInput {
  code: string;
  args?: RoutineScriptJson;
  uses: readonly string[];
  state: RoutineScriptJson | null;
  now: number;
  runs: number;
  tools: ScriptTools;
  timeoutMs?: number;
}

export type ScriptOutcome =
  | { ok: true; state?: RoutineScriptJson; done?: true; send?: { prompt: string }; output?: string }
  | { ok: false; error: string; output?: string };

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** Output cut to the 32 KB a run keeps, on a character boundary. */
export function boundedOutput(value: string): string {
  if (Buffer.byteLength(value) <= SCRIPT_OUTPUT_BYTES) return value;
  return `${Buffer.from(value, "utf8").subarray(0, SCRIPT_OUTPUT_BYTES - 4).toString("utf8").replace(/�$/u, "")}…`;
}

/** What a program returned, as the contract reads it; an error string for anything else. */
export function readResult(value: unknown): Exclude<ScriptOutcome, { ok: false }> | string {
  if (value === null || value === undefined) return { ok: true };
  if (typeof value !== "object" || Array.isArray(value)) return "A routine script must return nothing or { state?, done?, send? }.";
  const result = value as Record<string, unknown>;
  const extra = Object.keys(result).find((key) => !["state", "done", "send"].includes(key));
  if (extra) return `A routine script returns only state, done and send; it returned ${extra}.`;
  const out: Exclude<ScriptOutcome, { ok: false }> = { ok: true };
  if (result.state !== undefined) {
    const state = jsonWithin(result.state, SCRIPT_STATE_BYTES, "state");
    if (!state.ok) return state.error;
    out.state = state.value;
  }
  if (result.done !== undefined && typeof result.done !== "boolean") return "done must be true or false.";
  if (result.done === true) out.done = true;
  if (result.send !== undefined && result.send !== null) {
    const send = record(result.send);
    const extraSend = Object.keys(send).find((key) => key !== "prompt");
    if (extraSend) return `send takes only prompt; it had ${extraSend}.`;
    const prompt = text(send.prompt)?.trim();
    if (!prompt) return "send needs a prompt: the text the bot is woken with.";
    out.send = { prompt: prompt.length > SEND_CHARS ? `${prompt.slice(0, SEND_CHARS)}… (${prompt.length - SEND_CHARS} more characters)` : prompt };
  }
  return out;
}

const outOfTime = (ms: number) => `The script ran out of time (${ms / 1000} s).`;
const TOO_MUCH_MEMORY = `The script used more than the ${SCRIPT_MEMORY_MB} MB of memory a routine script may use.`;

/** The worker's file: the source beside this one, or the bundle's built copy. */
function workerFile(): URL {
  const source = new URL("./routine-script.worker.ts", import.meta.url);
  return existsSync(source) ? source : new URL("./routine-script.worker.js", import.meta.url);
}

/** One tool call the program made, run here on the server's thread through the bot's own doors. */
async function runCall(tools: ScriptTools, call: WorkerCall, signal: AbortSignal): Promise<unknown> {
  const input = record(call.input);
  if (call.tool === "app") return tools.app({ ...(input as { app: string; tool: string; args: Record<string, unknown>; account?: string }), signal });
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

/** Runs a program once, in a thread of its own. It never takes longer than its limit, whatever the program does or a
 * tool it called ignores the stop, and never holds the server's thread. */
export async function runScript(input: ScriptInput): Promise<ScriptOutcome> {
  const timeoutMs = input.timeoutMs ?? SCRIPT_TIMEOUT_MS;
  const abort = new AbortController();
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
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
    running.on("message", (message: WorkerCall | WorkerEnd) => {
      if ("end" in message) return resolve(outcomeOf(message, timeoutMs));
      runCall(input.tools, message, abort.signal).then(
        (value) => ({ reply: message.call, ok: true as const, value }),
        (error: unknown) => ({ reply: message.call, ok: false as const, error: error instanceof Error ? error.message : String(error) }),
      ).then((reply: WorkerReply) => {
        if (!abort.signal.aborted) running.postMessage(reply);
      }).catch(() => {});
    });
    running.on("error", (error: Error & { code?: string }) => resolve({ ok: false, error: error.code === "ERR_WORKER_OUT_OF_MEMORY" ? TOO_MUCH_MEMORY : `The script could not run: ${error.message}` }));
    running.on("exit", () => resolve({ ok: false, error: "The script could not run: its thread stopped." }));
    running.postMessage({ code: input.code, ...(input.args === undefined ? {} : { args: input.args }), uses: [...input.uses], state: input.state, now: input.now, runs: input.runs, timeoutMs, resultBytes: RESULT_BYTES } satisfies WorkerStart);
  });
  const outcome = await ended;
  clearTimeout(timer);
  abort.abort();
  void worker?.terminate();
  try {
    input.tools.close?.();
  } catch {
    // The run ended either way.
  }
  return outcome;
}
