// Google Antigravity stores conversations under <GEMINI_HOME>/antigravity-cli (CLI `agy`) and
// <GEMINI_HOME>/antigravity (IDE/Desktop), each with:
//   - conversation_summaries.db (`conversation_summaries` table: title, preview, workspace_uris, parent_conversation_id)
//   - brain/<uuid>/.system_generated/logs/transcript.jsonl (and transcript_full.jsonl)
//   - conversations/<uuid>.db (SQLite trajectory database used for native session/resume)
import { lstatSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { antigravityProfileDirectory } from "../../drivers/antigravity-acp.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "../../drivers/antigravity-profile-paths.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import {
  fileStamp,
  fileUriToPath,
  forEachNonEmptyLine,
  LruCache,
  oneLine,
  openReadOnlySqlite,
  parseJsonObject,
  parseTimestampMs,
  readAdaptivePlainEdgeLines,
  safeRealpath,
  sqliteFileStamp,
  stringField,
  writeFileAtomic,
  type JsonRow,
} from "../io.ts";
import type {
  AgentSessionProvider,
  AgentSessionSource,
  DiscoveredSession,
  NativeResumePreparation,
  SourceResolveContext,
} from "../provider.ts";
import { applyTranscriptBudget } from "../transcript-budget.ts";
import {
  AGENT_SESSION_MAX_BYTES,
  AGENT_SESSION_UUID,
  type AgentSessionMessage,
  type AgentSessionRead,
  type AgentSessionSummaryDraft,
  type AgentSessionTool,
} from "../types.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const CACHE_ENTRIES = 4096;
const AGY_SEARCH_MAX_BYTES = 16 * 1024 * 1024;
const STORE_SUBDIRS = ["antigravity-cli", "antigravity", "antigravity-acp"] as const;
const GENERIC_HEADER_PREFIX = /^Created At:\s+[^\n]+?\s+Completed At:\s+[^\n]+?(?:\s+|$)/u;
const INTERNAL_LISTING_SEGMENT = "acp-listing-sessions";

export interface AntigravitySummaryRow {
  title: string;
  preview: string;
  cwd: string | null;
  updatedAt: number;
  stepCount: number;
  isSubagent: boolean;
  isInternalProbe: boolean;
  stamp: string;
}

export interface AntigravitySessionLocator {
  storeDir: string;
  transcriptFile: string;
  fullTranscriptFile: string | null;
  dbFile: string | null;
  summary: AntigravitySummaryRow | null;
}

export function antigravityHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.GEMINI_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), ".gemini");
}

function parseWorkspaceUris(raw: unknown): { cwd: string | null; isInternalProbe: boolean } {
  if (typeof raw !== "string" || !raw.trim()) return { cwd: null, isInternalProbe: false };
  const text = raw.trim();
  const uris: string[] = [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (typeof item === "string" && item.trim()) uris.push(item.trim());
      }
    } catch {
      uris.push(text);
    }
  } else {
    for (const part of text.split(/[\r\n,]+/)) if (part.trim()) uris.push(part.trim());
  }
  const isInternalProbe = uris.some((uri) => uri.includes(INTERNAL_LISTING_SEGMENT));
  for (const uri of uris) {
    if (uri.includes(INTERNAL_LISTING_SEGMENT)) continue;
    const path = fileUriToPath(uri);
    if (path) return { cwd: path, isInternalProbe };
  }
  return { cwd: null, isInternalProbe };
}

const summaryDbCache = new LruCache<string, { stamp: string; rows: Map<string, AntigravitySummaryRow> }>(32);

