// OpenCode 2 stores sessions in `session_v2`, `session_message`, and (since 2.4) `session_part` tables across
// `<XDG_DATA_HOME>/opencode/opencode.db`, channel DBs (`opencode-*.db`), or `$OPENCODE_DB`.
// Discovery reads only session metadata + covering-index aggregates (zero message blob reads); previews and
// transcripts hydrate `session_part` rows lazily and scale across worker threads for FTS5 indexing.
import { basename } from "node:path";

import { redactSecretsInText } from "../../../shared/redact.ts";
import {
  asRecord,
  isSafeSessionId,
  LruCache,
  oneLine,
  openReadOnlySqlite,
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
} from "../types.ts";
import {
  canReadOpenCodeV2,
  canReadOpenCodeV2Parts,
  combinedOpenCodeDbStamp,
  compareOpenCodeDbPriority,
  discoverOpenCodeDbPaths,
  extractOpenCodeTextParts,
  formatOpenCodeModel,
  isOpenCodeDefaultTitle,
  loadOpenCode2PartsByMessage,
  openCodeDataHome,
  OPENCODE_PREVIEW_MAX_ROW_BYTES,
  OPENCODE_SEARCH_MAX_BYTES,
  openCodeToolFromBlock,
  readOpenCodeDbSchema,
} from "./opencode/shared.ts";

const TITLE_CHARS = 80;
const PREVIEW_CHARS = 160;
const SUMMARY_CACHE_ENTRIES = 4096;
const PREVIEW_WINDOW = 12;

export interface OpenCode2SessionLocator {
  dbPath: string;
  rawTitle: string;
  cwd: string | null;
  model: string | null;
  createdAt: number;
  updatedAt: number;
}

const discoveryCache = new LruCache<string, { stamp: string; entries: DiscoveredSession<OpenCode2SessionLocator>[] }>(16);
const summaryCache = new LruCache<string, { sidecarStamp: string; summary: AgentSessionSummaryDraft | null }>(SUMMARY_CACHE_ENTRIES);

function v2PreviewText(type: string, data: JsonRow, extraParts?: readonly JsonRow[]): { role: "user" | "bot"; text: string } | null {
  if (type === "user") {
    const text = stringField(data, "text") || extractOpenCodeTextParts(data.content);
    return text ? { role: "user", text } : null;
  }
  if (type === "assistant") {
    const blocks = Array.isArray(data.content) && data.content.length > 0 ? data.content : extraParts;
    const text = extractOpenCodeTextParts(blocks) || stringField(data, "text");
    return text ? { role: "bot", text } : null;
  }
  return null;
}

function discoverV2InDb(dbPath: string): DiscoveredSession<OpenCode2SessionLocator>[] {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const schema = readOpenCodeDbSchema(db, dbPath);
    if (!canReadOpenCodeV2(schema)) return [];

    const sCols = schema.columns.get("session_v2")!;
    const mCols = schema.columns.get("session_message")!;
    const dirSelect = sCols.has("directory") ? "directory" : "NULL AS directory";
    const titleSelect = sCols.has("title") ? "title" : "NULL AS title";
    const modelSelect = sCols.has("model") ? "model" : "NULL AS model";
    const predicates: string[] = [];
    if (sCols.has("parent_id")) predicates.push("parent_id IS NULL");
    if (sCols.has("time_archived")) predicates.push("time_archived IS NULL");
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";

    const sessions = db.prepare(
      `SELECT id, ${dirSelect}, ${titleSelect}, ${modelSelect}, time_created, time_updated FROM session_v2 ${where}`,
    ).all() as Array<{
      id: string;
      directory: string | null;
      title: string | null;
      model: string | null;
      time_created: number;
      time_updated: number;
    }>;
    if (!sessions.length) return [];

    const msgUpdatedExpr = mCols.has("time_updated") ? "COALESCE(MAX(time_updated), 0)" : "COALESCE(MAX(time_created), 0)";
    const msgStats = new Map<string, { count: number; maxSeq: number; lastUpdated: number }>();
    for (const row of db.prepare(
      `SELECT session_id, COUNT(*) AS n, COALESCE(MAX(seq), 0) AS max_seq, ${msgUpdatedExpr} AS last_updated
       FROM session_message WHERE type IN ('user', 'assistant') GROUP BY session_id`,
    ).all() as Array<{ session_id: string; n: number; max_seq: number; last_updated: number }>) {
      msgStats.set(row.session_id, {
        count: Number(row.n ?? 0),
        maxSeq: Number(row.max_seq ?? 0),
        lastUpdated: Number(row.last_updated ?? 0),
      });
    }

    const partStats = new Map<string, { count: number; lastUpdated: number }>();
    if (canReadOpenCodeV2Parts(schema)) {
      const pCols = schema.columns.get("session_part")!;
      const partUpdatedExpr = pCols.has("time_updated") ? "COALESCE(MAX(time_updated), 0)" : "0";
      for (const row of db.prepare(
        `SELECT session_id, COUNT(*) AS n, ${partUpdatedExpr} AS last_updated FROM session_part GROUP BY session_id`,
      ).all() as Array<{ session_id: string; n: number; last_updated: number }>) {
        partStats.set(row.session_id, { count: Number(row.n ?? 0), lastUpdated: Number(row.last_updated ?? 0) });
      }
    }

    const entries: DiscoveredSession<OpenCode2SessionLocator>[] = [];
    for (const row of sessions) {
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!isSafeSessionId(id)) continue;
      const stats = msgStats.get(id);
      if (!stats || stats.count <= 0) continue;
      const pStat = partStats.get(id);
      const partCount = pStat?.count ?? 0;
      const partUpdated = pStat?.lastUpdated ?? 0;
      const cwd = row.directory?.trim() || null;
      const rawTitle = row.title?.trim() ?? "";
      const model = formatOpenCodeModel(row.model);
      const createdAt = parseTimestampMs(row.time_created) ?? parseTimestampMs(row.time_updated) ?? Date.now();
      const updatedAt = Math.max(
        createdAt,
        parseTimestampMs(row.time_updated) ?? 0,
        parseTimestampMs(stats.lastUpdated) ?? 0,
        parseTimestampMs(partUpdated) ?? 0,
      );
      entries.push({
        id,
        updatedAt,
        size: Math.max(1, (stats.count + partCount) * 512),
        sidecarStamp: JSON.stringify(["v2", rawTitle, cwd ?? "", model ?? "", stats.count, stats.maxSeq, partCount, partUpdated]),
        locator: { dbPath, rawTitle, cwd, model, createdAt, updatedAt },
      });
    }
    return entries;
  } catch {
    return [];
  } finally {
    try { db.close(); } catch {}
  }
}

