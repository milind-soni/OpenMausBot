// Read-only Antigravity child-work reader. It never writes profile files or messages.
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import type { SubagentEntry } from "../../shared/subagents.ts";

const STEP_INVOKE_SUBAGENT = 127;
const STEP_INVOKE_SUBAGENT_FIELD = 143;
const INVOKE_SPEC_FIELD = 9;
const INVOKE_RESULT_FIELD = 10;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_INVOKE_ROWS = 200;
const MAX_CHILDREN = 16;
const MAX_TRANSCRIPT_BYTES = 256 * 1024;
const MAX_BATCH_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_MESSAGE_FILES = 64;
const MAX_JSON_BYTES = 1024 * 1024;
const STEP_TEXT_CAP = 4_000;
const TOOL_INPUT_CAP = 1_000;
const MAX_ENTRIES = 200;
const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/u;
const LAUNCH_NAMES = new Set(["invoke_subagent", "start_subagent", "swarm"]);

export interface AntigravityChildWork {
  agentId: string;
  launchToolCallId?: string;
  role?: string;
  prompt?: string;
  entries: SubagentEntry[];
  truncated: boolean;
  source: "sqlite" | "detached";
}

export interface AntigravitySwarmMember {
  agentId: string;
  name: string;
  role: string;
  killed: boolean;
  parked: boolean;
  stopped: boolean;
  working: boolean;
}

export interface AntigravityChildWorkResult {
  children: AntigravityChildWork[];
  swarm: AntigravitySwarmMember[];
}

interface ManagedFile {
  path: string;
  size: number;
}

async function profileRoot(profileDirectory: string): Promise<string | undefined> {
  try {
    const root = await realpath(profileDirectory);
    return (await lstat(root)).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

async function managedPath(root: string, segments: readonly string[], kind: "file" | "directory"): Promise<ManagedFile | undefined> {
  let current = root;
  let info;
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) return undefined;
    current = join(current, segment);
    info = await lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (!info || info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) return undefined;
  }
  if (!info || (await realpath(current).catch(() => undefined)) !== current) return undefined;
  return { path: current, size: kind === "file" ? (info as { size: number }).size : 0 };
}

async function readManagedFile(root: string, segments: readonly string[], maxBytes: number): Promise<string | undefined> {
  const file = await managedPath(root, segments, "file");
  if (!file || file.size > maxBytes) return undefined;
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const value = await handle.readFile("utf8");
    return value;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readJson(root: string, segments: readonly string[], maxBytes = MAX_JSON_BYTES): Promise<unknown> {
  const value = await readManagedFile(root, segments, maxBytes);
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value.replace(/^\uFEFF/u, ""));
  } catch {
    return undefined;
  }
}

type FieldValue = number | bigint | Uint8Array;

function protobufFields(bytes: Uint8Array): Map<number, FieldValue[]> {
  const result = new Map<number, FieldValue[]>();
  let offset = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) throw new Error("Invalid protobuf varint");
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
    }
    throw new Error("Invalid protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf tag");
    const number = Math.floor(tag / 8), wire = tag % 8;
    if (!number) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) value = varint();
    else if (wire === 1 || wire === 5) {
      const length = wire === 1 ? 8 : 4;
      if (offset + length > bytes.length) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else if (wire === 2) {
      const length = varint();
      if (typeof length !== "number" || offset + length > bytes.length) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const values = result.get(number) ?? [];
    values.push(value);
    result.set(number, values);
  }
  return result;
}

const messageValues = (bytes: Uint8Array | undefined, field: number): Uint8Array[] =>
  bytes === undefined ? [] : (protobufFields(bytes).get(field) ?? []).filter((value): value is Uint8Array => value instanceof Uint8Array);
const messageValue = (bytes: Uint8Array | undefined, field: number): Uint8Array | undefined => messageValues(bytes, field)[0];
const messageText = (bytes: Uint8Array | undefined, field: number): string | undefined => {
  const value = messageValue(bytes, field);
  if (value === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    return undefined;
  }
};

interface InvokeRecord {
  toolCallId?: string;
  launches: Array<{ role?: string; prompt?: string }>;
  children: Array<{ conversationId: string; logUri?: string }>;
}

