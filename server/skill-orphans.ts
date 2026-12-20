// Detects and recovers orphaned per-bot skill directories under workspaces/<botId>/skills/<name>
// that have no matching entry in skill-state/<botId>/skills.json (which otherwise block installs and updates).
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, opendirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import type { SkippedSkillFile } from "../shared/skill-import.ts";
import { isSkillName, parseSkillMd, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { DATA_DIR } from "./config.ts";
import {
  planSkillFolder,
  readNoFollow,
  SKILL_FOLDER_LIMITS,
  skillFilePathProblem,
  skillFileText,
  type SkillFolderFile,
} from "./skill-folder.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "./skill-storage.ts";
import { installSkill, listStagedSkillWrites, manifestFromFile, type SkillListing, type SkillManifest } from "./skills.ts";

const BOT_ID_PATTERN = /^[\w-]+$/;
const MAX_SCAN_ENTRIES = 1_000;
const MAX_TOTAL_INSPECT_ENTRIES = 2_000;

export interface OrphanSkillDir {
  botId: string;
  name: string;
  path: string;
  hasSkillMd: boolean;
  fileCount: number;
  /** True when the entry is a symlink or non-directory (never followed or re-imported). */
  unsafe: boolean;
}

export interface OrphanSkillSummary {
  name: string;
  hasSkillMd: boolean;
  fileCount: number;
  unsafe: boolean;
}

export type ArchiveOrphanResult =
  | { archived: true; archivedTo: string }
  | { archived: true; unlinkedSymlink: true }
  | { error: string; notFound?: true };

export type ReimportOrphanResult =
  | { skill: SkillListing; skipped: SkippedSkillFile[]; archivedOriginal: boolean; archivedTo?: string }
  | { error: string; notFound?: true };

function skillsRootFor(botId: string, dataDir: string): string {
  return join(dataDir, "workspaces", botId, "skills");
}

/**
 * Archive destination under `doctor-backups/orphan-skills/<botId>`:
 * - Already excluded from workspace backups (`doctor-backups` is in `EXCLUDED`), so unvalidated
 *   symlinks or non-portable filenames inside an archived orphan cannot break workspace exports.
 * - Ignored by `DoctorBackup.prune()`, which only prunes timestamped `YYYY-MM-DDT...` run folders.
 */
export function orphanArchiveRoot(botId: string, dataDir: string = DATA_DIR): string {
  return join(dataDir, "doctor-backups", "orphan-skills", botId);
}

/**
 * Isolation staging root under `doctor-backups/orphan-recovery/<botId>`:
 * - Lives on the same filesystem as `DATA_DIR` for atomic `renameSync`, outside the bot-writable workspace.
 * - Already excluded from workspace backups (`doctor-backups` is in `EXCLUDED`), so even an interrupted
 *   recovery or failed rollback cannot leave staging artifacts inside backed-up `skill-state/`.
 * - Ignored by `DoctorBackup.prune()`, which only prunes timestamped `YYYY-MM-DDT...` run folders.
 */
export function orphanRecoveryRoot(botId: string, dataDir: string = DATA_DIR): string {
  return join(dataDir, "doctor-backups", "orphan-recovery", botId);
}

/**
 * Verifies an isolated recovery directory AFTER `renameSync`:
 * 1. `lstatSync(isolatedPath)` must be a real directory (rejects symlinks/junctions swapped in before `renameSync`).
 * 2. `realpathSync(isolatedPath)` must remain a single direct child inside `realpathSync(recoverParent)`.
 */
export function verifyIsolatedOrphanDir(
  recoverParent: string,
  isolatedPath: string,
  name: string,
): { realPath: string } | { error: string } {
  let isolatedStat;
  try {
    isolatedStat = lstatSync(isolatedPath);
  } catch {
    return { error: `could not verify isolated recovery directory for "${name}"` };
  }
  if (isolatedStat.isSymbolicLink() || !isolatedStat.isDirectory()) {
    return { error: `orphaned skill path "${name}" is a symlink or file and cannot be re-imported; archive it instead` };
  }
  let recoverParentReal: string;
  let isolatedReal: string;
  try {
    recoverParentReal = realpathSync(recoverParent);
    isolatedReal = realpathSync(isolatedPath);
  } catch {
    return { error: `could not verify isolated recovery directory for "${name}"` };
  }
  const isolatedRel = relative(recoverParentReal, isolatedReal);
  if (
    !isolatedRel ||
    isolatedRel.startsWith("..") ||
    isAbsolute(isolatedRel) ||
    isolatedRel.includes("/") ||
    isolatedRel.includes("\\")
  ) {
    return { error: `could not verify isolated recovery directory for "${name}"` };
  }
  return { realPath: isolatedReal };
}

/** Verifies every ancestor of `workspaces/<botId>/skills` is a real directory, never following symlinks. */
export function hasRealSkillsAncestors(botId: string, dataDir: string = DATA_DIR): boolean {
  if (!BOT_ID_PATTERN.test(botId)) return false;
  return (
    directoryEntryState(join(dataDir, "workspaces")) === "directory" &&
    directoryEntryState(join(dataDir, "workspaces", botId)) === "directory" &&
    directoryEntryState(skillsRootFor(botId, dataDir)) === "directory"
  );
}

/** Creates and verifies a chain of real directories under `base`, refusing symlinks at every segment. */
function ensureRealDirectoryTree(base: string, segments: readonly string[]): string | null {
  let current = base;
  for (const segment of segments) {
    current = join(current, segment);
    const state = directoryEntryState(current);
    if (state === "missing") {
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch {
        return null;
      }
    }
    if (directoryEntryState(current) !== "directory") return null;
  }
  return current;
}

export function moveIntoOrphanArchive(sourcePath: string, botId: string, prefix: string, dataDir: string = DATA_DIR): string | null {
  const archiveParent = ensureRealDirectoryTree(dataDir, ["doctor-backups", "orphan-skills", botId]);
  if (!archiveParent) return null;
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-");
  let dest = join(archiveParent, `${prefix}.${stamp}`);
  for (let suffix = 2; entryExistsWithoutFollowing(dest); suffix += 1) {
    dest = join(archiveParent, `${prefix}.${stamp}-${suffix}`);
  }
  try {
    renameSync(sourcePath, dest);
    return dest;
  } catch {
    return null;
  }
}

export interface StagedOrphanRecoveryDir {
  botId: string;
  entry: string;
  path: string;
}

/** Lists leftover `doctor-backups/orphan-recovery/<botId>/*` directories without mutating disk. */
export function listOrphanRecoveryStaging(dataDir: string = DATA_DIR): StagedOrphanRecoveryDir[] {
  const backupsRoot = join(dataDir, "doctor-backups");
  if (directoryEntryState(backupsRoot) !== "directory") return [];
  const recoveryBase = join(backupsRoot, "orphan-recovery");
  if (directoryEntryState(recoveryBase) !== "directory") return [];
  const bots = readDirNamesBounded(recoveryBase, MAX_SCAN_ENTRIES);
  if (!bots) return [];
  const staged: StagedOrphanRecoveryDir[] = [];
  for (const botId of [...bots.names].sort()) {
    if (!BOT_ID_PATTERN.test(botId)) continue;
    const botDir = join(recoveryBase, botId);
    if (directoryEntryState(botDir) !== "directory") continue;
    const entries = readDirNamesBounded(botDir, MAX_SCAN_ENTRIES);
    if (!entries) continue;
    for (const entry of [...entries.names].sort()) {
      const full = join(botDir, entry);
      if (directoryEntryState(full) !== "directory") continue;
      staged.push({ botId, entry, path: full });
    }
  }
  return staged;
}

export interface SweepOrphanRecoveryResult {
  moved: number;
  failed: string[];
}

/** Moves any leftover `doctor-backups/orphan-recovery/<botId>/*` directories into the permanent orphan archive. */
export function sweepOrphanRecoveryStaging(dataDir: string = DATA_DIR): SweepOrphanRecoveryResult {
  const backupsRoot = join(dataDir, "doctor-backups");
  if (directoryEntryState(backupsRoot) !== "directory") return { moved: 0, failed: [] };
  const recoveryBase = join(backupsRoot, "orphan-recovery");
  if (directoryEntryState(recoveryBase) !== "directory") return { moved: 0, failed: [] };
  const bots = readDirNamesBounded(recoveryBase, MAX_SCAN_ENTRIES);
  if (!bots) return { moved: 0, failed: ["orphan-recovery"] };
  let moved = 0;
  const failed: string[] = [];
  for (const botId of bots.names) {
    if (!BOT_ID_PATTERN.test(botId)) continue;
    const botDir = join(recoveryBase, botId);
    if (directoryEntryState(botDir) !== "directory") continue;
    const entries = readDirNamesBounded(botDir, MAX_SCAN_ENTRIES);
    if (!entries) {
      failed.push(`${botId}/*`);
      continue;
    }
    for (const entry of entries.names) {
      const full = join(botDir, entry);
      if (directoryEntryState(full) !== "directory") continue;
      if (moveIntoOrphanArchive(full, botId, `${entry}.staged`, dataDir)) moved += 1;
      else failed.push(`${botId}/${entry}`);
    }
    try { rmdirSync(botDir); } catch {}
  }
  try { rmdirSync(recoveryBase); } catch {}
  return { moved, failed };
}

function manifestFileState(path: string): "missing" | "present" | "error" {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() ? "present" : "error";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "missing" : "error";
  }
}

