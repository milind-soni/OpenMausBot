// Codex CLI (0.167+) stores threads as rollout JSONL files under <CODEX_HOME>/sessions/YYYY/MM/DD and zstd-compressed
// archives under <CODEX_HOME>/archived_sessions. Paginated rollouts record `history_mode: "paginated"` and chain prior
// files via `history_base: { thread_id, end_ordinal_exclusive, end_byte_offset }`.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { chatgptAccountHome } from "../../drivers/codex-account-home.ts";
import { codexHome } from "../../drivers/codex-identity.ts";
import { linkSharedCodexHome, resolveOwnCodexHome } from "../../drivers/codex-shared-home.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import {
  fileStamp, LruCache, oneLine, parseJsonLines, parseJsonObject, parseTimestampMs,
  readPlainEdgeLines, readZstdEdgeLines, writeFileAtomic, type JsonRow,
} from "../io.ts";
import type {
  AgentSessionProvider, AgentSessionSource, DiscoveredSession, NativeResumePreparation, SourceResolveContext,
} from "../provider.ts";
import { applyTranscriptBudget } from "../transcript-budget.ts";
import {
  AGENT_SESSION_MAX_BYTES, AGENT_SESSION_UUID, type AgentSessionMessage,
  type AgentSessionRead, type AgentSessionSummaryDraft, type AgentSessionTool,
} from "../types.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const CACHE_ENTRIES = 4096;
const MAX_FILES_PER_SESSION = 64;
/** Codex archives can be hundreds of megabytes; larger threads remain listed and importable but stay out of FTS5. */
const CODEX_SEARCH_MAX_BYTES = 8 * 1024 * 1024;
const UUID_PART = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ROLLOUT_FILE = /^rollout-.+\.jsonl(?:\.zst)?$/i;
const CANONICAL_ROLLOUT = new RegExp(`^rollout-(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})-(${UUID_PART})(?:_(${UUID_PART}))?\\.jsonl$`, "i");
const UUID_GLOBAL = new RegExp(UUID_PART, "gi");
const START = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-/i;
const NON_USER_SOURCE_TAGS = new Set(["subagent", "internal"]);
const NON_USER_THREAD_SOURCES = new Set(["subagent", "guardian_review", "memory_consolidation"]);
const REQUEST_MARKERS = ["\n## My request:\n", "\n## My request for Codex:\n"] as const;

const HIDDEN_TAG_BLOCKS = [
  "system-reminder", "codex_internal_context", "goal_context", "current_datetime", "skill",
  "app-context", "environment_context", "user_instructions", "permissions", "collaboration_mode", "turn_aborted",
] as const;
const HIDDEN_TAG_OPEN = new RegExp(`<(${HIDDEN_TAG_BLOCKS.join("|")})(?:\\s[^<>]*)?>`, "gi");
const HIDDEN_TAG_CLOSE = new Map<string, RegExp>(HIDDEN_TAG_BLOCKS.map((tag) => [tag, new RegExp(`</${tag}>`, "gi")]));
const UNCLOSED_HIDDEN_TAG = new RegExp(`^<(?:${HIDDEN_TAG_BLOCKS.join("|")})(?:[\\s>]|$)`, "i");
const SUPPRESSED_PREFIX = /^(?:# AGENTS\.md instructions\b|<INSTRUCTIONS>)/i;

const TOOL_ITEM_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageView", "collabAgentToolCall",
]);
const RESPONSE_CALL_TYPES = new Set(["function_call", "local_shell_call", "custom_tool_call"]);
const RESPONSE_OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output"]);

export interface CodexSessionLocator {
  /** The thread's deduplicated rollout files in chronological order. */
  files: readonly string[];
  archived: boolean;
}

const payloadOf = (row: JsonRow): JsonRow | undefined => {
  const payload = row.payload;
  return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as JsonRow) : undefined;
};

const stringField = (row: JsonRow | undefined, key: string): string =>
  row && typeof row[key] === "string" && (row[key] as string).trim() ? (row[key] as string).trim() : "";

const timestampOf = (row: JsonRow): number => parseTimestampMs(row.timestamp) ?? 0;

/** Strips `.zst` so live `.jsonl` and archived `.jsonl.zst` siblings share one deduplication key. */
export function codexRolloutAliasName(fileName: string): string {
  return fileName.toLowerCase().endsWith(".zst") ? fileName.slice(0, -".zst".length) : fileName;
}

/** Extracts the physical rollout UUID (the segment id after `_`, or the root thread id). */
export function codexPhysicalRolloutId(filePath: string): string | null {
  const alias = codexRolloutAliasName(basename(filePath));
  const match = CANONICAL_ROLLOUT.exec(alias);
  if (match) return (match[8] ?? match[7])!.toLowerCase();
  const uuids = alias.match(UUID_GLOBAL);
  return uuids?.at(-1)?.toLowerCase() ?? null;
}

function threadIdOfFile(filePath: string): string | null {
  const name = basename(filePath);
  if (!ROLLOUT_FILE.test(name)) return null;
  const alias = codexRolloutAliasName(name);
  const canonical = CANONICAL_ROLLOUT.exec(alias);
  if (canonical) return canonical[7]!.toLowerCase();
  const uuids = alias.match(UUID_GLOBAL);
  return uuids?.[0]?.toLowerCase() ?? null;
}

function startOfFile(file: string, mtime: number): number {
  const match = START.exec(basename(file));
  if (!match) return mtime;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
  return Number.isFinite(at) ? at : mtime;
}

