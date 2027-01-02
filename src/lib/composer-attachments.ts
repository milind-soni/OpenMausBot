import { isCitationAttachment, serializeCitation, type CitationAttachment } from "./citations.ts";
import { randomUuid } from "./random-uuid.ts";
import { escapeAttribute } from "../../shared/escape-attribute.ts";
import { closeUnfinishedCodeFence } from "../../shared/markdown-code-fence.ts";
import { FILE_MAX_BYTES } from "../../shared/upload-limits.ts";
import { placeFilePrefix, placeKeyOfFile, placeUploadPath, type PlaceKey } from "../../shared/place-ids.ts";
import { serverFetch } from "./relay-server.ts";
import { withUploadDeadline } from "./upload-deadline.ts";
export { dataContextFor, type DataContext, type DataViewContext } from "../../shared/data-context.ts";
export { escapeAttribute };

export type PasteAttachment = {
  kind: "paste";
  id: string;
  text: string;
  size: number;
  lines: number;
  chat?: ChatContextOrigin;
};

export type ChatContextOrigin = { threadId: string; title: string; ownerName: string; messages: number };

function isChatContextOrigin(value: unknown): value is ChatContextOrigin {
  const chat = value as Record<string, unknown> | null;
  return Boolean(chat) && typeof chat === "object" && typeof chat!.threadId === "string" && typeof chat!.title === "string" &&
    typeof chat!.ownerName === "string" && Number.isInteger(chat!.messages);
}

export type FileAttachment = {
  kind: "file";
  id: string;
  path: string;
  name: string;
  size: number;
};

export type ImageAttachment = {
  kind: "image";
  id: string;
  path: string;
  name: string;
  size: number;
  mime: string;
  previewUrl?: string;
  uploading?: boolean;
};

export type Attachment = PasteAttachment | FileAttachment | ImageAttachment | CitationAttachment;

export function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== "object") return false;
  const attachment = value as Record<string, unknown>;
  if (attachment.kind === "citation") return isCitationAttachment(value);
  if (typeof attachment.id !== "string" || !validSize(attachment.size)) return false;
  if (attachment.kind === "paste") {
    return (
      (attachment.chat === undefined || isChatContextOrigin(attachment.chat)) &&
      typeof attachment.text === "string" &&
      typeof attachment.lines === "number" &&
      Number.isInteger(attachment.lines) &&
      attachment.lines >= 1
    );
  }
  if (attachment.kind === "file") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string"
    );
  }
  if (attachment.kind === "image") {
    return (
      typeof attachment.path === "string" &&
      attachment.path.length > 0 &&
      typeof attachment.name === "string" &&
      typeof attachment.mime === "string" &&
      attachment.mime.startsWith("image/")
    );
  }
  return false;
}

function validSize(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export const PASTE_CHARS = 900;
export const PASTE_LINES = 12;

export function isLongPaste(text: string): boolean {
  return text.length >= PASTE_CHARS || countLines(text) >= PASTE_LINES;
}

export function countLines(text: string): number {
  return text.split("\n").length;
}

function newId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `a${Math.random().toString(36).slice(2)}`;
}

/** Stable across the one retry, so a lost success response cannot create a second file. */
const newUploadId = randomUuid;

export function fileAttachment(name: string, path: string, size: number): FileAttachment {
  return { kind: "file", id: newId(), path, name, size };
}

/** Must match the server's IMAGE_MAX_BYTES. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** One limit for a sent file on every surface; previews read whole stay at PREVIEW_MAX_BYTES. */
export { FILE_MAX_BYTES, PREVIEW_MAX_BYTES } from "../../shared/upload-limits.ts";
/** Must match the server's TURN_IMAGE_MAX_COUNT: a message carrying more images is refused at send. */
export const TURN_IMAGE_MAX_COUNT = 10;

/** Must match the server's TURN_IMAGE_MAX_BYTES: a message whose images total more is refused at send. */
export const TURN_IMAGE_MAX_BYTES = 4 * IMAGE_MAX_BYTES;

export function imageLimitNotice(leftOut: readonly string[]): string {
  return `A message takes up to ${TURN_IMAGE_MAX_COUNT} images, ${TURN_IMAGE_MAX_BYTES / (1024 * 1024)} MB in all. ${leftOut.join(", ")} ${leftOut.length === 1 ? "wasn't" : "weren't"} attached.`;
}

/** Splits images by the slots and bytes left: an image over IMAGE_MAX_BYTES is kept to fail with its own size error but takes no room. */
export function fitImagesToSlots<T extends { size: number }>(images: readonly T[], slots: number, bytes = Infinity): { kept: T[]; leftOut: T[] } {
  const kept: T[] = [];
  const leftOut: T[] = [];
  let room = slots;
  let bytesRoom = bytes;
  for (const image of images) {
    if (image.size > IMAGE_MAX_BYTES) kept.push(image);
    else if (room > 0 && image.size <= bytesRoom) {
      room -= 1;
      bytesRoom -= image.size;
      kept.push(image);
    } else leftOut.push(image);
  }
  return { kept, leftOut };
}

