// agent_browser_script: a bot writes one short JavaScript program that drives its browser through several steps, in
// place of one tool call (and one model step) per action. The program runs in psychoscript's confined VM and reaches
// nothing but `page.*` and `sleep`. Every page function is an ordinary browser tool call, made through the router that
// serves single calls, so a step is refused, vetted, recorded and answered exactly as that call is on its engine. A
// step that fails throws inside the program; an uncaught error stops it. A step is never tried twice.
//
// The two engines name their tools and arguments differently (browser/tools.ts for Chrome, `agent-browser mcp --tools
// core` for agent-browser): CALLS below holds one table for each.
import { Host, Runtime, type Json } from "psychoscript";

import { BROWSER_CONTROL_REFUSAL } from "../browser-runtime.ts";
import { PERSON_HOLDS_TAB } from "./pane/endpoint.ts";

export const SCRIPT_TOOL = "agent_browser_script";

/** Codex gives up on a tool call near 60 s and the browser's MCP proxy at 130 s, so a whole script answers before either. */
export const SCRIPT_DEFAULT_MS = 45_000;
export const SCRIPT_MAX_MS = 50_000;
/** What a step still running at the script's limit gets to finish in before the script answers without it; the whole
 * call never passes SCRIPT_MAX_MS. */
export const SCRIPT_GRACE_MS = 5_000;
/** The whole answer, the page view shed first. Each engine holds one answer to 32,000 characters. */
export const SCRIPT_RESULT_BYTES = 12_000;

const VALUE_CHARS = 4_000;
const LOG_CHARS = 2_000;
const FAILURE_CHARS = 2_500;
const STEP_TEXT_CHARS = 8_000;
const WAIT_DEFAULT_MS = 15_000;
const URL_POLL_MS = 200;
/** A page view is not started with less time than this left. */
const VIEW_MIN_MS = 500;

const OUT_OF_TIME = "script ran out of time";
const PERSON_TOOK_OVER = "A person took control of the browser, so the script stopped. Wait for them to hand it back, then take a new snapshot.";

type Args = Record<string, unknown>;
type Call = { tool: string; args: Args } | { urlIncludes: string; timeoutMs: number };

/** One page function's arguments, as the program gave them. */
interface Ask {
  target?: string;
  url?: string;
  text?: string;
  key?: string;
  values?: string[];
  on?: boolean;
  submit?: boolean;
  js?: string;
  tab?: string;
  dx?: number;
  dy?: number;
  wait?: { ms?: number; text?: string; gone?: boolean; urlIncludes?: string; load?: string; timeoutMs: number };
}

const REF = /^@?(e\d+)$/u;
const tool = (name: string, args: Args = {}): Call => ({ tool: `agent_browser_${name}`, args });
const given = (args: Args): Args => Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));

/** Chrome takes a snapshot's ref as `ref`, anything else as a CSS, text= or role= `selector`. */
function chromeTargetArg(target: string | undefined): Args {
  if (target === undefined) return {};
  const ref = REF.exec(target.trim());
  return ref ? { ref: ref[1] } : { selector: target };
}

/** agent-browser takes both as `selector`, a ref written @e12. */
function agentBrowserTargetArg(target: string | undefined): Args {
  if (target === undefined) return {};
  const ref = REF.exec(target.trim());
  return { selector: ref ? `@${ref[1]}` : target };
}

type Table = Record<string, (ask: Ask) => Call[]>;

/** Each page function as the tool calls it makes, in order, on OpenMausBot's own Chrome driver. */
const CHROME_CALLS: Table = {
  open: (ask) => [tool("open", { url: ask.url })],
  click: (ask) => [tool("click", chromeTargetArg(ask.target))],
  fill: (ask) => [tool("fill", given({ ...chromeTargetArg(ask.target), text: ask.text, submit: ask.submit }))],
  type: (ask) => [tool("type", { ...chromeTargetArg(ask.target), text: ask.text })],
  press: (ask) => [tool("press", { key: ask.key })],
  select: (ask) => [tool("select", { ...chromeTargetArg(ask.target), values: ask.values })],
  check: (ask) => [tool("check", { ...chromeTargetArg(ask.target), checked: ask.on })],
  hover: (ask) => [tool("hover", chromeTargetArg(ask.target))],
  scroll: (ask) => [tool("scroll", given({ ...chromeTargetArg(ask.target), dx: ask.dx, dy: ask.dy }))],
  wait: (ask) => [tool("wait", given({ ...chromeTargetArg(ask.target), ...ask.wait }))],
  text: (ask) => [tool("read", chromeTargetArg(ask.target))],
  snapshot: () => [tool("snapshot")],
  eval: (ask) => [tool("eval", { expression: ask.js })],
  back: () => [tool("navigate", { action: "back" })],
  forward: () => [tool("navigate", { action: "forward" })],
  reload: () => [tool("navigate", { action: "reload" })],
  tabs: () => [tool("tabs", { action: "list" })],
  tab: (ask) => [tool("tabs", { action: "switch", tab: /^\d+$/u.test(ask.tab ?? "") ? `t${ask.tab}` : ask.tab })],
  url: () => [tool("get_url")],
  title: () => [tool("get_title")],
};

