// DeepSeek Harness (`dsh`, @deepseek-ai/dsh) stores sessions under
// <DSH_HOME>/sessions/<workspace-slug>/<session-id>/session.v4.jsonl.zstd (default ~/.dsh).
// Each log consists of concatenated independent zstd frames; subagent runs record `origin: "subagent"`,
// `parentSession`, or `delegationDepth > 0`.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { dshHome } from "../../drivers/acp/deepseek.ts";
import { toolDetailPreview } from "../../tool-summary.ts";
import {
  asRecord,
  forEachNonEmptyLine,
  formatProviderModel,
  isSafeSessionId,
  LruCache,
  oneLine,
  parseJsonLines,
  parseJsonObject,
  parseTimestampMs,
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
import { decompressZstdFrames, readZstdFrameEdgeLines } from "../zstd-frames.ts";
import { buildToolActivity, extractStandardContentText } from "./provider-helpers.ts";

const LOG_FILENAME = "session.v4.jsonl.zstd";
const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const CACHE_ENTRIES = 4096;
/** Compressed zstd archives expand 3-5x on disk; larger logs stay title-searchable and importable. */
const DSH_SEARCH_MAX_BYTES = 8 * 1024 * 1024;
const INTERNAL_USER_SOURCES = new Set(["system", "internal", "developer", "compaction"]);

export interface DeepSeekSessionLocator {
  file: string;
}

export function discoverDeepSeekSessionEntries(home: string): DiscoveredSession<DeepSeekSessionLocator>[] {
  const root = join(resolve(home), "sessions");
  try {
    const stats = lstatSync(root);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const all: Array<{ id: string; file: string; updatedAt: number; size: number }> = [];
  let workspaces: string[];
  try { workspaces = readdirSync(root); } catch { return []; }
  for (const ws of workspaces) {
    const wsDir = join(root, ws);
    let wsStats;
    try { wsStats = lstatSync(wsDir); } catch { continue; }
    if (!wsStats.isDirectory() || wsStats.isSymbolicLink()) continue;
    let sessionDirs: string[];
    try { sessionDirs = readdirSync(wsDir); } catch { continue; }
    for (const dirName of sessionDirs) {
      if (!isSafeSessionId(dirName)) continue;
      const sessionDir = join(wsDir, dirName);
      let sStats;
      try { sStats = lstatSync(sessionDir); } catch { continue; }
      if (!sStats.isDirectory() || sStats.isSymbolicLink()) continue;
      const logFile = join(sessionDir, LOG_FILENAME);
      let logStats;
      try { logStats = lstatSync(logFile); } catch { continue; }
      if (!logStats.isFile() || logStats.isSymbolicLink() || logStats.size === 0) continue;
      all.push({ id: dirName.trim(), file: logFile, updatedAt: logStats.mtimeMs, size: logStats.size });
    }
  }

  all.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) || a.file.localeCompare(b.file));
  const seen = new Set<string>();
  const unique: DiscoveredSession<DeepSeekSessionLocator>[] = [];
  for (const item of all) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push({
      id: item.id,
      updatedAt: item.updatedAt,
      size: item.size,
      sidecarStamp: "",
      locator: { file: item.file },
    });
  }
  return unique;
}

function isSubagentHeader(header: JsonRow | undefined): boolean {
  if (!header) return false;
  if (stringField(header, "origin").toLowerCase() === "subagent") return true;
  if (stringField(header, "parentSession")) return true;
  if (typeof header.delegationDepth === "number" && header.delegationDepth > 0) return true;
  return false;
}

function userTextOf(row: JsonRow): string {
  if (row.type !== "user/message") return "";
  const data = asRecord(row.data);
  if (!data) return "";
  const source = asRecord(data.source);
  const sourceKind = stringField(source, "kind").toLowerCase();
  if (sourceKind && INTERNAL_USER_SOURCES.has(sourceKind)) return "";
  return extractStandardContentText(data.content);
}

function assistantTextOf(row: JsonRow): string {
  if (row.type !== "assistant/message") return "";
  const msg = asRecord(asRecord(row.data)?.message);
  return msg ? extractStandardContentText(msg.content) : "";
}

function modelOfRow(row: JsonRow): string | null {
  const data = asRecord(row.data);
  if (!data) return null;
  if (row.type === "model/selection" || row.type === "request/context") {
    return formatProviderModel(stringField(data, "provider"), stringField(data, "model"));
  }
  if (row.type === "assistant/message") {
    const source = asRecord(asRecord(data.message)?.source);
    return formatProviderModel(stringField(source, "provider"), stringField(source, "model"));
  }
  return null;
}

function collectTitles(rows: readonly JsonRow[]): { primary: string; fallback: string; firstUser: string } {
  let primary = "";
  let fallback = "";
  let firstUser = "";
  for (const row of rows) {
    if (row.type === "session/title") {
      const data = asRecord(row.data);
      const title = stringField(data, "title");
      if (title) {
        const kind = stringField(asRecord(data?.source), "kind").toLowerCase();
        if (kind === "fallback") fallback = title;
        else primary = title;
      }
    }
    if (!firstUser) {
      const text = userTextOf(row);
      if (text) firstUser = text;
    }
  }
  return { primary, fallback, firstUser };
}

