import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import type { ReadStream } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { FILE_MAX_BYTES, PREVIEW_MAX_BYTES } from "../shared/upload-limits.ts";
import { DATA_DIR, loadConfig } from "./config.ts";
import { attachmentsMaxBytesSetting, warnOnce } from "./config-switches.ts";
import { userErrorThrown } from "./user-errors.ts";
import { dropKeptOriginals, dropOrphanKeptOriginals, keepUploadedOriginal, keptOriginalsBytes } from "./attachment-originals.ts";
import {
  attachmentStreamOptions,
  digestContainedFile,
  isContainedRegularFile,
  readContainedBytes,
  readContainedBytesSync,
  resolveContainedAttachment,
  resolveContainedAttachmentSync,
} from "./attachment-containment.ts";
import { boxUploadsDir } from "./bot-box/plan.ts";

export { FILE_MAX_BYTES, PREVIEW_MAX_BYTES } from "../shared/upload-limits.ts";
export const ATTACHMENTS_DIR = join(DATA_DIR, "attachments");

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const DEFAULT_ATTACHMENTS_MAX_BYTES = 4 * 1024 * 1024 * 1024;
/** A person's own Cloud is the only home of everything their computers held, on a volume a move grows to fit. */
export const CLOUD_HOME_ATTACHMENTS_MAX_BYTES = 8 * 1024 * 1024 * 1024;

/** The ceiling OMB_ATTACHMENTS_MAX_BYTES sets, or undefined when it is missing or not a positive whole number. */
function envAttachmentsMaxBytes(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.OMB_ATTACHMENTS_MAX_BYTES?.trim();
  const parsed = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** A team server can raise the ceiling with OMB_ATTACHMENTS_MAX_BYTES, and anyone can pick one in Settings → Data → Storage
 * (`configured`, config.json's attachmentsMaxBytes); the environment wins. The defaults are 4 GB locally and 8 GB in Cloud. */
export function attachmentsMaxBytes(env: NodeJS.ProcessEnv = process.env, configured?: number): number {
  const fromEnv = envAttachmentsMaxBytes(env);
  if (fromEnv !== undefined) return fromEnv;
  if (configured !== undefined) return configured;
  return env.OMB_CLOUD_ROLE === "home" || env.OMB_CLOUD_ROLE === "team" ? CLOUD_HOME_ATTACHMENTS_MAX_BYTES : DEFAULT_ATTACHMENTS_MAX_BYTES;
}

/** The ceiling at startup, before any change in Settings; attachmentsLimit() is the one in force. */
export const ATTACHMENTS_MAX_BYTES = attachmentsMaxBytes();

/** Never evict: prompts refer to attachment paths, so at this ceiling a new upload gets an explicit 507. Read on each
 * check, so a new size picked in Settings applies to the next upload without a restart. */
export function attachmentsLimit(): number {
  return attachmentsMaxBytes(process.env, attachmentsMaxBytesSetting(loadConfig().attachmentsMaxBytes, warnOnce));
}

/** True when OMB_ATTACHMENTS_MAX_BYTES sets the ceiling, so a size picked in Settings would not apply. */
export function attachmentsLimitFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return envAttachmentsMaxBytes(env) !== undefined;
}

function formatStoreLimit(bytes: number): string {
  const mb = Math.round(bytes / (1024 * 1024));
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  return mb >= 1 ? `${mb} MB` : `${bytes} bytes`;
}

/** Cleanup removes only our stale partial files, never a committed attachment a transcript may reference. */
export const ATTACHMENT_PARTIAL_MAX_AGE_MS = 60 * 60 * 1000;

const PARTIAL_NAME = /^\.openmaus-upload-[0-9a-f-]+-[0-9a-f-]+\.partial$/i;
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const activePartials = new Set<string>();
const uploadLocks = new Map<string, Promise<void>>();
let reservedAttachmentBytes = 0;
const STREAM_RESERVATION_INCREMENT_BYTES = 1024 * 1024;

/** Cached quota usage (null: rescan needed); single-process state, since one server owns a data dir. */
let committedAttachmentBytes: number | null = null;
// An async link may finish after a scan already counted its file; the version keeps it from counting twice.
let attachmentAccountingVersion = 0;

function invalidateAttachmentAccounting(): void {
  committedAttachmentBytes = null;
  attachmentAccountingVersion += 1;
}

/** No sniffing: a lying mime only changes the filename. */
const IMAGE_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

/** Types kept under their own extension; archives are kept as sent, never unpacked. The claimed mime picks the stored extension; an attacker's filename never does. */
const FILE_MIMES: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/opus": ".opus",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/flac": ".flac",
  "audio/x-flac": ".flac",
  "audio/webm": ".webm",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/x-dwg": ".dwg",
  "application/x-skp": ".skp",
  "application/x-dxf": ".dxf",
  "application/x-rvt": ".rvt",
  "application/x-3dm": ".3dm",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "application/vnd.rar": ".rar",
  "application/x-rar-compressed": ".rar",
  "application/x-7z-compressed": ".7z",
  "application/x-tar": ".tar",
  "application/gzip": ".gz",
  "application/x-gzip": ".gz",
  "application/x-compressed-tar": ".tgz",
  "application/x-bzip2": ".bz2",
  "application/x-xz": ".xz",
};

