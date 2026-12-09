// DeepSeek Harness (dsh 0.2.1-rc.2 to 0.2.3-alpha.3) answers session/prompt with only a stopReason. Its usage_update
// carries the context size. Each session has a log at <dsh home>/sessions/<workspace>/<session>/session.v4.jsonl.zstd.
// The header and each batch of JSONL events occupy independent, checksummed zstd frames. Each assistant/message
// records the model call's usage, and turn/end can land after the answer. Subagents have sibling logs naming their
// parentSession. A seeded log copies the parent's history up to session/end-seed.
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { constants, zstdDecompressSync } from "node:zlib";

import type { PromptTokenUsage } from "./prompt-usage.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const LOG = "session.v4.jsonl.zstd";
const MAX_APPENDED_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const HEADER_BYTES = 4096;
const DEFAULT_WAIT = { times: 40, ms: 50 };

type DeepSeekPromptTokens = PromptTokenUsage & { contextTokens?: number };
type DeepSeekPromptTokensCheck = (result: unknown) => Promise<DeepSeekPromptTokens | null>;
const none: DeepSeekPromptTokensCheck = async () => null;

type LogRecord = { type?: string; data?: { turn?: number; usage?: Record<string, unknown> } } | null;
interface StepUsage {
  turn: number | undefined;
  input: number;
  output: number;
  cachedInput: number;
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/** dsh excludes cache reads and writes from inputTokens and omits zero cache counts. */
export function deepseekStepUsage(record: unknown): StepUsage | null {
  const value = record as LogRecord;
  if (value?.type !== "assistant/message") return null;
  const data = value.data, usage = data?.usage;
  const input = count(usage?.inputTokens), output = count(usage?.outputTokens);
  if (input === undefined || output === undefined) return null;
  const cachedInput = count(usage?.cacheReadTokens) ?? 0;
  return { turn: data?.turn, input: input + cachedInput + (count(usage?.cacheWriteTokens) ?? 0), output, cachedInput };
}

export function sumDeepSeekSteps(steps: readonly StepUsage[], last?: StepUsage): DeepSeekPromptTokens | null {
  let input = 0, output = 0, cachedInput = 0;
  for (const step of steps) {
    input += step.input;
    output += step.output;
    cachedInput += step.cachedInput;
  }
  if (input + output === 0) return null;
  const context = last ? last.input + last.output : 0;
  return { input, output, cachedInput, ...(context > 0 ? { contextTokens: context } : {}) };
}

async function sessionWorkspace(sessions: string, sessionId: string): Promise<string | undefined> {
  if (!(await lstat(sessions).catch(() => undefined))?.isDirectory()) return undefined;
  for (const workspace of await readdir(sessions, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const path = join(sessions, workspace.name);
    if ((await lstat(join(path, sessionId)).catch(() => undefined))?.isDirectory()) return path;
  }
  return undefined;
}

async function logSizes(workspace: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (const session of await readdir(workspace, { withFileTypes: true })) {
    if (!session.isDirectory()) continue;
    const info = await lstat(join(workspace, session.name, LOG)).catch(() => undefined);
    if (info?.isFile()) sizes.set(session.name, info.size);
  }
  return sizes;
}

async function readBytes(file: string, from: number, length: number): Promise<Buffer> {
  // Only read plain logs under the resolved data root, including when a directory was replaced during the prompt.
  if (await realpath(file) !== file) throw new Error("Linked dsh session log");
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, from);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function* logRecords(text: string): Generator<LogRecord> {
  for (const line of text.split("\n")) {
    if (!line.includes('"assistant/message"') && !line.includes('"turn/start"') &&
        !line.includes('"turn/end"') && !line.includes('"session/end-seed"')) continue;
    try {
      yield JSON.parse(line) as LogRecord;
    } catch {
      // Skip a torn or foreign line.
    }
  }
}

async function readAppended(file: string, from: number, size: number): Promise<Iterable<LogRecord> | null> {
  if (size === from) return [];
  const bytes = await readBytes(file, from, size - from);
  if (bytes.length !== size - from) return null;
  try {
    return logRecords(zstdDecompressSync(bytes, { maxOutputLength: MAX_OUTPUT_BYTES }).toString("utf8"));
  } catch {
    // dsh may still be appending the last frame. The next poll starts at the same byte.
    return null;
  }
}

async function mainSteps(file: string, from: number, wait: typeof DEFAULT_WAIT): Promise<StepUsage[] | null> {
  const steps: StepUsage[] = [];
  let offset = from, turn: number | undefined;
  for (let attempt = 0; attempt <= wait.times; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, wait.ms));
    const info = await lstat(file);
    if (!info.isFile() || info.size < offset || info.size - from > MAX_APPENDED_BYTES) return null;
    const records = await readAppended(file, offset, info.size);
    if (!records) {
      if (attempt === wait.times) return null;
      continue;
    }
    offset = info.size;
    for (const record of records) {
      if (turn === undefined && record?.type === "turn/start" && Number.isInteger(record.data?.turn)) {
        turn = record.data?.turn;
        steps.length = 0;
      }
      if (turn !== undefined && record?.data?.turn !== turn) continue;
      if (turn !== undefined && record?.type === "turn/end") return steps;
      const step = deepseekStepUsage(record);
      if (step) steps.push(step);
    }
  }
  return steps;
}

