// Pi coding agent (@earendil-works/pi-coding-agent) keeps each session as a tree-structured JSONL file under
// <PI_CODING_AGENT_DIR>/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl (default ~/.pi/agent). Entries link by `id`
// and `parentId`; `session_info` stores renames and `compaction` carries `firstKeptEntryId`.
import { lstatSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import { piAgentDir } from "../../drivers/pi-agent-dir.ts";
import { piSessionDir } from "../../drivers/pi-session.ts";
import {
  asRecord,
  forEachNonEmptyLine,
  formatProviderModel,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  oneLine,
  parseJsonLines,
  parseJsonObject,
  parseTimestampMs,
  readAdaptivePlainEdgeLines,
  readJsonObjectMembers,
  safeRealpath,
  stringField,
  writeFileAtomic,
  type JsonRow,
} from "../io.ts";
import type {
  AgentSessionProvider,
  AgentSessionSource,
  DiscoveredSession,
  NativeResumeContext,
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
} from "../types.ts";
import { buildToolActivity, extractStandardContentText, probeJsonlHeaderSessionId } from "./provider-helpers.ts";

const MAX_HOPS = 20_000;
const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const CACHE_ENTRIES = 4096;
const PI_SEARCH_MAX_BYTES = 16 * 1024 * 1024;
const FILENAME_UUID = /(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface PiSessionLocator {
  file: string;
}

const headerIdCache = new LruCache<string, { mtimeMs: number; size: number; id: string | null }>(CACHE_ENTRIES);

function sessionIdForFile(file: string, name: string, mtimeMs: number, size: number): string | null {
  const match = FILENAME_UUID.exec(name);
  if (match) return match[1]!.toLowerCase();
  const bare = name.slice(0, -".jsonl".length);
  if (AGENT_SESSION_UUID.test(bare)) return bare.toLowerCase();
  return probeJsonlHeaderSessionId(file, mtimeMs, size, headerIdCache);
}

export function discoverPiSessionEntries(home: string): DiscoveredSession<PiSessionLocator>[] {
  const root = join(resolve(home), "sessions");
  let rootStats;
  try {
    rootStats = lstatSync(root);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const all: Array<{ id: string; file: string; updatedAt: number; size: number }> = [];
  const scanDir = (dir: string, depth: number) => {
    let dirents;
    try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const name = dirent.name;
      const full = join(dir, name);
      if (dirent.isDirectory()) {
        if (depth < 2) scanDir(full, depth + 1);
        continue;
      }
      if (!dirent.isFile() || !name.endsWith(".jsonl")) continue;
      let stats;
      try { stats = lstatSync(full); } catch { continue; }
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) continue;
      const id = sessionIdForFile(full, name, stats.mtimeMs, stats.size);
      if (!id) continue;
      all.push({ id, file: full, updatedAt: stats.mtimeMs, size: stats.size });
    }
  };
  scanDir(root, 0);

  all.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id) || a.file.localeCompare(b.file));
  const seen = new Set<string>();
  const unique: DiscoveredSession<PiSessionLocator>[] = [];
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

function messageOf(row: JsonRow): JsonRow | undefined {
  return row.type === "message" ? asRecord(row.message) : undefined;
}

function displayTextOf(row: JsonRow): { role: "user" | "bot"; text: string } | null {
  const msg = messageOf(row);
  if (!msg) return null;
  const role = msg.role;
  if (role !== "user" && role !== "assistant") return null;
  const text = extractStandardContentText(msg.content);
  if (!text) return null;
  return { role: role === "user" ? "user" : "bot", text };
}

function modelOfRow(row: JsonRow): string | null {
  if (row.type === "model_change") {
    return formatProviderModel(stringField(row, "provider"), stringField(row, "modelId"));
  }
  const msg = messageOf(row);
  if (msg?.role === "assistant") {
    return formatProviderModel(stringField(msg, "provider"), stringField(msg, "model"));
  }
  return null;
}

function sessionHeader(rows: readonly JsonRow[]): { cwd: string | null; createdAt: number | null } {
  let cwd: string | null = null;
  let createdAt: number | null = null;
  for (const row of rows) {
    if (createdAt === null) createdAt = parseTimestampMs(row.timestamp);
    if (row.type === "session" && !cwd) {
      const dir = stringField(row, "cwd");
      if (dir) cwd = dir;
    }
    if (cwd && createdAt !== null) break;
  }
  return { cwd, createdAt };
}

function latestSessionName(rows: readonly JsonRow[]): string {
  let name = "";
  for (const row of rows) {
    if (row.type === "session_info") {
      const candidate = stringField(row, "name");
      if (candidate) name = candidate;
    }
  }
  return name;
}

