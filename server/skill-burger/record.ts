// Human demonstrations saved for a burger: one JSONL file per recording, one header line and one step per line, under
// <dataDir>/recordings/<bot>/<id>.jsonl. The folder is 0700 and the file 0600: a demonstration can hold anything the
// person typed, even after normalization only keeps non-secret steps.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { RECORDED_MAX_BYTES, normalizeTrace, type RecordedEvent, type RecordedTrace } from "../../shared/skill-burger/record.ts";
import { writeFileAtomic } from "../atomic.ts";

export const RECORDINGS_DIR = "recordings";
const MAX_HEADER_BYTES = 8_192;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

interface RecordingHeader {
  v: 1;
  botId: string;
  threadId?: string;
  intent?: string;
  startedAt: number;
  endedAt?: number;
  truncated?: boolean;
  /** How many step lines follow the header. */
  count: number;
}

export interface SavedRecording {
  id: string;
  botId: string;
  threadId?: string;
  intent?: string;
  startedAt: number;
  endedAt?: number;
  count: number;
  truncated?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isSafeId = (value: string): boolean => SAFE_ID.test(value);
const bytesOf = (text: string) => Buffer.byteLength(text, "utf8");

export function recordingsDirectory(dataDir: string, botId: string): string {
  if (!isSafeId(botId)) throw new Error(`Not a bot id: ${botId}`);
  return join(dataDir, RECORDINGS_DIR, botId);
}

export function recordingPath(dataDir: string, botId: string, id: string): string {
  if (!isSafeId(id)) throw new Error(`Not a recording id: ${id}`);
  return join(recordingsDirectory(dataDir, botId), `${id}.jsonl`);
}

export interface SaveRecordingInput {
  dataDir: string;
  botId: string;
  threadId?: string;
  intent?: string;
  id?: string;
  /** A trace, or an object with `events` (the route accepts either). */
  trace: unknown;
}

function recordingTrace(input: SaveRecordingInput): RecordedTrace {
  const source = Array.isArray(input.trace) ? { events: input.trace } : isRecord(input.trace) ? input.trace : {};
  return normalizeTrace({
    ...source,
    botId: input.botId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.intent ? { intent: input.intent } : {}),
  });
}

export function saveRecording(input: SaveRecordingInput): SavedRecording | { error: string } {
  if (!isSafeId(input.botId)) return { error: "Not a bot id." };
  const trace = recordingTrace(input);
  if (!trace.events.length) return { error: "The recording has no steps to keep." };
  const id = input.id ?? randomUUID();
  if (!isSafeId(id)) return { error: "Use lowercase letters, numbers, dots and hyphens for the recording id." };
  const header: RecordingHeader = {
    v: 1,
    botId: input.botId,
    ...(trace.threadId ? { threadId: trace.threadId } : {}),
    ...(trace.intent ? { intent: trace.intent } : {}),
    startedAt: trace.startedAt,
    ...(trace.endedAt !== undefined ? { endedAt: trace.endedAt } : {}),
    ...(trace.truncated ? { truncated: true } : {}),
    count: trace.events.length,
  };
  const headerLine = JSON.stringify(header);
  const body = `${headerLine}\n${trace.events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  if (bytesOf(headerLine) > MAX_HEADER_BYTES || bytesOf(body) > RECORDED_MAX_BYTES + MAX_HEADER_BYTES) {
    return { error: "The recording is too large to save." };
  }
  const directory = recordingsDirectory(input.dataDir, input.botId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileAtomic(recordingPath(input.dataDir, input.botId, id), body, { mode: 0o600 });
  return {
    id,
    botId: input.botId,
    ...(trace.threadId ? { threadId: trace.threadId } : {}),
    ...(trace.intent ? { intent: trace.intent } : {}),
    startedAt: trace.startedAt,
    ...(trace.endedAt !== undefined ? { endedAt: trace.endedAt } : {}),
    count: trace.events.length,
    ...(trace.truncated ? { truncated: true } : {}),
  };
}

function headerOf(path: string): RecordingHeader | null {
  try {
    const [first] = readFileSync(path, "utf8").split("\n", 1);
    const value: unknown = JSON.parse(first ?? "");
    if (!isRecord(value) || value.v !== 1 || typeof value.botId !== "string" || typeof value.startedAt !== "number") return null;
    return value as unknown as RecordingHeader;
  } catch {
    return null;
  }
}

export function readRecording(dataDir: string, botId: string, id: string): RecordedTrace | null {
  let path: string;
  try { path = recordingPath(dataDir, botId, id); } catch { return null; }
  try {
    const [first, ...lines] = readFileSync(path, "utf8").split("\n").filter((line) => line.trim());
    const header: unknown = JSON.parse(first ?? "");
    if (!isRecord(header) || header.v !== 1 || typeof header.startedAt !== "number") return null;
    const events = lines.flatMap((line) => {
      try {
        const event: unknown = JSON.parse(line);
        return isRecord(event) && typeof event.kind === "string" && typeof event.at === "number" ? [event as unknown as RecordedEvent] : [];
      } catch {
        return [];
      }
    });
    return {
      version: 1,
      ...(typeof header.botId === "string" ? { botId: header.botId } : {}),
      ...(typeof header.threadId === "string" ? { threadId: header.threadId } : {}),
      ...(typeof header.intent === "string" ? { intent: header.intent } : {}),
      startedAt: header.startedAt,
      ...(typeof header.endedAt === "number" ? { endedAt: header.endedAt } : {}),
      ...(header.truncated === true ? { truncated: true } : {}),
      events,
    };
  } catch {
    return null;
  }
}

/** Drops one saved demonstration; false when there is no such file under this bot. */
export function removeRecording(dataDir: string, botId: string, id: string): boolean {
  let path: string;
  try { path = recordingPath(dataDir, botId, id); } catch { return false; }
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

export function listRecordings(dataDir: string, botId: string): SavedRecording[] {
  let files: string[];
  try { files = readdirSync(recordingsDirectory(dataDir, botId)); } catch { return []; }
  return files
    .filter((file) => file.endsWith(".jsonl"))
    .flatMap((file) => {
      const id = file.slice(0, -".jsonl".length);
      if (!isSafeId(id)) return [];
      const header = headerOf(join(recordingsDirectory(dataDir, botId), file));
      if (!header) return [];
      return [{
        id,
        botId: header.botId,
        ...(header.threadId ? { threadId: header.threadId } : {}),
        ...(header.intent ? { intent: header.intent } : {}),
        startedAt: header.startedAt,
        ...(header.endedAt !== undefined ? { endedAt: header.endedAt } : {}),
        count: typeof header.count === "number" ? header.count : 0,
        ...(header.truncated ? { truncated: true } : {}),
      }];
    })
    .sort((a, b) => b.startedAt - a.startedAt);
}
