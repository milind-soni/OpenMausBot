import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { UI_PLUGIN_ID_PATTERN } from "../../packages/phone-protocol/src/wire.ts";
import type { AppDocument } from "../../shared/app.ts";
import { pluginHtmlDocument } from "../../shared/app-frame/document.ts";
import {
  isSafePluginRelativePath,
  parseUiPluginManifest,
  UI_PLUGIN_LIMITS,
  type UiPluginCatalogItem,
  type UiPluginManifest,
} from "../../shared/ui-plugins.ts";
import { OwnedFile } from "../atomic.ts";

const installedFileSchema = z.object({
  version: z.literal(1),
  plugins: z.record(
    z.string(),
    z.object({
      version: z.string().min(1).max(64),
      installedAt: z.string().min(1).max(64),
    }),
  ),
});

type InstalledMap = Record<string, { version: string; installedAt: string }>;

function resolveContainedFile(rootDir: string, relativePath: string): string | null {
  if (!isSafePluginRelativePath(relativePath)) return null;
  if (!existsSync(rootDir)) return null;
  const realRoot = realpathSync(rootDir);
  const candidate = resolve(realRoot, relativePath);
  if (!existsSync(candidate)) return null;
  const realCandidate = realpathSync(candidate);
  if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}/`)) {
    return null;
  }
  const stat = statSync(realCandidate);
  return stat.isFile() ? realCandidate : null;
}

function readManifestFile(filePath: string): UiPluginManifest | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > UI_PLUGIN_LIMITS.manifestBytes) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const parsed = parseUiPluginManifest(raw);
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

export function defaultUiPluginsSourceRoot(): string {
  const fromEnv = process.env.OMB_UI_PLUGINS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const candidates = [
    fileURLToPath(new URL("../../plugins", import.meta.url)),
    fileURLToPath(new URL("../plugins", import.meta.url)),
    join(process.cwd(), "plugins"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

export class UiPluginRegistry {
  private readonly sourceRoot: string;
  private readonly installRoot: string;
  private readonly indexFile: OwnedFile;
  private installed: InstalledMap = {};

  constructor(deps: { sourceRoot: string; installRoot: string }) {
    this.sourceRoot = resolve(deps.sourceRoot);
    this.installRoot = resolve(deps.installRoot);
    mkdirSync(this.installRoot, { recursive: true, mode: 0o700 });
    const indexPath = join(this.installRoot, "installed.json");
    this.indexFile = new OwnedFile(indexPath, { mode: 0o600 });
    if (existsSync(indexPath)) {
      try {
        const raw = readFileSync(indexPath, "utf8");
        const parsed = installedFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          this.installed = { ...parsed.data.plugins };
          this.indexFile.loaded(raw);
        }
      } catch {}
    }
  }

  private saveInstalled(next: InstalledMap): void {
    this.indexFile.write(`${JSON.stringify({ version: 1, plugins: next }, null, 2)}\n`);
    this.installed = next;
  }

  private sourceManifests(): UiPluginManifest[] {
    const found = new Map<string, UiPluginManifest>();
    const catalogPath = join(this.sourceRoot, "catalog.json");
    if (existsSync(catalogPath)) {
      try {
        const raw = JSON.parse(readFileSync(catalogPath, "utf8")) as { plugins?: unknown } | unknown[];
        const list = Array.isArray(raw) ? raw : Array.isArray(raw?.plugins) ? raw.plugins : [];
        for (const item of list) {
          const parsed = parseUiPluginManifest(item);
          if (parsed.ok) found.set(parsed.value.id, parsed.value);
        }
      } catch {}
    }
    if (existsSync(this.sourceRoot)) {
      try {
        for (const entry of readdirSync(this.sourceRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const manifestPath = join(this.sourceRoot, entry.name, "manifest.json");
          if (!existsSync(manifestPath)) continue;
          const parsed = readManifestFile(manifestPath);
          if (parsed && parsed.id === entry.name) {
            found.set(parsed.id, parsed);
          }
        }
      } catch {}
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private toCatalogItem(manifest: UiPluginManifest): UiPluginCatalogItem {
    const installedEntry = this.installed[manifest.id];
    const installedManifest = installedEntry ? this.readInstalledManifest(manifest.id) : null;
    const isInstalled = Boolean(installedEntry && installedManifest);
    return {
      id: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description,
      ...(manifest.icon ? { icon: manifest.icon } : {}),
      ...(manifest.requires ? { requires: manifest.requires } : {}),
      uses: [...manifest.uses],
      installed: isInstalled,
      ...(isInstalled && installedManifest ? { installedVersion: installedManifest.version } : {}),
    };
  }

  listCatalog(): UiPluginCatalogItem[] {
    const byId = new Map<string, UiPluginManifest>();
    for (const manifest of this.sourceManifests()) {
      byId.set(manifest.id, manifest);
    }
    for (const id of Object.keys(this.installed)) {
      if (byId.has(id)) continue;
      const installed = this.readInstalledManifest(id);
      if (installed) byId.set(id, installed);
    }
    return [...byId.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((manifest) => this.toCatalogItem(manifest));
  }

  readInstalledManifest(id: string): UiPluginManifest | null {
    if (!UI_PLUGIN_ID_PATTERN.test(id)) return null;
    const dir = join(this.installRoot, id);
    const manifestPath = resolveContainedFile(dir, "manifest.json");
    if (!manifestPath) return null;
    const manifest = readManifestFile(manifestPath);
    return manifest && manifest.id === id ? manifest : null;
  }

  install(
    id: string,
  ): { ok: true; plugin: UiPluginCatalogItem } | { ok: false; status: number; error: string; code: string } {
    if (!UI_PLUGIN_ID_PATTERN.test(id)) {
      return { ok: false, status: 400, error: "Invalid plugin id.", code: "invalid_request" };
    }
    const sourceDir = join(this.sourceRoot, id);
    const sourceManifestPath = resolveContainedFile(sourceDir, "manifest.json");
    if (!sourceManifestPath) {
      return { ok: false, status: 404, error: "Plugin not found in catalog.", code: "plugin_not_found" };
    }
    const manifest = readManifestFile(sourceManifestPath);
    if (!manifest || manifest.id !== id) {
      return { ok: false, status: 422, error: "Plugin manifest is invalid.", code: "invalid_manifest" };
    }
    const entryFile = resolveContainedFile(sourceDir, manifest.entry);
    if (!entryFile) {
      return { ok: false, status: 409, error: "Plugin bundle has not been built yet.", code: "plugin_not_built" };
    }
    const entryStat = statSync(entryFile);
    if (entryStat.size > UI_PLUGIN_LIMITS.htmlBytes) {
      return { ok: false, status: 413, error: "Plugin entry bundle exceeds size limit.", code: "plugin_too_large" };
    }

    const targetDir = join(this.installRoot, id);
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    copyFileSync(sourceManifestPath, join(targetDir, "manifest.json"));
    const targetEntry = resolve(targetDir, manifest.entry);
    mkdirSync(dirname(targetEntry), { recursive: true, mode: 0o700 });
    copyFileSync(entryFile, targetEntry);

    if (manifest.icon) {
      const iconFile = resolveContainedFile(sourceDir, manifest.icon);
      if (iconFile) {
        const targetIcon = resolve(targetDir, manifest.icon);
        mkdirSync(dirname(targetIcon), { recursive: true, mode: 0o700 });
        copyFileSync(iconFile, targetIcon);
      }
    }

    const next: InstalledMap = {
      ...this.installed,
      [id]: { version: manifest.version, installedAt: new Date().toISOString() },
    };
    this.saveInstalled(next);

    return { ok: true, plugin: this.toCatalogItem(manifest) };
  }

  uninstall(id: string): { ok: true } | { ok: false; status: number; error: string; code: string } {
    if (!UI_PLUGIN_ID_PATTERN.test(id)) {
      return { ok: false, status: 400, error: "Invalid plugin id.", code: "invalid_request" };
    }
    const next = { ...this.installed };
    delete next[id];
    this.saveInstalled(next);
    rmSync(join(this.installRoot, id), { recursive: true, force: true });
    return { ok: true };
  }

  buildDocument(
    id: string,
  ): { ok: true; document: AppDocument; manifest: UiPluginManifest } | { ok: false; status: number; error: string; code: string } {
    if (!UI_PLUGIN_ID_PATTERN.test(id)) {
      return { ok: false, status: 400, error: "Invalid plugin id.", code: "invalid_request" };
    }
    if (!this.installed[id]) {
      return { ok: false, status: 404, error: "Plugin is not installed.", code: "plugin_not_installed" };
    }
    const manifest = this.readInstalledManifest(id);
    if (!manifest) {
      return { ok: false, status: 404, error: "Installed plugin manifest is missing or invalid.", code: "plugin_not_installed" };
    }
    return this.documentFrom(join(this.installRoot, id), manifest);
  }

  buildBundledDocument(id: string): ReturnType<UiPluginRegistry["buildDocument"]> {
    if (!UI_PLUGIN_ID_PATTERN.test(id)) {
      return { ok: false, status: 400, error: "Invalid plugin id.", code: "invalid_request" };
    }
    const packagedRoot = fileURLToPath(new URL("./plugins", import.meta.url));
    const sourceRoot = process.env.OMB_UI_PLUGINS_DIR || !existsSync(packagedRoot) ? this.sourceRoot : packagedRoot;
    const pluginDir = join(sourceRoot, id);
    const path = resolveContainedFile(pluginDir, "manifest.json");
    const manifest = path ? readManifestFile(path) : null;
    if (!manifest || manifest.id !== id) {
      return { ok: false, status: 404, error: "Bundled plugin is unavailable.", code: "plugin_not_found" };
    }
    return this.documentFrom(pluginDir, manifest);
  }

  private documentFrom(pluginDir: string, manifest: UiPluginManifest): ReturnType<UiPluginRegistry["buildDocument"]> {
    const entryFile = resolveContainedFile(pluginDir, manifest.entry);
    if (!entryFile) {
      return { ok: false, status: 404, error: "Plugin entry is missing.", code: "plugin_not_installed" };
    }
    const stat = statSync(entryFile);
    if (stat.size > UI_PLUGIN_LIMITS.htmlBytes) {
      return { ok: false, status: 413, error: "Plugin entry bundle exceeds size limit.", code: "plugin_too_large" };
    }
    const html = readFileSync(entryFile, "utf8");
    return {
      ok: true,
      manifest,
      document: pluginHtmlDocument({
        pluginId: manifest.id,
        html,
        uses: manifest.uses,
        ...(manifest.network ? { network: manifest.network } : {}),
      }),
    };
  }
}
