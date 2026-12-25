// Tees every provider-native message beside the canonical stream, so protocol drift shows up in a diff. Lines are held
// per thread and appended together every FLUSH_MS, when a caller flushes, and at exit.
import { appendFileSync, unlinkSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";

import { NATIVE_DIR } from "../config.ts";
import { redactSecrets } from "../redact.ts";
import { capThreadLog, currentThreadLogCap, forgetThreadLogSize } from "../thread-log-rotation.ts";

const INLINE_DATA_CHARS = 1024;
const DATA_URL = /^data:[^,;]{0,100};base64,/;
const FLUSH_MS = 250;
const MAX_HELD_CHARS = 256 * 1024;

const held = new Map<string, string[]>();
let heldChars = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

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
    line = JSON.stringify({ at: new Date().toISOString(), ...entry, msg: redactSecrets(withoutInlineData(entry.msg)) }) + "\n";
  } catch {
    return;
  }
  const lines = held.get(threadId);
  if (lines) lines.push(line);
  else held.set(threadId, [line]);
  heldChars += line.length;
  // What OpenMausBot sent is a few lines a turn, and the line a bug report most needs: it lands at once.
  if (entry.dir === "out") void flushNativeLog(threadId);
  else if (heldChars >= MAX_HELD_CHARS) void flushNativeLogs();
  else if (!timer) {
    timer = setTimeout(() => void flushNativeLogs(), FLUSH_MS);
    timer.unref?.();
  }
}

// Writes chain per file, so a thread's lines keep their order and a stalled log target queues on libuv's
// thread pool instead of freezing the server's event loop.
const writes = new Map<string, Promise<void>>();

/** What a thread's log still owes the disk, one entry per flush, so the oldest can be dropped whole. */
interface Waiting {
  payloads: string[];
  chars: number;
}
const waiting = new Map<string, Waiting>();

/** What a stalled log target may hold for one thread before its oldest queued lines are dropped. */
const MAX_WAITING_CHARS = 4 * 1024 * 1024;

/** Resolves once every line queued for this thread so far is durable; the write itself runs off the event loop. */
export function flushNativeLog(threadId: string): Promise<void> {
  const file = join(NATIVE_DIR, `${threadId}.ndjson`);
  const lines = take(threadId);
  if (lines) {
    queue(threadId, lines.join(""));
    const write = (writes.get(file) ?? Promise.resolve())
      .then(async () => {
        for (;;) {
          const queued = waiting.get(threadId);
          if (!queued || queued.payloads.length === 0) return;
          waiting.delete(threadId);
          const payload = queued.payloads.join("");
          try {
            await appendFile(file, payload, { mode: 0o600 });
            await capThreadLog(file, currentThreadLogCap(), Buffer.byteLength(payload));
          } catch {
            forgetThreadLogSize(file);
          }
        }
      })
      .finally(() => {
        if (writes.get(file) === write) writes.delete(file);
      });
    writes.set(file, write);
  }
  return writes.get(file) ?? Promise.resolve();
}

function queue(threadId: string, payload: string): void {
  const queued = waiting.get(threadId) ?? { payloads: [], chars: 0 };
  queued.payloads.push(payload);
  queued.chars += payload.length;
  let dropped = 0;
  while (queued.chars > MAX_WAITING_CHARS && queued.payloads.length > 1) {
    const oldest = queued.payloads.shift();
    if (oldest === undefined) break;
    queued.chars -= oldest.length;
    dropped += oldest.length;
  }
  if (dropped > 0) console.error(`native log: dropped ${dropped} queued characters for ${threadId}; its log target is not keeping up.`);
  waiting.set(threadId, queued);
}

export function flushNativeLogs(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  for (const threadId of Array.from(held.keys())) void flushNativeLog(threadId);
  return Promise.all(writes.values()).then(() => undefined);
}

/** A thread's held and queued lines are dropped, so a later flush starts its log again. */
export function discardNativeLog(threadId: string): void {
  take(threadId);
  waiting.delete(threadId);
}

/** The thread's log is gone: its lines are dropped, and nothing may bring that log back. */
export function removeNativeLog(threadId: string): void {
  discardNativeLog(threadId);
  const file = join(NATIVE_DIR, `${threadId}.ndjson`);
  // A write that started before the removal can still recreate the file, so it goes once that write settles.
  void (writes.get(file) ?? Promise.resolve()).then(() => { try { unlinkSync(file); } catch {} });
}

function take(threadId: string): string[] | undefined {
  const lines = held.get(threadId);
  if (!lines) return undefined;
  held.delete(threadId);
  for (const line of lines) heldChars -= line.length;
  return lines;
}

// 'exit' runs no asynchronous work, so the lines still held or queued at shutdown go out with one synchronous
// append; the size cap resumes on the next run's first flush.
process.once("exit", () => {
  for (const threadId of new Set([...held.keys(), ...waiting.keys()])) {
    const queued = waiting.get(threadId)?.payloads ?? [];
    waiting.delete(threadId);
    const lines = take(threadId);
    const payload = [...queued, ...(lines ?? [])].join("");
    if (!payload) continue;
    const file = join(NATIVE_DIR, `${threadId}.ndjson`);
    try {
      appendFileSync(file, payload, { mode: 0o600 });
    } catch {
      forgetThreadLogSize(file);
    }
  }
});
