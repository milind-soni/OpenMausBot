// Hermes SQLite store discovery, schema probing, conversation lineage folding, and indexed activity queries.
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  LruCache,
  openReadOnlySqlite,
  parseJsonObject,
  regularDirExists,
  regularFileExists,
  safeRealpath,
  sqliteNonEmptyWalStamp,
} from "../../io.ts";
import type { DiscoveredSession } from "../../provider.ts";

const EPOCH_MAX_SECONDS = 4_200_000_000;
const HERMES_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HERMES_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,191}$/;
const LOCAL_POLICY_PREFIX = "gateway.local_policy.v1:";

const RESET_END_REASONS = new Set([
  "session_reset",
  "session_switch",
  "idle",
  "daily",
  "suspended",
  "resume_pending_expired",
]);

const SESSION_COLUMNS = [
  "id",
  "parent_session_id",
  "started_at",
  "source",
  "session_key",
  "model",
  "model_config",
  "cwd",
  "title",
  "ended_at",
  "end_reason",
  "last_activity_at",
  "hidden",
  "archived",
  "transcript_revision",
] as const;

export interface HermesSessionRow {
  id: string;
  parent_session_id: string | null;
  started_at: number;
  source: string | null;
  session_key: string | null;
  model: string | null;
  model_config: string | null;
  cwd: string | null;
  title: string | null;
  ended_at: number | null;
  end_reason: string | null;
  last_activity_at: number | null;
  hidden: number | null;
  archived: number | null;
  transcript_revision: number | null;
}

export interface HermesSchema {
  sessions: ReadonlySet<string>;
  messages: ReadonlySet<string>;
  messageIndexes: ReadonlySet<string>;
  hasStateMeta: boolean;
}

export interface HermesConversation {
  id: string;
  segments: HermesSessionRow[];
}

export interface SegmentActivity {
  live: number;
  maxId: number;
  lastMessage: number | null;
}

export interface HermesSessionLocator {
  dbPath: string;
  rawId: string;
  segmentIds: readonly string[];
  rawTitle: string;
  cwd: string | null;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  liveCount: number;
}

export function hermesEpochMs(seconds: unknown): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 && seconds <= EPOCH_MAX_SECONDS
    ? Math.trunc(seconds * 1000)
    : null;
}

export function isValidHermesSessionId(id: string): boolean {
  const trimmed = id.trim();
  return HERMES_SESSION_ID_RE.test(trimmed) && !trimmed.includes("..");
}

/** Resolves the Hermes home directory, honoring `HERMES_HOME` and Windows `%LOCALAPPDATA%\hermes`. */
export function hermesDataHome(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.HERMES_HOME?.trim();
  if (explicit) return resolve(explicit);
  const home = env.HOME || env.USERPROFILE || homedir();
  const dotfolder = join(home, ".hermes");
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData && isAbsolute(localAppData)) {
      const appDataHome = join(resolve(localAppData), "hermes");
      if (regularDirExists(appDataHome) || !regularDirExists(dotfolder)) return appDataHome;
    }
  }
  return dotfolder;
}

/** Maps `<root>/profiles/<name>` back to `<root>` so sibling profiles share one install root. */
export function hermesProfileRoot(home: string): string {
  const resolved = resolve(home);
  if (basename(dirname(resolved)) === "profiles") return dirname(dirname(resolved));
  return resolved;
}

function discoverHermesDbPaths(home: string): { primaryDir: string; dbPaths: string[] } {
  const primaryDir = safeRealpath(resolve(home));
  const root = hermesProfileRoot(home);
  const candidates: string[] = [resolve(home)];
  if (safeRealpath(root) !== primaryDir) candidates.push(root);

  const profilesDir = join(root, "profiles");
  if (regularDirExists(profilesDir)) {
    try {
      const entries = readdirSync(profilesDir, { withFileTypes: true })
        .filter(
          (entry) =>
            !entry.isSymbolicLink()
            && entry.isDirectory()
            && entry.name !== "default"
            && HERMES_PROFILE_NAME.test(entry.name),
        )
        .map((entry) => join(profilesDir, entry.name))
        .sort();
      candidates.push(...entries);
    } catch {}
  }

  const seen = new Set<string>();
  const dbPaths: string[] = [];
  for (const dir of candidates) {
    const dbPath = join(dir, "state.db");
    if (!regularFileExists(dbPath)) continue;
    const real = safeRealpath(dbPath);
    if (seen.has(real)) continue;
    seen.add(real);
    dbPaths.push(dbPath);
  }
  return { primaryDir, dbPaths };
}

