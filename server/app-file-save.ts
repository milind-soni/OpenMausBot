// A connected-app tool that fetches a file (a Drive download, a mail attachment) is answered by the provider with a link
// to a copy on its storage that opens for anyone who has it. Where the server saves the file instead, it fetches each
// such copy itself into the conversation's own inbox (`inbox/apps/<app>/`, server/host/handoff-inbox.ts) and puts the
// file's path where the link was: the link never reaches the bot, the conversation, the logs or the model.
//
// Security:
// - A link is taken only from the provider's own file object in the answer (app-file-answer.ts), never from free text
//   such as a shared file's name, and only on the provider's storage (connector-file-links.ts stagedFileUrl). Any staged
//   link left over is withheld as before, so nothing fails open.
// - The file lands in the conversation's own folder (task-workspaces/<bot>/<thread>), never the bot's shared one, and is
//   placed by the inbox's guard: the bot can write that folder, so every folder on the way is checked to be a real one.
//   It is fetched first into a folder of the server's own, so a half-written file is never where the bot reads.
// - Its name is made here: the app's name, a random part and an extension from a safe list (app-file-answer.ts).
// - Size, count, time and disk room are limited (app-file-space.ts); a saved file is remembered so an unattended run
//   does not send it on (app-file-origins.ts).
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join, posix } from "node:path";

import { FILE_MAX_BYTES, limitMegabytes } from "../shared/upload-limits.ts";
import { returnsFileLink } from "../shared/outbound.ts";
import { answeredFiles, savedExtension } from "./app-file-answer.ts";
import { fetchStagedFile, type StagedFetchFailure, type StagedFetchOptions, type StagedFetchResult } from "./app-file-fetch.ts";
import type { AppFileOrigins } from "./app-file-origins.ts";
import { APP_FILES_PART, createAppFileSpace, type DiskReading, type SpaceRefusal } from "./app-file-space.ts";
import { FILE_LINK_WITHHELD, linksIn, replacedLinks, stagedFileUrl, withheldFileLinks } from "./connector-file-links.ts";
import { INBOX_FOLDER, inboxSenderPart, placeInInbox } from "./host/handoff-inbox.ts";

export interface AppFileLimits {
  /** Bytes of one file. */
  fileBytes: number;
  /** Bytes and files the conversation's `inbox/apps` may hold before a new one is refused. */
  folderBytes: number;
  folderFiles: number;
  /** All conversations' app files together: this share of the disk, and at least `totalMinBytes`. */
  totalShare: number;
  totalMinBytes: number;
  /** Files one call may save. */
  perCall: number;
  /** Time for one file, and for all of one call's. */
  fileMs: number;
  callMs: number;
  /** Files fetched at once across the server. */
  atOnce: number;
}

const GB = 1024 * 1024 * 1024;

export const APP_FILE_LIMITS: AppFileLimits = {
  fileBytes: FILE_MAX_BYTES,
  folderBytes: 2 * GB,
  folderFiles: 500,
  totalShare: 0.2,
  totalMinBytes: 1 * GB,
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
  /** Where saved files are remembered by their bytes. */
  origins?: Pick<AppFileOrigins, "record">;
  limits?: Partial<AppFileLimits>;
  /** Tests: the disk's size and free space, and the fetch of one file. */
  disk?: (path: string) => DiskReading;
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
  /** Absolute proxy deadline for a speech-only batch. Older proxies have no deadline header. */
  speechDeadline?: number;
  /** The address of the connected-apps service the call went through (loopbackOrigin). */
  service?: string;
  /** Read again when the answer is in: whether the server still saves files here; when not, links are withheld. */
  still?: () => boolean;
}

/** Where the server saves fetched files instead of handing the bot their links: on My Cloud (`cloud`; a desktop or a
 * self-hosted server may need a proxy or a local DNS the server's own fetch does not use, so there the card stays), at
 * Full access on the managed service (`levelFull`, `managed`), for the person who owns it (`owner`, as personalAppScope
 * reads it), in the bot's own conversation, where its shell reads the conversation's folder: not a room (whose folder a
 * room's box may not hold), a routine's script (no shell), a Local VM or another place's runtime (other paths), a team's
 * workspace, or a guest's, confined, linked-place or Bot API turn (those keep today's card). The conversation's folder
 * exists (a turn there made it, so a bot box holds it). */