function stagedStoreReadable(path: string): "missing" | "valid" | "error" {
  const state = manifestFileState(path);
  if (state !== "present") return state;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "error";
    const writes = (parsed as { writes?: unknown }).writes;
    if (!writes || typeof writes !== "object" || Array.isArray(writes)) return "error";
    return "valid";
  } catch {
    return "error";
  }
}

function pendingCreateState(botId: string, name: string, dataDir: string): "none" | "pending" | "error" {
  const secureState = stagedStoreReadable(join(dataDir, "skill-state", botId, "staged.json"));
  if (secureState === "error") return "error";
  if (secureState === "missing") {
    const legacyState = stagedStoreReadable(join(skillsRootFor(botId, dataDir), "staged.json"));
    if (legacyState === "error") return "error";
    if (legacyState === "missing") return "none";
  }
  try {
    return listStagedSkillWrites(botId).some((entry) => entry.action === "create" && entry.name === name)
      ? "pending"
      : "none";
  } catch {
    return "error";
  }
}

/**
 * Reads the bot's manifest without mutating disk.
 * Returns null if a manifest file or its parent directory is unreadable/corrupt so callers fail closed
 * and never flag valid installed skills as orphans.
 */
function readManifestForOrphanCheck(botId: string, skillsRoot: string, dataDir: string): SkillManifest | null {
  const securePath = join(dataDir, "skill-state", botId, "skills.json");
  const secureState = manifestFileState(securePath);
  if (secureState === "error") return null;
  if (secureState === "present") return manifestFromFile(securePath);

  const legacyPath = join(skillsRoot, "skills.json");
  const legacyState = manifestFileState(legacyPath);
  if (legacyState === "error") return null;
  if (legacyState === "present") return manifestFromFile(legacyPath);

  return {};
}