function readSummariesDb(storeDir: string): Map<string, AntigravitySummaryRow> {
  const dbPath = join(storeDir, "conversation_summaries.db");
  const stamp = sqliteFileStamp(dbPath);
  if (!stamp) return new Map();
  const cached = summaryDbCache.get(dbPath);
  if (cached && cached.stamp === stamp) return cached.rows;

  const rows = new Map<string, AntigravitySummaryRow>();
  const db = openReadOnlySqlite(dbPath);
  if (!db) return rows;
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get();
    if (!hasTable) return rows;
    const cols = new Set(
      (db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name: string }>).map((col) => col.name),
    );
    const select = [
      "conversation_id",
      cols.has("title") ? "title" : "'' AS title",
      cols.has("preview") ? "preview" : "'' AS preview",
      cols.has("step_count") ? "step_count" : "0 AS step_count",
      cols.has("last_modified_time") ? "last_modified_time" : "'' AS last_modified_time",
      cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
      cols.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
      cols.has("nesting_depth") ? "nesting_depth" : "0 AS nesting_depth",
    ].join(", ");
    const records = db.prepare(`SELECT ${select} FROM conversation_summaries`).all() as Array<Record<string, unknown>>;
    for (const row of records) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id.trim().toLowerCase() : "";
      if (!AGENT_SESSION_UUID.test(id)) continue;
      const title = typeof row.title === "string" ? row.title.trim() : "";
      const preview = typeof row.preview === "string" ? row.preview.trim() : "";
      const stepCount = typeof row.step_count === "number" ? row.step_count : 0;
      const updatedAt = parseTimestampMs(row.last_modified_time) ?? 0;
      const workspace = parseWorkspaceUris(row.workspace_uris);
      const parentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
      const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
      rows.set(id, {
        title,
        preview,
        cwd: workspace.cwd,
        updatedAt,
        stepCount,
        isSubagent: Boolean(parentId) || depth > 0,
        isInternalProbe: workspace.isInternalProbe,
        stamp: JSON.stringify([title, workspace.cwd ?? "", updatedAt, stepCount]),
      });
    }
  } catch {
    // Corrupted or mid-migration summary cache falls back to transcript files alone.
  } finally {
    try { db.close(); } catch {}
  }
  summaryDbCache.set(dbPath, { stamp, rows });
  return rows;
}

function isPlainDir(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function regularFileStats(path: string): { mtimeMs: number; size: number } | null {
  try {
    const stats = lstatSync(path);
    return stats.isFile() && !stats.isSymbolicLink() && stats.size > 0
      ? { mtimeMs: stats.mtimeMs, size: stats.size }
      : null;
  } catch {
    return null;
  }
}

function resolveStoreDirs(home: string): string[] {
  const root = resolve(home);
  if (!isPlainDir(root)) return [];
  if (isPlainDir(join(root, "brain")) || isPlainDir(join(root, "conversations"))) return [root];
  const dirs: string[] = [];
  for (const sub of STORE_SUBDIRS) {
    const candidate = join(root, sub);
    if (isPlainDir(candidate)) dirs.push(candidate);
  }
  return dirs;
}

export function discoverAntigravitySessionEntries(home: string): DiscoveredSession<AntigravitySessionLocator>[] {
  const candidates: Array<{
    id: string;
    updatedAt: number;
    size: number;
    sidecarStamp: string;
    hasDb: boolean;
    locator: AntigravitySessionLocator;
  }> = [];

  for (const storeDir of resolveStoreDirs(home)) {
    const brainRoot = join(storeDir, "brain");
    if (!isPlainDir(brainRoot)) continue;
    const summaries = readSummariesDb(storeDir);
    let dirents;
    try { dirents = readdirSync(brainRoot, { withFileTypes: true }); } catch { continue; }
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const name = dirent.name;
      if (!AGENT_SESSION_UUID.test(name)) continue;
      const id = name.toLowerCase();
      const summary = summaries.get(id) ?? null;
      if (summary?.isSubagent || summary?.isInternalProbe) continue;

      const logsDir = join(brainRoot, name, ".system_generated", "logs");
      const transcriptFile = join(logsDir, "transcript.jsonl");
      const transcriptStats = regularFileStats(transcriptFile);
      if (!transcriptStats) continue;

      const fullCandidate = join(logsDir, "transcript_full.jsonl");
      const fullStats = regularFileStats(fullCandidate);
      const dbCandidate = join(storeDir, "conversations", `${id}.db`);
      const dbStats = regularFileStats(dbCandidate);

      const updatedAt = Math.max(transcriptStats.mtimeMs, fullStats?.mtimeMs ?? 0, dbStats?.mtimeMs ?? 0, summary?.updatedAt ?? 0);
      const sidecarStamp = [
        summary?.stamp ?? "",
        fullStats ? `${Math.trunc(fullStats.mtimeMs)}:${fullStats.size}` : "",
        dbStats ? `${Math.trunc(dbStats.mtimeMs)}:${dbStats.size}` : "",
      ].join("|");

      candidates.push({
        id,
        updatedAt,
        size: fullStats && fullStats.size <= AGENT_SESSION_MAX_BYTES ? fullStats.size : transcriptStats.size,
        sidecarStamp,
        hasDb: Boolean(dbStats),
        locator: {
          storeDir,
          transcriptFile,
          fullTranscriptFile: fullStats ? fullCandidate : null,
          dbFile: dbStats ? dbCandidate : null,
          summary,
        },
      });
    }
  }

  candidates.sort((a, b) =>
    b.updatedAt - a.updatedAt
    || Number(b.hasDb) - Number(a.hasDb)
    || a.id.localeCompare(b.id)
    || a.locator.transcriptFile.localeCompare(b.locator.transcriptFile),
  );
  const seen = new Set<string>();
  const unique: DiscoveredSession<AntigravitySessionLocator>[] = [];
  for (const item of candidates) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push({
      id: item.id,
      updatedAt: item.updatedAt,
      size: item.size,
      sidecarStamp: item.sidecarStamp,
      locator: item.locator,
    });
  }
  return unique;
}