/** Every other type (binaries, HTML, SVG, scripts) is stored as an inert `.bin` download, never rendered. */
const GENERIC_FILE_MIME = "application/octet-stream";
const GENERIC_FILE_EXTENSION = ".bin";

export function extensionForMime(mime: string | undefined): string | null {
  if (!mime) return null;
  return IMAGE_MIMES[mime.split(";")[0]!.trim().toLowerCase()] ?? null;
}

export function ensureAttachmentsDir(): void {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
}

export function validateAttachmentUploadId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!UPLOAD_ID.test(normalized)) {
    throw statusError(400, "uploadId must be a UUID");
  }
  return normalized;
}

function scanAttachmentUsageAndCleanup(now = Date.now()): { bytes: number; removed: number } {
  ensureAttachmentsDir();
  let bytes = 0;
  let removed = 0;
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    // A live partial is counted by its reservation; a crashed process's orphan counts until this scan removes it.
    if (PARTIAL_NAME.test(entry.name) && activePartials.has(path)) continue;
    try {
      const stat = statSync(path);
      if (PARTIAL_NAME.test(entry.name) && now - stat.mtimeMs >= ATTACHMENT_PARTIAL_MAX_AGE_MS) {
        unlinkSync(path);
        removed += 1;
      } else {
        bytes += stat.size;
      }
    } catch {
    }
  }
  return { bytes, removed };
}

/** Reservations must use this rather than trust a cold cache. */
function committedBytes(): number {
  if (committedAttachmentBytes === null) {
    committedAttachmentBytes = scanAttachmentUsageAndCleanup().bytes;
    attachmentAccountingVersion += 1;
  }
  return committedAttachmentBytes;
}

/** Never for idempotent retries, which reuse bytes already counted; after an accounting change the next reservation rescans. */
function addCommittedBytes(delta: number, version = attachmentAccountingVersion): void {
  if (version !== attachmentAccountingVersion || committedAttachmentBytes === null) {
    invalidateAttachmentAccounting();
    return;
  }
  committedAttachmentBytes += delta;
}

export function cleanupStaleAttachmentPartials(now = Date.now()): number {
  const { bytes, removed } = scanAttachmentUsageAndCleanup(now);
  committedAttachmentBytes = bytes;
  attachmentAccountingVersion += 1;
  return removed;
}

/** A removed upload also goes from every conversation's box uploads folder, where box-attachments.ts linked it, so no box
 * can still read it and its space comes back. */
function dropBoxUploadCopies(names: readonly string[], dataDir = DATA_DIR): void {
  if (!names.length) return;
  const root = join(dataDir, "box-uploads");
  const dirs = (path: string) => { try { return readdirSync(path); } catch { return []; } };
  // One listing of each folder for every name at once: a folder per conversation times a name each was minutes of work
  // when a delete took thousands of uploads.
  const going = new Set(names);
  for (const bot of dirs(root)) {
    for (const thread of dirs(join(root, bot))) {
      const folder = boxUploadsDir(dataDir, bot, thread);
      for (const name of dirs(folder)) {
        if (!going.has(name)) continue;
        try { rmSync(join(folder, name), { force: true }); } catch { /* best effort: a file still in use stays */ }
      }
    }
  }
}

