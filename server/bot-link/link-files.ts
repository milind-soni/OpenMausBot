// The bytes of files that cross a link, while they wait between the other side and the attachment store.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import type { PassedFile } from "../host/handoff-files.ts";
import { FILES_MAX, type FileMeta, type FileWay } from "./protocol.ts";

const DAY_MS = 24 * 60 * 60_000;
const SPOOL = "bot-link-files";
/** Bytes that crossed and were never stored (their hand-off was dropped, a side restarted) are removed after this long,
 * and a place's oldest go first when that place's together pass the size. */
export const SPOOL_KEEP_MS = DAY_MS;
export const SPOOL_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** A file the other side refuses is not offered for ever. */
export const FILE_TRIES = 3;
/** A file that could not cross yet is tried again after this long, doubling up to five minutes. */
const FILE_RETRY_MS = 5_000;
const FILE_RETRY_MAX_MS = 5 * 60_000;

/** How the side that asks moves a file's bytes: it puts the ones it sends and gets the ones it is sent. `holds`: the Cloud already
 * has this file, so it is not sent again. `gone` on an error: the Cloud said it will not take it or has no such file, so
 * asking again would not help. */
export interface FileTransfer {
  holds(id: string, way: FileWay, index: number, file: PassedFile): Promise<boolean>;
  push(id: string, way: FileWay, index: number, file: PassedFile): Promise<void>;
  pull(id: string, way: FileWay, index: number, meta: FileMeta, to: string): Promise<void>;
}
const gone = (message: string) => Object.assign(new Error(message), { gone: true });
export const isGone = (error: unknown) => Boolean((error as { gone?: unknown } | null)?.gone);
export const said = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const metaOf = (files: readonly PassedFile[]): FileMeta[] => files.slice(0, FILES_MAX).map(({ name, mime, kind, bytes }) => ({ name: name.slice(0, 255), mime: mime.slice(0, 200), kind, bytes }));

