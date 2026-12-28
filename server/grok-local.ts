// What the desktop app may find about Grok Bot on this computer. The Bot writes its own export (shared/grok-import.ts);
// the only things read here are those files in Downloads, the roster slice of the UI cache the Grok Bot app keeps, for
// the names of the Bots on this computer, and one Bot's chat slice, only while that Bot is being moved. Security: login
// material lives beside that cache (sand-secrets.json, cookies, ~/.grokbot) and is never opened, nor is any other slice or
// any other Bot's chat; no path here is built from anything but the two names below or a file's own listing.
//
// The cache's layout (Grok Bot desktop, recorded from a Windows install) and this reading of it adapt an MIT-licensed
// importer; see NOTICE.
import { rmSync } from "node:fs";
import { join } from "node:path";

import { GROK_EXPORT_FILE, GROK_EXPORT_MAX_CHARS, type GrokHistoryReason } from "../shared/grok-import.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import type { SetupMachine } from "./setup-import.ts";

const USER_DATA_FOLDERS = [["Library", "Application Support", "Grok Bot"], ["AppData", "Roaming", "Grok Bot"], [".config", "Grok Bot"]];
const CACHE_FOLDER = "sand-client-persistence";
const SLICE_PREFIX = "sand.client.slice.account.";
const ROSTER_SLICE = "roster.last-roster";
const CHAT_SLICE = "transcript.replicas.";
const MAX_SLICE_BYTES = 32 * 1024 * 1024;
const MAX_EXPORT_FILES = 100;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface GrokFoundFile { name: string; modifiedAt: number; text: string }
export interface GrokLook {
  files: GrokFoundFile[];
  /** Export files left unread: past the file count, over the size cap or the bytes read together, or unreadable. */
  skipped: string[];
  /** Bots the Grok Bot app lists on this computer; empty when it is not here or could not be read. */
  bots: string[];
}

/** A slice's id from its file name: unpadded lowercase base32 of the id, plus `.blob`. */
function sliceId(fileName: string): string | null {
  if (!fileName.endsWith(".blob")) return null;
  const stem = fileName.slice(0, -".blob".length).toUpperCase();
  const bytes: number[] = [];
  let bits = 0, value = 0;
  for (const ch of stem) {
    const digit = BASE32.indexOf(ch);
    if (digit < 0) return null;
    value = ((value << 5) | digit) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** The account id is URL-encoded, so a "." inside it cannot be mistaken for the separator. */
function sliceKind(id: string | null): string | null {
  if (!id?.startsWith(SLICE_PREFIX)) return null;
  const separator = id.indexOf(".", SLICE_PREFIX.length);
  if (separator < 0) return null;
  try {
    return decodeURIComponent(id.slice(separator + 1));
  } catch {
    return null;
  }
}

function sliceValue(machine: SetupMachine, path: string): Record<string, unknown> | null {
  const raw = machine.fs.read(path, MAX_SLICE_BYTES, false);
  if (!raw) return null;
  try {
    const envelope: unknown = JSON.parse(raw.toString("utf8"));
    const value = (envelope as { value?: unknown } | null)?.value;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const shown = (value: unknown) => (typeof value === "string" ? redactSecretsInText(value.trim()).slice(0, 200) : "");
const rows = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object") : [];

/** The Grok Bot app's cache here, or null when the app isn't. `bots` is empty when its roster is missing or unreadable. */
function appCache(machine: SetupMachine) {
  const folder = USER_DATA_FOLDERS.map((parts) => join(machine.home, ...parts, CACHE_FOLDER))
    .find((path) => machine.fs.lstat(path)?.isDirectory());
  const listing = folder ? machine.fs.readdir(folder) : null;
  if (!folder || !listing) return null;
  const read = (kind: string) => {
    const slice = listing.find((name) => sliceKind(sliceId(name)) === kind);
    return slice ? sliceValue(machine, join(folder, slice)) : null;
  };
  return { bots: rows(read(ROSTER_SLICE)?.rows).filter((row) => !row.isGroup), read };
}

/** A hint only: a missing or unreadable cache, or a layout this does not know, answers nothing. */
function rosterBots(machine: SetupMachine): string[] {
  return (appCache(machine)?.bots ?? []).flatMap((row) => {
    const name = shown(row.name);
    return name ? [name] : [];
  });
}

const key = (text: string) => text.trim().toLowerCase();

/** The roster row of the Bot an export names. Grok Bot lets names repeat, so the MausBot bot there adds the first 8
 * characters of the Bot's id to a repeated name; a name that still fits several rows, or none, picks nothing. */
function rosterRow(bots: Array<Record<string, unknown>>, exportName: string): Record<string, unknown> | "noMatch" | "ambiguous" {
  const name = key(exportName);
  const tokens = name.match(/\b[0-9a-f]{8}\b/g) ?? [];
  const tagged = (row: Record<string, unknown>) => tokens.some((token) => String(row.id).toLowerCase().startsWith(token));
  const named = bots.filter((row) => typeof row.id === "string" && row.id && typeof row.name === "string" &&
    (key(row.name) === name || (tagged(row) && name.includes(key(row.name)))));
  const picked = named.length > 1 ? named.filter(tagged) : named;
  return picked.length === 1 ? picked[0]! : named.length ? "ambiguous" : "noMatch";
}

export type GrokChat = { entries: unknown[] } | { reason: GrokHistoryReason };

/** One Bot's chat, as the entries of its slice; only the roster and that one slice are opened. */
export function readGrokChat(machine: SetupMachine, exportName: string): GrokChat {
  const cache = appCache(machine);
  if (!cache) return { reason: "noApp" };
  const row = rosterRow(cache.bots, exportName);
  if (typeof row === "string") return { reason: row };
  const entries = cache.read(`${CHAT_SLICE}${row.id as string}`)?.entries;
  return Array.isArray(entries) && entries.length ? { entries } : { reason: "empty" };
}

/** The exports in Downloads, newest first. A symlink is refused: only a real file with that name counts. */
function readExportFiles(machine: SetupMachine): Pick<GrokLook, "files" | "skipped"> {
  const folder = join(machine.home, "Downloads");
  const found = (machine.fs.readdir(folder) ?? []).filter((name) => GROK_EXPORT_FILE.test(name)).flatMap((name) => {
    const stats = machine.fs.lstat(join(folder, name));
    return stats?.isFile() ? [{ name, modifiedAt: stats.mtimeMs, size: stats.size }] : [];
  }).sort((a, b) => b.modifiedAt - a.modifiedAt);
  const files: GrokFoundFile[] = [];
  const skipped = found.slice(MAX_EXPORT_FILES).map(({ name }) => name);
  let budget = MAX_EXPORT_BYTES;
  for (const { name, modifiedAt, size } of found.slice(0, MAX_EXPORT_FILES)) {
    const raw = size <= GROK_EXPORT_MAX_CHARS && size <= budget ? machine.fs.read(join(folder, name), GROK_EXPORT_MAX_CHARS, false) : null;
    if (!raw) {
      skipped.push(name);
      continue;
    }
    budget -= raw.length;
    files.push({ name, modifiedAt, text: raw.toString("utf8") });
  }
  return { files, skipped };
}

export function lookForGrokBot(machine: SetupMachine): GrokLook {
  return { ...readExportFiles(machine), bots: rosterBots(machine) };
}

/** Security: a Cursor sign-in saved by an older version may still be here. Nothing reads it, so no live token stays behind. */
export function removeOldCursorSignIn(dataDir: string): void {
  try {
    rmSync(join(dataDir, "cursor-session.json"), { force: true });
  } catch {
    // retried at the next start
  }
}