function readDirNamesBounded(dir: string, limit: number): { names: string[]; truncated: boolean } | null {
  if (limit <= 0) return { names: [], truncated: true };
  let handle;
  try {
    handle = opendirSync(dir);
  } catch {
    return null;
  }
  const names: string[] = [];
  let truncated = false;
  try {
    while (true) {
      const entry = handle.readSync();
      if (!entry) break;
      if (names.length >= limit) {
        truncated = true;
        break;
      }
      names.push(entry.name);
    }
  } catch {
    return null;
  } finally {
    try { handle.closeSync(); } catch {}
  }
  return { names, truncated };
}

function inspectOrphanDirectory(dir: string, budget: { remaining: number }): { hasSkillMd: boolean; fileCount: number } {
  let hasSkillMd = false;
  try {
    const stat = lstatSync(join(dir, "SKILL.md"));
    hasSkillMd = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    hasSkillMd = false;
  }

  let fileCount = 0;
  let visited = 0;
  const walk = (current: string, depth: number) => {
    if (depth > SKILL_FOLDER_LIMITS.depth || visited >= MAX_SCAN_ENTRIES || budget.remaining <= 0) return;
    const limit = Math.min(MAX_SCAN_ENTRIES - visited, budget.remaining);
    const listed = readDirNamesBounded(current, limit);
    if (!listed) return;
    for (const entry of listed.names) {
      if (visited >= MAX_SCAN_ENTRIES || budget.remaining <= 0) return;
      visited += 1;
      budget.remaining -= 1;
      const full = join(current, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        fileCount += 1;
      } else if (stat.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dir, 1);
  return { hasSkillMd, fileCount };
}

function findNamedOrphanSkillDir(botId: string, name: string, dataDir: string): OrphanSkillDir | null | { error: string } {
  if (!hasRealSkillsAncestors(botId, dataDir)) return null;
  const skillsRoot = skillsRootFor(botId, dataDir);
  const manifest = readManifestForOrphanCheck(botId, skillsRoot, dataDir);
  if (manifest === null) return { error: `could not read skill manifest for "${name}"` };
  if (Object.prototype.hasOwnProperty.call(manifest, name)) return null;
  const full = join(skillsRoot, name);
  let stat;
  try {
    stat = lstatSync(full);
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
      ? null
      : { error: `could not inspect orphaned skill folder "${name}"` };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { botId, name, path: full, hasSkillMd: false, fileCount: 0, unsafe: true };
  }
  let hasSkillMd = false;
  try {
    const mdStat = lstatSync(join(full, "SKILL.md"));
    hasSkillMd = mdStat.isFile() && !mdStat.isSymbolicLink();
  } catch {
    hasSkillMd = false;
  }
  return { botId, name, path: full, hasSkillMd, fileCount: 0, unsafe: false };
}

export function listBotOrphanSkillDirs(botId: string, dataDir: string = DATA_DIR): OrphanSkillDir[] {
  if (!hasRealSkillsAncestors(botId, dataDir)) return [];
  const skillsRoot = skillsRootFor(botId, dataDir);

  const manifest = readManifestForOrphanCheck(botId, skillsRoot, dataDir);
  if (manifest === null) return [];

  const listed = readDirNamesBounded(skillsRoot, MAX_SCAN_ENTRIES);
  if (!listed) return [];
  const entries = listed.names.sort();

  const orphans: OrphanSkillDir[] = [];
  const budget = { remaining: MAX_TOTAL_INSPECT_ENTRIES };
  for (const name of entries) {
    if (!isSkillName(name)) continue;
    if (Object.prototype.hasOwnProperty.call(manifest, name)) continue;
    const full = join(skillsRoot, name);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      orphans.push({ botId, name, path: full, hasSkillMd: false, fileCount: 0, unsafe: true });
      continue;
    }
    const { hasSkillMd, fileCount } = inspectOrphanDirectory(full, budget);
    orphans.push({ botId, name, path: full, hasSkillMd, fileCount, unsafe: false });
  }
  return orphans;
}

export function listAllOrphanSkillDirs(dataDir: string = DATA_DIR): OrphanSkillDir[] {
  const workspacesRoot = join(dataDir, "workspaces");
  if (directoryEntryState(workspacesRoot) !== "directory") return [];
  let botIds: string[];
  try {
    botIds = readdirSync(workspacesRoot).sort();
  } catch {
    return [];
  }
  const orphans: OrphanSkillDir[] = [];
  for (const botId of botIds) {
    if (!BOT_ID_PATTERN.test(botId)) continue;
    if (directoryEntryState(join(workspacesRoot, botId)) !== "directory") continue;
    orphans.push(...listBotOrphanSkillDirs(botId, dataDir));
  }
  return orphans;
}

/** Unlinks a symlink (or Windows directory junction) without ever touching its target. */
export function unlinkSymlinkEntry(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isSymbolicLink()) throw new Error("refusing to unlink non-symlink");
  try {
    unlinkSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EPERM" || code === "EISDIR") {
      rmdirSync(path);
      return;
    }
    throw error;
  }
}

