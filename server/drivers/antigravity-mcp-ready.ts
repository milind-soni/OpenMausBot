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
export const ANTIGRAVITY_DAEMON_INFO_MAX_BYTES = 16 * 1024;

const ANTIGRAVITY_LOGS_SEGMENTS = [ANTIGRAVITY_APP_DATA_DIR, "logs"] as const;
const ANTIGRAVITY_DAEMON_SEGMENTS = [ANTIGRAVITY_APP_DATA_DIR, "daemon"] as const;
const ANTIGRAVITY_LOG_FILE_PATTERN =
  /^acp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/;
// agy 1.6.7+ requires this header on local language-server RPCs, with the token written to
// `<profile>/antigravity-acp/daemon/cli_<port>.json` shortly after the HTTP port is logged.
const ANTIGRAVITY_CSRF_HEADER = "x-codeium-csrf-token";
const ANTIGRAVITY_CSRF_TOKEN_MAX_LENGTH = 4096;
const VALID_CSRF_HEADER_VALUE = /^[\x21-\x7e]+$/;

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
  timeoutValue: T = fallback,
): Promise<T> {
  if (signal?.aborted || (timeoutMs !== undefined && timeoutMs <= 0)) {
    void work.catch(() => {});
    return Promise.resolve(signal?.aborted ? fallback : timeoutValue);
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
    if (timeoutMs !== undefined) timer = setTimeout(() => finish(timeoutValue), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(finish, () => finish(fallback));
  });
}

type BoundedFileRead =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; text: string };

// Security: O_NONBLOCK + fstat.isFile() rejects FIFOs and special files without blocking even inside
// symlinked plugin directories, and caps memory per config, manifest, or daemon info read. When
// `noFollow` is set, lstat + realpath + O_NOFOLLOW also reject symlinks inside rw profile directories.
async function readBoundedRegularFile(
  filePath: string,
  maxBytes = ANTIGRAVITY_CONFIG_MAX_BYTES,
  noFollow = false,
): Promise<BoundedFileRead> {
  if (noFollow) {
    try {
      const preInfo = await lstat(filePath);
      if (preInfo.isSymbolicLink() || !preInfo.isFile()) return { status: "invalid" };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : { status: "invalid" };
    }
    const resolved = await realpath(filePath).catch(() => undefined);
    if (resolved !== filePath) return { status: "invalid" };
  }

  let flags = fsConstants.O_RDONLY;
  if (noFollow && typeof fsConstants.O_NOFOLLOW === "number") flags |= fsConstants.O_NOFOLLOW;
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

type VerifiedDirectoryResult =
  | { status: "ok"; path: string }
  | { status: "missing" }
  | { status: "invalid" };

async function resolveVerifiedProfileDirectory(
  profileDirectory: string,
  segments: readonly string[],
  create: boolean,
): Promise<VerifiedDirectoryResult> {
  let canonicalProfile: string;
  try {
    canonicalProfile = await realpath(profileDirectory);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }

  let current = canonicalProfile;
  for (const segment of segments) {
    current = join(current, segment);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { status: "invalid" };
      }
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { status: "missing" }
        : { status: "invalid" };
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return { status: "invalid" };
    const resolved = await realpath(current).catch(() => undefined);
    if (resolved !== current) return { status: "invalid" };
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
      return { status: "invalid" };
    }
  }

  return { status: "ok", path: current };
}

async function resolveVerifiedLogDirectory(
  profileDirectory: string,
  create: boolean,
): Promise<string | null> {
  const result = await resolveVerifiedProfileDirectory(profileDirectory, ANTIGRAVITY_LOGS_SEGMENTS, create);
  return result.status === "ok" ? result.path : null;
}

export type AntigravityCsrfTokenRead =
  | { status: "ok"; token: string }
  | { status: "missing" }
  | { status: "incomplete" }
  | { status: "invalid" };