function stepText(row: JsonRow): { role: "user" | "bot"; text: string } | null {
  const type = stringField(row, "type");
  if (type === "USER_INPUT") {
    if (stringField(row, "source") === "SYSTEM") return null;
    const text = stringField(row, "content");
    return text ? { role: "user", text } : null;
  }
  if (type === "PLANNER_RESPONSE") {
    const text = stringField(row, "content");
    return text ? { role: "bot", text } : null;
  }
  return null;
}

function stepModel(row: JsonRow): string | null {
  if (stringField(row, "type") !== "PLANNER_RESPONSE") return null;
  return stringField(row, "model") || null;
}

function cleanGenericOutput(raw: string): string {
  return raw.replace(GENERIC_HEADER_PREFIX, "").trim() || raw.trim();
}

interface AntigravityEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; sidecarStamp: string; info: AntigravityEdgeInfo }>(CACHE_ENTRIES);

const AGY_EDGE_TEXT_LINE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE)"/;
const AGY_TEXT_ONLY_LINE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|COMPACTION|CONTEXT_COMPACTION|CHECKPOINT)"/;

function parseAntigravityEdgeLines(lines: readonly string[]): JsonRow[] {
  const rows: JsonRow[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i > 0 && !AGY_EDGE_TEXT_LINE.test(line)) continue;
    const row = parseJsonObject(line);
    if (row) rows.push(row);
  }
  return rows;
}

function edgeInfoOf(entry: DiscoveredSession<AntigravitySessionLocator>): AntigravityEdgeInfo {
  const file = entry.locator.transcriptFile;
  const cached = edgeCache.get(file);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size && cached.sidecarStamp === entry.sidecarStamp) {
    return cached.info;
  }
  const fileStats = regularFileStats(file);
  const parseEdge = (edges: { headLines: string[]; tailLines: string[] }) => {
    const headRows = parseAntigravityEdgeLines(edges.headLines);
    const tailRows = edges.tailLines.length ? parseAntigravityEdgeLines(edges.tailLines) : [];
    return { headRows, tailRows };
  };
  let fastParsed: { headRows: JsonRow[]; tailRows: JsonRow[] } | null = null;
  let fastSatisfied = false;
  const edges = readAdaptivePlainEdgeLines(file, fileStats?.size ?? entry.size, (fast) => {
    fastParsed = parseEdge(fast);
    const hasUser = fastParsed.headRows.some((r) => stepText(r)?.role === "user")
      || fastParsed.tailRows.some((r) => stepText(r)?.role === "user");
    const hasTailText = fastParsed.tailRows.some((r) => stepText(r) !== null);
    fastSatisfied = hasUser && hasTailText;
    return fastSatisfied;
  });
  const { headRows, tailRows } = fastSatisfied && fastParsed ? fastParsed : parseEdge(edges);
  const allSampled = tailRows.length ? [...headRows, ...tailRows] : headRows;

  let createdAt: number | null = null;
  for (const row of headRows) {
    createdAt = parseTimestampMs(row.created_at ?? row.timestamp);
    if (createdAt !== null) break;
  }

  const firstUser = headRows.map(stepText).find((item) => item?.role === "user")?.text
    ?? tailRows.map(stepText).find((item) => item?.role === "user")?.text
    ?? "";

  let preview = "";
  let previewRole: "user" | "bot" | null = null;
  let model: string | null = null;
  for (let i = allSampled.length - 1; i >= 0; i -= 1) {
    const row = allSampled[i]!;
    if (!model) model = stepModel(row);
    if (!preview) {
      const display = stepText(row);
      if (display) {
        preview = oneLine(display.text, PREVIEW_CHARS);
        previewRole = display.role;
      }
    }
    if (preview && model) break;
  }

  const summary = entry.locator.summary;
  const cwd = summary?.cwd ?? null;
  const hasMessages = Boolean(preview || firstUser);
  if (!preview && summary?.preview) {
    preview = oneLine(summary.preview, PREVIEW_CHARS);
    previewRole = "user";
  }
  const title = oneLine(redactSecretsInText(summary?.title || firstUser || (cwd ? basename(cwd) : "") || "Antigravity session"), TITLE_CHARS);

  const info: AntigravityEdgeInfo = {
    title,
    cwd,
    createdAt: createdAt ?? entry.updatedAt,
    preview,
    previewRole,
    model,
    hasMessages,
  };
  edgeCache.set(file, { mtimeMs: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, info });
  return info;
}