/** Images a draft holding these attachments can still take. */
export function imageSlotsLeft(attachments: readonly Attachment[]): number {
  return Math.max(0, TURN_IMAGE_MAX_COUNT - attachments.filter((attachment) => attachment.kind === "image").length);
}

/** Image bytes a draft holding these attachments can still take. */
export function imageBytesLeft(attachments: readonly Attachment[]): number {
  return Math.max(0, TURN_IMAGE_MAX_BYTES - attachments.reduce((total, attachment) => total + (attachment.kind === "image" ? attachment.size : 0), 0));
}

/** The images that fit the slots and bytes left; the rest are named in one notice. */
export function imagesThatFit<T extends { name: string; size: number }>(images: readonly T[], slots: number, onNotice: (notice: string) => void, bytes = Infinity): T[] {
  const { kept, leftOut } = fitImagesToSlots(images, slots, bytes);
  if (leftOut.length) onNotice(imageLimitNotice(leftOut.map((image) => image.name)));
  return kept;
}

export type AttachProblem =
  | { kind: "too-large"; name: string; limitMb: number }
  | { kind: "unsupported"; names: string[] }
  | { kind: "image-limit"; names: string[] }
  | { kind: "upload-failed"; name: string; reason: string; tooBig?: true; errorKey?: string; errorParams?: unknown };

type TooLarge = Extract<AttachProblem, { kind: "too-large" }>;

export class AttachError extends Error {
  readonly problem: TooLarge;
  readonly status = 413;
  constructor(name: string, limitBytes: number) {
    const limitMb = limitBytes / (1024 * 1024);
    super(`${name} exceeds ${limitMb} MB`);
    this.name = "AttachError";
    this.problem = { kind: "too-large", name, limitMb };
  }
}

const DOCUMENT_MIMES: Readonly<Record<string, string>> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  pdf: "application/pdf",
  rtf: "application/rtf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  xmind: "application/vnd.xmind.workbook",
};

const ACCEPTED_DOCUMENT_MIMES = new Set(Object.values(DOCUMENT_MIMES));

const AUDIO_MIMES_BY_EXTENSION: Readonly<Record<string, string>> = {
  opus: "audio/opus",
  ogg: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  flac: "audio/flac",
  webm: "audio/webm",
};
const CAD_EXTENSIONS = new Set(["dwg", "skp", "dxf", "rvt", "3dm"]);

/** Sent as plain files and never unpacked; typed by name alone, since browsers declare archives inconsistently. */
const ARCHIVE_MIMES_BY_EXTENSION: Readonly<Record<string, string>> = {
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  tar: "application/x-tar",
  gz: "application/gzip",
  tgz: "application/x-compressed-tar",
  bz2: "application/x-bzip2",
  xz: "application/x-xz",
};

const ACCEPTED_AUDIO_MIMES = new Set([
  ...Object.values(AUDIO_MIMES_BY_EXTENSION),
  "audio/x-m4a", "audio/x-wav", "audio/wave", "audio/x-flac",
]);
const VIDEO_MIMES_BY_EXTENSION: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
};
const ACCEPTED_VIDEO_MIMES = new Set(Object.values(VIDEO_MIMES_BY_EXTENSION));

export function documentMime(file: Pick<File, "name" | "type">): string | null {
  const declared = file.type.split(";", 1)[0]!.trim().toLowerCase();
  if (ACCEPTED_DOCUMENT_MIMES.has(declared)) return declared;
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  return DOCUMENT_MIMES[extension] ?? null;
}

export function isImageFile(file: { type: string; size?: number }): boolean {
  return (
    file.type.startsWith("image/") &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type.split(";")[0]!.trim().toLowerCase())
  );
}

/** A chat-only session may not read the engine list at all: an empty list is unknown, not a no, so the server decides
 * whether the turn takes the image. A listed engine that does not take images is a no. */
export function instanceTakesImages(
  instances: readonly { instanceId: string; capabilities?: { images?: boolean } }[],
  instanceId: string | undefined,
): boolean {
  const instance = instanceId ? instances.find((candidate) => candidate.instanceId === instanceId) : undefined;
  return instance ? instance.capabilities?.images === true : instances.length === 0;
}

/** Items first: Chromium on macOS exposes screenshots via items while clipboardData.files may stay empty. */
export function clipboardImageFiles(
  clipboardData: {
    files?: Iterable<File> | null;
    items?: Iterable<{ kind: string; type: string; getAsFile(): File | null }> | null;
  } | null | undefined,
): File[] {
  if (!clipboardData) return [];
  if (clipboardData.items) {
    const fromItems: File[] = [];
    for (const item of clipboardData.items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file && isImageFile(file)) {
          fromItems.push(file);
        }
      }
    }
    if (fromItems.length > 0) return fromItems;
  }
  if (clipboardData.files) {
    return Array.from(clipboardData.files).filter(isImageFile);
  }
  return [];
}