/** True when the upload is gone (removed now or already); an upload still on disk (a busy file on Windows) stays. */
function unlinkAttachment(path: string): boolean {
  try {
    const size = committedAttachmentBytes !== null ? statSync(path).size : 0;
    unlinkSync(path);
    if (committedAttachmentBytes !== null) {
      committedAttachmentBytes = Math.max(0, committedAttachmentBytes - size);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  return true;
}

/** Every removal of a file saveImage/saveFile created must come through here, or the cache overcounts and rejects uploads. */
export function deleteAttachment(path: string): void {
  deleteAttachments([path]);
}

/** deleteAttachment for many files at once. An upload still on disk keeps its box copies; one gone loses them. A path
 * outside the attachments folder is not ours to remove, so it is left alone before anything is unlinked. */
export function deleteAttachments(paths: readonly string[]): string[] {
  const ours = paths.filter((path) => resolve(dirname(path)) === resolve(ATTACHMENTS_DIR));
  const gone = ours.filter((path) => unlinkAttachment(path)).map((path) => basename(path));
  dropBoxUploadCopies(gone);
  dropKeptOriginals(gone);
  return gone;
}

/** Discard a uniquely named, unpublished copy. Retrying briefly covers busy files without
 * keeping a review open; Settings Clear can still remove the copy if every attempt fails. */
export function discardUnpublishedAttachment(path: string): void {
  if (resolve(dirname(path)) !== resolve(ATTACHMENTS_DIR)) return;
  const delays = [1_000, 5_000, 30_000];
  const attempt = (index: number) => {
    if (deleteAttachments([path]).length > 0) return;
    const delay = delays[index];
    if (delay !== undefined) setTimeout(() => attempt(index + 1), delay).unref();
  };
  attempt(0);
}

/** Settings → Data → Storage: what the store holds against its ceiling, rescanned so files removed outside the app count. */
/** What Settings → Data → Storage shows: the store's use, the ceiling in force, the size picked there (chosenBytes, absent
 * for the default), the default it falls back to, and setByEnv when OMB_ATTACHMENTS_MAX_BYTES overrides any pick. */
export function attachmentStorageUsage(): { usedBytes: number; maxBytes: number; defaultBytes: number; chosenBytes?: number; setByEnv?: true } {
  invalidateAttachmentAccounting();
  const chosen = attachmentsMaxBytesSetting(loadConfig().attachmentsMaxBytes);
  return {
    usedBytes: committedBytes() + keptOriginalsBytes(),
    maxBytes: attachmentsLimit(),
    defaultBytes: attachmentsMaxBytes({ OMB_CLOUD_ROLE: process.env.OMB_CLOUD_ROLE }),
    ...(chosen !== undefined ? { chosenBytes: chosen } : {}),
    ...(attachmentsLimitFromEnv() ? { setByEnv: true as const } : {}),
  };
}

/** What a Settings clear leaves, as stored names: pictures given by their /api/attachments/ url (bot and profile
 * pictures), and files given by their path or bare name (the banner, routines' files). */
export function keptAttachmentNames(urls: ReadonlyArray<string | null | undefined>, paths: ReadonlyArray<string | undefined>): Set<string> {
  const kept = new Set<string>();
  for (const url of urls) if (url?.startsWith("/api/attachments/")) kept.add(url.slice("/api/attachments/".length));
  for (const path of paths) {
    const name = path?.replaceAll("\\", "/").split("/").pop();
    if (name) kept.add(name);
  }
  return kept;
}

let clearOffered = true;
/** A Team Cloud has no Settings clear, so its full-store error must not point there. */
export function offerAttachmentClear(offered: boolean): void {
  clearOffered = offered;
}

/** A file this new may still be on its way into a message or a turn, so a clear leaves it. */
export const ATTACHMENT_CLEAR_MIN_AGE_MS = 10 * 60 * 1000;

/** The person's Clear in Settings: every stored file older than a few minutes goes, except the ones `kept` holds
 * (pictures, routine files). A message that showed a removed file shows it missing. */
export function clearAttachments(kept: ReadonlySet<string>, now = Date.now()): { removed: number; freedBytes: number; failed: number } {
  ensureAttachmentsDir();
  let removed = 0;
  let freedBytes = 0;
  let failed = 0;
  const gone: string[] = [];
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || PARTIAL_NAME.test(entry.name) || kept.has(entry.name)) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    try {
      const { mtimeMs, size } = statSync(path);
      if (now - mtimeMs < ATTACHMENT_CLEAR_MIN_AGE_MS) continue;
      unlinkSync(path);
      gone.push(entry.name);
      removed += 1;
      freedBytes += size;
    } catch (error) {
      // Gone already is fine; anything else (permissions, a busy file on Windows) the person is told about.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed += 1;
    }
  }
  dropBoxUploadCopies(gone);
  dropKeptOriginals(gone);
  dropOrphanKeptOriginals(ATTACHMENTS_DIR);
  invalidateAttachmentAccounting();
  return { removed, freedBytes, failed };
}

export function __resetAttachmentAccountingForTests(): void {
  invalidateAttachmentAccounting();
}