interface SubagentHeader {
  parentSession: string;
  isSeeded: boolean;
}

async function subagentHeader(file: string, size: number, id: string): Promise<SubagentHeader | null> {
  try {
    const prefix = await readBytes(file, 0, Math.min(size, HEADER_BYTES));
    const text = zstdDecompressSync(prefix, { finishFlush: constants.ZSTD_e_flush, maxOutputLength: MAX_OUTPUT_BYTES });
    const header = JSON.parse(text.toString("utf8", 0, text.indexOf(0x0a)));
    return header?.type === "session" && header.id === id && header.origin === "subagent" ? header : null;
  } catch {
    return null;
  }
}

async function subagentSteps(workspace: string, sessionId: string, before: Map<string, number>): Promise<StepUsage[]> {
  const sizes = await logSizes(workspace).catch(() => new Map<string, number>());
  const family = new Map<string, SubagentHeader | null>();
  async function descendant(id: string): Promise<SubagentHeader | null> {
    const known = family.get(id);
    if (known !== undefined) return known;
    family.set(id, null);
    const size = sizes.get(id);
    if (!size) return null;
    const header = await subagentHeader(join(workspace, id, LOG), size, id);
    if (!header || (header.parentSession !== sessionId && !await descendant(header.parentSession))) return null;
    family.set(id, header);
    return header;
  }

  const steps: StepUsage[] = [];
  for (const [id, size] of sizes) {
    const from = before.get(id) ?? 0;
    if (id === sessionId || size <= from || size - from > MAX_APPENDED_BYTES) continue;
    const header = await descendant(id);
    if (!header) continue;
    const records = await readAppended(join(workspace, id, LOG), from, size).catch(() => null);
    if (!records) continue;
    let seeded = from === 0 && header.isSeeded;
    for (const record of records) {
      if (seeded) {
        if (record?.type === "session/end-seed") seeded = false;
        continue;
      }
      const step = deepseekStepUsage(record);
      if (step) steps.push(step);
    }
  }
  return steps;
}

export async function watchDeepSeekPromptTokens(dshHome: string, sessionId: string, wait = DEFAULT_WAIT): Promise<DeepSeekPromptTokensCheck> {
  try {
    if (!NATIVE_SESSION_ID.test(sessionId)) return none;
    const sessions = join(await realpath(dshHome), "sessions");
    const workspace = await sessionWorkspace(sessions, sessionId);
    const before = workspace ? await logSizes(workspace) : new Map<string, number>();
    return async () => {
      try {
        const found = workspace ?? await sessionWorkspace(sessions, sessionId);
        if (!found) return null;
        const main = await mainSteps(join(found, sessionId, LOG), before.get(sessionId) ?? 0, wait);
        if (!main) return null;
        const subagents = await subagentSteps(found, sessionId, before);
        return sumDeepSeekSteps([...main, ...subagents], main.at(-1));
      } catch {
        return null;
      }
    };
  } catch {
    return none;
  }
}
