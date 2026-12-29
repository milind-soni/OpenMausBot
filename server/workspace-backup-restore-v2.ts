import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync,
  openSync, readdirSync, readSync, rmSync, writeSync,
} from "node:fs";
import { join, posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import type { WorkspaceBackupPreviewProgress, WorkspaceBackupSummary } from "../shared/workspace-backup.ts";
import { WORKSPACE_BACKUP_CLIENT_KEYS } from "../shared/workspace-backup-client.ts";
import { readBackupBytes } from "./workspace-backup-io.ts";
import { validRelative } from "./workspace-backup-paths.ts";
import { portableWorkspaceConfig } from "./workspace-backup-policy.ts";
import {
  countRoster, databaseCounts, ensurePrivateDir, folder, forbiddenArchivePath, hashFile, jobPath,
  MAX_V2_BACKUP_ENTRIES, MAX_WORKSPACE_BACKUP_BYTES, MAX_WORKSPACE_BACKUP_UPLOAD_BYTES, OPEN_READ_FLAGS,
  passwordKey, privateJson, record, UUID_V4, writeJson,
} from "./workspace-backup-common.ts";
import {
  CHUNK_FLAG_BULK, CHUNK_FLAG_CORE, CHUNK_FLAG_INDEX, CHUNK_FRAME_OVERHEAD,
  decodeV2Footer, decodeV2Header, decryptV2ChunkFromFd, extractAuthenticatedV2ChunkTar,
  FOOTER_V2_BYTES, HEADER_V2_BYTES, INDEX_CHUNK_INDEX, MAX_V2_INDEX_BYTES,
  type V2Entry, type V2Index,
} from "./workspace-backup-v2-format.ts";

export interface StagedV2Manifest extends V2Index {}

export function isV2StagedManifest(value: unknown): value is StagedV2Manifest {
  return record(value) && value.archiveVersion === 2 && value.format === "openmaus.workspace-backup";
}

export function validateV2Index(value: unknown): V2Index {
  if (!record(value) || value.format !== "openmaus.workspace-backup" || value.archiveVersion !== 2 || !record(value.summary) ||
    value.summary.format !== "openmaus.workspace-backup" || value.summary.version !== 1 ||
    typeof value.summary.id !== "string" || !UUID_V4.test(value.summary.id) ||
    typeof value.summary.createdAt !== "string" || !Number.isFinite(Date.parse(value.summary.createdAt)) ||
    typeof value.summary.appVersion !== "string" ||
    typeof value.sourceDataDir !== "string" || !(posix.isAbsolute(value.sourceDataDir) || win32.isAbsolute(value.sourceDataDir)) ||
    value.sourceDataDir.length > 4096 || value.sourceDataDir.includes("\0") ||
    value.sourceDataDir === posix.parse(value.sourceDataDir).root || value.sourceDataDir === win32.parse(value.sourceDataDir).root ||
    value.sourceDataDir.replaceAll("\\", "/").split("/").some((part) => part === "." || part === "..") ||
    Object.keys(value).some((key) => !["format", "archiveVersion", "summary", "sourceDataDir", "clientState", "chunks"].includes(key)) ||
    Object.keys(value.summary).some((key) => !["format", "version", "id", "createdAt", "appVersion", "files", "directories", "bytes", "bots", "groups", "threads", "messages", "exclusions", "warnings"].includes(key)) ||
    !record(value.clientState) || !Object.values(value.clientState).every((item) => typeof item === "string") ||
    !Array.isArray(value.chunks) || value.chunks.length === 0 || value.chunks.length > 500_000) {
    throw new Error("Invalid or unsupported workspace backup metadata.");
  }
  if (Object.keys(value.clientState).some((key) => !WORKSPACE_BACKUP_CLIENT_KEYS.includes(key as typeof WORKSPACE_BACKUP_CLIENT_KEYS[number])) ||
    Buffer.byteLength(JSON.stringify(value.clientState)) > 2 * 1024 ** 2) {
    throw new Error("Invalid or oversized workspace client preferences.");
  }
  for (const key of ["files", "directories", "bytes", "bots", "groups", "threads", "messages"] as const) {
    if (!Number.isSafeInteger(value.summary[key]) || (value.summary[key] as number) < 0) throw new Error("Invalid workspace backup summary.");
  }
  for (const key of ["exclusions", "warnings"] as const) {
    if (!Array.isArray(value.summary[key]) || !value.summary[key].every((item) => typeof item === "string")) throw new Error("Invalid workspace backup summary.");
  }
  let sumFiles = 0;
  let sumDirs = 0;
  let sumBytes = 0;
  for (let i = 0; i < value.chunks.length; i++) {
    const chunk = value.chunks[i];
    if (!record(chunk) || chunk.index !== i || !["core", "bulk"].includes(String(chunk.kind)) ||
      !Number.isSafeInteger(chunk.entries) || (chunk.entries as number) < 0 ||
      !Number.isSafeInteger(chunk.files) || (chunk.files as number) < 0 ||
      !Number.isSafeInteger(chunk.directories) || (chunk.directories as number) < 0 ||
      (chunk.files as number) + (chunk.directories as number) !== (chunk.entries as number) ||
      !Number.isSafeInteger(chunk.plainBytes) || (chunk.plainBytes as number) < 0 ||
      !Number.isSafeInteger(chunk.cipherBytes) || (chunk.cipherBytes as number) < CHUNK_FRAME_OVERHEAD ||
      typeof chunk.cipherSha256 !== "string" || !/^[0-9a-f]{64}$/.test(chunk.cipherSha256)) {
      throw new Error("Invalid chunk metadata in workspace backup index.");
    }
    sumFiles += chunk.files as number;
    sumDirs += chunk.directories as number;
    sumBytes += chunk.plainBytes as number;
  }
  if (sumFiles !== value.summary.files || sumDirs !== value.summary.directories || sumBytes !== value.summary.bytes ||
    sumBytes > MAX_WORKSPACE_BACKUP_BYTES || sumFiles + sumDirs > MAX_V2_BACKUP_ENTRIES) {
    throw new Error("Workspace backup chunk index does not match its summary.");
  }
  return value as unknown as V2Index;
}

function validateV2Entry(raw: unknown): V2Entry {
  if (!record(raw) || typeof raw.path !== "string" || !validRelative(raw.path) || forbiddenArchivePath(raw.path) ||
    Object.keys(raw).some((key) => !["path", "type", "size", "mode", "sha256"].includes(key)) ||
    !["file", "directory"].includes(String(raw.type)) || !Number.isSafeInteger(raw.size) || (raw.size as number) < 0 ||
    ![0o600, 0o700].includes(raw.mode as number)) {
    throw new Error("Unsafe or duplicate workspace backup entry.");
  }
  if (raw.type === "file") {
    if (typeof raw.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(raw.sha256)) throw new Error("A backup file has no valid checksum.");
  } else if (raw.size !== 0) {
    throw new Error("A backup directory has an invalid size.");
  }
  return raw as unknown as V2Entry;
}

function checkVersionCompatibility(backupVersion: string, currentAppVersion?: string): void {
  const versions = [backupVersion, currentAppVersion ?? ""].map((v) => /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v)?.slice(1).map(Number));
  if (versions[0] && versions[1]) {
    for (let i = 0; i < 3; i++) {
      if (versions[0][i]! > versions[1][i]!) throw new Error("This backup was made by a newer OpenMausBot version. Update the app before restoring it.");
      if (versions[0][i]! < versions[1][i]!) break;
    }
  }
}