function normalizeItemType(raw: string): string {
  switch (raw) {
    case "UserMessage": case "user_message": case "userMessage": return "userMessage";
    case "AgentMessage": case "agent_message": case "agentMessage": return "agentMessage";
    case "CommandExecution": case "command_execution": case "commandExecution": return "commandExecution";
    case "FileChange": case "file_change": case "fileChange": return "fileChange";
    case "McpToolCall": case "mcp_tool_call": case "mcpToolCall": return "mcpToolCall";
    case "WebSearch": case "web_search": case "webSearch": return "webSearch";
    case "ImageView": case "image_view": case "imageView": return "imageView";
    case "CollabAgentToolCall": case "collab_agent_tool_call": case "collabAgentToolCall": return "collabAgentToolCall";
    case "ContextCompaction": case "context_compaction": case "contextCompaction": return "contextCompaction";
    default: return raw;
  }
}

function filesUnder(root: string, archived: boolean): Array<{ file: string; archived: boolean; mtime: number; size: number }> {
  const found: Array<{ file: string; archived: boolean; mtime: number; size: number }> = [];
  let rootStats;
  try { rootStats = lstatSync(root); } catch { return found; }
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return found;
  const visit = (dir: string, depth: number) => {
    if (depth > 8) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      let stats;
      try { stats = lstatSync(path); } catch { continue; }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) { visit(path, depth + 1); continue; }
      if (!stats.isFile() || !threadIdOfFile(path)) continue;
      found.push({ file: path, archived, mtime: stats.mtimeMs, size: stats.size });
    }
  };
  visit(root, 0);
  return found;
}

export function discoverCodexSessionEntries(home: string): DiscoveredSession<CodexSessionLocator>[] {
  const groups = new Map<string, Array<{ file: string; archived: boolean; mtime: number; size: number }>>();
  for (const file of [...filesUnder(join(home, "sessions"), false), ...filesUnder(join(home, "archived_sessions"), true)]) {
    const id = threadIdOfFile(file.file);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(file);
    else groups.set(id, [file]);
  }
  const indexEntries = sessionIndex(home);
  const entries: DiscoveredSession<CodexSessionLocator>[] = [];
  for (const [id, rawFiles] of groups) {
    const byAlias = new Map<string, { file: string; archived: boolean; mtime: number; size: number }>();
    for (const file of rawFiles) {
      const alias = codexRolloutAliasName(basename(file.file));
      const previous = byAlias.get(alias);
      if (!previous || (previous.archived && !file.archived) || (previous.archived === file.archived && file.mtime > previous.mtime)) {
        byAlias.set(alias, file);
      }
    }
    const sorted = [...byAlias.values()].sort((a, b) =>
      startOfFile(a.file, a.mtime) - startOfFile(b.file, b.mtime) || a.mtime - b.mtime || a.file.localeCompare(b.file),
    );
    if (!sorted.length) continue;
    const kept = sorted.length > MAX_FILES_PER_SESSION ? sorted.slice(-MAX_FILES_PER_SESSION) : sorted;
    const normalizedId = id.toLowerCase();
    const indexEntry = indexEntries.get(normalizedId);
    entries.push({
      id: normalizedId,
      updatedAt: Math.max(...kept.map((item) => item.mtime)),
      size: kept.reduce((total, item) => total + item.size, 0),
      sidecarStamp: indexEntry ? `${indexEntry.title}\0${indexEntry.updatedAt}` : "",
      locator: {
        files: kept.map((item) => item.file),
        archived: kept.every((item) => item.archived),
      },
    });
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

function readWholeBuffer(
  file: string,
  maxBytes = AGENT_SESSION_MAX_BYTES,
): { ok: true; buffer: Buffer } | { ok: false; reason: "oversized" | "unreadable" } {
  try {
    if (statSync(file).size > maxBytes) return { ok: false, reason: "oversized" };
    if (!file.toLowerCase().endsWith(".zst")) return { ok: true, buffer: readFileSync(file) };
    const compressed = readFileSync(file);
    if (compressed.length > maxBytes) return { ok: false, reason: "oversized" };
    const decompressed = zstdDecompressSync(compressed, { maxOutputLength: maxBytes });
    return decompressed.length > maxBytes ? { ok: false, reason: "oversized" } : { ok: true, buffer: decompressed };
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ? "oversized" : "unreadable" };
  }
}

interface IndexEntry { title: string; updatedAt: number }
const indexCache = new LruCache<string, { stamp: string; entries: Map<string, IndexEntry> }>(16);

function sessionIndex(home: string): Map<string, IndexEntry> {
  const file = join(home, "session_index.jsonl");
  const stamp = fileStamp(file);
  if (!stamp) return new Map();
  const cached = indexCache.get(home);
  if (cached && cached.stamp === stamp) return cached.entries;
  const entries = new Map<string, IndexEntry>();
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      if (!line) continue;
      const row = parseJsonObject(line);
      const id = typeof row?.id === "string" ? row.id.toLowerCase() : "";
      const title = typeof row?.thread_name === "string" ? row.thread_name.trim() : "";
      if (!id || !title || !AGENT_SESSION_UUID.test(id)) continue;
      const updatedAt = typeof row?.updated_at === "string" ? Date.parse(row.updated_at) || 0 : 0;
      entries.set(id, { title, updatedAt });
    }
  } catch { /* an unreadable sidecar only costs titles */ }
  indexCache.set(home, { stamp, entries });
  return entries;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return [];
    const block = part as { type?: unknown; text?: unknown };
    return (block.type === "text" || block.type === "input_text" || block.type === "output_text" || block.type === "Text")
      && typeof block.text === "string" ? [block.text] : [];
  }).join("\n").trim();
}