/** Holding the upload id's lock, any inactive partial with its prefix is a crashed attempt and can go now. */
function cleanupAttachmentPartialsForUpload(uploadId: string): void {
  ensureAttachmentsDir();
  const prefix = `.openmaus-upload-${uploadId}-`;
  for (const entry of readdirSync(ATTACHMENTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !PARTIAL_NAME.test(entry.name)) continue;
    const path = join(ATTACHMENTS_DIR, entry.name);
    if (activePartials.has(path)) continue;
    try {
      const size = committedAttachmentBytes !== null ? statSync(path).size : 0;
      unlinkSync(path);
      if (committedAttachmentBytes !== null) {
        committedAttachmentBytes = Math.max(0, committedAttachmentBytes - size);
      }
    } catch {
    }
  }
}

class AttachmentReservation {
  private held = 0;
  private released = false;

  reserve(bytes: number): void {
    if (this.released || bytes <= 0) return;
    this.reserveAtLeast(bytes, bytes);
  }

  private reserveAtLeast(required: number, preferred: number): void {
    const limit = attachmentsLimit();
    let available = limit - committedBytes() - reservedAttachmentBytes;
    if (available < required) {
      // People free space by deleting attachments outside the app, which the cache never sees.
      invalidateAttachmentAccounting();
      available = limit - committedBytes() - reservedAttachmentBytes;
    }
    if (available < required) {
      throw Object.assign(
        userErrorThrown(clearOffered ? "serverError.attachment.storageFullClear" : "serverError.attachment.storageFull", { limit: formatStoreLimit(limit) }),
        { status: 507 },
      );
    }
    const granted = Math.min(preferred, available);
    reservedAttachmentBytes += granted;
    this.held += granted;
  }

  ensure(bytes: number): void {
    if (bytes <= this.held) return;
    const required = bytes - this.held;
    const remainingPerFileCapacity = FILE_MAX_BYTES - this.held;
    const preferred = Math.min(
      Math.max(required, STREAM_RESERVATION_INCREMENT_BYTES),
      remainingPerFileCapacity,
    );
    this.reserveAtLeast(required, preferred);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    reservedAttachmentBytes -= this.held;
    this.held = 0;
  }
}