function previewOf(rows: readonly JsonRow[]): { preview: string; previewRole: "user" | "bot" | null; model: string | null } {
  let preview = "";
  let previewRole: "user" | "bot" | null = null;
  let model: string | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (!model) model = modelOfRow(row);
    if (!preview) {
      const botText = assistantTextOf(row);
      if (botText) {
        preview = oneLine(botText, PREVIEW_CHARS);
        previewRole = "bot";
      } else {
        const uText = userTextOf(row);
        if (uText) {
          preview = oneLine(uText, PREVIEW_CHARS);
          previewRole = "user";
        }
      }
    }
    if (preview && model) break;
  }
  return { preview, previewRole, model };
}

interface DeepSeekEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
  subagent: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; info: DeepSeekEdgeInfo }>(CACHE_ENTRIES);

const DSH_SUBAGENT_HINT = /(?:"origin"\s*:\s*"subagent"|"parentSession"\s*:\s*"[^"]+"|"delegationDepth"\s*:\s*[1-9])/;
const DSH_TEXT_ONLY_KEEP = /"type"\s*:\s*"(?:session|session\/title|model\/selection|request\/context|user\/message|assistant\/message|compaction\/summary|compaction\/end)"/;
const DSH_NOISE_TYPE = /"type"\s*:\s*"(?:usage|thinking|metrics|heartbeat)"/;

function edgeInfoOf(entry: DiscoveredSession<DeepSeekSessionLocator>): DeepSeekEdgeInfo {
  const file = entry.locator.file;
  const cached = edgeCache.get(file);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size) return cached.info;

  const { headLines, tailLines, wholeFile } = readZstdFrameEdgeLines(file, {
    headFrames: 10,
    tailFrames: 14,
    shouldSkipTail: (lines) => lines.some((line) => DSH_SUBAGENT_HINT.test(line)),
  });
  const headRows = parseJsonLines(headLines);
  const tailRows = tailLines.length ? parseJsonLines(tailLines) : [];
  const header = headRows.find((row) => row.type === "session");
  const subagent = isSubagentHeader(header);
  const cwd = stringField(header, "cwd") || null;
  const createdAt = parseTimestampMs(header?.createdAt ?? headRows.find((row) => row.time)?.time) ?? entry.updatedAt;
  const headTitles = collectTitles(headRows);
  const tailTitles = tailRows.length ? collectTitles(tailRows) : { primary: "", fallback: "", firstUser: "" };
  const primaryTitle = wholeFile ? headTitles.primary : tailTitles.primary || headTitles.primary;
  const fallbackTitle = wholeFile ? headTitles.fallback : tailTitles.fallback || headTitles.fallback;
  const firstUser = headTitles.firstUser || tailTitles.firstUser;
  const tailPreview = tailRows.length ? previewOf(tailRows) : null;
  const headPreview = previewOf(headRows);
  const hasMessages = Boolean(tailPreview?.preview || headPreview.preview);
  const title = oneLine(
    redactSecretsInText(primaryTitle || firstUser || fallbackTitle || (cwd ? basename(cwd) : "") || "DeepSeek Harness session"),
    TITLE_CHARS,
  );

  const info: DeepSeekEdgeInfo = {
    title,
    cwd,
    createdAt,
    preview: tailPreview?.preview || headPreview.preview,
    previewRole: tailPreview?.preview ? tailPreview.previewRole : headPreview.previewRole,
    model: tailPreview?.model ?? headPreview.model,
    hasMessages,
    subagent,
  };
  edgeCache.set(file, { mtimeMs: entry.updatedAt, size: entry.size, info });
  return info;
}

function parseToolArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

function makeTool(name: string, rawArgs: unknown): AgentSessionTool {
  return buildToolActivity({ name, args: parseToolArgs(rawArgs) });
}

