// The port this server listens on, written for local clients that must find it without probing other processes.
// Security: the file is owner-only, and a client reads it to learn where to ask, never to send a credential first.
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SERVER_PORT_FILE = "server-port";

export function serverPortPath(dataDir: string): string {
  return join(dataDir, SERVER_PORT_FILE);
}

/** Writes the listening port atomically, so a client never reads half a number. A failure is logged, not fatal: the
 * server runs with or without local discovery. */
export function writeServerPortFile(dataDir: string, port: number): void {
  const path = serverPortPath(dataDir);
  const staged = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, `${port}\n`, { mode: 0o600, flag: "w" });
    try { chmodSync(staged, 0o600); } catch { /* Windows has no POSIX bits; the data folder's ACL is the boundary. */ }
    renameSync(staged, path);
  } catch (error) {
    console.warn(`local MCP discovery: could not write ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
