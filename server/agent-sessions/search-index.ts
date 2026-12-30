import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { ensureSearchIndex, ftsPhrase } from "../cjk-search.ts";
import {
  indexSessionForSearch,
  type SearchIndexSkip,
  type SearchIndexUpsert,
  type SessionIndexItemResult,
} from "./index-entry.ts";
import { isUsableFolder, oneLine, yieldToEventLoop } from "./io.ts";
import { createDefaultAgentSessionRegistry } from "./providers/built-in.ts";
import type { DiscoveredSession } from "./provider.ts";
import type { AgentSessionRegistry } from "./registry.ts";
import { ScopeMirrorCache, type HotFile } from "./search-mirror.ts";
import { agentSessionWorkerPool, canUseWorkerPool } from "./worker-pool.ts";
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
const SNIPPET_CHARS = 180;
const SNIPPET_LEAD_CHARS = 60;
const SYNC_FIRST_BATCH = 10;
const SYNC_BATCH_SIZE = 100;
const SYNC_YIELD_INTERVAL_MS = 8;
const SYNC_CONCURRENCY = 4;
const SYNC_COOLDOWN_MS = 10_000;
const COLD_SEARCH_WAIT_MS = 1_500;
/** Bump when schema or extraction rules change; rebuilds derived search cache cleanly on next open. */
const INDEX_VERSION = 6;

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

const NON_ASCII = /[\u0080-\uffff]/;

function compileHighlightRegex(tokens: readonly string[]): RegExp | null {
  const unique = [...new Set(tokens.map((token) => token.toLowerCase()))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!unique.length) return null;
  const ascii = unique.every((token) => !NON_ASCII.test(token));
  return new RegExp(unique.map(escapeRegex).join("|"), ascii ? "gi" : "giu");
}

