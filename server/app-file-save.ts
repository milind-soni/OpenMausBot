// A connected-app tool that fetches a file (a Drive download, a mail attachment) is answered by the provider with a link
// to a copy on its storage that opens for anyone who has it. Where the server saves the file instead, it fetches each
// such copy itself into the conversation's own inbox (`inbox/apps/<app>/`, server/host/handoff-inbox.ts) and puts the
// file's path where the link was: the link never reaches the bot, the conversation, the logs or the model.
//
// Security:
// - Only links the answer of a file-fetching call carries are read, and only those on the provider's storage hosts
//   (connector-file-links.ts stagedFileUrl). Any staged link left over is withheld as before, so nothing fails open.
// - The file lands in the conversation's own folder (task-workspaces/<bot>/<thread>), never the bot's shared one, and is
//   placed by the inbox's guard: the bot can write that folder, so every folder on the way is checked to be a real one.
//   It is fetched first into a folder of the server's own, so a half-written file is never where the bot reads.
// - Its name is made here: the app's name, a random part and, from the link or the answer's type, an extension.
// - Per file, per call and per conversation there are limits on size, count and time.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join, posix } from "node:path";

import { FILE_MAX_BYTES, limitMegabytes } from "../shared/upload-limits.ts";
import { fetchStagedFile, type StagedFetchFailure, type StagedFetchOptions, type StagedFetchResult } from "./app-file-fetch.ts";
import { returnsFileLink } from "../shared/outbound.ts";
import { linksIn, replacedLinks, stagedFileUrl, withheldFileLinks } from "./connector-file-links.ts";
import { INBOX_FOLDER, inboxSenderPart, placeInInbox } from "./host/handoff-inbox.ts";

/** The inbox folder app files land in: `inbox/apps/<app>/`. */
export const APP_FILES_PART = "apps";

export interface AppFileLimits {
  /** Bytes of one file. */
  fileBytes: number;
  /** Bytes and files the conversation's `inbox/apps` may hold before a new one is refused. */
  folderBytes: number;
  folderFiles: number;
  /** Files one call may save. */
  perCall: number;
  /** Time for one file, and for all of one call's. */
  fileMs: number;
  callMs: number;
  /** Files fetched at once across the server. */
  atOnce: number;
}

export const APP_FILE_LIMITS: AppFileLimits = {
  fileBytes: FILE_MAX_BYTES,
  folderBytes: 2 * 1024 * 1024 * 1024,
  folderFiles: 500,
  perCall: 10,
  fileMs: 3 * 60_000,
  callMs: 8 * 60_000,
  atOnce: 3,
};

export interface AppFileSaverDeps {
  /** `<data>/task-workspaces`. */
  taskWorkspaces: string;
  /** A folder only the server uses, where a file is fetched before it is placed. */
  partialDir: string;
  limits?: Partial<AppFileLimits>;
  /** Tests: the fetch of one file. */
  fetchFile?: (url: URL, target: string, options: StagedFetchOptions) => Promise<StagedFetchResult>;
  platform?: NodeJS.Platform;
}

export interface AppFileSaveCall {
  botId: string;
  threadId: string;
  /** The app the call fetches from, as the card names it (Google Drive), for the folder's name. */
  app: string | null;
  /** The relay's caller went away. */
  signal?: AbortSignal;
  /** The address of the connected-apps service the call went through (loopbackOrigin). */
  service?: string;
  /** Read again when the answer is in: whether the server still saves files here; when not, links are withheld. */
  still?: () => boolean;
}

/** Where the server saves fetched files instead of handing the bot their links. The turn runs at Full access on the
 * managed service (`levelFull`, `managed`), in the bot's own conversation with the person, where its shell reads the
 * conversation's folder: not a room (whose folder a room's box may not hold), a routine's script (no shell), a Local VM
 * or another place's runtime (other paths), a team's workspace, or a guest's, confined, linked-place or Bot API turn
 * (those keep today's card). The conversation's folder exists (a turn there made it, so a bot box holds it). */
