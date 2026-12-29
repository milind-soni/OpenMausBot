// The desktop bundle served from OMB_STATIC_DIR: content types, cache rules and the SPA fallback.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { ENTRY_PAGES } from "../shared/entry-pages.ts";
import { acceptsGzip, GZIP_MIN_BYTES, varyOnEncoding } from "./harness/tunnel-gzip.ts";
import { ipcPeer, isProxied } from "./request-auth.ts";

const gzipAsync = promisify(gzip);

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  // Licence texts, such as LICENSE_FOXIT.
  "": "text/plain; charset=utf-8",
};

const COMPRESSIBLE = new Set([".html", ".js", ".css", ".txt", ".svg", ".json", ".webmanifest"]);

/** Never framed (a hidden frame could act on a pair or sign-in page unseen), and no Referer. */
const PAGE_HEADERS = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } as const;

const PAGES: Record<string, string> = { "/": "/index.html", ...Object.fromEntries(ENTRY_PAGES.map((name) => [`/${name}`, `/${name}.html`])) };

const MAX_CACHED_FILE_BYTES = 512 * 1024;
const MAX_CACHE_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
/** Security: these files are served before sign-in, so the cache has room for the whole bundle. A visitor who keeps asking
 * for every file then costs one compression of each. */
const MAX_GZIP_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_GZIP_ENTRIES = 1024;
const MAX_GZIP_JOBS = 256;
const MAX_GZIP_JOB_BYTES = 16 * 1024 * 1024;

interface FileVersion {
  readonly size: number;
  readonly etag: string;
}

/** Bytes by file, least recently used out first; bytes kept for another version of the file are a miss. */
class FileBytesCache {
  private readonly entries = new Map<string, { data: Buffer; etag: string }>();
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  get(file: string, etag: string): Buffer | null {
    const hit = this.entries.get(file);
    if (hit?.etag !== etag) return null;
    this.entries.delete(file);
    this.entries.set(file, hit);
    return hit.data;
  }

  set(file: string, etag: string, data: Buffer): void {
    this.drop(file);
    if (data.length > this.maxBytes) return;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < this.maxEntries && this.bytes + data.length <= this.maxBytes) break;
      this.drop(oldest);
    }
    this.entries.set(file, { data, etag });
    this.bytes += data.length;
  }

  private drop(file: string): void {
    this.bytes -= this.entries.get(file)?.data.length ?? 0;
    this.entries.delete(file);
  }
}

const rawFiles = new FileBytesCache(MAX_CACHE_TOTAL_BYTES, MAX_CACHE_ENTRIES);
const gzippedFiles = new FileBytesCache(MAX_GZIP_TOTAL_BYTES, MAX_GZIP_ENTRIES);
const gzipsInFlight = new Map<string, Promise<Buffer | null>>();
let gzipJobBytes = 0;

function fileVersion(file: string): FileVersion | null {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return { size: stat.size, etag: `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"` };
}

function readRaw(file: string, etag: string): Buffer {
  const hit = rawFiles.get(file, etag);
  if (hit) return hit;
  const data = readFileSync(file);
  if (data.length <= MAX_CACHED_FILE_BYTES) rawFiles.set(file, etag, data);
  return data;
}

/** Null when the file changed meanwhile: the bytes may be another version's than `etag`. */
async function gzipFile(file: string, etag: string): Promise<Buffer | null> {
  const zipped = await gzipAsync(rawFiles.get(file, etag) ?? (await readFile(file)));
  if (fileVersion(file)?.etag !== etag) return null;
  gzippedFiles.set(file, etag, zipped);
  return zipped;
}

/** Visitors who arrive together share one pass over each file. Null when too much is being compressed already. */
function readGzipped(requested: string, { etag, size }: FileVersion): Buffer | Promise<Buffer | null> | null {
  // macOS and Windows open one file under any mix of upper and lower case; its real path is the same for all of them.
  const file = realpathSync.native(requested);
  const hit = gzippedFiles.get(file, etag);
  if (hit) return hit;
  const key = `${etag} ${file}`;
  const running = gzipsInFlight.get(key);
  if (running) return running;
  if (gzipsInFlight.size >= MAX_GZIP_JOBS || gzipJobBytes + size > MAX_GZIP_JOB_BYTES) return null;
  gzipJobBytes += size;
  const job = gzipFile(file, etag).finally(() => {
    gzipJobBytes -= size;
    gzipsInFlight.delete(key);
  });
  gzipsInFlight.set(key, job);
  return job;
}

