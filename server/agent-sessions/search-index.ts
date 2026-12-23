import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { cjkSearchText, ensureSearchIndex, ftsPhrase } from "../cjk-search.ts";
import { isUsableFolder, oneLine, sliceSurrogateSafe, yieldToEventLoop } from "./io.ts";
import { createDefaultAgentSessionRegistry } from "./providers/built-in.ts";
import type { DiscoveredSession } from "./provider.ts";
import type { AgentSessionRegistry } from "./registry.ts";
import {
  AGENT_SESSION_LIST_LIMIT,
  type AgentSessionAgent,
  type AgentSessionSort,
  type AgentSessionSummary,
  type AgentSessionSummaryDraft,
} from "./types.ts";

export interface AgentSessionSearchResults {
  sessions: AgentSessionSummary[];
  total: number;
}

export interface AgentSessionSearchOptions {
  limit?: number;
  offset?: number;
  taken?: ReadonlySet<string>;
  sort?: AgentSessionSort;
}

export interface AgentSessionSearchTarget {
  agent: AgentSessionAgent;
  home: string;
  taken?: ReadonlySet<string>;
}

export interface AgentSessionSearchSyncOptions {
  /** Only inspect the newest N discovered sessions (skips deletion purge); omit for a full sweep. */
  recentLimit?: number;
  /** Cooperative read budget in ms checked between files; unfinished work returns `incomplete: true`. */
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface AgentSessionSearchSync {
  indexed: number;
  unchanged: number;
  removed: number;
  /** True when the pass paused early on `deadlineMs` or `signal` and still has backlog to drain. */
  incomplete?: boolean;
}

export interface CachedSummaryLookup {
  summaries: Map<string, AgentSessionSummaryDraft>;
  /** Session IDs confirmed empty or excluded (e.g. subagents / title helpers) for the current file stamp. */
  excluded: Set<string>;
}

const MAX_RESULTS = AGENT_SESSION_LIST_LIMIT;
const PREVIEW_CHARS = 160;
const SNIPPET_CHARS = 180;
const SNIPPET_LEAD_CHARS = 60;
const MAX_INDEX_TEXT_CHARS = 512 * 1024;
const SYNC_FIRST_BATCH = 10;
const SYNC_BATCH_SIZE = 25;
const SYNC_COOLDOWN_MS = 10_000;
const COLD_SEARCH_WAIT_MS = 1_500;
/** Bump when schema or extraction rules change; rebuilds derived search cache cleanly on next open. */
const INDEX_VERSION = 5;

type SkipReason = "oversized" | "no-cwd" | "empty" | "unindexable";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS agent_session_files (
    agent TEXT NOT NULL,
    source_dir TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    preview TEXT NOT NULL DEFAULT '',
    preview_role TEXT,
    cwd TEXT,
    folder_name TEXT NOT NULL,
    project_key TEXT NOT NULL,
    model TEXT,
    mtime_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sidecar_stamp TEXT NOT NULL DEFAULT '',
    message_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent, source_dir, id)
  );
  CREATE INDEX IF NOT EXISTS agent_session_files_source ON agent_session_files(agent, source_dir, updated_at DESC);
  CREATE TABLE IF NOT EXISTS agent_session_bodies (
    rowid INTEGER PRIMARY KEY,
    text TEXT NOT NULL,
    search_text TEXT
  );
  CREATE TRIGGER IF NOT EXISTS agent_session_files_ad AFTER DELETE ON agent_session_files BEGIN
    DELETE FROM agent_session_bodies WHERE rowid = old.rowid;
  END;
  CREATE TABLE IF NOT EXISTS agent_session_skipped (
    agent TEXT NOT NULL,
    source_dir TEXT NOT NULL,
    id TEXT NOT NULL,
    mtime_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    sidecar_stamp TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT 'unindexable',
    PRIMARY KEY (agent, source_dir, id)
  );
