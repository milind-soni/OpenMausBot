import { copyFileSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync, type Stats } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { flushLaterSaves } from "./save-batch.ts";
import { materializedRegistryRecords, readRegistryFolder, type RegistryPart } from "./registry-folder.ts";
import { DATA_TABLES, LEGACY_SIDECARS, SNAPSHOT_DATABASES, snapshotDatabases, tooLargeError } from "./workspace-backup-databases.ts";
import {
  browserProfileFolder, bytecodeCache, carriedTwice, dataEngineSpillPath,
  canOmitRuntimeLink, canOmitSpecialFile, excludedVmHomeRuntimePath, dataRelativePath, ephemeralWorkspaceTokenPath, examplePaths, excludedWorkspaceAuthPath,
  installedDependencyFolder, managedTaskSkillLink, nestedCacheFolder, pathUnder,
  portableWorkspaceConfig, redownloadedOrgLibraryPath, topLevelLinksOut,
  type FollowedTopLevelLink,
} from "./workspace-backup-policy.ts";
import { validRelative } from "./workspace-backup-paths.ts";
import {
  omittedAsTeamPrivate, routinesWithoutTeamPrivate, stripTeamPrivate,
  TEAM_PRIVATE_NOTE, teamPrivateAttachments, teamPrivateThreads, withoutTeamPrivate,
  type TeamPrivacy,
} from "./workspace-backup-team-private.ts";
import { userErrorThrown } from "./user-errors.ts";
import {
  assertLocalAuthOutsideSnapshot, countRoster, databaseCounts, excluded,
  EXCLUSION_NOTES, folder, forbiddenArchivePath, MAX_V2_BACKUP_ENTRIES, MAX_WORKSPACE_BACKUP_BYTES,
  privateJson, privateText, record, RESTORE_WARNING, writeJson,
} from "./workspace-backup-common.ts";
import {
  BackupInterruptedError, MAX_V2_CHUNK_MANIFEST_BYTES, writeV2DataChunk, type ChunkFileInput, type V2ChunkRecord,
} from "./workspace-backup-v2-format.ts";

export interface SerializedPrivacy {
  threads: string[];
  bots: string[];
  attachments: string[];
}

export interface ScanCounters {
  skippedLinks: number;
  skippedDependencies: number;
  skippedWorkLinks: number;
  copiedLinks: number;
  leftLinks: string[];
  leftLinksTotal?: number;
  leftProfiles: string[];
  leftProfilesTotal?: number;
  moved: FollowedTopLevelLink[];
  walked: FollowedTopLevelLink[];
  bots: number;
  groups: number;
  threads: number;
  messages: number;
  concurrentSkipped: number;
  concurrentExamples: string[];
}

function noteLeftLink(counters: ScanCounters, path: string): void {
  counters.leftLinksTotal = (counters.leftLinksTotal ?? counters.leftLinks.length) + 1;
  if (counters.leftLinks.length < 5) counters.leftLinks.push(path);
}

function noteLeftProfile(counters: ScanCounters, path: string): void {
  counters.leftProfilesTotal = (counters.leftProfilesTotal ?? counters.leftProfiles.length) + 1;
  if (counters.leftProfiles.length < 5) counters.leftProfiles.push(path);
}

export function serializePrivacy(privacy: TeamPrivacy | null): SerializedPrivacy | null {
  if (!privacy) return null;
  return { threads: [...privacy.threads], bots: [...privacy.bots], attachments: [...privacy.attachments] };
}

export function deserializePrivacy(raw: SerializedPrivacy | null): TeamPrivacy | null {
  if (!raw) return null;
  return { threads: new Set(raw.threads), bots: new Set(raw.bots), attachments: new Set(raw.attachments) };
}