export function discoverOpenCode2SessionEntries(home: string): DiscoveredSession<OpenCode2SessionLocator>[] {
  const dbPaths = discoverOpenCodeDbPaths(home);
  if (!dbPaths.length) return [];
  const stamp = combinedOpenCodeDbStamp(dbPaths);
  const cacheKey = `${home}\0v2`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.entries.slice();

  const byId = new Map<string, DiscoveredSession<OpenCode2SessionLocator>>();
  for (const dbPath of dbPaths) {
    for (const entry of discoverV2InDb(dbPath)) {
      const existing = byId.get(entry.id);
      if (
        !existing
        || entry.updatedAt > existing.updatedAt
        || (entry.updatedAt === existing.updatedAt && compareOpenCodeDbPriority(entry.locator.dbPath, existing.locator.dbPath) < 0)
      ) {
        byId.set(entry.id, entry);
      }
    }
  }
  const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  discoveryCache.set(cacheKey, { stamp, entries: merged });
  return merged.slice();
}

function readOpenCode2SummarySync(
  home: string,
  entry: DiscoveredSession<OpenCode2SessionLocator>,
): AgentSessionSummaryDraft | null {
  const { dbPath, rawTitle, cwd, model: sessionModel, createdAt } = entry.locator;
  const cacheKey = `${dbPath}\0${entry.id}`;
  const cached = summaryCache.get(cacheKey);
  if (cached && cached.sidecarStamp === entry.sidecarStamp) return cached.summary;

  const db = openReadOnlySqlite(dbPath);
  if (!db) return null;
  try {
    const schema = readOpenCodeDbSchema(db, dbPath);
    if (!canReadOpenCodeV2(schema)) return null;

    const cappedData = `CASE WHEN length(CAST(data AS BLOB)) <= ${OPENCODE_PREVIEW_MAX_ROW_BYTES} THEN data ELSE NULL END AS data`;
    const needPromptTitle = !rawTitle || isOpenCodeDefaultTitle(rawTitle);
    let firstUser = "";
    if (needPromptTitle) {
      const headRows = db.prepare(
        `SELECT ${cappedData} FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq ASC, time_created ASC LIMIT 5`,
      ).all(entry.id) as Array<{ data: string | null }>;
      for (const item of headRows) {
        if (!item.data) continue;
        const parsed = parseJsonObject(item.data);
        const display = parsed ? v2PreviewText("user", parsed) : null;
        if (display) { firstUser = display.text; break; }
      }
    }

    const tailRows = db.prepare(
      `SELECT id, type, ${cappedData} FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq DESC, time_created DESC LIMIT ${PREVIEW_WINDOW}`,
    ).all(entry.id) as Array<{ id: string; type: string; data: string | null }>;

    const parsedTail: Array<{ id: string; type: string; data: JsonRow }> = [];
    const needParts: string[] = [];
    for (const item of tailRows) {
      if (!item.data) continue;
      const parsed = parseJsonObject(item.data);
      if (!parsed) continue;
      parsedTail.push({ id: item.id, type: item.type, data: parsed });
      if (item.type === "assistant" && (!Array.isArray(parsed.content) || parsed.content.length === 0)) {
        needParts.push(item.id);
      }
    }

    const partsByMessage = loadOpenCode2PartsByMessage(db, schema, entry.id, needParts, {
      textOnly: true,
      maxRowBytes: OPENCODE_PREVIEW_MAX_ROW_BYTES,
    });

    let last: { role: "user" | "bot"; text: string } | undefined;
    let latestModel: string | null = null;
    for (const item of parsedTail) {
      if (!latestModel) latestModel = formatOpenCodeModel(item.data.model);
      if (!last) {
        const display = v2PreviewText(item.type, item.data, partsByMessage.get(item.id));
        if (display) last = display;
      }
      if (last && latestModel) break;
    }

    if (!last && !firstUser) {
      summaryCache.set(cacheKey, { sidecarStamp: entry.sidecarStamp, summary: null });
      return null;
    }

    const namedTitle = rawTitle && !isOpenCodeDefaultTitle(rawTitle) ? rawTitle : "";
    const chosenTitle = namedTitle || firstUser || rawTitle || (cwd ? basename(cwd) : "") || "OpenCode 2 session";
    const summary: AgentSessionSummaryDraft = {
      id: entry.id,
      title: oneLine(redactSecretsInText(chosenTitle), TITLE_CHARS),
      preview: last ? oneLine(redactSecretsInText(last.text), PREVIEW_CHARS) : "",
      previewRole: last?.role ?? null,
      model: sessionModel ?? latestModel,
      cwd,
      folderName: (cwd ? basename(cwd) : "") || basename(home) || "OpenCode 2 session",
      projectKey: cwd ?? `opencode2:${home}`,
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

export function readOpenCode2TranscriptSync(
  home: string,
  sessionId: string,
  options: { taken?: ReadonlySet<string>; entry?: DiscoveredSession<OpenCode2SessionLocator>; textOnly?: boolean } = {},
): AgentSessionRead {
  if (!isSafeSessionId(sessionId)) return { ok: false, reason: "invalid", error: "That is not an OpenCode 2 session ID." };
  const id = sessionId.trim();
  if (options.taken?.has(id)) return { ok: false, reason: "taken", error: "This OpenCode 2 session is already open in another conversation." };
  const found = options.entry ?? discoverOpenCode2SessionEntries(home).find((candidate) => candidate.id === id);
  if (!found) return { ok: false, reason: "not-found", error: "No OpenCode 2 session with that ID was found on this computer." };
  if (!found.locator.cwd) return { ok: false, reason: "no-cwd", error: "This OpenCode 2 session records no working folder, so it can't be continued here." };

  const db = openReadOnlySqlite(found.locator.dbPath);
  if (!db) return { ok: false, reason: "unreadable", error: "This OpenCode 2 session's database could not be read." };
  const textOnly = options.textOnly === true;

  let messages: AgentSessionMessage[];
  let model: string | null = found.locator.model;
  let firstUserText = "";
  try {
    const schema = readOpenCodeDbSchema(db, found.locator.dbPath);
    if (!canReadOpenCodeV2(schema)) {
      return { ok: false, reason: "unreadable", error: "This OpenCode 2 session's database schema is unreadable." };
    }
    const rows = db.prepare(
      "SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC",
    ).all(id) as Array<{ id: string; type: string; seq: number; time_created: number; data: string }>;

    const needParts: string[] = [];
    const parsedRows: Array<{ id: string; type: string; timeCreated: number; data: JsonRow }> = [];
    let rawBytes = 0;
    for (const row of rows) {
      rawBytes += row.data.length;
      if (rawBytes > AGENT_SESSION_MAX_BYTES) {
        return { ok: false, reason: "oversized", error: "This OpenCode 2 session's transcript is too large to import." };
      }
      if (row.type !== "user" && row.type !== "assistant" && row.type !== "compaction" && row.type !== "tool") continue;
      if (textOnly && row.type === "tool") continue;
      const data = parseJsonObject(row.data);
      if (!data) continue;
      parsedRows.push({ id: row.id, type: row.type, timeCreated: row.time_created, data });
      if (row.type === "assistant" && (!Array.isArray(data.content) || data.content.length === 0)) {
        needParts.push(row.id);
      }
    }

    const partsByMessage = loadOpenCode2PartsByMessage(db, schema, id, needParts, { textOnly });
    for (const partList of partsByMessage.values()) {
      for (const part of partList) {
        rawBytes += JSON.stringify(part).length;
        if (rawBytes > AGENT_SESSION_MAX_BYTES) {
          return { ok: false, reason: "oversized", error: "This OpenCode 2 session's transcript is too large to import." };
        }
      }
    }

    messages = [];
    for (const row of parsedRows) {
      const at = parseTimestampMs(row.timeCreated) ?? found.updatedAt;
      const rowModel = formatOpenCodeModel(row.data.model);
      if (rowModel) model = rowModel;

      if (row.type === "compaction") {
        messages.push({ role: "bot", kind: "compaction", importedCompaction: true, at });
        continue;
      }
      if (row.type === "user") {
        const text = redactSecretsInText(stringField(row.data, "text") || extractOpenCodeTextParts(row.data.content));
        if (text) {
          if (!firstUserText) firstUserText = text;
          messages.push({ role: "user", kind: "text", text, at });
        }
        continue;
      }
      if (row.type === "tool") {
        if (!textOnly) {
          messages.push({ role: "bot", kind: "activity", tool: openCodeToolFromBlock(row.data), at });
        }
        continue;
      }
      if (row.type === "assistant") {
        const extraParts = partsByMessage.get(row.id) ?? [];
        const blocks: unknown[] = Array.isArray(row.data.content) && row.data.content.length > 0 ? row.data.content : extraParts;
        if (!blocks.length) {
          const text = redactSecretsInText(stringField(row.data, "text"));
          if (text) messages.push({ role: "bot", kind: "text", text, at });
          continue;
        }
        let textBuf: string[] = [];
        const flush = () => {
          if (!textBuf.length) return;
          const joined = redactSecretsInText(textBuf.join("\n").trim());
          textBuf = [];
          if (joined) messages.push({ role: "bot", kind: "text", text: joined, at });
        };
        for (const rawBlock of blocks) {
          const block = asRecord(rawBlock);
          if (!block || block.synthetic === true || block.ignored === true) continue;
          if (block.type === "text" && typeof block.text === "string") {
            textBuf.push(block.text);
          } else if (!textOnly && block.type === "tool") {
            flush();
            messages.push({ role: "bot", kind: "activity", tool: openCodeToolFromBlock(block), at });
          }
        }
        flush();
      }
    }
  } catch {
    return { ok: false, reason: "unreadable", error: "This OpenCode 2 session's transcript could not be read." };
  } finally {
    try { db.close(); } catch {}
  }

  const budgeted = applyTranscriptBudget(messages);
  if (budgeted.empty) return { ok: false, reason: "empty", error: "This OpenCode 2 session has no messages to import." };
  if (budgeted.oversized) return { ok: false, reason: "oversized", error: "This OpenCode 2 session's transcript is too large to import." };

  const rawTitle = found.locator.rawTitle;
  const namedTitle = rawTitle && !isOpenCodeDefaultTitle(rawTitle) ? rawTitle : "";
  const title = oneLine(
    redactSecretsInText(namedTitle || firstUserText || rawTitle || basename(found.locator.cwd) || "OpenCode 2 session"),
    TITLE_CHARS,
  );

  return {
    ok: true,
    session: {
      agent: "opencode2",
      id,
      title,
      cwd: found.locator.cwd,
      model,
      createdAt: found.locator.createdAt,
      messages: budgeted.messages,
      truncated: budgeted.truncated,
    },
  };
}

export const OpenCode2SessionProvider: AgentSessionProvider<OpenCode2SessionLocator> = {
  id: "opencode2",
  displayName: "OpenCode 2",
  nativeDriverKinds: ["opencodeGo"],
  maxSearchIndexBytes: OPENCODE_SEARCH_MAX_BYTES,

  isValidSessionId: (id) => isSafeSessionId(id),
  normalizeSessionId: (id) => id.trim(),
  defaultHome: (env) => openCodeDataHome(env),

  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string } {
    const effectiveEnv = ctx.isNative ? { ...ctx.env, ...ctx.entry.environment } : ctx.env;
    const home = openCodeDataHome(effectiveEnv);
    return {
      agent: "opencode2",
      home,
      ...(ctx.isNative ? { instanceId: ctx.instanceId } : {}),
      native: ctx.isNative,
      ...(ctx.isNative ? {} : { nonNativeReason: "cross-agent" }),
    };
  },

  async discover(home) {
    return discoverOpenCode2SessionEntries(home);
  },

  async readSummary(home, entry): Promise<AgentSessionSummaryDraft | null> {
    return readOpenCode2SummarySync(home, entry);
  },

  async readTranscript(home, id, options) {
    return readOpenCode2TranscriptSync(home, id, options);
  },

  projectKey(home, _entry, cwd): string {
    return cwd ?? `opencode2:${home}`;
  },
};
