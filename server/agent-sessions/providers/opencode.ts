// OpenCode (V1 SQLite + pre-1.2 legacy JSON storage) provider facade; shared DB helpers live in
// `opencode/shared.ts` and pre-1.2 JSON file reading lives in `opencode/legacy-json.ts`.
import { basename, join } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import {
  isSafeSessionId,
  LruCache,
  oneLine,
  openReadOnlySqlite,
  parseJsonObject,
  parseTimestampMs,
  regularDirExists,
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
} from "../types.ts";
import {
  discoverLegacyOpenCodeJsonSessions,
  legacyOpenCodeStorageStamp,
  readLegacyOpenCodeJsonSummarySync,
  readLegacyOpenCodeJsonTranscript,
  type LegacyOpenCodeJsonLocator,
} from "./opencode/legacy-json.ts";
import {
  canReadOpenCodeV1,
  canReadOpenCodeV2,
  combinedOpenCodeDbStamp,
  compareOpenCodeDbPriority,
  discoverOpenCodeDbPaths,
  formatOpenCodeModel,
  isOpenCodeDefaultTitle,
  openCodeDataHome,
  OPENCODE_PREVIEW_MAX_ROW_BYTES,
  OPENCODE_SEARCH_MAX_BYTES,
  openCodeStorageDir,
  openCodeToolFromBlock,
  openCodeV1MigrationCompletedAt,
  OPENCODE_V2_ONLY_DB_RE,
  readOpenCodeDbSchema,
} from "./opencode/shared.ts";

export { openCodeDataHome } from "./opencode/shared.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const SUMMARY_CACHE_ENTRIES = 4096;
const PREVIEW_WINDOW = 10;

export type OpenCodeSessionLocator =
  | {
    kind: "sqlite";
    dbPath: string;
    rawTitle: string;
    cwd: string | null;
    model: string | null;
    createdAt: number;
    updatedAt: number;
  }
  | LegacyOpenCodeJsonLocator;

const discoveryCache = new LruCache<string, { stamp: string; entries: DiscoveredSession<OpenCodeSessionLocator>[] }>(16);
const summaryCache = new LruCache<string, { sidecarStamp: string; summary: AgentSessionSummaryDraft | null }>(SUMMARY_CACHE_ENTRIES);

function collectV2OwnedIds(dbPaths: readonly string[]): Set<string> {
  const owned = new Set<string>();
  for (const dbPath of dbPaths) {
    const db = openReadOnlySqlite(dbPath);
    if (!db) continue;
    try {
      const schema = readOpenCodeDbSchema(db, dbPath);
      if (!canReadOpenCodeV2(schema)) continue;
      for (const row of db.prepare("SELECT id FROM session_v2").all() as Array<{ id: string }>) {
        if (typeof row.id === "string" && row.id.trim()) owned.add(row.id.trim());
      }
    } catch {
      // ignore unreadable DB
    } finally {
      try { db.close(); } catch {}
    }
  }
  return owned;
}

