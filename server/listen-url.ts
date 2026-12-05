// The loopback origin this process is listening on, written so local clients (MCP, CLI) can find a
// desktop fallback port without probing and sending a bearer token to whoever answers.
import { mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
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

/** Same directory only when both exist and share device+inode. Fail toward "different" so the discovery mirror is kept. */
function sameDataDir(a: string, b: string): boolean {
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.isDirectory() && right.isDirectory() && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function readListenRecord(dataDir: string): ListenUrlRecord | null {
  let raw: string;
  try { raw = readFileSync(listenUrlPath(dataDir), "utf8"); } catch { return null; }
  let record: unknown;
  try { record = JSON.parse(raw); } catch { return null; }
  if (!record || typeof record !== "object") return null;
  const url = (record as { url?: unknown }).url;
  const pid = (record as { pid?: unknown }).pid;
  if (typeof url !== "string" || !url.trim()) return null;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  return { url: url.trim(), pid };
}

export function writeListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): void {
  mkdirSync(dataDir, { recursive: true });
  const record: ListenUrlRecord = { url, pid };
  writeFileAtomic(listenUrlPath(dataDir), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: false });
}

/** True only while the recorded pid is alive and its URL still answers as OpenMausBot (PID reuse alone is not enough). */
async function listenRecordHeld(record: ListenUrlRecord): Promise<boolean> {
  if (!pidAlive(record.pid)) return false;
  try {
    const origin = new URL(record.url).origin;
    const response = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(500),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return false;
    const health = await response.json() as { app?: unknown };
    return health?.app === "openmausbot";
  } catch {
    return false;
  }
}

/** Write only when no other live OpenMausBot owns the record. Returns false when a held foreign owner kept it. */
async function claimListenUrl(url: string, dataDir: string, pid: number): Promise<boolean> {
  const existing = readListenRecord(dataDir);
  if (existing && existing.pid !== pid && await listenRecordHeld(existing)) return false;
  writeListenUrl(url, dataDir, pid);
  return true;
}

/** Remove the record only while this pid still owns it (re-check inode so a replacement mid-cleanup is left alone). */
function clearOwnedListenUrl(dataDir: string, pid: number): void {
  const path = listenUrlPath(dataDir);
  let before;
  try { before = statSync(path); } catch { return; }
  const record = readListenRecord(dataDir);
  if (!record || record.pid !== pid) return;
  let after;
  try { after = statSync(path); } catch { return; }
  if (before.dev !== after.dev || before.ino !== after.ino) return;
  try { unlinkSync(path); } catch { /* already gone */ }
}

/** Also publish under the account data folder so token-only MCP finds a named-environment server. */
export async function publishListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): Promise<void> {
  const discovery = listenDiscoveryDir();
  if (sameDataDir(dataDir, discovery)) {
    if (!await claimListenUrl(url, discovery, pid)) {
      console.warn("openmausbot: listen-url discovery record is held by another live instance; token-only MCP may not find this server");
    }
    return;
  }
  writeListenUrl(url, dataDir, pid);
  if (!await claimListenUrl(url, discovery, pid)) {
    console.warn("openmausbot: listen-url discovery record is held by another live instance; token-only MCP may not find this server");
  }
}

export function clearListenUrl(dataDir: string = defaultDataDir()): void {
  try { unlinkSync(listenUrlPath(dataDir)); } catch { /* already gone */ }
}

export function unpublishListenUrl(dataDir: string = defaultDataDir(), pid: number = process.pid): void {
  clearOwnedListenUrl(dataDir, pid);
  const discovery = listenDiscoveryDir();
  if (!sameDataDir(dataDir, discovery)) clearOwnedListenUrl(discovery, pid);
}

/** The URL recorded by a live OpenMausBot on this machine, or null when missing/stale/unreadable. */
export function readListenUrl(dataDir: string = defaultDataDir(), alive: (pid: number) => boolean = pidAlive): string | null {
  const record = readListenRecord(dataDir);
  if (!record || !alive(record.pid)) return null;
  return record.url;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