export function savesAppFiles(turn: {
  cloud: boolean; owner: boolean; managed: boolean; levelFull: boolean; room: boolean; script: boolean; elsewhere: boolean; team: boolean; limited: boolean; folder: boolean;
}): boolean {
  return turn.cloud && turn.owner && turn.managed && turn.levelFull && !turn.room && !turn.script && !turn.elsewhere && !turn.team && !turn.limited && turn.folder;
}

/** The app tool of a request whose every call fetches a file, whose answer the server saves files from; undefined for
 * any other request. A batch that also reads mail or a document keeps today's card. */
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

const hasControl = (text: string) => [...text].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f);

/** The path as the bot reads it, with `/` on every platform: the note stands inside JSON at any depth of quoting, so it
 * may hold no quote and no backslash. */
export function shownPath(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const shown = platform === "win32" ? path.replace(/\\/g, "/") : path;
  return /["\\]/.test(shown) || hasControl(shown) ? null : posix.normalize(shown);
}

const sized = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const gigabytes = (bytes: number) => `${Math.round((bytes / GB) * 10) / 10} GB`;

export const savedNote = (path: string, bytes: number) =>
  `OpenMausBot saved this file at ${path} (${sized(bytes)}). There is no link to it; read it from there.`;

type NotSaved = StagedFetchFailure | SpaceRefusal | "too-many" | "not-placed";

function failedNote(call: AppFileSaveCall, why: NotSaved, limits: AppFileLimits, reserveBytes: number): string {
  const reason = {
    "not-allowed": "its link was not one OpenMausBot fetches",
    refused: "the app's storage refused the download",
    "too-large": `it is larger than ${limitMegabytes(limits.fileBytes)} MB`,
    "too-slow": "the download took too long",
    unreachable: "the app's storage could not be reached",
    "not-public": "the storage's name did not lead to an address on the public internet",
    redirected: "the storage sent the download somewhere else",
    aborted: "the call was stopped",
    "too-many": `one call saves at most ${limits.perCall} files`,
    "folder-full": `this conversation already holds ${limitMegabytes(limits.folderBytes)} MB or ${limits.folderFiles} files from apps; remove some from ${INBOX_FOLDER}/${APP_FILES_PART} first`,
    "cloud-full": `files from apps already take the most room they may on this server's disk; remove some from a conversation's ${INBOX_FOLDER}/${APP_FILES_PART} first`,
    "disk-low": `the disk is nearly full, and OpenMausBot keeps ${gigabytes(reserveBytes)} of it free`,
    "not-placed": "it could not be put in this conversation's folder",
  }[why];
  const note = `OpenMausBot did not save this file: ${reason}. The link was not kept. Tell the person which file could not be fetched.`;
  return deliveryNote(call, note);
}

function deliveryNote(call: AppFileSaveCall, note: string): string {
  return call.speechDeadline === undefined ? note
    : `Fish Audio returned audio. ${note} Do not regenerate automatically. Another generation may incur a charge.`;
}

/** Files fetched at once across the server, so repeated calls cannot fill the disk or the network together. */
function gate(size: number) {
  let running = 0;
  const waiting = new Set<() => void>();
  return async (signal: AbortSignal, work: () => Promise<string>): Promise<string | undefined> => {
    if (signal.aborted) return;
    if (running >= size) {
      const admitted = await new Promise<boolean>((resolve) => {
        const cancel = () => { waiting.delete(enter); resolve(false); };
        const enter = () => { signal.removeEventListener("abort", cancel); resolve(true); };
        waiting.add(enter);
        signal.addEventListener("abort", cancel, { once: true });
      });
      if (!admitted) return;
    } else {
      running += 1;
    }
    try { return await work(); } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else {
        running -= 1;
      }
    }
  };
}