export function archiveOrphanSkillDir(botId: string, name: string, dataDir: string = DATA_DIR): ArchiveOrphanResult {
  if (!BOT_ID_PATTERN.test(botId) || !isSkillName(name)) {
    return { error: "invalid bot id or skill name" };
  }
  if (!hasRealSkillsAncestors(botId, dataDir)) {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }
  const found = findNamedOrphanSkillDir(botId, name, dataDir);
  if (found && "error" in found) return { error: found.error };
  const orphan = found;
  if (!orphan) return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  if (!hasRealSkillsAncestors(botId, dataDir)) {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }

  let stat;
  try {
    stat = lstatSync(orphan.path);
  } catch {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }

  if (stat.isSymbolicLink()) {
    try {
      unlinkSymlinkEntry(orphan.path);
      return { archived: true, unlinkedSymlink: true };
    } catch {
      return { error: `could not remove unsafe symlink "${name}"` };
    }
  }

  const archivedTo = moveIntoOrphanArchive(orphan.path, botId, name, dataDir);
  if (!archivedTo) {
    return { error: `could not archive orphaned skill folder "${name}"` };
  }
  return { archived: true, archivedTo };
}

interface CollectedEntry {
  path: string;
  kind: "file" | "folder" | "link";
  size: number;
  full: string;
  executable: boolean;
}

