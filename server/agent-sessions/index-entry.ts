// Single source of truth for turning a discovered session into an FTS5 upsert or tombstone,
// shared by the main-thread sync loop (`search-index.ts`) and worker threads (`agent-session-parse.worker.ts`).
import { basename } from "node:path";

import { cjkSearchText } from "../cjk-search.ts";
import { normalizeNfcFast, oneLine, sliceSurrogateSafe } from "./io.ts";
import type { AgentSessionProvider, DiscoveredSession } from "./provider.ts";
import type { AgentSessionAgent, AgentSessionRead, AgentSessionSummaryDraft } from "./types.ts";

const PREVIEW_CHARS = 160;
const MAX_INDEX_TEXT_CHARS = 512 * 1024;

type SearchSkipReason = "oversized" | "no-cwd" | "empty" | "unindexable";

export interface SearchIndexUpsert {
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  cwd: string | null;
  folderName: string;
  projectKey: string;
  model: string | null;
  text: string;
  searchText: string | null;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  messageCount: number;
  updatedAt: number;
  createdAt: number;
}

export interface SearchIndexSkip {
  id: string;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  reason: SearchSkipReason;
}

export type SessionIndexItemResult =
  | ({ kind: "upsert" } & SearchIndexUpsert)
  | ({ kind: "skip" } & SearchIndexSkip)
  | { kind: "unreadable"; id: string };

function indexItemFromSummary(
  entry: DiscoveredSession,
  summary: AgentSessionSummaryDraft | null,
): SessionIndexItemResult {
  const mtimeMs = Math.trunc(entry.updatedAt);
  if (!summary) {
    return { kind: "skip", id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason: "empty" };
  }
  const metadataLine = [entry.id, summary.cwd, summary.folderName, summary.model].filter(Boolean).join(" ");
  const text = normalizeNfcFast([summary.title, summary.preview, metadataLine].filter(Boolean).join("\n"));
  return {
    kind: "upsert",
    id: entry.id,
    title: summary.title,
    preview: summary.preview,
    previewRole: summary.previewRole,
    cwd: summary.cwd,
    folderName: summary.folderName,
    projectKey: summary.projectKey,
    model: summary.model,
    text,
    searchText: cjkSearchText(text),
    mtimeMs,
    bytes: entry.size,
    sidecarStamp: entry.sidecarStamp,
    messageCount: -1,
    updatedAt: mtimeMs,
    createdAt: Math.trunc(summary.createdAt || entry.updatedAt),
  };
}

function indexItemFromTranscript(
  agent: AgentSessionAgent,
  provider: AgentSessionProvider<any>,
  home: string,
  entry: DiscoveredSession,
  read: AgentSessionRead,
): SessionIndexItemResult {
  const mtimeMs = Math.trunc(entry.updatedAt);
  if (!read.ok) {
    if (read.reason === "unreadable") return { kind: "unreadable", id: entry.id };
    const reason: SearchSkipReason = read.reason === "oversized"
      ? "oversized"
      : read.reason === "no-cwd"
        ? "no-cwd"
        : "empty";
    return { kind: "skip", id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason };
  }
  if (provider.isIndexable && !provider.isIndexable(entry, read.session)) {
    return { kind: "skip", id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason: "unindexable" };
  }
  const textMessages = read.session.messages.filter((message) => message.kind === "text" && message.text);
  const messageTexts = textMessages.map((message) => message.text!);
  const lastText = textMessages.at(-1);
  const preview = lastText ? oneLine(lastText.text!, PREVIEW_CHARS) : "";
  const previewRole = lastText ? lastText.role : null;
  const folderName = read.session.cwd ? basename(read.session.cwd) : `${agent} session`;
  const projectKey = provider.projectKey?.(home, entry, read.session.cwd) ?? read.session.cwd ?? `agent:${agent}`;
  const metadataLine = [entry.id, read.session.cwd, folderName, read.session.model].filter(Boolean).join(" ");
  const rawText = normalizeNfcFast([read.session.title, ...messageTexts, metadataLine].filter(Boolean).join("\n"));
  const text = rawText.length > MAX_INDEX_TEXT_CHARS
    ? `${sliceSurrogateSafe(rawText, MAX_INDEX_TEXT_CHARS - metadataLine.length - 1)}\n${metadataLine}`
    : rawText;
  return {
    kind: "upsert",
    id: entry.id,
    title: read.session.title,
    preview,
    previewRole,
    cwd: read.session.cwd,
    folderName,
    projectKey,
    model: read.session.model,
    text,
    searchText: cjkSearchText(text),
    mtimeMs,
    bytes: entry.size,
    sidecarStamp: entry.sidecarStamp,
    messageCount: textMessages.length,
    updatedAt: mtimeMs,
    createdAt: Math.trunc(read.session.createdAt),
  };
}

export async function indexSessionForSearch(
  provider: AgentSessionProvider<any>,
  home: string,
  entry: DiscoveredSession,
): Promise<SessionIndexItemResult> {
  if (provider.maxSearchIndexBytes !== undefined && entry.size > provider.maxSearchIndexBytes) {
    return indexItemFromSummary(entry, await provider.readSummary(home, entry));
  }
  const read = await provider.readTranscript(home, entry.id, { entry, textOnly: true });
  return indexItemFromTranscript(provider.id, provider, home, entry, read);
}