function agentBrowserScroll(ask: Ask): Call[] {
  const selector = agentBrowserTargetArg(ask.target);
  const moves: Call[] = [];
  if (ask.dy) moves.push(tool("scroll", { ...selector, direction: ask.dy > 0 ? "down" : "up", amount: Math.round(Math.abs(ask.dy)) }));
  if (ask.dx) moves.push(tool("scroll", { ...selector, direction: ask.dx > 0 ? "right" : "left", amount: Math.round(Math.abs(ask.dx)) }));
  return moves.length ? moves : [tool("scroll", { ...selector, direction: "down", amount: 600 })];
}

/** agent-browser has one wait tool for each condition and none for the address, which is read until it matches. */
function agentBrowserWait(ask: Ask): Call[] {
  const wait = ask.wait ?? { timeoutMs: WAIT_DEFAULT_MS };
  const waitTimeoutMs = wait.timeoutMs;
  const calls: Call[] = [];
  if (wait.ms !== undefined) calls.push(tool("wait_ms", { ms: wait.ms }));
  if (wait.load !== undefined) calls.push(tool("wait_for_load", { state: wait.load, waitTimeoutMs }));
  if (wait.urlIncludes !== undefined) calls.push({ urlIncludes: wait.urlIncludes, timeoutMs: waitTimeoutMs });
  if (wait.text !== undefined) calls.push(tool("wait_for_text", { text: wait.text, waitTimeoutMs }));
  if (ask.target !== undefined) calls.push(tool("wait_for_selector", { ...agentBrowserTargetArg(ask.target), state: wait.gone ? "hidden" : "visible", waitTimeoutMs }));
  return calls;
}

/** The same functions on agent-browser. */
const AGENT_BROWSER_CALLS: Table = {
  open: (ask) => [tool("open", { url: ask.url })],
  click: (ask) => [tool("click", agentBrowserTargetArg(ask.target))],
  fill: (ask) => [tool("fill", { ...agentBrowserTargetArg(ask.target), text: ask.text }), ...(ask.submit ? [tool("press", { key: "Enter" })] : [])],
  type: (ask) => [tool("type", { ...agentBrowserTargetArg(ask.target), text: ask.text })],
  press: (ask) => [tool("press", { key: ask.key })],
  select: (ask) => [tool("select", { ...agentBrowserTargetArg(ask.target), values: ask.values })],
  check: (ask) => [tool(ask.on === false ? "uncheck" : "check", agentBrowserTargetArg(ask.target))],
  hover: (ask) => [tool("hover", agentBrowserTargetArg(ask.target))],
  scroll: agentBrowserScroll,
  wait: agentBrowserWait,
  text: (ask) => [tool("get_text", agentBrowserTargetArg(ask.target ?? "body"))],
  snapshot: () => [tool("snapshot", { interactive: true, compact: true })],
  eval: (ask) => [tool("eval", { script: ask.js })],
  back: () => [tool("back")],
  forward: () => [tool("forward")],
  reload: () => [tool("reload")],
  tabs: () => [tool("tab_list")],
  tab: (ask) => [tool("tab_switch", { tab: ask.tab })],
  url: () => [tool("get_url")],
  title: () => [tool("get_title")],
};

export const SCRIPT_CALLS = { chrome: CHROME_CALLS, agentBrowser: AGENT_BROWSER_CALLS } as const;