/** Strips Codex-injected hidden context blocks in a single bounded scan while preserving surrounding prompt text. */
function cleanCodexUserText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || SUPPRESSED_PREFIX.test(trimmed)) return "";
  const unmatched = new Set<string>();
  const parts: string[] = [];
  let cursor = 0;
  HIDDEN_TAG_OPEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HIDDEN_TAG_OPEN.exec(trimmed)) !== null) {
    const tag = match[1]!.toLowerCase();
    if (unmatched.has(tag)) continue;
    const closeRe = HIDDEN_TAG_CLOSE.get(tag)!;
    closeRe.lastIndex = HIDDEN_TAG_OPEN.lastIndex;
    const close = closeRe.exec(trimmed);
    if (!close) {
      unmatched.add(tag);
      continue;
    }
    if (match.index > cursor) parts.push(trimmed.slice(cursor, match.index));
    cursor = close.index + close[0].length;
    HIDDEN_TAG_OPEN.lastIndex = cursor;
  }
  if (cursor < trimmed.length) parts.push(trimmed.slice(cursor));
  const cleaned = parts.join("").trim();
  if (!cleaned || SUPPRESSED_PREFIX.test(cleaned) || UNCLOSED_HIDDEN_TAG.test(cleaned)) return "";
  return cleaned;
}

/** Strips Desktop/IDE attachment context ahead of "## My request:" / "## My request for Codex:" for titles & previews. */
function codexUserRequestText(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed) return text;
  const opening = trimmed[0];
  if (opening !== "#" && opening !== "<") return text;
  if (SUPPRESSED_PREFIX.test(trimmed)) return text;
  let markerAt = -1;
  let requestStart = -1;
  for (const marker of REQUEST_MARKERS) {
    const index = text.lastIndexOf(marker);
    if (index > markerAt) {
      markerAt = index;
      requestStart = index + marker.length;
    }
  }
  return requestStart < 0 ? text : text.slice(requestStart).trim() || text;
}

function isNonUserOrigin(payload: JsonRow | undefined): boolean {
  if (!payload) return false;
  const threadSource = (stringField(payload, "thread_source") || stringField(payload, "threadSource")).toLowerCase();
  if (threadSource === "user") return false;
  if (NON_USER_THREAD_SOURCES.has(threadSource)) return true;
  const source = payload.source;
  if (typeof source === "string") return NON_USER_SOURCE_TAGS.has(source.trim().toLowerCase());
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const keys = Object.keys(source as JsonRow);
    if (keys.length === 1 && NON_USER_SOURCE_TAGS.has(keys[0]!.trim().toLowerCase())) return true;
  }
  return false;
}

function metaTitleOf(payload: JsonRow | undefined): string {
  return stringField(payload, "title") || stringField(payload, "thread_name") || stringField(payload, "threadName");
}

function itemOf(row: JsonRow): JsonRow | null {
  const payload = payloadOf(row);
  if (row.type !== "event_msg" || payload?.type !== "item_completed") return null;
  const item = payload.item;
  return item && typeof item === "object" && !Array.isArray(item) ? (item as JsonRow) : null;
}

function completedItemTextOf(row: JsonRow): { role: "user" | "bot"; text: string; id: string } | null {
  const item = itemOf(row);
  if (!item) return null;
  const type = normalizeItemType(stringField(item, "type"));
  if (type === "userMessage") {
    const text = cleanCodexUserText(contentText(item.content));
    return text ? { role: "user", text, id: stringField(item, "id") } : null;
  }
  if (type === "agentMessage") {
    const text = contentText(item.content) || stringField(item, "text");
    return text ? { role: "bot", text, id: stringField(item, "id") } : null;
  }
  return null;
}

function legacyEventTextOf(row: JsonRow): { role: "user" | "bot"; text: string; id: string } | null {
  const payload = payloadOf(row);
  if (row.type !== "event_msg" || !payload) return null;
  if (payload.type === "user_message") {
    const text = cleanCodexUserText(contentText(payload.message));
    return text ? { role: "user", text, id: "" } : null;
  }
  if (payload.type === "agent_message") {
    const text = contentText(payload.message);
    return text ? { role: "bot", text, id: "" } : null;
  }
  return null;
}

function responseTextOf(row: JsonRow): { role: "user" | "bot"; text: string; id: string } | null {
  const payload = payloadOf(row);
  if (row.type !== "response_item" || payload?.type !== "message") return null;
  const role = stringField(payload, "role");
  if (role !== "user" && role !== "assistant") return null;
  const raw = contentText(payload.content);
  if (!raw) return null;
  const text = role === "user" ? cleanCodexUserText(raw) : raw;
  return text ? { role: role === "user" ? "user" : "bot", text, id: stringField(payload, "id") } : null;
}

function anyDisplayTextOf(row: JsonRow): { role: "user" | "bot"; text: string } | null {
  return completedItemTextOf(row) ?? legacyEventTextOf(row) ?? responseTextOf(row);
}

function modelOf(rows: readonly JsonRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const payload = payloadOf(row);
    if (row.type === "turn_context" && typeof payload?.model === "string" && payload.model.trim()) return payload.model;
  }
  return null;
}

