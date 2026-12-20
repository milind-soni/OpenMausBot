// Wait for Antigravity profile and plugin MCP servers to finish initializing on the CLI's
// local language server before the first prompt.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/acp/AntigravityAcpSupport.ts:608-779
//     (profile and plugin MCP discovery, language-server port parsing, and
//     GetMcpServerStates polling cadence);
//   - apps/server/src/provider/Drivers/AntigravitySkills.ts:68-72
//     (plugin manifest precedence).
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// agy reads only the first manifest present, and skips the plugin when that one does not parse.
const ANTIGRAVITY_PLUGIN_MANIFEST_PATHS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;

const LANGUAGE_SERVER_HTTP_PORT_PATTERN =
  /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/m;

const TERMINAL_PROFILE_MCP_STATUSES = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);

export const ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS: readonly number[] = [25, 50, 75, 100, 125, 125];
export const ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS = 250;
export const ANTIGRAVITY_MCP_WAIT_TIMEOUT_MS = 10_000;

export function antigravityMcpPollDelayMs(attempt: number): number {
  return ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[attempt] ?? ANTIGRAVITY_MCP_STEADY_POLL_DELAY_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  return parseJsonRecord(raw);
}

function isDirectoryCandidate(entry: Dirent): boolean {
  return entry.isDirectory() || entry.isSymbolicLink() || (
    !entry.isFile()
    && !entry.isBlockDevice()
    && !entry.isCharacterDevice()
    && !entry.isFIFO()
    && !entry.isSocket()
  );
}

async function readEnabledMcpNames(configFile: string): Promise<string[]> {
  const parsed = await readJsonRecord(configFile);
  if (!parsed || !isRecord(parsed.mcpServers)) return [];
  const names: string[] = [];
  for (const [name, server] of Object.entries(parsed.mcpServers)) {
    if (!isRecord(server)) return [];
    if (server.disabled !== undefined && typeof server.disabled !== "boolean") return [];
    if (server.disabled !== true) names.push(name);
  }
  return names;
}

async function readPluginPreferences(
  configFile: string,
): Promise<Record<string, { enabled?: boolean }> | undefined> {
  const parsed = await readJsonRecord(configFile);
  if (!parsed || !isRecord(parsed.plugins)) return undefined;
  const preferences: Record<string, { enabled?: boolean }> = {};
  for (const [plugin, value] of Object.entries(parsed.plugins)) {
    if (!isRecord(value)) return undefined;
    if (value.enabled !== undefined && typeof value.enabled !== "boolean") return undefined;
    preferences[plugin] = value.enabled === undefined ? {} : { enabled: value.enabled };
  }
  return preferences;
}

// agy skips a plugin without a manifest, with one that does not parse, or with
// `"disabled": true` unless config.json enables it.
async function isAntigravityPluginLoaded(
  pluginDirectory: string,
  enabled: boolean | undefined,
): Promise<boolean> {
  if (enabled === false) return false;
  for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
    let raw: string;
    try {
      raw = await readFile(join(pluginDirectory, ...segments), "utf8");
    } catch {
      continue;
    }
    const manifest = parseJsonRecord(raw.replace(/^\uFEFF/, ""));
    if (!manifest) return false;
    if (manifest.disabled !== undefined && typeof manifest.disabled !== "boolean") return false;
    return manifest.disabled !== true || enabled === true;
  }
  return false;
}

