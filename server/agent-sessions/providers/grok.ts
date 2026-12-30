// xAI's `grok` CLI stores sessions under <GROK_HOME>/sessions/<encoded-cwd>/<session-id>/ (default ~/.grok),
// with `summary.json` (metadata), `updates.jsonl` (ACP update stream), and `chat_history.jsonl` (raw chat history).
// Bots on `grokAgent` resume natively via ACP session/load; bots on `grokBuild` (@cursor/sdk) import as transcript replay.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { grokHome } from "../../drivers/acp/grok.ts";
import { commandSummary, toolDetailPreview } from "../../tool-summary.ts";
import {
  asRecord,
  fileStamp,
  forEachNonEmptyLine,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  oneLine,
  parseJsonLines,
  parseJsonObject,
  parseTimestampMs,
  readAdaptivePlainEdgeLines,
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
const SUMMARY_MAX_BYTES = 256 * 1024;
const CACHE_ENTRIES = 4096;
const GROK_SEARCH_MAX_BYTES = 16 * 1024 * 1024;

export interface GrokSessionLocator {
  sessionDir: string;
  cwdDir: string;
  updatesFile: string | null;
  chatHistoryFile: string | null;
  summaryFile: string | null;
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

export function discoverGrokSessionEntries(home: string): DiscoveredSession<GrokSessionLocator>[] {
  const root = join(resolve(home), "sessions");
  try {
    const stats = lstatSync(root);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const all: Array<{
    id: string;
    updatedAt: number;
    size: number;
    sidecarStamp: string;
    locator: GrokSessionLocator;
  }> = [];

  let cwdFolders: string[];
  try { cwdFolders = readdirSync(root); } catch { return []; }
  for (const cwdFolder of cwdFolders) {
    const cwdDir = join(root, cwdFolder);
    let cwdStats;
    try { cwdStats = lstatSync(cwdDir); } catch { continue; }
    if (!cwdStats.isDirectory() || cwdStats.isSymbolicLink()) continue;

    let sessionFolders: string[];
    try { sessionFolders = readdirSync(cwdDir); } catch { continue; }
    for (const sessionName of sessionFolders) {
      if (sessionName === "subagents" || !isSafeSessionId(sessionName)) continue;
      const sessionDir = join(cwdDir, sessionName);
      let sStats;
      try { sStats = lstatSync(sessionDir); } catch { continue; }
      if (!sStats.isDirectory() || sStats.isSymbolicLink()) continue;

      const updatesPath = join(sessionDir, "updates.jsonl");
      const historyPath = join(sessionDir, "chat_history.jsonl");
      const summaryPath = join(sessionDir, "summary.json");
      const updatesStats = regularFileStats(updatesPath);
      const historyStats = regularFileStats(historyPath);
      const summaryStats = regularFileStats(summaryPath);
      if (!updatesStats && !historyStats) continue;

      const updatedAt = Math.max(updatesStats?.mtimeMs ?? 0, historyStats?.mtimeMs ?? 0, summaryStats?.mtimeMs ?? 0);
      const primarySize = updatesStats?.size ?? historyStats?.size ?? 0;
      const sidecarStamp = [
        summaryStats ? `${Math.trunc(summaryStats.mtimeMs)}:${summaryStats.size}` : "",
        fileStamp(join(sessionDir, "rewind_points.jsonl")),
      ].join("|");

      all.push({
        id: normalizeFlexSessionId(sessionName),
        updatedAt,
        size: primarySize,
        sidecarStamp,
        locator: {
          sessionDir,
          cwdDir,
          updatesFile: updatesStats ? updatesPath : null,
          chatHistoryFile: historyStats ? historyPath : null,
          summaryFile: summaryStats ? summaryPath : null,
        },
      });
    }
  }

  all.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) || a.locator.sessionDir.localeCompare(b.locator.sessionDir));
  const seen = new Set<string>();
  const unique: DiscoveredSession<GrokSessionLocator>[] = [];
  for (const item of all) {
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

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  const obj = asRecord(content);
  if (obj) {
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return contentText(obj.content);
    return "";
  }
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (typeof part === "string") return [part];
    const block = asRecord(part);
    if (!block) return [];
    const inner = block.type === "content" ? asRecord(block.content) : block;
    if (!inner) return [];
    const type = stringField(inner, "type");
    if ((!type || type === "text" || type === "input_text" || type === "output_text") && typeof inner.text === "string") {
      return [inner.text];
    }
    return [];
  }).join("");
}

