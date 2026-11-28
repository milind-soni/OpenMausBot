import {
  CONNECTOR_SLUG_PATTERN,
  CONNECTOR_TOOL_NAME_PATTERN,
  UI_PLUGIN_ID_PATTERN,
} from "../packages/phone-protocol/src/wire.ts";

export const UI_PLUGIN_MANIFEST_VERSION = 1 as const;
export const UI_PLUGIN_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const UI_PLUGIN_CONNECTOR_PREFIX = "connector:";

export const UI_PLUGIN_LIMITS = {
  manifestBytes: 32 * 1024,
  htmlBytes: 2 * 1024 * 1024,
  rpcArgumentsBytes: 64 * 1024,
} as const;

export type UiPluginUse = "state" | `connector:${string}`;

export interface UiPluginManifest {
  v: 1;
  id: string;
  version: string;
  name: string;
  description: string;
  entry: string;
  icon?: string;
  requires?: {
    apps?: string[];
  };
  uses: UiPluginUse[];
  network?: {
    connectDomains?: string[];
    resourceDomains?: string[];
  };
}

export interface UiPluginCatalogItem {
  id: string;
  version: string;
  name: string;
  description: string;
  icon?: string;
  requires?: {
    apps?: string[];
  };
  uses: UiPluginUse[];
  installed: boolean;
  installedVersion?: string;
}

export interface UiPluginsCatalogResponse {
  plugins: UiPluginCatalogItem[];
}

export interface UiPluginInstallResponse {
  plugin: UiPluginCatalogItem;
}

export interface UiPluginConnectorAccount {
  id: string;
  label: string;
  status: string;
}

export interface UiPluginConnectorAccountsResult {
  app: string;
  connected: boolean;
  reconnectRequired?: boolean;
  accountId: string;
  accounts: UiPluginConnectorAccount[];
}

export interface UiPluginConnectorCallParams {
  app: string;
  tool: string;
  arguments?: Record<string, unknown>;
  accountId?: string;
}

export interface UiPluginConnectorCallResult {
  app: string;
  accountId: string;
  data: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Ensures a plugin relative file path stays strictly inside the plugin folder without traversal. */
export function isSafePluginRelativePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) return false;
  if (trimmed.includes("\\") || trimmed.includes("\0")) return false;
  const segments = trimmed.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function parsePluginUse(raw: unknown): UiPluginUse | null {
  if (raw === "state") return "state";
  if (typeof raw !== "string" || !raw.startsWith(UI_PLUGIN_CONNECTOR_PREFIX)) return null;
  const slug = raw.slice(UI_PLUGIN_CONNECTOR_PREFIX.length);
  return CONNECTOR_SLUG_PATTERN.test(slug) ? (`connector:${slug}` as UiPluginUse) : null;
}

export function pluginConnectorSlugs(uses: readonly UiPluginUse[]): string[] {
  const slugs: string[] = [];
  for (const use of uses) {
    if (!use.startsWith(UI_PLUGIN_CONNECTOR_PREFIX)) continue;
    const slug = use.slice(UI_PLUGIN_CONNECTOR_PREFIX.length);
    if (CONNECTOR_SLUG_PATTERN.test(slug) && !slugs.includes(slug)) {
      slugs.push(slug);
    }
  }
  return slugs;
}

export function pluginHasUse(uses: readonly UiPluginUse[], expected: UiPluginUse): boolean {
  return uses.includes(expected);
}

export function isValidConnectorToolName(tool: unknown): tool is string {
  return typeof tool === "string" && CONNECTOR_TOOL_NAME_PATTERN.test(tool);
}

export function parseUiPluginManifest(
  raw: unknown,
): { ok: true; value: UiPluginManifest } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "Plugin manifest must be an object." };
  if (raw.v !== UI_PLUGIN_MANIFEST_VERSION) {
    return { ok: false, error: `Plugin manifest v must be ${UI_PLUGIN_MANIFEST_VERSION}.` };
  }
  if (typeof raw.id !== "string" || !UI_PLUGIN_ID_PATTERN.test(raw.id)) {
    return { ok: false, error: "Plugin id must match /^[a-z0-9][a-z0-9-]{0,63}$/." };
  }
  if (typeof raw.version !== "string" || !UI_PLUGIN_VERSION_PATTERN.test(raw.version)) {
    return { ok: false, error: "Plugin version must be semver (e.g. 0.1.0)." };
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 60) {
    return { ok: false, error: "Plugin name must be 1 to 60 characters." };
  }
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (!description || description.length > 200) {
    return { ok: false, error: "Plugin description must be 1 to 200 characters." };
  }
  if (!isSafePluginRelativePath(raw.entry) || !raw.entry.toLowerCase().endsWith(".html")) {
    return { ok: false, error: "Plugin entry must be a safe relative .html path." };
  }

  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (!isSafePluginRelativePath(raw.icon)) {
      return { ok: false, error: "Plugin icon must be a safe relative path." };
    }
    icon = raw.icon.trim();
  }

  let requires: UiPluginManifest["requires"];
  if (raw.requires !== undefined) {
    if (!isRecord(raw.requires)) return { ok: false, error: "Plugin requires must be an object." };
    if (raw.requires.apps !== undefined) {
      if (!Array.isArray(raw.requires.apps)) {
        return { ok: false, error: "Plugin requires.apps must be an array." };
      }
      const apps: string[] = [];
      for (const item of raw.requires.apps) {
        if (typeof item !== "string" || !CONNECTOR_SLUG_PATTERN.test(item)) {
          return { ok: false, error: "Plugin requires.apps contains an invalid app slug." };
        }
        if (!apps.includes(item)) apps.push(item);
      }
      requires = { apps };
    }
  }

  const usesRaw = raw.uses ?? [];
  if (!Array.isArray(usesRaw)) {
    return { ok: false, error: "Plugin uses must be an array." };
  }
  const uses: UiPluginUse[] = [];
  for (const item of usesRaw) {
    const parsedUse = parsePluginUse(item);
    if (!parsedUse) {
      return { ok: false, error: `Unsupported plugin use capability: ${String(item)}` };
    }
    if (!uses.includes(parsedUse)) uses.push(parsedUse);
  }

  let network: UiPluginManifest["network"];
  if (raw.network !== undefined) {
    if (!isRecord(raw.network)) return { ok: false, error: "Plugin network must be an object." };
    const parseDomains = (list: unknown): string[] | null => {
      if (list === undefined) return [];
      if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string" || !entry.trim())) {
        return null;
      }
      if (list.length > 32) return null;
      return [...new Set(list.map((entry) => (entry as string).trim()))];
    };
    const connectDomains = parseDomains(raw.network.connectDomains);
    const resourceDomains = parseDomains(raw.network.resourceDomains);
    if (!connectDomains || !resourceDomains) {
      return { ok: false, error: "Plugin network domains must be arrays of non-empty strings." };
    }
    if (connectDomains.length > 0 || resourceDomains.length > 0) {
      network = {
        ...(connectDomains.length > 0 ? { connectDomains } : {}),
        ...(resourceDomains.length > 0 ? { resourceDomains } : {}),
      };
    }
  }

  return {
    ok: true,
    value: {
      v: UI_PLUGIN_MANIFEST_VERSION,
      id: raw.id,
      version: raw.version,
      name,
      description,
      entry: raw.entry.trim(),
      ...(icon ? { icon } : {}),
      ...(requires ? { requires } : {}),
      uses,
      ...(network ? { network } : {}),
    },
  };
}