async function withUploadLock<T>(uploadId: string | undefined, operation: () => Promise<T>): Promise<T> {
  if (!uploadId) return operation();
  const previous = uploadLocks.get(uploadId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  uploadLocks.set(uploadId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (uploadLocks.get(uploadId) === current) uploadLocks.delete(uploadId);
  }
}

/** saveFile/saveImage only ever write `${uuid}${extension}` with one of these extensions. */
const KNOWN_ATTACHMENT_EXTENSIONS = Array.from(
  new Set([...Object.values(IMAGE_MIMES), ...Object.values(FILE_MIMES), GENERIC_FILE_EXTENSION]),
);

function statSizeIfFile(path: string): number | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

function committedPathForUpload(uploadId: string, extension: string): string | null {
  ensureAttachmentsDir();
  const exactPath = join(ATTACHMENTS_DIR, `${uploadId}${extension}`);
  if (statSizeIfFile(exactPath) !== null) return exactPath;
  for (const other of KNOWN_ATTACHMENT_EXTENSIONS) {
    if (other === extension) continue;
    if (statSizeIfFile(join(ATTACHMENTS_DIR, `${uploadId}${other}`)) !== null) {
      throw statusError(409, "uploadId was already used for another content type");
    }
  }
  return null;
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export interface SavedAttachment {
  path: string;
  mime: string;
  bytes: number;
}

export interface SavedFile extends SavedAttachment {
  name: string;
}

function statusError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

function normalizedMime(mime: string | undefined): string | null {
  const value = mime?.split(";")[0]?.trim().toLowerCase();
  return value || null;
}

export function extensionForFileMime(mime: string | undefined): string | null {
  const value = normalizedMime(mime);
  return value ? FILE_MIMES[value] ?? null : null;
}

/** Separators and encoded separators are rejected, not massaged, so traversal attempts stay visible as bad requests.
 * A known type takes its extension from the mime; any other keeps its own short one, in the display name only. */
export function sanitizeSharedFileName(name: string, mime: string): string {
  const normalized = name.normalize("NFKC").trim();
  if (!normalized) throw statusError(400, "name is required");
  if (normalized.length > 512) throw statusError(400, "name is too long");
  if (/[\\/]/.test(normalized) || /%(?:00|2f|5c)/i.test(normalized)) {
    throw statusError(400, "name must be a filename, not a path");
  }

  const dot = normalized.lastIndexOf(".");
  const own = dot > 0 ? normalized.slice(dot).toLowerCase() : "";
  const extension = extensionForFileMime(mime) ?? (/^\.[a-z0-9]{1,10}$/.test(own) ? own : "");
  const withoutExtension = dot > 0 && extension ? normalized.slice(0, dot) : normalized;
  const safeCharacters = Array.from(withoutExtension, (character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127 || "<>:\"|?*".includes(character) ? "_" : character;
  }).join("");
  const stem = safeCharacters
    .replace(/^\.+/, "")
    .replace(/[.\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const boundedStem = Array.from(stem).slice(0, 180).join("");
  if (!boundedStem) throw statusError(400, "name must contain visible characters");
  return `${boundedStem}${extension}`;
}

/** Never buffers the request; a failed, empty or oversized upload leaves no partial file. */
export async function saveFile(
  chunks: AsyncIterable<Uint8Array>,
  originalName: string,
  mime: string,
  /** keepOriginal: the person's own upload, kept as sent (attachment-originals.ts). */
  options: { uploadId?: string; expectedBytes?: number; keepOriginal?: boolean } = {},
): Promise<SavedFile> {
  const known = extensionForFileMime(mime);
  const normalized = known ? normalizedMime(mime)! : GENERIC_FILE_MIME;
  const extension = known ?? GENERIC_FILE_EXTENSION;
  const name = sanitizeSharedFileName(originalName, normalized);
  const uploadId = validateAttachmentUploadId(options.uploadId);
  const expectedBytes = options.expectedBytes;
  if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)) {
    throw statusError(400, "content-length must be a non-negative integer");
  }
  if (expectedBytes !== undefined && expectedBytes > FILE_MAX_BYTES) {
    throw statusError(413, `file exceeds ${FILE_MAX_BYTES} bytes`);
  }

  return withUploadLock(uploadId, async () => {
    ensureAttachmentsDir();
    if (uploadId) cleanupAttachmentPartialsForUpload(uploadId);
    const existing = uploadId ? committedPathForUpload(uploadId, extension) : null;
    if (existing) {
      const incomingHash = createHash("sha256");
      let bytes = 0;
      for await (const value of chunks) {
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (chunk.byteLength === 0) continue;
        if (bytes + chunk.byteLength > FILE_MAX_BYTES) {
          throw statusError(413, `file exceeds ${FILE_MAX_BYTES} bytes`);
        }
        incomingHash.update(chunk);
        bytes += chunk.byteLength;
      }
      if (bytes === 0) throw statusError(400, "empty file");
      const existingFile = await digestContainedFile(ATTACHMENTS_DIR, existing, bytes);
      if (!existingFile) throw statusError(409, "attachment target exists and is not a regular file");
      if (existingFile.size !== bytes || existingFile.sha256 !== incomingHash.digest("hex")) {
        throw statusError(409, "uploadId was already used for different file bytes");
      }
      return { path: existing, name, mime: normalized, bytes };
    }

    const id = uploadId ?? randomUUID();
    const path = join(ATTACHMENTS_DIR, `${id}${extension}`);
    const partialPath = join(ATTACHMENTS_DIR, `.openmaus-upload-${id}-${randomUUID()}.partial`);
    const reservation = new AttachmentReservation();
    if (expectedBytes) reservation.reserve(expectedBytes);
    activePartials.add(partialPath);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    let bytes = 0;
    let closed = false;
    let partialCleanupFailed = false;

    try {
      file = await open(partialPath, "wx", 0o600);
      for await (const value of chunks) {
        const chunk = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (chunk.byteLength === 0) continue;
        if (bytes + chunk.byteLength > FILE_MAX_BYTES) {
          throw statusError(413, `file exceeds ${FILE_MAX_BYTES} bytes`);
        }
        reservation.ensure(bytes + chunk.byteLength);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const result = await file.write(chunk, offset, chunk.byteLength - offset, null);
          if (result.bytesWritten === 0) throw new Error("file write made no progress");
          offset += result.bytesWritten;
        }
        bytes += chunk.byteLength;
      }
      if (bytes === 0) throw statusError(400, "empty file");
      await file.close();
      closed = true;
      try {
        const accountingVersion = attachmentAccountingVersion;
        await link(partialPath, path);
        addCommittedBytes(bytes, accountingVersion);
        await unlink(partialPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existingFile = await digestContainedFile(ATTACHMENTS_DIR, path, bytes);
        if (!existingFile) throw statusError(409, "attachment target exists and is not a regular file");
        if (existingFile.size !== bytes || existingFile.sha256 !== await digestFile(partialPath)) {
          throw statusError(409, "uploadId was already used for different file bytes");
        }
        await unlink(partialPath);
      }
      if (options.keepOriginal) await keepUploadedOriginal(path);
      return { path, name, mime: normalized, bytes };
    } catch (error) {
      if (file && !closed) await file.close().catch(() => undefined);
      await unlink(partialPath).catch(() => { partialCleanupFailed = true; });
      throw error;
    } finally {
      activePartials.delete(partialPath);
      // Rescan after releasing a leftover partial, so a retry cannot subtract bytes never counted.
      if (partialCleanupFailed) invalidateAttachmentAccounting();
      reservation.release();
    }
  });
}

/** An attachment another computer's chats name, kept under that name: counted against the store's limit like any
 * upload (507 when it is full), written under a partial name cleanup knows, never over a file already here, and never
 * leaving a partial file behind. `stored`: false when the same file was here already. */
export async function saveNamedAttachment(name: string, chunks: AsyncIterable<Uint8Array>, expectedBytes?: number): Promise<{ stored: boolean }> {
  // Security: the name arrives from another computer, and this join is the only thing between it and the data folder.
  if (!name || name === "." || name === ".." || name !== basename(name) || name.includes("/") || name.includes("\\")) {
    throw statusError(400, "name must be a filename, not a path");
  }
  if (expectedBytes !== undefined && expectedBytes > FILE_MAX_BYTES) throw statusError(413, `attachments are limited to ${FILE_MAX_BYTES} bytes`);
  ensureAttachmentsDir();
  const path = join(ATTACHMENTS_DIR, name);
  let existing: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existing = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isFile()) throw statusError(409, "attachment target exists and is not a regular file");
    // A retried move already owns these bytes. Drain its request without reserving another copy at a full store.
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.byteLength;
      if (bytes > FILE_MAX_BYTES) throw statusError(413, `attachments are limited to ${FILE_MAX_BYTES} bytes`);
    }
    let after: Awaited<ReturnType<typeof lstat>>;
    try {
      after = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw statusError(409, "The attachment was removed during the retry. Retry the upload.");
      }
      throw error;
    }
    if (!after.isFile()) throw statusError(409, "attachment target exists and is not a regular file");
    return { stored: false };
  }
  const partialPath = join(ATTACHMENTS_DIR, `.openmaus-upload-${randomUUID()}-${randomUUID()}.partial`);
  const reservation = new AttachmentReservation();
  activePartials.add(partialPath);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let partialCleanupFailed = false;
  try {
    if (expectedBytes) reservation.reserve(expectedBytes);
    file = await open(partialPath, "wx", 0o600);
    let bytes = 0;
    for await (const value of chunks) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (bytes + chunk.byteLength > FILE_MAX_BYTES) throw statusError(413, `attachments are limited to ${FILE_MAX_BYTES} bytes`);
      reservation.ensure(bytes + chunk.byteLength);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const result = await file.write(chunk, offset, chunk.byteLength - offset, null);
        if (result.bytesWritten === 0) throw new Error("file write made no progress");
        offset += result.bytesWritten;
      }
      bytes += chunk.byteLength;
    }
    await file.close();
    file = undefined;
    const accountingVersion = attachmentAccountingVersion;
    try { await link(partialPath, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const raced = await lstat(path).catch(() => null);
        if (raced?.isFile()) return { stored: false };
        throw statusError(409, "attachment target exists and is not a regular file");
      }
      throw error;
    }
    addCommittedBytes(bytes, accountingVersion);
    return { stored: true };
  } finally {
    if (file) await file.close().catch(() => undefined);
    await unlink(partialPath).catch(() => { partialCleanupFailed = true; });
    activePartials.delete(partialPath);
    if (partialCleanupFailed) invalidateAttachmentAccounting();
    reservation.release();
  }
}