function collectOrphanFolderEntries(root: string, skillName: string): { entries: CollectedEntry[] } | { error: string } {
  const collected: CollectedEntry[] = [];
  let total = 0;
  const walk = (dir: string, prefix: string, depth: number): string | null => {
    if (depth > SKILL_FOLDER_LIMITS.depth) return null;
    const listed = readDirNamesBounded(dir, MAX_SCAN_ENTRIES - total + 1);
    if (!listed) {
      return `could not inspect "${prefix || "."}" inside orphaned skill folder "${skillName}"`;
    }
    if (listed.truncated || total + listed.names.length > MAX_SCAN_ENTRIES) {
      return `orphaned skill folder "${skillName}" has too many entries to re-import; archive it instead`;
    }
    const names = listed.names.sort();
    for (const entry of names) {
      if (total >= MAX_SCAN_ENTRIES) {
        return `orphaned skill folder "${skillName}" has too many entries to re-import; archive it instead`;
      }
      total += 1;
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const full = join(dir, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        return `could not inspect "${rel}" inside orphaned skill folder "${skillName}"`;
      }
      if (stat.isSymbolicLink()) {
        collected.push({ path: rel, kind: "link", size: 0, full, executable: false });
        continue;
      }
      if (stat.isDirectory()) {
        collected.push({ path: rel, kind: "folder", size: 0, full, executable: false });
        if (!skillFilePathProblem(rel, true)) {
          const nestedError = walk(full, rel, depth + 1);
          if (nestedError) return nestedError;
        }
        continue;
      }
      if (stat.isFile()) {
        const executable = process.platform !== "win32" && (stat.mode & 0o100) !== 0;
        collected.push({ path: rel, kind: "file", size: stat.size, full, executable });
        continue;
      }
      return `orphaned skill folder "${skillName}" contains unsupported special file "${rel}"; archive it instead`;
    }
    return null;
  };
  const error = walk(root, "", 1);
  return error ? { error } : { entries: collected };
}