export function buildWarnings(counters: ScanCounters, hasPrivacy: boolean): string[] {
  const warnings = [
    "Stop external editors and managed desktops before exporting; files written outside this server cannot be frozen by the backup gate.",
    "Conversation text and user files are not redacted and may contain secrets you pasted. Keep the encrypted backup private.",
    RESTORE_WARNING,
  ];
  if (hasPrivacy) warnings.push(TEAM_PRIVATE_NOTE);
  if (counters.skippedLinks) warnings.push(`${counters.skippedLinks} managed skill discovery link(s) were omitted and are recreated by the app.`);
  if (counters.skippedDependencies) warnings.push(`${counters.skippedDependencies} installed dependency folder(s) (node_modules or Python virtual environments) were omitted; reinstall them in the project after restoring.`);
  if (counters.moved.length) warnings.push(`${counters.moved.length} top-level item(s) of the data folder link to another place and were saved as copies of what they point to; restoring puts them back as regular folders and files: ${examplePaths(counters.moved.map((link) => link.name))}.`);
  if (counters.copiedLinks) warnings.push(`${counters.copiedLinks} symbolic link(s) inside a workspace were saved as copies of what they point to; restoring creates regular files and folders there.`);
  const leftProfilesTotal = counters.leftProfilesTotal ?? counters.leftProfiles.length;
  const leftLinksTotal = counters.leftLinksTotal ?? counters.leftLinks.length;
  if (leftProfilesTotal) warnings.push(`${leftProfilesTotal} browser profile folder(s) in bot folders were left out with their sign-ins, cookies and caches; sign in again after restoring: ${examplePaths(counters.leftProfiles)}.`);
  if (leftLinksTotal) warnings.push(`${leftLinksTotal} symbolic link(s) in bot folders were left out because they point to nothing or outside this backup: ${examplePaths(counters.leftLinks)}.`);
  if (counters.skippedWorkLinks) warnings.push(`${counters.skippedWorkLinks} symbolic link(s) in conversation work folders were omitted; what they point to is outside this backup.`);
  if (counters.concurrentSkipped) warnings.push(`${counters.concurrentSkipped} workspace file(s) changed or were removed while the background backup ran and were omitted: ${examplePaths(counters.concurrentExamples)}.`);
  return warnings;
}

export { EXCLUSION_NOTES };

function sanitizeTopLevelFile(
  path: string,
  source: string,
  root: string,
  privacy: TeamPrivacy | null,
  inlineRegistry?: Partial<Record<RegistryPart, unknown>>,
): Buffer | null {
  const part: RegistryPart | null = path === "bots.json" ? "bots" : path === "groups.json" ? "rooms" : null;
  const inline = part
    ? (inlineRegistry?.[part] ?? (privacy && part === "bots"
      ? readRegistryFolder(root, { read: privateText, at: { bots: source } }).records("bots")
      : materializedRegistryRecords(root, part, { read: privateText, at: { [part]: source } })))
    : undefined;
  if (inline !== undefined) {
    return Buffer.from(JSON.stringify(privacy && part === "bots" ? withoutTeamPrivate(inline, privacy) : inline), "utf8");
  }
  if (path === "config.json") {
    return Buffer.from(JSON.stringify(portableWorkspaceConfig(privateJson(source))), "utf8");
  }
  if (privacy && (path === "routines.json" || path === "routines-events.json")) {
    const bots = inlineRegistry?.bots ?? readRegistryFolder(root, { read: privateText }).records("bots");
    return Buffer.from(JSON.stringify(routinesWithoutTeamPrivate(privateJson(source), bots, privacy)), "utf8");
  }
  if (path === "webhooks.json" || path === "webhooks-events.json") {
    const value = privateJson(source);
    if (!record(value)) throw new Error("Invalid webhook definitions in workspace backup.");
    if (Array.isArray(value.webhooks)) for (const webhook of value.webhooks) if (record(webhook)) { delete webhook.secretHash; delete webhook.sealedSecret; }
    if (Array.isArray(value.deleted)) for (const entry of value.deleted) if (record(entry) && record(entry.webhook)) delete entry.webhook.sealedSecret;
    return Buffer.from(JSON.stringify(value), "utf8");
  }
  return null;
}