function decodeInvokeRecord(payload: Uint8Array): InvokeRecord | undefined {
  try {
    const invoke = messageValue(payload, STEP_INVOKE_SUBAGENT_FIELD);
    if (!invoke) return undefined;
    const children = messageValues(invoke, INVOKE_RESULT_FIELD).map((result) => ({
      conversationId: messageText(result, 1) ?? "",
      logUri: messageText(result, 2),
    }));
    if (!children.length || children.length > MAX_CHILDREN || !children.every((child) => NATIVE_ID.test(child.conversationId))) return undefined;
    const launches = messageValues(invoke, INVOKE_SPEC_FIELD).map((spec) => ({
      role: messageText(spec, 2),
      prompt: messageText(spec, 3),
    }));
    const metadata = messageValue(payload, 5);
    const toolCall = messageValue(metadata, 4);
    return {
      toolCallId: messageText(toolCall, 1),
      launches,
      children,
    };
  } catch {
    return undefined;
  }
}

function sqliteInvokeRecords(dbPath: string): InvokeRecord[] {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(dbPath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const hasSteps = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== undefined;
    if (!hasSteps) return [];
    const columns = database.prepare("PRAGMA table_info(steps)").all() as Array<{ name?: unknown }>;
    const names = new Set(columns.map((column) => column.name).filter((name): name is string => typeof name === "string"));
    if (!names.has("step_type") || !names.has("step_payload")) return [];
    const where = names.has("step_format") ? "step_type = ? AND step_format = 0" : "step_type = ?";
    const rows = database.prepare(
      `SELECT length(step_payload) AS bytes, CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload FROM steps WHERE ${where} ORDER BY rowid LIMIT ?`,
    ).all(MAX_PAYLOAD_BYTES, STEP_INVOKE_SUBAGENT, MAX_INVOKE_ROWS) as Array<{ bytes?: unknown; payload?: unknown }>;
    const records: InvokeRecord[] = [];
    for (const row of rows) {
      if (!(row.payload instanceof Uint8Array) || typeof row.bytes === "number" && row.bytes > MAX_PAYLOAD_BYTES) continue;
      const record = decodeInvokeRecord(row.payload);
      if (record) records.push(record);
    }
    return records;
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

function cap(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function decodeArgument(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function transcriptEntries(contents: string, prompt?: string): SubagentEntry[] {
  const launchPrompt = prompt?.trim() ?? "";
  const entries: SubagentEntry[] = [];
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    let step: any;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object" || !Number.isInteger(step.step_index) || step.step_index < 0) continue;
    if (step.step_index === 0 && step.type === "SYSTEM_MESSAGE" && launchPrompt && typeof step.content === "string" && step.content.includes(launchPrompt)) continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    for (const [index, call] of calls.entries()) {
      if (!call || typeof call.name !== "string" || !call.name.trim()) continue;
      const rawArgs = typeof call.args === "string" ? decodeArgument(call.args) : call.args;
      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? Object.fromEntries(Object.entries(rawArgs).map(([key, value]) => [key, decodeArgument(value)]))
        : rawArgs;
      entries.push({
        kind: "tool",
        itemId: `${step.step_index}:${index}`,
        name: call.name.trim().slice(0, 100),
        ...(args === undefined ? {} : { input: cap(JSON.stringify(args), TOOL_INPUT_CAP) }),
        ...(step.status === "DONE" ? { ok: true } : step.status === "FAILED" ? { ok: false } : {}),
      });
      if (entries.length >= MAX_ENTRIES) return entries;
    }
    const text = typeof step.content === "string" ? step.content : typeof step.error === "string" ? step.error : "";
    if (text.trim()) {
      entries.push({ kind: "text", text: cap(text, STEP_TEXT_CAP) });
      if (entries.length >= MAX_ENTRIES) break;
    }
  }
  return entries;
}

async function readTranscript(
  root: string,
  childId: string,
  prompt: string | undefined,
  byteCap: number,
  logUri?: string,
): Promise<{ entries: SubagentEntry[]; truncated: boolean }> {
  const expected = await managedPath(root, ["antigravity-acp", "brain", childId, ".system_generated", "logs", "transcript.jsonl"], "file");
  if (!expected) return { entries: [], truncated: false };
  if (logUri !== undefined) {
    let named: string;
    try {
      named = fileURLToPath(logUri);
    } catch {
      return { entries: [], truncated: false };
    }
    if ((await realpath(named).catch(() => undefined)) !== expected.path) return { entries: [], truncated: false };
  }
  const handle = await open(expected.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined);
  if (!handle) return { entries: [], truncated: false };
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { entries: [], truncated: false };
    const length = Math.min(info.size, byteCap);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, info.size - length);
    const truncated = info.size > length;
    let contents = buffer.subarray(0, bytesRead).toString("utf8");
    if (truncated) contents = contents.slice(contents.indexOf("\n") + 1);
    return { entries: transcriptEntries(contents, prompt), truncated };
  } catch {
    return { entries: [], truncated: false };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readMessageFiles(root: string, conversationId: string): Promise<any[]> {
  const directory = await managedPath(root, ["antigravity-acp", "brain", conversationId, ".system_generated", "messages"], "directory");
  if (!directory) return [];
  const names = (await readdir(directory.path).catch(() => []))
    .filter((name) => name.endsWith(".json") && name !== "read.json")
    .sort()
    .slice(0, MAX_MESSAGE_FILES);
  const messages: any[] = [];
  for (const name of names) {
    const value = await readManagedFile(root, ["antigravity-acp", "brain", conversationId, ".system_generated", "messages", name], MAX_JSON_BYTES);
    if (value === undefined) continue;
    try {
      messages.push(JSON.parse(value));
    } catch {
      // ignore a torn or foreign message
    }
  }
  return messages;
}

async function detachedChildren(root: string, rootSessionId: string, launchToolCallId?: string, maxTranscriptBytes = MAX_TRANSCRIPT_BYTES): Promise<AntigravityChildWork[]> {
  const directory = await managedPath(root, ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents"], "directory");
  if (!directory) return [];
  const names = (await readdir(directory.path).catch(() => []))
    .filter((name) => name.endsWith(".json") && NATIVE_ID.test(name.slice(0, -5)))
    .sort()
    .slice(0, MAX_CHILDREN);
  const children: AntigravityChildWork[] = [];
  for (const name of names) {
    const childId = name.slice(0, -5);
    const metadata = await readJson(root, ["antigravity-acp", "brain", rootSessionId, ".system_generated", "subagents", name]);
    if (!metadata || typeof metadata !== "object") continue;
    const record = metadata as { conversationId?: unknown; subagentDescriptor?: { role?: unknown } };
    if (record.conversationId !== undefined && record.conversationId !== childId) continue;
    const messages = await readMessageFiles(root, childId);
    const launch = messages.map((message) => ({
      sender: message?.sender,
      call: message?.sourceMetadata?.tool?.toolCall,
      content: message?.content,
    })).find((entry) => entry.sender === rootSessionId && entry.call && typeof entry.call.id === "string" && LAUNCH_NAMES.has(String(entry.call.name)));
    if (launchToolCallId && launch?.call?.id !== launchToolCallId) continue;
    const args = typeof launch?.call?.argumentsJson === "string" ? (() => {
      try { return JSON.parse(launch.call.argumentsJson); } catch { return undefined; }
    })() : undefined;
    const specs = Array.isArray(args?.Subagents) ? args.Subagents : Array.isArray(args?.tasks) ? args.tasks : [];
    const first = specs[0] && typeof specs[0] === "object" ? specs[0] as Record<string, unknown> : undefined;
    const role = typeof record.subagentDescriptor?.role === "string" ? record.subagentDescriptor.role
      : typeof first?.Role === "string" ? first.Role : typeof first?.role === "string" ? first.role : undefined;
    const prompt = typeof first?.Prompt === "string" ? first.Prompt : typeof first?.prompt === "string" ? first.prompt
      : typeof launch?.content === "string" ? launch.content : undefined;
    const byteCap = Math.min(maxTranscriptBytes, MAX_TRANSCRIPT_BYTES, Math.floor(MAX_BATCH_TRANSCRIPT_BYTES / Math.max(1, names.length)));
    const transcript = await readTranscript(root, childId, prompt, byteCap);
    children.push({
      agentId: childId,
      ...(typeof launch?.call?.id === "string" ? { launchToolCallId: launch.call.id } : {}),
      ...(role ? { role } : {}),
      ...(prompt ? { prompt } : {}),
      entries: transcript.entries,
      truncated: transcript.truncated,
      source: "detached",
    });
  }
  return children;
}

async function readSwarmRoster(root: string, rootSessionId: string): Promise<AntigravitySwarmMember[]> {
  const value = await readJson(root, ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", "members.json"]);
  const members = value && typeof value === "object" && !Array.isArray(value)
    ? (value as { members?: unknown }).members
    : undefined;
  if (!members || typeof members !== "object" || Array.isArray(members)) return [];
  const result: AntigravitySwarmMember[] = [];
  for (const [name, raw] of Object.entries(members)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const member = raw as Record<string, unknown>;
    const conversationId = typeof member.conversation_id === "string" ? member.conversation_id : "";
    if (!NATIVE_ID.test(conversationId) || conversationId === rootSessionId) continue;
    const role = typeof member.role === "string" ? member.role : "worker";
    if (role === "coordinator") continue;
    const killed = member.killed === true || member.desired_state === "KILLED" || member.phase === "KILLED";
    const stopped = member.desired_state === "STOPPED" || member.phase === "STOPPED";
    const parked = member.wake_mode === "mentions" || member.wake_mode === "anything";
    const working = !killed && member.wake_mode === "working"
      && (member.desired_state === undefined || member.desired_state === "RUNNING")
      && (member.phase === undefined || member.phase === "RUNNING");
    result.push({ agentId: conversationId, name, role, killed, parked, stopped, working });
  }
  return result;
}

export async function readAntigravityChildWork(input: {
  profileDirectory: string;
  rootSessionId: string;
  launchToolCallId?: string;
  maxTranscriptBytes?: number;
}): Promise<AntigravityChildWorkResult> {
  if (!NATIVE_ID.test(input.rootSessionId)) return { children: [], swarm: [] };
  const root = await profileRoot(input.profileDirectory);
  if (!root) return { children: [], swarm: [] };
  const legacyRecords = sqliteInvokeRecords(join(root, "antigravity-acp", "conversations", `${input.rootSessionId}.db`));
  const legacy: AntigravityChildWork[] = [];
  for (const record of legacyRecords) {
    if (input.launchToolCallId && record.toolCallId !== input.launchToolCallId) continue;
    if (!record.children.length) continue;
    const byteCap = input.maxTranscriptBytes === undefined
      ? Math.min(MAX_TRANSCRIPT_BYTES, Math.floor(MAX_BATCH_TRANSCRIPT_BYTES / Math.max(1, record.children.length)))
      : Math.min(input.maxTranscriptBytes, MAX_TRANSCRIPT_BYTES);
    const transcripts = await Promise.all(record.children.map((child, index) =>
      readTranscript(root, child.conversationId, record.launches[index]?.prompt, byteCap, child.logUri)));
    for (const [index, child] of record.children.entries()) {
      const transcript = transcripts[index]!;
      const launch = record.launches[index];
      legacy.push({
        agentId: child.conversationId,
        ...(record.toolCallId ? { launchToolCallId: record.toolCallId } : {}),
        ...(launch?.role ? { role: launch.role } : {}),
        ...(launch?.prompt ? { prompt: launch.prompt } : {}),
        entries: transcript.entries,
        truncated: transcript.truncated,
        source: "sqlite",
      });
    }
  }
  const detached = await detachedChildren(root, input.rootSessionId, input.launchToolCallId, input.maxTranscriptBytes);
  const byId = new Map<string, AntigravityChildWork>();
  for (const child of [...legacy, ...detached]) if (!byId.has(child.agentId)) byId.set(child.agentId, child);
  const swarm = await readSwarmRoster(root, input.rootSessionId);
  return { children: [...byId.values()].slice(0, MAX_CHILDREN), swarm };
}