function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function decodeCwdFolder(cwdDir: string): string | null {
  const dotCwd = join(cwdDir, ".cwd");
  try {
    const stats = lstatSync(dotCwd);
    if (stats.isFile() && !stats.isSymbolicLink() && stats.size > 0 && stats.size <= 4096) {
      const value = readFileSync(dotCwd, "utf8").trim();
      if (value && isAbsolute(value)) return value;
    }
  } catch {}
  try {
    const decoded = decodeURIComponent(basename(cwdDir));
    if (decoded && isAbsolute(decoded)) return decoded;
  } catch {}
  return null;
}

interface GrokSummaryJson {
  title: string;
  cwd: string | null;
  model: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

function readSummaryJson(locator: GrokSessionLocator): GrokSummaryJson {
  const empty: GrokSummaryJson = { title: "", cwd: null, model: null, createdAt: null, updatedAt: null };
  if (!locator.summaryFile) return empty;
  try {
    const stats = lstatSync(locator.summaryFile);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > SUMMARY_MAX_BYTES) return empty;
    const parsed = parseJsonObject(readFileSync(locator.summaryFile, "utf8"));
    if (!parsed) return empty;
    const info = asRecord(parsed.info);
    return {
      title: stringField(parsed, "session_summary", "generated_title", "title") || stringField(info, "title", "session_summary"),
      cwd: stringField(info, "cwd") || stringField(parsed, "cwd") || null,
      model: stringField(parsed, "current_model_id", "model_id", "model") || stringField(info, "current_model_id", "model") || null,
      createdAt: parseTimestampMs(parsed.created_at ?? info?.created_at),
      updatedAt: parseTimestampMs(parsed.updated_at ?? parsed.last_active_at ?? info?.updated_at),
    };
  } catch {
    return empty;
  }
}

function rowTimestamp(row: JsonRow, fallback: number): number {
  const params = asRecord(row.params);
  const meta = asRecord(params?._meta);
  return parseTimestampMs(meta?.agentTimestampMs ?? row.timestamp ?? row.created_at) ?? fallback;
}