export function createAppFileSaver(deps: AppFileSaverDeps) {
  const limits: AppFileLimits = { ...APP_FILE_LIMITS, ...deps.limits };
  const fetchFile = deps.fetchFile ?? fetchStagedFile;
  const space = createAppFileSpace({ taskWorkspaces: deps.taskWorkspaces, limits, ...(deps.disk ? { disk: deps.disk } : {}) });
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

  async function saveOne(url: URL, mimetype: string, call: AppFileSaveCall, folder: string, signal: AbortSignal, loopbackOrigin: string | null): Promise<string> {
    let placing = false;
    const pending = atOnce(signal, async () => {
      if (signal.aborted) return failedNote(call, "aborted", limits, 0);
      // A disk that cannot be read (statfs, a folder listing) is a file that could not be put in place, not a failed call.
      let room: { done(savedBytes: number): void } | undefined, partial: string;
      try {
        const claimed = space.claim(folder);
        if (!claimed.ok) return failedNote(call, claimed.why, limits, space.reserveBytes(folder));
        room = claimed;
        partial = join(partialFolder(), `${randomBytes(12).toString("hex")}.part`);
      } catch {
        room?.done(0);
        return failedNote(call, "not-placed", limits, 0);
      }
      let saved = 0;
      try {
        const fetched = await fetchFile(url, partial, { maxBytes: limits.fileBytes, timeoutMs: limits.fileMs, signal, loopbackOrigin });
        if (!fetched.ok) return failedNote(call, fetched.why, limits, 0);
        if (call.speechDeadline !== undefined && signal.aborted) return failedNote(call, "aborted", limits, 0);
        const app = inboxSenderPart(call.app ?? "", "app");
        const name = `${app}-${randomBytes(4).toString("hex")}${savedExtension(url, mimetype, fetched.contentType)}`;
        let landed: string;
        try {
          placing = true;
          landed = await placeInInbox({ root: folder, fromPart: APP_FILES_PART, assignmentPart: app }, partial, name);
        } catch {
          return failedNote(call, "not-placed", limits, 0);
        }
        const shown = shownPath(landed, deps.platform);
        if (!shown) {
          rmSync(landed, { force: true });
          return failedNote(call, "not-placed", limits, 0);
        }
        saved = fetched.bytes;
        deps.origins?.record(fetched.sha256);
        return savedNote(shown, fetched.bytes);
      } finally {
        try {
          rmSync(partial, { force: true });
        } catch {
          // The next saver clears abandoned partials on first use.
        } finally {
          room.done(saved);
        }
      }
    });
    const stopped = () => placing
      ? "Fish Audio returned audio. The local save is still finishing. Check the conversation inbox before retrying. Do not regenerate automatically. Another generation may incur a charge."
      : failedNote(call, "aborted", limits, 0);
    if (call.speechDeadline === undefined) return (await pending) ?? stopped();

    // Only the response has a deadline. The gate owns the partial file and disk reservation until cleanup.
    let abort!: () => void;
    const cancelled = new Promise<string>(resolve => {
      abort = () => resolve(stopped());
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return (await Promise.race([pending, cancelled])) ?? stopped();
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  return {
    /** The answer with each of the provider's file links replaced by the saved file's path, or by a reason it was not
     * saved; any other staged link withheld. */
    async save(bytes: Uint8Array, call: AppFileSaveCall): Promise<Uint8Array> {
      if (call.still && !call.still()) return withheldFileLinks(bytes, undefined, deliveryNote(call, FILE_LINK_WITHHELD));
      const text = new TextDecoder().decode(bytes);
      const loopbackOrigin = loopbackServiceOrigin(call.service);
      const pick = (link: string): URL | null => {
        const staged = stagedFileUrl(link);
        if (staged) return staged;
        if (!loopbackOrigin) return null;
        try { const url = new URL(link); return url.origin === loopbackOrigin ? url : null; } catch { return null; }
      };
      // The provider's file objects only: a link anywhere else in the answer is never fetched.
      const wanted = new Map<string, { url: URL; mimetype: string }>();
      for (const file of answeredFiles(text)) {
        const url = pick(file.link);
        if (url && !wanted.has(url.href)) wanted.set(url.href, { url, mimetype: file.mimetype });
      }
      if (!wanted.size) return withheldFileLinks(bytes);
      const folder = conversationFolder(deps.taskWorkspaces, call.botId, call.threadId);
      // Leave five seconds for link replacement and returning the batch to the proxy.
      const remaining = Math.min(limits.callMs, (call.speechDeadline ?? Infinity) - Date.now() - 5_000);
      const timedOut = remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort();
      const signal = call.signal ? AbortSignal.any([call.signal, timedOut]) : timedOut;
      const byUrl = new Map<string, string>();
      let count = 0;
      for (const [href, { url, mimetype }] of wanted) {
        count += 1;
        const note = !folder ? failedNote(call, "not-placed", limits, 0)
          : count > limits.perCall ? failedNote(call, "too-many", limits, 0)
          : await saveOne(url, mimetype, call, folder, signal, loopbackOrigin);
        byUrl.set(href, note);
      }
      // Each place the answer writes one of those links, however it is escaped, gets its note.
      const notes = new Map<string, string>();
      for (const [link, url] of linksIn(text, pick)) {
        const note = byUrl.get(url.href);
        if (note) notes.set(link, note);
      }
      return withheldFileLinks(new TextEncoder().encode(replacedLinks(text, notes)), new Set(byUrl.values()));
    },
  };
}