function resolveSymlinkEntry(
  source: string,
  path: string,
  name: string,
  prefix: string,
  root: string,
  dataDir: string,
  chain: readonly string[],
  counters: ScanCounters,
  privacy: TeamPrivacy | null,
): { source: string; stat: Stats } | "skip" {
  if (path.startsWith("team-files/")) {
    counters.skippedWorkLinks++;
    return "skip";
  }
  if (path.startsWith("task-workspaces/")) {
    if (managedTaskSkillLink(source, path, [root, resolve(dataDir)])) counters.skippedLinks++;
    else counters.skippedWorkLinks++;
    return "skip";
  }
  const leave = canOmitRuntimeLink(path);
  let target: string;
  try { target = realpathSync(source); }
  catch {
    if (leave) { noteLeftLink(counters, path); return "skip"; }
    throw new Error(`Cannot back up dangling symbolic link: ${path}`);
  }
  const rel = dataRelativePath(root, prefix ? counters.walked : [], target);
  const followed = rel === undefined && !prefix;
  let portableRel: string | undefined;
  if (!followed) {
    if (rel === undefined) {
      if (leave) { noteLeftLink(counters, path); return "skip"; }
      throw new Error(`Cannot back up symbolic link outside the workspace: ${path}`);
    }
    portableRel = rel.replaceAll("\\", "/");
    if (/^workspaces\/[^/]+\/\.(?:claude|agents|grok)\/skills\/[^/]+$/.test(path) &&
      portableRel.startsWith(`workspaces/${path.split("/")[1]}/skills/`)) {
      counters.skippedLinks++;
      return "skip";
    }
    const workspace = /^workspaces\/[^/]+\//.exec(path)?.[0];
    if (!workspace || !portableRel.startsWith(workspace)) {
      throw new Error(`Cannot back up user-created symbolic link; replace it with regular files first: ${path}`);
    }
    const top = portableRel.split("/")[0]!;
    if (excluded(top) || excludedVmHomeRuntimePath(portableRel) || excludedWorkspaceAuthPath(portableRel) || ephemeralWorkspaceTokenPath(portableRel) ||
      redownloadedOrgLibraryPath(portableRel) || dataEngineSpillPath(portableRel) || forbiddenArchivePath(portableRel) ||
      (privacy && omittedAsTeamPrivate(portableRel, privacy))) {
      if (excludedWorkspaceAuthPath(portableRel) || forbiddenArchivePath(portableRel)) noteLeftLink(counters, path);
      return "skip";
    }
  }
  if (chain.some((dir) => pathUnder(target, dir) !== undefined)) {
    throw userErrorThrown("serverError.backup.recursiveLink", { path });
  }
  if (followed && carriedTwice(counters.moved, target)) {
    throw new Error(`Cannot back up user-created symbolic link; replace it with regular files first: ${path}`);
  }
  const stat = lstatSync(target);
  const targetName = basename(target);
  if (installedDependencyFolder(target, targetName, stat)) { counters.skippedDependencies++; return "skip"; }
  if (bytecodeCache(targetName, stat)) return "skip";
  if (portableRel !== undefined && nestedCacheFolder(portableRel, targetName, stat)) return "skip";
  if (browserProfileFolder(target, stat)) { noteLeftProfile(counters, path); return "skip"; }
  if (followed) counters.moved.push({ name, target });
  else counters.copiedLinks++;
  return { source: target, stat };
}

