// Kimi Code (2.4.1 to 2.8.1) answers session/prompt with only a stopReason, and the usage_update it sends after that
// answer carries the context size alone. The tokens each model call used are in the session log Kimi keeps itself, one
// per agent: <data root>/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl. Every model call there ends with a
// `context.append_loop_event` record whose `step.end` event has `usage` { inputOther, output, inputCacheRead?,
// inputCacheCreation }, and the main agent ends each turn with a `turn.ended` record. Only the session this server's
// prompt runs in is read, only the bytes that prompt appended, and only these log files.
import type { Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import type { PromptTokenUsage } from "./prompt-usage.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const MAIN_AGENT = "main";
const WIRE = "wire.jsonl";
/** More than a turn appends; a log past this is not read. */
const MAX_APPENDED_BYTES = 32 * 1024 * 1024;

export interface KimiPromptTokens extends PromptTokenUsage {
  /** The last model call's input and output: what the conversation holds once the turn ends. */
  contextTokens?: number;
}

export type KimiPromptTokensCheck = (result: unknown) => Promise<KimiPromptTokens | null>;

/** How long the check waits for the main agent's `turn.ended`, which Kimi writes just after it answers the prompt. */
export interface KimiLogWait {
  times: number;
  ms: number;
}

const DEFAULT_WAIT: KimiLogWait = { times: 40, ms: 50 };
const none: KimiPromptTokensCheck = async () => null;

async function plain(path: string, kind: "file" | "directory"): Promise<Stats | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink()) return undefined;
  return (kind === "file" ? info.isFile() : info.isDirectory()) ? info : undefined;
}

/** The session's own folder under one workspace, never through a link. */
async function sessionDirectory(sessions: string, sessionId: string): Promise<string | undefined> {
  const workspaces = await readdir(sessions, { withFileTypes: true }).catch(() => []);
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const candidate = join(sessions, workspace.name, sessionId);
    if (await plain(candidate, "directory")) return candidate;
  }
  return undefined;
}

/** Each agent's log size now; a log that is not a plain file is left out. */
async function logSizes(session: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const agents = await readdir(join(session, "agents"), { withFileTypes: true }).catch(() => []);
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    const info = await plain(join(session, "agents", agent.name, WIRE), "file");
    if (info) sizes.set(agent.name, info.size);
  }
  return sizes;
}

/** The complete lines appended to `file` from `from`, and where the next read starts. */
async function readAppended(file: string, from: number): Promise<{ records: unknown[]; next: number }> {
  const info = await plain(file, "file");
  if (!info || info.size <= from || info.size - from > MAX_APPENDED_BYTES) return { records: [], next: from };
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(info.size - from);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, from);
    const complete = bytes.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
    const records: unknown[] = [];
    for (const line of bytes.subarray(0, complete).toString("utf8").split("\n")) {
      if (!line.includes('"step.end"') && !line.includes('"turn.ended"')) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // A torn or foreign line is skipped.
      }
    }
    return { records, next: from + complete };
  } finally {
    await handle.close();
  }
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

interface StepUsage {
  turnId: string | undefined;
  input: number;
  output: number;
  /** Undefined when the provider did not say how much input came from its cache. */
  cachedInput: number | undefined;
}

/** A `step.end` loop event's usage. Kimi counts `inputOther` without the cache read, so input adds it back. */
export function kimiStepUsage(record: unknown): StepUsage | null {
  const value = record as { type?: unknown; event?: { type?: unknown; turnId?: unknown; usage?: Record<string, unknown> } } | null;
  if (value?.type !== "context.append_loop_event" || value.event?.type !== "step.end") return null;
  const usage = value.event.usage;
  if (!usage || typeof usage !== "object") return null;
  const other = count(usage.inputOther), output = count(usage.output);
  if (other === undefined || output === undefined) return null;
  const cachedInput = count(usage.inputCacheRead);
  return {
    turnId: typeof value.event.turnId === "string" ? value.event.turnId : undefined,
    input: other + (count(usage.inputCacheCreation) ?? 0) + (cachedInput ?? 0),
    output,
    cachedInput,
  };
}

function mainTurnEnded(record: unknown): { turnId: string | undefined } | null {
  const value = record as { type?: unknown; agentId?: unknown; turnId?: unknown } | null;
  if (value?.type !== "turn.ended" || (value.agentId !== undefined && value.agentId !== MAIN_AGENT)) return null;
  return { turnId: typeof value.turnId === "number" ? String(value.turnId) : undefined };
}

/** Sums the steps; null when no call reported a token, since Kimi writes zeros for a provider that reported none. */
export function sumKimiSteps(steps: readonly StepUsage[], last?: StepUsage): KimiPromptTokens | null {
  let input = 0, output = 0, cachedInput: number | undefined = 0;
  for (const step of steps) {
    input += step.input;
    output += step.output;
    cachedInput = cachedInput === undefined || step.cachedInput === undefined ? undefined : cachedInput + step.cachedInput;
  }
  if (input + output <= 0) return null;
  const context = last ? last.input + last.output : 0;
  return { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), ...(context > 0 ? { contextTokens: context } : {}) };
}

/**
 * Called before session/prompt with the agent's data root (its KIMI_CODE_HOME). The check it returns gets the prompt's
 * result and returns the tokens the main agent's turn and any subagent it ran used, or null when Kimi's log is not
 * there. It never throws, and only waits while the main agent's log exists but has not ended the turn yet.
 */
export async function watchKimiPromptTokens(dataRoot: string, sessionId: string, wait: KimiLogWait = DEFAULT_WAIT): Promise<KimiPromptTokensCheck> {
  try {
    if (!NATIVE_SESSION_ID.test(sessionId)) return none;
    const sessions = join(await realpath(dataRoot), "sessions");
    const session = await sessionDirectory(sessions, sessionId);
    const before = session ? await logSizes(session) : new Map<string, number>();
    return async () => {
      try {
        // A new session's folder and logs can first appear with its first prompt.
        const found = session ?? await sessionDirectory(sessions, sessionId);
        if (!found) return null;
        const mainLog = join(found, "agents", MAIN_AGENT, WIRE);
        if (!await plain(mainLog, "file")) return null;
        const main: unknown[] = [];
        let offset = before.get(MAIN_AGENT) ?? 0, ended: { turnId: string | undefined } | null = null;
        for (let attempt = 0; attempt <= wait.times && !ended; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, wait.ms));
          const read = await readAppended(mainLog, offset);
          offset = read.next;
          for (const record of read.records) {
            main.push(record);
            ended ??= mainTurnEnded(record);
          }
        }
        const mainSteps = main.map(kimiStepUsage).filter((step): step is StepUsage => step !== null);
        // Steps of this turn only, when the log names it.
        const turnSteps = ended?.turnId !== undefined && mainSteps.some((step) => step.turnId === ended.turnId)
          ? mainSteps.filter((step) => step.turnId === ended.turnId)
          : mainSteps;
        const subagentSteps: StepUsage[] = [];
        for (const [agent] of await logSizes(found)) {
          if (agent === MAIN_AGENT) continue;
          const read = await readAppended(join(found, "agents", agent, WIRE), before.get(agent) ?? 0);
          for (const record of read.records) {
            const step = kimiStepUsage(record);
            if (step) subagentSteps.push(step);
          }
        }
        return sumKimiSteps([...turnSteps, ...subagentSteps], turnSteps.at(-1));
      } catch {
        return null;
      }
    };
  } catch {
    return none;
  }
}
