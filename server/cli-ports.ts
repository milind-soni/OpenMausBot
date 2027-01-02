import { createServer } from "node:net";

import { commandFor, type ServerPlace } from "./cli-invocation.ts";
import { api } from "./cli-local-server.ts";
import { checkReach } from "./cli-reach.ts";
import { DISCOVERY_PORTS, readListenUrl } from "./listen-url.ts";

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
  { atTerminal = process.stdout.isTTY === true, ports = DISCOVERY_PORTS, answers = serverUp as (port: number) => Promise<boolean>, log = (line: string) => console.log(line) } = {},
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

/** For a named port where nothing answers: this folder's server on the port where it does answer, if any, and what to tell the person. */
export async function runningElsewhere<T extends PortOptions & ServerPlace>(options: T, answers: (port: number) => Promise<boolean> = serverUp): Promise<{ running: T | null; text: string }> {
  const running = await atRunningServer({ ...options, portChosen: false }, answers), nobody = `No MausBot server answers on port ${options.port}`;
  if (running.port !== options.port) return { running, text: `${nobody}. The one in this data folder runs on port ${running.port}` };
  return { running: null, text: `${nobody} or from the data folder ${options.dataDir}. If yours runs on another port or in another folder, add its --port or --data-dir. To start one: ${commandFor(options)("serve")}` };
}

/** For a named port that is a proxy: this folder's server at its own port, unless the proxy leads to another one, and what to tell the person. */
export async function runningBehindProxy<T extends PortOptions & ServerPlace>(options: T, isFolders: (port: number) => Promise<boolean>): Promise<{ running: T | null; text: string }> {
  const running = await atRunningServer({ ...options, portChosen: false }, isFolders), proxy = `Port ${options.port} is a proxy in front of a MausBot server, which makes codes only on its own port`;
  if (running.port === options.port) return { running: null, text: `${proxy}. No server answers from the data folder ${options.dataDir}. Use the server's own --port, or add its --data-dir.` };
  const reach = await checkReach(running.port, `http://127.0.0.1:${options.port}`);
  if (!reach.ok && reach.kind === "other-server") return { running: null, text: `${proxy}. This data folder's server is a different one, on port ${running.port}. Use the --port of the one behind the proxy, or add its --data-dir.` };
  return { running, text: `${proxy}. The one in this data folder runs on port ${running.port}` };
}