export function savesAppFiles(turn: {
  managed: boolean; levelFull: boolean; room: boolean; script: boolean; elsewhere: boolean; team: boolean; limited: boolean; folder: boolean;
}): boolean {
  return turn.managed && turn.levelFull && !turn.room && !turn.script && !turn.elsewhere && !turn.team && !turn.limited && turn.folder;
}

/** The app tool of a request whose every call fetches a file, whose answer the server saves files from; undefined for
 * any other request. A batch that also reads mail or a document keeps today's card: links in those answers are written
 * by outside parties, and are never fetched. */
export function fileFetchIn(calls: ReadonlyArray<{ slug: string }>): string | undefined {
  return calls.length && calls.every((call) => returnsFileLink(call.slug)) ? calls[0]!.slug : undefined;
}

/** The origin of a connected-apps service run on this computer (development and tests), whose own links it may save, as
 * composio-files.ts takes its upload links; null for any other service. */
export function loopbackServiceOrigin(service: string | undefined): string | null {
  try {
    const url = new URL(service ?? "");
    return (url.protocol === "http:" || url.protocol === "https:") && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const realFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The conversation's own folder, when it is a real folder (made when a turn there starts), else null. */
export function conversationFolder(taskWorkspaces: string, botId: string, threadId: string): string | null {
  if (!ID.test(botId) || !ID.test(threadId)) return null;
  const folder = join(taskWorkspaces, botId, threadId);
  return realFolder(join(taskWorkspaces, botId)) && realFolder(folder) ? folder : null;
}

/** What the conversation's `inbox/apps` holds now, without following a link. */
function heldInApps(folder: string): { bytes: number; files: number } {
  const held = { bytes: 0, files: 0 };
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || !realFolder(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile()) {
        held.files += 1;
        held.bytes += lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
      }
    }
  };
  walk(join(folder, INBOX_FOLDER, APP_FILES_PART), 0);
  return held;
}

const TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
  "text/plain": ".txt", "text/csv": ".csv", "application/json": ".json", "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

const hasControl = (text: string) => [...text].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f);

/** The extension a saved file gets: the link's own, when it is a plain one, else the answer's type's, else none. */
export function savedExtension(url: URL, contentType: string | null): string {
  let last = "";
  try { last = decodeURIComponent(url.pathname.split("/").pop() ?? ""); } catch { last = ""; }
  const own = /[\\/]/.test(last) || hasControl(last) ? "" : extname(last).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(own)) return own;
  return TYPE_EXTENSIONS[(contentType ?? "").split(";")[0]!.trim().toLowerCase()] ?? "";
}

/** The path as the bot reads it, with `/` on every platform: the note stands inside JSON at any depth of quoting, so it
 * may hold no quote and no backslash. */