export async function readAntigravityProfileMcpNames(profileDirectory: string): Promise<string[]> {
  const configDirectory = join(profileDirectory, "config");
  const names = await readEnabledMcpNames(join(configDirectory, "mcp_config.json"));

  const pluginsDirectory = join(configDirectory, "plugins");
  let entries: Dirent[];
  try {
    entries = await readdir(pluginsDirectory, { withFileTypes: true });
  } catch {
    return names;
  }
  const plugins = entries
    .filter(isDirectoryCandidate)
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (plugins.length === 0) return names;

  const pluginPreferences = await readPluginPreferences(join(configDirectory, "config.json"));
  for (const plugin of plugins) {
    const pluginDirectory = join(pluginsDirectory, plugin);
    if (!(await isAntigravityPluginLoaded(pluginDirectory, pluginPreferences?.[plugin]?.enabled))) {
      continue;
    }
    // agy reports a plugin's server as `<plugin>_<server>` in GetMcpServerStates.
    const pluginNames = await readEnabledMcpNames(join(pluginDirectory, "mcp_config.json"));
    names.push(...pluginNames.map((name) => `${plugin}_${name}`));
  }
  return names;
}

export function extractAntigravityLogPort(logText: string): number | null {
  const match = LANGUAGE_SERVER_HTTP_PORT_PATTERN.exec(logText);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

export function extractLogFileArg(spawnargs: readonly string[] | undefined): string | null {
  if (!spawnargs?.length) return null;
  for (let index = spawnargs.length - 1; index >= 0; index -= 1) {
    const arg = spawnargs[index];
    if (arg === "--log-file") {
      const value = spawnargs[index + 1];
      return value && value.length > 0 ? value : null;
    }
    if (arg?.startsWith("--log-file=")) {
      const value = arg.slice("--log-file=".length);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function sleepAbortable(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function discoverLogPort(
  logFile: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<number | null> {
  for (let attempt = 0; attempt <= ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS.length; attempt += 1) {
    if (signal?.aborted) return null;
    try {
      const logText = await readFile(logFile, "utf8");
      const port = extractAntigravityLogPort(logText);
      if (port !== null) return port;
    } catch {
      // Log file may not be flushed yet.
    }
    const nextDelay = ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[attempt];
    if (nextDelay === undefined) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await sleepAbortable(Math.min(nextDelay, remaining), signal);
  }
  return null;
}

function parseSettledServerNames(body: unknown): Set<string> | null {
  if (!isRecord(body)) return null;
  if (body.states === undefined) return new Set();
  if (!Array.isArray(body.states)) return null;
  const complete = new Set<string>();
  for (const item of body.states) {
    if (!isRecord(item) || !isRecord(item.spec)) return null;
    if (typeof item.spec.serverName !== "string" || typeof item.status !== "string") return null;
    if (TERMINAL_PROFILE_MCP_STATUSES.has(item.status)) {
      complete.add(item.spec.serverName);
    }
  }
  return complete;
}

export interface WaitForAntigravityProfileMcpServersInput {
  profileDirectory: string;
  logFile: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

// agy registers profile MCP tools asynchronously. The language server in this process knows
// which servers have settled; the shared schema cache belongs to the whole profile.
export async function waitForAntigravityProfileMcpServers({
  profileDirectory,
  logFile,
  timeoutMs = ANTIGRAVITY_MCP_WAIT_TIMEOUT_MS,
  signal,
  fetchImpl = fetch,
}: WaitForAntigravityProfileMcpServersInput): Promise<void> {
  if (signal?.aborted || timeoutMs <= 0) return;
  const names = await readAntigravityProfileMcpNames(profileDirectory);
  if (names.length === 0) return;

  const deadline = Date.now() + timeoutMs;
  const port = await discoverLogPort(logFile, deadline, signal);
  if (port === null) return;

  const url = `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`;
  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - Date.now();
    if (signal?.aborted || remaining <= 0) return;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), remaining);
    let response: Response;
    let body: unknown;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Connect-Protocol-Version": "1",
          "Content-Type": "application/json",
        },
        body: "{}",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return;
      body = await response.json();
    } catch {
      return;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    const complete = parseSettledServerNames(body);
    if (complete === null || names.every((name) => complete.has(name))) return;

    const waitRemaining = deadline - Date.now();
    if (signal?.aborted || waitRemaining <= 0) return;
    await sleepAbortable(Math.min(antigravityMcpPollDelayMs(attempt), waitRemaining), signal);
  }
}
