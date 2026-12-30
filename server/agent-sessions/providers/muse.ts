// Meta's Muse Code stores append-only JSONL session logs under
// <XDG_DATA_HOME>/muse/sessions/YYYY/MM/DD/<session-id>/session.jsonl (default ~/.local/share/muse) with an optional
// session-index.db SQLite metadata index. Subagent logs live under nested `subagent/<child-id>/session.jsonl` and
// are excluded from top-level session listings.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import {
  asRecord,
  forEachNonEmptyLine,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  oneLine,
  openReadOnlySqlite,
  parseJsonLines,
  parseJsonObject,
  parseTimestampMs,
  readAdaptivePlainEdgeLines,
  sqliteFileStamp,
  stringField,
  type JsonRow,
} from "../io.ts";
import type {
  AgentSessionProvider,
  AgentSessionSource,
  DiscoveredSession,
  SourceResolveContext,
} from "../provider.ts";
import { applyTranscriptBudget } from "../transcript-budget.ts";
import {
  AGENT_SESSION_MAX_BYTES,
  type AgentSessionMessage,
  type AgentSessionRead,
  type AgentSessionSummaryDraft,
  type AgentSessionTool,
} from "../types.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const CACHE_ENTRIES = 4096;
const MUSE_SEARCH_MAX_BYTES = 16 * 1024 * 1024;
const SUBAGENT_DIRS = new Set(["subagent", "subagents"]);
const TOOL_KINDS = new Set(["toolCall", "tool_call", "userShell", "user_shell", "webSearch", "web_search"]);

export interface MuseIndexRow {
  title: string;
  cwd: string | null;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  stamp: string;
}

export interface MuseSessionLocator {
  file: string;
  index: MuseIndexRow | null;
}

export function museDataHome(env: Record<string, string | undefined> = process.env): string {
  if (env.MUSE_DATA_HOME?.trim()) return resolve(env.MUSE_DATA_HOME.trim());
  if (env.MUSE_HOME?.trim()) return resolve(env.MUSE_HOME.trim());
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "muse");
}

const indexDbCache = new LruCache<string, { stamp: string; rows: Map<string, MuseIndexRow> }>(16);

function readMuseIndex(home: string): Map<string, MuseIndexRow> {
  const dbPath = join(home, "session-index.db");
  const stamp = sqliteFileStamp(dbPath);
  if (!stamp) return new Map();
  const cached = indexDbCache.get(dbPath);
  if (cached && cached.stamp === stamp) return cached.rows;

  const rows = new Map<string, MuseIndexRow>();
  const db = openReadOnlySqlite(dbPath);
  if (!db) return rows;
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((entry) => entry.name);
    const table = tables.find((name) => name === "sessions" || name === "session_index" || name === "session");
    if (!table) return rows;
    const cols = new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((col) => col.name));
    const idCol = ["session_id", "sessionId", "id"].find((col) => cols.has(col));
    if (!idCol) return rows;
    const pick = (names: readonly string[], alias: string) => {
      const found = names.find((name) => cols.has(name));
      return found ? `"${found}" AS ${alias}` : `NULL AS ${alias}`;
    };
    const sql = `SELECT "${idCol}" AS sid, ${pick(["name", "title", "display_name"], "title")}, `
      + `${pick(["workspace_root", "workspaceRoot", "cwd"], "cwd")}, `
      + `${pick(["model_id", "modelId", "model"], "model")}, `
      + `${pick(["created_at", "createdAt"], "created_at")}, `
      + `${pick(["updated_at", "updatedAt"], "updated_at")} FROM "${table}"`;
    for (const row of db.prepare(sql).all() as Array<Record<string, unknown>>) {
      const rawId = typeof row.sid === "string" ? row.sid.trim() : "";
      if (!rawId || !isSafeSessionId(rawId)) continue;
      const id = normalizeFlexSessionId(rawId);
      const title = typeof row.title === "string" ? row.title.trim() : "";
      const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : null;
      const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : null;
      const createdAt = parseTimestampMs(row.created_at) ?? 0;
      const updatedAt = parseTimestampMs(row.updated_at) ?? 0;
      rows.set(id, { title, cwd, model, createdAt, updatedAt, stamp: JSON.stringify([title, cwd ?? "", model ?? "", updatedAt]) });
    }
  } catch {
    // Index schema differences fall back gracefully to direct JSONL parsing.
  } finally {
    try { db.close(); } catch {}
  }
  indexDbCache.set(dbPath, { stamp, rows });
  return rows;
}

