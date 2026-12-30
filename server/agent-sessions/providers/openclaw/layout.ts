// OpenClaw stores agent transcripts under `<OPENCLAW_STATE_DIR>/agents/<agentId>/sessions/<sessionId>.jsonl`
// (default `~/.openclaw`, legacy `~/.clawdbot`) alongside an optional `sessions.json` metadata store.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  asRecord,
  fileStamp,
  formatProviderModel,
  isSafeSessionId,
  LruCache,
  normalizeFlexSessionId,
  parseJsonObject,
  safeRealpath,
  stringField,
  type JsonRow,
} from "../../io.ts";
import type { DiscoveredSession } from "../../provider.ts";
import { AGENT_SESSION_UUID } from "../../types.ts";
import { probeJsonlHeaderSessionId } from "../provider-helpers.ts";

const CACHE_ENTRIES = 4096;
const SESSIONS_JSON_MAX_BYTES = 16 * 1024 * 1024;

const COMPACTION_CHECKPOINT_RE =
  /^.+\.checkpoint\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jsonl$/i;
const ARCHIVE_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z$/;
const MIGRATION_ARCHIVE_RE = /\.migrated(?:\.\d+)?$/u;

export interface OpenClawSidecarMeta {
  title: string;
  cwd: string | null;
  model: string | null;
  excluded: boolean;
}

export interface OpenClawSessionLocator {
  file: string;
  sidecar?: OpenClawSidecarMeta;
}

interface SessionsJsonCacheEntry {
  stamp: string;
  byId: Map<string, OpenClawSidecarMeta>;
}

interface DirCacheEntry {
  mtimeMs: number;
  names: string[];
}

const sessionsJsonCache = new LruCache<string, SessionsJsonCacheEntry>(256);
const headerIdCache = new LruCache<string, { mtimeMs: number; size: number; id: string | null }>(CACHE_ENTRIES);
const dirListCache = new LruCache<string, DirCacheEntry>(1024);

function expandHomePrefix(raw: string, homeDir: string): string {
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homeDir, raw.slice(2));
  return raw;
}

function resolveOpenClawBaseHome(env: Record<string, string | undefined>): string {
  const customHome = env.OPENCLAW_HOME?.trim();
  if (customHome) return resolve(expandHomePrefix(customHome, env.HOME || env.USERPROFILE || homedir()));
  return env.HOME || env.USERPROFILE || homedir();
}

/** Resolves OpenClaw's state directory, respecting `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE`, `OPENCLAW_HOME`, and `~/.clawdbot`. */
export function openClawStateHome(env: Record<string, string | undefined> = process.env): string {
  const baseHome = resolveOpenClawBaseHome(env);
  const explicit = env.OPENCLAW_STATE_DIR?.trim();
  if (explicit) return resolve(expandHomePrefix(explicit, baseHome));
  const profile = env.OPENCLAW_PROFILE?.trim();
  if (profile && profile.toLowerCase() !== "default") {
    return join(baseHome, `.openclaw-${profile}`);
  }
  return join(baseHome, ".openclaw");
}

function hasArchiveReason(fileName: string, reason: "deleted" | "reset" | "bak"): boolean {
  const normalized = fileName.endsWith(".zst") ? fileName.slice(0, -".zst".length) : fileName;
  const marker = `.${reason}.`;
  const idx = normalized.lastIndexOf(marker);
  if (idx < 0) return false;
  return ARCHIVE_TIMESTAMP_RE.test(normalized.slice(idx + marker.length));
}

/** Matches OpenClaw's own `isPrimarySessionTranscriptFileName` (excludes checkpoints, trajectories, and reset/deleted archives). */
export function isPrimaryOpenClawTranscriptFile(fileName: string): boolean {
  if (fileName === "sessions.json" || !fileName.endsWith(".jsonl")) return false;
  if (fileName.endsWith(".trajectory.jsonl")) return false;
  if (COMPACTION_CHECKPOINT_RE.test(fileName)) return false;
  if (MIGRATION_ARCHIVE_RE.test(fileName)) return false;
  return !hasArchiveReason(fileName, "deleted") && !hasArchiveReason(fileName, "reset") && !hasArchiveReason(fileName, "bak");
}

function isExcludedStoreEntry(key: string, entry: JsonRow): boolean {
  if (entry.archivedAt !== undefined && entry.archivedAt !== null) return true;
  if (typeof entry.spawnedBy === "string" && entry.spawnedBy.trim()) return true;
  if (typeof entry.spawnDepth === "number" && entry.spawnDepth > 0) return true;
  if (typeof entry.heartbeatIsolatedBaseSessionKey === "string" && entry.heartbeatIsolatedBaseSessionKey.trim()) return true;
  if (entry.cronRunContinuation !== undefined && entry.cronRunContinuation !== null) return true;
  if (key.includes(":subagent:") || key.includes(":run:")) return true;
  return false;
}