function parseUpdateRows(rows: readonly JsonRow[], fallbackAt: number, textOnly = false): { messages: AgentSessionMessage[]; createdAt: number | null } {
  const messages: AgentSessionMessage[] = [];
  const toolsById = new Map<string, AgentSessionMessage>();
  let createdAt: number | null = null;
  let pendingRole: "user" | "bot" | null = null;
  let pendingText = "";
  let pendingAt = fallbackAt;

  const flushText = () => {
    if (!pendingRole) return;
    const trimmed = redactSecretsInText(pendingText.trim());
    if (trimmed) messages.push({ role: pendingRole, kind: "text", text: trimmed, at: pendingAt });
    pendingRole = null;
    pendingText = "";
  };

  const pushChunk = (role: "user" | "bot", delta: string, at: number) => {
    if (!delta) return;
    if (pendingRole === role) {
      pendingText += delta;
    } else {
      flushText();
      pendingRole = role;
      pendingText = delta;
      pendingAt = at;
    }
  };

  for (const row of rows) {
    const at = rowTimestamp(row, fallbackAt);
    if (createdAt === null) createdAt = rowTimestamp(row, 0) || null;
    const params = asRecord(row.params);
    const update = asRecord(params?.update) ?? row;
    const kind = stringField(update, "sessionUpdate", "type");
    if (!kind) continue;

    if (kind === "compaction" || kind === "context_compacted" || kind === "compaction_checkpoint") {
      flushText();
      messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      continue;
    }
    if (kind === "user_message_chunk" || kind === "user_message" || kind === "prompt") {
      const delta = contentText(update.content ?? update.message ?? update.text);
      if (kind === "user_message_chunk") pushChunk("user", delta, at);
      else if (delta.trim()) {
        flushText();
        messages.push({ role: "user", kind: "text", text: redactSecretsInText(delta.trim()), at });
      }
      continue;
    }
    if (kind === "agent_message_chunk" || kind === "agent_message" || kind === "assistant_message") {
      const delta = contentText(update.content ?? update.message ?? update.text);
      if (kind === "agent_message_chunk") pushChunk("bot", delta, at);
      else if (delta.trim()) {
        flushText();
        messages.push({ role: "bot", kind: "text", text: redactSecretsInText(delta.trim()), at });
      }
      continue;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      flushText();
      if (textOnly) continue;
      const innerCall = asRecord(update.tool_call) ?? update;
      const callId = stringField(innerCall, "toolCallId", "id", "call_id");
      const name = stringField(innerCall, "title", "name") || "tool";
      const rawArgs = parseJsonMaybe(innerCall.rawInput ?? innerCall.arguments ?? innerCall.input);
      const rawOut = update.rawOutput ?? update.output ?? update.result ?? (kind === "tool_call_update" ? update.content : undefined);
      const outText = typeof rawOut === "string" ? rawOut : contentText(rawOut) || (rawOut !== undefined && rawOut !== null ? toolDetailPreview(rawOut) ?? "" : "");
      const status = stringField(update, "status").toLowerCase();
      const ok = status ? status !== "failed" && status !== "error" && status !== "cancelled" : undefined;

      const existing = callId ? toolsById.get(callId) : undefined;
      if (existing?.tool) {
        if (rawArgs !== undefined && !existing.tool.input) existing.tool.input = toolDetailPreview(rawArgs);
        if (outText) existing.tool.output = toolDetailPreview(outText);
        if (ok !== undefined) existing.tool.ok = ok;
      } else if (kind === "tool_call" || name !== "tool") {
        const input = toolDetailPreview(rawArgs);
        const summary = commandSummary(rawArgs);
        const tool: AgentSessionTool = {
          name,
          ...(input === undefined ? {} : { input }),
          ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
          ...(outText ? { output: toolDetailPreview(outText) } : {}),
          ...(ok === undefined ? {} : { ok }),
        };
        const line: AgentSessionMessage = { role: "bot", kind: "activity", tool, at };
        messages.push(line);
        if (callId) toolsById.set(callId, line);
      }
      continue;
    }
    if (kind === "tool_result") {
      if (textOnly) continue;
      const callId = stringField(update, "toolCallId", "tool_call_id", "call_id", "id");
      const target = callId ? toolsById.get(callId) : undefined;
      if (target?.tool) {
        const out = contentText(update.result ?? update.output ?? update.content);
        if (out) target.tool.output = toolDetailPreview(out);
        target.tool.ok = update.is_error !== true && update.ok !== false;
      }
    }
  }
  flushText();
  return { messages, createdAt };
}

function parseChatHistoryRows(rows: readonly JsonRow[], fallbackAt: number, textOnly = false): { messages: AgentSessionMessage[]; createdAt: number | null } {
  const messages: AgentSessionMessage[] = [];
  const toolsById = new Map<string, AgentSessionMessage>();
  let createdAt: number | null = null;

  for (const row of rows) {
    const at = parseTimestampMs(row.timestamp ?? row.created_at) ?? fallbackAt;
    if (createdAt === null) createdAt = parseTimestampMs(row.timestamp ?? row.created_at);
    const role = stringField(row, "role").toLowerCase();
    if (role === "user") {
      const text = redactSecretsInText(contentText(row.content).trim());
      if (text) messages.push({ role: "user", kind: "text", text, at });
      continue;
    }
    if (role === "assistant") {
      const text = redactSecretsInText(contentText(row.content).trim());
      if (text) messages.push({ role: "bot", kind: "text", text, at });
      if (!textOnly && Array.isArray(row.tool_calls)) {
        for (const rawCall of row.tool_calls) {
          const call = asRecord(rawCall);
          if (!call) continue;
          const fn = asRecord(call.function);
          const callId = stringField(call, "id", "call_id");
          const name = stringField(fn, "name") || stringField(call, "name") || "tool";
          const args = parseJsonMaybe(fn?.arguments ?? call.arguments ?? call.input);
          const input = toolDetailPreview(args);
          const summary = commandSummary(args);
          const tool: AgentSessionTool = {
            name,
            ...(input === undefined ? {} : { input }),
            ...(summary ? { summary: redactSecretsInText(summary).slice(0, 200) } : {}),
          };
          const line: AgentSessionMessage = { role: "bot", kind: "activity", tool, at };
          messages.push(line);
          if (callId) toolsById.set(callId, line);
        }
      }
      continue;
    }
    if (role === "tool") {
      if (textOnly) continue;
      const callId = stringField(row, "tool_call_id", "call_id");
      const target = callId ? toolsById.get(callId) : undefined;
      if (target?.tool) {
        const out = contentText(row.content).trim();
        if (out) target.tool.output = toolDetailPreview(out);
        target.tool.ok = row.is_error !== true;
      }
    }
  }
  return { messages, createdAt };
}

