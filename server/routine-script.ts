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
import { z } from "zod";
import { Runtime } from "psychoscript";

import type { RoutineScriptJson } from "../shared/routines.ts";
import { connectorMetaTool, META_TOOL_REFUSAL, NEVER, NO_AI, toolkitOfTool, type ScriptTools } from "./routine-script-globals.ts";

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

export { type BrowserStep, type ScriptTools } from "./routine-script-globals.ts";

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
  if (connectorMetaTool(first ?? "", tool ?? "")) return META_TOOL_REFUSAL;
  if (first && tool && toolkitOfTool(tool, first) !== first.trim().toLowerCase()) return `tools.app("${first}", "${tool}") names a tool of another app: the tool's own app is the one the person approves.`;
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
  event?: RoutineScriptJson;
  tools: ScriptTools;
  timeoutMs?: number;
  /** The bot whose script it is: one bot runs at most SCRIPTS_PER_BOT at once (routine-script-runner.ts). */
  owner?: string;
}

const resumeFields = z.object({
  types: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/)).max(16).default([]),
  key: z.string().min(1).max(128).optional(),
  at: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();
const canResume = (value: z.infer<typeof resumeFields>) => value.types.length > 0 || value.at !== undefined;
export const resumeSchema = resumeFields.refine(canResume);
export const savedResume = resumeFields.extend({ token: z.string().uuid(), external: z.boolean().optional() }).refine(canResume);
export const scriptResultSchema = z.enum(["verified", "partial", "pending", "needs_input", "unknown"]);

export type ScriptOutcome =
  | { ok: true; result?: z.infer<typeof scriptResultSchema>; resume?: z.infer<typeof resumeSchema>; state?: RoutineScriptJson; done?: true; send?: { prompt: string }; output?: string }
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
  if (typeof value !== "object" || Array.isArray(value)) return "A routine script must return nothing or { state?, done?, send?, resume?, result? }.";
  const result = value as Record<string, unknown>;
  const extra = Object.keys(result).find((key) => !["state", "done", "send", "resume", "result"].includes(key));
  if (extra) return `A routine script returns only state, done, send, resume and result. It returned ${extra}.`;
  const out: Exclude<ScriptOutcome, { ok: false }> = { ok: true };
  if (result.resume !== undefined) {
    const parsed = resumeSchema.safeParse(result.resume);
    if (!parsed.success || result.done || result.send) return "resume needs event types or a deadline, and cannot be combined with done or send.";
    out.resume = parsed.data;
  }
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
  if (result.result !== undefined) {
    const parsed = scriptResultSchema.safeParse(result.result);
    if (!parsed.success) return "Use verified, partial, pending, needs_input or unknown for result.";
    if (out.send || (out.done && parsed.data !== "verified")) return "A result cannot send. Only a verified result can end the routine.";
    if (parsed.data === "pending") {
      if (!out.resume?.types.length || !out.resume.key?.trim() || !out.resume.at) return "A pending result needs resume types, a key and a deadline.";
    } else if (out.resume) return "Only a pending result can resume.";
    out.result = parsed.data;
  }
  return out;
}
