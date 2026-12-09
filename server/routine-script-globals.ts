// The globals a routine script's program sees, built inside its worker thread (routine-script.worker.ts): only the tool
// families its scan listed, each call handed to `tools`, which carries it to the server's thread.
import { Host, type Json } from "psychoscript";

import type { RoutineScriptJson } from "../shared/routines.ts";

export const NEVER = new Set(["ask", "vm", "step"]);
export const NO_AI = "A routine script never asks the AI (ask.ai, ask.decide, vm.job and step.* are for Script Skill Burgers): return { send: { prompt } } to wake the bot instead.";
export const BROWSER_FUNCTIONS = ["open", "click", "fill", "type", "press", "select", "check", "hover", "scroll", "wait", "text", "snapshot", "eval", "back", "forward", "reload", "tabs", "tab", "url", "title"] as const;

/** One browser function, as tools.browser.<name>(...args) calls it. */
export type BrowserStep = (name: string, args: readonly unknown[], signal: AbortSignal) => Promise<unknown>;

/** What a run's tools reach: each call goes through the bot's own door (server/host/routine-script-tools.ts). */
export interface ScriptTools {
  app(input: { app: string; tool: string; args: Record<string, unknown>; account?: string; signal: AbortSignal }): Promise<unknown>;
  shell(input: { command: string; cwd?: string; where?: "vm"; signal: AbortSignal }): Promise<{ ok: boolean; output: string }>;
  browser: BrowserStep;
  fetch(input: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  /** Ends what the run opened (its capabilities). */
  close?(): void;
}

/** What a program is given besides its tools. */
export interface ScriptBindings {
  args?: RoutineScriptJson;
  uses: readonly string[];
  state: RoutineScriptJson | null;
  now: number;
  runs: number;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const failed = (error: unknown) => Host.fail("ToolFailed", error instanceof Error ? error.message : String(error));

/** A connected-app tool belongs to `app`: its slug starts with the app's (GITHUB_LIST_REPOS is github's), or a plain tool's
 * name with it (gmail.search_emails). The server checks the slug that really runs again (routine-script-runner.ts). */
export function toolRunsInApp(tool: string, app: string): boolean {
  const name = tool.trim().toLowerCase(), slug = app.trim().toLowerCase();
  return Boolean(slug) && (name.startsWith(`${slug}_`) || name.startsWith(`${slug}.`));
}

/** Why a script may not call `tool` as `app`, or null: the app must be one the person approved, and the tool that
 * runs one of that app's own. */
export function appRefusal(uses: ReadonlySet<string>, app: string, tool: string): string | null {
  if (uses.has("app:*")) return null;
  if (!uses.has(`app:${app.toLowerCase()}`)) return `This script was approved without the app ${app}.`;
  return toolRunsInApp(tool, app) ? null : `${tool} is not a tool of ${app}, the app this script was approved to use.`;
}

function appTool(tools: ScriptTools, uses: ReadonlySet<string>, signal: AbortSignal) {
  return Host.fn(async ([app, tool, args, account]) => {
    const slug = text(app), name = text(tool);
    if (!slug || !name) throw Host.fail("ToolFailed", "tools.app needs the app and the tool, as tools.app(\"github\", \"GITHUB_LIST_REPOS\", { ... }).");
    const refused = appRefusal(uses, slug, name);
    if (refused) throw Host.fail("ToolFailed", refused);
    const who = text(account);
    try {
      return await tools.app({ app: slug, tool: name, args: record(args), ...(who ? { account: who } : {}), signal }) as Json;
    } catch (error) {
      throw failed(error);
    }
  }, { type: "async" });
}

function shellTool(tools: ScriptTools, signal: AbortSignal) {
  return Host.fn(async ([command, options]) => {
    const line = text(command);
    if (!line?.trim()) throw Host.fail("ToolFailed", "tools.shell needs a command.");
    const opts = record(options);
    const cwd = text(opts.cwd);
    let result: { ok: boolean; output: string };
    try {
      result = await tools.shell({ command: line, ...(cwd ? { cwd } : {}), ...(opts.where === "vm" ? { where: "vm" as const } : {}), signal });
    } catch (error) {
      throw failed(error);
    }
    if (!result.ok) throw Host.fail("ToolFailed", result.output || "the command failed");
    return result as unknown as Json;
  }, { type: "async" });
}

/** Page functions run one after another, as the program awaits them or not. */
function browserTools(tools: ScriptTools, signal: AbortSignal) {
  let queue: Promise<unknown> = Promise.resolve();
  return Object.fromEntries(BROWSER_FUNCTIONS.map((name) => [name, Host.fn(async (args) => {
    const step = async () => {
      try {
        return await tools.browser(name, args, signal) as Json;
      } catch (error) {
        throw failed(error);
      }
    };
    const result = queue.then(step, step);
    queue = result.catch(() => undefined);
    return result;
  }, { type: "async" })]));
}

function fetchTool(tools: ScriptTools, signal: AbortSignal) {
  return Host.fn(async ([url, init]) => {
    const address = text(url) ?? "";
    if (!/^https?:\/\//iu.test(address)) throw Host.fail("ToolFailed", "fetch reaches http and https addresses only.");
    const options = record(init);
    const headers = Object.fromEntries(Object.entries(record(options.headers)).flatMap(([key, value]) => (typeof value === "string" ? [[key, value]] : [])));
    const body = typeof options.body === "string" ? options.body : options.body === undefined ? undefined : JSON.stringify(options.body);
    let answer: { status: number; headers: Record<string, string>; body: string };
    try {
      answer = await tools.fetch({ url: address, method: (text(options.method) ?? "GET").toUpperCase(), headers, ...(body === undefined ? {} : { body }), signal });
    } catch (error) {
      throw failed(error);
    }
    const parsed = () => {
      try {
        return JSON.parse(answer.body) as Json;
      } catch {
        throw Host.fail("ToolFailed", "The response is not JSON.");
      }
    };
    return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, headers: answer.headers, text: Host.fn(() => answer.body), json: Host.fn(parsed) } as unknown as Json;
  }, { type: "async" });
}

/** The globals a run gets: only the tool families its scan listed, so a program never reaches more than was approved. */
export function scriptGlobals(input: Pick<ScriptBindings, "uses"> & { tools: ScriptTools }, signal: AbortSignal): Record<string, unknown> {
  const uses = new Set(input.uses);
  const tools: Record<string, unknown> = {};
  if ([...uses].some((use) => use.startsWith("app:"))) tools.app = appTool(input.tools, uses, signal);
  if (uses.has("shell")) tools.shell = shellTool(input.tools, signal);
  if (uses.has("browser")) tools.browser = browserTools(input.tools, signal);
  const globals: Record<string, unknown> = { tools };
  if (uses.has("fetch")) globals.fetch = fetchTool(input.tools, signal);
  const refuse = Host.fn(() => {
    throw Host.fail("NotAvailable", NO_AI);
  });
  for (const name of NEVER) globals[name] = { ai: refuse, decide: refuse, job: refuse, shell: refuse, app: refuse, browser: refuse, file: refuse };
  return globals;
}
