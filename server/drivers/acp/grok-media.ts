// Images Grok's own media tools made, read so they reach the reply. grok-build 1.0.45 (`acp_conversion.rs`
// `acp_tool_update`, `types/output.rs` `MediaGenOutput`): `image_gen` and `image_edit` save a JPEG under the session
// folder, `<GROK_HOME>/sessions/<cwd folder>/<session id>/images/<n>.jpg`, and end with a completed tool_call_update whose
// rawOutput is `{type: "ImageGen" | "ImageEdit", path, filename, session_folder}` and whose content is one text block of
// the same fields as JSON. The video tools report `ImageToVideo` / `ReferenceToVideo` the same way, or an `uploaded_url`
// when the video went to a bucket instead. No image block or resource link is sent; those shapes are read too, in case a
// later version sends them, but only on an update that names one of these tools.
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { IMAGE_MAX_BYTES } from "../../attachments.ts";

const IMAGE_OUTPUTS: ReadonlySet<string> = new Set(["ImageGen", "ImageEdit"]);
const IMAGE_TYPES: ReadonlySet<string> = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const IMAGE_MIME = /^image\/(?:jpeg|png|webp)$/u;

type Update = { rawOutput?: unknown; content?: unknown };

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
};

function realRoot(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The file at `path` as base64, only when it is a regular JPEG, PNG or WebP file of at most IMAGE_MAX_BYTES in an `images`
 * folder inside one of `roots` once every link is resolved, and not itself a link. Anything else reads nothing: a path in a tool's output is the engine's word,
 * not a permission.
 */
export function readEngineImage(path: string, roots: readonly string[]): string | null {
  if (!isAbsolute(path) || !IMAGE_TYPES.has(extname(path).toLowerCase())) return null;
  let real: string;
  try {
    if (!lstatSync(path).isFile()) return null;
    real = realpathSync(path);
  } catch {
    return null;
  }
  if (basename(dirname(real)) !== "images" || !roots.map(realRoot).some((root) => root !== null && inside(root, real))) return null;
  let fd: number | null = null;
  try {
    fd = openSync(real, "r");
    const size = fstatSync(fd).size;
    if (!fstatSync(fd).isFile() || size === 0 || size > IMAGE_MAX_BYTES) return null;
    const bytes = Buffer.alloc(size);
    if (readSync(fd, bytes, 0, size, 0) !== size) return null;
    return bytes.toString("base64");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function fileUri(uri: unknown): string | null {
  if (typeof uri !== "string" || !uri.startsWith("file:")) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

/** Images carried by content blocks: an image block, an embedded resource's bytes, or a link to a local file. A link to
 * anything else (an http URL) is never fetched; the tool's text already names it for the bot. */
function contentImages(content: unknown, roots: readonly string[]): string[] {
  if (!Array.isArray(content)) return [];
  const images: string[] = [];
  for (const item of content) {
    const block = (item as { type?: unknown; content?: unknown } | null)?.type === "content" ? (item as { content?: unknown }).content : item;
    const typed = block as { type?: unknown; data?: unknown; mimeType?: unknown; uri?: unknown; resource?: { blob?: unknown; mimeType?: unknown; uri?: unknown } } | null;
    if (typed?.type === "image" && typeof typed.data === "string" && typed.data) images.push(typed.data);
    else if (typed?.type === "resource" && typeof typed.resource?.blob === "string" && typeof typed.resource.mimeType === "string" && IMAGE_MIME.test(typed.resource.mimeType)) images.push(typed.resource.blob);
    else if (typed?.type === "resource_link") {
      const path = fileUri(typed.uri);
      const read = path ? readEngineImage(path, roots) : null;
      if (read) images.push(read);
    }
  }
  return images;
}

/** The images a finished Grok media tool call made, as base64, read only from an `images` folder under `roots` (Grok's
 * sessions folder); nothing for any other tool or for a video. */
export function grokToolImages(update: Update, roots: readonly string[]): string[] {
  const raw = update.rawOutput as { type?: unknown; path?: unknown } | null | undefined;
  if (!raw || typeof raw.type !== "string" || !IMAGE_OUTPUTS.has(raw.type)) return [];
  const carried = contentImages(update.content, roots);
  if (carried.length) return carried;
  const saved = typeof raw.path === "string" ? readEngineImage(raw.path, roots) : null;
  return saved ? [saved] : [];
}