const FUNCTIONS = "page.open(url) page.click(target) page.fill(target, text, {submit}) page.type(target, text) page.press(key) page.select(target, values) page.check(target, on=true) page.hover(target) page.scroll({dy, dx, target}) page.back() page.forward() page.reload() page.tab(id) page.wait({text, target, gone, urlIncludes, load, ms, timeoutMs}) sleep(ms) page.text(target?) page.snapshot() page.eval(js) page.url() page.title() page.tabs()";

function description(chrome: boolean): string {
  const target = chrome
    ? "target is a string: a ref from the latest snapshot (e12) or a selector (CSS, text=Save, or role=button[name=\"Save\"])."
    : "target is a string: a ref from the latest snapshot (e12 or @e12) or a CSS selector.";
  return [
    "Run one short JavaScript program that drives your browser through several steps in one call: prefer it for multi-step work such as filling a form and submitting it, or clicking through pages and reading values, and use the single tools for a one-off look.",
    "The program is the body of an async function: await, loops, try/catch and return work; there are no imports, timers or fetch. Each page function is one ordinary browser step. A step that fails throws its error, which the program may catch; uncaught, it stops the script. Nothing is retried. The answer holds the returned value, console.log lines, the steps that ran, and the page's actionable elements with current refs afterwards.",
    target + " Refs stop applying when the page changes, so after a navigation use selectors or the refs of a new page.snapshot().",
    "Actions, each returning what the step reported (such as the text that appeared): page.open(url), page.click(target), page.fill(target, text, {submit: true} to press Enter after), page.type(target, text) key by key, page.press(key), page.select(target, values), page.check(target, on = true), page.hover(target), page.scroll({dy, dx, target}), page.back(), page.forward(), page.reload(), page.tab(id).",
    "Waits: page.wait({text, target, gone, urlIncludes, load, ms, timeoutMs}) until every condition given holds (gone: until target is gone; load: \"load\", \"domcontentloaded\" or \"networkidle\"), and sleep(ms).",
    "Reads: page.text(target?) the visible text of the page or one element, page.snapshot() the actionable elements with refs, page.eval(js) a JavaScript expression's value, page.url(), page.title(), page.tabs().",
    "Example:\nawait page.open(\"https://example.com/signup\");\nawait page.fill(\"#name\", \"Ada\");\nawait page.fill(\"#email\", \"ada@example.com\");\nawait page.select(\"#plan\", \"pro\");\nawait page.check(\"#terms\");\nawait page.click(\"button[type=submit]\");\nawait page.wait({ urlIncludes: \"/welcome\" });\nreturn { title: await page.title(), greeting: await page.text(\"h1\") };",
  ].join("\n");
}

type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };

/** The tool as a bot is shown it; the description is the only place a model learns the page functions. */
export function scriptToolSpec(chrome: boolean): ToolSpec {
  return {
    name: SCRIPT_TOOL,
    description: description(chrome),
    inputSchema: {
      type: "object", additionalProperties: false, required: ["script"],
      properties: {
        script: { type: "string", minLength: 1, maxLength: 20_000, description: "The program: the body of an async function that calls page functions and may return a JSON value." },
        timeoutMs: { type: "integer", minimum: 1_000, maximum: SCRIPT_MAX_MS, description: `The most time the whole script may take, in milliseconds. Defaults to ${SCRIPT_DEFAULT_MS}.` },
      },
    },
  };
}

/** The engine's tool list with the script tool right after the tools that open and read a page: a list held to a
 * model's tool limit keeps its first tools (tool-count-limit.ts), so the script tool is not the one left out. The
 * engine's own answer (agent-browser's is shared between sessions) is never changed. */
export function withScriptTool(result: unknown, chrome: boolean): unknown {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!result || typeof result !== "object" || !Array.isArray(tools)) return result;
  const nameOf = (entry: unknown) => (entry as { name?: unknown } | null)?.name;
  const others = tools.filter((entry) => nameOf(entry) !== SCRIPT_TOOL);
  const lead = Math.max(others.findIndex((entry) => nameOf(entry) === "agent_browser_open"), others.findIndex((entry) => nameOf(entry) === "agent_browser_snapshot"));
  const at = lead < 0 ? 0 : lead + 1;
  return { ...result, tools: [...others.slice(0, at), scriptToolSpec(chrome), ...others.slice(at)] };
}

export function isScriptCall(params: unknown): boolean {
  return (params as { name?: unknown } | null)?.name === SCRIPT_TOOL;
}