export interface FileDropDataTransfer {
  types?: Iterable<string> | null;
  files?: Iterable<File> | null;
  items?: Iterable<{ kind: string; getAsFile(): File | null }> | null;
}

export function dataTransferHasFiles(dataTransfer: FileDropDataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    for (const type of dataTransfer.types) {
      if (type === "Files") return true;
    }
  }
  if (dataTransfer.items) {
    for (const item of dataTransfer.items) {
      if (item.kind === "file") return true;
    }
  }
  if (dataTransfer.files) {
    for (const _ of dataTransfer.files) return true;
  }
  return false;
}

/** Chromium and Electron can expose dropped files via items while DataTransfer.files stays empty. */
export function dataTransferFiles(dataTransfer: FileDropDataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  const fromFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  if (!dataTransfer.items) return fromFiles;
  const fromItems: File[] = [];
  for (const item of dataTransfer.items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  if (fromFiles.length === 0) return fromItems;
  if (fromItems.length === 0) return fromFiles;
  const result = [...fromFiles];
  const fileKey = (file: File) => `${file.name}\0${file.size}\0${file.lastModified}\0${file.type}`;
  const seen = new Set(fromFiles.map(fileKey));
  for (const file of fromItems) {
    if (result.includes(file)) continue;
    const key = fileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(file);
  }
  return result;
}

/** A file copied in Finder or Explorer reaches a paste in clipboardData.files (Chromium), with only its name as text.
 * Anything there but pictures is attached the way a picked file is; pictures alone keep the image paste. */
export function clipboardFilesToAttach<T extends { type: string }>(
  clipboardData: { files?: Iterable<T> | null } | null | undefined,
): T[] {
  const files = Array.from(clipboardData?.files ?? []);
  return files.some((file) => !isImageFile(file)) ? files : [];
}

export function clipboardHasImages(
  clipboardData: {
    files?: Iterable<{ type: string; size?: number }> | null;
    items?: Iterable<{ kind: string; type: string }> | null;
  } | null | undefined,
): boolean {
  if (!clipboardData) return false;
  if (clipboardData.items) {
    for (const item of clipboardData.items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        return true;
      }
    }
  }
  if (clipboardData.files) {
    for (const file of clipboardData.files) {
      if (isImageFile(file)) return true;
    }
  }
  return false;
}

const IMAGE_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const UPLOAD_ATTEMPTS = 2;

function retryableUploadStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** A refusal's language-pack key, kept so the notice can show it in the person's language. */
function serverErrorFields(error: unknown): { errorKey?: string; errorParams?: unknown } {
  const { errorKey, errorParams } = Object(error) as { errorKey?: unknown; errorParams?: unknown };
  return typeof errorKey === "string" ? { errorKey, ...(errorParams !== undefined ? { errorParams } : {}) } : {};
}

async function uploadWithRetry<T>(url: string, init: RequestInit): Promise<T> {
  for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
    init.signal?.throwIfAborted();
    let response: Response;
    try {
      response = await serverFetch(url, init);
    } catch (error) {
      const aborted = typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
      if (aborted || attempt === UPLOAD_ATTEMPTS - 1) throw error;
      continue;
    }
    if (!response.ok) {
      if (retryableUploadStatus(response.status) && attempt < UPLOAD_ATTEMPTS - 1) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      // An answer without the server's reason came from something in front of it, and over HTTP/2 it has no status text.
      const detail = await response.json().catch(() => null) as { error?: string; errorKey?: unknown; errorParams?: unknown } | null;
      throw Object.assign(new Error(detail?.error || response.statusText || "upload failed"), { status: response.status, tooBig: response.status === 413 && !detail?.error, errorKey: detail?.errorKey, errorParams: detail?.errorParams });
    }
    try {
      return await response.json() as T;
    } catch (error) {
      if (attempt === UPLOAD_ATTEMPTS - 1) {
        throw new Error("upload returned an invalid response", { cause: error });
      }
    }
  }
  throw new Error("upload failed");
}

function canonicalImageName(originalName: string, path: string, mime: string): string {
  const normalizedMime = mime.split(";", 1)[0]!.trim().toLowerCase();
  const extension = IMAGE_EXTENSION_BY_MIME[normalizedMime];
  const pathName = attachmentBasename(path);
  if (!extension || !pathName.toLowerCase().endsWith(extension)) {
    throw new Error("upload returned invalid image metadata");
  }
  const original = attachmentBasename(originalName.trim());
  const dot = original.lastIndexOf(".");
  const stem = (dot > 0 ? original.slice(0, dot) : original).trim() || "pasted image";
  return `${stem}${extension}`;
}

export function optimisticImageAttachment(file: File): ImageAttachment | null {
  if (!isImageFile(file)) return null;
  if (file.size > IMAGE_MAX_BYTES) throw new AttachError(file.name, IMAGE_MAX_BYTES);
  const mime = file.type.split(";", 1)[0]!.trim().toLowerCase();
  const previewUrl = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined;
  return {
    kind: "image",
    id: newId(),
    path: "",
    name: file.name || "image",
    size: file.size,
    mime,
    ...(previewUrl ? { previewUrl } : {}),
    uploading: true,
  };
}