/** Caddy 2.10 and later name themselves in Via on what they forward. */
function viaCaddy(req: IncomingMessage): boolean {
  return /\bcaddy\b/i.test(String(req.headers.via ?? ""));
}

/** Whether the bytes cross a network with nothing else to compress them. On this machine they would only cost time, and
 * Caddy, over TCP or as the peer on an IPC socket, compresses for itself. */
function worthGzipping(req: IncomingMessage): boolean {
  return isProxied(req) && !ipcPeer(req) && !viaCaddy(req);
}

function resolveInside(root: string, target: string): string | null {
  const base = resolve(root);
  const full = resolve(base, target.replace(/^\/+/, ""));
  const rel = relative(base, full);
  // isAbsolute: on Windows a path naming another drive ("/D:/x") resolves outside, and relative() returns it whole.
  if (rel.startsWith("..") || isAbsolute(rel) || rel.includes("\0")) return null;
  return full;
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
  if (header.trim() === "*") return true;
  return header.split(",").some((part) => part.trim() === etag);
}

function sendStatic(res: ServerResponse, file: string, cache: string | null, req?: IncomingMessage): boolean {
  const version = fileVersion(file);
  if (!version) return false;
  const extension = extname(file);
  const type = MIME[extension] ?? "application/octet-stream";
  const negotiable = COMPRESSIBLE.has(extension) && version.size >= GZIP_MIN_BYTES;
  const headers: Record<string, string | number> = {
    "content-type": type,
    // Weak, so RFC 9110 lets the raw and gzipped forms share it: a 304 is right whichever one the browser kept.
    etag: version.etag,
    ...(type === "text/html" ? PAGE_HEADERS : {}),
    ...(cache ? { "cache-control": cache } : {}),
    ...(negotiable ? { vary: varyOnEncoding(res.getHeader("vary")) } : {}),
  };
  if (etagMatches(req?.headers["if-none-match"], version.etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  const send = (data: Buffer, encoding: { "content-encoding"?: string } = {}) => {
    res.writeHead(200, { ...headers, ...encoding, "content-length": data.length });
    res.end(data);
  };
  const takesGzip = negotiable && req && worthGzipping(req) && acceptsGzip(req.headers["accept-encoding"]);
  const gzipped = takesGzip ? readGzipped(file, version) : null;
  const encoding = { "content-encoding": "gzip" };
  if (!gzipped) send(readRaw(file, version.etag));
  else if (Buffer.isBuffer(gzipped)) send(gzipped, encoding);
  else {
    gzipped
      .catch(() => null)
      .then((data) => (data ? send(data, encoding) : sendStatic(res, file, cache) || res.destroy()))
      .catch(() => res.destroy());
  }
  return true;
}

/** Public by design: the same bundle anyone can download, with no secrets, and /pair must load before a session exists. */
export function serveStatic(
  res: ServerResponse,
  path: string,
  staticDir: string | null,
  req?: IncomingMessage,
): boolean {
  if (!staticDir) return false;
  const safe = PAGES[path] ?? path.replace(/\.\./g, "");
  const file = resolveInside(staticDir, safe);
  if (file) {
    const type = MIME[extname(file)] ?? "application/octet-stream";
    // Vite content-hashes every file under /assets/, so those URLs are immutable while public/ has no assets/ dir.
    const cache = type === "text/html" ? "no-cache" : safe.startsWith("/assets/") ? "public, max-age=31536000, immutable" : null;
    if (sendStatic(res, file, cache, req)) return true;
  }
  // SPA fallback, never immutable: a missing chunk answered with the page must not stay cached under the chunk's URL.
  return sendStatic(res, join(staticDir, "index.html"), "no-cache", req);
}
