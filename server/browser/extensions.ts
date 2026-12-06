// The extensions installed in a bot browser's own profile, for the person's Extensions menu and the icons pinned beside
// it. Only the person opens these pages, from the panel's toolbar; a bot's navigation stays limited to http(s),
// about:blank and data: (cdp/page.ts).
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

import type { CdpPage } from "./cdp/page.ts";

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

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/u, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const field = (value: unknown, key: string) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined);

/** "__MSG_appName__" read from the extension's default locale, as Chrome shows it. */
function localized(name: string, dir: string, manifest: Record<string, unknown>): string | null {
  const key = /^__MSG_(\w+)__$/u.exec(name)?.[1];
  if (!key) return name;
  const locale = text(manifest.default_locale);
  if (!locale || !/^[\w-]{1,20}$/u.test(locale)) return null;
  const messages = readJson(join(dir, "_locales", locale, "messages.json"));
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

/** The toolbar icon closest to 32 px, else the largest, from the extension's own folder. Big or odd files are left out. */
function iconOf(dir: string, manifest: Record<string, unknown>): string | null {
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
        if (statSync(file).size > ICON_BYTES) continue;
        return `data:${type};base64,${readFileSync(file).toString("base64")}`;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function newestVersion(dir: string): string | null {
  const versions = readdirSync(dir).filter((name) => !name.startsWith("."));
  versions.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  return versions[0] ? join(dir, versions[0]) : null;
}

/** The ids the person pinned to this profile's toolbar, in the order they pinned them. */
export function pinnedExtensions(userDataDir: string): string[] {
  const pinned = field(readJson(join(userDataDir, PINNED_FILE)), "pinned");
  return Array.isArray(pinned) ? [...new Set(pinned.filter((id): id is string => typeof id === "string" && ID.test(id)))].slice(0, MAX_EXTENSIONS) : [];
}

/** Pins or unpins an extension's icon. The file is replaced whole, so a crash never leaves half of it. */
export function pinExtension(userDataDir: string, id: string, pinned: boolean): void {
  if (!ID.test(id)) return;
  const rest = pinnedExtensions(userDataDir).filter((candidate) => candidate !== id);
  const next = pinned ? [...rest, id].slice(-MAX_EXTENSIONS) : rest;
  const file = join(userDataDir, PINNED_FILE);
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ pinned: next })}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** Each installed extension with a page to open, by name, with its icon and pin. Unreadable or page-less extensions are
 * left out. */
export function installedExtensions(userDataDir: string): InstalledExtension[] {
  const root = join(userDataDir, "Default", "Extensions");
  let ids: string[];
  try { ids = readdirSync(root).filter((id) => ID.test(id)); } catch { return []; }
  const pinned = new Set(pinnedExtensions(userDataDir));
  const found: InstalledExtension[] = [];
  for (const id of ids) {
    try {
      const dir = newestVersion(join(root, id));
      const manifest = dir ? readJson(join(dir, "manifest.json")) : null;
      if (!dir || !manifest) continue;
      const url = addressOf(id, pageOf(manifest));
      if (!url) continue;
      const name = text(manifest.name);
      const shown = name ? localized(name, dir, manifest) : null;
      const popup = addressOf(id, popupOf(manifest));
      const icon = iconOf(dir, manifest);
      found.push({ id, name: (shown ?? id).slice(0, 120), url, ...(popup ? { popup } : {}), ...(icon ? { icon } : {}), ...(pinned.has(id) ? { pinned: true } : {}) });
    } catch {
      continue;
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_EXTENSIONS);
}

/** What the person's extension inputs need from the browser service. */
export interface ExtensionHost {
  extensions(): InstalledExtension[];
  pinExtension(id: string, pinned: boolean): void;
  openTab(url: null, owner: string): Promise<{ page: Pick<CdpPage, "navigate"> }>;
}

const OPENING = { readiness: "none", timeoutMs: 15_000, personExtension: true } as const;

/** The person's Extensions menu and pinned icons: "extensions" lists them; "openExtension" opens one picked by id, its
 * popup in a new tab when it asks for that (Chrome draws a real popup outside the page, where no frame shows it);
 * "pinExtension" pins or unpins one. Never an address the viewer sends, and never chrome:// pages. */
export async function extensionInput(
  message: Record<string, unknown>, host: ExtensionHost,
  viewer: { readonly options: { person: string }; push(output: { type: "extensions"; extensions: InstalledExtension[] }): void },
  page: Pick<CdpPage, "navigate">,
): Promise<void> {
  if (message.type === "extensions") return viewer.push({ type: "extensions", extensions: host.extensions() });
  const extension = host.extensions().find((candidate) => candidate.id === message.id);
  if (!extension) return;
  if (message.type === "pinExtension") {
    host.pinExtension(extension.id, message.pinned === true);
    return viewer.push({ type: "extensions", extensions: host.extensions() });
  }
  if (message.popup !== true) return void await page.navigate(extension.url, OPENING);
  const tab = await host.openTab(null, viewer.options.person);
  await tab.page.navigate(extension.popup ?? extension.url, OPENING);
}