export function readAntigravityTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<AntigravitySessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!AGENT_SESSION_UUID.test(sessionId)) return { ok: false, reason: "invalid", error: "That is not an Antigravity session ID." };
  const id = sessionId.toLowerCase();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Antigravity session is already open in another conversation." };
  const found = options.entry ?? discoverAntigravitySessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No Antigravity session with that ID was found on this computer." };

  const chosenFile = found.locator.fullTranscriptFile && (regularFileStats(found.locator.fullTranscriptFile)?.size ?? Infinity) <= AGENT_SESSION_MAX_BYTES
    ? found.locator.fullTranscriptFile
    : found.locator.transcriptFile;

  let text: string;
  try {
    if (lstatSync(chosenFile).size > AGENT_SESSION_MAX_BYTES) {
      return { ok: false, reason: "oversized", error: "This Antigravity session's transcript is too large to import." };
    }
    text = readFileSync(chosenFile, "utf8");
  } catch {
    return { ok: false, reason: "unreadable", error: "This Antigravity session's transcript could not be read." };
  }

  const textOnly = options.textOnly === true;
  const messages: AgentSessionMessage[] = [];
  const pendingTools: AgentSessionMessage[] = [];
  let createdAt: number | null = null;
  let model: string | null = null;

  forEachNonEmptyLine(text, (line) => {
    if (textOnly && createdAt !== null && !AGY_TEXT_ONLY_LINE.test(line)) return;
    const row = parseJsonObject(line);
    if (!row) return;
    const at = parseTimestampMs(row.created_at ?? row.timestamp) ?? found.updatedAt;
    if (createdAt === null) createdAt = parseTimestampMs(row.created_at ?? row.timestamp);
    const type = stringField(row, "type");
    if (type === "ERROR_MESSAGE") return;
    if (type === "COMPACTION" || type === "CONTEXT_COMPACTION" || type === "CHECKPOINT") {
      pendingTools.length = 0;
      messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      return;
    }
    if (type === "USER_INPUT") {
      if (stringField(row, "source") === "SYSTEM") return;
      pendingTools.length = 0;
      const content = redactSecretsInText(stringField(row, "content"));
      if (content) messages.push({ role: "user", kind: "text", text: content, at });
      return;
    }
    if (type === "PLANNER_RESPONSE") {
      pendingTools.length = 0;
      const rowModel = stepModel(row);
      if (rowModel) model = rowModel;
      const content = redactSecretsInText(stringField(row, "content"));
      if (content) messages.push({ role: "bot", kind: "text", text: content, at });
      if (!textOnly && Array.isArray(row.tool_calls)) {
        for (const rawCall of row.tool_calls) {
          if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall)) continue;
          const call = rawCall as JsonRow;
          const name = stringField(call, "name") || "tool";
          const args = call.args ?? call.arguments ?? call.input;
          const input = toolDetailPreview(args);
          const summary = commandSummary(args);
          const tool: AgentSessionTool = {
            name,
            ...(input === undefined ? {} : { input }),
            ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
          };
          const lineMsg: AgentSessionMessage = { role: "bot", kind: "activity", tool, at };
          messages.push(lineMsg);
          pendingTools.push(lineMsg);
        }
      }
      return;
    }
    if (!textOnly && type === "GENERIC" && pendingTools.length > 0) {
      const target = pendingTools.shift()!;
      if (target.tool) {
        const rawOut = stringField(row, "content");
        if (rawOut) target.tool.output = toolDetailPreview(cleanGenericOutput(rawOut));
        const status = stringField(row, "status").toUpperCase();
        target.tool.ok = status !== "ERROR" && status !== "FAILED" && status !== "CANCELLED";
      }
    }
  });

  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Antigravity session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Antigravity session's transcript is too large to import." };

  const cwd = found.locator.summary?.cwd ?? null;
  if (!cwd) return { ok: false, reason: "no-cwd", error: "This Antigravity session records no working folder, so it can't be continued here." };

  const firstPrompt = budgeted.messages.find((message) => message.kind === "text" && message.role === "user")?.text ?? "";
  const title = oneLine(redactSecretsInText(found.locator.summary?.title || firstPrompt || basename(cwd) || "Antigravity session"), TITLE_CHARS);

  return {
    ok: true,
    session: {
      agent: "antigravity",
      id,
      title,
      cwd,
      model,
      createdAt: createdAt ?? found.updatedAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

/** Atomically copies an idle Antigravity trajectory DB into the bot's isolated profile; skips active WAL databases. */
function copyAntigravityTrajectoryDb(
  sourceDb: string,
  targetProfileDir: string,
  sessionId: string,
): { ok: true } | { ok: false; error: string } {
  const targetDb = join(targetProfileDir, ANTIGRAVITY_APP_DATA_DIR, "conversations", `${sessionId}.db`);
  if (safeRealpath(sourceDb) === safeRealpath(targetDb)) return { ok: true };
  let sourceStat;
  try {
    sourceStat = lstatSync(sourceDb);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) return { ok: false, error: "Trajectory database is not a regular file." };
    if (sourceStat.size > AGENT_SESSION_MAX_BYTES) return { ok: false, error: "Trajectory database is too large to copy." };
  } catch (error) {
    return { ok: false, error: `Could not inspect trajectory database: ${error instanceof Error ? error.message : String(error)}` };
  }
  const walStamp = fileStamp(`${sourceDb}-wal`);
  if (walStamp && !walStamp.endsWith(":0")) {
    return { ok: false, error: "Trajectory database has an active WAL journal; continuing from imported transcript instead." };
  }
  try {
    const existing = lstatSync(targetDb);
    if (Math.floor(existing.mtimeMs) >= Math.floor(sourceStat.mtimeMs)) return { ok: true };
  } catch { /* target not yet present */ }
  try {
    writeFileAtomic(targetDb, readFileSync(sourceDb), 0o600);
    try { utimesSync(targetDb, sourceStat.atime, sourceStat.mtime); } catch {}
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Could not copy trajectory database: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export const AntigravitySessionProvider: AgentSessionProvider<AntigravitySessionLocator> = {
  id: "antigravity",
  displayName: "Antigravity",
  nativeDriverKinds: ["antigravityAgent"],
  maxSearchIndexBytes: AGY_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => AGENT_SESSION_UUID.test(id),
  normalizeSessionId: (id) => id.trim().toLowerCase(),
  defaultHome: (env) => antigravityHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const home = antigravityHome(ctx.env);
    return {
      agent: "antigravity",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId, dataDir: ctx.dataDir, targetHome: antigravityProfileDirectory(ctx.instanceId, ctx.dataDir) } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverAntigravitySessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (!info.hasMessages) return null;
    const projectKey = info.cwd ?? `antigravity:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Antigravity session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readAntigravityTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `antigravity:${home}`;
  },

  async prepareNativeResume(source, transcript): Promise<NativeResumePreparation> {
    if (!source.targetHome) return { ok: true, resumeCursor: transcript.id };
    const entry = discoverAntigravitySessionEntries(source.home).find((candidate) => candidate.id === transcript.id);
    if (!entry?.locator.dbFile) {
      return { ok: false, warning: `antigravity: imported session ${transcript.id} will continue from its transcript: no local trajectory database found` };
    }
    const copied = copyAntigravityTrajectoryDb(entry.locator.dbFile, source.targetHome, transcript.id);
    if (!copied.ok) {
      return { ok: false, warning: `antigravity: imported session ${transcript.id} will continue from its transcript: ${copied.error}` };
    }
    return { ok: true, resumeCursor: transcript.id };
  },
};
