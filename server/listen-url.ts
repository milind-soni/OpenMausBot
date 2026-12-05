// The loopback origin this process is listening on, written so local clients (MCP, CLI) can find a
// desktop fallback port without probing and sending a bearer token to whoever answers.
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { defaultDataDir } from "./data-dir.ts";

export const LISTEN_URL_FILE = "listen-url.json";

export type ListenUrlRecord = {
  url: string;
  pid: number;
};

export function listenUrlPath(dataDir: string = defaultDataDir()): string {
  return join(dataDir, LISTEN_URL_FILE);
}

export function writeListenUrl(url: string, dataDir: string = defaultDataDir(), pid: number = process.pid): void {
  const record: ListenUrlRecord = { url, pid };
  writeFileAtomic(listenUrlPath(dataDir), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: false });
}

export function clearListenUrl(dataDir: string = defaultDataDir()): void {
  try { unlinkSync(listenUrlPath(dataDir)); } catch { /* already gone */ }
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