function readSessionsJsonSidecar(sessionsDir: string): Map<string, OpenClawSidecarMeta> {
  const indexPath = join(sessionsDir, "sessions.json");
  const stamp = fileStamp(indexPath);
  if (!stamp) return new Map();
  const cached = sessionsJsonCache.get(indexPath);
  if (cached && cached.stamp === stamp) return cached.byId;

  const byId = new Map<string, OpenClawSidecarMeta>();
  try {
    const stats = lstatSync(indexPath);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0 || stats.size > SESSIONS_JSON_MAX_BYTES) {
      return byId;
    }
    const parsed = parseJsonObject(readFileSync(indexPath, "utf8"));
    if (parsed) {
      for (const [key, raw] of Object.entries(parsed)) {
        const entry = asRecord(raw);
        if (!entry) continue;
        const rawId = stringField(entry, "sessionId");
        const sessionFile = stringField(entry, "sessionFile");
        const fileBase = sessionFile.endsWith(".jsonl") ? basename(sessionFile, ".jsonl") : "";
        const candidates = [rawId, fileBase].filter((id) => id && isSafeSessionId(id)).map(normalizeFlexSessionId);
        if (!candidates.length) continue;

        const title = stringField(entry, "label", "subject", "displayName");
        const worktree = asRecord(entry.worktree);
        const cwd = stringField(entry, "spawnedCwd", "cwd", "execCwd")
          || stringField(worktree, "repoRoot")
          || null;
        const model = formatProviderModel(
          stringField(entry, "modelProvider", "providerOverride"),
          stringField(entry, "model", "modelOverride"),
        );
        const meta: OpenClawSidecarMeta = {
          title,
          cwd,
          model,
          excluded: isExcludedStoreEntry(key, entry),
        };
        for (const id of candidates) {
          const prev = byId.get(id);
          if (!prev || (meta.excluded && !prev.excluded)) byId.set(id, meta);
        }
      }
    }
  } catch {
    return byId;
  }
  sessionsJsonCache.set(indexPath, { stamp, byId });
  return byId;
}

function sessionIdForFile(file: string, name: string, mtimeMs: number, size: number): string | null {
  const bare = name.slice(0, -".jsonl".length);
  if (AGENT_SESSION_UUID.test(bare)) return bare.toLowerCase();
  const headerId = probeJsonlHeaderSessionId(file, mtimeMs, size, headerIdCache);
  if (headerId) return headerId;
  return isSafeSessionId(bare) ? normalizeFlexSessionId(bare) : null;
}

function cachedDirectorySubdirs(dir: string): string[] | null {
  let stats;
  try {
    stats = lstatSync(dir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const key = `d:${dir}`;
  const cached = dirListCache.get(key);
  if (cached && cached.mtimeMs === stats.mtimeMs) return cached.names;
  let dirents;
  try { dirents = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const names = dirents
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory())
    .map((entry) => entry.name);
  dirListCache.set(key, { mtimeMs: stats.mtimeMs, names });
  return names;
}

function cachedSessionFiles(sessionsDir: string): string[] | null {
  let stats;
  try {
    stats = lstatSync(sessionsDir);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const key = `f:${sessionsDir}`;
  const cached = dirListCache.get(key);
  if (cached && cached.mtimeMs === stats.mtimeMs) return cached.names;
  let dirents;
  try { dirents = readdirSync(sessionsDir, { withFileTypes: true }); } catch { return null; }
  const names = dirents
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && isPrimaryOpenClawTranscriptFile(entry.name))
    .map((entry) => entry.name);
  dirListCache.set(key, { mtimeMs: stats.mtimeMs, names });
  return names;
}

function openClawAgentRoots(home: string): string[] {
  const resolved = resolve(home);
  const roots: string[] = [basename(resolved) === "agents" ? resolved : join(resolved, "agents")];
  // Legacy OpenClaw installs wrote under `~/.clawdbot/agents`; merge alongside `~/.openclaw/agents`.
  if (basename(resolved) === ".openclaw") {
    const legacy = join(dirname(resolved), ".clawdbot", "agents");
    if (safeRealpath(legacy) !== safeRealpath(roots[0]!)) roots.push(legacy);
  }
  return roots;
}

export function discoverOpenClawSessionEntries(home: string): DiscoveredSession<OpenClawSessionLocator>[] {
  const all: Array<{
    id: string;
    file: string;
    updatedAt: number;
    size: number;
    sidecarStamp: string;
    sidecar?: OpenClawSidecarMeta;
  }> = [];

  for (const agentsRoot of openClawAgentRoots(home)) {
    const agentDirs = cachedDirectorySubdirs(agentsRoot);
    if (!agentDirs) continue;
    for (const agentName of agentDirs) {
      // Only descend into `<agent>/sessions` so sibling tool state directories are never walked.
      const sessionsDir = join(agentsRoot, agentName, "sessions");
      const files = cachedSessionFiles(sessionsDir);
      if (!files || !files.length) continue;
      const sidecars = readSessionsJsonSidecar(sessionsDir);
      for (const name of files) {
        const full = join(sessionsDir, name);
        let stats;
        try { stats = lstatSync(full); } catch { continue; }
        if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0) continue;
        const id = sessionIdForFile(full, name, stats.mtimeMs, stats.size);
        if (!id) continue;
        const sidecar = sidecars.get(id);
        if (sidecar?.excluded) continue;
        const sidecarStamp = sidecar ? JSON.stringify([sidecar.title, sidecar.cwd ?? "", sidecar.model ?? ""]) : "";
        all.push({ id, file: full, updatedAt: stats.mtimeMs, size: stats.size, sidecarStamp, sidecar });
      }
    }
  }

  all.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.file.localeCompare(b.file));
  const seen = new Set<string>();
  const unique: DiscoveredSession<OpenClawSessionLocator>[] = [];
  for (const item of all) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push({
      id: item.id,
      updatedAt: item.updatedAt,
      size: item.size,
      sidecarStamp: item.sidecarStamp,
      locator: { file: item.file, ...(item.sidecar ? { sidecar: item.sidecar } : {}) },
    });
  }
  return unique;
}