const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
const clip = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars)}… (${text.length - chars} more characters)` : text);

function textParts(result: unknown): string[] {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []));
}

/** agent-browser answers many tools with `{"success":true,"data":{…},"error":null}`: its data, or undefined for other text. */
function envelopeData(text: string): unknown {
  if (!text.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(text) as { success?: unknown; data?: unknown } | null;
    return parsed && typeof parsed === "object" && parsed.success === true && "data" in parsed ? parsed.data : undefined;
  } catch { return undefined; }
}

/** What a step reported, as a program reads it: every text part, an agent-browser envelope as just its data and left
 * out when the step said something else too (what changed on the page). */
function reportOf(parts: string[]): string {
  const plain = parts.filter((part) => envelopeData(part) === undefined);
  if (plain.length) return plain.join("\n");
  return parts.map((part) => JSON.stringify(envelopeData(part))).join("\n");
}

/** The first part that parses as JSON (an engine may lead with a note of its own), an envelope as its data. */
function valueOf(parts: string[]): unknown {
  for (const part of parts) {
    const data = envelopeData(part);
    if (data !== undefined) return data;
    if (part.trim() === "undefined") return null;
    try { return JSON.parse(part) as unknown; } catch { /* the next part */ }
  }
  return parts.join("\n");
}

/** Chrome leads a read with a line naming the tab ("t1: "Title" at https://…"), which is not the page's text. */
const READ_LABEL = /^t\d+: [^\n]*\n?/u;
const SNAPSHOT_HEADER = /^Page t\d+: /u;
const TREE_LINE = /^\s*- /u;
const ACTIONABLE = /\[(?:[^\]]*, )?ref=e\d+\]|^\s*- heading\b/u;

/** A page's tree as only what a bot can act on. Chrome's snapshot keeps its header, the lines that carry a ref, the
 * headings, and what the page reported; agent-browser's is asked for that way and comes as it is. */
export function actionableView(snapshot: string): string {
  return snapshot.split("\n").filter((line) => !TREE_LINE.test(line) || ACTIONABLE.test(line)).join("\n");
}

function snapshotOf(parts: string[], chrome: boolean): string {
  if (!chrome) return parts.find((part) => part.startsWith("- ")) ?? parts.join("\n");
  return actionableView(parts.find((part) => SNAPSHOT_HEADER.test(part)) ?? parts.join("\n"));
}

/** What a page function gives the program, from its last tool call's text parts. */
function answerOf(name: string, parts: string[], chrome: boolean): unknown {
  switch (name) {
    case "text": {
      if (!chrome) return parts[0] ?? "";
      const read = parts.find((part) => READ_LABEL.test(part));
      return read === undefined ? parts.join("\n") : read.replace(READ_LABEL, "");
    }
    case "snapshot": return snapshotOf(parts, chrome);
    case "eval": return valueOf(parts);
    case "tabs": {
      const value = valueOf(parts);
      return value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as { tabs?: unknown }).tabs) ? (value as { tabs: unknown }).tabs : value;
    }
    case "url": return (parts.find((part) => /^[a-z][a-z0-9+.-]*:\S*$/iu.test(part.trim())) ?? parts[0] ?? "").trim();
    case "title": return parts[0] ?? "";
    case "open": return parts[0] ?? "";
    default: return reportOf(parts);
  }
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined);
const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const record = (value: unknown): Args => (value && typeof value === "object" && !Array.isArray(value) ? value as Args : {});

/** A page function's arguments read into one shape; `left` is what the script still has before it runs out of time. */
function askOf(name: string, args: readonly unknown[], left: number): Ask {
  const [first, second, third] = args;
  switch (name) {
    case "open": return { url: text(first) };
    case "fill": return { target: text(first), text: text(second) ?? "", ...(record(third).submit === true ? { submit: true } : {}) };
    case "type": return { target: text(first), text: text(second) ?? "" };
    case "press": return { key: text(first) };
    case "select": return { target: text(first), values: (Array.isArray(second) ? second : [second]).map((value) => text(value) ?? "") };
    case "check": return { target: text(first), on: second !== false };
    case "eval": return { js: text(first) };
    case "tab": return { tab: text(first) };
    case "scroll": {
      const options = typeof first === "string" ? { target: first } : record(first);
      return { target: text(options.target), dx: number(options.dx), dy: number(options.dy) };
    }
    case "wait": {
      const options = typeof first === "number" ? { ms: first } : record(first);
      const ms = number(options.ms);
      return {
        target: text(options.target),
        wait: given({
          ms: ms === undefined ? undefined : Math.max(0, Math.min(Math.round(ms), left)), text: text(options.text), gone: options.gone === true ? true : undefined,
          urlIncludes: text(options.urlIncludes), load: text(options.load),
          timeoutMs: Math.max(1, Math.min(Math.round(number(options.timeoutMs) ?? WAIT_DEFAULT_MS), left)),
        }) as NonNullable<Ask["wait"]>,
      };
    }
    default: return { target: text(first) };
  }
}

export interface ScriptStep {
  name: string;
  ms: number;
  ok: boolean;
  /** Still running when the script answered: its outcome is not known. */
  running?: true;
}

export interface ScriptDeps {
  /** Truthy when the session runs on OpenMausBot's own Chrome driver; otherwise it is agent-browser. */
  chrome: boolean;
  /** One ordinary tool call, as the router makes a bot's: its result, or what that call throws. */
  call(name: string, args: Args): Promise<unknown>;
  now?: () => number;
  /** The grace a step running at the limit gets; SCRIPT_GRACE_MS by default. */
  graceMs?: number;
}

const delay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Whole lines of `view` within `bytes`, and how many were left out. */
function fitLines(view: string, bytes: number): string {
  if (utf8(view) <= bytes) return view;
  const lines = view.split("\n");
  const note = (left: number) => `… (${left} more lines; agent_browser_snapshot shows the whole page)`;
  const kept: string[] = [];
  let used = utf8(note(lines.length));
  for (const line of lines) {
    if (used + utf8(line) + 1 > bytes) break;
    kept.push(line);
    used += utf8(line) + 1;
  }
  return kept.length ? [...kept, note(lines.length - kept.length)].join("\n") : "";
}

/**
 * Runs `params.arguments.script` and answers as a browser tool does: one text part, `isError` when the script did not
 * finish. An error a step threw with a `status` (the turn ended, or the bot's browser changed) is thrown again as it
 * came, so the caller answers it as it answers that step alone.
 */
export async function runBrowserScript(params: unknown, deps: ScriptDeps): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: true }> {
  const input = record((params as { arguments?: unknown } | null)?.arguments);
  const script = typeof input.script === "string" ? input.script : "";
  if (!script.trim()) return { isError: true, content: [{ type: "text", text: `${SCRIPT_TOOL} needs a script: the body of an async function. Functions: ${FUNCTIONS}` }] };
  const now = deps.now ?? Date.now;
  const calls = deps.chrome ? CHROME_CALLS : AGENT_BROWSER_CALLS;
  const started = now();
  const limit = Math.max(1_000, Math.min(Math.round(number(input.timeoutMs) ?? SCRIPT_DEFAULT_MS), SCRIPT_MAX_MS));
  const deadline = started + limit;
  const hardStop = Math.min(deadline + (deps.graceMs ?? SCRIPT_GRACE_MS), started + SCRIPT_MAX_MS);
  const steps: ScriptStep[] = [];
  /** Why no further step runs: once set, every page function throws it. */
  let stopped: string | null = null;
  let tookOver = false;
  let rethrow: unknown;
  let ended = false;
  let lastWasSnapshot = false;
  let failure = "";
  let valueCut = false;
  const abort = new AbortController();

  const stop = (why: string) => { stopped ??= why; };
  /** The person holds the whole browser, or (in a desktop pane) the tab the step is for. */
  const controlRefusal = (message: string) => message.includes(BROWSER_CONTROL_REFUSAL) || message.includes(PERSON_HOLDS_TAB);

  /** One tool call of a step: its text parts, or a thrown Error holding what the step said. */
  const callTool = async (name: string, args: Args): Promise<string[]> => {
    let result: unknown;
    try {
      result = await deps.call(name, args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (controlRefusal(message)) { tookOver = true; stop(PERSON_TOOK_OVER); throw new Error(PERSON_TOOK_OVER); }
      if (typeof (error as { status?: unknown } | null)?.status === "number") { rethrow = error; stop(message); }
      throw new Error(message);
    }
    const parts = textParts(result);
    if ((result as { isError?: unknown } | null)?.isError === true) {
      const message = parts.join("\n") || `${name} failed.`;
      if (controlRefusal(message)) { tookOver = true; stop(PERSON_TOOK_OVER); throw new Error(PERSON_TOOK_OVER); }
      throw new Error(message);
    }
    return parts;
  };

  /** agent-browser has no wait for an address: read it until it holds `includes`. */
  const untilUrl = async (includes: string, timeoutMs: number): Promise<string[]> => {
    const until = now() + timeoutMs;
    for (;;) {
      const url = (await callTool("agent_browser_get_url", {}))[0]?.trim() ?? "";
      if (url.includes(includes)) return [url];
      if (now() + URL_POLL_MS > until) throw new Error(`Waited ${timeoutMs}ms without the address containing ${JSON.stringify(includes)}; it is ${url || "unknown"}.`);
      await delay(URL_POLL_MS, abort.signal);
    }
  };

  /** One step at a time, in the order the program asked: a program that does not await a step gets no second call
   * in flight, which the engine would answer as busy. */
  let queue: Promise<unknown> = Promise.resolve();
  const step = (name: string) => Host.fn(async (args) => {
    const run = async (): Promise<unknown> => {
      if (stopped) throw Host.fail("ScriptStopped", stopped);
      if (ended) throw Host.fail("ScriptStopped", "the script had already ended");
      const left = deadline - now();
      if (left <= 0) { stop(OUT_OF_TIME); throw Host.fail("ScriptStopped", OUT_OF_TIME); }
      const entry: ScriptStep = { name, ms: 0, ok: false, running: true };
      steps.push(entry);
      const began = now();
      try {
        let parts: string[] = [];
        for (const call of calls[name]!(askOf(name, args, left))) {
          parts = "urlIncludes" in call ? await untilUrl(call.urlIncludes, call.timeoutMs) : await callTool(call.tool, call.args);
        }
        entry.ok = true;
        lastWasSnapshot = name === "snapshot";
        const answer = answerOf(name, parts, deps.chrome);
        return (typeof answer === "string" ? clip(answer, STEP_TEXT_CHARS) : answer) as Json;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failure = `Step ${steps.length} (${name}) failed: ${message}`;
        throw Host.fail("StepFailed", clip(message, FAILURE_CHARS));
      } finally {
        entry.ms = Math.round(now() - began);
        delete entry.running;
      }
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result as Promise<Json>;
  }, { type: "async" });

  const runtime = Runtime.make({
    // psychoscript's own limit is a backstop: the deadline here decides, and names the steps that ran.
    limits: { timeoutMs: hardStop - started + 1_000, maxOutputBytes: VALUE_CHARS + LOG_CHARS },
    globals: () => ({
      page: Object.fromEntries(Object.keys(calls).map((name) => [name, step(name)])),
      sleep: Host.fn(async ([ms]) => { await delay(Math.max(0, Math.min(number(ms) ?? 0, deadline - now())), abort.signal); return null; }, { type: "async" }),
    }),
  });

  type Outcome = Awaited<ReturnType<typeof runtime.execute>>;
  const late = Symbol("late");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hard = new Promise<typeof late>((resolve) => { timer = setTimeout(() => resolve(late), Math.max(0, hardStop - now())); timer.unref?.(); });
  const running = runtime.execute(script, { signal: abort.signal }).then((outcome) => ({ outcome }), (error: unknown) => ({ thrown: error }));
  let finished = await Promise.race([running, hard]);
  // A step the program did not await is still under way when the program returns: its outcome belongs in the answer.
  if (finished !== late) { ended = true; if (await Promise.race([queue.then(() => null), hard]) === late) finished = late; }
  clearTimeout(timer);
  ended = true;
  if (rethrow !== undefined) { abort.abort(); throw rethrow; }

  const lines: string[] = [];
  let failed = false;
  const stillRunning = steps.find((entry) => entry.running);
  if (finished === late) {
    abort.abort();
    failed = true;
    for (const entry of steps) if (entry.running) entry.ms = Math.round(now() - started);
    lines.push(stillRunning
      ? `The script ran out of time (${limit}ms) while step ${steps.indexOf(stillRunning) + 1} (${stillRunning.name}) was still running. That step may still finish: look at the page before doing it again.`
      : `The script ran out of time (${limit}ms).`);
  } else if ("thrown" in finished) {
    failed = true;
    lines.push(`The script could not run: ${finished.thrown instanceof Error ? finished.thrown.message : String(finished.thrown)}`);
  } else {
    const outcome: Outcome = finished.outcome;
    const logs = (outcome as { logs?: unknown }).logs;
    if (outcome.ok === true) {
      if (tookOver || stopped === OUT_OF_TIME) failed = true;
      if (tookOver) lines.push(PERSON_TOOK_OVER);
      else if (stopped === OUT_OF_TIME) lines.push(`The script ran out of time (${limit}ms); steps after that did not run.`);
      if (outcome.value !== null && outcome.value !== undefined) {
        const value = typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value);
        valueCut = value.length > VALUE_CHARS || (outcome as { truncated?: unknown }).truncated === true;
        lines.push(`Returned: ${clip(value, VALUE_CHARS)}`);
      }
      else if (!failed) lines.push("The script finished and returned nothing.");
    } else if (outcome.ok === false) {
      failed = true;
      const error = outcome.error;
      const message = error.message.split("\n    at ")[0]!.replace(/^Error: /u, "");
      const where = error.location ? ` at line ${error.location.line}` : "";
      if (tookOver) lines.push(PERSON_TOOK_OVER);
      else if (stopped === OUT_OF_TIME || error.kind === "TimeoutExceeded") lines.push(`The script ran out of time (${limit}ms)${where}; steps after that did not run.`);
      else {
        lines.push(`The script stopped${where}: ${clip(error.kind === "StepFailed" && failure ? failure : message, FAILURE_CHARS)}`);
        if (error.kind === "ParseError" || /is not a function|is not defined/u.test(message)) lines.push(`Functions: ${FUNCTIONS}`);
      }
    } else {
      failed = true;
      lines.push("The script stopped: it cannot wait outside a page function.");
    }
    if (Array.isArray(logs) && logs.length) lines.push(`Log:\n${clip(logs.map(String).join("\n"), LOG_CHARS)}`);
  }

  const total = Math.round(now() - started);
  if (!steps.length) lines.push("Steps: none ran.");
  else if (failed) lines.push(`Steps: ${steps.map((entry, index) => `${index + 1} ${entry.name} ${entry.ms}ms${entry.running ? " (still running)" : entry.ok ? "" : " (failed)"}`).join(", ")}.`);
  else lines.push(`Steps: ${steps.length} ran in ${total}ms${steps.some((entry) => !entry.ok) ? `; failed and caught: ${steps.flatMap((entry, index) => (entry.ok ? [] : [`${index + 1} ${entry.name}`])).join(", ")}` : ""}.`);

  // The page as it is now, so the bot's next call has current refs without a snapshot of its own.
  const viewLeft = hardStop - now();
  // A script that ended on its own snapshot and returned it whole has said this already.
  if (!stillRunning && steps.length && !(lastWasSnapshot && !failed && !valueCut) && viewLeft >= VIEW_MIN_MS) {
    const view = await Promise.race([pageView(calls, deps, callTool).catch(() => ""), delay(viewLeft).then(() => "")]);
    const room = SCRIPT_RESULT_BYTES - utf8(lines.join("\n")) - 20;
    const fitted = view ? fitLines(view, room) : "";
    if (fitted) lines.push(`Page now:\n${fitted}`);
  }
  let body = lines.join("\n");
  if (utf8(body) > SCRIPT_RESULT_BYTES) body = `${Buffer.from(body, "utf8").subarray(0, SCRIPT_RESULT_BYTES - 40).toString("utf8").replace(/�$/u, "")}\n… (cut)`;
  return { ...(failed ? { isError: true as const } : {}), content: [{ type: "text", text: body }] };
}

/** The front tab's actionable elements; agent-browser's tree does not say where it is, so its address leads. */
async function pageView(calls: Table, deps: ScriptDeps, callTool: (name: string, args: Args) => Promise<string[]>): Promise<string> {
  const [snapshot] = calls.snapshot!({}) as Array<{ tool: string; args: Args }>;
  const view = snapshotOf(await callTool(snapshot!.tool, snapshot!.args), deps.chrome);
  if (deps.chrome) return view;
  const url = await callTool("agent_browser_get_url", {}).then((parts) => parts[0]?.trim() ?? "", () => "");
  return url ? `Page at ${url}\n${view}` : view;
}
