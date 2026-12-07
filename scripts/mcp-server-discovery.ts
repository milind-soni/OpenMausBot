// The local app's port file: a client on this computer may learn where to ask without probing other processes.
// Security: the file is owner-only, and it is checked through an unauthenticated health request before any token is sent.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { defaultDataDir } from "../server/data-dir.ts";
import { SERVER_PORT_FILE } from "../server/port-file.ts";

export function localPortFileUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  let directory: string;
  try {
    directory = env.OMB_DATA_DIR?.trim() || defaultDataDir(env);
  } catch {
    return undefined;
  }
  const file = join(directory, SERVER_PORT_FILE);
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 32 || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) return undefined;
    const port = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(port) && port >= 1 && port <= 65_535 ? `http://127.0.0.1:${port}` : undefined;
  } catch {
    return undefined;
  }
}

/** Discovers the server named by the local port file. `probe` must check `/api/health` without a bearer token. */
export async function discoverBaseUrlFromPortFile(probe: (url: string) => Promise<string>): Promise<string> {
  const local = localPortFileUrl();
  if (!local) {
    throw new Error(`Set OPENMAUSBOT_URL or OMB_PORT when using OPENMAUSBOT_TOKEN so credentials are never sent during port discovery (no readable ${SERVER_PORT_FILE} file was found for this computer)`);
  }
  try {
    return await probe(local);
  } catch (error) {
    throw new Error(`The local ${SERVER_PORT_FILE} file names ${local}, but that address did not answer as OpenMausBot. Start OpenMausBot, or set OPENMAUSBOT_URL/OMB_PORT. ${error instanceof Error ? error.message : String(error)}`);
  }
}