`;

const UPSERT_FILE = `
  INSERT INTO agent_session_files
    (agent, source_dir, id, title, preview, preview_role, cwd, folder_name, project_key, model, mtime_ms, bytes, sidecar_stamp, message_count, updated_at, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(agent, source_dir, id) DO UPDATE SET
    title = excluded.title,
    preview = excluded.preview,
    preview_role = excluded.preview_role,
    cwd = excluded.cwd,
    folder_name = excluded.folder_name,
    project_key = excluded.project_key,
    model = excluded.model,
    mtime_ms = excluded.mtime_ms,
    bytes = excluded.bytes,
    sidecar_stamp = excluded.sidecar_stamp,
    message_count = excluded.message_count,
    updated_at = excluded.updated_at,
    created_at = excluded.created_at
  RETURNING rowid
`;

const UPSERT_BODY = `
  INSERT INTO agent_session_bodies (rowid, text, search_text)
  VALUES (?, ?, ?)
  ON CONFLICT(rowid) DO UPDATE SET
    text = excluded.text,
    search_text = excluded.search_text
`;

const UPSERT_SKIPPED = `
  INSERT INTO agent_session_skipped (agent, source_dir, id, mtime_ms, bytes, sidecar_stamp, reason)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(agent, source_dir, id) DO UPDATE SET
    mtime_ms = excluded.mtime_ms,
    bytes = excluded.bytes,
    sidecar_stamp = excluded.sidecar_stamp,
    reason = excluded.reason
`;

function queryTokens(query: string): string[] {
  return query.normalize("NFC").slice(0, 200).split(/\s+/)
    .map((token) => token.replace(/"/g, "").replace(/^[\s.,;:!?()[\]{}'`“”‘’]+|[\s.,;:!?()[\]{}'`“”‘’]+$/g, ""))
    .filter((token) => token && /[\p{L}\p{N}]/u.test(token));
}

