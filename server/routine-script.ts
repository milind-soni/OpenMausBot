// A routine's script: a JavaScript program run on each tick with no AI. It calls the bot's tools and returns nothing to
// stay quiet, or { state?, done?, send? }: `state` is kept for the next run, `done: true` ends the routine, and
// `send: { prompt }` starts one ordinary AI run of the routine. Programs run in psychoscript's confined VM and reach
// only the globals given here.
//
// Security invariant: the tools a program calls are read from its code when it is saved (scanScript), shown to the
// person, and only those are handed to a run (runScript). A program that names a tool the scan cannot list (`tools[x]`,
// `const t = tools`), asks the AI, or calls a routine-changing tool is refused when it is saved.
import { createHash } from "node:crypto";
import { Host, Runtime, type Json } from "psychoscript";

import type { RoutineScriptJson } from "../shared/routines.ts";

export const SCRIPT_TIMEOUT_MS = 30_000;
export const SCRIPT_OUTPUT_BYTES = 32 * 1024;
export const SCRIPT_CODE_BYTES = 32 * 1024;
export const SCRIPT_STATE_BYTES = 64 * 1024;
export const SCRIPT_ARGS_BYTES = 8 * 1024;
const SEND_CHARS = 20_000;
/** A command a script runs is stopped before the script's own limit. */
export const SHELL_TIMEOUT_MS = 25_000;

/** The script API, as the bot's trigger tool and the docs both give it. */
export const SCRIPT_API = [
  "A routine can carry a script: JavaScript run on each tick with no AI, so a check that usually finds nothing costs no AI tokens.",
  "It is the body of an async function. Globals: state (what the last run kept, null at first), now (epoch ms), runs (earlier runs), args (the routine's script_args), input = { state, now, runs, args }.",
  "Tools, each awaited: tools.app(app, tool, args, account?) calls a connected app's tool (a Composio slug such as GITHUB_LIST_WORKFLOW_RUNS) and returns its data;",
  "tools.shell(command, { cwd, where }) runs a command in the bot's box, or on its cloud computer with where: \"vm\", and returns { ok, output } or throws on a failure;",
  "tools.browser.open(url), .click(target), .fill(target, text), .text(target?), .snapshot(), .eval(js), .url(), .title(), .wait({ text, target, ms }) drive the bot's browser;",
  "fetch(url, { method, headers, body }) reaches http(s) addresses and returns { status, headers, text(), json() }.",
  "console.log lines show as the routine's last output. Limits: 30 s per run, 32 KB of code and of output, 64 KB of state.",
  "Return nothing to stay quiet; or { state } to keep JSON for the next run; { done: true } to end the routine; { send: { prompt } } to wake the bot once with that text after the routine's instructions. At most one send per run; a send held back (an AI run already going, or the day's AI runs used up) keeps neither state nor done, so the next run sends again.",
  "Call tools by name (tools.app, tools.shell, tools.browser.open, fetch): the tools a script uses are read from its code and shown to the person before it runs, and only those reach it. A script never asks the AI (no ask.ai, ask.decide or vm.job) and never changes routines.",
  "Example: const r = await tools.app(\"github\", \"GITHUB_LIST_WORKFLOW_RUNS_FOR_A_REPOSITORY\", { owner: \"acme\", repo: \"web\", per_page: 1 }); const run = r.workflow_runs?.[0]; if (!run || run.id === state?.seen || run.conclusion !== \"failure\") return { state: { seen: run?.id ?? state?.seen } }; return { state: { seen: run.id }, send: { prompt: `CI failed: ${run.html_url}` } };",
].join(" ");

const FAMILIES = new Set(["app", "shell", "browser"]);
const NEVER = new Set(["ask", "vm", "step"]);
const NO_AI = "A routine script never asks the AI (ask.ai, ask.decide, vm.job and step.* are for Script Skill Burgers): return { send: { prompt } } to wake the bot instead.";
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
    if (Array.isArray(value)) for (const item of value) { if (isNode(item)) walk(item, node, visit); }
    else if (isNode(value)) walk(value, node, visit);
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
  const never = [...NEVER].find((name) => globals.has(name));
  if (never) return { ok: false, error: NO_AI };
  const uses = new Set<string>();
  if (globals.has("fetch")) uses.add("fetch");
  let problem: string | undefined;
  if (globals.has("tools")) {
    walk(compiled.value.ast as unknown as Node, null, (node, parent) => {
      if (problem || node.type !== "Identifier" || node.name !== "tools") return;
      if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) return;
      if (parent?.type === "Property" && parent.key === node && !parent.computed) return;
      if (parent?.type !== "MemberExpression" || parent.object !== node) { problem = NAMED; return; }
      const family = propertyName(parent);
      if (!family || !FAMILIES.has(family)) { problem = family ? `tools.${family} is not a tool a routine script has. ${NAMED}` : NAMED; return; }
      if (family === "shell" || family === "browser") { uses.add(family); return; }
      const call = findCall(parent, compiled.value.ast as unknown as Node);
      const first = call ? literal(call.arguments[0]) : undefined;
      const tool = call ? literal(call.arguments[1]) : undefined;
      if (tool && ROUTINE_TOOLS.has(tool.toLowerCase())) { problem = NO_ROUTINES; return; }
      uses.add(`${family}:${first ? first.toLowerCase() : "*"}`);
    });
  }
  if (problem) return { ok: false, error: problem };
  return { ok: true, uses: [...uses].sort() };
}