// Security: `<profile>/antigravity-acp` is mounted rw inside the bot box, so every directory segment
// and `cli_<port>.json` must be real, non-symlink entries confined below `<canonicalProfile>`.
export async function readAntigravityDaemonCsrfToken(
  profileDirectory: string,
  port: number,
): Promise<AntigravityCsrfTokenRead> {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return { status: "invalid" };
  const daemonDir = await resolveVerifiedProfileDirectory(profileDirectory, ANTIGRAVITY_DAEMON_SEGMENTS, false);
  if (daemonDir.status !== "ok") return { status: daemonDir.status };

  const candidate = join(daemonDir.path, `cli_${port}.json`);
  const read = await readBoundedRegularFile(candidate, ANTIGRAVITY_DAEMON_INFO_MAX_BYTES, true);
  if (read.status !== "ok") return { status: read.status };

  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(read.text);
  } catch {
    return { status: "incomplete" };
  }
  if (!isRecord(parsedValue)) return { status: "invalid" };
  if (parsedValue.httpPort !== undefined && parsedValue.httpPort !== port) return { status: "invalid" };

  const rawToken = parsedValue.csrfToken !== undefined ? parsedValue.csrfToken : parsedValue.csrf_token;
  if (
    typeof rawToken !== "string"
    || rawToken.length === 0
    || rawToken.length > ANTIGRAVITY_CSRF_TOKEN_MAX_LENGTH
    || !VALID_CSRF_HEADER_VALUE.test(rawToken)
  ) {
    return { status: "invalid" };
  }
  return { status: "ok", token: rawToken };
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

const LOG_TIMEOUT = Symbol("log timeout");

type LogPortDiscovery =
  | { status: "ok"; port: number }
  | { status: "aborted" }
  | { status: "timeout" }
  | { status: "unavailable" };