export function discoverMuseSessionEntries(home: string): DiscoveredSession<MuseSessionLocator>[] {
  const root = join(resolve(home), "sessions");
  try {
    const stats = lstatSync(root);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const indexRows = readMuseIndex(home);
  const all: Array<{ id: string; file: string; updatedAt: number; size: number; index: MuseIndexRow | null }> = [];
  const visit = (dir: string, depth: number) => {
    if (depth > 5) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (SUBAGENT_DIRS.has(name)) continue;
      const full = join(dir, name);
      let stats;
      try { stats = lstatSync(full); } catch { continue; }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        visit(full, depth + 1);
        continue;
      }
      if (!stats.isFile() || stats.size === 0) continue;
      let rawId = "";
      if (name === "session.jsonl") rawId = basename(dirname(full));
      else if (name.endsWith(".jsonl")) rawId = name.slice(0, -".jsonl".length);
      if (!rawId || !isSafeSessionId(rawId)) continue;
      const id = normalizeFlexSessionId(rawId);
      const index = indexRows.get(id) ?? null;
      all.push({ id, file: full, updatedAt: Math.max(stats.mtimeMs, index?.updatedAt ?? 0), size: stats.size, index });
    }
  };
  visit(root, 0);

  all.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) || a.file.localeCompare(b.file));
  const seen = new Set<string>();
  const unique: DiscoveredSession<MuseSessionLocator>[] = [];
  for (const item of all) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push({
      id: item.id,
      updatedAt: item.updatedAt,
      size: item.size,
      sidecarStamp: item.index?.stamp ?? "",
      locator: { file: item.file, index: item.index },
    });
  }
  return unique;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value.flatMap((part) => {
    if (typeof part === "string") return [part];
    const block = asRecord(part);
    if (!block) return [];
    const type = stringField(block, "type");
    if ((!type || type === "text" || type === "input_text" || type === "output_text") && typeof block.text === "string") {
      return [block.text];
    }
    return [];
  }).join("\n").trim();
}

function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function isSubagentRow(row: JsonRow): boolean {
  const stream = asRecord(row.stream);
  if (stream && stringField(stream, "kind") === "subagent") return true;
  const payload = asRecord(row.payload);
  if (stringField(row, "session_kind", "sessionKind") === "subagent") return true;
  if (payload && stringField(payload, "session_kind", "sessionKind") === "subagent") return true;
  return false;
}

function rowTimestamp(row: JsonRow, fallback: number): number {
  const payload = asRecord(row.payload);
  const event = asRecord(payload?.event);
  return parseTimestampMs(
    row.recorded_at ?? row.recordedAt ?? row.timestamp ?? row.created_at ?? row.createdAt
    ?? payload?.recorded_at ?? payload?.timestamp ?? event?.timestamp,
  ) ?? fallback;
}

/** Unwraps Muse's envelope (`{ payload: { kind, event / item } }` or direct `{ type / kind }`) into a normalized record. */
function unwrapRecord(row: JsonRow): { kind: string; body: JsonRow } {
  const payload = asRecord(row.payload);
  if (payload) {
    const event = asRecord(payload.event);
    if (event) {
      const eventKind = stringField(event, "kind", "type");
      if (eventKind) return { kind: eventKind, body: event };
    }
    const item = asRecord(payload.item);
    if (item) {
      const itemKind = stringField(item, "kind", "type") || stringField(payload, "kind", "type");
      return { kind: itemKind, body: item };
    }
    const payloadKind = stringField(payload, "kind", "type");
    if (payloadKind) return { kind: payloadKind, body: payload };
  }
  const item = asRecord(row.item);
  if (item) {
    return { kind: stringField(item, "kind", "type") || stringField(row, "type", "kind"), body: item };
  }
  return { kind: stringField(row, "type", "kind"), body: row };
}