/** Reads a regular file inside the isolated recovery directory without ever traversing a symlink. */
function readIsolatedRegularFile(
  isolatedRoot: string,
  isolatedReal: string,
  relPath: string,
  fullPath: string,
  maxBytes: number,
): Buffer | null {
  if (skillFilePathProblem(relPath)) return null;
  const parts = relPath.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = join(isolatedRoot, ...parts.slice(0, depth));
    if (directoryEntryState(ancestor) !== "directory") return null;
  }
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
  let realFile: string;
  try {
    realFile = realpathSync(fullPath);
  } catch {
    return null;
  }
  const rel = relative(isolatedReal, realFile);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const bytes = readNoFollow(fullPath);
  if (bytes === null || bytes.length > maxBytes) return null;
  return bytes;
}

/** Prevents filesystem errors from leaking absolute host paths into HTTP recovery responses. */
export function sanitizeOrphanInstallError(message: string, name: string, dataDir: string = DATA_DIR): string {
  if (
    message.includes(dataDir) ||
    /(?:^|[\s'"(,])(?:[A-Za-z]:\\|\\\\|\/[^\s'"(),]+\/)/.test(message) ||
    /\b(?:EACCES|EPERM|EROFS|ENOSPC|EMFILE|ENFILE|EIO|ENOENT|ENOTDIR)\b/.test(message)
  ) {
    return `could not install recovered skill "${name}"`;
  }
  return message;
}

/**
 * Re-imports a real orphaned skill directory through the standard untrusted import pipeline
 * (`installSkill`, always landing disabled with static scan warnings):
 * 1. Atomically isolates the orphan outside the bot-writable workspace BEFORE scanning or reading any file.
 * 2. Reads regular files with realpath containment and no-follow checks inside the isolated directory.
 * 3. Installs through `installSkill` with explicit rollback error reporting on failure.
 * 4. Preserves the isolated original in the orphan archive (never deleting skipped or deep files with `rmSync`).
 */
export function reimportOrphanSkillDir(botId: string, name: string): ReimportOrphanResult {
  if (!BOT_ID_PATTERN.test(botId) || !isSkillName(name)) {
    return { error: "invalid bot id or skill name" };
  }
  if (!hasRealSkillsAncestors(botId, DATA_DIR)) {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }
  const found = findNamedOrphanSkillDir(botId, name, DATA_DIR);
  if (found && "error" in found) return { error: found.error };
  const orphan = found;
  if (!orphan) return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  if (orphan.unsafe) {
    return { error: `orphaned skill path "${name}" is a symlink or file and cannot be re-imported; archive it instead` };
  }
  if (!orphan.hasSkillMd) {
    return { error: `orphaned skill folder "${name}" has no SKILL.md; archive it instead` };
  }
  const pendingState = pendingCreateState(botId, name, DATA_DIR);
  if (pendingState === "error") {
    return { error: `could not check pending skill approvals for "${name}"` };
  }
  if (pendingState === "pending") {
    return {
      error: `a pending skill approval for "${name}" already exists; approve or reject it instead of re-importing the folder`,
    };
  }
  if (!hasRealSkillsAncestors(botId, DATA_DIR)) {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }

  let preStat;
  try {
    preStat = lstatSync(orphan.path);
  } catch {
    return { error: `no orphaned skill folder named "${name}"`, notFound: true };
  }
  if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
    return { error: `orphaned skill path "${name}" is a symlink or file and cannot be re-imported; archive it instead` };
  }

  const recoverParent = ensureRealDirectoryTree(DATA_DIR, ["doctor-backups", "orphan-recovery", botId]);
  if (!recoverParent) {
    return { error: `could not prepare recovery staging directory for "${name}"` };
  }
  const isolatedPath = join(recoverParent, `${name}-${randomUUID()}`);
  try {
    renameSync(orphan.path, isolatedPath);
  } catch {
    return { error: `could not isolate orphaned skill folder "${name}" for recovery` };
  }

  const cleanupEmptyRecoverParent = () => {
    try {
      rmdirSync(recoverParent);
    } catch {
      // Leave non-empty recovery parent intact if another recovery or failed rollback resides there.
    }
  };

  const rollbackIsolated = (reason: string): ReimportOrphanResult => {
    if (!hasRealSkillsAncestors(botId, DATA_DIR) || entryExistsWithoutFollowing(orphan.path)) {
      return { error: `${reason}; could not restore "${name}" in place (isolated copy kept in recovery backup)` };
    }
    try {
      renameSync(isolatedPath, orphan.path);
      cleanupEmptyRecoverParent();
      return { error: reason };
    } catch {
      return { error: `${reason}; could not restore "${name}" in place (isolated copy kept in recovery backup)` };
    }
  };

  const verified = verifyIsolatedOrphanDir(recoverParent, isolatedPath, name);
  if ("error" in verified) return rollbackIsolated(verified.error);
  const isolatedReal = verified.realPath;

  const scanned = collectOrphanFolderEntries(isolatedPath, name);
  if ("error" in scanned) return rollbackIsolated(scanned.error);

  const { take, skipped } = planSkillFolder(scanned.entries);
  const skillMdEntry = take.find((entry) => entry.path === "SKILL.md");
  if (!skillMdEntry) {
    return rollbackIsolated(`orphaned skill folder "${name}" has no readable SKILL.md`);
  }
  if (skillMdEntry.size > SKILL_FILE_MAX_BYTES) {
    return rollbackIsolated(`SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB`);
  }

  const files: SkillFolderFile[] = [];
  for (const item of take) {
    const maxBytes = item.path === "SKILL.md" ? SKILL_FILE_MAX_BYTES : SKILL_FOLDER_LIMITS.fileBytes;
    const bytes = readIsolatedRegularFile(isolatedPath, isolatedReal, item.path, item.full, maxBytes);
    if (bytes === null) {
      return rollbackIsolated(`could not read "${item.path}" from orphaned skill folder "${name}"`);
    }
    files.push({ path: item.path, content: bytes, executable: item.executable });
  }

  const skillMdFile = files.find((file) => file.path === "SKILL.md");
  if (!skillMdFile) return rollbackIsolated(`orphaned skill folder "${name}" has no readable SKILL.md`);
  const skillMdText = skillFileText(skillMdFile.content);
  if (skillMdText === null) return rollbackIsolated("SKILL.md is not UTF-8 text");
  const parsed = parseSkillMd(skillMdText);
  if ("error" in parsed) return rollbackIsolated(parsed.error);
  if (parsed.name !== name) {
    return rollbackIsolated(`SKILL.md inside "${name}" declares name "${parsed.name}"; archive the folder or align its name first`);
  }

  // Ensure the non-pruned archive parent exists as real directories before committing the replacement skill.
  if (!ensureRealDirectoryTree(DATA_DIR, ["doctor-backups", "orphan-skills", botId])) {
    return rollbackIsolated(`could not prepare orphan archive for "${name}"`);
  }

  let installed: SkillListing | { error: string };
  try {
    installed = installSkill(botId, "Recovered orphan", files);
  } catch (error) {
    return rollbackIsolated(sanitizeOrphanInstallError(error instanceof Error ? error.message : String(error), name));
  }
  if ("error" in installed) {
    return rollbackIsolated(sanitizeOrphanInstallError(installed.error, name));
  }

  // Always preserve the original isolated folder in the orphan archive so skipped/deep/hidden files are never lost.
  const archivedTo = moveIntoOrphanArchive(isolatedPath, botId, `${name}.recovered`, DATA_DIR);
  cleanupEmptyRecoverParent();
  return archivedTo
    ? { skill: installed, skipped, archivedOriginal: true, archivedTo }
    : { skill: installed, skipped, archivedOriginal: false };
}