function previewOf(rows: readonly JsonRow[]): { preview: string; previewRole: "user" | "bot" | null; model: string | null } {
  let preview = "";
  let previewRole: "user" | "bot" | null = null;
  let model: string | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (!model) model = modelOfRow(row);
    if (!preview) {
      const display = displayTextOf(row);
      if (display) {
        preview = oneLine(display.text, PREVIEW_CHARS);
        previewRole = display.role;
      }
    }
    if (preview && model) break;
  }
  return { preview, previewRole, model };
}

interface PiEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; info: PiEdgeInfo }>(CACHE_ENTRIES);

function edgeInfoOf(entry: DiscoveredSession<PiSessionLocator>): PiEdgeInfo {
  const file = entry.locator.file;
  const cached = edgeCache.get(file);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size) return cached.info;

  const parseEdge = (edges: { headLines: string[]; tailLines: string[]; wholeFile: boolean }) => {
    const headRows = parseJsonLines(edges.headLines);
    const tailRows = edges.tailLines.length ? parseJsonLines(edges.tailLines) : [];
    const header = sessionHeader(headRows);
    const tailPreview = tailRows.length ? previewOf(tailRows) : null;
    const headPreview = previewOf(headRows);
    return { headRows, tailRows, wholeFile: edges.wholeFile, header, tailPreview, headPreview };
  };
  let fastParsed: ReturnType<typeof parseEdge> | null = null;
  let fastSatisfied = false;
  const edges = readAdaptivePlainEdgeLines(file, entry.size, (fast) => {
    fastParsed = parseEdge(fast);
    fastSatisfied = Boolean(
      fastParsed.header.cwd
      && (fastParsed.tailPreview?.preview || fastParsed.headPreview.preview)
      && (fastParsed.headRows.some((r) => displayTextOf(r)?.role === "user") || fastParsed.tailRows.some((r) => displayTextOf(r)?.role === "user")),
    );
    return fastSatisfied;
  });
  const { headRows, tailRows, wholeFile, header, tailPreview, headPreview } = fastSatisfied && fastParsed ? fastParsed : parseEdge(edges);
  const customName = wholeFile ? latestSessionName(headRows) : latestSessionName(tailRows) || latestSessionName(headRows);
  const firstPrompt = headRows.map(displayTextOf).find((item) => item?.role === "user")?.text
    ?? tailRows.map(displayTextOf).find((item) => item?.role === "user")?.text
    ?? "";
  const hasMessages = Boolean(tailPreview?.preview || headPreview.preview);
  const title = oneLine(redactSecretsInText(customName || firstPrompt || (header.cwd ? basename(header.cwd) : "") || "Pi session"), TITLE_CHARS);

  const info: PiEdgeInfo = {
    title,
    cwd: header.cwd,
    createdAt: header.createdAt ?? entry.updatedAt,
    preview: tailPreview?.preview || headPreview.preview,
    previewRole: tailPreview?.preview ? tailPreview.previewRole : headPreview.previewRole,
    model: tailPreview?.model ?? headPreview.model,
    hasMessages,
  };
  edgeCache.set(file, { mtimeMs: entry.updatedAt, size: entry.size, info });
  return info;
}

function toolResultPayload(msg: JsonRow): { output?: string; ok: boolean } {
  const text = extractStandardContentText(msg.content);
  return {
    ...(text ? { output: text } : {}),
    ok: msg.isError !== true,
  };
}

const PI_LINK_KEYS = new Set(["id", "parentId", "timestamp"]);

function parsePiLinkOnly(line: string): JsonRow | undefined {
  const members = readJsonObjectMembers(line, PI_LINK_KEYS);
  if (!members) return undefined;
  const row: JsonRow = { type: "message" };
  for (const [key, raw] of members) {
    try { row[key] = JSON.parse(raw); } catch { /* skip malformed field */ }
  }
  return row;
}