interface GrokEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; sidecarStamp: string; info: GrokEdgeInfo }>(CACHE_ENTRIES);

function edgeInfoOf(entry: DiscoveredSession<GrokSessionLocator>): GrokEdgeInfo {
  const key = entry.locator.sessionDir;
  const cached = edgeCache.get(key);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size && cached.sidecarStamp === entry.sidecarStamp) {
    return cached.info;
  }

  const summary = readSummaryJson(entry.locator);
  const cwd = summary.cwd ?? decodeCwdFolder(entry.locator.cwdDir);
  const sourceFile = entry.locator.updatesFile ?? entry.locator.chatHistoryFile;
  const isUpdates = sourceFile === entry.locator.updatesFile && sourceFile !== null;

  let headMsgs: AgentSessionMessage[] = [];
  let tailMsgs: AgentSessionMessage[] = [];
  let firstAt: number | null = null;
  if (sourceFile) {
    const stats = regularFileStats(sourceFile);
    const parseSlice = (edges: { headLines: string[]; tailLines: string[] }) => {
      const headParsed = isUpdates
        ? parseUpdateRows(parseJsonLines(edges.headLines), entry.updatedAt, true)
        : parseChatHistoryRows(parseJsonLines(edges.headLines), entry.updatedAt, true);
      const tailParsed = edges.tailLines.length
        ? (isUpdates
          ? parseUpdateRows(parseJsonLines(edges.tailLines), entry.updatedAt, true)
          : parseChatHistoryRows(parseJsonLines(edges.tailLines), entry.updatedAt, true))
        : { messages: [], createdAt: null };
      return { headMsgs: headParsed.messages, tailMsgs: tailParsed.messages, firstAt: headParsed.createdAt };
    };
    let fastParsed: ReturnType<typeof parseSlice> | null = null;
    let fastSatisfied = false;
    const edges = readAdaptivePlainEdgeLines(sourceFile, stats?.size ?? entry.size, (fast) => {
      fastParsed = parseSlice(fast);
      fastSatisfied = fastParsed.headMsgs.some((m) => m.kind === "text" && m.text)
        || fastParsed.tailMsgs.some((m) => m.kind === "text" && m.text);
      return fastSatisfied;
    });
    const parsed = fastSatisfied && fastParsed ? fastParsed : parseSlice(edges);
    headMsgs = parsed.headMsgs;
    tailMsgs = parsed.tailMsgs;
    firstAt = parsed.firstAt;
  }

  const textMsgs = [...headMsgs, ...tailMsgs].filter((msg) => msg.kind === "text" && msg.text);
  const firstUser = textMsgs.find((msg) => msg.role === "user")?.text ?? "";
  const lastText = textMsgs.at(-1);
  const preview = lastText ? oneLine(lastText.text!, PREVIEW_CHARS) : "";
  const previewRole = lastText ? lastText.role : null;
  const title = oneLine(redactSecretsInText(summary.title || firstUser || (cwd ? basename(cwd) : "") || "Grok session"), TITLE_CHARS);

  const info: GrokEdgeInfo = {
    title,
    cwd,
    createdAt: summary.createdAt ?? firstAt ?? entry.updatedAt,
    preview,
    previewRole,
    model: summary.model,
    hasMessages: textMsgs.length > 0,
  };
  edgeCache.set(key, { mtimeMs: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, info });
  return info;
}

