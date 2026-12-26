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
  app(input: { app: string; tool: string; args: Record<string, unknown>; account?: string; timeoutMs?: number; signal: AbortSignal }): Promise<unknown>;
  shell(input: { command: string; cwd?: string; where?: "vm"; signal: AbortSignal }): Promise<{ ok: boolean; output: string }>;
  browser: BrowserStep;
  fetch(input: { url: string; method: string; headers: Record<string, string>; body?: string; timeoutMs?: number; signal: AbortSignal }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
  /** The connected apps' toolkits (zoho_mail beside zoho), to tell which app a tool's slug belongs to. */
  toolkits?(): Promise<readonly string[]>;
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
  event?: RoutineScriptJson;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const failed = (error: unknown) => Host.fail("ToolFailed", error instanceof Error ? error.message : String(error));

/** A call's own deadline, when the program asks for one: a positive number of milliseconds, enforced server-side. */
const timeoutMs = (value: unknown, tool: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw Host.fail("ToolFailed", `${tool} takes timeoutMs as a positive number of milliseconds.`);
  return value;
};

/** Composio's own tools (COMPOSIO_*) and an app's connection cards: they reach past the one app a call names (a
 * multi-execute or workbench call runs any app's tools), so a routine script never calls them. */
export function connectorMetaTool(app: string, tool: string): boolean {
  const name = tool.trim().toUpperCase();
  return app.trim().toLowerCase() === "composio" || name.startsWith("COMPOSIO_") || name.startsWith("COMPOSIO.")
    || name.endsWith("_MANAGE_CONNECTIONS") || name.endsWith("_WAIT_FOR_CONNECTIONS");
}

export const META_TOOL_REFUSAL = "A routine script calls one app's own tools only: Composio's tools (COMPOSIO_*) and connection cards can reach any app, so a script never calls them.";

/** The app a tool belongs to: for a plain tool's name the part before its dot (gmail.search_emails), else the longest of
 * the known toolkits (`known`, and `app` itself) its slug starts with, so zoho_mail owns ZOHO_MAIL_SEND_EMAIL when it is
 * known; with none, the part before the first underscore (a leading one is part of it, as in _1PASSWORD_GET_ITEM). */
export function toolkitOfTool(tool: string, app: string, known: readonly string[] = []): string {
  const name = tool.trim();
  const dot = name.indexOf(".");
  if (dot > 0) return name.slice(0, dot).toLowerCase();
  const slug = name.toUpperCase();
  let match = "";
  for (const toolkit of [...known, app]) {
    const candidate = toolkit.trim().toLowerCase();
    if (candidate.length > match.length && slug.startsWith(`${candidate.toUpperCase()}_`)) match = candidate;
  }
  if (match) return match;
  const start = slug.startsWith("_") ? 1 : 0;
  const cut = slug.indexOf("_", start);
  return (cut > start ? slug.slice(0, cut) : slug).toLowerCase();
}

/** Why a script may not call `tool` as `app`, or null: never one of Composio's own tools, and else the app must be one
 * the person approved and the tool one of that app's own, by the toolkits `known` (the server checks again with the
 * connected apps' list, routine-script-runner.ts). */
export function appRefusal(uses: ReadonlySet<string>, app: string, tool: string, known: readonly string[] = []): string | null {
  if (connectorMetaTool(app, tool)) return META_TOOL_REFUSAL;
  if (uses.has("app:*")) return null;
  if (!uses.has(`app:${app.toLowerCase()}`)) return `This script was approved without the app ${app}.`;
  return toolkitOfTool(tool, app, known) === app.trim().toLowerCase() ? null : `${tool} is not a tool of ${app}, the app this script was approved to use.`;
}

function appTool(tools: ScriptTools, uses: ReadonlySet<string>, signal: AbortSignal) {
  return Host.fn(async ([app, tool, args, account, options]) => {
    const slug = text(app), name = text(tool);
    if (!slug || !name) throw Host.fail("ToolFailed", "tools.app needs the app and the tool, as tools.app(\"github\", \"GITHUB_LIST_REPOS\", { ... }).");
    const refused = appRefusal(uses, slug, name);
    if (refused) throw Host.fail("ToolFailed", refused);
    const who = text(account);
    const deadline = timeoutMs(record(options).timeoutMs, "tools.app");
    try {
      return await tools.app({ app: slug, tool: name, args: record(args), ...(who ? { account: who } : {}), ...(deadline === undefined ? {} : { timeoutMs: deadline }), signal }) as Json;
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
    const deadline = timeoutMs(options.timeoutMs, "fetch");
    let answer: { status: number; headers: Record<string, string>; body: string };
    try {
      answer = await tools.fetch({ url: address, method: (text(options.method) ?? "GET").toUpperCase(), headers, ...(body === undefined ? {} : { body }), ...(deadline === undefined ? {} : { timeoutMs: deadline }), signal });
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