export function forEachStagedV2Entry(stagedDir: string, visit: (entry: V2Entry) => void): void {
  const path = join(stagedDir, "entries.ndjson");
  const fd = openSync(path, OPEN_READ_FLAGS);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Staged workspace entries list is invalid.");
    const buf = Buffer.allocUnsafe(256 * 1024);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    const drainLines = () => {
      let start = 0;
      for (;;) {
        const nl = carry.indexOf("\n", start);
        if (nl < 0) break;
        if (nl > start) visit(validateV2Entry(JSON.parse(carry.slice(start, nl))));
        start = nl + 1;
      }
      if (start > 0) carry = carry.slice(start);
    };
    for (;;) {
      const count = readSync(fd, buf, 0, buf.length, null);
      if (count === 0) break;
      carry += decoder.write(buf.subarray(0, count));
      drainLines();
    }
    carry += decoder.end();
    drainLines();
    if (carry.length) visit(validateV2Entry(JSON.parse(carry)));
  } finally { closeSync(fd); }
}

function validateStagedCoreInvariants(dataDir: string, summary: WorkspaceBackupSummary): void {
  if (countRoster(dataDir, "bots") !== summary.bots || countRoster(dataDir, "rooms") !== summary.groups) {
    throw new Error("The backup roster does not match its summary.");
  }
  if (existsSync(join(dataDir, "config.json"))) {
    const config = privateJson(join(dataDir, "config.json"));
    if (JSON.stringify(config) !== JSON.stringify(portableWorkspaceConfig(config))) {
      throw new Error("Workspace backup contains non-portable connection settings.");
    }
  }
  for (const name of ["webhooks.json", "webhooks-events.json"]) if (existsSync(join(dataDir, name))) {
    const value = privateJson(join(dataDir, name));
    const carries = (webhook: unknown, fields: string[]) => record(webhook) && fields.some((field) => Object.hasOwn(webhook, field));
    if (!record(value) || Array.isArray(value.webhooks) && value.webhooks.some((webhook) => carries(webhook, ["secretHash", "sealedSecret"]))
      || Array.isArray(value.deleted) && value.deleted.some((entry) => record(entry) && carries(entry.webhook, ["sealedSecret"]))) {
      throw new Error("Workspace backup contains webhook credentials.");
    }
  }
  const counts = databaseCounts(join(dataDir, "messages.db"));
  if (counts.messages !== summary.messages || counts.threads !== summary.threads) {
    throw new Error("The message database does not match the backup summary.");
  }
}