export function readDeepSeekTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<DeepSeekSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not a DeepSeek Harness session ID." };
  const id = sessionId.trim();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This DeepSeek Harness session is already open in another conversation." };
  const found = options.entry ?? discoverDeepSeekSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No DeepSeek Harness session with that ID was found on this computer." };
  const textOnly = options.textOnly === true;

  let raw: Buffer;
  try {
    if (lstatSync(found.locator.file).size > AGENT_SESSION_MAX_BYTES) {
      return { ok: false, reason: "oversized", error: "This DeepSeek Harness session's transcript is too large to import." };
    }
    raw = readFileSync(found.locator.file);
  } catch {
    return { ok: false, reason: "unreadable", error: "This DeepSeek Harness session's transcript could not be read." };
  }

  const decoded = decompressZstdFrames(raw, AGENT_SESSION_MAX_BYTES);
  if (!decoded.ok) {
    return decoded.reason === "oversized"
      ? { ok: false, reason: "oversized", error: "This DeepSeek Harness session's transcript is too large to import." }
      : { ok: false, reason: "unreadable", error: "This DeepSeek Harness session's transcript could not be read." };
  }

  const rows: JsonRow[] = [];
  forEachNonEmptyLine(decoded.buffer.toString("utf8"), (line) => {
    if (DSH_NOISE_TYPE.test(line)) return;
    if (textOnly && !DSH_TEXT_ONLY_KEEP.test(line)) return;
    const parsed = parseJsonObject(line);
    if (parsed) rows.push(parsed);
  });
  const header = rows.find((row) => row.type === "session");
  if (isSubagentHeader(header)) {
    return { ok: false, reason: "empty", error: "This DeepSeek Harness session has no messages to import." };
  }
  const cwd = stringField(header, "cwd") || null;
  if (!cwd) return { ok: false, reason: "no-cwd", error: "This DeepSeek Harness session records no working folder, so it can't be continued here." };

  const messages: AgentSessionMessage[] = [];
  const toolsByCallId = new Map<string, AgentSessionMessage>();
  const seenCompactions = new Set<string>();
  let model: string | null = null;
  let createdAt: number | null = parseTimestampMs(header?.createdAt);
  const titles = collectTitles(rows);

  for (const row of rows) {
    const at = parseTimestampMs(row.time) ?? found.updatedAt;
    if (createdAt === null) createdAt = parseTimestampMs(row.time);
    const rowModel = modelOfRow(row);
    if (rowModel) model = rowModel;

    if (row.type === "compaction/summary" || row.type === "compaction/end") {
      const compId = stringField(asRecord(row.data), "compactionId") || String(at);
      if (!seenCompactions.has(compId)) {
        seenCompactions.add(compId);
        messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
      }
      continue;
    }

    if (row.type === "user/message") {
      const text = redactSecretsInText(userTextOf(row));
      if (text) messages.push({ role: "user", kind: "text", text, at });
      continue;
    }

    if (row.type === "assistant/message") {
      const msg = asRecord(asRecord(row.data)?.message);
      const content = msg?.content;
      if (typeof content === "string") {
        const text = redactSecretsInText(content.trim());
        if (text) messages.push({ role: "bot", kind: "text", text, at });
        continue;
      }
      if (!Array.isArray(content)) continue;
      let textBuf: string[] = [];
      const flush = () => {
        if (!textBuf.length) return;
        const joined = redactSecretsInText(textBuf.join("\n").trim());
        textBuf = [];
        if (joined) messages.push({ role: "bot", kind: "text", text: joined, at });
      };
      for (const part of content) {
        const block = asRecord(part);
        if (!block) continue;
        if (block.type === "text" && typeof block.text === "string") {
          textBuf.push(block.text);
        } else if (!textOnly && (block.type === "tool-call" || block.type === "tool_call")) {
          flush();
          const callId = stringField(block, "id") || stringField(block, "callId");
          const line: AgentSessionMessage = {
            role: "bot",
            kind: "activity",
            tool: makeTool(stringField(block, "name"), block.arguments ?? block.input),
            at,
          };
          messages.push(line);
          if (callId) toolsByCallId.set(callId, line);
        }
      }
      flush();
      continue;
    }

    if (textOnly) continue;
    if (row.type === "tool/call") {
      const data = asRecord(row.data);
      const callId = stringField(data, "callId");
      if (callId && toolsByCallId.has(callId)) continue;
      const line: AgentSessionMessage = {
        role: "bot",
        kind: "activity",
        tool: makeTool(stringField(data, "name"), data?.arguments),
        at,
      };
      messages.push(line);
      if (callId) toolsByCallId.set(callId, line);
      continue;
    }

    if (row.type === "tool/result") {
      const msg = asRecord(asRecord(row.data)?.message);
      if (!msg) continue;
      const callId = stringField(msg, "toolCallId") || stringField(asRecord(msg.source), "callId");
      const target = callId ? toolsByCallId.get(callId) : undefined;
      if (target?.tool) {
        const out = extractStandardContentText(msg.content);
        if (out) target.tool.output = toolDetailPreview(out);
        target.tool.ok = msg.isError !== true;
      }
    }
  }

  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This DeepSeek Harness session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This DeepSeek Harness session's transcript is too large to import." };

  const firstPrompt = budgeted.messages.find((message) => message.kind === "text" && message.role === "user")?.text ?? titles.firstUser;
  const title = oneLine(
    redactSecretsInText(titles.primary || firstPrompt || titles.fallback || basename(cwd) || "DeepSeek Harness session"),
    TITLE_CHARS,
  );

  return {
    ok: true,
    session: {
      agent: "deepseek",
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

export const DeepSeekSessionProvider: AgentSessionProvider<DeepSeekSessionLocator> = {
  id: "deepseek",
  displayName: "DeepSeek Harness",
  nativeDriverKinds: ["deepseekAgent"],
  maxSearchIndexBytes: DSH_SEARCH_MAX_BYTES,
  preferWorkerSummaries: true,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => id.trim(),
  defaultHome: (env) => dshHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = dshHome(effectiveEnv);
    return {
      agent: "deepseek",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverDeepSeekSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (info.subagent || !info.hasMessages) return null;
    const projectKey = info.cwd ?? `deepseek:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "DeepSeek Harness session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readDeepSeekTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `deepseek:${home}`;
  },
};