export function shownPath(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const shown = platform === "win32" ? path.replace(/\\/g, "/") : path;
  return /["\\]/.test(shown) || hasControl(shown) ? null : posix.normalize(shown);
}

export const savedNote = (path: string, bytes: number) =>
  `OpenMausBot saved this file at ${path} (${bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`}). There is no link to it; read it from there.`;

function failedNote(why: StagedFetchFailure | "too-many" | "folder-full" | "not-placed", limits: AppFileLimits): string {
  const reason = {
    refused: "the app's storage refused the download",
    "too-large": `it is larger than ${limitMegabytes(limits.fileBytes)} MB`,
    "too-slow": "the download took too long",
    unreachable: "the app's storage could not be reached",
    "not-public": "the storage's address is not on the public internet",
    redirected: "the storage sent the download somewhere else",
    aborted: "the call was stopped",
    "too-many": `one call saves at most ${limits.perCall} files`,
    "folder-full": `this conversation already holds ${limitMegabytes(limits.folderBytes)} MB or ${limits.folderFiles} files from apps; remove some from ${INBOX_FOLDER}/${APP_FILES_PART} first`,
    "not-placed": "it could not be put in this conversation's folder",
  }[why];
  return `OpenMausBot did not save this file: ${reason}. The link was not kept. Tell the person which file could not be fetched.`;
}

/** Files fetched at once across the server, so repeated calls cannot fill the disk or the network together. */
function gate(size: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try { return await work(); } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

export function createAppFileSaver(deps: AppFileSaverDeps) {
  const limits: AppFileLimits = { ...APP_FILE_LIMITS, ...deps.limits };
  const fetchFile = deps.fetchFile ?? fetchStagedFile;
  const atOnce = gate(limits.atOnce);
  let cleared = false;

  /** The partial folder holds only files in flight: one left by a stop is taken away the first time it is used. */
  function partialFolder(): string {
    if (!cleared) {
      rmSync(deps.partialDir, { recursive: true, force: true });
      cleared = true;
    }
    mkdirSync(deps.partialDir, { recursive: true, mode: 0o700 });
    return deps.partialDir;
  }

  async function saveOne(url: URL, call: AppFileSaveCall, folder: string, signal: AbortSignal, loopbackOrigin: string | null): Promise<string> {
    const held = heldInApps(folder);
    if (held.bytes >= limits.folderBytes || held.files >= limits.folderFiles) return failedNote("folder-full", limits);
    return atOnce(async () => {
      if (signal.aborted) return failedNote("aborted", limits);
      const partial = join(partialFolder(), `${randomBytes(12).toString("hex")}.part`);
      try {
        const fetched = await fetchFile(url, partial, {
          maxBytes: limits.fileBytes, timeoutMs: limits.fileMs, signal, loopbackOrigin,
        });
        if (!fetched.ok) return failedNote(fetched.why, limits);
        const app = inboxSenderPart(call.app ?? "", "app");
        const name = `${app}-${randomBytes(4).toString("hex")}${savedExtension(url, fetched.contentType)}`;
        let landed: string;
        try {
          landed = await placeInInbox({ root: folder, fromPart: APP_FILES_PART, assignmentPart: app }, partial, name);
        } catch {
          return failedNote("not-placed", limits);
        }
        const shown = shownPath(landed, deps.platform);
        if (!shown) {
          rmSync(landed, { force: true });
          return failedNote("not-placed", limits);
        }
        return savedNote(shown, fetched.bytes);
      } finally {
        rmSync(partial, { force: true });
      }
    });
  }

  return {
    /** The answer with each staged link replaced by the saved file's path, or by a reason it was not saved; any other
     * staged link withheld. */
    async save(bytes: Uint8Array, call: AppFileSaveCall): Promise<Uint8Array> {
      if (call.still && !call.still()) return withheldFileLinks(bytes);
      const text = new TextDecoder().decode(bytes);
      const loopbackOrigin = loopbackServiceOrigin(call.service);
      const pick = (link: string): URL | null => {
        const staged = stagedFileUrl(link);
        if (staged) return staged;
        if (!loopbackOrigin) return null;
        try { const url = new URL(link); return url.origin === loopbackOrigin ? url : null; } catch { return null; }
      };
      const found = text.toLowerCase().includes("http") ? linksIn(text, pick) : new Map<string, URL>();
      if (!found.size) return withheldFileLinks(bytes);
      const folder = conversationFolder(deps.taskWorkspaces, call.botId, call.threadId);
      const timedOut = AbortSignal.timeout(limits.callMs);
      const signal = call.signal ? AbortSignal.any([call.signal, timedOut]) : timedOut;
      const notes = new Map<string, string>(), byUrl = new Map<string, string>();
      let count = 0;
      for (const [link, url] of found) {
        let note = byUrl.get(url.href);
        if (note === undefined) {
          count += 1;
          note = !folder ? failedNote("not-placed", limits)
            : count > limits.perCall ? failedNote("too-many", limits)
            : await saveOne(url, call, folder, signal, loopbackOrigin);
          byUrl.set(url.href, note);
        }
        notes.set(link, note);
      }
      return withheldFileLinks(new TextEncoder().encode(replacedLinks(text, notes)), new Set(notes.values()));
    },
  };
}

export type AppFileSaver = ReturnType<typeof createAppFileSaver>;