function discoverV1InDb(
  dbPath: string,
  v2OwnedIds: ReadonlySet<string>,
  allSqliteIds: Set<string>,
): DiscoveredSession<OpenCodeSessionLocator>[] {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const schema = readOpenCodeDbSchema(db, dbPath);
    if (!canReadOpenCodeV1(schema)) return [];

    const sCols = schema.columns.get("session")!;
    const mCols = schema.columns.get("message")!;
    const dirSelect = sCols.has("directory") ? "directory" : "NULL AS directory";
    const titleSelect = sCols.has("title") ? "title" : "NULL AS title";
    const modelSelect = sCols.has("model") ? "model" : "NULL AS model";
    const migratedAt = openCodeV1MigrationCompletedAt(db, schema);

    const predicates: string[] = [];
    const params: number[] = [];
    if (sCols.has("parent_id")) predicates.push("parent_id IS NULL");
    if (sCols.has("time_archived")) predicates.push("time_archived IS NULL");
    if (canReadOpenCodeV2(schema)) {
      predicates.push("NOT EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id = session.id)");
    }
    if (migratedAt !== null) {
      predicates.push("(time_created > ? OR time_updated > ?)");
      params.push(migratedAt, migratedAt);
    }
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";

    for (const row of db.prepare("SELECT id FROM session").all() as Array<{ id: string }>) {
      if (typeof row.id === "string" && row.id.trim()) allSqliteIds.add(row.id.trim());
    }

    const sessions = db.prepare(
      `SELECT id, ${dirSelect}, ${titleSelect}, ${modelSelect}, time_created, time_updated FROM session ${where}`,
    ).all(...params) as Array<{
      id: string;
      directory: string | null;
      title: string | null;
      model: string | null;
      time_created: number;
      time_updated: number;
    }>;
    if (!sessions.length) return [];

    const msgUpdatedExpr = mCols.has("time_updated") ? "COALESCE(MAX(time_updated), 0)" : "COALESCE(MAX(time_created), 0)";
    const msgStats = new Map<string, { count: number; lastUpdated: number }>();
    for (const row of db.prepare(
      `SELECT session_id, COUNT(*) AS n, ${msgUpdatedExpr} AS last_updated FROM message GROUP BY session_id`,
    ).all() as Array<{ session_id: string; n: number; last_updated: number }>) {
      msgStats.set(row.session_id, { count: Number(row.n ?? 0), lastUpdated: Number(row.last_updated ?? 0) });
    }

    const partCounts = new Map<string, number>();
    for (const row of db.prepare("SELECT session_id, COUNT(*) AS n FROM part GROUP BY session_id").all() as Array<{
      session_id: string;
      n: number;
    }>) {
      partCounts.set(row.session_id, Number(row.n ?? 0));
    }

    const entries: DiscoveredSession<OpenCodeSessionLocator>[] = [];
    for (const row of sessions) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!isSafeSessionId(id) || v2OwnedIds.has(id)) continue;
      const mStat = msgStats.get(id);
      if (!mStat || mStat.count <= 0) continue;
      const partCount = partCounts.get(id) ?? 0;
      const cwd = row.directory?.trim() || null;
      const rawTitle = row.title?.trim() ?? "";
      const model = formatOpenCodeModel(row.model);
      const createdAt = parseTimestampMs(row.time_created) ?? parseTimestampMs(row.time_updated) ?? Date.now();
      const updatedAt = Math.max(createdAt, parseTimestampMs(row.time_updated) ?? 0, parseTimestampMs(mStat.lastUpdated) ?? 0);
      entries.push({
        id,
        updatedAt,
        size: Math.max(1, (partCount || mStat.count) * 512),
        sidecarStamp: JSON.stringify(["v1", rawTitle, cwd ?? "", model ?? "", mStat.count, partCount, mStat.lastUpdated]),
        locator: { kind: "sqlite", dbPath, rawTitle, cwd, model, createdAt, updatedAt },
      });
    }
    return entries;
  } catch {
    return [];
  } finally {
    try { db.close(); } catch {}
  }
}

export function discoverOpenCodeSessionEntries(home: string): DiscoveredSession<OpenCodeSessionLocator>[] {
  const allDbPaths = discoverOpenCodeDbPaths(home);
  const v1DbPaths = allDbPaths.filter((path) => !OPENCODE_V2_ONLY_DB_RE.test(basename(path)));
  const storageDir = openCodeStorageDir(home);
  if (!allDbPaths.length && !regularDirExists(join(storageDir, "session"))) return [];
  const stamp = `${combinedOpenCodeDbStamp(allDbPaths)}\nstorage=${legacyOpenCodeStorageStamp(storageDir)}`;

  const cacheKey = `${home}\0v1`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.entries.slice();

  const v2OwnedIds = collectV2OwnedIds(allDbPaths);
  const allSqliteIds = new Set<string>(v2OwnedIds);
  const byId = new Map<string, DiscoveredSession<OpenCodeSessionLocator>>();

  for (const dbPath of v1DbPaths) {
    for (const entry of discoverV1InDb(dbPath, v2OwnedIds, allSqliteIds)) {
      const existing = byId.get(entry.id);
      if (
        !existing
        || entry.updatedAt > existing.updatedAt
        || (
          entry.updatedAt === existing.updatedAt
          && entry.locator.kind === "sqlite"
          && existing.locator.kind === "sqlite"
          && compareOpenCodeDbPriority(entry.locator.dbPath, existing.locator.dbPath) < 0
        )
      ) {
        byId.set(entry.id, entry);
      }
    }
  }

  for (const entry of discoverLegacyOpenCodeJsonSessions(storageDir, allSqliteIds)) {
    const existing = byId.get(entry.id);
    if (!existing || entry.updatedAt > existing.updatedAt) byId.set(entry.id, entry);
  }

  const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  discoveryCache.set(cacheKey, { stamp, entries: merged });
  return merged.slice();
}

