// Codex CLI (0.167+) stores threads as rollout JSONL files under <CODEX_HOME>/sessions/YYYY/MM/DD and zstd-compressed
// archives under <CODEX_HOME>/archived_sessions. Paginated rollouts record `history_mode: "paginated"` and chain prior
// files via `history_base: { thread_id, end_ordinal_exclusive, end_byte_offset }`.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { isMainThread } from "node:worker_threads";
import { zstdDecompress, zstdDecompressSync } from "node:zlib";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { chatgptAccountHome } from "../../drivers/codex-account-home.ts";
import { codexHome } from "../../drivers/codex-identity.ts";
import { linkSharedCodexHome, resolveOwnCodexHome } from "../../drivers/codex-shared-home.ts";
import { toolDetailPreview } from "../../tool-summary.ts";
import {
  fileStamp, forEachNonEmptyLine, forEachNonEmptyLineBuffer, LruCache, oneLine, parseJsonObject,
  readAdaptivePlainEdgeLines, readZstdEdgeLines, writeFileAtomic, type JsonRow,
} from "../io.ts";
import type {
  AgentSessionProvider, AgentSessionSource, DiscoveredSession, NativeResumePreparation, SourceResolveContext,
} from "../provider.ts";
import { applyTranscriptBudget } from "../transcript-budget.ts";
import {
  AGENT_SESSION_MAX_BYTES, AGENT_SESSION_UUID, type AgentSessionMessage,
  type AgentSessionRead, type AgentSessionSummaryDraft,
} from "../types.ts";
import {
  contentText, normalizeItemType, payloadOf, responseCallOf, responseOutputOf,
  stringField, summaryText, timestampOf, TOOL_ITEM_TYPES, toolActivity,
} from "./codex-tools.ts";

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

export interface CodexSessionLocator {
  /** The thread's deduplicated rollout files in chronological order. */
  files: readonly string[];
  archived: boolean;
}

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

function startOfFile(file: string, mtime: number): number {
  const match = START.exec(basename(file));
  if (!match) return mtime;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6]));
  return Number.isFinite(at) ? at : mtime;
}