function extractCwd(rows: readonly JsonRow[]): string | null {
  for (const row of rows) {
    const payload = asRecord(row.payload);
    const event = asRecord(payload?.event);
    const cwd = stringField(row, "workspace_root", "workspaceRoot", "cwd")
      || stringField(payload, "workspace_root", "workspaceRoot", "cwd")
      || stringField(event, "workspace_root", "workspaceRoot", "cwd");
    if (cwd) return cwd;
  }
  return null;
}

function extractModel(rows: readonly JsonRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const payload = asRecord(row.payload);
    const event = asRecord(payload?.event);
    const model = stringField(event, "model", "model_id", "modelId")
      || stringField(payload, "model", "model_id", "modelId")
      || stringField(row, "model", "model_id", "modelId");
    if (model) return model;
  }
  return null;
}

function extractTitleOverride(rows: readonly JsonRow[]): string {
  let title = "";
  for (const row of rows) {
    const { kind, body } = unwrapRecord(row);
    if (kind === "session_renamed" || kind === "session.name.changed" || kind === "session_name" || kind === "session_header" || kind === "session_created") {
      const candidate = stringField(body, "name", "title", "display_name", "displayName");
      if (candidate) title = candidate;
    }
  }
  return title;
}

function displayTextFromRow(row: JsonRow): { role: "user" | "bot"; text: string } | null {
  if (isSubagentRow(row)) return null;
  const { kind, body } = unwrapRecord(row);
  if (body.retracted === true) return null;
  if (kind === "user_message" || kind === "userMessage" || kind === "prompt" || kind === "turn_started" || kind === "turn.started" || stringField(body, "role") === "user") {
    const text = extractText(body.text ?? body.content ?? body.input ?? body.prompt);
    return text ? { role: "user", text } : null;
  }
  if (kind === "agent_message" || kind === "agentMessage" || kind === "assistant_message" || kind === "model_completed" || stringField(body, "role") === "assistant") {
    const status = stringField(body, "status");
    if (status && status !== "completed" && kind === "agentMessage") return null;
    const text = extractText(body.text ?? body.content ?? body.output_text ?? body.message);
    return text ? { role: "bot", text } : null;
  }
  return null;
}

interface MuseEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; sidecarStamp: string; info: MuseEdgeInfo }>(CACHE_ENTRIES);