/** The UUID filename is never attacker-controlled and never collides. */
export function saveImage(bytes: Buffer, mime: string, requestedUploadId?: string): SavedAttachment {
  const ext = extensionForMime(mime);
  if (!ext) throw Object.assign(new Error("unsupported image type"), { status: 400 });
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty image"), { status: 400 });
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    throw Object.assign(new Error(`image exceeds ${IMAGE_MAX_BYTES} bytes`), { status: 413 });
  }
  const uploadId = validateAttachmentUploadId(requestedUploadId);
  ensureAttachmentsDir();
  const existing = uploadId ? committedPathForUpload(uploadId, ext) : null;
  if (existing) {
    const saved = readContainedBytesSync(ATTACHMENTS_DIR, existing);
    if (!saved) throw statusError(409, "attachment target exists and is not a regular file");
    if (!saved.equals(bytes)) {
      throw statusError(409, "uploadId was already used for different image bytes");
    }
    return { path: existing, mime: mime.split(";")[0]!.trim().toLowerCase(), bytes: bytes.byteLength };
  }

  const reservation = new AttachmentReservation();
  reservation.reserve(bytes.byteLength);
  const id = uploadId ?? randomUUID();
  const name = `${id}${ext}`;
  const path = join(ATTACHMENTS_DIR, name);
  const partialPath = join(ATTACHMENTS_DIR, `.openmaus-upload-${id}-${randomUUID()}.partial`);
  activePartials.add(partialPath);
  let partialCleanupFailed = false;
  try {
    writeFileSync(partialPath, bytes, { mode: 0o600, flag: "wx" });
    try {
      linkSync(partialPath, path);
      addCommittedBytes(bytes.byteLength);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const saved = readContainedBytesSync(ATTACHMENTS_DIR, path);
      if (!saved) throw statusError(409, "attachment target exists and is not a regular file");
      if (!saved.equals(bytes)) {
        throw statusError(409, "uploadId was already used for different image bytes");
      }
    }
    unlinkSync(partialPath);
    return { path, mime: mime.split(";")[0]!.trim().toLowerCase(), bytes: bytes.byteLength };
  } catch (error) {
    try {
      unlinkSync(partialPath);
    } catch {
      partialCleanupFailed = true;
    }
    throw error;
  } finally {
    activePartials.delete(partialPath);
    if (partialCleanupFailed) invalidateAttachmentAccounting();
    reservation.release();
  }
}