function cwdOf(rows: readonly JsonRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    const payload = payloadOf(row);
    if ((row.type === "turn_context" || row.type === "session_meta") && typeof payload?.cwd === "string" && payload.cwd.trim()) {
      return payload.cwd;
    }
  }
  return null;
}

function previewOf(rows: readonly JsonRow[]): { preview: string; previewRole: "user" | "bot" | null } {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const message = anyDisplayTextOf(rows[index]!);
    if (message) {
      const display = message.role === "user" ? codexUserRequestText(message.text) : message.text;
      return { preview: oneLine(display, PREVIEW_CHARS), previewRole: message.role };
    }
  }
  return { preview: "", previewRole: null };
}

interface CodexEdgeInfo {
  title: string;
  cwd: string | null;
  firstPrompt: string;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
  nonUserOrigin: boolean;
}

const edgeCache = new LruCache<string, { updatedAt: number; size: number; sidecarStamp: string; info: CodexEdgeInfo }>(CACHE_ENTRIES);

async function readEdgeRowsForFile(file: string): Promise<{ headRows: JsonRow[]; tailRows: JsonRow[] }> {
  if (file.toLowerCase().endsWith(".zst")) {
    const edges = await readZstdEdgeLines(file);
    return { headRows: parseJsonLines(edges.headLines), tailRows: parseJsonLines(edges.tailLines) };
  }
  let size = 0;
  try { size = statSync(file).size; } catch { return { headRows: [], tailRows: [] }; }
  const edges = readPlainEdgeLines(file, size);
  return { headRows: parseJsonLines(edges.headLines), tailRows: parseJsonLines(edges.tailLines) };
}

async function edgeInfoOf(home: string, entry: DiscoveredSession<CodexSessionLocator>): Promise<CodexEdgeInfo> {
  const key = `${home}\0${entry.locator.files.join("\n")}`;
  const cached = edgeCache.get(key);
  if (cached && cached.updatedAt === entry.updatedAt && cached.size === entry.size && cached.sidecarStamp === entry.sidecarStamp) {
    return cached.info;
  }
  const earliest = entry.locator.files[0]!;
  const latest = entry.locator.files.at(-1)!;
  const earliestEdges = await readEdgeRowsForFile(earliest);
  const latestEdges = latest === earliest ? earliestEdges : await readEdgeRowsForFile(latest);
  const earliestRows = earliestEdges.headRows;
  const headRows = latestEdges.headRows;
  const tailRows = latestEdges.tailRows;

  const firstMeta = earliestRows.find((row) => row.type === "session_meta");
  const firstMetaPayload = firstMeta ? payloadOf(firstMeta) : undefined;
  const nonUserOrigin = isNonUserOrigin(firstMetaPayload);
  const rawPrompt = earliestRows.map(anyDisplayTextOf).find((message) => message?.role === "user")?.text ?? "";
  const firstPrompt = rawPrompt ? codexUserRequestText(rawPrompt) : "";
  const createdAt = timestampOf(firstMeta ?? earliestRows.find((row) => timestampOf(row) > 0) ?? {}) || startOfFile(earliest, entry.updatedAt);
  const cwd = cwdOf(tailRows) ?? cwdOf(headRows) ?? (typeof firstMetaPayload?.cwd === "string" ? firstMetaPayload.cwd : null);
  const index = sessionIndex(home).get(entry.id);
  const title = oneLine(redactSecretsInText(index?.title || metaTitleOf(firstMetaPayload) || firstPrompt || (cwd ? basename(cwd) : "") || "Codex session"), TITLE_CHARS);
  const tailPreview = tailRows.length ? previewOf(tailRows) : null;
  const headPreview = previewOf(headRows);
  const hasMessages = earliestRows.some((row) => anyDisplayTextOf(row) !== null)
    || headRows.some((row) => anyDisplayTextOf(row) !== null)
    || tailRows.some((row) => anyDisplayTextOf(row) !== null);
  const info: CodexEdgeInfo = {
    title,
    cwd,
    firstPrompt,
    createdAt,
    preview: tailPreview?.preview || headPreview.preview,
    previewRole: tailPreview?.preview ? tailPreview.previewRole : headPreview.previewRole,
    model: modelOf(tailRows) ?? modelOf(headRows),
    hasMessages,
    nonUserOrigin,
  };
  edgeCache.set(key, { updatedAt: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, info });
  return info;
}

interface HistoryBase {
  threadId: string;
  endOrdinalExclusive: number;
  endByteOffset: number;
}

function parseHistoryBase(value: unknown): HistoryBase | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as JsonRow;
  const threadId = stringField(record, "thread_id").toLowerCase();
  const endOrdinalExclusive = record.end_ordinal_exclusive;
  const endByteOffset = record.end_byte_offset;
  if (
    !AGENT_SESSION_UUID.test(threadId)
    || typeof endOrdinalExclusive !== "number" || !Number.isSafeInteger(endOrdinalExclusive) || endOrdinalExclusive < 1
    || typeof endByteOffset !== "number" || !Number.isSafeInteger(endByteOffset) || endByteOffset < 1
  ) {
    return null;
  }
  return { threadId, endOrdinalExclusive, endByteOffset };
}

interface SegmentPlan {
  file: string;
  buffer: Buffer;
  endOrdinalExclusive?: number;
}

/**
 * Resolves the active rollout segments for a thread. When the newest file declares `history_mode: "paginated"`
 * with a `history_base`, follows that physical lineage and slices each ancestor to its exact byte/ordinal boundary
 * so reverted turns in earlier segments are never resurrected.
 */