/** `place`: a bot of another place opened in place, whose chat the picture is for. It is kept there, where that bot
 * reads it, and comes back under a name of this page's for it (shared/place-ids.ts placeFilePrefix), as any file of that
 * place's does. */
export async function imageAttachmentFromFile(
  file: File,
  optimistic?: Pick<ImageAttachment, "id" | "previewUrl">,
  place?: PlaceKey,
): Promise<ImageAttachment | null> {
  if (!isImageFile(file)) return null;
  if (file.size > IMAGE_MAX_BYTES) throw new AttachError(file.name, IMAGE_MAX_BYTES);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const uploadId = newUploadId();
  const saved = await withUploadDeadline(file.size, (signal) => uploadWithRetry<{ path: string; mime: string; bytes: number }>(
    `${place ? placeUploadPath(place, "attachments") : "/api/attachments"}?uploadId=${encodeURIComponent(uploadId)}`,
    {
      method: "POST",
      headers: { "content-type": file.type },
      body: bytes,
      signal,
    },
  ));
  const mime = file.type.split(";", 1)[0]!.trim().toLowerCase();
  if (saved?.mime !== mime || saved.bytes !== file.size || typeof saved.path !== "string" ||
    attachmentBasename(saved.path) !== `${place ? placeFilePrefix(place) : ""}${uploadId}${IMAGE_EXTENSION_BY_MIME[mime]}`) {
    throw new Error("upload returned invalid image metadata");
  }
  return {
    kind: "image",
    id: optimistic?.id ?? newId(),
    path: saved.path,
    name: canonicalImageName(file.name, saved.path, saved.mime),
    size: saved.bytes,
    mime: saved.mime,
    ...(optimistic?.previewUrl ? { previewUrl: optimistic.previewUrl } : {}),
  };
}

/** Copied into the private store so the companion route never sees an arbitrary Finder path.
 * `anyType` sends a file of any other type, which the server keeps as a plain download. `place` keeps it at another
 * place instead, for a bot of that place opened in place, under a name of this page's for it. */
export async function fileAttachmentFromFile(file: File, anyType = false, place?: PlaceKey): Promise<FileAttachment | null> {
  const declared = file.type.split(";", 1)[0]!.trim().toLowerCase();
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const video = ACCEPTED_VIDEO_MIMES.has(declared) ? declared : VIDEO_MIMES_BY_EXTENSION[extension];
  const cad = file.name.includes(".") && CAD_EXTENSIONS.has(extension) ? `application/x-${extension}` : null;
  const mime = cad ?? documentMime(file) ??
    (ACCEPTED_AUDIO_MIMES.has(declared) ? declared : AUDIO_MIMES_BY_EXTENSION[extension]) ??
    ARCHIVE_MIMES_BY_EXTENSION[extension] ??
    (file.size <= FILE_MAX_BYTES ? video : undefined) ??
    (anyType ? declared || "application/octet-stream" : undefined);
  if (!mime) return null;
  if (file.size > FILE_MAX_BYTES) throw new AttachError(file.name, FILE_MAX_BYTES);
  const uploadId = newUploadId();
  const saved = await uploadWithRetry<{ path: string; name: string; bytes: number }>(
    `${place ? placeUploadPath(place, "files") : "/api/files"}?name=${encodeURIComponent(file.name)}&uploadId=${encodeURIComponent(uploadId)}`,
    {
      method: "POST",
      headers: { "content-type": mime },
      body: file,
    },
  );
  return fileAttachment(saved.name || file.name, saved.path, saved.bytes);
}

export function pasteAttachment(raw: string): PasteAttachment {
  const id = newId();
  const text = raw.replace(/\r\n?/g, "\n");
  return { kind: "paste", id, text, size: byteLength(text), lines: countLines(text) };
}

export function appendPastedText(text: string, pasted: string): string {
  if (!text) return pasted;
  return `${text}${text.endsWith("\n") ? "" : "\n\n"}${pasted}`;
}

export const INLINE_DROP_LIMIT = 512 * 1024;

export type DroppedFile = Pick<File, "name" | "size" | "type" | "text"> &
  Partial<Pick<File, "arrayBuffer">>;

export async function attachmentsFromDroppedFiles<T extends DroppedFile>(
  files: readonly T[],
  getPath: (file: T) => string,
): Promise<{ attachments: Attachment[]; rejectedNames: string[] }> {
  const results = await Promise.all(
    files.map(async (file) => {
      let path = "";
      try {
        path = getPath(file);
      } catch {
      }
      if (path) return { attachment: fileAttachment(file.name, path, file.size) };
      if (isInlineText(file) && file.size <= INLINE_DROP_LIMIT) {
        try {
          return { attachment: pasteAttachment(await file.text()) };
        } catch {
        }
      }
      return { rejectedName: file.name };
    }),
  );

  return {
    attachments: results.flatMap((result) =>
      "attachment" in result && result.attachment ? [result.attachment] : [],
    ),
    rejectedNames: results.flatMap((result) =>
      "rejectedName" in result && result.rejectedName ? [result.rejectedName] : [],
    ),
  };
}

