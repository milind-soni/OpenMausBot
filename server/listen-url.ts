// listen-url.json: the loopback address this server bound, in its own data folder and readable only by the person.
// `openmausbot mcp` with OPENMAUSBOT_TOKEN and no OPENMAUSBOT_URL / OMB_PORT reads it to find a port that moved (a
// desktop fallback port, an update restart), so where the token goes rests on who can write the person's data folder,
// not on whoever answers a probed port. Security: the file holds no secret, only the address and the server's pid.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";

export const LISTEN_URL_FILE = "listen-url.json";

export const DISCOVERY_PORTS: readonly number[] = [8799, 18799, 28799];

export interface ListenUrlRecord { url: string; pid: number }

export function listenUrlPath(dataDir: string): string {
  return join(dataDir, LISTEN_URL_FILE);
}

/** Records the port `server` actually bound (not the configured one, which a fallback can move), and removes the record
 * when this process exits. Never throws: a server that cannot write it still serves, and the MCP client asks for a port. */
export function publishListenUrl(server: Pick<Server, "address">, dataDir: string, pid: number = process.pid): void {
  const bound = server.address();
  if (!bound || typeof bound !== "object") return;
  const path = listenUrlPath(dataDir);
  const temp = `${path}.${pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ url: `http://127.0.0.1:${bound.port}`, pid } satisfies ListenUrlRecord)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* never written */ }
    console.error(`openmausbot could not write ${LISTEN_URL_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  process.once("exit", () => unpublishListenUrl(dataDir, pid));
}

/** Removes the record only while it is still this process's, so a newer server's stays. */
export function unpublishListenUrl(dataDir: string, pid: number = process.pid): void {
  if (readRecord(dataDir)?.pid !== pid) return;
  try { unlinkSync(listenUrlPath(dataDir)); } catch { /* already gone */ }
}

/** The address a live server on this machine recorded, or null when there is none, its pid is gone, or the file holds
 * anything but a plain loopback origin. */
export function readListenUrl(dataDir: string, alive: (pid: number) => boolean = pidAlive): string | null {
  const record = readRecord(dataDir);
  return record && alive(record.pid) ? record.url : null;
}

function readRecord(dataDir: string): ListenUrlRecord | null {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(listenUrlPath(dataDir), "utf8"));
  } catch {
    return null;
  }
  const { url, pid } = (record ?? {}) as { url?: unknown; pid?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof url !== "string") return null;
  const port = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url)?.[1];
  return port && Number(port) >= 1 && Number(port) <= 65_535 ? { url, pid } : null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: gone. EPERM: another user's process, which this person's server never is.
    return false;
  }
}