const CODEX_DEAD_LINE = /"type"\s*:\s*"(?:magpie_reasoning|token_count|token_usage_record|world_state|agent_reasoning|item_started|exec_command_output_delta|reasoning)"/;
const CODEX_TOOL_ONLY_LINE = /"type"\s*:\s*"(?:function_call|function_call_output|custom_tool_call|custom_tool_call_output|local_shell_call|local_shell_call_output|CommandExecution|command_execution|commandExecution|FileChange|file_change|fileChange|McpToolCall|mcp_tool_call|mcpToolCall|WebSearch|web_search|webSearch|ImageView|image_view|imageView|CollabAgentToolCall|collab_agent_tool_call|collabAgentToolCall)"/;
const CODEX_KEEP_TEXT_LINE = /"type"\s*:\s*"(?:session_meta|turn_context|compacted|context_compacted|ContextCompaction|context_compaction|contextCompaction|UserMessage|user_message|userMessage|AgentMessage|agent_message|agentMessage|message)"/;
const CODEX_NON_USER_HINT = /"(?:thread_source|threadSource)"\s*:\s*"(?:subagent|guardian_review|memory_consolidation)"|"(?:source|subagent|internal)"\s*:\s*(?:"(?:subagent|internal)"|\{)/i;
const zstdDecompressAsync = promisify(zstdDecompress);

function shouldSkipCodexLine(line: string, textOnly: boolean): boolean {
  if (!line) return true;
  const probe = line.length > 384 ? line.slice(0, 384) : line;
  const target = probe.includes('"type"') ? probe : line;
  if (CODEX_DEAD_LINE.test(target)) return true;
  if (!textOnly) return false;
  if (!CODEX_KEEP_TEXT_LINE.test(target)) return true;
  return CODEX_TOOL_ONLY_LINE.test(target) && !target.includes("UserMessage") && !target.includes("AgentMessage");
}

function parseCodexLinesFiltered(lines: readonly string[], textOnly: boolean): JsonRow[] {
  const rows: JsonRow[] = [];
  for (const line of lines) {
    if (shouldSkipCodexLine(line, textOnly)) continue;
    const row = parseJsonObject(line);
    if (row) rows.push(row);
  }
  return rows;
}

const B_CODEX_TYPE = Buffer.from('"type"');

function shouldSkipCodexBufferLine(buf: Buffer, start: number, end: number, textOnly: boolean): boolean {
  const len = end - start;
  if (len <= 0) return true;
  const probeLen = Math.min(len, 384);
  const probeBuf = buf.subarray(start, start + probeLen);
  const probe = probeBuf.indexOf(B_CODEX_TYPE) >= 0
    ? buf.toString("utf8", start, start + probeLen)
    : buf.toString("utf8", start, end);
  if (CODEX_DEAD_LINE.test(probe)) return true;
  if (!textOnly) return false;
  if (!CODEX_KEEP_TEXT_LINE.test(probe)) return true;
  return CODEX_TOOL_ONLY_LINE.test(probe) && !probe.includes("UserMessage") && !probe.includes("AgentMessage");
}

interface CodexDirCacheEntry {
  mtimeMs: number;
  subdirs: string[];
  files: Array<{ file: string; id: string; alias: string; startAt: number | null }>;
}

const codexDirCache = new LruCache<string, CodexDirCacheEntry>(1024);

function cachedCodexDir(dir: string): CodexDirCacheEntry | null {
  let stats;
  try {
    stats = lstatSync(dir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const cached = codexDirCache.get(dir);
  if (cached && cached.mtimeMs === stats.mtimeMs) return cached;
  let dirents;
  try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const subdirs: string[] = [];
  const files: Array<{ file: string; id: string; alias: string; startAt: number | null }> = [];
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue;
    const path = join(dir, dirent.name);
    if (dirent.isDirectory()) { subdirs.push(path); continue; }
    if (!dirent.isFile() || !ROLLOUT_FILE.test(dirent.name)) continue;
    const alias = codexRolloutAliasName(dirent.name);
    const canonical = CANONICAL_ROLLOUT.exec(alias);
    if (canonical) {
      const at = Date.UTC(
        Number(canonical[1]), Number(canonical[2]) - 1, Number(canonical[3]),
        Number(canonical[4]), Number(canonical[5]), Number(canonical[6]),
      );
      files.push({ file: path, id: canonical[7]!.toLowerCase(), alias, startAt: Number.isFinite(at) ? at : null });
      continue;
    }
    const uuids = alias.match(UUID_GLOBAL);
    const id = uuids?.[0]?.toLowerCase();
    if (!id) continue;
    const m = START.exec(alias);
    const at = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) : NaN;
    files.push({ file: path, id, alias, startAt: Number.isFinite(at) ? at : null });
  }
  const entry: CodexDirCacheEntry = { mtimeMs: stats.mtimeMs, subdirs, files };
  codexDirCache.set(dir, entry);
  return entry;
}

function filesUnder(root: string, archived: boolean): Array<{ file: string; id: string; alias: string; startAt: number; archived: boolean; mtime: number; size: number }> {
  const found: Array<{ file: string; id: string; alias: string; startAt: number; archived: boolean; mtime: number; size: number }> = [];
  const visit = (dir: string, depth: number) => {
    if (depth > 8) return;
    const entry = cachedCodexDir(dir);
    if (!entry) return;
    for (const sub of entry.subdirs) visit(sub, depth + 1);
    for (const item of entry.files) {
      let stats;
      try { stats = lstatSync(item.file); } catch { continue; }
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      found.push({
        file: item.file,
        id: item.id,
        alias: item.alias,
        startAt: item.startAt ?? stats.mtimeMs,
        archived,
        mtime: stats.mtimeMs,
        size: stats.size,
      });
    }
  };
  visit(root, 0);
  return found;
}

export function discoverCodexSessionEntries(home: string): DiscoveredSession<CodexSessionLocator>[] {
  const groups = new Map<string, Array<{ file: string; id: string; alias: string; startAt: number; archived: boolean; mtime: number; size: number }>>();
  for (const file of [...filesUnder(join(home, "sessions"), false), ...filesUnder(join(home, "archived_sessions"), true)]) {
    const group = groups.get(file.id);
    if (group) group.push(file);
    else groups.set(file.id, [file]);
  }
  const indexEntries = sessionIndex(home);
  const entries: DiscoveredSession<CodexSessionLocator>[] = [];
  for (const [id, rawFiles] of groups) {
    const byAlias = new Map<string, { file: string; startAt: number; archived: boolean; mtime: number; size: number }>();
    for (const file of rawFiles) {
      const previous = byAlias.get(file.alias);
      if (!previous || (previous.archived && !file.archived) || (previous.archived === file.archived && file.mtime > previous.mtime)) {
        byAlias.set(file.alias, file);
      }
    }
    const sorted = [...byAlias.values()].sort((a, b) => a.startAt - b.startAt || a.mtime - b.mtime || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    if (!sorted.length) continue;
    const kept = sorted.length > MAX_FILES_PER_SESSION ? sorted.slice(-MAX_FILES_PER_SESSION) : sorted;
    const indexEntry = indexEntries.get(id);
    entries.push({
      id,
      updatedAt: Math.max(...kept.map((item) => item.mtime)),
      size: kept.reduce((total, item) => total + item.size, 0),
      sidecarStamp: indexEntry ? indexEntry.stamp : "",
      locator: { files: kept.map((item) => item.file), archived: kept.every((item) => item.archived) },
    });
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

async function readWholeBufferAsync(
  file: string,
  maxBytes = AGENT_SESSION_MAX_BYTES,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; reason: "oversized" | "unreadable" }> {
  try {
    if ((await stat(file)).size > maxBytes) return { ok: false, reason: "oversized" };
    const raw = await readFile(file);
    if (!file.toLowerCase().endsWith(".zst")) return { ok: true, buffer: raw };
    if (raw.length > maxBytes) return { ok: false, reason: "oversized" };
    const decompressed = await zstdDecompressAsync(raw, { maxOutputLength: maxBytes });
    return decompressed.length > maxBytes ? { ok: false, reason: "oversized" } : { ok: true, buffer: decompressed };
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ? "oversized" : "unreadable" };
  }
}

interface IndexEntry { title: string; updatedAt: number; stamp: string }
const indexCache = new LruCache<string, { stamp: string; entries: Map<string, IndexEntry> }>(16);

function sessionIndex(home: string): Map<string, IndexEntry> {
  const file = join(home, "session_index.jsonl");
  const stamp = fileStamp(file);
  if (!stamp) return new Map();
  const cached = indexCache.get(home);
  if (cached && cached.stamp === stamp) return cached.entries;
  const entries = new Map<string, IndexEntry>();
  try {
    forEachNonEmptyLine(readFileSync(file, "utf8"), (line) => {
      const row = parseJsonObject(line);
      const id = typeof row?.id === "string" ? row.id.toLowerCase() : "";
      const title = typeof row?.thread_name === "string" ? row.thread_name.trim() : "";
      if (!id || !title || !AGENT_SESSION_UUID.test(id)) return;
      const updatedAt = typeof row?.updated_at === "string" ? Date.parse(row.updated_at) || 0 : 0;
      entries.set(id, { title, updatedAt, stamp: JSON.stringify([title, updatedAt]) });
    });
  } catch { /* an unreadable sidecar only costs titles */ }
  indexCache.set(home, { stamp, entries });
  return entries;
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
    let seenCwd = false;
    let seenModel = false;
    let seenUser = false;
    let seenDisplay = false;
    let usedStreamCallback = false;
    const streamedRows: JsonRow[] = [];
    const edges = await readZstdEdgeLines(file, {
      shouldStop: (line, lineIndex, decompressedBytes) => {
        usedStreamCallback = true;
        if (lineIndex === 0 && CODEX_NON_USER_HINT.test(line)) {
          const row = parseJsonObject(line);
          if (row?.type === "session_meta" && isNonUserOrigin(payloadOf(row))) {
            streamedRows.push(row);
            return true;
          }
        }
        if (shouldSkipCodexLine(line, true)) return false;
        const row = parseJsonObject(line);
        if (!row) return false;
        streamedRows.push(row);
        const payload = payloadOf(row);
        if (!seenCwd && (row.type === "session_meta" || row.type === "turn_context") && typeof payload?.cwd === "string" && payload.cwd.trim()) {
          seenCwd = true;
        }
        if (!seenModel && row.type === "turn_context" && typeof payload?.model === "string" && payload.model.trim()) {
          seenModel = true;
        }
        if (!seenUser || !seenDisplay) {
          const msg = anyDisplayTextOf(row);
          if (msg) {
            seenDisplay = true;
            if (msg.role === "user") seenUser = true;
          }
        }
        return decompressedBytes >= 64 * 1024 && seenCwd && seenModel && seenUser && seenDisplay;
      },
    });
    if (usedStreamCallback && streamedRows.length > 0) {
      return { headRows: streamedRows, tailRows: [] };
    }
    return {
      headRows: parseCodexLinesFiltered(edges.headLines, true),
      tailRows: parseCodexLinesFiltered(edges.tailLines, true),
    };
  }
  let size = 0;
  try { size = statSync(file).size; } catch { return { headRows: [], tailRows: [] }; }
  let fastHead: JsonRow[] = [];
  let fastTail: JsonRow[] = [];
  let fastSatisfied = false;
  const edges = readAdaptivePlainEdgeLines(file, size, (fast) => {
    fastHead = parseCodexLinesFiltered(fast.headLines, true);
    fastTail = parseCodexLinesFiltered(fast.tailLines, true);
    fastSatisfied = Boolean(cwdOf(fastTail) ?? cwdOf(fastHead))
      && (fastHead.some(anyDisplayTextOf) || fastTail.some(anyDisplayTextOf));
    return fastSatisfied;
  });
  return fastSatisfied
    ? { headRows: fastHead, tailRows: fastTail }
    : { headRows: parseCodexLinesFiltered(edges.headLines, true), tailRows: parseCodexLinesFiltered(edges.tailLines, true) };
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
async function resolveSegments(files: readonly string[]): Promise<{ segments: SegmentPlan[]; readFailed: boolean; oversized: boolean }> {
  const buffers = new Map<string, Buffer>();
  const byPhysicalId = new Map<string, string>();
  let readFailed = false;
  let oversized = false;
  let totalBytes = 0;
  for (const file of files) {
    const physicalId = codexPhysicalRolloutId(file);
    if (physicalId) byPhysicalId.set(physicalId, file);
  }
  const load = async (file: string): Promise<Buffer | null> => {
    const existing = buffers.get(file);
    if (existing) return existing;
    const remaining = AGENT_SESSION_MAX_BYTES - totalBytes;
    if (remaining <= 0) { oversized = true; return null; }
    // Worker threads bypass Node's process-global 4-thread libuv pool by running sync I/O + zstd directly on each core.
    const loaded = isMainThread ? await readWholeBufferAsync(file, remaining) : readWholeBuffer(file, remaining);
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
  const newestBuf = await load(newestFile);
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
        const rawParent = await load(parentFile);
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
    const buffer = await load(file);
    if (oversized) return { segments: [], readFailed, oversized: true };
    if (buffer) linear.push({ file, buffer });
  }
  return { segments: linear, readFailed, oversized };
}

function isCompactionRow(row: JsonRow): boolean {
  if (row.type === "compacted") return true;
  const payload = payloadOf(row);
  if (row.type === "event_msg" && payload?.type === "context_compacted") return true;
  const item = itemOf(row);
  return item !== null && normalizeItemType(stringField(item, "type")) === "contextCompaction";
}

async function parseLinesOfThread(files: readonly string[], textOnly = false): Promise<{
  lines: AgentSessionMessage[]; readFailed: boolean; oversized: boolean; cwd: string | null; model: string | null;
  createdAt: number; titlePrompt: string; metaTitle: string; nonUserOrigin: boolean;
}> {
  const { segments, readFailed, oversized } = await resolveSegments(files);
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
    const rows: JsonRow[] = [];
    let lineOrdinal = 0;
    const limit = segment.endOrdinalExclusive;
    forEachNonEmptyLineBuffer(segment.buffer, (start, end) => {
      if (limit !== undefined && lineOrdinal >= limit) return false;
      const isFirst = lineOrdinal === 0;
      lineOrdinal += 1;
      if (shouldSkipCodexBufferLine(segment.buffer, start, end, textOnly)) return;
      const parsed = parseJsonObject(segment.buffer.toString("utf8", start, end));
      if (!parsed) return;
      if (isFirst && !sawMeta && parsed.type === "session_meta" && isNonUserOrigin(payloadOf(parsed))) {
        sawMeta = true;
        nonUserOrigin = true;
        return false;
      }
      rows.push(parsed);
    });
    if (nonUserOrigin) break;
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
    let lastCompactionIdx = -1;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (isCompactionRow(row)) lastCompactionIdx = i;
      if (!textOnly) {
        const item = itemOf(row);
        if (item && TOOL_ITEM_TYPES.has(normalizeItemType(stringField(item, "type")))) {
          const callId = stringField(item, "id");
          if (callId) eventToolIds.add(callId);
        }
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

    const startRow = lastCompactionIdx >= 0 ? lastCompactionIdx : 0;
    for (let rowIndex = startRow; rowIndex < rows.length; rowIndex += 1) {
      const row = rows[rowIndex]!;
      const at = timestampOf(row);
      if (isCompactionRow(row)) {
        const key = `compaction:${at}`;
        if (!seen.has(key)) { seen.add(key); lines.push({ role: "bot", kind: "compaction", importedCompaction: true, at }); }
        continue;
      }
      const message = hasCompletedText ? completedItemTextOf(row) : hasLegacyEventText ? legacyEventTextOf(row) : responseTextOf(row);
      if (message) {
        const key = message.id ? `text:${message.id}:${message.role}` : `text:${message.role}:${at}:${message.text}`;
        if (!seen.has(key)) { seen.add(key); lines.push({ role: message.role, kind: "text", text: redactSecretsInText(message.text), at }); }
      }
      if (textOnly) continue;
      const call = responseCallOf(row);
      if (call) {
        calls.set(call.callId, { name: call.name, input: call.input, at: call.at });
        if (!eventToolIds.has(call.callId)) {
          const key = `call:${call.callId}`;
          if (!seen.has(key)) {
            seen.add(key);
            const line: AgentSessionMessage = { role: "bot", kind: "activity", tool: { name: call.name, input: toolDetailPreview(call.input), summary: summaryText(call.input) }, at: call.at };
            lines.push(line);
            activeCalls.set(call.callId, line);
          }
        }
      }
      const responseOutput = responseOutputOf(row);
      if (responseOutput) {
        outputs.set(responseOutput.callId, { output: responseOutput.output, ok: responseOutput.ok });
        const line = activeCalls.get(responseOutput.callId);
        if (line?.tool) { line.tool.output = toolDetailPreview(responseOutput.output); line.tool.ok = responseOutput.ok; }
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
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<CodexSessionLocator>; textOnly?: boolean } = {},
): Promise<AgentSessionRead> {
  if (!AGENT_SESSION_UUID.test(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Codex session ID." };
  const id = sessionId.toLowerCase();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Codex session is already open in another conversation." };
  const entry = options.entry ?? discoverCodexSessionEntries(home).find((candidate) => candidate.id === id);
  if (!entry) return { ok: false, reason: "not-found", error: "No Codex session with that ID was found on this computer." };
  const cachedEdge = edgeCache.get(`${home}\0${entry.locator.files.join("\n")}`);
  if (cachedEdge && cachedEdge.updatedAt === entry.updatedAt && cachedEdge.size === entry.size && cachedEdge.sidecarStamp === entry.sidecarStamp && cachedEdge.info.nonUserOrigin) {
    return { ok: false, reason: "empty", error: "This Codex session has no messages to import." };
  }
  const read = await parseLinesOfThread(entry.locator.files, options.textOnly === true);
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
  preferWorkerSummaries: true,

  isValidSessionId: (id) => AGENT_SESSION_UUID.test(id),
  normalizeSessionId: (id) => id.trim().toLowerCase(),
  defaultHome: (env) => codexHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const home = codexHome(ctx.env);
    if (!home) return { refusal: "This computer has no Codex home to read sessions from." };
    if (!ctx.isNative) return { agent: "codex", home, native: false, nonNativeReason: "cross-agent" };
    const config = ctx.entry.config as { authMode?: unknown; managed?: unknown; endpoint?: unknown } | undefined;
    if (config?.managed === true || Boolean(config?.managed)) return { agent: "codex", home, native: false, nonNativeReason: "managed" };
    if (config?.endpoint) return { agent: "codex", home, native: false, nonNativeReason: "custom-endpoint" };
    if (config?.authMode === "chatgpt-plan") {
      return { agent: "codex", home, instanceId: ctx.instanceId, targetHome: chatgptAccountHome(ctx.instanceId, ctx.dataDir), native: true };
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

  async discover(home) { return discoverCodexSessionEntries(home); },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = await edgeInfoOf(home, entry);
    if (info.nonUserOrigin || !info.hasMessages) return null;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Codex session",
      projectKey: info.cwd ?? `codex:${home}`,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) { return readCodexTranscript(home, id, options); },
  projectKey(home, _entry, cwd): string { return cwd ?? `codex:${home}`; },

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
    return copied.ok
      ? { ok: true, resumeCursor: transcript.id }
      : { ok: false, warning: `codex: imported session ${transcript.id} will continue from its transcript: ${copied.error}` };
  },
};