function isInlineText(file: DroppedFile): boolean {
  return file.type.startsWith("text/") || file.type === "application/json";
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function composeMessage(text: string, attachments: Attachment[]): string {
  const parts = [attachments.length ? closeUnfinishedCodeFence(text.trim()) : text.trim()];
  attachments.forEach((a, i) => {
    if (a.kind === "citation") {
      parts.push(serializeCitation(a));
    } else if (a.kind === "paste") {
      parts.push(`<pasted-text index="${i + 1}">\n${a.text}\n</pasted-text>`);
    } else if (a.kind === "image") {
      parts.push(`<attached-image path="${escapeAttribute(a.path)}" name="${escapeAttribute(a.name)}" />`);
    } else {
      parts.push(`<attached-file path="${escapeAttribute(a.path)}" name="${escapeAttribute(a.name)}" />`);
    }
  });
  return parts.filter(Boolean).join("\n\n");
}

export type TranscriptFileAttachment = {
  path: string;
  name: string;
  private?: boolean;
};

export type TranscriptImageAttachment = {
  path: string;
  name: string;
  private?: boolean;
};

export type TranscriptAttachments = {
  display: string;
  images: TranscriptImageAttachment[];
  files: TranscriptFileAttachment[];
};

/** A second encoded pass stays encoded rather than turning attacker-controlled text into markup. */
export function decodeAttachmentAttribute(value: string): string {
  return value.replace(/&(quot|lt|gt|amp);|&#(9|10|13);/g, (entity, named: string | undefined, numeric: string | undefined) => {
    if (numeric === "9") return "\t";
    if (numeric === "10") return "\n";
    if (numeric === "13") return "\r";
    if (named === "quot") return '"';
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "amp") return "&";
    return entity;
  });
}

/** Control and bidi characters can make an untrusted name misleading. */
function transcriptFileName(path: string, suppliedName?: string): string {
  const decoded = suppliedName ? decodeAttachmentAttribute(suppliedName) : attachmentBasename(path);
  const clean = (value: string) => Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    const control = code <= 31 || (code >= 127 && code <= 159);
    const bidiControl = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    return control || bidiControl ? " " : character;
  }).join("").replace(/\s+/g, " ").trim();
  const safe = clean(attachmentBasename(decoded));
  const fallback = clean(attachmentBasename(path));
  return Array.from(safe || fallback || "Attached file").slice(0, 180).join("");
}

/** A file of a message's own, read through that message (requestMessageFile) and never by an open address. One kept at
 * another place, a bot of which is open in place, carries that place's key in front. */
export function isPrivateAttachmentPath(path: string): boolean {
  const name = attachmentBasename(path), key = placeKeyOfFile(name);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[a-z0-9]+$/i
    .test(key ? name.slice(placeFilePrefix(key).length) : name);
}

type TranscriptFence = {
  marker: "`" | "~";
  length: number;
};

type TranscriptBlock =
  | { kind: "untilBlank" }
  | { kind: "untilToken"; closingToken: string; hiddenWrapper?: boolean };

export const PASTED_TEXT_OPEN = /^ {0,3}<pasted-text(?:[\t ]+index="\d+")?[\t ]*>[\t ]*$/i;
export const PASTED_TEXT_CLOSE = /^[\t ]*<\/pasted-text>[\t ]*$/i;

/** An unterminated fence protects the rest of the message: examples must never become actionable attachments. */
function transcriptFenceMarker(line: string): (TranscriptFence & { remainder: string }) | null {
  let index = 0;
  while (index < line.length && index < 4 && line[index] === " ") index += 1;
  if (index > 3) return null;
  const marker = line[index];
  if (marker !== "`" && marker !== "~") return null;
  const start = index;
  while (index < line.length && line[index] === marker) index += 1;
  const length = index - start;
  if (length < 3) return null;
  return { marker, length, remainder: line.slice(index) };
}

const COMMONMARK_BLOCK_TAGS = [
  "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center", "col",
  "colgroup", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure",
  "footer", "form", "frame", "frameset", "h[1-6]", "head", "header", "hr", "html", "iframe", "legend",
  "li", "link", "main", "menu", "menuitem", "nav", "noframes", "ol", "optgroup", "option", "p",
  "param", "search", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "title",
  "tr", "track", "ul",
].join("|");

