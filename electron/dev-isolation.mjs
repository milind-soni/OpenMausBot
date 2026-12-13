import path from "node:path";
import { DESKTOP_PORTS } from "./desktop-ports.mjs";

/** The port a source checkout's window reads the server on; the installed app's own ports are never one. */
export function devServerPort(env) {
  return Number(env.OMB_PORT) || DESKTOP_PORTS[0];
}

/** Why a source checkout must not start, or null: it would share the installed app's profile or server. */
export function devIsolationProblem({ packaged, userData, appData, serverPort }) {
  if (packaged) return null;
  const installed = ["openmausbot", "OpenMausBot"].map(name => path.join(appData, name));
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (installed.some(dir => same(path.resolve(userData), path.resolve(dir)))) {
    return `its profile ${userData} is the installed app's; start it with pnpm dev:desktop`;
  }
  if (DESKTOP_PORTS.includes(serverPort)) {
    return `port ${serverPort} is the installed app's server; start it with pnpm dev:desktop`;
  }
  return null;
}