function edgeInfoOf(entry: DiscoveredSession<MuseSessionLocator>): MuseEdgeInfo {
  const file = entry.locator.file;
  const cached = edgeCache.get(file);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size && cached.sidecarStamp === entry.sidecarStamp) {
    return cached.info;
  }
  const parseSlice = (edges: { headLines: string[]; tailLines: string[]; wholeFile: boolean }) => {
    const headRows = parseJsonLines(edges.headLines);
    const tailRows = edges.tailLines.length ? parseJsonLines(edges.tailLines) : [];
    const allSampled = tailRows.length ? [...headRows, ...tailRows] : headRows;
    return { headRows, tailRows, allSampled, wholeFile: edges.wholeFile };
  };
  let fastParsed: ReturnType<typeof parseSlice> | null = null;
  let fastSatisfied = false;
  const edges = readAdaptivePlainEdgeLines(file, entry.size, (fast) => {
    fastParsed = parseSlice(fast);
    fastSatisfied = fastParsed.allSampled.some((row) => displayTextFromRow(row) !== null);
    return fastSatisfied;
  });
  const { headRows, tailRows, allSampled, wholeFile } = fastSatisfied && fastParsed ? fastParsed : parseSlice(edges);

  const index = entry.locator.index;
  const cwd = index?.cwd ?? extractCwd(headRows) ?? extractCwd(tailRows);
  const model = extractModel(tailRows) ?? extractModel(headRows) ?? index?.model ?? null;
  const firstAt = headRows.length ? rowTimestamp(headRows[0]!, 0) : 0;
  const createdAt = index?.createdAt || firstAt || entry.updatedAt;
  const rename = wholeFile ? extractTitleOverride(headRows) : extractTitleOverride(tailRows) || extractTitleOverride(headRows);
  const firstUser = headRows.map(displayTextFromRow).find((item) => item?.role === "user")?.text
    ?? tailRows.map(displayTextFromRow).find((item) => item?.role === "user")?.text
    ?? "";

  let preview = "";
  let previewRole: "user" | "bot" | null = null;
  for (let i = allSampled.length - 1; i >= 0; i -= 1) {
    const display = displayTextFromRow(allSampled[i]!);
    if (display) {
      preview = oneLine(display.text, PREVIEW_CHARS);
      previewRole = display.role;
      break;
    }
  }
  const title = oneLine(redactSecretsInText(rename || index?.title || firstUser || (cwd ? basename(cwd) : "") || "Muse Code session"), TITLE_CHARS);
  const info: MuseEdgeInfo = {
    title,
    cwd,
    createdAt,
    preview,
    previewRole,
    model,
    hasMessages: Boolean(preview || firstUser),
  };
  edgeCache.set(file, { mtimeMs: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, info });
  return info;
}

function museToolFromRecord(body: JsonRow, kind: string): { id: string; tool: AgentSessionTool } {
  const id = stringField(body, "itemId", "item_id", "callId", "call_id", "toolCallId", "id");
  const args = parseJsonMaybe(body.args ?? body.arguments ?? body.input);
  const argsRec = asRecord(args);
  const name = kind === "webSearch" || kind === "web_search"
    ? "web_search"
    : stringField(body, "tool", "tool_name", "toolName", "name") || kind;
  const command = stringField(body, "commandText", "command_text", "command")
    || stringField(argsRec, "command", "cmd");
  const summary = command ? commandSummary({ command }) : commandSummary(args);
  const input = toolDetailPreview(args);
  const resultRec = asRecord(body.result);
  const rawOut = stringField(body, "visibleOutput", "visible_output", "output")
    || stringField(resultRec, "summary", "text", "output")
    || (Array.isArray(body.summary) ? body.summary.filter((s): s is string => typeof s === "string").join("\n") : "")
    || stringField(body, "fallbackText", "failureReason", "failure_reason");
  const status = stringField(body, "status");
  const exitCode = typeof body.exitCode === "number" ? body.exitCode : typeof body.exit_code === "number" ? body.exit_code : undefined;
  const ok = body.is_error === true || body.isError === true
    ? false
    : status
      ? status === "completed" && (exitCode === undefined || exitCode === 0)
      : exitCode !== undefined ? exitCode === 0 : undefined;

  return {
    id,
    tool: {
      name,
      ...(input === undefined ? {} : { input }),
      ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
      ...(rawOut ? { output: toolDetailPreview(rawOut) } : {}),
      ...(ok === undefined ? {} : { ok }),
    },
  };
}