const COMMONMARK_TYPE_1 = /^ {0,3}<(script|pre|style|textarea)(?:[\t ]|>|$)/i;
const COMMONMARK_TYPE_6 = new RegExp(
  `^ {0,3}</?(?:${COMMONMARK_BLOCK_TAGS})(?:[\\t ]|/?>|$)`,
  "i",
);
const HTML_ATTRIBUTE_NAME = "[A-Za-z_:][A-Za-z0-9_.:-]*";
const HTML_ATTRIBUTE_VALUE = `(?:[^\\s"'=<>\\x60]+|'[^']*'|"[^"]*")`;
const HTML_ATTRIBUTE = `(?:[\\t ]+${HTML_ATTRIBUTE_NAME}(?:[\\t ]*=[\\t ]*${HTML_ATTRIBUTE_VALUE})?)`;
const COMMONMARK_TYPE_7 = new RegExp(
  `^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*${HTML_ATTRIBUTE}*[\\t ]*/?>|</[A-Za-z][A-Za-z0-9-]*[\\t ]*>)[\\t ]*$`,
);

/** CommonMark HTML blocks: types 1-5 end at their terminator, types 6-7 at the next blank line. */
function transcriptBlockStarting(line: string): TranscriptBlock | null {
  const lower = line.toLowerCase();
  const commentStart = lower.indexOf("<!--");
  if (commentStart >= 0 && lower.indexOf("-->", commentStart + 4) < 0) {
    return { kind: "untilToken", closingToken: "-->" };
  }

  const content = line.match(/^ {0,3}(.*)$/)?.[1];
  if (content === undefined) return null;
  const lowerContent = content.toLowerCase();

  const pastedText = /^<pasted-text(?:[\t >]|$)/i.exec(content);
  if (pastedText) {
    return lowerContent.includes("</pasted-text>")
      ? null
      : { kind: "untilToken", closingToken: "</pasted-text>" };
  }

  const typeOne = COMMONMARK_TYPE_1.exec(line);
  if (typeOne) {
    const closingToken = `</${typeOne[1]!.toLowerCase()}>`;
    return lower.includes(closingToken)
      ? null
      : { kind: "untilToken", closingToken };
  }

  const processing = lowerContent.indexOf("<?");
  if (processing === 0) {
    return lowerContent.indexOf("?>", 2) >= 0
      ? null
      : { kind: "untilToken", closingToken: "?>" };
  }
  const cdata = lowerContent.indexOf("<![cdata[");
  if (cdata === 0) {
    return lowerContent.indexOf("]]>", 9) >= 0
      ? null
      : { kind: "untilToken", closingToken: "]]>" };
  }
  if (/^<![A-Za-z]/.test(content)) {
    return content.indexOf(">", 2) >= 0
      ? null
      : { kind: "untilToken", closingToken: ">" };
  }

  if (COMMONMARK_TYPE_6.test(line) || COMMONMARK_TYPE_7.test(line)) {
    return { kind: "untilBlank" };
  }
  return null;
}

