// Tees every provider-native message beside the canonical stream, so protocol drift shows up in a diff. Lines are held
// per thread and appended together every FLUSH_MS, when a caller flushes, and at exit. Appends run off the event loop: a
// log on a disk that does not answer keeps its own lines waiting, never the server.
import { appendFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { NATIVE_DIR } from "../config.ts";
import { redactSecrets } from "../redact.ts";
import { appendThreadLog, STUCK_MS } from "../thread-log-rotation.ts";

const INLINE_DATA_CHARS = 1024;
const DATA_URL = /^data:[^,;]{0,100};base64,/;
const FLUSH_MS = 250;
const MAX_HELD_CHARS = 256 * 1024;
/** Appends at once. One that is stuck keeps a thread of libuv's pool, which has four unless set otherwise and serves
 * every other file as well. */
const MAX_APPENDS = 2;
/** What a stuck log may hold back; past it, the lines it holds are dropped and counted. */
const MAX_STUCK_CHARS = 1024 * 1024;

interface Append {
  written: Promise<void>;
  done: () => void;
  since: number;
}

/** The lines each thread's log still has to take, and how many were dropped before them. */
const held = new Map<string, { lines: string[]; chars: number; dropped: number }>();
/** The appends that wait for their turn, by thread; each takes all the lines held by then. */
const waiting = new Map<string, Append>();
/** The appends under way, by thread; `payload` is empty once it is in the file. */
const writing = new Map<string, Append & { payload: string }>();
let timer: ReturnType<typeof setTimeout> | null = null;

const nativeLog = (threadId: string) => join(NATIVE_DIR, `${threadId}.ndjson`);
const logLine = (entry: { dir: "in" | "out"; source: string; msg: unknown }) => `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
const stuck = (append: Append | undefined) => append !== undefined && Date.now() - append.since > STUCK_MS;

function carriesBase64(record: Record<string, unknown>): boolean {
  return record.type === "base64" || record.type === "image" || imageMedia(record);
}

function imageMedia(record: Record<string, unknown>): boolean {
  const media = record.media_type ?? record.mimeType ?? record.mime_type;
  return typeof media === "string" && media.startsWith("image/");
}

/** Screenshots and files inline as base64 carry no protocol shape, only their length. */
function withoutInlineData(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > INLINE_DATA_CHARS && DATA_URL.test(value) ? `[data URL: ${value.length} chars]` : value;
  }
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = withoutInlineData(item, depth + 1);
      changed ||= next !== item;
      return next;
    });
    return changed ? items : value;
  }
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(record)) {
    const next = key === "data" && typeof child === "string" && child.length > INLINE_DATA_CHARS && carriesBase64(record)
      ? `[${record.type === "image" || imageMedia(record) ? "image" : "base64"} data: ${child.length} base64 chars]`
      : withoutInlineData(child, depth + 1);
    if (next !== child) (copy ??= { ...record })[key] = next;
  }
  return copy ?? value;
}

/** A fragment a later record of the same protocol carries whole: Claude Code's content_block_delta stream events (then
 * the assistant message), Codex app-server item deltas (then item/completed), Pi's message and tool updates (then
 * message_end and tool_execution_end). */
export function streamedFragment(source: string, msg: unknown): boolean {
  if (msg === null || typeof msg !== "object") return false;
  const record = msg as Record<string, unknown>;
  if (source === "claude.sdk.message") return record.type === "stream_event" && (record.event as { type?: unknown } | undefined)?.type === "content_block_delta";
  if (source === "codex.app-server") return typeof record.method === "string" && record.method.startsWith("item/") && /delta$/i.test(record.method);
  if (source === "pi.rpc") return record.type === "message_update" || record.type === "tool_execution_update";
  return false;
}

export function appendNative(threadId: string, entry: { dir: "in" | "out"; source: string; msg: unknown }) {
  if (streamedFragment(entry.source, entry.msg)) return;
  let line: string;
  try {
    // Session setup carries agent credentials (boat/comms tokens, MCP headers) and
    // people paste these logs into bug reports, so values are masked.
    line = logLine({ ...entry, msg: redactSecrets(withoutInlineData(entry.msg)) });
  } catch {
    return;
  }
  const log = held.get(threadId) ?? { lines: [], chars: 0, dropped: 0 };
  held.set(threadId, log);
  if (log.chars >= MAX_STUCK_CHARS && stuck(waiting.get(threadId))) {
    log.dropped += log.lines.length;
    log.lines = [];
    log.chars = 0;
  }
  log.lines.push(line);
  log.chars += line.length;
  // What OpenMausBot sent is a few lines a turn, and the line a bug report most needs: it is written at once.
  if (entry.dir === "out" || log.chars >= MAX_HELD_CHARS) append(threadId);
  else if (!timer) {
    timer = setTimeout(appendAll, FLUSH_MS);
    timer.unref?.();
  }
}

/** Resolves once every line this thread holds is in its log, or could not be written. */
export function flushNativeLog(threadId: string): Promise<void> {
  append(threadId);
  return (waiting.get(threadId) ?? writing.get(threadId))?.written ?? Promise.resolve();
}

export function flushNativeLogs(): Promise<void> {
  appendAll();
  return Promise.all([...writing.keys(), ...waiting.keys()].map(flushNativeLog)).then(() => undefined);
}

/** No line of this thread waits for its log, and no append is under way. */
export const nativeLogQuiet = (threadId: string): boolean => !held.has(threadId) && !writing.has(threadId);

/** A deleted thread's lines are dropped, so nothing written later recreates its log. */
export function discardNativeLog(threadId: string): void {
  held.delete(threadId);
  const write = writing.get(threadId);
  if (write) write.payload = "";
}

function appendAll(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  for (const threadId of held.keys()) append(threadId);
}

function append(threadId: string): void {
  if (held.has(threadId) && !waiting.has(threadId)) {
    let done!: () => void;
    const written = new Promise<void>((resolve) => { done = resolve; });
    waiting.set(threadId, { written, done, since: Date.now() });
  }
  startAppends();
}

/** One append to a log at a time, so its lines keep their order. */
function startAppends(): void {
  for (const [threadId, next] of waiting) {
    if (writing.size >= MAX_APPENDS) return;
    if (writing.has(threadId)) continue;
    waiting.delete(threadId);
    const payload = take(threadId);
    if (!payload) {
      next.done();
      continue;
    }
    const write = { ...next, payload, since: Date.now() };
    writing.set(threadId, write);
    void appendThreadLog(nativeLog(threadId), payload, async (path, data, options) => {
      await appendFile(path, data, options);
      write.payload = "";
    }).catch(() => undefined).finally(() => {
      writing.delete(threadId);
      write.done();
      startAppends();
    });
  }
}

function take(threadId: string): string {
  const log = held.get(threadId);
  if (!log) return "";
  held.delete(threadId);
  const gap = log.dropped ? logLine({ dir: "in", source: "openmausbot.native-log", msg: { droppedLines: log.dropped } }) : "";
  return gap + log.lines.join("");
}

// 'exit' runs no asynchronous work, so one synchronous append writes what is held, and first what an append cut off by
// the exit had not written yet: a line twice is better than a line lost.
process.once("exit", () => {
  // With every append stuck, a log that waited behind them may well be on the same disk.
  const allStuck = writing.size >= MAX_APPENDS && [...writing.values()].every(stuck);
  for (const threadId of new Set([...writing.keys(), ...held.keys()])) {
    const cut = writing.get(threadId);
    // Writing to a stuck log would never return, and the other logs' lines are still to come.
    if ((cut?.payload && stuck(cut)) || (allStuck && stuck(waiting.get(threadId)))) continue;
    const payload = (cut?.payload ?? "") + take(threadId);
    try {
      if (payload) appendFileSync(nativeLog(threadId), payload, { mode: 0o600 });
    } catch {}
  }
});