/** FTS5 cannot parse an empty or punctuation-only query; every other word uses a prefix phrase so partial typing matches. */
function matchExpression(tokens: readonly string[]): string | null {
  return tokens.length ? tokens.map((token) => `${ftsPhrase(token)}*`).join(" ") : null;
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function compileHighlightRegex(tokens: readonly string[]): RegExp | null {
  const unique = [...new Set(tokens.map((token) => token.toLowerCase()))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!unique.length) return null;
  return new RegExp(unique.map(escapeRegex).join("|"), "giu");
}

function extractSnippet(text: string, lowerTokens: readonly string[], regex: RegExp | null): string {
  if (!text) return "";
  if (!regex || !lowerTokens.length) return oneLine(text, SNIPPET_CHARS);
  const lower = text.toLowerCase();
  let hitIndex = -1;
  for (const token of lowerTokens) {
    const at = lower.indexOf(token);
    if (at !== -1 && (hitIndex === -1 || at < hitIndex)) hitIndex = at;
  }
  if (hitIndex === -1) return oneLine(text, SNIPPET_CHARS);
  let rawStart = Math.max(0, hitIndex - SNIPPET_LEAD_CHARS);
  if (rawStart > 0 && (text.charCodeAt(rawStart) & 0xfc00) === 0xdc00) rawStart -= 1;
  let rawEnd = Math.min(text.length, rawStart + SNIPPET_CHARS);
  if (rawEnd > rawStart && rawEnd < text.length && (text.charCodeAt(rawEnd - 1) & 0xfc00) === 0xd800) rawEnd -= 1;
  let slice = text.slice(rawStart, rawEnd).replace(/\s+/g, " ").trim();
  if (rawStart > 0) slice = `…${slice}`;
  if (rawEnd < text.length) slice = `${slice}…`;
  regex.lastIndex = 0;
  return slice.replace(regex, (matched) => `[${matched}]`);
}

interface PendingUpsert {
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

interface PendingSkip {
  id: string;
  mtimeMs: number;
  bytes: number;
  sidecarStamp: string;
  reason: SkipReason;
}

/** Provider-agnostic local FTS5 index with split hot metadata, cold text bodies, and negative tombstones. */
export class AgentSessionSearch {
  private database: DatabaseSync | null = null;
  private unavailable = false;
  private closed = false;
  private readonly syncing = new Map<string, Promise<AgentSessionSearchSync>>();
  private readonly lastSyncedAt = new Map<string, number>();
  private readonly file: string;
  private readonly registry: AgentSessionRegistry;

  constructor(file: string, registry: AgentSessionRegistry = createDefaultAgentSessionRegistry()) {
    this.file = file;
    this.registry = registry;
  }

  warm(agent: AgentSessionAgent, home: string, options?: AgentSessionSearchSyncOptions): void {
    if (this.unavailable || this.closed) return;
    void this.ensure(agent, home, options).catch(() => {});
  }

  sync(agent: AgentSessionAgent, home: string, options?: AgentSessionSearchSyncOptions): Promise<AgentSessionSearchSync> {
    return this.ensure(agent, home, options);
  }

  /** Releases idle SQLite page-cache memory after a background indexing pass settles. */
  shrinkMemory(): void {
    try {
      this.database?.exec("PRAGMA shrink_memory");
    } catch {}
  }

  /** Returns cached summaries and confirmed-excluded IDs so cold dialog opens skip re-reading unchanged files. */
  cachedSummaries(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): CachedSummaryLookup {
    const summaries = new Map<string, AgentSessionSummaryDraft>();
    const excluded = new Set<string>();
    if (this.unavailable || !entries.length) return { summaries, excluded };
    try {
      const database = this.open();
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const rows = database.prepare(
        "SELECT id, title, preview, preview_role, cwd, folder_name, project_key, model, mtime_ms, bytes, sidecar_stamp, message_count, updated_at, created_at " +
        "FROM agent_session_files WHERE agent = ? AND source_dir = ?",
      ).all(agent, home) as Array<{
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
        const entry = byId.get(row.id);
        if (
          !entry
          || row.mtime_ms !== Math.trunc(entry.updatedAt)
          || row.bytes !== entry.size
          || row.sidecar_stamp !== entry.sidecarStamp
        ) continue;
        summaries.set(row.id, {
          id: row.id,
          title: row.title,
          preview: row.preview,
          previewRole: row.preview_role === "user" || row.preview_role === "bot" ? row.preview_role : null,
          model: row.model,
          cwd: row.cwd,
          folderName: row.folder_name,
          projectKey: row.project_key,
          updatedAt: entry.updatedAt,
          createdAt: row.created_at,
          ...(row.message_count >= 0 ? { messageCount: row.message_count } : {}),
        });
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
        if (row.reason !== "empty" && row.reason !== "unindexable") continue;
        const entry = byId.get(row.id);
        if (
          entry
          && row.mtime_ms === Math.trunc(entry.updatedAt)
          && row.bytes === entry.size
          && row.sidecar_stamp === entry.sidecarStamp
        ) {
          excluded.add(row.id);
        }
      }
    } catch {
      return { summaries, excluded };
    }
    return { summaries, excluded };
  }

  /** Returns cached displayable text message counts for entries whose mtime, size and sidecar stamp still match. */
  cachedCounts(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): Map<string, number> {
    const hits = new Map<string, number>();
    if (this.unavailable || !entries.length) return hits;
    try {
      const database = this.open();
      const ids = JSON.stringify(entries.map((entry) => entry.id));
      const rows = database.prepare(
        "SELECT id, mtime_ms, bytes, sidecar_stamp, message_count FROM agent_session_files " +
        "WHERE agent = ? AND source_dir = ? AND id IN (SELECT value FROM json_each(?))",
      ).all(agent, home, ids) as Array<{
        id: string;
        mtime_ms: number;
        bytes: number;
        sidecar_stamp: string;
        message_count: number;
      }>;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      for (const row of rows) {
        const entry = byId.get(row.id);
        if (
          entry
          && row.mtime_ms === Math.trunc(entry.updatedAt)
          && row.bytes === entry.size
          && row.sidecar_stamp === entry.sidecarStamp
          && row.message_count >= 0
        ) {
          hits.set(row.id, row.message_count);
        }
      }
    } catch {
      return hits;
    }
    return hits;
  }

  async search(
    agent: AgentSessionAgent,
    home: string,
    query: string,
    options: AgentSessionSearchOptions = {},
  ): Promise<AgentSessionSearchResults | null> {
    return this.searchMany([{ agent, home, taken: options.taken }], query, options);
  }

  async searchMany(
    rawTargets: readonly AgentSessionSearchTarget[],
    query: string,
    options: Omit<AgentSessionSearchOptions, "taken"> = {},
  ): Promise<AgentSessionSearchResults | null> {
    if (this.unavailable) return null;
    const deduped = new Map<string, AgentSessionSearchTarget>();
    for (const target of rawTargets) {
      if (!target.home) continue;
      deduped.set(`${target.agent}\0${target.home}`, target);
    }
    const targets = [...deduped.values()];
    if (!targets.length) return { sessions: [], total: 0 };

    const tokens = queryTokens(query);
    const match = matchExpression(tokens);
    if (!match) return { sessions: [], total: 0 };

    let database: DatabaseSync;
    try {
      database = this.open();
    } catch {
      return null;
    }

    const coldTargets: AgentSessionSearchTarget[] = [];
    for (const target of targets) {
      const key = `${target.agent}\0${target.home}`;
      if (!this.hasScopeRows(database, target.agent, target.home)) {
        coldTargets.push(target);
      } else if (!this.syncing.has(key) && Date.now() - (this.lastSyncedAt.get(key) ?? 0) >= SYNC_COOLDOWN_MS) {
        this.warm(target.agent, target.home);
      }
    }
    if (coldTargets.length > 0) {
      try {
        await Promise.all(coldTargets.map((target) => this.waitForColdSync(target.agent, target.home)));
      } catch {
        return null;
      }
      if (this.database !== database) return null;
    }

    const limit = Math.min(MAX_RESULTS, Math.max(1, Math.floor(options.limit ?? MAX_RESULTS)));
    const requestedOffset = Math.floor(options.offset ?? 0);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, requestedOffset)) : 0;
    const sortByCreated = options.sort === "created";
    const multiAgent = targets.length > 1;

    const takenByScope = new Map<string, Set<string>>();
    for (const target of targets) {
      if (!target.taken?.size) continue;
      const provider = this.registry.get(target.agent);
      takenByScope.set(
        `${target.agent}\0${target.home}`,
        new Set([...target.taken].map((id) => (provider ? provider.normalizeSessionId(id) : id.toLowerCase()))),
      );
    }

    const scopeClause = targets.map(() => "(f.agent = ? AND f.source_dir = ?)").join(" OR ");
    const scopeParams = targets.flatMap((target) => [target.agent, target.home]);
    const lowerTokens = [...new Set(tokens.map((token) => token.toLowerCase()))];
    const groupKeyOf = (row: { agent: string; cwd: string | null; project_key: string }) =>
      multiAgent ? (row.cwd ?? `${row.agent}:${row.project_key}`) : row.project_key;

    try {
      const ftsMatched = database.prepare(
        "SELECT f.rowid AS rowid, f.agent, f.source_dir, f.id, f.cwd, f.project_key, f.updated_at, f.created_at " +
        "FROM agent_session_fts JOIN agent_session_files f ON f.rowid = agent_session_fts.rowid " +
        `WHERE agent_session_fts MATCH ? AND (${scopeClause})`,
      ).all(match, ...scopeParams) as Array<{
        rowid: number;
        agent: AgentSessionAgent;
        source_dir: string;
        id: string;
        cwd: string | null;
        project_key: string;
        updated_at: number;
        created_at: number;
      }>;

      const byRowidMatch = new Map(ftsMatched.map((row) => [row.rowid, row]));
      const metaRows = database.prepare(
        "SELECT f.rowid AS rowid, f.agent, f.source_dir, f.id, f.title, f.preview, f.cwd, f.folder_name, f.project_key, f.model, f.updated_at, f.created_at " +
        `FROM agent_session_files f WHERE ${scopeClause}`,
      ).all(...scopeParams) as Array<{
        rowid: number;
        agent: AgentSessionAgent;
        source_dir: string;
        id: string;
        title: string;
        preview: string;
        cwd: string | null;
        folder_name: string;
        project_key: string;
        model: string | null;
        updated_at: number;
        created_at: number;
      }>;
      for (const row of metaRows) {
        if (byRowidMatch.has(row.rowid)) continue;
        const haystack = `${row.title}\n${row.preview}\n${row.cwd ?? ""}\n${row.folder_name}\n${row.model ?? ""}\n${row.id}`
          .normalize("NFC")
          .toLowerCase();
        if (lowerTokens.every((token) => haystack.includes(token))) {
          byRowidMatch.set(row.rowid, {
            rowid: row.rowid,
            agent: row.agent,
            source_dir: row.source_dir,
            id: row.id,
            cwd: row.cwd,
            project_key: row.project_key,
            updated_at: row.updated_at,
            created_at: row.created_at,
          });
        }
      }

      const matched = [...byRowidMatch.values()];
      const visible = takenByScope.size
        ? matched.filter((row) => !takenByScope.get(`${row.agent}\0${row.source_dir}`)?.has(row.id))
        : matched;
      const total = visible.length;
      if (total === 0) return { sessions: [], total: 0 };

      const groupCounts = new Map<string, number>();
      for (const row of visible) {
        const key = groupKeyOf(row);
        groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
      }

      visible.sort((a, b) => {
        const diff = sortByCreated ? b.created_at - a.created_at : b.updated_at - a.updated_at;
        return diff || a.id.localeCompare(b.id) || a.agent.localeCompare(b.agent);
      });

      const page = visible.slice(offset, offset + limit);
      if (!page.length) return { sessions: [], total };

      const rowids = page.map((row) => row.rowid);
      const placeholders = rowids.map(() => "?").join(",");
      const details = database.prepare(
        "SELECT f.rowid AS rowid, f.agent, f.id, f.title, f.preview, f.preview_role, f.cwd, f.folder_name, f.project_key, " +
        "f.model, f.updated_at, f.created_at, f.message_count, b.text " +
        "FROM agent_session_files f JOIN agent_session_bodies b ON b.rowid = f.rowid " +
        `WHERE f.rowid IN (${placeholders})`,
      ).all(...rowids) as Array<{
        rowid: number;
        agent: AgentSessionAgent;
        id: string;
        title: string;
        preview: string;
        preview_role: string | null;
        cwd: string | null;
        folder_name: string;
        project_key: string;
        model: string | null;
        updated_at: number;
        created_at: number;
        message_count: number;
        text: string;
      }>;

      const byRowid = new Map(details.map((row) => [row.rowid, row]));
      const highlightRegex = compileHighlightRegex(tokens);
      const folderCache = new Map<string, boolean>();
      const folderMissing = (cwd: string | null): boolean => {
        if (!cwd) return true;
        let usable = folderCache.get(cwd);
        if (usable === undefined) {
          usable = isUsableFolder(cwd);
          folderCache.set(cwd, usable);
        }
        return !usable;
      };

      const sessions: AgentSessionSummary[] = [];
      for (const entry of page) {
        const row = byRowid.get(entry.rowid);
        if (!row) continue;
        const projectKey = groupKeyOf(row);
        sessions.push({
          agent: row.agent,
          id: row.id,
          title: row.title,
          preview: row.preview,
          previewRole: row.preview_role === "user" || row.preview_role === "bot" ? row.preview_role : null,
          model: row.model,
          cwd: row.cwd,
          folderName: row.folder_name,
          folderMissing: folderMissing(row.cwd),
          projectKey,
          projectSessions: groupCounts.get(projectKey) ?? 1,
          updatedAt: row.updated_at,
          createdAt: row.created_at,
          ...(row.message_count >= 0 ? { messageCount: row.message_count } : {}),
          snippet: extractSnippet(row.text, lowerTokens, highlightRegex),
        });
      }
      return { total, sessions };
    } catch {
      return null;
    }
  }

  close(): void {
    this.closed = true;
    try {
      this.database?.close();
    } catch {}
    this.database = null;
  }

  private hasScopeRows(database: DatabaseSync, agent: AgentSessionAgent, home: string): boolean {
    const fileHit = database.prepare(
      "SELECT 1 FROM agent_session_files WHERE agent = ? AND source_dir = ? LIMIT 1",
    ).get(agent, home);
    if (fileHit) return true;
    const skipHit = database.prepare(
      "SELECT 1 FROM agent_session_skipped WHERE agent = ? AND source_dir = ? LIMIT 1",
    ).get(agent, home);
    return Boolean(skipHit);
  }

  private async waitForColdSync(agent: AgentSessionAgent, home: string): Promise<void> {
    const pending = this.ensure(agent, home);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, COLD_SEARCH_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private ensure(
    agent: AgentSessionAgent,
    home: string,
    options: AgentSessionSearchSyncOptions = {},
  ): Promise<AgentSessionSearchSync> {
    if (this.unavailable || this.closed) return Promise.reject(new Error("Session search is unavailable."));
    const key = `${agent}\0${home}`;
    const running = this.syncing.get(key);
    if (running) return running;
    let run: Promise<AgentSessionSearchSync>;
    run = this.runSync(agent, home, options).finally(() => {
      if (this.syncing.get(key) === run) this.syncing.delete(key);
    });
    this.syncing.set(key, run);
    return run;
  }

  private async runSync(
    agent: AgentSessionAgent,
    home: string,
    options: AgentSessionSearchSyncOptions = {},
  ): Promise<AgentSessionSearchSync> {
    const provider = this.registry.get(agent);
    if (!provider) return { indexed: 0, unchanged: 0, removed: 0 };
    if (options.signal?.aborted) return { indexed: 0, unchanged: 0, removed: 0, incomplete: true };
    const database = this.open();
    const discovered = await provider.discover(home);
    if (this.database !== database || options.signal?.aborted) {
      return { indexed: 0, unchanged: 0, removed: 0, ...(options.signal?.aborted ? { incomplete: true } : {}) };
    }
    const sorted = [...discovered].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const isRecentOnly = typeof options.recentLimit === "number" && options.recentLimit > 0;
    const entries = isRecentOnly ? sorted.slice(0, Math.floor(options.recentLimit!)) : sorted;
    const startedAt = Date.now();
    const hasDeadline = typeof options.deadlineMs === "number" && options.deadlineMs > 0;
    const overdue = () => hasDeadline && Date.now() - startedAt >= options.deadlineMs!;

    const known = new Map<string, { mtime: number; bytes: number; sidecarStamp: string; createdAt: number }>();
    for (const row of database.prepare(
      "SELECT id, mtime_ms, bytes, sidecar_stamp, created_at FROM agent_session_files WHERE agent = ? AND source_dir = ?",
    ).all(agent, home) as Array<{ id: string; mtime_ms: number; bytes: number; sidecar_stamp: string; created_at: number }>) {
      known.set(row.id, { mtime: row.mtime_ms, bytes: row.bytes, sidecarStamp: row.sidecar_stamp, createdAt: row.created_at });
    }

    const skipped = new Map<string, { mtime: number; bytes: number; sidecarStamp: string }>();
    for (const row of database.prepare(
      "SELECT id, mtime_ms, bytes, sidecar_stamp FROM agent_session_skipped WHERE agent = ? AND source_dir = ?",
    ).all(agent, home) as Array<{ id: string; mtime_ms: number; bytes: number; sidecar_stamp: string }>) {
      skipped.set(row.id, { mtime: row.mtime_ms, bytes: row.bytes, sidecarStamp: row.sidecar_stamp });
    }

    const upsertFile = database.prepare(UPSERT_FILE);
    const upsertBody = database.prepare(UPSERT_BODY);
    const upsertSkipped = database.prepare(UPSERT_SKIPPED);
    const removeFile = database.prepare("DELETE FROM agent_session_files WHERE agent = ? AND source_dir = ? AND id = ?");
    const removeSkipped = database.prepare("DELETE FROM agent_session_skipped WHERE agent = ? AND source_dir = ? AND id = ?");

    const pendingUpserts: PendingUpsert[] = [];
    const pendingSkips: PendingSkip[] = [];
    const pendingDeleteFiles: string[] = [];
    const pendingDeleteSkips: string[] = [];
    let flushedFirst = false;

    const flush = (): boolean => {
      if (this.database !== database) return false;
      if (!pendingUpserts.length && !pendingSkips.length && !pendingDeleteFiles.length && !pendingDeleteSkips.length) return true;
      database.exec("BEGIN");
      try {
        for (const row of pendingUpserts) {
          const inserted = upsertFile.get(
            agent, home, row.id, row.title, row.preview, row.previewRole, row.cwd, row.folderName,
            row.projectKey, row.model, row.mtimeMs, row.bytes, row.sidecarStamp, row.messageCount,
            row.updatedAt, row.createdAt,
          ) as { rowid: number };
          upsertBody.run(inserted.rowid, row.text, row.searchText);
          removeSkipped.run(agent, home, row.id);
        }
        for (const skip of pendingSkips) {
          upsertSkipped.run(agent, home, skip.id, skip.mtimeMs, skip.bytes, skip.sidecarStamp, skip.reason);
        }
        for (const id of pendingDeleteFiles) removeFile.run(agent, home, id);
        for (const id of pendingDeleteSkips) removeSkipped.run(agent, home, id);
        database.exec("COMMIT");
        flushedFirst = true;
      } catch (error) {
        try { database.exec("ROLLBACK"); } catch {}
        throw error;
      } finally {
        pendingUpserts.length = 0;
        pendingSkips.length = 0;
        pendingDeleteFiles.length = 0;
        pendingDeleteSkips.length = 0;
      }
      return true;
    };

    let indexed = 0;
    let unchanged = 0;
    let removed = 0;
    let readsPerformed = 0;
    let incomplete = false;

    for (const entry of entries) {
      if (options.signal?.aborted) {
        incomplete = true;
        break;
      }
      const mtimeMs = Math.trunc(entry.updatedAt);
      const old = known.get(entry.id);
      known.delete(entry.id);
      const oldSkip = skipped.get(entry.id);
      skipped.delete(entry.id);

      if (
        old
        && old.createdAt > 0
        && old.mtime === mtimeMs
        && old.bytes === entry.size
        && old.sidecarStamp === entry.sidecarStamp
      ) {
        unchanged += 1;
        continue;
      }
      if (
        !old
        && oldSkip
        && oldSkip.mtime === mtimeMs
        && oldSkip.bytes === entry.size
        && oldSkip.sidecarStamp === entry.sidecarStamp
      ) {
        unchanged += 1;
        continue;
      }

      // Always process at least one file per pass so a large transcript never starves the backlog.
      if (readsPerformed > 0 && overdue()) {
        incomplete = true;
        break;
      }
      readsPerformed += 1;

      if (provider.maxSearchIndexBytes !== undefined && entry.size > provider.maxSearchIndexBytes) {
        await yieldToEventLoop();
        if (this.database !== database || options.signal?.aborted) {
          flush();
          return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
        }
        const summary = await provider.readSummary(home, entry);
        if (this.database !== database || options.signal?.aborted) {
          flush();
          return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
        }
        if (!summary) {
          if (old) { pendingDeleteFiles.push(entry.id); removed += 1; }
          pendingSkips.push({ id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason: "empty" });
        } else {
          const metadataLine = [entry.id, summary.cwd, summary.folderName, summary.model].filter(Boolean).join(" ");
          const text = [summary.title, summary.preview, metadataLine].filter(Boolean).join("\n").normalize("NFC");
          pendingUpserts.push({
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
          });
          indexed += 1;
        }
      } else {
        await yieldToEventLoop();
        if (this.database !== database || options.signal?.aborted) {
          flush();
          return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
        }
        const read = await provider.readTranscript(home, entry.id, { entry });
        if (this.database !== database || options.signal?.aborted) {
          flush();
          return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
        }
        if (!read.ok) {
          if (read.reason !== "unreadable") {
            if (old) { pendingDeleteFiles.push(entry.id); removed += 1; }
            const reason: SkipReason = read.reason === "oversized"
              ? "oversized"
              : read.reason === "no-cwd"
                ? "no-cwd"
                : "empty";
            pendingSkips.push({ id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason });
          }
        } else if (provider.isIndexable && !provider.isIndexable(entry, read.session)) {
          if (old) { pendingDeleteFiles.push(entry.id); removed += 1; }
          pendingSkips.push({ id: entry.id, mtimeMs, bytes: entry.size, sidecarStamp: entry.sidecarStamp, reason: "unindexable" });
        } else {
          const textMessages = read.session.messages.filter((message) => message.kind === "text" && message.text);
          const messageTexts = textMessages.map((message) => message.text!);
          const lastText = textMessages.at(-1);
          const preview = lastText ? oneLine(lastText.text!, PREVIEW_CHARS) : "";
          const previewRole = lastText ? lastText.role : null;
          const folderName = read.session.cwd ? basename(read.session.cwd) : `${agent} session`;
          const projectKey = provider.projectKey?.(home, entry, read.session.cwd) ?? read.session.cwd ?? `agent:${agent}`;
          const metadataLine = [entry.id, read.session.cwd, folderName, read.session.model].filter(Boolean).join(" ");
          const rawText = [read.session.title, ...messageTexts, metadataLine].filter(Boolean).join("\n").normalize("NFC");
          const text = rawText.length > MAX_INDEX_TEXT_CHARS
            ? `${sliceSurrogateSafe(rawText, MAX_INDEX_TEXT_CHARS - metadataLine.length - 1)}\n${metadataLine}`
            : rawText;
          pendingUpserts.push({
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
          });
          indexed += 1;
        }
      }

      const batchCap = flushedFirst ? SYNC_BATCH_SIZE : SYNC_FIRST_BATCH;
      if (pendingUpserts.length + pendingSkips.length + pendingDeleteFiles.length >= batchCap) {
        if (!flush()) return { indexed, unchanged, removed: 0, ...(incomplete ? { incomplete: true } : {}) };
      }
    }

    if (this.database !== database) return { indexed, unchanged, removed: 0 };
    if (!isRecentOnly && !incomplete) {
      for (const id of known.keys()) {
        pendingDeleteFiles.push(id);
        removed += 1;
      }
      for (const id of skipped.keys()) {
        pendingDeleteSkips.push(id);
      }
    }
    flush();
    if (!isRecentOnly && !incomplete) this.lastSyncedAt.set(`${agent}\0${home}`, Date.now());
    return { indexed, unchanged, removed, ...(incomplete ? { incomplete: true } : {}) };
  }

  private open(): DatabaseSync {
    if (this.database) return this.database;
    let database: DatabaseSync | null = null;
    try {
      if (this.file !== ":memory:") {
        const dir = dirname(this.file);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        try { chmodSync(dir, 0o700); } catch {}
        closeSync(openSync(this.file, "a", 0o600));
        try { chmodSync(this.file, 0o600); } catch {}
      }
      database = new DatabaseSync(this.file);
      database.exec("PRAGMA journal_mode = WAL");
      if (this.file !== ":memory:") {
        for (const suffix of ["", "-wal", "-shm"]) {
          try { chmodSync(`${this.file}${suffix}`, 0o600); } catch {}
        }
      }
      database.exec("PRAGMA synchronous = NORMAL");
      database.exec("PRAGMA temp_store = MEMORY");
      database.exec("PRAGMA cache_size = -16000");
      database.exec("PRAGMA mmap_size = 134217728");

      const version = Number((database.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
      if (version < INDEX_VERSION) {
        database.exec(`
          DROP TRIGGER IF EXISTS agent_session_fts_ai;
          DROP TRIGGER IF EXISTS agent_session_fts_ad;
          DROP TRIGGER IF EXISTS agent_session_fts_au;
          DROP TRIGGER IF EXISTS agent_session_files_ad;
          DROP VIEW IF EXISTS agent_session_search;
          DROP TABLE IF EXISTS agent_session_fts;
          DROP TABLE IF EXISTS agent_session_bodies;
          DROP TABLE IF EXISTS agent_session_files;
          DROP TABLE IF EXISTS agent_session_skipped;
        `);
        database.exec(SCHEMA);
        ensureSearchIndex(database, {
          table: "agent_session_bodies",
          fts: "agent_session_fts",
          view: "agent_session_search",
          triggerPrefix: "agent_session_fts",
        });
        database.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
        try { database.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
      } else {
        database.exec(SCHEMA);
        ensureSearchIndex(database, {
          table: "agent_session_bodies",
          fts: "agent_session_fts",
          view: "agent_session_search",
          triggerPrefix: "agent_session_fts",
        });
      }
      this.database = database;
      return database;
    } catch (error) {
      try { database?.close(); } catch {}
      const message = error instanceof Error ? error.message : String(error);
      if (!/SQLITE_BUSY|database is locked/i.test(message)) this.unavailable = true;
      throw error;
    }
  }
}