function readOpenCodeV1SummarySync(
  home: string,
  entry: DiscoveredSession<OpenCodeSessionLocator>,
): AgentSessionSummaryDraft | null {
  const sourceKey = entry.locator.kind === "sqlite" ? entry.locator.dbPath : entry.locator.sessionFile;
  const cacheKey = `${sourceKey}\0${entry.id}`;
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.sidecarStamp === entry.sidecarStamp) return cached.summary;

  if (entry.locator.kind === "json") {
    const summary = readLegacyOpenCodeJsonSummarySync(home, entry as DiscoveredSession<LegacyOpenCodeJsonLocator>);
    summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary });
    return summary;
  }

  const { dbPath, rawTitle, cwd, model: sessionModel, createdAt } = entry.locator;
  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const schema = readOpenCodeDbSchema(db, dbPath);
    if (!canReadOpenCodeV1(schema)) return null;

    const cappedPartData = `CASE WHEN length(CAST(data AS BLOB)) <= ${OPENCODE_PREVIEW_MAX_ROW_BYTES} THEN data ELSE NULL END AS data`;
    const headMsgStmt = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC LIMIT 8");
    const tailMsgStmt = db.prepare(`SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ${PREVIEW_WINDOW}`);
    const partsAscStmt = db.prepare(`SELECT ${cappedPartData} FROM part WHERE message_id = ? ORDER BY time_created ASC, id ASC`);
    const partsDescStmt = db.prepare(`SELECT ${cappedPartData} FROM part WHERE message_id = ? ORDER BY time_created DESC, id DESC`);

    let firstUser = "";
    if (!rawTitle || isOpenCodeDefaultTitle(rawTitle)) {
      for (const msgRow of headMsgStmt.all(entry.id) as Array<{ id: string; data: string }>) {
        const msg = parseJsonObject(msgRow.data);
        if (msg?.role !== "user") continue;
        for (const partRow of partsAscStmt.all(msgRow.id) as Array<{ data: string | null }>) {
          if (!partRow.data || !partRow.data.includes('"text"')) continue;
          const part = parseJsonObject(partRow.data);
          if (!part || part.type !== "text" || part.synthetic === true || part.ignored === true) continue;
          const text = typeof part.text === "string" ? part.text.trim() : "";
          if (text) { firstUser = text; break; }
        }
        if (firstUser) break;
      }
    }

    let last: { role: "user" | "bot"; text: string } | undefined;
    let latestModel: string | null = null;
    for (const msgRow of tailMsgStmt.all(entry.id) as Array<{ id: string; data: string }>) {
      const msg = parseJsonObject(msgRow.data);
      if (!msg) continue;
      if (!latestModel) latestModel = formatOpenCodeModel(msg.model ?? msg);
      if (!last) {
        const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "bot" : null;
        if (role) {
          for (const partRow of partsDescStmt.all(msgRow.id) as Array<{ data: string | null }>) {
            if (!partRow.data || !partRow.data.includes('"text"')) continue;
            const part = parseJsonObject(partRow.data);
            if (!part || part.type !== "text" || part.synthetic === true || part.ignored === true) continue;
            const text = typeof part.text === "string" ? part.text.trim() : "";
            if (text) { last = { role, text }; break; }
          }
        }
      }
      if (last && latestModel) break;
    }

    if (!last && !firstUser) {
      summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary: null });
      return null;
    }

    const namedTitle = rawTitle && !isOpenCodeDefaultTitle(rawTitle) ? rawTitle : "";
    const chosenTitle = namedTitle || firstUser || rawTitle || (cwd ? basename(cwd) : "") || "OpenCode session";
    const summary: AgentSessionSummaryDraft = {
      id: entry.id,
      title: oneLine(redactSecretsInText(chosenTitle), TITLE_CHARS),
      preview: last ? oneLine(redactSecretsInText(last.text), PREVIEW_CHARS) : "",
      previewRole: last?.role ?? null,
      model: sessionModel ?? latestModel,
      cwd,
      folderName: (cwd ? basename(cwd) : "") || basename(home) || "OpenCode session",
      projectKey: cwd ?? `opencode:${home}`,
      updatedAt: entry.updatedAt,
      createdAt,
    };
    summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary });
    return summary;
  } catch {
    return null;
  } finally {
    try { db.close(); } catch {}
  }
}

