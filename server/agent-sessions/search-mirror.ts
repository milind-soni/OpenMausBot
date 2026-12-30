import type { DatabaseSync } from "node:sqlite";

import { normalizeNfcFast } from "./io.ts";
import type { DiscoveredSession } from "./provider.ts";
import type { AgentSessionAgent, AgentSessionSummaryDraft } from "./types.ts";

export interface HotFile {
  rowid: number;
  scopeKey: string;
  agent: AgentSessionAgent;
  sourceDir: string;
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  cwd: string | null;
  folderName: string;
  projectKey: string;
  model: string | null;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  messageCount: number;
  updatedAt: number;
  createdAt: number;
  metaHaystackLower: string;
}

export interface HotSkip {
  id: string;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  reason: string;
}

export interface ScopeMirror {
  readonly scopeKey: string;
  readonly files: Map<string, HotFile>;
  readonly skipped: Map<string, HotSkip>;
}

export interface HotFileInput {
  rowid: number;
  agent: AgentSessionAgent;
  sourceDir: string;
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  cwd: string | null;
  folderName: string;
  projectKey: string;
  model: string | null;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  messageCount: number;
  updatedAt: number;
  createdAt: number;
}

export function buildMetaHaystackLower(fields: {
  title: string;
  preview: string;
  cwd: string | null;
  folderName: string;
  model: string | null;
  id: string;
}): string {
  return normalizeNfcFast(
    `${fields.title}\n${fields.preview}\n${fields.cwd ?? ""}\n${fields.folderName}\n${fields.model ?? ""}\n${fields.id}`,
  ).toLowerCase();
}

function makeHotFile(scopeKey: string, input: HotFileInput): HotFile {
  return {
    ...input,
    scopeKey,
    metaHaystackLower: buildMetaHaystackLower(input),
  };
}

export class BodyTextCache {
  private readonly map = new Map<number, string>();
  private readonly maxChars: number;
  private totalChars = 0;

  constructor(maxChars = 16 * 1024 * 1024) {
    this.maxChars = maxChars;
  }

  get(rowid: number): string | undefined {
    const value = this.map.get(rowid);
    if (value === undefined) return undefined;
    this.map.delete(rowid);
    this.map.set(rowid, value);
    return value;
  }

  set(rowid: number, text: string): void {
    if (text.length > this.maxChars) return;
    const prev = this.map.get(rowid);
    if (prev !== undefined) {
      this.totalChars -= prev.length;
      this.map.delete(rowid);
    }
    this.map.set(rowid, text);
    this.totalChars += text.length;
    while (this.totalChars > this.maxChars && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.totalChars -= oldestVal.length;
    }
  }

  delete(rowid: number): void {
    const prev = this.map.get(rowid);
    if (prev !== undefined) {
      this.totalChars -= prev.length;
      this.map.delete(rowid);
    }
  }

  clear(): void {
    this.map.clear();
    this.totalChars = 0;
  }
}

/**
 * In-memory metadata mirror of `agent_session_files` and `agent_session_skipped`, lazily hydrated per
 * `(agent, source_dir)` scope and updated atomically after each committed SQLite flush.
 */
export class ScopeMirrorCache {
  private readonly scopes = new Map<string, ScopeMirror>();
  readonly byRowid = new Map<number, HotFile>();
  readonly bodies = new BodyTextCache();

  clear(): void {
    this.scopes.clear();
    this.byRowid.clear();
    this.bodies.clear();
  }