/** Cloud voices answer in MP3; the built-in Mac voices (`say`) and Chatterbox answer in WAV. */
const AUDIO_MIMES: Readonly<Record<string, { mime: string; ext: string }>> = {
  "audio/mpeg": { mime: "audio/mpeg", ext: ".mp3" },
  "audio/wav": { mime: "audio/wav", ext: ".wav" },
  "audio/x-wav": { mime: "audio/wav", ext: ".wav" },
  "audio/wave": { mime: "audio/wav", ext: ".wav" },
};

export function saveAudio(bytes: Buffer, mime: string): SavedAttachment {
  const format = AUDIO_MIMES[mime.split(";")[0]!.trim().toLowerCase()];
  if (!format) {
    throw Object.assign(new Error("unsupported audio type"), { status: 400 });
  }
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty audio"), { status: 400 });
  // Saved from memory and served whole by readAttachment, so held to the preview size, not the streamed store limit.
  if (bytes.byteLength > PREVIEW_MAX_BYTES) {
    throw Object.assign(new Error(`audio exceeds ${PREVIEW_MAX_BYTES} bytes`), { status: 413 });
  }
  ensureAttachmentsDir();
  const reservation = new AttachmentReservation();
  reservation.reserve(bytes.byteLength);
  const id = randomUUID();
  const name = `${id}${format.ext}`;
  const path = join(ATTACHMENTS_DIR, name);
  const partialPath = join(ATTACHMENTS_DIR, `.openmaus-upload-${id}-${randomUUID()}.partial`);
  activePartials.add(partialPath);
  let partialCleanupFailed = false;
  try {
    writeFileSync(partialPath, bytes, { mode: 0o600, flag: "wx" });
    try {
      linkSync(partialPath, path);
      addCommittedBytes(bytes.byteLength);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const saved = readContainedBytesSync(ATTACHMENTS_DIR, path);
      if (!saved) throw statusError(409, "attachment target exists and is not a regular file");
      if (!saved.equals(bytes)) {
        throw Object.assign(new Error("audio destination already exists with different bytes"), { status: 409 });
      }
    }
    unlinkSync(partialPath);
    return { path, mime: format.mime, bytes: bytes.byteLength };
  } catch (error) {
    try {
      unlinkSync(partialPath);
    } catch {
      partialCleanupFailed = true;
    }
    throw error;
  } finally {
    activePartials.delete(partialPath);
    if (partialCleanupFailed) invalidateAttachmentAccounting();
    reservation.release();
  }
}

/** Takes the per-id lock, so an image and a document with one caller-supplied UUID cannot commit with different extensions. */
export async function saveImageUpload(
  bytes: Buffer,
  mime: string,
  requestedUploadId?: string,
): Promise<SavedAttachment> {
  const uploadId = validateAttachmentUploadId(requestedUploadId);
  return withUploadLock(uploadId, async () => {
    if (uploadId) cleanupAttachmentPartialsForUpload(uploadId);
    return saveImage(bytes, mime, uploadId);
  });
}

