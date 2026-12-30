// OpenClaw session provider facade: combines layout discovery (`openclaw/layout.ts`) and active-branch
// transcript extraction (`openclaw/tree.ts`) with adaptive edge-window summaries.
import { lstatSync, readFileSync } from "node:fs";
import { basename } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import {
  forEachNonEmptyLineBuffer,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  oneLine,
  readAdaptivePlainEdgeLines,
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
  type AgentSessionRead,
  type AgentSessionSummaryDraft,
} from "../types.ts";
import {
  discoverOpenClawSessionEntries,
  isPrimaryOpenClawTranscriptFile,
  openClawStateHome,
  type OpenClawSessionLocator,
  type OpenClawSidecarMeta,
} from "./openclaw/layout.ts";
import {
  displayTextOf,
  extractOpenClawChainMessages,
  latestSessionName,
  modelOfRow,
  parseOpenClawSummaryLines,
  parseOpenClawTranscriptLineBuffer,
  previewOf,
  resolveOpenClawActiveChain,
  sessionHeader,
} from "./openclaw/tree.ts";

export {
  discoverOpenClawSessionEntries,
  isPrimaryOpenClawTranscriptFile,
  openClawStateHome,
  type OpenClawSessionLocator,
  type OpenClawSidecarMeta,
};

const TITLE_CHARS = 80;
const CACHE_ENTRIES = 4096;
const OPENCLAW_SEARCH_MAX_BYTES = 16 * 1024 * 1024;

interface OpenClawEdgeInfo {
  title: string;
  cwd: string | null;
  createdAt: number;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  hasMessages: boolean;
}

const edgeCache = new LruCache<string, { mtimeMs: number; size: number; sidecarStamp: string; info: OpenClawEdgeInfo }>(CACHE_ENTRIES);

function edgeInfoOf(entry: DiscoveredSession<OpenClawSessionLocator>): OpenClawEdgeInfo {
  const { file, sidecar } = entry.locator;
  const cached = edgeCache.get(file);
  if (cached && cached.mtimeMs === entry.updatedAt && cached.size === entry.size && cached.sidecarStamp === entry.sidecarStamp) {
    return cached.info;
  }

  const parseEdge = (edges: { headLines: string[]; tailLines: string[]; wholeFile: boolean }) => {
    const headRows = parseOpenClawSummaryLines(edges.headLines);
    const tailRows = edges.tailLines.length ? parseOpenClawSummaryLines(edges.tailLines) : [];
    const header = sessionHeader(headRows);
    const tailPreview = tailRows.length ? previewOf(tailRows) : null;
    const headPreview = previewOf(headRows);
    return { headRows, tailRows, wholeFile: edges.wholeFile, header, tailPreview, headPreview };
  };

  let fastParsed: ReturnType<typeof parseEdge> | null = null;
  let fastSatisfied = false;
  const edges = readAdaptivePlainEdgeLines(file, entry.size, (fast) => {
    fastParsed = parseEdge(fast);
    const hasCwd = Boolean(fastParsed.header.cwd || sidecar?.cwd);
    const hasPreview = Boolean(fastParsed.tailPreview?.preview || fastParsed.headPreview.preview);
    const hasTitle = Boolean(
      sidecar?.title
      || fastParsed.headRows.some((r) => displayTextOf(r)?.role === "user")
      || fastParsed.tailRows.some((r) => displayTextOf(r)?.role === "user"),
    );
    fastSatisfied = hasCwd && hasPreview && hasTitle;
    return fastSatisfied;
  });

  const { headRows, tailRows, wholeFile, header, tailPreview, headPreview } =
    fastSatisfied && fastParsed ? fastParsed : parseEdge(edges);
  const cwd = header.cwd ?? sidecar?.cwd ?? null;
  const customName = sidecar?.title
    || (wholeFile ? latestSessionName(headRows) : latestSessionName(tailRows) || latestSessionName(headRows));
  const firstPrompt = headRows.map(displayTextOf).find((item) => item?.role === "user")?.text
    ?? tailRows.map(displayTextOf).find((item) => item?.role === "user")?.text
    ?? "";
  const hasMessages = Boolean(tailPreview?.preview || headPreview.preview);
  const title = oneLine(
    redactSecretsInText(customName || firstPrompt || (cwd ? basename(cwd) : "") || "OpenClaw session"),
    TITLE_CHARS,
  );

  const info: OpenClawEdgeInfo = {
    title,
    cwd,
    createdAt: header.createdAt ?? entry.updatedAt,
    preview: tailPreview?.preview || headPreview.preview,
    previewRole: tailPreview?.preview ? tailPreview.previewRole : headPreview.previewRole,
    model: tailPreview?.model ?? headPreview.model ?? sidecar?.model ?? null,
    hasMessages,
  };
  edgeCache.set(file, { mtimeMs: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, info });
  return info;
}

