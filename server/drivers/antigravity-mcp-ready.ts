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
import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Dirent } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ANTIGRAVITY_APP_DATA_DIR } from "./antigravity-profile-paths.ts";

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
export const ANTIGRAVITY_MCP_DISCOVERY_TIMEOUT_MS = 2_000;
export const ANTIGRAVITY_CONFIG_MAX_BYTES = 1024 * 1024;
export const ANTIGRAVITY_LOG_MAX_BYTES = 256 * 1024;

const ANTIGRAVITY_LOGS_SEGMENTS = [ANTIGRAVITY_APP_DATA_DIR, "logs"] as const;
const ANTIGRAVITY_LOG_FILE_PATTERN =
  /^acp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/;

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

function raceWithDeadline<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  fallback: T,
): Promise<T> {
  if (signal?.aborted || (timeoutMs !== undefined && timeoutMs <= 0)) {
    void work.catch(() => {});
    return Promise.resolve(fallback);
  }
  if (timeoutMs === undefined && !signal) return work;
  return new Promise<T>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(fallback);
    if (timeoutMs !== undefined) timer = setTimeout(() => finish(fallback), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(finish, () => finish(fallback));
  });
}

type BoundedFileRead =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; text: string };

// Security: O_NONBLOCK + fstat.isFile() rejects FIFOs and special files without blocking even inside
// symlinked plugin directories, and caps memory per config or manifest read.
async function readBoundedRegularFile(
  filePath: string,
  maxBytes = ANTIGRAVITY_CONFIG_MAX_BYTES,
): Promise<BoundedFileRead> {
  let flags = fsConstants.O_RDONLY;
  if (process.platform !== "win32" && typeof fsConstants.O_NONBLOCK === "number") flags |= fsConstants.O_NONBLOCK;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : { status: "invalid" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return { status: "invalid" };
    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(info.size || 4096, 4096), 64 * 1024);
    while (total < limit) {
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, limit - total));
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) return { status: "invalid" };
    return { status: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { status: "invalid" };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown> | null> {
  const read = await readBoundedRegularFile(filePath);
  return read.status === "ok" ? parseJsonRecord(read.text) : null;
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
    const read = await readBoundedRegularFile(join(pluginDirectory, ...segments));
    if (read.status === "missing") continue;
    if (read.status === "invalid") return false;
    const manifest = parseJsonRecord(read.text.replace(/^\uFEFF/, ""));
    if (!manifest) return false;
    if (manifest.disabled !== undefined && typeof manifest.disabled !== "boolean") return false;
    return manifest.disabled !== true || enabled === true;
  }
  return false;
}

export interface ReadAntigravityProfileMcpNamesOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function readAntigravityProfileMcpNamesInner(
  profileDirectory: string,
  deadline: number | undefined,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const cancelled = () => Boolean(signal?.aborted) || (deadline !== undefined && Date.now() >= deadline);
  if (cancelled()) return [];

  const configDirectory = join(profileDirectory, "config");
  const names = await readEnabledMcpNames(join(configDirectory, "mcp_config.json"));
  if (cancelled()) return [];

  const pluginsDirectory = join(configDirectory, "plugins");
  let entries: Dirent[];
  try {
    entries = await readdir(pluginsDirectory, { withFileTypes: true });
  } catch {
    return names;
  }
  if (cancelled()) return [];
  const plugins = entries
    .filter(isDirectoryCandidate)
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (plugins.length === 0) return names;

  const pluginPreferences = await readPluginPreferences(join(configDirectory, "config.json"));
  for (const plugin of plugins) {
    if (cancelled()) return [];
    const pluginDirectory = join(pluginsDirectory, plugin);
    if (!(await isAntigravityPluginLoaded(pluginDirectory, pluginPreferences?.[plugin]?.enabled))) {
      continue;
    }
    if (cancelled()) return [];
    // agy reports a plugin's server as `<plugin>_<server>` in GetMcpServerStates.
    const pluginNames = await readEnabledMcpNames(join(pluginDirectory, "mcp_config.json"));
    names.push(...pluginNames.map((name) => `${plugin}_${name}`));
  }
  return cancelled() ? [] : names;
}

export function readAntigravityProfileMcpNames(
  profileDirectory: string,
  options?: ReadAntigravityProfileMcpNamesOptions,
): Promise<string[]> {
  const timeoutMs = options?.timeoutMs;
  const signal = options?.signal;
  const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
  return raceWithDeadline(
    readAntigravityProfileMcpNamesInner(profileDirectory, deadline, signal),
    timeoutMs,
    signal,
    [],
  );
}

export async function prepareAntigravityMcpLogArgs(
  profileDirectory: string,
  options?: ReadAntigravityProfileMcpNamesOptions,
): Promise<string[]> {
  const timeoutMs = options?.timeoutMs ?? ANTIGRAVITY_MCP_DISCOVERY_TIMEOUT_MS;
  const signal = options?.signal;
  const deadline = Date.now() + timeoutMs;
  const names = await readAntigravityProfileMcpNames(profileDirectory, { timeoutMs, signal });
  if (names.length === 0) return [];
  const remaining = deadline - Date.now();
  const logFile = await raceWithDeadline(prepareAntigravityLogFile(profileDirectory), remaining, signal, null);
  return logFile ? ["--log-file", logFile] : [];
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

async function resolveVerifiedLogDirectory(
  profileDirectory: string,
  create: boolean,
): Promise<string | null> {
  const canonicalProfile = await realpath(profileDirectory).catch(() => undefined);
  if (!canonicalProfile) return null;

  let current = canonicalProfile;
  for (const segment of ANTIGRAVITY_LOGS_SEGMENTS) {
    current = join(current, segment);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      }
    }
    const info = await lstat(current).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
    const resolved = await realpath(current).catch(() => undefined);
    if (resolved !== current) return null;
  }

  if (create && process.platform !== "win32") {
    try {
      if (typeof fsConstants.O_NOFOLLOW === "number" && typeof fsConstants.O_DIRECTORY === "number") {
        const handle = await open(current, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY);
        try {
          await handle.chmod(0o700);
        } finally {
          await handle.close().catch(() => {});
        }
      } else {
        await chmod(current, 0o700);
      }
    } catch {
      return null;
    }
  }

  return current;
}