/** The call whose callee is `member`, if the program calls it right there. */
function findCall(member: Node, root: Node): (Node & { arguments: unknown[] }) | undefined {
  let found: (Node & { arguments: unknown[] }) | undefined;
  walk(root, null, (node) => { if (!found && node.type === "CallExpression" && node.callee === member) found = node as Node & { arguments: unknown[] }; });
  return found;
}

export const scriptSha256 = (code: string): string => createHash("sha256").update(code).digest("hex");

/** A JSON value within `bytes`, or why not. */
export function jsonWithin(value: unknown, bytes: number, what: string): { ok: true; value: RoutineScriptJson } | { ok: false; error: string } {
  let text: string | undefined;
  try { text = JSON.stringify(value); } catch { text = undefined; }
  if (text === undefined) return { ok: false, error: `${what} must be JSON.` };
  if (Buffer.byteLength(text) > bytes) return { ok: false, error: `${what} holds at most ${bytes / 1024} KB.` };
  return { ok: true, value: JSON.parse(text) as RoutineScriptJson };
}

/** One browser function, as tools.browser.<name>(...args) calls it. */
export type BrowserStep = (name: string, args: readonly unknown[], signal: AbortSignal) => Promise<unknown>;
export const BROWSER_FUNCTIONS = ["open", "click", "fill", "type", "press", "select", "check", "hover", "scroll", "wait", "text", "snapshot", "eval", "back", "forward", "reload", "tabs", "tab", "url", "title"] as const;

