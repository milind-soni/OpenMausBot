// Which links in a file-fetching tool's answer are the provider's own file links, and what a saved file is called.
//
// Security: a file answer also carries text outside parties wrote (a shared Drive file's name, a mail's subject). A link
// is therefore taken only from the provider's file object, read as JSON: an object with a string `name`, `mimetype` and
// `s3url` (FileDownloadable in Composio's SDK), and only its `s3url`. No other field is read, no string is parsed as
// JSON, and no free text is scanned. The link must then still be on the provider's storage (stagedFileUrl).
import { extname } from "node:path";

/** One file the answer names: its link as the answer writes it, and the type the provider declared. */
export interface AnsweredFile {
  link: string;
  mimetype: string;
}

const MAX_DEPTH = 24;
const MAX_FILES = 200;

function collect(value: unknown, depth: number, found: AnsweredFile[]): void {
  if (depth > MAX_DEPTH || found.length >= MAX_FILES || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collect(item, depth + 1, found);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.s3url === "string" && typeof record.name === "string" && typeof record.mimetype === "string") {
    found.push({ link: record.s3url.trim(), mimetype: record.mimetype });
    return;
  }
  for (const child of Object.values(record)) collect(child, depth + 1, found);
}

/** The JSON-RPC messages of a relayed answer: plain JSON, or the `data:` lines of an event stream. */
function messages(text: string): unknown[] {
  try {
    return [JSON.parse(text)];
  } catch {
    const out: unknown[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try { out.push(JSON.parse(line.slice(5))); } catch { /* not a message */ }
    }
    return out;
  }
}

/** The provider's file objects in a tool's answer: each `content` text that is JSON, and `structuredContent`. */
export function answeredFiles(text: string): AnsweredFile[] {
  const found: AnsweredFile[] = [];
  for (const message of messages(text)) {
    const result = message && typeof message === "object" ? (message as { result?: unknown }).result : undefined;
    if (!result || typeof result !== "object") continue;
    const { content, structuredContent } = result as { content?: unknown; structuredContent?: unknown };
    if (Array.isArray(content)) {
      for (const item of content) {
        const body = item && typeof item === "object" && (item as { type?: unknown }).type === "text" ? (item as { text?: unknown }).text : undefined;
        if (typeof body !== "string") continue;
        try { collect(JSON.parse(body), 0, found); } catch { /* text, not JSON: nothing is read from it */ }
      }
    }
    collect(structuredContent, 0, found);
  }
  return found;
}

/** Extensions a saved file may get: documents, images, audio, video and data. Nothing a system would run or open as a
 * program or page (no .sh, .py, .exe, .desktop, .html, .svg). */
const TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
  "image/heic": ".heic", "image/tiff": ".tiff", "image/bmp": ".bmp",
  "text/plain": ".txt", "text/csv": ".csv", "text/tab-separated-values": ".tsv", "text/markdown": ".md", "application/json": ".json",
  "application/zip": ".zip", "application/rtf": ".rtf",
  "application/msword": ".doc", "application/vnd.ms-excel": ".xls", "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt", "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/wav": ".wav", "audio/ogg": ".ogg",
  "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
};
const SAFE_EXTENSIONS = new Set([...Object.values(TYPE_EXTENSIONS), ".jpeg"]);
/** A file whose type says nothing safe. */
export const NEUTRAL_EXTENSION = ".bin";

const typeOf = (value: string | null | undefined) => (value ?? "").split(";")[0]!.trim().toLowerCase();
const hasControl = (text: string) => [...text].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f);

/** The extension a saved file gets: from the type the provider declared, else the type the storage answered, else the
 * link's own when it is on the safe list, else `.bin`. Never one a system runs. */
export function savedExtension(url: URL, declared: string | null, answered: string | null): string {
  const byType = TYPE_EXTENSIONS[typeOf(declared)] ?? TYPE_EXTENSIONS[typeOf(answered)];
  if (byType) return byType;
  let last = "";
  try { last = decodeURIComponent(url.pathname.split("/").pop() ?? ""); } catch { last = ""; }
  const own = /[\\/]/.test(last) || hasControl(last) ? "" : extname(last).toLowerCase();
  return SAFE_EXTENSIONS.has(own) ? own : NEUTRAL_EXTENSION;
}