async function discoverLogPort(
  profileDirectory: string,
  logFile: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<LogPortDiscovery> {
  for (let attempt = 0; attempt <= ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS.length; attempt += 1) {
    if (signal?.aborted) return { status: "aborted" };
    const remainingBeforeConfine = deadline - Date.now();
    if (remainingBeforeConfine <= 0) return { status: "timeout" };
    const confined = await raceWithDeadline<string | null | typeof LOG_TIMEOUT>(
      confineAntigravityLogFile(profileDirectory, logFile),
      remainingBeforeConfine,
      signal,
      null,
      LOG_TIMEOUT,
    );
    if (signal?.aborted) return { status: "aborted" };
    if (confined === LOG_TIMEOUT || deadline - Date.now() <= 0) return { status: "timeout" };
    if (!confined) return { status: "unavailable" };
    const remainingBeforeRead = deadline - Date.now();
    const read = await raceWithDeadline<BoundedLogRead | typeof LOG_TIMEOUT>(
      readBoundedLogPrefix(confined),
      remainingBeforeRead,
      signal,
      { status: "invalid" },
      LOG_TIMEOUT,
    );
    if (signal?.aborted) return { status: "aborted" };
    if (read === LOG_TIMEOUT || deadline - Date.now() <= 0) return { status: "timeout" };
    if (read.status === "invalid") return { status: "unavailable" };
    if (read.status === "ok") {
      const port = extractAntigravityLogPort(read.text);
      if (port !== null) return { status: "ok", port };
      if (read.truncated) return { status: "unavailable" };
    }
    const nextDelay = ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[attempt];
    if (nextDelay === undefined) return { status: "unavailable" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "timeout" };
    await sleepAbortable(Math.min(nextDelay, remaining), signal);
  }
  return { status: "unavailable" };
}

type DaemonCsrfDiscovery =
  | { status: "ok"; token: string }
  | { status: "missing" }
  | { status: "incomplete" }
  | { status: "invalid" }
  | { status: "aborted" }
  | { status: "timeout" };

async function discoverDaemonCsrfToken(
  profileDirectory: string,
  port: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<DaemonCsrfDiscovery> {
  let lastPendingStatus: "missing" | "incomplete" = "missing";
  for (let attempt = 0; attempt <= ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS.length; attempt += 1) {
    if (signal?.aborted) return { status: "aborted" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "timeout" };
    const read = await raceWithDeadline<AntigravityCsrfTokenRead | { status: "timeout" }>(
      readAntigravityDaemonCsrfToken(profileDirectory, port),
      remaining,
      signal,
      { status: "timeout" },
    );
    if (signal?.aborted) return { status: "aborted" };
    if (read.status === "timeout" || deadline - Date.now() <= 0) return { status: "timeout" };
    if (read.status === "ok" || read.status === "invalid") return read;
    lastPendingStatus = read.status;
    const nextDelay = ANTIGRAVITY_MCP_EARLY_POLL_DELAYS_MS[attempt];
    if (nextDelay === undefined) return { status: lastPendingStatus };
    const waitRemaining = deadline - Date.now();
    if (waitRemaining <= 0) return { status: "timeout" };
    await sleepAbortable(Math.min(nextDelay, waitRemaining), signal);
  }
  return { status: lastPendingStatus };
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

export type AntigravityMcpReadyOutcome =
  | { status: "ready"; settledServers: readonly string[] }
  | { status: "no_servers" }
  | { status: "unauthenticated"; httpStatus: 401; tokenState: "missing" | "invalid" | "rejected" }
  | { status: "timeout" }
  | { status: "aborted" }
  | { status: "unavailable"; reason: "port_unavailable" | "network_error" | "invalid_response" }
  | { status: "unavailable"; reason: "http_error"; httpStatus: number };

// agy registers profile MCP tools asynchronously. The language server in this process knows
// which servers have settled; the shared schema cache belongs to the whole profile.
export async function waitForAntigravityProfileMcpServers({
  profileDirectory,
  logFile,
  timeoutMs = ANTIGRAVITY_MCP_WAIT_TIMEOUT_MS,
  signal,
  fetchImpl = fetch,
}: WaitForAntigravityProfileMcpServersInput): Promise<AntigravityMcpReadyOutcome> {
  if (signal?.aborted) return { status: "aborted" };
  if (timeoutMs <= 0) return { status: "timeout" };
  const deadline = Date.now() + timeoutMs;
  const names = await readAntigravityProfileMcpNames(profileDirectory, {
    timeoutMs: deadline - Date.now(),
    signal,
  });
  if (signal?.aborted) return { status: "aborted" };
  if (deadline - Date.now() <= 0) return { status: "timeout" };
  if (names.length === 0) return { status: "no_servers" };

  const portDiscovery = await discoverLogPort(profileDirectory, logFile, deadline, signal);
  if (portDiscovery.status !== "ok") {
    return portDiscovery.status === "unavailable"
      ? { status: "unavailable", reason: "port_unavailable" }
      : { status: portDiscovery.status };
  }
  const { port } = portDiscovery;

  const initialTokenRead = await raceWithDeadline(
    readAntigravityDaemonCsrfToken(profileDirectory, port),
    deadline - Date.now(),
    signal,
    { status: "missing" as const },
  );
  if (signal?.aborted) return { status: "aborted" };
  if (deadline - Date.now() <= 0) return { status: "timeout" };

  let csrfState: AntigravityCsrfTokenRead = initialTokenRead;
  let retriedAfterPending401 = false;
  const url = `http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/GetMcpServerStates`;

  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - Date.now();
    if (signal?.aborted) return { status: "aborted" };
    if (remaining <= 0) return { status: "timeout" };

    const headers: Record<string, string> = {
      "Connect-Protocol-Version": "1",
      "Content-Type": "application/json",
    };
    if (csrfState.status === "ok") {
      headers[ANTIGRAVITY_CSRF_HEADER] = csrfState.token;
    }

    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remaining);
    let response: Response | undefined;
    let body: unknown;
    let failedStatus: number | undefined;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: "{}",
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        failedStatus = response.status;
      } else {
        body = await response.json();
      }
    } catch {
      if (signal?.aborted) return { status: "aborted" };
      if (timedOut || deadline - Date.now() <= 0) return { status: "timeout" };
      return response?.ok
        ? { status: "unavailable", reason: "invalid_response" }
        : { status: "unavailable", reason: "network_error" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (signal?.aborted) return { status: "aborted" };
    if (timedOut || deadline - Date.now() <= 0) return { status: "timeout" };

    if (failedStatus !== undefined) {
      if (failedStatus === 401) {
        if ((csrfState.status === "missing" || csrfState.status === "incomplete") && !retriedAfterPending401) {
          retriedAfterPending401 = true;
          const discovered = await discoverDaemonCsrfToken(profileDirectory, port, deadline, signal);
          if (discovered.status === "aborted") return { status: "aborted" };
          if (discovered.status === "timeout") return { status: "timeout" };
          if (discovered.status === "ok") {
            csrfState = discovered;
            continue;
          }
          return {
            status: "unauthenticated",
            httpStatus: 401,
            tokenState: discovered.status === "missing" ? "missing" : "invalid",
          };
        }
        return {
          status: "unauthenticated",
          httpStatus: 401,
          tokenState: csrfState.status === "ok"
            ? "rejected"
            : csrfState.status === "missing"
              ? "missing"
              : "invalid",
        };
      }
      return {
        status: "unavailable",
        reason: "http_error",
        httpStatus: failedStatus,
      };
    }

    const complete = parseSettledServerNames(body);
    if (complete === null) {
      return { status: "unavailable", reason: "invalid_response" };
    }
    if (names.every((name) => complete.has(name))) {
      return { status: "ready", settledServers: names };
    }

    const waitRemaining = deadline - Date.now();
    if (signal?.aborted) return { status: "aborted" };
    if (waitRemaining <= 0) return { status: "timeout" };
    await sleepAbortable(Math.min(antigravityMcpPollDelayMs(attempt), waitRemaining), signal);
  }
}