// Security: `<profile>/antigravity-acp` is mounted rw inside the bot box, so every segment must be a real
// directory below `<canonicalProfile>` before the host passes `--log-file`, reads, or deletes it.
export async function ensureAntigravityLogDirectory(profileDirectory: string): Promise<string | null> {
  return resolveVerifiedLogDirectory(profileDirectory, true);
}

export async function prepareAntigravityLogFile(profileDirectory: string): Promise<string | null> {
  const logDir = await ensureAntigravityLogDirectory(profileDirectory);
  return logDir ? join(logDir, `acp-${randomUUID()}.log`) : null;
}

export async function confineAntigravityLogFile(
  profileDirectory: string,
  logFile: string | null,
): Promise<string | null> {
  if (!logFile || !isAbsolute(logFile)) return null;
  const name = basename(logFile);
  if (!ANTIGRAVITY_LOG_FILE_PATTERN.test(name)) return null;
  const parent = dirname(logFile);
  if (join(parent, name) !== logFile) return null;

  const verifiedLogDir = await resolveVerifiedLogDirectory(profileDirectory, false);
  if (!verifiedLogDir) return null;

  const expectedFromInput = join(resolve(profileDirectory), ...ANTIGRAVITY_LOGS_SEGMENTS);
  if (parent !== verifiedLogDir && parent !== expectedFromInput) return null;
  const canonicalParent = await realpath(parent).catch(() => undefined);
  if (canonicalParent !== verifiedLogDir) return null;

  return join(verifiedLogDir, name);
}

export async function removeConfinedAntigravityLogFile(
  profileDirectory: string,
  logFile: string | null,
): Promise<boolean> {
  const confined = await confineAntigravityLogFile(profileDirectory, logFile);
  if (!confined) return false;
  const info = await lstat(confined).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) return false;
  try {
    await rm(confined, { force: true });
    return true;
  } catch {
    return false;
  }
}

export interface WatchableChildProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", listener: () => void): unknown;
  once(event: "error", listener: () => void): unknown;
  off(event: "exit", listener: () => void): unknown;
  off(event: "error", listener: () => void): unknown;
}

export function onChildProcessEnded(
  child: WatchableChildProcess,
  callback: () => void,
): () => void {
  if (child.exitCode !== null || child.signalCode !== null) {
    callback();
    return () => {};
  }
  let fired = false;
  const trigger = () => {
    if (fired) return;
    fired = true;
    child.off("exit", trigger);
    child.off("error", trigger);
    callback();
  };
  child.once("exit", trigger);
  child.once("error", trigger);
  return () => {
    fired = true;
    child.off("exit", trigger);
    child.off("error", trigger);
  };
}

type BoundedLogRead =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; text: string; truncated: boolean };

// Security: O_NOFOLLOW + O_NONBLOCK + fstat.isFile() rejects bot-planted symlinks or FIFOs without blocking,
// and bounds host reads to the startup prefix.
async function readBoundedLogPrefix(
  logFile: string,
  maxBytes = ANTIGRAVITY_LOG_MAX_BYTES,
): Promise<BoundedLogRead> {
  try {
    const preInfo = await lstat(logFile);
    if (preInfo.isSymbolicLink() || !preInfo.isFile()) return { status: "invalid" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }

  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === "number") flags |= fsConstants.O_NOFOLLOW;
  if (process.platform !== "win32" && typeof fsConstants.O_NONBLOCK === "number") flags |= fsConstants.O_NONBLOCK;

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(logFile, flags);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) return { status: "invalid" };
    const truncated = info.size > maxBytes;
    const bytesToRead = Math.min(Math.max(info.size, 0), maxBytes);
    if (bytesToRead === 0) return { status: "ok", text: "", truncated: false };
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await handle.read(buffer, offset, bytesToRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { status: "ok", text: buffer.subarray(0, offset).toString("utf8"), truncated };
  } catch {
    return { status: "invalid" };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function discoverLogPort(
  profileDirectory: string,
  logFile: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<number | null> {
  for (let attempt = 0; attempt <= ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS.length; attempt += 1) {
    const remainingBeforeConfine = deadline - Date.now();
    if (signal?.aborted || remainingBeforeConfine <= 0) return null;
    const confined = await raceWithDeadline(
      confineAntigravityLogFile(profileDirectory, logFile),
      remainingBeforeConfine,
      signal,
      null,
    );
    if (!confined) return null;
    const remainingBeforeRead = deadline - Date.now();
    if (signal?.aborted || remainingBeforeRead <= 0) return null;
    const read = await raceWithDeadline(
      readBoundedLogPrefix(confined),
      remainingBeforeRead,
      signal,
      { status: "invalid" as const },
    );
    if (read.status === "invalid") return null;
    if (read.status === "ok") {
      const port = extractAntigravityLogPort(read.text);
      if (port !== null) return port;
      if (read.truncated) return null;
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
  const deadline = Date.now() + timeoutMs;
  const names = await readAntigravityProfileMcpNames(profileDirectory, {
    timeoutMs: deadline - Date.now(),
    signal,
  });
  if (names.length === 0 || signal?.aborted || deadline - Date.now() <= 0) return;

  const port = await discoverLogPort(profileDirectory, logFile, deadline, signal);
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
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return;
      }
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
