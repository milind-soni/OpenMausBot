import { createServer } from "node:net";

import { DESKTOP_PORTS } from "../electron/desktop-ports.mjs";
import { api } from "./cli-local-server.ts";
import { readListenUrl } from "./listen-url.ts";

interface PortOptions {
  port: number;
  portChosen?: boolean;
}

/** Whether a MausBot server answers there, the one with this pid when it is given. */
export async function serverUp(port: number, pid?: number): Promise<boolean> {
  try {
    const { status, body } = await api(port, "/api/health");
    return status === 200 && body?.app === "openmausbot" && (pid === undefined || body.pid === pid);
  } catch { return false; }
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

/** Moves a person's own start off a port another program uses, to one where MausBot is looked for. A port somebody named
 * is never passed over: a proxy, a service or another workspace counts on it. */
export async function onFreePort<T extends PortOptions>(
  options: T,
  { atTerminal = process.stdout.isTTY === true, ports = DESKTOP_PORTS, answers = serverUp as (port: number) => Promise<boolean>, log = (line: string) => console.log(line) } = {},
): Promise<T> {
  if (options.portChosen || !atTerminal || await isFree(options.port) || await answers(options.port)) return options;
  for (const port of ports) {
    if (port === options.port || !(await isFree(port)) || !(await isFree(port + 1))) continue;
    log(`Another program uses port ${options.port}, so MausBot starts on ${port}.`);
    return { ...options, port };
  }
  return options;
}

/** With no port named, the one where this data folder's running server answers. */
export async function atRunningServer<T extends PortOptions & { dataDir: string }>(options: T, answers: (port: number) => Promise<boolean> = serverUp): Promise<T> {
  const recorded = options.portChosen ? null : readListenUrl(options.dataDir);
  const port = recorded ? Number(recorded.slice(recorded.lastIndexOf(":") + 1)) : options.port;
  return port !== options.port && await answers(port) ? { ...options, port } : options;
}