export async function snapshotCoreChunk(options: {
  db: DatabaseSync;
  dataDir: string;
  jobDir: string;
  jobId: string;
  salt: Buffer;
  masterKey: Buffer;
  inlineRegistry?: Partial<Record<RegistryPart, unknown>>;
}): Promise<{ chunkRecord: V2ChunkRecord; counters: ScanCounters; privacy: TeamPrivacy | null }> {
  const { db, dataDir, jobDir, jobId, salt, masterKey, inlineRegistry } = options;
  flushLaterSaves();
  const root = realpathSync(dataDir);
  const linksOut = topLevelLinksOut(root);
  assertLocalAuthOutsideSnapshot(dataDir, linksOut);

  const coreStage = join(jobDir, "core-stage");
  folder(coreStage);
  const coreStageReal = realpathSync(coreStage);
  const chunksDir = join(jobDir, "chunks");
  folder(chunksDir);

  try {
    await snapshotDatabases(root, coreStage);
    const teamPrivate = teamPrivateThreads({ starters: join(root, "thread-starters.json"), registry: readRegistryFolder(root) });
    const privacy = teamPrivate && { ...teamPrivate, attachments: teamPrivateAttachments(root, join(coreStage, SNAPSHOT_DATABASES["messages.db"]!), teamPrivate) };
    if (privacy) {
      stripTeamPrivate({ messages: join(coreStage, SNAPSHOT_DATABASES["messages.db"]!), runtime: join(coreStage, SNAPSHOT_DATABASES["runtime.db"]!) }, privacy);
    }
    const walked = linksOut.filter((link) => !excluded(link.name) && !LEGACY_SIDECARS.has(link.name) && !(privacy && omittedAsTeamPrivate(link.name, privacy)));
    const counters: ScanCounters = {
      skippedLinks: 0, skippedDependencies: 0, skippedWorkLinks: 0, copiedLinks: 0,
      leftLinks: [], leftLinksTotal: 0, leftProfiles: [], leftProfilesTotal: 0, moved: [], walked,
      bots: 0, groups: 0, threads: 0, messages: 0,
      concurrentSkipped: 0, concurrentExamples: [],
    };

    const coreItems: ChunkFileInput[] = [];
    const pendingRootEntries: Array<{ path: string; fsPath: string; type: "file" | "directory"; size: number; mode: number }> = [];
    const pendingDirs: Array<{ dirPath: string; fsPath: string; chain: string[] }> = [];
    const seenLower = new Map<string, string>();
    const claimPath = (path: string) => {
      const lower = path.toLowerCase();
      const twin = seenLower.get(lower);
      if (twin) throw new Error(`Cannot back up names that differ only by letter case, which collide on Windows and macOS; rename one first: ${twin} and ${path}`);
      seenLower.set(lower, path);
    };

    const rosterDir = join(coreStage, "roster");
    folder(rosterDir);

    for (const name of readdirSync(root).sort()) {
      if (excluded(name) || LEGACY_SIDECARS.has(name)) continue;
      if (excludedWorkspaceAuthPath(name) || ephemeralWorkspaceTokenPath(name) || redownloadedOrgLibraryPath(name) || dataEngineSpillPath(name)) continue;
      if (privacy && omittedAsTeamPrivate(name, privacy)) continue;
      if (forbiddenArchivePath(name)) throw new Error("A workspace filename conflicts with a protected authentication or runtime path.");

      let source = join(root, name);
      let stat = lstatSync(source);
      if (installedDependencyFolder(source, name, stat)) { counters.skippedDependencies++; continue; }
      if (bytecodeCache(name, stat)) continue;
      if (!validRelative(name)) {
        throw new Error(`Cannot back up a name that cannot be restored on every supported platform, such as one with ":" or "\\", a trailing dot or space, or a Windows device name like CON or AUX; rename it first: ${name}`);
      }
      if (stat.isSymbolicLink()) {
        const resolved = resolveSymlinkEntry(source, name, name, "", root, dataDir, [root], counters, privacy);
        if (resolved === "skip") continue;
        source = resolved.source;
        stat = resolved.stat;
      }

      claimPath(name);
      if (stat.isDirectory()) {
        if (name === "bots") {
          coreItems.push({ path: name, type: "directory", mode: 0o700 });
          pendingDirs.push({ dirPath: name, fsPath: source, chain: [root, source] });
          for (const botId of readdirSync(source).sort()) {
            const botDir = join(source, botId);
            const botRel = `bots/${botId}`;
            if (privacy && omittedAsTeamPrivate(botRel, privacy)) continue;
            const botStat = lstatSync(botDir);
            if (!botStat.isDirectory() || botStat.isSymbolicLink() || !validRelative(botRel)) continue;
            let addedBotDir = false;
            for (const dbName of ["data.duckdb", "data.duckdb.wal"]) {
              const dbPath = join(botDir, dbName);
              const dbRel = `${botRel}/${dbName}`;
              if (!existsSync(dbPath)) continue;
              if (privacy && omittedAsTeamPrivate(dbRel, privacy)) continue;
              const dbStat = lstatSync(dbPath);
              if (!dbStat.isFile() || dbStat.isSymbolicLink()) continue;
              if (!addedBotDir) {
                claimPath(botRel);
                coreItems.push({ path: botRel, type: "directory", mode: 0o700 });
                addedBotDir = true;
              }
              claimPath(dbRel);
              coreItems.push({ path: dbRel, type: "file", mode: 0o600, sourcePath: dbPath });
            }
          }
        } else {
          pendingRootEntries.push({ path: name, fsPath: source, type: "directory", size: 0, mode: 0o700 });
          pendingDirs.push({ dirPath: name, fsPath: source, chain: [root, source] });
        }
      } else if (stat.isFile()) {
        const sanitized = sanitizeTopLevelFile(name, source, root, privacy, inlineRegistry);
        if (sanitized !== null) {
          coreItems.push({ path: name, type: "file", mode: 0o600, content: sanitized });
          if (name === "bots.json" || name === "groups.json") writeJson(join(rosterDir, name), JSON.parse(sanitized.toString("utf8")));
        } else if (SNAPSHOT_DATABASES[name] || name === "bots.json" || name === "groups.json" || name === "thread-starters.json") {
          const effectiveSource = SNAPSHOT_DATABASES[name] ? join(coreStage, SNAPSHOT_DATABASES[name]) : source;
          coreItems.push({ path: name, type: "file", mode: stat.mode & 0o100 ? 0o700 : 0o600, sourcePath: effectiveSource });
          if (name === "bots.json" || name === "groups.json") copyFileSync(source, join(rosterDir, name));
        } else {
          pendingRootEntries.push({ path: name, fsPath: source, type: "file", size: stat.size, mode: stat.mode & 0o100 ? 0o700 : 0o600 });
        }
      } else {
        throw new Error(`Cannot back up special or live runtime file: ${name}`);
      }
    }

    counters.bots = countRoster(rosterDir, "bots");
    counters.groups = countRoster(rosterDir, "rooms");
    const dbStats = databaseCounts(join(coreStage, SNAPSHOT_DATABASES["messages.db"]!));
    counters.threads = dbStats.threads;
    counters.messages = dbStats.messages;

    const coreFile = "000000.ombpart";
    const { record: chunkRecord, manifestEntries } = writeV2DataChunk({
      destination: join(chunksDir, coreFile),
      masterKey,
      jobId,
      salt,
      chunkIndex: 0,
      kind: "core",
      items: coreItems,
      allowedRoots: [root, coreStageReal, ...counters.moved.map((link) => link.target)],
    });
    if (chunkRecord.plainBytes > MAX_WORKSPACE_BACKUP_BYTES) {
      const dataBytes = manifestEntries.filter((entry) => entry.type === "file" && DATA_TABLES.test(entry.path)).reduce((sum, e) => sum + e.size, 0);
      throw tooLargeError(chunkRecord.plainBytes, dataBytes);
    }

    db.exec("BEGIN");
    try {
      const insertEntry = db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index, special_kind) VALUES (?, ?, ?, ?, ?, ?, 0, 'core')");
      for (const entry of manifestEntries) {
        insertEntry.run(entry.path, entry.path.toLowerCase(), "", entry.type, entry.size, entry.mode);
      }
      const insertBulkEntry = db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index, special_kind) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)");
      for (const entry of pendingRootEntries) {
        insertBulkEntry.run(entry.path, entry.path.toLowerCase(), entry.fsPath, entry.type, entry.size, entry.mode);
      }
      db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, cipher_bytes, cipher_sha256, file_name, committed_at) VALUES (0, 'core', 'committed', ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(chunkRecord.entries, chunkRecord.files, chunkRecord.directories, chunkRecord.plainBytes, chunkRecord.cipherBytes, chunkRecord.cipherSha256, coreFile, Date.now());
      const insertDir = db.prepare("INSERT INTO scan_queue (dir_path, fs_path, chain_json, status) VALUES (?, ?, ?, 'pending')");
      for (const dir of pendingDirs) insertDir.run(dir.dirPath, dir.fsPath, JSON.stringify(dir.chain));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    return { chunkRecord, counters, privacy };
  } finally {
    rmSync(coreStage, { recursive: true, force: true });
  }
}