export function readOpenClawTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<OpenClawSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not an OpenClaw session ID." };
  const id = normalizeFlexSessionId(sessionId);
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This OpenClaw session is already open in another conversation." };
  const found = options.entry ?? discoverOpenClawSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No OpenClaw session with that ID was found on this computer." };

  let buf: Buffer;
  try {
    const stats = lstatSync(found.locator.file);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return { ok: false, reason: "unreadable", error: "This OpenClaw session's transcript could not be read." };
    }
    if (stats.size > AGENT_SESSION_MAX_BYTES) {
      return { ok: false, reason: "oversized", error: "This OpenClaw session's transcript is too large to import." };
    }
    buf = readFileSync(found.locator.file);
  } catch {
    return { ok: false, reason: "unreadable", error: "This OpenClaw session's transcript could not be read." };
  }

  const textOnly = options.textOnly === true;
  const rows: JsonRow[] = [];
  forEachNonEmptyLineBuffer(buf, (start, end) => {
    const row = parseOpenClawTranscriptLineBuffer(buf.subarray(start, end), textOnly);
    if (row) rows.push(row);
  });

  const header = sessionHeader(rows);
  const cwd = header.cwd ?? found.locator.sidecar?.cwd ?? null;
  if (!cwd) {
    return { ok: false, reason: "no-cwd", error: "This OpenClaw session records no working folder, so it can't be continued here." };
  }

  let model: string | null = found.locator.sidecar?.model ?? null;
  for (const row of rows) {
    const rowModel = modelOfRow(row);
    if (rowModel) model = rowModel;
  }

  const chain = resolveOpenClawActiveChain(rows);
  const rawMessages = extractOpenClawChainMessages(chain, found.updatedAt, textOnly);
  const budgeted = applyTranscriptBudget(rawMessages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This OpenClaw session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This OpenClaw session's transcript is too large to import." };

  const customName = found.locator.sidecar?.title || latestSessionName(rows);
  const firstUser = budgeted.messages.find((message) => message.role === "user" && message.kind === "text")?.text ?? "";
  const title = oneLine(
    redactSecretsInText(customName || firstUser || basename(cwd) || "OpenClaw session"),
    TITLE_CHARS,
  );

  return {
    ok: true,
    session: {
      agent: "openclaw",
      id,
      title,
      cwd,
      model,
      createdAt: header.createdAt ?? found.updatedAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const OpenClawSessionProvider: AgentSessionProvider<OpenClawSessionLocator> = {
  id: "openclaw",
  displayName: "OpenClaw",
  nativeDriverKinds: [],
  maxSearchIndexBytes: OPENCLAW_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => normalizeFlexSessionId(id),
  defaultHome: (env) => openClawStateHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    return {
      agent: "openclaw",
      home: openClawStateHome(ctx.env),
      native: false,
      nonNativeReason: "cross-agent",
    };
  },

  async discover(home) {
    return discoverOpenClawSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    const info = edgeInfoOf(entry);
    if (!info.hasMessages) return null;
    return {
      id: entry.id,
      title: info.title,
      preview: info.preview,
      previewRole: info.previewRole,
      model: info.model,
      cwd: info.cwd,
      folderName: (info.cwd ? basename(info.cwd) : "") || basename(home) || "OpenClaw session",
      projectKey: info.cwd ?? `openclaw:${home}`,
      updatedAt: entry.updatedAt,
      createdAt: info.createdAt,
    };
  },

  async readTranscript(home, id, options) {
    return readOpenClawTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `openclaw:${home}`;
  },
};