const schemaCache = new LruCache<string, { version: number; schema: HermesSchema | null }>(32);

export function readHermesSchema(db: DatabaseSync, dbPath: string): HermesSchema | null {
  let version = -1;
  try {
    const row = db.prepare("PRAGMA schema_version").get() as { schema_version?: number } | undefined;
    if (typeof row?.schema_version === "number") version = row.schema_version;
  } catch {}
  if (version >= 0) {
    const cached = schemaCache.get(dbPath);
    if (cached && cached.version === version) return cached.schema;
  }
  const tableColumns = (table: string): Set<string> => {
    try {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
      return new Set(rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
    } catch {
      return new Set();
    }
  };
  const sessions = tableColumns("sessions");
  const messages = tableColumns("messages");
  const required =
    ["id", "started_at"].every((col) => sessions.has(col))
    && ["id", "session_id", "role", "content", "timestamp"].every((col) => messages.has(col));
  let schema: HermesSchema | null = null;
  if (required) {
    const indexes = (db.prepare("PRAGMA index_list(messages)").all() as Array<{ name?: unknown }>).flatMap((row) =>
      typeof row.name === "string" ? [row.name] : [],
    );
    const hasStateMeta = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'state_meta' LIMIT 1").get(),
    );
    schema = { sessions, messages, messageIndexes: new Set(indexes), hasStateMeta };
  }
  if (version >= 0) schemaCache.set(dbPath, { version, schema });
  return schema;
}

function sessionSelectClause(schema: HermesSchema): string {
  return SESSION_COLUMNS.map((col) => (schema.sessions.has(col) ? col : `NULL AS ${col}`)).join(", ");
}

function markersOf(row: HermesSessionRow): { branchedFrom: boolean; resetFrom: boolean; delegateFrom: boolean } {
  const config = row.model_config ? parseJsonObject(row.model_config) : undefined;
  const present = (key: string) => config?.[key] !== undefined && config?.[key] !== null;
  return {
    branchedFrom: present("_branched_from"),
    resetFrom: present("_reset_from"),
    delegateFrom: present("_delegate_from"),
  };
}

function isResetChild(row: HermesSessionRow, markers: { resetFrom: boolean }, parent: HermesSessionRow | undefined): boolean {
  return (
    markers.resetFrom
    || (parent !== undefined
      && RESET_END_REASONS.has(parent.end_reason ?? "")
      && Boolean(row.session_key)
      && row.session_key === parent.session_key)
  );
}

function isBranchChild(row: HermesSessionRow, markers: { branchedFrom: boolean }, parent: HermesSessionRow | undefined): boolean {
  return (
    markers.branchedFrom
    || (parent !== undefined
      && parent.end_reason === "branched"
      && parent.ended_at !== null
      && row.started_at >= parent.ended_at)
  );
}

function isContinuation(child: HermesSessionRow, parent: HermesSessionRow): boolean {
  const markers = markersOf(child);
  return (
    parent.end_reason === "compression"
    && !markers.branchedFrom
    && !markers.delegateFrom
    && !isResetChild(child, markers, parent)
    && child.source !== "tool"
  );
}

function compareContinuations(left: HermesSessionRow, right: HermesSessionRow): number {
  const rank = (row: HermesSessionRow) => (row.end_reason === "compression" ? 0 : row.ended_at === null ? 1 : 2);
  const activity = (row: HermesSessionRow) => Math.max(row.last_activity_at ?? 0, row.started_at);
  return (
    rank(left) - rank(right)
    || activity(right) - activity(left)
    || right.started_at - left.started_at
    || (right.id > left.id ? 1 : right.id < left.id ? -1 : 0)
  );
}

function compressionChain(
  root: HermesSessionRow,
  childrenOf: (row: HermesSessionRow) => readonly HermesSessionRow[],
): HermesSessionRow[] {
  const chain: HermesSessionRow[] = [root];
  const seen = new Set([root.id]);
  let row: HermesSessionRow | null = root;
  while (row?.end_reason === "compression") {
    const parent: HermesSessionRow = row;
    row = childrenOf(parent).filter((child) => isContinuation(child, parent)).sort(compareContinuations)[0] ?? null;
    if (!row || seen.has(row.id)) break;
    seen.add(row.id);
    chain.push(row);
  }
  return chain;
}