function resolveSegments(files: readonly string[]): { segments: SegmentPlan[]; readFailed: boolean; oversized: boolean } {
  const buffers = new Map<string, Buffer>();
  const byPhysicalId = new Map<string, string>();
  let readFailed = false;
  let oversized = false;
  let totalBytes = 0;
  for (const file of files) {
    const physicalId = codexPhysicalRolloutId(file);
    if (physicalId) byPhysicalId.set(physicalId, file);
  }
  const load = (file: string): Buffer | null => {
    const existing = buffers.get(file);
    if (existing) return existing;
    const remaining = AGENT_SESSION_MAX_BYTES - totalBytes;
    if (remaining <= 0) { oversized = true; return null; }
    const loaded = readWholeBuffer(file, remaining);
    if (!loaded.ok) {
      if (loaded.reason === "oversized") oversized = true;
      else readFailed = true;
      return null;
    }
    totalBytes += loaded.buffer.length;
    buffers.set(file, loaded.buffer);
    return loaded.buffer;
  };
  const headerOf = (buffer: Buffer): JsonRow | undefined => {
    const text = buffer.subarray(0, Math.min(buffer.length, 64 * 1024)).toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) return parseJsonObject(line);
    }
    return undefined;
  };

  const newestFile = files.at(-1);
  if (!newestFile) return { segments: [], readFailed: false, oversized: false };
  const newestBuf = load(newestFile);
  if (oversized) return { segments: [], readFailed, oversized: true };
  if (newestBuf) {
    const meta = headerOf(newestBuf);
    const metaPayload = meta?.type === "session_meta" ? payloadOf(meta) : undefined;
    const paginated = stringField(metaPayload, "history_mode") === "paginated";
    const firstBase = paginated ? parseHistoryBase(metaPayload?.history_base) : null;
    if (firstBase) {
      const chain: SegmentPlan[] = [{ file: newestFile, buffer: newestBuf }];
      const visited = new Set<string>([newestFile]);
      let nextBase: HistoryBase | null = firstBase;
      while (nextBase) {
        const parentFile = byPhysicalId.get(nextBase.threadId);
        if (!parentFile || visited.has(parentFile)) {
          readFailed = true;
          break;
        }
        visited.add(parentFile);
        const rawParent = load(parentFile);
        if (!rawParent) break;
        const sliced = rawParent.subarray(0, Math.min(rawParent.length, nextBase.endByteOffset));
        chain.push({ file: parentFile, buffer: sliced, endOrdinalExclusive: nextBase.endOrdinalExclusive });
        const parentMeta = headerOf(sliced);
        const parentPayload = parentMeta?.type === "session_meta" ? payloadOf(parentMeta) : undefined;
        nextBase = stringField(parentPayload, "history_mode") === "paginated" ? parseHistoryBase(parentPayload?.history_base) : null;
      }
      return { segments: oversized ? [] : chain.reverse(), readFailed, oversized };
    }
  }

  const linear: SegmentPlan[] = [];
  for (const file of files) {
    const buffer = load(file);
    if (oversized) return { segments: [], readFailed, oversized: true };
    if (buffer) linear.push({ file, buffer });
  }
  return { segments: linear, readFailed, oversized };
}

function responseCallOf(row: JsonRow): { callId: string; name: string; input: unknown; at: number } | null {
  const payload = payloadOf(row);
  if (row.type !== "response_item" || !payload || !RESPONSE_CALL_TYPES.has(String(payload.type))) return null;
  const callId = stringField(payload, "call_id") || stringField(payload, "id");
  if (!callId) return null;
  let input: unknown = payload.arguments ?? payload.input ?? payload.action;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { /* raw string remains usable as a preview */ }
  }
  const name = stringField(payload, "name") || (payload.type === "local_shell_call" ? "shell" : "tool");
  return { callId, name, input, at: timestampOf(row) };
}

function responseOutputOf(row: JsonRow): { callId: string; output: unknown; ok: boolean } | null {
  const payload = payloadOf(row);
  if (row.type !== "response_item" || !payload || !RESPONSE_OUTPUT_TYPES.has(String(payload.type))) return null;
  const callId = stringField(payload, "call_id");
  if (!callId) return null;
  const output = payload.output;
  const record = output && typeof output === "object" && !Array.isArray(output) ? (output as JsonRow) : undefined;
  const ok = record?.success !== false && record?.is_error !== true;
  return { callId, output: record?.content ?? record?.output ?? output, ok };
}

const outputText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const fromBlocks = contentText(value);
    if (fromBlocks) return fromBlocks;
    return value.filter((item): item is string => typeof item === "string").join("\n").trim();
  }
  if (value === undefined || value === null) return "";
  try { return JSON.stringify(value); } catch { return String(value); }
};

function summaryText(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields = value as JsonRow;
  if (typeof fields.command === "string") return fields.command.replace(/\s+/g, " ").trim();
  if (Array.isArray(fields.command)) {
    const joined = fields.command.filter((part): part is string => typeof part === "string").join(" ").trim();
    if (joined) return joined;
  }
  if (typeof fields.cmd === "string") return fields.cmd.replace(/\s+/g, " ").trim();
  if (typeof fields.query === "string") return fields.query;
  return undefined;
}