export function attachmentExists(name: string): boolean {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return false;
  return resolveContainedAttachmentSync(ATTACHMENTS_DIR, join(ATTACHMENTS_DIR, name)) !== null;
}

function attachmentPath(name: string): string | null {
  if (!/^[A-Za-z0-9-]+\.(png|jpg|jpeg|gif|webp|mp3|wav)$/.test(name)) return null;
  const path = join(ATTACHMENTS_DIR, name);
  return extname(path) === ".jpeg" ? null : path;
}

export async function attachmentExistsAsync(name: string): Promise<boolean> {
  const path = attachmentPath(name);
  if (!path) return false;
  return (await resolveContainedAttachment(ATTACHMENTS_DIR, path)) !== null;
}

/** True when `name` is a bare filename pointing to a regular file directly inside ATTACHMENTS_DIR. */
export async function hasContainedAttachment(name: string): Promise<boolean> {
  return isContainedRegularFile(ATTACHMENTS_DIR, name);
}

/** Descriptor-verified download stream for an arbitrary attachment name inside ATTACHMENTS_DIR (used by cloud sync). */
export async function openNamedAttachmentStream(
  name: string,
  maxBytes: number,
): Promise<{ size: number; stream(): ReadStream } | null> {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return null;
  const path = join(ATTACHMENTS_DIR, name);
  const entry = await resolveContainedAttachment(ATTACHMENTS_DIR, path);
  if (!entry || entry.size > maxBytes) return null;
  return {
    size: entry.size,
    stream: () => createReadStream(path, attachmentStreamOptions(ATTACHMENTS_DIR, entry, 0, Math.max(0, entry.size - 1))),
  };
}

/** Only a bare filename inside ATTACHMENTS_DIR resolves: the route must never become a file server for the data dir. */
export function readAttachment(name: string): { bytes: Buffer; mime: string } | null {
  const path = attachmentPath(name);
  if (!path) return null;
  const bytes = readContainedBytesSync(ATTACHMENTS_DIR, path);
  return bytes ? { bytes, mime: mimeForExt(extname(path)) } : null;
}

/** Async variant for HTTP handlers so attachment downloads do not block the event loop. */
export async function readAttachmentAsync(name: string): Promise<{ bytes: Buffer; mime: string } | null> {
  const path = attachmentPath(name);
  if (!path) return null;
  const bytes = await readContainedBytes(ATTACHMENTS_DIR, path);
  return bytes ? { bytes, mime: mimeForExt(extname(path)) } : null;
}

/** A stored file as a stream, for downloads: the whole file's bytes never sit in memory at once. */
export function openAttachment(name: string): { size: number; mime: string; stream(start?: number, end?: number): ReadStream } | null {
  const path = attachmentPath(name);
  if (!path) return null;
  const entry = resolveContainedAttachmentSync(ATTACHMENTS_DIR, path);
  if (!entry) return null;
  return {
    size: entry.size,
    mime: mimeForExt(extname(path)),
    stream: (start?: number, end?: number) => createReadStream(path, attachmentStreamOptions(ATTACHMENTS_DIR, entry, start, end)),
  };
}

function mimeForExt(ext: string): string {
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

/** `none`: answer as if no Range header (absent, malformed, non-bytes, multi-range); `unsatisfiable`: a start at or past EOF, answered 416. */
export type AudioRange =
  | { kind: "none" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

/** Honours only `a-b`, `a-` and `-n`; anything else gets the whole file, always a correct answer to a GET. */
export function parseAudioRange(header: string | undefined, size: number): AudioRange {
  const raw = header?.trim();
  if (!raw) return { kind: "none" };
  const m = raw.match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return { kind: "none" };
  const [, rawStart, rawEnd] = m;
  if (rawStart === "") {
    // `bytes=-` is malformed, not a suffix range; `bytes=-0` is unsatisfiable per RFC 9110.
    if (rawEnd === "") return { kind: "none" };
    const suffix = Number(rawEnd);
    if (!suffix) return { kind: "unsatisfiable" };
    if (size === 0) return { kind: "unsatisfiable" };
    return { kind: "range", start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (start >= size) return { kind: "unsatisfiable" };
  if (rawEnd === "") return { kind: "range", start, end: size - 1 };
  const end = Number(rawEnd);
  if (end < start) return { kind: "none" };
  return { kind: "range", start, end: Math.min(end, size - 1) };
}
