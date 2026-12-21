// Waits for Antigravity's profile-level MCP servers before the first prompt of a live session.
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const POLL_STEPS_MS = [25, 50, 75, 100, 125, 125];
const STEADY_POLL_MS = 250;
const MCP_SERVER_STATES_PATH = "/exa.language_server_pb.LanguageServerService/GetMcpServerStates";
const TERMINAL_STATUSES = new Set([
  "MCP_SERVER_STATUS_READY",
  "MCP_SERVER_STATUS_ERROR",
  "MCP_SERVER_STATUS_DISABLED_BY_ADMIN",
]);
const PLUGIN_MANIFESTS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;
const PORT_LINE = /^I.* server\.go:\d+\] Language server listening on random port at (\d+) for HTTP\r?$/gmu;

async function managedPath(root: string, segments: readonly string[], kind: "file" | "directory"): Promise<string | undefined> {
  let current = root;
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) return undefined;
    current = join(current, segment);
    const info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink() || (kind === "file" && index === segments.length - 1 ? !info.isFile() : !info.isDirectory())) return undefined;
  }
  return (await realpath(current).catch(() => undefined)) === current ? current : undefined;
}

async function readManagedText(root: string, segments: readonly string[], maxBytes: number): Promise<string | undefined> {
  const file = await managedPath(root, segments, "file");
  if (!file) return undefined;
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > maxBytes) return undefined;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const value = await handle.readFile("utf8");
    return value;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readJson(root: string, segments: readonly string[], maxBytes: number): Promise<{ found: boolean; value?: unknown }> {
  const text = await readManagedText(root, segments, maxBytes);
  if (text === undefined) return { found: false };
  try {
    return { found: true, value: JSON.parse(text.replace(/^\uFEFF/u, "")) };
  } catch {
    return { found: true };
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function enabledMcpNames(root: string, segments: readonly string[]): Promise<string[]> {
  const parsed = await readJson(root, segments, MAX_CONFIG_BYTES);
  const servers = record(record(parsed.value)?.mcpServers);
  if (!servers) return [];
  return Object.entries(servers).flatMap(([name, value]) => {
    const entry = record(value);
    return name.trim() && entry?.disabled !== true ? [name.trim()] : [];
  });
}

async function pluginLoaded(root: string, plugin: string, enabled: boolean | undefined): Promise<boolean> {
  if (enabled === false) return false;
  for (const manifest of PLUGIN_MANIFESTS) {
    const segments = ["config", "plugins", plugin, ...manifest];
    const path = await managedPath(root, segments, "file");
    if (!path) continue;
    const parsed = await readJson(root, segments, MAX_CONFIG_BYTES);
    if (!parsed.found || !record(parsed.value)) return false;
    return record(parsed.value)?.disabled !== true || enabled === true;
  }
  return false;
}

export async function readAntigravityProfileMcpNames(profileDirectory: string): Promise<string[]> {
  try {
    const root = await realpath(profileDirectory);
    if (!(await lstat(root)).isDirectory()) return [];
    const names = await enabledMcpNames(root, ["config", "mcp_config.json"]);
    const plugins = await readdir(join(root, "config", "plugins"), { withFileTypes: true }).catch(() => []);
    if (!plugins.length) return [...new Set(names)];
    const preferences = record(record((await readJson(root, ["config", "config.json"], MAX_CONFIG_BYTES)).value)?.plugins);
    for (const plugin of plugins.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
      const enabled = record(preferences?.[plugin])?.enabled;
      if (!(await pluginLoaded(root, plugin, typeof enabled === "boolean" ? enabled : undefined))) continue;
      for (const name of await enabledMcpNames(root, ["config", "plugins", plugin, "mcp_config.json"])) names.push(`${plugin}_${name}`);
    }
    return [...new Set(names)];
  } catch {
    return [];
  }
}

export async function readAntigravityLogPort(logFile: string): Promise<number | undefined> {
  try {
    const info = await lstat(logFile);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) return undefined;
    const handle = await open(logFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const length = Math.min(info.size, MAX_LOG_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, info.size - length);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      const matches = [...text.matchAll(PORT_LINE)];
      const port = Number(matches.at(-1)?.[1]);
      return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

interface WaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (!milliseconds || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function delayFor(attempt: number, pollMs: number | undefined): number {
  return pollMs ?? POLL_STEPS_MS[attempt] ?? STEADY_POLL_MS;
}

export async function waitForAntigravityProfileMcpServers(
  profileDirectory: string,
  logFile: string,
  options: WaitOptions = {},
): Promise<void> {
  try {
    const names = await readAntigravityProfileMcpNames(profileDirectory);
    if (!names.length || options.signal?.aborted) return;
    const port = await readAntigravityLogPort(logFile);
    if (port === undefined || options.signal?.aborted) return;
    const fetchImpl = options.fetchImpl ?? fetch;
    const sleep = options.sleep ?? wait;
    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let attempt = 0;
    while (!options.signal?.aborted && Date.now() < deadline) {
      let response: Response;
      try {
        response = await fetchImpl(`http://127.0.0.1:${port}${MCP_SERVER_STATES_PATH}`, {
          method: "POST",
          headers: { "Connect-Protocol-Version": "1", "content-type": "application/json" },
          body: "{}",
          redirect: "error",
          signal: options.signal,
        });
      } catch {
        return;
      }
      if (!response.ok) return;
      let states: unknown;
      try {
        states = (await response.json() as { states?: unknown }).states;
      } catch {
        return;
      }
      if (!Array.isArray(states)) return;
      const complete = new Set(states.flatMap((entry) => {
        const value = record(entry);
        const name = record(value?.spec)?.serverName;
        return typeof name === "string" && typeof value?.status === "string" && TERMINAL_STATUSES.has(value.status) ? [name] : [];
      }));
      if (names.every((name) => complete.has(name))) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(delayFor(attempt++, options.pollMs), remaining), options.signal);
    }
  } catch {
    return;
  }
}