export function scanNextBatch(options: {
  db: DatabaseSync;
  dataDir: string;
  root: string;
  counters: ScanCounters;
  privacy: TeamPrivacy | null;
  jobId?: string;
  maxDirs?: number;
  shouldStop?: () => "pause" | "cancel" | null;
}): { done: boolean; addedEntries: number } {
  const { db, dataDir, root, counters, privacy, jobId, maxDirs = 64, shouldStop } = options;
  const rows = db.prepare("SELECT id, dir_path, fs_path, chain_json FROM scan_queue ORDER BY id LIMIT ?").all(maxDirs) as Array<{
    id: number; dir_path: string; fs_path: string; chain_json: string;
  }>;
  if (!rows.length) return { done: true, addedEntries: 0 };

  const selectExisting = db.prepare("SELECT path, type, special_kind FROM entries WHERE path_lower = ?");
  const insertEntry = db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index, special_kind) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)");
  const insertQueue = db.prepare("INSERT INTO scan_queue (dir_path, fs_path, chain_json, status) VALUES (?, ?, ?, 'pending')");
  const markDone = db.prepare("DELETE FROM scan_queue WHERE id = ?");
  const saveCounters = jobId ? db.prepare("UPDATE job SET counters_json = ?, updated_at = ? WHERE id = ?") : null;

  let addedEntries = 0;
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      const stop = shouldStop?.();
      if (stop) {
        if (stop === "pause" && saveCounters && jobId) saveCounters.run(JSON.stringify(counters), Date.now(), jobId);
        db.exec("COMMIT");
        throw new BackupInterruptedError(stop);
      }
      const prefix = row.dir_path;
      const chain = JSON.parse(row.chain_json) as string[];
      let dirStat: Stats;
      try { dirStat = lstatSync(row.fs_path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          markDone.run(row.id);
          continue;
        }
        throw error;
      }
      const dirName = basename(row.fs_path);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || installedDependencyFolder(row.fs_path, dirName, dirStat) ||
        bytecodeCache(dirName, dirStat) || nestedCacheFolder(prefix, dirName, dirStat) || browserProfileFolder(row.fs_path, dirStat)) {
        markDone.run(row.id);
        continue;
      }
      let names: string[];
      try {
        names = readdirSync(row.fs_path).sort();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
          markDone.run(row.id);
          continue;
        }
        throw error;
      }

      for (const name of names) {
        const path = `${prefix}/${name}`;
        if (excludedVmHomeRuntimePath(path) || excludedWorkspaceAuthPath(path) || ephemeralWorkspaceTokenPath(path) || redownloadedOrgLibraryPath(path) || dataEngineSpillPath(path)) continue;
        if (privacy && omittedAsTeamPrivate(path, privacy)) continue;
        if (forbiddenArchivePath(path)) throw new Error("A workspace filename conflicts with a protected authentication or runtime path.");

        let source = join(row.fs_path, name);
        let stat;
        try { stat = lstatSync(source); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (installedDependencyFolder(source, name, stat)) { counters.skippedDependencies++; continue; }
        if (bytecodeCache(name, stat)) continue;
        if (nestedCacheFolder(path, name, stat) || canOmitSpecialFile(path, stat)) continue;
        if (browserProfileFolder(source, stat)) { noteLeftProfile(counters, path); continue; }
        if (!validRelative(path)) {
          throw new Error(`Cannot back up a name that cannot be restored on every supported platform, such as one with ":" or "\\", a trailing dot or space, or a Windows device name like CON or AUX; rename it first: ${path}`);
        }

        if (stat.isSymbolicLink()) {
          const resolved = resolveSymlinkEntry(source, path, name, prefix, root, dataDir, chain, counters, privacy);
          if (resolved === "skip") continue;
          source = resolved.source;
          stat = resolved.stat;
        }

        const existing = selectExisting.get(path.toLowerCase()) as { path: string; type: string; special_kind: string | null } | undefined;
        if (existing) {
          if (existing.special_kind === "core" && existing.path === path) {
            if (existing.type === "directory" && stat.isDirectory()) insertQueue.run(path, source, JSON.stringify([...chain, source]));
            else if (existing.type !== (stat.isDirectory() ? "directory" : "file")) {
              throw new Error(`Cannot back up a core item whose type changed during backup: ${path}`);
            }
            continue;
          }
          throw new Error(`Cannot back up names that differ only by letter case, which collide on Windows and macOS; rename one first: ${existing.path} and ${path}`);
        }

        if (stat.isDirectory()) {
          insertEntry.run(path, path.toLowerCase(), source, "directory", 0, 0o700);
          insertQueue.run(path, source, JSON.stringify([...chain, source]));
          addedEntries++;
        } else if (stat.isFile()) {
          const mode = stat.mode & 0o100 ? 0o700 : 0o600;
          insertEntry.run(path, path.toLowerCase(), source, "file", stat.size, mode);
          addedEntries++;
        } else {
          throw new Error(`Cannot back up special or live runtime file: ${path}`);
        }
      }
      markDone.run(row.id);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (!(error instanceof BackupInterruptedError)) {
      try { db.exec("ROLLBACK"); } catch {}
    }
    throw error;
  }

  const remaining = db.prepare("SELECT 1 FROM scan_queue LIMIT 1").get();
  return { done: remaining === undefined, addedEntries };
}

