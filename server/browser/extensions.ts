// The extensions installed in a bot browser's own profile, for the person's Extensions menu and the icons pinned beside
// it. Only the person opens these pages, from the panel's toolbar; a bot's navigation stays limited to http(s),
// about:blank and data: (cdp/page.ts).
import { randomBytes } from "node:crypto";
import { constants, renameSync } from "node:fs";
import fs from "node:fs/promises";
import { extname, isAbsolute, join, resolve, sep } from "node:path";

import type { CdpPage } from "./cdp/page.ts";
import type { ControlledTab, ProfileControl } from "./control.ts";

export interface InstalledExtension {
  id: string;
  name: string;
  /** The extension's own page: its options page, else its toolbar popup. */
  url: string;
  /** Its toolbar popup, which its icon opens in a new tab. */
  popup?: string;
  /** Its toolbar icon, as a data: address. */
  icon?: string;
  /** The person pinned its icon to the toolbar. */
  pinned?: boolean;
}

const ID = /^[a-p]{32}$/;
const MAX_EXTENSIONS = 50;
const ICON_BYTES = 16 * 1024;
const MANIFEST_BYTES = 1024 * 1024;
const ICON_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
/** OMB's own file in the profile folder, next to omb-profile.json; Chrome does not read it. */
const PINNED_FILE = "omb-pinned-extensions.json";

/** A chrome-extension:// address of an extension with a valid id, with no credentials, port or other origin. */
export function extensionPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "chrome-extension:" && ID.test(parsed.hostname) && !parsed.username && !parsed.password && !parsed.port;
  } catch {
    return false;
  }
}