export function validateStagedV2(stagedDir: string): StagedV2Manifest {
  const index = validateV2Index(privateJson(join(stagedDir, "manifest.json"), MAX_V2_INDEX_BYTES));
  const dataRoot = join(stagedDir, "data");
  const checkDbPath = join(stagedDir, ".verify-index.db");
  rmSync(checkDbPath, { force: true });
  const db = new DatabaseSync(checkDbPath);
  try {
    db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; CREATE TABLE declared (path TEXT PRIMARY KEY, path_lower TEXT UNIQUE NOT NULL, type TEXT NOT NULL);");
    const insert = db.prepare("INSERT INTO declared (path, path_lower, type) VALUES (?, ?, ?)");
    const selectExact = db.prepare("SELECT type FROM declared WHERE path = ?");
    const hashScratch = Buffer.allocUnsafe(256 * 1024);
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    db.exec("BEGIN");
    forEachStagedV2Entry(stagedDir, (entry) => {
      try { insert.run(entry.path, entry.path.toLowerCase(), entry.type); }
      catch { throw new Error("Unsafe or duplicate workspace backup entry."); }
      const fullPath = join(dataRoot, entry.path);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink() || (entry.type === "file" ? !stat.isFile() || stat.size !== entry.size : !stat.isDirectory())) {
        throw new Error("Staged workspace files do not match the backup manifest.");
      }
      if (entry.type === "file") {
        if (hashFile(fullPath, hashScratch) !== entry.sha256) throw new Error("A workspace backup file failed its checksum.");
        files++;
        bytes += entry.size;
      } else {
        dirs++;
      }
      if (process.platform !== "win32" && (stat.mode & 0o777) !== entry.mode) chmodSync(fullPath, entry.mode);
    });
    db.exec("COMMIT");

    if (files !== index.summary.files || dirs !== index.summary.directories || bytes !== index.summary.bytes) {
      throw new Error("Workspace backup contents do not match their summary or exceed the limit.");
    }
    const verifiedParents = new Set<string>();
    for (const row of db.prepare("SELECT path FROM declared").iterate() as Iterable<{ path: string }>) {
      let slash = row.path.lastIndexOf("/");
      while (slash > 0) {
        const parentPath = row.path.slice(0, slash);
        if (verifiedParents.has(parentPath)) break;
        const parent = selectExact.get(parentPath) as { type: string } | undefined;
        if (parent?.type !== "directory") throw new Error("A backup entry has an unsafe parent.");
        verifiedParents.add(parentPath);
        slash = parentPath.lastIndexOf("/");
      }
    }
    const inspect = (root: string, prefix = "") => {
      for (const name of readdirSync(root)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (selectExact.get(rel) === undefined) throw new Error("Staged workspace contains files absent from its manifest.");
        const stat = lstatSync(join(root, name));
        if (stat.isSymbolicLink()) throw new Error("Staged workspace contains a symbolic link.");
        if (stat.isDirectory()) inspect(join(root, name), rel);
      }
    };
    inspect(dataRoot);
    validateStagedCoreInvariants(dataRoot, index.summary);
    return index;
  } finally {
    try { db.close(); } catch {}
    rmSync(checkDbPath, { force: true });
    rmSync(`${checkDbPath}-wal`, { force: true });
    rmSync(`${checkDbPath}-shm`, { force: true });
  }
}