/** Partitions all unscoped bulk entries in `state.db` into bounded chunks (`chunk_index = 1..K`). Idempotent across restarts. */
export function planBulkChunks(db: DatabaseSync, maxEntries: number, maxBytes: number): { totalChunks: number; totalEntries: number; totalBytes: number } {
  const alreadyPlanned = db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE kind = 'bulk'").get() as { n: number };
  if (alreadyPlanned.n === 0) {
    const updateEntry = db.prepare("UPDATE entries SET chunk_index = ? WHERE id = ?");
    const insertChunk = db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, file_name) VALUES (?, 'bulk', 'pending', ?, ?, ?, ?, ?)");
    db.exec("BEGIN");
    try {
      let chunkIndex = 1;
      let chunkEntries = 0;
      let chunkFiles = 0;
      let chunkDirs = 0;
      let chunkBytes = 0;
      let chunkManifestBytes = 0;
      const flushChunk = () => {
        if (!chunkEntries) return;
        const fileName = `${String(chunkIndex).padStart(6, "0")}.ombpart`;
        insertChunk.run(chunkIndex, chunkEntries, chunkFiles, chunkDirs, chunkBytes, fileName);
        chunkIndex++;
        chunkEntries = 0;
        chunkFiles = 0;
        chunkDirs = 0;
        chunkBytes = 0;
        chunkManifestBytes = 0;
      };
      for (const row of db.prepare("SELECT id, path, type, size FROM entries WHERE chunk_index IS NULL ORDER BY id").iterate() as Iterable<{ id: number; path: string; type: string; size: number }>) {
        const entryManifestBytes = Buffer.byteLength(JSON.stringify(row.path), "utf8") + (row.type === "file" ? 160 : 80);
        if (chunkEntries > 0 && (
          chunkEntries >= maxEntries ||
          (chunkBytes > 0 && chunkBytes + row.size > maxBytes) ||
          chunkManifestBytes + entryManifestBytes > MAX_V2_CHUNK_MANIFEST_BYTES
        )) {
          flushChunk();
        }
        updateEntry.run(chunkIndex, row.id);
        chunkEntries++;
        chunkManifestBytes += entryManifestBytes;
        if (row.type === "file") { chunkFiles++; chunkBytes += row.size; }
        else chunkDirs++;
      }
      flushChunk();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const totals = db.prepare("SELECT COUNT(*) AS chunks, COALESCE(SUM(entries_count), 0) AS entries, COALESCE(SUM(plain_bytes), 0) AS bytes FROM chunks").get() as {
    chunks: number; entries: number; bytes: number;
  };
  const totalEntries = Number(totals.entries);
  const totalBytes = Number(totals.bytes);
  if (totalEntries > MAX_V2_BACKUP_ENTRIES) {
    throw new Error(`The workspace exceeds the ${MAX_V2_BACKUP_ENTRIES.toLocaleString("en-US")}-entry backup limit.`);
  }
  if (totalBytes > MAX_WORKSPACE_BACKUP_BYTES) {
    const dataRow = db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM entries WHERE type = 'file' AND (path LIKE 'bots/%/data.duckdb' OR path LIKE 'bots/%/data.duckdb.wal')").get() as { n: number };
    throw tooLargeError(totalBytes, Number(dataRow.n));
  }
  return { totalChunks: Number(totals.chunks), totalEntries, totalBytes };
}