function fileChangePaths(changes: unknown): string[] {
  if (Array.isArray(changes)) {
    return changes.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const path = stringField(entry as JsonRow, "path");
      return path ? [path] : [];
    });
  }
  if (changes && typeof changes === "object") return Object.keys(changes as JsonRow);
  return [];
}

function toolActivity(item: JsonRow, call: { name: string; input: unknown } | undefined, output: { output: unknown; ok: boolean } | undefined, at: number): AgentSessionMessage {
  const type = normalizeItemType(stringField(item, "type"));
  let name = call?.name || type || "tool";
  let input = call?.input;
  let summary: string | undefined;
  let result: string | undefined;
  let ok: boolean | undefined;
  if (type === "commandExecution") {
    const command = Array.isArray(item.command) ? item.command.filter((part): part is string => typeof part === "string") : [];
    const cmd = typeof item.command === "string" ? item.command : command.at(-1) ?? "";
    name = call?.name ?? "exec_command";
    input = call?.input ?? { command: cmd };
    summary = commandSummary({ command: cmd }) ?? commandSummary(input);
    result = outputText(item.aggregated_output ?? item.aggregatedOutput) || outputText(output?.output);
    const exitCode = typeof item.exit_code === "number" ? item.exit_code : typeof item.exitCode === "number" ? item.exitCode : undefined;
    ok = exitCode !== undefined ? exitCode === 0 : item.status === "completed";
  } else if (type === "mcpToolCall") {
    name = `${stringField(item, "server") || "mcp"}.${stringField(item, "tool") || "tool"}`;
    input = call?.input ?? item.arguments;
    summary = summaryText(input) ?? name;
    result = outputText((item.result as JsonRow | undefined)?.content) || outputText(output?.output);
    ok = item.status === "completed";
  } else if (type === "fileChange") {
    const paths = fileChangePaths(item.changes);
    name = call?.name ?? "apply_patch";
    input = call?.input ?? item.changes;
    summary = paths.length === 1 ? basename(paths[0]!) : paths.length > 1 ? `${paths.length} files` : "apply_patch";
    result = toolDetailPreview(item.changes);
    ok = item.status === undefined ? true : item.status !== "failed" && item.status !== "declined";
  } else if (type === "webSearch") {
    name = "web_search";
    input = call?.input ?? item.action;
    summary = stringField(item, "query") || call?.name || "web search";
    ok = true;
  } else if (type === "imageView") {
    name = "view_image";
    input = call?.input ?? { path: item.path };
    summary = typeof item.path === "string" ? basename(item.path) : "image";
    ok = true;
  } else if (type === "collabAgentToolCall") {
    name = "agent";
    input = call?.input ?? item;
    summary = stringField(item, "tool") || "agent";
    ok = item.status === "completed";
  } else {
    input = call?.input ?? item;
    summary = call?.name || type || "tool";
    result = outputText(output?.output) || undefined;
    ok = item.status === undefined ? (output?.ok ?? true) : item.status === "completed";
  }
  const inputPreview = toolDetailPreview(input);
  const tool: AgentSessionTool = {
    name,
    ...(inputPreview === undefined ? {} : { input: inputPreview }),
    ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
    ...(result !== undefined ? { output: toolDetailPreview(result) } : {}),
    ...(ok === undefined ? {} : { ok }),
  };
  return { role: "bot", kind: "activity", tool, at };
}

function isCompactionRow(row: JsonRow): boolean {
  if (row.type === "compacted") return true;
  const payload = payloadOf(row);
  if (row.type === "event_msg" && payload?.type === "context_compacted") return true;
  const item = itemOf(row);
  return item !== null && normalizeItemType(stringField(item, "type")) === "contextCompaction";
}