function extractChainMessages(chain: readonly JsonRow[], fallbackAt: number, textOnly = false): AgentSessionMessage[] {
  let compactionIdx = -1;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (chain[i]!.type === "compaction") { compactionIdx = i; break; }
  }
  let compactionAt: number | null = null;
  let keptRows: readonly JsonRow[] = chain;
  if (compactionIdx >= 0) {
    const compactionRow = chain[compactionIdx]!;
    compactionAt = parseTimestampMs(compactionRow.timestamp) ?? fallbackAt;
    const firstKeptId = stringField(compactionRow, "firstKeptEntryId");
    const firstKeptIdx = firstKeptId ? chain.findIndex((row) => stringField(row, "id") === firstKeptId) : -1;
    const startIdx = firstKeptIdx >= 0 ? firstKeptIdx : compactionIdx + 1;
    keptRows = chain.slice(startIdx).filter((row) => row !== compactionRow);
  }

  const toolResults = new Map<string, { output?: string; ok: boolean }>();
  if (!textOnly) {
    for (const row of keptRows) {
      const msg = messageOf(row);
      if (msg?.role === "toolResult") {
        const callId = stringField(msg, "toolCallId");
        if (callId) toolResults.set(callId, toolResultPayload(msg));
      }
    }
  }

  const messages: AgentSessionMessage[] = [];
  if (compactionAt !== null) {
    messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at: compactionAt });
  }
  for (const row of keptRows) {
    const at = parseTimestampMs(row.timestamp) ?? fallbackAt;
    const msg = messageOf(row);
    if (!msg) continue;
    const role = msg.role;
    if (role === "user") {
      const text = redactSecretsInText(extractStandardContentText(msg.content));
      if (text) messages.push({ role: "user", kind: "text", text, at });
      continue;
    }
    if (role === "assistant") {
      const content = msg.content;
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
        } else if (!textOnly && block.type === "toolCall") {
          flush();
          const callId = stringField(block, "id");
          const result = callId ? toolResults.get(callId) : undefined;
          messages.push({
            role: "bot",
            kind: "activity",
            tool: buildToolActivity({
              name: stringField(block, "name") || "tool",
              args: block.arguments,
              ...(result?.output === undefined ? {} : { output: result.output }),
              ...(result === undefined ? {} : { ok: result.ok }),
            }),
            at,
          });
        }
      }
      flush();
    }
  }
  return messages;
}

