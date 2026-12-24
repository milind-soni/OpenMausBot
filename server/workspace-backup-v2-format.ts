import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync, createReadStream, fstatSync, fsyncSync,
  lstatSync, openSync, readSync, realpathSync, rmSync, writeSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { WorkspaceBackupClientState, WorkspaceBackupSummary } from "../shared/workspace-backup.ts";
import { renameWithRetry } from "./atomic.ts";
import { readBackupBytes } from "./workspace-backup-io.ts";
import { validRelative } from "./workspace-backup-paths.ts";
import { dataRelativePaths, ephemeralWorkspaceTokenPath, excludedWorkspaceAuthPath, pathUnder, type FollowedTopLevelLink } from "./workspace-backup-policy.ts";
import { omittedAsTeamPrivate, type TeamPrivacy } from "./workspace-backup-team-private.ts";
import { ensurePrivateDir, excluded, forbiddenArchivePath, MAX_WORKSPACE_BACKUP_BYTES, OPEN_READ_FLAGS, UUID_V4 } from "./workspace-backup-common.ts";

export const MAGIC_V2 = Buffer.from("OMB-WORKSPACE-2\n");
export const FOOTER_MAGIC_V2 = Buffer.from("OMBW2END");
export const HEADER_V2_BYTES = 52;
export const FOOTER_V2_BYTES = 48;
export const CHUNK_HEADER_BYTES = 28;
export const CHUNK_TAG_BYTES = 16;
export const CHUNK_FRAME_OVERHEAD = CHUNK_HEADER_BYTES + CHUNK_TAG_BYTES;
export const INDEX_CHUNK_INDEX = 0xffffffff;
export const CHUNK_FLAG_BULK = 0;
export const CHUNK_FLAG_CORE = 1;
export const CHUNK_FLAG_INDEX = 2;
export const MAX_V2_INDEX_BYTES = 64 * 1024 ** 2;
export const MAX_V2_CHUNK_MANIFEST_BYTES = 32 * 1024 ** 2;
export const DEFAULT_CHUNK_MAX_ENTRIES = 5_000;
export const DEFAULT_CHUNK_MAX_BYTES = 128 * 1024 ** 2;

const USTAR_MAX_OCTAL_SIZE = 0o77777777777; // 8 GiB - 1
const IO_SLICE_BYTES = 256 * 1024;
const ZERO_BLOCK = Buffer.alloc(512);
const TWO_ZERO_BLOCKS = Buffer.alloc(1024);

export interface V2Entry {
  path: string;
  type: "file" | "directory";
  size: number;
  mode: number;
  sha256?: string;
}

export interface V2ChunkRecord {
  index: number;
  kind: "core" | "bulk";
  entries: number;
  files: number;
  directories: number;
  plainBytes: number;
  cipherBytes: number;
  cipherSha256: string;
}

export interface V2Index {
  format: "openmaus.workspace-backup";
  archiveVersion: 2;
  summary: WorkspaceBackupSummary;
  sourceDataDir: string;
  clientState: WorkspaceBackupClientState;
  chunks: V2ChunkRecord[];
}

export interface V2ArchiveHeader {
  flags: number;
  jobId: string;
  salt: Buffer;
}

export interface V2ArchiveFooter {
  indexOffset: number;
  indexLength: number;
  chunkCount: number;
  formatVersion: number;
  jobId: string;
}

export interface VirtualSegment {
  length: number;
  buffer?: Buffer;
  path?: string;
}

export interface ChunkFileInput {
  path: string;
  type: "file" | "directory";
  mode: number;
  sourcePath?: string;
  content?: Buffer;
}

export interface ChunkWriteCallbacks {
  shouldStop?: () => "pause" | "cancel" | null;
  onFileDone?: (bytes: number) => void;
}

export class BackupInterruptedError extends Error {
  readonly reason: "pause" | "cancel";
  constructor(reason: "pause" | "cancel") {
    super(reason === "pause" ? "Workspace backup paused." : "Workspace backup cancelled.");
    this.name = "BackupInterruptedError";
    this.reason = reason;
  }
}

export class ConcurrentFileChangeError extends Error {
  readonly relativePath: string;
  readonly vanished: boolean;
  constructor(relativePath: string, vanished = false) {
    super(vanished ? `Workspace file vanished during backup: ${relativePath}` : `Workspace file changed during backup: ${relativePath}`);
    this.name = "ConcurrentFileChangeError";
    this.relativePath = relativePath;
    this.vanished = vanished;
  }
}