export function readGrokTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<GrokSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Grok session ID." };
  const id = normalizeFlexSessionId(sessionId);
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Grok session is already open in another conversation." };
  const found = options.entry ?? discoverGrokSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No Grok session with that ID was found on this computer." };
  const textOnly = options.textOnly === true;

  const parseLines = (text: string): JsonRow[] => {
    const rows: JsonRow[] = [];
    forEachNonEmptyLine(text, (line) => {
      const parsed = parseJsonObject(line);
      if (parsed) rows.push(parsed);
    });
    return rows;
  };

  const readFileBounded = (file: string): { ok: true; text: string } | { ok: false; reason: "oversized" | "unreadable" } => {
    try {
      if (lstatSync(file).size > AGENT_SESSION_MAX_BYTES) return { ok: false, reason: "oversized" };
      return { ok: true, text: readFileSync(file, "utf8") };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  };

  let parsed: { messages: AgentSessionMessage[]; createdAt: number | null } | null = null;
  let sawOversized = false;
  let sawUnreadable = false;

  if (found.locator.updatesFile) {
    const read = readFileBounded(found.locator.updatesFile);
    if (read.ok) {
      const candidate = parseUpdateRows(parseLines(read.text), found.updatedAt, textOnly);
      if (candidate.messages.some((message) => message.kind === "text")) parsed = candidate;
    } else if (read.reason === "oversized") sawOversized = true;
    else sawUnreadable = true;
  }
  if (!parsed && found.locator.chatHistoryFile) {
    const read = readFileBounded(found.locator.chatHistoryFile);
    if (read.ok) {
      parsed = parseChatHistoryRows(parseLines(read.text), found.updatedAt, textOnly);
    } else if (read.reason === "oversized") sawOversized = true;
    else sawUnreadable = true;
  }
  if (!parsed) {
    if (sawOversized) return { ok: false, reason: "oversized", error: "This Grok session's transcript is too large to import." };
    if (sawUnreadable) return { ok: false, reason: "unreadable", error: "This Grok session's transcript could not be read." };
    return { ok: false, reason: "empty", error: "This Grok session has no messages to import." };
  }

  const budgeted = applyTranscriptBudget(parsed.messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Grok session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Grok session's transcript is too large to import." };

  const summary = readSummaryJson(found.locator);
  const cwd = summary.cwd ?? decodeCwdFolder(found.locator.cwdDir);
  if (!cwd) return { ok: false, reason: "no-cwd", error: "This Grok session records no working folder, so it can't be continued here." };

  const firstPrompt = budgeted.messages.find((message) => message.kind === "text" && message.role === "user")?.text ?? "";
  const title = oneLine(redactSecretsInText(summary.title || firstPrompt || basename(cwd) || "Grok session"), TITLE_CHARS);

  return {
    ok: true,
    session: {
      agent: "grok",
      id,
      title,
      cwd,
      model: summary.model,
      createdAt: summary.createdAt ?? parsed.createdAt ?? found.updatedAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const GrokSessionProvider: AgentSessionProvider<GrokSessionLocator> = {
  id: "grok",
  displayName: "Grok",
  nativeDriverKinds: ["grokAgent", "grokBuild"],
  maxSearchIndexBytes: GROK_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => normalizeFlexSessionId(id),
  defaultHome: (env) => grokHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    // Only `grokAgent` (the `grok` CLI) shares ~/.grok/sessions; `grokBuild` (@cursor/sdk) imports as transcript replay.
    const native = ctx.isNative && ctx.entry.driver === "grokAgent";
    const effectiveEnv = native ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = grokHome(effectiveEnv);
    return {
      agent: "grok",
      home,
      ...(native ? { instanceId: ctx.instanceId } : {}),
      native,
      ...(native ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverGrokSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (!info.hasMessages) return null;
    const projectKey = info.cwd ?? `grok:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Grok session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readGrokTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `grok:${home}`;
  },
};