export function createLinkFiles(deps: {
  dataDir: string;
  now(): number;
  /** The link is on. */
  on(): boolean;
  /** This place asks `peer`, so it moves the bytes; a place that is asked only keeps them. */
  dialer(peer: string): boolean;
  /** How the bytes cross to `peer`, while this place is connected to it. */
  transfer(peer: string): FileTransfer | null;
  files(): { store(files: ReadonlyArray<{ path: string; name: string }>): Promise<PassedFile[]> } | undefined;
  /** As much as one place's waiting bytes may come to (SPOOL_MAX_BYTES). */
  maxBytes?: number;
  /** The first wait before a file that could not cross is tried again (FILE_RETRY_MS; tests). */
  retryMs?: number;
}) {
  const { now } = deps, maxBytes = deps.maxBytes ?? SPOOL_MAX_BYTES, firstRetryMs = deps.retryMs ?? FILE_RETRY_MS;
  /** A place's key as its folders start; anything else shares one name, so no key ever reaches a path as it came. */
  const tag = (peer: string) => (/^[0-9a-f]{8}$/u.test(peer) ? peer : "other");
  /** What waits to be tried again because a file could not cross yet, by what it is for. */
  const retries = new Map<string, { timer: NodeJS.Timeout; delay: number }>();

  const spoolRoot = join(deps.dataDir, SPOOL);
  /** Named for its place first, so each place's bytes are counted apart. */
  const spoolOf = (peer: string, id: string) => join(spoolRoot, `${tag(peer)}-${createHash("sha256").update(`${peer}\0${id}`).digest("hex").slice(0, 32)}`);
  /** Where one crossing file's bytes wait before they are stored: named for its type, never by a path the other side chose. */
  const spoolFile = (peer: string, id: string, way: FileWay, index: number, name: string) =>
    join(spoolOf(peer, id), way, `${index}-${basename(name.replace(/\\/gu, "/")).replace(/[^\w.-]+/gu, "_").slice(-120) || "file"}`);
  const unspool = (peer: string, id: string) => { rmSync(spoolOf(peer, id), { recursive: true, force: true }); };

  /** Tries `again` later, after a wait that doubles; `settled` forgets it. */
  function retryLater(key: string, again: () => void): void {
    const delay = Math.min((retries.get(key)?.delay ?? firstRetryMs / 2) * 2, FILE_RETRY_MAX_MS);
    clearTimeout(retries.get(key)?.timer);
    const timer = setTimeout(() => { if (retries.get(key)?.timer === timer && deps.on()) again(); }, delay);
    timer.unref?.();
    retries.set(key, { timer, delay });
  }
  const settled = (key: string) => { clearTimeout(retries.get(key)?.timer); retries.delete(key); };

  /** A computer puts the files a frame names before it sends the frame, each only if the Cloud does not hold it already;
   * the Cloud sends the frame and the computer gets them. */
  async function carry(peer: string, id: string, way: FileWay, files: readonly PassedFile[]): Promise<void> {
    if (!files.length || !deps.dialer(peer)) return;
    const transfer = deps.transfer(peer);
    if (!transfer) throw new Error("not connected");
    for (const [index, file] of files.slice(0, FILES_MAX).entries()) if (!await transfer.holds(id, way, index, file)) await transfer.push(id, way, index, file);
  }

  /** The files a frame names, in the attachment store: got from the Cloud, or already put here by the computer. */
  async function fetched(peer: string, id: string, way: FileWay, metas: readonly FileMeta[] | undefined): Promise<PassedFile[]> {
    const files = deps.files();
    if (!metas?.length || !files) return [];
    const waiting = metas.map((meta, index) => ({ path: spoolFile(peer, id, way, index, meta.name), name: meta.name, meta }));
    if (deps.dialer(peer)) {
      const transfer = deps.transfer(peer);
      if (!transfer) throw new Error("not connected");
      mkdirSync(join(spoolOf(peer, id), way), { recursive: true, mode: 0o700 });
      for (const [index, file] of waiting.entries()) {
        let have = -1;
        try { have = statSync(file.path).size; } catch { /* not got yet */ }
        if (have !== file.meta.bytes) await transfer.pull(id, way, index, file.meta, file.path);
      }
    } else if (waiting.some((file) => !existsSync(file.path))) throw gone("its files did not arrive");
    let stored: PassedFile[];
    try {
      stored = await files.store(waiting);
    } catch (error) {
      unspool(peer, id);
      throw gone(said(error));
    }
    unspool(peer, id);
    return stored;
  }

  /** Bytes left behind by hand-offs that never came to be stored: the old go, and a place's oldest go while that place's
   * are too many, so no place's bytes push out another's. */
  function sweep(): void {
    let entries: Array<{ path: string; peer: string; at: number; bytes: number }>;
    try {
      entries = readdirSync(spoolRoot).map((name) => {
        const path = join(spoolRoot, name);
        let at = 0, bytes = 0;
        const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const full = join(dir, entry.name); if (entry.isDirectory()) walk(full); else { const stat = statSync(full); bytes += stat.size; at = Math.max(at, stat.mtimeMs); } } };
        try { walk(path); if (at === 0) at = statSync(path).mtimeMs; } catch { /* going */ }
        return { path, peer: /^([0-9a-f]{8}|other)-/u.exec(name)?.[1] ?? "", at, bytes };
      });
    } catch { return; }
    const totals = new Map<string, number>();
    for (const entry of entries) totals.set(entry.peer, (totals.get(entry.peer) ?? 0) + entry.bytes);
    for (const entry of entries.sort((a, b) => a.at - b.at)) {
      const total = totals.get(entry.peer) ?? 0;
      if (now() - entry.at <= SPOOL_KEEP_MS && total <= maxBytes) continue;
      rmSync(entry.path, { recursive: true, force: true });
      totals.set(entry.peer, total - entry.bytes);
    }
  }
  /** One place's link ended: bytes that waited for it go. */
  function removeSpoolOf(peer: string): void {
    try { for (const name of readdirSync(spoolRoot)) if (name.startsWith(`${tag(peer)}-`) && tag(peer) !== "other") rmSync(join(spoolRoot, name), { recursive: true, force: true }); } catch { /* nothing spooled */ }
  }

  return {
    retryLater, settled, carry, fetched, sweep, unspool, removeSpoolOf,
    stopRetries(): void { for (const retry of retries.values()) clearTimeout(retry.timer); retries.clear(); },
    removeSpool(): void { rmSync(spoolRoot, { recursive: true, force: true }); },
    /** Whether these bytes are all here already. */
    spooled(peer: string, id: string, way: FileWay, index: number, name: string, bytes: number): boolean {
      try { return statSync(spoolFile(peer, id, way, index, name)).size === bytes; } catch { return false; }
    },
    /** Where a file's bytes go as they arrive. */
    spoolTo(peer: string, id: string, way: FileWay, index: number, name: string): string {
      mkdirSync(join(spoolOf(peer, id), way), { recursive: true, mode: 0o700 });
      return spoolFile(peer, id, way, index, name);
    },
  };
}
