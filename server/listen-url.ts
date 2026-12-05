// The loopback origin this process is listening on, written so local clients (MCP, CLI) can find a
// desktop fallback port without probing and sending a bearer token to whoever answers.
import { mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { dataHome, defaultDataDir } from "./data-dir.ts";

export const LISTEN_URL_FILE = "listen-url.json";

export type ListenUrlRecord = {
  url: string;
  pid: number;
};

/** Where token-only MCP looks when OMB_DATA_DIR is unset (ignores a named environment's OMB_DATA_DIR). */
export function listenDiscoveryDir(): string {
  return join(dataHome(), ".openmausbot");
}

export function listenUrlPath(dataDir: string = defaultDataDir()): string {
  return join(dataDir, LISTEN_URL_FILE);
}

function sameDataDir(a: string, b: string): boolean {
  const canon = (path: string) => {
    let real = resolve(path);
    try { real = realpathSync(real); } catch { /* missing is fine */ }
    return process.platform === "linux" ? real : real.toLowerCase();
  };
  return canon(a) === canon(b);
}

export function writeListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): void {
  mkdirSync(dataDir, { recursive: true });
  const record: ListenUrlRecord = { url, pid };
  writeFileAtomic(listenUrlPath(dataDir), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: false });
}

/** Also publish under the account data folder so token-only MCP finds a named-environment server. */
export function publishListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): void {
  writeListenUrl(url, dataDir, pid);
  const discovery = listenDiscoveryDir();
  if (!sameDataDir(dataDir, discovery)) writeListenUrl(url, discovery, pid);
}

export function clearListenUrl(dataDir: string = defaultDataDir()): void {
  try { unlinkSync(listenUrlPath(dataDir)); } catch { /* already gone */ }
}

export function unpublishListenUrl(dataDir: string = defaultDataDir()): void {
  clearListenUrl(dataDir);
  const discovery = listenDiscoveryDir();
  if (!sameDataDir(dataDir, discovery)) clearListenUrl(discovery);
}

/** The URL recorded by a live OpenMausBot on this machine, or null when missing/stale/unreadable. */
export function readListenUrl(dataDir: string = defaultDataDir(), alive: (pid: number) => boolean = pidAlive): string | null {
  let raw: string;
  try { raw = readFileSync(listenUrlPath(dataDir), "utf8"); } catch { return null; }
  let record: unknown;
  try { record = JSON.parse(raw); } catch { return null; }
  if (!record || typeof record !== "object") return null;
  const url = (record as { url?: unknown }).url;
  const pid = (record as { pid?: unknown }).pid;
  if (typeof url !== "string" || !url.trim()) return null;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !alive(pid)) return null;
  return url.trim();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