function parseLocalReceipt(value: unknown): { owner: string; lineage: string[] } | null {
  const receipt = typeof value === "string" ? parseJsonObject(value) : undefined;
  const owner = receipt?.session_id;
  const lineage = receipt?.lineage;
  if (typeof owner !== "string" || !owner || !Array.isArray(lineage)) return null;
  const ids = lineage.filter((id): id is string => typeof id === "string" && id.length > 0);
  return ids.length === lineage.length ? { owner, lineage: ids } : null;
}

function readLocalLineages(
  db: DatabaseSync,
  schema: HermesSchema,
  byId: ReadonlyMap<string, HermesSessionRow>,
): { owners: Map<string, string>; superseded: Set<string> } {
  const owners = new Map<string, string>();
  const superseded = new Set<string>();
  if (!schema.hasStateMeta) return { owners, superseded };
  try {
    const rows = db.prepare("SELECT value FROM state_meta WHERE key GLOB ?").all(`${LOCAL_POLICY_PREFIX}*`) as Array<{ value: unknown }>;
    for (const { value } of rows) {
      const receipt = parseLocalReceipt(value);
      if (!receipt) continue;
      for (const id of receipt.lineage) owners.set(id, receipt.owner);
      const starts = receipt.lineage.filter((_, idx) => idx === 0 || byId.get(receipt.lineage[idx - 1]!)?.end_reason === "session_reset");
      for (const start of starts.slice(0, -1)) superseded.add(start);
    }
  } catch {}
  return { owners, superseded };
}

function listConversationsInDb(db: DatabaseSync, schema: HermesSchema): HermesConversation[] {
  const allRows = db.prepare(`SELECT ${sessionSelectClause(schema)} FROM sessions`).all() as unknown as HermesSessionRow[];
  const byId = new Map<string, HermesSessionRow>();
  const childrenMap = new Map<string, HermesSessionRow[]>();
  for (const row of allRows) {
    if (typeof row.id !== "string" || !row.id) continue;
    byId.set(row.id, row);
    if (row.parent_session_id) {
      const list = childrenMap.get(row.parent_session_id);
      if (list) list.push(row);
      else childrenMap.set(row.parent_session_id, [row]);
    }
  }
  const childrenOf = (row: HermesSessionRow) => childrenMap.get(row.id) ?? [];
  const { owners, superseded } = readLocalLineages(db, schema, byId);

  const conversations: HermesConversation[] = [];
  for (const row of allRows) {
    if (typeof row.id !== "string" || !row.id) continue;
    const markers = markersOf(row);
    const parent = row.parent_session_id ? byId.get(row.parent_session_id) : undefined;
    const listable = !row.parent_session_id || isBranchChild(row, markers, parent) || isResetChild(row, markers, parent);
    if (
      !listable
      || markers.delegateFrom
      || row.source === "tool"
      || Number(row.hidden ?? 0) !== 0
      || Number(row.archived ?? 0) !== 0
      || superseded.has(row.id)
    ) {
      continue;
    }
    conversations.push({ id: owners.get(row.id) ?? row.id, segments: compressionChain(row, childrenOf) });
  }
  return conversations;
}

/** Indexed aggregate query over `messages`: avoids full table scans and never reads message bodies. */
function readSegmentActivity(db: DatabaseSync, schema: HermesSchema): Map<string, SegmentActivity> {
  const hasActive = schema.messages.has("active");
  const indexName = hasActive ? "idx_messages_session_active" : "idx_messages_session";
  const indexedBy = schema.messageIndexes.has(indexName) ? `INDEXED BY ${indexName}` : "";
  const where = hasActive ? "WHERE active = 1" : "";
  const rows = db.prepare(
    `SELECT session_id, COUNT(*) AS live, MAX(id) AS max_id, MAX(timestamp) AS last_message
     FROM messages ${indexedBy} ${where} GROUP BY session_id`,
  ).all() as Array<{ session_id: string; live: number; max_id: number; last_message: number | null }>;
  const map = new Map<string, SegmentActivity>();
  for (const row of rows) {
    map.set(row.session_id, {
      live: Number(row.live ?? 0),
      maxId: Number(row.max_id ?? 0),
      lastMessage: typeof row.last_message === "number" ? row.last_message : null,
    });
  }
  return map;
}

function conversationCwd(segments: readonly HermesSessionRow[]): string | null {
  for (const segment of segments) {
    if (segment.cwd?.trim()) return segment.cwd.trim();
    const configured = segment.model_config ? parseJsonObject(segment.model_config)?.cwd : null;
    if (typeof configured === "string" && configured.trim()) return configured.trim();
  }
  return null;
}