  get(database: DatabaseSync, agent: AgentSessionAgent, home: string): ScopeMirror {
    const scopeKey = `${agent}\0${home}`;
    const existing = this.scopes.get(scopeKey);
    if (existing) return existing;

    const files = new Map<string, HotFile>();
    const skipped = new Map<string, HotSkip>();
    const rows = database.prepare(
      "SELECT rowid, id, title, preview, preview_role, cwd, folder_name, project_key, model, mtime_ms, bytes, sidecar_stamp, message_count, updated_at, created_at " +
      "FROM agent_session_files WHERE agent = ? AND source_dir = ?",
    ).all(agent, home) as Array<{
      rowid: number;
      id: string;
      title: string;
      preview: string;
      preview_role: string | null;
      cwd: string | null;
      folder_name: string;
      project_key: string;
      model: string | null;
      mtime_ms: number;
      bytes: number;
      sidecar_stamp: string;
      message_count: number;
      updated_at: number;
      created_at: number;
    }>;
    for (const row of rows) {
      const hot = makeHotFile(scopeKey, {
        rowid: Number(row.rowid),
        agent,
        sourceDir: home,
        id: row.id,
        title: row.title,
        preview: row.preview,
        previewRole: row.preview_role === "user" || row.preview_role === "bot" ? row.preview_role : null,
        cwd: row.cwd,
        folderName: row.folder_name,
        projectKey: row.project_key,
        model: row.model,
        mtimeMs: row.mtime_ms,
        bytes: row.bytes,
        sidecarStamp: row.sidecar_stamp,
        messageCount: row.message_count,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
      });
      files.set(hot.id, hot);
      this.byRowid.set(hot.rowid, hot);
    }

    const skippedRows = database.prepare(
      "SELECT id, mtime_ms, bytes, sidecar_stamp, reason FROM agent_session_skipped WHERE agent = ? AND source_dir = ?",
    ).all(agent, home) as Array<{
      id: string;
      mtime_ms: number;
      bytes: number;
      sidecar_stamp: string;
      reason: string;
    }>;
    for (const row of skippedRows) {
      skipped.set(row.id, {
        id: row.id,
        mtimeMs: row.mtime_ms,
        bytes: row.bytes,
        sidecarStamp: row.sidecar_stamp,
        reason: row.reason,
      });
    }

    const mirror: ScopeMirror = { scopeKey, files, skipped };
    this.scopes.set(scopeKey, mirror);
    return mirror;
  }

  hasRows(database: DatabaseSync, agent: AgentSessionAgent, home: string): boolean {
    const scope = this.get(database, agent, home);
    return scope.files.size > 0 || scope.skipped.size > 0;
  }

  upsertFile(scope: ScopeMirror, input: HotFileInput): void {
    const previous = scope.files.get(input.id);
    if (previous) {
      this.bodies.delete(previous.rowid);
      if (previous.rowid !== input.rowid) this.byRowid.delete(previous.rowid);
    }
    this.bodies.delete(input.rowid);
    const hot = makeHotFile(scope.scopeKey, input);
    scope.files.set(hot.id, hot);
    this.byRowid.set(hot.rowid, hot);
    scope.skipped.delete(hot.id);
  }

  upsertSkip(scope: ScopeMirror, skip: HotSkip): void {
    scope.skipped.set(skip.id, skip);
  }

  deleteFile(scope: ScopeMirror, id: string): void {
    const previous = scope.files.get(id);
    if (previous) {
      this.bodies.delete(previous.rowid);
      this.byRowid.delete(previous.rowid);
      scope.files.delete(id);
    }
  }

  deleteSkip(scope: ScopeMirror, id: string): void {
    scope.skipped.delete(id);
  }

  cachedSummaries(
    database: DatabaseSync,
    agent: AgentSessionAgent,
    home: string,
    entries: readonly DiscoveredSession[],
  ): { summaries: Map<string, AgentSessionSummaryDraft>; excluded: Set<string> } {
    const summaries = new Map<string, AgentSessionSummaryDraft>();
    const excluded = new Set<string>();
    const scope = this.get(database, agent, home);
    for (const entry of entries) {
      const mtimeMs = Math.trunc(entry.updatedAt);
      const file = scope.files.get(entry.id);
      if (
        file
        && file.mtimeMs === mtimeMs
        && file.bytes === entry.size
        && file.sidecarStamp === entry.sidecarStamp
      ) {
        summaries.set(entry.id, {
          id: file.id,
          title: file.title,
          preview: file.preview,
          previewRole: file.previewRole,
          model: file.model,
          cwd: file.cwd,
          folderName: file.folderName,
          projectKey: file.projectKey,
          updatedAt: entry.updatedAt,
          createdAt: file.createdAt,
          ...(file.messageCount >= 0 ? { messageCount: file.messageCount } : {}),
        });
        continue;
      }
      const skip = scope.skipped.get(entry.id);
      if (
        skip
        && (skip.reason === "empty" || skip.reason === "unindexable")
        && skip.mtimeMs === mtimeMs
        && skip.bytes === entry.size
        && skip.sidecarStamp === entry.sidecarStamp
      ) {
        excluded.add(entry.id);
      }
    }
    return { summaries, excluded };
  }

  cachedCounts(
    database: DatabaseSync,
    agent: AgentSessionAgent,
    home: string,
    entries: readonly DiscoveredSession[],
  ): Map<string, number> {
    const hits = new Map<string, number>();
    const scope = this.get(database, agent, home);
    for (const entry of entries) {
      const file = scope.files.get(entry.id);
      if (
        file
        && file.mtimeMs === Math.trunc(entry.updatedAt)
        && file.bytes === entry.size
        && file.sidecarStamp === entry.sidecarStamp
        && file.messageCount >= 0
      ) {
        hits.set(entry.id, file.messageCount);
      }
    }
    return hits;
  }
}