export function uuidToBytes(id: string): Buffer {
  if (!UUID_V4.test(id)) throw new Error("Invalid workspace backup identifier.");
  return Buffer.from(id.replaceAll("-", ""), "hex");
}

export function bytesToUuid(bytes: Buffer): string {
  if (bytes.length !== 16) throw new Error("Invalid workspace backup identifier bytes.");
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isV2BackupFile(path: string): boolean {
  const fd = openSync(path, OPEN_READ_FLAGS);
  try {
    const prefix = Buffer.alloc(MAGIC_V2.length);
    return readBackupBytes(fd, prefix, 0) && prefix.equals(MAGIC_V2);
  } finally { closeSync(fd); }
}

export function encodeV2Header(jobId: string, salt: Buffer, flags = 0): Buffer {
  if (salt.length !== 16) throw new Error("Invalid backup salt length.");
  const out = Buffer.alloc(HEADER_V2_BYTES);
  MAGIC_V2.copy(out, 0);
  out.writeUInt32BE(flags, 16);
  uuidToBytes(jobId).copy(out, 20);
  salt.copy(out, 36);
  return out;
}

export function decodeV2Header(buf: Buffer): V2ArchiveHeader {
  if (buf.length !== HEADER_V2_BYTES || !buf.subarray(0, MAGIC_V2.length).equals(MAGIC_V2)) {
    throw new Error("This is not a supported encrypted workspace backup.");
  }
  const flags = buf.readUInt32BE(16);
  if (flags !== 0) throw new Error("Unsupported workspace backup header flags.");
  const jobId = bytesToUuid(buf.subarray(20, 36));
  if (!UUID_V4.test(jobId)) throw new Error("Invalid workspace backup header.");
  return { flags, jobId, salt: Buffer.from(buf.subarray(36, 52)) };
}

export function encodeV2Footer(footer: V2ArchiveFooter): Buffer {
  const out = Buffer.alloc(FOOTER_V2_BYTES);
  FOOTER_MAGIC_V2.copy(out, 0);
  out.writeBigUInt64BE(BigInt(footer.indexOffset), 8);
  out.writeBigUInt64BE(BigInt(footer.indexLength), 16);
  out.writeUInt32BE(footer.chunkCount, 24);
  out.writeUInt32BE(footer.formatVersion, 28);
  uuidToBytes(footer.jobId).copy(out, 32);
  return out;
}

export function decodeV2Footer(buf: Buffer): V2ArchiveFooter {
  if (buf.length !== FOOTER_V2_BYTES || !buf.subarray(0, FOOTER_MAGIC_V2.length).equals(FOOTER_MAGIC_V2)) {
    throw new Error("The backup file is damaged or incomplete. Nothing was restored.");
  }
  const indexOffset = Number(buf.readBigUInt64BE(8));
  const indexLength = Number(buf.readBigUInt64BE(16));
  const chunkCount = buf.readUInt32BE(24);
  const formatVersion = buf.readUInt32BE(28);
  const jobId = bytesToUuid(buf.subarray(32, 48));
  if (!Number.isSafeInteger(indexOffset) || !Number.isSafeInteger(indexLength) || formatVersion !== 2 || !UUID_V4.test(jobId)) {
    throw new Error("The backup file has an invalid footer. Nothing was restored.");
  }
  return { indexOffset, indexLength, chunkCount, formatVersion, jobId };
}

export function computeKeyCheck(masterKey: Buffer, jobId: string, salt: Buffer): string {
  return createHmac("sha256", masterKey)
    .update(Buffer.concat([MAGIC_V2, uuidToBytes(jobId), salt, Buffer.from("key-check-v2")]))
    .digest("hex");
}

export function verifyKeyCheck(masterKey: Buffer, jobId: string, salt: Buffer, expectedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const actual = Buffer.from(computeKeyCheck(masterKey, jobId, salt), "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function deriveChunkKey(masterKey: Buffer, jobId: string, salt: Buffer, chunkIndex: number, chunkFlags: number): Buffer {
  const info = Buffer.alloc(16 + 16 + 4 + 4);
  Buffer.from("omb-ws-v2-chunk:").copy(info, 0);
  uuidToBytes(jobId).copy(info, 16);
  info.writeUInt32BE(chunkIndex >>> 0, 32);
  info.writeUInt32BE(chunkFlags >>> 0, 36);
  return Buffer.from(hkdfSync("sha256", masterKey, salt, info, 32));
}

export function chunkAad(jobId: string, salt: Buffer, chunkIndex: number, chunkFlags: number, headerFlags = 0): Buffer {
  const aad = Buffer.alloc(16 + 16 + 16 + 4 + 4 + 4);
  MAGIC_V2.copy(aad, 0);
  uuidToBytes(jobId).copy(aad, 16);
  salt.copy(aad, 32);
  aad.writeUInt32BE(chunkIndex >>> 0, 48);
  aad.writeUInt32BE(chunkFlags >>> 0, 52);
  aad.writeUInt32BE(headerFlags >>> 0, 56);
  return aad;
}

function paxRecord(key: string, value: string): Buffer {
  const tail = Buffer.from(` ${key}=${value}\n`, "utf8");
  let len = tail.length + 1;
  for (;;) {
    const digits = String(len).length;
    if (digits + tail.length === len) return Buffer.concat([Buffer.from(String(len), "ascii"), tail]);
    len = digits + tail.length;
  }
}

function octalField(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, "0").slice(-(width - 1)) + "\0";
}

function buildUstarHeader(name: string, typeflag: "0" | "5" | "x", size: number, mode: number): Buffer {
  const header = Buffer.alloc(512);
  const nameBuf = Buffer.from(name, "utf8");
  nameBuf.subarray(0, 100).copy(header, 0);
  header.write(octalField(mode, 8), 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(octalField(size <= USTAR_MAX_OCTAL_SIZE ? size : 0, 12), 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function writeFull(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
}

function tarHeaderBlocks(path: string, typeflag: "0" | "5", size: number, mode: number): Buffer {
  const pathBytes = Buffer.byteLength(path, "utf8");
  const asciiOnly = /^[\x20-\x7e]*$/.test(path);
  const needsPax = !asciiOnly || pathBytes > 100 || size > USTAR_MAX_OCTAL_SIZE;
  if (!needsPax) return buildUstarHeader(path, typeflag, size, mode);
  const paxParts = [paxRecord("path", path)];
  if (size > USTAR_MAX_OCTAL_SIZE) paxParts.push(paxRecord("size", String(size)));
  const paxBody = Buffer.concat(paxParts);
  const paxPad = (512 - (paxBody.length % 512)) % 512;
  const paxHeader = buildUstarHeader("PaxHeaders/entry", "x", paxBody.length, 0o600);
  const fallbackName = `pax-${createHash("sha256").update(path).digest("hex").slice(0, 24)}`;
  const mainHeader = buildUstarHeader(fallbackName, typeflag, size, mode);
  return Buffer.concat([paxHeader, paxBody, paxPad ? ZERO_BLOCK.subarray(0, paxPad) : Buffer.alloc(0), mainHeader]);
}

function writeEncryptedChunkFrame(
  destination: string,
  masterKey: Buffer,
  jobId: string,
  salt: Buffer,
  chunkIndex: number,
  chunkFlags: number,
  writePlaintext: (emit: (chunk: Buffer) => void) => void,
  headerFlags = 0,
): { cipherBytes: number; cipherSha256: string } {
  const tmpPath = `${destination}.tmp`;
  const iv = randomBytes(12);
  const subkey = deriveChunkKey(masterKey, jobId, salt, chunkIndex, chunkFlags);
  const cipher = createCipheriv("aes-256-gcm", subkey, iv);
  cipher.setAAD(chunkAad(jobId, salt, chunkIndex, chunkFlags, headerFlags));
  const hash = createHash("sha256");
  hash.update(iv);
  const outBuf = Buffer.allocUnsafe(IO_SLICE_BYTES);
  let outUsed = 0;
  let fd: number | undefined;
  const flushOut = () => {
    if (!outUsed) return;
    writeFull(fd!, outBuf.subarray(0, outUsed));
    outUsed = 0;
  };
  const writeBuffered = (data: Buffer) => {
    if (!data.length) return;
    if (outUsed + data.length <= outBuf.length) {
      data.copy(outBuf, outUsed);
      outUsed += data.length;
      return;
    }
    flushOut();
    if (data.length >= outBuf.length) writeFull(fd!, data);
    else { data.copy(outBuf, 0); outUsed = data.length; }
  };
  try {
    rmSync(tmpPath, { force: true });
    fd = openSync(tmpPath, "wx", 0o600);
    // Reserve header space; filled once exact cipherLength is known.
    writeFull(fd, Buffer.alloc(CHUNK_HEADER_BYTES));
    let cipherLength = 0;
    const emit = (plain: Buffer) => {
      if (!plain.length) return;
      const encrypted = cipher.update(plain);
      if (encrypted.length) {
        cipherLength += encrypted.length;
        // Keep each AES-256-GCM chunk safely below the 2^36 - 32 byte per-IV cryptographic limit.
        if (cipherLength > MAX_WORKSPACE_BACKUP_BYTES) throw new Error("A workspace backup chunk exceeds the 50 GB encryption limit.");
        hash.update(encrypted);
        writeBuffered(encrypted);
      }
    };
    writePlaintext(emit);
    const tail = cipher.final();
    if (tail.length) {
      cipherLength += tail.length;
      if (cipherLength > MAX_WORKSPACE_BACKUP_BYTES) throw new Error("A workspace backup chunk exceeds the 50 GB encryption limit.");
      hash.update(tail);
      writeBuffered(tail);
    }
    const tag = cipher.getAuthTag();
    hash.update(tag);
    writeBuffered(tag);
    flushOut();
    const frameHeader = Buffer.alloc(CHUNK_HEADER_BYTES);
    frameHeader.writeUInt32BE(chunkIndex >>> 0, 0);
    frameHeader.writeUInt32BE(chunkFlags >>> 0, 4);
    frameHeader.writeBigUInt64BE(BigInt(cipherLength), 8);
    iv.copy(frameHeader, 16);
    let hdrOff = 0;
    while (hdrOff < frameHeader.length) {
      hdrOff += writeSync(fd, frameHeader, hdrOff, frameHeader.length - hdrOff, hdrOff);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameWithRetry(tmpPath, destination);
    return { cipherBytes: CHUNK_FRAME_OVERHEAD + cipherLength, cipherSha256: hash.digest("hex") };
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    rmSync(tmpPath, { force: true });
    throw error;
  } finally {
    subkey.fill(0);
  }
}

export function writeV2DataChunk(options: {
  destination: string;
  masterKey: Buffer;
  jobId: string;
  salt: Buffer;
  chunkIndex: number;
  kind: "core" | "bulk";
  items: readonly ChunkFileInput[];
  allowedRoots?: readonly string[];
  checkExcludedUnderRoot?: string;
  followed?: readonly FollowedTopLevelLink[];
  privacy?: TeamPrivacy | null;
  callbacks?: ChunkWriteCallbacks;
}): { record: V2ChunkRecord; manifestEntries: V2Entry[] } {
  const { destination, masterKey, jobId, salt, chunkIndex, kind, items, allowedRoots, checkExcludedUnderRoot, followed, privacy, callbacks } = options;
  const manifestEntries: V2Entry[] = [];
  let plainBytes = 0;
  let files = 0;
  let directories = 0;

  const { cipherBytes, cipherSha256 } = writeEncryptedChunkFrame(
    destination,
    masterKey,
    jobId,
    salt,
    chunkIndex,
    kind === "core" ? CHUNK_FLAG_CORE : CHUNK_FLAG_BULK,
    (emit) => {
      const readBuf = Buffer.allocUnsafe(IO_SLICE_BYTES);
      for (const item of items) {
        const stop = callbacks?.shouldStop?.();
        if (stop) throw new BackupInterruptedError(stop);

        if (item.type === "directory") {
          manifestEntries.push({ path: item.path, type: "directory", size: 0, mode: 0o700 });
          directories++;
          continue;
        }

        if (item.content !== undefined) {
          const size = item.content.length;
          const sha256 = createHash("sha256").update(item.content).digest("hex");
          emit(tarHeaderBlocks(`data/${item.path}`, "0", size, item.mode));
          emit(item.content);
          const pad = (512 - (size % 512)) % 512;
          if (pad) emit(ZERO_BLOCK.subarray(0, pad));
          manifestEntries.push({ path: item.path, type: "file", size, mode: item.mode, sha256 });
          plainBytes += size;
          files++;
          callbacks?.onFileDone?.(size);
          continue;
        }

        if (!item.sourcePath) throw new Error(`Missing source path for backup file: ${item.path}`);
        // Verify the resolved real path stays inside allowedRoots and outside excluded/team-private paths across background packing.
        let resolvedSource: string | undefined;
        if (allowedRoots?.length) {
          try { resolvedSource = realpathSync(item.sourcePath); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConcurrentFileChangeError(item.path, true);
            throw error;
          }
          if (!allowedRoots.some((allowed) => pathUnder(allowed, resolvedSource!) !== undefined)) {
            throw new Error(`A workspace file resolved outside the allowed backup directory: ${item.path}`);
          }
          if (checkExcludedUnderRoot) {
            const candidateRels = dataRelativePaths(checkExcludedUnderRoot, followed ?? [], resolvedSource, false);
            for (const rel of candidateRels) {
              const portable = rel.replaceAll("\\", "/");
              const top = portable.split("/")[0]!;
              if (excluded(top) || excludedWorkspaceAuthPath(portable) || ephemeralWorkspaceTokenPath(portable) ||
                forbiddenArchivePath(portable) || (privacy && omittedAsTeamPrivate(portable, privacy))) {
                throw new Error(`A workspace file resolved to a protected or excluded path: ${item.path}`);
              }
            }
          }
        }
        let input: number;
        try {
          input = openSync(item.sourcePath, OPEN_READ_FLAGS);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") throw new ConcurrentFileChangeError(item.path, true);
          if (code === "ELOOP") throw new Error(`A workspace file became a symbolic link during backup: ${item.path}`);
          throw error;
        }
        try {
          const before = fstatSync(input);
          if (!before.isFile() || before.size > MAX_WORKSPACE_BACKUP_BYTES) {
            throw new Error("A workspace file is not regular or exceeds the 50 GB backup limit.");
          }
          if (resolvedSource !== undefined) {
            let resolvedStat;
            try { resolvedStat = lstatSync(resolvedSource); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConcurrentFileChangeError(item.path, true);
              throw error;
            }
            if (resolvedStat.ino !== before.ino || resolvedStat.dev !== before.dev || resolvedStat.isSymbolicLink()) {
              throw new ConcurrentFileChangeError(item.path, false);
            }
          }
          const mode = before.mode & 0o100 ? 0o700 : 0o600;
          emit(tarHeaderBlocks(`data/${item.path}`, "0", before.size, mode));
          const hash = createHash("sha256");
          let readTotal = 0;
          for (;;) {
            const stopNow = callbacks?.shouldStop?.();
            if (stopNow) throw new BackupInterruptedError(stopNow);
            const count = readSync(input, readBuf, 0, readBuf.length, null);
            if (!count) break;
            readTotal += count;
            if (readTotal > before.size) throw new ConcurrentFileChangeError(item.path, false);
            const slice = readBuf.subarray(0, count);
            hash.update(slice);
            emit(slice);
          }
          const after = fstatSync(input);
          let current;
          try { current = lstatSync(item.sourcePath); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConcurrentFileChangeError(item.path, true);
            throw error;
          }
          if (readTotal !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
            current.ino !== before.ino || current.dev !== before.dev || current.isSymbolicLink()) {
            throw new ConcurrentFileChangeError(item.path, false);
          }
          if (resolvedSource !== undefined) {
            let afterResolved: string;
            try { afterResolved = realpathSync(item.sourcePath); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConcurrentFileChangeError(item.path, true);
              throw error;
            }
            if (afterResolved !== resolvedSource) throw new ConcurrentFileChangeError(item.path, false);
          }
          const pad = (512 - (readTotal % 512)) % 512;
          if (pad) emit(ZERO_BLOCK.subarray(0, pad));
          manifestEntries.push({ path: item.path, type: "file", size: readTotal, mode, sha256: hash.digest("hex") });
          plainBytes += readTotal;
          files++;
          callbacks?.onFileDone?.(readTotal);
        } finally { closeSync(input); }
      }

      const ndjson = Buffer.from(manifestEntries.map((entry) => JSON.stringify(entry)).join("\n") + (manifestEntries.length ? "\n" : ""), "utf8");
      if (ndjson.length > MAX_V2_CHUNK_MANIFEST_BYTES) throw new Error("Chunk backup metadata exceeds the size limit.");
      emit(tarHeaderBlocks("chunk-manifest.ndjson", "0", ndjson.length, 0o600));
      emit(ndjson);
      const pad = (512 - (ndjson.length % 512)) % 512;
      if (pad) emit(ZERO_BLOCK.subarray(0, pad));
      emit(TWO_ZERO_BLOCKS);
    },
  );

  return {
    record: { index: chunkIndex, kind, entries: manifestEntries.length, files, directories, plainBytes, cipherBytes, cipherSha256 },
    manifestEntries,
  };
}

/** Seals the V2 Index Chunk (summary, clientState, sourceDataDir, ordered chunk records with hashes). */
export function writeV2IndexChunk(options: {
  destination: string;
  masterKey: Buffer;
  jobId: string;
  salt: Buffer;
  index: V2Index;
}): { cipherBytes: number; cipherSha256: string } {
  const payload = Buffer.from(JSON.stringify(options.index), "utf8");
  if (payload.length > MAX_V2_INDEX_BYTES) throw new Error("Workspace backup index exceeds the size limit.");
  return writeEncryptedChunkFrame(
    options.destination,
    options.masterKey,
    options.jobId,
    options.salt,
    INDEX_CHUNK_INDEX,
    CHUNK_FLAG_INDEX,
    (emit) => emit(payload),
  );
}

/** Decrypts and authenticates one chunk frame at `[offset, offset + expectedLength)` in `archiveFd` to `outputPath` (or Buffer). */
export function decryptV2ChunkFromFd(options: {
  fd: number;
  offset: number;
  expectedLength: number;
  expectedSha256?: string;
  expectedIndex: number;
  expectedFlags: number;
  headerFlags?: number;
  masterKey: Buffer;
  jobId: string;
  salt: Buffer;
  outputPath?: string;
  maxPlainBytes?: number;
}): Buffer | null {
  const { fd, offset, expectedLength, expectedSha256, expectedIndex, expectedFlags, headerFlags = 0, masterKey, jobId, salt, outputPath, maxPlainBytes } = options;
  if (expectedLength < CHUNK_FRAME_OVERHEAD) throw new Error("The backup file is damaged. Nothing was restored.");
  const frameHeader = Buffer.alloc(CHUNK_HEADER_BYTES);
  const tag = Buffer.alloc(CHUNK_TAG_BYTES);
  if (!readBackupBytes(fd, frameHeader, offset) || !readBackupBytes(fd, tag, offset + expectedLength - CHUNK_TAG_BYTES)) {
    throw new Error("The backup file is truncated or damaged. Nothing was restored.");
  }
  const actualIndex = frameHeader.readUInt32BE(0);
  const actualFlags = frameHeader.readUInt32BE(4);
  const cipherLength = Number(frameHeader.readBigUInt64BE(8));
  if (actualIndex !== (expectedIndex >>> 0) || actualFlags !== (expectedFlags >>> 0) ||
    !Number.isSafeInteger(cipherLength) || cipherLength + CHUNK_FRAME_OVERHEAD !== expectedLength) {
    throw new Error("The backup archive chunk framing is invalid or tampered. Nothing was restored.");
  }
  const iv = frameHeader.subarray(16, 28);
  const subkey = deriveChunkKey(masterKey, jobId, salt, expectedIndex, expectedFlags);
  const decipher = createDecipheriv("aes-256-gcm", subkey, iv);
  decipher.setAAD(chunkAad(jobId, salt, expectedIndex, expectedFlags, headerFlags));
  decipher.setAuthTag(tag);

  const frameHash = expectedSha256 ? createHash("sha256") : null;
  frameHash?.update(iv);

  let outFd: number | undefined;
  const collected: Buffer[] = [];
  let plainTotal = 0;
  try {
    if (outputPath) {
      rmSync(outputPath, { force: true });
      outFd = openSync(outputPath, "wx", 0o600);
    }
    const readBuf = Buffer.allocUnsafe(IO_SLICE_BYTES);
    let pos = offset + CHUNK_HEADER_BYTES;
    let remaining = cipherLength;
    while (remaining > 0) {
      const toRead = Math.min(remaining, readBuf.length);
      const slice = readBuf.subarray(0, toRead);
      if (!readBackupBytes(fd, slice, pos)) throw new Error("The backup file is truncated. Nothing was restored.");
      pos += toRead;
      remaining -= toRead;
      frameHash?.update(slice);
      const plain = decipher.update(slice);
      plainTotal += plain.length;
      if (maxPlainBytes !== undefined && plainTotal > maxPlainBytes) throw new Error("Backup chunk exceeds its allowed size.");
      if (outFd !== undefined) writeFull(outFd, plain);
      else if (plain.length) collected.push(plain);
    }
    frameHash?.update(tag);
    if (frameHash && frameHash.digest("hex") !== expectedSha256) {
      throw new Error("A workspace backup chunk failed its integrity checksum. Nothing was restored.");
    }
    let tail: Buffer;
    try {
      tail = decipher.final();
    } catch {
      throw new Error("The backup password is incorrect, or the backup file is damaged. Nothing was restored.");
    }
    plainTotal += tail.length;
    if (maxPlainBytes !== undefined && plainTotal > maxPlainBytes) throw new Error("Backup chunk exceeds its allowed size.");
    if (outFd !== undefined) {
      if (tail.length) writeFull(outFd, tail);
      closeSync(outFd);
      outFd = undefined;
      return null;
    }
    if (tail.length) collected.push(tail);
    return Buffer.concat(collected);
  } catch (error) {
    if (outFd !== undefined) { try { closeSync(outFd); } catch {} }
    if (outputPath) rmSync(outputPath, { force: true });
    throw error;
  } finally {
    subkey.fill(0);
  }
}

function parseOctal(buf: Buffer): number {
  const text = buf.toString("ascii").replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("The archive contains an invalid tar header.");
  return parseInt(text, 8);
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space < 0) throw new Error("The archive contains a malformed PAX header.");
    const len = Number(buf.subarray(offset, space).toString("ascii"));
    if (!Number.isSafeInteger(len) || len <= 0 || offset + len > buf.length) {
      throw new Error("The archive contains a malformed PAX header.");
    }
    const line = buf.subarray(space + 1, offset + len).toString("utf8");
    if (!line.endsWith("\n")) throw new Error("The archive contains an unterminated PAX record.");
    const eq = line.indexOf("=");
    if (eq < 0) throw new Error("The archive contains a malformed PAX record.");
    out[line.slice(0, eq)] = line.slice(eq + 1, -1);
    offset += len;
  }
  return out;
}

export function extractAuthenticatedV2ChunkTar(
  tarPath: string,
  targetDataDir: string,
  verifiedDirs?: Set<string>,
  budget?: { maxFiles: number; maxPlainBytes: number; maxDirs?: number },
): {
  manifestEntries: V2Entry[];
  extractedFiles: Map<string, { size: number; sha256: string }>;
} {
  const dirs = verifiedDirs ?? new Set<string>([targetDataDir]);
  const fd = openSync(tarPath, OPEN_READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Invalid decrypted backup chunk.");
    if (stat.size >= 4) {
      const sig = Buffer.alloc(4);
      readBackupBytes(fd, sig, 0);
      if ((sig[0] === 0x1f && sig[1] === 0x8b) || sig.equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))) {
        throw new Error("Compressed payloads are not supported in this workspace backup version.");
      }
    }

    const header = Buffer.alloc(512);
    const readBuf = Buffer.allocUnsafe(IO_SLICE_BYTES);
    let pos = 0;
    let nextPax: Record<string, string> | null = null;
    const extractedFiles = new Map<string, { size: number; sha256: string }>();
    let extractedBytes = 0;
    const seenLower = new Set<string>();
    let manifestBuf: Buffer | null = null;

    while (pos + 512 <= stat.size) {
      if (!readBackupBytes(fd, header, pos)) throw new Error("Truncated tar stream in backup chunk.");
      pos += 512;
      if (header.equals(ZERO_BLOCK)) break;

      const expectedChecksum = parseOctal(header.subarray(148, 156));
      let actualChecksum = 0;
      for (let i = 0; i < 512; i++) actualChecksum += i >= 148 && i < 156 ? 0x20 : header[i]!;
      if (actualChecksum !== expectedChecksum) throw new Error("Tar header checksum mismatch in backup chunk.");

      const typeflag = String.fromCharCode(header[156]!);
      const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
      const rawSize = parseOctal(header.subarray(124, 136));
      let size = rawSize;
      if (nextPax?.size !== undefined) {
        if (!/^\d+$/.test(nextPax.size)) throw new Error("Invalid PAX size in backup chunk.");
        size = Number(nextPax.size);
      }
      const entryPath = nextPax?.path ?? rawName;
      nextPax = null;

      if (!Number.isSafeInteger(size) || size < 0 || pos + size > stat.size) {
        throw new Error("Invalid tar entry size in backup chunk.");
      }
      const paddedSize = Math.ceil(size / 512) * 512;

      if (typeflag === "x") {
        if (size > 64 * 1024) throw new Error("Oversized PAX header in backup chunk.");
        const paxData = Buffer.alloc(size);
        if (size && !readBackupBytes(fd, paxData, pos)) throw new Error("Truncated PAX header.");
        nextPax = parsePaxRecords(paxData);
        pos += paddedSize;
        continue;
      }

      if (typeflag !== "0" && typeflag !== "\0") {
        throw new Error("The archive contains unsafe or unsupported tar entry types.");
      }

      if (entryPath === "chunk-manifest.ndjson") {
        if (manifestBuf !== null || size > MAX_V2_CHUNK_MANIFEST_BYTES) {
          throw new Error("Invalid chunk manifest in backup archive.");
        }
        manifestBuf = Buffer.alloc(size);
        if (size && !readBackupBytes(fd, manifestBuf, pos)) throw new Error("Truncated chunk manifest.");
        pos += paddedSize;
        continue;
      }

      if (!entryPath.startsWith("data/") || entryPath.includes("\\")) {
        throw new Error("The archive contains an unsafe path.");
      }
      const relPath = entryPath.slice("data/".length);
      const lower = relPath.toLowerCase();
      if (!validRelative(relPath) || forbiddenArchivePath(relPath) || extractedFiles.has(relPath) || seenLower.has(lower)) {
        throw new Error("The archive contains unsafe or duplicate entries.");
      }
      if (budget && (extractedFiles.size >= budget.maxFiles || extractedBytes + size > budget.maxPlainBytes)) {
        throw new Error("Archive contents exceed the declared backup chunk budget.");
      }
      seenLower.add(lower);
      extractedBytes += size;

      const outPath = join(targetDataDir, relPath);
      ensurePrivateDir(dirname(outPath), targetDataDir, dirs, budget?.maxDirs);
      const outFd = openSync(outPath, "wx", 0o600);
      const hash = createHash("sha256");
      try {
        let remaining = size;
        let filePos = pos;
        while (remaining > 0) {
          const toRead = Math.min(remaining, readBuf.length);
          const slice = readBuf.subarray(0, toRead);
          if (!readBackupBytes(fd, slice, filePos)) throw new Error("Truncated file in backup chunk.");
          filePos += toRead;
          remaining -= toRead;
          hash.update(slice);
          writeFull(outFd, slice);
        }
      } finally { closeSync(outFd); }

      extractedFiles.set(relPath, { size, sha256: hash.digest("hex") });
      pos += paddedSize;
    }

    if (manifestBuf === null) throw new Error("A backup chunk is missing its manifest.");
    const lines = manifestBuf.toString("utf8").split("\n").filter((line) => line.length > 0);
    const manifestEntries = lines.map((line) => JSON.parse(line) as V2Entry);
    return { manifestEntries, extractedFiles };
  } finally { closeSync(fd); }
}

async function* sliceSegments(segments: readonly VirtualSegment[], start: number, end: number): AsyncGenerator<Buffer> {
  let cursor = 0;
  for (const segment of segments) {
    const segStart = cursor;
    const segEnd = cursor + segment.length - 1;
    cursor += segment.length;
    if (segEnd < start) continue;
    if (segStart > end) break;
    const sliceStart = Math.max(start, segStart) - segStart;
    const sliceEnd = Math.min(end, segEnd) - segStart;
    if (segment.buffer) {
      yield segment.buffer.subarray(sliceStart, sliceEnd + 1);
    } else if (segment.path) {
      for await (const chunk of createReadStream(segment.path, { start: sliceStart, end: sliceEnd, highWaterMark: IO_SLICE_BYTES })) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
    }
  }
}

/** Streams a sequence of in-memory/file segments as one contiguous HTTP Range-capable file (zero extra disk copy). */
export async function sendVirtualArchive(
  req: IncomingMessage,
  res: ServerResponse,
  segments: readonly VirtualSegment[],
  etag: string,
  headers: Record<string, string>,
): Promise<void> {
  const totalSize = segments.reduce((sum, seg) => sum + seg.length, 0);
  const base = { ...headers, "accept-ranges": "bytes", etag };
  const asked = typeof req.headers.range === "string" ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range.trim()) : null;
  const fresh = req.headers["if-range"] === undefined || req.headers["if-range"] === etag;

  let start = 0;
  let end = totalSize - 1;
  if (asked && fresh) {
    start = Number(asked[1]);
    end = asked[2] === "" ? totalSize - 1 : Math.min(Number(asked[2]), totalSize - 1);
    if (!Number.isSafeInteger(start) || start >= totalSize || end < start) {
      res.writeHead(416, { ...base, "content-range": `bytes */${totalSize}`, "content-length": 0 });
      res.end();
      return;
    }
    res.writeHead(206, { ...base, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${totalSize}` });
  } else {
    res.writeHead(200, { ...base, "content-length": totalSize });
  }

  await pipeline(Readable.from(sliceSegments(segments, start, end)), res);
}