function conversationTitle(segments: readonly HermesSessionRow[]): string {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const title = segments[i]!.title?.trim();
    if (title) return title;
  }
  return "";
}

function fnv1aFingerprint(values: readonly (number | string)[]): string {
  let hash = 0x811c9dc5;
  for (const ch of values.join("\u0000")) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const discoveryCache = new LruCache<string, { stamp: string; entries: DiscoveredSession<HermesSessionLocator>[] }>(16);

function discoverHermesInDb(dbPath: string): DiscoveredSession<HermesSessionLocator>[] {
  const db = openReadOnlySqlite(dbPath);
  if (!db) return [];
  try {
    const schema = readHermesSchema(db, dbPath);
    if (!schema) return [];
    const conversations = listConversationsInDb(db, schema);
    if (!conversations.length) return [];
    const activityMap = readSegmentActivity(db, schema);

    const entries: DiscoveredSession<HermesSessionLocator>[] = [];
    for (const conv of conversations) {
      const id = conv.id.trim();
      if (!isValidHermesSessionId(id)) continue;
      let live = 0;
      let maxId = 0;
      let revisionSum = 0;
      let createdAt = Number.POSITIVE_INFINITY;
      let updatedAt = 0;
      for (const seg of conv.segments) {
        const started = hermesEpochMs(seg.started_at) ?? 0;
        if (started > 0 && started < createdAt) createdAt = started;
        if (started > updatedAt) updatedAt = started;
        const lastAct = hermesEpochMs(seg.last_activity_at) ?? 0;
        if (lastAct > updatedAt) updatedAt = lastAct;
        const act = activityMap.get(seg.id);
        if (act) {
          live += act.live;
          if (act.maxId > maxId) maxId = act.maxId;
          const lastMsg = hermesEpochMs(act.lastMessage) ?? 0;
          if (lastMsg > updatedAt) updatedAt = lastMsg;
        }
        revisionSum += Number(seg.transcript_revision ?? 0);
      }
      if (live <= 0) continue;
      if (!Number.isFinite(createdAt)) createdAt = updatedAt || Date.now();
      if (updatedAt <= 0) updatedAt = createdAt;

      const rawTitle = conversationTitle(conv.segments);
      const cwd = conversationCwd(conv.segments);
      const model = conv.segments.at(-1)?.model?.trim() || null;
      const fp = fnv1aFingerprint([
        live, maxId, revisionSum,
        ...conv.segments.flatMap((seg) => [seg.id, seg.title ?? "", seg.cwd ?? "", seg.model ?? ""]),
      ]);
      entries.push({
        id,
        updatedAt,
        size: Math.max(1, live * 512),
        sidecarStamp: `h:${fp}:${conv.segments.length}:${live}:${maxId}`,
        locator: {
          dbPath,
          rawId: id,
          segmentIds: conv.segments.map((seg) => seg.id),
          rawTitle,
          cwd,
          model,
          createdAt,
          updatedAt,
          liveCount: live,
        },
      });
    }
    return entries;
  } catch {
    return [];
  } finally {
    try { db.close(); } catch {}
  }
}

export function discoverHermesSessionEntries(home: string): DiscoveredSession<HermesSessionLocator>[] {
  const { primaryDir, dbPaths } = discoverHermesDbPaths(home);
  if (!dbPaths.length) return [];
  const stamp = dbPaths.map((p) => `${p}=${sqliteNonEmptyWalStamp(p)}`).join("\n");
  const cacheKey = `${primaryDir}\0hermes`;
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.entries.slice();

  const byId = new Map<string, DiscoveredSession<HermesSessionLocator>>();
  for (const dbPath of dbPaths) {
    const isPrimary = safeRealpath(dirname(dbPath)) === primaryDir;
    for (const entry of discoverHermesInDb(dbPath)) {
      const existing = byId.get(entry.id);
      if (!existing) {
        byId.set(entry.id, entry);
        continue;
      }
      const existingIsPrimary = safeRealpath(dirname(existing.locator.dbPath)) === primaryDir;
      if ((isPrimary && !existingIsPrimary) || (isPrimary === existingIsPrimary && entry.updatedAt > existing.updatedAt)) {
        byId.set(entry.id, entry);
      }
    }
  }
  const merged = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  discoveryCache.set(cacheKey, { stamp, entries: merged });
  return merged.slice();
}