function readJsonText(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw.replace(/^﻿/u, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return readJsonText(await fs.readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** The bytes of a regular file of at most `max` bytes, else null. A pipe or a device is never read, and the open does not
 * wait on one. */
async function regularFileBytes(file: string, max: number, extensionRoot?: string): Promise<Buffer | null> {
  const fd = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await fd.stat({ bigint: true });
    if (!info.isFile() || info.size > max) return null;
    if (extensionRoot) {
      // Check the opened file before reading it. A parent directory can change after the first realpath.
      const actual = process.platform === "linux" ? await fs.readlink(`/proc/self/fd/${fd.fd}`) : await fs.realpath(file);
      if (!actual.startsWith(extensionRoot + sep)) return null;
      const current = await fs.stat(actual, { bigint: true });
      if (current.dev !== info.dev || current.ino !== info.ino) return null;
    }
    const bytes = Buffer.alloc(Number(info.size));
    return (await fd.read(bytes, 0, bytes.length, 0)).bytesRead === bytes.length ? bytes : null;
  } finally {
    await fd.close();
  }
}

/** A JSON object from an extension's own folder, which can be an unpacked folder anywhere on disk: only a regular file
 * of at most MANIFEST_BYTES is read. */
async function readExtensionJson(root: string, path: string): Promise<Record<string, unknown> | null> {
  try {
    const bytes = await regularFileBytes(path, MANIFEST_BYTES, await fs.realpath(root));
    return bytes ? readJsonText(bytes.toString("utf8")) : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const field = (value: unknown, key: string) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);

/** "__MSG_appName__" read from the extension's default locale, as Chrome shows it. */
async function localized(name: string, dir: string, manifest: Record<string, unknown>): Promise<string | null> {
  const key = /^__MSG_(\w+)__$/u.exec(name)?.[1];
  if (!key) return name;
  const locale = text(manifest.default_locale);
  if (!locale || !/^[\w-]{1,20}$/u.test(locale)) return null;
  const messages = await readExtensionJson(dir, join(dir, "_locales", locale, "messages.json"));
  const entry = messages && Object.entries(messages).find(([candidate]) => candidate.toLowerCase() === key.toLowerCase())?.[1];
  return text(field(entry, "message"));
}

const relativePage = (page: string | null) => (page && !/^[a-z][\w+.-]*:/iu.test(page) && !page.startsWith("//") ? page.replace(/^\/+/u, "") : null);

function popupOf(manifest: Record<string, unknown>): string | null {
  return relativePage(text(field(manifest.action, "default_popup")) ?? text(field(manifest.browser_action, "default_popup")));
}

function pageOf(manifest: Record<string, unknown>): string | null {
  return relativePage(text(field(manifest.options_ui, "page")) ?? text(manifest.options_page)) ?? popupOf(manifest);
}

/** The page's address inside its own extension, else null. */
function addressOf(id: string, page: string | null): string | null {
  if (!page) return null;
  const url = new URL(page, `chrome-extension://${id}/`).href;
  return extensionPage(url) && new URL(url).hostname === id ? url : null;
}

/** A regular file of at most ICON_BYTES whose real path is inside `realDir`, else null. A link out of the folder is
 * never read. */
async function iconBytes(file: string, realDir: string): Promise<Buffer | null> {
  const real = await fs.realpath(file);
  return real.startsWith(realDir + sep) ? regularFileBytes(real, ICON_BYTES, realDir) : null;
}

/** The toolbar icon closest to 32 px, else the largest, from the extension's own folder. Big or odd files are left out. */
async function iconOf(dir: string, manifest: Record<string, unknown>): Promise<string | null> {
  let realDir: string;
  try {
    realDir = await fs.realpath(dir);
  } catch {
    return null;
  }
  const candidates = [field(manifest.action, "default_icon"), field(manifest.browser_action, "default_icon"), manifest.icons];
  for (const icons of candidates) {
    const sizes = typeof icons === "string" ? [[32, icons] as const]
      : icons && typeof icons === "object" ? Object.entries(icons).flatMap(([size, path]) => (typeof path === "string" && Number(size) > 0 ? [[Number(size), path] as const] : [])) : [];
    sizes.sort(([a], [b]) => (a >= 32 && b >= 32 ? a - b : b - a));
    for (const [, path] of sizes) {
      const file = resolve(dir, path.replace(/^\/+/u, ""));
      const type = ICON_TYPES[extname(file).toLowerCase()];
      if (!type || !file.startsWith(dir + sep)) continue;
      try {
        const bytes = await iconBytes(file, realDir);
        if (bytes) return `data:${type};base64,${bytes.toString("base64")}`;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** Chrome's own extensions (location 5 component, 10 external component), never the person's. */
const COMPONENT = new Set([5, 10]);
/** Unpacked (4) and --load-extension (8) extensions are kept at an absolute path; the rest under Default/Extensions. */
const UNPACKED = new Set([4, 8]);

/** Chrome turned it off: a disable reason (a list in current Chrome, a bit mask in older ones), the old `state` 0, or
 * the blocklist. */
function disabled(entry: Record<string, unknown>): boolean {
  const reasons = entry.disable_reasons;
  return (Array.isArray(reasons) ? reasons.length > 0 : typeof reasons === "number" && reasons !== 0)
    || (typeof entry.state === "number" && entry.state !== 1)
    || (typeof entry.blacklist_state === "number" && entry.blacklist_state !== 0) || entry.blacklist === true;
}

/** Each extension Chrome has installed and enabled in this profile, with the folder it runs from. Chrome keeps the list
 * in Default/Preferences, or in Default/Secure Preferences where it protects it; a folder with no entry is not loaded. */
async function enabledExtensions(userDataDir: string): Promise<Map<string, string>> {
  // Absolute, so the containment check below compares like with like when the data folder is relative.
  const root = resolve(userDataDir, "Default", "Extensions");
  const entries = new Map<string, Record<string, unknown>>();
  for (const file of ["Preferences", "Secure Preferences"]) {
    const settings = field(field(await readJson(join(userDataDir, "Default", file)), "extensions"), "settings");
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
    for (const [id, entry] of Object.entries(settings)) {
      if (ID.test(id) && entry && typeof entry === "object" && !Array.isArray(entry)) entries.set(id, { ...entries.get(id), ...entry as Record<string, unknown> });
    }
  }
  const found = new Map<string, string>();
  for (const [id, entry] of entries) {
    const location = typeof entry.location === "number" ? entry.location : 0;
    const path = text(entry.path);
    if (!path || COMPONENT.has(location) || disabled(entry)) continue;
    if (isAbsolute(path)) {
      if (UNPACKED.has(location)) found.set(id, resolve(path));
    } else {
      const dir = resolve(root, path);
      if (dir.startsWith(join(root, id) + sep)) found.set(id, dir);
    }
  }
  return found;
}

const pinnedIn = (saved: Record<string, unknown> | null): string[] => {
  const pinned = field(saved, "pinned");
  return Array.isArray(pinned) ? [...new Set(pinned.filter((id): id is string => typeof id === "string" && ID.test(id)))].slice(0, MAX_EXTENSIONS) : [];
};

/** The ids the person pinned to this profile's toolbar, in the order they pinned them. */
export async function pinnedExtensions(userDataDir: string): Promise<string[]> {
  return pinnedIn(await readJson(join(userDataDir, PINNED_FILE)));
}

const pinWrites = new Map<string, Promise<void>>();

/** Pins or unpins an extension's icon. The file is replaced whole, so a crash never leaves half of it. `allowed` is
 * checked again in the same turn as the replace: a write that outlasts a hand-back drain is then dropped. */
export async function pinExtension(userDataDir: string, id: string, pinned: boolean, allowed: () => boolean = () => true): Promise<void> {
  if (!ID.test(id)) return;
  const file = join(userDataDir, PINNED_FILE);
  const write = (pinWrites.get(file) ?? Promise.resolve()).catch(() => {}).then(() => savePin(file, id, pinned, allowed));
  pinWrites.set(file, write);
  try {
    await write;
  } finally {
    if (pinWrites.get(file) === write) pinWrites.delete(file);
  }
}

async function savePin(file: string, id: string, pinned: boolean, allowed: () => boolean): Promise<void> {
  if (!allowed()) return;
  const saved = await readJson(file);
  // A file that is there but cannot be read keeps its pins: writing from an empty list would drop them.
  if (!saved && await fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT")) return;
  const rest = pinnedIn(saved).filter((candidate) => candidate !== id);
  const next = pinned ? [...rest, id].slice(-MAX_EXTENSIONS) : rest;
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify({ pinned: next })}\n`, { mode: 0o600 });
  if (!allowed()) return void await fs.rm(temporary, { force: true });
  // Replaced in the same turn as the check: an awaited rename could still land after a drain that gave up on it.
  renameSync(temporary, file);
}

/** Each extension Chrome has installed and enabled here, with a page to open, by name, with its icon and pin. Its folder
 * gives only the name, pages and icon. Disabled, unregistered, unreadable or page-less extensions are left out, and so is
 * a pin of one. `icons: false` skips reading the icons, for a lookup that only needs the id and pages. */
export async function installedExtensions(userDataDir: string, { icons = true }: ExtensionsOptions = {}): Promise<InstalledExtension[]> {
  const pinned = new Set(await pinnedExtensions(userDataDir));
  const found: InstalledExtension[] = [];
  for (const [id, dir] of await enabledExtensions(userDataDir)) {
    try {
      const manifest = await readExtensionJson(dir, join(dir, "manifest.json"));
      if (!manifest) continue;
      const url = addressOf(id, pageOf(manifest));
      if (!url) continue;
      const name = text(manifest.name);
      const shown = name ? await localized(name, dir, manifest) : null;
      const popup = addressOf(id, popupOf(manifest));
      const icon = icons ? await iconOf(dir, manifest) : null;
      found.push({ id, name: (shown ?? id).slice(0, 120), url, ...(popup ? { popup } : {}), ...(icon ? { icon } : {}), ...(pinned.has(id) ? { pinned: true } : {}) });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_EXTENSIONS);
}

export interface ExtensionsOptions {
  /** Read each toolbar icon. Only the list sent to the viewer shows them. */
  icons?: boolean;
}

/** What the person's extension inputs need from the browser service. */
export interface ExtensionHost {
  readonly control: Pick<ProfileControl, "human" | "canControl">;
  extensions(options?: ExtensionsOptions): Promise<InstalledExtension[]>;
  pinExtension(id: string, pinned: boolean, allowed?: () => boolean): Promise<void>;
  openTab(url: null, owner: string): Promise<ControlledTab & { page: Pick<CdpPage, "navigate"> }>;
}

const OPENING = { readiness: "none", timeoutMs: 15_000, personExtension: true } as const;

/** The person's Extensions menu and pinned icons: "extensions" lists them; "openExtension" opens one picked by id, its
 * popup in a new tab when it asks for that (Chrome draws a real popup outside the page, where no frame shows it);
 * "pinExtension" pins or unpins one. Never an address the viewer sends, and never chrome:// pages. */
export async function extensionInput(
  message: Record<string, unknown>, host: ExtensionHost,
  viewer: { readonly options: { person: string }; push(output: { type: "extensions"; extensions: InstalledExtension[] }): void },
  active: ControlledTab & { page: Pick<CdpPage, "navigate"> },
  controls: () => boolean,
): Promise<void> {
  const sendList = async () => {
    const extensions = await host.extensions();
    if (controls()) viewer.push({ type: "extensions", extensions });
  };
  if (message.type === "extensions") return sendList();
  // Open and pin need only the id and pages, so the lookup skips the icons. A pin change reads the full list once, after.
  const extension = (await host.extensions({ icons: false })).find((candidate) => candidate.id === message.id);
  if (!extension || !controls()) return;
  if (message.type === "pinExtension") {
    await host.control.human(viewer.options.person, active, async () => {
      if (controls()) await host.pinExtension(extension.id, message.pinned === true, controls);
    });
    if (controls()) await sendList();
    return;
  }
  if (message.popup !== true) return void await active.page.navigate(extension.url, OPENING);
  const tab = await host.openTab(null, viewer.options.person);
  await host.control.human(viewer.options.person, tab, () => tab.page.navigate(extension.popup ?? extension.url, OPENING));
}