/** What a run's tools reach: each call goes through the bot's own door (server/host/routine-script-tools.ts). */
export interface ScriptTools {
  app(input: { app: string; tool: string; args: Record<string, unknown>; account?: string; signal: AbortSignal }): Promise<unknown>;
  shell(input: { command: string; cwd?: string; where?: "vm"; signal: AbortSignal }): Promise<{ ok: boolean; output: string }>;
  browser: BrowserStep;
  fetch(input: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  /** Ends what the run opened (its capabilities). */
  close?(): void;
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

const failed = (error: unknown) => Host.fail("ToolFailed", error instanceof Error ? error.message : String(error));

/** The globals a run gets: only the tool families its scan listed, so a program never reaches more than was approved. */
function scriptGlobals(input: ScriptInput, signal: AbortSignal): Record<string, unknown> {
  const uses = new Set(input.uses);
  const allowed = (app: string) => uses.has("app:*") || uses.has(`app:${app.toLowerCase()}`);
  const tools: Record<string, unknown> = {};
  if ([...uses].some((use) => use.startsWith("app:"))) {
    tools.app = Host.fn(async ([app, tool, args, account]) => {
      const slug = text(app), name = text(tool);
      if (!slug || !name) throw Host.fail("ToolFailed", "tools.app needs the app and the tool, as tools.app(\"github\", \"GITHUB_LIST_REPOS\", { ... }).");
      if (!allowed(slug)) throw Host.fail("ToolFailed", `This script was approved without the app ${slug}.`);
      try { return await input.tools.app({ app: slug, tool: name, args: record(args), ...(text(account) ? { account: text(account)! } : {}), signal }) as Json; } catch (error) { throw failed(error); }
    }, { type: "async" });
  }
  if (uses.has("shell")) {
    tools.shell = Host.fn(async ([command, options]) => {
      const line = text(command);
      if (!line?.trim()) throw Host.fail("ToolFailed", "tools.shell needs a command.");
      const opts = record(options);
      let result: { ok: boolean; output: string };
      try { result = await input.tools.shell({ command: line, ...(text(opts.cwd) ? { cwd: text(opts.cwd)! } : {}), ...(opts.where === "vm" ? { where: "vm" as const } : {}), signal }); } catch (error) { throw failed(error); }
      if (!result.ok) throw Host.fail("ToolFailed", result.output || "the command failed");
      return result as unknown as Json;
    }, { type: "async" });
  }
  if (uses.has("browser")) {
    let queue: Promise<unknown> = Promise.resolve();
    tools.browser = Object.fromEntries(BROWSER_FUNCTIONS.map((name) => [name, Host.fn(async (args) => {
      const step = async () => { try { return await input.tools.browser(name, args, signal) as Json; } catch (error) { throw failed(error); } };
      const result = queue.then(step, step);
      queue = result.catch(() => undefined);
      return result;
    }, { type: "async" })]));
  }
  const globals: Record<string, unknown> = { tools };
  if (uses.has("fetch")) {
    globals.fetch = Host.fn(async ([url, init]) => {
      const address = text(url) ?? "";
      if (!/^https?:\/\//iu.test(address)) throw Host.fail("ToolFailed", "fetch reaches http and https addresses only.");
      const options = record(init);
      const headers = Object.fromEntries(Object.entries(record(options.headers)).flatMap(([key, value]) => (typeof value === "string" ? [[key, value]] : [])));
      const body = typeof options.body === "string" ? options.body : options.body === undefined ? undefined : JSON.stringify(options.body);
      let answer: { status: number; headers: Record<string, string>; body: string };
      try { answer = await input.tools.fetch({ url: address, method: (text(options.method) ?? "GET").toUpperCase(), headers, ...(body === undefined ? {} : { body }), signal }); } catch (error) { throw failed(error); }
      const parsed = () => { try { return JSON.parse(answer.body) as Json; } catch { throw Host.fail("ToolFailed", "The response is not JSON."); } };
      return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, headers: answer.headers, text: Host.fn(() => answer.body), json: Host.fn(parsed) } as unknown as Json;
    }, { type: "async" });
  }
  const refuse = Host.fn(() => { throw Host.fail("NotAvailable", NO_AI); });
  for (const name of NEVER) globals[name] = { ai: refuse, decide: refuse, job: refuse, shell: refuse, app: refuse, browser: refuse, file: refuse };
  return globals;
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
    out.send = { prompt: prompt.slice(0, SEND_CHARS) };
  }
  return out;
}

const outOfTime = (ms: number) => `The script ran out of time (${ms / 1000} s).`;

const runtime = (input: ScriptInput, signal: AbortSignal, timeoutMs: number) => Runtime.make({
  limits: { timeoutMs: timeoutMs + 1_000, maxOutputBytes: SCRIPT_OUTPUT_BYTES },
  globals: () => scriptGlobals(input, signal),
});

/** Runs a program once. It never takes longer than its limit, even when a tool it called ignores the stop. */
export async function runScript(input: ScriptInput): Promise<ScriptOutcome> {
  const timeoutMs = input.timeoutMs ?? SCRIPT_TIMEOUT_MS;
  const abort = new AbortController();
  const bindings = { state: input.state, now: input.now, runs: input.runs, args: input.args ?? null };
  const late = Symbol("late");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hard = new Promise<typeof late>((resolve) => { timer = setTimeout(() => resolve(late), timeoutMs); timer.unref?.(); });
  const running = runtime(input, abort.signal, timeoutMs)
    .execute(input.code, { signal: abort.signal, bindings: { ...bindings, input: bindings } as Record<string, Json> })
    .then((outcome) => ({ outcome }), (error: unknown) => ({ thrown: error }));
  const finished = await Promise.race([running, hard]);
  clearTimeout(timer);
  abort.abort();
  try { input.tools.close?.(); } catch { /* the run ended either way */ }
  if (finished === late) return { ok: false, error: outOfTime(timeoutMs) };
  if ("thrown" in finished) return { ok: false, error: `The script could not run: ${finished.thrown instanceof Error ? finished.thrown.message : String(finished.thrown)}` };
  const outcome = finished.outcome;
  const logs = "logs" in outcome && Array.isArray(outcome.logs) && outcome.logs.length ? boundedOutput(outcome.logs.map(String).join("\n")) : undefined;
  if (outcome.ok === true) {
    const read = readResult(outcome.value);
    if (typeof read === "string") return { ok: false, error: read, ...(logs ? { output: logs } : {}) };
    return { ...read, ...(logs ? { output: logs } : {}) };
  }
  if (outcome.ok === false) {
    const where = outcome.error.location ? ` (line ${outcome.error.location.line})` : "";
    const message = outcome.error.kind === "TimeoutExceeded" ? outOfTime(timeoutMs) : `${outcome.error.message.split("\n    at ")[0]!.replace(/^Error: /u, "")}${where}`;
    return { ok: false, error: message, ...(logs ? { output: logs } : {}) };
  }
  return { ok: false, error: "The script stopped: it cannot wait outside a tool call." };
}