export function readOpenCodeTranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<OpenCodeSessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not an OpenCode session ID." };
  const id = sessionId.trim();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This OpenCode session is already open in another conversation." };
  const found = options.entry ?? discoverOpenCodeSessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No OpenCode session with that ID was found on this computer." };
  const textOnly = options.textOnly === true;

  let messages: AgentSessionMessage[];
  let model: string | null = found.locator.kind === "sqlite" ? found.locator.model : null;
  let cwd = found.locator.cwd;
  let firstUserText = "";

  if (found.locator.kind === "json") {
    const read = readLegacyOpenCodeJsonTranscript(found.locator, id, found.updatedAt, textOnly);
    if (read.oversized) return { ok: false, reason: "oversized", error: "This OpenCode session's transcript is too large to import." };
    messages = read.messages;
    model = read.model;
    cwd = read.cwd;
    firstUserText = read.firstUserText;
  } else {
    if (!cwd) return { ok: false, reason: "no-cwd", error: "This OpenCode session records no working folder, so it can't be continued here." };
    const db = openReadOnlySqlite(found.locator.dbPath);
    if (!db) return { ok: false, reason: "unreadable", error: "This OpenCode session's database could not be read." };
    try {
      const msgRows = db.prepare(
        "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC",
      ).all(id) as Array<{ id: string; time_created: number; data: string }>;
      const partRows = db.prepare(
        "SELECT message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC",
      ).all(id) as Array<{ message_id: string; time_created: number; data: string }>;

      const partsByMsg = new Map<string, Array<{ time_created: number; data: string }>>();
      let rawBytes = 0;
      for (const part of partRows) {
        rawBytes += part.data.length;
        if (rawBytes > AGENT_SESSION_MAX_BYTES) {
          return { ok: false, reason: "oversized", error: "This OpenCode session's transcript is too large to import." };
        }
        if (textOnly && !part.data.includes('"text"') && !part.data.includes('"compaction"')) continue;
        const list = partsByMsg.get(part.message_id);
        if (list) list.push(part);
        else partsByMsg.set(part.message_id, [part]);
      }

      messages = [];
      for (const row of msgRows) {
        const at = parseTimestampMs(row.time_created) ?? found.updatedAt;
        const msg = parseJsonObject(row.data);
        if (!msg) continue;
        const rowModel = formatOpenCodeModel(msg.model ?? msg);
        if (rowModel) model = rowModel;
        const role = msg.role === "user" ? "user" : msg.role === "assistant" ? "bot" : null;
        if (!role) continue;
        if (role === "bot" && msg.summary === true) {
          messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
          continue;
        }
        const parts = partsByMsg.get(row.id) ?? [];
        let textBuf: string[] = [];
        const flush = () => {
          if (!textBuf.length) return;
          const joined = redactSecretsInText(textBuf.join("\n").trim());
          textBuf = [];
          if (joined) {
            if (role === "user" && !firstUserText) firstUserText = joined;
            messages.push({ role, kind: "text", text: joined, at });
          }
        };
        for (const partRow of parts) {
          const part = parseJsonObject(partRow.data);
          if (!part || part.synthetic === true || part.ignored === true) continue;
          if (part.type === "compaction") {
            flush();
            messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at: parseTimestampMs(partRow.time_created) ?? at });
          } else if (part.type === "text" && typeof part.text === "string") {
            textBuf.push(part.text);
          } else if (!textOnly && part.type === "tool" && role === "bot") {
            flush();
            messages.push({ role: "bot", kind: "activity", tool: openCodeToolFromBlock(part), at: parseTimestampMs(partRow.time_created) ?? at });
          }
        }
        flush();
      }
    } catch {
      return { ok: false, reason: "unreadable", error: "This OpenCode session's transcript could not be read." };
    } finally {
      try { db.close(); } catch {}
    }
  }

  if (!cwd) return { ok: false, reason: "no-cwd", error: "This OpenCode session records no working folder, so it can't be continued here." };
  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This OpenCode session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This OpenCode session's transcript is too large to import." };

  const rawTitle = found.locator.rawTitle;
  const namedTitle = rawTitle && !isOpenCodeDefaultTitle(rawTitle) ? rawTitle : "";
  const title = oneLine(
    redactSecretsInText(namedTitle || firstUserText || rawTitle || basename(cwd) || "OpenCode session"),
    TITLE_CHARS,
  );
  return {
    ok: true,
    session: {
      agent: "opencode",
      id,
      title,
      cwd,
      model,
      createdAt: found.locator.createdAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const OpenCodeSessionProvider: AgentSessionProvider<OpenCodeSessionLocator> = {
  id: "opencode",
  displayName: "OpenCode",
  nativeDriverKinds: ["opencodeGo"],
  maxSearchIndexBytes: OPENCODE_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  // OpenCode session IDs are case-sensitive Base62 strings (`ses_...`); preserve exact casing.
  normalizeSessionId: (id) => id.trim(),
  defaultHome: (env) => openCodeDataHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    return {
      agent: "opencode",
      home: openCodeDataHome(effectiveEnv),
      ...(ctx.isNative ? { instanceId: ctx.instanceId } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverOpenCodeSessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    return readOpenCodeV1SummarySync(home, entry);
  },

  async readTranscript(home, id, options) {
    return readOpenCodeTranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `opencode:${home}`;
  },
};