function parseLinesOfThread(files: readonly string[]): {
  lines: AgentSessionMessage[];
  readFailed: boolean;
  oversized: boolean;
  cwd: string | null;
  model: string | null;
  createdAt: number;
  titlePrompt: string;
  metaTitle: string;
  nonUserOrigin: boolean;
} {
  const { segments, readFailed, oversized } = resolveSegments(files);
  if (oversized) return { lines: [], readFailed, oversized: true, cwd: null, model: null, createdAt: 0, titlePrompt: "", metaTitle: "", nonUserOrigin: false };
  const lines: AgentSessionMessage[] = [];
  const seen = new Set<string>();
  const calls = new Map<string, { name: string; input: unknown; at: number }>();
  const outputs = new Map<string, { output: unknown; ok: boolean }>();
  const activeCalls = new Map<string, AgentSessionMessage>();
  let cwd: string | null = null;
  let model: string | null = null;
  let createdAt = 0;
  let titlePrompt = "";
  let metaTitle = "";
  let sawMeta = false;
  let nonUserOrigin = false;

  for (const segment of segments) {
    const rawLines = segment.buffer.toString("utf8").split(/\r?\n/).filter((line) => line.trim());
    const boundedLines = segment.endOrdinalExclusive !== undefined
      ? rawLines.slice(0, segment.endOrdinalExclusive)
      : rawLines;
    const rows = parseJsonLines(boundedLines);
    const firstMeta = rows.find((row) => row.type === "session_meta");
    const firstMetaPayload = firstMeta ? payloadOf(firstMeta) : undefined;
    if (!sawMeta && firstMeta) {
      sawMeta = true;
      if (isNonUserOrigin(firstMetaPayload)) { nonUserOrigin = true; break; }
      metaTitle = metaTitleOf(firstMetaPayload);
    }
    const isPaginated = stringField(firstMetaPayload, "history_mode") === "paginated";
    const hasCompletedText = isPaginated || rows.some((row) => completedItemTextOf(row) !== null);
    const hasLegacyEventText = !hasCompletedText && rows.some((row) => legacyEventTextOf(row) !== null);
    const eventToolIds = new Set<string>();
    for (const row of rows) {
      const item = itemOf(row);
      if (item && TOOL_ITEM_TYPES.has(normalizeItemType(stringField(item, "type")))) {
        const callId = stringField(item, "id");
        if (callId) eventToolIds.add(callId);
      }
    }
    cwd = cwdOf(rows) ?? cwd;
    model = modelOf(rows) ?? model;
    if (!createdAt) {
      const first = rows.find((row) => timestampOf(row) > 0);
      createdAt = first ? timestampOf(first) : 0;
    }
    if (!titlePrompt) {
      const rawPrompt = rows.map(anyDisplayTextOf).find((message) => message?.role === "user")?.text ?? "";
      if (rawPrompt) titlePrompt = codexUserRequestText(rawPrompt);
    }

    for (const [rowIndex, row] of rows.entries()) {
      const at = timestampOf(row);
      if (isCompactionRow(row)) {
        const key = `compaction:${at}`;
        if (!seen.has(key)) {
          seen.add(key);
          lines.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
        }
        continue;
      }
      const message = hasCompletedText
        ? completedItemTextOf(row)
        : hasLegacyEventText
          ? legacyEventTextOf(row)
          : responseTextOf(row);
      if (message) {
        const key = message.id ? `text:${message.id}:${message.role}` : `text:${message.role}:${at}:${message.text}`;
        if (!seen.has(key)) {
          seen.add(key);
          lines.push({ role: message.role, kind: "text", text: redactSecretsInText(message.text), at });
        }
      }
      const call = responseCallOf(row);
      if (call) {
        calls.set(call.callId, { name: call.name, input: call.input, at: call.at });
        if (!eventToolIds.has(call.callId)) {
          const key = `call:${call.callId}`;
          if (!seen.has(key)) {
            seen.add(key);
            const line: AgentSessionMessage = {
              role: "bot",
              kind: "activity",
              tool: { name: call.name, input: toolDetailPreview(call.input), summary: summaryText(call.input) },
              at: call.at,
            };
            lines.push(line);
            activeCalls.set(call.callId, line);
          }
        }
      }
      const responseOutput = responseOutputOf(row);
      if (responseOutput) {
        outputs.set(responseOutput.callId, { output: responseOutput.output, ok: responseOutput.ok });
        const line = activeCalls.get(responseOutput.callId);
        if (line?.tool) {
          line.tool.output = toolDetailPreview(responseOutput.output);
          line.tool.ok = responseOutput.ok;
        }
      }
      const item = itemOf(row);
      if (item && TOOL_ITEM_TYPES.has(normalizeItemType(stringField(item, "type")))) {
        const callId = stringField(item, "id");
        const key = callId ? `item:${callId}` : `item:${normalizeItemType(stringField(item, "type"))}:${at}:${rowIndex}`;
        if (!seen.has(key)) {
          seen.add(key);
          const line = toolActivity(item, calls.get(callId), outputs.get(callId), at);
          lines.push(line);
          if (callId && !line.tool?.output) activeCalls.set(callId, line);
        }
      }
    }
  }
  return { lines, readFailed, oversized: false, cwd, model, createdAt, titlePrompt, metaTitle, nonUserOrigin };
}

function titleOf(home: string, id: string, metaTitle: string, prompt: string, cwd: string | null): string {
  const index = sessionIndex(home).get(id);
  return oneLine(redactSecretsInText(index?.title || metaTitle || prompt || (cwd ? basename(cwd) : "") || "Codex session"), TITLE_CHARS);
}