function extractSnippet(text: string, regex: RegExp | null): string {
  if (!text) return "";
  if (!regex) return oneLine(text, SNIPPET_CHARS);
  regex.lastIndex = 0;
  const firstHit = regex.exec(text);
  if (!firstHit) return oneLine(text, SNIPPET_CHARS);
  const hitIndex = firstHit.index;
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

interface PreparedSearchStatements {
  upsertFile: StatementSync;
  upsertBody: StatementSync;
  upsertSkipped: StatementSync;
  removeFile: StatementSync;
  removeSkipped: StatementSync;
  ftsRowids: StatementSync;
  bodyTextByRowid: StatementSync;
}

type PendingUpsert = SearchIndexUpsert;
type PendingSkip = SearchIndexSkip;

/** Provider-agnostic local FTS5 index with split hot metadata, cold text bodies, and negative tombstones. */
export class AgentSessionSearch {
  private database: DatabaseSync | null = null;
  private statements: PreparedSearchStatements | null = null;
  private readonly mirror = new ScopeMirrorCache();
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

  /** Releases idle SQLite page-cache memory and cached body text after a background indexing pass settles. */
  shrinkMemory(): void {
    this.mirror.bodies.clear();
    try {
      this.database?.exec("PRAGMA shrink_memory");
    } catch {}
  }

  /** Returns cached summaries and confirmed-excluded IDs so cold dialog opens skip re-reading unchanged files. */
  cachedSummaries(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): CachedSummaryLookup {
    if (this.unavailable || this.closed || !entries.length) {
      return { summaries: new Map(), excluded: new Set() };
    }
    try {
      return this.mirror.cachedSummaries(this.open(), agent, home, entries);
    } catch {
      return { summaries: new Map(), excluded: new Set() };
    }
  }

  /** Returns cached displayable text message counts for entries whose mtime, size and sidecar stamp still match. */
  cachedCounts(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): Map<string, number> {
    if (this.unavailable || this.closed || !entries.length) return new Map();
    try {
      return this.mirror.cachedCounts(this.open(), agent, home, entries);
    } catch {
      return new Map();
    }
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

    const targetScopes = targets.map((target) => this.mirror.get(database, target.agent, target.home));
    const singleScopeKey = targetScopes.length === 1 ? targetScopes[0]!.scopeKey : null;
    const scopeKeySet = singleScopeKey ? null : new Set(targetScopes.map((scope) => scope.scopeKey));
    const lowerTokens = [...new Set(tokens.map((token) => token.toLowerCase()))];
    const groupKeyOf = (row: HotFile) => (multiAgent ? (row.cwd ?? `${row.agent}:${row.projectKey}`) : row.projectKey);

    try {
      const stmts = this.stmts(database);
      const ftsRowids = stmts.ftsRowids.all(match) as Array<{ rowid: number }>;
      const byRowidMatch = new Map<number, HotFile>();
      for (const hit of ftsRowids) {
        const file = this.mirror.byRowid.get(Number(hit.rowid));
        if (!file) continue;
        if (singleScopeKey ? file.scopeKey !== singleScopeKey : !scopeKeySet!.has(file.scopeKey)) continue;
        byRowidMatch.set(file.rowid, file);
      }

      for (const scope of targetScopes) {
        for (const file of scope.files.values()) {
          if (byRowidMatch.has(file.rowid)) continue;
          let allMatch = true;
          for (const token of lowerTokens) {
            if (!file.metaHaystackLower.includes(token)) { allMatch = false; break; }
          }
          if (allMatch) byRowidMatch.set(file.rowid, file);
        }
      }

      const visible: HotFile[] = [];
      for (const file of byRowidMatch.values()) {
        if (takenByScope.size && takenByScope.get(file.scopeKey)?.has(file.id)) continue;
        visible.push(file);
      }
      const total = visible.length;
      if (total === 0) return { sessions: [], total: 0 };

      const groupCounts = new Map<string, number>();
      for (const row of visible) {
        const key = groupKeyOf(row);
        groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
      }

      visible.sort((a, b) => {
        const diff = sortByCreated ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt;
        if (diff) return diff;
        if (a.id !== b.id) return a.id < b.id ? -1 : 1;
        return a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0;
      });

      const page = visible.slice(offset, offset + limit);
      if (!page.length) return { sessions: [], total };

      const missingRowids: number[] = [];
      for (const row of page) {
        if (this.mirror.bodies.get(row.rowid) === undefined) missingRowids.push(row.rowid);
      }
      if (missingRowids.length === 1) {
        const single = stmts.bodyTextByRowid.get(missingRowids[0]!) as { text?: string } | undefined;
        this.mirror.bodies.set(missingRowids[0]!, single?.text ?? "");
      } else if (missingRowids.length > 1) {
        const placeholders = missingRowids.map(() => "?").join(",");
        const fetched = database.prepare(
          `SELECT rowid, text FROM agent_session_bodies WHERE rowid IN (${placeholders})`,
        ).all(...missingRowids) as Array<{ rowid: number; text: string }>;
        for (const item of fetched) this.mirror.bodies.set(Number(item.rowid), item.text);
      }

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
      for (const row of page) {
        const bodyText = this.mirror.bodies.get(row.rowid) ?? "";
        const projectKey = groupKeyOf(row);
        sessions.push({
          agent: row.agent,
          id: row.id,
          title: row.title,
          preview: row.preview,
          previewRole: row.previewRole,
          model: row.model,
          cwd: row.cwd,
          folderName: row.folderName,
          folderMissing: folderMissing(row.cwd),
          projectKey,
          projectSessions: groupCounts.get(projectKey) ?? 1,
          updatedAt: row.updatedAt,
          createdAt: row.createdAt,
          ...(row.messageCount >= 0 ? { messageCount: row.messageCount } : {}),
          snippet: extractSnippet(bodyText, highlightRegex),
        });
      }
      return { total, sessions };
    } catch {
      return null;
    }
  }

  close(): void {
    this.closed = true;
    this.statements = null;
    this.mirror.clear();
    try {
      this.database?.close();
    } catch {}
    this.database = null;
  }

  private hasScopeRows(database: DatabaseSync, agent: AgentSessionAgent, home: string): boolean {
    return this.mirror.hasRows(database, agent, home);
  }

  private stmts(database: DatabaseSync): PreparedSearchStatements {
    if (this.statements && this.database === database) return this.statements;
    this.statements = {
      upsertFile: database.prepare(UPSERT_FILE),
      upsertBody: database.prepare(UPSERT_BODY),
      upsertSkipped: database.prepare(UPSERT_SKIPPED),
      removeFile: database.prepare("DELETE FROM agent_session_files WHERE agent = ? AND source_dir = ? AND id = ?"),
      removeSkipped: database.prepare("DELETE FROM agent_session_skipped WHERE agent = ? AND source_dir = ? AND id = ?"),
      ftsRowids: database.prepare("SELECT rowid FROM agent_session_fts WHERE agent_session_fts MATCH ?"),
      bodyTextByRowid: database.prepare("SELECT text FROM agent_session_bodies WHERE rowid = ?"),
    };
    return this.statements;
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
    let alreadySorted = true;
    for (let i = 1; i < discovered.length; i += 1) {
      const prev = discovered[i - 1]!;
      const curr = discovered[i]!;
      if (prev.updatedAt < curr.updatedAt || (prev.updatedAt === curr.updatedAt && prev.id > curr.id)) {
        alreadySorted = false;
        break;
      }
    }
    const sorted = alreadySorted
      ? discovered
      : [...discovered].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const isRecentOnly = typeof options.recentLimit === "number" && options.recentLimit > 0;
    const entries = isRecentOnly ? sorted.slice(0, Math.floor(options.recentLimit!)) : sorted;
    const startedAt = Date.now();
    const hasDeadline = typeof options.deadlineMs === "number" && options.deadlineMs > 0;
    const overdue = () => hasDeadline && Date.now() - startedAt >= options.deadlineMs!;

    const scope = this.mirror.get(database, agent, home);
    const seen = isRecentOnly ? null : new Set<string>();
    const { upsertFile, upsertBody, upsertSkipped, removeFile, removeSkipped } = this.stmts(database);

    const pendingUpserts: PendingUpsert[] = [];
    const pendingSkips: PendingSkip[] = [];
    const pendingDeleteFiles: string[] = [];
    const pendingDeleteSkips: string[] = [];
    let flushedFirst = false;

    const flush = (): boolean => {
      if (this.database !== database) return false;
      if (!pendingUpserts.length && !pendingSkips.length && !pendingDeleteFiles.length && !pendingDeleteSkips.length) return true;
      const insertedRows: Array<{ rowid: number; row: PendingUpsert }> = [];
      database.exec("BEGIN");
      try {
        for (const row of pendingUpserts) {
          const inserted = upsertFile.get(
            agent, home, row.id, row.title, row.preview, row.previewRole, row.cwd, row.folderName,
            row.projectKey, row.model, row.mtimeMs, row.bytes, row.sidecarStamp, row.messageCount,
            row.updatedAt, row.createdAt,
          ) as { rowid: number };
          const rowid = Number(inserted.rowid);
          upsertBody.run(rowid, row.text, row.searchText);
          removeSkipped.run(agent, home, row.id);
          insertedRows.push({ rowid, row });
        }
        for (const skip of pendingSkips) {
          upsertSkipped.run(agent, home, skip.id, skip.mtimeMs, skip.bytes, skip.sidecarStamp, skip.reason);
        }
        for (const id of pendingDeleteFiles) removeFile.run(agent, home, id);
        for (const id of pendingDeleteSkips) removeSkipped.run(agent, home, id);
        database.exec("COMMIT");
        flushedFirst = true;
        for (const { rowid, row } of insertedRows) {
          this.mirror.upsertFile(scope, {
            rowid,
            agent,
            sourceDir: home,
            id: row.id,
            title: row.title,
            preview: row.preview,
            previewRole: row.previewRole,
            cwd: row.cwd,
            folderName: row.folderName,
            projectKey: row.projectKey,
            model: row.model,
            mtimeMs: row.mtimeMs,
            bytes: row.bytes,
            sidecarStamp: row.sidecarStamp,
            messageCount: row.messageCount,
            updatedAt: row.updatedAt,
            createdAt: row.createdAt,
          });
        }
        for (const skip of pendingSkips) this.mirror.upsertSkip(scope, skip);
        for (const id of pendingDeleteFiles) this.mirror.deleteFile(scope, id);
        for (const id of pendingDeleteSkips) this.mirror.deleteSkip(scope, id);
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
    let lastYieldAt = performance.now();
    const maybeYield = async () => {
      if (performance.now() - lastYieldAt >= SYNC_YIELD_INTERVAL_MS) {
        await yieldToEventLoop();
        lastYieldAt = performance.now();
      }
    };

    const toProcess: Array<{ entry: DiscoveredSession; mtimeMs: number; old: HotFile | undefined }> = [];
    for (const entry of entries) {
      if (options.signal?.aborted) {
        incomplete = true;
        break;
      }
      seen?.add(entry.id);
      const mtimeMs = Math.trunc(entry.updatedAt);
      const old = scope.files.get(entry.id);
      const oldSkip = scope.skipped.get(entry.id);

      if (
        old
        && old.createdAt > 0
        && old.mtimeMs === mtimeMs
        && old.bytes === entry.size
        && old.sidecarStamp === entry.sidecarStamp
      ) {
        unchanged += 1;
        continue;
      }
      if (
        !old
        && oldSkip
        && oldSkip.mtimeMs === mtimeMs
        && oldSkip.bytes === entry.size
        && oldSkip.sidecarStamp === entry.sidecarStamp
      ) {
        unchanged += 1;
        continue;
      }
      toProcess.push({ entry, mtimeMs, old });
    }

    const applyIndexResult = (res: SessionIndexItemResult, hadOld: boolean) => {
      if (res.kind === "unreadable") return;
      if (res.kind === "skip") {
        if (hadOld) { pendingDeleteFiles.push(res.id); removed += 1; }
        pendingSkips.push({
          id: res.id,
          mtimeMs: res.mtimeMs,
          bytes: res.bytes,
          sidecarStamp: res.sidecarStamp,
          reason: res.reason,
        });
      } else {
        pendingUpserts.push(res);
        indexed += 1;
      }
    };

    let usedWorkers = false;
    if (!hasDeadline && !options.signal && canUseWorkerPool(provider, toProcess.length)) {
      const oldById = new Map<string, HotFile>();
      for (const item of toProcess) {
        if (item.old) oldById.set(item.entry.id, item.old);
      }
      const processedIds = new Set<string>();
      const workerOk = await agentSessionWorkerPool.mapSyncBatches(
        agent,
        home,
        toProcess.map((item) => item.entry),
        (_batch, results) => {
          if (this.database !== database) return false;
          for (const res of results) {
            processedIds.add(res.id);
            applyIndexResult(res, oldById.has(res.id));
          }
          const batchCap = flushedFirst ? SYNC_BATCH_SIZE : SYNC_FIRST_BATCH;
          if (pendingUpserts.length + pendingSkips.length + pendingDeleteFiles.length >= batchCap) {
            if (!flush()) return false;
          }
          return true;
        },
      );
      if (this.database !== database) return { indexed, unchanged, removed: 0 };
      if (workerOk) {
        usedWorkers = true;
      } else if (processedIds.size > 0) {
        // Fallback processes only entries not already completed by workers.
        for (let idx = toProcess.length - 1; idx >= 0; idx -= 1) {
          if (processedIds.has(toProcess[idx]!.entry.id)) toProcess.splice(idx, 1);
        }
      }
    }

    const canPipeline = !hasDeadline && !options.signal && toProcess.length > SYNC_CONCURRENCY;
    const stepSize = canPipeline ? SYNC_CONCURRENCY : 1;

    for (let i = 0; !usedWorkers && i < toProcess.length; i += stepSize) {
      if (options.signal?.aborted) {
        incomplete = true;
        break;
      }
      // Always process at least one file per pass so a large transcript never starves the backlog.
      if (readsPerformed > 0 && overdue()) {
        incomplete = true;
        break;
      }
      await maybeYield();
      if (this.database !== database || options.signal?.aborted) {
        flush();
        return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
      }

      const chunk = toProcess.slice(i, i + stepSize);
      readsPerformed += chunk.length;
      const results = await Promise.all(
        chunk.map(async (item) => ({ item, res: await indexSessionForSearch(provider, home, item.entry) })),
      );
      if (this.database !== database || options.signal?.aborted) {
        flush();
        return { indexed, unchanged, removed, ...(options.signal?.aborted ? { incomplete: true } : {}) };
      }

      for (const { item, res } of results) {
        applyIndexResult(res, Boolean(item.old));
      }

      const batchCap = flushedFirst ? SYNC_BATCH_SIZE : SYNC_FIRST_BATCH;
      if (pendingUpserts.length + pendingSkips.length + pendingDeleteFiles.length >= batchCap) {
        if (!flush()) return { indexed, unchanged, removed: 0, ...(incomplete ? { incomplete: true } : {}) };
      }
    }

    if (this.database !== database) return { indexed, unchanged, removed: 0 };
    if (seen && !incomplete) {
      for (const id of scope.files.keys()) {
        if (!seen.has(id)) {
          pendingDeleteFiles.push(id);
          removed += 1;
        }
      }
      for (const id of scope.skipped.keys()) {
        if (!seen.has(id)) pendingDeleteSkips.push(id);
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