export async function stageV2WorkspaceBackup(
  dataDir: string,
  archivePath: string,
  options: { password: string; currentAppVersion?: string; onProgress?: (progress: WorkspaceBackupPreviewProgress) => void },
  jobId?: string,
): Promise<{ id: string; summary: WorkspaceBackupSummary }> {
  const id = jobId ?? randomUUID();
  const directory = jobPath(dataDir, id);
  mkdirSync(directory, { mode: 0o700 });
  const staged = join(directory, "staged");
  const stagedData = join(staged, "data");
  folder(stagedData);

  const archiveFd = openSync(archivePath, OPEN_READ_FLAGS);
  let masterKey: Buffer | undefined;
  let stageDb: DatabaseSync | undefined;
  let entriesFd: number | undefined;
  const stageDbPath = join(directory, "stage-index.db");
  const chunkTmpPath = join(directory, "chunk.tar.tmp");

  try {
    const stat = fstatSync(archiveFd);
    if (!stat.isFile() || stat.size < HEADER_V2_BYTES + FOOTER_V2_BYTES || stat.size > MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) {
      throw new Error("Invalid or oversized workspace backup file.");
    }
    const headerBuf = Buffer.alloc(HEADER_V2_BYTES);
    const footerBuf = Buffer.alloc(FOOTER_V2_BYTES);
    if (!readBackupBytes(archiveFd, headerBuf, 0) || !readBackupBytes(archiveFd, footerBuf, stat.size - FOOTER_V2_BYTES)) {
      throw new Error("This is not a supported encrypted workspace backup.");
    }
    const header = decodeV2Header(headerBuf);
    const footer = decodeV2Footer(footerBuf);
    if (header.jobId !== footer.jobId) throw new Error("The backup file header and footer do not match. Nothing was restored.");
    if (footer.indexOffset < HEADER_V2_BYTES || footer.indexLength < CHUNK_FRAME_OVERHEAD ||
      footer.indexLength > MAX_V2_INDEX_BYTES + CHUNK_FRAME_OVERHEAD ||
      footer.indexOffset + footer.indexLength + FOOTER_V2_BYTES !== stat.size) {
      throw new Error("The backup file structure is damaged or incomplete. Nothing was restored.");
    }

    masterKey = await passwordKey(options.password, header.salt);
    const indexPlain = decryptV2ChunkFromFd({
      fd: archiveFd,
      offset: footer.indexOffset,
      expectedLength: footer.indexLength,
      expectedIndex: INDEX_CHUNK_INDEX,
      expectedFlags: CHUNK_FLAG_INDEX,
      headerFlags: header.flags,
      masterKey,
      jobId: header.jobId,
      salt: header.salt,
      maxPlainBytes: MAX_V2_INDEX_BYTES,
    });
    if (!indexPlain) throw new Error("The backup index could not be read.");
    const index = validateV2Index(JSON.parse(indexPlain.toString("utf8")));
    if (index.summary.id !== header.jobId) {
      throw new Error("The backup index does not match its archive header. Nothing was restored.");
    }
    if (index.chunks.length !== footer.chunkCount) {
      throw new Error("The backup chunk count does not match its index. Nothing was restored.");
    }
    const expectedDataBytes = index.chunks.reduce((sum, c) => sum + c.cipherBytes, 0);
    if (HEADER_V2_BYTES + expectedDataBytes !== footer.indexOffset) {
      throw new Error("The backup archive contains unexpected trailing or missing chunk bytes. Nothing was restored.");
    }
    checkVersionCompatibility(index.summary.appVersion, options.currentAppVersion);

    const totalEntries = index.summary.files + index.summary.directories;
    options.onProgress?.({ phase: "verifying", completedChunks: 0, totalChunks: index.chunks.length, entriesStaged: 0, totalEntries });

    stageDb = new DatabaseSync(stageDbPath);
    stageDb.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; CREATE TABLE seen (path TEXT PRIMARY KEY, path_lower TEXT UNIQUE NOT NULL, type TEXT NOT NULL);");
    const insertSeen = stageDb.prepare("INSERT INTO seen (path, path_lower, type) VALUES (?, ?, ?)");
    const selectSeen = stageDb.prepare("SELECT type FROM seen WHERE path = ?");
    entriesFd = openSync(join(staged, "entries.ndjson"), "wx", 0o600);
    const verifiedDirs = new Set<string>([stagedData]);
    const maxArchiveDirs = index.summary.directories;

    let offset = HEADER_V2_BYTES;
    let totalFiles = 0;
    let totalDirs = 0;
    let totalBytes = 0;

    for (let i = 0; i < index.chunks.length; i++) {
      const chunk = index.chunks[i]!;
      const expectedFlags = chunk.kind === "core" ? CHUNK_FLAG_CORE : CHUNK_FLAG_BULK;
      decryptV2ChunkFromFd({
        fd: archiveFd,
        offset,
        expectedLength: chunk.cipherBytes,
        expectedSha256: chunk.cipherSha256,
        expectedIndex: chunk.index,
        expectedFlags,
        headerFlags: header.flags,
        masterKey,
        jobId: header.jobId,
        salt: header.salt,
        outputPath: chunkTmpPath,
        maxPlainBytes: chunk.cipherBytes - CHUNK_FRAME_OVERHEAD,
      });

      const { manifestEntries, extractedFiles } = extractAuthenticatedV2ChunkTar(chunkTmpPath, stagedData, verifiedDirs, {
        maxFiles: chunk.files,
        maxPlainBytes: chunk.plainBytes,
        maxDirs: maxArchiveDirs,
      });
      rmSync(chunkTmpPath, { force: true });

      if (manifestEntries.length !== chunk.entries) {
        throw new Error("Archive contents do not match the backup chunk manifest.");
      }

      const validatedEntries: V2Entry[] = [];
      let chunkFiles = 0;
      let chunkDirs = 0;
      let chunkBytes = 0;
      for (const raw of manifestEntries) {
        const entry = validateV2Entry(raw);
        if (entry.type === "directory") {
          chunkDirs++;
        } else {
          const actual = extractedFiles.get(entry.path);
          if (!actual || actual.size !== entry.size || actual.sha256 !== entry.sha256) {
            throw new Error("A workspace backup file failed its checksum.");
          }
          chunkFiles++;
          chunkBytes += entry.size;
        }
        validatedEntries.push(entry);
      }

      if (extractedFiles.size !== chunkFiles || chunkFiles !== chunk.files || chunkDirs !== chunk.directories || chunkBytes !== chunk.plainBytes) {
        throw new Error("Archive contents do not match the backup chunk manifest.");
      }

      stageDb.exec("BEGIN");
      try {
        for (const entry of validatedEntries) {
          try { insertSeen.run(entry.path, entry.path.toLowerCase(), entry.type); }
          catch { throw new Error("Unsafe or duplicate workspace backup entry."); }
        }
        stageDb.exec("COMMIT");
      } catch (error) {
        try { stageDb.exec("ROLLBACK"); } catch {}
        throw error;
      }

      const lines: string[] = [];
      for (const entry of validatedEntries) {
        const destPath = join(stagedData, entry.path);
        if (entry.type === "directory") {
          ensurePrivateDir(destPath, stagedData, verifiedDirs, maxArchiveDirs);
        } else if (process.platform !== "win32" && entry.mode !== 0o600) {
          chmodSync(destPath, entry.mode);
        }
        lines.push(JSON.stringify(entry));
      }

      if (lines.length) {
        const block = Buffer.from(lines.join("\n") + "\n", "utf8");
        let wOff = 0;
        while (wOff < block.length) wOff += writeSync(entriesFd, block, wOff, block.length - wOff);
      }

      totalFiles += chunkFiles;
      totalDirs += chunkDirs;
      totalBytes += chunkBytes;
      offset += chunk.cipherBytes;
      options.onProgress?.({
        phase: "staging",
        completedChunks: i + 1,
        totalChunks: index.chunks.length,
        entriesStaged: totalFiles + totalDirs,
        totalEntries,
      });
    }

    closeSync(entriesFd);
    entriesFd = undefined;

    if (totalFiles !== index.summary.files || totalDirs !== index.summary.directories || totalBytes !== index.summary.bytes) {
      throw new Error("Workspace backup contents do not match their summary or exceed the limit.");
    }
    const verifiedParents = new Set<string>();
    for (const row of stageDb.prepare("SELECT path FROM seen").iterate() as Iterable<{ path: string }>) {
      let slash = row.path.lastIndexOf("/");
      while (slash > 0) {
        const parentPath = row.path.slice(0, slash);
        if (verifiedParents.has(parentPath)) break;
        const parent = selectSeen.get(parentPath) as { type: string } | undefined;
        if (parent?.type !== "directory") throw new Error("A backup entry has an unsafe parent.");
        verifiedParents.add(parentPath);
        slash = parentPath.lastIndexOf("/");
      }
    }
    stageDb.close();
    stageDb = undefined;
    rmSync(stageDbPath, { force: true });

    validateStagedCoreInvariants(stagedData, index.summary);
    writeJson(join(staged, "manifest.json"), index, MAX_V2_INDEX_BYTES);
    writeJson(join(directory, "ready.json"), { id, summary: index.summary });
    return { id, summary: index.summary };
  } catch (error) {
    if (entriesFd !== undefined) { try { closeSync(entriesFd); } catch {} }
    if (stageDb) { try { stageDb.close(); } catch {} }
    rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    masterKey?.fill(0);
    closeSync(archiveFd);
  }
}