export async function readCodexTranscript(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<CodexSessionLocator> } = {},
): Promise<AgentSessionRead> {
  if (!AGENT_SESSION_UUID.test(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Codex session ID." };
  const id = sessionId.toLowerCase();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Codex session is already open in another conversation." };
  const entry = options.entry ?? discoverCodexSessionEntries(home).find((candidate) => candidate.id === id);
  if (!entry) return { ok: false, reason: "not-found", error: "No Codex session with that ID was found on this computer." };
  const read = parseLinesOfThread(entry.locator.files);
  if (read.oversized) return { ok: false, reason: "oversized", error: "This Codex session's transcript is too large to import." };
  if (read.nonUserOrigin) return { ok: false, reason: "empty", error: "This Codex session has no messages to import." };
  if (!read.createdAt) read.createdAt = entry.updatedAt;
  if (!read.cwd) return { ok: false, reason: "no-cwd", error: "This Codex session records no working folder, so it can't be continued here." };
  const budgeted = applyTranscriptBudget(read.lines, { priorTruncated: read.readFailed });
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Codex session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Codex session's transcript is too large to import." };
  return {
    ok: true,
    session: {
      agent: "codex",
      id,
      title: titleOf(home, id, read.metaTitle, read.titlePrompt, read.cwd),
      cwd: read.cwd,
      model: read.model,
      createdAt: read.createdAt,
      truncated: budgeted.truncated,
      messages: budgeted.messages,
    },
  };
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * Atomically copies a thread's rollout files into another Codex home, decompressing `.zst` archives so the CLI
 * can resume the thread. Refreshes an existing target copy when the source is strictly newer; never overwrites a
 * newer copy in the target home.
 */
export function copyCodexSession(home: string, sessionId: string, targetHome: string): { ok: boolean; copied: number; error?: string } {
  if (!AGENT_SESSION_UUID.test(sessionId)) return { ok: false, copied: 0, error: "That is not a Codex session ID." };
  const sameHome = safeRealpath(home) === safeRealpath(targetHome);
  const entry = discoverCodexSessionEntries(home).find((candidate) => candidate.id === sessionId.toLowerCase());
  if (!entry) return { ok: false, copied: 0, error: "No Codex session with that ID was found on this computer." };
  if (sameHome && !entry.locator.files.some((file) => file.toLowerCase().endsWith(".zst"))) return { ok: true, copied: 0 };
  let copied = 0;
  let present = 0;
  for (const file of entry.locator.files) {
    const isCompressed = file.toLowerCase().endsWith(".zst");
    if (sameHome && !isCompressed) { present += 1; continue; }
    let sourceStat;
    try { sourceStat = statSync(file); } catch (error) { return { ok: false, copied, error: `The Codex session could not be read from ${file}: ${error instanceof Error ? error.message : String(error)}` }; }
    const name = codexRolloutAliasName(basename(file));
    const start = START.exec(name);
    const date = start ? [start[1]!, start[2]!, start[3]!] : [];
    const target = date.length === 3 ? join(targetHome, "sessions", ...date, name) : join(targetHome, "sessions", name);
    let existingTarget: ReturnType<typeof lstatSync> | null = null;
    try { existingTarget = lstatSync(target); } catch { existingTarget = null; }
    if (existingTarget) {
      const targetMs = Math.floor(existingTarget.mtimeMs);
      const sourceMs = Math.floor(sourceStat.mtimeMs);
      const strictlyNewer = targetMs > sourceMs;
      const sameTimeAndSize = targetMs === sourceMs && (isCompressed || existingTarget.size === sourceStat.size);
      if (sameHome || strictlyNewer || sameTimeAndSize) {
        present += 1;
        continue;
      }
    }
    const read = readWholeBuffer(file);
    if (!read.ok) {
      return {
        ok: false,
        copied,
        error: read.reason === "oversized"
          ? "This Codex session's transcript is too large to import."
          : `The Codex session could not be read from ${file}.`,
      };
    }
    try {
      writeFileAtomic(target, read.buffer, 0o600);
      try { utimesSync(target, sourceStat.atime, sourceStat.mtime); } catch {}
      copied += 1;
    } catch (error) {
      return { ok: false, copied, error: `The Codex session could not be copied into ${targetHome}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!copied && !present) return { ok: false, copied, error: "The Codex session could not be copied into this account's Codex home." };
  return { ok: true, copied };
}

export const CodexSessionProvider: AgentSessionProvider<CodexSessionLocator> = {
  id: "codex",
  displayName: "Codex",
  nativeDriverKinds: ["codex"],
  maxSearchIndexBytes: CODEX_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => AGENT_SESSION_UUID.test(id),
  normalizeSessionId: (id) => id.trim().toLowerCase(),
  defaultHome: (env) => codexHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const home = codexHome(ctx.env);
    if (!home) return { refusal: "This computer has no Codex home to read sessions from." };
    if (!ctx.isNative) return { agent: "codex", home, native: false, nonNativeReason: "cross-agent" };
    const config = ctx.entry.config as { authMode?: unknown; managed?: unknown; endpoint?: unknown } | undefined;
    if (config?.managed === true || Boolean(config?.managed)) {
      return { agent: "codex", home, native: false, nonNativeReason: "managed" };
    }
    if (config?.endpoint) {
      return { agent: "codex", home, native: false, nonNativeReason: "custom-endpoint" };
    }
    if (config?.authMode === "chatgpt-plan") {
      return {
        agent: "codex",
        home,
        instanceId: ctx.instanceId,
        targetHome: chatgptAccountHome(ctx.instanceId, ctx.dataDir),
        native: true,
      };
    }
    const effectiveEnv: Record<string, string | undefined> = { ...ctx.env, ...ctx.entry.environment };
    const resolved = resolveOwnCodexHome(effectiveEnv, ctx.instanceId, ctx.dataDir);
    return {
      agent: "codex",
      home,
      instanceId: ctx.instanceId,
      targetHome: resolved?.targetHome ?? home,
      ...(resolved?.isolated ? { linkFromHome: resolved.personHome } : {}),
      native: true,
    };
  },

  async discover(home) {
    return discoverCodexSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = await edgeInfoOf(home, entry);
    if (info.nonUserOrigin || !info.hasMessages) return null;
    const projectKey = info.cwd ?? `codex:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Codex session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readCodexTranscript(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `codex:${home}`;
  },

  async prepareNativeResume(source, transcript): Promise<NativeResumePreparation> {
    if (!source.targetHome) return { ok: true, resumeCursor: transcript.id };
    if (source.linkFromHome) {
      let linked = false;
      try { linked = linkSharedCodexHome(source.linkFromHome, source.targetHome, "person"); } catch { linked = false; }
      if (!linked) {
        return { ok: false, warning: `codex: imported session ${transcript.id} will continue from its transcript: could not link shared Codex login into ${source.targetHome}` };
      }
    }
    const copied = copyCodexSession(source.home, transcript.id, source.targetHome);
    if (!copied.ok) {
      return { ok: false, warning: `codex: imported session ${transcript.id} will continue from its transcript: ${copied.error}` };
    }
    return { ok: true, resumeCursor: transcript.id };
  },
};