export function readMuseTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<MuseSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Muse Code session ID." };
  const id = normalizeFlexSessionId(sessionId);
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Muse Code session is already open in another conversation." };
  const found = options.entry ?? discoverMuseSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No Muse Code session with that ID was found on this computer." };
  const textOnly = options.textOnly === true;

  let text: string;
  try {
    if (lstatSync(found.locator.file).size > AGENT_SESSION_MAX_BYTES) {
      return { ok: false, reason: "oversized", error: "This Muse Code session's transcript is too large to import." };
    }
    text = readFileSync(found.locator.file, "utf8");
  } catch {
    return { ok: false, reason: "unreadable", error: "This Muse Code session's transcript could not be read." };
  }

  const rows: JsonRow[] = [];
  forEachNonEmptyLine(text, (line) => {
    const parsed = parseJsonObject(line);
    if (parsed) rows.push(parsed);
  });
  const messages: AgentSessionMessage[] = [];
  const toolsById = new Map<string, AgentSessionMessage>();
  const seenText = new Set<string>();
  let createdAt: number | null = null;

  for (const row of rows) {
    if (isSubagentRow(row)) continue;
    const at = rowTimestamp(row, found.updatedAt);
    if (createdAt === null) createdAt = rowTimestamp(row, 0) || null;
    const { kind, body } = unwrapRecord(row);
    if (kind === "compaction" || kind === "compaction_checkpoint" || kind === "context_compacted") {
      messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      continue;
    }
    if (TOOL_KINDS.has(kind) || kind === "tool_started" || kind === "tool_completed") {
      if (textOnly) continue;
      const { id: callId, tool } = museToolFromRecord(body, kind);
      const existing = callId ? toolsById.get(callId) : undefined;
      if (existing?.tool) {
        if (tool.input && !existing.tool.input) existing.tool.input = tool.input;
        if (tool.summary && !existing.tool.summary) existing.tool.summary = tool.summary;
        if (tool.output !== undefined) existing.tool.output = tool.output;
        if (tool.ok !== undefined) existing.tool.ok = tool.ok;
      } else {
        const line: AgentSessionMessage = { role: "bot", kind: "activity", tool, at };
        messages.push(line);
        if (callId) toolsById.set(callId, line);
      }
      continue;
    }
    if (kind === "tool_result" || kind === "toolResult") {
      if (textOnly) continue;
      const callId = stringField(body, "callId", "call_id", "toolCallId", "tool_call_id", "itemId", "item_id");
      const target = callId ? toolsById.get(callId) : undefined;
      if (target?.tool) {
        const out = extractText(body.output ?? body.content ?? body.result ?? body.visibleOutput);
        if (out) target.tool.output = toolDetailPreview(out);
        target.tool.ok = body.is_error !== true && body.isError !== true && stringField(body, "status") !== "failed";
      }
      continue;
    }
    const display = displayTextFromRow(row);
    if (display) {
      const itemId = stringField(body, "itemId", "item_id", "messageId", "id");
      const dedupKey = itemId ? `${display.role}:${itemId}` : `${display.role}:${at}:${display.text}`;
      if (!seenText.has(dedupKey)) {
        seenText.add(dedupKey);
        messages.push({ role: display.role, kind: "text", text: redactSecretsInText(display.text), at });
      }
    }
  }

  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Muse Code session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Muse Code session's transcript is too large to import." };

  const cwd = found.locator.index?.cwd ?? extractCwd(rows);
  if (!cwd) return { ok: false, reason: "no-cwd", error: "This Muse Code session records no working folder, so it can't be continued here." };

  const model = extractModel(rows) ?? found.locator.index?.model ?? null;
  const rename = extractTitleOverride(rows);
  const firstPrompt = budgeted.messages.find((message) => message.kind === "text" && message.role === "user")?.text ?? "";
  const title = oneLine(redactSecretsInText(rename || found.locator.index?.title || firstPrompt || basename(cwd) || "Muse Code session"), TITLE_CHARS);

  return {
    ok: true,
    session: {
      agent: "muse",
      id,
      title,
      cwd,
      model,
      createdAt: found.locator.index?.createdAt || createdAt || found.updatedAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const MuseSessionProvider: AgentSessionProvider<MuseSessionLocator> = {
  id: "muse",
  displayName: "Muse Code",
  nativeDriverKinds: ["museCode"],
  maxSearchIndexBytes: MUSE_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => normalizeFlexSessionId(id),
  defaultHome: (env) => museDataHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = museDataHome(effectiveEnv);
    return {
      agent: "muse",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverMuseSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (!info.hasMessages) return null;
    const projectKey = info.cwd ?? `muse:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Muse Code session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readMuseTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `muse:${home}`;
  },
};