const TRANSCRIPT_ATTACHMENT_TAG =
  /^<attached-(image|file)[\t ]+path="([^"\r\n]*)"(?:[\t ]+name="([^"\r\n]*)")?[\t ]*\/>[\t ]*$/;

export function splitTranscriptAttachments(
  text: string,
  trimDisplay = true,
  hidePasteWrappers = true,
): TranscriptAttachments {
  const images: TranscriptImageAttachment[] = [];
  const files: TranscriptFileAttachment[] = [];
  let display = "";
  let fence: TranscriptFence | null = null;
  let block: TranscriptBlock | null = null;
  let cursor = 0;

  while (cursor < text.length) {
    const newline = text.indexOf("\n", cursor);
    const lineEnd = newline >= 0 ? newline : text.length;
    const wholeLineEnd = newline >= 0 ? newline + 1 : text.length;
    const rawLine = text.slice(cursor, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const marker = transcriptFenceMarker(line);
    let consumed = false;

    if (fence) {
      if (
        marker &&
        marker.marker === fence.marker &&
        marker.length >= fence.length &&
        /^[\t ]*$/.test(marker.remainder)
      ) {
        fence = null;
      }
    } else if (block) {
      if (block.kind === "untilBlank") {
        if (/^[\t ]*$/.test(line)) block = null;
      } else if (line.toLowerCase().includes(block.closingToken)) {
        if (block.hiddenWrapper && PASTED_TEXT_CLOSE.test(line)) consumed = true;
        block = null;
      }
    } else if (marker) {
      fence = { marker: marker.marker, length: marker.length };
    } else {
      const match = TRANSCRIPT_ATTACHMENT_TAG.exec(line);
      if (match) {
        const kind = match[1] as "image" | "file";
        const path = decodeAttachmentAttribute(match[2]!);
        if (path) {
          const attachment = {
            path,
            name: transcriptFileName(path, match[3]),
            ...(isPrivateAttachmentPath(path) ? { private: true } : {}),
          };
          if (kind === "image") images.push(attachment);
          else files.push(attachment);
          consumed = true;
        }
      }
      if (!consumed) {
        block = transcriptBlockStarting(line);
        if (hidePasteWrappers && block?.kind === "untilToken" && block.closingToken === "</pasted-text>" && PASTED_TEXT_OPEN.test(line)) {
          block = { ...block, hiddenWrapper: true };
          consumed = true;
        }
      }
    }

    if (!consumed) display += text.slice(cursor, wholeLineEnd);
    cursor = wholeLineEnd;
  }

  return { display: trimDisplay ? display.trim() : display, images, files };
}

/** A file uploaded for a message and taken off it before sending: the server keeps it only while a message uses it. One
 * kept at another place goes by its name there, the place's key in front, and is dropped by that place's own rule. */
export function discardUnsentUpload(attachment: Attachment): void {
  if ((attachment.kind !== "image" && attachment.kind !== "file") || !attachment.path) return;
  const name = attachmentBasename(attachment.path);
  if (!/^[A-Za-z0-9-]+\.[A-Za-z0-9]{1,10}$/.test(name)) return;
  void serverFetch(`/api/attachments/${encodeURIComponent(name)}`, { method: "DELETE" }).catch(() => undefined);
}

/** Attachments taken in but never put on the message: their previews and uploads are let go. */
export function discardUnplacedAttachments(attachments: readonly Attachment[]): void {
  for (const attachment of attachments) {
    if (attachment.kind === "image") releaseAttachmentImagePreview(attachment);
    discardUnsentUpload(attachment);
  }
}

export function attachmentBasename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

const previewHandoffs = new Map<string, { url: string; timer: ReturnType<typeof setTimeout> }>();
const PREVIEW_HANDOFF_MS = 60_000;

function revokeBlobUrl(url: string | undefined): void {
  if (!url?.startsWith("blob:") || typeof URL.revokeObjectURL !== "function") return;
  URL.revokeObjectURL(url);
}

export function handoffAttachmentImagePreview(path: string, previewUrl: string | undefined): void {
  if (!path || !previewUrl?.startsWith("blob:")) return;
  const previous = previewHandoffs.get(path);
  if (previous) {
    clearTimeout(previous.timer);
    if (previous.url !== previewUrl) revokeBlobUrl(previous.url);
  }
  const timer = setTimeout(() => {
    if (previewHandoffs.get(path)?.url !== previewUrl) return;
    previewHandoffs.delete(path);
    revokeBlobUrl(previewUrl);
  }, PREVIEW_HANDOFF_MS);
  (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  previewHandoffs.set(path, { url: previewUrl, timer });
}

export function releaseAttachmentImagePreview(attachment: ImageAttachment): void {
  const handed = attachment.path ? previewHandoffs.get(attachment.path) : undefined;
  if (handed && handed.url === attachment.previewUrl) {
    clearTimeout(handed.timer);
    previewHandoffs.delete(attachment.path);
  }
  revokeBlobUrl(attachment.previewUrl);
}

/** The renderer never loads a transcript-provided URL directly; only server-generated names become same-origin URLs. */
export function attachmentImageUrl(path: string): string | null {
  const local = previewHandoffs.get(path);
  if (local) return local.url;
  const name = attachmentBasename(path);
  if (!/^[A-Za-z0-9-]+\.(png|jpg|gif|webp)$/.test(name)) return null;
  return `/api/attachments/${encodeURIComponent(name)}`;
}

export function attachmentAudioUrl(path: string): string | null {
  const name = attachmentBasename(path);
  if (!/^[A-Za-z0-9-]+\.(?:mp3|wav)$/.test(name)) return null;
  return `/api/attachments/${encodeURIComponent(name)}`;
}

export async function intakeFiles<T extends DroppedFile & { type: string }>(
  _files: readonly T[],
  _opts: {
    allowImages: boolean;
    getPath: (file: T) => string;
    uploadImage: (file: T) => Promise<Attachment | null>;
    /** `anyType` is set for a file nothing else takes, to upload it as a plain download. */
    uploadFile?: (file: T, anyType?: boolean) => Promise<FileAttachment | null>;
    /** Images the message can still take; the rest are left out and named in the notice. */
    imageSlots?: number;
    /** Image bytes the message can still take; images past it are left out the same way. */
    imageBytes?: number;
    /** The file's place on the computer the bot runs on, or "": a file over the upload limits is attached by that place
     * instead, so the bot reads the original there. Only the desktop app on its own server gives one. */
    localPath?: (file: T) => string;
    /** A bot of another place opened in place: it reads its files there, so every file is kept at that place by
     * upload, and never named by a place on this computer. */
    place?: PlaceKey;
  },
): Promise<{ attachments: Attachment[]; problems: AttachProblem[]; notice: string | null }> {
  const { allowImages, uploadImage } = _opts;
  // Only a bot that runs on this computer can read a file where it lies here.
  const getPath = _opts.place ? () => "" : _opts.getPath, localPath = _opts.place ? undefined : _opts.localPath;
  const images = allowImages ? _files.filter((file) => isImageFile(file)) : [];
  const overflow = new Set(fitImagesToSlots(images, _opts.imageSlots ?? Infinity, _opts.imageBytes).leftOut);
  const inPlace = new Map<T, FileAttachment>();
  if (localPath) {
    for (const file of _files) {
      if (!overflow.has(file) && file.size <= (allowImages && isImageFile(file) ? IMAGE_MAX_BYTES : FILE_MAX_BYTES)) continue;
      let path = "";
      try {
        path = localPath(file);
      } catch {
      }
      if (path) inPlace.set(file, fileAttachment(file.name, path, file.size));
    }
  }
  const leftOut = [...overflow].filter((file) => !inPlace.has(file)).map((file) => file.name);
  const files = _files.filter((file) => !overflow.has(file) || inPlace.has(file));
  const uploadFile = _opts.uploadFile ?? (async (file: T, anyType?: boolean) => {
    if (!file.arrayBuffer) return null;
    return fileAttachmentFromFile(file as unknown as File, anyType, _opts.place);
  });
  const failed = (file: T, err: unknown): { uploadError: AttachProblem; uploadErrorText: string } => ({
    uploadError: err instanceof AttachError ? err.problem
      : { kind: "upload-failed", name: file.name, reason: err instanceof Error ? err.message : "upload failed", ...((err as { tooBig?: unknown } | null)?.tooBig === true ? { tooBig: true as const } : {}), ...serverErrorFields(err) },
    uploadErrorText: `${file.name}: ${err instanceof Error ? err.message : "upload failed"}`,
  });
  const results = await Promise.all(files.map(async (file): Promise<{
    attachments: Attachment[];
    rejectedNames: string[];
    uploadError?: AttachProblem;
    uploadErrorText?: string;
  }> => {
    const located = inPlace.get(file);
    if (located) return { attachments: [located], rejectedNames: [] };
    if (allowImages && isImageFile(file)) {
      try {
        const attachment = await uploadImage(file);
        return { attachments: attachment ? [attachment] : [], rejectedNames: [] };
      } catch (err) {
        return { attachments: [], rejectedNames: [], ...failed(file, err) };
      }
    }
    try {
      const attachment = await uploadFile(file);
      if (attachment) {
        return { attachments: [attachment], rejectedNames: [] };
      }
    } catch (err) {
      return { attachments: [], rejectedNames: [], ...failed(file, err) };
    }
    const result = await attachmentsFromDroppedFiles([file], getPath);
    if (!result.rejectedNames.length) return result;
    try {
      const attachment = await uploadFile(file, true);
      return attachment ? { attachments: [attachment], rejectedNames: [] } : result;
    } catch (err) {
      return { attachments: [], rejectedNames: [], ...failed(file, err) };
    }
  }));
  const attachments = results.flatMap((result) => result.attachments);
  const rejectedNames = results.flatMap((result) => result.rejectedNames);
  const uploadErrors = results.flatMap((result) => result.uploadError ? [result.uploadError] : []);
  const pathless = rejectedNames.length
    ? `Unable to attach ${rejectedNames.join(", ")}. Choose a supported image, document, or audio file.`
    : null;
  const uploadErrorText = results.flatMap((result) => result.uploadErrorText ? [result.uploadErrorText] : []).join("; ") || null;
  const notice = pathless && uploadErrorText ? `${pathless} (${uploadErrorText})` : (pathless ?? uploadErrorText);
  const limited = leftOut.length ? imageLimitNotice(leftOut) : null;
  return {
    attachments,
    problems: [
      ...(leftOut.length ? [{ kind: "image-limit" as const, names: leftOut }] : []),
      ...(rejectedNames.length ? [{ kind: "unsupported" as const, names: rejectedNames }] : []),
      ...uploadErrors,
    ],
    notice: limited && notice ? `${limited} ${notice}` : (limited ?? notice),
  };
}

export function composerShouldRefocus(active: FocusNode | null, input: ComposerInputNode): boolean {
  if (!active || active === input) return true;
  const root = input.ownerDocument;
  if (active === root.body || active === root.documentElement) return true;
  const composer = input.closest("[data-tour=composer]");
  return Boolean(composer?.contains(active));
}

export function composerTakesFocusOnOpen(active: OpenFocusNode | null, input: ComposerInputNode): boolean {
  if (composerShouldRefocus(active, input)) return true;
  if (!active) return true;
  const tag = active.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable) return false;
  return !active.closest?.("[role=dialog], [role=alertdialog], [aria-modal=true]");
}

export function replyTargetTakesFocus(previousId: string | null | undefined, nextId: string | null | undefined): boolean {
  return Boolean(nextId) && nextId !== previousId;
}

// Also compiled for the server, which has no DOM types.
type FocusNode = object;
interface OpenFocusNode {
  tagName?: string;
  isContentEditable?: boolean;
  closest?(selector: string): object | null;
}
interface ComposerInputNode {
  ownerDocument: { body: FocusNode | null; documentElement: FocusNode | null };
  closest(selector: string): { contains(node: FocusNode | null): boolean } | null;
}