export function readPiTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<PiSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not a Pi session ID." };
  const id = normalizeFlexSessionId(sessionId);
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This Pi session is already open in another conversation." };
  const found = options.entry ?? discoverPiSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No Pi session with that ID was found on this computer." };

  let text: string;
  try {
    if (lstatSync(found.locator.file).size > AGENT_SESSION_MAX_BYTES) {
      return { ok: false, reason: "oversized", error: "This Pi session's transcript is too large to import." };
    }
    text = readFileSync(found.locator.file, "utf8");
  } catch {
    return { ok: false, reason: "unreadable", error: "This Pi session's transcript could not be read." };
  }

  const textOnly = options.textOnly === true;
  const rows: JsonRow[] = [];
  forEachNonEmptyLine(text, (line) => {
    if (textOnly && line.length > 512 && line.includes('"toolResult"') && !line.includes('"compaction"')) {
      const light = parsePiLinkOnly(line);
      if (light) { rows.push(light); return; }
    }
    const row = parseJsonObject(line);
    if (row) rows.push(row);
  });
  const header = sessionHeader(rows);
  if (!header.cwd) return { ok: false, reason: "no-cwd", error: "This Pi session records no working folder, so it can't be continued here." };

  const nodes = new Map<string, { parentId: string | null; row: JsonRow; index: number }>();
  const parents = new Set<string>();
  const displayableLeaves: Array<{ id: string; at: number; index: number }> = [];
  let lastEntryId: string | null = null;
  let model: string | null = null;

  rows.forEach((row, index) => {
    const rowModel = modelOfRow(row);
    if (rowModel) model = rowModel;
    const nodeId = stringField(row, "id");
    if (!nodeId || row.type === "session") return;
    const parentId = stringField(row, "parentId") || null;
    nodes.set(nodeId, { parentId, row, index });
    if (parentId) parents.add(parentId);
    lastEntryId = nodeId;
    if (displayTextOf(row)) displayableLeaves.push({ id: nodeId, at: parseTimestampMs(row.timestamp) ?? 0, index });
  });

  const walkBranch = (leafId: string): JsonRow[] => {
    const chain: JsonRow[] = [];
    const seen = new Set<string>();
    let current = nodes.get(leafId);
    for (let hops = 0; current && hops < MAX_HOPS; hops += 1) {
      const nodeId = stringField(current.row, "id");
      if (seen.has(nodeId)) break;
      seen.add(nodeId);
      chain.push(current.row);
      current = current.parentId ? nodes.get(current.parentId) : undefined;
    }
    chain.reverse();
    return chain;
  };

  let activeChain: JsonRow[] = [];
  let extracted: AgentSessionMessage[] = [];
  const hasText = (items: readonly AgentSessionMessage[]) => items.some((item) => item.kind === "text");

  if (lastEntryId && nodes.has(lastEntryId)) {
    activeChain = walkBranch(lastEntryId);
    extracted = extractChainMessages(activeChain, found.updatedAt, textOnly);
  }
  if (!hasText(extracted) && displayableLeaves.length) {
    const terminal = displayableLeaves
      .filter((leaf) => !parents.has(leaf.id))
      .sort((a, b) => b.at - a.at || b.index - a.index);
    const candidates = terminal.length ? terminal : displayableLeaves.slice(-1);
    for (const candidate of candidates) {
      const chain = walkBranch(candidate.id);
      const msgs = extractChainMessages(chain, found.updatedAt, textOnly);
      if (hasText(msgs)) { activeChain = chain; extracted = msgs; break; }
    }
  }
  if (!hasText(extracted) && !nodes.size) {
    activeChain = rows;
    extracted = extractChainMessages(rows, found.updatedAt, textOnly);
  }

  const budgeted = applyTranscriptBudget(extracted);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This Pi session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This Pi session's transcript is too large to import." };

  let branchModel: string | null = null;
  for (let i = activeChain.length - 1; i >= 0; i -= 1) {
    branchModel = modelOfRow(activeChain[i]!);
    if (branchModel) break;
  }
  const customName = latestSessionName(activeChain) || latestSessionName(rows);
  const firstPrompt = budgeted.messages.find((message) => message.kind === "text" && message.role === "user")?.text ?? "";
  const title = oneLine(redactSecretsInText(customName || firstPrompt || basename(header.cwd) || "Pi session"), TITLE_CHARS);

  return {
    ok: true,
    session: {
      agent: "pi",
      id,
      title,
      cwd: header.cwd,
      model: branchModel ?? model,
      createdAt: header.createdAt ?? found.updatedAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

/** Stages a copy of a terminal Pi session inside OpenMausBot's per-thread session folder so the original stays untouched. */
function copyPiSessionForThread(
  sourceHome: string,
  sessionId: string,
  targetDir: string,
): { ok: true; sessionFile: string } | { ok: false; error: string } {
  const entry = discoverPiSessionEntries(sourceHome).find((candidate) => candidate.id === normalizeFlexSessionId(sessionId));
  if (!entry) return { ok: false, error: "No Pi session with that ID was found on this computer." };
  let sourceStat;
  try {
    sourceStat = statSync(entry.locator.file);
    if (sourceStat.size > AGENT_SESSION_MAX_BYTES) return { ok: false, error: "This Pi session's transcript is too large to copy." };
  } catch (error) {
    return { ok: false, error: `Could not read Pi session file: ${error instanceof Error ? error.message : String(error)}` };
  }
  const targetFile = join(targetDir, basename(entry.locator.file));
  if (safeRealpath(entry.locator.file) === safeRealpath(targetFile)) return { ok: true, sessionFile: targetFile };
  try {
    const content = readFileSync(entry.locator.file);
    writeFileAtomic(targetFile, content, 0o600);
    try { utimesSync(targetFile, sourceStat.atime, sourceStat.mtime); } catch {}
    return { ok: true, sessionFile: targetFile };
  } catch (error) {
    return { ok: false, error: `Could not copy Pi session into ${targetDir}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export const PiSessionProvider: AgentSessionProvider<PiSessionLocator> = {
  id: "pi",
  displayName: "Pi",
  nativeDriverKinds: ["piAgent"],
  maxSearchIndexBytes: PI_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => normalizeFlexSessionId(id),
  defaultHome: (env) => piAgentDir(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = piAgentDir(effectiveEnv);
    return {
      agent: "pi",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId, dataDir: ctx.dataDir } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverPiSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (!info.hasMessages) return null;
    const projectKey = info.cwd ?? `pi:${home}`;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "Pi session",
      projectKey,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readPiTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `pi:${home}`;
  },

  async prepareNativeResume(
    source: AgentSessionSource,
    transcript,
    context?: NativeResumeContext,
  ): Promise<NativeResumePreparation> {
    if (!source.instanceId || !context) {
      return { ok: false, warning: `pi: imported session ${transcript.id} will continue from its transcript: missing thread context` };
    }
    let targetDir: string;
    try {
      targetDir = piSessionDir({ botId: context.botId, threadId: context.threadId }, source.instanceId, source.dataDir);
    } catch (error) {
      return { ok: false, warning: `pi: imported session ${transcript.id} will continue from its transcript: ${error instanceof Error ? error.message : String(error)}` };
    }
    const copied = copyPiSessionForThread(source.home, transcript.id, targetDir);
    if (!copied.ok) {
      return { ok: false, warning: `pi: imported session ${transcript.id} will continue from its transcript: ${copied.error}` };
    }
    return { ok: true, resumeCursor: copied.sessionFile };
  },
};
